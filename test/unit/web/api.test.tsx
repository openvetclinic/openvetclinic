// @vitest-environment jsdom
import { expect, test, vi } from 'vitest';
import { DEFAULT_BRANDING } from '../../../shared/branding.js';
import { api, ApiError, ApiNetworkError, applyBranding, attendanceApi, backupsApi, can, clinicSettingsApi, complianceApi,
  download, errorText, formatDate, formatDateTime, formatDay, formatRelativeTime, formatTime, formatWeekday, getStaffLocale,
  money, oidcApi, onboardingApi, positiveMinor, seriesApi, setStaffLocale, triageApi, waitlistApi, type AuthUser } from '../../../web/api.js';
import { mockFetch, tick } from './helpers.js';

test('API serializes requests, supplies credentials, and keeps absent read bodies absent', async () => {
  const fetch = mockFetch().mockImplementation(async () => Response.json({ ok: true }));
  const signal = new AbortController().signal;
  await expect(api('pets', 'POST', { name: 'Milo' }, { passive: true, expectedStaff: 'u', signal })).resolves.toEqual({ ok: true });
  expect(fetch).toHaveBeenLastCalledWith('/api/v1/pets', { credentials: 'same-origin', method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', 'X-OVC-Passive': '1', 'X-OVC-Expected-Staff': 'u' }, body: '{"name":"Milo"}' });
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    await api('pets', method);
    expect(fetch.mock.lastCall?.[1]).toEqual({ credentials: 'same-origin', method, signal: undefined, headers: {} });
  }
  await api('pets', 'DELETE');
  expect(fetch.mock.lastCall?.[1]?.body).toBe('{}');
  await api('pets', 'PATCH', null);
  expect(fetch.mock.lastCall?.[1]?.body).toBe('null');
});

test('API distinguishes transport failures, expired sessions, HTTP errors and aborted requests', async () => {
  const dispatch = vi.spyOn(window, 'dispatchEvent');
  const fetch = mockFetch();
  const fault = new TypeError('Network');
  fetch.mockRejectedValueOnce(fault);
  await expect(api('pets')).rejects.toMatchObject({ cause: fault });
  fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  await expect(api('auth/me')).rejects.toBeInstanceOf(ApiNetworkError);
  expect(dispatch.mock.calls.map(([event]) => event.type)).toEqual(['ovc:network-unavailable', 'ovc:network-unavailable']);
  const abort = new AbortController(); abort.abort();
  fetch.mockRejectedValueOnce(fault).mockRejectedValueOnce(new Error('Other'));
  await expect(api('pets', 'GET', undefined, { signal: abort.signal })).rejects.toBe(fault);
  await expect(api('pets')).rejects.toThrow('Other');
  fetch.mockResolvedValueOnce(Response.json({ message: 'Your session expired. Sign in.' }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ message: 'Sign in' }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 }));
  await expect(api('pets')).rejects.toMatchObject({ status: 401 });
  expect(dispatch.mock.lastCall?.[0]).toMatchObject({ type: 'ovc:session-expired', detail: 'Your session expired. Sign in.' });
  await expect(api('pets')).rejects.toBeInstanceOf(ApiError);
  await expect(api('pets')).rejects.toMatchObject({ status: 403, message: 'The operation could not be completed.', details: {} });
  expect(dispatch).toHaveBeenCalledTimes(3);
});

test('API groups route requests through their expected methods and payloads', async () => {
  const fetch = mockFetch().mockImplementation(async () => Response.json({}));
  const signal = new AbortController().signal;
  const data = { fixture: true } as never;
  const cases: [() => Promise<unknown>, string, string, unknown?][] = [
    [() => oidcApi.status(signal), 'GET', 'auth/oidc/status'],
    [() => oidcApi.config(signal), 'GET', 'admin/oidc'],
    [() => oidcApi.save(data), 'PUT', 'admin/oidc', data],
    [() => oidcApi.discover('https://login.example'), 'POST', 'admin/oidc/test', { issuer_url: 'https://login.example' }],
    [() => oidcApi.link('u', 'subject'), 'PUT', 'admin/staff/u/oidc-link', { subject: 'subject' }],
    [() => oidcApi.unlink('u'), 'DELETE', 'admin/staff/u/oidc-link', {}],
    [() => backupsApi.status(signal), 'GET', 'backups/status'],
    [backupsApi.run, 'POST', 'backups/runs', {}], [backupsApi.drill, 'POST', 'backups/drills', {}],
    [onboardingApi.tours, 'GET', 'onboarding/tours'],
    [() => onboardingApi.save('a/b', data), 'PUT', 'onboarding/tours/a%2Fb/progress', data],
    [() => onboardingApi.reset('a/b'), 'POST', 'onboarding/tours/a%2Fb/reset', {}],
    [() => onboardingApi.team(signal), 'GET', 'onboarding/team-progress'],
    [() => complianceApi.overview(signal), 'GET', 'compliance/overview'],
    [() => complianceApi.policy(data), 'PATCH', 'compliance/retention-policy', data],
    [() => complianceApi.addCheck(data), 'POST', 'compliance/checklist', data],
    [() => complianceApi.reviewCheck('c', data), 'PATCH', 'compliance/checklist/c', data],
    [() => complianceApi.placeHold(data), 'POST', 'compliance/legal-holds', data],
    [() => complianceApi.releaseHold('h', 'Done'), 'POST', 'compliance/legal-holds/h/release', { release_reason: 'Done' }],
    [() => complianceApi.saveIncident(data), 'POST', 'compliance/incidents', data],
    [() => complianceApi.saveIncident(data, 'i'), 'PATCH', 'compliance/incidents/i', data],
    [() => complianceApi.createRequest(data), 'POST', 'compliance/privacy-requests', data],
    [() => complianceApi.export('r'), 'GET', 'compliance/privacy-requests/r/export'],
    [() => complianceApi.delete('r'), 'POST', 'compliance/privacy-requests/r/execute-deletion', {}],
    [() => seriesApi.create(data), 'POST', 'appointments/series', data], [() => seriesApi.get('s'), 'GET', 'appointments/series/s'],
    [() => seriesApi.cancel('s', 'Done'), 'POST', 'appointments/series/s/cancel', { reason: 'Done' }],
    [() => clinicSettingsApi.get(), 'GET', 'clinic-settings'],
    [() => clinicSettingsApi.saveHours([]), 'PUT', 'clinic-settings/hours', { hours: [] }],
    [() => clinicSettingsApi.addClosure(data), 'POST', 'clinic-settings/closures', data],
    [() => clinicSettingsApi.deleteClosure('c'), 'DELETE', 'clinic-settings/closures/c', {}],
    [() => clinicSettingsApi.addResource(data), 'POST', 'clinic-settings/resources', data],
    [() => clinicSettingsApi.updateResource('r', data), 'PATCH', 'clinic-settings/resources/r', data],
    [() => clinicSettingsApi.addAppointmentType(data), 'POST', 'clinic-settings/appointment-types', data],
    [() => clinicSettingsApi.updateAppointmentType('a/b', data), 'PATCH', 'clinic-settings/appointment-types/a%2Fb', data],
    [() => waitlistApi.list(), 'GET', 'waitlist'],
    [() => waitlistApi.upcoming('a/b'), 'GET', 'appointments?patient_id=a%2Fb'],
    [() => waitlistApi.create(data), 'POST', 'waitlist', data],
    [() => waitlistApi.offer('w', data), 'POST', 'waitlist/w/offer', data],
    [() => waitlistApi.accept('o'), 'POST', 'waitlist/offers/o/accept', {}],
    [() => waitlistApi.decline('o'), 'POST', 'waitlist/offers/o/decline', {}],
    [() => waitlistApi.cancel('w'), 'POST', 'waitlist/w/cancel', {}],
    [() => triageApi.list(), 'GET', 'triage?include_resolved=false'],
    [() => triageApi.register(data), 'POST', 'triage', data],
    [() => triageApi.update('t', data), 'PATCH', 'triage/t', data],
    [attendanceApi.policy, 'GET', 'attendance/policy'],
    [() => attendanceApi.savePolicy(data), 'PUT', 'attendance/policy', data],
    [() => attendanceApi.events(), 'GET', 'attendance/events'],
    [() => attendanceApi.events('a/b'), 'GET', 'attendance/events?client_id=a%2Fb'],
    [() => attendanceApi.client('c'), 'GET', 'attendance/clients/c'],
    [() => attendanceApi.waive('e', 'Done'), 'POST', 'attendance/events/e/waive', { reason: 'Done' }],
  ];
  for (const [send, method, path, body] of cases) {
    await send();
    expect(fetch.mock.lastCall?.[0], path).toBe('/api/v1/' + path);
    expect(fetch.mock.lastCall?.[1]?.method, path).toBe(method);
    expect(fetch.mock.lastCall?.[1]?.body, path).toBe(JSON.stringify(body));
  }
  await triageApi.list({ includeResolved: true, passive: true });
  expect(fetch).toHaveBeenLastCalledWith('/api/v1/triage?include_resolved=true', expect.objectContaining({ headers: { 'X-OVC-Passive': '1' } }));
});

test('download dispatches a named file only for a successful response and releases its object URL', async () => {
  vi.useFakeTimers();
  const fetch = mockFetch().mockResolvedValueOnce(Response.json({ message: 'Report missing' }, { status: 404 }))
    .mockResolvedValueOnce(new Response('report'));
  const createObjectURL = vi.fn(() => 'blob:fixture'), revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const clicked = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked(this.download, this.href); });
  await expect(download('reports/a', 'report.csv')).rejects.toThrow('Report missing');
  expect(clicked).not.toHaveBeenCalled();
  await download('reports/a', 'report.csv');
  expect(fetch).toHaveBeenLastCalledWith('/api/v1/reports/a', { credentials: 'same-origin' });
  expect(clicked).toHaveBeenCalledWith('report.csv', 'blob:fixture');
  await tick(1000);
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:fixture');
});

test('branding and locale adapt display without moving calendar dates between days', () => {
  const root = document.documentElement;
  const branding = { ...DEFAULT_BRANDING, clinic_name: 'Default', location_name: 'Main' };
  applyBranding(branding);
  expect(root.hasAttribute('data-custom-branding')).toBe(false);
  const theme = document.head.appendChild(document.createElement('meta')); theme.name = 'theme-color';
  try {
    applyBranding({ ...branding, clinic_name: 'Clinic', sidebar_color: '#ffffff' });
    expect(root.hasAttribute('data-custom-branding')).toBe(true);
    expect(theme.content).toBe('#ffffff');
    expect(document.title).toBe('Clinic · Practice workspace');
    expect(root.style.getPropertyValue('--brand-sidebar-active')).toBe('#ffffff');
    const local = { locale: 'en-GB', time_zone: 'America/New_York', time_format: '24h', date_format: 'DMY', currency: 'GBP', weight_unit: 'kg' } as const;
    setStaffLocale(local);
    expect(getStaffLocale()).toEqual(local);
    expect(formatDate('2026-01-01')).toBe('1 Jan 2026');
    expect(formatDate('2026-01-01T01:00Z', { date_format: 'YMD' })).toBe('2025 Dec 31');
    expect(formatDay('2026-01-01', undefined, 'short')).toBe('Thu, 1 Jan 2026');
    expect(formatWeekday('2026-01-01')).toBe('Thu');
    expect(formatTime('2026-01-01T01:00Z', 'UTC', true)).toBe('01:00:00');
    expect(formatDateTime('2026-01-01T01:00')).toBe('1 Jan 2026 01:00');
    expect(formatDateTime('2026-01-01T01:00Z')).toBe('31 Dec 2025 20:00');
    expect(formatDateTime('2026-01-01')).toBe('1 Jan 2026');
    for (const show of [formatDate, formatDay, formatWeekday, formatTime, formatDateTime]) expect(show('invalid')).toBe('—');
    expect(formatDateTime('2026-01-01T99:00')).toBe('—');
    expect(formatRelativeTime('invalid')).toBe('—');
    expect(formatRelativeTime(0, 0)).toBe('just now');
    expect(formatRelativeTime(0, 3_600_000)).toBe('1 h ago');
    expect(formatRelativeTime(86_400_000, 0)).toBe('in 1 d');
    expect(formatRelativeTime(60_000, 0)).toBe('in 1 min');
    expect(formatRelativeTime(0, 0, { locale: 'fr' })).toBe('maintenant');
    expect(formatRelativeTime(60_000, 0, { locale: 'fr' })).toMatch(/1\smin/);
    expect(money('123', 'GBP')).toBe('£1.23');
  } finally {
    setStaffLocale();
    theme.remove(); root.removeAttribute('data-custom-branding'); root.removeAttribute('style'); document.title = '';
  }
});

test('permission and currency helpers distinguish disabled permissions and invalid amounts', () => {
  const user: AuthUser = { id: 'u', tenant_id: 't', location_id: 'l', name: 'Scheduler', email: 'scheduler@example.test',
    role: 'receptionist', permissions: ['appointments.read'], themePreference: 'light', mfa_enabled: false, mfa_required: false };
  expect(can(undefined, 'appointments.read')).toBe(true);
  expect(can(user, 'appointments.read')).toBe(true);
  expect(can(user, 'clinical.read')).toBe(false);
  expect(positiveMinor(' 12.3 ')).toBe(1230);
  expect(positiveMinor('12')).toBe(1200);
  for (const invalid of ['', '0', '1.999', '-1', '100000000001']) expect(positiveMinor(invalid)).toBeNull();
  expect(errorText(new Error('Try later'))).toBe('Try later');
  expect(errorText(null)).toBe('Try again.');
});
