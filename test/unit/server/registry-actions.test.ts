import { afterEach, expect, test, vi } from 'vitest';
import { location } from '../../../server/db.js';
import { applyBereavement, mergeRecord, patientHistory, recordSympathyCard, transferPatient } from '../../../server/registry-actions.js';
import { clinicalEmailProvider } from '../../../server/reminder-providers.js';
import { publishBoardChange } from '../../../server/scheduling.js';
import { emitWebhookEvent } from '../../../server/webhooks.js';
import { mockPool, recordId, relatedId, staffId } from './mocks.js';

vi.mock(import('../../../server/scheduling.js'), async original => ({ ...await original(), publishBoardChange: vi.fn() }));
vi.mock(import('../../../server/reminders.js'), async original => ({ ...await original(), queueReminders: vi.fn(), suppressReminders: vi.fn() }));
vi.mock(import('../../../server/reminder-providers.js'), async original => ({ ...await original(), clinicalEmailProvider: vi.fn() }));
vi.mock(import('../../../server/webhooks.js'), async original => ({ ...await original(), emitWebhookEvent: vi.fn() }));

const source = { id: recordId, client_id: staffId, name: 'Source', microchip: '', deceased: false, alerts: '',
  email: 'one@example.test', phone: '111', addresses: [], additional_emails: [], additional_phones: [], tags: [], notes: '' };
const target = { ...source, id: relatedId, name: 'Target', email: 'two@example.test', phone: '222' };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('merges preserve ownership, bounded combined profiles, and appointment safety', async () => {
  const merge = (kind: 'patient' | 'client' = 'patient', other = relatedId) => mergeRecord(staffId, kind, recordId, other, 'Duplicate', staffId);
  tx(); await expect(merge('patient', recordId)).rejects.toThrow(/different destination/);
  tx([source]); await expect(merge()).rejects.toThrow(/Destination patient|Target patient/);
  tx([source, { ...target, client_id: relatedId }]); await expect(merge()).rejects.toThrow(/same client/);
  tx([source, { ...target, deceased: true }]); await expect(merge()).rejects.toThrow(/deceased status/);
  tx([{ ...source, microchip: 'A' }, { ...target, microchip: 'B' }]); await expect(merge()).rejects.toThrow(/different microchips/);
  tx([source, target], [{}]); await expect(merge()).rejects.toThrow(/hospitalized/);
  const patient = tx([{ ...source, microchip: 'A', alerts: 'Alert' }, target]);
  await expect(merge()).resolves.toEqual({ source_id: recordId, target_id: relatedId });
  expect(patient.query.mock.calls.find(([sql]) => sql.includes('alerts=$5'))?.[1]?.slice(-2)).toEqual(['A', 'Alert']);
  const client = tx([source, target], [], [{ count: 1 }], [{ id: staffId, location_id: location, upcoming: true }]);
  await expect(merge('client')).resolves.toEqual({ source_id: recordId, target_id: relatedId });
  expect(publishBoardChange).toHaveBeenCalledWith(client.db);
  tx([{ ...source, notes: 'x'.repeat(20000) }, target], []);
  await expect(merge('client')).rejects.toThrow(/client notes/);
  for (const [error, message] of [
    [{ constraint: 'wellness_enrollment_overlap' }, /wellness enrollments/], [{ code: '23P01' }, /overlapping appointments/],
    [{ code: '23505', constraint: 'active_inpatient_patient' }, /active inpatient/], [{ code: '40P01' }, /Refresh/],
    [new Error('offline'), /offline/],
  ] as const) {
    tx().reject(error); await expect(merge()).rejects.toThrow(message);
  }
});

test('patient transfers revoke former-owner links and bereavement cancels upcoming bookings', async () => {
  const transfer = () => transferPatient(staffId, recordId, staffId, relatedId, 'Rehomed');
  tx([source, target], [{ id: staffId, deceased: true }]); await expect(transfer()).rejects.toThrow(/deceased patient/);
  const db = tx([source, target], [{ id: staffId, deceased: false }], [], [], [], [], [], [],
    [{ id: recordId, location_id: location }], [], [{}]);
  await expect(transfer()).resolves.toEqual({ id: staffId, status: 'transferred', client_id: relatedId });
  expect(db.query.mock.calls.some(([sql]) => sql.includes('UPDATE clinical.record_share SET revoked_at'))).toBe(true);
  tx().reject({ code: '40P01' }); await expect(transfer()).rejects.toThrow(/records changed/i);
  const death = mockPool({ auditRows: true });
  death.rows([{ id: recordId }]); death.rows([]); death.rows([{ id: recordId, location_id: location, promoted: false }]);
  death.rows([{ id: relatedId, location_id: location, version: 2 }, { id: staffId, location_id: recordId, version: 2 }]);
  await applyBereavement(death.db, staffId, recordId);
  expect(emitWebhookEvent).toHaveBeenCalledOnce();
  expect(publishBoardChange).toHaveBeenCalledWith(death.db);
  const empty = mockPool({ auditRows: true });
  await applyBereavement(empty.db, staffId, recordId);
  expect(publishBoardChange).not.toHaveBeenCalledWith(empty.db);
});

test('history and sympathy card delivery distinguish opt-out, absent provider, and unconfirmed email', async () => {
  const db = mockPool(); db.rows([source]); db.rows([{ id: relatedId }]); db.rows([]);
  await expect(patientHistory(db.db, staffId, recordId)).resolves.toEqual({ ownership: [{ id: relatedId }], sympathy_cards: [] });
  const client = { email: 'owner@example.test', reminder_email: true, clinic: 'Vet clinic' };
  const card = { id: relatedId, message: 'Thinking of you', method: 'email' };
  const write = (method: 'email' | 'logged' = 'email') => recordSympathyCard(staffId, staffId, recordId, method, card.message);
  tx([client], [{ deceased: false }]); await expect(write()).rejects.toThrow(/Only deceased/);
  tx([{ ...client, reminder_email: false }], [{ deceased: true }]); await expect(write()).rejects.toThrow(/not opted in/);
  tx([client], [{ deceased: true }]); await expect(write()).rejects.toThrow(/not configured/);
  const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
  vi.mocked(clinicalEmailProvider).mockReturnValue(send);
  tx([client], [{ deceased: true }]); await expect(write()).rejects.toThrow(/could not be confirmed/);
  tx([client], [{ deceased: true }], [card]); await expect(write()).resolves.toEqual(card);
  expect(send).toHaveBeenLastCalledWith({ to: client.email, clinic: client.clinic, subject: 'With sympathy from Vet clinic', text: card.message });
  tx([client], [{ deceased: true }], [{ ...card, method: 'logged' }]); await expect(write('logged')).resolves.toMatchObject({ method: 'logged' });
});
