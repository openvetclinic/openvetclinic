import { afterEach, expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { TriageController } from '../../../server/triage.js';
import { mockPool, recordId, relatedId, staff, staffId } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const controller = new TriageController();
const clinical = staff({ permissions: ['clinical.read'] });
const input = { patient_id: recordId, priority: 'urgent', chief_complaint: ' Limping ' };
const row = { id: recordId, status: 'waiting', priority: 'urgent', vitals_summary: 'vitals', triage_notes: 'notes' };
const hidden = { ...row, vitals_summary: '', triage_notes: '' };

test('triage lists entries with opt-in resolved cases and permission-based redaction', async () => {
  const mock = mockPool().direct;
  mock.rows([row]);
  await expect(controller.list(staff(), undefined)).resolves.toEqual([hidden]);
  expect(mock.query.mock.lastCall?.[1]).toEqual([...scope, false]);
  mock.rows([row]);
  await expect(controller.list(clinical, 'true')).resolves.toEqual([row]);
  expect(mock.query.mock.lastCall?.[1]).toEqual([...scope, true]);
  await expect(controller.list(clinical, 'false')).resolves.toEqual([]);
});

test('registration supports walk-ins and appointment linkage but rejects deceased pets and inactive providers', async () => {
  const mock = mockPool();
  const patient = { client_id: relatedId, deceased: false };
  for (const assigned of [false, true]) {
    mock.rows([]);
    mock.rows([patient]);
    if (assigned) { mock.rows([{ id: relatedId }]); mock.rows([{ id: staffId }]); }
    mock.rows([row]);
    mock.rows([{ id: relatedId }]);
    mock.rows([]);
    const details = assigned ? { appointment_id: relatedId, assigned_provider_id: staffId } : {};
    await expect(controller.register(staff(), { ...input, ...details })).resolves.toEqual(hidden);
    expect(mock.query.mock.calls.at(-3)?.[1]).toEqual([...scope, relatedId, recordId, assigned ? relatedId : null,
      'urgent', 'Limping', '', '', staffId, assigned ? staffId : null]);
  }
  mock.rows([]);
  mock.rows([{ ...patient, deceased: true }]);
  await expect(controller.register(clinical, input)).rejects.toThrow('deceased patient');
  mock.rows([]);
  mock.rows([patient]);
  await expect(controller.register(clinical, { ...input, assigned_provider_id: staffId })).rejects.toThrow('active veterinarian');
});

test('triage updates use optimistic versioning, valid transitions and explicit provider clearing', async () => {
  const mock = mockPool();
  const waiting = { status: 'waiting', version: 1, assigned_provider_id: staffId };
  for (const [entry, status, message] of [[waiting, 'admitted', 'transition is not available'],
    [{ ...waiting, status: 'left' }, 'left', 'is resolved'], [{ ...waiting, version: 2 }, 'left', 'entry changed']] as const) {
    mock.rows([]);
    mock.rows([entry]);
    await expect(controller.update(clinical, recordId, { version: 1, status })).rejects.toThrow(message);
  }
  for (const details of [{ status: 'in_treatment' }, { assigned_provider_id: null, triage_notes: 'Updated' }]) {
    mock.rows([]);
    mock.rows([waiting]);
    mock.rows([row]);
    mock.rows([{ id: relatedId }]);
    mock.rows([]);
    await expect(controller.update(clinical, recordId, { version: 1, ...details })).resolves.toEqual(row);
    expect(mock.query.mock.calls.at(-3)?.[1]?.slice(6)).toEqual([details.triage_notes,
      details.assigned_provider_id === null ? null : staffId, details.status, !!details.triage_notes, staffId]);
  }
});
