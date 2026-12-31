import { afterEach, expect, test, vi } from 'vitest';
import { ShiftSwapsController, StaffCredentialsController, TimeClockController, TimeOffRequestsController } from '../../../server/staff-workforce.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/auth.js'), async original => ({ ...await original(), auditPermissionDenied: vi.fn() }));
vi.mock(import('../../../server/roster.js'), async original => ({ ...await original(), flagAffectedAppointments: vi.fn().mockResolvedValue([]) }));
vi.mock(import('../../../server/shift-notifications.js'), async original => ({ ...await original(), notifyShift: vi.fn() }));

const credentials = new StaffCredentialsController(), leave = new TimeOffRequestsController(), swaps = new ShiftSwapsController(), clock = new TimeClockController();
const actor = { ...staff() }, manager = staff({ permissions: ['staff.read', 'schedules.manage'] });
const date = '2026-06-01', window = { start_date: date, end_date: date, start_time: '08:00', end_time: '18:00' };
const request = { ...window, id: recordId, status: 'pending', staff_id: actor.id };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

test('credentials are scoped by staff and validate expiration and normalized skills', async () => {
  const db = tx();
  await expect(credentials.list(actor, relatedId)).rejects.toThrow(/own records/);
  await expect(credentials.list(actor, undefined)).resolves.toEqual({ credentials: [], skills: [] });
  await expect(credentials.alerts(manager, '14')).resolves.toEqual({ alerts: [] });
  expect(db.direct.query.mock.lastCall?.[1]?.slice(2)).toEqual([null, 14, true]);
  const input = { staff_id: actor.id, credential_type: 'license', title: 'License', issued_on: date };
  await expect(credentials.create(actor, { ...input, expires_on: '2025-01-01' })).rejects.toThrow(/Expiry date/);
  tx(); await expect(credentials.create(actor, input)).rejects.toThrow(/Staff member/);
  const row = { ...input, id: recordId };
  tx([actor], [row]); await expect(credentials.create(actor, input)).resolves.toEqual(row);
  tx([row], [{ ...row, title: 'Renewed' }]); await expect(credentials.update(actor, recordId, { title: 'Renewed' })).resolves.toMatchObject({ title: 'Renewed' });
  tx([row]); await expect(credentials.remove(actor, recordId)).resolves.toEqual({ deleted: true });
  tx([actor]); await expect(credentials.skills(actor, actor.id, { skills: ['  Basic  dental ', 'basic dental', 'X-Ray'] }))
    .resolves.toEqual({ skills: ['basic dental', 'x-ray'] });
  tx([actor]); await expect(credentials.skills(actor, actor.id, { skills: [] })).resolves.toEqual({ skills: [] });
});

test('time off can be requested, approved or cancelled by its owner', async () => {
  tx(); await expect(leave.list(actor)).resolves.toEqual({ requests: [] });
  await expect(leave.create(actor, { ...window, end_time: '07:00' })).rejects.toThrow(/End time/);
  await expect(leave.create(actor, { ...window, staff_id: relatedId })).rejects.toThrow(/own records/);
  tx([actor], [request]); await expect(leave.create(actor, window)).resolves.toEqual(request);
  tx([request], [{ ...request, status: 'cancelled' }]); await expect(leave.cancel(actor, recordId)).resolves.toMatchObject({ status: 'cancelled' });
  tx([{ ...request, staff_id: relatedId }]); await expect(leave.cancel(actor, recordId)).rejects.toThrow(/requester or a manager/);
  tx([{ ...request, status: 'approved' }]); await expect(leave.decide(manager, recordId, { decision: 'denied' })).rejects.toThrow(/already been resolved/);
  tx([request], [actor], [{ id: relatedId, shift_date: date }], [{ ...request, status: 'approved' }]);
  await expect(leave.decide(manager, recordId, { decision: 'approved' })).resolves.toMatchObject({ status: 'approved', flagged_appointments: [] });
  tx([request], [actor]).reject({ code: '23P01' });
  await expect(leave.decide(manager, recordId, { decision: 'approved' })).rejects.toThrow(/overlaps an existing roster entry/);
});

test('shift swap requests validate staff assignments and can be declined', async () => {
  const target = { id: relatedId, name: 'Other' }, input = { target_staff_id: relatedId, requester_shift_id: recordId };
  const swap = { ...input, id: recordId, requester_id: actor.id, status: 'pending' };
  tx(); await expect(swaps.list(manager)).resolves.toEqual({ requests: [] });
  await expect(swaps.create(actor, { ...input, target_staff_id: actor.id })).rejects.toThrow(/another staff/);
  tx([actor, target], []); await expect(swaps.create(actor, input)).rejects.toThrow(/working shift/);
  tx([actor, target], [{ id: recordId, staff_id: actor.id, shift_date: date, start_time: '08:00', end_time: '18:00' }], [swap]);
  await expect(swaps.create(actor, input)).resolves.toEqual(swap);
  tx([swap], [{ ...swap, status: 'denied' }]);
  await expect(swaps.decide(manager, recordId, { decision: 'denied' })).resolves.toMatchObject({ status: 'denied' });
  tx([swap], [{ ...swap, status: 'cancelled' }]); await expect(swaps.cancel(actor, recordId)).resolves.toMatchObject({ status: 'cancelled' });
});

test('swap approval revalidates shift membership, timing and leave before transferring coverage', async () => {
  const target = { id: relatedId, name: 'Other' }, shift = { id: recordId, staff_id: actor.id, shift_date: date, start_time: '08:00', end_time: '18:00' };
  const reciprocal = { ...shift, id: relatedId, staff_id: target.id, shift_date: '2026-06-02' };
  const requested = { id: recordId, requester_id: actor.id, target_staff_id: relatedId, status: 'pending', requester_shift_id: shift.id,
    target_shift_id: reciprocal.id, target_shift_required: true, requester_shift_date: date, requester_start_time: '08:00', requester_end_time: '18:00',
    target_shift_date: reciprocal.shift_date, target_start_time: '08:00', target_end_time: '18:00' };
  const approve = () => swaps.decide(manager, recordId, { decision: 'approved' });
  tx([requested], [actor, target], [shift], [requested]); await expect(approve()).rejects.toThrow(/no longer available/);
  tx([requested], [actor, target], [shift, { ...reciprocal, end_time: '17:00' }], [requested]); await expect(approve()).rejects.toThrow(/rescheduled/);
  tx([requested], [actor, target], [shift, reciprocal], [requested], [{}]); await expect(approve()).rejects.toThrow(/approved time off/);
  const db = tx([requested], [actor, target], [shift, reciprocal], [requested], [], [], [], [{ ...requested, status: 'approved' }]);
  await expect(approve()).resolves.toMatchObject({ status: 'approved', flagged_appointments: [] });
  expect(db.query.mock.calls.find(([sql]) => sql.includes('UPDATE scheduling.staff_shift'))?.[1]?.slice(2))
    .toEqual([[shift.id, reciprocal.id], shift.id, target.id, actor.id]);
});

test('time clock guards invalid transitions and exports completed payroll entries only', async () => {
  const entry = { id: recordId }, response = mockResponse();
  const res = Object.assign(response.res, { attachment: vi.fn().mockReturnThis() });
  await expect(clock.list(actor, { all: 'true' })).rejects.toThrow(/own time entries/);
  tx(); await expect(clock.list(actor, {})).resolves.toEqual({ entries: [], active: null });
  const db = tx(); db.direct.rows([entry]); db.direct.rows([entry]);
  await expect(clock.list(manager, { all: 'true' })).resolves.toEqual({ entries: [entry], active: entry });
  tx([entry]); await expect(clock.clockIn(actor, undefined)).resolves.toEqual(entry);
  tx(); await expect(clock.clockIn(actor, {})).rejects.toThrow(/already clocked in/);
  for (const [method, message] of [['breakStart', /Clock in/], ['breakEnd', /not on a break/], ['clockOut', /not clocked in/]] as const) {
    tx(); await expect(clock[method](actor)).rejects.toThrow(message);
    tx([entry]); await expect(clock[method](actor)).resolves.toEqual(entry);
  }
  const range = { start: date, end: date };
  await expect(clock.export(actor, range, res)).rejects.toThrow(/permission/);
  const exported = tx();
  exported.direct.rows([{ clock_out_at: null }, { staff_name: 'Employee', staff_role: 'technician', work_date: date,
    clock_in_at: new Date(date), clock_out_at: new Date(date + 'T08:00:00Z'), break_seconds: 1800, net_hours: 7.5, notes: 'Shift' }]);
  exported.direct.rows([{ id: recordId }]);
  await clock.export(manager, range, res);
  expect(response.send.mock.lastCall?.[0]).toContain(',"30","7.5000","Shift"');
});
