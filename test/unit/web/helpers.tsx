import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, vi } from 'vitest';

const unmounts = new Set<() => void>();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!HTMLDialogElement.prototype.showModal) {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true, value(this: HTMLDialogElement) { this.open = true; },
    });
  }
});

export function cleanup() {
  for (const unmount of unmounts) unmount();
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

export function render(node: ReactNode) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const rerender = (next: ReactNode) => act(() => root.render(next));
  const unmount = () => {
    if (!unmounts.delete(unmount)) return;
    act(() => root.unmount());
    container.remove();
  };
  unmounts.add(unmount);
  rerender(node);
  return { container, rerender, unmount };
}

export function renderHook<T, P>(hook: (props: P) => T, props: P) {
  let current: T;
  function Probe({ value }: { value: P }) { current = hook(value); return null; }
  const view = render(<Probe value={props} />);
  return { get current() { return current; }, unmount: view.unmount,
    rerender: (value: P) => view.rerender(<Probe value={value} />) };
}

export function get<E extends Element = HTMLElement>(root: ParentNode, selector: string) {
  const element = root.querySelector<E>(selector);
  if (!element) throw new Error('No element matches ' + selector);
  return element;
}

export function button(root: ParentNode, label: string) {
  const element = [...root.querySelectorAll('button')].find(node =>
    (node.getAttribute('aria-label') ?? node.textContent?.trim()) === label);
  if (!element) throw new Error('No button named ' + label);
  return element;
}

export const click = (element: HTMLElement) => act(async () => { element.click(); });
export const fireEvent = (target: EventTarget, event: Event) => act(async () => { target.dispatchEvent(event); });
export const submit = (root: ParentNode) => fireEvent(get(root, 'form'), new Event('submit', { bubbles: true, cancelable: true }));
export const settle = () => act(async () => {});
export const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function mockFetch() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
