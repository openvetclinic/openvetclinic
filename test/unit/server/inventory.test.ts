import { afterEach, expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { InventoryController, consumeChargeStock, receiveLot, reverseChargeStock, useStock } from '../../../server/inventory.js';
import { mockClient, mockPool, recordId, relatedId, staff, staffId } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const today = '2026-05-04';
const product = { track_stock: true, code: 'VIAL', active: true, units_per_purchase: 5 };
const lot = { id: relatedId, item_id: recordId, expires_on: null, on_hand: 3, lot_number: 'A' };
const place = { id: scope[1], today, currency: 'USD' };
const dest = { ...place, id: staffId };
const movement = { id: recordId };
const controller = new InventoryController();
const user = staff();
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}

test('stock consumption skips expired or empty lots, splits by availability and refuses shortages', async () => {
  const db = mockClient();
  db.rows([]); db.rows([product]); db.rows([
    { ...lot, on_hand: 0 }, { ...lot, expires_on: '2026-05-03' }, lot, { ...lot, id: recordId, expires_on: today },
  ]);
  await useStock(db.db, recordId, 4, today, { actor: staffId, vaccination: relatedId });
  expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO inventory.movement')).map(([, p]) => p?.slice(3, 7)))
    .toEqual([[relatedId, 'use', -3, 'Vaccine administered'], [recordId, 'use', -1, 'Vaccine administered']]);
  db.rows([]); db.rows([product]); db.rows([lot]);
  await expect(useStock(db.db, recordId, 4, today, { actor: staffId }, relatedId)).rejects.toThrow(/unexpired stock/);
  db.rows([]); db.rows([{ ...product, track_stock: false }]);
  await expect(useStock(db.db, recordId, 1, today, { actor: staffId }, relatedId)).rejects.toThrow(/stock-tracked/);
  db.rows([]); db.rows([{ ...product, track_stock: false }]);
  await expect(useStock(db.db, recordId, 1, today, { actor: staffId })).resolves.toBeUndefined();
});

test('charge consumption accounts for linked vaccines and reverses only recorded usage', async () => {
  const db = mockClient();
  db.rows([]); db.rows([], 2);
  await consumeChargeStock(db.db, recordId, recordId, 2, today, staffId, relatedId);
  expect(db.query).toHaveBeenCalledTimes(2);
  db.rows([]); db.rows([], 1); db.rows([]); db.rows([product]); db.rows([lot]); db.rows([movement]);
  await consumeChargeStock(db.db, recordId, recordId, 2, today, staffId, relatedId, recordId);
  expect(db.query.mock.lastCall?.[1]?.slice(4, 7)).toEqual(['use', -1, 'Completed charge']);
  db.rows([]); db.rows([]); db.rows([product]); db.rows([lot]); db.rows([movement]);
  await consumeChargeStock(db.db, recordId, recordId, 1, today, staffId, relatedId, null);
  db.rows([]); db.rows([]); db.rows([{ lot_id: lot.id, quantity: 2 }]); db.rows([lot]); db.rows([movement]);
  await reverseChargeStock(db.db, relatedId, staffId, 'Cancelled');
  expect(db.query.mock.lastCall?.[1]?.slice(4, 7)).toEqual(['reverse', 2, 'Cancelled']);
});

test('receiving validates expiry and uses purchase units; counts record the difference', async () => {
  const input = { location_id: place.id, item_id: recordId, lot_number: 'A', quantity: 2, reason: 'Delivery' };
  const db = tx([], [place], [product], [], [lot], [], [movement]);
  await expect(controller.move(user, { ...input, kind: 'receive' })).resolves.toEqual(movement);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO inventory.movement'))?.[1]?.[5]).toBe(10);
  tx([], [place], [{ ...product, active: false }]);
  await expect(controller.move(user, { ...input, kind: 'receive' })).rejects.toThrow(/active stock-tracked/);
  const client = mockClient();
  const receipt = { quantity: 2, actor: staffId, reason: 'Delivery' };
  await expect(receiveLot(client.db, place, { ...input, expires_on: '2026-01-01' }, receipt)).rejects.toThrow(/expired/);
  client.rows([]); client.rows([lot]);
  await expect(receiveLot(client.db, place, { ...input, expires_on: today }, receipt)).rejects.toThrow(/different expiry/);
  client.rows([]); client.rows([lot]); client.rows([{ ...lot, on_hand: 100000000 }]);
  await expect(receiveLot(client.db, place, input, receipt)).rejects.toThrow(/stock limit/);
  const count = tx([], [place], [lot], [movement]);
  await controller.move(user, { ...input, kind: 'count', lot_id: lot.id });
  expect(count.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO inventory.movement'))?.[1]?.slice(4, 9))
    .toEqual(['count', -1, 'Delivery', staffId, 2]);
  tx([], [place], [lot]);
  await expect(controller.move(user, { ...input, kind: 'adjust', quantity: -4, lot_id: lot.id })).rejects.toThrow(/not enough stock/);
  expect(() => controller.move(user, { ...input, kind: 'adjust', quantity: 0, lot_id: lot.id })).toThrow();
});

test('transfers post paired movements and reject the source or another currency', async () => {
  const input = { kind: 'transfer', location_id: place.id, destination_id: dest.id, lot_id: lot.id, quantity: 2, reason: 'Restock' };
  const db = tx([], [place], [lot], [dest], [lot], [{ id: relatedId }], [], [movement]);
  await expect(controller.move(user, input)).resolves.toEqual(movement);
  expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO inventory.movement')).map(([, p]) => p?.slice(2, 6)))
    .toEqual([[dest.id, lot.id, 'transfer_in', 2], [place.id, lot.id, 'transfer_out', -2]]);
  tx([], [place], [lot]);
  await expect(controller.move(user, { ...input, destination_id: place.id })).rejects.toThrow(/different destination/);
  tx([], [place], [lot], [{ ...dest, currency: 'CAD' }]);
  await expect(controller.move(user, input)).rejects.toThrow(/matching location currencies/);
});

test('inventory views scope to the selected location and reject invalid report periods', async () => {
  tx([place], [lot, { ...lot, on_hand: 0 }, { ...lot, expires_on: '2026-01-01' }, { ...lot, expires_on: today }]);
  await expect(controller.clinicalLots(recordId)).resolves.toEqual([lot, { ...lot, expires_on: today }]);
  tx([], [place], [place], [lot], [product], [movement]);
  await expect(controller.stock(place.id)).resolves.toMatchObject({ lots: [lot], products: [product], movements: [movement] });
  tx([], [place]);
  await expect(controller.stock()).resolves.toMatchObject({ lots: [] });
  tx([], [place], [product], [lot], [place]);
  await expect(controller.report({ from: today, to: today })).resolves.toMatchObject({ rows: [product], expiring: [lot] });
  tx([], [place]);
  await expect(controller.report({ location_id: place.id, from: today, to: '2026-05-05' })).rejects.toThrow(/no later than today/);
  expect(() => controller.report({ from: today, to: '2026-05-03' })).toThrow(/on or after/);
});
