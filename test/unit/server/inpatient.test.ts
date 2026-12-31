import { afterEach, expect, test, vi } from 'vitest';
import { auditPermissionDenied } from '../../../server/auth.js';
import { chargeInpatientTreatment, validateInpatientTreatmentPrice } from '../../../server/billing.js';
import { InpatientController } from '../../../server/inpatient.js';
import { publishBoardChange } from '../../../server/scheduling.js';
import { mockPool, mockRequest, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/auth.js'), async original => ({ ...await original(), auditPermissionDenied: vi.fn() }));
vi.mock(import('../../../server/billing.js'), async original => ({ ...await original(), chargeInpatientTreatment: vi.fn(), validateInpatientTreatmentPrice: vi.fn() }));
vi.mock(import('../../../server/payments.js'), async original => ({ ...await original(), clientAccountSettings: vi.fn() }));
vi.mock(import('../../../server/scheduling.js'), async original => ({ ...await original(), publishBoardChange: vi.fn() }));

const c = new InpatientController(), user = staff(), req = mockRequest();
const admission = { id: recordId, status: 'admitted', appointment_id: relatedId, kennel_id: relatedId, kennel_block_id: relatedId };
const treatment = { category: 'medication', catalog_item_id: relatedId, quantity: 2, charge_id: null };
const appt = { client_id: relatedId, today: '2026-05-04', transferred_estimate_version: 2, species: 'dog' };
const kennel = { code: 'K1', species_allowed: 'dog' };
const vet = { id: user.id, role: 'veterinarian' };
const admitInput = { patient_id: recordId, appointment_id: relatedId, kennel_id: relatedId, ward: 'Recovery', reason: 'Observation',
  attending_vet_id: user.id, expected_discharge_on: '2026-05-05' };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('inpatient views return admission options, linkable estimates and flowsheet rows', async () => {
  const db = tx();
  db.direct.rows([admission]); db.direct.rows([admission]); db.direct.rows([]); db.direct.rows([]);
  db.direct.rows([appt]); db.direct.rows([{ version: 3 }]); db.direct.rows([{ id: relatedId }]);
  await expect(c.list(undefined)).resolves.toEqual([admission]);
  await expect(c.wall()).resolves.toEqual([admission]);
  await expect(c.options(undefined)).resolves.toEqual({ appointments: [], kennels: [] });
  await expect(c.links(staff({ permissions: ['billing.read'] }), relatedId)).resolves.toEqual({ estimates: [{ version: 3 }], deposits: [{ id: relatedId }] });
  db.direct.rows([appt]); db.direct.rows([]);
  await expect(c.links(user, relatedId)).resolves.toEqual({ estimates: [], deposits: [] });
  db.direct.rows([admission]); db.direct.rows([]); db.direct.rows([]);
  await expect(c.flowsheet(recordId, '2026-05-04')).resolves.toEqual({ admission, orders: [], entries: [] });
  tx(); await expect(c.flowsheet(recordId, '2026-05-04')).rejects.toThrow(/Admission/);
});

test('admission validates dates, ownership, staff, estimates and kennel availability', async () => {
  const admit = (extra = {}, actor = user) => c.admit(actor, req, { ...admitInput, ...extra });
  const deposit = { amount_minor: 2000, method: 'cash' };
  await expect(admit({ deposit_id: relatedId, deposit })).rejects.toThrow(/not both/);
  await expect(admit({ deposit })).rejects.toThrow(/billing write/);
  expect(auditPermissionDenied).toHaveBeenCalled();
  tx([appt]); await expect(admit({ expected_discharge_on: '2026-05-03' })).rejects.toThrow(/before today/);
  tx([appt], [kennel], [{ client_id: recordId }]); await expect(admit()).rejects.toThrow(/former owner/);
  tx([appt], [kennel], [appt], []); await expect(admit()).rejects.toThrow(/active veterinarian/);
  tx([appt], [kennel], [appt], [vet]); await expect(admit({ assigned_tech_id: relatedId })).rejects.toThrow(/active technician/);
  tx([appt], [kennel], [appt], [vet]); await expect(admit({ estimate_version: 2 })).rejects.toThrow(/current owner/);
  tx([appt], [kennel], [appt], [vet], [{ id: relatedId }]); await expect(admit()).rejects.toThrow(/conflicting boarding reservation/);
  const booked = tx([appt], [kennel], [appt], [vet]); booked.reject({ code: '23P01' });
  await expect(admit()).rejects.toThrow(/already admitted/);
  const db = tx([appt], [kennel], [appt], [vet, { id: relatedId, role: 'technician' }], [{ version: 3 }],
    [], [{ id: relatedId }], [{ id: relatedId }], [admission], [admission]);
  await expect(admit({ assigned_tech_id: relatedId, estimate_version: 3, deposit }, staff({ permissions: ['billing.write'] }))).resolves.toEqual(admission);
  expect(publishBoardChange).toHaveBeenCalledWith(db.db);
  tx([appt], [kennel], [appt], [vet], [{ id: relatedId }], [], [{ id: relatedId }], [admission], [admission]);
  await expect(admit({ deposit_id: relatedId })).resolves.toEqual(admission);
});

test('discharge frees the kennel and closed admissions disallow treatment changes', async () => {
  const discharged = { ...admission, status: 'discharged' };
  const db = tx([admission], [], [], [], [discharged]);
  await expect(c.discharge(user, recordId, {})).resolves.toEqual(discharged);
  expect(db.query.mock.calls.some(([sql]) => sql.includes('DELETE FROM boarding.kennel_block'))).toBe(true);
  tx([{ ...admission, kennel_block_id: null }], [], [], [discharged]);
  await expect(c.discharge(user, recordId, { discharge_notes: 'Stable' })).resolves.toEqual(discharged);
  tx([discharged]); await expect(c.stopOrder(user, recordId, relatedId)).rejects.toThrow(/already been discharged/);
  tx([admission], [{ id: relatedId }]); await expect(c.stopOrder(user, recordId, relatedId)).resolves.toEqual({ id: relatedId });
  const order = { category: 'medication', title: 'Dose', scheduled_hours: [9] };
  await expect(c.order(user, recordId, { ...order, scheduled_hours: [9, 9] })).rejects.toThrow(/distinct treatment hours/);
  tx([admission], [{ id: relatedId }]); await expect(c.order(user, recordId, order)).resolves.toEqual({ id: relatedId });
  const catalog = tx([admission], [{ id: relatedId }], [{ id: relatedId }]);
  await expect(c.order(user, recordId, { ...order, catalog_item_id: relatedId })).resolves.toEqual({ id: relatedId });
  expect(validateInpatientTreatmentPrice).toHaveBeenCalledWith(catalog.db, admission.appointment_id, relatedId);
});

test('treatment entries reject invalid slots and enforce charge permissions and status', async () => {
  const input = { order_id: relatedId, scheduled_for: '2026-05-04T09:00:00Z', status: 'done' };
  const entry = (extra = {}, actor = user) => c.entry(actor, req, recordId, { ...input, ...extra });
  tx([admission]); await expect(entry()).rejects.toThrow(/scheduled treatment hour/);
  tx([admission], [treatment]); await expect(entry({ vitals: { heart_rate: 90 } })).rejects.toThrow(/Vitals belong/);
  tx([admission], [treatment]); await expect(entry()).rejects.toThrow(/permission to record charges/);
  expect(auditPermissionDenied).toHaveBeenCalledWith(user, 'charges.write', req.method, req.path);
  tx([admission], [{ ...treatment, charge_id: relatedId }], [{ id: recordId, charge_id: relatedId }]);
  await expect(entry({ status: 'skipped' })).rejects.toThrow(/charged treatment/);
  tx([admission], [{ ...treatment, category: 'vitals', catalog_item_id: null }], [{ id: recordId, charge_id: null }]);
  await expect(entry({ vitals: { heart_rate: 90 } })).resolves.toMatchObject({ charge: null });
  vi.mocked(chargeInpatientTreatment).mockResolvedValue({ id: relatedId } as Awaited<ReturnType<typeof chargeInpatientTreatment>>);
  const billed = tx([admission], [treatment], [{ id: recordId, charge_id: null }]);
  const actor = staff({ permissions: ['charges.write'] });
  await expect(entry({}, actor)).resolves.toEqual({ id: recordId, charge_id: relatedId, charge: { id: relatedId } });
  expect(chargeInpatientTreatment).toHaveBeenCalledWith(billed.db, admission.appointment_id, relatedId, 2, recordId, user.id);
});
