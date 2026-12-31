import { afterEach, expect, test, vi } from 'vitest';
import { CommunicationsController, ownerBlock, sendOwnerMessage } from '../../../server/communications.js';
import { scope } from '../../../server/db.js';
import { reminderProviders } from '../../../server/reminder-providers.js';
import { mockClient, mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/reminder-providers.js'), () => ({ reminderProviders: vi.fn() }));
const email = vi.fn();
const sms = vi.fn();
const user = staff();
const controller = new CommunicationsController();
const contact = { patient_id: recordId, client_id: relatedId, appointment_id: relatedId, visit_id: null, patient: 'Pip', deceased: false,
  current_owner: true, appointment_status: 'booked', clinic: 'Test Clinic', email: 'owner@example.test', phone: '+13125550123',
  logo: null, primary: null, sidebar: null, accent: null, email_allowed: true, sms_allowed: true };
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('owner messages enforce medical, ownership and channel consent restrictions', async () => {
  const db = mockClient({ auditRows: true });
  expect(ownerBlock(contact)).toBeUndefined();
  expect(ownerBlock({ ...contact, deceased: true })).toMatch(/deceased/);
  expect(ownerBlock({ ...contact, current_owner: false })).toMatch(/no longer registered/);
  await expect(sendOwnerMessage(db.db, user.id, { ...contact, email_allowed: false }, 'email', 'status_update', 'Ready')).rejects.toThrow(/Email consent/);
  await expect(sendOwnerMessage(db.db, user.id, { ...contact, sms_allowed: false }, 'sms', 'status_update', 'Ready')).rejects.toThrow(/SMS consent/);
  expect(db.query).not.toHaveBeenCalled();
  expect(reminderProviders).not.toHaveBeenCalled();
});

test('patient communication lists and notes filter on the encounter or use the current owner', async () => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([{ id: recordId }]);
  await expect(controller.list(user, recordId, relatedId, 'email', relatedId)).resolves.toEqual([]);
  expect(db.query.mock.calls[2][1]).toEqual([...scope, recordId, relatedId, 'email', relatedId]);
  const row = { id: recordId };
  for (const encounter of [{}, { appointment_id: relatedId }, { visit_id: relatedId }]) {
    db.rows([]); db.rows([{ client_id: relatedId, appointment_id: relatedId, visit_id: relatedId }]); db.rows([row]);
    await expect(controller.log(user, recordId, { channel: 'call', body: 'Discussed options', ...encounter })).resolves.toEqual(row);
    expect(db.query.mock.calls.at(-3)?.[1]?.slice(3, 7)).toEqual([recordId, relatedId, Object.keys(encounter).length ? relatedId : undefined,
      Object.keys(encounter).length ? relatedId : undefined]);
  }
});

test('appointment and admission updates use their own encounter scope and record delivery outcomes', async () => {
  const db = mockPool({ auditRows: true });
  vi.mocked(reminderProviders).mockReturnValue({ email, sms } as ReturnType<typeof reminderProviders>);
  for (const method of ['appointmentUpdates', 'admissionUpdates'] as const) {
    db.rows([]); db.rows([contact]);
    await expect(controller[method](user, relatedId)).resolves.toEqual({ patient: 'Pip', blocked: { sms: undefined, email: undefined }, updates: [] });
    expect(db.query.mock.calls.at(-3)?.[1]).toEqual([...scope, relatedId, contact.client_id]);
  }
  const row = { id: recordId };
  db.rows([]); db.rows([]); db.rows([contact]); db.rows([row]);
  await expect(controller.sendAppointmentUpdate(user, relatedId, { channel: 'email', body: 'Ready' })).resolves.toEqual(row);
  expect(email).toHaveBeenCalledWith(expect.objectContaining({ to: contact.email, body: 'Ready', kind: 'status_update' }));
  expect(db.query.mock.calls.at(-3)?.[1]?.slice(13, 16)).toEqual([contact.email, 'sent', undefined]);
  sms.mockRejectedValueOnce(new Error('provider unavailable'));
  db.rows([]); db.rows([]); db.rows([contact]); db.rows([row]);
  await expect(controller.sendAdmissionUpdate(user, relatedId, { channel: 'sms', body: 'Ready' })).resolves.toEqual(row);
  expect(sms).toHaveBeenCalledWith(expect.objectContaining({ to: contact.phone }));
  expect(db.query.mock.calls.at(-3)?.[1]?.slice(13, 16)).toEqual([contact.phone, 'failed', expect.stringContaining('before retrying')]);
  await sendOwnerMessage(db.db, user.id, contact, 'email', 'intake_invite', 'Please fill this in', 'https://clinic.example.test/intake');
  expect(email).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'intake_invite', manage: 'https://clinic.example.test/intake' }));
  expect(db.query.mock.calls.at(-2)?.[1]?.[11]).toBe('Pre-visit intake form');
});
