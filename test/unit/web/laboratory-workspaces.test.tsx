// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { LabQueueScreen, PatientLabs, RecentLabOrders } from '../../../web/labs.js';
import { clinic, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{request.mockReset();});

test('patient labs create an order, record collection, and display an update error',async()=>{
  const order={id:'l',panel_name:'Blood count',panel_code:'CBC',provider_name:'Clinic',assigned_doctor_name:'Vet',destination_type:'in_house',
    ordered_at:time,ordered_by_name:'Tech',status:'ordered',results:[],abnormal_count:0,critical_count:0};
  let orders:unknown[]=[];
  request.mockImplementation(async(path,method,body)=>{
    if(path==='labs/doctors') return [{id:'u',name:'Vet'}] as never;
    if(path.endsWith('/orders')) orders=[order];
    if(method==='PATCH') orders=[{...order,...body as object}];
    return {orders,trends:[]} as never;
  });
  const onChange=vi.fn();
  const {container}=render(<PatientLabs id="p" patient="Milo" clinic={clinic} user={staff('clinical.write')} onChange={onChange} />);
  await settle(); expect(container.textContent).toContain('No lab orders yet');
  await click(button(container,'New lab order')); await submit(get(container,'dialog'));
  expect(request).toHaveBeenCalledWith('patients/p/labs/orders','POST',expect.objectContaining({panel_code:'CBC',assigned_doctor_id:'u'}));
  expect(container.textContent).toContain('Blood count');
  request.mockRejectedValueOnce(new Error('Unable to update order'));
  await click(button(container,'Mark collected')); expect(container.textContent).toContain('Unable to update order');
  await click(button(container,'Mark collected'));
  expect(request).toHaveBeenCalledWith('patients/p/labs/orders/l/status','PATCH',{status:'collected'});
  await click(button(container,'Mark in progress'));
  expect(onChange).toHaveBeenCalledTimes(3);
});

test('lab queue switches doctor and result filters, and recent lab summaries display abnormal results',async()=>{
  request.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Queue unavailable'));
  const {container}=render(<LabQueueScreen clinic={clinic} user={staff('clinical.sign')} />);
  await settle(); expect(container.textContent).toContain('No lab results match');
  const [doctor,status]=container.querySelectorAll('select');
  status.value='all'; await fireEvent(status,new Event('change',{bubbles:true}));
  await click(get(container,'input[type=checkbox]'));
  doctor.value='all'; await fireEvent(doctor,new Event('change',{bubbles:true}));
  expect(container.textContent).toContain('Queue unavailable');
  expect(request).toHaveBeenLastCalledWith('labs/queue?scope=all&status=all');
  const recent=render(<RecentLabOrders clinic={clinic} orders={[{id:'l',panel_name:'Blood count',provider_name:'Lab',resultCount:2,status:'resulted',
    abnormal_count:1,critical_count:0,resulted_at:time,ordered_at:time}]} />);
  expect(recent.container.textContent).toContain('Blood count');
  expect(recent.container.textContent).toContain('abnormal');
});

test('lab orders display measured results and render trend points with and without reference ranges',async()=>{
  const result={id:'r',analyte_name:'Glucose',unit:'mg/dL',flag:'critical_high',value_numeric:140,value_text:'',
    observed_at:time,ref_low:60,ref_high:110,ref_text:''};
  const point={...result,value_numeric:90,flag:'normal',observed_at:'2026-01-01T09:00:00Z'};
  const order={id:'l',patient_id:'p',panel_name:'Chemistry',panel_code:'CHEM',provider_name:'Reference lab',assigned_doctor_name:'Vet',
    destination_type:'reference',ordered_at:time,ordered_by_name:'Tech',status:'resulted',results:[result],abnormal_count:1,critical_count:1,
    notes:'Recheck',specimen:'Serum',accession_number:'F001'};
  request.mockResolvedValue({orders:[order],trends:[
    {analyte_code:'GLU',analyte_name:'Glucose',unit:'mg/dL',ref_low:60,ref_high:110,points:[point,result]},
    {analyte_code:'GLU_ALT',analyte_name:'Glucose without range',unit:'',ref_low:null,ref_high:null,
      points:[{...point,ref_low:null,ref_high:null}, {...point,ref_low:null,ref_high:null}]},
  ]});
  const {container}=render(<PatientLabs id="p" patient="Milo" clinic={clinic} user={staff('clinical.read')} onChange={vi.fn()} />);
  await settle();
  expect(container.textContent).toContain('Serum');
  expect(container.textContent).toContain('60–110 mg/dL');
  expect(container.textContent).toContain('No numeric reference range supplied');
  expect(container.querySelectorAll('figure svg polyline')).toHaveLength(2);
  expect(container.querySelectorAll('figure svg circle')).toHaveLength(3);
  expect(container.textContent).not.toContain('Enter results');
});
