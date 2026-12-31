import { expect, test } from 'vitest';
import { clinicalMetrics, dailyMetrics, financialMetrics, operationalMetrics } from '../../../server/report-metrics.js';
import { scope } from '../../../server/db.js';
import { mockClient } from './mocks.js';

const ctx = { from: '2026-05-04', to: '2026-05-04', today: '2026-05-04', time_zone: 'America/Toronto' };

test('daily metrics honor each access flag and omit current-day counts from historical reports', async () => {
  const db = mockClient();
  await expect(dailyMetrics(db.db, scope, ctx, { appointments: false, revenue: false, tasks: false })).resolves.toEqual([]);
  expect(db.query).not.toHaveBeenCalled();
  db.rows([{ patients_on_site: 2 }]); db.rows([{ metric: 'Revenue', value: '1200' }]); db.rows([{ count: 3 }]);
  const report = await dailyMetrics(db.db, scope, ctx, { appointments: true, revenue: true, tasks: true });
  expect(report.flatMap(section => section.rows)).toEqual(expect.arrayContaining([
    { metric: 'Patients on site', value: 2 }, { metric: 'Revenue', value: '1200' },
  ]));
  const history = mockClient();
  history.rows([{}]);
  const past = await dailyMetrics(history.db, scope, { ...ctx, from: '2026-05-01' }, { appointments: true, revenue: false, tasks: true });
  expect(past.flatMap(section => section.rows).map(row => row.metric)).not.toContain('Patients on site');
  expect(history.query).toHaveBeenCalledTimes(1);
});

test('financial sections present net sales, ledger payment labels, and receivables separately', async () => {
  const db = mockClient();
  db.rows([{ invoice_count: 2, revenue: '1200', average: '600', discount: '50', period: [], categories: [], providers: [] }]);
  db.rows([{ label: 'Current', balance: '300' }]);
  db.rows([{ method: 'account_credit', net: '500' }]);
  const sections = await financialMetrics(db.db, scope, ctx);
  expect(sections[0].rows).toEqual([{ invoice_count: 2, revenue: '1200', average: '600', discount: '50' }]);
  expect(sections[4].rows).toEqual([{ method: 'account credit', net: '500' }]);
  expect(sections[5].rows).toEqual([{ label: 'Current', balance: '300' }]);
});

test.each([0, 4])('operational and clinical rates handle %i known outcomes', async count => {
  const ops = mockClient();
  ops.rows([]); ops.rows([{ outcomes: count, no_shows: count ? 1 : 0 }]); ops.rows([{ new_clients: count }]);
  const [outcomes, , clients] = await operationalMetrics(ops.db, scope, ctx);
  expect(outcomes.rows[0].rate).toBe(count ? 25 : null);
  expect(clients.rows[0].new_clients).toBe(count);

  const lab = mockClient();
  lab.rows([{ sent: count, responses: count ? 2 : 0 }]); lab.rows(count ? [{ patient: 'Milo' }] : []);
  lab.rows([{ up_to_date: count, overdue: count, unknown: 2 }]);
  lab.rows(count ? [{ kind: 'Received', movements: 2 }, { kind: 'Wasted', movements: 1 }] : []);
  lab.rows([{ discrepancies: count }]);
  const end = count ? '2026-05-03' : '2026-05-05';
  const [reminders, vaccines, drugs, , compliance, unsigned] = await clinicalMetrics(lab.db, scope, { ...ctx, to: end });
  expect(lab.query.mock.calls[2][1]?.at(-1)).toBe(count ? end : ctx.today);
  expect(reminders.rows[0].rate).toBe(count ? 50 : null);
  expect(vaccines.rows[0].rate).toBe(count ? 50 : null);
  expect(drugs.rows).toContainEqual({ metric: 'Received', value: count ? 2 : 0 });
  expect(compliance.rows).toEqual([{ metric: 'Records unsigned > 24h', value: count ? 1 : 0 }]);
  expect(unsigned.email).toBe(false);
});

test('reports propagate database errors', async () => {
  const db = mockClient();
  db.reject(new Error('report unavailable'));
  await expect(financialMetrics(db.db, scope, ctx)).rejects.toThrow('report unavailable');
});
