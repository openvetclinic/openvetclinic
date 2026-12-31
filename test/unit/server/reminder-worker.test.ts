import { afterEach, expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { DeliveryFailure, deliverNext } from '../../../server/reminder-worker.js';
import { deliverWaitlistOffer, expireWaitlist } from '../../../server/waitlist-offers.js';
import { mockPool, recordId, relatedId } from './mocks.js';

vi.mock('../../../server/waitlist-offers.js', () => ({ expireWaitlist: vi.fn(), deliverWaitlistOffer: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.clearAllMocks(); });
const appointment = { upcoming: true, deceased: false, reminder_email: true, email: 'owner@example.test',
  reminder_sms: true, sms_blocked: false, phone: '+15555550101', email_revision: 'email-rev', sms_revision: 'sms-rev',
  starts_at: new Date('2030-01-01'), clinic: 'Clinic', patient: 'Pip', template: 'Hello {patient}', kind: 'reminder' };
const providers = () => ({ email: vi.fn(async () => undefined), sms: vi.fn(async () => 'provider-id') });

function fixture(channel = 'email', data = appointment, attempts = 1, status = 'sending') {
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', undefined);
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', undefined);
  const db = mockPool();
  db.rows([]); db.rows([]); db.rows([{ id: recordId, tenant_id: scope[0], location_id: scope[1], appointment_id: relatedId, channel, attempts }]);
  db.rows([]); db.rows([]); db.rows([]); db.rows([data]); db.rows([{ status }]);
  return db;
}

test('the reminder worker falls back to the waitlist when no reminder is due', async () => {
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', undefined);
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', undefined);
  const db = mockPool();
  const send = providers();
  vi.mocked(deliverWaitlistOffer).mockResolvedValue(false);
  await expect(deliverNext(send)).resolves.toBe(false);
  expect(expireWaitlist).toHaveBeenCalledWith(db.db);
  expect(deliverWaitlistOffer).toHaveBeenCalledWith(db.db, send);
  expect(send.email).not.toHaveBeenCalled();
});

test.each(['email', 'sms'] as const)('reminders deliver %s with appropriate links and persist the provider result', async channel => {
  const db = fixture(channel);
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', 'https://clinic.example.test');
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', 'a-test-secret-with-at-least-32-bytes');
  const send = providers();
  await expect(deliverNext(send)).resolves.toBe(true);
  expect(send[channel]).toHaveBeenCalledWith(expect.objectContaining({ body: 'Hello Pip', to: channel === 'email' ? appointment.email : appointment.phone,
    manage: expect.stringContaining('https://clinic.example.test/'),
    unsubscribe: channel === 'email' ? expect.stringContaining('/unsubscribe/') : undefined }));
  expect(db.query.mock.calls.at(-2)?.[1]).toEqual([recordId, channel === 'sms' ? 'provider-id' : null]);
});

test.each([
  ['email', { upcoming: false }, 'Appointment is no longer upcoming'],
  ['email', { deceased: true }, 'Patient marked deceased'],
  ['email', { reminder_email: false }, 'Contact or consent is no longer eligible'],
  ['sms', { reminder_sms: false }, 'Contact or consent is no longer eligible'],
  ['sms', { sms_blocked: true }, 'Contact or consent is no longer eligible'],
  ['sms', { phone: 'invalid' }, 'Contact or consent is no longer eligible'],
] as const)('reminders skip %s when eligibility changes (%j)', async (channel, fields, reason) => {
  const db = fixture(channel, { ...appointment, ...fields });
  const send = providers();
  await expect(deliverNext(send)).resolves.toBe(true);
  expect(send[channel]).not.toHaveBeenCalled();
  expect(db.query.mock.calls.at(-2)?.[1]).toEqual([recordId, reason]);
});

test('stale claims never send and delivery retries only retryable failures below the cap', async () => {
  fixture('email', appointment, 1, 'suppressed');
  const send = providers();
  await expect(deliverNext(send)).resolves.toBe(true);
  expect(send.email).not.toHaveBeenCalled();
  for (const [error, attempts, status, message] of [[new DeliveryFailure('Temporary', true), 2, 'queued', 'Temporary'],
    [new DeliveryFailure('Temporary', true), 4, 'failed', 'Temporary'],
    [new Error('Transport error'), 1, 'failed', 'Delivery outcome unknown']] as const) {
    vi.restoreAllMocks();
    const db = fixture('email', appointment, attempts);
    send.email.mockRejectedValueOnce(error);
    await expect(deliverNext(send)).resolves.toBe(true);
    expect(db.query.mock.calls.at(-2)?.[1]).toEqual([recordId, status, message, 30 * 2 ** (attempts - 1)]);
  }
});
