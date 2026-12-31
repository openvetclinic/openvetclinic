import { afterEach, expect, test, vi } from 'vitest';
import { AttendanceController, recordAttendance } from '../../../server/attendance.js';
import { scope } from '../../../server/db.js';
import { lockRefillPrescription, RefillsController } from '../../../server/refills.js';
import { mockClient, mockPool, recordId, relatedId, staff, staffId } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const event = { id: recordId, fee_status: 'assessed', fee_cents: 500, kind: 'no_show' };
const audit = { id: relatedId };
const user = staff();

test('attendance records only returned events and preserves scoped fee waiver details', async () => {
  const db = mockClient();
  await recordAttendance(db.db, relatedId, 'cancelled', null);
  expect(db.query).toHaveBeenCalledOnce();
  expect(db.query.mock.lastCall?.[1]).toEqual([...scope, relatedId, 'cancelled', null, false, '', 24]);
  db.rows([event]); db.rows([audit]);
  await recordAttendance(db.db, relatedId, 'no_show', staffId, true, 'Reviewed');
  expect(db.query.mock.calls[1]?.[1]).toEqual([...scope, relatedId, 'no_show', staffId, true, 'Reviewed', 24]);
  expect(db.query.mock.lastCall?.[1]).toContainEqual({ appointment_id: relatedId, ...event });
});

test('attendance policy, event summaries and waivers preserve defaults and reject invalid fees', async () => {
  const db = mockPool();
  const controller = new AttendanceController();
  const policy = { late_cancel_window_hours: 12, no_show_fee_cents: 500, late_cancel_fee_cents: 250 };
  await expect(controller.policy()).resolves.toEqual({ late_cancel_window_hours: 24, no_show_fee_cents: 0, late_cancel_fee_cents: 0 });
  db.direct.rows([policy]);
  await expect(controller.policy()).resolves.toEqual(policy);
  db.rows([]); db.rows([policy]); db.rows([audit]);
  await expect(controller.updatePolicy(user, policy)).resolves.toEqual(policy);
  expect(() => controller.updatePolicy(user, { ...policy, no_show_fee_cents: -1 })).toThrow();
  await expect(controller.events(undefined)).resolves.toEqual([]);
  expect(db.direct.query.mock.lastCall?.[1]).toEqual([...scope, null]);
  db.direct.rows([event]);
  await expect(controller.events(relatedId)).resolves.toEqual([event]);
  expect(db.direct.query.mock.lastCall?.[1]).toEqual([...scope, relatedId]);
  const late = { ...event, kind: 'late_cancel', fee_status: 'waived' };
  db.direct.rows([audit]); db.direct.rows([event, late]);
  await expect(controller.client(relatedId)).resolves.toEqual({
    no_show_count: 1, late_cancel_count: 1, total_assessed_fee_cents: 500, events: [event, late],
  });
  db.rows([]); db.rows([late]);
  await expect(controller.waive(user, recordId, { reason: 'Reviewed' })).rejects.toThrow('Only an assessed fee');
  db.rows([]); db.rows([event]); db.rows([{ ...event, fee_status: 'waived' }]); db.rows([audit]);
  await expect(controller.waive(user, recordId, { reason: ' Reviewed ' })).resolves.toMatchObject({ fee_status: 'waived' });
  expect(db.query.mock.calls.at(-2)?.[1]).toContain('Reviewed');
});

const prescription = { id: recordId, refills: 2 };
const pet = { patient_id: relatedId, client_id: relatedId, deceased: false };
const request = { prescription_id: recordId, client_id: relatedId };
const pending = { status: 'pending', client_id: relatedId };

test('refill queries scope prescription locks and default the list to pending', async () => {
  const db = mockPool();
  const controller = new RefillsController();
  await expect(controller.list(undefined)).resolves.toEqual([]);
  expect(db.direct.query.mock.lastCall?.[1]).toEqual([...scope, 'pending']);
  db.direct.rows([request]);
  await expect(controller.list('all')).resolves.toEqual([request]);
  db.rows([pet]); db.rows([prescription]);
  await expect(lockRefillPrescription(db.db, recordId, relatedId)).resolves.toEqual({ ...prescription, ...pet });
  expect(db.query.mock.calls[0]?.[1]).toEqual([...scope, recordId, relatedId]);
  await expect(lockRefillPrescription(db.db, recordId)).rejects.toThrow('Prescription not found');
});

test('refill decisions assign a sequential refill number only to eligible approvals', async () => {
  const db = mockPool();
  const controller = new RefillsController();
  const start = () => { db.rows([]); db.rows([request]); };
  const locked = (p = pet, req = pending) => { start(); db.rows([p]); db.rows([prescription]); db.rows([req]); };
  for (const [p, req, count, message] of [[{ ...pet, deceased: true }, pending, null, 'no longer eligible'],
    [pet, { ...pending, client_id: staffId }, null, 'no longer eligible'],
    [pet, { ...pending, status: 'denied' }, null, 'already been decided'], [pet, pending, 2, 'No refills remain']] as const) {
    locked(p, req);
    if (count !== null) db.rows([{ count }]);
    await expect(controller.approve(user, relatedId, {})).rejects.toThrow(message);
  }
  locked(); db.rows([{ count: 1 }]); db.rows([{ status: 'approved' }]); db.rows([audit]);
  await expect(controller.approve(user, relatedId, {})).resolves.toEqual({ status: 'approved' });
  expect(db.query.mock.calls.at(-3)?.[1]).toEqual([...scope, relatedId, 'approved', 2, staffId, user.name, '']);
  expect(() => controller.deny(user, relatedId, { decision_notes: '' })).toThrow();
  start(); db.rows([pending]); db.rows([{ status: 'denied' }]); db.rows([audit]);
  await expect(controller.deny(user, relatedId, { decision_notes: ' Review first ' })).resolves.toEqual({ status: 'denied' });
  expect(db.query.mock.calls.at(-3)?.[1]).toEqual([...scope, relatedId, 'denied', null, staffId, user.name, 'Review first']);
});
