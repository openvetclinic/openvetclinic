import { afterEach, expect, test, vi } from 'vitest';
import { applyAlertRules, recordAlert } from '../../../server/clinical-alerts.js';
import { certificatePdf } from '../../../server/pdf.js';
import { PrescriptionsController, issuePrescription, prescription } from '../../../server/prescriptions.js';
import { mockClient, mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/clinical-alerts.js'), async original => ({
  ...await original(), applyAlertRules: vi.fn(async (_db, alerts) => alerts), recordAlert: vi.fn(),
}));
vi.mock(import('../../../server/pdf.js'), async original => ({ ...await original(), certificatePdf: vi.fn(() => Buffer.from('%PDF-fixture')) }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
const controller = new PrescriptionsController();
const user = staff({ permissions: ['clinical.write'] });
const dog = { species: 'dog', name: 'Milo', deceased: false };
const cat = { ...dog, species: 'cat' };
const rx = { drug: 'Rimadyl', ingredients: 'carprofen', route: 'By mouth', frequency: 'Every 24 hours', strength: '22',
  strength_unit: 'mg/tablet', dose: '2', dose_unit: 'tablets', weight_kg: '10', duration_days: 1, quantity: '2',
  quantity_unit: 'tablets', refills: 0 };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}

test('preview converts mass and matching concentrations; incomplete data does not invent a dose rate', async () => {
  for (const [change, rate, code] of [
    [{}, 4.4, 'nsaid_review'],
    [{ dose: '44000', dose_unit: 'micrograms' }, 4.4, 'nsaid_review'],
    [{ dose: '4', dose_unit: 'mL', strength: '1.1', strength_unit: '%' }, 4.4, 'nsaid_review'],
    [{ dose_unit: 'drops' }, null, 'dose_range_unverified'],
    [{ weight_kg: undefined }, null, 'dose_range_unverified'],
  ] as const) {
    tx([dog]);
    const result = await controller.preview(user, recordId, { ...rx, ...change });
    expect(result.rate_mg_kg).toBe(rate);
    expect(result.alerts.map(alert => alert.code)).toContain(code);
  }
  tx([dog]);
  await expect(controller.preview(user, recordId, { ...rx, drug: 'Baytril', ingredients: 'enrofloxacin' }))
    .resolves.toMatchObject({ range: { min: 5, max: 20 } });
  tx();
  await expect(controller.list(user, recordId)).rejects.toThrow(/Patient/);
  expect(() => controller.preview(user, recordId, { ...rx, dose: '0' })).toThrow();
});

test('calculation keeps decimal precision and records fixable warnings for clinical writers', async () => {
  const calculate = { ...rx, weight_kg: '10.123456', rate_mg_kg: '4.4' };
  tx([dog]);
  await expect(controller.calculate(user, recordId, calculate)).resolves.toMatchObject({ dose_mg: '44.5432064', blocks: [] });
  tx([dog]);
  const low = await controller.calculate(user, recordId, { ...calculate, rate_mg_kg: '3' });
  expect(low.alerts).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'dose_below_minimum', fix: expect.any(Object) })]));
  expect(recordAlert).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'dose_below_minimum' }),
    expect.objectContaining({ source: 'prescription' }), 'shown', undefined, true);
  tx([dog]);
  const high = await controller.calculate(staff(), recordId, { ...calculate, rate_mg_kg: '6' });
  expect(high.dose_mg).toBeNull();
  expect(high.alerts).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'dose_above_maximum' })]));
});

test('patient and allergy checks return the established hard stops and feline warnings', async () => {
  for (const [patient, drug, route] of [
    [cat, 'permethrin', 'On the skin'], [cat, 'acetaminophen', 'By mouth'], [cat, 'carprofen', 'By mouth'],
    [dog, 'xylitol', 'By mouth'], [dog, 'ibuprofen', 'By mouth'],
  ] as const) {
    tx([patient]);
    const result = await controller.preview(user, recordId, { ...rx, drug, ingredients: drug, route });
    expect(result.alerts.map(alert => alert.code)).toContain('species_contraindication');
  }
  tx([{ ...dog, deceased: true }], [{ title: 'NSAIDs', detail: '' }]);
  const blocked = await controller.preview(user, recordId, rx);
  expect(blocked.alerts.map(alert => alert.code)).toEqual(expect.arrayContaining(['deceased_patient', 'allergy']));
  const baytril = { ...rx, drug: 'Baytril', ingredients: 'enrofloxacin', dose_unit: 'mg', dose: '50' };
  tx([cat]);
  await expect(controller.preview(user, recordId, baytril)).resolves.toMatchObject({ range: { min: 5, max: 5 }, blocks: [] });
  tx([cat]);
  const high = await controller.preview(user, recordId, { ...baytril, frequency: 'Every 12 hours' });
  expect(high.alerts.map(alert => alert.code)).toEqual(expect.arrayContaining(['feline_retinal_risk', 'feline_enrofloxacin_max']));
  tx([cat]);
  const missing = await controller.preview(user, recordId, { ...baytril, weight_kg: undefined });
  expect(missing.alerts.map(alert => alert.code)).toContain('feline_enrofloxacin_unverified');
});

test('issuing records alerts, requires warning review, and rejects Schedule II refills', async () => {
  tx([dog]);
  await expect(controller.issue(user, recordId, rx)).rejects.toThrow(/override reason/);
  tx([cat]);
  await expect(controller.issue(user, recordId, rx)).rejects.toThrow(/carprofen only for dogs/);
  tx([dog], [], [{ id: relatedId }]);
  await expect(controller.issue(user, recordId, { ...rx, review_warnings: true })).resolves.toEqual({ id: relatedId });
  expect(recordAlert).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'nsaid_review' }),
    expect.objectContaining({ source: 'prescription' }), 'overridden', 'Legacy warning review acknowledged.');
  const reviewed = { ...rx, refills: 1, override_reason: 'Chart reviewed' };
  tx([dog]);
  await expect(controller.issue(user, recordId, { ...reviewed, schedule: 'II' })).rejects.toThrow(/cannot authorize refills/);
  tx([dog], [], [{ id: relatedId }]);
  await expect(controller.issue(user, recordId, reviewed)).rejects.toThrow(/cannot authorize refills/);
  const db = mockClient({ auditRows: true });
  db.rows([dog]); db.rows([]); db.rows([]); db.rows([{ id: relatedId }]);
  await expect(issuePrescription(db.db, user, recordId, prescription.parse(reviewed), relatedId)).resolves.toEqual({ row: { id: relatedId } });
  expect(recordAlert).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ source: 'visit_action' }), 'overridden', 'Chart reviewed');
  expect(applyAlertRules).toHaveBeenCalled();
});

test('prescription list and PDF labels include the recorded medication and quantities', async () => {
  tx([dog], [rx]);
  await expect(controller.list(user, recordId)).resolves.toEqual([rx]);
  tx([dog]);
  await expect(controller.list(user, recordId)).resolves.toEqual([]);
  for (const [duration_days, refills] of [[1, 1], [2, 0]]) {
    tx([{ ...rx, id: relatedId, clinic: 'Clinic', patient: dog.name, client: 'Alex', prescribed_on: '2026-05-04',
      prescriber_name: user.name, duration_days, refills }]);
    const label = await controller.label(user, recordId, relatedId);
    expect(label.getHeaders().type).toBe('application/pdf');
    expect(certificatePdf).toHaveBeenLastCalledWith('Prescription label', expect.arrayContaining([
      'Patient: Milo', duration_days === 1 ? 'Duration: 1 day' : 'Duration: 2 days', refills === 1 ? '1 refill' : '0 refills',
    ]));
  }
  tx();
  await expect(controller.label(user, recordId, relatedId)).rejects.toThrow(/Prescription/);
});
