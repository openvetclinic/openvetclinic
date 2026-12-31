import { afterEach, expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { exportPostcards, processRecalls } from '../../../server/recall-delivery.js';
import { DeliveryFailure } from '../../../server/reminder-worker.js';
import { mockPool, recordId, relatedId, staffId } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const today = '2026-01-01';
const job = { id: recordId, recall_id: relatedId, stage: 'first_notice', channel: 'email' };
const context = { status: 'open', stage: job.stage, title: 'Exam', clinic: 'Pip Clinic', patient: 'Pip', client: 'Mo', template: null,
  due_on: '2026-01-20', enabled: true, deceased: false, opted_in: true, sms_blocked: false, to: 'owner@example.test' };

function recallDb() {
  const db = mockPool();
  db.rows([]); db.rows([]); db.rows([]); db.rows([{ cutoff: today }]); db.rows([]);
  return db;
}

test('recall sweeps do not audit empty runs unless explicitly started by staff', async () => {
  const db = recallDb();
  const send = { email: vi.fn(), sms: vi.fn() };
  const none = { sent: 0, failed: 0, suppressed: 0 };
  await expect(processRecalls(send)).resolves.toEqual(none);
  expect(db.query.mock.calls[6]?.[1]).toEqual([...scope, null, today]);
  expect(db.query.mock.calls.some(([, p]) => p?.includes('recall.delivery.processed'))).toBe(false);
  db.rows([]); db.rows([]); db.rows([]); db.rows([{ cutoff: today }]); db.rows([]);
  db.rows([]); db.rows([]); db.rows([]);
  db.rows([]); db.rows([{ id: recordId }]);
  await expect(processRecalls(send, today, staffId)).resolves.toEqual(none);
  expect(db.query.mock.calls.at(-2)?.[1]).toContainEqual(none);
});

test.each([
  ['email', {}, undefined, '', 'sent'],
  ['sms', { to: '+15555550100', template: '{pet} / {client} / {unknown}' }, undefined, '', 'sent'],
  ['email', { deceased: true }, undefined, 'Patient marked deceased', 'suppressed'],
  ['email', { status: 'completed' }, undefined, 'Recall is no longer open', 'suppressed'],
  ['email', { stage: 'overdue' }, undefined, 'Notice is no longer due for this channel', 'suppressed'],
  ['email', { enabled: false }, undefined, 'Notice is no longer due for this channel', 'suppressed'],
  ['email', { opted_in: false }, undefined, 'Client has not opted in', 'suppressed'],
  ['sms', { sms_blocked: true }, undefined, 'Client has not opted in', 'suppressed'],
  ['sms', {}, undefined, 'Missing eligible contact details', 'suppressed'],
  ['email', { to: '' }, undefined, 'Missing eligible contact details', 'suppressed'],
  ['email', {}, new DeliveryFailure('Rejected'), 'Rejected', 'failed'],
  ['email', {}, new Error('Offline'), 'Delivery outcome unknown', 'failed'],
] as const)('recalls process %s (%j) as %s', async (channel, fields, error, detail, outcome) => {
  const db = recallDb();
  const send = { email: vi.fn(), sms: vi.fn() };
  if (error) send[channel].mockRejectedValueOnce(error);
  const delivery = { ...context, ...fields };
  db.rows([]); db.rows([{ ...job, channel }]); db.rows([]);
  db.rows([]); db.rows([{ client_id: relatedId, patient_id: recordId }]); db.rows([]); db.rows([]); db.rows([]);
  db.rows([{ id: recordId }]); db.rows([delivery]); db.rows([]); db.rows([]);
  db.rows([]); db.rows([]); db.rows([]);
  db.rows([]); db.rows([{ id: recordId }]);
  await expect(processRecalls(send, today)).resolves.toEqual({ sent: 0, failed: 0, suppressed: 0, [outcome]: 1 });
  expect(db.query.mock.calls[15]?.[1]).toEqual([...scope, recordId, outcome, outcome === 'suppressed' ? '' : delivery.to, detail]);
  if (outcome === 'suppressed') expect(send[channel]).not.toHaveBeenCalled();
  else expect(send[channel]).toHaveBeenCalledWith(expect.objectContaining({ body: channel === 'sms'
    ? 'Pip / Mo / {unknown}' : 'Pip is due for Exam on 2026-01-20. Contact Pip Clinic to schedule.' }));
});

test('recall export includes headers for empty rows and neutralizes spreadsheet formulas', async () => {
  const db = mockPool();
  db.rows([]); db.rows([]); db.rows([{ id: recordId }]);
  expect((await exportPostcards(undefined, staffId)).split('\r\n')).toHaveLength(2);
  db.rows([]); db.rows([{ client: '=Mo', phone: '+15555550100', email: context.to, patient: '"Pip"', species: 'Dog',
    title: 'Exam', due_on: context.due_on, stage: job.stage, clinic: context.clinic, mailing_address: '\tStreet' }]);
  db.rows([{ id: recordId }]);
  const csv = await exportPostcards(today, staffId);
  expect(csv).toContain(`"'=Mo","'+15555550100","owner@example.test","""Pip"""`);
  expect(csv).toContain(`"'\tStreet"`);
  expect(db.query.mock.calls.at(-2)?.[1]).toContainEqual({ count: 1 });
});
