import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MyRosterController, OnCallRotaController } from '../../../server/on-call-rota.js';
import { clinicToday, flagAffectedAppointments } from '../../../server/roster.js';
import { notifyShift } from '../../../server/shift-notifications.js';
import { insertRotatedShift, lockSchedulingStaff } from '../../../server/staff-rotations.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/roster.js'), async original => ({
  ...await original(), clinicToday: vi.fn(), flagAffectedAppointments: vi.fn(),
}));
vi.mock(import('../../../server/staff-rotations.js'), async original => ({
  ...await original(), insertRotatedShift: vi.fn(), lockSchedulingStaff: vi.fn(),
}));
vi.mock(import('../../../server/shift-notifications.js'), async original => ({ ...await original(), notifyShift: vi.fn() }));

const rota = new OnCallRotaController();
const roster = new MyRosterController();
const user = staff();
const today = '2026-05-04';
const tomorrow = '2026-05-05';
const members = [user, { id: relatedId, name: 'Backup vet' }].map(member => ({ id: member.id, name: member.name, active: true }));
const window = { start_time: '09:00', end_time: '12:00', tier: 'primary' };
const assign = { ...window, shift_date: today, staff_id: user.id };
const assignment = { ...assign, id: recordId, staff_active: true, has_time_off_conflict: false,
  shift_id: relatedId, acknowledged_at: null, escalation_notes: 'Existing' };
const rotation = { ...window, id: recordId, name: 'Weekdays', staff_ids: members.map(m => m.id), rotation_days: 1, notes: '', active: true };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
beforeEach(() => {
  vi.mocked(clinicToday).mockResolvedValue(today);
  vi.mocked(lockSchedulingStaff).mockResolvedValue(new Map(members.map(m => [m.id, m])));
  vi.mocked(flagAffectedAppointments).mockResolvedValue([]);
  vi.mocked(insertRotatedShift).mockResolvedValue({ id: relatedId });
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('rota and personal roster list warnings, scope assignments and count unread notifications', async () => {
  const db = mockPool();
  db.direct.rows([rotation]);
  db.direct.rows([assignment, { ...assignment, staff_active: false }, { ...assignment, has_time_off_conflict: true }]);
  const absent = undefined as unknown as string;
  await expect(rota.list(absent, absent)).resolves.toMatchObject({
    start: today, end: '2026-05-18', rotations: [rotation], assignments: [
      { availability_warning: null }, { availability_warning: expect.stringContaining('inactive') },
      { availability_warning: expect.stringContaining('time off') },
    ],
  });
  db.direct.rows([]); db.direct.rows([]); db.direct.rows([{ read_at: null }, { read_at: new Date() }]);
  await expect(roster.list(user, today, tomorrow)).resolves.toMatchObject({ unread_count: 1, shifts: [], assignments: [] });
  expect(db.direct.query.mock.calls[3]?.[1]?.at(-1)).toBe(user.id);
  await expect(rota.list(tomorrow, today)).rejects.toThrow(/on or after/);
  await expect(rota.list(today, '2026-09-01')).rejects.toThrow(/93 days/);
  await expect(roster.readAll(user)).resolves.toEqual({ unread_count: 0 });
  db.direct.rows([{ id: recordId, read_at: new Date() }]);
  await expect(roster.read(user, recordId)).resolves.toMatchObject({ id: recordId });
  await expect(roster.read(user, recordId)).rejects.toThrow(/Shift notification/);
});

test('rotation validates members and generates only unscheduled days', async () => {
  tx([rotation]);
  await expect(rota.createRotation(user, rotation)).resolves.toEqual(rotation);
  await expect(rota.createRotation(user, { ...rotation, staff_ids: [user.id, user.id] })).rejects.toThrow(/only once/);
  await expect(rota.createRotation(user, { ...rotation, end_time: '08:00' })).rejects.toThrow(/after start/);
  tx([rotation]);
  await expect(rota.removeRotation(user, recordId)).resolves.toEqual({ deleted: true });
  tx();
  await expect(rota.removeRotation(user, recordId)).rejects.toThrow(/rotation/);
  tx([{ ...rotation, active: false }]);
  await expect(rota.generate(user, recordId, { start_date: today, end_date: tomorrow })).rejects.toThrow(/inactive/);
  tx([rotation], [{ shift_date: today }], [{ id: recordId }], [{ ...assignment, staff_id: relatedId }]);
  await expect(rota.generate(user, recordId, { start_date: today, end_date: tomorrow }))
    .resolves.toMatchObject({ created: 1, skipped: 1, assignments: [{ staff_id: relatedId }] });
  expect(insertRotatedShift).toHaveBeenCalledWith(expect.anything(), relatedId, tomorrow, expect.objectContaining({ kind: 'on_call' }));
});

test('assign rejects clashes; handoff resets acknowledgement and checks stale or unavailable assignments', async () => {
  tx([{ id: recordId }], [assignment]);
  await expect(rota.assign(user, assign)).resolves.toMatchObject({ staff_id: user.id });
  const rotations = await vi.importActual<typeof import('../../../server/staff-rotations.js')>('../../../server/staff-rotations.js');
  vi.mocked(insertRotatedShift).mockImplementationOnce(rotations.insertRotatedShift);
  tx();
  await expect(rota.assign(user, assign)).rejects.toThrow(/already has work/);
  await expect(rota.assign(user, { ...assign, end_time: '08:00' })).rejects.toThrow(/after start/);
  const moved = { ...assignment, staff_id: relatedId };
  const db = tx([assignment], [assignment], [], [], [], [moved]);
  await expect(rota.reassign(user, recordId, { staff_id: relatedId })).resolves.toMatchObject({ staff_id: relatedId });
  expect(db.query.mock.calls.some(([sql]) => sql.includes('acknowledged_at=NULL'))).toBe(true);
  expect(notifyShift).toHaveBeenCalledWith(expect.anything(), user.id, relatedId, relatedId, today,
    'on_call_assigned', 'On-call duty assigned', expect.any(String));
  tx([assignment], [moved]);
  await expect(rota.reassign(user, recordId, { staff_id: relatedId })).rejects.toThrow(/has changed/);
  tx([assignment], [assignment]);
  await expect(rota.reassign(user, recordId, { staff_id: user.id })).rejects.toThrow(/different staff member/);
  tx([assignment], [assignment], [{ has_leave: true }]);
  await expect(rota.reassign(user, recordId, { staff_id: relatedId, escalation_notes: 'Call first' })).rejects.toThrow(/time off/);
});

test('acknowledgement belongs to the assigned employee and is idempotent', async () => {
  const acknowledged = { ...assignment, acknowledged_at: new Date() };
  tx([assignment], [assignment], [], [acknowledged]);
  await expect(rota.acknowledge(user, recordId)).resolves.toMatchObject(acknowledged);
  const db = tx([assignment], [acknowledged]);
  await expect(rota.acknowledge(user, recordId)).resolves.toMatchObject(acknowledged);
  expect(db.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE'))).toBe(false);
  tx([assignment], [{ ...assignment, staff_id: relatedId }]);
  await expect(rota.acknowledge(user, recordId)).rejects.toThrow(/assigned employee/);
});
