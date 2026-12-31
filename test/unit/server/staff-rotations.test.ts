import { afterEach, expect, test, vi } from 'vitest';
import { flagAffectedAppointments } from '../../../server/roster.js';
import { scope } from '../../../server/db.js';
import { notifyShift } from '../../../server/shift-notifications.js';
import { StaffRotationsController } from '../../../server/staff-rotations.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/roster.js'), async actual => ({ ...await actual(), flagAffectedAppointments: vi.fn() }));
vi.mock(import('../../../server/shift-notifications.js'), () => ({ notifyShift: vi.fn() }));
const slot = { week_index: 0, weekday: 0, start_time: '09:00', end_time: '12:00', kind: 'shift', notes: '' };
const template = { id: recordId, name: 'Weekdays', cycle_weeks: 1, notes: 'Main desk', active: true, slots: [slot] };
const controller = new StaffRotationsController();
const user = staff();
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

test('rotations list templates and persist validated create, edit and remove operations', async () => {
  const db = mockPool({ auditRows: true });
  await expect(controller.list()).resolves.toEqual({ templates: [] });
  db.direct.rows([template]);
  await expect(controller.list()).resolves.toEqual({ templates: [template] });
  db.rows([]); db.rows([{ id: recordId }]); db.rows([]); db.rows([]); db.rows([template]);
  await expect(controller.create(user, template)).resolves.toEqual(template);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('jsonb_to_recordset'))?.[1]).toEqual([...scope, recordId, JSON.stringify([slot])]);
  const edited = { ...template, active: false };
  db.rows([]); db.rows([]); db.rows([template]); db.rows([]); db.rows([]); db.rows([]); db.rows([edited]);
  await expect(controller.update(user, recordId, { active: false })).resolves.toEqual(edited);
  db.rows([]); db.rows([{ id: recordId }]);
  await expect(controller.remove(user, recordId)).resolves.toEqual({ deleted: true });
});

test.each([
  [[{ ...slot, week_index: 1 }], /within the rotation cycle/],
  [[slot, { ...slot, start_time: '11:00' }], /cannot overlap/],
  [[{ ...slot, end_time: '08:00' }], /End time must be after/],
] as const)('rotation rejects invalid slots (%j)', async (slots, error) => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([{ id: recordId }]);
  await expect(async () => controller.create(user, { ...template, slots })).rejects.toThrow(error);
  expect(db.query.mock.calls.some(([sql]) => sql.includes('DELETE FROM scheduling.shift_rotation_slot'))).toBe(false);
});

test('rotation applies recurring slots, skips clashes and flags only days with newly created shifts', async () => {
  const db = mockPool({ auditRows: true });
  const onCall = { ...slot, weekday: 1, kind: 'on_call', notes: 'Phone' };
  db.rows([]); db.rows([{ ...template, slots: [slot, onCall] }]); db.rows([{ ...user, active: true }]);
  db.rows([{ id: recordId }]); db.rows([{ id: relatedId }]); db.rows([]); db.rows([]);
  vi.mocked(flagAffectedAppointments).mockResolvedValue([]);
  const start = '2026-05-04';
  await expect(controller.apply(user, recordId, { staff_id: user.id, start_date: start, weeks: 2 }))
    .resolves.toEqual({ created: 2, skipped: 2, flagged_appointments: [] });
  expect(vi.mocked(notifyShift).mock.calls.map(args => args.at(-1))).toEqual([
    expect.stringContaining('shift on 2026-05-04'), expect.stringContaining('on call on 2026-05-05'),
  ]);
  expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO scheduling.staff_shift')).map(([, args]) => args?.slice(3)))
    .toEqual(['2026-05-04', '2026-05-05', '2026-05-11', '2026-05-12']
      .map((day, i) => [day, '09:00', '12:00', i % 2 ? 'on_call' : 'shift', i % 2 ? 'Phone' : 'Main desk']));
  expect(vi.mocked(flagAffectedAppointments).mock.calls.map(args => args[3])).toEqual([start, '2026-05-05']);
});

test.each([[false, [], /inactive shift rotation/], [true, [{ ...user, active: false }], /inactive staff member/], [true, [], /Staff member not found/]] as const)(
  'rotation rejects an unavailable template or staff member', async (active, members, error) => {
    const db = mockPool({ auditRows: true });
    db.rows([]); db.rows([{ ...template, active }]); db.rows([...members]);
    await expect(controller.apply(user, recordId, { staff_id: user.id, start_date: '2026-05-04', weeks: 1 })).rejects.toThrow(error);
    expect(notifyShift).not.toHaveBeenCalled();
  });
