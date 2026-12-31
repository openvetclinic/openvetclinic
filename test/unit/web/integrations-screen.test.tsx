// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { IntegrationsScreen } from '../../../web/integrations.js';
import { time } from './batch-fixtures.js';
import { button, click, get, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
vi.mock(import('../../../web/imaging.js'),()=>({PacsPanel:()=><></>}));
const request=vi.mocked(api);
beforeEach(()=>{request.mockReset(); vi.stubGlobal('navigator',Object.create(navigator));});

test('integrations create a scoped key and handle one-time copy failures without retaining the credential',async()=>{
  vi.useFakeTimers();
  const writeText=vi.fn().mockRejectedValueOnce(new Error('Clipboard unavailable')).mockResolvedValueOnce(undefined);
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText}});
  const token='fixture-only-key';
  let created=false, failed=false;
  request.mockImplementation(async(path,method)=>{
    if(path==='integrations/meta') return {scopes:['patients.read'],events:[]} as never;
    if(path==='integrations/ai-scribe') return {enabled:false,provider:'openai',base_url:'https://example.test',model:'fixture'} as never;
    if(path==='integrations/api-keys'&&method==='POST'){
      if(!failed){failed=true; throw new Error('Creation unavailable');}
      created=true; return {key:token} as never;
    }
    if(path==='integrations/api-keys'&&created) return [{id:'k',name:'Fixture key',key_prefix:'fixture',scopes:['patients.read'],
      expires_at:null,last_used_at:time,revoked_at:null}] as never;
    return [] as never;
  });
  const {container}=render(<IntegrationsScreen />);
  await settle(); expect(container.textContent).toContain('No API keys yet');
  await tick(3000);
  expect(request.mock.calls.filter(([path])=>path==='integrations/webhooks/deliveries')).toHaveLength(2);
  await click(button(container,'Create API key'));
  const dialog=get(container,'dialog');
  get<HTMLInputElement>(dialog,'[name=name]').value='Fixture key';
  await click(get(dialog,'[name=choice]'));
  await submit(dialog); expect(dialog.textContent).toContain('Creation unavailable');
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('integrations/api-keys','POST',{
    name:'Fixture key',description:'',scopes:['patients.read'],expires_at:null,
  });
  expect(get<HTMLInputElement>(container,'input[readonly]').value).toBe(token);
  await click(button(container,'Copy')); expect(container.textContent).toContain('Could not copy automatically');
  await click(button(container,'Copy')); expect(writeText).toHaveBeenCalledWith(token);
  await click(button(container,'Dismiss')); expect(container.querySelector('input[readonly]')).toBeNull();
  expect(container.textContent).toContain('Fixture key');
});

test('AI Scribe settings report connection failure, save, and reconnect',async()=>{
  const config={enabled:false,has_api_key:true,provider:'openai',base_url:'https://api.openai.com/v1',model:'fixture'};
  let failed=false;
  request.mockImplementation(async(path,method,body)=>{
    if(path==='integrations/meta') return {scopes:[],events:[]} as never;
    if(path==='integrations/ai-scribe') return (method==='PUT'?{...config,...body as object}:config) as never;
    if(path==='integrations/ai-scribe/test'){
      if(!failed){failed=true; throw new Error('Connection failed');}
      return {ok:true,provider:'openai',model:'fixture',latency_ms:12} as never;
    }
    return [] as never;
  });
  const {container}=render(<IntegrationsScreen />);
  await settle(); expect(container.textContent).toContain('Key saved');
  await click(button(container,'Test connection')); expect(container.textContent).toContain('Connection failed');
  await click(get(container,'form input[type=checkbox]'));
  await submit(container);
  expect(request).toHaveBeenCalledWith('integrations/ai-scribe','PUT',
    {enabled:true,provider:'openai',base_url:config.base_url,model:config.model});
  expect(container.textContent).toContain('settings saved and enabled');
  await click(button(container,'Test connection')); expect(container.textContent).toContain('Connected to openai (fixture) in 12 ms');
});
