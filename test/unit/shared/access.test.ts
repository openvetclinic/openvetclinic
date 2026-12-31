import { expect, test } from 'vitest';
import { CONTEXTUAL_HELP, ROLE_TOURS, canAccessTour } from '../../../shared/onboarding.js';
import {
  PERMISSIONS, PERMISSION_GROUPS, ROLES, ROLE_META, canManageStaffRole, hasPermission, resolvePermissions,
} from '../../../shared/rbac.js';
import { canViewReport, reportKinds, reportPermissions, reportTitles } from '../../../shared/reporting.js';

test('permission groups cover the known permissions once and role defaults use known keys', () => {
  const grouped = PERMISSION_GROUPS.flatMap(group => group.items.map(item => item.key));
  expect([...grouped].sort()).toEqual([...PERMISSIONS].sort());
  for (const role of ROLES) {
    expect(ROLE_META[role].label).not.toBe('');
    expect(PERMISSIONS).toEqual(expect.arrayContaining([...ROLE_META[role].permissions]));
  }
});

test('non-admin overrides resolve in permission order and never restrict the administrator', () => {
  expect(hasPermission('receptionist', 'appointments.read')).toBe(true);
  expect(hasPermission('receptionist', 'staff.manage')).toBe(false);
  expect(hasPermission('admin', 'staff.manage')).toBe(true);
  expect(resolvePermissions('receptionist')).toEqual(PERMISSIONS.filter(permission =>
    ROLE_META.receptionist.permissions.includes(permission)));
  const resolved = resolvePermissions('receptionist', [
    { permission: 'staff.manage', effect: 'grant' }, { permission: 'appointments.read', effect: 'revoke' },
  ]);
  expect(resolved).toContain('staff.manage');
  expect(resolved).not.toContain('appointments.read');
  expect(resolvePermissions('admin', [{ permission: 'staff.manage', effect: 'revoke' }])).toEqual(PERMISSIONS);
});

test('delegated managers can manage only non-admin roles whose effective permissions they hold', () => {
  expect(canManageStaffRole({ role: 'admin', permissions: [] }, 'admin')).toBe(true);
  const actor = { role: 'receptionist', permissions: resolvePermissions('receptionist') } as const;
  expect(canManageStaffRole(actor, 'receptionist')).toBe(true);
  expect(canManageStaffRole(actor, 'admin')).toBe(false);
  expect(canManageStaffRole(actor, 'receptionist', [{ permission: 'staff.manage', effect: 'grant' }])).toBe(false);
  expect(canManageStaffRole({ role: 'receptionist', permissions: [] }, 'receptionist')).toBe(false);
});

test('tour authorization requires access to every page including fallbacks', () => {
  const tour = ROLE_TOURS.find(tour => tour.id === 'receptionist-front-desk')!;
  const permissions = ['appointments.read', 'clients.read', 'billing.write'] as const;
  expect(canAccessTour(tour, permissions)).toBe(true);
  expect(canAccessTour(tour, ['appointments.read', 'clients.read'])).toBe(false);
  expect(canAccessTour({ ...tour, steps: [{ ...tour.steps[0], fallbackPage: 'board' }] }, [])).toBe(false);
  expect(canAccessTour({ ...tour, steps: [{ ...tour.steps[0], page: 'unknown' }] }, permissions)).toBe(false);
  expect(canAccessTour({ ...tour, steps: [] }, [])).toBe(true);
  const ids = ROLE_TOURS.map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const help of Object.values(CONTEXTUAL_HELP)) expect(ids).toContain(help.recommendedTour);
});

test('daily reporting accepts either daily permission and other reports require their own', () => {
  expect(canViewReport(['appointments.read'], 'daily')).toBe(true);
  expect(canViewReport(['reports.financial'], 'daily')).toBe(true);
  expect(canViewReport([], 'daily')).toBe(false);
  expect(Object.keys(reportTitles)).toEqual([...reportKinds]);
  for (const kind of ['financial', 'operational', 'clinical'] as const) {
    expect(canViewReport([reportPermissions[kind]], kind)).toBe(true);
    expect(canViewReport(['appointments.read'], kind)).toBe(false);
  }
});
