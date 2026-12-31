import { EventEmitter } from 'node:events';
import { afterEach, expect, test, vi } from 'vitest';
import { AuditController } from '../../../server/audit.js';
import { scope } from '../../../server/db.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const controller = new AuditController();

test('audit list binds filters and date bounds, paginates, and rejects invalid paging', async () => {
  const db = mockPool();
  db.rows([]); db.rows([]); db.rows([{ count: '3' }]); db.rows([{ id: recordId }]);
  await expect(controller.list({ action: 'visit.updated', actor_id: recordId, subject_id: relatedId, outcome: 'success',
    from: '2026-01-01T10:00:00Z', to: '2026-01-03', q: 'x%_', limit: '2', offset: '1',
  })).resolves.toEqual({ total: 3, items: [{ id: recordId }] });
  expect(db.query.mock.calls[3]).toEqual([expect.stringContaining("interval '24 hours'"),
    [...scope, 'visit.updated', recordId, 'success', relatedId, '2026-01-01T10:00:00Z', '2026-01-03T00:00:00Z', '%x\\%\\_%', 2, 1]]);
  db.rows([]); db.rows([]); db.rows([{ count: '0' }]);
  await expect(controller.list({ to: '2026-01-03T04:00:00Z', from: '2026-01-01' })).resolves.toEqual({ total: 0, items: [] });
  expect(db.query.mock.calls.at(-2)?.[1]).toEqual([...scope, '2026-01-01T00:00:00Z', '2026-01-03T04:00:00Z', 50, 0]);
  expect(() => controller.list({ limit: '201' })).toThrow();
});

test.each(['drain', 'close'] as const)('audit CSV escapes cells and handles %s while waiting for backpressure', async event => {
  const db = mockPool();
  const response = mockResponse();
  const write = vi.fn().mockReturnValueOnce(true).mockImplementationOnce(() => {
    queueMicrotask(() => {
      if (event === 'close') response.res.destroyed = true;
      emitter.emit(event);
    });
    return false;
  });
  const end = vi.fn();
  const emitter = new EventEmitter();
  Object.assign(response.res, { attachment: vi.fn().mockReturnThis(), write, end,
    once: emitter.once.bind(emitter), off: emitter.off.bind(emitter) });
  db.rows([]); db.rows([]); db.rows([{ count: '1' }]); db.rows([{ id: relatedId }]); db.rows([]);
  db.rows([{ id: recordId, occurred_at: new Date('2026-01-01'), actor_name: ' ＋example', reason: 'Double "quotes"', metadata: { n: 1 } }]);
  await controller.export({}, staff(), response.res);
  expect(db.query.mock.calls[4]?.[1]).toEqual([...scope, relatedId]);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1]?.[0]).toContain(`"2026-01-01T00:00:00.000Z","","' ＋example"`);
  expect(write.mock.calls[1]?.[0]).toContain(`"Double ""quotes""","{""n"":1}"`);
  expect(end).toHaveBeenCalledOnce();
  expect(emitter.eventNames()).toEqual([]);
});
