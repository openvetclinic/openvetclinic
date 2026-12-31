import { afterEach, expect, test, vi } from 'vitest';
import type { AuthedRequest } from '../../../server/auth.js';
import { scope } from '../../../server/db.js';
import { ReportsController } from '../../../server/reports.js';
import { mockPool, mockRequest, mockResponse, recordId, staff, staffId } from './mocks.js';

vi.mock('../../../server/report-metrics.js', () => ({ dailyMetrics: vi.fn(), operationalMetrics: vi.fn(),
  financialMetrics: vi.fn(async () => []), clinicalMetrics: vi.fn(async () => []) }));
afterEach(() => vi.restoreAllMocks());
const controller = new ReportsController();
const user = staff({ permissions: ['reports.clinical', 'reports.financial', 'reports.export'] });
const req = mockRequest() as AuthedRequest;
const subscription = { kind: 'financial', send_at: '08:30' };
const clinic = { today: '2026-01-01', time_zone: 'UTC', currency: 'USD' };

test('report subscriptions are scoped to staff and deleting an absent subscription is idempotent', async () => {
  const db = mockPool();
  await expect(controller.schedules(user)).resolves.toEqual([]);
  db.rows([]); db.rows([subscription]);
  await expect(controller.schedules(user)).resolves.toEqual([subscription]);
  db.rows([]); db.rows([subscription]); db.rows([{ id: recordId }]);
  await expect(controller.schedule('financial', subscription, user, req)).resolves.toEqual(subscription);
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO reporting.subscription'), [...scope, staffId, 'financial', '08:30']);
  await expect(controller.schedule('financial', { send_at: '24:00' }, user, req)).rejects.toMatchObject({ status: 400 });
  db.rows([]); db.rows([], 1); db.rows([{ id: recordId }]);
  await expect(controller.unschedule('financial', user)).resolves.toEqual({ removed: true });
  await expect(controller.unschedule('financial', user)).resolves.toEqual({ removed: true });
  expect(db.query.mock.calls.filter(([, params]) => params?.includes('report.schedule_removed'))).toHaveLength(1);
});

test('report reads audit clinical views and CSV exports audit their resolved date range', async () => {
  const db = mockPool();
  for (const kind of ['financial', 'clinical']) {
    db.rows([]); db.rows([]); db.rows([clinic]);
    if (kind === 'clinical') db.rows([{ id: recordId }]);
    await expect(controller.report(kind, {}, user, req)).resolves.toMatchObject({ kind, from: clinic.today, to: clinic.today });
  }
  expect(db.query.mock.calls.filter(([, params]) => params?.includes('report.viewed'))).toHaveLength(1);
  const response = mockResponse();
  const attachment = vi.fn().mockReturnValue(response.res);
  response.res.attachment = attachment;
  db.rows([]); db.rows([]); db.rows([clinic]); db.rows([{ id: recordId }]);
  await controller.export('financial', {}, user, req, response.res);
  expect(attachment).toHaveBeenCalledWith(expect.stringMatching(/financial.*\.csv$/));
  db.rows([]); db.rows([]); db.rows([clinic]); db.rows([]); db.rows([{ id: recordId }]);
  await controller.accounting({ format: 'quickbooks' }, user, response.res);
  expect(attachment).toHaveBeenLastCalledWith('accounting-quickbooks-2026-01-01-2026-01-01.csv');
  expect(response.send).toHaveBeenLastCalledWith(expect.stringContaining('*InvoiceNo'));
  expect(db.query.mock.calls.at(-2)?.[1]).toContainEqual({ kind: 'accounting', format: 'quickbooks', from: clinic.today, to: clinic.today });
});
