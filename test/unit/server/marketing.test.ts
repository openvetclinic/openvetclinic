import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MarketingController, marketingUnsubscribePath } from '../../../server/marketing.js';
import { feedbackLink } from '../../../server/owner-feedback-links.js';
import { reminderProviders } from '../../../server/reminder-providers.js';
import { lockSmsNumber } from '../../../server/sms-inbox.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/reminder-providers.js'), async original => ({ ...await original(), reminderProviders: vi.fn() }));
vi.mock(import('../../../server/sms-inbox.js'), async original => ({ ...await original(), lockSmsNumber: vi.fn() }));
const controller = new MarketingController();
const user = staff();
const recipient = { client_id: relatedId, patient_id: recordId, client_name: 'Alex', patient_name: 'Milo',
  contact_value: 'owner@example.test', deceased: false, suppression_reason: null, marketing_email_changed_at: '2026-05-04' };
const campaign = { id: recordId, name: 'Updates', channel: 'email', subject: 'Clinic news', body: 'May updates',
  segment_filter: {}, status: 'draft' };
const email = vi.fn();
const sms = vi.fn();
const summary = { ...campaign, status: 'sent' };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
beforeEach(() => {
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', 'https://clinic.example.test');
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', 'marketing-fixture-key-only-for-tests');
  vi.mocked(reminderProviders).mockReturnValue({ email, sms });
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

test('preview counts suppressed records without exposing contact details; drafts validate subject', async () => {
  const db = tx([campaign]);
  db.direct.rows([recipient, { ...recipient, deceased: true, suppression_reason: 'deceased_patient' }]);
  const preview = await controller.preview({ channel: 'email', segment_filter: { species: 'cat', has_open_recall: false } });
  expect(preview).toMatchObject({ audience_count: 2, eligible_count: 1, suppressed_count: 1, deceased_count: 1 });
  expect(preview.recipients[0]).not.toHaveProperty('contact_value');
  expect(preview.recipients[0]).not.toHaveProperty('marketing_email_changed_at');
  expect(db.direct.query.mock.lastCall?.[1]?.slice(2, 5)).toEqual(['email', 'cat', false]);
  await expect(controller.create(user, campaign)).resolves.toEqual(campaign);
  expect(() => controller.create(user, { ...campaign, subject: 'first\nsecond' })).toThrow(/single-line/);
  db.direct.rows([campaign]);
  await expect(controller.list()).resolves.toEqual([campaign]);
  db.direct.rows([campaign]); db.direct.rows([recipient]);
  await expect(controller.detail(recordId)).resolves.toEqual({ campaign, recipients: [recipient] });
  await expect(controller.detail(recordId)).rejects.toThrow(/Campaign/);
});

test.each([
  ['email', 'sent', null], ['sms', 'sent', null], ['email', 'failed', null],
  ['email', 'suppressed', 'contact_changed'], ['email', 'suppressed', 'segment_changed'],
  ['sms', 'suppressed', 'sms_opted_out'],
])('campaign delivery records %s %s, including a changed audience or provider failure (%s)', async (channel, status, reason) => {
  const db = mockPool({ auditRows: true });
  const snapshot = { ...recipient, contact_value: channel === 'sms' ? '+15551234567' : recipient.contact_value };
  const current = reason === 'segment_changed' ? [] : [{
    ...snapshot, ...(reason === 'contact_changed' ? { contact_value: 'new@example.test' } : {}), suppression_reason: reason === 'sms_opted_out' ? reason : null,
  }];
  db.rows([{ locked: true }]); db.rows([]); db.rows([{ ...campaign, channel }]); db.rows([]); db.rows([snapshot]);
  db.rows([{ clinic: 'Clinic' }]); db.rows([]); db.rows([]);
  db.rows([]); db.rows([{ id: snapshot.client_id }]); db.rows([]); db.rows([]); db.rows(current); db.rows([]); db.rows([]); db.rows([]);
  db.rows([]); db.rows([summary]);
  if (status === 'failed') email.mockRejectedValueOnce(new Error('Transport unavailable'));
  await expect(controller.send(user, recordId)).resolves.toEqual(summary);
  const stored = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO clinical.marketing_campaign_recipients'));
  expect(stored?.[1]?.slice(8, 10)).toEqual([status, reason]);
  const provider = channel === 'email' ? email : sms;
  if (status === 'suppressed') expect(provider).not.toHaveBeenCalled();
  else expect(provider).toHaveBeenCalledWith(expect.objectContaining({
    to: snapshot.contact_value, kind: 'marketing', unsubscribe: channel === 'email' ? expect.stringContaining(marketingUnsubscribePath) : undefined,
  }));
  if (channel === 'sms') expect(lockSmsNumber).toHaveBeenCalledWith(expect.anything(), snapshot.contact_value);
  expect(db.query.mock.lastCall?.[0]).toContain('pg_advisory_unlock');
  expect(db.release).toHaveBeenCalledOnce();
});

test('campaign skips previously processed contacts and releases its lock on conflicts', async () => {
  const db = mockPool({ auditRows: true });
  db.rows([{ locked: false }]);
  await expect(controller.send(user, recordId)).rejects.toThrow(/already being sent/);
  expect(db.query).toHaveBeenCalledTimes(1);
  db.rows([{ locked: true }]); db.rows([]); db.rows([summary]); db.rows([]);
  await expect(controller.send(user, recordId)).rejects.toThrow(/draft or interrupted/);
  expect(db.query.mock.lastCall?.[0]).toContain('pg_advisory_unlock');
  db.rows([{ locked: true }]); db.rows([]); db.rows([{ ...campaign, status: 'sending' }]);
  db.rows([{ audience_client_id: recipient.client_id, status: 'sent' }]); db.rows([recipient]); db.rows([{ clinic: 'Clinic' }]);
  db.rows([]); db.rows([]); db.rows([]); db.rows([summary]);
  await expect(controller.send(user, recordId)).resolves.toEqual(summary);
  expect(email).not.toHaveBeenCalled();
});

test('unsubscribe leaves appointment reminders in place and reports invalid or unavailable links', async () => {
  const res = mockResponse();
  const token = feedbackLink(marketingUnsubscribePath, relatedId, new Date('2099-04-01T00:00:00Z'), recipient.marketing_email_changed_at).split('/').at(-1)!;
  tx([{ id: relatedId, revision: recipient.marketing_email_changed_at }]);
  await controller.unsubscribePage(token, res.res);
  expect(res.send).toHaveBeenLastCalledWith(expect.stringContaining('Appointment reminders will not change'));
  const db = tx([{ id: relatedId, revision: recipient.marketing_email_changed_at }]);
  await controller.unsubscribe(token, res.res);
  expect(res.send).toHaveBeenLastCalledWith(expect.stringContaining('You are unsubscribed'));
  expect(db.query.mock.calls.find(([sql]) => sql.includes('UPDATE registry.client'))?.[0]).not.toContain('reminder_email');
  tx();
  await controller.unsubscribePage('invalid', res.res);
  expect(res.status).toHaveBeenLastCalledWith(404);
  tx([{ id: relatedId, revision: 'different' }]);
  await controller.unsubscribe(token, res.res);
  expect(res.status).toHaveBeenLastCalledWith(404);
});
