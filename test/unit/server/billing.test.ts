import { afterEach, expect, test, vi } from 'vitest';
import { appointment, CatalogController, ClientEstimateController, currentEstimate, EstimateController, pricing, ReconciliationController } from '../../../server/billing.js';
import { mockClient, mockPool, mockRequest, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/auth.js'), async original => ({ ...await original(), auditPermissionDenied: vi.fn() }));
vi.mock(import('../../../server/inventory.js'), async original => ({ ...await original(), consumeChargeStock: vi.fn(), reverseChargeStock: vi.fn() }));

const catalog = new CatalogController(), estimates = new EstimateController(), remote = new ClientEstimateController(),
  reconciliation = new ReconciliationController(), actor = staff();
const day = '2026-06-01';
const fee = { level: 'standard', effective_on: day, unit_price_minor: 900, minimum_minor: 0, dispensing_minor: 0, discount_bps: 0, tax_bps: 0 };
const item = { code: 'EXAM', description: 'Exam', kind: 'service', category: 'Exam', unit: 'exam' };
const price = { id: recordId, ...item, ...fee, has_fee: true };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => vi.restoreAllMocks());

test('price snapshots recursively expand bundles and reject unavailable fees', async () => {
  const db = mockClient();
  await expect(pricing(db.db, recordId, 'standard', day)).rejects.toThrow(/current fee/);
  db.rows([price]); await expect(pricing(db.db, recordId, 'standard', day)).resolves.toMatchObject({ unit_price_minor: 900 });
  db.rows([{ ...price, kind: 'bundle', has_fee: false }]); db.rows([]);
  await expect(pricing(db.db, recordId, 'standard', day)).rejects.toThrow(/Configure bundle components/);
  db.rows([{ ...price, kind: 'bundle' }]); db.rows([]);
  await expect(pricing(db.db, recordId, 'standard', day)).resolves.not.toHaveProperty('components');
  db.rows([{ ...price, kind: 'bundle' }]); db.rows([{ item_id: relatedId, quantity: 2 }]); db.rows([price]);
  await expect(pricing(db.db, recordId, 'standard', day)).resolves.toMatchObject({ components: [{ item_id: relatedId, quantity: 2, price: { code: 'EXAM' } }] });
});

test('catalog validates stock and units and stores an optional initial fee', async () => {
  const db = tx(); db.direct.rows([item]); await expect(catalog.list()).resolves.toEqual([item]);
  expect(() => catalog.create(actor, { ...item, unit: 'each' })).toThrow(/dispense unit/);
  expect(() => catalog.create(actor, { ...item, track_stock: true })).toThrow(/Only products/);
  tx([], [{ id: recordId }], [fee]); await expect(catalog.create(actor, { ...item, initial_fee: fee })).resolves.toEqual({ id: recordId });
  const conflict = tx([]); conflict.reject({ code: '23505' });
  await expect(catalog.create(actor, item)).rejects.toThrow(/code already exists/);
});

test('estimate queries distinguish closed appointments and validate unavailable approval links', async () => {
  const db = mockClient(), closed = { id: recordId, status: 'checked_out' };
  db.rows([closed]); await expect(appointment(db.db, recordId, true)).rejects.toThrow(/closed/);
  db.rows([closed]); await expect(appointment(db.db, recordId, true, true)).resolves.toEqual(closed);
  await expect(currentEstimate(db.db, recordId, day)).resolves.toBeNull();
  const response = mockResponse();
  tx(); await expect(remote.show('bad-token', response.res)).rejects.toThrow(/invalid or expired/);
  expect(() => estimates.revise(actor, recordId, { version: 1, level: 'standard', expires_on: day,
    lines: [{ item_id: relatedId, low_quantity: 2, high_quantity: 1, optional: false }] })).toThrow(/High quantities/);
});

test('revising and accepting an estimate enforce active versions and optional item membership', async () => {
  const slot = { id: recordId, status: 'booked', today: day, currency: 'USD', tax_exempt: false };
  const line = { item_id: relatedId, low_quantity: 1, high_quantity: 2, optional: true };
  const input = { version: 0, expires_on: day, level: 'standard', lines: [line] };
  const estimate = { version: 1, status: 'draft', lines: [{ ...line, price }] };
  tx([slot], [], [estimate]); await expect(estimates.revise(actor, recordId, input)).rejects.toThrow(/latest estimate/);
  tx([slot]); await expect(estimates.revise(actor, recordId, { ...input, expires_on: '2026-05-31' })).rejects.toThrow(/Expiry/);
  const db = tx([slot], [], [], [price], [], [estimate]);
  await expect(estimates.revise(actor, recordId, input)).resolves.toEqual(estimate);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.estimate_revision'))?.[1]?.[3]).toBe(1);
  const decision = { version: 1, status: 'approved', signer: 'Owner', signature: 'Owner', selected_optional: [relatedId], authorized: true };
  tx([slot], [{ ...estimate, superseded_by_transfer: true }]); await expect(estimates.decide(actor, recordId, decision)).rejects.toThrow(/current owner/);
  tx([slot], [{ ...estimate, status: 'expired' }]); await expect(estimates.decide(actor, recordId, decision)).rejects.toThrow(/current, unexpired draft/);
  tx([slot], [estimate]); await expect(estimates.decide(actor, recordId, { ...decision, selected_optional: [recordId] })).rejects.toThrow(/optional/i);
  tx([slot], [estimate], [], [{ ...estimate, status: 'approved' }]);
  await expect(estimates.decide(actor, recordId, decision)).resolves.toMatchObject({ status: 'approved' });
});

test('reconciliation returns bigint-safe grouped deposits and refunds and records expected totals', async () => {
  const rows = [{ kind: 'payments', method: 'cash', amount_minor: '100' }, { kind: 'deposits', method: 'cash', amount_minor: '10' },
    { kind: 'refunds', method: 'check', amount_minor: '20' }];
  tx(rows); await expect(reconciliation.get(day)).resolves.toMatchObject({ cash: '100', deposits: '10', refunds: '20', refunds_by_method: { check: '20' } });
  const db = tx([], [{ id: recordId }]);
  await expect(reconciliation.post(actor, { business_date: day, cash_count_minor: 0, deposit_minor: 0 })).resolves.toMatchObject({ id: recordId, expected: { cash: '0' } });
  expect(db.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO billing.reconciliation'))).toBe(true);
});

test('charge posting validates override permissions, visit state, and source action idempotency', async () => {
  const input = { item_id: relatedId, level: 'standard', quantity: 1 }, req = mockRequest();
  const slot = { id: recordId, today: day, status: 'checked_in', has_visit: true, provider_id: actor.id };
  const row = { ...input, id: recordId, price };
  const manager = staff({ permissions: ['billing.override'] });
  await expect(estimates.addCharge(actor, recordId, { ...input, override: { unit_price_minor: 500, reason: 'Approved' } }, req))
    .rejects.toThrow(/restricted/);
  tx([{ ...slot, has_visit: false }]); await expect(estimates.addCharge(actor, recordId, input, req)).rejects.toThrow(/Check the patient in/);
  tx([slot], [row]); await expect(estimates.addCharge(actor, recordId, { ...input, source_action: recordId }, req)).resolves.toEqual(row);
  tx([slot], [{ ...row, quantity: 2 }]);
  await expect(estimates.addCharge(actor, recordId, { ...input, source_action: recordId }, req)).rejects.toThrow(/different charge/);
  const db = tx([slot], [], [price], [row]);
  await expect(estimates.addCharge(manager, recordId, { ...input, override: { unit_price_minor: 500, reason: 'Approved' } }, req))
    .resolves.toEqual(row);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.charge'))?.[1]?.[5])
    .toMatchObject({ catalog_unit_price_minor: 900, unit_price_minor: 500, override_reason: 'Approved' });
});

test('charge queries and changes preserve provider attribution and refuse excluded lines', async () => {
  const slot = { id: recordId, today: day, status: 'checked_in', provider_id: actor.id };
  const row = { id: relatedId, provider_id: actor.id };
  tx([slot]); await expect(estimates.listCharges(actor, recordId)).resolves.toMatchObject({ charges: [], orders: [], approved: null });
  tx([{ ...slot, status: 'checked_out' }]); await expect(estimates.listMissedCharges(recordId)).resolves.toEqual([]);
  tx([slot]); await expect(estimates.changeProvider(actor, recordId, relatedId, { provider_id: null })).rejects.toThrow(/no longer included/);
  tx([slot], [row], [{ id: relatedId }]); await expect(estimates.changeProvider(actor, recordId, relatedId, { provider_id: null })).resolves.toEqual(row);
  tx([slot]); await expect(estimates.exclude(actor, recordId, relatedId, { reason: 'Duplicate' })).rejects.toThrow(/no longer included/);
  tx([slot], [{}]); await expect(estimates.exclude(actor, recordId, relatedId, { reason: 'Duplicate' })).resolves.toEqual({ excluded: true });
});

test('catalog updates protect stock and bundle references and add replacement fee schedules', async () => {
  const before = { ...item, id: recordId, active: true, track_stock: false };
  tx([], [before], [{}]);
  await expect(catalog.update(actor, recordId, { ...before, kind: 'product', unit: 'each' })).rejects.toThrow(/Remove bundle references/);
  const product = { ...before, kind: 'product', unit: 'each', track_stock: true };
  tx([], [product], [{}]);
  await expect(catalog.update(actor, recordId, { ...product, track_stock: false })).rejects.toThrow(/Retire the product/);
  tx([], [before], [{ id: recordId }]); await expect(catalog.update(actor, recordId, { ...before, active: false })).resolves.toEqual({ id: recordId });
  tx(); await expect(catalog.addFee(actor, recordId, fee)).rejects.toThrow(/Catalog item not found/);
  tx([{ id: recordId }], [fee]); await expect(catalog.addFee(actor, recordId, fee)).resolves.toEqual(fee);
});

test('approved estimates convert eligible lines only and preserve already converted work', async () => {
  const slot = { id: recordId, today: day, status: 'checked_in', has_visit: true, provider_id: actor.id };
  const approved = { version: 1, status: 'approved', expires_on: day, lines: [{ item_id: relatedId, low_quantity: 1, high_quantity: 2, optional: false, price }] };
  const input = { version: 1, lines: [{ item_id: relatedId, quantity: 1 }] };
  const row = { id: recordId, item_id: relatedId, estimate_version: 1, quantity: 1, price };
  tx([slot]); await expect(estimates.convert(actor, recordId, input)).rejects.toThrow(/current approved estimate/);
  tx([slot], [approved], [], []);
  await expect(estimates.convert(actor, recordId, { ...input, lines: [{ item_id: recordId, quantity: 1 }] })).rejects.toThrow(/approved lines/);
  const db = tx([slot], [approved], [], [], [row], [row]);
  await expect(estimates.convert(actor, recordId, input)).resolves.toEqual([row]);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.charge'))?.[1]?.[6]).toBe(1);
  const repeated = tx([slot], [approved], [row], [], [row]);
  await expect(estimates.convert(actor, recordId, input)).resolves.toEqual([row]);
  expect(repeated.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO billing.charge'))).toBe(false);
});
