import { afterEach, expect, test, vi } from 'vitest';
import { bookingConflict, findStaffShiftConflict, generatedVideoLink, hasPatientOverlap, hasStaffOverlap, localStart,
  lockStaffMembers, prepareBooking, recordTransition, SchedulingController } from '../../../server/scheduling.js';
import { emitWebhookEvent } from '../../../server/webhooks.js';
import { mockClient, mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/webhooks.js'), async original => ({ ...await original(), emitWebhookEvent: vi.fn() }));
vi.mock(import('../../../server/reminders.js'), async original => ({ ...await original(), queueReminders: vi.fn(), suppressReminders: vi.fn() }));

const c = new SchedulingController(), actor = staff(), start = new Date('2026-06-01T09:00:00Z'), end = new Date('2026-06-01T09:30:00Z');
const day = '2026-06-01', slot = { starts_at: start, patient_id: recordId, provider_id: relatedId, technician_id: null, type_id: 'exam' };
const type = { id: 'exam', duration_minutes: 30, provider_role: 'veterinarian', active: true, eligible_provider_ids: [],
  eligible_primary_provider_ids: [], eligible_technician_ids: [], requires_technician: false, required_equipment_ids: [], required_room_category: null };
const provider = { id: relatedId, name: 'Doctor', role: 'veterinarian', active: true };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

test('local booking times reject daylight-saving gaps and overlap errors identify the affected resource', async () => {
  const db = mockClient();
  db.rows([{ starts_at: start, valid: true }]); await expect(localStart(db.db, day, '09:00')).resolves.toEqual(start);
  db.rows([{ starts_at: start, valid: false }]); await expect(localStart(db.db, day, '09:00')).rejects.toThrow(/skipped/);
  expect(() => bookingConflict({ code: '23P01', constraint: 'appointment_room_overlap' })).toThrow(/room is already booked/);
  expect(() => bookingConflict({ code: '23P01' })).toThrow(/provider, technician, or patient/);
  const err = new Error('Database unavailable'); expect(() => bookingConflict(err)).toThrow(err);
  await expect(lockStaffMembers(db.db, [])).resolves.toEqual(new Map());
  db.rows([provider]); await expect(lockStaffMembers(db.db, [relatedId, relatedId], false)).resolves.toEqual(new Map([[relatedId, provider]]));
  expect(db.query.mock.lastCall?.[1]?.at(-1)).toEqual([relatedId]);
  await expect(hasStaffOverlap(db.db, [], start, end)).resolves.toBe(false);
  db.rows([provider]); await expect(hasStaffOverlap(db.db, [relatedId], start, end, recordId)).resolves.toBe(true);
  await expect(hasPatientOverlap(db.db, [recordId], start, end)).resolves.toBe(false);
  db.rows([{}]); await expect(hasPatientOverlap(db.db, [recordId], start, end, relatedId)).resolves.toBe(true);
});

test('shift conflicts distinguish leave, breaks, coverage and unscheduled staff', async () => {
  const db = mockClient(), local = { local_start: '2026-06-01 09:00:00', local_end: '2026-06-01 09:30:00', shift_date: day };
  await expect(findStaffShiftConflict(db.db, relatedId, 'Doctor', start, end)).resolves.toBeNull();
  for (const [kind, covers, message] of [['time_off', false, /time off/], ['break', false, /a break/],
    ['on_call', false, /only scheduled/], ['shift', true, null]] as const) {
    db.rows([local]); db.rows([{ kind, covers, overlaps: true, start_str: '08:00', end_str: '12:00' }]);
    const found = await findStaffShiftConflict(db.db, relatedId, 'Doctor', start, end);
    if (message) expect(found).toMatch(message); else expect(found).toBeNull();
  }
});

test('preflight rejects inactive types, missing or duplicate technicians and mismatched provider roles', async () => {
  const db = mockClient();
  db.rows([{ ...type, active: false }]); await expect(prepareBooking(db.db, slot, undefined, false, undefined, true)).rejects.toThrow(/inactive/);
  db.rows([{ ...type, requires_technician: true }]); await expect(prepareBooking(db.db, slot, undefined, false, undefined, true)).rejects.toThrow(/assisting technician/);
  db.rows([type]); await expect(prepareBooking(db.db, { ...slot, technician_id: relatedId }, undefined, false, undefined, true)).rejects.toThrow(/different/);
  db.rows([type]); db.rows([{ ...provider, role: 'technician' }]);
  await expect(prepareBooking(db.db, slot, undefined, false, undefined, true)).rejects.toThrow(/active veterinarian/);
});

test('clinic and appointment reads return scoped options and scheduling review uses optimistic locking', async () => {
  const db = tx(); db.direct.rows([{ name: 'Clinic' }]); db.direct.rows([provider, { role: 'technician' }, { role: 'kennel' }]); db.direct.rows([type]);
  await expect(c.clinic()).resolves.toMatchObject({ providers: [provider], technicians: [{ role: 'technician' }], kennel_staff: [{ role: 'kennel' }], types: [type] });
  const row = { id: recordId, status: 'booked', version: 2 };
  db.direct.rows([row]); await expect(c.appointment(actor, recordId)).resolves.toEqual(row);
  db.direct.rows([row]); await expect(c.appointment(staff({ permissions: ['appointments.read'] }), recordId)).resolves.toEqual(row);
  db.direct.rows([{ reminders: [] }]); await expect(c.reminders(recordId)).resolves.toEqual([]);
  db.direct.rows([{ id: relatedId }]); db.direct.rows([row]); await expect(c.series(actor, relatedId)).resolves.toMatchObject({ appointments: [row] });
  tx(); await expect(c.resolveReview(actor, recordId, { version: 1 })).rejects.toThrow(/changed/);
  tx([row]); await expect(c.resolveReview(actor, recordId, { version: 1 })).resolves.toEqual(row);
});

test('transitions notify board listeners and emit booking or status events', async () => {
  const db = mockClient({ auditRows: true });
  await recordTransition(db.db, null, recordId, 1, 'booked');
  expect(emitWebhookEvent).toHaveBeenCalledWith('appointment.booked', { id: recordId, version: 1, status: 'booked' }, db.db);
  await recordTransition(db.db, actor.id, recordId, 2, 'booked', 'Undo', undefined, true);
  expect(emitWebhookEvent).toHaveBeenLastCalledWith('appointment.status_changed', expect.objectContaining({ version: 2 }), db.db);
  expect(db.query.mock.lastCall?.[0]).toContain('pg_notify');
  expect(generatedVideoLink(recordId)).toMatch(new RegExp('OpenVetClinic-' + recordId + '$'));
});

test('calendar and board reads support dates, patient filtering, and empty results', async () => {
  const db = tx();
  db.direct.rows([{ starts: start, ends: end }]); db.direct.rows([{ id: recordId }]);
  await expect(c.list(actor, undefined, relatedId, 'veterinarian', undefined, day, day)).resolves.toEqual([{ id: recordId }]);
  db.direct.rows([{ id: relatedId }]); await expect(c.list(actor, undefined, undefined, undefined, recordId)).resolves.toEqual([{ id: relatedId }]);
  await expect(c.list(actor, day, undefined, undefined, undefined, day, day)).rejects.toThrow(/Use either a date/);
  db.direct.rows([{ starts: start, ends: end }]); await expect(c.board(actor)).resolves.toEqual([]);
  db.direct.rows([{ patients: [], locations: [] }]); await expect(c.onSite()).resolves.toEqual({ patients: [], locations: [] });
  tx([{ id: relatedId, status: 'cancelled' }], []);
  await expect(c.cancelSeries(actor, relatedId, undefined)).resolves.toMatchObject({ cancelled_count: 0, status: 'cancelled' });
});

test('status changes reject conflicts and open a clinical visit at check-in', async () => {
  const row = { id: recordId, version: 1, status: 'booked', patient_id: relatedId };
  expect(() => c.advance(actor, recordId, { version: 1, status: 'no_show', waive_fee: true })).toThrow(/billing override/);
  tx([row]); await expect(c.advance(actor, recordId, { version: 2, status: 'confirmed' })).rejects.toThrow(/changed/);
  tx([{ ...row, status: 'checked_out' }]); await expect(c.advance(actor, recordId, { version: 1, status: 'confirmed' })).rejects.toThrow(/not available/);
  tx([{ ...row, arrival_too_early: true }]); await expect(c.advance(actor, recordId, { version: 1, status: 'checked_in' })).rejects.toThrow(/Arrival time is before/);
  tx([{ ...row, future: true }]); await expect(c.advance(actor, recordId, { version: 1, status: 'checked_in' })).rejects.toThrow(/Confirm early check-in/);
  tx([row], [{}]); await expect(c.advance(actor, recordId, { version: 1, status: 'cancelled', reason: 'Reschedule' })).rejects.toThrow(/Discharge the inpatient/);
  const updated = { id: recordId, status: 'checked_in', version: 2 };
  const db = tx([{ ...row, future: true }], [updated], [{ id: relatedId }]);
  await expect(c.advance(actor, recordId, { version: 1, status: 'checked_in', acknowledge_future: true })).resolves.toEqual(updated);
  expect(db.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO clinical.visit'))).toBe(true);
  expect(emitWebhookEvent).toHaveBeenCalledWith('appointment.status_changed', updated, db.db);
});

test('booking uses local times and rejects patient overlaps before writing an appointment', async () => {
  const input = { patient_id: recordId, provider_id: relatedId, type_id: 'exam', date: day, time: '09:00', reason: 'Exam' };
  const pet = { id: recordId, client_id: actor.id, name: 'Milo', species: 'dog' };
  const local = [{ starts_at: start, valid: true }];
  const updated = { id: recordId, version: 1, status: 'booked' };
  tx([], local, [type], [provider], [pet], [{}]);
  await expect(c.book(actor, input)).rejects.toThrow(/already has an appointment/);
  const db = tx([], local, [{ ...type, is_telemedicine: true }], [provider], [pet], [], [], [],
    [{ closure_reason: null, outside_hours: false }], [updated]);
  await expect(c.book(actor, input)).resolves.toMatchObject({ ...updated, is_telemedicine: true, equipment_ids: [] });
  const insert = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO scheduling.appointment ('))?.[1];
  expect(insert?.slice(7, 10)).toEqual([start, end, 'Exam']);
  expect(insert?.[19]).toEqual(expect.stringContaining('OpenVetClinic-'));
  tx([], local, [type], [provider], [pet], [{}]);
  await expect(c.checkConflicts(actor, input)).resolves.toEqual({ conflicts: [{ message: expect.stringContaining('already has an appointment'), overridable: false }] });
});

test('on-site location changes and reversible moves preserve version and prior status', async () => {
  const position = { on_site: true, physical_location: 'Lobby', location_updated_at: start };
  tx([{ ...position, on_site: false }]); await expect(c.moveLocation(actor, recordId, { physical_location: 'Lobby' })).rejects.toThrow(/Check the patient in/);
  tx([position], []); await expect(c.moveLocation(actor, recordId, { physical_location: 'Unknown' })).rejects.toThrow(/active clinic location/);
  tx([position], [{}]); await expect(c.moveLocation(actor, recordId, { physical_location: 'Lobby' })).resolves.toMatchObject({ physical_location: 'Lobby' });
  tx([position], [{ id: recordId, physical_location: null }]);
  await expect(c.moveLocation(actor, recordId, { physical_location: null })).resolves.toMatchObject({ physical_location: null });
  const current = { id: recordId, status: 'in_room', version: 2 };
  const last = { ...current, actor_id: actor.id, recent: true }, prior = { status: 'checked_in', occurred_at: start };
  tx([current]); await expect(c.undoMove(actor, recordId, { version: 1 })).rejects.toThrow(/no longer available/);
  tx([current], [{ ...last, recent: false }, prior]); await expect(c.undoMove(actor, recordId, { version: 2 })).rejects.toThrow(/no longer available/);
  tx([current], [last, prior], [{ ...current, status: prior.status, version: 3 }]);
  await expect(c.undoMove(actor, recordId, { version: 2 })).resolves.toMatchObject({ status: 'checked_in', version: 3 });
});
