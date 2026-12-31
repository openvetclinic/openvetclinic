// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { ChartScreen } from '../../../web/chart.js';
import { DocumentTemplatesScreen, ExportRecord, TaskWorkspace, VisitDocuments } from '../../../web/clinical-tools.js';
import { OfflineWorkspace, rememberStaffSession, useOfflineWorkspace } from '../../../web/offline.js';
import { clinic, day, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{request.mockReset();});
async function choose(field:HTMLSelectElement,value:string) {field.value=value; await fireEvent(field,new Event('change',{bubbles:true}));}

const emptyChart={
  patient:{id:'p',name:'Milo',species:'cat'},visits:[],reminders:[],weights:[],entries:[],recent_labs:[],
  vaccinations:[],recalls:[],insurance_policies:[],
};

test('chart opens an empty summary, moves to timeline and recovers from a filter error',async()=>{
  request.mockImplementation(async path=>{
    if(path.includes('/timeline?')) throw new Error('Timeline unavailable');
    if(path.endsWith('/timeline')) return [] as never;
    return emptyChart as never;
  });
  const {container}=render(<ChartScreen id="p" clinic={clinic} user={staff('clinical.read')} />);
  await settle(); expect(container.textContent).toContain('Milo'); expect(container.textContent).toContain('Allergies');
  expect(container.textContent).toContain('No vaccinations recorded.');
  expect(container.textContent).toContain('No weights recorded yet.');
  expect(container.textContent).toContain('No reminders due.');
  await click(button(container,'Timeline')); expect(container.textContent).toContain('Patient timeline');
  await choose(get(container,'select'),'allergy'); expect(container.textContent).toContain('Timeline unavailable');
  await click(button(container,'Timeline'));
  expect(container.textContent).not.toContain('Timeline unavailable');
});

test('chart summary jumps to records, filters the timeline, and switches weight units',async()=>{
  const allergy={id:'allergy',kind:'allergy',title:'Penicillin',detail:'Prior reaction',venom_code:'101',occurred_on:day};
  const chart={...emptyChart,
    patient:{...emptyChart.patient,client:'Owner',birth_date:'2020-01-01',estimated_age_months:12,microchip:'12345'},
    entries:[allergy],
    weights:[{date:day,weight_kg:'5'},{date:'2025-12-01',weight_kg:'4'}],
    visits:[{appointment_id:'a',reason:'Wellness exam',starts_at:time}],
    reminders:[{id:'r',channel:'email',scheduled_at:time,starts_at:time,reason:'Annual exam'}],
    vaccinations:[{id:'v',vaccine_name:'Rabies',administered_on:day,signed_at:time,due_on:'2027-01-01'}],
    recalls:[{id:'late',title:'Booster',due_on:'2025-12-01',stage:'overdue'},
      {id:'future',title:'Follow-up',due_on:'2027-01-01',stage:'upcoming'}],
    insurance_policies:[{id:'policy',insurer:'Pet Insurer',policy_number:'123'}],
    recent_labs:[{id:'lab',panel_name:'CBC',provider_name:'Vet',ordered_at:time,status:'resulted',results:[{}],abnormal_count:1}],
  };
  request.mockImplementation(async path=>{
    if(path==='patients/p/chart') return chart as never;
    if(path.endsWith('/timeline?kind=allergy')) return [allergy] as never;
    if(path.endsWith('/timeline')) return [] as never;
    if(path.endsWith('/identity')) return {...chart.patient,status:'active',safety:[]} as never;
    throw new Error('Unexpected request: '+path);
  });
  const scroll=vi.spyOn(window,'scrollBy').mockImplementation(()=>{});
  const {container}=render(<main><ChartScreen id="p" clinic={clinic} user={staff('clinical.read')} /></main>);
  await settle();
  const summary=get(container,'.patient-summary');
  expect(summary.textContent).toContain('+1 kg vs prior');
  expect(summary.textContent).toContain('Prior reaction');
  expect(summary.textContent).toContain('CBC');
  expect(summary.textContent).toContain('1 result');
  expect(summary.textContent).toContain('Annual exam');
  expect(summary.textContent).toContain('Rabies');
  expect(get(summary,'.chart-recall-overdue').textContent).toBe('Overdue');
  expect(summary.textContent).toContain('Pet Insurer · 123');
  expect(get(summary,'a[href="#visit/a"]').textContent).toBe('Open visit');
  await click(button(summary,'Demographics & insurance'));
  expect(document.activeElement).toBe(get(summary,'#chart-summary-demographics'));
  expect(scroll).toHaveBeenCalled();
  await click(button(summary,'View allergies in timeline'));
  const timeline=get(summary,'[aria-label="Patient timeline"]');
  expect(timeline.textContent).toContain('Penicillin');
  expect(document.activeElement).toBe(get(summary,'#chart-summary-visits'));
  await choose(get(summary,'.weight-history select'),'lb');
  expect(get(summary,'.weight-plot').getAttribute('aria-label')).toContain('Weight trend in lb, 2 measurement(s)');
  expect(get(summary,'.weight-history tbody').textContent).toContain('+2.205 lb');
  await click(button(summary,'View weight history'));
  expect(get(container,'[data-park-section="weights"]').getAttribute('aria-current')).toBe('page');
});

test('an offline chart shows only the saved summary or explains that no copy exists',async()=>{
  const user=staff('clinical.read');
  rememberStaffSession({user,session:{expires_at:new Date(Date.now()+600_000).toISOString(),idle_timeout_seconds:600}});
  const alerts='Handle gently';
  request.mockImplementation(async path=>{
    if(path.endsWith('/timeline')) return [] as never;
    return {...emptyChart,patient:{...emptyChart.patient,alerts},
      visits:[{appointment_id:'a',reason:'Latest visit',starts_at:time},
        {appointment_id:'b',reason:'Older visit',starts_at:time}]} as never;
  });
  function Workspace({offline,id}:{offline:boolean;id:string}){
    const workspace=useOfflineWorkspace(null,offline,()=>{});
    return <OfflineWorkspace.Provider value={workspace}>
      <ChartScreen id={id} clinic={clinic} user={user} />
    </OfflineWorkspace.Provider>;
  }
  const {container,rerender}=render(<Workspace offline={false} id="p" />);
  await settle();
  expect(container.textContent).toContain('Older visit');
  request.mockClear();
  rerender(<Workspace offline id="p" />);
  expect(container.textContent).toContain('Read-only offline summary.');
  expect(container.textContent).toContain(alerts);
  expect(container.textContent).toContain('Latest visit');
  expect(container.textContent).not.toContain('Older visit');
  expect(container.querySelector('a[href="#visit/a"]')).toBeNull();
  expect(container.querySelector('[aria-label="Patient timeline"]')).toBeNull();
  rerender(<Workspace offline id="missing" />);
  expect(container.textContent).toContain('No offline copy of this patient summary.');
  expect(request).not.toHaveBeenCalled();
});

test('clinical templates select a draft and retain edits while retrying save',async()=>{
  const template={kind:'consent',title:'Consent',body:'Initial terms'};
  request.mockResolvedValueOnce([template]).mockRejectedValueOnce(new Error('Save unavailable')).mockResolvedValueOnce({...template,body:'New terms'});
  const {container}=render(<DocumentTemplatesScreen />);
  await settle(); await choose(get(container,'select'),'consent');
  const body=get<HTMLTextAreaElement>(container,'textarea');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(body,'New terms');
  await fireEvent(body,new Event('input',{bubbles:true}));
  await submit(container); expect(container.textContent).toContain('Save unavailable');
  await submit(container); expect(container.textContent).toContain('Clinic template updated');
  expect(request).toHaveBeenCalledWith('clinical-document-templates/consent','PUT',{...template,body:'New terms'});
});

test('chart entry editor creates and resolves a coded problem',async()=>{
  let resolved=false;
  const problem={id:'problem',kind:'problem',title:'Dermatitis',occurred_on:day,venom_code:'101'};
  request.mockImplementation(async(path,method)=>{
    if(method==='PATCH'){resolved=true; return {} as never;}
    if(method==='POST') return {} as never;
    if(path.includes('/timeline')) return [{...problem,resolved_at:resolved?time:null}] as never;
    return emptyChart as never;
  });
  const {container}=render(<ChartScreen id="p" clinic={clinic} user={staff('clinical.read','clinical.write')} />);
  await settle();
  await click(button(container,'Add chart entry'));
  const dialog=get(container,'dialog');
  await choose(get(dialog,'select'),'problem');
  get<HTMLInputElement>(dialog,'[name=title]').value=problem.title;
  get<HTMLInputElement>(dialog,'[name=venom_code]').value='101';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('patients/p/chart/entries','POST',
    expect.objectContaining({kind:'problem',title:'Dermatitis',venom_code:'101',appointment_id:null}));
  expect(container.textContent).toContain('VeNom 101');
  await click(button(container,'Mark resolved')); await click(button(container,'Resolve entry'));
  expect(request).toHaveBeenCalledWith('patients/p/chart/entries/problem/resolve','PATCH',{});
  expect(container.textContent).toContain('Resolved');
});

test('staff task filters load assigned items and mark a task complete',async()=>{
  const task={id:'t',title:'Call owner',patient:'Milo',assignee:'Vet',due_on:day,appointment_id:'a',overdue:true,notes:'Discuss results'};
  request.mockResolvedValueOnce([task]).mockRejectedValueOnce(new Error('Task update failed')).mockResolvedValueOnce({})
    .mockResolvedValueOnce([{...task,completed_at:time}]).mockResolvedValueOnce([]);
  const onChange=vi.fn();
  const {container}=render(<TaskWorkspace standalone today={day} user={staff('clinical.read')} onChange={onChange} />);
  await settle(); expect(container.textContent).toContain('Overdue');
  await click(button(container,'Mark complete')); expect(container.textContent).toContain('Task update failed');
  await click(button(container,'Mark complete'));
  expect(request).toHaveBeenCalledWith('clinical-tasks/t','PATCH',{completed:true});
  expect(container.textContent).toContain('Completed');
  await click(get(container,'input[type=checkbox]')); expect(container.textContent).toContain('No tasks match');
  expect(onChange).toHaveBeenCalledOnce();
});

test('visit consent starts empty, prepares a form, and archives an accepted signature',async()=>{
  const draft={kind:'consent',title:'Treatment consent',body:'Reviewed with owner'};
  const form={...draft,id:'f'};
  let consent:unknown[]=[];
  let unavailable=true;
  const path='appointments/a/clinical-documents';
  request.mockImplementation(async(endpoint,method)=>{
    if(endpoint==='clinical-document-templates') return [draft,{kind:'discharge',title:'Instructions',body:'Rest'}] as never;
    if(endpoint===path+'/consent'&&method==='POST') consent=[form];
    if(endpoint===path+'/consent/f/sign'){
      if(unavailable){unavailable=false; throw new Error('Archive unavailable');}
      consent=[{...form,signed_at:time,signer_name:'Owner',signer_capacity:'Owner'}];
    }
    return {consent,discharge:[]} as never;
  });
  const {container}=render(<VisitDocuments appointmentId="a" patient="Milo" kind="consent" clinic={clinic} user={staff('clinical.write')} />);
  await settle(); expect(container.textContent).toContain('No consent forms');
  await choose(get(container,'select'),'consent'); await submit(container);
  expect(request).toHaveBeenCalledWith(path+'/consent','POST',draft);
  await click(button(container,'Collect signature'));
  const dialog=get(container,'dialog');
  get<HTMLInputElement>(dialog,'[name=signer_name]').value='Owner';
  await click(get(dialog,'[name=accepted]'));
  await submit(dialog); expect(dialog.textContent).toContain('Archive unavailable');
  await submit(dialog);
  expect(request).toHaveBeenCalledWith(path+'/consent/f/sign','POST',{signer_name:'Owner',signer_capacity:'Owner',accepted:true});
  expect(container.textContent).toContain('Signed · PDF archived');
});

test('visit discharge sends instructions to the email and SMS contacts',async()=>{
  const path='appointments/a/clinical-documents';
  const instruction={id:'d',title:'Recovery instructions',body:'Rest'};
  let latest:object=instruction;
  request.mockImplementation(async endpoint=>{
    if(endpoint==='clinical-document-templates') return [] as never;
    if(endpoint.endsWith('/email')) latest={...latest,sent_at:time,recipient:'owner@example.test'};
    if(endpoint.endsWith('/sms')) latest={...latest,sms_delivery_status:'sent',sms_sent_at:time,sms_recipient:'+15555550100'};
    return {consent:[],discharge:[latest],email:'owner@example.test',phone:'+15555550100',sms_available:true} as never;
  });
  const {container}=render(<VisitDocuments appointmentId="a" patient="Milo" kind="discharge" clinic={clinic} user={staff('clinical.write')} />);
  await settle();
  await click(button(container,'Email to client')); await click(button(get(container,'dialog'),'Send email'));
  expect(request).toHaveBeenCalledWith(path+'/discharge/d/email','POST',{recipient:'owner@example.test'});
  await click(button(container,'Send SMS')); await click(button(get(container,'dialog'),'Send SMS'));
  expect(request).toHaveBeenCalledWith(path+'/discharge/d/sms','POST',{recipient:'+15555550100'});
  expect(container.textContent).toContain('Email sent');
  expect(container.textContent).toContain('SMS sent');
});

test('record export shares only selected files with the owner and clears the revoked link',async()=>{
  const root='patients/p/record-export/';
  const shared={id:'s',recipient_name:'Owner',recipient_email:'owner@example.test',status:'sent',email_sent:true,
    expires_at:'2099-01-01T00:00:00Z',access_count:0,share_url:'/records/share/fixture'};
  request.mockImplementation(async path=>{
    if(path==='clients?client=c') return [{name:'Owner',email:'owner@example.test'}] as never;
    if(path.endsWith('/attachments')) return [{id:'f',title:'Lab document',file_name:'lab.pdf'}] as never;
    if(path===root+'share') return shared as never;
    if(path.endsWith('/revoke')) return {...shared,revoked_at:time} as never;
    return [] as never;
  });
  const onShare=vi.fn();
  const {container}=render(<ExportRecord patientId="p" patient="Milo" ownerId="c" canReadOwner onClose={vi.fn()} onShare={onShare} />);
  await click(button(container,'Share via email'));
  expect(container.textContent).toContain('No shares yet');
  await click(button(container,'Use owner email'));
  await click(get(container,'[name=attachment_ids]'));
  await submit(container);
  expect(request).toHaveBeenCalledWith(root+'share','POST',expect.objectContaining({
    recipient_email:'owner@example.test',recipient_name:'Owner',recipient_type:'owner',attachment_ids:['f'],expires_in_days:7,
  }));
  expect(onShare).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('Email sent');
  await click(button(container,'Revoke'));
  expect(request).toHaveBeenCalledWith(root+'shares/s/revoke','POST');
  expect(container.textContent).toContain('Revoked');
  expect(container.querySelector('[aria-label="Share confirmation"]')).toBeNull();
});
