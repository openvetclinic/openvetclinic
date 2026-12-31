// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { api, attendanceApi, type StaffCredential, type StaffMember } from '../../../web/api.js';
import { AttendanceWorkspace, ClientAttendance } from '../../../web/attendance.js';
import { CredentialAlerts, StaffCredentialsDialog } from '../../../web/staff-credentials.js';
import { clinic, day, staff, time } from './batch-fixtures.js';
import { button, click, deferred, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn(),
  attendanceApi: { policy: vi.fn(), events: vi.fn(), savePolicy: vi.fn(), client: vi.fn(), waive: vi.fn() },
}));
const request = vi.mocked(api), attendance = vi.mocked(attendanceApi);
beforeEach(() => { request.mockReset(); Object.values(attendance).forEach(mock => mock.mockReset()); });

test('attendance loads policy and rows, validates edits, and refreshes successful waivers', async () => {
  const policy = { late_cancel_window_hours: 24, no_show_fee_cents: 500, late_cancel_fee_cents: 0 };
  const event = { id: 'a', kind: 'no_show', client: 'Owner', patient: 'Milo', occurred_at: time, hours_before_start: 0,
    fee_cents: 500, fee_status: 'assessed' };
  attendance.policy.mockResolvedValue(policy);
  attendance.events.mockResolvedValueOnce([event, { ...event, id: 'b', kind: 'late_cancel', fee_status: 'waived', waive_reason: 'Courtesy' }] as never)
    .mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Events unavailable'));
  attendance.savePolicy.mockRejectedValueOnce(new Error('Policy failed')).mockResolvedValueOnce(policy);
  attendance.waive.mockRejectedValueOnce(new Error('Waive failed')).mockResolvedValueOnce({} as never);
  const privileged = staff('reminders.manage','appointments.status','billing.override');
  const view = render(<AttendanceWorkspace clinic={clinic} user={privileged} />);
  expect(view.container.textContent).toContain('Loading attendance policy');
  await settle();
  get<HTMLInputElement>(view.container, '[name=no_show_fee]').value = '12.34';
  await submit(view.container); expect(view.container.textContent).toContain('Policy failed');
  await submit(view.container);
  expect(attendance.savePolicy).toHaveBeenLastCalledWith({ ...policy, no_show_fee_cents: 1234 });
  await click(button(view.container, 'Waive fee'));
  await click(button(view.container, 'Cancel'));
  await click(button(view.container, 'Waive fee'));
  const row = get(view.container, 'tbody tr');
  get<HTMLInputElement>(row, 'input').value = 'Courtesy';
  await submit(row); expect(view.container.textContent).toContain('Waive failed');
  await submit(row); expect(attendance.waive).toHaveBeenLastCalledWith('a', 'Courtesy');
  expect(view.container.textContent).toContain('No no-show or late-cancel events');
  view.rerender(<AttendanceWorkspace clinic={clinic} user={staff()} />);
  expect(view.container.textContent).toContain('Late-cancel window: 24 hours');
  await click(button(view.container, 'Refresh events')); expect(view.container.textContent).toContain('Events unavailable');
});

test('client attendance distinguishes unreachable history and singular counts', async () => {
  attendance.client.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce({ no_show_count: 1, late_cancel_count: 1,
    total_assessed_fee_cents: '0', events: [] } as never);
  const view = render(<ClientAttendance clientId="a" clinic={clinic} user={staff()} />);
  await settle(); expect(view.container.textContent).toContain('Unavailable');
  view.rerender(<ClientAttendance clientId="b" clinic={clinic} user={staff()} />);
  await settle(); expect(view.container.textContent).toContain('1 no-show · 1 late cancellation');
});

test('credential dialog supports add, edit, delete and normalized skills with errors', async () => {
  const credential = { id: 'c', title: 'License', credential_type: 'license', credential_number: '123', issuing_authority: 'Board',
    issued_on: day, expires_on: day, notes: 'Note' } as StaffCredential;
  const props = { member: { id: 'u', name: 'Vet' } as StaffMember, credentials: [credential], skills: ['Surgery'], onClose: vi.fn(), onSaved: vi.fn() };
  request.mockRejectedValueOnce(new Error('Duplicate')).mockResolvedValue({});
  const view = render(<StaffCredentialsDialog {...props} canManage={false} credentials={[]} skills={[]} />);
  expect(view.container.textContent).toContain('None listed');
  expect(view.container.textContent).toContain('No credentials recorded');
  view.rerender(<StaffCredentialsDialog {...props} canManage />);
  const clickName = (name: string) => click(button(view.container, name));
  await clickName('Add credential'); await clickName('Cancel');
  await clickName('Add credential');
  get<HTMLInputElement>(view.container, '[name=title]').value = 'New';
  await submit(view.container); expect(view.container.textContent).toContain('Duplicate');
  await submit(view.container);
  expect(request).toHaveBeenLastCalledWith('staff-credentials','POST',expect.objectContaining({ staff_id: 'u', issued_on: null, title: 'New' }));
  await clickName('Edit License'); await submit(view.container);
  expect(request).toHaveBeenLastCalledWith('staff-credentials/c','PATCH',expect.objectContaining({ expires_on: day }));
  await clickName('Remove License'); await clickName('Cancel');
  await clickName('Remove License'); await clickName('Confirm removal');
  expect(request).toHaveBeenLastCalledWith('staff-credentials/c','DELETE');
  get<HTMLInputElement>(view.container, '[name=skills]').value = ' Surgery, , Dental ';
  await submit(view.container);
  expect(request).toHaveBeenLastCalledWith('staff-credentials/skills/u','PUT',{ skills: ['Surgery','Dental'] });
});

test('credential alerts report expired and upcoming credentials and refresh errors', async () => {
  request.mockResolvedValueOnce({ alerts: [{ id: 'a', staff_name: 'Vet', title: 'License', alert_status: 'expired', expires_on: day },
    { id: 'b', staff_name: 'Vet', title: 'Certificate', alert_status: 'upcoming' }] }).mockRejectedValueOnce(new Error('Alerts unavailable'));
  const view = render(<CredentialAlerts />);
  await settle(); expect(view.container.textContent).toContain('License — Expired');
  expect(view.container.textContent).toContain('Certificate — Expires');
  view.rerender(<CredentialAlerts revision={1} />); await settle();
  expect(view.container.textContent).toContain('Alerts unavailable');
});
test('client attendance waives fees and refreshes plural totals while unavailable policies report an error', async () => {
  attendance.policy.mockRejectedValueOnce(new Error('Policy unavailable'));
  attendance.events.mockResolvedValueOnce([]);
  const workspace = render(<AttendanceWorkspace clinic={clinic} />);
  await settle(); expect(workspace.container.textContent).toContain('Policy unavailable');
  const row = { id: 'a', kind: 'late_cancel', patient: 'Milo', occurred_at: time, hours_before_start: 1, fee_cents: 500, fee_status: 'assessed' };
  attendance.client.mockResolvedValueOnce({ no_show_count: 2, late_cancel_count: 2, total_assessed_fee_cents: '500', events: [row] } as never)
    .mockResolvedValueOnce({ no_show_count: 2, late_cancel_count: 2, total_assessed_fee_cents: '0', events: [] } as never);
  attendance.waive.mockResolvedValueOnce({} as never);
  const view = render(<ClientAttendance clientId="c" clinic={clinic} user={staff('appointments.status','billing.override')} />);
  await settle(); expect(view.container.textContent).toContain('2 no-shows · 2 late cancellations');
  await click(button(view.container, 'Waive fee'));
  await submit(view.container);
  expect(attendance.client).toHaveBeenCalledTimes(2);
  expect(view.container.textContent).toContain('No no-show or late-cancel events');
});

test('attendance ignores stale history responses and shows disabled cancellation rules and invoiced fees', async () => {
  const first = deferred<Awaited<ReturnType<typeof attendanceApi.client>>>();
  const second = deferred<Awaited<ReturnType<typeof attendanceApi.client>>>();
  const events = [{ id: 'a', kind: 'no_show', patient: 'Milo', client: 'Owner', occurred_at: time,
    hours_before_start: 0, fee_cents: 500, fee_status: 'invoiced' }];
  attendance.policy.mockResolvedValueOnce({ late_cancel_window_hours: 0, no_show_fee_cents: 0, late_cancel_fee_cents: 0 });
  attendance.events.mockResolvedValueOnce(events as never);
  attendance.client.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValueOnce({
    events: [], late_cancel_count: 0, no_show_count: 0, total_assessed_fee_cents: 0,
  });
  const workspace = render(<AttendanceWorkspace clinic={clinic} user={staff()} />);
  await settle();
  expect(workspace.container.textContent).toContain('Late-cancel window disabled');
  expect(workspace.container.textContent).toContain('Invoiced');
  const history = render(<ClientAttendance clinic={clinic} clientId="old" />);
  history.rerender(<ClientAttendance clinic={clinic} clientId="also-old" />);
  history.rerender(<ClientAttendance clinic={clinic} clientId="new" />);
  await act(async () => {
    first.resolve({ events: events as never, late_cancel_count: 0, no_show_count: 1, total_assessed_fee_cents: 500 });
    second.reject(new Error('Old failure'));
  });
  expect(history.container.textContent).toContain('0 no-shows');
  expect(history.container.textContent).not.toMatch(/Milo|Old failure/);
});
