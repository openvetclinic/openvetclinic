import { afterEach, expect, test, vi } from 'vitest';
import type { AuthedRequest } from '../../../server/auth.js';
import { PatientChartController } from '../../../server/chart.js';
import { scope } from '../../../server/db.js';
import { recentLabOrders } from '../../../server/labs.js';
import { listRecalls } from '../../../server/recalls.js';
import { listVaccinations } from '../../../server/vaccines.js';
import { mockPool, mockRequest, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/labs.js'), async actual => ({ ...await actual(), recentLabOrders: vi.fn(async () => []) }));
vi.mock(import('../../../server/recalls.js'), async actual => ({ ...await actual(), listRecalls: vi.fn(async () => []) }));
vi.mock(import('../../../server/vaccines.js'), async actual => ({ ...await actual(), listVaccinations: vi.fn(async () => []) }));
const controller = new PatientChartController();
const actor = staff();
const patient = { id: recordId, name: 'Pip', insurer: 'Insurer', insurance_policy: 'P-1', photo_data_url: 'photo' };
const request = mockRequest() as AuthedRequest;
const occurred_on = '2026-05-04';
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

test('identity protects clinical data from billing-only roles and strips insurance fields', async () => {
  const db = mockPool({ auditRows: true });
  const accounting = staff({ role: 'accounting', permissions: ['billing.read'] });
  await expect(controller.identity(accounting, recordId, request)).rejects.toThrow(/access to patient records/);
  for (const [user, weight] of [[actor, null], [{ ...accounting, permissions: ['clinical.read'] as const }, { weight_kg: 10 }]] as const) {
    db.rows([]); db.rows([patient]); db.rows(weight ? [weight] : []);
    const result = await controller.identity(user, recordId, request);
    expect(result).toEqual({ id: recordId, name: 'Pip', photo_data_url: 'photo', latest_weight: weight, safety: [] });
  }
});

test('chart aggregates clinical records without inline photos and images require a scoped entry', async () => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([patient]);
  await expect(controller.chart(actor, recordId)).resolves.toEqual({
    patient: { id: recordId, name: 'Pip', insurer: 'Insurer', insurance_policy: 'P-1' },
    visits: [], reminders: [], entries: [], weights: [], vaccinations: [], recalls: [], recent_labs: [], insurance_policies: [],
  });
  expect(listVaccinations).toHaveBeenCalledWith(db.db, recordId);
  expect(listRecalls).toHaveBeenCalledWith(db.db, { patient_id: recordId, status: 'open' });
  expect(recentLabOrders).toHaveBeenCalledWith(db.db, recordId);
  await expect(controller.image(actor, recordId, relatedId)).rejects.toThrow(/Imaging record not found/i);
  db.rows([]); db.rows([{ image_data_url: 'data:image/png;base64,YQ==' }]);
  await expect(controller.image(actor, recordId, relatedId)).resolves.toEqual({ image_data_url: 'data:image/png;base64,YQ==' });
});

test('timeline includes invoice data only with billing permission and binds the kind filter', async () => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([patient]);
  await expect(controller.timeline(actor, recordId)).resolves.toEqual([]);
  expect(db.query.mock.calls.at(-3)?.[0]).not.toContain('JOIN billing.invoice');
  expect(db.query.mock.calls.at(-3)?.[1]).toEqual([...scope, recordId, null]);
  const invoice = { id: relatedId, kind: 'invoice' };
  db.rows([]); db.rows([patient]); db.rows([invoice]);
  await expect(controller.timeline(staff({ permissions: ['billing.read'] }), recordId, 'invoice')).resolves.toEqual([invoice]);
  expect(db.query.mock.calls.at(-3)?.[0]).toContain('JOIN billing.invoice');
  expect(db.query.mock.calls.at(-3)?.[1]).toEqual([...scope, recordId, 'invoice']);
});

test('chart entries validate VeNom codes, kind, signing permission, and encounter identity', async () => {
  const db = mockPool({ auditRows: true });
  const base = { title: 'Record', occurred_on };
  const diagnosis = { ...base, kind: 'diagnosis', venom_code: '123', appointment_id: relatedId };
  for (const [patch, error] of [
    [{ kind: 'problem' }, /VeNom code/], [{ kind: 'allergy', venom_code: '123' }, /VeNom code/],
    [{ kind: 'allergy', image_data_url: 'data:image/png;base64,YQ==' }, /imaging records only/],
  ] as const) await expect(controller.create(actor, recordId, { ...base, ...patch }, request)).rejects.toThrow(error);
  await expect(controller.create(actor, recordId, diagnosis, request)).rejects.toThrow(/permission/);
  const entry = { id: relatedId };
  for (const data of [diagnosis, { ...base, kind: 'allergy' }, { ...base, kind: 'image', image_data_url: 'data:image/png;base64,YQ==' }]) {
    db.rows([]); db.rows([patient]);
    if ('appointment_id' in data) db.rows([{ id: relatedId }]);
    db.rows([entry]);
    await expect(controller.create(staff({ permissions: ['clinical.sign'] }), recordId, data, request)).resolves.toEqual(entry);
    expect(db.query.mock.calls.filter(([sql]) => sql.startsWith('SELECT id FROM registry.patient')).at(-1)?.[0].endsWith('FOR UPDATE'))
      .toBe(data.kind === 'allergy');
  }
  db.rows([]); db.rows([entry]);
  await expect(controller.resolve(actor, recordId, relatedId)).resolves.toEqual(entry);
  await expect(controller.resolve(actor, recordId, relatedId)).rejects.toThrow(/Active chart entry not found/i);
});
