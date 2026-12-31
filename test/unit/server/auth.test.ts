import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { AuthController, AuthGuard, checkSession, hashPassword, hashToken, readSessionToken, sessionRevocations,
  setOidcMfaCookie, setSessionCookie, verifyPassword, type AuthedRequest } from '../../../server/auth.js';
import { encryptTotpSecret, generateTotpCode, generateTotpSecret } from '../../../server/totp.js';
import { mockPool, mockRequest, mockResponse, staff } from './mocks.js';

const c = new AuthController(), user = staff(), expires_at = new Date('2026-06-01T12:00:00Z');
const token = 'A'.repeat(43), tokenHash = hashToken(token), password = 'fixture-password';
const session = { ...user, expires_at, absolute_active: true, active: true, idle_expired: false, revoked_at: null };
const req = (headers: Record<string, string> = {}) => Object.assign(mockRequest({ headers }), { headers }) as AuthedRequest;
const response = () => Object.assign(mockResponse().res, { setHeader: vi.fn(), cookie: vi.fn() });
let password_hash: string;
beforeAll(async () => { password_hash = await hashPassword(password); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}

test('password verification and cookies round-trip valid fixtures and reject malformed input', async () => {
  await expect(verifyPassword(password, password_hash)).resolves.toBe(true);
  await expect(verifyPassword('different-password', password_hash)).resolves.toBe(false);
  await expect(verifyPassword(password, 'unsupported')).resolves.toBe(false);
  await expect(verifyPassword(password, 'scrypt$$abc')).resolves.toBe(false);
  expect(readSessionToken(req())).toBeNull();
  expect(readSessionToken(req({ cookie: 'bad; other=yes; ovc_session=a%20b' }))).toBe('a b');
  expect(readSessionToken(req({ cookie: 'ovc_session=%XX' }))).toBeNull();
  expect(readSessionToken(req({ cookie: 'ovc_session=' }))).toBeNull();
  const res = response(), proxy = req({ 'x-forwarded-proto': 'https' });
  setSessionCookie(proxy, res, 'a b');
  expect(res.setHeader).toHaveBeenCalledWith('Set-Cookie', expect.stringMatching(/^ovc_session=a%20b;.*HttpOnly.*Secure$/));
  setOidcMfaCookie(proxy, res, token);
  expect(res.cookie).toHaveBeenCalledWith(expect.any(String), token, expect.objectContaining({ secure: true, maxAge: 300000 }));
});

test('session checks refresh active sessions and revoke newly idle sessions exactly once', async () => {
  for (const row of [[], [{ ...session, active: false }], [{ ...session, absolute_active: false }],
    [{ ...session, revoked_at: expires_at }]]) {
    tx(row); await expect(checkSession(tokenHash, false)).rejects.toThrow(/session expired/);
  }
  const next = vi.spyOn(sessionRevocations, 'next');
  tx([{ ...session, idle_expired: true }]); await expect(checkSession(tokenHash, false)).rejects.toThrow(/inactiv/);
  expect(next).toHaveBeenCalledWith({ tokenHash });
  tx([{ ...session, idle_expired: true, revoked_at: expires_at }]); await expect(checkSession(tokenHash, false)).rejects.toThrow(/inactiv/);
  expect(next).toHaveBeenCalledTimes(1);
  const db = tx([session], [], []);
  await expect(checkSession(tokenHash, true)).resolves.toMatchObject({ expires_at, user: { id: user.id } });
  expect(db.query.mock.calls.some(([sql]) => sql.includes('SET last_activity_at=now()'))).toBe(true);
  tx([{ ...session, mfa_required: true }]); await expect(checkSession(tokenHash, false)).rejects.toThrow(/Set up two-factor/);
  tx([{ ...session, mfa_required: true }]); await expect(checkSession(tokenHash, false, true)).resolves.toMatchObject({ user: { mfa_required: true } });
});

test('guard handles public and private routes, expected staff and scoped permissions', async () => {
  const reflector = new Reflector(), guard = new AuthGuard(reflector);
  const metadata = vi.spyOn(reflector, 'getAllAndOverride');
  const context = (request: AuthedRequest) => ({
    getHandler: () => () => {}, getClass: () => AuthController, switchToHttp: () => ({ getRequest: () => request }),
  }) as unknown as ExecutionContext;
  metadata.mockReturnValueOnce(true);
  await expect(guard.canActivate(context(req()))).resolves.toBe(true);
  await expect(guard.canActivate(context(req()))).rejects.toThrow(/Sign in/);
  const request = req({ cookie: 'ovc_session=' + token, 'x-ovc-passive': '1' });
  tx([session]);
  await expect(guard.canActivate(context(request))).resolves.toBe(true);
  expect(request).toMatchObject({ sessionTokenHash: tokenHash, sessionExpiresAt: +expires_at });
  tx([session]);
  await expect(guard.canActivate(context(req({ cookie: 'ovc_session=' + token, 'x-ovc-expected-staff': 'another' })))).rejects.toThrow(/staff account changed/);
  tx([{ ...session, role: 'kennel' }]);
  metadata.mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(['staff.manage']);
  await expect(guard.canActivate(context(request))).rejects.toThrow(/permission/);
  tx([{ ...session, role: 'kennel' }]);
  metadata.mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(undefined).mockReturnValueOnce(['staff.manage']);
  await expect(guard.canActivate(context(request))).rejects.toThrow(/permission/);
});

test('login rechecks credentials and issues either a session or an MFA challenge', async () => {
  const identity = { ...session, password_hash };
  const res = response(), body = { email: user.email, password };
  tx(); await expect(c.login(body, req(), res)).rejects.toThrow(/Invalid email or password/);
  const changed = tx([{ ...identity, password_hash: 'different' }]); changed.direct.rows([identity]);
  await expect(c.login(body, req(), res)).rejects.toThrow(/Invalid email or password/);
  const logged = tx([identity], [{ expires_at }]); logged.direct.rows([identity]);
  await expect(c.login(body, req(), res)).resolves.toMatchObject({ user: { id: user.id }, session: { expires_at } });
  expect(res.setHeader).toHaveBeenCalledWith('Set-Cookie', expect.stringMatching(/^ovc_session=.+HttpOnly/));
  const challenge = tx([{ ...identity, mfa_enabled: true }], [], [{ expires_at }]); challenge.direct.rows([identity]);
  await expect(c.login(body, req(), res)).resolves.toMatchObject({ mfa_required: true, challenge_token: expect.any(String), expires_at });
});

test('session management, preferences and invitation completion preserve the current account boundary', async () => {
  const request = Object.assign(req(), { sessionTokenHash: tokenHash, sessionExpiresAt: +expires_at }), res = response();
  const next = vi.spyOn(sessionRevocations, 'next');
  const db = tx([{}]); db.direct.rows([{ current: true }]);
  expect(c.me(user, request)).toMatchObject({ session: { expires_at } });
  await expect(c.sessions(user, request)).resolves.toEqual([{ current: true }]);
  await expect(c.preferences(user, { themePreference: 'dark' })).resolves.toEqual({ themePreference: 'dark' });
  await expect(c.revokeOthers(user, request)).resolves.toEqual({ revoked: 1 });
  expect(next).toHaveBeenCalledWith({ staffId: user.id, keepTokenHash: tokenHash });
  tx(); await expect(c.logout(user, request, res)).resolves.toEqual({ ok: true });
  expect(next).toHaveBeenCalledWith({ tokenHash });
  expect(res.setHeader).toHaveBeenLastCalledWith('Set-Cookie', expect.stringContaining('Max-Age=0'));
  tx(); await expect(c.tokenInfo(token)).rejects.toThrow(/invalid, expired/);
  const invite = { purpose: 'invite', expires_at };
  const used = tx([{ id: user.id, active: false }]); used.direct.rows([invite]);
  await expect(c.completeToken({ token, password }, req(), res)).rejects.toThrow(/invalid, expired/);
  const accepted = tx([{ id: user.id, active: false }], [invite]); accepted.direct.rows([invite]);
  await expect(c.completeToken({ token, password }, req(), res)).resolves.toEqual({ ok: true });
  expect(next).toHaveBeenCalledWith({ staffId: user.id });
});

test('password change rejects an incorrect or concurrently replaced password', async () => {
  const input = { current_password: password, new_password: 'new-fixture-password' }, request = req();
  tx(); await expect(c.changePassword(user, request, input)).rejects.toThrow(/Current password/);
  const raced = tx([{ password_hash: 'changed' }]); raced.direct.rows([{ password_hash }]);
  await expect(c.changePassword(user, request, input)).rejects.toThrow(/Current password/);
  const updated = tx([{ password_hash }]); updated.direct.rows([{ password_hash }]);
  await expect(c.changePassword(user, request, input)).resolves.toEqual({ ok: true });
  const stored = updated.query.mock.calls.find(([sql]) => sql.includes('SET password_hash='))?.[1]?.[3];
  await expect(verifyPassword(input.new_password, String(stored))).resolves.toBe(true);
});

test('MFA enrollment, verification and disable use one-time codes and enforce account policy', async () => {
  vi.stubEnv('MFA_ENCRYPTION_KEY', 'fixture MFA key');
  const secret = generateTotpSecret(), encrypted = encryptTotpSecret(secret), code = generateTotpCode(secret);
  const identity = { ...session, password_hash, mfa_secret: encrypted, mfa_pending_secret: encrypted, mfa_last_step: null, retry_blocked: false };
  const enabled = { ...identity, mfa_enabled: true }, request = Object.assign(req(), { sessionTokenHash: tokenHash }), res = response();
  tx(); await expect(c.startMfa(user, res)).rejects.toThrow(/Sign in/);
  tx([enabled]); await expect(c.startMfa(user, res)).rejects.toThrow(/already enabled/);
  tx([identity]); await expect(c.startMfa(user, res)).resolves.toMatchObject({ otpauth_uri: expect.stringContaining('otpauth://totp/') });
  const db = tx(); db.direct.rows([{ enabled: true, recovery_codes_remaining: 8 }]);
  await expect(c.mfaStatus(user)).resolves.toMatchObject({ recovery_codes_remaining: 8 });
  tx([enabled]); await expect(c.confirmMfa(user, request, { code }, res)).rejects.toThrow(/Start two-factor/);
  tx([{ ...identity, retry_blocked: true }]); await expect(c.confirmMfa(user, request, { code }, res)).rejects.toThrow(/code is invalid/);
  tx([identity]); await expect(c.confirmMfa(user, request, { code }, res)).resolves.toMatchObject({ enabled: true, recovery_codes: expect.any(Array) });
  tx(); await expect(c.verifyMfa({ challenge_token: token, code }, req(), res)).rejects.toThrow(/verification could not be completed/);
  tx([{ staff_id: user.id }], [enabled], []); await expect(c.verifyMfa({ challenge_token: token, code }, req(), res)).rejects.toThrow(/verification could not be completed/);
  tx([{ staff_id: user.id }], [{ ...enabled, retry_blocked: true }], [{}]);
  await expect(c.verifyMfa({ challenge_token: token, code }, req(), res)).rejects.toThrow(/verification could not be completed/);
  tx([{ staff_id: user.id }], [enabled], [{}], [], [], [{ expires_at }]);
  await expect(c.verifyMfa({ challenge_token: token, code }, req(), res)).resolves.toMatchObject({ session: { expires_at } });
  tx([identity]); await expect(c.regenerateMfaCodes(user, { password }, res)).rejects.toThrow(/not enabled/);
  tx([enabled]); await expect(c.regenerateMfaCodes(user, { password }, res)).resolves.toMatchObject({ recovery_codes: expect.any(Array) });
  tx([{ ...enabled, mfa_required: true }]); await expect(c.disableMfa(user, { password, code })).rejects.toThrow(/required/);
  tx([enabled]); await expect(c.disableMfa(user, { password: 'different', code })).rejects.toThrow(/code is invalid/);
  tx([enabled]); await expect(c.disableMfa(user, { password, code })).resolves.toEqual({ enabled: false });
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('MFA_ENCRYPTION_KEY', '');
  vi.stubEnv('SESSION_SECRET', '');
  await expect(c.startMfa(user, res)).rejects.toMatchObject({ status: 503, message: expect.stringContaining('MFA_ENCRYPTION_KEY') });
});
