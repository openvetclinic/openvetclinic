import assert from 'node:assert/strict';
import { test } from 'node:test';
import nodemailer from 'nodemailer';
import { workerMessagingProviders } from '../dist/server/reminder-providers.js';
import { DeliveryFailure } from '../dist/server/reminder-worker.js';

const env = {
  REMINDER_SMTP_URL: 'smtp://127.0.0.1:1025', REMINDER_EMAIL_FROM: 'clinic@example.test',
  TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: 'fixture-auth-token', TWILIO_FROM_NUMBER: '+15551234567',
};
const message = {
  id: 'reminder-1', kind: 'reminder', clinic: 'Clinic', body: 'Appointment tomorrow', to: 'client@example.test',
  logo: null, primary: null, sidebar: null, accent: null,
};

function database(email, sms) {
  return { query: async sql => ({ rows: (sql.includes('integrations.smtp_config') ? email : sms) ?? [] }) };
}

test('an unreadable Twilio credential does not block appointment or report email', async t => {
  t.mock.method(console, 'error', () => {});
  const delivered = [];
  t.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async mail => { delivered.push(mail); return { accepted: [mail.to] }; },
  }));
  const { providers, reportEmail } = await workerMessagingProviders(env, database(undefined, [{
    account_sid: env.TWILIO_ACCOUNT_SID, from_number: env.TWILIO_FROM_NUMBER, auth_token_encrypted: 'unreadable',
  }]));
  await assert.rejects(providers.sms(message), error => error instanceof DeliveryFailure && error.message === 'SMS provider is unavailable');
  await providers.email(message);
  await reportEmail({ ...message, subject: 'Scheduled report', text: 'Your report', filename: 'report.csv', csv: 'header\n' });
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0].messageId, '<reminder-1@example.test>');
  assert.equal(delivered[1].attachments[0].filename, 'report.csv');
});

test('an unreadable SMTP credential does not block Twilio', async t => {
  t.mock.method(console, 'error', () => {});
  const sid = 'SM' + 'f'.repeat(32);
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ sid }));
  const { providers, reportEmail } = await workerMessagingProviders(env, database([{
    host: 'smtp.example.test', port: 587, secure: false, username: 'clinic',
    from_address: env.REMINDER_EMAIL_FROM, password_encrypted: 'unreadable',
  }]));
  await assert.rejects(providers.email(message), error => error instanceof DeliveryFailure && error.message === 'Email provider is unavailable');
  assert.equal(reportEmail, undefined);
  assert.equal(await providers.sms({ ...message, to: '+15557654321' }), sid);
  assert.equal(send.mock.calls[0].arguments[1].body.get('From'), env.TWILIO_FROM_NUMBER);
});

test('unconfigured worker channels still simulate delivery', async t => {
  const info = t.mock.method(console, 'info', () => {});
  const { providers, reportEmail } = await workerMessagingProviders({}, database());
  assert.equal(reportEmail, undefined);
  await providers.email(message);
  await providers.sms(message);
  assert.deepEqual(info.mock.calls.map(call => call.arguments[0]), ['Simulated email delivery:', 'Simulated sms delivery:']);
});
