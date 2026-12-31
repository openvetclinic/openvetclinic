import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { vi } from 'vitest';
import type { AuthUser } from '../../../server/auth.js';
import { pool, tenant, location } from '../../../server/db.js';

export const staffId = '11111111-1111-4111-8111-111111111111';
export const recordId = '22222222-2222-4222-8222-222222222222';
export const relatedId = '33333333-3333-4333-8333-333333333333';

export function staff(fields: Partial<AuthUser> = {}): AuthUser {
  return { id: staffId, tenant_id: tenant, location_id: location, name: 'Test Staff', email: 'staff@example.test',
    role: 'admin', themePreference: 'light', permissions: [], mfa_enabled: false, mfa_required: false, ...fields };
}

type Row = Record<string, unknown>;
type Result = { rows: Row[]; rowCount: number };
type Query = (sql: string, params?: unknown[]) => Promise<Result>;

export function mockClient({ auditRows = false } = {}) {
  const results = vi.fn<Query>().mockResolvedValue({ rows: [], rowCount: 0 });
  const query = auditRows ? vi.fn<Query>((sql, params) => sql.startsWith('INSERT INTO audit.event')
    ? Promise.resolve({ rows: [{ id: relatedId }], rowCount: 1 }) : results(sql, params)) : results;
  const release = vi.fn();
  const db = { query, release } as unknown as PoolClient;
  const rows = (data: Row[], rowCount = data.length) => results.mockResolvedValueOnce({ rows: data, rowCount });
  const reject = (error: unknown) => results.mockRejectedValueOnce(error);
  return { db, query, release, rows, reject };
}

export function mockPool(options?: Parameters<typeof mockClient>[0]) {
  const client = mockClient(options);
  const direct = mockClient(options);
  const connect = vi.spyOn(pool, 'connect').mockImplementation((async () => client.db) as typeof pool.connect);
  vi.spyOn(pool, 'query').mockImplementation(direct.query as unknown as typeof pool.query);
  return { ...client, direct, connect };
}

export function mockRequest({ headers = {}, query = {}, method = 'GET', path = '/' }:
  { headers?: Record<string, string>; query?: Request['query']; method?: string; path?: string } = {}) {
  return { get: vi.fn((key: string) => headers[key.toLowerCase()]), query, method, path } as unknown as Request;
}

export function mockResponse() {
  const set = vi.fn().mockReturnThis();
  const status = vi.fn().mockReturnThis();
  const type = vi.fn().mockReturnThis();
  const send = vi.fn().mockReturnThis();
  return { res: { set, status, type, send } as unknown as Response, set, status, type, send };
}
