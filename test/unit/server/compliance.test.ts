import { afterEach, expect, test, vi } from 'vitest';
import { ComplianceController } from '../../../server/compliance.js';
import { anonymizeSubject, buildSubjectExport, retentionExceptions } from '../../../server/compliance-subject.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/compliance-subject.js'), async original => ({
  ...await original(), anonymizeSubject: vi.fn(), buildSubjectExport: vi.fn(), retentionExceptions: vi.fn(),
}));
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });
const controller = new ComplianceController();
const user = staff({ permissions: ['compliance.read', 'compliance.manage'] });
const row = { id: recordId };
const client = { id: relatedId };
const deletion = { ...row, client_id: relatedId, request_type: 'deletion', status: 'submitted', regulation: 'gdpr' };
const hold = { ...row, case_reference: 'CASE-1', reason: 'Retain records' };
const policy = { jurisdiction: 'Example', medical_record_retention_years: 7 };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const result of rows) db.rows(result);
  return db;
}

test('overview limits subject details to compliance managers and policy updates validate bounds', async () => {
  let db = mockPool();
  db.direct.rows([policy]);
  await expect(controller.overview(staff())).resolves.toMatchObject({ retention_policy: policy, subjects: [] });
  expect(db.direct.query).toHaveBeenCalledTimes(6);
  db = mockPool();
  for (const result of [[policy], [], [], [], [], [client], [{ invoices: 1 }]]) db.direct.rows(result);
  await expect(controller.overview(user)).resolves.toMatchObject({ subjects: [client], retention_summary: { invoices: 1 } });
  db = mockPool();
  await expect(controller.overview(user)).rejects.toThrow(/Retention policy/);
  tx([], [policy]);
  await expect(controller.updatePolicy(user, policy)).resolves.toEqual(policy);
  expect(() => controller.updatePolicy(user, { billing_retention_years: 1 })).toThrow();
});

test('checklists and incidents can be created and reviewed without overwriting omitted values', async () => {
  const checklist = { ...row, category: 'consent', title: 'Consent policy', description: 'Review consent' };
  const incident = { ...row, title: 'Missing record', summary: 'Reported', category: 'privacy', severity: 'low' };
  tx([checklist]);
  await expect(controller.addChecklist(user, checklist)).resolves.toEqual(checklist);
  tx([{ ...checklist, status: 'complete' }]);
  await expect(controller.reviewChecklist(user, recordId, { status: 'complete' })).resolves.toMatchObject({ status: 'complete' });
  tx();
  await expect(controller.reviewChecklist(user, recordId, {})).rejects.toThrow(/Checklist item/);
  tx([incident]);
  await expect(controller.createIncident(user, incident)).resolves.toEqual(incident);
  for (const [input, provided] of [[{}, false], [{ regulatory_notified_at: null }, true]] as const) {
    const db = tx([incident]);
    await expect(controller.reviewIncident(user, recordId, input)).resolves.toEqual(incident);
    expect(db.query.mock.calls[1]?.[1]?.[13]).toBe(provided);
  }
  tx();
  await expect(controller.reviewIncident(user, recordId, {})).rejects.toThrow(/Incident/);
});

test('legal holds validate a clinic, client or patient scope and can be released once', async () => {
  for (const [input, matches] of [
    [{ scope_type: 'clinic' }, []], [{ scope_type: 'client', client_id: relatedId }, [[client]]],
    [{ scope_type: 'patient', patient_id: relatedId }, [[client]]],
  ] as const) {
    tx([], ...matches.map(rows => [...rows]), [hold]);
    await expect(controller.placeHold(user, { ...hold, ...input })).resolves.toEqual(hold);
  }
  tx([], []);
  await expect(controller.placeHold(user, { ...hold, scope_type: 'patient', patient_id: relatedId })).rejects.toThrow(/Patient/);
  tx([], [{ status: 'active' }], [{ ...hold, status: 'released' }]);
  await expect(controller.releaseHold(user, recordId, { release_reason: 'Resolved' })).resolves.toMatchObject({ status: 'released' });
  tx([], [{ status: 'released' }]);
  await expect(controller.releaseHold(user, recordId, { release_reason: 'Resolved' })).rejects.toThrow(/already released/);
});

test('privacy exports are scoped to eligible requests and mark successful requests as fulfilled', async () => {
  const request = { ...deletion, request_type: 'export' };
  tx([client], [request]);
  await expect(controller.createRequest(user, request)).resolves.toEqual(request);
  tx();
  await expect(controller.createRequest(user, request)).rejects.toThrow(/Client/);
  const exported = { client } as unknown as Awaited<ReturnType<typeof buildSubjectExport>>;
  vi.mocked(buildSubjectExport).mockResolvedValue(exported);
  const at = '2026-05-04T10:00:00Z';
  tx([], [request], [{ export_generated_at: at }]);
  await expect(controller.exportRequest(user, recordId)).resolves.toMatchObject({ request_id: recordId, generated_at: at, client });
  for (const rejected of [deletion, { ...request, status: 'denied' }]) {
    tx([], [rejected]);
    await expect(controller.exportRequest(user, recordId)).rejects.toThrow(/Only export requests/);
  }
});

test('deletion detects changed subjects, persists hold denials and reports retained exceptions', async () => {
  for (const [ownerRows, request, message] of [
    [[], deletion, /client record changed/], [[client], { ...deletion, client_id: recordId }, /client record changed/],
    [[client], { ...deletion, request_type: 'export' }, /Only open deletion/],
    [[client], { ...deletion, status: 'fulfilled' }, /Only open deletion/],
  ] as const) {
    tx([], [deletion], [...ownerRows], [request]);
    await expect(controller.executeDeletion(user, recordId)).rejects.toThrow(message);
  }
  const blocked = tx([], [deletion], [client], [deletion], [hold]);
  await expect(controller.executeDeletion(user, recordId)).rejects.toThrow(/CASE-1/);
  expect(blocked.query.mock.lastCall?.[0]).toBe('COMMIT');
  expect(anonymizeSubject).not.toHaveBeenCalled();
  for (const status of ['partially_fulfilled', 'fulfilled']) {
    const exceptions = status === 'fulfilled' ? [] : [{ kind: 'invoice', count: 1 }] as unknown as Awaited<ReturnType<typeof retentionExceptions>>;
    vi.mocked(retentionExceptions).mockResolvedValue(exceptions);
    const db = tx([], [deletion], [client], [deletion], [], [{ ...deletion, status }]);
    await expect(controller.executeDeletion(user, recordId)).resolves.toMatchObject({ status });
    expect(anonymizeSubject).toHaveBeenLastCalledWith(db.db, relatedId);
    expect(db.query.mock.calls.find(([sql]) => sql.includes('retained_exceptions=$5'))?.[1]?.slice(3, 5))
      .toEqual([status, JSON.stringify(exceptions)]);
  }
});
