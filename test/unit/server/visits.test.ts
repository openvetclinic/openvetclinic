import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Charge, Estimate, Price } from '../../../shared/billing.js';
import { auditPermissionDenied } from '../../../server/auth.js';
import { charges, currentEstimate } from '../../../server/billing.js';
import { listIntakeForms } from '../../../server/intake-forms.js';
import { chargeReconciliation, missedCharges } from '../../../server/missed-charges.js';
import { listClinicalOrders } from '../../../server/order-records.js';
import { availableCredit, clientAccountSettings, recordPayments } from '../../../server/payments.js';
import { createInvoiceRecalls } from '../../../server/recalls.js';
import { VisitsController } from '../../../server/visits.js';
import { wellnessForCheckout } from '../../../server/wellness.js';
import { mockPool, mockRequest, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/auth.js'), async original => ({ ...await original(), auditPermissionDenied: vi.fn() }));
vi.mock(import('../../../server/billing.js'), async original => ({ ...await original(), charges: vi.fn(), currentEstimate: vi.fn() }));
vi.mock(import('../../../server/intake-forms.js'), async original => ({ ...await original(), listIntakeForms: vi.fn() }));
vi.mock(import('../../../server/missed-charges.js'), () => ({ chargeReconciliation: vi.fn(), missedCharges: vi.fn() }));
vi.mock(import('../../../server/order-records.js'), () => ({ listClinicalOrders: vi.fn() }));
vi.mock(import('../../../server/payments.js'), async original => ({ ...await original(), availableCredit: vi.fn(), clientAccountSettings: vi.fn(), recordPayments: vi.fn() }));
vi.mock(import('../../../server/recalls.js'), async original => ({ ...await original(), createInvoiceRecalls: vi.fn() }));
vi.mock(import('../../../server/scheduling.js'), async original => ({ ...await original(), recordTransition: vi.fn() }));
vi.mock(import('../../../server/webhooks.js'), async original => ({ ...await original(), emitWebhookEvent: vi.fn() }));
vi.mock(import('../../../server/wellness.js'), async original => ({ ...await original(), wellnessForCheckout: vi.fn() }));

const c = new VisitsController(), user = staff(), req = mockRequest();
const visit = { id: recordId, client_id: relatedId, patient_id: relatedId, type_id: relatedId,
  type_name: 'Exam', status: 'ready_for_checkout', version: 3, today: '2026-05-04' };
const soap = { subjective: 'Eating normally', objective: '', assessment: '', plan: '' };
const note = { ...soap, version: 0, weight_kg: '12.50' };
const saved = { ...note, version: 1 };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
beforeEach(() => {
  vi.mocked(listIntakeForms).mockResolvedValue([]);
  vi.mocked(listClinicalOrders).mockResolvedValue([]);
  vi.mocked(charges).mockResolvedValue([]);
  vi.mocked(currentEstimate).mockResolvedValue(null);
  vi.mocked(missedCharges).mockResolvedValue([]);
  vi.mocked(clientAccountSettings).mockResolvedValue({ tax_exempt: false, tax_exempt_reason: null });
  vi.mocked(availableCredit).mockResolvedValue({ deposits: '0', available: '0' });
  vi.mocked(chargeReconciliation).mockResolvedValue({ missed_charges: [], pending_orders: [], duplicate_charges: [], excluded_charges: [] });
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('visit reads include signed addenda and prior weight only when present; templates use visit type defaults', async () => {
  const signed = { ...saved, signed_at: '2026-05-04' }, addendum = { id: relatedId }, weight = { weight_kg: '10.00' };
  tx([visit], [signed], [addendum], [weight]);
  await expect(c.getVisit(user, recordId)).resolves.toEqual({ note: signed, addenda: [addendum], previous_weight: weight });
  tx([visit]); await expect(c.getVisit(user, recordId)).resolves.toEqual({ note: null });
  tx(); await expect(c.getVisit(user, recordId)).rejects.toThrow();
  tx([visit]); await expect(c.getTemplate(recordId)).resolves.toMatchObject({ subjective: 'Exam\nHistory: ' });
  tx([visit], [soap]); await expect(c.getTemplate(recordId)).resolves.toEqual(soap);
  tx([visit]); await expect(c.saveTemplate(user, recordId, soap)).resolves.toEqual(soap);
  expect(() => c.saveTemplate(user, recordId, { subjective: '', objective: '', assessment: '', plan: '' })).toThrow(/at least one SOAP section/);
});

test('SOAP drafts validate write versions, the original author, signing permission and pending AI drafts', async () => {
  const save = (extra = {}, actor = user) => c.saveNote(actor, recordId, { ...note, ...extra }, req);
  const signer = staff({ permissions: ['clinical.sign'] });
  await expect(save({ weight_kg: 'not a weight' })).rejects.toThrow();
  await expect(save({ sign: true, subjective: '' }, signer)).rejects.toThrow(/clinical notes/);
  await expect(save({ expected_author_id: relatedId })).rejects.toThrow(/account changed/);
  await expect(save({ sign: true })).rejects.toThrow();
  expect(auditPermissionDenied).toHaveBeenCalled();
  tx([visit], [{}]);
  await expect(save({ sign: true }, signer)).rejects.toThrow(/pending AI SOAP/);
  const db = tx([visit], [saved]); await expect(save()).resolves.toEqual(saved);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO clinical.note'))?.[1]?.[7]).toBe(12.5);
  tx([visit], [], [saved]); await expect(save({ sign: true, version: 1 }, signer)).resolves.toEqual(saved);
  tx([visit], [], [saved]); await expect(save({ version: 1, draft_write_id: relatedId })).resolves.toEqual(saved);
  tx([visit], [], []); await expect(save({ version: 1, draft_write_id: relatedId })).rejects.toThrow(/note has changed/);
});

test('addenda require a signed SOAP note and replay a previously written addendum', async () => {
  const input = { id: relatedId, body: 'Correction' }, result = { ...input, author_id: user.id };
  tx([visit]); await expect(c.appendAddendum(user, recordId, input)).rejects.toThrow(/Sign the SOAP note/);
  tx([visit], [{}], [result]); await expect(c.appendAddendum(user, recordId, input)).resolves.toEqual(result);
  tx([visit], [{}], [], [result]); await expect(c.appendAddendum(user, recordId, input)).resolves.toEqual(result);
  tx([visit], [{}]); await expect(c.appendAddendum(user, recordId, input)).rejects.toThrow();
});

test('checkout reads receipt state and rejects stale appointment, unsigned notes, and changed charges', async () => {
  const billed = staff({ permissions: ['billing.write'] });
  tx([visit], [], []); await expect(c.getCheckout(billed, recordId)).resolves.toMatchObject({ receipt: null, note_signed: false, estimate_version: null });
  vi.mocked(clientAccountSettings).mockResolvedValue({ tax_exempt: true, tax_exempt_reason: null });
  vi.mocked(availableCredit).mockResolvedValue({ deposits: '1200', available: '1200' });
  tx([visit], [{ invoice_id: relatedId }], [{}]);
  await expect(c.getCheckout(user, recordId, 'account')).resolves.toMatchObject({ receipt: { invoice_id: relatedId },
    note_signed: true, available_credit_minor: '1200', tax_exempt: true, wellness: null });
  const pay = (extra = {}) => c.pay(user, recordId, { version: 3, ...extra }, req);
  tx([visit]); await expect(pay({ version: 2 })).rejects.toThrow(/not ready for checkout/);
  tx([visit], [{}]); await expect(pay()).rejects.toThrow(/Discharge the inpatient/);
  tx([visit]); await expect(pay()).rejects.toThrow(/SOAP note is unsigned/);
  vi.mocked(missedCharges).mockResolvedValueOnce([{} as Awaited<ReturnType<typeof missedCharges>>[number]]);
  tx([visit]); await expect(pay({ acknowledge_unsigned: true })).rejects.toThrow(/missed charges/);
  tx([visit]); await expect(pay({ acknowledge_unsigned: true, charge_ids: [relatedId] })).rejects.toThrow(/Charges or the approved estimate changed/);
  tx([visit]); await expect(pay({ acknowledge_unsigned: true })).rejects.toThrow(/at least one invoice line/);
});

const price: Price = { id: relatedId, level: 'standard', effective_on: visit.today, code: 'EXAM', description: 'Exam',
  unit_price_minor: 1000, minimum_minor: 0, dispensing_minor: 0, discount_bps: 0, tax_bps: 0, category: 'Consult' };
const draft: Charge = { id: relatedId, item_id: relatedId, quantity: 1, price, estimate_version: null };
const invoice = { invoice_id: recordId, total_minor: '1000' };
const custom = { description: 'Manual service', quantity: 1, unit_price_minor: 200, override_reason: 'Approved custom service' };
const approved: Estimate = { version: 2, currency: 'USD', expires_on: '2026-06-01', lines: [], tax_exempt: false,
  status: 'approved', superseded_by_transfer: false, signer: 'Owner', decided_at: null, selected_optional: [], decision_source: 'clinic' };
const pay = (extra = {}, actor = user) => c.pay(actor, recordId, { version: 3, acknowledge_unsigned: true, ...extra }, req);

test('checkout posts draft or custom charges with payment, or closes a zero-cost invoice without payment', async () => {
  await expect(pay({ lines: [custom] })).rejects.toThrow(/billing override/);
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([{} as Awaited<ReturnType<typeof listClinicalOrders>>[number]]);
  tx([visit]); await expect(pay()).rejects.toThrow(/pending clinical orders/);
  vi.mocked(charges).mockResolvedValue([draft]);
  tx([visit]); await expect(pay({ charge_ids: [recordId] })).rejects.toThrow(/approved estimate changed/);
  tx([visit]); await expect(pay({ charge_ids: [draft.id], expected_total_minor: 500 })).rejects.toThrow(/invoice total changed/);
  tx([visit]); await expect(pay({ charge_ids: [draft.id] })).rejects.toThrow(/Select a payment method/);
  const db = tx([visit], [], [{ id: recordId }], [], [], [invoice]);
  await expect(pay({ charge_ids: [draft.id], method: 'cash' })).resolves.toEqual(invoice);
  expect(recordPayments).toHaveBeenLastCalledWith(db.db, user.id, recordId, visit.client_id, 1000, [{ method: 'cash', amount_minor: 1000 }]);
  vi.mocked(charges).mockResolvedValue([]);
  const free = tx([visit], [], [{ id: recordId }], [], [], [{ ...invoice, total_minor: '0' }]);
  await expect(pay({ lines: [{ ...custom, unit_price_minor: 0 }], method: 'cash' }, staff({ permissions: ['billing.override'] })))
    .resolves.toMatchObject({ total_minor: '0' });
  expect(recordPayments).toHaveBeenLastCalledWith(free.db, user.id, recordId, visit.client_id, 0, []);
});

test('checkout includes the estimate bundle in recall inputs for its converted components', async () => {
  const bundleId = recordId;
  const component = { ...draft, estimate_version: 2, estimate_bundle_id: bundleId };
  const bundle = { item_id: bundleId, low_quantity: 1, high_quantity: 1, optional: false,
    price: { ...price, components: [{ item_id: draft.item_id, quantity: 1, price }] } };
  vi.mocked(currentEstimate).mockResolvedValue({ ...approved, lines: [bundle] });
  vi.mocked(charges).mockResolvedValue([component]);
  const db = tx([visit], [], [{ id: recordId }], [], [], [invoice]);
  await expect(pay({ charge_ids: [draft.id], estimate_version: 2, method: 'cash' })).resolves.toEqual(invoice);
  expect(createInvoiceRecalls).toHaveBeenCalledWith(db.db, user.id, visit, recordId, [draft.item_id, bundleId]);
});

test('checkout guards estimate variance and wellness changes and records approved redemptions', async () => {
  const actor = staff({ permissions: ['estimate.read', 'billing.write'] });
  vi.mocked(currentEstimate).mockResolvedValue(approved);
  vi.mocked(charges).mockResolvedValueOnce([{ ...draft, estimate_version: 1 }]);
  const input = { charge_ids: [draft.id], estimate_version: 2 };
  tx([visit]); await expect(pay(input, actor)).rejects.toThrow(/superseded or expired/);
  vi.mocked(charges).mockResolvedValue([{ ...draft, estimate_version: 2 }]);
  tx([visit]); await expect(pay(input)).rejects.toThrow(/requires estimate review/);
  tx([visit]); await expect(pay(input, actor)).rejects.toThrow(/acknowledge the estimate overage/);
  const wellness = { enrollment_id: relatedId, redemptions: [{ charge_id: draft.id, component: 0, quantity: 1 }] };
  tx([visit]); await expect(pay({ ...input, acknowledge_variance: true, wellness }, actor)).rejects.toThrow(/Wellness benefits changed/);
  const context = { enrollment_id: relatedId, name: 'Wellness', services: [{ item_id: draft.item_id, description: 'Exam', quantity: 1, remaining: 1 }] };
  vi.mocked(wellnessForCheckout).mockResolvedValue(context);
  vi.mocked(missedCharges).mockResolvedValueOnce([{ kind: 'dental', source_action: 'dental:101', description: 'Exam',
    issue: 'uncharged', catalog_item_id: relatedId, provider_id: null }]);
  const db = tx([visit], [], [{ id: recordId }], [], [], [], [{ ...invoice, total_minor: '0' }]);
  await expect(pay({ ...input, acknowledge_variance: true, acknowledge_missed_charges: true, wellness }, actor))
    .resolves.toMatchObject({ total_minor: '0' });
  expect(db.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO billing.wellness_redemption'))).toBe(true);
  tx([visit]); await expect(c.getCheckout(actor, recordId, 'account')).resolves.toMatchObject({ wellness: context });
});
