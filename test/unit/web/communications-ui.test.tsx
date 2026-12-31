// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { CommunicationLog, IntakeAction, OwnerUpdateAction, SubmittedIntake } from '../../../web/communications.js';
import { SmsInbox } from '../../../web/sms-inbox.js';
import { client, clinic, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{ request.mockReset(); });
async function choose(field:HTMLSelectElement,value:string) { field.value=value; await fireEvent(field,new Event('change',{bubbles:true})); }
async function type(field:HTMLTextAreaElement,value:string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(field,value);
  await fireEvent(field,new Event('input',{bubbles:true}));
}

test('communication log filters channels and records a visit note without delivery',async()=>{
  const row={id:'m',channel:'phone',direction:'outbound',subject:'Follow-up',body:'Call owner',occurred_at:time,author:'Vet'};
  request.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Log failed')).mockResolvedValueOnce({})
    .mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
  const {container}=render(<CommunicationLog patientId="p" clinic={clinic} user={staff('clinical.write')}
    visits={[{appointment_id:'a',reason:'Exam',starts_at:time}]} />);
  await settle(); expect(container.textContent).toContain('No communications');
  await click(button(container,'Log communication'));
  get<HTMLSelectElement>(container,'[name=appointment_id]').value='a';
  get<HTMLTextAreaElement>(container,'textarea').value='Call owner';
  await submit(container); expect(container.textContent).toContain('Log failed');
  await submit(container); expect(container.textContent).toContain('Follow-up');
  expect(request).toHaveBeenCalledWith('patients/p/communications','POST',expect.objectContaining({appointment_id:'a',body:'Call owner'}));
  await choose(get(container,'select'),'email');
  expect(request.mock.lastCall?.[0]).toContain('channel=email');
});

test('intake forms create and revoke invitations, copy links and show submitted answers',async()=>{
  const invite={id:'i',title:'History',status:'sent',expires_at:time,link:'https://example.test/intake',delivery_status:'sent'};
  let sent=false;
  request.mockImplementation(async(path,method)=>{
    if(path.endsWith('/revoke')) {sent=false; return {} as never;}
    if(method==='POST') {sent=true; return invite as never;}
    if(path.startsWith('intake-forms?patientId')) return [{...invite,status:'submitted',submitted_at:time,submitted_by_name:'Owner',
      responses:{concerns:'Cough',blank:'',unknown:'Detail'}}] as never;
    return (sent?[invite]:[]) as never;
  });
  const clipboard=vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Denied'));
  vi.stubGlobal('navigator',{clipboard:{writeText:clipboard}});
  const {container}=render(<><IntakeAction appointmentId="a" patient="Milo" clinic={clinic} /><SubmittedIntake patientId="p" appointmentId="a" clinic={clinic} /></>);
  await settle(); expect(container.textContent).toContain('Cough');
  await click(button(container,'Send intake form for Milo')); expect(container.textContent).toContain('No intake forms requested yet');
  request.mockRejectedValueOnce(new Error('Invite failed'));
  await submit(container); expect(container.textContent).toContain('Invite failed');
  await submit(container);
  expect(request).toHaveBeenCalledWith('appointments/a/intake-forms','POST',expect.objectContaining({channel:'link',expires_hours:48}));
  await click(button(container,'Copy link')); expect(clipboard).toHaveBeenCalledWith(invite.link);
  await click(button(container,'Copy link')); expect(container.textContent).toContain('Select and copy');
  request.mockRejectedValueOnce(new Error('Revocation failed'));
  await click(button(container,'Revoke link')); expect(container.textContent).toContain('Revocation failed');
  await click(button(container,'Revoke link')); expect(container.textContent).toContain('Intake link revoked');
  await click(button(container,'Close'));
});

test('SMS inbox creates links, assigns and closes conversations, replies and manages templates',async()=>{
  vi.useFakeTimers();
  let thread={id:'s',client_id:'c',client_name:'Owner',patient_id:null,patient_name:'Milo',phone:'+15550100',status:'open',unread_count:1};
  let templates=[{id:'t',name:'Reminder',body:'Please call',category:'Clinic'}];
  let messages:unknown[]=[];
  request.mockImplementation(async(path,method,body)=>{
    if(path==='sms-inbox/staff') return [{id:'u',name:'Vet'}] as never;
    if(path.startsWith('clients?')) return [{...client,phone:'+15550100',patients:[{id:'p',name:'Milo'}]}] as never;
    if(path==='sms-inbox/templates' && method==='GET') return templates as never;
    if(path.startsWith('sms-inbox/templates')) {
      if(method==='DELETE') {templates=[]; return {} as never;}
      return templates[0] as never;
    }
    if(path.startsWith('sms-inbox/threads?')) return [thread] as never;
    if(path==='sms-inbox/threads') return thread as never;
    if(path.endsWith('/messages')) {
      const message={id:'m',created_at:time,direction:'outbound',body:'Please call',delivery_status:messages.length?'sent':'failed'};
      messages=[message]; return message as never;
    }
    if(method==='PATCH') thread={...thread,...body as object};
    return {thread,messages} as never;
  });
  const {container}=render(<SmsInbox />);
  await tick(150);
  await click(get(container,'.sms-thread')); expect(container.textContent).toContain('No messages have been recorded');
  await click(button(container,'Mark as read'));
  const reply=get(container,'form');
  await choose(get(reply,'select'),'t');
  await submit(container); expect(container.textContent).toContain('Delivery could not be confirmed');
  await type(get(reply,'textarea'),'Please call');
  await submit(container); expect(get<HTMLTextAreaElement>(container,'textarea').value).toBe('');
  const assignee=[...container.querySelectorAll('select')].find(node=>node.parentElement?.textContent?.startsWith('Assign thread'))!;
  await choose(assignee,'u');
  expect(request).toHaveBeenCalledWith('sms-inbox/threads/s','PATCH',{assigned_staff_id:'u'});
  await choose(assignee,'');
  expect(request).toHaveBeenCalledWith('sms-inbox/threads/s','PATCH',{assigned_staff_id:null});
  await click(button(container,'Close thread')); await click(button(container,'Reopen thread'));
  request.mockRejectedValueOnce(new Error('Thread update failed'));
  await click(button(container,'Close thread')); expect(container.textContent).toContain('Thread update failed');
  await click(button(container,'Link client or pet'));
  await tick(150);
  const dialog=get(container,'dialog');
  await choose(dialog.querySelectorAll('select')[1],'p');
  request.mockRejectedValueOnce(new Error('Links unavailable'));
  await submit(dialog); expect(dialog.textContent).toContain('Links unavailable');
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('sms-inbox/threads/s','PATCH',{client_id:'c',patient_id:'p'});
  await click(button(container,'Link client or pet'));
  const unlink=get(container,'dialog');
  await settle();
  await choose(get(unlink,'select'),''); await submit(unlink);
  expect(request).toHaveBeenCalledWith('sms-inbox/threads/s','PATCH',{client_id:null,patient_id:null});
  await click(button(container,'New thread')); await tick(150);
  const link=get(container,'dialog');
  const search=get<HTMLInputElement>(link,'input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(search,'Owner');
  await fireEvent(search,new Event('input',{bubbles:true})); await tick(150);
  expect(request.mock.calls.some(([path])=>path==='clients?q=Owner')).toBe(true);
  await choose(get(link,'select'),'c'); await submit(link);
  expect(request).toHaveBeenCalledWith('sms-inbox/threads','POST',{client_id:'c',patient_id:null});
  await click(button(container,'Manage templates'));
  const editor=get(container,'dialog');
  request.mockRejectedValueOnce(new Error('Template failed'));
  await submit(editor); expect(editor.textContent).toContain('Template failed');
  await submit(editor);
  await submit(editor);
  expect(request).toHaveBeenCalledWith('sms-inbox/templates/t','PATCH',expect.objectContaining({name:'Reminder'}));
  await click(button(editor,'Delete template'));
  expect(request).toHaveBeenCalledWith('sms-inbox/templates/t','DELETE',undefined);
  await click(button(editor,'Close dialog'));
});

test('owner status updates honor channel consent and report delivery outcomes', async()=>{
  const update={id:'m',channel:'email',occurred_at:time,body:'Ready for pickup',direction:'outbound',contact_value:'owner@example.test'};
  let updates:unknown[]=[];
  request.mockImplementation(async (_path,method)=>{
    if(method!=='POST') return {blocked:{sms:'No consent for SMS'},updates} as never;
    const row={...update,id:'m'+updates.length,delivery_status:updates.length?'sent':'failed'};
    updates=[row,...updates];
    return row as never;
  });
  const {container}=render(<OwnerUpdateAction path="visits/a" patient="Milo" clinic={clinic} />);
  await click(button(container,'Owner update for Milo'));
  expect(container.textContent).toContain('No consent for SMS');
  expect(button(container,'Send update').disabled).toBe(true);
  const [channel,preset]=container.querySelectorAll('select');
  await choose(channel,'email'); await choose(preset,preset.options[1].value);
  await type(get(container,'textarea'),'Ready for pickup');
  await submit(container); expect(container.textContent).toContain('Delivery could not be confirmed');
  expect(request).toHaveBeenCalledWith('visits/a/status-updates','POST',{channel:'email',body:'Ready for pickup'});
  await submit(container); expect(container.textContent).toContain('Owner update sent');
  await click(button(container,'Close')); expect(container.querySelector('dialog')).toBeNull();
});

test('readers see communication load errors without a logging action and empty submitted intake',async()=>{
  request.mockRejectedValueOnce(new Error('Log unavailable')).mockResolvedValueOnce([{id:'pending',status:'sent'}]);
  const {container}=render(<><CommunicationLog patientId="p" appointmentId="a" clinic={clinic} user={staff('clinical.read')} />
    <SubmittedIntake patientId="p" clinic={clinic} /></>);
  await settle();
  expect(container.textContent).toContain('Log unavailable');
  expect(container.textContent).not.toContain('Log communication');
  expect(container.textContent).toContain('No submitted intake forms yet');
  expect(request.mock.calls[0][0]).toBe('patients/p/communications?appointmentId=a');
});

test('SMS search filters and polls without marking a conversation read, and displays request errors',async()=>{
  vi.useFakeTimers();
  request.mockImplementation(async path=>{
    if(path.endsWith('/staff')) return [{id:'u',name:'Vet'}] as never;
    if(path.endsWith('/templates')) return [] as never;
    if(path.includes('q=missing')) return [] as never;
    if(path.includes('q=broken')) throw new Error('Inbox unavailable');
    const thread={id:'s',phone:'+15550100',status:'closed',unread_count:0};
    if(path.includes('threads?')) return [thread] as never;
    return {thread,messages:[{id:'m',direction:'inbound',created_at:time,body:''}]} as never;
  });
  const {container}=render(<SmsInbox />);
  await tick(150);
  const [status,assignee]=container.querySelectorAll('select');
  await choose(status,'closed'); await choose(assignee,'u'); await tick(150);
  expect(request.mock.lastCall?.[0]).toContain('assigned_staff_id=u');
  await choose(status,''); await tick(150);
  expect(request.mock.lastCall?.[0]).not.toContain('status=');
  await click(get(container,'.sms-thread'));
  expect(container.textContent).toContain('No text content');
  await tick(8000);
  expect(request).toHaveBeenCalledWith('sms-inbox/threads/s?markRead=false','GET',undefined,expect.objectContaining({passive:true}));
  const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true);
  const before=request.mock.calls.length;
  await tick(8000); expect(request).toHaveBeenCalledTimes(before);
  hidden.mockRestore();
  const input=get<HTMLInputElement>(container,'input');
  const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!;
  for(const [query,message] of [['missing','No SMS threads match'],['broken','Inbox unavailable']]) {
    set.call(input,query); await fireEvent(input,new Event('input',{bubbles:true})); await tick(150);
    expect(container.textContent).toContain(message);
  }
});
