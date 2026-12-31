import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { loadBranding } from '../../../server/admin.js';
import { recordPayments } from '../../../server/payments.js';
import { requirePortalSession } from '../../../server/portal.js';
import { PortalStripeController, StripePublicController, TextToPayController } from '../../../server/stripe-payments.js';
import { mockPool, mockRequest, recordId, relatedId, staff, staffId } from './mocks.js';

vi.mock(import('../../../server/admin.js'), async original => ({ ...await original(), loadBranding: vi.fn() }));
vi.mock(import('../../../server/payments.js'), async original => ({ ...await original(), clientAccountSettings: vi.fn(), recordPayments: vi.fn() }));
vi.mock(import('../../../server/portal.js'), async original => ({ ...await original(), requirePortalSession: vi.fn() }));

const portal = new PortalStripeController(), publicApi = new StripePublicController(), links = new TextToPayController();
const req = mockRequest(), actor = staff(), token = 'a'.repeat(43);
const expires_at = new Date('2026-06-02T00:00:00Z');
const invoice = { id: recordId, client_id: relatedId, invoice_number: 'INV-1', currency: 'USD', status: 'open', balance_due_minor: '500' };
const link = { id: staffId, invoice_id: recordId, client_id: relatedId, currency: 'USD', amount_minor: '500', expires_at,
  paid_at: null, revoked_at: null };
const session = { id: staffId, invoice_id: recordId, payment_link_id: null, client_id: relatedId, currency: 'USD', amount_minor: '500',
  expires_at, mode: 'payment', status: 'open', provider_mode: 'mock', livemode: false, stripe_session_id: 'cs_fixture', stripe_customer_id: 'cus_fixture' };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
  vi.stubEnv('STRIPE_SECRET_KEY', ''); vi.stubEnv('STRIPE_MOCK_MODE', 'true');
  vi.mocked(requirePortalSession).mockResolvedValue({ id: staffId, client_id: relatedId, household_member_id: null,
    email: 'owner@example.test', display_name: 'Owner', expires_at });
  vi.mocked(loadBranding).mockResolvedValue({ clinic_name: 'Clinic', location_name: 'Main', logo_data_url: null } as Awaited<ReturnType<typeof loadBranding>>);
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

test('payment settings, mock checkout, saved methods and expired sessions', async () => {
  vi.stubEnv('STRIPE_MOCK_MODE', '');
  tx(); await expect(portal.settings(req)).resolves.toEqual({ online_payments: { configured: false, mode: 'disabled' }, saved_payment_methods: [] });
  await expect(portal.checkout(req, recordId)).rejects.toThrow(/not configured/);
  expect(() => portal.mock(req, staffId)).toThrow(/Checkout not found/);
  vi.stubEnv('STRIPE_MOCK_MODE', 'true');
  tx([{ id: staffId, last4: '4242' }]); await expect(portal.settings(req)).resolves.toMatchObject({ saved_payment_methods: [{ last4: '4242' }] });
  tx([invoice], [session]); await expect(portal.checkout(req, recordId)).resolves.toEqual({ checkout_url: '/#portal/mock/' + staffId });
  tx([invoice], [{ ...session, amount_minor: '499' }]); await expect(portal.checkout(req, recordId)).rejects.toThrow(/already in progress/);
  const db = tx([invoice], [{ ...session, expires_at: new Date(0) }]);
  await expect(portal.checkout(req, recordId)).resolves.toMatchObject({ checkout_url: expect.stringContaining('/#portal/mock/') });
  expect(db.query.mock.calls.some(([sql]) => sql.includes("SET status='expired'"))).toBe(true);
  tx(); await expect(portal.setup(req)).resolves.toMatchObject({ checkout_url: expect.stringContaining('/#portal/mock/') });
  tx([{ ...session, status: 'expired' }]); await expect(portal.mock(req, staffId)).rejects.toThrow(/expired/);
  tx([{ ...session, status: 'complete' }]); await expect(portal.mock(req, staffId)).resolves.toEqual({ mode: 'payment' });
  const setup = tx([{ ...session, mode: 'setup', invoice_id: null }], [{ id: recordId }]);
  await expect(portal.mock(req, staffId)).resolves.toEqual({ mode: 'setup' });
  expect(setup.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.saved_payment_method'))?.[1]?.slice(7)).toEqual(['visa', '4242', 12, 2040]);
  tx([{ status: 'detached' }]); await expect(portal.detach(req, recordId)).resolves.toEqual({ removed: true });
  const remove = tx([{ status: 'active', is_default: true }]);
  await expect(portal.detach(req, recordId)).resolves.toEqual({ removed: true });
  expect(remove.query.mock.calls.some(([sql]) => sql.includes('SET is_default=true'))).toBe(true);
});

test('public links expose the invoice state and guard revocation, expiration and balance changes', async () => {
  const cases = [
    [link, invoice, 'open'], [link, { ...invoice, balance_due_minor: '400' }, 'changed'],
    [link, { ...invoice, status: 'voided' }, 'closed'], [link, { ...invoice, status: 'paid' }, 'paid'],
    [{ ...link, expires_at: new Date('2026-06-01T00:10:00Z') }, invoice, 'expiring'],
  ] as const;
  for (const [fixture, bill, status] of cases) {
    tx([fixture], [bill]); await expect(publicApi.payLink(token)).resolves.toMatchObject({ status, branding: { clinic_name: 'Clinic' } });
  }
  for (const [fixture, message] of [[{ ...link, expires_at: new Date(0) }, /expired/], [{ ...link, revoked_at: expires_at }, /revoked/]] as const) {
    tx([fixture]); await expect(publicApi.payLink(token)).rejects.toThrow(message);
  }
  tx([invoice], [invoice], [link]); await expect(links.create(actor, recordId)).resolves.toMatchObject({ url: expect.stringContaining('/#pay/') });
  tx([invoice], [link]); await expect(links.list(recordId)).resolves.toMatchObject({ links: [link] });
  tx([link], [link], [{ ...invoice, currency: 'CAD' }]); await expect(publicApi.checkout(token)).rejects.toThrow(/balance has changed/);
  tx([link], [link], [invoice]); await expect(publicApi.checkout(token)).resolves.toMatchObject({ checkout_url: expect.stringContaining('/mock-') });
  tx([link], [{ ...link, paid_at: expires_at }]); await expect(links.revoke(actor, staffId)).rejects.toThrow(/already been paid/);
  tx([link], [{ ...link, revoked_at: expires_at }]); await expect(links.revoke(actor, staffId)).resolves.toEqual({ revoked: true });
  tx([link], [link], [session]); await expect(links.revoke(actor, staffId)).resolves.toEqual({ revoked: true });
});

test('mock charge applies the current balance and records any excess as credit', async () => {
  vi.mocked(recordPayments).mockResolvedValue([{ id: staffId }] as Awaited<ReturnType<typeof recordPayments>>);
  const db = tx([link], [{ ...session, payment_link_id: staffId }], [{ ...invoice, balance_due_minor: '300' }], [{ id: recordId }]);
  await expect(publicApi.mock(token, staffId)).resolves.toEqual({ mode: 'payment' });
  expect(recordPayments).toHaveBeenCalledWith(db.db, null, recordId, relatedId, 300, [expect.objectContaining({ amount_minor: 300 })]);
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO billing.deposit'))?.[1]?.[3]).toBe(200);
});

test('production-style checkout handles processor responses and signed webhook deliveries', async () => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture'); vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'fixture-secret');
  vi.stubEnv('STRIPE_CHECKOUT_ORIGIN', 'https://clinic.example.test');
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: 'cus_fixture' }))
    .mockResolvedValueOnce(Response.json({ id: 'cs_fixture', url: 'https://checkout.example.test/pay' }));
  vi.stubGlobal('fetch', fetch);
  tx([invoice]); await expect(portal.checkout(req, recordId)).resolves.toEqual({ checkout_url: 'https://checkout.example.test/pay' });
  tx([invoice], [], [{ stripe_customer_id: 'cus_fixture' }]);
  fetch.mockResolvedValueOnce(new Response('', { status: 500 }));
  await expect(portal.checkout(req, recordId)).rejects.toThrow(/Stripe/);
  const web = (type: string, object: Record<string, unknown> = { id: 'cs_fixture' }, signed = true) => {
    const body = { type, data: { object }, id: 'evt_fixture', livemode: false };
    const rawBody = Buffer.from(JSON.stringify(body)), time = Date.now() / 1000;
    const digest = createHmac('sha256', 'fixture-secret').update(time + '.').update(rawBody).digest('hex');
    return Object.assign(mockRequest({ headers: { 'stripe-signature': 't=' + time + ',v1=' + (signed ? digest : '0'.repeat(64)) } }), { body, rawBody });
  };
  expect(() => publicApi.webhook(web('other', {}, false))).toThrow(/Invalid or stale/);
  expect(publicApi.webhook(web('other'))).toEqual({ received: true });
  tx(); await expect(publicApi.webhook(web('checkout.session.expired'))).resolves.toEqual({ received: true });
  const live = { ...session, provider_mode: 'live' };
  tx([{}], [session], [session]); await expect(publicApi.webhook(web('checkout.session.expired'))).rejects.toThrow(/mode does not match/);
  const expire = tx([{}], [live], [live]);
  await expect(publicApi.webhook(web('checkout.session.expired'))).resolves.toEqual({ received: true });
  expect(expire.query.mock.calls.some(([sql]) => sql.includes("SET status='expired'"))).toBe(true);
  tx([{}], [live], [live]);
  await expect(publicApi.webhook(web('checkout.session.completed', { id: 'cs_fixture', mode: 'payment',
    customer: 'cus_fixture', payment_status: 'paid', amount_total: 600, currency: 'usd', payment_intent: 'pi_fixture' })))
    .rejects.toThrow(/amount or currency/);
});

test('live setup and revocation reuse processor state and handle loopback test endpoints', async () => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture'); vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'fixture-secret');
  vi.stubEnv('STRIPE_CHECKOUT_ORIGIN', 'https://clinic.example.test'); vi.stubEnv('STRIPE_API_BASE', 'http://127.0.0.1:8080');
  vi.stubEnv('NODE_ENV', 'production'); vi.stubEnv('STRIPE_ALLOW_TEST_MODE', '');
  tx(); await expect(portal.settings(req)).resolves.toMatchObject({ online_payments: { configured: false } });
  vi.stubEnv('STRIPE_ALLOW_TEST_MODE', 'true');
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: 'cs_fixture', url: 'http://127.0.0.1:8080/session' }));
  vi.stubGlobal('fetch', fetch);
  tx([{ stripe_customer_id: 'cus_fixture' }], [{ currency: 'USD' }]);
  await expect(portal.setup(req)).resolves.toEqual({ checkout_url: 'http://127.0.0.1:8080/session' });
  expect(String(fetch.mock.calls[0][0])).toBe('http://127.0.0.1:8080/v1/checkout/sessions');
  expect(fetch.mock.calls[0][1].body.get('currency')).toBe('usd');
  tx([{ status: 'active', is_default: false, stripe_payment_method_id: 'pm_fixture' }]);
  fetch.mockResolvedValueOnce(Response.json({ id: 'pm_fixture', customer: null }));
  await expect(portal.detach(req, recordId)).resolves.toEqual({ removed: true });
  tx([link], [link], [session]); await expect(links.revoke(actor, staffId)).rejects.toThrow(/another processor mode/);
  const live = { ...session, provider_mode: 'live' };
  tx([link], [link], [live]); fetch.mockResolvedValueOnce(Response.json({ status: 'complete' }));
  await expect(links.revoke(actor, staffId)).rejects.toThrow(/awaiting reconciliation/);
  tx([link], [link], [live]); fetch.mockResolvedValueOnce(Response.json({ status: 'open' })).mockResolvedValueOnce(Response.json({ status: 'expired' }));
  await expect(links.revoke(actor, staffId)).resolves.toEqual({ revoked: true });
  tx([invoice], [{ ...live, checkout_url: 'https://checkout.example.test/saved' }]);
  await expect(portal.checkout(req, recordId)).resolves.toEqual({ checkout_url: 'https://checkout.example.test/saved' });
  tx([{ ...invoice, status: 'voided' }]); await expect(portal.checkout(req, recordId)).rejects.toThrow(/no longer has an open balance/);
  tx([{ ...invoice, balance_due_minor: '100000000' }]); await expect(portal.checkout(req, recordId)).rejects.toThrow(/online payment limit/);
});
