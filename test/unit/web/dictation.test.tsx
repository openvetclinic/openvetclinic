// @vitest-environment jsdom
import { act } from 'react';
import { expect, test, vi } from 'vitest';
import { appendDictatedText, DictateButton, getSpeechRecognitionCtor, GlobalDictationControl, useDictation } from '../../../web/dictation.js';
import { clinic } from './batch-fixtures.js';
import { button, click, get, render, renderHook } from './helpers.js';

class Recognition {
  static current: Recognition;
  constructor() { Recognition.current=this; }
  start=vi.fn(()=>this.onaudiostart()); stop=vi.fn(); abort=vi.fn();
  lang='';
  onaudiostart=()=>{};
  onend=()=>{};
  onerror=(_event:{error:string})=>{};
  onresult=(_event:{resultIndex:number;results:unknown[]})=>{};
  async say(...chunks:[string,boolean][]) {
    await act(async()=>this.onresult({resultIndex:0,results:chunks.map(([transcript,isFinal])=>({0:{transcript},isFinal}))}));
  }
}

class DelayedRecognition extends Recognition {
  start = vi.fn();
}

test('dictation reports unsupported browsers and normalizes appended text',async()=>{
  expect(getSpeechRecognitionCtor()).toBeNull();
  const view=render(<DictateButton onTranscript={vi.fn()} />);
  await click(button(view.container,'Dictate'));
  expect(view.container.textContent).toContain('not supported');
  expect(button(view.container,'Dictate').title).toContain('unavailable');
  expect(appendDictatedText('Hello','  world  ',9)).toBe('Hello wor');
  expect(appendDictatedText('Hello\n',' world')).toBe('Hello\nworld');
  expect(appendDictatedText('Hello',' ')).toBe('Hello');
  expect(appendDictatedText('','Hello')).toBe('Hello');
});

test('inline dictation emits final chunks, displays interim chunks, and cleans up recognition', async()=>{
  vi.stubGlobal('webkitSpeechRecognition', Recognition);
  const first=vi.fn(), next=vi.fn();
  const view=render(<DictateButton onTranscript={first} lang={clinic.locale} />);
  await click(button(view.container,'Dictate'));
  const recognition=Recognition.current;
  expect(recognition.lang).toBe(clinic.locale);
  view.rerender(<DictateButton onTranscript={next} lang={clinic.locale} />);
  await recognition.say(['Exam',true],['normal',true],['work',false],['in progress',false],['',true]);
  expect(next).toHaveBeenCalledWith('Exam normal');
  expect(first).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain('work in progress');
  await act(async()=>recognition.onerror({error:'no-speech'}));
  expect(view.container.textContent).toContain('No speech');
  view.rerender(<DictateButton onTranscript={next} disabled />);
  expect(recognition.stop).toHaveBeenCalledOnce();
  view.rerender(<DictateButton onTranscript={next} ariaLabel="Speak" />);
  await click(button(view.container,'Speak'));
  await act(async()=>Recognition.current.onend());
  expect(button(view.container,'Speak').getAttribute('aria-pressed')).toBe('false');
  await click(button(view.container,'Speak'));
  const active=Recognition.current;
  view.unmount(); expect(active.abort).toHaveBeenCalledOnce();
});

test.each([
  ['not-allowed','Microphone access was blocked'],['service-not-allowed','Microphone access was blocked'],
  ['audio-capture','No microphone'],['network','service is unreachable'],['aborted',''],['other','stopped unexpectedly'],
])('dictation handles recognition error %s',async(error,message)=>{
  vi.stubGlobal('SpeechRecognition',Recognition);
  const {container}=render(<DictateButton onTranscript={vi.fn()} />);
  await click(button(container,'Dictate'));
  await act(async()=>Recognition.current.onerror({error}));
  expect(button(container,'Dictate').getAttribute('aria-pressed')).toBe('false');
  if(message) expect(get(container,'[role=alert]').textContent).toContain(message);
  else expect(container.querySelector('[role=alert]')).toBeNull();
});

test('global dictation replaces selected text only in visible editable fields',async()=>{
  vi.stubGlobal('SpeechRecognition',Recognition);
  const {container}=render(<><textarea defaultValue="Before XXX after" maxLength={18}/><input type="password" />
    <GlobalDictationControl /></>);
  await click(button(container,'Dictate'));
  expect(container.textContent).toContain('Click a visible text field first');
  const area=get<HTMLTextAreaElement>(container,'textarea');
  vi.spyOn(area,'getClientRects').mockReturnValue({length:1} as DOMRectList);
  await act(async()=>area.focus());
  await click(button(container,'Dictate'));
  await Recognition.current.say([' ',true]);
  expect(area.value).toBe('Before XXX after');
  await click(button(container,'Listening…'));
  area.setSelectionRange(7,10);
  await click(button(container,'Dictate'));
  await Recognition.current.say(['test',true]);
  expect(area.value).toBe('Before test after');
  await act(async()=>get<HTMLInputElement>(container,'input').focus());
  await Recognition.current.say(['x',true]);
  expect(area.value).toHaveLength(18);
  await Recognition.current.say(['overflow',true]);
  expect(area.value).toHaveLength(18);
  area.style.visibility='hidden';
  await Recognition.current.say(['hidden',true]);
  expect(container.textContent).toContain('Focus a visible editable text field');
  await click(button(container,'Listening…'));
  expect(Recognition.current.stop).toHaveBeenCalledOnce();
});

test('global dictation waits for microphone capture before telling the user to speak', async () => {
  vi.stubGlobal('SpeechRecognition', DelayedRecognition);
  const { container } = render(<><textarea /><GlobalDictationControl /></>);
  const area = get<HTMLTextAreaElement>(container, 'textarea');
  vi.spyOn(area, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  await act(async () => area.focus());

  await click(button(container, 'Dictate'));
  const recognition = Recognition.current;
  expect(recognition.start).toHaveBeenCalledOnce();
  expect(container.textContent).not.toContain('Listening…');
  expect(button(container, 'Starting microphone…').getAttribute('aria-pressed')).toBe('true');

  await act(async () => recognition.onaudiostart());
  expect(button(container, 'Listening…').getAttribute('aria-pressed')).toBe('true');
  await recognition.say(['Exam normal', true]);
  expect(area.value).toBe('Exam normal');
});

test('inline dictation can cancel microphone startup and retry after no speech', async () => {
  vi.stubGlobal('SpeechRecognition', DelayedRecognition);
  const { container } = render(<DictateButton onTranscript={vi.fn()} />);

  await click(button(container, 'Dictate'));
  const cancelled = Recognition.current;
  expect(get(container, '[role=status]').textContent).toBe('Starting microphone…');
  await click(button(container, 'Stop dictate'));
  expect(cancelled.stop).toHaveBeenCalledOnce();

  await click(button(container, 'Dictate'));
  const silent = Recognition.current;
  await act(async () => cancelled.onaudiostart());
  expect(get(container, '[role=status]').textContent).toBe('Starting microphone…');
  await act(async () => silent.onaudiostart());
  expect(get(container, '[role=status]').textContent).toBe('Listening…');
  await act(async () => {
    silent.onerror({ error: 'no-speech' });
    silent.onend();
  });
  expect(get(container, '[role=alert]').textContent).toContain('No speech was detected');

  await click(button(container, 'Dictate'));
  expect(container.querySelector('[role=alert]')).toBeNull();
  expect(get(container, '[role=status]').textContent).toBe('Starting microphone…');
});

test('speech recognition startup failures surface a retryable error',async()=>{
  class UnavailableRecognition extends Recognition {
    start=vi.fn(()=>{throw new Error('microphone unavailable');});
  }
  vi.stubGlobal('SpeechRecognition',UnavailableRecognition);
  const {container}=render(<DictateButton onTranscript={vi.fn()} />);
  await click(button(container,'Dictate'));
  expect(get(container,'[role=alert]').textContent).toContain('Could not start browser dictation');
  expect(button(container,'Dictate').getAttribute('aria-pressed')).toBe('false');
});

test('recognition ignores missing, interim, and stale results and supports clearing errors',async()=>{
  vi.stubGlobal('SpeechRecognition',Recognition);
  const transcript=vi.fn();
  const hook=renderHook(()=>useDictation(transcript),undefined);
  await act(async()=>hook.current.start());
  const original=Recognition.current;
  await act(async()=>original.onresult({resultIndex:0,results:[null,{}, {0:{transcript:'partial'}}]}));
  expect(hook.current.interim).toBe('partial');
  expect(transcript).not.toHaveBeenCalled();
  await act(async()=>original.onerror({error:'no-speech'}));
  expect(hook.current.error).toContain('No speech');
  await act(async()=>hook.current.clearError());
  expect(hook.current.error).toBe('');
  await act(async()=>hook.current.stop());
  await act(async()=>hook.current.start());
  await act(async()=>original.onend());
  expect(hook.current.listening).toBe(true);
});

test('global dictation handles inputs with no text selection API',async()=>{
  vi.stubGlobal('SpeechRecognition',Recognition);
  const {container}=render(<><input type="email" defaultValue="prior@example.test" /><GlobalDictationControl /></>);
  const input=get<HTMLInputElement>(container,'input');
  vi.spyOn(input,'getClientRects').mockReturnValue({length:1} as DOMRectList);
  await act(async()=>input.focus());
  await click(button(container,'Dictate'));
  await Recognition.current.say([' next ',true]);
  expect(input.value).toBe('prior@example.test next');
  Recognition.current.stop.mockImplementation(()=>{throw new Error('already stopped');});
  await click(button(container,'Listening…'));
  expect(button(container,'Dictate').getAttribute('aria-pressed')).toBe('false');
});
