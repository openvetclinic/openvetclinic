import { expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { deliverWaitlistOffer, expireWaitlist, queueWaitlistOffer } from '../../../server/waitlist-offers.js';
import { mockClient, recordId, relatedId, staffId } from './mocks.js';

const slot = { type_id: 'exam', provider_id: staffId, technician_id: null,
  starts_at: new Date('2026-01-01T10:00Z'), ends_at: new Date('2026-01-01T11:00Z') };
const candidate = { id: recordId, recipient: 'owner@example.test', channel: 'email', message_body: 'A slot is available',
  ends_at: slot.ends_at, current_appointment_id: null, room_id: null };

test('waitlist queues available candidates and excludes incompatible ones from subsequent lookups', async () => {
  const db = mockClient();
  await expireWaitlist(db.db);
  await expireWaitlist(db.db, recordId);
  expect(db.query.mock.calls.map(([, params]) => params)).toEqual([[...scope, null], [...scope, recordId]]);
  await expect(queueWaitlistOffer(db.db, slot)).resolves.toBeUndefined();
  db.rows([candidate]); db.rows([{ id: relatedId }]);
  await expect(queueWaitlistOffer(db.db, slot)).resolves.toEqual({ id: relatedId });
  const adjustedEnd = new Date('2026-01-01T11:30Z');
  db.rows([candidate]); db.rows([{ ...candidate, id: relatedId, ends_at: adjustedEnd }]); db.rows([{ id: recordId }]);
  const check = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await expect(queueWaitlistOffer(db.db, slot, null, 'email', check)).resolves.toEqual({ id: recordId });
  expect(check.mock.calls.map(([row]) => row.id)).toEqual([recordId, relatedId]);
  expect(db.query.mock.calls.at(-3)?.[1]).toEqual([...scope, null, 'exam', staffId, slot.starts_at, slot.ends_at, 'email', [recordId], true]);
  expect(db.query.mock.calls.at(-2)?.[1]).toEqual([...scope, relatedId, slot.starts_at, adjustedEnd, staffId, null,
    'email', candidate.recipient, candidate.message_body]);
});

test('waitlist delivery restores entries when ineligible or when delivery fails', async () => {
  const db = mockClient();
  const send = { email: vi.fn(), sms: vi.fn() };
  await expect(deliverWaitlistOffer(db.db, send)).resolves.toBe(false);
  for (const [eligible, sent] of [[false, false], [true, false], [true, true]] as const) {
    send.email.mockReset();
    if (!sent) send.email.mockRejectedValueOnce(new Error('Offline'));
    db.rows([{ ...candidate, eligible, entry_id: relatedId, clinic: 'Pip Clinic' }]);
    await expect(deliverWaitlistOffer(db.db, send)).resolves.toBe(true);
    if (eligible) expect(send.email).toHaveBeenCalledWith(expect.objectContaining({ kind: 'waitlist', to: candidate.recipient, body: candidate.message_body }));
    else expect(send.email).not.toHaveBeenCalled();
    expect(db.query.mock.calls.at(sent ? -1 : -2)?.[1]).toEqual([...scope, recordId, sent ? 'sent' : 'failed']);
    if (!sent) expect(db.query.mock.lastCall?.[1]).toEqual([...scope, relatedId]);
  }
});
