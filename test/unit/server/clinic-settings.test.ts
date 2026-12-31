import { afterEach, expect, test, vi } from 'vitest';
import { lockClinicSettings } from '../../../server/clinic-availability.js';
import { ClinicSettingsController } from '../../../server/clinic-settings.js';
import { localStart, publishBoardChange } from '../../../server/scheduling.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/clinic-availability.js'), async original => ({ ...await original(), lockClinicSettings: vi.fn() }));
vi.mock(import('../../../server/scheduling.js'), async original => ({ ...await original(), localStart: vi.fn(), publishBoardChange: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
const controller = new ClinicSettingsController();
const user = staff();
const provider = { id: user.id, name: user.name, role: 'veterinarian', active: true };
const hours = Array.from({ length: 7 }, (_, weekday) => ({ weekday, is_closed: weekday === 0, open_time: '09:00', close_time: '17:00' }));
const closure = { id: recordId, closure_date: '2026-05-04', reason: 'Training' };
const room = { id: relatedId, name: 'Exam 1', kind: 'room', category: 'exam', active: true, notes: '' };
const type = { id: 'exam', name: 'Exam', duration_minutes: 30, provider_role: 'veterinarian', requires_technician: false,
  required_equipment_ids: [], online_provider_ids: [], eligible_provider_ids: [] };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const result of rows) db.rows(result);
  return db;
}

test('settings list current data, and hours must specify all seven weekdays with ordered open windows', async () => {
  tx(hours, [closure], [room], [type], [provider]);
  await expect(controller.list()).resolves.toEqual({ hours, closures: [closure], resources: [room], appointment_types: [type], online_staff: [provider] });
  expect(lockClinicSettings).toHaveBeenCalledWith(expect.anything());
  tx([], hours);
  await expect(controller.hours(user, { hours })).resolves.toEqual({ hours });
  expect(lockClinicSettings).toHaveBeenLastCalledWith(expect.anything(), true);
  expect(() => controller.hours(user, { hours: [...hours.slice(1), hours[1]] })).toThrow(/each weekday/);
  expect(() => controller.hours(user, { hours: [{ ...hours[0], is_closed: false, close_time: '08:00' }, ...hours.slice(1)] }))
    .toThrow(/later than opening/);
});

test('closures flag affected appointments, validate local half-day times and can be removed', async () => {
  tx([closure], [{ id: relatedId }]);
  await expect(controller.addClosure(user, closure)).resolves.toMatchObject({ flagged_appointments: [{ id: relatedId }] });
  expect(publishBoardChange).toHaveBeenCalledOnce();
  tx([closure]);
  await expect(controller.addClosure(user, { ...closure, all_day: false, start_time: '12:00', end_time: '14:00' })).resolves
    .toMatchObject({ flagged_appointments: [] });
  expect(localStart).toHaveBeenLastCalledWith(expect.anything(), closure.closure_date, '14:00');
  for (const change of [{ start_time: '12:00' }, { end_time: '14:00' }, { all_day: false },
    { all_day: false, start_time: '14:00' }, { all_day: false, start_time: '14:00', end_time: '12:00' }]) {
    expect(() => controller.addClosure(user, { ...closure, ...change })).toThrow(/partial-day closure/);
  }
  tx([closure]);
  await expect(controller.removeClosure(user, recordId)).resolves.toEqual({ deleted: true });
  tx();
  await expect(controller.removeClosure(user, recordId)).rejects.toThrow(/Clinic closure/);
});

test('resources protect assigned kinds and translate only recognized uniqueness conflicts', async () => {
  tx([room]);
  await expect(controller.addResource(user, { name: room.name, kind: room.kind })).resolves.toEqual(room);
  tx([room], [{ ...room, name: 'Exam 2' }]);
  await expect(controller.updateResource(user, room.id, { name: 'Exam 2' })).resolves.toMatchObject({ name: 'Exam 2' });
  tx([room], [{ in_use: true }]);
  await expect(controller.updateResource(user, room.id, { kind: 'equipment' })).rejects.toThrow(/cannot change kind/);
  tx([room], [{ in_use: false }], [{ ...room, kind: 'equipment' }]);
  await expect(controller.updateResource(user, room.id, { kind: 'equipment' })).resolves.toMatchObject({ kind: 'equipment' });
  for (const [constraint, pattern] of [['resource_location_name', /already exists/], ['other', /database failure/]] as const) {
    const db = tx();
    db.reject(Object.assign(new Error('database failure'), { constraint }));
    await expect(controller.addResource(user, room)).rejects.toThrow(pattern);
  }
});

test('appointment types maintain deduplicated equipment and validate online and eligible providers', async () => {
  tx([], [], [], [], [], [], [type]);
  await expect(controller.addType(user, type)).resolves.toEqual(type);
  const changed = { ...type, required_equipment_ids: [recordId, recordId], online_provider_ids: [relatedId], eligible_provider_ids: [relatedId] };
  const db = tx([type], [], [room], [], [], [provider], [], [], [provider], [], [], [changed]);
  await expect(controller.updateType(user, type.id, { required_equipment_ids: changed.required_equipment_ids,
    online_provider_ids: changed.online_provider_ids, eligible_provider_ids: changed.eligible_provider_ids })).resolves.toEqual(changed);
  expect(db.query.mock.calls.find(([sql]) => sql.startsWith('SELECT id FROM scheduling.resource'))?.[1]?.at(-1)).toEqual([recordId]);
  tx([type], [], [{ ...type, name: 'Wellness' }]);
  await expect(controller.updateType(user, type.id, { name: 'Wellness' })).resolves.toMatchObject({ name: 'Wellness' });
  tx([type], [], []);
  await expect(controller.updateType(user, type.id, { required_equipment_ids: [recordId] })).rejects.toThrow(/active equipment/);
  tx([type], [], []);
  await expect(controller.updateType(user, type.id, { online_provider_ids: [recordId] })).rejects.toThrow(/online providers/);
  for (const [input, available, message] of [
    [{ eligible_provider_ids: [relatedId] }, [], /active eligible staff/],
    [{ eligible_provider_ids: [relatedId] }, [{ role: 'technician' }], /primary provider role/],
    [{ requires_technician: true }, [{ role: 'technician' }], /two distinct/],
  ] as const) {
    const current = 'requires_technician' in input ? { ...type, provider_role: 'technician', eligible_provider_ids: [relatedId] } : type;
    tx([current], [], [...available]);
    await expect(controller.updateType(user, type.id, input)).rejects.toThrow(message);
  }
  const duplicate = tx();
  duplicate.reject(Object.assign(new Error(), { constraint: 'appointment_type_pkey' }));
  await expect(controller.addType(user, type)).rejects.toThrow(/type with that ID already exists/);
});
