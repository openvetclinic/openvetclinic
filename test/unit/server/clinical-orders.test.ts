import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Charge, ClinicalOrder, Estimate, Price } from '../../../shared/billing.js';
import { appointment, charges, currentEstimate, insertCharge, pricing } from '../../../server/billing.js';
import { ClinicalOrdersController } from '../../../server/clinical-orders.js';
import { validateLineProvider } from '../../../server/dental-anesthesia.js';
import { lockStock } from '../../../server/inventory.js';
import { chargeReconciliation } from '../../../server/missed-charges.js';
import { listClinicalOrders } from '../../../server/order-records.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/billing.js'), async original => ({
  ...await original(), appointment: vi.fn(), charges: vi.fn(), currentEstimate: vi.fn(), insertCharge: vi.fn(), pricing: vi.fn(),
}));
vi.mock(import('../../../server/dental-anesthesia.js'), async original => ({ ...await original(), validateLineProvider: vi.fn() }));
vi.mock(import('../../../server/inventory.js'), async original => ({ ...await original(), lockStock: vi.fn() }));
vi.mock(import('../../../server/missed-charges.js'), () => ({ chargeReconciliation: vi.fn() }));
vi.mock(import('../../../server/order-records.js'), () => ({ listClinicalOrders: vi.fn() }));

const controller = new ClinicalOrdersController();
const user = staff({ permissions: ['clinical.read'] });
const visit = { status: 'in_progress', today: '2026-05-04', currency: 'USD', has_visit: true, tax_exempt: false,
  provider_id: user.id, patient_id: relatedId, patient: 'Milo', clinic: 'Clinic' };
const item = { description: 'Blood panel', category: 'Lab', kind: 'service' };
const price = { description: item.description, category: item.category } as Price;
const charge = { id: user.id, item_id: relatedId, quantity: 2, price, estimate_version: null } as Charge;
const order = { id: relatedId, appointment_id: recordId, patient_id: relatedId, catalog_item_id: relatedId,
  description: item.description, order_type: 'lab', quantity: 2, status: 'ordered', provider_id: null, charge_id: null,
  charge_status: null, estimate_version: null, estimate_bundle_id: null, price_snapshot: null, notes: 'Fasting' } as ClinicalOrder;
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const result of rows) db.rows(result);
  return db;
}
beforeEach(() => {
  vi.mocked(appointment).mockResolvedValue(visit);
  vi.mocked(listClinicalOrders).mockResolvedValue([order]);
  vi.mocked(charges).mockResolvedValue([]);
  vi.mocked(insertCharge).mockResolvedValue(charge);
  vi.mocked(pricing).mockResolvedValue(price);
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('order views scope clinical notes and CSV represents timestamps, snapshots and reconciliation rows', async () => {
  const db = tx();
  await expect(controller.list(staff(), recordId)).resolves.toEqual([order]);
  expect(listClinicalOrders).toHaveBeenCalledWith(db.db, recordId, { includeNotes: false });
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([]);
  await expect(controller.list(user, recordId)).resolves.toEqual([]);
  const res = mockResponse();
  Object.assign(res.res, { attachment: vi.fn().mockReturnThis() });
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([{
    ...order, price_snapshot: price, created_at: new Date('2026-05-04T09:00:00Z') as unknown as string,
  }]);
  await controller.exportOrders(user, recordId, res.res);
  expect(res.type).toHaveBeenLastCalledWith('text/csv; charset=utf-8');
  expect(res.send.mock.lastCall?.[0]).toContain('2026-05-04T09:00:00.000Z');
  expect(res.send.mock.lastCall?.[0]).toContain('Blood panel');
  const reconciliationCharge = { ...charge, source_action: 'order:' + order.id, excluded_at: null, exclusion_reason: null };
  vi.mocked(chargeReconciliation).mockResolvedValue({
    pending_orders: [order], missed_charges: [
      { kind: 'dental', source_action: 'tooth:101', description: 'Tooth', catalog_item_id: null, provider_id: null, issue: 'missing_mapping' },
      { kind: 'clinical_order', order_id: order.id, source_action: 'order:' + order.id, description: order.description,
        catalog_item_id: relatedId, provider_id: null, issue: 'uncharged' },
    ], excluded_charges: [reconciliationCharge], duplicate_charges: [reconciliationCharge],
  });
  await controller.exportReconciliation(user, recordId, res.res);
  const csv = res.send.mock.lastCall?.[0];
  for (const kind of ['pending_order', 'tooth:101', 'clinical_order', 'excluded_charge', 'duplicate_charge']) expect(csv).toContain(kind);
});

test('standalone orders infer defaults and require a checked-in visit and description or catalog entry', async () => {
  const db = tx([item], [{ id: order.id }]);
  await expect(controller.create(user, recordId, { catalog_item_id: relatedId })).resolves.toEqual(order);
  const inserted = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO clinical.clinical_order'));
  expect(inserted?.[1]?.slice(5, 11)).toEqual([relatedId, 'lab', item.description, 1, null, '']);
  tx([{ id: order.id }]);
  await expect(controller.create(staff(), recordId, { description: 'Custom', order_type: 'service', quantity: 2, provider_id: user.id, notes: 'Note' }))
    .resolves.toEqual(order);
  expect(validateLineProvider).toHaveBeenLastCalledWith(expect.anything(), user.id);
  tx();
  await expect(controller.create(user, recordId, {})).rejects.toThrow(/description or select/);
  tx();
  await expect(controller.create(user, recordId, { catalog_item_id: relatedId })).rejects.toThrow(/active catalog/);
  vi.mocked(appointment).mockResolvedValueOnce({ ...visit, has_visit: false });
  await expect(controller.create(user, recordId, { description: 'Custom' })).rejects.toThrow(/Check the patient in/);
});

test('approved estimates expand bundles, skip existing orders and reject stale, unapproved or oversized conversions', async () => {
  const bundle = { ...price, components: [{ item_id: relatedId, quantity: 2, price }, { item_id: user.id, quantity: 1, price }] };
  const line = { item_id: recordId, optional: false, price: bundle, low_quantity: 1, high_quantity: 1 };
  const approved = { version: 2, lines: [line] } as Estimate;
  const choice = { item_id: recordId, quantity: 2 };
  const input = { version: 2, lines: [choice] };
  const db = tx([{ id: order.id }], [{ id: user.id }]);
  vi.mocked(currentEstimate).mockResolvedValue(approved);
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([]);
  await expect(controller.convert(user, recordId, input)).resolves.toEqual([order]);
  expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO clinical.clinical_order')).map(([, p]) => p?.slice(5, 9)))
    .toEqual([[relatedId, 'lab', item.description, 4], [user.id, 'lab', item.description, 2]]);
  tx([{ id: order.id }]);
  vi.mocked(currentEstimate).mockResolvedValueOnce({ ...approved, lines: [{ ...line, price }] });
  await expect(controller.convert(staff(), recordId, { version: 2, lines: [{ ...choice, order_type: 'service' }] })).resolves.toEqual([order]);
  const existing = { ...order, estimate_version: 2, estimate_bundle_id: recordId, estimate_line_item_id: recordId };
  const skipped = tx();
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([existing, { ...existing, catalog_item_id: user.id }]);
  await controller.convert(user, recordId, input);
  expect(skipped.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO clinical.clinical_order'))).toBe(false);
  tx();
  vi.mocked(currentEstimate).mockResolvedValueOnce(null);
  await expect(controller.convert(user, recordId, input)).rejects.toThrow(/current approved/);
  await expect(controller.convert(user, recordId, { ...input, version: 3 })).rejects.toThrow(/current approved/);
  await expect(controller.convert(user, recordId, { ...input, lines: [{ ...choice, item_id: relatedId }] })).rejects.toThrow(/approved estimate lines/);
  await expect(controller.convert(user, recordId, { ...input, lines: [{ ...choice, quantity: 500 }] })).rejects.toThrow(/999 units/);
  vi.mocked(charges).mockResolvedValueOnce([{ ...charge, estimate_version: 2, estimate_bundle_id: recordId }]);
  await expect(controller.convert(user, recordId, input)).rejects.toThrow(/Exclude the remaining bundle charges/);
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([existing]);
  await expect(controller.convert(user, recordId, input)).rejects.toThrow(/Cancel the remaining bundle orders/);
  expect(() => controller.convert(user, recordId, { ...input, lines: [choice, choice] })).toThrow(/only once/);
});

test('status changes start, complete or cancel; completion captures charges only when necessary', async () => {
  const transition = (status: string) => controller.status(user, recordId, order.id, { status, ...(status === 'cancelled' ? { reason: 'Not needed' } : {}) });
  for (const status of ['in_progress', 'cancelled']) {
    const db = tx();
    vi.mocked(listClinicalOrders).mockResolvedValueOnce([order]).mockResolvedValueOnce([{ ...order, status } as ClinicalOrder]);
    await expect(transition(status)).resolves.toMatchObject({ status });
    expect(db.query.mock.calls.some(([sql]) => sql.includes("status='" + status + "'"))).toBe(true);
  }
  tx();
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([{ ...order, status: 'completed' }]);
  await expect(transition('completed')).resolves.toMatchObject({ status: 'completed' });
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([{ ...order, status: 'cancelled' }]);
  await expect(transition('completed')).rejects.toThrow(/cannot change status/);
  tx();
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([{ ...order, catalog_item_id: null }]);
  await transition('completed');
  expect(insertCharge).not.toHaveBeenCalled();
  const db = tx();
  await transition('completed');
  expect(lockStock).toHaveBeenCalledWith(db.db);
  expect(insertCharge).toHaveBeenCalledWith(db.db, recordId, relatedId, 2, price, null, 'order:' + order.id,
    user.id, visit.today, visit.provider_id, undefined, undefined);
  const linked = tx([{ id: charge.id }]);
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([{ ...order, charge_id: charge.id }]);
  await transition('completed');
  expect(linked.query.mock.calls.some(([sql]) => sql.includes('SET charge_id'))).toBe(false);
  const estimated = { ...order, estimate_version: 2, estimate_bundle_id: recordId, price_snapshot: price, provider_id: user.id };
  tx();
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([estimated]);
  vi.mocked(currentEstimate).mockResolvedValueOnce(null);
  await expect(transition('completed')).rejects.toThrow(/outdated estimate/);
  vi.mocked(currentEstimate).mockResolvedValue({ version: 2 } as Estimate);
  tx([], [{ id: charge.id, quantity: 1 }]);
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([estimated]);
  await expect(transition('completed')).rejects.toThrow(/different quantity/);
  tx([], [{ id: charge.id, quantity: 2 }], [{ id: charge.id }]);
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([estimated]);
  await transition('completed');
  tx([], []);
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([estimated]);
  await transition('completed');
  expect(insertCharge).toHaveBeenCalledTimes(2);
});

test('order editing restricts mapped and charged items, updates providers and captures completed orders after mapping', async () => {
  const update = (input: unknown) => controller.update(user, recordId, order.id, input);
  const included = { ...order, charge_status: 'included', charge_id: charge.id } as const;
  tx();
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([{ ...order, status: 'cancelled' }]);
  await expect(update({ notes: 'Updated' })).rejects.toThrow(/Cancelled/);
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([{ ...order, price_snapshot: price }]);
  await expect(update({ catalog_item_id: null })).rejects.toThrow(/fixed by/);
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([included]);
  await expect(update({ quantity: 3 })).rejects.toThrow(/Exclude the current charge/);
  const db = tx();
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([included]);
  await expect(update({ provider_id: null, notes: 'Updated' })).resolves.toEqual(order);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('UPDATE billing.charge'))?.[1]?.at(-1)).toBe(user.id);
  tx([item]);
  vi.mocked(listClinicalOrders).mockResolvedValueOnce([{ ...order, status: 'completed', catalog_item_id: null }]);
  await expect(update({ catalog_item_id: relatedId, order_type: 'lab', quantity: 2 })).resolves.toEqual(order);
  expect(insertCharge).toHaveBeenCalledOnce();
  expect(() => update({})).toThrow(/Enter an order change/);
});
