// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { api, backupsApi } from '../../../web/api.js';
import { AuditScreen } from '../../../web/audit.js';
import { BackupsScreen } from '../../../web/backups.js';
import { CommandPalette } from '../../../web/command-palette.js';
import { staff, time } from './batch-fixtures.js';
import { button, click, deferred, fireEvent, get, mockFetch, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn(),
  backupsApi: { status: vi.fn(), run: vi.fn(), drill: vi.fn() },
}));
const request = vi.mocked(api);
const backups = vi.mocked(backupsApi);
beforeEach(() => { request.mockReset(); Object.values(backups).forEach(mock => mock.mockReset()); });

test('audit search trims filters, paginates, renders diverse actors and exports or reports errors', async () => {
  vi.useFakeTimers();
  const row = { id: 'a', occurred_at: time, actor_name: 'Vet', actor_email: 'vet@example.test', actor_role: 'admin',
    action: 'read', outcome: 'success', subject_id: 'pet', reason: 'Review', metadata: { source: 'chart' } };
  request.mockResolvedValueOnce([{ id: 'u', name: 'Vet' }])
    .mockResolvedValueOnce({ total: 26, items: [row, { id: 'b', occurred_at: time, action: 'login', outcome: 'denied', metadata: {} }] })
    .mockResolvedValueOnce({ total: 26, items: [row] }).mockResolvedValueOnce({ total: 26, items: [row] })
    .mockResolvedValueOnce({ total: 0, items: [] }).mockRejectedValueOnce(new Error('Audit unavailable'));
  const fetch = mockFetch().mockResolvedValueOnce(new Response('csv')).mockResolvedValueOnce(Response.json({}, { status: 403 }));
  const revoke = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:fixture', revokeObjectURL: revoke }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const { container } = render(<AuditScreen user={staff('staff.read', 'audit.export')} />);
  expect(container.textContent).toContain('Loading audit events');
  await settle();
  expect(container.textContent).toContain('Unauthenticated');
  expect(get(container, 'select[name=actor_id]').textContent).toContain('Vet');
  await click(button(container, 'Next')); expect(request.mock.lastCall?.[0]).toContain('offset=25');
  await click(button(container, 'Previous')); expect(request.mock.lastCall?.[0]).toContain('offset=0');
  get<HTMLInputElement>(container, '[name=q]').value = '  Milo  ';
  await submit(container);
  expect(request.mock.lastCall?.[0]).toBe('audit?q=Milo&limit=25&offset=0');
  expect(container.textContent).toContain('0 matching events');
  await click(button(container, 'Export CSV')); await tick(1000);
  expect(fetch).toHaveBeenLastCalledWith('/api/v1/audit/export?q=Milo');
  expect(revoke).toHaveBeenCalledWith('blob:fixture');
  await click(button(container, 'Export CSV'));
  expect(container.textContent).toContain('Could not export');
  await click(button(container, 'Clear filters'));
  expect(request.mock.lastCall?.[0]).toBe('audit?limit=25&offset=0');
  expect(container.textContent).not.toContain('Loading audit events');
});

test('audit shows a load error without staff listing or export permissions', async () => {
  request.mockRejectedValueOnce(new Error('Audit unavailable'));
  const { container } = render(<AuditScreen user={staff()} />);
  await settle();
  expect(get(container, '[role=alert]').textContent).toBe('Audit unavailable');
  expect(get(container, 'input[name=actor_id]').getAttribute('placeholder')).toBe('Staff UUID');
  expect(container.textContent).not.toContain('Export CSV');
});

test('backup UI refreshes results, renders recovery targets and disables operations during a hold', async () => {
  const empty = { recovery_hold: false, rpo_target_seconds: 900, rto_target_seconds: 14400,
    counts: { visits: 1, notes: 2, audit_events: 3, invoices: 4, payments: 5, attachments: 6, attachment_bytes: '100' },
    recent_backups: [], recent_drills: [] };
  const populated = { ...empty, recent_backups: [
    { id: 'b', kind: 'manual_backup', started_at: time, completed_at: time, duration_ms: 200, status: 'succeeded', size_bytes: '120', notes: 'Verified' },
    { id: 'r', kind: 'manual_backup', started_at: time, status: 'running' },
  ], recent_drills: [
    { id: 'running', started_at: time, status: 'running', measured_rpo_seconds: null, measured_rto_ms: null },
    { id: 'done', started_at: time, status: 'passed', measured_rpo_seconds: 1, measured_rto_ms: 20_000_000, data_loss_rows: 0, chart_integrity_ok: true },
  ] };
  backups.status.mockResolvedValueOnce(empty as never).mockResolvedValueOnce(populated as never)
    .mockResolvedValueOnce({ ...populated, recovery_hold: true } as never);
  const running = deferred<never>();
  backups.run.mockReturnValueOnce(running.promise);
  backups.drill.mockResolvedValueOnce({ status: 'failed', notes: 'Mismatch' } as never);
  const { container } = render(<BackupsScreen user={staff('compliance.manage')} />);
  expect(button(container, 'Run Backup Now').disabled).toBe(true);
  await settle(); expect(container.textContent).toContain('No backups recorded');
  await click(button(container, 'Run Backup Now'));
  expect(button(container, 'Running backup…').disabled).toBe(true);
  await act(async () => running.resolve({ status: 'succeeded' } as never));
  for (const label of ['Backup completed.', 'Within target', 'Outside target', 'Charts: Passed', 'Audit: Not verified', 'Charts: Pending'])
    expect(container.textContent).toContain(label);
  await click(button(container, 'Run Measured Recovery Drill'));
  expect(container.textContent).toContain('Recovery drill failed: Mismatch');
  expect(button(container, 'Run Backup Now').disabled).toBe(true);
  expect(container.textContent).toContain('Recovery hold is active');
});

test('command palette navigates command and search results and restores trigger focus', async () => {
  vi.useFakeTimers();
  if (!HTMLDialogElement.prototype.close) Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true, value(this: HTMLDialogElement) { this.open = false; },
  });
  vi.stubGlobal('scrollTo', vi.fn());
  if (!Element.prototype.scrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  const previous = document.body.appendChild(document.createElement('button')); previous.focus();
  const run = vi.fn(), onNavigate = vi.fn(), onClose = vi.fn();
  const props = { commands: [{ id: 'c', label: 'Search command', hint: 'Hint', run }], canOpenChart: true, onNavigate, onClose };
  const results = { clients: [{ id: 'c', name: 'Client', email: 'a@example.test' }],
    pets: [{ id: 'p', name: 'Pet', client_id: 'c', microchip: '123', rabies_tag: 'abc' }],
    invoices: [{ id: 'i', invoice_number: '1', appointment_id: 'a', total_minor: '100', currency: 'USD' }] };
  request.mockResolvedValueOnce(results).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ clients: [], pets: [], invoices: [] });
  const view = render(<CommandPalette {...props} initialQuery="Search" />);
  const input = get<HTMLInputElement>(view.container, 'input');
  const press = (key: string, isComposing = false) => fireEvent(input, new KeyboardEvent('keydown', { key, isComposing, bubbles: true }));
  await press('Enter', true); expect(run).not.toHaveBeenCalled();
  await press('Enter'); expect(run).toHaveBeenCalledOnce();
  await tick(180);
  await press('ArrowUp'); await press('Enter'); expect(onNavigate).toHaveBeenLastCalledWith('checkout/a');
  await press('ArrowDown');
  const options = view.container.querySelectorAll<HTMLElement>('[role=option]');
  await fireEvent(options[1], new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  await click(options[1]); expect(onNavigate).toHaveBeenLastCalledWith('clients/c');
  await click(options[2]); expect(onNavigate).toHaveBeenLastCalledWith('chart/p');
  view.rerender(<CommandPalette {...props} patientsOnly canOpenChart={false} />);
  await press('Enter'); expect(onNavigate).toHaveBeenLastCalledWith('clients/c');
  const change = async (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    await fireEvent(input, new Event('input', { bubbles: true })); await tick(180);
  };
  await change('error'); expect(view.container.textContent).toContain('Search failed: Offline');
  await change('nothing'); expect(view.container.textContent).toContain('No results found');
  const dialog = get(view.container, 'dialog');
  await fireEvent(dialog, new Event('cancel', { cancelable: true }));
  await click(dialog);
  await click(button(view.container, 'Close command palette'));
  expect(onClose).toHaveBeenCalledTimes(3);
  view.unmount(); expect(document.activeElement).toBe(previous); previous.remove();
});
