import { afterEach, expect, test, vi } from 'vitest';
import { getClientProfile, saveClientProfile, saveMarketingConsent } from '../../../server/client-profile.js';
import { RegistryController } from '../../../server/registry.js';
import { applyBereavement, mergeRecord, patientHistory, recordSympathyCard, transferPatient } from '../../../server/registry-actions.js';
import { lockSmsNumber } from '../../../server/sms-inbox.js';
import { emitWebhookEvent } from '../../../server/webhooks.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/client-profile.js'), async original => ({
  ...await original(), getClientProfile: vi.fn(), saveClientProfile: vi.fn(), saveMarketingConsent: vi.fn(),
}));
vi.mock(import('../../../server/registry-actions.js'), async original => ({
  ...await original(), applyBereavement: vi.fn(), mergeRecord: vi.fn(), patientHistory: vi.fn(),
  recordSympathyCard: vi.fn(), transferPatient: vi.fn(),
}));
vi.mock(import('../../../server/sms-inbox.js'), async original => ({ ...await original(), lockSmsNumber: vi.fn() }));
vi.mock(import('../../../server/webhooks.js'), async original => ({ ...await original(), emitWebhookEvent: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
const controller = new RegistryController();
const user = staff();
const client = { id: recordId, name: 'Alex', email: 'owner@example.test', phone: '+15551234567', version: 2 };
const pet = { id: relatedId, client_id: recordId, name: 'Milo', species: 'dog' };
const location = { today: '2026-05-04' };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}

test('registry separates billing-only searches and hides insurance details from kennel users', async () => {
  const db = mockPool();
  db.direct.rows([client]);
  await expect(controller.list(staff({ role: 'accounting', permissions: ['billing.read'] }), '123')).resolves.toEqual([client]);
  expect(db.direct.query.mock.lastCall?.[0]).toContain("'[]'::json AS patients");
  await expect(controller.list(staff({ role: 'kennel' }), 'Milo', 'VIP', recordId)).resolves.toEqual([]);
  expect(db.direct.query.mock.lastCall?.[0]).not.toContain('insurance_policy');
  expect(db.direct.query.mock.lastCall?.[1]?.slice(-1)).toEqual(['vip']);
  await controller.list(staff({ permissions: ['billing.read'] }), '123');
  expect(db.direct.query.mock.lastCall?.[0]).toContain('insurance_policy');
});

test('creating a client validates consent and persists profile, contact and SMS preference', async () => {
  const input = { ...client, reminder_sms: true, reminder_email: true, appointment_contact: 'email', marketing_sms: true };
  tx([{ ...client, reminder_sms: true }], []);
  await expect(controller.create(user, input)).resolves.toMatchObject(client);
  expect(lockSmsNumber).toHaveBeenCalledWith(expect.anything(), client.phone);
  expect(saveClientProfile).toHaveBeenCalledWith(expect.anything(), user.id, recordId, expect.any(Object));
  expect(saveMarketingConsent).toHaveBeenCalledWith(expect.anything(), user.id, recordId,
    { marketing_email: undefined, marketing_sms: true }, { email: false, sms: false });
  expect(getClientProfile).toHaveBeenCalled();
  expect(emitWebhookEvent).toHaveBeenCalledWith('client.created', { id: recordId }, expect.anything());
  tx([{ ...client, reminder_sms: true }], [{ opted_out: true }]);
  await expect(controller.create(user, input)).rejects.toThrow(/opted out/);
  tx([client]);
  await expect(controller.create(user, { name: client.name })).resolves.toEqual(client);
  expect(() => controller.create(user, { name: 'Alex', reminder_email: true, marketing_email: true, reminder_sms: true })).toThrow();
});

test('client edits reject stale versions and suppress reminders only when consent changes', async () => {
  tx([{ version: 1 }]);
  await expect(controller.update(user, recordId, client)).rejects.toThrow(/changed/);
  const modified = { ...client, reminder_email: false, reminder_sms: false, email_changed: true,
    sms_changed: true, preference_changed: true, email_moved: true, sms_moved: false, appointment_contact: 'sms' };
  const db = tx([client], [modified]);
  await expect(controller.update(user, recordId, client)).resolves.toMatchObject({ id: recordId, appointment_contact: 'sms' });
  expect(db.query.mock.calls.find(([sql]) => sql.includes('UPDATE scheduling.reminder'))?.[1]?.slice(-2)).toEqual([true, true]);
  const unchanged = tx([client], [client]);
  await expect(controller.update(user, recordId, client)).resolves.toEqual(client);
  expect(unchanged.query.mock.calls.some(([sql]) => sql.includes('UPDATE scheduling.reminder'))).toBe(false);
  tx([client], [{ ...client, reminder_sms: true }], [{ opted_out: true }]);
  await expect(controller.update(user, recordId, { ...client, reminder_sms: true })).rejects.toThrow(/opted out/);
});

test('patient edits preserve lifecycle semantics and reject invalid dates or duplicate chips', async () => {
  tx([location], [pet]);
  await expect(controller.addPatient(user, recordId, pet)).resolves.toEqual(pet);
  expect(emitWebhookEvent).toHaveBeenCalledWith('patient.created', { id: relatedId, client_id: recordId }, expect.anything());
  const deceased = { ...pet, status: 'deceased', deceased: true, deceased_on: location.today };
  const db = tx([location], [pet], [deceased]);
  await expect(controller.editPatient(user, recordId, relatedId, { ...pet, deceased: true })).resolves.toEqual(deceased);
  expect(applyBereavement).toHaveBeenCalledWith(expect.anything(), user.id, relatedId);
  expect(db.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE registry.patient'))?.[1]?.[17]).toBe(location.today);
  tx([location], [deceased], [pet]);
  await expect(controller.editPatient(user, recordId, relatedId, { ...pet, deceased: false })).resolves.toEqual(pet);
  tx([location], [deceased], [deceased]);
  await expect(controller.editPatient(user, recordId, relatedId, pet)).resolves.toEqual(deceased);
  for (const [fields, message] of [
    [{ birth_date: '2026-05-05' }, /Birth date/], [{ deceased_on: '2026-05-05' }, /future/],
    [{ deceased_cause: 'Not applicable' }, /only for a deceased/],
    [{ deceased: true, birth_date: '2026-04-01', deceased_on: '2026-03-01' }, /precede/],
  ] as const) {
    tx([location]);
    await expect(controller.addPatient(user, recordId, { ...pet, ...fields })).rejects.toThrow(message);
  }
  for (const [error, message] of [
    [{ constraint: 'unique_patient_microchip' }, /microchip/], [{ code: '40P01' }, /activity changed/], [{}, /write failed/],
  ] as const) {
    const failure = tx([location]);
    failure.reject(Object.assign(new Error('write failed'), error));
    await expect(controller.addPatient(user, recordId, pet)).rejects.toThrow(message);
  }
  tx([location], []);
  await expect(controller.addPatient(user, recordId, pet)).rejects.toThrow(/Client/);
  expect(() => controller.addPatient(user, recordId, { ...pet, birth_date: '2022-05-04', estimated_age_months: 12 })).toThrow();
});

test('registry delegates merge, transfer, history and sympathy actions with validated IDs', async () => {
  const target = { target_id: user.id, reason: 'Correct duplicate' };
  controller.mergeClient(user, recordId, target);
  controller.mergePatient(user, recordId, relatedId, target);
  controller.transfer(user, recordId, relatedId, target);
  tx();
  await controller.history(recordId, relatedId);
  controller.sympathyCard(user, recordId, relatedId, { method: 'logged', message: 'With sympathy' });
  expect(mergeRecord).toHaveBeenNthCalledWith(1, user.id, 'client', recordId, user.id, target.reason);
  expect(mergeRecord).toHaveBeenNthCalledWith(2, user.id, 'patient', relatedId, user.id, target.reason, recordId);
  expect(transferPatient).toHaveBeenCalledWith(user.id, recordId, relatedId, user.id, target.reason);
  expect(patientHistory).toHaveBeenCalledWith(expect.anything(), recordId, relatedId);
  expect(recordSympathyCard).toHaveBeenCalledWith(user.id, recordId, relatedId, 'logged', 'With sympathy');
});
