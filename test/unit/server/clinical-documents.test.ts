import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ClientDischargeController, ClinicalDocumentsController, DocumentTemplatesController } from '../../../server/clinical-documents.js';
import { clinicalPdf } from '../../../server/pdf.js';
import { clinicalEmailProvider, clinicalSmsProvider } from '../../../server/reminder-providers.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/pdf.js'), async original => ({ ...await original(), clinicalPdf: vi.fn() }));
vi.mock(import('../../../server/reminder-providers.js'), async original => ({
  ...await original(), clinicalEmailProvider: vi.fn(), clinicalSmsProvider: vi.fn(),
}));
const controller = new ClinicalDocumentsController();
const templates = new DocumentTemplatesController();
const user = staff();
const visit = { id: relatedId, patient: 'Milo', client: 'Alex', clinic: 'Vet clinic',
  phone: '+15551234567', email: 'owner@example.test', sms_blocked: false };
const doc = { id: recordId, title: 'Recovery', body: 'Rest\nCall if needed' };
const pdf = Buffer.from('%PDF-fixture');
const sign = { signer_name: 'Alex', signer_capacity: 'Owner', accepted: true };
const email = vi.fn();
const sms = vi.fn();
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
beforeEach(() => {
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', 'https://clinic.example.test');
  vi.mocked(clinicalPdf).mockResolvedValue(pdf);
  vi.mocked(clinicalEmailProvider).mockReturnValue(email);
  vi.mocked(clinicalSmsProvider).mockReturnValue(sms);
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

test('templates fall back to defaults and accept per-kind overrides', async () => {
  const override = { kind: 'surgery', title: doc.title, body: doc.body };
  tx([override]);
  await expect(templates.list()).resolves.toEqual(expect.arrayContaining([override, expect.objectContaining({ kind: 'discharge' })]));
  tx();
  await expect(templates.save(user, override.kind, override)).resolves.toEqual(override);
  expect(() => templates.save(user, 'unknown', override)).toThrow();
});

test('visit lists, issues, signs and archives consent, and rejects unsigned archives and duplicate signatures', async () => {
  tx([visit], [doc], []);
  await expect(controller.list(user, relatedId)).resolves.toMatchObject({ consent: [doc], discharge: [], sms_available: true });
  tx([{ ...visit, sms_blocked: true }]);
  await expect(controller.list(user, relatedId)).resolves.toMatchObject({ sms_available: false });
  tx([{ ...visit, phone: '' }]);
  await expect(controller.list(user, relatedId)).resolves.toMatchObject({ sms_available: false });
  tx();
  await expect(controller.list(user, relatedId)).rejects.toThrow(/Visit/);
  tx([visit], [doc]);
  await expect(controller.issueConsent(user, relatedId, { ...doc, kind: 'anesthesia' })).resolves.toEqual(doc);
  const signedAt = new Date('2026-05-04T16:00:00Z');
  tx([visit], [doc], [{ signedAt }], [{ ...doc, signed_at: signedAt }]);
  await expect(controller.sign(user, relatedId, recordId, sign)).resolves.toMatchObject({ signed_at: signedAt });
  expect(clinicalPdf).toHaveBeenCalledWith('Signed clinical consent', expect.arrayContaining(['Rest', 'Call if needed','Signed by: Alex']));
  tx([visit], [{ ...doc, signed_at: signedAt }]);
  await expect(controller.sign(user, relatedId, recordId, sign)).rejects.toThrow(/already signed/);
  const res = mockResponse();
  Object.assign(res.res, { attachment: vi.fn().mockReturnThis() });
  tx([visit], [{ pdf: null }]);
  await expect(controller.archive(user, relatedId, recordId, res.res)).rejects.toThrow(/before downloading/);
  tx([visit], [{ pdf }]);
  await controller.archive(user, relatedId, recordId, res.res);
  expect(res.type).toHaveBeenCalledWith('application/pdf');
  expect(res.send).toHaveBeenCalledWith(pdf);
});

test('email and SMS deliver only to the current recipient and track unconfirmed attempts', async () => {
  const emailInput = { recipient: visit.email };
  const smsInput = { recipient: visit.phone };
  tx([visit], [doc]);
  await expect(controller.saveDischarge(user, relatedId, doc)).resolves.toEqual(doc);
  tx([visit], [doc], [doc]);
  await expect(controller.email(user, relatedId, recordId, emailInput)).resolves.toEqual({ status: 'sent' });
  expect(email).toHaveBeenCalledWith(expect.objectContaining({ to: visit.email, text: expect.stringContaining('/api/v1/client-discharge/') }));
  tx([visit], [doc], [doc]);
  await expect(controller.sms(user, relatedId, recordId, smsInput)).resolves.toEqual({ status: 'sent' });
  expect(sms).toHaveBeenCalledWith(expect.objectContaining({ to: visit.phone, kind: 'discharge' }));
  tx([{ ...visit, email: 'old@example.test' }]);
  await expect(controller.email(user, relatedId, recordId, emailInput)).rejects.toThrow(/email changed/);
  tx([{ ...visit, phone: '+15551230000' }]);
  await expect(controller.sms(user, relatedId, recordId, smsInput)).rejects.toThrow(/phone number changed/);
  tx([{ ...visit, sms_blocked: true }]);
  await expect(controller.sms(user, relatedId, recordId, smsInput)).rejects.toThrow(/opted out/);
  tx([visit], [doc], []);
  await expect(controller.email(user, relatedId, recordId, emailInput)).rejects.toThrow(/already have a delivery/);
  tx([visit], [doc], [doc], [], [], [doc]);
  await expect(controller.sms(user, relatedId, recordId, smsInput)).rejects.toThrow(/could not be confirmed/);
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', undefined);
  await expect(controller.sms(user, relatedId, recordId, smsInput)).rejects.toThrow(/public message origin/);
  email.mockRejectedValueOnce(new Error('Transport unavailable'));
  const db = tx([visit], [doc], [doc]);
  await expect(controller.email(user, relatedId, recordId, emailInput)).rejects.toThrow(/could not be confirmed/);
  expect(db.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE clinical.discharge_delivery'))?.[1]).toContain('unconfirmed');
  vi.mocked(clinicalEmailProvider).mockReturnValue(undefined);
  await expect(controller.email(user, relatedId, recordId, emailInput)).rejects.toThrow(/not configured/);
});

test('public discharge renders escaped instructions and rejects malformed and missing links', async () => {
  const publicController = new ClientDischargeController();
  const res = mockResponse();
  const token = 'A'.repeat(43);
  await expect(publicController.show('invalid', res.res)).rejects.toThrow(/not found/);
  tx();
  await expect(publicController.show(token, res.res)).rejects.toThrow(/not found/);
  tx([{ ...visit, ...doc, title: '<Recovery>' }]);
  await publicController.show(token, res.res);
  expect(res.send).toHaveBeenCalledWith(expect.stringContaining('&lt;Recovery&gt;'));
});
