import { ConflictException } from '@nestjs/common';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_BRANDING } from '../../../shared/branding.js';
import { loadBranding } from '../../../server/admin.js';
import { findClinicConflict, lockClinicSettings, selectAppointmentResources } from '../../../server/clinic-availability.js';
import { OnlineBookingController } from '../../../server/online-booking.js';
import { devLinks, requirePortalSession } from '../../../server/portal.js';
import { clinicalEmailProvider, reminderProviders } from '../../../server/reminder-providers.js';
import { createAppointment, hasPatientOverlap, localStart, lockStaffMembers } from '../../../server/scheduling.js';
import { mockPool, mockRequest, recordId, relatedId, staffId } from './mocks.js';

vi.mock(import('../../../server/admin.js'), async original => ({ ...await original(), loadBranding: vi.fn() }));
vi.mock(import('../../../server/clinic-availability.js'), async original => ({
  ...await original(), findClinicConflict: vi.fn(), lockClinicSettings: vi.fn(), selectAppointmentResources: vi.fn(),
}));
vi.mock(import('../../../server/portal.js'), async original => ({ ...await original(), devLinks: vi.fn(), requirePortalSession: vi.fn() }));
vi.mock(import('../../../server/reminder-providers.js'), async original => ({
  ...await original(), clinicalEmailProvider: vi.fn(), reminderProviders: vi.fn(),
}));
vi.mock(import('../../../server/scheduling.js'), async original => ({
  ...await original(), createAppointment: vi.fn(), hasPatientOverlap: vi.fn(), localStart: vi.fn(), lockStaffMembers: vi.fn(),
}));
const controller = new OnlineBookingController();
const req = Object.assign(mockRequest(), { ip: '192.0.2.1', socket: { remoteAddress: '192.0.2.2' } });
const provider = { id: staffId, name: 'Vet' };
const tech = { id: relatedId, name: 'Tech' };
const client = { id: recordId };
const pet = { id: relatedId };
const type = { id: 'exam', name: 'Exam', duration_minutes: 30, providers: [provider], required_room_category: null,
  required_equipment_ids: [], requires_technician: false, eligible_technician_ids: [], online_allow_new_clients: true,
  online_deposit_cents: 1000, online_lead_time_hours: 2, online_max_days_ahead: 30 };
const slot = { time: '11:00', starts_at: new Date('2026-05-04T11:00:00Z'), ends_at: new Date('2026-05-04T11:30:00Z'),
  available_staff: [provider.id] };
const visit = { type_id: type.id, date: '2026-05-04', time: slot.time, reason: 'Exam' };
const portal = { ...visit, patient_ids: [pet.id] };
const appointment = { id: recordId, room_id: null } as Awaited<ReturnType<typeof createAppointment>>;
const bookingEmail = 'owner@example.test';
const email = vi.fn();
const sms = vi.fn();
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool();
  db.rows([]);
  for (const result of rows) db.rows(result);
  return db;
}

beforeEach(() => {
  vi.mocked(loadBranding).mockResolvedValue({ ...DEFAULT_BRANDING, clinic_name: 'Clinic', location_name: 'Main' });
  vi.mocked(requirePortalSession).mockResolvedValue({ client_id: client.id } as Awaited<ReturnType<typeof requirePortalSession>>);
  vi.mocked(createAppointment).mockResolvedValue(appointment);
  vi.mocked(localStart).mockResolvedValue(slot.starts_at);
  vi.mocked(reminderProviders).mockReturnValue({ email, sms });
  vi.stubEnv('TWILIO_ACCOUNT_SID', undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

test('configuration hides resource requirements and slots filter unavailable staff, closures and rooms', async () => {
  const db = mockPool();
  db.direct.rows([{ time_zone: 'UTC' }]); db.direct.rows([type]); db.direct.rows([{ name: 'Dog' }]);
  const config = await controller.config();
  expect(config).toMatchObject({ time_zone: 'UTC', species: ['Dog'], types: [{ id: type.id }] });
  expect(config.types[0]).not.toHaveProperty('required_equipment_ids');
  tx([type], [{ ...slot, available_staff: [] }, slot, slot, slot]);
  vi.mocked(findClinicConflict).mockResolvedValueOnce({} as NonNullable<Awaited<ReturnType<typeof findClinicConflict>>>);
  vi.mocked(selectAppointmentResources).mockRejectedValueOnce(new ConflictException('No room'));
  await expect(controller.slots({ ...visit, provider_id: provider.id })).resolves.toEqual({ slots: [{ time: slot.time, providers: [provider] }] });
  tx([{ ...type, requires_technician: true }], [tech], [slot, { ...slot, available_staff: [provider.id, tech.id] }]);
  await expect(controller.slots(visit)).resolves.toMatchObject({ slots: [{ providers: [provider] }] });
  tx([type]);
  await expect(controller.slots({ ...visit, provider_id: relatedId })).rejects.toThrow(/provider is not available/);
  tx();
  await expect(controller.slots(visit)).rejects.toThrow(/visit type/i);
  tx([type], [slot]);
  vi.mocked(selectAppointmentResources).mockRejectedValueOnce(new Error('unavailable'));
  await expect(controller.slots(visit)).rejects.toThrow('unavailable');
});

test('code delivery normalizes contact, handles demo fallback, rate limits and transport errors', async () => {
  const body = { channel: 'email', contact: ' OWNER@EXAMPLE.TEST ' };
  await expect(controller.requestCode(req, body)).rejects.toThrow(/cannot send/);
  vi.mocked(devLinks).mockReturnValue(true);
  tx([], [{ id: recordId }]);
  await expect(controller.requestCode(req, body)).resolves.toMatchObject({ dev_code: expect.stringMatching(/^\d{6}$/) });
  vi.mocked(clinicalEmailProvider).mockReturnValue(email);
  tx([], [{ id: recordId }]);
  await expect(controller.requestCode(req, body)).resolves.not.toHaveProperty('dev_code');
  expect(email).toHaveBeenCalledWith(expect.objectContaining({ to: bookingEmail, subject: 'Your booking code' }));
  tx();
  await expect(controller.requestCode(req, body)).rejects.toThrow(/Too many codes/);
  tx([], [{ id: recordId }]);
  email.mockRejectedValueOnce(new Error('Transport'));
  await expect(controller.requestCode(req, body)).rejects.toThrow(/could not send/);
  vi.stubEnv('TWILIO_ACCOUNT_SID', 'fixture-account');
  tx([], [{ id: recordId }]);
  await expect(controller.requestCode(req, { channel: 'sms', contact: '+1 (555) 123-4567' })).resolves.not.toHaveProperty('dev_code');
  expect(sms).toHaveBeenCalledWith(expect.objectContaining({ to: '+15551234567', kind: 'booking_code' }));
});

test('portal preflight and booking require owned pets and recheck live slots', async () => {
  const db = tx([], [pet], [type]);
  vi.mocked(hasPatientOverlap).mockResolvedValue(true);
  await expect(controller.checkPetOverlap(req, portal)).resolves.toEqual({ overlap: true });
  expect(hasPatientOverlap).toHaveBeenCalledWith(db.db, [pet.id], slot.starts_at, slot.ends_at, undefined, client.id);
  tx([], []);
  await expect(controller.checkPetOverlap(req, portal)).rejects.toThrow(/own account/);
  tx([type], []);
  await expect(controller.book(req, portal)).rejects.toThrow(/no longer open/);
  tx([type], [slot], [pet]);
  await expect(controller.book(req, portal)).resolves.toMatchObject({ provider, room: null, type: 'Exam' });
  expect(lockStaffMembers).toHaveBeenCalledWith(expect.anything(), [provider.id]);
  expect(createAppointment).toHaveBeenCalledWith(expect.anything(), null, expect.objectContaining({ patient_id: pet.id, technician_id: null }),
    undefined, false, { clientId: client.id, deposit: 1000 });
  vi.mocked(createAppointment).mockResolvedValueOnce({ ...appointment, room_id: relatedId });
  tx([{ ...type, requires_technician: true }], [tech], [{ ...slot, available_staff: [provider.id, tech.id] }], [pet], [{ name: 'Exam 2' }]);
  await expect(controller.book(req, portal)).resolves.toMatchObject({ room: 'Exam 2' });
});

test('verified guest booking reuses matching records or creates client and pet, with clear conflict errors', async () => {
  vi.mocked(devLinks).mockReturnValue(true);
  const codeDb = tx([], [{ id: recordId }]);
  const { verification_id, dev_code } = await controller.requestCode(req, { channel: 'email', contact: bookingEmail });
  const code_hash = codeDb.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO portal.booking_verification'))?.[1]?.at(-1);
  const verified = { contact_channel: 'email', contact_value: bookingEmail, code_hash };
  const guest = { ...visit, verification_id, code: dev_code, client_name: 'Alex', email: bookingEmail, pets: [{ name: 'Milo', species: 'Dog' }] };
  tx();
  await expect(controller.book(req, guest)).rejects.toThrow(/wrong or has expired/);
  const wrong = tx([verified]);
  await expect(controller.book(req, { ...guest, email: 'other@example.test' })).rejects.toThrow(/wrong or has expired/);
  expect(wrong.query.mock.calls.some(([sql]) => sql.includes('attempts=attempts+1'))).toBe(true);
  tx([verified], [], [type], [slot], [], [client], [{ name: 'Dog' }], [pet]);
  await expect(controller.book(req, guest)).resolves.toMatchObject({ id: appointment.id });
  const fresh = tx([verified], [], [type], [slot], [], [], [], [client], [{ name: 'Dog' }], [], [pet]);
  await expect(controller.book(req, guest)).resolves.toMatchObject({ id: appointment.id });
  expect(fresh.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO registry.patient'))).toBe(true);
  for (const [config, results, message] of [
    [type, [[client, client]], /cannot match/],
    [{ ...type, online_allow_new_clients: false }, [[]], /current clients/],
    [type, [[], [client]], /client portal/],
    [type, [[client], []], /pet type/],
    [type, [[client], [{ name: 'Dog' }], [pet, pet]], /right pet/],
  ] as const) {
    tx([verified], [], [config], [slot], [], ...results.map(rows => [...rows]));
    await expect(controller.book(req, guest)).rejects.toThrow(message);
  }
  tx([verified], [], [type], [slot], [], [client], [{ name: 'Dog' }], [pet]);
  await expect(controller.book(req, { ...guest, pets: [guest.pets[0], guest.pets[0]] })).rejects.toThrow(/each pet once/);
});
