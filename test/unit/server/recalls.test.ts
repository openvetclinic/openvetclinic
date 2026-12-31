import { afterEach, expect, test, vi } from 'vitest';
import type { AuthedRequest } from '../../../server/auth.js';
import { scope, tenant } from '../../../server/db.js';
import { deceasedReason, exportPostcards, processRecalls } from '../../../server/recall-delivery.js';
import { activeRecallRule, createInvoiceRecalls, createRecall, getRecallPatient, RecallsController, RecallRulesController, suppressPatientRecalls } from '../../../server/recalls.js';
import { reminderProviders } from '../../../server/reminder-providers.js';
import { mockClient, mockPool, mockRequest, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/recall-delivery.js'), async actual => ({ ...await actual(), exportPostcards: vi.fn(), processRecalls: vi.fn() }));
vi.mock(import('../../../server/reminder-providers.js'), async actual => ({ ...await actual(), reminderProviders: vi.fn() }));
const controller = new RecallsController();
const rules = new RecallRulesController();
const user = staff();
const day = '2026-05-04';
const due = '2027-05-04';
const entry = { id: recordId };
const rule = { id: relatedId, name: 'Annual exam', due_on: due, catalog_item_id: relatedId, interval_months: 12, template: 'Please call the clinic.' };
const draft = { patientId: recordId, deceased: false, actor: user.id, title: rule.name, dueOn: due };
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

test('patient and rule helpers use the expected locks and suppress open recalls and queued deliveries only', async () => {
  const db = mockClient({ auditRows: true });
  await expect(activeRecallRule(db.db, null, day)).resolves.toBeUndefined();
  expect(db.query).not.toHaveBeenCalled();
  db.rows([{ deceased: true }]); db.rows([{ deceased: false }]); db.rows([rule]);
  await expect(getRecallPatient(db.db, recordId)).resolves.toEqual({ deceased: true });
  await expect(getRecallPatient(db.db, recordId, true)).resolves.toEqual({ deceased: false });
  expect(db.query.mock.calls[0][0]).not.toContain('FOR UPDATE');
  expect(db.query.mock.calls[1][0]).toContain('FOR UPDATE');
  await expect(activeRecallRule(db.db, relatedId, day)).resolves.toEqual(rule);
  await suppressPatientRecalls(db.db, recordId);
  expect(db.query.mock.calls.slice(-2).map(([, args]) => args)).toEqual(Array(2).fill([tenant, recordId, deceasedReason]));
});

test('vaccination recalls skip newer recorded care and supersede older matching recalls', async () => {
  const db = mockClient({ auditRows: true });
  const vaccination = { ...draft, vaccinationId: relatedId, administeredOn: day, vaccineName: 'Rabies', antigen: 'Rabies' };
  db.rows([{ ...entry, administered_on: '2026-05-05', due_on: due }]);
  await expect(createRecall(db.db, vaccination)).resolves.toBeUndefined();
  db.rows([{ ...entry, administered_on: null, due_on: '2028-05-04' }]);
  await expect(createRecall(db.db, vaccination)).resolves.toBeUndefined();
  db.rows([{ ...entry, administered_on: '2026-05-03', due_on: due }]); db.rows([entry]); db.rows([{ id: relatedId }]);
  await expect(createRecall(db.db, vaccination)).resolves.toEqual({ id: relatedId });
  expect(db.query.mock.calls.find(([sql]) => sql.includes('id=ANY'))?.[1]).toEqual([...scope, [recordId]]);
  expect(db.query.mock.lastCall?.[1]).toContain('recall.created');
});

test('invoice recalls deduplicate items and skip missing rules or already documented vaccinations', async () => {
  const db = mockClient({ auditRows: true });
  const visit = { patient_id: recordId, visit_date: day };
  await createInvoiceRecalls(db.db, user.id, visit, relatedId, []);
  expect(db.query).not.toHaveBeenCalled();
  db.rows([{ deceased: false }]); db.rows([]); db.rows([rule]); db.rows([entry]); db.rows([rule]); db.rows([]); db.rows([]); db.rows([entry]);
  await createInvoiceRecalls(db.db, user.id, visit, relatedId, [recordId, relatedId, user.id, recordId]);
  expect(db.query.mock.calls.filter(([sql]) => sql.includes('make_interval'))).toHaveLength(3);
  expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO scheduling.patient_recall'))).toHaveLength(1);
});

test('rule management lists and validates delivery options and translates duplicate catalog rules', async () => {
  const db = mockPool({ auditRows: true });
  await expect(rules.list()).resolves.toEqual([]);
  db.rows([]); db.rows([entry]);
  await expect(rules.catalogItems()).resolves.toEqual([entry]);
  await expect(async () => rules.create(user, { ...rule, first_notice_days: 7 })).rejects.toThrow(/First notice/);
  await expect(async () => rules.create(user, { ...rule, email: false, sms: false })).rejects.toThrow(/at least one delivery channel/);
  for (const existing of [undefined, relatedId]) {
    db.rows([]); db.rows([entry]); db.rows([rule]);
    await expect(existing ? rules.update(user, existing, rule) : rules.create(user, rule)).resolves.toEqual(rule);
    expect(db.query.mock.calls.at(-3)?.[1]?.slice(3)).toEqual([rule.name, 12, true, true, false, 28, 7, 7, rule.template, true, ...(existing ? [existing] : [])]);
  }
  db.rows([]); db.rows([entry]); db.reject(Object.assign(new Error('duplicate'), { code: '23505' }));
  await expect(rules.create(user, rule)).rejects.toThrow(/already exists/);
  db.rows([]); db.rows([entry]); db.reject(new Error('unavailable'));
  await expect(rules.create(user, rule)).rejects.toThrow('unavailable');
});

test('manual recalls scope filters, suppress deceased patients and resolve only open recalls', async () => {
  const db = mockPool({ auditRows: true });
  await expect(controller.list({})).resolves.toEqual([]);
  expect(db.query.mock.calls.at(-2)?.[1]).toEqual([...scope, null, null, null]);
  db.rows([]); db.rows([entry]);
  await expect(controller.list({ patient_id: recordId, status: 'open', due_within_days: '7' })).resolves.toEqual([entry]);
  expect(db.query.mock.calls.at(-2)?.[1]).toEqual([...scope, 'open', recordId, 7]);
  db.rows([]); db.rows([{ deceased: true }]); db.rows([{ ...entry, status: 'suppressed' }]);
  await expect(controller.create(user, recordId, { title: draft.title, due_on: due })).resolves.toMatchObject({ status: 'suppressed' });
  expect(db.query.mock.calls.at(-3)?.[1]?.slice(8, 10)).toEqual(['suppressed', deceasedReason]);
  db.rows([]); db.rows([{ status: 'suppressed' }]);
  await expect(controller.resolve(user, recordId, { status: 'dismissed' })).rejects.toThrow(/Only open recalls/);
  db.rows([]); db.rows([{ status: 'open' }]); db.rows([{ ...entry, status: 'completed' }]);
  await expect(controller.resolve(user, recordId, { status: 'completed' })).resolves.toMatchObject({ status: 'completed' });
});

test('manual processing and postcard export preserve actor and date; HEAD does not export', () => {
  const providers = {} as ReturnType<typeof reminderProviders>;
  vi.mocked(reminderProviders).mockReturnValue(providers);
  controller.process(user, { as_of: day });
  expect(processRecalls).toHaveBeenCalledWith(providers, day, user.id);
  const request = (method: string, site?: string) => mockRequest({ method, headers: site ? { 'sec-fetch-site': site } : {} }) as AuthedRequest;
  expect(() => controller.postcards(user, request('GET', 'cross-site'), day)).toThrow(/clinic workspace/);
  expect(controller.postcards(user, request('HEAD', 'same-origin'), 'ignored')).toBe('');
  expect(exportPostcards).not.toHaveBeenCalled();
  controller.postcards(user, request('GET', 'none'), day);
  controller.postcards(user, request('GET'));
  expect(vi.mocked(exportPostcards).mock.calls).toEqual([[day, user.id], [undefined, user.id]]);
});
