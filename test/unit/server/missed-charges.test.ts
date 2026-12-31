import { expect, test } from 'vitest';
import { chargeReconciliation, missedCharges } from '../../../server/missed-charges.js';
import { mockClient, recordId } from './mocks.js';

const entry = (source_action: string, catalog_item_id: string | null, kind = 'dental', description = kind) =>
  ({ source_action, catalog_item_id, kind, description });
const charge = (item_id: string, fields: Record<string, unknown> = {}) => ({
  item_id, quantity: 1, category: '', price: {}, code: '', description: '', source_action: null, vaccinations: [], ...fields,
});
const component = (item_id: string, category = '') => ({ item_id, quantity: 1, price: { category } });
const empty = { charted: [], active: [], revisions: [], orders: [] };

test('reconciliation consumes only available charges and resolves linked, bundled and fallback matches', async () => {
  const db = mockClient();
  const noMapping = entry('unmapped', null, 'vaccination', 'Unknown');
  const uncharged = entry('missing', 'missing-item');
  const orders = [{ issue: 'uncharged', source_action: 'order' }];
  db.rows([{ ...empty, orders, charted: [
    entry('linked', 'different'), entry('vaccinated', 'vaccine', 'vaccination'),
    entry('component', 'small'), entry('expansion', 'converted'), entry('depleted', 'converted'),
    entry('anesth1', null, 'anesthesia'), entry('anesth2', null, 'anesthesia'), entry('old-vaccine', null, 'vaccination', 'Rabies'),
    noMapping, uncharged,
  ], active: [
    charge('linked-item', { source_action: 'linked' }), charge('vaccine', { vaccinations: ['vaccinated'] }),
    charge('bundle', { price: { components: [component('small')] } }),
    charge('part', { estimate_version: 1, estimate_bundle_id: 'converted' }),
    charge('sedative', { price: { category: 'Anesthesia' } }),
    charge('procedure', { price: { components: [component('sedation', 'anesthesia')] } }),
    charge('rabies', { code: 'RABIES' }),
  ], revisions: [{ version: 1, lines: [{ item_id: 'converted', price: { components: [component('part')] } }] }] }]);
  await expect(missedCharges(db.db, recordId)).resolves.toEqual([
    { ...entry('depleted', 'converted'), issue: 'uncharged' }, { ...noMapping, issue: 'missing_mapping' },
    { ...uncharged, issue: 'uncharged' }, ...orders,
  ]);
});

test('charge reconciliation separates uncharged, pending, excluded and duplicate entries', async () => {
  const db = mockClient();
  const excluded = { id: 'excluded' }, duplicate = { id: 'duplicate' }, order = { id: 'order', notes: 'Private' };
  db.rows([{ ...excluded, duplicate: false }, { ...duplicate, duplicate: true }]);
  db.rows([empty]); db.rows([order]);
  await expect(chargeReconciliation(db.db, recordId, false)).resolves.toEqual({
    missed_charges: [], pending_orders: [{ ...order, notes: '' }], excluded_charges: [excluded], duplicate_charges: [duplicate],
  });
});
