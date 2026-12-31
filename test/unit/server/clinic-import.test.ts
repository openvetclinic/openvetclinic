import { afterEach, expect, test, vi } from 'vitest';
import { auditPermissionDenied } from '../../../server/auth.js';
import { clinicCsv } from '../../../server/clinic-export.js';
import { ClinicImportController } from '../../../server/clinic-import.js';
import { mockPool, mockRequest, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/auth.js'), async original => ({ ...await original(), auditPermissionDenied: vi.fn() }));
vi.mock(import('../../../server/clinic-export.js'), async original => ({ ...await original(), clinicCsv: vi.fn() }));

const c = new ClinicImportController(), req = mockRequest();
const user = staff({ permissions: ['clients.read', 'clients.write', 'catalog.manage', 'billing.write', 'appointments.book', 'appointments.status', 'reminders.manage'] });
const today = { today: '2026-05-04', currency: 'USD' };
const clients = 'source_id,name,email,phone\nc1,Owner,owner@example.test,5550100';
const patients = 'source_id,client_source_id,name,species,birth_date\np1,c1,Milo,dog,2020-01-01';
const catalog = 'source_id,code,description,kind,category,unit,unit_price_minor\ni1,EXAM,Exam,service,Consult,each,4000';
const opening_balances = 'source_id,client_source_id,as_of_date,amount_minor\nb1,c1,2026-05-04,500';
const appointments = 'source_id,patient_source_id,provider_email,type_id,starts_at,ends_at,reason,status\na1,p1,staff@example.test,exam,2026-05-04T10:00:00Z,2026-05-04T10:30:00Z,Exam,checked_in';
const reminders = 'source_id,appointment_source_id,channel,scheduled_at,template\nr1,a1,email,2026-05-03T09:00:00Z,Reminder';
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]); db.rows([]); db.rows([today]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('import permissions scope each dataset and CSV export prevents caching', async () => {
  await expect(c.apply(staff(), req, { source: 'Cutover', clients })).rejects.toThrow(/permission/);
  expect(auditPermissionDenied).toHaveBeenCalledWith(expect.anything(), 'clients.write', req.method, req.path);
  const r = mockResponse();
  const res = Object.assign(r.res, { attachment: vi.fn().mockReturnThis() });
  vi.mocked(clinicCsv).mockResolvedValue(clients);
  await c.export(user, req, 'clients', res);
  expect(r.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  expect(r.send).toHaveBeenCalledWith(clients);
  await expect(c.export(staff(), req, 'clients', res)).rejects.toThrow(/permission/);
  await expect(c.preview(user, req, { source: 'Cutover' })).rejects.toThrow(/at least one CSV data row/);
});

test('preview maps column names, reports rejected rows and skips previously imported source IDs', async () => {
  tx([], [], []);
  const mapped = await c.preview(user, req, { source: ' CUTOVER ', clients: 'Old ID,Full Name\na,A Owner',
    mapping: { clients: { source_id: 'Old ID', name: 'Full Name' } } });
  expect(mapped).toMatchObject({ can_apply: true, batch_id: null, clients: [{ status: 'ready', name: 'A Owner' }], created: { clients: 0 } });
  tx([{ kind: 'client', source_id: 'c1', live_client: recordId }], [], []);
  await expect(c.preview(user, req, { source: 'Cutover', clients, patients })).resolves.toMatchObject({
    can_apply: true, clients: [{ status: 'already imported' }], patients: [{ status: 'ready' }],
  });
  tx([], [], []);
  await expect(c.preview(user, req, { source: 'Cutover', clients: 'source_id,name\nc1,Owner\nc1,Duplicate', patients }))
    .resolves.toMatchObject({ can_apply: false, clients: [{ status: 'duplicate' }, { status: 'duplicate' }], patients: [{ status: 'rejected' }] });
  tx([], [], []);
  await expect(c.preview(user, req, { source: 'Cutover', clients, patients: patients.replace('2020-01-01', '2090-01-01') }))
    .resolves.toMatchObject({ patients: [{ status: 'rejected', messages: [expect.stringContaining('future')] }] });
  await expect(c.preview(user, req, { source: 'Cutover', clients: 'wrong,name\nc1,Owner' })).rejects.toThrow();
  tx([], [{ email: 'owner@example.test' }], []);
  await expect(c.apply(user, req, { source: 'Cutover', clients })).rejects.toThrow(/No records were written/);
});

test('apply links all dataset rows atomically and translates concurrent record conflicts', async () => {
  const db = tx([], [], [], [], [], [{ id: user.id, email: user.email }], [{ id: 'exam', is_telemedicine: false }], [], [], [{ id: relatedId }]);
  const result = await c.apply(user, req, { source: 'Cutover', clients, patients, catalog, opening_balances, appointments, reminders });
  expect(result).toMatchObject({ can_apply: true, batch_id: relatedId, created: { clients: 1, patients: 1, catalog: 1,
    opening_balances: 1, appointments: 1, reminders: 1 } });
  const sql = db.query.mock.calls.map(([statement]) => statement);
  for (const table of ['registry.client', 'registry.patient', 'billing.catalog_item', 'billing.opening_balance', 'scheduling.appointment', 'scheduling.reminder']) {
    expect(sql.some(statement => statement.includes('INSERT INTO ' + table))).toBe(true);
  }
  tx().reject({ code: '23505' });
  await expect(c.apply(user, req, { source: 'Cutover', clients })).rejects.toThrow(/records changed during the import/);
  tx().reject(new Error('offline')); await expect(c.preview(user, req, { source: 'Cutover', clients })).rejects.toThrow('offline');
});

test('valid bundles resolve current and imported catalog codes and preserve historical booking references', async () => {
  const components = '[{"code":"EXAM","quantity":1},{"code":"existing","quantity":2}]';
  const bundled = catalog.replace('unit_price_minor', 'unit_price_minor,bundle_components').replace('4000', '4000,') +
    '\ni2,PACKAGE,Exam package,bundle,Consult,bundle,,"' + components.replaceAll('"', '""') + '"';
  const db = tx([], [], [], [{ id: recordId, code: 'existing', kind: 'product' }], [], [{ id: user.id, email: user.email }],
    [{ id: 'exam', is_telemedicine: true }], [], [{ id: relatedId }]);
  const result = await c.apply(user, req, { source: 'cutover', clients, patients, catalog: bundled, opening_balances,
    appointments: appointments.replace('10:00:00Z', '10:00:00.123456Z').replace('checked_in', 'cancelled'), reminders });
  expect(result.created).toMatchObject({ catalog: 2, reminders: 1, appointments: 1 });
  const mapping = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.bundle_component'))?.[1];
  expect(mapping?.slice(3)).toEqual([[expect.any(String), recordId], [1, 2]]);
  const booking = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO scheduling.appointment ('))?.[1];
  expect(booking?.slice(7)).toEqual(['2026-05-04T10:00:00.123456Z', '2026-05-04T10:30:00.000000Z', 'Exam', 'cancelled', expect.any(String)]);
});

test('preview diagnoses structural CSV errors and invalid, unresolved or duplicate rows across datasets', async () => {
  const preview = (data: object) => c.preview(user, req, { source: 'Cutover', ...data });
  await expect(preview({ clients: 'source_id,name,name\na,A,A' })).rejects.toThrow(/unique and nonblank/);
  await expect(preview({ clients, mapping: { clients: { extra: 'name' } } })).rejects.toThrow(/unknown destination field/);
  await expect(preview({ clients, mapping: { clients: { name: 'source_id' } } })).rejects.toThrow(/one destination field/);
  tx([], [], []);
  const malformed = await preview({ clients: 'source_id,name,email\na,Owner\nb,Owner,invalid' });
  expect(malformed.clients).toMatchObject([{ messages: [expect.stringContaining('Column count')] }, { status: 'rejected' }]);
  tx([], [], []);
  const duplicated = await preview({ clients: clients + '\nc2,Owner,another@example.test,5550101',
    reminders });
  expect(duplicated.clients.map(row => row.status)).toEqual(['duplicate', 'duplicate']);
  expect(duplicated.reminders[0].messages).toEqual([expect.stringContaining('does not resolve')]);
  tx([], [], []);
  const missing = await preview({ opening_balances, appointments });
  expect(missing.opening_balances[0].status).toBe('rejected');
  expect(missing.appointments[0].messages).toEqual(expect.arrayContaining([
    expect.stringContaining('Pet source ID'), expect.stringContaining('Provider email'), expect.stringContaining('Appointment type'),
  ]));
  tx([], [], [], []);
  const bundle = catalog.replace('unit_price_minor', 'unit_price_minor,bundle_components').replace('4000', '4000,') +
    '\ni2,PACKAGE,Exam package,bundle,Consult,bundle,,bad JSON';
  expect((await preview({ catalog: bundle })).catalog[1].messages).toEqual([expect.stringContaining('JSON array')]);
});

test('preview flags overlapping appointments and duplicate balances and reminders', async () => {
  const staffRows = [{ id: user.id, email: user.email }];
  const types = [{ id: 'exam', is_telemedicine: false }];
  tx([], [], [], [], staffRows, types, []);
  const duplicates = await c.preview(user, req, { source: 'Cutover', clients, patients,
    opening_balances: opening_balances + '\nb2,c1,2026-05-04,500',
    appointments: appointments + '\n' + appointments.split('\n')[1].replace('a1,', 'a2,') });
  expect(duplicates.opening_balances.map(row => row.messages)).toEqual(Array(2).fill([expect.stringContaining('more than once')]));
  expect(duplicates.appointments.map(row => row.messages)).toEqual(Array(2).fill([expect.stringContaining('overlaps another')]));
  tx([], [], [], staffRows, types, [], []);
  const repeats = await c.preview(user, req, { source: 'Cutover', clients, patients, appointments,
    reminders: reminders + '\n' + reminders.split('\n')[1].replace('r1,', 'r2,') });
  expect(repeats.reminders.map(row => row.messages)).toEqual(Array(2).fill([expect.stringContaining('more than once')]));
});

test('preview rejects duplicate catalog codes and bundles with repeated or unknown components', async () => {
  const jsonCell = (codes: string[]) => '"' + JSON.stringify(codes.map(code => ({ code, quantity: 1 }))).replaceAll('"', '""') + '"';
  const csv = catalog.replace('unit_price_minor', 'unit_price_minor,bundle_components').replace('4000', '4000,') +
    '\ni2,EXAM,Duplicate,service,Consult,each,1000,\ni3,EXISTING,Existing,product,Stock,each,1000,' +
    '\ni4,PACK,Exam package,bundle,Consult,bundle,,' + jsonCell(['missing', 'missing']) +
    '\ni5,SERVICE,Exam service,service,Consult,exam,1000,' + jsonCell(['EXAM']);
  tx([], [], [], [{ id: recordId, code: 'existing', kind: 'product' }]);
  const result = await c.preview(user, req, { source: 'Cutover', catalog: csv });
  expect(result.catalog.map(row => row.status)).toEqual(['duplicate', 'duplicate', 'duplicate', 'rejected', 'rejected']);
  expect(result.catalog[3].messages).toEqual(expect.arrayContaining([expect.stringContaining('distinct'), expect.stringContaining('must resolve')]));
  expect(result.catalog[4].messages).toEqual([expect.stringContaining('Only bundles')]);
});
