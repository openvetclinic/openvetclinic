import { afterEach, expect, test, vi } from 'vitest';
import { appointmentMessageLinks, messageTokenId, publicMessageOrigin, validMessageToken } from '../../../server/appointment-message-links.js';
import { clinicMessageContact, escapeHtml, messageLogo, messagePalette } from '../../../server/message-presentation.js';
import { feedbackLink, feedbackPage, feedbackToken, validFeedbackToken } from '../../../server/owner-feedback-links.js';
import { mockResponse, recordId } from './mocks.js';

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
const origin = 'https://clinic.example.test';
const key = 'test-key-for-unit-tests-only-not-production';
const now = new Date('2026-01-05T12:00:00Z');
const expiry = new Date('2026-01-05T13:00:00Z');
const tokenOf = (url: string) => new URL(url).pathname.split('/').at(-1)!;

test('message HTML, colors, optional logo and contact methods are presentation-safe', () => {
  expect(escapeHtml('A & <B> "C"')).toBe('A &amp; &lt;B&gt; &quot;C&quot;');
  expect(messagePalette('#ffffff', '#000000', '#120abc')).toEqual({
    main: '#ffffff', onMain: '#000000', header: '#000000', onHeader: '#ffffff', highlight: '#120abc',
  });
  expect(messagePalette('red', null, 'bad')).toEqual(messagePalette());
  expect(messageLogo('data:image/png;base64,YQ==')).toBe('data:image/png;base64,YQ==');
  expect(messageLogo(null)).toBeUndefined();
  expect(messageLogo('https://example.test/img.png')).toBeUndefined();
  expect(clinicMessageContact({ APPOINTMENT_CLINIC_PHONE: ' +1 (555) 123-4567 ', APPOINTMENT_CLINIC_EMAIL: ' care@example.test ' }))
    .toEqual({ phone: { label: '+1 (555) 123-4567', href: 'tel:+15551234567' },
      email: { label: 'care@example.test', href: 'mailto:care@example.test' } });
  expect(clinicMessageContact({ APPOINTMENT_CLINIC_PHONE: 'unknown', APPOINTMENT_CLINIC_EMAIL: 'not an email' }))
    .toEqual({ phone: undefined, email: undefined });
  expect(clinicMessageContact()).toEqual(clinicMessageContact(process.env));
});

test('message origins accept HTTPS and loopback HTTP, but require a bare origin', () => {
  expect(publicMessageOrigin({})).toBeUndefined();
  for (const url of [origin, 'http://localhost:3000', 'http://127.0.0.1', 'http://[::1]:3000'])
    expect(publicMessageOrigin({ APPOINTMENT_MESSAGE_ORIGIN: url })).toBe(url);
  for (const url of ['http://clinic.example.test', origin + '/path', origin + '/?query=1', origin + '/#hash',
    'https://user@clinic.example.test', 'https://:pass@clinic.example.test', 'ftp://localhost'])
    expect(() => publicMessageOrigin({ APPOINTMENT_MESSAGE_ORIGIN: url })).toThrow('must be an HTTPS origin');
  expect(appointmentMessageLinks({ APPOINTMENT_MESSAGE_ORIGIN: origin })).toBeUndefined();
  expect(appointmentMessageLinks({ APPOINTMENT_MESSAGE_KEY: key })).toBeUndefined();
  expect(() => appointmentMessageLinks({ APPOINTMENT_MESSAGE_KEY: 'too-short' })).toThrow('at least 32 bytes');
});

test('configured message links route by purpose and validate until expiration', () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', origin);
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', key);
  const link = appointmentMessageLinks()!;
  const manage = link('manage', recordId, expiry.getTime(), null);
  const estimate = link('estimate', recordId, expiry.getTime(), null);
  const unsub = tokenOf(link('unsubscribe', recordId, expiry.getTime(), 'revision'));
  expect(manage).toContain('/api/v1/appointment-messages/manage/');
  expect(estimate).toContain('/api/v1/client-estimates/');
  expect(messageTokenId(tokenOf(manage))).toBe(recordId);
  expect(validMessageToken(tokenOf(manage), 'manage', null)).toBe(true);
  expect(validMessageToken(tokenOf(estimate), 'estimate', null)).toBe(true);
  expect(validMessageToken(unsub, 'unsubscribe', 'revision')).toBe(true);
  expect(validMessageToken(unsub, 'unsubscribe', 'new-revision')).toBe(false);
  expect(validMessageToken('invalid', 'manage', null)).toBe(false);
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', undefined);
  expect(validMessageToken(tokenOf(manage), 'manage', null)).toBe(false);
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', key);
  vi.setSystemTime(expiry);
  expect(messageTokenId(tokenOf(manage))).toBeUndefined();
  expect(validMessageToken(tokenOf(manage), 'manage', null)).toBe(false);
});

test('feedback links support configured and local environments, with explicit unavailable errors', () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('HOST', undefined);
  vi.stubEnv('PORT', '3101');
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', undefined);
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', undefined);
  const local = feedbackLink('/survey', recordId, expiry);
  expect(local).toContain('http://127.0.0.1:3101/survey/');
  expect(validFeedbackToken('/survey', feedbackToken(tokenOf(local))!)).toBe(true);
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', 'http://localhost:3000');
  expect(feedbackLink('/survey', recordId, expiry)).toContain('http://localhost:3000/survey/');
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', origin);
  expect(() => feedbackLink('/survey', recordId, expiry)).toThrow('Configure a private APPOINTMENT_MESSAGE_KEY');
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', 'short');
  expect(() => feedbackLink('/survey', recordId, expiry)).toThrow('at least 32 bytes');
  vi.stubEnv('APPOINTMENT_MESSAGE_KEY', key);
  const configured = tokenOf(feedbackLink('/survey', recordId, expiry, 'revision'));
  const parsed = feedbackToken(configured)!;
  expect(parsed).toMatchObject({ id: recordId, expires: expiry.getTime() / 1000 });
  expect(validFeedbackToken('/survey', parsed, 'revision')).toBe(true);
  expect(validFeedbackToken('/survey', parsed, 'new-revision')).toBe(false);
  expect(feedbackToken('bad')).toBeUndefined();
  expect(feedbackToken(configured.replace(recordId, '-'.repeat(36)))).toBeUndefined();
  vi.setSystemTime(expiry);
  expect(feedbackToken(configured)).toBeUndefined();
  vi.stubEnv('APPOINTMENT_MESSAGE_ORIGIN', undefined);
  vi.stubEnv('HOST', '0.0.0.0');
  expect(() => feedbackLink('/survey', recordId, expiry)).toThrow('Configure APPOINTMENT_MESSAGE_ORIGIN');
});

test('feedback pages set HTML headers and escape the title while retaining trusted content', () => {
  const mock = mockResponse();
  expect(feedbackPage(mock.res, 'Pip & Mo', '<p>Thank you</p>')).toBe(mock.res);
  expect(mock.status).toHaveBeenCalledWith(200);
  expect(mock.type).toHaveBeenCalledWith('html');
  expect(mock.set).toHaveBeenCalledWith(expect.objectContaining({ 'X-Robots-Tag': 'noindex, nofollow' }));
  expect(mock.send.mock.calls[0]?.[0]).toContain('<h1>Pip &amp; Mo</h1><p>Thank you</p>');
});
