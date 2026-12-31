import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ClinicalExportController, SharedRecordController } from '../../../server/clinical-export.js';
import { publicMessageOrigin } from '../../../server/appointment-message-links.js';
import { recordCommunication } from '../../../server/communications.js';
import { clinicalPdf } from '../../../server/pdf.js';
import { clinicalEmailProvider } from '../../../server/reminder-providers.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/appointment-message-links.js'), async original => ({ ...await original(), publicMessageOrigin: vi.fn() }));
vi.mock(import('../../../server/communications.js'), async original => ({ ...await original(), recordCommunication: vi.fn() }));
vi.mock(import('../../../server/pdf.js'), async original => ({ ...await original(), clinicalPdf: vi.fn() }));
vi.mock(import('../../../server/reminder-providers.js'), async original => ({ ...await original(), clinicalEmailProvider: vi.fn() }));

const c = new ClinicalExportController(), publicRecord = new SharedRecordController(), user = staff();
const patient = { patient: '<Milo>', clinic: 'Clinic & Co', client_id: relatedId, time_zone: 'UTC' };
const file = { id: relatedId, title: 'Chart <archived>' };
const snapshot = Buffer.from('fixture PDF');
const share = { id: relatedId, patient_id: recordId, expires_at: new Date('2026-05-11T10:00:00Z'),
  message: '<Patient chart>', date_from: null, date_to: null };
const recipient_email = 'owner@example.test';
const contact = { patient_id: recordId, client_id: relatedId, recipient_email };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
function response() {
  const mock = mockResponse();
  return { ...mock, res: Object.assign(mock.res, { attachment: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() }) };
}
beforeEach(() => { vi.mocked(clinicalPdf).mockResolvedValue(snapshot); vi.stubEnv('APPOINTMENT_MESSAGE_KEY', ''); });
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

test('downloads date-filtered JSON and PDF; nested and blank fields are formatted in the PDF', async () => {
  const r = response(), range = { from: '2026-05-01', to: '2026-05-04' };
  const fields = { category: 'condition', weight_kg: 12, SOAP: 'line one\nline two', nested: { code_value: 'x' },
    alerts: [{ detail: 'alert' }], empty: {}, blank: '', absent: null, unset: undefined };
  const db = tx([], [patient], [{ date: range.from, title: 'Exam', fields }]);
  await c.download(user, recordId, 'pdf', range, r.res);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('WITH encounters'))?.[1]?.slice(-3)).toEqual([range.from, range.to, 'UTC']);
  expect(clinicalPdf).toHaveBeenCalledWith('Clinical record export', expect.arrayContaining(['Weight (kg): 12', 'line two', 'Code value: x', 'Detail: alert']));
  expect(r.send).toHaveBeenCalledWith(snapshot);
  tx([], [patient], []);
  await c.download(user, recordId, 'json', {}, r.res);
  expect(r.res.json).toHaveBeenCalledWith(expect.objectContaining({ patient, records: [], range: { from: null, to: null } }));
  await expect(c.download(user, recordId, 'json', { from: range.to, to: range.from }, r.res)).rejects.toThrow(/start date/);
  tx([], []); await expect(c.download(user, recordId, 'json', {}, r.res)).rejects.toThrow(/Patient/);
});

test('share creation handles link-only, sent and unconfirmed delivery without losing the snapshot', async () => {
  const email = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('offline'));
  for (const status of ['link_only', 'sent', 'unconfirmed']) {
    const sending = status !== 'link_only';
    if (sending) {
      vi.mocked(clinicalEmailProvider).mockReturnValueOnce(email);
      vi.mocked(publicMessageOrigin).mockReturnValueOnce('https://clinic.example.test');
      vi.stubEnv('APPOINTMENT_MESSAGE_KEY', 'test-only fixture key');
    }
    const db = tx([patient], [file], [patient], [], [share], [], [], [], [contact], [], [], [contact], [{ ...share, status }]);
    const result = await c.share(user, recordId, { recipient_email, attachment_ids: [file.id, file.id] });
    expect(result).toMatchObject({ status, email_sent: status === 'sent', share_url: expect.stringContaining('/shared-records/') });
    expect(db.direct.query.mock.lastCall?.[1]?.at(-1)).toBe(status);
    expect(recordCommunication).toHaveBeenLastCalledWith(db.db, user.id,
      expect.objectContaining({ delivery_status: { link_only: 'logged', sent: 'sent', unconfirmed: 'failed' }[status] }));
    if (!sending) {
      const token = result.share_url.split('/').at(-1)!;
      const r = response();
      tx([share], [patient], [file]);
      await publicRecord.page(token, r.res);
      expect(r.send.mock.lastCall?.[0]).toContain('Chart &lt;archived&gt;');
      expect(r.send.mock.lastCall?.[0]).toContain('&lt;Patient chart&gt;');
      expect(r.res.setHeader).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
      tx([{ ...share, date_from: '2026-05-01', date_to: '2026-05-04', message: '' }], [patient], []);
      await publicRecord.page(token, r.res);
      expect(r.send.mock.lastCall?.[0]).toContain('2026-05-01 through 2026-05-04');
      tx([share], [{ summary_pdf: snapshot }]);
      expect((await publicRecord.summary(token, r.res)).getHeaders().type).toBe('application/pdf');
      tx([share], [{ file_name: 'chart.txt', mime_type: 'text/plain', content_base64: 'Y2hhcnQ=' }]);
      expect((await publicRecord.attachment(token, file.id, r.res)).getHeaders().type).toBe('text/plain');
      await expect(publicRecord.attachment(token, 'invalid', r.res)).rejects.toThrow(/Attachment not found/);
      tx([]); await expect(publicRecord.summary(token, r.res)).rejects.toThrow(/Share not found/);
    }
  }
  expect(email).toHaveBeenCalledTimes(2);
  expect(clinicalPdf).toHaveBeenLastCalledWith('Clinical record export', expect.arrayContaining(['No clinical records in this date range.']));
});

test('shares list and revoke, rejecting missing origins, invalid links and out-of-scope attachments', async () => {
  tx([patient], [share]); await expect(c.listShares(recordId)).resolves.toEqual([share]);
  tx([share]); await expect(c.revoke(user, recordId, share.id)).resolves.toEqual(share);
  tx(); await expect(c.revoke(user, recordId, share.id)).rejects.toThrow(/Active share/);
  vi.mocked(clinicalEmailProvider).mockReturnValueOnce(vi.fn());
  await expect(c.share(user, recordId, { recipient_email })).rejects.toThrow(/public message origin/);
  tx([patient]); await expect(c.share(user, recordId, { recipient_email, attachment_ids: [file.id] })).rejects.toThrow(/belonging to this patient/);
  await expect(publicRecord.summary('invalid', response().res)).rejects.toThrow(/Share not found/);
  tx([share]); await expect(publicRecord.summary('A'.repeat(43) + '.' + 'B'.repeat(43), response().res)).rejects.toThrow(/Share not found/);
});
