// @vitest-environment jsdom
import { act } from 'react';
import { expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { useBookingPreflight } from '../../../web/booking-preflight.js';
import { deferred, renderHook, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));

test('booking preflight debounces, cancels stale requests, and reports data and errors', async () => {
  vi.useFakeTimers();
  const request = vi.mocked(api), stale = deferred<unknown>(), failing = deferred<unknown>();
  request.mockReset().mockReturnValueOnce(stale.promise).mockReturnValueOnce(failing.promise)
    .mockResolvedValueOnce({ conflicts: [] }).mockRejectedValueOnce(new Error('Slot changed'));
  const hook = renderHook((body?: string) => useBookingPreflight<{ conflicts: unknown[] }>('appointments/check', body), undefined as string | undefined);
  expect(hook.current).toEqual({ data: undefined, error: undefined, pending: false });
  hook.rerender('{"id":1}');
  await tick(249);
  expect(request).not.toHaveBeenCalled();
  await tick(1);
  const signal = request.mock.calls[0][3]?.signal;
  expect(request).toHaveBeenCalledWith('appointments/check', 'POST', { id: 1 }, { passive: true, signal });
  hook.rerender('{"id":2}');
  expect(signal?.aborted).toBe(true);
  await act(async () => stale.resolve({ conflicts: ['old'] }));
  expect(hook.current.pending).toBe(true);
  await tick(250);
  hook.rerender('{"id":3}');
  await act(async () => failing.reject(new Error('stale error')));
  await tick(250);
  expect(hook.current).toEqual({ data: { conflicts: [] }, pending: false, error: undefined });
  hook.rerender('{"id":4}'); await tick(250);
  expect(hook.current).toEqual({ data: undefined, pending: false, error: 'Slot changed' });
});
