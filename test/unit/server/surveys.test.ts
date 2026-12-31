import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ownerContact, recordCommunication } from '../../../server/communications.js';
import { scope } from '../../../server/db.js';
import { feedbackLink } from '../../../server/owner-feedback-links.js';
import { reminderProviders } from '../../../server/reminder-providers.js';
import { SurveysController, surveyPath } from '../../../server/surveys.js';
import { mockPool, mockResponse, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/communications.js'), async actual => ({ ...await actual(), ownerContact: vi.fn(), recordCommunication: vi.fn() }));
vi.mock(import('../../../server/reminder-providers.js'), async actual => ({ ...await actual(), reminderProviders: vi.fn() }));
const controller = new SurveysController();
const user = staff();
const config = { google_review_url: 'https://reviews.example.test/?name=clinic&location=main', min_rating_for_review: 4,
  default_message: 'How was your visit?', enabled: true };
const contact = { appointment_status: 'checked_out', patient_id: recordId, client_id: relatedId, visit_id: relatedId,
  deceased: false, current_owner: true, email_allowed: true, sms_allowed: true, email: 'owner@example.test', phone: '+13125550000' } as Awaited<ReturnType<typeof ownerContact>>;
const survey = { id: recordId, expires_at: new Date('2099-05-04T10:00:00Z'), status: 'sent' };
const token = () => feedbackLink(surveyPath, survey.id, survey.expires_at).split('/').at(-1)!;
beforeEach(() => {
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', 'https://clinic.example.test');
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', 'test-key-for-unit-tests-only-not-production');
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

test('staff survey settings default, allow clearing the review URL and reject credentialed URLs', async () => {
  const db = mockPool({ auditRows: true });
  await expect(controller.settings()).resolves.toMatchObject({ google_review_url: null, enabled: true, min_rating_for_review: 4 });
  await expect(async () => controller.updateSettings(user, { ...config, google_review_url: 'https://user:pass@example.test' })).rejects.toThrow();
  for (const google_review_url of [null, config.google_review_url]) {
    db.rows([]); db.rows([]); db.rows([{ ...config, google_review_url: google_review_url || null }]);
    await expect(controller.updateSettings(user, { ...config, google_review_url })).resolves.toMatchObject({ google_review_url: google_review_url || null });
    expect(db.query.mock.calls.at(-4)?.[1]?.[2]).toBe(google_review_url || null);
  }
  db.direct.rows([survey, { ...survey, status: 'submitted' }]);
  await expect(controller.list()).resolves.toEqual([{ ...survey, link: feedbackLink(surveyPath, survey.id, survey.expires_at) }, { ...survey, status: 'submitted', link: null }]);
  await expect(controller.encounters('Pip')).resolves.toEqual([]);
  expect(db.direct.query.mock.lastCall?.[1]).toEqual([...scope, 'Pip']);
  db.direct.rows([{ sent_count: 1 }]);
  await expect(controller.summary()).resolves.toEqual({ sent_count: 1 });
  await expect(controller.revoke(user, recordId)).rejects.toThrow(/Only an active survey/);
  db.rows([]); db.rows([{ id: recordId }]);
  await expect(controller.revoke(user, recordId)).resolves.toEqual({ id: recordId });
});

test('delivery requires one checked-out eligible encounter and records provider outcomes', async () => {
  const db = mockPool({ auditRows: true });
  const email = vi.fn(), sms = vi.fn().mockRejectedValue(new Error('provider unavailable'));
  vi.mocked(reminderProviders).mockReturnValue({ email, sms } as ReturnType<typeof reminderProviders>);
  await expect(async () => controller.send(user, {})).rejects.toThrow(/Select one/);
  db.rows([]); db.rows([{ ...config, enabled: false }]);
  await expect(controller.send(user, { appointment_id: recordId })).rejects.toThrow(/disabled/);
  vi.mocked(ownerContact).mockResolvedValueOnce({ ...contact, appointment_status: 'booked' }).mockResolvedValueOnce({ ...contact, current_owner: false });
  await expect(controller.send(user, { appointment_id: recordId })).rejects.toThrow(/checked out/);
  await expect(controller.send(user, { appointment_id: recordId })).rejects.toThrow(/no longer registered/);
  vi.mocked(ownerContact).mockResolvedValue(contact);
  for (const channel of ['link', 'email', 'sms']) {
    db.rows([]); db.rows([config]);
    if (channel === 'email') db.rows([{ appointment_id: recordId }]);
    db.rows([survey]);
    await expect(controller.send(user, { ...(channel === 'email' ? { visit_id: relatedId } : { appointment_id: recordId }), channel }))
      .resolves.toMatchObject({ id: recordId, link: expect.stringContaining(surveyPath) });
    expect(db.query.mock.calls.at(-3)?.[1]?.slice(6, 9)).toEqual([channel, channel === 'link' ? null : channel === 'email' ? contact.email : contact.phone, 168]);
  }
  expect(email).toHaveBeenCalledOnce();
  expect(sms).toHaveBeenCalledOnce();
  expect(recordCommunication).toHaveBeenCalledWith(db.db, user.id, expect.objectContaining({ channel: 'sms', delivery_status: 'failed' }));
  expect(recordCommunication).toHaveBeenCalledWith(db.db, user.id, expect.objectContaining({ channel: 'email', delivery_status: 'sent' }));
});

test('public surveys reject inactive links, preserve escaped invalid fields, and only prompt eligible ratings', async () => {
  const db = mockPool({ auditRows: true });
  const response = mockResponse();
  await controller.form('invalid', response.res);
  expect(response.status).toHaveBeenLastCalledWith(404);
  db.rows([]); db.rows([survey]);
  await controller.form(token(), response.res);
  expect(response.status).toHaveBeenLastCalledWith(200);
  db.rows([]); db.rows([survey]);
  await controller.submit(token(), { rating: '5', nps_score: 'bad', comment: '<b>not markup</b>' }, response.res);
  expect(response.status).toHaveBeenLastCalledWith(400);
  expect(response.send).toHaveBeenLastCalledWith(expect.stringContaining('&lt;b&gt;not markup&lt;/b&gt;'));
  await controller.submit('invalid', {}, response.res);
  expect(response.status).toHaveBeenLastCalledWith(404);
  for (const [rating, nps_score, review, affected] of [['5', '', true, 1], ['2', '0', false, 1], ['5', '10', false, 0]] as const) {
    const url = rating === '5' && !review ? null : config.google_review_url;
    db.rows([]); db.rows([survey]); db.rows([{ ...config, google_review_url: url }]); db.rows([], affected);
    await controller.submit(token(), { rating, nps_score }, response.res);
    expect(response.status).toHaveBeenLastCalledWith(affected ? 200 : 404);
    const html = String(response.send.mock.lastCall?.[0]);
    if (review) expect(html).toContain('&amp;location=main');
    else expect(html).not.toContain('Leave a Google review');
    expect(db.query.mock.calls.filter(([sql]) => sql.includes("SET status='submitted'")).at(-1)?.[1]?.slice(3))
      .toEqual([Number(rating), nps_score === '' ? null : Number(nps_score), '', review]);
  }
});
