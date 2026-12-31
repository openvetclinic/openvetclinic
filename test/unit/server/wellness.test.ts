import { afterEach, expect, test, vi } from 'vitest';
import type { AuthedRequest } from '../../../server/auth.js';
import { scope } from '../../../server/db.js';
import { wellnessForCheckout, WellnessEnrollmentsController, WellnessPlansController } from '../../../server/wellness.js';
import { mockClient, mockPool, mockRequest, recordId, relatedId, staff } from './mocks.js';

const plans = new WellnessPlansController();
const enrollments = new WellnessEnrollmentsController();
const user = staff();
const item = { item_id: relatedId, quantity: 2 };
const plan = { id: recordId, name: 'Puppy visits', price_minor: 10000, term_days: 365, species: 'Dog',
  renewal_terms: 'Tell us to renew', cancellation_terms: 'Cancel at the desk', services: [item] };
const pet = { client_id: relatedId, species: 'dog', status: 'active' };
const consent = { plan_id: recordId, owner_id: relatedId, consent_name: 'Owner', owner_consented: true };
const enrollment = { id: recordId, price_minor: 10000, cancelled_at: null, expired: false };
const request = mockRequest({ method: 'POST', path: '/transactions' }) as AuthedRequest;
const payment = { kind: 'payment', method: 'cash', reference: 'CHECK-IN', amount_minor: 5000 };
const refund = { ...payment, kind: 'refund' };
const biller = staff({ permissions: ['billing.refund'] });
afterEach(() => vi.restoreAllMocks());

test('checkout returns no inactive enrollment and loads remaining services under the requested lock', async () => {
  const db = mockClient({ auditRows: true });
  const day = '2026-05-04';
  await expect(wellnessForCheckout(db.db, recordId, relatedId, day)).resolves.toBeNull();
  expect(db.query.mock.lastCall?.[0]).not.toContain('FOR UPDATE');
  db.rows([{ enrollment_id: recordId, name: plan.name }]); db.rows([{ ...item, remaining: 1 }]);
  await expect(wellnessForCheckout(db.db, recordId, relatedId, day, true)).resolves.toEqual({
    enrollment_id: recordId, name: plan.name, services: [{ ...item, remaining: 1 }],
  });
  expect(db.query.mock.calls[1]).toEqual([expect.stringContaining('FOR UPDATE OF e'), [...scope, recordId, relatedId, day]]);
});

test('wellness plans list, create a valid service plan and archive it', async () => {
  const db = mockPool({ auditRows: true });
  await expect(plans.list()).resolves.toEqual([]);
  db.direct.rows([plan]);
  await expect(plans.list()).resolves.toEqual([plan]);
  db.rows([]); db.rows([{ id: relatedId }]); db.rows([{ id: recordId }]); db.rows([]); db.rows([plan]);
  await expect(plans.create(user, plan)).resolves.toEqual(plan);
  expect(db.query.mock.calls[3][1]).toEqual([...scope, recordId, [relatedId], [2]]);
  db.rows([]); db.rows([{ id: recordId }]);
  await expect(plans.archive(user, recordId)).resolves.toEqual({ id: recordId });
});

test('wellness rejects duplicate, missing and inactive services and duplicate active names', async () => {
  const db = mockPool({ auditRows: true });
  await expect(async () => plans.create(user, { ...plan, services: [item, item] })).rejects.toThrow(/only once/);
  await expect(plans.create(user, plan)).rejects.toThrow(/active services/);
  db.reject(Object.assign(new Error(), { constraint: 'wellness_plan_active_name' }));
  await expect(plans.create(user, plan)).rejects.toThrow(/already uses this name/);
});

test('enrollment reads benefits, records consent, and lets staff cancel an active plan', async () => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([pet]); db.rows([enrollment]); db.rows([{ ...item, remaining: 1 }]);
  await expect(enrollments.list(recordId)).resolves.toEqual([{ ...enrollment, services: [{ ...item, remaining: 1 }] }]);
  db.rows([]); db.rows([pet]); db.rows([plan]); db.rows([{ id: recordId }]);
  await expect(enrollments.enroll(user, recordId, consent)).resolves.toEqual({ id: recordId });
  db.rows([]); db.rows([enrollment]);
  await expect(enrollments.cancel(user, recordId, recordId, { reason: 'Moved' })).resolves.toEqual({ id: recordId });
});

test.each([
  [{ ...pet, client_id: recordId }, plan, /current owner/],
  [{ ...pet, status: 'deceased' }, plan, /active patient/],
  [pet, { ...plan, species: 'Cat' }, /species requirement/],
] as const)('enrollment checks owner, patient status and plan species', async (patient, offering, error) => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([patient]); db.rows([offering]);
  await expect(enrollments.enroll(user, recordId, consent)).rejects.toThrow(error);
});

test('wellness handles overlap and prevents cancelling an expired or cancelled enrollment', async () => {
  const db = mockPool({ auditRows: true });
  db.reject(Object.assign(new Error(), { constraint: 'wellness_enrollment_overlap' }));
  await expect(enrollments.enroll(user, recordId, consent)).rejects.toThrow(/already has a plan/);
  for (const row of [{ ...enrollment, expired: true }, { ...enrollment, cancelled_at: '2026-01-01' }]) {
    db.rows([]); db.rows([row]);
    await expect(enrollments.cancel(user, recordId, recordId, { reason: 'Moved' })).rejects.toThrow(/Only an active enrollment/);
  }
});

test('wellness records scoped payments and authorized refunds without exceeding available balances', async () => {
  const db = mockPool({ auditRows: true });
  await expect(enrollments.record(user, recordId, recordId, refund, request)).rejects.toThrow(/require billing refund permission/);
  for (const [value, net] of [[payment, 0], [refund, 5000]] as const) {
    db.rows([]); db.rows([enrollment]); db.rows([{ net }]); db.rows([{ id: relatedId }]);
    await expect(enrollments.record(biller, recordId, recordId, value, request)).resolves.toEqual({ id: relatedId });
    expect(db.query.mock.calls.at(-3)?.[1]).toEqual([...scope, recordId, value.kind, 5000, 'cash', 'CHECK-IN']);
  }
  for (const [row, value, net] of [[enrollment, payment, 6000], [enrollment, refund, 1000],
    [{ ...enrollment, cancelled_at: '2026-01-01' }, payment, 0]] as const) {
    db.rows([]); db.rows([row]); db.rows([{ net }]);
    await expect(enrollments.record(biller, recordId, recordId, value, request)).rejects.toThrow(/exceeds the remaining plan balance/);
  }
});
