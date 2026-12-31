import { afterEach, expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { InsuranceClaimsController, InsurancePoliciesController } from '../../../server/insurance.js';
import { clinicalPdf } from '../../../server/pdf.js';
import { clientAccountSettings } from '../../../server/payments.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/pdf.js'), async actual => ({ ...await actual(), clinicalPdf: vi.fn() }));
vi.mock(import('../../../server/payments.js'), async actual => ({ ...await actual(), clientAccountSettings: vi.fn() }));
const policies = new InsurancePoliciesController();
const claims = new InsuranceClaimsController();
const user = staff();
const policy = { id: relatedId, insurer: 'Example Insurer', policy_number: 'P-1', holder: 'Owner', version: 1 };
const bill = { id: recordId, client_id: relatedId, client: policy.holder, patient_id: relatedId, patient: 'Pip', species: 'Dog',
  visit_id: relatedId, visit_day: '2026-05-04', currency: 'USD', total_minor: '2500', invoice_number: 'INV-1', clinic: 'Clinic' };
const claim = { ...policy, status: 'draft', claim_reference: '', notes: '' };
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

test('policies are patient scoped, validate coverage dates and refresh only eligible draft snapshots on update', async () => {
  const db = mockPool({ auditRows: true });
  db.direct.rows([{ id: recordId }]);
  await expect(policies.list(recordId)).resolves.toEqual([]);
  await expect(async () => policies.create(user, recordId, { ...policy, starts_on: '2026-05-04', ends_on: '2026-05-03' })).rejects.toThrow(/Coverage end/);
  db.rows([]); db.rows([{ id: recordId }]); db.rows([]); db.rows([policy]);
  await expect(policies.create(user, recordId, policy)).resolves.toEqual(policy);
  db.rows([]); db.rows([{ id: recordId }]); db.rows([]); db.rows([{ ...policy, version: 2 }]);
  await expect(policies.update(user, recordId, relatedId, { ...policy, starts_on: '2026-04-01' })).resolves.toMatchObject({ version: 2 });
  expect(db.query.mock.calls.find(([sql]) => sql.includes('UPDATE billing.insurance_claim c'))?.[0]).toContain("c.status='draft'");
  db.rows([]); db.rows([{ id: recordId }]); db.rows([policy]);
  await expect(policies.update(user, recordId, relatedId, policy)).rejects.toThrow(/already recorded/);
  db.rows([]); db.rows([{ id: recordId }]);
  await expect(policies.update(user, recordId, relatedId, policy)).rejects.toThrow(/Policy changed/);
});

test('claims list coverage on the service date and reject voided and duplicate invoices', async () => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([{ ...bill, voided_at: null }]); db.rows([]); db.rows([policy]);
  await expect(claims.list(recordId)).resolves.toEqual({ patient_id: relatedId, voided: false, policies: [policy], claims: [] });
  expect(db.query.mock.calls[3][1]).toEqual([...scope, relatedId, bill.visit_day, null]);
  db.rows([]); db.rows([bill]); db.rows([{ id: recordId }]);
  await expect(claims.create(user, recordId, { policy_id: relatedId })).rejects.toThrow(/voided invoice/);
  for (const existing of [false, true]) {
    db.rows([]); db.rows([bill]); db.rows([]); db.rows([policy]); db.rows([]); db.rows(existing ? [] : [claim]);
    const result = claims.create(user, recordId, { policy_id: relatedId });
    if (existing) await expect(result).rejects.toThrow(/already exists/);
    else await expect(result).resolves.toEqual(claim);
    expect(clientAccountSettings).toHaveBeenLastCalledWith(db.db, relatedId, true);
  }
});

test('claim updates distinguish harmless edits and status changes and reject stale or invalid transitions', async () => {
  const db = mockPool({ auditRows: true });
  const submitted = { ...claim, status: 'submitted', version: 2 };
  for (const next of [claim, { ...claim, status: 'submitted' }]) {
    db.rows([]); db.rows([claim]); db.rows([next.status === 'draft' ? claim : submitted]);
    await expect(claims.update(user, recordId, relatedId, next)).resolves.toMatchObject({ status: next.status });
  }
  for (const [offset, status, error] of [[1, 'draft', /Claim changed/], [0, 'approved', /not allowed/]] as const) {
    db.rows([]); db.rows([claim]);
    await expect(async () => claims.update(user, recordId, relatedId, { ...claim, version: claim.version + offset, status })).rejects.toThrow(error);
  }
});

test.each([true, false])('claim PDF uses invoice snapshot and only signed clinical notes (signed: %s)', async signed => {
  const db = mockPool({ auditRows: true });
  const pdf = Buffer.from('test PDF');
  vi.mocked(clinicalPdf).mockResolvedValue(pdf);
  const response = mockResponse();
  const attachment = vi.fn().mockReturnValue(response.res);
  Object.assign(response.res, { attachment });
  db.rows([]); db.rows([]); db.rows([{ ...bill, voided_at: signed ? null : '2026-06-01' }]);
  db.rows([{ ...claim, holder: signed ? 'Policyholder' : '', claim_reference: signed ? 'CLAIM-1' : '' }]);
  db.rows([{ description: 'Exam', quantity: 1, amount_minor: '2500' }]);
  db.rows(signed ? [{ subjective: 'Doing well', exam: { general: 'normal' }, signer_name: 'Clinician', signed_at: '2026-05-04' }] : []);
  if (signed) db.rows([{ author_name: 'Clinician', signed_at: '2026-05-05', body: 'Follow-up' }]);
  await claims.form(user, recordId, relatedId, response.res);
  expect(attachment).toHaveBeenCalledWith('pet-insurance-claim.pdf');
  expect(response.send).toHaveBeenCalledWith(pdf);
  expect(clinicalPdf).toHaveBeenCalledWith('Pet insurance claim form', expect.arrayContaining([
    'Invoice total: 25.00 USD', signed ? 'Policyholder: Policyholder' : 'Invoice #INV-1 (VOIDED)',
    signed ? 'Subjective: Doing well' : 'No signed visit note is available.',
  ]));
});
