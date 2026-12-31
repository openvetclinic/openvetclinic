// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_BRANDING } from '../../../shared/branding.js';
import { api, ApiError } from '../../../web/api.js';
import { OnlineBooking } from '../../../web/online-booking.js';
import { ReportsScreen } from '../../../web/reports.js';
import { clinic, day, staff } from './batch-fixtures.js';
import { button, click, fireEvent, get, mockFetch, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{ request.mockReset(); });
const config={...clinic,branding:DEFAULT_BRANDING,species:['cat','dog'],types:[{id:'e',name:'Exam',duration_minutes:30,
  online_max_days_ahead:14,online_allow_new_clients:true,online_deposit_cents:500,is_telemedicine:true,providers:[{id:'u',name:'Vet'}]}]};
async function choose(field:HTMLSelectElement,value:string) { field.value=value; await fireEvent(field,new Event('change',{bubbles:true})); }
async function input(field:HTMLInputElement|HTMLTextAreaElement,value:string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')!.set!.call(field,value);
  await fireEvent(field,new Event('input',{bubbles:true}));
}

test('guest booking verifies contact, handles a taken slot, reselects a time and confirms',async()=>{
  request.mockImplementation(async path=>{
    if(path==='online-booking/config') return config as never;
    if(path==='portal/summary') throw new ApiError('Not signed in',401);
    if(path.startsWith('online-booking/slots')) return {slots:[{time:'10:00'}]} as never;
    if(path.endsWith('request-code')) return {verification_id:'v',dev_code:'123456'} as never;
    return {id:'b',type:'Exam',patients:[{name:'Milo'}],date:day,time:'10:00',provider:{name:'Vet'},room:'A',deposit_required_cents:500,video_link:'https://example.test/visit'} as never;
  });
  const {container}=render(<OnlineBooking />);
  expect(container.textContent).toContain('Loading online booking');
  await settle(); await choose(get(container,'select'),'e');
  await choose(container.querySelectorAll('select')[1],'u');
  const slot=()=>click(get(container,'.booking-slots button'));
  await slot();
  await click(button(container,'+ Add another pet')); await click(button(container,'Remove pet 2'));
  await input(get(container,'[autocomplete=name]'),'Owner');
  await input(get(container,'fieldset.workflow-fields input[required]'),'Milo');
  await choose(get(container,'fieldset.workflow-fields select'),'cat');
  await input(get(container,'textarea'),'Checkup');
  await choose(get(container,'.booking-form fieldset:last-child select'),'sms');
  await input(get(container,'input[type=tel]'),'+15550100');
  await submit(container);
  expect(request).toHaveBeenLastCalledWith('online-booking/request-code','POST',{channel:'sms',contact:'+15550100'});
  await click(button(container,'Ask for a new code')); await submit(container);
  await input(get(container,'[autocomplete=one-time-code]'),'123456');
  request.mockRejectedValueOnce(new ApiError('time is no longer open',409));
  await submit(container); expect(container.textContent).toContain('time is no longer open');
  await slot(); await submit(container);
  expect(request).toHaveBeenLastCalledWith('online-booking/book','POST',expect.objectContaining({verification_id:'v',phone:'+15550100',pets:[{name:'Milo',species:'cat',breed:''}]}));
  expect(document.activeElement?.textContent).toBe('Your visit is booked');
  expect(container.textContent).toContain('Join video visit');
});

test('signed-in booking filters deceased pets and blocks overlap until a pet is eligible',async()=>{
  vi.useFakeTimers();
  let overlap=true;
  request.mockImplementation(async path=>{
    if(path==='online-booking/config') return config as never;
    if(path==='portal/summary') return {session:{display_name:'Owner'},pets:[{id:'p',name:'Milo',species:'cat'},{id:'old',name:'Deceased pet',deceased:true}]} as never;
    if(path.startsWith('online-booking/slots')) return {slots:[{time:'10:00'}]} as never;
    if(path.endsWith('check-pet-overlap')) return {overlap} as never;
    return {id:'b',type:'Exam',date:day,time:'10:00',provider:{name:'Vet'}} as never;
  });
  const {container}=render(<OnlineBooking />); await settle();
  await choose(get(container,'select'),'e'); await click(get(container,'.booking-slots button'));
  expect(container.textContent).not.toContain('Deceased pet');
  await submit(container); expect(container.textContent).toContain('Pick at least one pet');
  const pet=get<HTMLInputElement>(container,'input[type=checkbox]');
  await click(pet); await tick(500);
  expect(button(container,'Confirm booking').disabled).toBe(true);
  overlap=false; await click(pet); await click(pet); await tick(500);
  await submit(container);
  expect(request).toHaveBeenCalledWith('online-booking/book','POST',expect.objectContaining({patient_ids:['p']}));
});

test('booking reports unavailable and unconfigured clinics',async()=>{
  request.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({...config,types:[]}).mockResolvedValueOnce(null);
  const error=render(<OnlineBooking />); await settle(); expect(error.container.textContent).toContain('Unavailable');
  const empty=render(<OnlineBooking />); await settle(); expect(empty.container.textContent).toContain('No visits are open');
});

test('reports render formatted data, date filters and CSV export errors',async()=>{
  vi.useFakeTimers();
  const section={title:'Totals',description:'Details',columns:[
    {key:'appointment_id',label:'Visit'},{key:'amount',label:'Amount',format:'money'},{key:'percent',label:'Rate',format:'percent'},
    {key:'blank',label:'Blank'},{key:'count',label:'Count',format:'number'},{key:'date',label:'Date',format:'date'},{key:'text',label:'Description'},
  ],rows:[{appointment_id:'a',amount:2500,percent:10,count:2,date:day,text:'Text cell'}]};
  request.mockImplementation(async path=>{
    if(path==='reports/schedules') return [] as never;
    if(path.includes('from=2025-12-01')) throw new Error('Report failed');
    return {from:day,to:'2026-01-02',currency:'USD',sections:[section,{...section,title:'Empty',rows:[]}]} as never;
  });
  const revoke=vi.fn();
  vi.stubGlobal('URL',Object.assign(class extends URL {},{createObjectURL:()=> 'blob:report',revokeObjectURL:revoke}));
  vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
  const fetch=mockFetch().mockResolvedValueOnce(new Response('csv',{headers:{'content-disposition':'attachment; filename="fixture.csv"'}}))
    .mockResolvedValueOnce(new Response('csv')).mockResolvedValueOnce(Response.json({message:'Cannot export'},{status:403}));
  const {container}=render(<ReportsScreen kind="financial" clinic={clinic} user={staff('reports.export','clinical.read','reports.financial')} />);
  expect(container.textContent).toContain('Loading report');
  await settle();
  expect(container.textContent).toContain('No data for this period');
  expect(get(container,'a[href="#visit/a"]')).toBeTruthy();
  expect(get(container,'a[href="#reports/inventory"]').textContent).toBe('Stock report');
  expect(container.textContent).toContain('Text cell');
  await click(button(container,'Export CSV'));
  await click(button(container,'Export QuickBooks CSV'));
  await tick(1000); expect(revoke).toHaveBeenCalledTimes(2);
  expect(fetch.mock.lastCall?.[0]).toContain('format=quickbooks');
  await click(button(container,'Export Xero CSV'));
  expect(container.textContent).toContain('Cannot export');
  get<HTMLInputElement>(container,'[name=from]').value='2025-12-01';
  await submit(container); expect(container.textContent).toContain('Report failed');
});

test('clinical reporting manages daily email and tunes non-protected alert rules', async () => {
  const baseline = { alert_code:'dose', title:'Dose check', default_tier:'interruptive_warning', effective_tier:'interruptive_warning',
    status:'active', tuning_note:'Review', shown_count:10, overridden_count:10, fixed_count:0, blocked_count:0, override_rate:100, needs_review:true };
  let status='active';
  request.mockImplementation(async(path,method,body)=>{
    if(path==='clinical-alerts/analytics') return {metrics:[{...baseline,status},{...baseline,alert_code:'stop',default_tier:'hard_stop',shown_count:0}],
      recent_overrides:[{id:'o',alert_code:'dose',actor_name:'Vet',patient_name:'Milo',created_at:day,override_reason:'Reviewed'}]} as never;
    if(path==='clinical-alerts/rules/dose') status=(body as {status:string}).status;
    if(path==='reports/schedules') return [{kind:'clinical',send_at:'09:00',next_on:day,last_status:'sent'}] as never;
    if(method==='PUT') return {kind:'clinical',send_at:'07:00',next_on:day} as never;
    return {from:day,to:day,currency:'USD',sections:[]} as never;
  });
  const {container}=render(<ReportsScreen kind="clinical" clinic={clinic} user={staff('reports.export','reports.clinical','clinical.templates.manage')} />);
  await settle(); expect(container.textContent).toContain('Needs review');
  expect(container.textContent).toContain('Protected'); expect(container.textContent).toContain('Reviewed');
  const schedule=get(container,'.report-email');
  await input(get(schedule,'input'),'07:00');
  await submit(schedule);
  expect(request).toHaveBeenCalledWith('reports/schedules/clinical','PUT',{send_at:'07:00'});
  await click(button(schedule,'Remove schedule'));
  expect(schedule.textContent).toContain('Daily email removed');
  for(const label of ['Retune','Retire','Reactivate']) {
    await click(button(container,label));
    const dialog=get(container,'dialog');
    get<HTMLTextAreaElement>(dialog,'textarea').value='Staff review';
    const expected={ Retune:'retuned', Retire:'retired', Reactivate:'active' }[label];
    if(label==='Retune') {
      await choose(get(dialog,'select'),'passive_info');
      request.mockRejectedValueOnce(new Error('Could not update rule'));
      await submit(dialog); expect(dialog.textContent).toContain('Could not update rule');
    }
    await submit(dialog);
    expect(request).toHaveBeenCalledWith('clinical-alerts/rules/dose','POST',{status:expected,tuning_note:'Staff review',
      tier_override:label==='Retune'?'passive_info':undefined});
  }
});

test('daily and clinical reporting distinguish schedule and analytics failures from empty data',async()=>{
  request.mockImplementation(async path=>{
    if(path==='reports/schedules') throw new Error('Schedules unavailable');
    if(path==='clinical-alerts/analytics') return {metrics:[],recent_overrides:[]} as never;
    return {from:day,to:day,currency:'USD',sections:[]} as never;
  });
  const daily=render(<ReportsScreen kind="daily" clinic={clinic} user={staff('reports.export')} />);
  await settle();
  expect(daily.container.textContent).toContain('Schedules unavailable');
  expect(daily.container.textContent).not.toContain('Apply dates');
  expect(request).toHaveBeenCalledWith('reports/daily');
  const clinical=render(<ReportsScreen kind="clinical" clinic={clinic} user={staff('audit.read')} />);
  await settle(); expect(clinical.container.textContent).toContain('No clinical alert overrides recorded');
  expect(clinical.container.textContent).not.toContain('Export CSV');
  request.mockImplementation(async path=>{ throw new Error(path==='clinical-alerts/analytics'?'Analytics unavailable':'Report unavailable'); });
  const error=render(<ReportsScreen kind="clinical" clinic={clinic} user={staff('reports.clinical')} />);
  await settle(); expect(error.container.textContent).toContain('Analytics unavailable');
});
