import { generateKeyPairSync, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { request } from 'node:https';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { hashToken } from '../../../server/auth.js';
import { OidcController } from '../../../server/oidc.js';
import { resolvePublicDestination } from '../../../server/webhooks.js';
import { mockPool, mockRequest, mockResponse, recordId, staff } from './mocks.js';

vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:http', async original => ({ ...await original<typeof import('node:http')>(), request: vi.fn() }));
vi.mock(import('../../../server/webhooks.js'), async original => ({ ...await original(), resolvePublicDestination: vi.fn() }));

const c = new OidcController(), user = staff(), origin = 'https://clinic.example.test';
const issuer = 'https://id.example.test';
const provider = { enabled: true, provider_name: 'Fixture ID', issuer_url: issuer, client_id: 'clinic-client',
  scopes: 'openid email profile', auto_link_by_email: true, client_secret_encrypted: null, version: '2026-05-04' };
const discovery = { issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/keys',
  code_challenge_methods_supported: ['S256'] };
const req = (query = {}, headers: Record<string, string> = { host: 'clinic.example.test' }, secure = true) =>
  Object.assign(mockRequest({ headers, query }), { headers, secure });
const response = () => Object.assign(mockResponse().res, { redirect: vi.fn(), cookie: vi.fn(), clearCookie: vi.fn(), setHeader: vi.fn() });
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
function network(value: unknown, statusCode = 200, transport = request) {
  vi.mocked(transport).mockImplementationOnce(((_url: URL, options: { lookup: (host: string, options: object,
    cb: (error: Error | null, address: string, family: number) => void) => void }, cb: (r: unknown) => void) => {
    const resolved = vi.fn(); options.lookup(_url.hostname, {}, resolved);
    expect(resolved).toHaveBeenCalledWith(null, expect.any(String), expect.any(Number));
    const r = Object.assign(new EventEmitter(), { statusCode, destroy: vi.fn() });
    return Object.assign(new EventEmitter(), { end() { cb(r); r.emit('data', Buffer.from(JSON.stringify(value))); r.emit('end'); } });
  }) as typeof request);
}
beforeEach(() => {
  vi.stubEnv('OIDC_CALLBACK_ORIGIN', origin);
  vi.mocked(resolvePublicDestination).mockResolvedValue([{ address: '192.0.2.10', family: 4 }]);
});

test('OIDC discovery retries connection errors, rejects oversized responses and supports localhost development', async () => {
  vi.mocked(resolvePublicDestination).mockResolvedValueOnce([{ address: '192.0.2.10', family: 4 }, { address: '192.0.2.11', family: 4 }]);
  vi.mocked(request).mockImplementationOnce((() => {
    const req = Object.assign(new EventEmitter(), { end: () => req.emit('error', new Error('offline')) });
    return req;
  }) as unknown as typeof request);
  network(discovery);
  await expect(c.testDiscovery({ issuer_url: issuer })).resolves.toEqual(discovery);
  network('x'.repeat(256_001));
  await expect(c.testDiscovery({ issuer_url: issuer })).rejects.toThrow(/Discovery failed/);
  vi.mocked(resolvePublicDestination).mockResolvedValueOnce([]);
  await expect(c.testDiscovery({ issuer_url: issuer })).rejects.toThrow(/Discovery failed/);
  const localhost = 'http://localhost:4001';
  const local = Object.fromEntries(Object.entries(discovery).map(([key, val]) => [key, typeof val === 'string' ? val.replace(issuer, localhost) : val]));
  network(local, 200, httpRequest);
  await expect(c.testDiscovery({ issuer_url: localhost })).resolves.toEqual(local);
  await expect(c.testDiscovery({ issuer_url: 'http://id.example.test' })).rejects.toThrow(/HTTPS issuer/);
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

test('status, discovery, and authorization start use the configured canonical origin and PKCE', async () => {
  const db = tx([provider]); const res = response();
  await expect(c.status(req())).resolves.toEqual({ enabled: false });
  db.direct.rows([provider]); await expect(c.status(req())).resolves.toEqual({ enabled: true, provider_name: provider.provider_name });
  await c.start(req(), res); expect(res.redirect).toHaveBeenLastCalledWith('/?sso_error=signin');
  db.direct.rows([provider]); await c.start(req({}, { host: 'localhost' }, false), res);
  expect(res.redirect).toHaveBeenLastCalledWith(expect.stringContaining(origin));
  db.direct.rows([provider]); network({ ...discovery, issuer: 'https://other.example.test' });
  await c.start(req(), res); expect(res.redirect).toHaveBeenLastCalledWith('/?sso_error=signin');
  db.direct.rows([provider]); network(discovery); await c.start(req(), res);
  const url = new URL(res.redirect.mock.lastCall![0]);
  expect(url.origin).toBe(issuer);
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(res.cookie).toHaveBeenCalledWith('ovc_oidc_state', hashToken(url.searchParams.get('state')!), expect.objectContaining({ secure: true, httpOnly: true }));
  const changed = tx([{ ...provider, enabled: false }]);
  changed.direct.rows([provider]); network(discovery);
  await c.start(req(), res);
  expect(res.redirect).toHaveBeenLastCalledWith('/?sso_error=signin');
  expect(changed.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO identity.oidc_auth_state'))).toBe(false);
  network(discovery); await expect(c.testDiscovery({ issuer_url: issuer })).resolves.toEqual(discovery);
  network({}, 502); await expect(c.testDiscovery({ issuer_url: issuer })).rejects.toThrow();
  changed.direct.rows([provider]); network({ ...discovery, code_challenge_methods_supported: ['plain'] });
  await expect(c.testDiscovery({})).rejects.toThrow(/Discovery failed/);
  vi.stubEnv('OIDC_CALLBACK_ORIGIN', origin + '/not-an-origin');
  changed.direct.rows([provider]); await expect(c.status(req())).resolves.toEqual({ enabled: false });
  vi.stubEnv('OIDC_CALLBACK_ORIGIN', '');
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', '');
  changed.direct.rows([provider]); await expect(c.status(req({}, { host: 'localhost:4000' }, false))).resolves.toMatchObject({ enabled: true });
});

test('callback rejects absent or expired authorization state without contacting the identity provider', async () => {
  const db = tx(), res = response(), state = 'A'.repeat(43), headers = { cookie: 'ovc_oidc_state=' + hashToken(state) };
  await c.callback(req(), res);
  expect(res.redirect).toHaveBeenLastCalledWith('/?sso_error=signin');
  await c.callback(req({ state, code: 'code' }, headers), res);
  expect(db.direct.query.mock.calls.some(([sql]) => sql.includes('UPDATE identity.oidc_auth_state'))).toBe(true);
  expect(request).not.toHaveBeenCalled();
  const authState = { redirect_uri: origin + '/api/v1/auth/oidc/callback' };
  db.direct.rows([authState]);
  await c.callback(req({ state, error: 'access_denied' }, headers), res);
  expect(res.redirect).toHaveBeenLastCalledWith('/?sso_error=signin');
  db.direct.rows([authState]); db.direct.rows([provider]);
  await c.callback(req({ state, code: 'code', iss: 'https://different.example.test' }, headers), res);
  expect(request).not.toHaveBeenCalled();
});

test('callback accepts a valid signed identity, rejects a stale provider and requires an active staff link', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture', use: 'sig', alg: 'ES256' };
  const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000), nonce = 'fixture-nonce', state = 'B'.repeat(43);
  const signed = (extra = {}) => {
    const payload = encode({ iss: issuer, aud: provider.client_id, sub: 'staff-fixture', nonce, iat: now, exp: now + 300,
      email: user.email, email_verified: true, ...extra });
    const message = encode({ alg: 'ES256', kid: jwk.kid }) + '.' + payload;
    return message + '.' + sign('sha256', Buffer.from(message), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  };
  const headers = { cookie: 'ovc_oidc_state=' + hashToken(state) };
  const authState = { redirect_uri: origin + '/api/v1/auth/oidc/callback', created_at: provider.version, nonce_hash: hashToken(nonce), code_verifier: 'fixture-verifier' };
  const expires = [{ expires_at: new Date('2026-05-05T00:00:00Z') }];
  const active = { ...user, active: true };
  vi.stubEnv('OIDC_ENCRYPTION_KEY', 'oidc fixture encryption key');
  const configDb = tx();
  await c.saveConfig(req(), user, { ...provider, client_secret: 'fixture-secret' });
  const encrypted = configDb.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO identity.oidc_provider'))?.[1]?.[6];
  for (const scenario of ['active', 'inactive', 'stale', 'unverifiable', 'mfa', 'upstream-mfa', 'autolink', 'ambiguous', 'duplicate',
    'expired-token', 'wrong-audience', 'wrong-nonce', 'invalid-token', 'client-basic', 'client-post', 'client-unsupported', 'client-unreadable']) {
    const linked = ['autolink', 'ambiguous', 'duplicate'].includes(scenario)
      ? [[], scenario === 'ambiguous' ? [active, { ...active, id: recordId }] : [active], scenario === 'autolink' ? [{}] : []]
      : [[{ ...active, active: scenario !== 'inactive', mfa_enabled: ['mfa', 'upstream-mfa'].includes(scenario) }]];
    const db = tx([{ ...provider, version: scenario === 'stale' ? 'later' : provider.version }], ...linked, [], expires);
    db.direct.rows([authState]);
    db.direct.rows([{ ...provider, client_secret_encrypted: scenario === 'client-unreadable' ? 'invalid' : scenario.startsWith('client-') ? encrypted : null }]);
    const claims = scenario === 'upstream-mfa' ? { amr: ['mfa'], aud: [provider.client_id, 'other'], azp: provider.client_id, nbf: now }
      : scenario === 'expired-token' ? { exp: now - 1 } : scenario === 'wrong-nonce' ? { nonce: 'other' }
      : scenario === 'wrong-audience' ? { aud: 'another-client' } : {};
    const metadata = scenario === 'client-post' ? { ...discovery, token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'] }
      : scenario === 'client-unsupported' ? { ...discovery, token_endpoint_auth_methods_supported: ['none'] } : discovery;
    network(metadata);
    if (scenario === 'client-post') network({}, 401);
    if (!['client-unsupported', 'client-unreadable'].includes(scenario)) {
      network({ id_token: scenario === 'invalid-token' ? 'invalid' : signed(claims) });
      if (scenario !== 'invalid-token') network({ keys: scenario === 'unverifiable' ? [] : [jwk] });
    }
    const res = response();
    await c.callback(req({ state, code: 'fixture-code', iss: issuer }, headers), res);
    const expected = ['active', 'upstream-mfa', 'autolink', 'client-basic', 'client-post'].includes(scenario) ? '/?sso_login=1'
      : ['inactive', 'ambiguous', 'duplicate'].includes(scenario) ? '/?sso_error=account'
      : scenario === 'mfa' ? '/?sso_mfa=1' : '/?sso_error=signin';
    expect(res.redirect).toHaveBeenLastCalledWith(expected);
  }
});

test('staff identity administration validates authority, redacts credentials, and links and unlinks subjects', async () => {
  const db = tx([]); db.direct.rows([provider]); db.direct.rows([]);
  await expect(c.saveConfig(req(), staff({ role: 'receptionist' }), provider)).rejects.toThrow(/Only clinic administrators/);
  await expect(c.saveConfig(req(), user, { ...provider, issuer_url: '' })).rejects.toThrow(/callback origin/);
  await expect(c.saveConfig(req(), user, { ...provider, issuer_url: 'http://id.example.test' })).rejects.toThrow();
  await expect(c.saveConfig(req(), user, { ...provider, client_secret: 'fixture-secret' }))
    .resolves.toMatchObject({ has_client_secret: false, callback_url: expect.stringContaining(origin) });
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO identity.oidc_provider'))?.[1]?.[6]).toMatch(/^enc:v1:/);
  tx(); await expect(c.config(req())).resolves.toMatchObject({ enabled: false, links: [] });
  tx(); await expect(c.link(user, recordId, { subject: 'fixture' })).rejects.toThrow(/Save an OIDC issuer/);
  tx([provider], [{ ...user, id: recordId }], [], [{ staff_id: recordId, subject: 'fixture' }]);
  await expect(c.link(user, recordId, { subject: 'fixture' })).resolves.toMatchObject({ subject: 'fixture' });
  tx([provider], [{ ...user, id: recordId }], []).reject({ code: '23505' });
  await expect(c.link(user, recordId, { subject: 'fixture' })).rejects.toThrow(/already linked/);
  tx([provider], [{ ...user, id: recordId }], [], [{ id: recordId }]);
  await expect(c.unlink(user, recordId)).resolves.toEqual({ unlinked: true });
  tx(); await expect(c.unlink(user, recordId)).rejects.toThrow(/link not found/);
  tx([provider], [{ ...user, id: recordId }], []);
  await expect(c.unlink(user, recordId)).rejects.toThrow(/link not found/);
});
