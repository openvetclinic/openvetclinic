// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { Marketing } from '../../../web/marketing.js';
import { Surveys } from '../../../web/surveys.js';
import { time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
const request = vi.mocked(api);
beforeEach(() => { request.mockReset(); vi.useFakeTimers(); });

test('surveys load feedback, create links, save settings and revoke surveys', async () => {
  const survey = { id: 's', rating: 5, link: 'https://example.test/s', patient_name: 'Milo', client_name: 'Owner',
    sent_channel: 'link', sent_at: time, status: 'sent' };
  const config = { enabled: true, google_review_url: null, min_rating_for_review: 4, default_message: 'Feedback?' };
  const info = { sent_count: 0, response_count: 0, response_rate: 0, average_rating: null, average_nps: null,
    review_prompts_count: 0, rating_breakdown: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, recent_comments: [] };
  const clipboard = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Clipboard denied'));
  vi.stubGlobal('navigator', { clipboard: { writeText: clipboard } });
  let created = false;
  request.mockImplementation(async (path, method) => {
    if (path === 'surveys/summary') return (created ? { ...info, average_rating: 5, average_nps: 10,
      recent_comments: [{ id: 'r', rating: 5, submitted_at: time, comment: 'Great visit' }] } : info) as never;
    if (path === 'surveys/settings') return config as never;
    if (path.startsWith('surveys/encounters')) return [{ id: 'a', patient_name: 'Milo', client_name: 'Owner', starts_at: time }] as never;
    if (path === 'surveys' && method === 'POST') { created = true; return survey as never; }
    if (path.endsWith('/revoke')) { created = false; return {} as never; }
    return (created ? [survey] : []) as never;
  });
  const view = render(<Surveys canManage={false} />);
  expect(view.container.textContent).toContain('Loading clinic feedback');
  await settle();
  expect(view.container.textContent).toContain('No feedback comments yet');
  expect(view.container.textContent).not.toContain('Google review settings');
  view.rerender(<Surveys canManage />);
  await tick(150);
  get<HTMLSelectElement>(view.container, '[name=appointment_id]').value = 'a';
  await submit(view.container);
  expect(request).toHaveBeenCalledWith('surveys', 'POST', { appointment_id: 'a', channel: 'link', expires_hours: 168 });
  expect(view.container.textContent).toContain('Great visit');
  await click(button(view.container, 'Copy link'));
  expect(clipboard).toHaveBeenCalledWith(survey.link);
  await click(button(view.container, 'Copy link'));
  expect(view.container.textContent).toContain('Clipboard denied');
  await click(button(view.container, 'Save survey settings'));
  expect(request).toHaveBeenCalledWith('surveys/settings', 'PUT', expect.objectContaining({ enabled: true, min_rating_for_review: 4 }));
  await click(button(view.container, 'Revoke'));
  expect(view.container.textContent).toContain('No surveys have been created');
  request.mockRejectedValueOnce(new Error('Feedback unavailable'));
  await click(button(view.container, 'Refresh feedback'));
  expect(view.container.textContent).toContain('Feedback unavailable');
});

test('marketing previews segments, creates drafts and confirms sending before displaying deliveries', async () => {
  let campaign: { id: string; name: string; channel: string; status: string; body: string; subject?: string; sent_count?: number } | undefined;
  const send = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValue(true);
  request.mockImplementation(async (path, method) => {
    if (path === 'marketing/preview') return { eligible_count: 1, suppressed_count: 1, deceased_count: 0, recipients: [
      { client_id: 'c', client_name: 'Owner', patient_name: 'Milo' }, { client_id: 'b', suppression_reason: 'unknown' },
    ] } as never;
    if (path === 'marketing/campaigns' && method === 'POST') {
      campaign = { id: 'c', name: 'Recall', channel: 'sms', status: 'draft', body: 'Reminder', subject: 'Care' }; return campaign as never;
    }
    if (path.endsWith('/send')) {
      if (campaign?.status === 'sending') throw new Error('Provider down');
      campaign = { ...campaign!, status: 'sending', sent_count: 1 }; return {} as never;
    }
    if (path.endsWith('/c')) return { campaign, recipients: [{ id: 'd', status: 'failed', delivery_error: 'Blocked' },
      { id: 'e', client_name: 'Owner', status: 'suppressed', suppression_reason: 'unknown' }, { id: 'f', status: 'sent', contact_value: '555' }],
    } as never;
    return (campaign ? [campaign] : []) as never;
  });
  const { container } = render(<Marketing />);
  await settle(); expect(container.textContent).toContain('No campaigns yet');
  const [channel, recall] = container.querySelectorAll('select');
  channel.value = 'sms'; await fireEvent(channel, new Event('change', { bubbles: true }));
  recall.value = 'yes'; await fireEvent(recall, new Event('change', { bubbles: true }));
  const fields = [get<HTMLInputElement>(container, '[placeholder="Any species"]'), ...container.querySelectorAll<HTMLInputElement>('input[type=number]')];
  for (const [i, value] of [' cat ', '30', '90'].entries()) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(fields[i], value);
    await fireEvent(fields[i], new Event('input', { bubbles: true }));
  }
  await tick(250);
  expect(request).toHaveBeenCalledWith('marketing/preview', 'POST', { channel: 'sms',
    segment_filter: { species: 'cat', has_open_recall: true, visited_within_days: 30, not_visited_in_days: 90 } }, expect.any(Object));
  expect(container.textContent).toContain('Eligible');
  get<HTMLInputElement>(container, '[name=name]').value = 'Recall';
  get<HTMLTextAreaElement>(container, '[name=body]').value = 'Reminder';
  await submit(container); expect(container.textContent).toContain('Campaign draft created');
  const action = () => click(button(container, 'Send campaign'));
  await action(); expect(send).toHaveBeenCalledOnce();
  expect(request.mock.calls.some(([path]) => path.endsWith('/send'))).toBe(false);
  await action();
  expect(container.textContent).toContain('Campaign processed');
  expect(container.textContent).toContain('Merged client');
  expect(container.textContent).toContain('Blocked');
  await click(button(container, 'Resume campaign'));
  expect(container.textContent).toContain('Provider down');
});
test('survey appointment search handles errors and distinguishes emailed invitations', async () => {
  request.mockResolvedValueOnce({ enabled: true }).mockResolvedValueOnce({ rating_breakdown: {}, recent_comments: [] })
    .mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Encounter search failed'))
    .mockResolvedValueOnce([{ id: 'a', patient_name: 'Milo', client_name: 'Owner', starts_at: time }])
    .mockResolvedValueOnce({ delivery_error: 'Undelivered' })
    .mockResolvedValueOnce({ enabled: false }).mockResolvedValueOnce({ rating_breakdown: {}, recent_comments: [] })
    .mockResolvedValueOnce([{ id: 's', sent_at: time, status: 'failed' }]);
  const view = render(<Surveys canManage />);
  await settle();
  await tick(150);
  expect(view.container.textContent).toContain('Encounter search failed');
  const field = get<HTMLInputElement>(view.container, '[placeholder="Pet or client name"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Milo');
  await fireEvent(field, new Event('input', { bubbles: true }));
  await tick(150);
  get<HTMLSelectElement>(view.container, '[name=appointment_id]').value = 'a';
  get<HTMLSelectElement>(view.container, '[name=channel]').value = 'email';
  await submit(view.container);
  expect(view.container.textContent).toContain('Undelivered');
  expect(view.container.textContent).toContain('Survey creation is disabled');
});

test('marketing recovers audience preview and reports failed delivery with no recorded recipients', async () => {
  const campaign = { id: 'c', name: 'Care', channel: 'email', status: 'failed', body: 'Visit' };
  request.mockResolvedValueOnce([campaign]).mockRejectedValueOnce(new Error('Preview unavailable'))
    .mockResolvedValueOnce({ recipients: [], eligible_count: 0 })
    .mockResolvedValueOnce([campaign]).mockResolvedValueOnce({ campaign, recipients: [] });
  const { container } = render(<Marketing />);
  await tick(250); expect(container.textContent).toContain('Preview unavailable');
  const input = get<HTMLSelectElement>(container, 'select');
  input.value = 'sms'; await fireEvent(input, new Event('change', { bubbles: true }));
  await tick(250); expect(container.textContent).toContain('No clients match');
  await click(get(container, '.sms-thread'));
  expect(container.textContent).toContain('Sending stopped early');
  expect(container.textContent).toContain('No deliveries were recorded');
});
