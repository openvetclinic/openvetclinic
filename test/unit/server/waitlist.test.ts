import { afterEach, expect, test, vi } from 'vitest';
import { assignedEquipment, saveAppointmentEquipment } from '../../../server/clinic-availability.js';
import { scope } from '../../../server/db.js';
import { queueReminders, suppressReminders } from '../../../server/reminders.js';
import { createAppointment, localStart, offerOpenedSlot, prepareBooking } from '../../../server/scheduling.js';
import { WaitlistController } from '../../../server/waitlist.js';
import { expireWaitlist, queueWaitlistOffer } from '../../../server/waitlist-offers.js';
import { mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/clinic-availability.js'), async actual => ({
  ...await actual(), assignedEquipment: vi.fn(), lockClinicSettings: vi.fn(), saveAppointmentEquipment: vi.fn(),
}));
vi.mock(import('../../../server/reminders.js'), async actual => ({ ...await actual(), queueReminders: vi.fn(), suppressReminders: vi.fn() }));
vi.mock(import('../../../server/scheduling.js'), async actual => ({
  ...await actual(), createAppointment: vi.fn(), localStart: vi.fn(), offerOpenedSlot: vi.fn(), prepareBooking: vi.fn(), publishBoardChange: vi.fn(),
}));
vi.mock(import('../../../server/waitlist-offers.js'), async actual => ({ ...await actual(), expireWaitlist: vi.fn(), queueWaitlistOffer: vi.fn() }));
const controller = new WaitlistController();
const user = staff();
const type_id = 'exam';
const input = { patient_id: recordId, type_id, earliest_date: '2099-05-04', latest_date: '2099-05-06' };
const slot = { date: input.earliest_date, time: '10:00', provider_id: user.id };
const starts = new Date('2099-05-04T10:00:00Z'), ends = new Date('2099-05-04T10:30:00Z');
const previous = { id: relatedId, type_id, starts_at: new Date('2099-05-05T10:00:00Z'), ends_at: new Date('2099-05-05T11:00:00Z'),
  status: 'booked', inpatient: false, room_id: relatedId };
const entry = { id: recordId, patient_id: recordId, client_id: relatedId, type_id, status: 'offered', notes: '' };
const offer = { id: relatedId, status: 'sent', active: true, provider_id: user.id, technician_id: null, slot_starts_at: starts, slot_ends_at: ends };
const owner = { client_id: relatedId, deceased: false };
const appointment = { id: relatedId };
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('listing expires stale entries and creation validates dates, patient and optional rescheduling context', async () => {
  const db = mockPool({ auditRows: true });
  await expect(controller.list()).resolves.toEqual([]);
  expect(expireWaitlist).toHaveBeenCalledWith(db.db);
  await expect(async () => controller.create(user, { ...input, latest_date: '2099-05-01' })).rejects.toThrow(/on or after/);
  db.rows([]); db.rows([{ today: '2099-05-07' }]);
  await expect(controller.create(user, input)).rejects.toThrow(/today or later/);
  db.rows([]); db.rows([{ today: input.earliest_date }]); db.rows([{ ...owner, deceased: true }]);
  await expect(controller.create(user, input)).rejects.toThrow(/deceased patient/);
  for (const reschedule of [false, true]) {
    db.rows([]); db.rows([{ today: input.earliest_date }]); db.rows([owner]); db.rows([{ provider_role: 'vet' }]);
    if (reschedule) { db.rows([{ id: user.id }]); db.rows([previous]); }
    db.rows([entry]);
    await expect(controller.create(user, { ...input, ...(reschedule ? { current_appointment_id: relatedId, preferred_provider_id: user.id } : {}) })).resolves.toEqual(entry);
    expect(db.query.mock.calls.at(-3)?.[1]?.slice(5, 7)).toEqual(reschedule ? [user.id, relatedId] : [null, null]);
  }
});

test.each([
  [undefined, /linked appointment must be upcoming/],
  [{ ...previous, starts_at: new Date(0) }, /linked appointment must be upcoming/],
  [{ ...previous, status: 'cancelled' }, /available to reschedule/],
  [{ ...previous, inpatient: true }, /available to reschedule/],
  [{ ...previous, type_id: 'surgery' }, /match the waitlist appointment type/],
] as const)('linked appointment must be the right type and available', async (booking, error) => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([{ today: input.earliest_date }]); db.rows([owner]); db.rows([{ provider_role: 'vet' }]); db.rows(booking ? [booking] : []);
  await expect(controller.create(user, { ...input, current_appointment_id: relatedId })).rejects.toThrow(error);
});

test('offer preserves earlier booking duration and equipment and requires a waiting eligible entry', async () => {
  const db = mockPool({ auditRows: true });
  vi.mocked(localStart).mockResolvedValue(starts);
  vi.mocked(prepareBooking).mockResolvedValue({ endsAt: ends } as Awaited<ReturnType<typeof prepareBooking>>);
  vi.mocked(assignedEquipment).mockResolvedValue([user.id]);
  db.rows([]); db.rows([entry]);
  await expect(controller.offer(user, recordId, slot)).rejects.toThrow(/Only a waiting entry/);
  db.rows([]); db.rows([{ ...entry, status: 'waiting' }]);
  await expect(controller.offer(user, recordId, slot)).rejects.toThrow(/cannot|does not match/);
  vi.mocked(queueWaitlistOffer).mockResolvedValue({ id: relatedId } as Awaited<ReturnType<typeof queueWaitlistOffer>>);
  db.rows([]); db.rows([{ ...entry, status: 'waiting', current_appointment_id: relatedId }]); db.rows([previous]);
  await expect(controller.offer(user, recordId, { ...slot, channel: 'email', technician_id: user.id })).resolves.toEqual({ id: relatedId });
  expect(prepareBooking).toHaveBeenLastCalledWith(db.db, expect.objectContaining({ equipment_ids: [user.id], ends_at: new Date('2099-05-04T11:00:00Z') }),
    previous.id, false, previous.room_id);
  expect(queueWaitlistOffer).toHaveBeenLastCalledWith(db.db, expect.objectContaining({ starts_at: starts, ends_at: ends, technician_id: user.id }), recordId, 'email');
});

test('accept either books a new slot or reschedules the same appointment and updates downstream scheduling', async () => {
  const db = mockPool({ auditRows: true });
  vi.mocked(createAppointment).mockResolvedValue(appointment as Awaited<ReturnType<typeof createAppointment>>);
  db.rows([]); db.rows([entry]); db.rows([offer]); db.rows([owner]);
  await expect(controller.accept(user, relatedId)).resolves.toMatchObject({ status: 'accepted', appointment });
  expect(createAppointment).toHaveBeenCalledWith(db.db, user.id, expect.objectContaining({ reason: 'Appointment booked from waitlist' }));
  vi.mocked(assignedEquipment).mockResolvedValue([user.id]);
  vi.mocked(prepareBooking).mockResolvedValue({ endsAt: ends, roomId: relatedId, equipmentIds: [user.id] } as Awaited<ReturnType<typeof prepareBooking>>);
  db.rows([]); db.rows([{ ...entry, current_appointment_id: relatedId }]); db.rows([offer]); db.rows([owner]); db.rows([previous]); db.rows([appointment]);
  await expect(controller.accept(user, relatedId)).resolves.toMatchObject({ status: 'accepted', appointment: { ...appointment, equipment_ids: [user.id] } });
  expect(saveAppointmentEquipment).toHaveBeenCalledWith(db.db, relatedId, [user.id]);
  expect(suppressReminders).toHaveBeenCalledWith(db.db, relatedId, 'Rescheduled to an earlier waitlist slot');
  expect(queueReminders).toHaveBeenCalledWith(db.db, relatedId);
  expect(offerOpenedSlot).toHaveBeenCalledWith(db.db, previous, relatedId, user.id);
});

test('decline and cancel protect closed offers; acceptance rejects changed ownership or a later slot', async () => {
  const db = mockPool({ auditRows: true });
  for (const [e, o] of [[{ ...entry, status: 'waiting' }, offer], [entry, { ...offer, status: 'queued' }], [entry, { ...offer, active: false }]]) {
    db.rows([]); db.rows([e]); db.rows([o]);
    await expect(controller.decline(user, relatedId)).rejects.toThrow(/no longer active/);
  }
  db.rows([]); db.rows([entry]); db.rows([offer]);
  await expect(controller.decline(user, relatedId)).resolves.toEqual({ id: relatedId, status: 'declined' });
  db.rows([]); db.rows([entry]); db.rows([offer]);
  await expect(controller.accept(user, relatedId)).rejects.toThrow(/ownership changed/);
  db.rows([]); db.rows([{ ...entry, current_appointment_id: relatedId }]); db.rows([offer]); db.rows([owner]); db.rows([{ ...previous, starts_at: starts }]);
  await expect(controller.accept(user, relatedId)).rejects.toThrow(/no longer earlier/);
  db.rows([]); db.rows([{ status: 'booked' }]);
  await expect(controller.cancel(user, recordId)).rejects.toThrow(/no longer open/);
  db.rows([]); db.rows([entry]);
  await expect(controller.cancel(user, recordId)).resolves.toEqual({ id: recordId, status: 'cancelled' });
  expect(db.query.mock.calls.at(-4)?.[1]).toEqual([...scope, recordId]);
});
