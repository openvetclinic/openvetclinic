import { afterEach, expect, test, vi } from 'vitest';
import { auditPermissionDenied } from '../../../server/auth.js';
import { recordCommunication } from '../../../server/communications.js';
import { clinicalLinks, LabsController, recentLabOrders } from '../../../server/labs.js';
import { clinicalEmailProvider, reminderProviders } from '../../../server/reminder-providers.js';
import { mockPool, mockRequest, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/auth.js'), async original => ({ ...await original(), auditPermissionDenied: vi.fn() }));
vi.mock(import('../../../server/communications.js'), async original => ({ ...await original(), recordCommunication: vi.fn() }));
vi.mock(import('../../../server/reminder-providers.js'), async original => ({
  ...await original(), clinicalEmailProvider: vi.fn(), clinicalSmsProvider: vi.fn(), reminderProviders: vi.fn(),
}));

const c = new LabsController(), user = staff(), req = mockRequest();
const order = { id: relatedId, status: 'ordered', results: [] };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('lab order views return doctors, recent results, numeric time series and queue configuration', async () => {
  const db = tx([{ id: recordId }], [{ ...order, results: [
    { analyte_code: 'ALT', observed_at: '2026-05-05', value_numeric: 15 },
    { analyte_code: 'ALT', observed_at: '2026-05-04', value_numeric: 8 },
    { analyte_code: 'ALT', observed_at: '2026-05-03', value_numeric: null },
  ] }]);
  db.direct.rows([{ id: user.id }]);
  await expect(c.doctors()).resolves.toEqual([{ id: user.id }]);
  const result = await c.patient(user, recordId);
  expect(result.trends[0].points.map(point => point.value_numeric)).toEqual([8, 15]);
  const recent = mockPool(); recent.rows([order]);
  await expect(recentLabOrders(recent.db, recordId)).resolves.toEqual([order]);
  expect(recent.query.mock.lastCall?.[0]).toContain('LIMIT 3');
  tx([order]);
  vi.mocked(clinicalEmailProvider).mockImplementationOnce(() => { throw new Error('invalid config'); });
  await expect(c.queue(user, {})).resolves.toEqual([{ ...order, email_configured: false, sms_configured: false }]);
  tx();
  await expect(c.queue(user, { scope: 'all', abnormal_only: 'true' })).resolves.toEqual([]);
});

test('lab orders validate linked visits and status transitions', async () => {
  const db = mockPool();
  db.rows([{ appointment_id: recordId }]); db.rows([{ appointment_id: relatedId }]); db.rows([{ visit_id: relatedId }]);
  await expect(clinicalLinks(db.db, relatedId, recordId, relatedId)).resolves.toEqual([recordId, relatedId]);
  await expect(clinicalLinks(db.db, relatedId, recordId, relatedId)).rejects.toThrow(/does not belong/);
  await expect(clinicalLinks(db.db, relatedId, recordId)).resolves.toEqual([recordId, relatedId]);
  const created = tx([{ id: recordId }], [{ id: user.id }], [order]);
  await expect(c.create(user, recordId, { assigned_doctor_id: user.id, destination_type: 'in_house',
    provider_name: 'Clinic lab', panel_code: 'cbc', panel_name: 'CBC' })).resolves.toEqual(order);
  expect(created.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO clinical.lab_order'))?.[1]).toContain('CBC');
  const collected = { ...order, status: 'collected' };
  tx([order], [collected]);
  await expect(c.status(user, recordId, relatedId, { status: 'collected' })).resolves.toEqual(collected);
  tx([collected]);
  await expect(c.status(user, recordId, relatedId, { status: 'collected' })).rejects.toThrow(/cannot move/);
  tx([{ ...order, status: 'reviewed' }]);
  await expect(c.status(user, recordId, relatedId, { status: 'cancelled' })).rejects.toThrow(/cannot move/);
});

test('numeric and textual results are stored with flags and reviewed against current result IDs', async () => {
  const result = { analyte_code: 'alt', analyte_name: 'ALT', value_numeric: '20.5', ref_low: 3, ref_high: 10 };
  const text = { analyte_code: 'note', analyte_name: 'Note', value_text: 'clear' };
  const resulted = { ...order, status: 'resulted' };
  const db = tx([order], [], [], [], [resulted]);
  await expect(c.results(user, recordId, relatedId, { results: [result, text] })).resolves.toEqual(resulted);
  expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO clinical.lab_result')).map(([, args]) => args?.slice(4, 8)))
    .toEqual([['ALT', 'ALT', 20.5, '20.5'], ['NOTE', 'Note', null, 'clear']]);
  await expect(c.results(user, recordId, relatedId, [{ ...text, value_text: '' }])).rejects.toThrow(/numeric or text/);
  await expect(c.results(user, recordId, relatedId, [{ ...result, ref_low: 11 }])).rejects.toThrow(/lower reference/);
  tx([{ ...order, status: 'cancelled' }]);
  await expect(c.results(user, recordId, relatedId, [result])).rejects.toThrow(/cannot be added/);
  const review = () => c.review(user, relatedId, { expected_result_ids: [recordId] }, req);
  await expect(c.review(staff({ role: 'receptionist' }), relatedId, {}, req)).rejects.toThrow(/Only a veterinarian/);
  expect(auditPermissionDenied).toHaveBeenCalled();
  tx([order]);
  await expect(review()).rejects.toThrow(/Only resulted/);
  tx([resulted], []);
  await expect(review()).rejects.toThrow(/results have changed/);
  tx([resulted], [{ id: relatedId }]);
  await expect(review()).rejects.toThrow(/results have changed/);
  const reviewed = { ...order, status: 'reviewed' };
  tx([resulted], [{ id: recordId }], [reviewed]);
  await expect(review()).resolves.toEqual(reviewed);
});

test('follow-up distinguishes logged, sent, unconfirmed, and suppressed contacts', async () => {
  const reviewed = { ...order, status: 'reviewed' };
  tx([order]);
  await expect(c.followup(user, relatedId, { channel: 'phone', summary: 'Called' })).rejects.toThrow(/Review the results/);
  tx([reviewed], [reviewed]);
  await expect(c.followup(user, relatedId, { channel: 'phone', summary: 'Called' })).resolves.toEqual(reviewed);
  const contact = { client_id: recordId, email: 'owner@example.test', phone: '+16135550100', email_allowed: true,
    sms_allowed: true, panel_name: 'CBC', deceased: false };
  const send = (channel = 'email', extra = {}, actor = user) => c.sendFollowup(actor, relatedId, { channel, body: 'Results ready', ...extra }, req);
  await expect(send('email', {}, staff({ role: 'receptionist' }))).rejects.toThrow(/Only a veterinarian/);
  tx([order]); await expect(send()).rejects.toThrow(/Review the results/);
  tx([reviewed], [contact]); await expect(send('email', { expected_client_id: relatedId })).rejects.toThrow(/owner has changed/);
  tx([reviewed], [{ ...contact, deceased: true }]); await expect(send()).rejects.toThrow(/deceased/);
  const email = vi.fn().mockResolvedValue(undefined), sms = vi.fn().mockRejectedValue(new Error('timeout'));
  vi.mocked(reminderProviders).mockReturnValue({ email, sms });
  const db = tx([reviewed], [contact], [reviewed]);
  await send('email', { expected_client_id: recordId });
  expect(recordCommunication).toHaveBeenLastCalledWith(db.db, user.id, expect.objectContaining({ delivery_status: 'sent', contact_value: contact.email }), expect.any(String));
  const failed = tx([reviewed], [contact]);
  await send('sms');
  expect(recordCommunication).toHaveBeenLastCalledWith(failed.db, user.id, expect.objectContaining({ delivery_status: 'failed', contact_value: contact.phone }), expect.any(String));
  expect(failed.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO clinical.lab_followup'))).toBe(false);
});
