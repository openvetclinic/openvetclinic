// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { ScaleCapture } from '../../../web/scale.js';
import { ScanLookup } from '../../../web/scanner.js';
import { clinic, staff, time } from './batch-fixtures.js';
import { button, click, deferred, fireEvent, get, render, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
const request = vi.mocked(api);
beforeEach(() => { request.mockReset(); });

test('scale capture uses a serial stream, retries timeout, and closes the port', async () => {
  vi.useFakeTimers();
  const onWeight = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
  const view = render(<ScaleCapture locked onWeight={onWeight} />);
  expect(button(view.container, 'Capture from scale').disabled).toBe(true);
  view.rerender(<ScaleCapture locked={false} onWeight={onWeight} />);
  await click(button(view.container, 'Capture from scale'));
  expect(view.container.textContent).toContain('Web Serial unavailable');
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const port = { readable: new ReadableStream<Uint8Array>({ start: controller => { stream = controller; } }),
    open: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  vi.stubGlobal('navigator', { serial: { requestPort: async () => port } });
  const capture = () => click(button(view.container, 'Capture from scale'));
  const feed = (value: string) => act(async () => stream.enqueue(new TextEncoder().encode(value)));
  await capture(); expect(port.open).toHaveBeenCalledWith({ baudRate: 9600 });
  await feed('x'.repeat(130) + '\ninvalid\n');
  await tick(8000); expect(view.container.textContent).toContain('No stable reading');
  await capture(); await feed('12.5 kg\r');
  expect(onWeight).toHaveBeenLastCalledWith(12.5);
  expect(view.container.textContent).toContain('Weight captured');
  await capture(); await feed('13 kg\n'); expect(view.container.textContent).toContain('out of range');
  await capture(); view.rerender(<ScaleCapture locked onWeight={onWeight} />);
  await feed('14 kg\n'); expect(view.container.textContent).toContain('Editing is paused');
  await click(button(view.container, 'Disconnect scale'));
  expect(view.container.textContent).toContain('Scale disconnected.');
  expect(port.close).toHaveBeenCalledOnce();
});

test('scale reports ports without readable data', async () => {
  const close = vi.fn(async () => {});
  vi.stubGlobal('navigator', { serial: { requestPort: async () => ({ open: async () => {}, close, readable: null }) } });
  const { container } = render(<ScaleCapture locked={false} onWeight={() => true} />);
  await click(button(container, 'Capture from scale'));
  expect(container.textContent).toContain('did not provide a readable stream');
  expect(close).toHaveBeenCalledOnce();
});

test('scanner handles lookup failures, shared check-in, inventory and workspace fallback', async () => {
  const match = { code: '123', patients: [{ id: 'p', name: 'Milo', species: 'cat', client_id: 'c', client_name: 'Owner',
    microchip: '123', rabies_tag: 'tag', check_in_appointment: { id: 'a', version: 1, is_shared_booking: true,
      primary_patient_name: 'Milo', starts_at: time, reason: 'Exam' } }], inventory_items: [
    { id: 'i', name: 'Item', code: 'SKU', track_stock: true, on_hand: 2, lot: { lot_number: 'L', on_hand: 2, expires_on: '2026-12-31' } },
    { id: 'j', name: 'Nonstock', track_stock: false },
  ] };
  request.mockRejectedValueOnce(new Error('Lookup failed')).mockResolvedValueOnce(match)
    .mockRejectedValueOnce(new Error('Check-in conflict')).mockResolvedValueOnce({}).mockResolvedValueOnce({ code: 'X', patients: [], inventory_items: [] });
  const navigate = vi.fn().mockReturnValue(false), search = vi.fn(), onCheckIn = vi.fn();
  const props = { user: staff('appointments.status','clinical.read','catalog.manage'), clinic, navigate, search, onCheckIn };
  const view = render(<ScanLookup {...props} offline />);
  expect(button(view.container, 'Scan').disabled).toBe(true);
  view.rerender(<ScanLookup {...props} offline={false} />);
  await click(button(view.container, 'Scan'));
  const input = get<HTMLInputElement>(view.container, 'input');
  const code = async (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    await fireEvent(input, new Event('input', { bubbles: true })); await submit(view.container);
  };
  await code('123'); expect(view.container.textContent).toContain('Lookup failed');
  await submit(view.container); expect(view.container.textContent).toContain('Lot: L');
  const check = () => click(button(view.container, 'Check in shared visit (Milo)'));
  await check(); expect(view.container.textContent).toContain('Check-in conflict');
  await check(); expect(onCheckIn).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith('appointments/a/status', 'POST', { status: 'checked_in', version: 1 }, { expectedStaff: 'u' });
  await click(button(view.container, 'Open chart')); expect(navigate).toHaveBeenLastCalledWith('chart/p');
  await click(button(view.container, 'Open inventory')); expect(navigate).toHaveBeenLastCalledWith('inventory');
  await click(button(view.container, 'Open client')); expect(navigate).toHaveBeenLastCalledWith('clients/c');
  await code('X'); expect(view.container.textContent).toContain('No match found');
  await click(button(view.container, 'Search workspace')); expect(search).toHaveBeenCalledWith('X');
  expect(view.container.querySelector('dialog')).toBeNull();
});
test('scale closes naturally when its stream ends and cancels an active reader on unmount', async () => {
  const cancel = vi.fn(), close = vi.fn(async () => {});
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const requestPort = async () => ({ open: async () => {}, close, readable: new ReadableStream({
    start(controller) { stream = controller; }, cancel,
  }) });
  vi.stubGlobal('navigator', { serial: { requestPort } });
  const view = render(<ScaleCapture locked={false} onWeight={() => true} />);
  await click(button(view.container, 'Capture from scale'));
  await act(async () => stream.close());
  expect(view.container.textContent).toContain('Scale disconnected — enter weight manually');
  await click(button(view.container, 'Capture from scale'));
  view.unmount();
  await act(async () => {});
  expect(cancel).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(2);
});

test('keyboard wedge ignores typing, starts a lookup and checks in an individual visit', async () => {
  request.mockResolvedValueOnce({ code: '1234', inventory_items: [], patients: [{
    id: 'p', name: 'Milo', client_id: 'c', client_name: 'Owner', species: 'cat',
    check_in_appointment: { id: 'a', version: 2, starts_at: time, is_shared_booking: false },
  }] }).mockResolvedValueOnce({});
  const navigate = vi.fn().mockReturnValue(true);
  const { container } = render(<ScanLookup user={staff('appointments.status')} offline={false} navigate={navigate} search={vi.fn()} onCheckIn={vi.fn()} />);
  const keys = async (target: EventTarget) => {
    for (const key of ['1','2','3','4','Enter']) await fireEvent(target, new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  };
  const field = document.body.appendChild(document.createElement('input'));
  await keys(field); field.remove();
  expect(request).not.toHaveBeenCalled();
  await keys(window);
  expect(request.mock.lastCall?.[0]).toBe('search/scan?code=1234');
  await click(button(container, 'Check in now: Milo'));
  expect(container.textContent).toContain('Milo checked in.');
  await click(button(container, 'Open client'));
  expect(navigate).toHaveBeenCalledWith('clients/c');
  expect(container.querySelector('dialog')).toBeNull();
  await click(button(container, 'Scan'));
  await submit(container);
  await click(button(container, 'Close dialog'));
  expect(container.querySelector('dialog')).toBeNull();
});

test('scale unmount during selection prevents opening and rejected cleanup is harmless', async () => {
  const selectPort = deferred<{ open: () => Promise<void> }>();
  const lateOpen = vi.fn(async () => {});
  const requestPort = vi.fn().mockReturnValueOnce(selectPort.promise).mockResolvedValueOnce({
    open: async () => {},
    close: vi.fn().mockRejectedValue(new Error('Port already closed')),
    readable: new ReadableStream({ cancel: () => Promise.reject(new Error('Reader already closed')) }),
  });
  vi.stubGlobal('navigator', { serial: { requestPort } });
  const props = { locked: false, onWeight: vi.fn() };
  const selecting = render(<ScaleCapture {...props} />);
  await click(button(selecting.container, 'Capture from scale'));
  selecting.unmount();
  await act(async () => selectPort.resolve({ open: lateOpen }));
  expect(lateOpen).not.toHaveBeenCalled();
  const connected = render(<ScaleCapture {...props} />);
  await click(button(connected.container, 'Capture from scale'));
  await click(button(connected.container, 'Disconnect scale'));
  expect(connected.container.textContent).toContain('Scale disconnected.');
  expect(props.onWeight).not.toHaveBeenCalled();
});
