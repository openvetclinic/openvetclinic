// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { api, type Appointment, type MyRosterResponse } from '../../../web/api.js';
import { Overview } from '../../../web/overview.js';
import { PersonalRoster, useMyRoster } from '../../../web/personal-roster.js';
import { clinic, day, staff } from './batch-fixtures.js';
import { button, click, deferred, fireEvent, render, renderHook, settle, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
vi.mock(import('../../../web/schedule.js'), () => ({ AppointmentTable: () => <p>Appointment table</p> }));
const request = vi.mocked(api);
beforeEach(() => request.mockReset());

test('my roster refreshes on focus, polling and demand while ignoring stale requests', async () => {
  vi.useFakeTimers();
  const stale = deferred<unknown>();
  request.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce({ shifts: [] }).mockResolvedValueOnce({ shifts: [1] });
  const hook = renderHook(section => useMyRoster(staff(), section), 'roster');
  const signal = request.mock.calls[0][3]?.signal;
  await fireEvent(window, new Event('focus'));
  await act(async () => stale.resolve({ shifts: ['stale'] }));
  expect(signal?.aborted).toBe(true);
  expect(hook.current.error).toBe('Offline');
  await tick(60_000);
  expect(hook.current).toMatchObject({ data: { shifts: [] }, error: '' });
  act(hook.current.refresh); await settle();
  expect(hook.current.data).toEqual({ shifts: [1] });
  expect(request.mock.lastCall?.[3]).toMatchObject({ passive: true, expectedStaff: 'u' });
});

test('personal roster shows duty and notification states and posts updates', async () => {
  const refresh = vi.fn(), user = staff();
  const pending = deferred<unknown>();
  request.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('Unable to mark')).mockResolvedValueOnce({});
  const roster = { error: '', refresh };
  const view = render(<PersonalRoster user={user} roster={{ ...roster, data: undefined }} />);
  expect(view.container.textContent).toContain('Loading your roster');
  const empty: MyRosterResponse = { today: day, start: day, end: day, shifts: [], assignments: [], notifications: [], unread_count: 0 };
  view.rerender(<PersonalRoster user={user} roster={{ ...roster, data: empty }} />);
  expect(view.container.textContent).toContain('No roster entries');
  const shift = { shift_date: day, start_time: '09:00', end_time: '17:00', kind: 'shift', notes: 'Shift note' };
  const duty = { tier: 'primary', staff_id: user.id, escalation_notes: 'Escalate', acknowledged_at: null };
  const data = { ...empty, shifts: [1, 2, 3, 4, 5].map(i => ({ id: 's' + i, ...shift })),
    assignments: [{ ...duty, id: 'd1', shift_id: 's1' }, { ...duty, shift_id: 's2', tier: 'backup', availability_warning: 'Unavailable' },
      { ...duty, shift_id: 's3', acknowledged_at: day }, { ...duty, shift_id: 's4', staff_id: 'other' }],
    unread_count: 1, notifications: [{ id: 'n', title: 'Moved', body: 'New shift', shift_date: day },
      { id: 'old', title: 'Old', read_at: day, shift_date: day }],
  } as unknown as MyRosterResponse;
  view.rerender(<PersonalRoster user={user} roster={{ ...roster, data }} />);
  for (const word of ['Escalate', 'Backup on call', 'Unavailable', 'Acknowledged', 'Awaiting acknowledgement', 'Shift note', 'Unread']) expect(view.container.textContent).toContain(word);
  await click(button(view.container, 'Acknowledge'));
  expect(button(view.container, 'Mark read').disabled).toBe(true);
  await act(async () => pending.resolve({}));
  expect(request).toHaveBeenLastCalledWith('on-call-rota/assignments/d1/acknowledge', 'POST', undefined, { expectedStaff: 'u' });
  await click(button(view.container, 'Mark read'));
  expect(view.container.textContent).toContain('Unable to mark');
  await click(button(view.container, 'Mark all read'));
  expect(request).toHaveBeenLastCalledWith('my-roster/notifications/read-all', 'POST', undefined, { expectedStaff: 'u' });
  expect(refresh).toHaveBeenCalledTimes(2);
});

test('overview gates queues, renders census and overdue tasks, and handles feed failure', async () => {
  const props = { clinic, rows: [{ id: 'a' }] as Appointment[], pending: false, unavailable: false, onChange: vi.fn(), revision: 0, connection: 'live' };
  request.mockImplementation(async path => {
    if (path === 'board/on-site') return { patients: ['lobby','exam','treatment','boarding','boarding'].map((area,i) => ({ area, kind: i === 4 ? 'inpatient' : 'appointment' })) } as never;
    return [{ id: 't', title: 'Call owner', appointment_id: 'a', patient: 'Milo', assignee: 'Vet', due_on: day }] as never;
  });
  const view = render(<Overview {...props} user={staff()} />);
  expect(view.container.textContent).toContain('No clinic queues');
  const user = staff('appointments.read', 'clinical.tasks');
  view.rerender(<Overview {...props} pending connection="reconnecting" user={user} />);
  expect(view.container.textContent).toContain('Loading appointments');
  expect(view.container.textContent).toContain('Reconnecting');
  await settle();
  expect(view.container.textContent).toContain('Call owner');
  expect(view.container.textContent).toContain('Patients on site5');
  view.rerender(<Overview {...props} user={user} />);
  expect(view.container.textContent).toContain('1 appointment');
  request.mockRejectedValueOnce(new Error('Feed error')).mockResolvedValueOnce([]);
  view.rerender(<Overview {...props} revision={1} user={user} unavailable />);
  await settle();
  expect(view.container.textContent).toContain('Feed error');
  expect(view.container.textContent).toContain('No overdue staff tasks');
  expect(view.container.textContent).toContain('Appointment queue unavailable');
});

test('tasks-only overview polls without overlapping an in-flight read', async () => {
  vi.useFakeTimers();
  const inflight = deferred<unknown>(); request.mockReturnValueOnce(inflight.promise).mockResolvedValueOnce([]);
  render(<Overview clinic={clinic} rows={[]} pending={false} unavailable={false} onChange={vi.fn()} revision={0} connection="degraded" user={staff('clinical.tasks')} />);
  await tick(30_000); expect(request).toHaveBeenCalledOnce();
  await act(async () => inflight.resolve([]));
  await tick(30_000); expect(request).toHaveBeenCalledTimes(2);
});
