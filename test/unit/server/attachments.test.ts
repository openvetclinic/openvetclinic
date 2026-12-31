import { afterEach, expect, test, vi } from 'vitest';
import { attachmentInput, AttachmentsController, decodePayload } from '../../../server/attachments.js';
import { scope } from '../../../server/db.js';
import { mockPool, mockResponse, recordId, relatedId, staff, staffId } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const pdf = Buffer.from('%PDF-1.7');
const input = { category: 'pdf', title: 'Clinical summary', file_name: 'résumé (1).pdf',
  mime_type: 'application/pdf', content_base64: pdf.toString('base64') };
const user = staff();
const controller = new AttachmentsController();

test('attachment payloads validate canonical base64, filename and type signatures', () => {
  for (const [mime, data] of [['image/jpeg', Buffer.from([255, 216, 255])],
    ['image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])], ['image/webp', Buffer.from('RIFF0000WEBP')],
    ['application/pdf', pdf], ['application/dicom', Buffer.concat([Buffer.alloc(128), Buffer.from('DICM!')])]] as const) {
    expect(decodePayload(data.toString('base64'), mime)).toEqual(data);
    expect(() => decodePayload(Buffer.from('invalid').toString('base64'), mime)).toThrow('declared file type');
  }
  expect(() => decodePayload(Buffer.from('RIFF0000XXXX').toString('base64'), 'image/webp')).toThrow('declared file type');
  for (const value of ['', 'Zg', Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64')]) {
    expect(() => decodePayload(value, 'application/pdf')).toThrow('valid base64');
  }
  expect(attachmentInput.safeParse({ ...input, file_name: '../summary.pdf' }).success).toBe(false);
});

test('attachment listing and uploads scope patient records and inherit lab appointment linkage', async () => {
  const db = mockPool();
  const row = { id: relatedId };
  const patient = { id: recordId };
  for (const appointment of [undefined, relatedId]) {
    db.rows([]); db.rows([patient]);
    if (appointment) db.rows([{ visit_id: null }]);
    db.rows(appointment ? [row] : []); db.rows([row]); db.rows([]);
    await expect(controller.list(user, recordId, appointment)).resolves.toEqual(appointment ? [row] : []);
    expect(db.query.mock.calls.at(-3)?.[1]).toEqual([...scope, recordId, appointment ?? null]);
  }
  db.rows([]); db.rows([patient]); db.rows([row]); db.rows([row]); db.rows([]);
  await expect(controller.upload(user, recordId, input)).resolves.toEqual(row);
  expect(db.query.mock.calls.at(-3)?.[1]?.slice(2, 6)).toEqual([recordId, null, null, undefined]);
  db.rows([]); db.rows([patient]); db.rows([{ appointment_id: relatedId, visit_id: staffId }]);
  db.rows([{ appointment_id: relatedId }]); db.rows([row]); db.rows([row]); db.rows([]);
  await expect(controller.upload(user, recordId, { ...input, lab_order_id: relatedId })).resolves.toEqual(row);
  expect(db.query.mock.calls.at(-3)?.[1]?.slice(2, 6)).toEqual([recordId, relatedId, staffId, relatedId]);
  db.rows([]); db.rows([patient]); db.rows([{ appointment_id: relatedId, visit_id: null }]); db.rows([{ visit_id: null }]);
  await expect(controller.upload(user, recordId, { ...input, lab_order_id: relatedId, appointment_id: staffId }))
    .rejects.toThrow('lab order does not belong');
});

test('attachment content includes safe disposition and bytes, and deletion rejects an absent record', async () => {
  const db = mockPool();
  const response = mockResponse();
  const setHeader = vi.fn();
  response.res.setHeader = setHeader;
  db.rows([]); db.rows([input]); db.rows([{ id: relatedId }]); db.rows([]);
  const file = await controller.content(user, recordId, relatedId, response.res);
  expect(file.getHeaders()).toMatchObject({ type: 'application/pdf',
    disposition: `inline; filename="r_sum_ (1).pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%281%29.pdf` });
  const pieces = [];
  for await (const piece of file.getStream()) pieces.push(piece);
  expect(Buffer.concat(pieces)).toEqual(pdf);
  expect(setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
  db.rows([]); db.rows([{ id: relatedId }]); db.rows([{ id: relatedId }]); db.rows([]);
  await expect(controller.delete(user, recordId, relatedId)).resolves.toEqual({ id: relatedId });
  await expect(controller.delete(user, recordId, relatedId)).rejects.toThrow('Attachment not found');
});
