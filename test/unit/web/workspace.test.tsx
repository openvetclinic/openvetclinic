// @vitest-environment jsdom
import { act } from 'react';
import { expect, test, vi } from 'vitest';
import { OpenCharts, PatientWorkspace, useConfirmPatient, usePatientWorkspace } from '../../../web/patient-context.js';
import { ParkedTasksTray, ParkTaskDialog } from '../../../web/task-tray.js';
import { ThermalPrint } from '../../../web/thermal-print.js';
import { UndoWorkspace, useOfferUndo } from '../../../web/undo.js';
import { button, click, deferred, fireEvent, get, render, renderHook, submit, tick } from './helpers.js';

test('standalone workspace consumers use inert chart and undo defaults', () => {
  const workspace = renderHook(usePatientWorkspace, undefined);
  workspace.current.select('p', 'Milo', true);
  workspace.current.close('p');
  expect(workspace.current.charts).toEqual([]);
  expect(workspace.current.recentlySwitched('p')).toBe(false);
  const undo = renderHook(useOfferUndo, undefined);
  const run = vi.fn();
  undo.current({ label: 'Move', run })();
  expect(run).not.toHaveBeenCalled();
});

test('thermal printing activates only the selected portal sheet and always clears print state', async () => {
  const { container } = render(<><ThermalPrint kind="receipt" label="Receipt">Paid</ThermalPrint>
    <ThermalPrint kind="rx-label" label="Label">Prescription</ThermalPrint></>);
  const receipt = get(document, '.thermal-receipt'), label = get(document, '.thermal-rx-label');
  const print = vi.spyOn(window, 'print').mockImplementation(() => {
    expect(document.body.classList.contains('printing-thermal')).toBe(true);
    expect(receipt.dataset.printActive).toBe('true');
    expect(label.dataset.printActive).toBeUndefined();
  });
  await click(button(container, 'Receipt'));
  expect(print).toHaveBeenCalledTimes(1);
  expect(receipt.dataset.printActive).toBeUndefined();
  expect(document.body.classList.contains('printing-thermal')).toBe(false);
  const lookup = vi.spyOn(document, 'getElementById').mockReturnValueOnce(null);
  await click(button(container, 'Label'));
  expect(lookup).toHaveBeenCalled();
  expect(print).toHaveBeenCalledTimes(1);
});

test('task forms trim notes and trays show empty, error, resume and dismissal states', async () => {
  const onClose = vi.fn(), onPark = vi.fn().mockReturnValue('Task changed');
  const view = render(<ParkTaskDialog label="Visit" onClose={onClose} onPark={onPark} />);
  get<HTMLTextAreaElement>(view.container, 'textarea').value = '  Call owner  ';
  await submit(view.container);
  expect(onPark).toHaveBeenCalledWith('Call owner');
  expect(get(view.container, '[role=alert]').textContent).toBe('Task changed');
  await click(button(view.container, 'Cancel'));
  const onResume = vi.fn(), onDismiss = vi.fn();
  const tray = { onResume, onDismiss, onClose, error: '' };
  view.rerender(<ParkedTasksTray {...tray} tasks={[]} />);
  expect(view.container.textContent).toContain('No tasks parked');
  const task = { id: '1', route: 'board', label: 'Board', note: 'Call owner', parkedAt: '2026-01-01T00:00:00Z' };
  view.rerender(<ParkedTasksTray {...tray} error="Unavailable" tasks={[task, { ...task, id: '2', label: 'Visit', note: undefined }]} />);
  expect(view.container.textContent).toContain('Call owner');
  expect(get(view.container, '[role=alert]').textContent).toBe('Unavailable');
  await click(button(view.container, 'Resume Board'));
  await click(button(view.container, 'Dismiss Visit'));
  expect(onResume).toHaveBeenCalledWith(task);
  expect(onDismiss).toHaveBeenCalledWith(expect.objectContaining({ id: '2' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('patient workspace updates chart labels and asks for confirmation only shortly after a switch', async () => {
  vi.useFakeTimers();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  let state!: ReturnType<typeof usePatientWorkspace>, approve!: ReturnType<typeof useConfirmPatient>;
  function Workspace() {
    state = usePatientWorkspace(); approve = useConfirmPatient('2', 'Milo');
    return <OpenCharts active="2" />;
  }
  const { container } = render(<PatientWorkspace><Workspace /></PatientWorkspace>);
  expect(container.textContent).toBe('');
  act(() => state.select('1', 'Ava', false));
  expect(container.textContent).toBe('');
  act(() => {
    state.select('1', 'Ava', true); state.select('1', 'Ava', true); state.select('1', 'Avocado', true);
    for (let i = 2; i <= 7; i++) state.select(String(i), i === 2 ? 'Milo' : 'Pet ' + i, true);
    state.select('2', 'Milo', true);
  });
  expect(state.charts[6].color).toMatch(/^hsl/);
  expect(get(container, '[aria-current=page]').textContent).toBe('Milo');
  expect(approve('save')).toBe(false);
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('save for Milo'));
  await tick(60_000);
  expect(approve('save')).toBe(true);
  await click(button(container, 'Close Avocado chart'));
  await click(button(container, 'Close Milo chart'));
  expect(location.hash).toBe('#clients');
  expect(state.charts.map(chart => chart.id)).toEqual(['3', '4', '5', '6', '7']);
  history.replaceState(null, '', location.pathname);
});

test('undo keeps the latest offer, handles keyboard guards and reports and expires results', async () => {
  vi.useFakeTimers();
  let offer!: ReturnType<typeof useOfferUndo>;
  function Child() { offer = useOfferUndo(); return null; }
  const { container } = render(<UndoWorkspace><Child /></UndoWorkspace>);
  const run = vi.fn(), pending = deferred<void>(), perform = vi.fn(() => pending.promise);
  let cancel!: () => void;
  act(() => { cancel = offer({ label: 'Old', run }); offer({ label: 'Current', run: perform }); });
  act(cancel);
  const blocked = [
    { repeat: true }, { isComposing: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: false }, { key: 'a' },
  ];
  const press = (init = {}) => fireEvent(window, new KeyboardEvent('keydown', { key: 'z', altKey: true, cancelable: true, ...init }));
  for (const flags of blocked) await press(flags);
  const prevented = new KeyboardEvent('keydown', { key: 'z', altKey: true, cancelable: true });
  prevented.preventDefault(); await fireEvent(window, prevented);
  const dialog = document.body.appendChild(document.createElement('dialog'));
  dialog.open = true; await press(); dialog.remove();
  expect(perform).not.toHaveBeenCalled();
  await press();
  expect(container.textContent).toContain('Undoing action');
  await act(async () => pending.resolve());
  expect(container.textContent).toContain('Action undone');
  expect(run).not.toHaveBeenCalled();
  await tick(10_000);
  expect(container.textContent).toBe('');
  act(() => { offer({ label: 'Fail', run: () => { throw new Error('Moved'); } }); });
  await click(button(container, 'Undo'));
  expect(get(container, '[role=alert]').textContent).toContain('Moved');
  act(() => { cancel = offer({ label: 'Cancel', run }); });
  act(cancel);
  expect(container.textContent).toBe('');
  act(() => { offer({ label: 'Expires', run }); });
  await tick(10_000);
  expect(container.textContent).toBe('');
});
