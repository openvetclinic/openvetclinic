import { expect, test } from 'vitest';
import { anonymizeSubject, buildSubjectExport, retentionExceptions } from '../../../server/compliance-subject.js';
import { scope } from '../../../server/db.js';
import { mockClient, recordId, relatedId } from './mocks.js';

test('subject export keeps contacts, household and clinical records grouped by subject', async () => {
  const db = mockClient();
  const client = { id: recordId, email: 'owner@example.test', phone: '', additional_emails: [], additional_phones: [], addresses: [] };
  const pet = { id: relatedId, name: 'Pip' };
  db.rows([client]); db.rows([]); db.rows([pet]); db.rows([{ id: relatedId }]);
  await expect(buildSubjectExport(db.db, recordId)).resolves.toMatchObject({
    client, contacts: { email: client.email, addresses: [] }, household_members: [], patients: [pet], appointments: [{ id: relatedId }], visits: [],
  });
  expect(db.query.mock.calls.slice(3).every(([, args]) => JSON.stringify(args) === JSON.stringify([...scope, recordId]))).toBe(true);
});

test('retention and anonymization stay tenant scoped and missing clients stop before any subordinate writes', async () => {
  const db = mockClient();
  await expect(buildSubjectExport(db.db, recordId)).rejects.toThrow(/Client not found/i);
  await expect(anonymizeSubject(db.db, recordId)).rejects.toThrow(/Client not found/i);
  expect(db.query).toHaveBeenCalledTimes(2);
  await expect(retentionExceptions(db.db, recordId)).resolves.toEqual([]);
  const exception = { category: 'medical', count: 1, immutable_count: 1 };
  db.rows([exception]);
  await expect(retentionExceptions(db.db, recordId)).resolves.toEqual([exception]);
  db.rows([{ id: recordId }]);
  await anonymizeSubject(db.db, recordId);
  expect(db.query.mock.calls.slice(4).map(([, args]) => args)).toEqual(db.query.mock.calls.slice(4).map(() => [scope[0], recordId]));
  expect(db.query.mock.calls.map(([sql]) => sql)).toEqual(expect.arrayContaining([
    expect.stringContaining("name='Redacted Client'"), expect.stringContaining('DELETE FROM portal.magic_link'),
    expect.stringContaining('UPDATE clinical.patient_communications SET contact_value=NULL'),
  ]));
});
