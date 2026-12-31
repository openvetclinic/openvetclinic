import { afterEach, expect, test, vi } from 'vitest';
import { PaymentsController, payment, recordPayments } from '../../../server/payments.js';
import { emitWebhookEvent } from '../../../server/webhooks.js';
import { mockClient, mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/webhooks.js'), async original => ({ ...await original(), emitWebhookEvent: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
const controller = new PaymentsController();
const user = staff();
const settings = { tax_exempt: false, tax_exempt_reason: null };
const entry = { id: relatedId };
const invoice = { client_id: relatedId, total_minor: '1000', paid_minor: '600', external_paid_minor: '400', refunded_minor: '0',
  external_refunded_minor: '0', credit_note_minor: '0', credit_tax_minor: '0', credit_minor: '0',
  balance_due_minor: '400', tax_minor: '100', voided_at: null };
const cash = { method: 'cash', amount_minor: 100 } as const;
const credit = { method: 'account_credit', amount_minor: 100 } as const;
const reason = 'Correct a duplicate';
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
const open = (row: Record<string, unknown>, ...other: Record<string, unknown>[][]) =>
  tx([{ client_id: relatedId }], [settings], [row], ...other);

test('account aggregates balances, skips voided invoices in the total and returns the ledger', async () => {
  const voided = { ...invoice, status: 'voided', paid_minor: '0', balance_due_minor: '0' };
  tx([], [settings], [{ deposits: '300', available: '200' }], [{ currency: 'USD' }], [invoice, voided], [entry]);
  await expect(controller.account(relatedId)).resolves.toMatchObject({
    available_credit_minor: '200', total_invoiced_minor: '1000', total_paid_minor: '600', balance_due_minor: '400', ledger: [entry],
  });
  tx([], [settings], [{ deposits: '0', available: '0' }], [{ currency: 'USD' }]);
  await expect(controller.account(relatedId)).resolves.toMatchObject({ total_invoiced_minor: '0', invoices: [], ledger: [] });
});

test('deposits lock client settings; exemption requires a reason only when enabled', async () => {
  const db = tx([settings], [entry]);
  await expect(controller.deposit(user, relatedId, { ...cash, processor_ref: 'pos-123', note: 'Deposit' })).resolves.toEqual(entry);
  expect(db.query.mock.calls[1]?.[0]).toContain('FOR UPDATE');
  expect(payment.safeParse({ ...cash, processor_ref: 'invalid token' }).success).toBe(false);
  expect(() => controller.exemption(user, relatedId, { tax_exempt: true })).toThrow(/exemption reason/);
  tx([{ tax_exempt: true, tax_exempt_reason: reason }]);
  await expect(controller.exemption(user, relatedId, { tax_exempt: true, reason })).resolves.toMatchObject({ tax_exempt: true });
  const cleared = tx([settings]);
  await expect(controller.exemption(user, relatedId, { tax_exempt: false })).resolves.toEqual(settings);
  expect(cleared.query.mock.calls[1]?.[1]?.at(-1)).toBeNull();
  tx();
  await expect(controller.deposit(user, relatedId, cash)).rejects.toThrow(/Client/);
});

test('payments validate balance and credit and emit one event per recorded payment', async () => {
  const client = mockClient({ auditRows: true });
  await expect(recordPayments(client.db, null, recordId, relatedId, 10, [cash])).rejects.toThrow(/balance due/);
  client.rows([{ available: '50' }]);
  await expect(recordPayments(client.db, user.id, recordId, relatedId, 400, [credit])).rejects.toThrow(/enough available/);
  client.rows([{ available: '100' }]); client.rows([entry]); client.rows([{ id: recordId }]);
  await expect(recordPayments(client.db, user.id, recordId, relatedId, 400, [cash, credit])).resolves.toHaveLength(2);
  expect(emitWebhookEvent).toHaveBeenCalledTimes(2);
  open(invoice, [entry]);
  await expect(controller.pay(user, recordId, { payments: [cash] })).resolves.toEqual({ payments: [entry] });
  tx();
  await expect(controller.pay(user, recordId, { payments: [cash] })).rejects.toThrow(/Invoice/);
  open({ ...invoice, voided_at: new Date() });
  await expect(controller.pay(user, recordId, { payments: [cash] })).rejects.toThrow(/already voided/);
});

test('refunds allocate external and account-credit sources on the remaining balances', async () => {
  const pay = (id: string, method: string, amount_minor: string) => ({ kind: 'payment', id, method, amount_minor });
  const ledger = [pay(recordId, 'cash', '400'), pay(relatedId, 'account_credit', '200'),
    { kind: 'refund', method: 'cash', payment_id: recordId, amount_minor: '50', external_source_minor: '50' },
    { kind: 'refund', method: 'account_credit', amount_minor: '40', external_source_minor: '0' }];
  const refund = { ...cash, reason };
  open(invoice);
  await expect(controller.refund(user, recordId, { ...refund, amount_minor: 601 })).rejects.toThrow(/net amount paid/);
  open(invoice);
  await expect(controller.refund(user, recordId, { ...refund, amount_minor: 401 })).rejects.toThrow(/Return account credit/);
  const db = open(invoice, [entry]);
  await expect(controller.refund(user, recordId, { ...credit, reason, amount_minor: 250 })).resolves.toEqual(entry);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.refund'))?.[1]?.slice(5, 8)).toEqual([250, 50, 25]);
  open(invoice, ledger);
  await expect(controller.refund(user, recordId, { ...refund, payment_id: recordId, amount_minor: 351 })).rejects.toThrow(/selected payment/);
  open(invoice, ledger);
  await expect(controller.refund(user, recordId, { ...refund, payment_id: relatedId })).rejects.toThrow(/Return account credit/);
  for (const [payment_id, input, external] of [[recordId, cash, 100], [relatedId, credit, 0]] as const) {
    const linked = open(invoice, ledger, [entry]);
    await expect(controller.refund(user, recordId, { ...input, reason, payment_id })).resolves.toEqual(entry);
    expect(linked.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.refund'))?.[1]?.[6]).toBe(external);
  }
  open({ ...invoice, external_paid_minor: '600' }, ledger);
  await expect(controller.refund(user, recordId, { ...credit, reason, payment_id: relatedId })).rejects.toThrow(/payment source/);
});

test('credit notes compute credit and tax; void requires outstanding payments to be refunded', async () => {
  const db = open(invoice, [entry]);
  await expect(controller.creditNote(user, recordId, { amount_minor: 500, reason })).resolves.toEqual(entry);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.credit_note'))?.[1]?.slice(4, 7)).toEqual([500, 100, 50]);
  open({ ...invoice, credit_note_minor: '800' });
  await expect(controller.creditNote(user, recordId, { amount_minor: 300, reason })).rejects.toThrow(/remaining invoice amount/);
  open(invoice);
  await expect(controller.void(user, recordId, { reason })).rejects.toThrow(/remaining payments/);
  open({ ...invoice, paid_minor: '0' }, [entry]);
  await expect(controller.void(user, recordId, { reason })).resolves.toEqual(entry);
});
