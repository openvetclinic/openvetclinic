import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { appointmentMessageLinks } from '../../../server/appointment-message-links.js';
import { AppointmentMessagesController } from '../../../server/appointment-messages.js';
import { recordAttendance } from '../../../server/attendance.js';
import { scope } from '../../../server/db.js';
import { suppressReminders } from '../../../server/reminders.js';
import { offerCancelledSlot, recordTransition } from '../../../server/scheduling.js';
import { ingestSms, lockSmsNumber } from '../../../server/sms-inbox.js';
import { mockPool, mockRequest, mockResponse, recordId, relatedId } from './mocks.js';

vi.mock(import('../../../server/attendance.js'), async actual => ({ ...await actual(), recordAttendance: vi.fn() }));
vi.mock(import('../../../server/admin.js'), async actual => ({
  ...await actual(),
  loadBranding: vi.fn(async () => ({
    ...(await import('../../../shared/branding.js')).DEFAULT_BRANDING, clinic_name: 'Clinic', location_name: 'Main',
  })),
}));
vi.mock(import('../../../server/reminders.js'), async actual => ({ ...await actual(), suppressReminders: vi.fn() }));
vi.mock(import('../../../server/scheduling.js'), async actual => ({ ...await actual(), offerCancelledSlot: vi.fn(), recordTransition: vi.fn() }));
vi.mock(import('../../../server/sms-inbox.js'), async actual => ({ ...await actual(), ingestSms: vi.fn(), lockSmsNumber: vi.fn() }));
const controller = new AppointmentMessagesController();
const origin = 'https://clinic.example.test';
const twilioKey = 'twilio-test-key';
const form = { AccountSid: 'AC' + '1'.repeat(32), MessageSid: 'SM' + '2'.repeat(32), To: '+13125550001', From: '+13125550002' };
const appointment = { id: relatedId, status: 'booked', revision: null, message_revision: 1, patient: 'Pip',
  starts_at: new Date('2099-05-04T10:00:00Z'), time_zone: 'UTC' };
const path = '/api/v1/appointment-messages/twilio/inbound';
const token = (purpose: 'manage' | 'unsubscribe') => appointmentMessageLinks()!(purpose, recordId, Date.now() + 60_000, null).split('/').at(-1)!;
const signed = (body: Record<string, string>, originalUrl = path) => {
  const payload = origin + originalUrl + Object.keys(body).sort().map(key => key + body[key]).join('');
  const signature = createHmac('sha1', twilioKey).update(payload).digest('base64');
  return Object.assign(mockRequest({ headers: { 'x-twilio-signature': signature } }), { originalUrl });
};
beforeEach(() => {
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', origin);
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', 'test-key-for-unit-tests-only-not-production');
  vi.stubEnv('TWILIO_AUTH_TOKEN', twilioKey);
  vi.stubEnv('TWILIO_ACCOUNT_SID', form.AccountSid);
  vi.stubEnv('TWILIO_FROM_NUMBER', form.To);
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllEnvs(); });

test('appointment pages show valid links and reject invalid, missing or obsolete links', async () => {
  const db = mockPool({ auditRows: true });
  const response = mockResponse();
  await controller.managePage('invalid', response.res);
  expect(response.status).toHaveBeenLastCalledWith(410);
  await controller.managePage(token('manage'), response.res);
  expect(response.status).toHaveBeenLastCalledWith(410);
  db.direct.rows([{ ...appointment, revision: 'old' }]);
  await controller.managePage(token('manage'), response.res);
  expect(response.status).toHaveBeenLastCalledWith(410);
  db.direct.rows([appointment]);
  await controller.managePage(token('manage'), response.res);
  expect(response.status).toHaveBeenLastCalledWith(200);
  expect(response.send).toHaveBeenLastCalledWith(expect.stringContaining('Pip'));
  await controller.unsubscribePage('invalid', response.res);
  expect(response.status).toHaveBeenLastCalledWith(410);
  db.direct.rows([appointment]);
  await controller.unsubscribePage(token('unsubscribe'), response.res);
  expect(response.status).toHaveBeenLastCalledWith(200);
});

test('confirmation is idempotent, cancellation records downstream events and opt-out suppresses email', async () => {
  const db = mockPool({ auditRows: true });
  const response = mockResponse();
  await controller.manage(token('manage'), 'change', response.res);
  expect(response.status).toHaveBeenLastCalledWith(400);
  await controller.manage('invalid', 'confirm', response.res);
  expect(response.status).toHaveBeenLastCalledWith(410);
  db.rows([]); db.rows([{ ...appointment, status: 'confirmed' }]);
  await controller.manage(token('manage'), 'confirm', response.res);
  expect(recordTransition).not.toHaveBeenCalled();
  for (const action of ['confirm', 'cancel']) {
    db.rows([]); db.rows([appointment]); db.rows([]); db.rows([{ version: 2 }]);
    await controller.manage(token('manage'), action, response.res);
    expect(response.status).toHaveBeenLastCalledWith(200);
    expect(recordTransition).toHaveBeenLastCalledWith(db.db, null, relatedId, 2, action === 'confirm' ? 'confirmed' : 'cancelled',
      action === 'cancel' ? 'Cancelled by client' : undefined);
  }
  expect(suppressReminders).toHaveBeenCalledWith(db.db, relatedId, 'Cancelled by client');
  expect(recordAttendance).toHaveBeenCalledWith(db.db, relatedId, 'cancelled', null);
  expect(offerCancelledSlot).toHaveBeenCalledWith(db.db, relatedId, null);
  await controller.unsubscribe('invalid', response.res);
  expect(response.status).toHaveBeenLastCalledWith(410);
  db.rows([]); db.rows([appointment]);
  await controller.unsubscribe(token('unsubscribe'), response.res);
  expect(response.status).toHaveBeenLastCalledWith(200);
  expect(db.query.mock.calls.find(([, args]) => args?.includes('Client unsubscribed from appointment emails'))?.[1])
    .toEqual([...scope, relatedId, 'email', 'Client unsubscribed from appointment emails']);
});

test('signed inbound SMS is deduplicated and applies START and STOP without messaging real providers', async () => {
  const db = mockPool({ auditRows: true });
  const response = mockResponse();
  await controller.inbound(signed(form), form, response.res);
  expect(ingestSms).not.toHaveBeenCalled();
  for (const body of [{ ...form, Body: ' start ' }, { ...form, OptOutType: 'STOP' }, { ...form, Body: 'hello' }]) {
    db.rows([]); db.rows([], 1);
    if ('OptOutType' in body) {
      db.rows([{ id: recordId, reminder_sms: true }, { id: relatedId, reminder_sms: false }]);
      db.rows([]); db.rows([]); db.rows([]);
    }
    await controller.inbound(signed(body), body, response.res);
    expect(response.send).toHaveBeenLastCalledWith('<Response/>');
  }
  expect(lockSmsNumber).toHaveBeenCalledTimes(3);
  expect(ingestSms).toHaveBeenCalledWith(db.db, form.From, form.To, form.MessageSid, '');
  expect(db.query.mock.calls.map(([sql]) => sql)).toEqual(expect.arrayContaining([
    expect.stringContaining('DELETE FROM scheduling.sms_opt_out'), expect.stringContaining('marketing_sms=false'),
  ]));
});

test('invalid callbacks are rejected and status receipts only record terminal outcomes', async () => {
  const db = mockPool({ auditRows: true });
  const response = mockResponse();
  for (const value of [null, [], { ...form, Body: 123 }]) {
    await expect(controller.inbound(signed(form), value, response.res)).rejects.toThrow();
  }
  await expect(controller.inbound(mockRequest(), form, response.res)).rejects.toThrow();
  for (const patch of [{ To: 'bad' }, { To: form.From }, { From: 'bad' }, { MessageSid: 'bad' }, { AccountSid: 'other' }]) {
    const body = { ...form, ...patch };
    await expect(controller.inbound(signed(body), body, response.res)).rejects.toThrow();
  }
  const statusPath = '/api/v1/appointment-messages/twilio/status/' + recordId;
  for (const [MessageStatus, ErrorCode, status, error] of [
    ['queued', '', undefined, undefined], ['delivered', '', 'delivered', null],
    ['undelivered', '30001', 'failed', 'SMS delivery failed (30001)'], ['failed', 'bad', 'failed', 'SMS delivery failed'],
  ] as const) {
    const body = { ...form, MessageStatus, ErrorCode };
    await controller.receipt(recordId, signed(body, statusPath), body);
    if (!status) expect(db.query).not.toHaveBeenCalled();
    else expect(db.query.mock.calls.at(-2)?.[1]).toEqual([...scope, recordId, form.MessageSid, status, error]);
  }
  const invalidSid = { ...form, MessageSid: 'bad' };
  await expect(controller.receipt(recordId, signed(invalidSid, statusPath), invalidSid)).rejects.toThrow();
});
