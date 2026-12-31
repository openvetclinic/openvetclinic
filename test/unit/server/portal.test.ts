import { afterEach, expect, test, vi } from 'vitest';
import { loadBranding } from '../../../server/admin.js';
import { devLinks, PortalController } from '../../../server/portal.js';
import { clinicalEmailProvider } from '../../../server/reminder-providers.js';
import { DEFAULT_BRANDING } from '../../../shared/branding.js';
import { mockPool, mockRequest, mockResponse, recordId, relatedId } from './mocks.js';

vi.mock(import('../../../server/admin.js'), async original => ({ ...await original(), loadBranding: vi.fn() }));
vi.mock(import('../../../server/reminder-providers.js'), async original => ({ ...await original(), clinicalEmailProvider: vi.fn() }));
vi.mock(import('../../../server/pdf.js'), async original => ({ ...await original(), certificatePdf: () => Buffer.from('PDF fixture') }));

const c = new PortalController(), token = 'A'.repeat(43);
const branding = { ...DEFAULT_BRANDING, clinic_name: 'Vet clinic', location_name: 'Main office' };
const session = { id: relatedId, client_id: recordId, email: 'owner@example.test', display_name: 'Owner', household_member_id: null };
const req = (headers: Record<string, string> = {}, hostname = 'localhost') => Object.assign(mockRequest({ headers }), {
  headers, hostname, socket: { remoteAddress: '127.0.0.1' }, secure: false,
});
const signed = req({ cookie: 'other=1; ovc_portal_session=' + token });
const response = () => Object.assign(mockResponse().res, { cookie: vi.fn() });
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

test('magic links keep account lookup private, support local development, and email a configured origin', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  expect(devLinks(req(), false)).toBe(false);
  await expect(c.magicLink(req(), { email: session.email })).resolves.toEqual({ ok: true });
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('PORTAL_DEV_LINKS', 'false');
  expect(devLinks(req(), false)).toBe(false);
  vi.stubEnv('PORTAL_DEV_LINKS', '');
  expect(devLinks(req(), true)).toBe(false);
  expect(devLinks(req({ 'x-forwarded-host': 'localhost' }), false)).toBe(false);
  expect(devLinks(req({}, 'clinic.example.test'), false)).toBe(false);
  tx([], []); await expect(c.magicLink(req(), { email: session.email })).resolves.toEqual({ ok: true });
  tx([], [{ id: recordId }], []); await expect(c.magicLink(req(), { email: session.email })).resolves.toEqual({ ok: true });
  tx([], [{ id: recordId }], [{ id: relatedId }]);
  const demo = await c.magicLink(req(), { email: 'OWNER@example.test' });
  expect(demo).toMatchObject({ dev_token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), dev_url: expect.stringContaining('/#portal/verify/') });
  vi.stubEnv('PORTAL_ORIGIN', 'https://clinic.example.test');
  const email = vi.fn().mockResolvedValue(undefined);
  vi.mocked(loadBranding).mockResolvedValue(branding);
  vi.mocked(clinicalEmailProvider).mockReturnValue(email);
  tx([], [{ id: recordId }], [{ id: relatedId }]);
  await expect(c.magicLink(req({}, 'clinic.example.test'), { email: session.email })).resolves.toEqual({ ok: true });
  expect(email).toHaveBeenCalledWith(expect.objectContaining({ to: session.email, text: expect.stringContaining('https://clinic.example.test/#portal/verify/') }));
});

test('verification and logout set both cookie paths and expired sessions reject access', async () => {
  const res = response();
  tx(); await expect(c.verify(req(), res, { token })).rejects.toThrow(/expired or has already been used/);
  tx([session]); await expect(c.verify(req(), res, { token })).rejects.toThrow(/no longer valid/);
  tx([session], [session]);
  await expect(c.verify(req({ 'x-forwarded-proto': 'https' }), res, { token })).resolves.toEqual(session);
  for (const path of ['/api/v1/portal', '/api/v1/online-booking']) {
    expect(res.cookie).toHaveBeenCalledWith('ovc_portal_session', expect.any(String), expect.objectContaining({ path, secure: true, httpOnly: true }));
  }
  tx(); await expect(c.me(req({ cookie: 'ovc_portal_session=invalid' }))).rejects.toThrow(/Sign in/);
  tx(); await expect(c.me(signed)).rejects.toThrow(/has expired/);
  const db = tx([session]); await expect(c.me(signed)).resolves.toEqual(session);
  expect(db.query.mock.calls.some(([sql]) => sql.includes('last_activity_at'))).toBe(true);
  await expect(c.logout(signed, res)).resolves.toEqual({ ok: true });
  expect(db.direct.query.mock.lastCall?.[0]).toContain('revoked_at');
  await expect(c.logout(req(), res)).resolves.toEqual({ ok: true });
  expect(res.cookie).toHaveBeenLastCalledWith('ovc_portal_session', '', expect.objectContaining({ maxAge: 0 }));
});

test('portal reads summarize balances and limit attachments and certificates to the session owner', async () => {
  vi.mocked(loadBranding).mockResolvedValue(branding);
  const res = response();
  tx([], [session], [{ id: recordId }], [{ currency: 'USD' }], [], [], [], [],
    [{ balance_due_minor: '1200' }, { balance_due_minor: '300' }]);
  await expect(c.summary(signed, res)).resolves.toMatchObject({ session, currency: 'USD', balance_due_minor: '1500', pets: [] });
  expect(res.cookie).toHaveBeenCalledWith('ovc_portal_session', token, expect.objectContaining({ path: '/api/v1/online-booking' }));
  tx([session], [{ certificate_lines: ['Vaccination certificate', 'Milo'] }]);
  expect((await c.certificate(signed, recordId, relatedId)).getHeaders().type).toBe('application/pdf');
  tx([session]); await expect(c.certificate(signed, recordId, relatedId)).rejects.toThrow(/Certificate/);
  tx([session], [{ name: 'Milo' }], []); await expect(c.attachments(signed, recordId)).resolves.toEqual([]);
  tx([session]); await expect(c.attachments(signed, recordId)).rejects.toThrow(/Pet/);
  tx([session], []); await expect(c.messages(signed)).resolves.toEqual([]);
  tx([session], [], [{ id: relatedId, body: 'Question' }]);
  await expect(c.sendMessage(signed, { body: 'Question' })).resolves.toMatchObject({ id: relatedId });
});

test('portal validates appointment and refill requests and cancels only pending records', async () => {
  const appointment = (extra = {}) => c.requestAppointment(signed, { patient_id: relatedId,
    appointment_type: recordId, preferred_date: '2026-05-05', reason: 'Recheck', ...extra });
  const pet = { today: '2026-05-04', deceased: false };
  const pending = { id: relatedId, status: 'pending' };
  tx([session], [{ ...pet, deceased: true }]); await expect(appointment()).rejects.toThrow(/deceased pet/);
  tx([session], [pet]); await expect(appointment({ preferred_date: '2026-05-03' })).rejects.toThrow(/future date/);
  tx([session], [pet]); await expect(appointment()).rejects.toThrow(/available appointment type/);
  tx([session], [pet], [pending]); await expect(appointment()).resolves.toEqual(pending);
  const refill = () => c.requestRefill(signed, { prescription_id: relatedId });
  const rx = { id: relatedId, refills: 1, patient_id: relatedId, deceased: false };
  tx([session], [{ ...rx, deceased: true }], [rx]); await expect(refill()).rejects.toThrow(/not eligible/);
  tx([session], [rx], [rx], [{ count: 1 }]); await expect(refill()).rejects.toThrow(/No refills remain/);
  tx([session], [rx], [rx], [{ count: 0 }]); await expect(refill()).rejects.toThrow(/already pending/);
  tx([session], [rx], [rx], [{ count: 0 }], [pending]); await expect(refill()).resolves.toEqual(pending);
  const cancelled = { ...pending, status: 'cancelled' };
  tx([session], [pending], [cancelled]); await expect(c.cancelAppointment(signed, relatedId)).resolves.toEqual(cancelled);
  tx([session], [pending], [cancelled]); await expect(c.cancelRefill(signed, relatedId)).resolves.toEqual(cancelled);
  tx([session], [cancelled]); await expect(c.cancelRefill(signed, relatedId)).rejects.toThrow(/Only pending/);
});
