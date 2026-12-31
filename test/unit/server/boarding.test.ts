import { afterEach, expect, test, vi } from 'vitest';
import { BoardingController, checkSpeciesCompatible } from '../../../server/boarding.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

const c = new BoardingController(), actor = staff();
const kennel = { id: recordId, code: 'D1', name: 'Suite 1', size: 'large', species_allowed: 'dog', active: true };
const start = '2026-06-01', end = '2026-06-02';
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => vi.restoreAllMocks());

test('kennel restrictions handle normalized species, unrestricted housing and exotics', () => {
  expect(() => checkSpeciesCompatible('D1', 'dog', ' DOG ')).not.toThrow();
  expect(() => checkSpeciesCompatible('D1', 'dog', 'cat')).toThrow(/restricted to dogs/);
  expect(() => checkSpeciesCompatible('C1', 'cat', 'dog')).toThrow(/restricted to cats/);
  expect(() => checkSpeciesCompatible('E1', 'exotic', 'cat')).toThrow(/exotic patients/);
  expect(() => checkSpeciesCompatible('E1', 'exotic', 'dog')).toThrow(/exotic patients/);
  expect(() => checkSpeciesCompatible('E1', 'exotic', 'rabbit')).not.toThrow();
  expect(() => checkSpeciesCompatible('A1', 'any', 'rabbit')).not.toThrow();
});

test('kennels are created and edited with unique codes', async () => {
  tx([kennel]); await expect(c.createKennel(actor, kennel)).resolves.toEqual(kennel);
  const updated = { ...kennel, name: 'New suite' };
  tx([updated]); await expect(c.updateKennel(actor, recordId, updated)).resolves.toEqual(updated);
  tx(); await expect(c.updateKennel(actor, recordId, updated)).rejects.toThrow(/Kennel not found/);
  tx().reject({ code: '23505' }); await expect(c.createKennel(actor, kennel)).rejects.toThrow(/code/);
});

test('care logs and maintenance blocks enforce reservation state and occupancy', async () => {
  const log = { id: relatedId, category: 'feeding', status: 'completed' };
  const db = tx(); db.direct.rows([{ id: recordId }]); db.direct.rows([log]);
  await expect(c.listCareLogs(recordId)).resolves.toEqual([log]);
  tx([{ id: recordId, status: 'cancelled' }]); await expect(c.addCareLog(actor, recordId, log)).rejects.toThrow(/cancelled/);
  tx([{ id: recordId, status: 'reserved' }], [log]); await expect(c.addCareLog(actor, recordId, log)).resolves.toEqual({ ...log, recorded_by: actor.name });
  const block = { id: relatedId, kennel_id: recordId, starts_on: start, ends_on: end, block_type: 'maintenance' };
  tx([kennel], [{ patient: 'Milo' }]); await expect(c.createBlock(actor, block)).rejects.toThrow(/Milo/);
  tx([kennel], [], [block]); await expect(c.createBlock(actor, block)).resolves.toMatchObject({ kennel_code: kennel.code, created_by_name: actor.name });
  tx([block]); await expect(c.deleteBlock(actor, relatedId)).resolves.toEqual({ deleted: true });
  tx().reject({ code: '23503' }); await expect(c.deleteBlock(actor, relatedId)).rejects.toThrow(/Discharge the inpatient/);
  tx(); await expect(c.deleteBlock(actor, relatedId)).rejects.toThrow(/not found/);
});

test('reservation validation rejects reversed stays, unreasoned cancellation and stale versions', async () => {
  const input = { patient_id: relatedId, kennel_id: recordId, check_in_date: start, check_out_date: end };
  await expect(c.createReservation(actor, { ...input, check_out_date: start })).rejects.toThrow(/Check-out date/);
  await expect(c.updateStatus(actor, recordId, { version: 1, status: 'cancelled' })).rejects.toThrow(/cancellation reason/);
  tx([{ id: recordId, version: 2, status: 'reserved' }]);
  await expect(c.updateStatus(actor, recordId, { version: 1, status: 'checked_in' })).rejects.toThrow(/changed/);
});

test('kennel matching ranks suitable sizes and calendar summarizes availability', async () => {
  const dates = { patient_id: relatedId, check_in_date: start, check_out_date: end };
  const small = { ...kennel, code: 'A', size: 'small' }, medium = { ...kennel, code: 'B', size: 'medium' };
  const cat = { ...kennel, species_allowed: 'any', size: 'cat_condo' }, isolation = { ...kennel, size: 'isolation' };
  tx([{ species: 'dog', deceased: true }]); await expect(c.matchKennels(dates)).rejects.toThrow(/deceased/);
  tx([{ species: 'dog' }], [{ weight_kg: 20 }], [kennel, small, medium, cat, isolation]);
  await expect(c.matchKennels(dates)).resolves.toMatchObject({ size_tier: 'medium', kennels: [medium, kennel, isolation] });
  tx([{ species: 'cat' }], [], [{ ...medium, species_allowed: 'any' }, cat]);
  await expect(c.matchKennels({ ...dates, reservation_id: recordId })).resolves.toMatchObject({ size_tier: 'cat_condo', kennels: [cat, expect.objectContaining({ code: 'B' })] });
  tx([{ species: 'dog' }], [{ weight_kg: 5 }]); await expect(c.matchKennels(dates)).resolves.toMatchObject({ size_tier: 'small', kennels: [] });
  tx([{ species: 'dog' }], [{ weight_kg: 30 }]); await expect(c.matchKennels(dates)).resolves.toMatchObject({ size_tier: 'large' });
  tx([{ species: 'rabbit' }], [], [{ ...medium, species_allowed: 'any' }, { ...kennel, species_allowed: 'exotic' }]);
  await expect(c.matchKennels(dates)).resolves.toMatchObject({ size_tier: null, kennels: [expect.objectContaining({ species_allowed: 'exotic' }), expect.objectContaining({ species_allowed: 'any' })] });
  const db = tx(); db.direct.rows([kennel]); await expect(c.listKennels()).resolves.toEqual([kennel]);
  db.direct.rows([{ today: start }]); db.direct.rows([kennel, { ...kennel, active: false }]); db.direct.rows([]); db.direct.rows([]);
  db.direct.rows([{ checked_in: '1', arriving_today: '2', departing_today: '3', occupied_today: '1', blocked_today: '1' }]);
  await expect(c.calendar()).resolves.toMatchObject({ start, end: '2026-06-08', summary: { active_kennels: 1, available_today: 0, arriving_today: 2 } });
  db.direct.rows([{ today: start }]);
  await expect(c.calendar(start, start)).rejects.toThrow(/End date/);
});

test('reservations enforce patient, staff and housing eligibility on create and update', async () => {
  const input = { patient_id: relatedId, kennel_id: recordId, check_in_date: start, check_out_date: end };
  const pet = { id: relatedId, client_id: actor.id, species: 'dog', deceased: false }, weight = [{ weight_kg: 18 }];
  const reservation = { id: relatedId, status: 'reserved', version: 1, kennel_id: recordId, patient_id: relatedId, species: 'dog', today: start };
  tx([{ ...kennel, active: false }]); await expect(c.createReservation(actor, input)).rejects.toThrow(/inactive/);
  tx([kennel], [{ ...pet, deceased: true }]); await expect(c.createReservation(actor, input)).rejects.toThrow(/deceased/);
  tx([{ ...kennel, size: 'small' }], [pet], weight); await expect(c.createReservation(actor, input)).rejects.toThrow(/too small/);
  tx([kennel], [pet], weight, [{ today: start }], [{}]); await expect(c.createReservation(actor, input)).rejects.toThrow(/occupied by an inpatient/);
  tx([kennel], [pet], weight, [{ today: start }], [], []);
  await expect(c.createReservation(actor, { ...input, assigned_staff_id: actor.id })).rejects.toThrow(/active staff member/);
  tx([kennel], [pet], weight, [{ today: start }], [], [{ block_type: 'maintenance', starts_on: start, ends_on: end }]);
  await expect(c.createReservation(actor, input)).rejects.toThrow(/blocked for maintenance/);
  tx([kennel], [pet], weight, [{ today: start }], [], [], [reservation]); await expect(c.createReservation(actor, input)).resolves.toEqual(reservation);
  const update = { ...input, version: 1 };
  tx([{ ...reservation, version: 2 }]); await expect(c.updateReservation(actor, relatedId, update)).rejects.toThrow(/changed/);
  tx([{ ...reservation, status: 'checked_out' }]); await expect(c.updateReservation(actor, relatedId, update)).rejects.toThrow(/cannot be edited/);
  tx([reservation], [kennel], weight, [], [], [{ ...reservation, version: 2 }]);
  await expect(c.updateReservation(actor, relatedId, update)).resolves.toMatchObject({ version: 2 });
  tx([reservation], [kennel], weight, [], [], []); await expect(c.updateReservation(actor, relatedId, update)).rejects.toThrow(/changed/);
});

test('check-in refuses occupied kennels and valid board changes publish an update', async () => {
  const reservation = { id: relatedId, status: 'reserved', version: 1, kennel_id: recordId, patient_id: relatedId };
  const action = { version: 1, status: 'checked_in' };
  tx([{ ...reservation, status: 'cancelled' }]); await expect(c.updateStatus(actor, relatedId, action)).rejects.toThrow(/transition is not allowed/);
  tx([reservation], [kennel], [], [], [{}]); await expect(c.updateStatus(actor, relatedId, action)).rejects.toThrow(/Discharge the inpatient/);
  tx([reservation], [kennel], [], [], [], [{ patient: 'Milo' }]);
  await expect(c.updateStatus(actor, relatedId, action)).rejects.toThrow(/occupied by Milo/);
  const db = tx([reservation], [kennel], [], [], [], [], [{ ...reservation, status: 'checked_in', version: 2 }]);
  await expect(c.updateStatus(actor, relatedId, action)).resolves.toMatchObject({ status: 'checked_in', version: 2 });
  expect(db.query.mock.calls.some(([sql]) => sql.includes('pg_notify'))).toBe(true);
  tx([reservation], [{ ...reservation, status: 'cancelled' }]);
  await expect(c.updateStatus(actor, relatedId, { version: 1, status: 'cancelled', cancel_reason: 'No longer needed' })).resolves.toMatchObject({ status: 'cancelled' });
});
