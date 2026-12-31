import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_BRANDING } from '../../../shared/branding.js';
import { defaultReminder } from '../../../shared/reminders.js';
import { loadBranding } from '../../../server/admin.js';
import { appointmentMessageEmail } from '../../../server/appointment-message-email.js';
import { appointmentMessagePage } from '../../../server/appointment-message-page.js';
import { scope } from '../../../server/db.js';
import { certificatePdf, clinicalPdf } from '../../../server/pdf.js';
import type { DeliveryMessage } from '../../../server/reminder-worker.js';
import { queueReminders, suppressReminders } from '../../../server/reminders.js';
import { mockClient, mockResponse, recordId, relatedId } from './mocks.js';

vi.mock('../../../server/admin.js', () => ({ loadBranding: vi.fn() }));
afterEach(() => vi.unstubAllEnvs());

const message: DeliveryMessage = { id: recordId, to: 'owner@example.test', body: 'Pip & Mo\nBring records',
  clinic: 'Willow <Care>', kind: 'reminder', logo: null, primary: null, sidebar: null, accent: null };
const logo = 'data:image/png;base64,YQ==';
const manage = 'https://clinic.example.test/appointments';
const unsubscribe = 'https://clinic.example.test/preferences';

test('reminder queues preserve default templates, location scope and opt-outs', async () => {
  const client = mockClient();
  await queueReminders(client.db, recordId);
  await queueReminders(client.db, recordId, relatedId, { includeConfirmation: false, includeProcedure: false });
  await suppressReminders(client.db, recordId, 'Cancelled');
  await suppressReminders(client.db, recordId, 'Updated', relatedId);
  expect(client.query).toHaveBeenNthCalledWith(1, expect.stringContaining('ON CONFLICT DO NOTHING'),
    [...scope, recordId, defaultReminder.lead_minutes, defaultReminder.template, expect.any(String),
      expect.any(String), expect.any(String), true, true]);
  expect(client.query.mock.calls[1]?.[1]).toEqual([scope[0], relatedId, ...client.query.mock.calls[0]![1]!.slice(2, -2), false, false]);
  expect(client.query.mock.calls[2]?.[1]).toEqual([...scope, recordId, 'Cancelled']);
  expect(client.query.mock.calls[3]?.[1]).toEqual([scope[0], relatedId, recordId, 'Updated']);
});

test.each([
  ['recall', 'Preventive care reminder'], ['confirmation', 'Appointment confirmation'], ['pre_op', 'Pre-op instructions'],
  ['fasting', 'Fasting reminder'], ['waitlist', 'Earlier appointment offer'], ['status_update', 'Patient status update'],
  ['lab_followup', 'Lab result follow-up'], ['intake_invite', 'Pre-visit intake form'], ['visit_survey', 'Post-visit survey'],
  ['marketing', 'Clinic news'], ['reminder', 'Appointment reminder'],
] as const)('email subject for %s defaults to %s', (kind, subject) => {
  const result = appointmentMessageEmail({ ...message, kind }, {});
  expect(result.subject).toBe(subject);
  expect(result.html).toContain('Pip &amp; Mo<br>Bring records');
  expect(result.text).toContain(message.body);
  expect(result).not.toHaveProperty('attachments');
});

test('emails keep plain-text links and render logo, contact, actions, and subject overrides', () => {
  const result = appointmentMessageEmail({ ...message, kind: 'marketing', subject: 'New hours', logo, manage, unsubscribe },
    { APPOINTMENT_CLINIC_PHONE: '555 123 4567', APPOINTMENT_CLINIC_EMAIL: 'care@example.test' });
  expect(result).toMatchObject({
    subject: 'New hours', attachments: [expect.objectContaining({ cid: 'clinic-logo' })],
  });
  expect(result.html).toContain('Unsubscribe from marketing emails');
  expect(result.html).toContain('mailto:care@example.test');
  expect(result.html).toContain('cid:clinic-logo');
  expect(result.text).toContain(manage);
  expect(result.text).toContain(unsubscribe);
  for (const [kind, button] of [['visit_survey', 'Open survey'], ['intake_invite', 'Open intake form']] as const) {
    expect(appointmentMessageEmail({ ...message, kind, manage, unsubscribe }, {}).html).toContain(button);
  }
  expect(appointmentMessageEmail({ ...message, kind: 'lab_followup', subject: 'Results' }, {}).subject).toBe('Results');
});

test('appointment management renders a scoped summary, matching CSP nonce and controls', async () => {
  vi.mocked(loadBranding).mockResolvedValue({ ...DEFAULT_BRANDING, clinic_name: 'Willow & Pine', location_name: 'Main', logo_data_url: logo });
  vi.stubEnv('APPOINTMENT_CLINIC_PHONE', '555 123 4567');
  vi.stubEnv('APPOINTMENT_CLINIC_EMAIL', undefined);
  const response = mockResponse();
  await appointmentMessagePage(response.res, 200, 'manage', {
    patient: 'Pip & Mo', starts_at: new Date('2026-01-05T15:00:00Z'), time_zone: 'America/Chicago',
  });
  const html: string = response.send.mock.calls[0]?.[0];
  const nonce = /<style nonce="([^"]+)"/.exec(html)?.[1];
  expect(nonce).toBeTruthy();
  expect(response.set).toHaveBeenCalledWith(expect.objectContaining({
    'Content-Security-Policy': expect.stringContaining("'nonce-" + nonce + "'"), 'Referrer-Policy': 'no-referrer',
  }));
  expect(response.status).toHaveBeenCalledWith(200);
  expect(html).toContain('Pip &amp; Mo');
  expect(html).toContain('9:00 AM CST');
  expect(html).toContain('Confirm appointment');
  expect(html).toContain('Cancel appointment');
  expect(html).toContain(logo);
  expect(html).toContain('tel:5551234567');
});

test.each([
  ['confirmed', 200, 'Appointment updated'], ['cancelled', 200, 'Appointment updated'],
  ['unsubscribe', 200, 'Email preferences'], ['unsubscribed', 200, 'Email preferences'],
  ['unsubscribe-expired', 410, 'Email preferences'], ['appointment-expired', 410, 'Link help'], ['invalid-action', 400, 'Link help'],
] as const)('appointment page %s renders status and heading without visit details', async (page, status, heading) => {
  vi.stubEnv('APPOINTMENT_CLINIC_PHONE', undefined);
  vi.stubEnv('APPOINTMENT_CLINIC_EMAIL', undefined);
  vi.mocked(loadBranding).mockResolvedValue({ ...DEFAULT_BRANDING, clinic_name: ' ', location_name: 'Main' });
  const response = mockResponse();
  await appointmentMessagePage(response.res, status, page);
  expect(response.status).toHaveBeenCalledWith(status);
  const html: string = response.send.mock.calls[0]?.[0];
  expect(html).toContain(heading);
  expect(html).toContain('<span aria-hidden="true">+</span>');
  expect(html).not.toContain('Appointment details');
  expect(html.includes('<form')).toBe(page === 'unsubscribe');
});

test('clinical PDFs contain a valid PDF envelope with control characters and empty lines normalized', async () => {
  const data = await clinicalPdf('Résumé\u2028Visit', ['Pip\t& Mo\vCare\x01', '', 'Two lines\nsecond line']);
  expect(data.toString('ascii', 0, 8)).toMatch(/^%PDF-1\./);
  expect(data.toString('ascii').trimEnd().endsWith('%%EOF')).toBe(true);
});

test('certificate PDFs paginate text and encode punctuation, Latin-1 and unsupported characters', () => {
  const text = certificatePdf('Pip (café) — Ω', ['', 'Long '.repeat(35), ...Array<string>(45).fill('Line')]).toString('ascii');
  expect(text).toContain('/Count 2');
  expect(text).toContain(String.raw`Pip \(caf\351\) \227 ?`);
  expect(text).toContain('0 -17 Td (Line) Tj');
  const offset = Number(/startxref\n(\d+)/.exec(text)?.[1]);
  expect(text.slice(offset, offset + 4)).toBe('xref');
  expect(certificatePdf('Empty', []).toString('ascii')).toContain('/Count 0');
});
