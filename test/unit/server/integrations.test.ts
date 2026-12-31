import { afterEach, expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { API_KEY_SCOPES, hashApiKey, IntegrationsController } from '../../../server/integrations.js';
import { deliverWebhookById, processDueWebhookDeliveries, WEBHOOK_EVENTS } from '../../../server/webhooks.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/webhooks.js'), async actual => ({
  ...await actual(), deliverWebhookById: vi.fn(async () => true), processDueWebhookDeliveries: vi.fn(async () => 2),
}));
const controller = new IntegrationsController();
const user = staff();
const key = { id: recordId, name: 'Clinic reporting', description: '', scopes: ['billing:read'] };
const subscription = { id: relatedId, name: 'Invoices', target_url: 'https://example.test/hooks', events: ['invoice.created'] };
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

test('integration lists omit credential material and expose supported scopes and events', async () => {
  const db = mockPool({ auditRows: true });
  expect(controller.meta()).toEqual({ scopes: API_KEY_SCOPES, events: WEBHOOK_EVENTS });
  db.direct.rows([key]); db.direct.rows([subscription]);
  await expect(controller.keys()).resolves.toEqual([key]);
  await expect(controller.subscriptions()).resolves.toEqual([subscription]);
  await expect(controller.deliveries()).resolves.toEqual([]);
  expect(db.direct.query.mock.calls[0][0]).not.toContain('key_hash');
  expect(db.direct.query.mock.calls[1][0]).not.toContain('signing_secret');
});

test('API key lifecycle deduplicates scopes, stores a digest and retains rotation metadata', async () => {
  const db = mockPool({ auditRows: true });
  await expect(async () => controller.createKey(user, { ...key, expires_at: '2000-01-01T00:00:00Z' })).rejects.toThrow(/future/);
  db.rows([]); db.rows([key]);
  const created = await controller.createKey(user, { ...key, scopes: [...key.scopes, ...key.scopes] });
  expect(created.key).toMatch(/^ovc_live_/);
  expect(db.query.mock.calls[1][1]).toEqual([...scope, key.name, '', created.key.slice(0, 17), hashApiKey(created.key), key.scopes, null, user.id, null]);
  for (const expires_at of [null, new Date('2099-01-01T00:00:00Z')]) {
    db.rows([]); db.rows([{ ...key, expires_at }]); db.rows([{ ...key, id: relatedId }]);
    await expect(controller.rotateKey(user, recordId)).resolves.toMatchObject({ id: relatedId });
    expect(db.query.mock.calls.at(-3)?.[1]?.slice(7)).toEqual([expires_at?.toISOString() ?? null, user.id, recordId]);
  }
  for (const reason of [undefined, 'Offboarded']) {
    db.rows([]); db.rows([key]);
    await expect(controller.revokeKey(user, recordId, reason ? { reason } : undefined)).resolves.toEqual(key);
    expect(db.query.mock.calls.at(-3)?.[1]).toEqual([...scope, recordId, user.id, reason ?? null]);
  }
  await expect(controller.rotateKey(user, recordId)).rejects.toThrow(/Active API key not found/i);
});

test('subscriptions validate URLs and updates and scope rotation and deletion', async () => {
  const db = mockPool({ auditRows: true });
  await expect(async () => controller.createSubscription(user, { ...subscription, target_url: 'http://example.test' })).rejects.toThrow(/valid HTTPS/);
  await expect(async () => controller.updateSubscription(user, relatedId, {})).rejects.toThrow(/Enter a change/);
  db.rows([]); db.rows([subscription]);
  await expect(controller.createSubscription(user, { ...subscription, events: ['invoice.created', 'invoice.created'] })).resolves.toEqual(subscription);
  expect(db.query.mock.calls[1][1]).toEqual([...scope, subscription.name, subscription.target_url, expect.stringMatching(/^ovc_whsec_/), ['invoice.created'], true, 3, user.id]);
  for (const update of [{ active: false }, { events: ['payment.recorded', 'payment.recorded'] }]) {
    db.rows([]); db.rows([subscription]);
    await expect(controller.updateSubscription(user, relatedId, update)).resolves.toEqual(subscription);
    expect(db.query.mock.calls.at(-3)?.[1]?.[5]).toEqual(update.events ? ['payment.recorded'] : undefined);
  }
  db.rows([]); db.rows([subscription]);
  await expect(controller.rotateSecret(user, relatedId)).resolves.toEqual(subscription);
  db.rows([]); db.rows([{ id: relatedId }]);
  await expect(controller.deleteSubscription(user, relatedId)).resolves.toEqual({ id: relatedId });
});

test('test and retry start delivery after commit and reject in-flight or successful deliveries', async () => {
  const db = mockPool({ auditRows: true });
  const row = { id: recordId };
  db.rows([]); db.rows([row]);
  await expect(controller.test(user, relatedId)).resolves.toEqual(row);
  expect(deliverWebhookById).toHaveBeenCalledWith(recordId);
  expect(db.query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
  for (const [in_flight, status] of [[true, 'failed'], [false, 'delivered']]) {
    db.rows([]); db.rows([{ in_flight, status }]);
    await expect(controller.retry(user, recordId)).rejects.toThrow(/Only failed or scheduled retries/);
  }
  db.rows([]); db.rows([{ in_flight: false, status: 'failed' }]); db.rows([row]);
  await expect(controller.retry(user, recordId)).resolves.toEqual(row);
  expect(deliverWebhookById).toHaveBeenCalledTimes(2);
  await expect(controller.process(user)).resolves.toEqual({ processed: 2 });
  expect(processDueWebhookDeliveries).toHaveBeenCalledOnce();
});
