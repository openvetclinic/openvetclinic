import { EventEmitter } from 'node:events';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request } from 'node:https';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ImagingController, PacsSettingsController, PatientImagingController } from '../../../server/imaging.js';
import { resolvePublicDestination } from '../../../server/webhooks.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock('node:https', () => ({ request: vi.fn() }));
vi.mock('node:http', async original => ({ ...await original<typeof import('node:http')>(), request: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));
vi.mock(import('../../../server/webhooks.js'), async original => ({ ...await original(), resolvePublicDestination: vi.fn() }));

const settings = new PacsSettingsController(), imaging = new ImagingController(), patient = new PatientImagingController();
const user = staff(), config = { enabled: true, base_url: 'https://pacs.example.test/dicom/', auth_type: 'none', username: '', secret_encrypted: null };
const dicom = Buffer.concat([Buffer.alloc(128), Buffer.from('DICMx')]);
const study = {
  '0020000D': { Value: ['1.2.3'] }, '00080020': { Value: ['20260504'] }, '00080060': { Value: ['DX'] },
  '00100010': { Value: [{ Alphabetic: 'Milo^Pet' }] }, '00080050': { Value: ['A12'] },
};
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
function network(statusCode: number, body: string | Buffer = '', type = 'application/dicom+json', transport = request) {
  vi.mocked(transport).mockImplementationOnce(((_url: unknown, options: { lookup: (host: string, options: object,
    cb: (error: Error | null, address: string, family: number) => void) => void }, cb: (r: unknown) => void) => {
    const resolved = vi.fn(); options.lookup('pacs.example.test', {}, resolved);
    expect(resolved).toHaveBeenCalledWith(null, expect.any(String), expect.any(Number));
    const r = Object.assign(new EventEmitter(), { statusCode, headers: { 'content-type': type }, destroy: vi.fn() });
    return Object.assign(new EventEmitter(), { end() { cb(r); r.emit('data', Buffer.from(body)); r.emit('end'); } });
  }) as typeof request);
}
beforeEach(() => { vi.mocked(resolvePublicDestination).mockResolvedValue([{ address: '192.0.2.10', family: 4 }]); vi.stubEnv('PACS_ALLOW_PRIVATE_NETWORK', ''); });
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

test('PACS configuration validates endpoint and credentials and exposes no stored secret', async () => {
  tx(); await expect(settings.read()).resolves.toMatchObject({ enabled: false, has_secret: false });
  await expect(settings.test()).rejects.toThrow(/Save the PACS settings/);
  await expect(settings.save(user, { ...config, base_url: 'invalid' })).rejects.toThrow(/DICOMweb root/);
  await expect(settings.save(user, { ...config, base_url: 'http://pacs.example.test' })).rejects.toThrow(/Use an HTTPS/);
  await expect(settings.save(user, { ...config, base_url: '' })).rejects.toThrow(/before enabling/);
  await expect(settings.save(user, { ...config, auth_type: 'basic' })).rejects.toThrow(/username/);
  tx([], [config]); await expect(settings.save(user, { ...config, auth_type: 'bearer' })).rejects.toThrow(/password or token/);
  const db = tx([], [config], [config]);
  const saved = await settings.save(user, { ...config, base_url: config.base_url + '/' });
  expect(saved).toMatchObject({ enabled: true, base_url: config.base_url, has_secret: false });
  expect(saved).not.toHaveProperty('secret_encrypted');
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO integrations.pacs_config'))?.[1]?.[3]).toBe(config.base_url);
  db.direct.rows([config]); network(204); await expect(settings.test()).resolves.toEqual({ ok: true });
});

test('PACS credentials round-trip for configured auth and private HTTP is allowed only for private destinations', async () => {
  vi.stubEnv('PACS_ENCRYPTION_KEY', 'test-only PACS fixture');
  const credential = 'fixture-password';
  for (const auth_type of ['basic', 'bearer']) {
    const input = { ...config, auth_type, username: auth_type === 'basic' ? 'reader' : '' };
    const db = tx([], [config], [{ ...input, secret_encrypted: 'nonempty' }]);
    await expect(settings.save(user, { ...input, secret: credential })).resolves.toMatchObject({ has_secret: true });
    const secret = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO integrations.pacs_config'))?.[1]?.[6];
    expect(secret).toMatch(/^enc:v1:/);
    const stored = { ...input, secret_encrypted: secret };
    const kept = tx([], [stored], [stored]);
    await expect(settings.save(user, input)).resolves.toMatchObject({ has_secret: true });
    expect(kept.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO integrations.pacs_config'))?.[1]?.[6]).toBe(secret);
    kept.direct.rows([stored]);
    network(200);
    await expect(settings.test()).resolves.toEqual({ ok: true });
    const header = auth_type === 'basic' ? 'Basic ' + Buffer.from('reader:' + credential).toString('base64') : 'Bearer ' + credential;
    expect(vi.mocked(request).mock.lastCall?.[1]).toMatchObject({ headers: { Authorization: header } });
    kept.direct.rows([{ ...stored, secret_encrypted: 'invalid' }]); await expect(settings.test()).rejects.toThrow(/credential cannot be read/);
  }
  vi.stubEnv('PACS_ALLOW_PRIVATE_NETWORK', '1');
  const db = tx();
  const lan = { ...config, base_url: 'http://pacs.example.test/' };
  db.direct.rows([lan]); db.direct.rows([lan]); db.direct.rows([lan]);
  vi.mocked(lookup as (host: string, options: { all: true }) => Promise<{ address: string; family: number }[]>)
    .mockResolvedValueOnce([{ address: '10.0.0.2', family: 4 }])
    .mockResolvedValueOnce([{ address: '::1', family: 6 }]).mockResolvedValueOnce([{ address: '192.0.2.10', family: 4 }]);
  network(204, '', 'application/dicom+json', httpRequest); network(204, '', 'application/dicom+json', httpRequest);
  await expect(settings.test()).resolves.toEqual({ ok: true });
  await expect(settings.test()).resolves.toEqual({ ok: true });
  await expect(settings.test()).rejects.toThrow(/private network/);
  const unavailable = tx(); unavailable.direct.rows([config]); unavailable.direct.rows([config]);
  vi.mocked(resolvePublicDestination).mockRejectedValueOnce(new Error('offline'));
  await expect(settings.test()).rejects.toThrow(/could not be reached/);
  network(200, Buffer.alloc(4 * 1024 * 1024 + 1));
  await expect(settings.test()).rejects.toThrow(/could not be reached/);
});

test('study search filters invalid dataset IDs and distinguishes no results from upstream errors', async () => {
  await expect(imaging.search(user, {})).rejects.toThrow(/Enter a patient name/);
  tx(); await expect(imaging.search(user, { patient_id: '123' })).rejects.toThrow(/No PACS/);
  const db = tx([study]); db.direct.rows([config]); db.direct.rows([config]);
  await expect(imaging.worklist(user)).resolves.toEqual([study]);
  await expect(imaging.status()).resolves.toEqual({ pacs: true });
  network(200, JSON.stringify([study, { '0020000D': { Value: ['not a UID'] } }]));
  await expect(imaging.search(user, { patient_name: 'Mi*lo', patient_id: '123', accession_number: 'A12', study_date: '2026-05-04' }))
    .resolves.toEqual([expect.objectContaining({ study_instance_uid: '1.2.3', study_date: '2026-05-04', patient_name: 'Milo Pet', modality: 'DX' })]);
  expect(String(vi.mocked(request).mock.calls.at(-1)?.[0])).toContain('PatientName=*Milo*');
  for (const [code, payload, message] of [[204, '', null], [200, '{', /did not return DICOMweb JSON/], [503, '', /HTTP 503/]] as const) {
    const ctl = tx(); ctl.direct.rows([config]); network(code, payload);
    const result = imaging.search(user, { patient_id: '123' });
    if (message) await expect(result).rejects.toThrow(message); else await expect(result).resolves.toEqual([]);
  }
});

test('patient work orders and study links use patient-scoped writes and distinguish conflicts', async () => {
  const item = { id: relatedId };
  tx([item], [item], []); await expect(patient.list(user, recordId)).resolves.toEqual({ orders: [item], studies: [] });
  tx([item], [item]); await expect(patient.order(user, recordId, { modality: 'DX', description: 'Chest' })).resolves.toEqual(item);
  tx([item]); await expect(patient.cancel(user, recordId, relatedId)).resolves.toEqual(item);
  tx(); await expect(patient.cancel(user, recordId, relatedId)).rejects.toThrow();
  const link = (extra = {}) => patient.link(user, recordId, { study_instance_uid: '1.2.3', ...extra });
  const missing = tx(); missing.direct.rows([config]); network(204);
  await expect(link()).rejects.toThrow();
  const linked = tx([item], [item], [item]); linked.direct.rows([config]); network(200, JSON.stringify([study]));
  await expect(link({ order_id: relatedId })).resolves.toEqual(item);
  const duplicate = tx([item], []); duplicate.direct.rows([config]); network(200, JSON.stringify([study]));
  await expect(link()).rejects.toThrow(/already linked/);
  tx([{ order_id: null }]); await expect(patient.unlink(user, recordId, relatedId)).resolves.toEqual(item);
  const reopen = tx([{ order_id: recordId }]); await expect(patient.unlink(user, recordId, relatedId)).resolves.toEqual(item);
  expect(reopen.query.mock.calls.some(([sql]) => sql.includes("status='requested'"))).toBe(true);
});

test('linked instances are sorted and image retrieval falls back to stored transfer syntax', async () => {
  const row = { study_instance_uid: '1.2.3' };
  const db = tx();
  db.direct.rows([row]); db.direct.rows([config]);
  const entry = (series: string, sop: string, number: number) => ({
    '0020000E': { Value: [series] }, '00080018': { Value: [sop] }, '00200013': { Value: [number] },
  });
  network(200, JSON.stringify([entry('1.2', '1.2.4', 2), entry('1.2', '1.2.3', 1), entry('bad', '1.3', 1), entry('1.1', '1.1.1', 0)]));
  expect((await patient.instances(recordId, relatedId)).map(r => r.sop_uid)).toEqual(['1.1.1', '1.2.3', '1.2.4']);
  const res = Object.assign(mockResponse().res, { setHeader: vi.fn() });
  const load = () => patient.instance(user, recordId, relatedId, '1.2', '1.2.3', res);
  for (const type of ['application/dicom', 'multipart/related; boundary=fixture']) {
    const d = tx(); d.direct.rows([row]); d.direct.rows([config]);
    if (type.startsWith('multipart')) network(406);
    const body = type.startsWith('multipart') ? Buffer.concat([Buffer.from('--fixture\r\nContent-Type: application/dicom\r\n\r\n'), dicom, Buffer.from('\r\n--fixture--')]) : dicom;
    network(200, body, type);
    expect((await load()).getHeaders().type).toBe('application/dicom');
  }
  const bad = tx(); bad.direct.rows([row]); bad.direct.rows([config]); network(200, 'invalid', 'multipart/related; boundary=fixture');
  await expect(load()).rejects.toThrow(/did not return this image/);
});
