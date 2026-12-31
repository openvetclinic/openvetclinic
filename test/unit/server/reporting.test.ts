import { afterEach, expect, test, vi } from 'vitest';
import type { Report } from '../../../shared/reporting.js';
import { clinicCsv, csvDateTime, decodeCsvCell } from '../../../server/clinic-export.js';
import { scope } from '../../../server/db.js';
import * as metrics from '../../../server/report-metrics.js';
import { deliverNextReport } from '../../../server/report-worker.js';
import { buildReport, csvCell, majorUnits, parseReportRange, reportCsv, reportFilename, requireReport, resolveReportRange } from '../../../server/reporting.js';
import { mockClient, mockPool, mockRequest, recordId, staff, staffId } from './mocks.js';

vi.mock('../../../server/report-metrics.js', () => ({
  dailyMetrics: vi.fn(async () => []), financialMetrics: vi.fn(async () => []),
  operationalMetrics: vi.fn(async () => []), clinicalMetrics: vi.fn(async () => []),
}));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

const clinic = { currency: 'USD', time_zone: 'UTC', today: '2026-01-05' };
const job = { staff_id: staffId, kind: 'daily', attempted_on: '2026-01-05', previous_day: '2026-01-04' };
const admin = { role: 'admin', email: 'staff@example.test', active: true, clinic: 'Willow' };

test('report permissions audit missing view or export grants without auditing permitted requests', async () => {
  const mock = mockPool();
  const req = mockRequest({ path: '/reports' });
  for (const [user, kind, required] of [
    [staff(), 'daily', ['appointments.read', 'reports.financial']],
    [staff(), 'financial', 'reports.financial'],
    [staff({ permissions: ['reports.clinical'] }), 'clinical', 'reports.export'],
  ] as const) {
    mock.direct.rows([{ id: recordId }]);
    await expect(requireReport(user, kind, req, true)).rejects.toThrow('You do not have permission');
    expect(mock.direct.query.mock.lastCall?.[1]).toContainEqual({ permission: required, method: 'GET', path: '/reports' });
  }
  await expect(requireReport(staff({ permissions: ['appointments.read'] }), 'daily', req, false)).resolves.toBeUndefined();
  await expect(requireReport(staff({ permissions: ['appointments.read', 'reports.export'] }), 'daily', req, true))
    .resolves.toBeUndefined();
  expect(mock.direct.query).toHaveBeenCalledTimes(3);
});

test('report ranges use the local day or a single supplied bound and reject invalid ranges', async () => {
  const mock = mockClient();
  expect(parseReportRange({})).toEqual({});
  expect(parseReportRange({ from: '2026-01-01' })).toEqual({ from: '2026-01-01' });
  expect(() => parseReportRange({ from: '0000-01-01' })).toThrow('Enter a valid calendar date');
  for (const [range, expected] of [[{}, clinic.today], [{ from: '2026-01-04' }, '2026-01-04'], [{ to: '2026-01-03' }, '2026-01-03']] as const) {
    mock.rows([clinic]);
    await expect(resolveReportRange(mock.db, scope, range)).resolves.toEqual({ ...clinic, from: expected, to: expected });
  }
  for (const range of [{ from: '2026-01-06', to: '2026-01-05' }, { from: '2024-01-01', to: '2026-01-01' }]) {
    mock.rows([clinic]);
    await expect(resolveReportRange(mock.db, scope, range)).rejects.toThrow('Choose a date range');
  }
  mock.rows([clinic]);
  await expect(buildReport(mock.db, scope, { permissions: [] }, 'daily', { from: '2026-01-04', to: clinic.today }))
    .rejects.toThrow('Choose a single day');
});

test('reports dispatch by kind and select daily sections only for permitted metrics', async () => {
  const mock = mockClient();
  mock.rows([clinic]);
  const ctx = { ...clinic, from: clinic.today, to: clinic.today };
  await expect(buildReport(mock.db, scope, { permissions: ['appointments.read', 'clinical.tasks'] }, 'daily', {}))
    .resolves.toEqual({ ...ctx, kind: 'daily', sections: [] });
  expect(metrics.dailyMetrics).toHaveBeenCalledWith(mock.db, scope, ctx, { appointments: true, revenue: false, tasks: true });
  for (const [kind, run] of [['operational', metrics.operationalMetrics], ['financial', metrics.financialMetrics],
    ['clinical', metrics.clinicalMetrics]] as const) {
    mock.rows([clinic]);
    await expect(buildReport(mock.db, scope, { permissions: [] }, kind, {})).resolves.toMatchObject({ kind });
    expect(run).toHaveBeenCalledWith(mock.db, scope, ctx);
  }
});

test('report CSV labels rows, formats monetary amounts, and omits private sections only in email', () => {
  const report: Report = { ...clinic, kind: 'financial', from: '2026-01-01', to: clinic.today, sections: [
    { title: 'Summary', columns: [{ key: 'metric', label: 'Metric' }, { key: 'balance', label: 'Balance', format: 'money' },
      { key: 'share', label: 'Share', format: 'percent' }, { key: 'count', label: 'Count' }],
      rows: [{ metric: 'Income', balance: -5, share: 15, count: 2 }, { label: 'Others', balance: '125' }, { method: 'Cash' },
        { provider: 'Staff' }, { patient: 'Pip' }, {}] },
    { title: 'Private', email: false, columns: [], rows: [] },
  ] };
  const csv = reportCsv(report);
  expect(csv).toContain('"Income","Income","-0.05","USD"');
  expect(csv).toContain('"Income","Income","15","%"');
  expect(csv).toContain('"Others","Balance","1.25","USD"');
  expect(csv).toContain('"6","Count","",""');
  expect(csv).toContain('"Private","","","",""');
  expect(reportCsv(report, true)).not.toContain('Private');
  expect(reportFilename(report)).toBe('financial-report-2026-01-01-to-2026-01-05.csv');
  expect(reportFilename({ ...report, from: report.to })).toBe('financial-report-2026-01-05.csv');
  expect(majorUnits(null)).toBeNull();
  expect(csvCell('one "quote"')).toBe('"one ""quote"""');
  expect(csvCell(' +total')).toBe('"\' +total"');
  expect(csvCell('\tword')).toBe('"\'\tword"');
});

test('clinic export preserves column order, CSV quoting and numeric values and audits counts', async () => {
  const mock = mockPool();
  mock.rows([]);
  mock.rows([{ source_id: 'client-1', name: '=label', email: "'=value", phone: null },
    { source_id: 'client-2', name: 'Plain', email: null, phone: 12345 }]);
  mock.rows([{ id: recordId }]);
  await expect(clinicCsv(staffId, 'clients')).resolves.toBe(
    `"source_id","name","email","phone"\r\n"client-1","'=label","''=value",""\r\n"client-2","Plain","","12345"\r\n`);
  expect(mock.query.mock.calls[1]?.[1]).toEqual(scope);
  expect(mock.query.mock.calls[2]?.[1]).toContainEqual({ kind: 'clients', rows: 2 });
  expect(decodeCsvCell("''=value")).toBe("'=value");
  expect(decodeCsvCell("'Plain")).toBe("'Plain");
  expect(decodeCsvCell('Plain')).toBe('Plain');
  expect(csvDateTime('b.starts_at')).toContain("b.starts_at AT TIME ZONE 'UTC'");
});

function reportingPool({ due = job, employee = admin, activeAttempt = true, updateCount = 1 }:
  { due?: typeof job; employee?: typeof admin; activeAttempt?: boolean; updateCount?: number } = {}) {
  const mock = mockPool();
  mock.query.mockImplementation(async (sql, params) => {
    if (sql.includes('WITH due AS')) return { rows: [due], rowCount: 1 };
    if (sql.includes('FROM identity.staff s JOIN')) return { rows: [employee], rowCount: 1 };
    if (sql.includes('SELECT 1 FROM reporting.subscription')) return { rows: [], rowCount: Number(activeAttempt) };
    if (sql.includes('INSERT INTO audit.event')) return { rows: [{ id: recordId }], rowCount: 1 };
    if (sql.includes('SET last_status=$6')) return { rows: [], rowCount: updateCount };
    if (sql.includes('FROM identity.location WHERE')) return { rows: [clinic], rowCount: 1 };
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql) || sql.includes('staff_permission_grant') ||
        sql.includes("claimed_at <")) return { rows: [], rowCount: 0 };
    throw new Error('Unexpected report worker query: ' + sql + String(params));
  });
  return mock;
}

test('report worker recovers interrupted delivery, and returns false when nothing is due', async () => {
  const mock = mockPool();
  mock.rows([]);
  mock.rows([{ ...job, kind: 'financial' }]);
  mock.rows([], 1);
  mock.rows([{ id: recordId }]);
  const send = vi.fn();
  await expect(deliverNextReport(send)).resolves.toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(mock.query.mock.calls[3]?.[1]).toContainEqual({ kind: 'financial', date: job.previous_day });
});

test.each([['daily', job.attempted_on], ['financial', job.previous_day]])('report worker sends %s for the correct day', async (kind, day) => {
  const mock = reportingPool({ due: { ...job, kind } });
  const send = vi.fn();
  await expect(deliverNextReport(send)).resolves.toBe(true);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: admin.email, filename: kind + '-report-' + day + '.csv' }));
  expect(mock.query).toHaveBeenCalledWith(expect.stringContaining('SET last_status=$6'), [...scope, staffId, kind, job.attempted_on, 'sent']);
});

test.each([{ ...admin, active: false }, { ...admin, email: 'invalid' }, { ...admin, role: 'receptionist' }])(
  'report worker skips staff without a valid recipient or permissions ($role, $active, $email)', async employee => {
    const mock = reportingPool({ employee });
    const send = vi.fn();
    await expect(deliverNextReport(send)).resolves.toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(mock.query.mock.calls.some(([, params]) => params?.at(-1) === 'skipped')).toBe(true);
  },
);

test('report worker abandons stale claims and records transport failures', async () => {
  reportingPool({ activeAttempt: false });
  const send = vi.fn().mockRejectedValue(new Error('unavailable'));
  await expect(deliverNextReport(send)).resolves.toBe(true);
  expect(send).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  const mock = reportingPool({ updateCount: 0 });
  await expect(deliverNextReport(send)).resolves.toBe(true);
  expect(send).toHaveBeenCalledOnce();
  expect(mock.query).toHaveBeenCalledWith('ROLLBACK');
  expect(mock.query.mock.calls.some(([, params]) => params?.at(-1) === 'failed')).toBe(true);
});
