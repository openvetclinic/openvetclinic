import { afterEach, expect, test, vi } from 'vitest';
import { AccountsReceivableController } from '../../../server/ar.js';
import { clinicalPdf } from '../../../server/pdf.js';
import { statementEmailProvider } from '../../../server/reminder-providers.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/pdf.js'), async original => ({ ...await original(), clinicalPdf: vi.fn() }));
vi.mock(import('../../../server/reminder-providers.js'), async original => ({ ...await original(), statementEmailProvider: vi.fn() }));

const c = new AccountsReceivableController(), actor = staff();
const clinic = { name: 'Clinic', location: 'Main', currency: 'USD', time_zone: 'UTC', today: '2026-06-01' };
const owner = { id: recordId, name: 'Owner', phone: '', email: 'owner@example.test', addresses: [] };
const invoice = { client_id: recordId, id: relatedId, invoice_number: 'I-1', posted_on: '2026-03-01', bucket: 3,
  total_minor: '900', paid_minor: '200', refunded_minor: '0', credit_note_minor: '0', credit_minor: '0', balance_due_minor: '700' };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('aging aggregates exact balances and filters the client list without changing aging totals', async () => {
  const db = tx([], [clinic], [invoice, { ...invoice, bucket: 0, balance_due_minor: '300' }], [owner, { id: relatedId, name: 'Second' }]);
  await expect(c.aging({ collections_only: 'true', bucket: '91+' })).resolves.toMatchObject({
    currency: 'USD', total_due_minor: '1000', buckets_minor: ['300', '0', '0', '700'], clients: [{ id: recordId, open_invoice_count: 2 }],
  });
  expect(db.query.mock.calls.find(([sql]) => sql.includes('WITH clients AS'))?.[1]?.at(-1)).toBe(true);
  tx([], [clinic], [], []); await expect(c.aging({})).resolves.toMatchObject({ total_due_minor: '0', clients: [] });
  expect(() => c.updatePolicy({ enabled: true, fee_type: 'flat', grace_days: 30, flat_fee_minor: 0, monthly_interest_bps: 0 }, actor))
    .toThrow(/positive fee/);
});

test('statements render attachment PDFs, log delivery, and reject invalid addresses or unavailable providers', async () => {
  const pdf = Buffer.from('%PDF fixture'), response = mockResponse();
  vi.mocked(clinicalPdf).mockResolvedValue(pdf);
  const res = Object.assign(response.res, { attachment: vi.fn().mockReturnThis() });
  const statement = (client = owner, available = '0') => tx([], [clinic], [client], [invoice], [{ available }], [{ fees: '50' }], [], [], [{ id: relatedId }]);
  statement(owner, '1000');
  await c.statementPdf(recordId, actor, res);
  expect(response.send).toHaveBeenCalledWith(pdf);
  expect(response.type).toHaveBeenCalledWith('application/pdf');
  const send = vi.fn().mockResolvedValue(undefined);
  vi.mocked(statementEmailProvider).mockReturnValue(send);
  statement(); await expect(c.statementEmail(recordId, actor)).resolves.toEqual({ sent: true });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: owner.email, pdf }));
  statement({ ...owner, email: '' }); await expect(c.statementEmail(recordId, actor)).rejects.toThrow(/valid primary email/);
  vi.mocked(statementEmailProvider).mockReturnValue(undefined);
  statement(); await expect(c.statementEmail(recordId, actor)).rejects.toThrow(/Could not send/);
});

test('payment plans validate ownership, split installments and enforce remaining amounts and active status', async () => {
  const plan = { id: relatedId, status: 'active', client_id: recordId };
  const input = { invoice_id: relatedId, total_minor: 1001, installment_count: 3, cadence: 'weekly', start_date: clinic.today };
  tx([owner]); await expect(c.listPlans(recordId)).resolves.toEqual([]);
  tx([owner]); await expect(c.createPlan(recordId, input, actor)).rejects.toThrow(/belonging to this client/);
  const db = tx([owner], [{}], [plan], [], [plan]);
  await expect(c.createPlan(recordId, input, actor)).resolves.toEqual(plan);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('generate_series'))?.[1]?.slice(2)).toEqual([relatedId, 'weekly', clinic.today, 1001, 3]);
  const installment = { amount_minor: '333', paid_minor: '100' };
  tx([plan], [installment]);
  await expect(c.payInstallment(relatedId, recordId, { amount_minor: 234 }, actor)).rejects.toThrow(/exceeds/);
  tx([plan], [installment], [], [], [{ ...plan, status: 'completed' }]);
  await expect(c.payInstallment(relatedId, recordId, { amount_minor: 233 }, actor)).resolves.toMatchObject({ status: 'completed' });
  tx([{ ...plan, status: 'completed' }]); await expect(c.payInstallment(relatedId, recordId, { amount_minor: 1 }, actor)).rejects.toThrow(/Only active plans/);
  tx([plan], [{ ...plan, status: 'cancelled' }]); await expect(c.cancelPlan(relatedId, actor)).resolves.toMatchObject({ status: 'cancelled' });
  tx([], [plan]); await expect(c.cancelPlan(relatedId, actor)).rejects.toThrow(/Only active plans/);
});

test('late-fee policies handle custom and overdue assessments, payment and waiver', async () => {
  const policy = { enabled: true, fee_type: 'percent', grace_days: 30, flat_fee_minor: 0, monthly_interest_bps: 500 };
  const fee = { id: relatedId, client_id: recordId, amount_minor: '35', status: 'assessed' };
  tx(); await expect(c.getPolicy()).resolves.toMatchObject({ enabled: false });
  tx([policy]); await expect(c.updatePolicy(policy, actor)).resolves.toEqual(policy);
  tx([owner]); await expect(c.listFees(recordId)).resolves.toEqual([]);
  tx([owner], [clinic]); await expect(c.assessFee(recordId, {}, actor)).rejects.toThrow(/Enable a late fee policy/);
  tx([owner], [clinic], [policy], [{ overdue: '0' }]); await expect(c.assessFee(recordId, {}, actor)).rejects.toThrow(/past the grace period/);
  tx([owner], [clinic], [policy], [{ overdue: '1' }]); await expect(c.assessFee(recordId, {}, actor)).rejects.toThrow(/rounds to zero/);
  const db = tx([owner], [clinic], [policy], [{ overdue: '700' }], [fee], [fee]);
  await expect(c.assessFee(recordId, {}, actor)).resolves.toEqual(fee);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.ar_late_fee'))?.[1]?.slice(5, 7)).toEqual(['percent', '35']);
  tx([owner], [{}], [clinic], [], [{}]);
  await expect(c.assessFee(recordId, { invoice_id: relatedId }, actor)).rejects.toThrow(/already been assessed/);
  tx([owner], [clinic], [fee], [fee]);
  await expect(c.assessFee(recordId, { fee_type: 'flat', amount_minor: 35 }, actor)).resolves.toEqual(fee);
  tx([owner], [{}], [clinic], [], [], [{ ...policy, fee_type: 'flat', flat_fee_minor: '35' }], [{ overdue: '700' }], [fee], [fee]);
  await expect(c.assessFee(recordId, { invoice_id: relatedId }, actor)).resolves.toEqual(fee);
  tx([fee], [{ ...fee, status: 'paid' }]); await expect(c.payFee(relatedId, actor)).resolves.toMatchObject({ status: 'paid' });
  tx([], [fee]); await expect(c.payFee(relatedId, actor)).rejects.toThrow(/Only assessed/);
  tx([fee], [{ ...fee, status: 'waived' }]); await expect(c.waiveFee(relatedId, { reason: 'Approved' }, actor)).resolves.toMatchObject({ status: 'waived' });
  tx([], [fee]); await expect(c.waiveFee(relatedId, { reason: 'Approved' }, actor)).rejects.toThrow(/Only assessed/);
});

test('collections records staff attribution and updates flags idempotently', async () => {
  const entry = { id: relatedId, channel: 'phone', outcome: 'Reached owner', note: 'Call back' };
  tx([owner]); await expect(c.collections(recordId)).resolves.toEqual([]);
  tx([owner], [entry]); await expect(c.addFollowUp(recordId, { channel: entry.channel, outcome: entry.outcome, note: entry.note }, actor))
    .resolves.toEqual({ ...entry, actor_name: actor.name });
  const dated = tx([owner], [entry]);
  await c.addFollowUp(recordId, { channel: entry.channel, outcome: entry.outcome, note: entry.note, next_follow_up_on: clinic.today }, actor);
  expect(dated.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.collections_log'))?.[1]?.at(-1)).toBe(clinic.today);
  tx([owner], [{}]); await expect(c.setFlag(recordId, { collections_flag: true }, actor)).resolves.toEqual({ collections_flag: true });
  tx([owner]); await expect(c.setFlag(recordId, { collections_flag: false }, actor)).resolves.toEqual({ collections_flag: false });
});
