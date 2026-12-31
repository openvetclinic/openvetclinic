import { afterEach, expect, test, vi } from 'vitest';
import { ControlledDrugsController } from '../../../server/controlled-drugs.js';
import { scope } from '../../../server/db.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

const controller = new ControlledDrugsController();
const actor = staff();
const clinician = staff({ permissions: ['clinical.read', 'clinical.sign'] });
const bottle = { id: recordId, bottle_code: 'a-1', drug: 'Fixture Drug', strength: '10', strength_unit: 'mg/mL', schedule: 'II', lot: 'lot',
  unit: 'mL', opening_quantity: '10', received_on: '2026-05-04', supplier_name: 'Supplier', supplier_address: 'Main St',
  supplier_registration: 'S1', receipt_reference: 'R1', registrant_name: 'Clinic', registrant_address: 'Third St', registrant_number: 'N1' };
const rx = { id: relatedId, quantity: '5', quantity_unit: 'mL', refills: 0, patient_id: relatedId, patient: 'Pip', client: 'Owner' };
const dispense = { kind: 'dispense', amount: '1', prescription_id: relatedId, client_address: 'Second St', reference: 'RX test' };
afterEach(() => vi.restoreAllMocks());

test('bottles list, register with normalized identifiers and expose scoped history and prescriptions', async () => {
  const db = mockPool({ auditRows: true });
  await expect(controller.list()).resolves.toEqual([]);
  db.rows([]); db.rows([{ id: recordId }]);
  await expect(controller.register(actor, bottle)).resolves.toEqual({ id: recordId });
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO clinical.controlled_bottle'))?.[1]?.slice(0, 3)).toEqual([...scope, 'A-1']);
  await expect(controller.register(actor, bottle)).rejects.toThrow(/unique bottle/);
  db.rows([]); db.rows([bottle]);
  await expect(controller.history(actor, recordId)).resolves.toEqual([]);
  db.rows([]); db.rows([rx]);
  await expect(controller.eligiblePrescriptions(recordId)).resolves.toEqual([rx]);
});

test('dispenses require clinical permission and respect unit, refill, quantity and inventory checks', async () => {
  const db = mockPool({ auditRows: true });
  await expect(async () => controller.request(actor, recordId, dispense)).rejects.toThrow(/permission/);
  for (const [prescription, allowance, available, error] of [
    [{ ...rx, quantity_unit: 'tablets' }, true, '5', /inventory unit/],
    [{ ...rx, refills: 1 }, true, '5', /cannot authorize refills/],
    [rx, false, '5', /authorized refills/], [rx, true, '0', /available bottle balance/], [rx, true, '5', /pending entry/],
  ] as const) {
    db.rows([]); db.rows([bottle]); db.rows([prescription]);
    if (prescription.refills === 0 && prescription.quantity_unit === 'mL') {
      db.rows([{ allowed: allowance }]);
      if (allowance) db.rows([{ balance_after: available }]);
    }
    await expect(controller.request(clinician, recordId, dispense)).rejects.toThrow(error);
  }
  db.rows([]); db.rows([bottle]); db.rows([rx]); db.rows([{ allowed: true }]); db.rows([{ balance_after: '5' }]); db.rows([{ id: relatedId }]);
  await expect(controller.request(clinician, recordId, dispense)).resolves.toEqual({ id: relatedId });
  expect(db.query.mock.calls.at(-3)?.[1]?.slice(3, 11)).toEqual(['dispense', '1', '5', relatedId, relatedId, 'Pip', 'Owner', dispense.client_address]);
  db.rows([]); db.rows([bottle]); db.rows([]); db.rows([{ id: relatedId }]);
  await expect(controller.request(actor, recordId, { kind: 'count', amount: '12', reference: 'Recount' })).resolves.toEqual({ id: relatedId });
  expect(db.query.mock.calls.at(-3)?.[1]?.slice(3, 11)).toEqual(['count', '12', '10', null, null, null, null, null]);
});

test('attestation separates recorder and witness and audits witnessed discrepancies', async () => {
  const db = mockPool({ auditRows: true });
  const entry = { actor_id: actor.id, kind: 'count', discrepancy: true };
  for (const [row, action, error] of [
    [{ ...entry, witnessed_at: '2026-01-01' }, 'cancel', /no longer pending/],
    [{ ...entry, cancelled_at: '2026-01-01' }, 'witness', /no longer pending/],
    [entry, 'witness', /different staff/],
    [{ ...entry, actor_id: relatedId }, 'cancel', /signing permission/],
  ] as const) {
    db.rows([]); db.rows([bottle]); db.rows([row]);
    await expect(controller.attest(actor, recordId, relatedId, action)).rejects.toThrow(error);
  }
  db.rows([]); db.rows([bottle]); db.rows([{ ...entry, actor_id: relatedId }]);
  await expect(controller.attest(clinician, recordId, relatedId, 'witness')).resolves.toEqual({ id: relatedId });
  expect(db.query.mock.calls.flatMap(([, args]) => args ?? [])).toContain('controlled.discrepancy_detected');
  db.rows([]); db.rows([bottle]); db.rows([entry]);
  await expect(controller.attest(actor, recordId, relatedId, 'cancel')).resolves.toEqual({ id: relatedId });
});

test('ledger CSV includes the opening receipt and reports chronological witness states', async () => {
  const db = mockPool({ auditRows: true });
  const timestamp = new Date('2026-05-04T00:00:00Z');
  const entry = { created_at: timestamp, kind: 'count', amount: '1', balance_before: '10', balance_after: '9', discrepancy: true };
  db.rows([]); db.rows([bottle]); db.rows([entry, { ...entry, cancelled_at: timestamp }, { ...entry, witnessed_at: timestamp }]);
  const response = mockResponse();
  const attachment = vi.fn().mockReturnValue(response.res);
  Object.assign(response.res, { attachment });
  await controller.report(actor, recordId, response.res);
  const csv = String(response.send.mock.lastCall?.[0]);
  expect(attachment).toHaveBeenCalledWith('controlled-drug-bottle-report.csv');
  expect(csv.split('\r\n').slice(1, 5).map(line => line.match(/"(Received|Witnessed|Cancelled|Pending)"/)?.[1]))
    .toEqual(['Received', 'Witnessed', 'Cancelled', 'Pending']);
  expect(csv).toContain('"Yes"');
});
