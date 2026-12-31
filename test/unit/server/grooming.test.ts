import { afterEach, expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { GroomingController } from '../../../server/grooming.js';
import { localStart } from '../../../server/scheduling.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/scheduling.js'), async actual => ({ ...await actual(), localStart: vi.fn() }));
const controller = new GroomingController();
const user = staff();
const booking = { patient_id: recordId, groomer_staff_id: user.id, service_id: relatedId, date: '2026-05-04', time: '10:00' };
const pet = { client_id: relatedId, species: 'Dog', deceased: false };
const service = { active: true, species_allowed: 'dog', default_duration_min: 45 };
const current = { id: recordId, status: 'scheduled', version: 1, service_id: relatedId, patient_id: recordId };
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

test('grooming reads scoped lists and saves services with action-specific audit', async () => {
  const db = mockPool({ auditRows: true });
  db.direct.rows([service]); db.direct.rows([]); db.direct.rows([{ id: user.id }]);
  await expect(controller.services()).resolves.toEqual([service]);
  await expect(controller.day(booking.date)).resolves.toEqual([]);
  expect(db.direct.query.mock.calls[1][1]).toEqual([...scope, booking.date]);
  await expect(controller.groomers()).resolves.toEqual([{ id: user.id }]);
  db.rows([]); db.rows([{ id: relatedId }]);
  await expect(controller.addService(user, { name: 'Trim', default_duration_min: 45, price_minor: 2000 })).resolves.toEqual({ id: relatedId });
  db.rows([]); db.rows([{ id: relatedId, active: false }]);
  await expect(controller.editService(user, relatedId, { active: false })).resolves.toEqual({ id: relatedId, active: false });
  expect(db.query.mock.calls.flatMap(([, args]) => args ?? [])).toEqual(expect.arrayContaining(['grooming.service_created', 'grooming.service_updated']));
});

test('grooming uses the service duration by default and permits retaining an inactive service', async () => {
  const db = mockPool({ auditRows: true });
  const start = new Date('2026-05-04T10:00:00Z');
  vi.mocked(localStart).mockResolvedValue(start);
  db.rows([]); db.rows([pet]); db.rows([service]); db.rows([{ id: user.id }]); db.rows([current]);
  await expect(controller.book(user, booking)).resolves.toEqual(current);
  expect(db.query.mock.calls[4][1]?.slice(6, 8)).toEqual([start, 45]);
  db.rows([]); db.rows([current]); db.rows([pet]); db.rows([{ ...service, active: false, species_allowed: '' }]);
  db.rows([{ id: user.id }]); db.rows([{ ...current, version: 2 }]);
  await expect(controller.edit(user, recordId, { ...booking, version: 1, duration_min: 60 })).resolves.toMatchObject({ version: 2 });
  expect(db.query.mock.calls.find(([sql]) => sql.includes('SET groomer_staff_id'))?.[1]?.slice(5, 7)).toEqual([start, 60]);
});

test.each([
  [{ ...pet, deceased: true }, service, [], /deceased patient/],
  [pet, { ...service, active: false }, [], /active grooming service/],
  [pet, { ...service, species_allowed: 'cat' }, [], /patient’s species/],
  [pet, service, [], /active staff member/],
] as const)('grooming rejects ineligible booking details', async (patient, offering, groomers, error) => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([patient]); db.rows([offering]); db.rows([...groomers]);
  await expect(controller.book(user, booking)).rejects.toThrow(error);
  expect(localStart).not.toHaveBeenCalled();
});

test.each([
  [{ ...current, version: 2 }, /unchanged, scheduled/],
  [{ ...current, status: 'checked_in' }, /unchanged, scheduled/],
  [{ ...current, patient_id: relatedId }, /change the patient/],
  [current, /appointment changed/],
] as const)('grooming rejects edits that violate booking identity or version', async (row, error) => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([row]); db.rows([pet]); db.rows([service]); db.rows([{ id: user.id }]); db.rows([]);
  await expect(controller.edit(user, recordId, { ...booking, version: 1 })).rejects.toThrow(error);
});

test('grooming status advances by one step or cancels with a reason', async () => {
  const db = mockPool({ auditRows: true });
  for (const [status, reason] of [['checked_in', ''], ['cancelled', 'Owner request']]) {
    db.rows([]); db.rows([current]); db.rows([{ ...current, status }]);
    await expect(controller.transition(user, recordId, { version: 1, status, cancel_reason: reason || undefined })).resolves.toMatchObject({ status });
    expect(db.query.mock.calls.at(-3)?.[1]).toEqual([...scope, recordId, status, reason]);
  }
});

test.each([
  [current, 'bathing', 1, /status change is not available/],
  [{ ...current, status: 'cancelled' }, 'checked_in', 1, /status change is not available/],
  [{ ...current, status: 'picked_up' }, 'checked_in', 1, /status change is not available/],
  [current, 'checked_in', 2, /appointment changed/],
  [current, 'cancelled', 1, /cancellation reason/],
] as const)('grooming rejects stale or invalid status changes', async (row, status, version, error) => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([row]);
  await expect(async () => controller.transition(user, recordId, { status, version })).rejects.toThrow(error);
});

test.each([['23P01', /overlapping/], ['23505', /same|already exists/]] as const)('grooming translates database conflict %s', async (code, error) => {
  const db = mockPool({ auditRows: true });
  db.reject(Object.assign(new Error('constraint'), { code }));
  await expect(controller.editService(user, relatedId, { active: false })).rejects.toThrow(error);
});
