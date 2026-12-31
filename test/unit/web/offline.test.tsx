// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { api, ApiError, ApiNetworkError, type Appointment, type AuthUser } from '../../../web/api.js';
import { canResumeOffline, clearOfflineReads, completePendingStaffLogout, displayedAppointment, flushOfflineCheckInQueue, hasQueuedCheckIns,
  listQueuedCheckIns, markPendingStaffLogout, offlineLogoutKey, offlineSession, pendingStaffLogout, pendingStaffLogoutKey, queueOfflineCheckIn,
  readOfflineSnapshot, registerServiceWorker, rememberStaffSession, resumeStaffSession, saveOfflineSnapshot, sendCheckIn, signedOutLocally,
  signOutOffline, staffScope, useOfflineWorkspace } from '../../../web/offline.js';
import { deferred, fireEvent, renderHook, settle } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
const request = vi.mocked(api);
const user: AuthUser = { id: 'u', name: 'Vet', email: 'vet@example.test', tenant_id: 't', location_id: 'l', role: 'veterinarian',
  permissions: ['appointments.read', 'clinical.read'], themePreference: 'light', mfa_required: false, mfa_enabled: false };
const scope = staffScope(user), now = new Date('2026-01-01T10:00:00Z');
const session = { expires_at: '2026-01-02T10:00:00Z', idle_timeout_seconds: 600 };
const appointment = { id: 'a', version: 1, status: 'booked' } as Appointment;
const entry = { id: 'a', version: 1, acknowledgeFuture: true };
const confirmed = { id: 'a', status: 'checked_in' as const, version: 2 };
const queueKey = (id: string) => 'ovc:offline:check-in:' + scope + ':' + id;
beforeEach(() => { request.mockReset(); vi.useFakeTimers(); vi.setSystemTime(now); });

test('offline sessions enforce idle expiry, account scope, permission changes and MFA enrollment', () => {
  expect(offlineSession()).toBeUndefined();
  expect(scope).toBe('t:l:u');
  rememberStaffSession({ user, session }, true);
  expect(offlineSession()).toBeUndefined();
  rememberStaffSession({ user, session });
  const until = +now + 600_000;
  expect(offlineSession()?.validUntil).toBe(until);
  saveOfflineSnapshot(scope, 'clinic', { today: '2026-01-01' });
  saveOfflineSnapshot(scope, 'patients/p/chart', { id: 'p' });
  saveOfflineSnapshot('other', 'clinic', true);
  expect(readOfflineSnapshot('other', 'clinic')).toBeUndefined();
  vi.setSystemTime(+now + 1000);
  rememberStaffSession({ user: { ...user, permissions: [] }, session }, true);
  expect(offlineSession()?.validUntil).toBe(until);
  expect(readOfflineSnapshot(scope, 'patients/p/chart')).toBeUndefined();
  expect(readOfflineSnapshot(scope, 'clinic')).toEqual({ today: '2026-01-01' });
  expect(offlineSession(until)).toBeUndefined();
  expect(readOfflineSnapshot(scope, 'clinic')).toBeUndefined();
  rememberStaffSession({ user, session });
  saveOfflineSnapshot(scope, 'board', []);
  const other = { ...user, id: 'different' };
  rememberStaffSession({ user: other, session });
  expect(offlineSession()?.user.id).toBe('different');
  expect(sessionStorage.getItem('ovc:offline:read:' + scope + ':board')).toBeNull();
  rememberStaffSession({ user: { ...other, mfa_required: true }, session });
  expect(offlineSession()).toBeUndefined();
});

test('offline resume requires cached permitted data and cached reads evict old entries without evicting clinic', () => {
  rememberStaffSession({ user, session });
  const task = (route: string) => ({ id: 'task', route, label: route, parkedAt: now.toISOString() });
  const resume = (route: string, day = '') => canResumeOffline(user, task(route), day, 'list');
  expect(resume('board')).toBe(false);
  saveOfflineSnapshot(scope, 'clinic', { today: '2026-01-01' });
  expect(resume('board')).toBe(false);
  saveOfflineSnapshot(scope, 'board', []);
  saveOfflineSnapshot(scope, 'appointments?date=2026-01-01', []);
  saveOfflineSnapshot(scope, 'patients/p/chart', {});
  for (const route of ['board', 'schedule', 'overview', 'chart/p', 'chart/p/summary']) expect(resume(route)).toBe(true);
  for (const route of ['billing', 'chart', 'chart/p/medical', 'chart/missing']) expect(resume(route)).toBe(false);
  expect(resume('schedule', '2026-01-02')).toBe(false);
  expect(canResumeOffline({ ...user, permissions: [] }, task('board'), '', 'list')).toBe(false);
  for (let i = 0; i < 42; i++) {
    vi.setSystemTime(+now + i);
    saveOfflineSnapshot(scope, 'path/' + i, i);
  }
  expect(readOfflineSnapshot(scope, 'clinic')).toBeDefined();
  expect(readOfflineSnapshot(scope, 'path/0')).toBeUndefined();
  expect(readOfflineSnapshot(scope, 'path/41')).toBe(41);
  clearOfflineReads();
  expect(offlineSession()).toBeUndefined();
});

test('local sign-out clears only its queue and pending logout retries and coalesces calls', async () => {
  rememberStaffSession({ user, session });
  queueOfflineCheckIn(localStorage, scope, entry);
  queueOfflineCheckIn(localStorage, 'other', entry);
  signOutOffline(scope);
  expect(signedOutLocally()).toBe(true);
  expect(localStorage.getItem(offlineLogoutKey(scope))).toBe(String(+now));
  expect(hasQueuedCheckIns()).toBe(false);
  expect(hasQueuedCheckIns(scope)).toBe(false);
  expect(hasQueuedCheckIns('other')).toBe(true);
  resumeStaffSession();
  expect(signedOutLocally()).toBe(false);
  signOutOffline();
  expect(signedOutLocally()).toBe(true);
  await completePendingStaffLogout();
  expect(request).not.toHaveBeenCalled();
  markPendingStaffLogout();
  const pending = deferred<unknown>(); request.mockReturnValueOnce(pending.promise);
  const first = completePendingStaffLogout();
  expect(completePendingStaffLogout()).toBe(first);
  pending.reject(new ApiNetworkError('offline'));
  await expect(first).rejects.toBeInstanceOf(ApiNetworkError);
  expect(pendingStaffLogout()).toBe(true);
  request.mockRejectedValueOnce(new ApiError('Already signed out', 401));
  const lock = vi.fn(async (_key: string, run: () => Promise<void>) => run());
  vi.stubGlobal('navigator', { locks: { request: lock } });
  await completePendingStaffLogout();
  expect(lock).toHaveBeenCalledWith(pendingStaffLogoutKey, expect.any(Function));
  expect(pendingStaffLogout()).toBe(false);
  expect(request).toHaveBeenCalledWith('auth/logout', 'POST', {}, { signal: expect.any(AbortSignal) });
});

test('service worker registration is limited to built assets and handles unavailable registration', async () => {
  const register = vi.fn().mockRejectedValue(new Error('Unsupported'));
  vi.stubGlobal('navigator', { serviceWorker: { register } });
  registerServiceWorker();
  expect(register).not.toHaveBeenCalled();
  const source = document.head.appendChild(document.createElement('script'));
  try {
    source.type = 'module'; source.src = '/assets/app.js';
    registerServiceWorker();
    expect(register).toHaveBeenCalledWith('/sw.js');
    await settle();
  } finally { source.remove(); }
});

test('queued check-ins deduplicate, persist actionable failures, and preserve retryable entries', async () => {
  const add = (id: string) => queueOfflineCheckIn(localStorage, scope, { ...entry, id });
  for (const id of ['a', 'b', 'c']) add(id);
  queueOfflineCheckIn(localStorage, scope, { ...entry, version: 9 });
  localStorage.setItem(queueKey('corrupt'), '{bad');
  expect(listQueuedCheckIns(localStorage, scope).map(({ id, version }) => [id, version])).toEqual([['a', 1], ['b', 1], ['c', 1]]);
  const sent = vi.fn().mockRejectedValueOnce(new ApiError('Stale', 409)).mockResolvedValueOnce({ ...confirmed, id: 'b' })
    .mockRejectedValueOnce(new ApiNetworkError('offline'));
  const done = vi.fn();
  const options = { send: sent, confirmed: done, active: () => true };
  await expect(flushOfflineCheckInQueue(localStorage, scope, options)).rejects.toBeInstanceOf(ApiNetworkError);
  expect(done).toHaveBeenCalledWith({ ...confirmed, id: 'b' });
  expect(listQueuedCheckIns(localStorage, scope)).toMatchObject([{ id: 'a', error: 'Stale' }, { id: 'c' }]);
  await flushOfflineCheckInQueue(localStorage, scope, { ...options, active: () => false });
  expect(sent).toHaveBeenCalledTimes(3);
  sent.mockResolvedValueOnce({ ...confirmed, id: 'c' });
  await flushOfflineCheckInQueue(localStorage, scope, options);
  expect(sent).toHaveBeenCalledTimes(4);
  expect(listQueuedCheckIns(localStorage, scope)).toMatchObject([{ id: 'a' }]);
});

test('check-in reconciliation recognizes existing visits and distinguishes absent, cancelled and no-show visits', async () => {
  const stale = new ApiError('Stale', 409), other = new ApiError('Forbidden', 403);
  request.mockResolvedValueOnce(confirmed);
  await expect(sendCheckIn(user, { ...entry, queuedAt: now.toISOString() })).resolves.toEqual(confirmed);
  expect(request).toHaveBeenLastCalledWith('appointments/a/status', 'POST',
    { status: 'checked_in', version: 1, acknowledge_future: true, arrived_at: now.toISOString() }, { expectedStaff: 'u' });
  for (const [status, message] of [['cancelled', 'cancelled'], ['no_show', 'marked as a no-show']]) {
    request.mockRejectedValueOnce(stale).mockResolvedValueOnce({ status });
    await expect(sendCheckIn(user, entry)).rejects.toThrow(message);
  }
  request.mockRejectedValueOnce(stale).mockResolvedValueOnce(appointment);
  await expect(sendCheckIn(user, entry)).rejects.toBe(stale);
  request.mockRejectedValueOnce(stale).mockResolvedValueOnce({ ...confirmed, has_visit: true });
  await expect(sendCheckIn(user, entry)).resolves.toMatchObject(confirmed);
  request.mockRejectedValueOnce(other);
  await expect(sendCheckIn(user, entry)).rejects.toBe(other);
  expect(request).toHaveBeenCalledWith('appointments/a', 'GET', undefined, { passive: true, expectedStaff: 'u' });
});

test('offline workspace queues on network failure, synchronizes on reconnect and reconciles server versions', async () => {
  const refresh = vi.fn();
  const hook = renderHook(({ user, offline }: { user?: AuthUser; offline: boolean }) => useOfflineWorkspace(user, offline, refresh),
    { user: undefined as AuthUser | undefined, offline: false });
  await expect(hook.current.checkIn(entry)).rejects.toThrow(/Sign in/);
  hook.current.discard('a');
  hook.rerender({ user, offline: false });
  request.mockRejectedValueOnce(new ApiNetworkError('network'));
  await act(async () => { expect(await hook.current.checkIn(entry)).toBe('queued'); });
  await act(async () => { expect(await hook.current.checkIn(entry)).toBe('queued'); });
  expect(hook.current.state(appointment)).toEqual({ phase: 'queued' });
  expect(displayedAppointment(appointment, hook.current.state(appointment)).status).toBe('checked_in');
  hook.rerender({ user, offline: true });
  request.mockResolvedValueOnce({ user }).mockResolvedValueOnce(confirmed);
  hook.rerender({ user, offline: false });
  await settle();
  expect(refresh).toHaveBeenCalled();
  expect(hook.current.queued).toEqual([]);
  expect(hook.current.state(appointment)).toEqual({ phase: 'confirmed', result: confirmed });
  expect(displayedAppointment(appointment, hook.current.state(appointment))).toMatchObject({ ...confirmed, has_visit: true });
  expect(hook.current.state({ ...appointment, version: 2 })).toBeUndefined();
  expect(displayedAppointment(appointment)).toBe(appointment);
  expect(displayedAppointment(appointment, { phase: 'sending' })).toBe(appointment);
  const cancelled = { ...appointment, status: 'cancelled' as const };
  expect(displayedAppointment(cancelled, { phase: 'queued' })).toBe(cancelled);
});

test('offline workspace ignores foreign accounts, surfaces sync failures and reloads queue storage events', async () => {
  const refresh = vi.fn();
  const hook = renderHook(offline => useOfflineWorkspace(user, offline, refresh), true);
  queueOfflineCheckIn(localStorage, scope, entry);
  await fireEvent(window, new StorageEvent('storage', { key: 'unrelated' }));
  expect(hook.current.queued).toEqual([]);
  await fireEvent(window, new StorageEvent('storage', { key: queueKey('a') }));
  expect(hook.current.queued).toMatchObject([entry]);
  request.mockResolvedValueOnce({ user: { ...user, id: 'foreign' } });
  hook.rerender(false); await settle();
  expect(request).toHaveBeenCalledTimes(1);
  expect(hook.current.queued).toHaveLength(1);
  request.mockRejectedValueOnce(new Error('Session validation failed'));
  await act(async () => hook.current.sync());
  expect(hook.current.syncError).toBe('Session validation failed');
  const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => { throw new Error('blocked'); });
  act(() => hook.current.discard('a'));
  expect(hook.current.syncError).toContain('Could not remove');
  remove.mockRestore();
  act(() => hook.current.discard('a'));
  expect(hook.current.queued).toEqual([]);
  hook.rerender(true);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
  await act(async () => { await expect(hook.current.checkIn(entry)).rejects.toThrow(/could not be saved/); });
  expect(hook.current.state(appointment)).toBeUndefined();
  signOutOffline(scope);
  await act(async () => { await expect(hook.current.checkIn(entry)).rejects.toThrow(/Sign in/); });
});
