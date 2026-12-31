// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { api, ApiError, type Note } from '../../../web/api.js';
import { draftKeys, readDraft, writeDraft } from '../../../web/drafts.js';
import { useSoapDraft } from '../../../web/soap-draft.js';
import { deferred, fireEvent, renderHook, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
const request = vi.mocked(api);
const note: Note = { version: 1, subjective: '', objective: '', assessment: '', plan: '', weight_kg: null, signed_at: null };
const prefix = 'ovc:u:clinical:a:', legacy = 'ovc:soap:u:a';
const mounted = (canWrite = true, confirming = false) => {
  const onSave = vi.fn();
  const hook = renderHook(({ canWrite, confirming }) => useSoapDraft('visits/v', prefix, legacy, 'u', canWrite, confirming, onSave),
    { canWrite, confirming });
  return { hook, onSave };
};
beforeEach(() => { request.mockReset(); vi.useFakeTimers(); });

test('SOAP draft migrates legacy data, autosaves valid notes and removes acknowledged copies', async () => {
  const { hook, onSave } = mounted();
  const draft = { ...note, subjective: 'Cough', weight_kg: ' 2.5 ' };
  writeDraft(legacy, draft);
  await act(async () => { expect(await hook.current.save('manual')).toBeNull(); });
  act(() => hook.current.edit(draft));
  expect(hook.current.note).toBeUndefined();
  act(() => hook.current.load(note));
  expect(hook.current).toMatchObject({ note: draft, dirty: true, loaded: true });
  expect(readDraft(legacy)).toBeUndefined();
  expect(draftKeys(prefix, true)).toHaveLength(1);
  request.mockResolvedValueOnce({ ...draft, version: 2, draft_write_id: 'saved' });
  await tick(899); expect(request).not.toHaveBeenCalled();
  await tick(1);
  expect(request).toHaveBeenCalledWith('visits/v/note', 'PUT', expect.objectContaining({
    subjective: 'Cough', weight_kg: '2.5', sign: false, expected_author_id: 'u', draft_write_id: expect.any(String),
  }), { passive: true, signal: expect.any(AbortSignal) });
  expect(hook.current).toMatchObject({ note: { version: 2 }, dirty: false, message: 'Draft autosaved.' });
  expect(draftKeys(prefix, true)).toEqual([]);
  expect(onSave).toHaveBeenCalledOnce();
});

test('SOAP draft validates weights, distinguishes conflicts and preserves newer edits during saves', async () => {
  const { hook } = mounted(true, true);
  act(() => hook.current.load(note));
  const save = (mode: 'auto' | 'manual' | 'sign' = 'manual') => act(async () => { await hook.current.save(mode); });
  act(() => hook.current.edit({ ...note, weight_input: { unit: 'lb', value: 'bad' } }));
  await save('auto'); expect(hook.current.error).toBe('');
  await save(); expect(hook.current.error).toContain('Enter a weight in lb');
  act(() => hook.current.edit({ ...note, weight_kg: '0' }));
  await save(); expect(hook.current.error).toContain('kg');
  expect(request).not.toHaveBeenCalled();
  const pending = deferred<unknown>();
  request.mockReturnValueOnce(pending.promise);
  act(() => hook.current.edit({ ...note, subjective: 'Earlier' }));
  act(() => { void hook.current.save('manual'); });
  expect(hook.current.busy).toBe(true);
  await save('sign');
  act(() => hook.current.edit({ ...note, subjective: 'Newer' }));
  await act(async () => pending.resolve({ ...note, version: 2 }));
  expect(hook.current).toMatchObject({ note: { subjective: 'Newer', version: 2 }, dirty: true, message: 'Draft saved.' });
  request.mockRejectedValueOnce(new ApiError('Stale', 409));
  await save(); expect(hook.current.conflict).toContain('The saved note changed');
  await save(); expect(request).toHaveBeenCalledTimes(2);
  act(() => hook.current.openSaved({ ...note, version: 3 }));
  expect(hook.current).toMatchObject({ note: { version: 3 }, dirty: false, conflict: '' });
});

test('SOAP draft retries transient writes with the same id and clears rejected attempts before signing', async () => {
  const { hook } = mounted();
  act(() => hook.current.load(note));
  act(() => hook.current.edit({ ...note, subjective: 'Draft', weight_kg: '' }));
  request.mockRejectedValueOnce(new Error('Network')).mockRejectedValueOnce(new ApiError('Policy', 422))
    .mockResolvedValueOnce({ ...note, version: 2, signed_at: '2026-01-01' });
  await tick(900);
  expect(hook.current.error).toContain('Unable to reach');
  await act(async () => { expect(await hook.current.save('sign')).toBeNull(); });
  expect(hook.current.error).toContain('Wait for the current draft');
  await fireEvent(window, new Event('online'));
  await tick(4000);
  const [first, retry] = request.mock.calls;
  expect(retry[2]).toEqual(first[2]);
  expect(hook.current.error).toBe('Policy');
  await act(async () => { expect(await hook.current.save('sign')).toBe(2); });
  expect(request.mock.lastCall?.[2]).toMatchObject({ sign: true, weight_kg: null });
  expect(hook.current).toMatchObject({ message: 'Note signed and locked.', dirty: false });
  await act(async () => { expect(await hook.current.save('manual')).toBeNull(); });
});

test('SOAP draft loads alternate and acknowledged copies, and blocks edits for readonly sessions', async () => {
  const one = prefix + '1', two = prefix + '2';
  const attempt = { id: 'sent', revision: 'old', note, sign: false };
  writeDraft(one, { note, revision: 'old', attempt }, true);
  writeDraft(two, { note: { ...note, subjective: 'Kept' }, revision: 'new', attempt }, true);
  const { hook } = mounted();
  const saved = { ...note, version: 2, draft_write_id: 'sent' };
  act(() => hook.current.load(saved));
  expect(hook.current).toMatchObject({ note: { subjective: 'Kept', version: 2 }, otherKeys: [one], dirty: true });
  act(() => hook.current.chooseKey(one)); act(() => hook.current.load(saved));
  expect(hook.current).toMatchObject({ note: saved, otherKeys: [two], dirty: false });
  expect(readDraft(one, true)).toBeUndefined();
  hook.rerender({ canWrite: false, confirming: false });
  act(() => hook.current.load(saved));
  act(() => hook.current.edit({ ...saved, subjective: 'No' }));
  await act(async () => { expect(await hook.current.save('manual')).toBeNull(); });
  expect(hook.current.note).toEqual(saved);
  expect(request).not.toHaveBeenCalled();
});

test('SOAP draft flags unavailable browser storage and ignores saves completing after unmount', async () => {
  const { hook, onSave } = mounted(true, true);
  act(() => hook.current.load(note));
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  act(() => hook.current.edit({ ...note, subjective: 'Local edit' }));
  expect(hook.current).toMatchObject({ storageError: true, dirty: true });
  const pending = deferred<Note>(); request.mockReturnValueOnce(pending.promise);
  let saving!: Promise<number | null>;
  act(() => { saving = hook.current.save('manual'); });
  hook.unmount(); pending.resolve(note);
  await expect(saving).resolves.toBeNull();
  expect(onSave).not.toHaveBeenCalled();
});
