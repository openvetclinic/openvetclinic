// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, download, type Recall, type Vaccination } from '../../../web/api.js';
import { RecallQueue, RecallRules } from '../../../web/recalls.js';
import { VaccinesAndRecalls } from '../../../web/vaccines.js';
import { day, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn(), download: vi.fn() }));
const request = vi.mocked(api);
beforeEach(() => { request.mockReset(); vi.mocked(download).mockReset(); });
const item = { id: 'i', active: true, track_stock: true, description: 'Rabies', code: 'RAB' };
const inactive = { ...item, id: 'old', active: false, code: 'OLD' };
const rule = { id: 'r', catalog_item_id: 'old', name: 'Yearly', catalog_code: 'OLD', catalog_name: 'Rabies', interval_months: 12,
  active: false, email: true, sms: true, postcard: true, first_notice_days: 20, second_notice_days: 10, overdue_notice_days: 2, template: 'Due' };
const recall: Recall = { id: 'r', title: 'Yearly', patient: 'Milo', client: 'Owner', due_on: day, stage: 'upcoming', status: 'open', status_reason: '', deliveries: [] };

async function choose(node: ParentNode, selector: string, value: string) {
  const field = get<HTMLSelectElement>(node, selector); field.value = value;
  await fireEvent(field, new Event('change', { bubbles: true }));
}

test('preventive care writes vaccination and recall records, signs and downloads certificates', async () => {
  const change = vi.fn(), user = staff('clinical.write','clinical.sign');
  request.mockResolvedValueOnce([item, inactive]).mockResolvedValueOnce([{ id: 'lot', lot_number: '42', expires_on: null }])
    .mockRejectedValueOnce(new Error('Save conflict')).mockResolvedValue({});
  const props = { id: 'p', today: day, onChange: change, user, vaccinations: [], recalls: [] };
  const view = render(<VaccinesAndRecalls {...props} user={staff()} />);
  expect(view.container.textContent).toContain('No open preventive');
  expect(view.container.querySelector('button')).toBeNull();
  const vaccine = { id: 'v', vaccine_name: 'Rabies', antigen: 'Rabies', lot_number: '42', expiration_date: day, administered_on: day,
    due_on: day, signed_at: null, signed_by_name: null } as Vaccination;
  view.rerender(<VaccinesAndRecalls {...props} vaccinations={[vaccine, { ...vaccine, id: 's', signed_at: time, signed_by_name: 'Vet',
    expiration_date: null, lot_number: '', due_on: null }]} recalls={[recall]} />);
  await click(button(view.container, 'Record vaccination'));
  expect(get(view.container, 'select').textContent).not.toContain('OLD');
  await choose(view.container, '[name=catalog_item_id]', 'i');
  await choose(view.container, '[name=stock_lot_id]', 'lot');
  await submit(view.container); expect(view.container.textContent).toContain('Save conflict');
  await submit(view.container);
  expect(request).toHaveBeenLastCalledWith('patients/p/vaccines', 'POST', expect.objectContaining({ vaccine_name: 'Rabies', catalog_item_id: 'i', stock_lot_id: 'lot' }));
  await click(button(view.container, 'Add recall'));
  get<HTMLInputElement>(view.container, '[name=title]').value = 'Recall';
  await submit(view.container);
  expect(request).toHaveBeenLastCalledWith('patients/p/recalls', 'POST', expect.objectContaining({ title: 'Recall' }));
  await click(button(view.container, 'Complete'));
  await click(button(view.container, 'Dismiss'));
  expect(request).toHaveBeenLastCalledWith('recalls/r', 'PATCH', { status: 'dismissed' });
  await click(button(view.container, 'Sign')); await click(button(view.container, 'Cancel'));
  await click(button(view.container, 'Sign')); await click(button(view.container, 'Sign vaccination'));
  expect(request).toHaveBeenLastCalledWith('patients/p/vaccines/v/sign', 'POST');
  await click(button(view.container, 'Download PDF'));
  expect(download).toHaveBeenCalledWith('patients/p/vaccines/s/certificate.pdf', 'vaccination-certificate.pdf');
  expect(change).toHaveBeenCalledTimes(5);
});

test('recall rules handle empty lists and create/edit rules with an eligible catalog', async () => {
  request.mockResolvedValueOnce([]).mockResolvedValueOnce([item, inactive]).mockRejectedValueOnce(new Error('Already exists'))
    .mockResolvedValueOnce({}).mockResolvedValueOnce([rule]).mockResolvedValueOnce([item,inactive])
    .mockResolvedValueOnce({}).mockResolvedValueOnce([{ ...rule, active: true }]);
  const { container } = render(<RecallRules />);
  expect(container.textContent).toContain('Loading recall rules');
  await settle(); expect(container.textContent).toContain('No recall rules configured');
  await click(button(container, 'Add recall rule'));
  expect(get(container, 'select').textContent).not.toContain('OLD');
  await choose(container, 'select', 'i');
  await submit(container); expect(container.textContent).toContain('Already exists');
  await submit(container);
  expect(request).toHaveBeenCalledWith('recall-rules', 'POST', expect.objectContaining({ catalog_item_id: 'i', interval_months: 12 }));
  await click(button(container, 'Edit'));
  expect(get<HTMLSelectElement>(container, 'select').value).toBe('old');
  await submit(container);
  expect(request).toHaveBeenCalledWith('recall-rules/r', 'PUT', expect.objectContaining({ email: true, sms: true, postcard: true }));
});

test('recall queue filters statuses, processes notices and downloads postcard records', async () => {
  const rows = [recall, { ...recall, id: 'r2', status: 'suppressed', status_reason: 'No consent',
    deliveries: [{ id: 'd', stage: 'first_notice', channel: 'email', status: 'ignored', detail: 'No email' }] }];
  request.mockResolvedValueOnce(rows).mockResolvedValueOnce({ sent: 2, failed: 1, suppressed: 0 }).mockResolvedValueOnce(rows)
    .mockResolvedValueOnce([]).mockResolvedValueOnce({ sent: 0, failed: 0, suppressed: 0 }).mockResolvedValueOnce([])
    .mockResolvedValueOnce([]);
  vi.mocked(download).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Export failed'));
  const { container } = render(<RecallQueue />);
  await settle();
  expect(container.textContent).toContain('No delivery attempts');
  expect(container.textContent).toContain('No consent');
  await click(button(container, 'Process due recalls')); expect(container.textContent).toContain('2 sent, 1 failed');
  await choose(container, 'select', '');
  expect(request.mock.lastCall?.[0]).toBe('recalls');
  expect(container.textContent).toContain('No recalls match');
  await click(button(container, 'Process due recalls')); expect(container.textContent).toContain('No new notices');
  await click(button(container, 'Export postcards CSV'));
  expect(download).toHaveBeenCalledWith('recalls/postcards.csv', 'postcards.csv');
  await click(button(container, 'Export postcards CSV')); expect(container.textContent).toContain('Export failed');
});
test('preventive care falls back to manual vaccination and reports catalog or lot errors', async () => {
  request.mockRejectedValueOnce(new Error('Catalog unavailable')).mockResolvedValueOnce({})
    .mockResolvedValueOnce([item]).mockRejectedValueOnce(new Error('Lot unavailable'));
  const { container } = render(<VaccinesAndRecalls id="p" today={day} user={staff('clinical.write')} onChange={vi.fn()}
    recalls={[]} vaccinations={[]} />);
  await click(button(container, 'Record vaccination'));
  expect(container.textContent).toContain('Catalog unavailable');
  const name = get<HTMLInputElement>(container, '[name=vaccine_name]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Manual vaccine');
  await fireEvent(name, new Event('input', { bubbles: true }));
  await submit(container);
  expect(request).toHaveBeenLastCalledWith('patients/p/vaccines','POST',expect.objectContaining({ vaccine_name: 'Manual vaccine',
    catalog_item_id: null, stock_lot_id: null, expiration_date: null, due_on: null }));
  await click(button(container, 'Record vaccination'));
  await choose(container, '[name=catalog_item_id]', 'i');
  expect(container.textContent).toContain('Lot unavailable');
  expect(container.textContent).toContain('No available lots');
  await click(button(container, 'Close dialog'));
  expect(container.querySelector('dialog')).toBeNull();
});

test('recall panels show rule, catalog and queue read errors', async () => {
  request.mockRejectedValueOnce(new Error('Rules unavailable')).mockRejectedValueOnce(new Error('Catalog unavailable'))
    .mockRejectedValueOnce(new Error('Queue unavailable'));
  const rules = render(<RecallRules />);
  await settle(); expect(rules.container.textContent).toContain('Rules unavailable');
  await click(button(rules.container, 'Add recall rule'));
  expect(rules.container.textContent).toContain('Catalog unavailable');
  await click(button(rules.container, 'Close dialog'));
  expect(rules.container.querySelector('dialog')).toBeNull();
  const queue = render(<RecallQueue />);
  await settle(); expect(queue.container.textContent).toContain('Queue unavailable');
});
