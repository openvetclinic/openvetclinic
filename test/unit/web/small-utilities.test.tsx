// @vitest-environment jsdom
import { expect, test, vi } from 'vitest';
import { boardLanes, canDragStatus, dropTargetForLane, invalidDropReason, laneForStatus, moveOptionLabel } from '../../../web/board-dnd.js';
import { canParkTask, clearUserDrafts, confirmNavigation, confirmSignOut, draftKeys, estimateDraftKey, hasUserDrafts, invoiceDraftKey,
  readDraft, readParkedTasks, saveParkedTasks, useNavigationWarning, writeDraft } from '../../../web/drafts.js';
import { readPhoto } from '../../../web/photo.js';
import { appointmentQuery, clinicDay, equipmentUsage, shiftDate, weekDates } from '../../../web/schedule-calendar.js';
import { isTypingTarget, localShortcut, matchesLetter, navigationShortcut } from '../../../web/shortcuts.js';
import type { Appointment, ClinicSettingsResponse } from '../../../web/api.js';
import { fireEvent, renderHook } from './helpers.js';

test('photo reads supported images and rejects unsupported, oversized and unreadable files', async () => {
  const image = new File(['abc'], 'photo.png', { type: 'image/png' });
  await expect(readPhoto(image)).resolves.toBe('data:image/png;base64,YWJj');
  await expect(readPhoto(new File([], 'photo.svg', { type: 'image/svg+xml' }))).rejects.toThrow(/JPEG/);
  await expect(readPhoto(new File([new Uint8Array(256001)], 'photo.webp', { type: 'image/webp' }))).rejects.toThrow(/250 KB/);
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader) {
    this.dispatchEvent(new ProgressEvent('error'));
  });
  await expect(readPhoto(image)).rejects.toThrow(/could not be read/);
});

test('calendar uses Monday through Sunday, labels clinic days and counts active equipment usage', () => {
  const day = '2026-01-04';
  expect(shiftDate(day, -4)).toBe('2025-12-31');
  expect(weekDates(day)).toEqual(['2025-12-29', '2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02', '2026-01-03', day]);
  expect(appointmentQuery(day, 'week')).toBe('appointments?from=2025-12-29&to=2026-01-04');
  expect(appointmentQuery(day, 'rooms')).toBe('appointments?date=' + day);
  const hours = { weekday: 0, open_time: '08:00', close_time: '16:00', is_closed: false };
  const settings = { hours: [hours], closures: [] } as unknown as ClinicSettingsResponse;
  expect(clinicDay(undefined, day)).toEqual({ hours: undefined, closures: [], label: 'Hours not configured' });
  expect(clinicDay(settings, day, { time_format: '24h' }).label).toBe('08:00–16:00');
  expect(clinicDay({ ...settings, hours: [{ ...hours, is_closed: true }] }, day).label).toBe('Closed');
  expect(clinicDay({ ...settings, closures: [{ closure_date: day, all_day: true }] } as ClinicSettingsResponse, day).label).toBe('Holiday / closed');
  const a = { id: 'a', name: 'X-ray' }, b = { id: 'b', name: 'ECG' };
  const row = (status: Appointment['status'], equipment: object[]) => ({ status, equipment }) as Appointment;
  expect(equipmentUsage([row('booked', [a, b]), row('confirmed', [a]), row('cancelled', [b]), row('no_show', [a])]))
    .toEqual([['b', { name: 'ECG', count: 1 }], ['a', { name: 'X-ray', count: 2 }]]);
  expect(equipmentUsage([])).toEqual([]);
});

test('shortcuts advertise keys and respect editing and alternate keyboard layouts', () => {
  expect(navigationShortcut('schedule')).toEqual({ title: 'Schedule (G then S)', 'aria-keyshortcuts': 'G S' });
  expect(navigationShortcut('unknown')).toBeUndefined();
  expect(localShortcut('b', 'Book')['data-workflow-key']).toBe('b');
  expect(isTypingTarget(null)).toBe(false);
  const div = document.createElement('div');
  div.innerHTML = '<div role="textbox"><span></span></div><input>';
  expect(isTypingTarget(div)).toBe(false);
  expect(isTypingTarget(div.querySelector('input'))).toBe(true);
  expect(isTypingTarget(div.querySelector('span'))).toBe(true);
  Object.defineProperty(div, 'isContentEditable', { value: true });
  expect(isTypingTarget(div)).toBe(true);
  expect(matchesLetter({ key: 'B', code: '' }, 'b')).toBe(true);
  expect(matchesLetter({ key: '∫', code: 'KeyB' }, 'b')).toBe(true);
  expect(matchesLetter({ key: 'x', code: 'KeyB' }, 'b')).toBe(false);
});

test('board drops identify available moves, same-lane no-ops and manual checkout', () => {
  const [expected, checkedIn, inCare, ready, checkedOut] = boardLanes;
  expect(laneForStatus('cancelled')).toBeUndefined();
  expect(dropTargetForLane('booked', expected)).toBeNull();
  expect(dropTargetForLane('booked', checkedIn)).toEqual({ status: 'checked_in', label: 'Check in' });
  expect(dropTargetForLane('checked_out', ready)).toBeNull();
  expect(canDragStatus('confirmed', true)).toBe(true);
  expect(canDragStatus('cancelled', true)).toBe(false);
  expect(canDragStatus('booked', false)).toBe(false);
  expect(invalidDropReason('confirmed', expected)).toBeNull();
  expect(invalidDropReason('ready_for_checkout', checkedOut)).toMatch(/Use Checkout/);
  expect(invalidDropReason('booked', checkedOut)).toMatch(/must complete checkout/);
  expect(invalidDropReason('booked', inCare)).toMatch(/Cannot move directly/);
  expect(moveOptionLabel('booked', 'checked_in', 'Check in')).toBe('Check in (Checked in)');
  expect(moveOptionLabel('booked', 'confirmed', 'Confirm')).toBe('Confirm');
  expect(moveOptionLabel('booked', 'cancelled', 'Cancel')).toBe('Cancel');
});

test('draft storage isolates users, clears clinical edits and handles corrupt or unavailable storage', () => {
  const task = { id: '1', route: 'board', label: 'Board', parkedAt: '2026-01-01T00:00:00Z' };
  expect(readParkedTasks('u')).toEqual([]);
  expect(saveParkedTasks('u', [task])).toBe(true);
  expect(readParkedTasks('u')).toEqual([task]);
  expect(saveParkedTasks('u', [])).toBe(true);
  const keys = [invoiceDraftKey('u', 'a'), estimateDraftKey('u', 'a'), 'ovc:soap:u:a'];
  for (const key of keys) writeDraft(key, { text: 'draft' });
  writeDraft('ovc:u:clinical:a', ['local'], true);
  writeDraft(invoiceDraftKey('other', 'a'), true);
  expect(hasUserDrafts('u')).toBe(true);
  clearUserDrafts('u');
  expect(hasUserDrafts('u')).toBe(false);
  expect(hasUserDrafts('other')).toBe(true);
  sessionStorage.setItem('broken', '{');
  expect(readDraft('broken')).toBeUndefined();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  expect(writeDraft('key', true)).toBe(false);
  vi.stubGlobal('localStorage', new Proxy(localStorage, { ownKeys() { throw new Error('blocked'); } }));
  expect(draftKeys('anything', true)).toEqual([]);
  vi.unstubAllGlobals();
});

test('navigation warnings block parking and describe discarded drafts and offline check-ins', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const hook = renderHook(dirty => useNavigationWarning(dirty, 'Unsaved SOAP'), false);
  expect(confirmNavigation()).toBe(true);
  expect(confirmSignOut('u', false)).toBe(true);
  expect(confirmSignOut('u', true)).toBe(false);
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('unsynced check-ins'));
  hook.rerender(true);
  expect(canParkTask()).toBe(false);
  expect(confirmNavigation()).toBe(false);
  expect(confirm).toHaveBeenLastCalledWith('Unsaved SOAP');
  expect(confirmSignOut('u', true)).toBe(false);
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('unsaved drafts and unsynced check-ins'));
  const event = new Event('beforeunload', { cancelable: true });
  await fireEvent(window, event);
  expect(event.defaultPrevented).toBe(true);
  hook.unmount();
  expect(canParkTask()).toBe(true);
});
