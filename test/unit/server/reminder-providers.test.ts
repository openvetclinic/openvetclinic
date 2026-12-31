import nodemailer from 'nodemailer';
import { afterEach, expect, test, vi } from 'vitest';
import { clinicalEmailProvider, clinicalSmsProvider, reminderProviders, reportEmailProvider, statementEmailProvider }
  from '../../../server/reminder-providers.js';
import type { DeliveryMessage } from '../../../server/reminder-worker.js';
import { recordId } from './mocks.js';

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock('nodemailer', () => ({ default: { createTransport: vi.fn(() => ({ sendMail })) } }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); sendMail.mockReset(); vi.mocked(nodemailer.createTransport).mockClear(); });

const message: DeliveryMessage = { id: recordId, to: 'owner@example.test', body: 'Pip is ready', clinic: 'Clinic',
  logo: null, primary: null, sidebar: null, accent: null, kind: 'reminder' };
const emailEnv = { REMINDER_EMAIL_FROM: 'clinic@example.test', REMINDER_SMTP_URL: 'smtp://user:p%40ss@mail.example.test' };
const smsEnv = { TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32), TWILIO_AUTH_TOKEN: 'test-token', TWILIO_FROM_NUMBER: '+15555550100' };

test('provider setup validates paired configuration, TLS and simulation defaults', async () => {
  expect(clinicalEmailProvider({})).toBeUndefined();
  expect(statementEmailProvider({})).toBeUndefined();
  expect(reportEmailProvider({})).toBeUndefined();
  expect(clinicalSmsProvider({})).toBeUndefined();
  expect(() => clinicalSmsProvider({ TWILIO_AUTH_TOKEN: 'test-token' })).toThrow('TWILIO_ACCOUNT_SID');
  expect(() => clinicalSmsProvider({ ...smsEnv, TWILIO_ACCOUNT_SID: 'invalid' })).toThrow('TWILIO_ACCOUNT_SID');
  expect(() => clinicalSmsProvider({ ...smsEnv, TWILIO_FROM_NUMBER: 'invalid' })).toThrow('TWILIO_ACCOUNT_SID');
  for (const env of [{ REMINDER_EMAIL_FROM: emailEnv.REMINDER_EMAIL_FROM }, { REMINDER_SMTP_URL: emailEnv.REMINDER_SMTP_URL }]) {
    expect(() => clinicalEmailProvider(env)).toThrow('together');
  }
  expect(() => clinicalEmailProvider({ ...emailEnv, REMINDER_SMTP_URL: 'https://example.test' })).toThrow('Use smtp: or smtps:');
  for (const [url, port, secure, requireTLS] of [['smtps://mail.example.test', 465, true, false],
    ['smtp://localhost:1025', 1025, false, false], [emailEnv.REMINDER_SMTP_URL, 587, false, true]] as const) {
    clinicalEmailProvider({ ...emailEnv, REMINDER_SMTP_URL: url });
    expect(nodemailer.createTransport).toHaveBeenLastCalledWith(expect.objectContaining({ port, secure, requireTLS }));
  }
  expect(nodemailer.createTransport).toHaveBeenLastCalledWith(expect.objectContaining({ auth: { user: 'user', pass: 'p@ss' } }));
  const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  for (const channel of ['email', 'sms'] as const) {
    await expect(reminderProviders({})[channel](message)).resolves.toBeUndefined();
    await expect(reminderProviders({}, false)[channel](message)).rejects.toThrow('not configured');
  }
  expect(log).toHaveBeenCalledTimes(2);
});

test('SMTP sends clinic, statement and report messages, and classifies reminder failures', async () => {
  const input = { ...message, subject: 'Update', text: 'Details', filename: 'download', pdf: Buffer.from('pdf'), csv: 'a,b' };
  for (const [factory, label] of [[clinicalEmailProvider, 'message'], [statementEmailProvider, 'statement'], [reportEmailProvider, 'report']] as const) {
    const send = factory(emailEnv)!;
    sendMail.mockResolvedValueOnce({ accepted: [message.to] }).mockResolvedValueOnce({ accepted: [] });
    await expect(send(input)).resolves.toBeUndefined();
    await expect(send(input)).rejects.toThrow('did not accept the ' + label);
  }
  expect(sendMail.mock.calls[2]?.[0].attachments).toEqual([{ filename: 'download', content: input.pdf, contentType: 'application/pdf' }]);
  expect(sendMail.mock.calls[4]?.[0].attachments).toEqual([{ filename: 'download', content: input.csv, contentType: 'text/csv; charset=utf-8' }]);
  const send = reminderProviders(emailEnv).email;
  sendMail.mockResolvedValueOnce({ accepted: [message.to] }).mockResolvedValueOnce({ accepted: [] });
  await expect(send(message)).resolves.toBeUndefined();
  expect(sendMail.mock.lastCall?.[0]).toMatchObject({ messageId: '<' + recordId + '@example.test>', text: expect.stringContaining(message.body) });
  await expect(send(message)).rejects.toMatchObject({ message: 'Email provider did not accept the message', retryable: false });
  for (const [responseCode, retryable, detail] of [[450, true, 'temporarily rejected'], [550, false, 'rejected'],
    [300, false, 'rejected'], [undefined, false, 'outcome unknown']] as const) {
    sendMail.mockRejectedValueOnce({ responseCode });
    await expect(send(message)).rejects.toMatchObject({ retryable, message: expect.stringContaining(detail) });
  }
});

test('SMS sends consent text and allowed callbacks and classifies failed provider responses', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const send = reminderProviders({ ...smsEnv, APPOINTMENT_MESSAGE_ORIGIN: 'https://clinic.example.test' }).sms;
  const sid = 'SM' + 'a'.repeat(32);
  for (const [kind, label] of [['reminder', 'Manage'], ['intake_invite', 'Intake form'], ['visit_survey', 'Survey'], ['recall', null]] as const) {
    fetch.mockResolvedValueOnce(Response.json({ sid }));
    const manage = label ? 'https://clinic.example.test/action' : undefined;
    await expect(send({ ...message, kind, manage })).resolves.toBe(sid);
    const form = fetch.mock.lastCall?.[1]?.body as URLSearchParams;
    expect(form.get('Body')).toBe(message.body + (label ? '\n' + label + ': ' + manage : '') + '\nReply STOP to opt out.');
    expect(form.has('StatusCallback')).toBe(kind === 'reminder');
  }
  for (const [status, body, retryable, detail] of [[429, 'retry', true, 'rate limited'], [503, null, false, 'outcome unknown'],
    [400, 'error', false, 'rejected'], [200, '{"sid":"invalid"}', false, 'outcome unknown'],
    [200, '{}', false, 'outcome unknown'], [200, 'invalid JSON', false, 'outcome unknown']] as const) {
    fetch.mockResolvedValueOnce(new Response(body, { status }));
    await expect(send(message)).rejects.toMatchObject({ retryable, message: expect.stringContaining(detail) });
  }
  fetch.mockRejectedValueOnce(new Error('Network error'));
  await expect(clinicalSmsProvider(smsEnv)!(message)).rejects.toThrow('SMS delivery outcome unknown');
});
