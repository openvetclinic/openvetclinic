import { afterEach, expect, test, vi } from 'vitest';
import { loadCoverageRules } from '../../../server/coverage-rules.js';
import { addDays, flagAffectedAppointments, RosterController, shiftConflict } from '../../../server/roster.js';
import { findStaffShiftConflict, publishBoardChange } from '../../../server/scheduling.js';
import { notifyShift } from '../../../server/shift-notifications.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/coverage-rules.js'), async original => ({ ...await original(), loadCoverageRules: vi.fn() }));
vi.mock(import('../../../server/scheduling.js'), async original => ({ ...await original(), findStaffShiftConflict: vi.fn(), publishBoardChange: vi.fn() }));
vi.mock(import('../../../server/shift-notifications.js'), () => ({ notifyShift: vi.fn() }));

const c = new RosterController(), user = staff(), today = '2026-05-04';
const member = { id: user.id, name: 'Doctor', role: 'veterinarian', active: true };
const shift = { id: recordId, staff_id: user.id, shift_date: today, kind: 'shift', start_time: '09:00:00', end_time: '17:00:00',
  staff_active: true, staff_role: member.role, name: member.name, role: member.role, notes: '' };
const input = { ...shift, start_time: '09:00', end_time: '17:00' };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('roster validates range and counts only active coverage outside time off', async () => {
  expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
  const db = tx(); db.direct.rows([{ today }]); db.direct.rows([{ today }]); db.direct.rows([{ today }]);
  await expect(c.list(today, '2026-05-03')).rejects.toThrow(/End date/);
  await expect(c.list(today, '2026-06-05')).rejects.toThrow(/31 days/);
  vi.mocked(loadCoverageRules).mockResolvedValue({ rows: [], command: 'SELECT', rowCount: 0, oid: 0, fields: [] });
  db.direct.rows([member]); db.direct.rows([shift, { ...shift, kind: 'time_off', end_time: '10:00:00' },
    { ...shift, kind: 'time_off', start_time: '10:00:00', end_time: '11:00:00' },
    { ...shift, staff_id: relatedId, kind: 'on_call', staff_role: 'technician' },
    { ...shift, staff_id: recordId, staff_role: 'kennel', staff_active: false }]);
  db.direct.rows([{ staff_id: user.id, skill: 'surgery' }, { staff_id: relatedId, skill: 'surgery' }, { staff_id: recordId, skill: 'surgery' }]);
  const list = await c.list(undefined, undefined, user.id, 'veterinarian', 'true');
  expect(list.coverage[0]).toMatchObject({ doctors: 1, technicians: 1, kennel: 0, skills: { surgery: 2 } });
  expect(list.shifts).toHaveLength(3);
  expect(list.shifts[0].start_time).toBe('09:00');
});

test('flagging records uncovered appointments but leaves appointments with remaining shifts intact', async () => {
  const db = mockPool({ auditRows: true });
  const appt = { id: relatedId, patient: 'Milo', local_time: '09:30', starts_at: new Date(), ends_at: new Date() };
  db.rows([appt, { ...appt, id: recordId }]); db.rows([]); db.rows([{}]);
  vi.mocked(findStaffShiftConflict).mockResolvedValueOnce('Time off');
  await expect(flagAffectedAppointments(db.db, user.id, member.name, today, user.id, 'Shift removed'))
    .resolves.toEqual([{ id: relatedId, patient: 'Milo', local_time: '09:30', note: 'Time off' }]);
  expect(publishBoardChange).toHaveBeenCalledWith(db.db);
  const fallback = mockPool({ auditRows: true }); fallback.rows([appt]); fallback.rows([]);
  await expect(flagAffectedAppointments(fallback.db, user.id, member.name, today, user.id, 'Shift removed'))
    .resolves.toMatchObject([{ note: 'Shift removed' }]);
  const empty = mockPool(); await expect(flagAffectedAppointments(empty.db, user.id, member.name, today, user.id)).resolves.toEqual([]);
});

test('shift CRUD validates active staff and maintains on-call scheduling constraints', async () => {
  tx([{ ...member, active: false }]); await expect(c.create(user, input)).rejects.toThrow(/inactive staff/);
  await expect(c.create(user, { ...input, end_time: '08:00' })).rejects.toThrow(/End time/);
  tx().reject({ code: '23P01' }); await expect(c.create(user, input)).rejects.toThrow(/overlapping shift/);
  expect(() => shiftConflict(new Error('DB unavailable'))).toThrow('DB unavailable');
  const db = tx([member], [shift]); await expect(c.create(user, input)).resolves.toMatchObject({ id: shift.id, flagged_appointments: [] });
  expect(notifyShift).toHaveBeenCalledWith(db.db, user.id, user.id, shift.id, today, 'shift_created', expect.any(String), expect.any(String));
  const assignment = { id: relatedId, rotation_id: recordId };
  tx([shift], [assignment]); await expect(c.update(user, shift.id, input)).rejects.toThrow(/remain an on-call/);
  const moved = { ...input, kind: 'on_call', shift_date: '2026-05-05', notes: 'Changed' };
  tx([], [shift], [assignment], [{}]); await expect(c.update(user, shift.id, moved)).rejects.toThrow(/already has a duty/);
  const update = tx([], [shift], [assignment], [], [{ ...shift, ...moved }]);
  await expect(c.update(user, shift.id, moved)).resolves.toMatchObject({ kind: 'on_call', notes: 'Changed' });
  expect(update.query.mock.calls.some(([sql]) => sql.includes('escalation_notes'))).toBe(true);
  tx([shift], [], [shift]); await expect(c.update(user, shift.id, input)).resolves.toMatchObject({ kind: 'shift' });
  tx([shift]); await expect(c.remove(user, shift.id)).resolves.toEqual({ deleted: true, flagged_appointments: [] });
  tx(); await expect(c.remove(user, shift.id)).rejects.toThrow(/Shift/);
});

test('weekly templates deduplicate days, skip conflicts and refuse inactive staff', async () => {
  const template = { staff_id: user.id, week_start: today, days: [2, 0, 2], start_time: '09:00', end_time: '17:00' };
  tx([{ ...member, active: false }]); await expect(c.applyTemplate(user, template)).rejects.toThrow(/inactive staff/);
  const db = tx([member], [shift], [], []);
  await expect(c.applyTemplate(user, template)).resolves.toEqual({ created: 1, skipped: 1, flagged_appointments: [] });
  expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO scheduling.staff_shift')).map(([, args]) => args?.[3]))
    .toEqual([today, '2026-05-06']);
});

test('coverage excludes a fully blocked shift and keeps a shift when leave has a gap', async () => {
  const db = tx(); db.direct.rows([{ today }]); db.direct.rows([member]);
  db.direct.rows([shift, { ...shift, kind: 'time_off', end_time: '17:00:00' },
    { ...shift, staff_id: relatedId, staff_role: 'kennel' },
    { ...shift, staff_id: relatedId, kind: 'time_off', start_time: '10:00:00' }]);
  db.direct.rows([]);
  vi.mocked(loadCoverageRules).mockResolvedValue({ rows: [], command: 'SELECT', rowCount: 0, oid: 0, fields: [] });
  const result = await c.list(today, today, undefined, 'kennel');
  expect(result.coverage[0]).toMatchObject({ doctors: 0, kennel: 1 });
  expect(result.shifts).toHaveLength(1);
  tx([{ ...shift, kind: 'break' }]);
  await expect(c.remove(user, recordId)).resolves.toEqual({ deleted: true, flagged_appointments: [] });
});
