// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, type Appointment } from '../../../web/api.js';
import { AnesthesiaWorkspace, DentalWorkspace } from '../../../web/dental-anesthesia.js';
import { InpatientScreen } from '../../../web/inpatient.js';
import { clinic, day, staff, time } from './batch-fixtures.js';
import { button, click, deferred, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{request.mockReset();});
const appointment={id:'a',patient_id:'p',patient:'Milo',status:'checked_in'} as Appointment;
const options={catalog_items:[{id:'i',code:'EX',description:'Exam'}],providers:[{id:'u',name:'Vet'}]};

test('dental chart saves details and records a selected tooth after retry',async()=>{
  const data={...options,species:'canine',chart:{notes:'Initial exam'},entries:[]};
  request.mockImplementation(async (_path,method)=>method==='GET'?data as never:{} as never);
  const onChange=vi.fn(), props={appointment,clinic,onChange,user:staff('clinical.write')};
  const view=render(<DentalWorkspace {...props} />);
  expect(view.container.textContent).toContain('Loading dental chart');
  await settle();
  expect(view.container.querySelectorAll('.tooth')).toHaveLength(42);
  const notes=get<HTMLTextAreaElement>(view.container,'textarea');
  notes.value='Recheck next visit';
  await submit(view.container);
  expect(request).toHaveBeenCalledWith('appointments/a/dental','PUT',{species:'canine',notes:'Recheck next visit'});
  await click(get(view.container,'.tooth'));
  const form=get(view.container,'.clinical-subpanel');
  const send=()=>fireEvent(form,new Event('submit',{bubbles:true,cancelable:true}));
  request.mockRejectedValueOnce(new Error('Tooth record unavailable'));
  await send(); expect(view.container.textContent).toContain('Tooth record unavailable');
  await send();
  expect(request).toHaveBeenCalledWith('appointments/a/dental/teeth','POST',expect.objectContaining({catalog_item_id:null,provider_id:null}));
  expect(onChange).toHaveBeenCalledTimes(2);
  view.rerender(<DentalWorkspace {...props} appointment={{...appointment,status:'checked_out'}} />);
  expect(view.container.querySelector('form')).toBeNull();
});

test('anesthesia saves a new record and observations; read-only users see an empty record',async()=>{
  request.mockImplementation(async(_path,method)=>method==='GET'?{...options,record:null,monitoring:[]} as never:{} as never);
  const onChange=vi.fn(), props={appointment,clinic,onChange,user:staff('clinical.write')};
  const view=render(<AnesthesiaWorkspace {...props} />);
  await settle();
  expect(view.container.textContent).toContain('No timed observations');
  get<HTMLSelectElement>(view.container,'[name=asa_status]').value='2';
  get<HTMLInputElement>(view.container,'[name=fluid_rate_ml_hr]').value='3';
  await submit(view.container);
  expect(request).toHaveBeenCalledWith('appointments/a/anesthesia','PUT',
    expect.objectContaining({asa_status:2,fluid_rate_ml_hr:3,pre_med:[],induction:[],maintenance:[]}));
  const monitor=button(view.container,'Add monitoring entry').closest('form')!;
  await fireEvent(monitor,new Event('submit',{bubbles:true,cancelable:true}));
  expect(request).toHaveBeenCalledWith('appointments/a/anesthesia/monitoring','POST',expect.anything());
  expect(onChange).toHaveBeenCalledTimes(2);
  view.rerender(<AnesthesiaWorkspace {...props} user={staff('clinical.read')} />);
  expect(view.container.textContent).toContain('No anesthesia record saved');
});

test('inpatient census loads an empty ward, filters history and retries discharge',async()=>{
  const row={id:'in',patient:'Milo',client:'Owner',ward:'Main',kennel_code:'B1',expected_discharge_on:day,attending_vet:'Vet',
    status:'admitted',overdue_count:2,estimate_version:1,appointment_id:'a',deposit_amount_minor:2000,admitted_at:time};
  request.mockResolvedValueOnce([]).mockResolvedValueOnce([row,{...row,id:'old',status:'discharged',deposit_amount_minor:0}])
    .mockRejectedValueOnce(new Error('Discharge failed')).mockResolvedValueOnce({});
  const onChange=vi.fn();
  const {container}=render(<InpatientScreen clinic={clinic} user={staff('clinical.write','appointments.read','estimate.read')} revision={0} onChange={onChange} />);
  await settle(); expect(container.textContent).toContain('No patients currently admitted');
  await click(get(container,'input[type=checkbox]'));
  expect(container.textContent).toContain('2 overdue'); expect(container.textContent).toContain('Discharged');
  expect(get(container,'a[href="#inpatient/in"]')).toBeTruthy();
  await click(button(container,'Discharge'));
  get<HTMLTextAreaElement>(container,'textarea').value='Stable';
  await submit(container); expect(container.textContent).toContain('Discharge failed');
  await submit(container);
  expect(request).toHaveBeenCalledWith('inpatient/admissions/in/discharge','POST',{discharge_notes:'Stable'});
  expect(onChange).toHaveBeenCalledOnce();
});

test('flowsheet records vital observations, stops the order, and schedules a new one',async()=>{
  const row={id:'in',patient_id:'p',patient:'Milo',ward:'Main',kennel_code:'B1',attending_vet:'Vet',status:'admitted'};
  const order={id:'ord',title:'Vitals',active:true,category:'vitals',instructions:'Check respiratory rate'};
  const slot={order_id:'ord',hour:10,overdue:true,status:'scheduled',scheduled_for:time};
  request.mockImplementation(async path=>path.includes('/flowsheet?')?
    {admission:row,orders:[order],entries:[slot]} as never:undefined as never);
  const onChange=vi.fn();
  const {container}=render(<InpatientScreen id="in" clinic={clinic} user={staff('clinical.write')} revision={0} onChange={onChange} />);
  await settle();
  await click(get(container,'.flow-slot.flow-overdue[aria-label]'));
  let dialog=get(container,'dialog');
  get<HTMLInputElement>(dialog,'[name=mucous_membranes]').value='Pink';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('inpatient/admissions/in/entries','POST',
    expect.objectContaining({order_id:'ord',scheduled_for:time,vitals:{mucous_membranes:'Pink'}}));
  await click(button(container,'Stop Vitals')); await submit(get(container,'dialog'));
  expect(request).toHaveBeenCalledWith('inpatient/admissions/in/orders/ord/stop','POST');
  await click(button(container,'Add treatment order')); dialog=get(container,'dialog');
  expect(button(dialog,'Add order').disabled).toBe(true);
  await click(button(dialog,'Every 8h'));
  get<HTMLInputElement>(dialog,'[name=title]').value='Temperature';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('inpatient/admissions/in/orders','POST',
    expect.objectContaining({title:'Temperature',scheduled_hours:[0,8,16],quantity:1}));
  expect(onChange).toHaveBeenCalledTimes(3);
});

test('dental workspace shows linked tooth entries and deletes the selected entry',async()=>{
  const entry={id:'e',tooth_number:101,finding:'other',procedure_label:'Cleaning',catalog_item_id:'i',provider_id:'inactive',notes:'Mild'};
  let entries=[entry,{...entry,id:'legacy',finding:'historic finding',procedure_label:'',procedure_code:'prophy',
    catalog_item_id:'former',provider_id:'u',notes:''}];
  request.mockImplementation(async(_path,method)=>{
    if(method==='DELETE') entries=entries.filter(item=>!_path.endsWith('/'+item.id));
    return {...options,species:'feline',chart:null,entries} as never;
  });
  const {container}=render(<DentalWorkspace appointment={appointment} clinic={clinic} onChange={vi.fn()} user={staff('clinical.write')} />);
  await settle(); expect(container.querySelectorAll('.tooth')).toHaveLength(30);
  expect(container.textContent).toContain('Inactive provider');
  expect(container.textContent).toContain('historic finding');
  expect(container.textContent).toContain('Prophylaxis');
  await click(get(container,'.tooth-procedure').closest('button')!);
  expect(container.querySelectorAll('tr.selected-tooth-entry')).toHaveLength(2);
  await click(button(container,'Delete entry for tooth 101'));
  expect(request).toHaveBeenCalledWith('appointments/a/dental/teeth/e','DELETE',undefined);
  await click(button(container,'Delete entry for tooth 101'));
  expect(container.textContent).toContain('No tooth entries recorded');
});

test('anesthesia edits a saved drug, records measured monitoring data, and removes an observation',async()=>{
  const timestamp=new Date(time).toISOString();
  const drug={drug:'Example drug',dose:'1 mL',route:'IV',time:timestamp};
  const record={updated_at:time,asa_status:2,pre_med:[drug],induction:[],maintenance:[],airway_notes:'Clear',
    fluid_rate_ml_hr:4,recovery_status:'Awake',recovery_notes:'Monitoring',extubated_at:time,provider_id:'former',catalog_item_id:'former'};
  let monitoring=[{id:'m',recorded_at:time,plane:'',notes:''}];
  request.mockImplementation(async(_path,method)=>{
    if(method==='DELETE') monitoring=[];
    return {...options,record,monitoring} as never;
  });
  const props={appointment,clinic,onChange:vi.fn(),user:staff('clinical.write')};
  const view=render(<AnesthesiaWorkspace {...props} />);
  await settle();
  expect(view.container.textContent).toContain('Inactive provider');
  await click(button(view.container,'Add pre-medication drug'));
  await click(button(view.container,'Add pre-medication drug'));
  expect(view.container.querySelectorAll('[name^=pre_med_][name$=_drug]')).toHaveLength(3);
  await click(button(view.container,'Remove Pre-medication drug 3'));
  await click(button(view.container,'Remove Pre-medication drug 2'));
  const field=get<HTMLInputElement>(view.container,'[name=pre_med_0_dose]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field,'2 mL');
  await fireEvent(field,new Event('input',{bubbles:true}));
  await submit(view.container);
  expect(request).toHaveBeenCalledWith('appointments/a/anesthesia','PUT',
    expect.objectContaining({pre_med:[{...drug,dose:'2 mL'}],extubated_at:timestamp,catalog_item_id:'former'}));
  const monitor=button(view.container,'Add monitoring entry').closest('form')!;
  const measured=get<HTMLInputElement>(monitor,'input[type=number]');
  measured.value='12';
  get<HTMLInputElement>(monitor,'[name=recorded_at]').value='2026-01-01T09:30';
  await fireEvent(monitor,new Event('submit',{bubbles:true,cancelable:true}));
  expect(request).toHaveBeenCalledWith('appointments/a/anesthesia/monitoring','POST',expect.objectContaining({[measured.name]:12}));
  await click(button(view.container,'Delete'));
  expect(request).toHaveBeenCalledWith('appointments/a/anesthesia/monitoring/m','DELETE',undefined);
  view.rerender(<AnesthesiaWorkspace {...props} user={staff('clinical.read')} />);
  expect(view.container.textContent).toContain('Example drug');
  expect(view.container.textContent).toContain('Recovery: Awake');
});

test('dental chart reports a failed load and suppresses a duplicate in-flight save',async()=>{
  request.mockRejectedValueOnce(new Error('Dental chart unavailable'));
  const props={appointment,clinic,onChange:vi.fn(),user:staff('clinical.write')};
  const first=render(<DentalWorkspace {...props} />);
  await settle(); expect(first.container.textContent).toContain('Dental chart unavailable');
  first.unmount();
  request.mockResolvedValueOnce({...options,species:null,chart:{notes:''},entries:[]});
  const result=deferred<never>();
  request.mockReturnValueOnce(result.promise);
  const next=render(<DentalWorkspace {...props} />);
  await settle(); expect(next.container.querySelector('.tooth')).toBeNull();
  await submit(next.container); await submit(next.container);
  expect(request.mock.calls.filter(([,method])=>method==='PUT')).toHaveLength(1);
  result.reject(new Error('Chart not saved')); await settle();
  expect(next.container.textContent).toContain('Chart not saved');
});
