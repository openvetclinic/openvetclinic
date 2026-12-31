import { afterEach, expect, test, vi } from 'vitest';
import { recordCommunication } from '../../../server/communications.js';
import { scope, tenant } from '../../../server/db.js';
import { reminderProviders } from '../../../server/reminder-providers.js';
import { ingestSms, lockSmsNumber, SmsInboxController } from '../../../server/sms-inbox.js';
import { mockClient, mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/communications.js'), async actual => ({ ...await actual(), recordCommunication: vi.fn() }));
vi.mock(import('../../../server/reminder-providers.js'), async actual => ({ ...await actual(), reminderProviders: vi.fn() }));
const user = staff();
const controller = new SmsInboxController();
const phone = '+13125550101';
const clinicPhone = '+13125550102';
const thread = { id: recordId, phone, client_id: relatedId, patient_id: relatedId, status: 'open', assigned_staff_id: user.id };
const client = { phone, additional_phones: [], reminder_sms: true };
const patient = { client_id: relatedId, deceased: false };
const message = { id: relatedId, body: 'Ready' };
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

test('inbound SMS takes a tenant-specific phone lock and stores the provider receipt with its thread', async () => {
  const db = mockClient({ auditRows: true });
  await lockSmsNumber(db.db, phone);
  db.rows([thread]);
  await ingestSms(db.db, phone, clinicPhone, 'test-sid', 'Hello');
  expect(db.query.mock.calls.map(([, args]) => args)).toEqual([
    [tenant + ':sms:' + phone], [...scope, phone, 'Hello'], [...scope, recordId, 'Hello', phone, clinicPhone, 'test-sid'],
  ]);
  expect(db.query.mock.calls[1][0]).toContain('unread_count=t.unread_count+1');
});

test('threads list, mark read by default, and support scoped template operations', async () => {
  const db = mockPool({ auditRows: true });
  await expect(controller.list({ status: 'open', assigned_staff_id: user.id, q: 'Pip' })).resolves.toEqual([]);
  expect(db.direct.query.mock.lastCall?.[1]).toEqual([...scope, 'open', user.id, 'Pip']);
  db.direct.rows([{ id: user.id }]);
  await expect(controller.staff()).resolves.toEqual([{ id: user.id }]);
  for (const markRead of [undefined, 'false']) {
    db.rows([]); db.rows([thread]);
    await expect(controller.detail(recordId, markRead)).resolves.toEqual({ thread, messages: [] });
    expect(db.query.mock.calls.at(-3)?.[0].includes('SET unread_count=0')).toBe(markRead !== 'false');
  }
  const template = { name: 'Pickup', body: 'Ready' };
  await expect(controller.templates()).resolves.toEqual([]);
  for (const method of ['createTemplate', 'editTemplate', 'deleteTemplate'] as const) {
    db.rows([]); db.rows([{ id: recordId, ...template }]);
    const result = method === 'createTemplate' ? controller.createTemplate(user, template) : method === 'editTemplate'
      ? controller.editTemplate(user, recordId, template) : controller.deleteTemplate(user, recordId);
    await expect(result).resolves.toMatchObject({ id: recordId });
  }
  await expect(controller.deleteTemplate(user, recordId)).rejects.toThrow(/SMS template not found/i);
});

test('thread creation verifies client phone and patient household and rejects conflicting phone owners', async () => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([{ ...client, phone: '' }]);
  await expect(controller.create(user, { client_id: relatedId })).rejects.toThrow(/valid primary mobile/);
  db.rows([]); db.rows([client]); db.rows([{ ...patient, client_id: recordId }]);
  await expect(controller.create(user, { client_id: relatedId, patient_id: relatedId })).rejects.toThrow(/must belong/);
  db.rows([]); db.rows([client]);
  await expect(controller.create(user, { client_id: relatedId })).rejects.toThrow(/another client/);
  db.rows([]); db.rows([client]); db.rows([patient]); db.rows([thread]);
  await expect(controller.create(user, { client_id: relatedId, patient_id: relatedId })).resolves.toEqual(thread);
});

test('thread updates verify linked numbers and preserve or clear associations as requested', async () => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([thread]); db.rows([{ ...client, phone: clinicPhone }]);
  await expect(controller.update(user, recordId, { client_id: relatedId })).rejects.toThrow(/not a valid phone/);
  db.rows([]); db.rows([thread]); db.rows([{ ...client, phone: clinicPhone, additional_phones: [phone] }]); db.rows([patient]); db.rows([{ id: user.id }]); db.rows([thread]);
  await expect(controller.update(user, recordId, { client_id: relatedId, patient_id: relatedId, assigned_staff_id: user.id })).resolves.toEqual(thread);
  for (const [input, expected] of [[{}, [relatedId, relatedId, user.id, 'open']], [{ client_id: null, assigned_staff_id: null, status: 'closed' }, [null, null, null, 'closed']]] as const) {
    db.rows([]); db.rows([thread]); db.rows([thread]);
    await controller.update(user, recordId, input);
    expect(db.query.mock.calls.at(-3)?.[1]?.slice(3)).toEqual(expected);
  }
});

test('replies reject closed, invalid, opted-out, non-consenting, and deceased recipients', async () => {
  const db = mockPool({ auditRows: true });
  for (const [current, contact, animal, blocked, error] of [
    [{ ...thread, status: 'closed' }, client, patient, false, /Reopen/],
    [{ ...thread, phone: 'bad' }, client, patient, false, /number is invalid/],
    [thread, client, patient, true, /opted out/],
    [thread, { ...client, reminder_sms: false }, patient, false, /not opted in/],
    [thread, client, { ...patient, deceased: true }, false, /deceased/],
  ] as const) {
    db.rows([]); db.rows([current]); db.rows([]); db.rows([current]);
    if (current.status === 'open' && current.phone === phone) {
      db.rows([], blocked ? 1 : 0);
      if (!blocked) {
        db.rows([contact]);
        if (contact.reminder_sms) db.rows([animal]);
      }
    }
    await expect(controller.reply(user, recordId, message)).rejects.toThrow(error);
  }
  expect(reminderProviders).not.toHaveBeenCalled();
});

test('provider success is recorded on linked charts while failures on unlinked numbers are audited', async () => {
  const db = mockPool({ auditRows: true });
  const sms = vi.fn().mockResolvedValueOnce('fixture-sid').mockRejectedValueOnce(new Error('provider unavailable'));
  vi.mocked(reminderProviders).mockReturnValue({ sms, email: vi.fn() });
  for (const linked of [true, false]) {
    vi.stubEnv('TWILIO_FROM_NUMBER', linked ? clinicPhone : undefined);
    const current = linked ? thread : { ...thread, client_id: null, patient_id: null };
    db.rows([]); db.rows([current]); db.rows([]); db.rows([current]); db.rows([]);
    if (linked) { db.rows([client]); db.rows([patient]); }
    db.rows([{ name: 'Clinic' }]); db.rows([message]);
    await expect(controller.reply(user, recordId, message)).resolves.toEqual(message);
    expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO clinical.sms_messages')).at(-1)?.[1]?.slice(5, 10))
      .toEqual([linked ? clinicPhone : '', phone, linked ? 'fixture-sid' : undefined, linked ? 'sent' : 'failed', linked ? undefined : 'Delivery could not be confirmed.']);
  }
  expect(recordCommunication).toHaveBeenCalledOnce();
  expect(recordCommunication).toHaveBeenCalledWith(db.db, user.id, expect.objectContaining({ patient_id: relatedId, delivery_status: 'sent' }), expect.any(String));
  expect(db.query.mock.calls.at(-2)?.[1]).toContain('sms_thread.replied');
});
