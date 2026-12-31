import { afterEach, expect, test, vi } from 'vitest';
import { buildOtpAuthUri, decodeBase32, encodeBase32, encryptTotpSecret, generateRecoveryCodes, generateTotpCode,
  generateTotpSecret, isMfaEncryptionConfigured, matchingTotpStep, normalizeRecoveryCode, verifyTotpCode } from '../../../server/totp.js';

const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

test('Base32 matches the RFC 4648 vectors and rejects malformed inputs', () => {
  for (const [plain, encoded] of [['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB']]) {
    expect(encodeBase32(Buffer.from(plain))).toBe(encoded);
    expect(decodeBase32(encoded.toLowerCase().padEnd(8, '='))).toEqual(Buffer.from(plain));
  }
  expect(encodeBase32(new Uint8Array())).toBe('');
  for (const invalid of ['', '!', 'MYA', 'MZ']) expect(() => decodeBase32(invalid)).toThrow('Invalid Base32 secret');
});

test('TOTP matches the RFC 6238 test counter with the configured six digits and validates the time window', () => {
  vi.useFakeTimers();
  vi.setSystemTime(59_000);
  expect(generateTotpCode(secret)).toBe('287082');
  expect(matchingTotpStep(secret, '287082')).toBe(1);
  expect(matchingTotpStep(secret, '287082', { timeStep: 2 })).toBe(1);
  expect(verifyTotpCode(secret, '287082', { timeStep: 2, window: 0 })).toBe(false);
  expect(verifyTotpCode(secret, 'not a code')).toBe(false);
});

test('configured encryption round-trips generated secrets and rejects invalid envelopes', () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SESSION_SECRET', undefined);
  vi.stubEnv('MFA_ENCRYPTION_KEY', undefined);
  expect(isMfaEncryptionConfigured()).toBe(false);
  expect(() => encryptTotpSecret(secret)).toThrow('Configure MFA_ENCRYPTION_KEY');
  for (const env of ['SESSION_SECRET', 'MFA_ENCRYPTION_KEY'] as const) {
    vi.stubEnv(env, 'test-only-fixture');
    expect(isMfaEncryptionConfigured()).toBe(true);
    const generated = generateTotpSecret();
    expect(decodeBase32(generated)).toHaveLength(20);
    const encrypted = encryptTotpSecret(generated);
    expect(encrypted).toMatch(/^enc:v1:/);
    const code = generateTotpCode(generated, 42);
    expect(verifyTotpCode(encrypted, code, { timeStep: 42, window: 0 })).toBe(true);
    vi.stubEnv(env, 'different-test-fixture');
    expect(verifyTotpCode(encrypted, code, { timeStep: 42 })).toBe(false);
    vi.stubEnv(env, undefined);
  }
  vi.stubEnv('NODE_ENV', 'test');
  expect(isMfaEncryptionConfigured()).toBe(true);
  expect(verifyTotpCode(encryptTotpSecret(secret), '287082', { timeStep: 1 })).toBe(true);
  expect(verifyTotpCode('enc:invalid', '287082', { timeStep: 1 })).toBe(false);
});

test('enrollment URIs retain account details and recovery codes normalize consistently', () => {
  const uri = buildOtpAuthUri({ issuer: 'Pip & Mo', account: 'vet@example.test', secret });
  expect(uri).toContain('otpauth://totp/Pip%20%26%20Mo:vet%40example.test?');
  expect(Object.fromEntries(new URL(uri).searchParams)).toEqual({ secret, issuer: 'Pip & Mo', algorithm: 'SHA1', digits: '6', period: '30' });
  const codes = generateRecoveryCodes();
  expect(new Set(codes).size).toBe(8);
  for (const code of codes) {
    expect(code).toMatch(/^(?:[A-Z2-7]{4}-){3}[A-Z2-7]{4}$/);
    expect(normalizeRecoveryCode(code.toLowerCase())).toBe(code.replaceAll('-', ''));
  }
  expect(normalizeRecoveryCode('ABCD-0123')).toBeNull();
});
