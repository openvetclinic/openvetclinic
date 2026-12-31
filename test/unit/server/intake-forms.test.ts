import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ownerBlock, ownerContact, recordCommunication, sendOwnerMessage } from '../../../server/communications.js';
import { IntakeFormsController, listIntakeForms } from '../../../server/intake-forms.js';
import { mockClient, mockPool, mockRequest, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/communications.js'), async original => ({
  ...await original(), ownerContact: vi.fn(), ownerBlock: vi.fn(), recordCommunication: vi.fn(), sendOwnerMessage: vi.fn(),
}));
const controller = new IntakeFormsController();
const user = staff({ permissions: ['clinical.read', 'appointments.book'] });
const form = { id: relatedId, form_type: 'new_client', title: 'New client form', appointment_id: recordId,
  visit_id: null, expires_at: new Date('2099-05-05T00:00:00Z'), starts_at: new Date('2099-05-04T10:00:00Z'),
  time_zone: 'UTC', patient_name: 'Milo <Junior>' };
const contact = { appointment_status: 'booked', visit_id: null, patient_id: relatedId, client_id: user.id,
  email: 'owner@example.test', phone: '+15551234567', clinic: 'Clinic' } as Awaited<ReturnType<typeof ownerContact>>;
const body = { submitted_by_name: 'Alex', phone: '555-0100', visit_reason: 'Annual visit' };
const req = (format: 'html' | 'json') => Object.assign(mockRequest(), { accepts: () => format, is: () => false });
const response = () => {
  const fixture = mockResponse();
  return { ...fixture, res: Object.assign(fixture.res, { json: vi.fn() }) };
};
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true });
  db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
async function issue(channel = 'link') {
  tx([form]);
  return controller.create(user, recordId, { form_type: form.form_type, channel });
}

beforeEach(() => {
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', 'https://clinic.example.test');
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', 'intake-fixture-key-only-for-tests');
  vi.mocked(ownerContact).mockResolvedValue(contact);
  vi.mocked(ownerBlock).mockReturnValue(undefined);
  vi.mocked(recordCommunication).mockResolvedValue({ delivery_status: 'logged' } as Awaited<ReturnType<typeof recordCommunication>>);
  vi.mocked(sendOwnerMessage).mockResolvedValue({ delivery_status: 'sent' } as Awaited<ReturnType<typeof sendOwnerMessage>>);
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllEnvs(); });

test('intake lists response data only for clinical staff and supports submitted-only filtering', async () => {
  const client = mockClient();
  client.rows([form]);
  await expect(listIntakeForms(client.db, { visitId: recordId }, true)).resolves.toEqual([form]);
  expect(client.query.mock.lastCall?.[1]?.slice(-2)).toEqual([recordId, true]);
  const db = tx();
  await expect(controller.list(staff(), { appointmentId: recordId })).resolves.toEqual([]);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('FROM clinical.intake_form_requests'))?.[0]).not.toContain('f.responses');
  tx([form]);
  await expect(controller.list(user, { patientId: relatedId })).resolves.toEqual([form]);
  expect(() => controller.list(staff(), {})).toThrow(/Select an appointment/);
});

test('requests can be logged or sent and cannot be created for blocked contacts or closed appointments', async () => {
  await expect(issue()).resolves.toMatchObject({ link: expect.stringContaining('https://clinic.example.test/api/v1/intake/'), delivery_status: 'logged' });
  for (const channel of ['email', 'sms']) {
    await expect(issue(channel)).resolves.toMatchObject({ delivery_status: 'sent' });
    expect(sendOwnerMessage).toHaveBeenLastCalledWith(expect.anything(), user.id, contact, channel, 'intake_invite', expect.any(String), expect.any(String));
  }
  vi.mocked(ownerContact).mockResolvedValueOnce({ ...contact, appointment_status: 'cancelled' });
  await expect(issue()).rejects.toThrow(/cannot accept/);
  vi.mocked(ownerBlock).mockReturnValueOnce('Owner messages are suppressed for deceased patients.');
  await expect(issue()).rejects.toThrow(/suppressed for deceased patients/);
  tx([{ id: relatedId, status: 'revoked' }]);
  await expect(controller.revoke(user, relatedId)).resolves.toMatchObject({ status: 'revoked' });
  tx();
  await expect(controller.revoke(user, relatedId)).rejects.toThrow(/active intake link/);
});

test('public views render escaped fields, handle missing forms and submit safely in HTML and JSON', async () => {
  const token = (await issue()).link.split('/').at(-1)!;
  const html = response();
  tx([form]);
  await controller.get(token, req('html'), html.res);
  expect(html.send).toHaveBeenLastCalledWith(expect.stringContaining('Milo &lt;Junior&gt;'));
  const json = response();
  tx([form]);
  await controller.get(token, req('json'), json.res);
  expect(json.res.json).toHaveBeenCalledWith(expect.objectContaining({ form_type: 'new_client', fields: expect.any(Array) }));
  tx();
  await controller.get('invalid', req('html'), html.res);
  expect(html.status).toHaveBeenLastCalledWith(404);
  tx();
  await expect(controller.get(token, req('json'), json.res)).rejects.toThrow(/expired/);
  tx([], [form]);
  await controller.submit(token, { submitted_by_name: '<Alex>' }, req('html'), html.res);
  expect(html.status).toHaveBeenLastCalledWith(400);
  expect(html.send).toHaveBeenLastCalledWith(expect.stringContaining('&lt;Alex&gt;'));
  const db = tx([], [form], [{ id: relatedId }]);
  await controller.submit(token, body, req('json'), json.res);
  expect(json.status).toHaveBeenLastCalledWith(201);
  expect(db.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE clinical.intake'))?.[1]?.at(-1))
    .toBe('Phone number: 555-0100\nReason for this visit: Annual visit');
  tx([], [form], [{ id: relatedId }]);
  await controller.submit(token, body, req('html'), html.res);
  expect(html.send).toHaveBeenLastCalledWith(expect.stringContaining('Intake form submitted'));
  tx([], [form], []);
  await controller.submit(token, body, req('html'), html.res);
  expect(html.status).toHaveBeenLastCalledWith(404);
  tx([], [form], []);
  await expect(controller.submit(token, body, req('json'), json.res)).rejects.toThrow(/expired/);
});

test('intake permits local defaults but requires a configured origin and key off loopback', async () => {
  vi.stubEnv('HOST', '127.0.0.1');
  vi.stubEnv('PORT', '3456');
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', undefined);
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', undefined);
  await expect(issue()).resolves.toMatchObject({ link: expect.stringContaining('http://127.0.0.1:3456/') });
  vi.stubEnv('HOST', '0.0.0.0');
  await expect(issue()).rejects.toThrow(/ORIGIN/);
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', 'https://clinic.example.test');
  await expect(issue()).rejects.toThrow(/KEY/);
});
