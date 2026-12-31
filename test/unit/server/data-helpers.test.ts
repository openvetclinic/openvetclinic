import { afterEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { audit, pool, scope, transaction } from '../../../server/db.js';
import { readCsv } from '../../../server/import-csv.js';
import { listClinicalOrders } from '../../../server/order-records.js';
import { notifyShift } from '../../../server/shift-notifications.js';
import { date, found, id, noRawCardData, parse, required, text, version } from '../../../server/validation.js';
import { mockClient, mockPool, recordId, relatedId, staffId } from './mocks.js';

afterEach(() => vi.restoreAllMocks());

test('transactions commit and release an owned connection and roll back in-place on an error', async () => {
  const pooled = mockPool();
  const work = vi.fn(async () => 'result');
  await expect(transaction(work)).resolves.toBe('result');
  expect(work).toHaveBeenCalledWith(pooled.db);
  expect(pooled.query.mock.calls).toEqual([['BEGIN'], ['COMMIT']]);
  expect(pooled.release).toHaveBeenCalledOnce();

  const supplied = mockClient();
  const error = new Error('insert failed');
  await expect(transaction(async () => { throw error; }, supplied.db)).rejects.toBe(error);
  expect(supplied.query.mock.calls).toEqual([['BEGIN'], ['ROLLBACK']]);
  expect(supplied.release).not.toHaveBeenCalled();
  expect(pooled.connect).toHaveBeenCalledOnce();
  await expect(transaction(async () => 'nested', supplied.db)).resolves.toBe('nested');
});

test('a lost idle pool connection is reported without throwing', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  pool.emit('error', new Error('closed'));
  expect(log).toHaveBeenCalledWith('Idle database connection lost:', 'closed');
});

test('audit binds an actor snapshot, and defaults metadata and outcome for automation', async () => {
  const client = mockClient();
  client.rows([{ id: recordId }]);
  await expect(audit(client.db, staffId, 'order.read', relatedId, {
    outcome: 'denied', subjectType: 'order', reason: 'permission', metadata: { count: 1 },
    actor: { name: 'Staff', email: 'staff@example.test', role: 'manager' },
  })).resolves.toBe(recordId);
  expect(client.query.mock.calls[0]?.[1]).toEqual([...scope, staffId, 'order.read', relatedId,
    'denied', 'order', 'permission', { count: 1 }, 'Staff', 'staff@example.test', 'manager']);
  client.rows([{ id: recordId }]);
  await audit(client.db, null, 'job.run', relatedId);
  expect(client.query.mock.calls[1]?.[1]).toEqual([...scope, null, 'job.run', relatedId, 'success', null, null, {}, null, null, null]);
  client.rows([{ id: recordId }]);
  await audit(client.db, staffId, 'job.run', relatedId);
  expect(client.query.mock.calls[2]?.[1]?.slice(-3)).toEqual([null, null, null]);
});

test('shift notifications use the scoped actor, recipient and optional shift', async () => {
  const client = mockClient();
  await notifyShift(client.db, staffId, recordId, null, '2026-01-05', 'assigned', 'Shift', 'Monday');
  expect(client.query).toHaveBeenCalledWith(expect.stringContaining('scheduling.shift_notification'),
    [...scope, staffId, recordId, null, '2026-01-05', 'assigned', 'Shift', 'Monday']);
});

test('clinical orders default to redacted notes and honor explicit filters', async () => {
  const client = mockClient();
  const order = { id: recordId, notes: 'Clinical notes' };
  client.rows([order]);
  await expect(listClinicalOrders(client.db, relatedId)).resolves.toEqual([{ ...order, notes: '' }]);
  expect(client.query.mock.calls[0]?.[1]).toEqual([...scope, relatedId, null, false]);
  client.rows([order]);
  await expect(listClinicalOrders(client.db, relatedId, { orderId: recordId, pending: true, includeNotes: true }))
    .resolves.toEqual([order]);
  expect(client.query.mock.calls[1]?.[1]).toEqual([...scope, relatedId, recordId, true]);
  await expect(listClinicalOrders(client.db, relatedId)).resolves.toEqual([]);
});

test('CSV decoding handles BOM, mixed newlines, escaped quotes and empty cells', () => {
  expect(readCsv('\uFEFF id,name\r\n\r1,"A, ""B""\nC"\r2,\n""', 'Clients')).toEqual([
    { line: 1, cells: ['id', 'name'] }, { line: 3, cells: ['1', 'A, "B"\nC'] }, { line: 5, cells: ['2', ''] },
  ]);
  expect(readCsv('"plain"', 'Clients')).toEqual([{ line: 1, cells: ['plain'] }]);
  expect(readCsv('', 'Clients')).toEqual([]);
  expect(() => readCsv('a\0b', 'Clients')).toThrow('without null characters');
  for (const invalid of ['"not closed', '"closed"extra', 'word"'])
    expect(() => readCsv(invalid, 'Clients')).toThrow('Clients, line 1: malformed CSV quoting.');
  expect(() => readCsv('id\n' + '1\n'.repeat(1001), 'Clients')).toThrow('up to 1,000 data rows');
});

test('validation labels nested invoice lines and preserves custom errors', () => {
  expect(parse(required(4), ' ok ')).toBe('ok');
  expect(parse(id, recordId)).toBe(recordId);
  expect(parse(date, '2026-01-05')).toBe('2026-01-05');
  expect(found({ id: recordId }, 'Order')).toEqual({ id: recordId });
  expect(() => found(undefined, 'Order')).toThrow('Order not found.');
  expect(() => parse(z.object({ lines: z.array(z.object({ description: required(3), quantity: z.int().min(2) })) }),
    { lines: [{ description: ' ', quantity: 1 }] })).toThrow('Line 1: Description is required. Line 1: Quantity must be at least 2.');
  expect(() => parse(z.string().min(2), 'x')).toThrow('Value must be at least 2 characters.');
  expect(() => parse(text(2), 'abc')).toThrow('Value must be no more than 2 characters.');
  expect(() => parse(version, 2147483647)).toThrow('Value must be no more than 2147483646.');
  expect(() => parse(z.object({ custom_field: id }), { custom_field: 1 })).toThrow('Enter a valid custom field.');
  expect(() => parse(z.union([z.boolean(), z.number()]), 'x')).toThrow('Enter a valid value.');
  expect(() => parse(z.literal(true), false)).toThrow('Enter a valid value.');
  expect(() => parse(date, '2026-02-30')).toThrow('Enter a valid value.');
  expect(() => parse(z.object({}).strict(), { extra: 1 })).toThrow('Check value and try again.');
  const safe = noRawCardData(text(70));
  expect(parse(safe, ' processor-ref-123 ')).toBe('processor-ref-123');
  expect(() => parse(safe, '0000-0000-0000-0')).toThrow('Do not enter raw card numbers');
});
