import { ConflictException } from '@nestjs/common';
import { afterEach, expect, test, vi } from 'vitest';
import { insertCharge, pricing } from '../../../server/billing.js';
import { scope } from '../../../server/db.js';
import { lockStock, lots } from '../../../server/inventory.js';
import { issuePrescription } from '../../../server/prescriptions.js';
import { recordVaccination } from '../../../server/vaccines.js';
import { VisitActionsController } from '../../../server/visit-actions.js';
import { mockPool, recordId, relatedId, staff, staffId } from './mocks.js';

vi.mock(import('../../../server/billing.js'), async actual => ({ ...await actual(), insertCharge: vi.fn(), pricing: vi.fn() }));
vi.mock(import('../../../server/inventory.js'), async actual => ({ ...await actual(), lockStock: vi.fn(), lots: vi.fn() }));
vi.mock(import('../../../server/prescriptions.js'), async actual => ({ ...await actual(), issuePrescription: vi.fn() }));
vi.mock(import('../../../server/vaccines.js'), async actual => ({ ...await actual(), recordVaccination: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });
const controller = new VisitActionsController();
const user = staff({ permissions: ['clinical.sign', 'charges.write'] });
const visit = { id: relatedId, patient_id: relatedId, status: 'checked_in', today: '2026-01-01', visit_date: '2025-12-31', provider_id: staffId };
const treatment = { kind: 'treatment', catalog_item_id: relatedId };
const vaccine = { kind: 'vaccine', vaccination: { vaccine_name: 'Vaccine' } };
const rx = { kind: 'prescription', prescription: { drug: 'Test medication', ingredients: 'Test ingredient',
  route: 'By mouth', frequency: 'Once', strength: '1', strength_unit: 'mg/tablet', dose: '1', dose_unit: 'tablets',
  duration_days: 1, quantity: '1', quantity_unit: 'tablets', refills: 0 } };
const row = { id: recordId };
const price = { description: 'Exam' } as Awaited<ReturnType<typeof pricing>>;

type Db = ReturnType<typeof mockPool>;
function arrange(db: Db, overrides: Record<string, unknown> = {}) {
  db.query.mockImplementation(async sql => {
    let rows: Record<string, unknown>[] = [];
    if (sql.includes('FROM clinical.visit v')) rows = [visit];
    if (sql.includes('INSERT INTO audit.event') || sql.includes('INSERT INTO clinical.visit_action') ||
      sql.includes('INSERT INTO clinical.note_addendum')) rows = [row];
    for (const [segment, value] of Object.entries(overrides)) {
      if (sql.includes(segment)) rows = value as Record<string, unknown>[];
    }
    return { rows, rowCount: rows.length };
  });
}

test('clinical actions list only available lots for tracked catalog items', async () => {
  const db = mockPool();
  const catalog = [{ id: relatedId, track_stock: true }, { id: staffId, track_stock: false }];
  arrange(db, { 'FROM clinical.visit_action': [row], 'FROM billing.catalog_item i': catalog });
  const good = { id: recordId, item_id: relatedId, lot_number: 'L1', expires_on: null, on_hand: 2 };
  vi.mocked(lots).mockResolvedValue([good, { ...good, expires_on: '2026-01-02' }, { ...good, on_hand: 0 },
    { ...good, expires_on: '2025-12-01' }, { ...good, item_id: staffId }]);
  await expect(controller.list(recordId)).resolves.toEqual({ actions: [row], catalog, lots: [good, { ...good, expires_on: '2026-01-02' }] });
  arrange(db);
  vi.mocked(lots).mockResolvedValue([]);
  await expect(controller.list(recordId)).resolves.toEqual({ actions: [], catalog: [], lots: [] });
});

test('recording treatments reuses unclaimed estimate charges or completes a new scoped charge', async () => {
  const db = mockPool();
  vi.mocked(pricing).mockResolvedValue(price);
  vi.mocked(insertCharge).mockResolvedValue({ id: recordId, price } as Awaited<ReturnType<typeof insertCharge>>);
  for (const reuse of [true, false]) {
    arrange(db, { 'SELECT id,price': reuse ? [{ id: recordId, price }] : [],
      'SELECT signed_at,objective,plan': [{ signed_at: null, plan: 'Existing plan' }] });
    await expect(controller.record(user, relatedId, { ...treatment, quantity: 2 })).resolves.toEqual(row);
  }
  expect(lockStock).toHaveBeenCalledTimes(2);
  expect(insertCharge).toHaveBeenCalledOnce();
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE billing.charge'), [...scope, recordId, expect.stringMatching(/^visit_action:/)]);
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('author_id,plan'), [...scope, visit.id, staffId, 'Existing plan\nTreatment: Exam × 2.']);
  expect(db.query.mock.calls.filter(([, params]) => params?.includes('charge.completed'))).toHaveLength(1);
});

test('vaccination and prescription actions write to objective, plan or a signed addendum', async () => {
  const db = mockPool();
  arrange(db);
  vi.mocked(recordVaccination).mockResolvedValueOnce({ id: recordId, lot_number: '', due_on: null } as Awaited<ReturnType<typeof recordVaccination>>)
    .mockResolvedValueOnce({ id: recordId, lot_number: 'L1', due_on: '2027-01-01' } as Awaited<ReturnType<typeof recordVaccination>>);
  await expect(controller.record(user, relatedId, vaccine)).resolves.toEqual(row);
  expect(recordVaccination).toHaveBeenCalledWith(db.db, user, visit.patient_id, expect.objectContaining({ administered_on: visit.visit_date, rabies_tag: '' }));
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('author_id,objective'), [...scope, visit.id, staffId, 'Vaccination: Vaccine.']);
  arrange(db, { 'SELECT signed_at,objective,plan': [{ signed_at: '2026-01-01' }] });
  await expect(controller.record(user, relatedId, { ...vaccine, vaccination: { ...vaccine.vaccination,
    administered_on: '2026-01-01', tag_number: 'T1', route: 'clinic route' } })).resolves.toEqual(row);
  expect(recordVaccination).toHaveBeenLastCalledWith(db.db, user, visit.patient_id, expect.objectContaining({ administered_on: '2026-01-01', rabies_tag: 'T1' }));
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO clinical.note_addendum'),
    [...scope, visit.id, staffId, user.name, 'Vaccination: Vaccine (lot L1, clinic route, due 2027-01-01).']);
  arrange(db);
  vi.mocked(issuePrescription).mockResolvedValueOnce({ row } as Awaited<ReturnType<typeof issuePrescription>>);
  await expect(controller.record(user, relatedId, rx)).resolves.toEqual(row);
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('author_id,plan'),
    [...scope, visit.id, staffId, 'Prescription: Test medication, 1 tablets, by mouth, once for 1 day(s).']);
});

test('clinical actions reject forbidden operations and preserve committed prescription errors', async () => {
  const db = mockPool();
  await expect(controller.record(staff(), relatedId, treatment)).rejects.toMatchObject({ status: 403 });
  await expect(controller.record(staff(), relatedId, rx)).rejects.toMatchObject({ status: 403 });
  expect(db.connect).not.toHaveBeenCalled();
  arrange(db, { 'FROM clinical.visit v': [{ ...visit, status: 'checked_out' }] });
  await expect(controller.record(user, relatedId, vaccine)).rejects.toThrow('appointment is closed');
  arrange(db, { 'SELECT signed_at,objective,plan': [{ signed_at: '2026-01-01' }] });
  await expect(controller.record(staff(), relatedId, vaccine)).rejects.toThrow('Signing permission is required');
  arrange(db, { 'SELECT signed_at,objective,plan': [{ objective: 'x'.repeat(12000) }] });
  vi.mocked(recordVaccination).mockResolvedValueOnce(row as Awaited<ReturnType<typeof recordVaccination>>);
  await expect(controller.record(user, relatedId, vaccine)).rejects.toThrow('SOAP section is full');
  arrange(db);
  const error = new ConflictException('Reviewed medication warning');
  vi.mocked(issuePrescription).mockResolvedValueOnce({ error });
  await expect(controller.record(user, relatedId, rx)).rejects.toBe(error);
  expect(db.query.mock.lastCall?.[0]).toBe('COMMIT');
});
