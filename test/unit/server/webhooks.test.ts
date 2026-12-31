import { EventEmitter } from 'node:events';
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request } from 'node:https';
import { afterEach, expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { deliverWebhookById, emitWebhookEvent, processDueWebhookDeliveries, resolvePublicDestination, sendWebhook, signWebhookPayload, webhookUrl } from '../../../server/webhooks.js';
import { mockClient, mockPool, recordId, relatedId } from './mocks.js';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));
vi.mock('node:http', async actual => ({ ...await actual<typeof import('node:http')>(), request: vi.fn() }));
vi.mock('node:https', () => ({ request: vi.fn() }));
const lookupAll = vi.mocked(lookup as (hostname: string, options: { all: true }) => Promise<LookupAddress[]>);
const url = 'https://receiver.example.test/events';
const destination = { address: '8.8.8.8', family: 4 };
const key = 'fixture-signing-key';
const type = 'invoice.created';
const payload = '{"total":1000}';
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

function transport(statusCode: number, body: string, failure?: 'connection' | 'response', useHttp = false) {
  const accepted = vi.fn();
  vi.mocked(useHttp ? httpRequest : request).mockImplementationOnce(((target: URL, options: unknown, handle: (response: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: (data: string) => {
      accepted(target, options, data);
      if (failure === 'connection') return req.emit('error', new Error('unavailable'));
      const socket = new EventEmitter();
      req.emit('socket', socket);
      socket.emit(useHttp ? 'connect' : 'secureConnect');
      const response = Object.assign(new EventEmitter(), { statusCode, setEncoding: vi.fn(), destroy: vi.fn() });
      handle(response);
      if (failure === 'response') return response.emit('error', new Error('interrupted'));
      response.emit('data', body);
      response.emit('end');
    } });
    return req;
  }) as unknown as typeof request);
  return accepted;
}

test('webhook configuration requires credential-free HTTPS and rejects nonpublic DNS results', async () => {
  vi.stubEnv('OVC_WEBHOOK_ALLOW_LOOPBACK', undefined);
  for (const input of ['http://example.test', 'https://user@example.test', 'https://example.test/#anchor']) {
    expect(() => webhookUrl(input)).toThrow(/HTTPS/);
  }
  const signal = new AbortController().signal;
  for (const answers of [
    [], [destination, { address: '10.0.0.5', family: 4 }], [{ address: '::1', family: 6 }],
    [{ address: '2001:db8::1', family: 6 }], [{ address: 'invalid', family: 0 }],
  ]) {
    lookupAll.mockResolvedValueOnce(answers);
    await expect(resolvePublicDestination(new URL(url), signal, false)).rejects.toThrow(/public IP/);
  }
  const ipv6 = { address: '2606:4700:4700::1111', family: 6 };
  lookupAll.mockResolvedValueOnce([destination, ipv6]);
  await expect(resolvePublicDestination(new URL(url), signal, false)).resolves.toEqual([destination, ipv6]);
  await expect(resolvePublicDestination(new URL(url), AbortSignal.abort(new Error('cancelled')), false)).rejects.toThrow('cancelled');
  const controller = new AbortController();
  lookupAll.mockReturnValueOnce(new Promise(() => {}));
  const resolution = resolvePublicDestination(new URL(url), controller.signal, false);
  controller.abort(new Error('cancelled during lookup'));
  await expect(resolution).rejects.toThrow('cancelled during lookup');
});

test('the explicit local receiver setting enables only loopback HTTP delivery', async () => {
  vi.stubEnv('OVC_WEBHOOK_ALLOW_LOOPBACK', '1');
  expect(() => webhookUrl('http://receiver.example.test')).toThrow(/HTTPS/);
  for (const [target, address, family] of [
    ['http://127.0.0.1/events', '127.0.0.1', 4],
    ['http://[::1]/events', '::1', 6],
  ] as const) {
    lookupAll.mockResolvedValueOnce([{ address, family }]);
    const accepted = transport(204, '', undefined, true);
    await expect(sendWebhook(target, key, recordId, type, payload)).resolves.toEqual({ status: 204, body: '' });
    expect(accepted).toHaveBeenCalledWith(new URL(target), expect.objectContaining({ method: 'POST' }), payload);
    expect(lookupAll).toHaveBeenLastCalledWith(address, { all: true });
  }
});

test('signed webhook POSTs pin the resolved address, retry connection errors and cap response excerpts', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  lookupAll.mockResolvedValue([destination, { address: '8.8.4.4', family: 4 }]);
  transport(0, '', 'connection');
  const accepted = transport(202, 'x'.repeat(1010));
  await expect(sendWebhook(url, key, recordId, type, payload)).resolves.toEqual({ status: 202, body: 'x'.repeat(1000) });
  expect(accepted).toHaveBeenCalledWith(new URL(url), expect.objectContaining({
    method: 'POST', agent: false, headers: expect.objectContaining({
      'X-OVC-Event': type, 'X-OVC-Event-Id': recordId, 'Content-Length': Buffer.byteLength(payload),
      'X-OVC-Signature': signWebhookPayload(key, 1_800_000_000, payload),
    }),
  }), payload);
  const options = accepted.mock.calls[0][1];
  const resolved = vi.fn();
  options.lookup('receiver.example.test', {}, resolved);
  expect(resolved).toHaveBeenCalledWith(null, '8.8.4.4', 4);
  transport(0, '', 'connection'); transport(0, '', 'connection');
  await expect(sendWebhook(url, key, recordId, type, payload)).rejects.toThrow(/Could not connect/);
  transport(200, '', 'response');
  await expect(sendWebhook(url, key, recordId, type, payload)).rejects.toThrow('interrupted');
});

test('enqueue uses a savepoint and notifies only when subscriptions matched; errors roll back enqueue only', async () => {
  const db = mockClient();
  await emitWebhookEvent(type, { total: 1000 }, db.db);
  expect(db.query.mock.calls.map(([sql]) => sql)).toEqual(['SAVEPOINT webhook_enqueue', expect.stringContaining('SKIP LOCKED'), 'RELEASE SAVEPOINT webhook_enqueue']);
  db.rows([]); db.rows([{ id: recordId }]);
  await emitWebhookEvent(type, { total: 1000 }, db.db);
  expect(db.query.mock.calls.at(-2)?.[0]).toContain('pg_notify');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  db.rows([]); db.query.mockRejectedValueOnce(new Error('db unavailable'));
  await emitWebhookEvent(type, {}, db.db);
  expect(db.query.mock.calls.at(-2)?.[0]).toBe('ROLLBACK TO SAVEPOINT webhook_enqueue');
  expect(log).toHaveBeenCalledWith('Could not enqueue webhook event:', type);
  db.rows([]); db.reject(new Error('db unavailable')); db.reject(new Error('rollback failed')); db.reject(new Error('release failed'));
  await expect(emitWebhookEvent(type, {}, db.db)).resolves.toBeUndefined();
  expect(log.mock.calls.filter(([message]) => message === 'Could not process webhook deliveries.')).toHaveLength(2);
  const pool = mockPool();
  pool.direct.rows([{ id: relatedId }]);
  await emitWebhookEvent(type, {});
  expect(pool.direct.query.mock.calls[1]?.[1]).toEqual([...scope, relatedId]);
});

test('worker skips unclaimed deliveries and records success, retry backoff and terminal failure', async () => {
  const db = mockPool();
  await expect(deliverWebhookById(recordId)).resolves.toBe(false);
  lookupAll.mockResolvedValue([destination]);
  const claim = { target_url: url, signing_secret: key, event_id: relatedId, event_type: type, payload: {}, max_attempts: 3, claim_until: 'claim' };
  for (const [attempt_count, statusCode, status, delay, error] of [
    [1, 200, 'delivered', null, null], [1, 199, 'retrying', 30, 'HTTP 199'],
    [2, 503, 'retrying', 60, 'HTTP 503'], [3, 503, 'failed', null, 'HTTP 503'],
  ] as const) {
    db.direct.rows([{ ...claim, attempt_count }]);
    transport(statusCode, 'ab\u0000c');
    await expect(deliverWebhookById(recordId)).resolves.toBe(true);
    expect(db.direct.query.mock.lastCall?.[1]).toEqual([...scope, recordId, status, delay, statusCode, 'abc', error, 'claim']);
  }
  db.direct.rows([{ ...claim, attempt_count: 3 }]);
  transport(0, '', 'connection');
  await expect(deliverWebhookById(recordId)).resolves.toBe(true);
  expect(db.direct.query.mock.lastCall?.[1]).toEqual([...scope, recordId, 'failed', null, null, null, 'Could not reach the webhook destination.', 'claim']);
  db.direct.rows([]); db.direct.rows([{ id: recordId }]);
  const processing = processDueWebhookDeliveries();
  await expect(processDueWebhookDeliveries()).resolves.toBe(0);
  await expect(processing).resolves.toBe(0);
});
