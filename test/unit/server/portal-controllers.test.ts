import { afterEach, expect, test, vi } from 'vitest';
import { scope, tenant } from '../../../server/db.js';
import { PortalAppointmentsController } from '../../../server/portal-appointments.js';
import { portalPet, sendPortalMessage, StaffPortalMessagesController } from '../../../server/portal-messages.js';
import { mockClient, mockPool, recordId, relatedId, staff, staffId } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const patient = { name: 'Pip' };
const audit = { id: 'audit-row' };
const message = { id: recordId, body: 'Hello' };

test('staff portal lists and replies on active client threads, with scoped patient data and audit', async () => {
  const mock = mockPool();
  mock.rows([]);
  mock.rows([{ id: relatedId }]);
  mock.rows([message]);
  mock.rows([]);
  const controller = new StaffPortalMessagesController();
  await expect(controller.list(relatedId)).resolves.toEqual([message]);
  expect(mock.query.mock.calls[2]?.[1]).toEqual([...scope, relatedId]);
  mock.rows([]);
  mock.rows([{ id: relatedId }]);
  mock.rows([patient]);
  mock.rows([message]);
  mock.rows([audit]);
  await expect(controller.reply(staff(), relatedId, { body: ' Hello ', patient_id: recordId })).resolves.toEqual({
    ...message, patient_name: 'Pip',
  });
  expect(mock.query).toHaveBeenCalledWith(expect.stringContaining('FROM registry.patient'), [tenant, relatedId, recordId]);
  expect(mock.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO portal.message'),
    [...scope, relatedId, recordId, 'staff', staffId, 'Test Staff', 'Hello']);
  expect(mock.query.mock.calls.at(-2)?.[1]).toContain('portal.message.replied');
  await expect(controller.list(relatedId)).rejects.toThrow('Client not found.');
});

test('client portal supports messages without a patient and rejects missing pets or blank messages', async () => {
  const mock = mockClient();
  mock.rows([message]);
  mock.rows([audit]);
  await expect(sendPortalMessage(mock.db, relatedId, { id: null, name: 'Owner' }, { body: ' Hello ' }))
    .resolves.toEqual({ ...message, patient_name: null });
  expect(mock.query.mock.calls[0]?.[1]).toEqual([...scope, relatedId, undefined, 'client', null, 'Owner', 'Hello']);
  expect(mock.query.mock.calls[1]?.[1]).toContainEqual({ client_id: relatedId, patient_id: null });
  expect(mock.query.mock.calls[1]?.[1]).toContain('portal.message.sent');
  await expect(portalPet(mock.db, relatedId, recordId)).rejects.toThrow('Pet not found.');
  await expect(sendPortalMessage(mock.db, relatedId, { id: null, name: 'Owner' }, { body: '' })).rejects.toMatchObject({ status: 400 });
});

const pending = { id: recordId, client_id: relatedId, patient_id: relatedId, appointment_type: 'exam' };
const booking = { id: relatedId };

test('appointment requests list pending options and audit linked or declined decisions', async () => {
  const mock = mockPool();
  mock.direct.rows([{ ...pending, bookings: [booking] }]);
  const controller = new PortalAppointmentsController();
  await expect(controller.list()).resolves.toEqual([{ ...pending, bookings: [booking] }]);
  expect(mock.direct.query.mock.calls[0]?.[1]).toEqual(scope);
  for (const status of ['scheduled', 'declined'] as const) {
    const appointment = status === 'scheduled' ? relatedId : null;
    const updated = { id: recordId, status, appointment_id: appointment };
    mock.rows([]);
    mock.rows([pending]);
    if (appointment) mock.rows([booking]);
    mock.rows([updated]);
    mock.rows([audit]);
    mock.rows([]);
    await expect(controller.decide(staff(), recordId, { status, appointment_id: appointment, review_notes: ' Reviewed ' }))
      .resolves.toEqual(updated);
    expect(mock.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE portal.appointment_request'),
      [...scope, recordId, status, appointment, staffId, 'Reviewed']);
    expect(mock.query.mock.calls.at(-2)?.[1]).toContain('portal.appointment.' + status);
  }
});

test('appointment decisions reject unavailable requests, stale requests, unsuitable and already-linked bookings', async () => {
  const controller = new PortalAppointmentsController();
  const mock = mockPool();
  await expect(controller.decide(staff(), recordId, { status: 'declined' })).rejects.toThrow('Appointment request not found');
  mock.rows([]);
  mock.rows([pending]);
  await expect(controller.decide(staff(), recordId, { status: 'declined' })).rejects.toThrow('no longer pending');
  mock.rows([]);
  mock.rows([pending]);
  await expect(controller.decide(staff(), recordId, { status: 'scheduled', appointment_id: relatedId })).rejects.toThrow('Choose an upcoming booking');
  for (const [code, constraint, transformed] of [['23505', 'portal_appointment_fulfillment', true],
    ['23505', 'unrelated', false], ['other', 'unrelated', false]] as const) {
    const error = Object.assign(new Error('database error'), { code, constraint });
    mock.rows([]);
    mock.rows([pending]);
    mock.query.mockRejectedValueOnce(error);
    const decision = controller.decide(staff(), recordId, { status: 'declined' });
    if (transformed) await expect(decision).rejects.toThrow('already fulfills another appointment request');
    else await expect(decision).rejects.toBe(error);
  }
});
