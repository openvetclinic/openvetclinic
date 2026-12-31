import { afterEach, expect, test, vi } from 'vitest';
import { scope, tenant } from '../../../server/db.js';
import { PublicApiController } from '../../../server/public-api.js';
import { emitWebhookEvent } from '../../../server/webhooks.js';
import { mockPool, mockRequest, recordId, relatedId } from './mocks.js';

vi.mock(import('../../../server/webhooks.js'), async (importOriginal) => ({
  ...await importOriginal(), emitWebhookEvent: vi.fn(),
}));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

const accessKey = 'ovc_live_' + 'A'.repeat(43);
const headers = { authorization: 'Bearer ' + accessKey };
const key = { id: recordId, usable: true, name: 'Test key', key_prefix: 'ovc_live_A', expires_at: null,
  scopes: ['clients:read', 'clients:write', 'patients:read', 'appointments:read', 'billing:read'] };

function authorized() {
  const mock = mockPool();
  mock.query.mockImplementation(async (sql) => {
    if (sql.includes('FROM integrations.api_key')) return { rows: [key], rowCount: 1 };
    if (sql.includes('INSERT INTO audit.event')) return { rows: [{ id: relatedId }], rowCount: 1 };
    if (sql.includes('INSERT INTO registry.client')) return { rows: [{ id: relatedId, name: 'Pip' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  return mock;
}

test('public API identifies configured keys without returning the internal usability field', async () => {
  const mock = authorized();
  const req = mockRequest({ headers: { 'x-api-key': accessKey } });
  const { usable: _, ...exposed } = key;
  await expect(new PublicApiController().me(req)).resolves.toEqual(exposed);
  expect(mock.query).toHaveBeenCalledWith(expect.stringContaining('SET last_used_at=now()'), [...scope, recordId]);
  expect(mock.query.mock.calls[3]?.[1]).toContainEqual({ method: 'GET', endpoint: 'me' });
});

test('public API rejects absent, malformed, unavailable and under-scoped keys', async () => {
  const mock = mockPool();
  const controller = new PublicApiController();
  for (const authorization of [undefined, 'Basic test', 'Bearer malformed']) {
    await expect(controller.me(mockRequest({ headers: authorization ? { authorization } : {} }))).rejects.toMatchObject({ status: 401 });
  }
  expect(mock.connect).not.toHaveBeenCalled();
  mock.rows([]);
  mock.rows([]);
  await expect(controller.me(mockRequest({ headers }))).rejects.toMatchObject({ status: 401 });
  for (const [entry, status, reason] of [[{ ...key, usable: false }, 401, 'invalid_key'],
    [{ ...key, scopes: [] }, 403, 'missing_scope']] as const) {
    mock.rows([]);
    mock.rows([entry]);
    mock.rows([{ id: relatedId }]);
    await expect(controller.clients(mockRequest({ headers }))).rejects.toMatchObject({ status });
    expect(mock.query.mock.calls.at(-2)?.[1]).toContain(reason);
  }
  expect(mock.direct.query).not.toHaveBeenCalled();
});

test('public API lists each resource using validated cursor, page size and scope', async () => {
  const mock = authorized();
  const controller = new PublicApiController();
  for (const [action, expectedScope] of [['clients', [tenant]], ['patients', [tenant]],
    ['appointments', scope], ['invoices', scope]] as const) {
    const row = { id: relatedId };
    mock.direct.rows([row]);
    await expect(controller[action](mockRequest({ headers, query: { after: recordId, limit: '7' } }))).resolves.toEqual([row]);
    expect(mock.direct.query.mock.lastCall?.[1]).toEqual([...expectedScope, recordId, 7]);
  }
  await expect(controller.clients(mockRequest({ headers }))).resolves.toEqual([]);
  expect(mock.direct.query.mock.lastCall?.[1]).toEqual([tenant, null, 100]);
  await expect(controller.clients(mockRequest({ headers, query: { limit: '101' } }))).rejects.toMatchObject({ status: 400 });
  await expect(controller.clients(mockRequest({ headers, query: { after: 'abc' } }))).rejects.toMatchObject({ status: 400 });
});

test('public API creates clients with normalized defaults and audits and emits the event in the same transaction', async () => {
  const mock = authorized();
  const controller = new PublicApiController();
  const req = mockRequest({ headers, method: 'POST' });
  await expect(controller.createClient(req, { name: ' Pip ' })).resolves.toEqual({ id: relatedId, name: 'Pip' });
  expect(mock.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO registry.client'), [tenant, 'Pip', '', '']);
  expect(mock.query.mock.calls.at(-2)?.[1]).toContainEqual({ api_key_id: key.id });
  expect(emitWebhookEvent).toHaveBeenCalledExactlyOnceWith('client.created', { id: relatedId }, mock.db);
  await expect(controller.createClient(req, { name: '', email: 'invalid' })).rejects.toMatchObject({ status: 400 });
  expect(emitWebhookEvent).toHaveBeenCalledOnce();
});
