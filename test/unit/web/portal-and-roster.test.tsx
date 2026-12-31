// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { api, type ClinicStaffOption } from '../../../web/api.js';
import { PortalMessages } from '../../../web/portal-messages.js';
import { reviewNotice, RosterDialog, StaffSelect, useRosterResource, useRosterStaff } from '../../../web/roster-tools.js';
import { button, click, deferred, fireEvent, get, render, renderHook, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
const request = vi.mocked(api);
beforeEach(() => { request.mockReset(); });

test('portal messaging loads, sends, refreshes and handles errors without stale results', async () => {
  const stale = deferred<unknown>(), send = deferred<unknown>();
  request.mockReturnValueOnce(stale.promise).mockResolvedValueOnce([]).mockReturnValueOnce(send.promise)
    .mockResolvedValueOnce([
      { id: 'm1', sender_type: 'staff', sender_name: 'Vet', patient_name: 'Milo', created_at: 'date', body: 'Follow up' },
      { id: 'm2', sender_type: 'client', sender_name: 'Owner', patient_name: null, created_at: 'date', body: 'Thanks' },
    ]).mockRejectedValueOnce(new Error('Send failed')).mockRejectedValueOnce(new Error('Refresh failed'));
  const props = { pets: [{ id: 'pet', name: 'Milo' }], write: true, stamp: (s: string) => s.toUpperCase() };
  const view = render(<PortalMessages path="old" {...props} />);
  expect(view.container.textContent).toContain('Loading messages');
  view.rerender(<PortalMessages path="current" {...props} />);
  await act(async () => stale.reject(new Error('stale')));
  expect(request.mock.calls[0][3]?.signal?.aborted).toBe(true);
  expect(view.container.textContent).toContain('No messages yet');
  const text = get<HTMLTextAreaElement>(view.container, 'textarea');
  text.value = 'Follow up'; get<HTMLSelectElement>(view.container, 'select').value = 'pet';
  await submit(view.container);
  expect(button(view.container, 'Sending…').disabled).toBe(true);
  expect(request).toHaveBeenCalledWith('current', 'POST', { body: 'Follow up', patient_id: 'pet' });
  await act(async () => send.resolve({}));
  expect(text.value).toBe('');
  expect(view.container.textContent).toContain('DATE · Milo');
  expect(view.container.textContent).toContain('Household');
  view.rerender(<PortalMessages path="current" {...props} staff pets={[]} />);
  text.value = 'Retry'; await submit(view.container);
  expect(request).toHaveBeenCalledWith('current', 'POST', { body: 'Retry', patient_id: null });
  expect(get(view.container, '[role=alert]').textContent).toBe('Send failed');
  await click(button(view.container, 'Refresh messages'));
  expect(get(view.container, '[role=alert]').textContent).toBe('Refresh failed');
  view.rerender(<PortalMessages path="current" {...props} staff write={false} />);
  expect(view.container.querySelector('form')).toBeNull();
  expect(get(view.container, 'h3').textContent).toBe('Portal Messages');
});

test('roster hooks refresh stale data and expose empty and failed staff results', async () => {
  const stale = deferred<unknown>(), refreshed = deferred<unknown>();
  request.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error('Roster unavailable'))
    .mockReturnValueOnce(refreshed.promise).mockResolvedValueOnce({ staff: [{ id: 'v', name: 'Vet' }] });
  const hook = renderHook(useRosterResource, 'old');
  hook.rerender('new');
  await act(async () => stale.resolve(['old']));
  expect(hook.current).toMatchObject({ data: undefined, error: 'Roster unavailable' });
  act(hook.current.refresh);
  await act(async () => refreshed.resolve(['new']));
  expect(hook.current).toMatchObject({ data: ['new'], error: '' });
  const staff = renderHook(useRosterStaff, '2026-01-01');
  expect(staff.current.staff).toEqual([]);
  await settle();
  expect(request).toHaveBeenLastCalledWith('staff-shifts?start=2026-01-01&end=2026-01-01&all_staff=true');
  expect(staff.current.staff).toEqual([{ id: 'v', name: 'Vet' }]);
});

test('roster dialog disables edits while saving and only deletes after confirmation', async () => {
  const pending = deferred<void>(), onClose = vi.fn(), onSubmit = vi.fn(() => pending.promise), onDelete = vi.fn(async () => {});
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true), onChange = vi.fn();
  const staff = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] as ClinicStaffOption[];
  const props = { title: 'Shift', submitLabel: 'Save', onClose, onSubmit, onDelete };
  const { container, rerender } = render(<RosterDialog {...props}><StaffSelect staff={staff} value="" exclude="b" onChange={onChange} /></RosterDialog>);
  const select = get<HTMLSelectElement>(container, 'select');
  expect([...select.options].map(o => o.value)).toEqual(['', 'a']);
  select.value = 'a'; await fireEvent(select, new Event('change', { bubbles: true }));
  expect(onChange).toHaveBeenCalledWith('a');
  rerender(<RosterDialog {...props}><StaffSelect staff={staff} label="Provider" /></RosterDialog>);
  select.value = 'a'; await submit(container);
  expect(onSubmit).toHaveBeenCalledWith({ staff_id: 'a' });
  expect(get<HTMLFieldSetElement>(container, 'fieldset').disabled).toBe(true);
  await click(button(container, 'Close dialog'));
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => pending.reject(new Error('Conflict')));
  expect(get(container, '[role=alert]').textContent).toBe('Conflict');
  await click(button(container, 'Delete'));
  expect(onDelete).not.toHaveBeenCalled();
  await click(button(container, 'Delete'));
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(onDelete).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
  rerender(<RosterDialog {...props} onDelete={undefined} />);
  expect(container.textContent).not.toContain('Delete');
  expect(reviewNotice({})).toBe('');
  expect(reviewNotice({ flagged_appointments: [1] })).toContain('1 booked appointment flagged');
  expect(reviewNotice({ flagged_appointments: [1, 2] })).toContain('2 booked appointments flagged');
});
