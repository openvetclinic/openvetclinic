// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, download } from '../../../web/api.js';
import { ClinicImportScreen } from '../../../web/clinic-import.js';
import { TextToPayLinkDialog, TextToPayScreen } from '../../../web/text-to-pay.js';
import { clinic, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn(), download: vi.fn() }));
const request = vi.mocked(api);
beforeEach(() => { request.mockReset(); vi.mocked(download).mockReset(); });
const settings = { configured: true, mode: 'mock' };
const invoice = { invoice_number: 'A1', amount_minor: '4250', currency: 'USD', status: 'open', expires_at: time,
  branding: { clinic_name: 'Clinic', location_name: 'Main', logo_data_url: null }, online_payments: settings };

test.each([['changed', 'balance has changed'], ['closed', 'has been closed'], ['expiring', 'expires too soon'], ['paid', 'has been paid']])(
  'public payment shows the %s outcome', async (status, message) => {
    request.mockResolvedValueOnce({ ...invoice, status });
    const { container } = render(<TextToPayScreen token="fixture" state="returned" />);
    expect(container.textContent).toContain('Loading invoice');
    await settle(); expect(container.textContent).toContain(message);
    expect(container.querySelector('button')).toBeNull();
  },
);

test('public payment handles mock success, cancellation, unavailable setup and processor failure', async () => {
  request.mockResolvedValueOnce(invoice).mockRejectedValueOnce(new Error('Checkout failed')).mockResolvedValueOnce({})
    .mockResolvedValueOnce({ ...invoice, online_payments: { configured: false } }).mockRejectedValueOnce(new Error('Expired'));
  const view = render(<TextToPayScreen token="demo" state="mock-abc" />);
  await settle();
  await click(button(view.container, 'Complete demo checkout'));
  expect(view.container.textContent).toContain('Checkout failed');
  await click(button(view.container, 'Complete demo checkout'));
  expect(request).toHaveBeenLastCalledWith('pay/demo/mock/abc/complete', 'POST');
  expect(location.hash).toBe('#pay/demo/returned');
  history.replaceState(null, '', location.pathname);
  view.rerender(<TextToPayScreen key="off" token="off" state="cancelled" />);
  await settle(); expect(view.container.textContent).toContain('Checkout was cancelled');
  expect(view.container.textContent).toContain('Online payments are not available');
  view.rerender(<TextToPayScreen key="bad" token="bad" />); await settle();
  expect(get(view.container, '[role=alert]').textContent).toBe('Expired');
});

test('staff create, copy and revoke payment links and distinguish settled link states', async () => {
  const link = { id: 'l', expires_at: '2099-01-01', amount_minor: '100', currency: 'USD' };
  const list = { online_payments: settings, links: [link, { ...link, id: 'paid', paid_at: time },
    { ...link, id: 'revoked', revoked_at: time }, { ...link, id: 'expired', expires_at: '2000-01-01' }] };
  request.mockResolvedValueOnce({ online_payments: settings, links: [] }).mockResolvedValueOnce({ ...link, url: '/pay/test' })
    .mockResolvedValueOnce(list).mockResolvedValueOnce({}).mockResolvedValueOnce({ ...list, links: list.links.slice(1) });
  const clipboard = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Denied'));
  vi.stubGlobal('navigator', { clipboard: { writeText: clipboard } });
  const { container } = render(<TextToPayLinkDialog invoiceId="i" clinic={clinic} onClose={vi.fn()} />);
  await settle(); expect(container.textContent).toContain('No links have been generated');
  await click(button(container, 'Generate link'));
  expect(container.textContent).toMatch(/Paid.*Revoked.*Expired/);
  const url = get<HTMLInputElement>(container, 'input[type=url]');
  await fireEvent(url, new FocusEvent('focusin', { bubbles: true }));
  await click(button(container, 'Copy link'));
  expect(clipboard).toHaveBeenCalledWith(location.origin + '/pay/test');
  expect(container.textContent).toContain('Payment link copied');
  await click(button(container, 'Copy link'));
  expect(container.textContent).toContain('Could not copy automatically');
  await click(button(container, 'Revoke link'));
  expect(request).toHaveBeenCalledWith('payments/text-to-pay/l/revoke', 'POST');
  expect(container.querySelector('input')).toBeNull();
});

test('clinic import maps UTF-8 input, previews blockers, applies clean rows and exports CSV', async () => {
  const kinds = ['clients','patients','catalog','opening_balances','appointments','reminders'];
  const base = Object.fromEntries(kinds.map(k => [k, []]));
  const report = { ...base, can_apply: true, batch_id: 'batch', created: Object.fromEntries(kinds.map(k => [k, k === 'clients' ? 1 : 0])),
    clients: [{ line: 2, name: 'Owner', source_id: 'c', status: 'ready', messages: [] }] };
  request.mockResolvedValueOnce({ ...report, can_apply: false, clients: [{ ...report.clients[0], status: 'duplicate', messages: ['Duplicate ID'] }] })
    .mockResolvedValueOnce(report).mockResolvedValueOnce(report).mockRejectedValueOnce(new Error('Import unavailable'));
  vi.mocked(download).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Export failed'));
  const { container } = render(<ClinicImportScreen />);
  expect(button(container, 'Preview import').disabled).toBe(true);
  const input = async (field: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    await fireEvent(field, new Event('input', { bubbles: true }));
  };
  await input(get(container, '#import-source'), 'Legacy');
  await click(button(container, 'Map clients columns'));
  const map = get<HTMLInputElement>(container, '#import-map-clients input');
  await input(map, 'legacy_id'); await input(map, ''); await input(map, 'legacy_id');
  await click(button(container, 'Hide clients columns'));
  const fileInput = get<HTMLInputElement>(container, '#import-file-clients');
  async function file(value?: object) {
    Object.defineProperty(fileInput, 'files', { configurable: true, value: value ? [value] : [] });
    await fireEvent(fileInput, new Event('change', { bubbles: true }));
  }
  await file();
  await file({ size: 500001 }); expect(container.textContent).toContain('smaller than 500 KB');
  await file({ size: 20, arrayBuffer: async () => new TextEncoder().encode('id,name\n1,Owner').buffer });
  await submit(container); expect(container.textContent).toContain('Resolve the duplicate');
  expect(request.mock.lastCall?.[2]).toMatchObject({ source: 'Legacy', clients: 'id,name\n1,Owner', mapping: { clients: expect.any(Object) } });
  await submit(container);
  await click(button(container, 'Apply import')); expect(container.textContent).toContain('1 clients');
  expect(container.textContent).toContain('Imported');
  await submit(container); expect(container.textContent).toContain('Import unavailable');
  await click(button(container, 'Download clients CSV'));
  expect(download).toHaveBeenCalledWith('clinic-import/export/clients', 'clinic-clients-export.csv');
  await click(button(container, 'Download pets CSV')); expect(container.textContent).toContain('Export failed');
});
test('Stripe checkout posts an encoded token and follows the returned checkout URL', async () => {
  request.mockResolvedValueOnce({ ...invoice, online_payments: { configured: true, mode: 'stripe' }, branding: { ...invoice.branding, logo_data_url: '/logo.svg' } })
    .mockResolvedValueOnce({ checkout_url: '#processor' });
  const { container } = render(<TextToPayScreen token="demo/token" />);
  await settle();
  await click(button(container, 'Pay now'));
  expect(request).toHaveBeenLastCalledWith('pay/demo%2Ftoken/checkout', 'POST');
  expect(location.hash).toBe('#processor');
  history.replaceState(null, '', location.pathname);
});

test('payment link dialog recovers from a failed mutation and handles disabled configuration', async () => {
  request.mockResolvedValueOnce({ online_payments: settings, links: [] }).mockRejectedValueOnce(new Error('Link rejected'))
    .mockResolvedValueOnce({ online_payments: { configured: false }, links: [] });
  const close = vi.fn();
  const view = render(<TextToPayLinkDialog invoiceId="i" clinic={clinic} onClose={close} />);
  await settle();
  await click(button(view.container, 'Generate link'));
  expect(view.container.textContent).toContain('Link rejected');
  await click(button(view.container, 'Close dialog'));
  expect(close).toHaveBeenCalledOnce();
  view.rerender(<TextToPayLinkDialog key="new" invoiceId="j" clinic={clinic} onClose={close} />);
  await settle();
  expect(view.container.textContent).toContain('Online payments are not available');
});
