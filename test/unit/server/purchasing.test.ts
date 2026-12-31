import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { locationRow, receiveLot, stockProduct } from '../../../server/inventory.js';
import { PurchasingController } from '../../../server/purchasing.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/inventory.js'), async original => ({
  ...await original(), locationRow: vi.fn(), receiveLot: vi.fn(), stockProduct: vi.fn(), lockStock: vi.fn(),
}));

const c = new PurchasingController(), user = staff(), site = { id: relatedId, currency: 'USD', today: '2026-05-04' };
const product = { active: true, track_stock: true, code: 'TEST', units_per_purchase: 6 };
const supplier = { id: recordId, active: true };
const line = { id: relatedId, item_id: relatedId, received_quantity: 0, ordered_quantity: 2, units_per_purchase: 6 };
const draft = { id: recordId, status: 'draft', location_id: site.id, vendor_id: supplier.id, order_number: 'PO-12' };
const ordered = { ...draft, status: 'ordered' };
const input = { location_id: site.id, vendor_id: supplier.id, lines: [{ item_id: relatedId, ordered_quantity: 2 }] };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
beforeEach(() => { vi.mocked(stockProduct).mockResolvedValue(product); vi.mocked(locationRow).mockResolvedValue(site); });
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('vendor CRUD maintains purchasing details and handles uniqueness and missing products', async () => {
  tx([supplier]); await expect(c.listVendors()).resolves.toEqual([supplier]);
  tx([supplier]); await expect(c.createVendor(user, { name: 'Supplier' })).resolves.toEqual(supplier);
  const duplicate = tx(); duplicate.reject({ code: '23505' });
  await expect(c.createVendor(user, { name: 'Supplier' })).rejects.toThrow();
  const broken = tx(); broken.reject(new Error('DB unavailable'));
  await expect(c.createVendor(user, { name: 'Supplier' })).rejects.toThrow('DB unavailable');
  tx([supplier]); await expect(c.updateVendor(user, recordId, { name: 'New supplier' })).resolves.toEqual(supplier);
  const conflicting = tx(); conflicting.reject({ code: '23505' });
  await expect(c.updateVendor(user, recordId, { name: 'Supplier' })).rejects.toThrow();
  expect(() => c.updateVendor(user, recordId, {})).toThrow(/vendor field/);
  tx([supplier], []); await expect(c.vendorItems(recordId)).resolves.toEqual([]);
  const item = { vendor_sku: 'ALT-6', unit_cost_minor: 250 };
  tx([supplier], [item]); await expect(c.setVendorItem(user, recordId, relatedId, item)).resolves.toEqual(item);
  tx([item]); await expect(c.deleteVendorItem(user, recordId, relatedId)).resolves.toEqual(item);
  tx(); await expect(c.deleteVendorItem(user, recordId, relatedId)).rejects.toThrow();
  tx([{ active: false }]); await expect(c.setVendorItem(user, recordId, relatedId, item)).rejects.toThrow(/active vendor/);
  vi.mocked(stockProduct).mockResolvedValueOnce({ ...product, track_stock: false });
  tx([supplier]); await expect(c.setVendorItem(user, recordId, relatedId, item)).rejects.toThrow(/stock-tracked product/);
  vi.mocked(stockProduct).mockResolvedValueOnce({ ...product, active: false });
  tx([supplier]); await expect(c.setVendorItem(user, recordId, relatedId, item)).rejects.toThrow(/stock-tracked product/);
});

test('reorder rules allow existing inactive preferred vendors but not newly selecting one', async () => {
  tx(); await expect(c.reorder()).resolves.toEqual([]);
  tx([line]); await expect(c.reorder(site.id)).resolves.toEqual([line]);
  const rule = { location_id: site.id, reorder_point: 2, par_level: 5 };
  expect(() => c.setReorder(user, relatedId, { ...rule, par_level: 1 })).toThrow(/Par level/);
  tx([rule]); await expect(c.setReorder(user, relatedId, rule)).resolves.toEqual(rule);
  const preferred = { ...rule, preferred_vendor_id: recordId };
  tx([supplier], [preferred]); await expect(c.setReorder(user, relatedId, preferred)).resolves.toEqual(preferred);
  tx([{ active: false }], [], [preferred]); await expect(c.setReorder(user, relatedId, preferred)).rejects.toThrow(/active vendor/);
  tx([{ active: false }], [{ id: recordId }], [preferred]);
  await expect(c.setReorder(user, relatedId, preferred)).resolves.toEqual(preferred);
});

test('draft creation, editing and ordering preserve the selected vendor and validate unit conversions', async () => {
  tx(); await expect(c.listOrders()).resolves.toEqual([]);
  tx([draft]); await expect(c.listOrders(site.id)).resolves.toEqual([draft]);
  const db = tx([supplier], [draft], [], [], [draft]);
  await expect(c.createOrder(user, input)).resolves.toEqual(draft);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO inventory.purchase_order_line'))?.[1]?.slice(-2)).toEqual([6, supplier.id]);
  tx([supplier], [draft]);
  await expect(c.createOrder(user, { ...input, lines: [...input.lines, ...input.lines] })).rejects.toThrow(/once per purchase order/);
  tx([draft], [], [draft]); await expect(c.editOrder(user, draft.id, { notes: 'Restock' })).resolves.toEqual(draft);
  expect(() => c.editOrder(user, draft.id, {})).toThrow(/purchase order field/);
  tx([ordered]); await expect(c.editOrder(user, draft.id, { notes: 'Rejected' })).rejects.toThrow(/status/);
  tx([draft], [supplier]); await expect(c.editOrder(user, draft.id, { vendor_id: relatedId })).rejects.toThrow(/Review the order lines/);
  tx([draft], [supplier], [], [], [], [draft]);
  await expect(c.editOrder(user, draft.id, { ...input, vendor_id: relatedId, expected_on: null, notes: null })).resolves.toEqual(draft);
  tx([draft], [], [], [], [draft]); await expect(c.editOrder(user, draft.id, { lines: input.lines })).resolves.toEqual(draft);
  tx([draft], [supplier]); await expect(c.order(user, draft.id)).rejects.toThrow(/at least one product/);
  tx([draft], [supplier], [{ ...line, units_per_purchase: 4 }]); await expect(c.order(user, draft.id)).rejects.toThrow(/conversion changed/);
  tx([draft], [supplier], [line], [], [ordered]); await expect(c.order(user, draft.id)).resolves.toEqual(ordered);
  tx([ordered], [], [{ ...ordered, status: 'cancelled' }]);
  await expect(c.cancel(user, draft.id, { reason: 'Duplicate order' })).resolves.toMatchObject({ status: 'cancelled' });
});

test('receipts convert purchased units and mark orders partial or complete', async () => {
  const receive = (quantity: number, line_id = line.id) => c.receive(user, ordered.id, { lines: [{ line_id, lot_number: 'LOT1', quantity }] });
  tx([ordered], [{ ...line }]); await expect(receive(1, draft.id)).rejects.toThrow(/line from this purchase order/);
  tx([ordered], [{ ...line }]); await expect(receive(3)).rejects.toThrow(/exceeds/);
  vi.mocked(receiveLot).mockResolvedValue({ movement: { id: recordId }, lotId: relatedId });
  for (const quantity of [1, 2]) {
    const status = quantity === 1 ? 'partially_received' : 'received';
    const db = tx([ordered], [{ ...line }], [], [], [{ ...ordered, status }]);
    await expect(receive(quantity)).resolves.toMatchObject({ status });
    expect(receiveLot).toHaveBeenLastCalledWith(db.db, site, expect.objectContaining({ item_id: line.item_id }),
      expect.objectContaining({ quantity: quantity * 6, purchaseOrderLine: line.id }));
    expect(db.query.mock.calls.find(([sql]) => sql.includes('SET status=$4'))?.[1]?.slice(-2)).toEqual([status, quantity === 2]);
  }
});
