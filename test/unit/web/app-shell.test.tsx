// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_BRANDING } from '../../../shared/branding.js';
import { api, ApiError, clinicSettingsApi, oidcApi } from '../../../web/api.js';
import { estimateDraftKey, parkedTasksKey, readParkedTasks, saveParkedTasks, writeDraft } from '../../../web/drafts.js';
import { offlineAccountKey, offlineLogoutKey, queueOfflineCheckIn, staffScope } from '../../../web/offline.js';
import { client, clinic, staff } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit, tick } from './helpers.js';

const bootstrap=vi.hoisted(()=>vi.fn<(node:ReactNode)=>void>());
vi.mock(import('react-dom/client'),async original=>{
  const actual=await original();
  return {...actual,createRoot:(...args:Parameters<typeof actual.createRoot>)=>{
    if((args[0] as Element).id!=='root') return actual.createRoot(...args);
    return {render:bootstrap,unmount:vi.fn()};
  }};
});
vi.mock(import('../../../web/api.js'),async original=>{
  const actual=await original();
  return {...actual,api:vi.fn(),clinicSettingsApi:{...actual.clinicSettingsApi,get:vi.fn()},
    oidcApi:{...actual.oidcApi,status:vi.fn()}};
});
const request=vi.mocked(api);
let app:ReactNode;

beforeAll(async()=>{
  const root=document.body.appendChild(document.createElement('div'));
  root.id='root';
  try{await import('../../../web/app.js');app=bootstrap.mock.calls[0][0];}
  finally{root.remove();}
});
beforeEach(()=>{
  request.mockReset();
  vi.mocked(clinicSettingsApi.get).mockReset().mockResolvedValue({hours:[],closures:[],resources:[],appointment_types:[],online_staff:[]});
  vi.mocked(oidcApi.status).mockReset().mockResolvedValue({enabled:false});
  history.replaceState(null,'','#overview');
  vi.spyOn(window,'scrollTo').mockImplementation(()=>{});
});

test('public portal bypasses staff authentication and protected navigation falls back to sign-in',async()=>{
  history.replaceState(null,'','#portal');
  request.mockImplementation(async(path)=>{throw new Error(path==='auth/me'?'Signed out':'Not available');});
  const {container}=render(app);
  await settle();
  expect(container.textContent).toContain('CLIENT PORTAL');
  expect(request.mock.calls.some(([path])=>path==='auth/me')).toBe(false);
  history.replaceState(null,'','#schedule');
  await fireEvent(window,new HashChangeEvent('hashchange'));
  expect(request).toHaveBeenCalledWith('auth/me');
  expect(container.querySelector('input[type=password]')).not.toBeNull();
});

test('board events refresh the snapshot and disconnect when a reconnect check finds an expired session',async()=>{
  const user=staff('appointments.read');
  class BoardStream extends EventTarget {
    static current:BoardStream;
    set onerror(listener:()=>void){this.addEventListener('error',listener);}
    close=vi.fn();
    constructor(readonly url:string){super();BoardStream.current=this;}
  }
  vi.stubGlobal('EventSource',BoardStream);
  vi.stubGlobal('fetch',vi.fn(async()=>new Response('[]',{headers:{'Content-Type':'application/json'}})));
  let expired=false;
  request.mockImplementation(async path=>{
    if(path==='auth/me'){
      if(expired) throw new ApiError('Live session expired',401);
      return {user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}} as never;
    }
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    if(path==='board') return [] as never;
    if(path==='board/on-site') return {locations:[],patients:[]} as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#board');
  const {container}=render(app);
  await settle();
  expect(BoardStream.current.url).toBe('/api/v1/board/events');
  const calls=()=>request.mock.calls.filter(([path])=>path==='board').length;
  expect(calls()).toBe(1);
  await fireEvent(BoardStream.current,new MessageEvent('board',{data:'degraded'}));
  expect(container.textContent).toContain('Delayed updates');
  expect(calls()).toBe(2);
  expired=true;
  await fireEvent(BoardStream.current,new Event('error'));
  await settle();
  expect(BoardStream.current.close).toHaveBeenCalled();
  expect(container.textContent).toContain('Live session expired');
});

test('staff without schedule permission can open security dialogs but not the protected schedule',async()=>{
  history.replaceState(null,'','#schedule');
  const user=staff();
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user,session:{}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    if(path==='auth/sessions') return [] as never;
    throw new Error('Not available');
  });
  const {container}=render(app);
  expect(container.textContent).toContain('Loading workspace');
  await settle();
  expect(container.textContent).toContain('Access restricted');
  await click(button(container,'Sessions'));
  expect(container.textContent).toContain('No active sessions.');
  await click(button(container,'Close dialog'));
  await click(button(container,'Password'));
  expect(container.textContent).toContain('Change password');
});

test('staff dark-mode preference rolls back on error and persists after retry',async()=>{
  const user=staff();
  let failed=false;
  request.mockImplementation(async(path,method)=>{
    if(path==='auth/me') return {user,session:{}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    if(path==='auth/preferences'&&method==='PATCH'){
      if(!failed){failed=true;throw new Error('Preferences unavailable');}
      return undefined as never;
    }
    throw new Error('Not available');
  });
  history.replaceState(null,'','#schedule');
  const {container}=render(app);
  await settle();
  await click(button(container,'Dark mode'));
  expect(container.textContent).toContain('Could not save theme: Preferences unavailable');
  expect(document.documentElement.dataset.theme).toBe('light');
  await click(button(container,'Dark mode'));
  expect(request).toHaveBeenLastCalledWith('auth/preferences','PATCH',{themePreference:'dark'});
  expect(document.documentElement.dataset.theme).toBe('dark');
});

test('staff park and resume a workspace route and see permission-filtered shortcuts',async()=>{
  const user=staff();
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user,session:{}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#schedule');
  const {container}=render(app);
  await settle();
  await fireEvent(window,new KeyboardEvent('keydown',{key:'?'}));
  expect(get(container,'dialog').textContent).toContain('Keyboard shortcuts');
  await click(button(container,'Close dialog'));
  await click(button(container,'Park task'));
  const park=get(container,'dialog');
  get<HTMLTextAreaElement>(park,'textarea').value='  Check this later  ';
  await submit(park);
  expect(location.hash).toBe('#overview');
  expect(readParkedTasks(user.id)).toEqual([expect.objectContaining({route:'schedule',note:'Check this later'})]);
  await click(button(container,'Parked tasks 1'));
  await click(button(container,'Resume Schedule'));
  expect(location.hash).toBe('#schedule');
  expect(readParkedTasks(user.id)).toEqual([]);
});

test('session expiry removes staff controls and returns to sign-in with the server message',async()=>{
  const user=staff();
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user,session:{}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#schedule');
  const {container}=render(app);
  await settle();
  await click(button(container,'Password'));
  expect(get(container,'dialog').textContent).toContain('Change password');
  await fireEvent(window,new CustomEvent('ovc:session-expired',{detail:'Session timed out'}));
  expect(container.querySelector('dialog')).toBeNull();
  expect(container.textContent).toContain('Session timed out');
  expect(container.querySelector('input[type=password]')).not.toBeNull();
});

test('workspace routing distinguishes denied and unknown pages and restores a cached clinic offline',async()=>{
  const user=staff();
  const auth={user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}};
  request.mockImplementation(async path=>{
    if(path==='auth/me') return auth as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#team');
  const {container}=render(app);
  await settle();
  expect(container.textContent).toContain('Access restricted');
  expect(container.querySelector('nav a[href="#team"]')).toBeNull();
  const navigate=async(hash:string)=>{
    const oldURL=location.href;
    history.replaceState(null,'',hash);
    await fireEvent(window,new HashChangeEvent('hashchange',{oldURL,newURL:location.href}));
  };
  await navigate('#not-a-route');
  expect(container.textContent).toContain('Page not found.');
  await navigate('#team');
  await fireEvent(window,new Event('offline'));
  expect(container.textContent).toContain('This page needs a connection.');
  expect(button(container,'Sessions').disabled).toBe(true);
  await fireEvent(window,new Event('online'));
  expect(container.textContent).toContain('Access restricted');
  expect(button(container,'Sessions').disabled).toBe(false);
});

test('staff sign-out retains a retry control until the server accepts it',async()=>{
  let logoutAttempts=0;
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user:staff(),session:{}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    if(path==='auth/logout'){
      if(++logoutAttempts===1) throw new ApiError('Sign-out unavailable',500);
      return undefined as never;
    }
    throw new Error('Not available');
  });
  history.replaceState(null,'','#team');
  const {container}=render(app);
  await settle();
  await click(button(container,'Sign out'));
  expect(container.textContent).toContain('Signed out on this device.');
  await click(button(container,'Retry server sign-out'));
  expect(logoutAttempts).toBe(2);
  expect(request).toHaveBeenCalledWith('auth/logout','POST',{},expect.objectContaining({signal:expect.any(AbortSignal)}));
  expect(container.querySelector('input[type=password]')).not.toBeNull();
});

test('wall board refreshes into view after a clinic error and closes its stream on unmount',async()=>{
  const user=staff('appointments.read');
  class WallStream extends EventTarget {
    static current:WallStream;
    close=vi.fn();
    constructor(){super();WallStream.current=this;}
  }
  vi.stubGlobal('EventSource',WallStream);
  let clinicReady=false;
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user,session:{}} as never;
    if(path==='clinic'&&clinicReady) return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    if(path==='clinic') throw new Error('Clinic unavailable');
    if(path==='board') return [] as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#wall');
  const {container,unmount}=render(app);
  await settle();
  expect(container.textContent).toContain('Clinic unavailable');
  expect(get<HTMLAnchorElement>(container,'a[href="#board"]').textContent).toBe('Exit wall view');
  clinicReady=true;
  await fireEvent(WallStream.current,new MessageEvent('board',{data:'live'}));
  expect(container.textContent).toContain('Pet Clinic');
  expect(container.textContent).not.toContain('Clinic unavailable');
  unmount();
  expect(WallStream.current.close).toHaveBeenCalledOnce();
});

test('navigation shortcuts respect permissions and the palette opens financial reconciliation',async()=>{
  if (!HTMLDialogElement.prototype.close) {
    Object.defineProperty(HTMLDialogElement.prototype,'close',{
      configurable:true,value(this:HTMLDialogElement){this.open=false;},
    });
  }
  const user=staff('reports.financial','billing.reconcile','integrations.manage');
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user,session:{}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#team');
  const {container}=render(app);
  await settle();
  const key=(key:string,modifiers:KeyboardEventInit={})=>fireEvent(window,new KeyboardEvent('keydown',{key,...modifiers}));
  await key('g'); await key('s');
  expect(location.hash).toBe('#team');
  await key('g'); await key('o');
  expect(location.hash).toBe('#overview');
  await key('k',{ctrlKey:true});
  const palette=get(container,'.command-palette');
  const labels=[...palette.querySelectorAll('[role=option]')].map(option=>option.textContent);
  expect(labels).toEqual(expect.arrayContaining(['Accounts Receivable','Stock report','Reconciliation']));
  expect(labels).not.toContain('Open wall board');
  await click([...palette.querySelectorAll<HTMLElement>('[role=option]')].find(option=>option.textContent==='Reconciliation')!);
  expect(location.hash).toBe('#reconciliation');
  expect(container.querySelector('.command-palette')).toBeNull();
  expect(container.textContent).toContain('End-of-day reconciliation');
});

test('financial reports open stock reporting even without inventory management access',async()=>{
  const user=staff('reports.financial');
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    if(path.startsWith('inventory/report?')) throw new Error('Stock report unavailable');
    throw new Error('Not available');
  });
  history.replaceState(null,'','#reports/inventory');
  const {container}=render(app);
  await settle();
  expect(get(container,'h1').textContent).toBe('Stock report');
  expect(container.textContent).toContain('Stock report unavailable');
  expect(container.querySelector('a[href="#inventory"]')).toBeNull();
  history.replaceState(null,'','#unrecognized-workspace');
  await fireEvent(window,new HashChangeEvent('hashchange'));
  expect(container.textContent).toContain('Page not found.');
});

test('offline staff cannot resume an uncached task but can dismiss it',async()=>{
  const user=staff();
  const auth={user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}};
  request.mockImplementation(async path=>{
    if(path==='auth/me') return auth as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#team');
  const {container}=render(app);
  await settle();
  await fireEvent(window,new KeyboardEvent('keydown',{key:'p',altKey:true}));
  await submit(get(container,'dialog'));
  const [task]=readParkedTasks(user.id);
  expect(task.route).toBe('team');
  await fireEvent(window,new Event('offline'));
  await click(button(container,'Parked tasks 1'));
  const tray=get(container,'dialog');
  await click(button(tray,'Resume '+task.label));
  expect(tray.textContent).toContain('Reconnect to resume this task');
  expect(readParkedTasks(user.id)).toEqual([task]);
  await click(button(tray,'Dismiss '+task.label));
  expect(tray.textContent).toContain('No tasks parked.');
  expect(readParkedTasks(user.id)).toEqual([]);
});

test('required authenticator enrollment blocks entry to the workspace',async()=>{
  const user={...staff('appointments.read'),mfa_required:true};
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user,session:{}} as never;
    if(path==='auth/mfa/status') return {required:true,enabled:false} as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#schedule');
  const {container}=render(app);
  await settle();
  expect(container.textContent).toContain('Two-factor authentication required');
  expect(button(container,'Set up authenticator').disabled).toBe(false);
  expect(container.querySelector('nav[aria-label="Main navigation"]')).toBeNull();
  expect(request.mock.calls.some(([path])=>path==='clinic')).toBe(false);
});

test('sign-in restores the staff workspace after a rejected login',async()=>{
  const user=staff();
  let attempts=0;
  request.mockImplementation(async path=>{
    if(path==='auth/login'){
      if(++attempts===1) throw new ApiError('Invalid sign-in',401);
      return {user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}} as never;
    }
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#team');
  const {container}=render(app);
  await settle();
  for(const [field,value] of [['email',user.email],['password','example-password']]){
    const input=get<HTMLInputElement>(container,'[name='+field+']');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);
    await fireEvent(input,new Event('input',{bubbles:true}));
  }
  await submit(container);
  expect(container.textContent).toContain('Invalid sign-in');
  await submit(container);
  expect(request).toHaveBeenCalledWith('auth/login','POST',{email:user.email,password:'example-password'});
  expect(container.textContent).toContain('Pet Clinic');
  expect(get(container,'nav[aria-label="Main navigation"]')).toBeTruthy();
});

test('resuming a parked schedule restores its saved day and calendar view',async()=>{
  const user=staff('appointments.read');
  vi.stubGlobal('EventSource',class extends EventTarget {close(){}});
  const date='2026-01-09';
  saveParkedTasks(user.id,[{id:'schedule',label:'Schedule for Friday',route:'schedule',
    parkedAt:new Date().toISOString(),schedule:{day:date,view:'rooms'}}]);
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main',doctors:[],technicians:[]} as never;
    if(path.startsWith('appointments?')) return [] as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#team');
  const {container}=render(app);
  await settle();
  await click(button(container,'Parked tasks 1'));
  await click(button(container,'Resume Schedule for Friday'));
  expect(location.hash).toBe('#schedule');
  expect(request.mock.calls.some(([path])=>path.startsWith('appointments?')&&path.includes(date))).toBe(true);
  expect(container.textContent).toContain('No rooms or appointments to show.');
});

test('an offline-stored session restores a cached schedule and refreshes on reconnect',async()=>{
  const user=staff('appointments.read');
  const auth={user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}};
  vi.stubGlobal('EventSource',class extends EventTarget {close(){}});
  const connected=vi.spyOn(window.navigator,'onLine','get').mockReturnValue(true);
  request.mockImplementation(async path=>{
    if(path==='auth/me') return auth as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main',doctors:[],technicians:[]} as never;
    if(path.startsWith('appointments?')) return [] as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#schedule');
  const first=render(app);
  await settle();
  expect(first.container.textContent).toContain('Pet Clinic');
  first.unmount();
  connected.mockReturnValue(false);
  request.mockClear();
  const {container}=render(app);
  await settle();
  expect(container.textContent).toContain('Offline — showing previously loaded data');
  expect(container.textContent).toContain('Pet Clinic');
  expect(request.mock.calls.some(([path])=>path==='auth/me')).toBe(false);
  connected.mockReturnValue(true);
  await fireEvent(window,new Event('online'));
  expect(container.textContent).not.toContain('Offline — showing previously loaded data');
  expect(request).toHaveBeenCalledWith('auth/me','GET',undefined,{passive:false});
});

test('storage changes reload parked tasks, report a blocked update, and honor sign-out in another tab',async()=>{
  const user=staff();
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    throw new Error('Not available');
  });
  const {container}=render(app);
  await settle();
  saveParkedTasks(user.id,[{id:'later',label:'Later',route:'schedule',parkedAt:new Date().toISOString()}]);
  await fireEvent(window,new StorageEvent('storage',{key:parkedTasksKey(user.id)}));
  await click(button(container,'Parked tasks 1'));
  const write=vi.spyOn(Storage.prototype,'removeItem').mockImplementationOnce(()=>{throw new Error('Storage unavailable');});
  await click(button(container,'Dismiss Later'));
  expect(container.textContent).toContain('This browser could not update the parked tasks.');
  write.mockRestore();
  await click(button(container,'Dismiss Later'));
  expect(container.textContent).toContain('No tasks parked');
  await fireEvent(window,new StorageEvent('storage',{key:offlineLogoutKey(staffScope(user))}));
  expect(container.textContent).toContain('Your session ended. Sign in again.');
});

test('an invitation returns to sign-in only after the password is saved',async()=>{
  let failed=false;
  request.mockImplementation(async path=>{
    if(path==='auth/token-info?token=invite') return {purpose:'invite'} as never;
    if(path==='auth/complete-token'){
      if(!failed){failed=true;throw new Error('Please retry');}
      return undefined as never;
    }
    throw new Error('Not available');
  });
  history.replaceState(null,'','#token/invite');
  const {container}=render(app);
  await settle();
  expect(container.textContent).toContain('Accept staff invitation');
  expect(request.mock.calls.some(([path])=>path==='auth/me')).toBe(false);
  get<HTMLInputElement>(container,'[name=password]').value='test-password';
  get<HTMLInputElement>(container,'[name=confirm]').value='test-password';
  await submit(container);
  expect(container.textContent).toContain('Please retry');
  await submit(container);
  await fireEvent(window,new HashChangeEvent('hashchange'));
  expect(request).toHaveBeenCalledWith('auth/complete-token','POST',{token:'invite',password:'test-password'});
  expect(container.textContent).toContain('Password saved. Sign in with your new password.');
});

test('reconnect reports a failed offline check-in and the staff member can dismiss it',async()=>{
  const user=staff('appointments.read','appointments.status');
  const auth={user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}};
  vi.stubGlobal('EventSource',class extends EventTarget {close(){}});
  queueOfflineCheckIn(localStorage,staffScope(user),{id:'a',version:1,acknowledgeFuture:false});
  request.mockImplementation(async path=>{
    if(path==='auth/me') return auth as never;
    if(path==='clinic') return {...clinic,doctors:[],technicians:[]} as never;
    if(path.startsWith('appointments?')) return [] as never;
    if(path==='appointments/a/status') throw new ApiError('Appointment not found',404);
    throw new Error('Not available');
  });
  history.replaceState(null,'','#schedule');
  const {container}=render(app);
  await settle();
  expect(container.textContent).toContain('Appointment a: Appointment not found');
  await click(button(container,'Dismiss failed check-in'));
  expect(container.querySelector('[aria-label="Offline check-in"]')).toBeNull();
});

test('SSO clears its login marker and switching staff closes the previous account dialogs',async()=>{
  const user=staff(), next={...user,id:'second',name:'Second vet'};
  let current=user;
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user:current,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    if(path==='auth/mfa/status') return {enabled:false} as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','?sso_login=1#overview');
  try{
    const {container}=render(app);
    await settle();
    expect(location.search).toBe('');
    expect(localStorage.getItem(offlineAccountKey)).toBe(staffScope(user));
    await click(button(container,'Two-factor authentication'));
    expect(get(container,'dialog').textContent).toContain('Two-Factor Authentication');
    await click(button(container,'Close dialog'));
    expect(request).toHaveBeenCalledWith('auth/me');
    await click(button(container,'Password'));
    current=next;
    await fireEvent(window,new Event('online'));
    expect(container.querySelector('dialog')).toBeNull();
    expect(container.textContent).toContain('Second vet');
  }finally{history.replaceState(null,'','/#overview');}
});

test('keyboard shortcuts respect modal state and sign-out preserves drafts when declined',async()=>{
  const user=staff('appointments.book');
  request.mockImplementation(async path=>{
    if(path==='auth/me') return {user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',doctors:[],technicians:[],types:[]} as never;
    if(path.startsWith('clients?')) return [] as never;
    if(path.startsWith('staff-shifts?')) return {shifts:[]} as never;
    throw new Error('Not available');
  });
  const {container}=render(app);
  await settle();
  const key=(key:string,modifiers:KeyboardEventInit={})=>fireEvent(window,new KeyboardEvent('keydown',{key,...modifiers}));
  await key('?');
  expect(get(container,'dialog').textContent).toContain('Keyboard shortcuts');
  await key('b',{altKey:true});
  expect(container.querySelectorAll('dialog')).toHaveLength(1);
  await key('?');
  expect(container.querySelector('dialog')).toBeNull();
  await key('b',{altKey:true});
  expect(get(container,'dialog').textContent).toContain('Choose a patient');
  await click(button(container,'Close dialog'));
  const draftKey=estimateDraftKey(user.id,'a');
  writeDraft(draftKey,{version:1});
  const confirm=vi.spyOn(window,'confirm').mockReturnValue(false);
  await click(button(container,'Sign out'));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('unsaved drafts'));
  expect(sessionStorage.getItem(draftKey)).not.toBeNull();
  expect(container.textContent).toContain('Pet Clinic');
});

test('booking from the overview opens the scheduled day after saving',async()=>{
  vi.useFakeTimers();
  vi.stubGlobal('EventSource',class extends EventTarget {close(){}});
  const user=staff('appointments.book','appointments.read');
  const date='2026-01-08';
  request.mockImplementation(async(path,method)=>{
    if(path==='auth/me') return {user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',doctors:[{id:'vet',name:'Vet',role:'veterinarian'}],technicians:[]} as never;
    if(path.startsWith('clients?')) return [{...client,patients:[{id:'p',name:'Milo'}]}] as never;
    if(path.startsWith('staff-shifts?')) return {shifts:[]} as never;
    if(path.startsWith('appointments?')) return [] as never;
    if(path==='appointments/check-conflicts') return {conflicts:[]} as never;
    if(path==='appointments'&&method==='POST') return {id:'a'} as never;
    throw new Error('Not available');
  });
  vi.mocked(clinicSettingsApi.get).mockResolvedValue({hours:[],closures:[],resources:[],online_staff:[],
    appointment_types:[{id:'exam',name:'Exam',duration_minutes:30,provider_role:'veterinarian',requires_technician:false,
      is_procedure:false,is_telemedicine:false,color:'green',required_room_category:null,required_equipment_ids:[],
      eligible_provider_ids:[],eligible_primary_provider_ids:[],eligible_technician_ids:[],active:true,online_bookable:false,
      online_allow_new_clients:false,online_lead_time_hours:0,online_max_days_ahead:30,online_deposit_cents:0,online_provider_ids:[]}]});
  const {container}=render(app);
  await settle();
  await click(button(container,'Book appointment'));
  const dialog=get(container,'dialog');
  expect(button(dialog,'Book appointment').disabled).toBe(true);
  await tick(150);
  for(const [selector,value] of [['select:has(option[value=c])','c'],['select:has(option[value=p])','p'],
    ['[name=type_id]','exam'],['[name=provider_id]','vet']]){
    const select=get<HTMLSelectElement>(dialog,selector);
    select.value=value;
    await fireEvent(select,new Event('change',{bubbles:true}));
  }
  const dayInput=get<HTMLInputElement>(dialog,'[name=date]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(dayInput,date);
  await fireEvent(dayInput,new Event('input',{bubbles:true}));
  get<HTMLInputElement>(dialog,'[name=time]').value='10:00';
  get<HTMLTextAreaElement>(dialog,'[name=reason]').value='Exam';
  await tick(600);
  await submit(dialog);
  await fireEvent(window,new HashChangeEvent('hashchange'));
  expect(request).toHaveBeenCalledWith('appointments','POST',expect.objectContaining({date,patient_id:'p',provider_id:'vet'}));
  expect(container.querySelector('dialog')).toBeNull();
  expect(location.hash).toBe('#schedule');
  expect(get<HTMLInputElement>(container,'[aria-label="Schedule date"]').value).toBe(date);
});

test('branding previews edits but updates the sidebar only after the save succeeds',async()=>{
  const user=staff('branding.manage');
  const branding={...DEFAULT_BRANDING,clinic_name:'Pet Clinic',location_name:'Main'};
  const title=document.title,rootStyle=document.documentElement.getAttribute('style');
  const custom=document.documentElement.hasAttribute('data-custom-branding');
  let writes=0;
  request.mockImplementation(async(path,method,body)=>{
    if(path==='auth/me') return {user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}} as never;
    if(path==='clinic') return {...clinic,name:'Pet Clinic',location:'Main'} as never;
    if(path==='branding'){
      if(method!=='PUT') return branding as never;
      if(++writes===1) throw new Error('Could not save branding');
      return body as never;
    }
    if(path==='clinic/localization') return {...clinic,weight_unit:'kg'} as never;
    throw new Error('Not available');
  });
  history.replaceState(null,'','#branding');
  const {container,unmount}=render(app);
  try{
    await settle();
    expect(document.title).toBe('Pet Clinic · Practice workspace');
    const form=get(container,'form.branding-grid');
    const name=get<HTMLInputElement>(form,'.branding-fields input:not([type])');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(name,'North Clinic');
    await fireEvent(name,new Event('input',{bubbles:true}));
    await submit(container);
    expect(form.textContent).toContain('Could not save branding');
    expect(document.title).toBe('North Clinic · Practice workspace');
    expect(get(container,'aside').textContent).toContain('Pet Clinic');
    await submit(container);
    expect(form.textContent).toContain('Clinic branding saved.');
    expect(document.title).toBe('North Clinic · Practice workspace');
    expect(get(container,'aside').textContent).toContain('North Clinic');
  }finally{
    unmount();
    document.title=title;
    document.documentElement.toggleAttribute('data-custom-branding',custom);
    if(rootStyle===null) document.documentElement.removeAttribute('style');
    else document.documentElement.setAttribute('style',rootStyle);
  }
});
