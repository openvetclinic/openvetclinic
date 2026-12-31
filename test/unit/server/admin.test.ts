import { afterEach, expect, test, vi } from 'vitest';
import { AdminController } from '../../../server/admin.js';
import { clearStaffMfa, hashPassword, invalidateStaffTokens, loadPermissionGrants } from '../../../server/auth.js';
import { DEFAULT_BRANDING } from '../../../shared/branding.js';
import { mockPool, recordId, staff } from './mocks.js';

vi.mock(import('../../../server/auth.js'), async original => ({ ...await original(), hashPassword: vi.fn(),
  loadPermissionGrants: vi.fn().mockResolvedValue([]), clearStaffMfa: vi.fn(), invalidateStaffTokens: vi.fn(), invalidateMfaChallenges: vi.fn(),
}));

const c = new AdminController(), user = staff();
const branding = { ...DEFAULT_BRANDING, clinic_name: 'Vet clinic', location_name: 'Main office' };
const local = { locale: 'en-US', currency: 'USD', time_zone: 'America/New_York', date_format: 'MDY', time_format: '12h', weight_unit: 'kg' };
const target = { id: recordId, name: 'Doctor', role: 'veterinarian', email: 'doctor@example.test', active: true };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

test('localization checks available time zones and prevents currency changes after billing', async () => {
  const db = tx(); db.direct.rows([local]); await expect(c.getLocalization()).resolves.toEqual(local);
  await expect(c.getLocalization()).rejects.toThrow(/Clinic/);
  await expect(c.updateLocalization(user, { ...local, time_zone: 'bad zone' })).rejects.toThrow(/IANA time zone/);
  tx(); await expect(c.updateLocalization(user, local)).rejects.toThrow(/supported by the clinic database/);
  tx([{}], [local], [local]); await expect(c.updateLocalization(user, local)).resolves.toEqual(local);
  tx([{}], [local], [{ has_billing: true }]); await expect(c.updateLocalization(user, { ...local, currency: 'CAD' })).rejects.toThrow(/billing records exist/);
  const cad = { ...local, currency: 'CAD' };
  tx([{}], [local], [{ has_billing: false }], [cad]); await expect(c.updateLocalization(user, { ...cad, currency: 'cad' })).resolves.toEqual(cad);
});

test('branding rejects unsupported logos and poor contrast and reloads persisted settings', async () => {
  const db = tx(); db.direct.rows([branding]); db.direct.rows([branding]);
  await expect(c.getBranding()).resolves.toEqual(branding);
  await expect(c.updateBranding(user, { ...branding, logo_data_url: 'not an image' })).rejects.toThrow();
  await expect(c.updateBranding(user, { ...branding, primary_color: '#FFFFFF' })).rejects.toThrow(/Increase contrast/);
  await expect(c.updateBranding(user, branding)).resolves.toEqual(branding);
  expect(db.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO identity.branding'))).toBe(true);
});

test('staff create and update protect administrator continuity and account activation', async () => {
  const db = tx([target]); db.direct.rows([target]);
  await expect(c.listStaff()).resolves.toEqual([target]);
  await expect(c.createStaff(staff({ role: 'receptionist' }), { ...target, role: 'admin' })).rejects.toThrow(/cannot assign/);
  await expect(c.createStaff(user, target)).resolves.toEqual(target);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO identity.staff'))?.[1]?.at(-1)).toBe(false);
  vi.mocked(hashPassword).mockResolvedValue('password-fixture');
  tx([target]); await expect(c.createStaff(user, { ...target, password: 'fixture-password' })).resolves.toEqual(target);
  tx().reject({ code: '23505' }); await expect(c.createStaff(user, target)).rejects.toThrow(/already exists/);
  tx().reject(new Error('database offline')); await expect(c.createStaff(user, target)).rejects.toThrow(/database offline/);
  tx([{ id: recordId }], [{ ...target, role: 'admin' }]);
  await expect(c.updateStaff(user, recordId, target)).rejects.toThrow(/At least one active Admin/i);
  tx([{ id: recordId }, { id: user.id }], [{ ...target, id: user.id, role: 'admin' }]);
  await expect(c.updateStaff(user, user.id, { ...target, active: false })).rejects.toThrow(/deactivate your own account/);
  tx([], [{ ...target, active: false }], []); await expect(c.updateStaff(user, recordId, target)).rejects.toThrow(/initial password/);
  tx([], [target], [target]); await expect(c.updateStaff(user, recordId, target)).resolves.toEqual(target);
  const promoted = { ...target, role: 'admin' };
  tx([target], [promoted]); await expect(c.updateStaff(user, recordId, { ...promoted, password: 'fixture-password' })).resolves.toEqual(promoted);
  expect(invalidateStaffTokens).toHaveBeenCalled();
});

test('staff grants and access lifecycle validate the target and revoke affected sessions', async () => {
  await expect(c.updateGrants(staff({ role: 'receptionist' }), recordId, { grants: [] })).rejects.toThrow(/Only an Admin/);
  tx([{ ...target, role: 'admin' }]); await expect(c.updateGrants(user, recordId, { grants: [] })).rejects.toThrow(/always have all/);
  tx([target]); await expect(c.updateGrants(user, recordId, { grants: [] })).resolves.toEqual({ grants: [] });
  const grant = { permission: 'clients.read', effect: 'grant' };
  await expect(c.updateGrants(user, recordId, { grants: [grant, grant] })).rejects.toThrow(/only appear once/);
  expect(loadPermissionGrants).toHaveBeenCalled();
  tx([target]); await expect(c.issueToken(user, recordId, { purpose: 'invite' })).rejects.toThrow();
  const expires_at = '2026-05-10';
  tx([{ ...target, active: false }], [{ expires_at }]);
  await expect(c.issueToken(user, recordId, { purpose: 'invite' })).resolves.toMatchObject({ purpose: 'invite', expires_at, path: expect.stringMatching(/^#token\//) });
  tx([target], [{ expires_at }]); await expect(c.issueToken(user, recordId, { purpose: 'recovery' })).resolves.toMatchObject({ purpose: 'recovery' });
  tx([target], [], [target]); await expect(c.resetMfa(user, recordId)).resolves.toEqual(target);
  expect(clearStaffMfa).toHaveBeenCalled();
  tx([target], [{ ...target, mfa_required: true }]);
  await expect(c.setMfaPolicy(user, recordId, { mfa_required: true })).resolves.toMatchObject({ mfa_required: true });
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('MFA_ENCRYPTION_KEY', '');
  vi.stubEnv('SESSION_SECRET', '');
  await expect(c.setMfaPolicy(user, recordId, { mfa_required: true })).rejects.toMatchObject({ status: 503, message: expect.stringContaining('MFA_ENCRYPTION_KEY') });
  tx([target], [{ ...target, mfa_required: false }]);
  await expect(c.setMfaPolicy(user, recordId, { mfa_required: false })).resolves.toMatchObject({ mfa_required: false });
  vi.unstubAllEnvs();
  tx([target], [{}, {}]); await expect(c.revokeStaffSessions(user, recordId)).resolves.toEqual({ revoked: 2 });
  tx([target]); await expect(c.revokeStaffSessions(staff({ role: 'receptionist' }), recordId)).rejects.toThrow(/cannot manage/i);
});
