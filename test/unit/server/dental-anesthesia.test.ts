import { afterEach, expect, test, vi } from 'vitest';
import { DentalAnesthesiaController } from '../../../server/dental-anesthesia.js';
import { reverseChargeStock } from '../../../server/inventory.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/inventory.js'), async original => ({ ...await original(), reverseChargeStock: vi.fn() }));
afterEach(() => vi.restoreAllMocks());
const controller = new DentalAnesthesiaController();
const user = staff();
const visit = { species: 'dog', status: 'in_progress' };
const entry = { id: relatedId };
const header = { species: 'feline', notes: 'Existing' };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}

test('dental reads the chosen chart or derives species from the patient', async () => {
  tx([visit], [header], [entry], [], []);
  await expect(controller.getDental(user, recordId)).resolves.toMatchObject({ species: 'feline', chart: header, entries: [entry] });
  tx([visit]);
  await expect(controller.getDental(user, recordId)).resolves.toEqual({
    species: 'canine', chart: null, entries: [], catalog_items: [], providers: [],
  });
});

test('saving dental charts locks visits and rejects incompatible existing teeth', async () => {
  const input = { species: 'feline', notes: 'Cleaned' };
  tx([visit], [], [header]);
  await expect(controller.putDental(user, recordId, input)).resolves.toEqual(header);
  tx([visit], [entry]);
  await expect(controller.putDental(user, recordId, input)).rejects.toThrow(/Remove tooth entries/);
  tx([{ ...visit, status: 'checked_out' }]);
  await expect(controller.putDental(user, recordId, input)).rejects.toThrow(/closed/);
});

test('tooth entries validate chart, position, provider and catalog, and default a known procedure label', async () => {
  const input = { tooth_number: 101, procedure_code: 'prophy', provider_id: user.id, catalog_item_id: relatedId };
  const db = tx([visit], [], [entry], [entry], [], [entry]);
  await expect(controller.addTooth(user, recordId, input)).resolves.toEqual(entry);
  expect(db.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO clinical.dental_tooth_entry'))?.[1]).toContain('Prophylaxis');
  for (const [rows, change, message] of [
    [[[{ ...visit, species: 'rabbit' }]], {}, /save a canine/],
    [[[visit], [header]], { tooth_number: 999 }, /not present/],
    [[[visit], [header]], {}, /provider/],
    [[[visit], [header], [entry]], {}, /catalog item/],
  ] as const) {
    tx(...rows.map(row => [...row]));
    await expect(controller.addTooth(user, recordId, { ...input, ...change })).rejects.toThrow(message);
  }
  const existing = tx([visit], [header], [entry], [entry], [entry]);
  await expect(controller.addTooth(user, recordId, { ...input, procedure_label: 'Custom' })).resolves.toEqual(entry);
  expect(existing.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO clinical.dental_chart'))).toBe(false);
  expect(() => controller.addTooth(user, recordId, { tooth_number: 101 })).toThrow();
});

test('anesthesia supports empty records and rejects stale edits or empty monitoring', async () => {
  const updated = '2026-05-04T10:00:00Z';
  tx([visit]);
  await expect(controller.getAnesthesia(user, recordId)).resolves.toMatchObject({ record: null, monitoring: [] });
  tx([visit], [entry], [entry]);
  await expect(controller.getAnesthesia(user, recordId)).resolves.toMatchObject({ record: entry, monitoring: [entry] });
  tx([visit], [entry]);
  await expect(controller.putAnesthesia(user, recordId, { asa_status: 2 })).resolves.toEqual(entry);
  tx([visit], [{ updated_at: new Date(updated) }], [entry]);
  await expect(controller.putAnesthesia(user, recordId, { expected_updated_at: updated })).resolves.toEqual(entry);
  tx([visit], [{ updated_at: new Date(0) }]);
  await expect(controller.putAnesthesia(user, recordId, { expected_updated_at: updated })).rejects.toThrow(/changed/);
  expect(() => controller.addMonitoring(user, recordId, {})).toThrow();
  expect(() => controller.addMonitoring(user, recordId, { heart_rate: 80.5 })).toThrow();
  tx([visit], [], [entry]);
  await expect(controller.addMonitoring(user, recordId, { heart_rate: 80 })).resolves.toEqual(entry);
});

test('deleting a tooth reverses its linked charge; monitoring deletions have no billing effect', async () => {
  vi.mocked(reverseChargeStock).mockClear();
  tx([visit], [entry], [{ id: recordId }]);
  await expect(controller.deleteTooth(user, recordId, relatedId)).resolves.toEqual(entry);
  expect(reverseChargeStock).toHaveBeenCalledWith(expect.anything(), recordId, user.id, 'Dental tooth entry deleted');
  tx([visit], [entry]);
  await expect(controller.deleteMonitoring(user, recordId, relatedId)).resolves.toEqual(entry);
  expect(reverseChargeStock).toHaveBeenCalledTimes(1);
  tx([visit], []);
  await expect(controller.deleteMonitoring(user, recordId, relatedId)).rejects.toThrow(/Chart entry/);
});
