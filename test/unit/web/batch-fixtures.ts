import type { AuthUser, Clinic, Client } from '../../../web/api.js';

export const day = '2026-01-01', time = day + 'T10:00:00Z';
export const staff = (...permissions: AuthUser['permissions']): AuthUser => ({
  id: 'u', tenant_id: 't', location_id: 'l', name: 'Vet', email: 'vet@example.test', role: 'admin',
  themePreference: 'light', permissions, mfa_enabled: false, mfa_required: false,
});
export const clinic = { today: day, currency: 'USD', locale: 'en-US', time_zone: 'UTC', time_format: '24h', date_format: 'MDY' } as Clinic;
export const client = { id: 'c', name: 'Owner', phone: '', email: '', patients: [], additional_phones: [], additional_emails: [],
  addresses: [], tags: [], preferred_contact: 'none', household: [] } as unknown as Client;
