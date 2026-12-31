import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { request } from 'node:https';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AiScribeSettingsController, AiSoapDraftsController, decryptAiApiKey, encryptAiApiKey, hasPendingAiDraft,
  maskApiKey, validateAiBaseUrl } from '../../../server/ai-scribe.js';
import { mockClient, mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));
vi.mock('node:https', () => ({ request: vi.fn() }));

const settings = new AiScribeSettingsController(), drafts = new AiSoapDraftsController(), actor = staff();
const created_at = new Date('2026-06-01T12:00:00Z');
const input = { enabled: true, provider: 'openai_compatible', base_url: 'https://llm.example.test/v1', model: 'fixture-model' };
const config = { ...input, api_key_hint: 'fixt…-key', updated_at: created_at };
const visit = { id: recordId, patient_id: relatedId, type_name: 'Exam' };
const draft = { id: relatedId, visit_id: recordId, author_id: actor.id, status: 'pending_review', created_at,
  provider: input.provider, model: input.model, generated_subjective: 'Cough', generated_objective: '', generated_assessment: '', generated_plan: '' };
function tx(...rows: Record<string, unknown>[][]) {
  const db = mockPool({ auditRows: true }); db.rows([]);
  for (const row of rows) db.rows(row);
  return db;
}
const addresses = vi.mocked(lookup as (host: string, options: { all: true }) => Promise<{ address: string; family: number }[]>);
beforeEach(() => {
  vi.stubEnv('AI_ENCRYPTION_KEY', 'development test fixture'); vi.stubEnv('OVC_AI_ALLOW_LOOPBACK', '');
  addresses.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });
function providerResponse(data: unknown, statusCode = 200) {
  const sent = vi.fn();
  vi.mocked(request).mockImplementationOnce(((_url: URL, options: { lookup: (host: string, opts: object,
    cb: (err: unknown, address: string, family: number) => void) => void }, cb: (res: unknown) => void) => {
    const target = vi.fn();
    options.lookup(_url.hostname, {}, target);
    expect(target).toHaveBeenCalledWith(null, expect.any(String), expect.any(Number));
    return Object.assign(new EventEmitter(), { end(body: string) {
      sent(_url.pathname, JSON.parse(body));
      const response = Object.assign(new EventEmitter(), { statusCode });
      cb(response); response.emit('data', Buffer.from(JSON.stringify(data))); response.emit('end');
    } });
  }) as typeof request);
  return sent;
}

test('AI provider URLs are normalized and only HTTPS or explicitly enabled loopback HTTP is accepted', () => {
  expect(validateAiBaseUrl(' https://llm.example.test/v1/// ')).toBe(input.base_url);
  for (const bad of ['not a url', 'https://user:pass@llm.example.test', 'https://llm.example.test?model=a',
    'https://llm.example.test#x', 'http://127.0.0.1:8080', 'http://llm.example.test']) {
    expect(() => validateAiBaseUrl(bad)).toThrow(/HTTPS base URL/);
  }
  vi.stubEnv('OVC_AI_ALLOW_LOOPBACK', '1');
  expect(validateAiBaseUrl('http://127.0.0.1:8080/v1')).toBe('http://127.0.0.1:8080/v1');
});

test('API keys round-trip in encrypted storage and summaries only contain a masked hint', () => {
  const encrypted = encryptAiApiKey('fixture-key');
  expect(encrypted).toMatch(/^enc:v1:/);
  expect(decryptAiApiKey(encrypted)).toBe('fixture-key');
  expect(decryptAiApiKey('not an envelope')).toBeNull();
  vi.stubEnv('AI_ENCRYPTION_KEY', 'another fixture');
  expect(decryptAiApiKey(encrypted)).toBeNull();
  expect(maskApiKey(' fixture-key ')).toBe('fixt…-key');
  expect(maskApiKey('1234')).toBe('••••34');
  expect(maskApiKey('123')).toBe('••••');
});

test('settings save and clear keys, and changing endpoints requires explicit credential replacement', async () => {
  tx(); await expect(settings.getConfig()).resolves.toMatchObject({ enabled: false, configured: false, provider: 'openai' });
  tx(); await expect(settings.updateConfig(actor, input)).rejects.toThrow(/Add a BYO/);
  const encrypted = encryptAiApiKey('fixture-key'), stored = { ...config, api_key_encrypted: encrypted };
  const db = tx([], [stored]);
  const result = await settings.updateConfig(actor, { ...input, api_key: 'fixture-key' });
  expect(result).toMatchObject({ enabled: true, api_key_hint: config.api_key_hint });
  expect(result).not.toHaveProperty('api_key_encrypted');
  const saved = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO integrations.ai_scribe_config'))?.[1];
  expect(decryptAiApiKey(String(saved?.[6]))).toBe('fixture-key');
  tx([stored]); await expect(settings.updateConfig(actor, { ...input, base_url: 'https://different.example.test' })).rejects.toThrow(/Re-enter your API key/);
  tx([stored], [{ ...stored, enabled: false, api_key_encrypted: null, api_key_hint: null }]);
  await expect(settings.updateConfig(actor, { ...input, enabled: false, clear_api_key: true })).resolves.toMatchObject({ has_api_key: false, enabled: false });
  const provider = tx(); provider.direct.rows([{ ...stored, api_key_encrypted: 'invalid' }]);
  await expect(settings.testConfig(actor)).rejects.toThrow(/could not be decrypted/);
  await expect(settings.testConfig(actor)).rejects.toThrow(/Save a BYO/);
});

test('draft listing and discard keep review state, reject reviewed drafts and report pending status', async () => {
  const db = mockClient(); await expect(hasPendingAiDraft(db.db, recordId)).resolves.toBe(false);
  db.rows([{}]); await expect(hasPendingAiDraft(db.db, recordId)).resolves.toBe(true);
  tx([visit]); await expect(drafts.list(recordId)).resolves.toEqual({ configured: false, enabled: false, provider: null, model: null, drafts: [] });
  tx([visit], [{ ...config, api_key_encrypted: encryptAiApiKey('fixture-key') }], [draft]);
  await expect(drafts.list(recordId)).resolves.toMatchObject({ enabled: true, drafts: [{ generated: { subjective: 'Cough' } }] });
  tx([visit], [{ ...draft, status: 'accepted' }]); await expect(drafts.discard(actor, recordId, relatedId)).rejects.toThrow(/already been reviewed/);
  tx([visit], [draft], [], [{ ...draft, status: 'discarded', reviewed_at: created_at }]);
  await expect(drafts.discard(actor, recordId, relatedId)).resolves.toMatchObject({ status: 'discarded', reviewed_at: created_at.toISOString() });
});

test('generate rejects signed notes and missing or unreadable settings before invoking a provider', async () => {
  const note = { transcript: 'Patient has a cough' };
  tx([visit], [{ signed_at: created_at }]); await expect(drafts.generate(actor, recordId, note)).rejects.toThrow(/signed and locked/);
  tx([visit], [], []); await expect(drafts.generate(actor, recordId, note)).rejects.toThrow(/not configured/);
  tx([visit], [], [], [{ ...config, api_key_encrypted: 'invalid' }]);
  await expect(drafts.generate(actor, recordId, note)).rejects.toThrow(/could not be decrypted/);
});

test('provider tests handle OpenAI and Anthropic response formats and distinguish provider errors', async () => {
  const db = tx(), stored = { ...config, api_key_encrypted: encryptAiApiKey('fixture-key') };
  const send = providerResponse({ choices: [{ message: { content: '{"ok":true}' } }] });
  db.direct.rows([{ ...stored, provider: 'openai' }]);
  await expect(settings.testConfig(actor)).resolves.toMatchObject({ ok: true, provider: 'openai' });
  expect(send).toHaveBeenCalledWith('/v1/chat/completions', expect.objectContaining({ response_format: { type: 'json_object' } }));
  const anthropic = providerResponse({ content: [{ type: 'tool_use' }, { type: 'text', text: '{"ok":true}' }] });
  db.direct.rows([{ ...stored, provider: 'anthropic' }]);
  await expect(settings.testConfig(actor)).resolves.toMatchObject({ ok: true, provider: 'anthropic' });
  expect(anthropic).toHaveBeenCalledWith('/v1/messages', expect.objectContaining({ model: input.model }));
  providerResponse({}, 503); db.direct.rows([stored]); await expect(settings.testConfig(actor)).rejects.toThrow(/Could not reach/);
  providerResponse({ content: [] }); db.direct.rows([{ ...stored, provider: 'anthropic' }]); await expect(settings.testConfig(actor)).rejects.toThrow(/Could not reach/);
  addresses.mockResolvedValueOnce([{ address: '10.0.0.3', family: 4 }]); db.direct.rows([stored]);
  await expect(settings.testConfig(actor)).rejects.toThrow(/Could not reach/);
  expect(request).toHaveBeenCalledTimes(4);
});

test('provider connection retries the next address and rejects an empty provider response', async () => {
  const db = tx(), stored = { ...config, api_key_encrypted: encryptAiApiKey('fixture-key') };
  addresses.mockResolvedValueOnce([{ address: '2606:4700::1111', family: 6 }, { address: '8.8.8.8', family: 4 }]);
  vi.mocked(request).mockImplementationOnce((() => {
    const req = Object.assign(new EventEmitter(), { end: () => req.emit('error', new Error('connection refused')) });
    return req;
  }) as unknown as typeof request);
  providerResponse({ choices: [{ message: { content: '{}' } }] }); db.direct.rows([stored]);
  await expect(settings.testConfig(actor)).resolves.toMatchObject({ ok: true });
  providerResponse({ choices: [{ message: { content: ' ' } }] }); db.direct.rows([stored]);
  await expect(settings.testConfig(actor)).rejects.toThrow(/Could not reach/);
});

test('generation trims SOAP output, rejects malformed responses and rechecks notes before writing', async () => {
  const stored = { ...config, api_key_encrypted: encryptAiApiKey('fixture-key') };
  const note = { transcript: 'Patient has a cough' }, data = { subjective: ' Cough ', objective: '', assessment: '', plan: '' };
  const providerData = (content: string) => ({ choices: [{ message: { content } }] });
  tx([visit], [], [], [stored]); providerResponse(providerData('not SOAP'));
  await expect(drafts.generate(actor, recordId, note)).rejects.toThrow(/transcript and note were preserved/);
  tx([visit], [], [], [stored], [], [], [visit], [{ signed_at: created_at }]); providerResponse(providerData(JSON.stringify(data)));
  await expect(drafts.generate(actor, recordId, note)).rejects.toThrow(/signed while/);
  const db = tx([visit], [{ weight_kg: '10', vitals: { pulse: '110' } }], [{ species: 'dog', breed: 'Mix' }], [stored],
    [], [], [visit], [], [{ id: relatedId }], [draft]);
  const sent = providerResponse(providerData('```json\n' + JSON.stringify(data) + '\n```'));
  await expect(drafts.generate(actor, recordId, note)).resolves.toMatchObject({ generated: { subjective: 'Cough' } });
  expect(sent).toHaveBeenCalledWith('/v1/chat/completions', expect.objectContaining({ messages: expect.arrayContaining([
    expect.objectContaining({ content: expect.stringContaining('Recorded weight: 10 kg') }),
  ]) }));
  expect(db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO clinical.ai_soap_draft'))?.[1]?.slice(-4)).toEqual(['Cough', '', '', '']);
});

test('accept creates or appends note text and rejects stale, signed, reviewed and oversized changes', async () => {
  const note = { version: 1, subjective: 'History', objective: '', assessment: 'Pending', plan: '' };
  const text = { subjective: 'Cough', objective: '', assessment: '', plan: '' };
  const accept = (extra = {}) => drafts.accept(actor, recordId, relatedId, { ...text, ...extra });
  tx([visit], [{ ...note, signed_at: created_at }]); await expect(accept()).rejects.toThrow(/signed and locked/);
  tx([visit], [note]); await expect(accept({ expected_note_version: 0 })).rejects.toThrow(/changed in another session/);
  tx([visit], [], [{ ...draft, status: 'accepted' }]); await expect(accept()).rejects.toThrow(/already been reviewed/);
  tx([visit], [{ ...note, subjective: 'a'.repeat(12000) }], [draft]); await expect(accept({ mode: 'append' })).rejects.toThrow(/12,000-character/);
  const inserted = tx([visit], [], [draft], [], [], [{ ...draft, status: 'accepted' }]);
  await expect(accept()).resolves.toMatchObject({ status: 'accepted' });
  expect(inserted.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO clinical.note'))?.[1]?.[3]).toBe('Cough');
  const appended = tx([visit], [note], [draft], [], [], [{ ...draft, status: 'accepted' }]);
  await expect(accept({ mode: 'append', subjective: 'New cough' })).resolves.toMatchObject({ status: 'accepted' });
  expect(appended.query.mock.calls.find(([sql]) => sql.includes('UPDATE clinical.note'))?.[1]?.slice(3, 6)).toEqual(['History\nNew cough', '', 'Pending']);
});
