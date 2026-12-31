// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { GroomingScreen } from '../../../web/grooming.js';
import { ImagingWorklist, PacsPanel, PatientImaging } from '../../../web/imaging.js';
import { client, clinic, day, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original=>({...await original(),api:vi.fn()}));
vi.mock(import('../../../web/dicom-viewer.js'),()=>({DicomViewer:({url}:{url:string})=><div>{url}</div>}));
const request=vi.mocked(api);
beforeEach(()=>{ request.mockReset(); });

test('imaging creates and cancels worklist requests, finds and links a study, and opens its image',async()=>{
  const root='patients/p/imaging';
  const order={id:'o',description:'Chest',modality:'DX',accession_number:'A1',status:'requested',created_at:time,patient_id:'p',patient_name:'Milo'};
  const study={id:'s',study_instance_uid:'1.2',description:'Chest study',study_date:day,accession_number:'A1',modality:'DX'};
  let studies:unknown[]=[], orders:unknown[]=[];
  request.mockImplementation(async(path,method)=>{
    if(path===root) return {orders,studies} as never;
    if(path==='imaging/status') return {pacs:true} as never;
    if(path===root+'/orders') orders=[order];
    if(path.startsWith('imaging/studies?')) return [study] as never;
    if(path===root+'/studies') studies=[study];
    if(path.endsWith('/instances')) return [{series_uid:'2',sop_uid:'3'},{series_uid:'4',sop_uid:'5'}] as never;
    if(path.endsWith('/cancel')) orders=[];
    if(method==='DELETE') studies=[];
    return {} as never;
  });
  const {container}=render(<PatientImaging id="p" patient="Milo" clinic={clinic} user={staff('clinical.write')} />);
  await settle(); expect(container.textContent).not.toContain('Chest study');
  const [orderForm,searchForm]=container.querySelectorAll('form');
  get<HTMLInputElement>(orderForm,'input').value='Chest';
  await fireEvent(orderForm,new Event('submit',{bubbles:true,cancelable:true}));
  expect(request).toHaveBeenCalledWith(root+'/orders','POST',expect.objectContaining({description:'Chest'}));
  request.mockRejectedValueOnce(new Error('Search unavailable'));
  await fireEvent(searchForm,new Event('submit',{bubbles:true,cancelable:true}));
  expect(container.textContent).toContain('Search unavailable');
  request.mockResolvedValueOnce([]);
  await fireEvent(searchForm,new Event('submit',{bubbles:true,cancelable:true}));
  expect(container.textContent).toContain('No matching studies');
  await fireEvent(searchForm,new Event('submit',{bubbles:true,cancelable:true}));
  await click(button(container,'Link to Milo'));
  expect(request).toHaveBeenCalledWith(root+'/studies','POST',{study_instance_uid:'1.2',order_id:'o'});
  await click(button(container,'View images'));
  expect(get(container,'dialog a').getAttribute('download')).toBe('3.dcm');
  const frame=get<HTMLInputElement>(container,'dialog input[type=range]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(frame,'1');
  await fireEvent(frame,new Event('input',{bubbles:true}));
  expect(get(container,'dialog a').getAttribute('download')).toBe('5.dcm');
  await click(button(container,'Close dialog'));
  await click(button(container,'Unlink'));
  await click(button(container,'Cancel request'));
  expect(request).toHaveBeenCalledWith(root+'/orders/o/cancel','POST');
  request.mockResolvedValueOnce([order]).mockResolvedValueOnce([]);
  const worklist=render(<ImagingWorklist clinic={clinic} />); await settle();
  expect(get(worklist.container,'a').getAttribute('href')).toBe('#chart/p/imaging');
  const empty=render(<ImagingWorklist clinic={clinic} />); await settle();
  expect(empty.container.textContent).toContain('No open imaging requests');
});

test('PACS panel saves connection settings and retries a failed connectivity test',async()=>{
  const config={enabled:false,base_url:'https://pacs.example.test',auth_type:'none',username:'',has_secret:false,private_network_allowed:false};
  request.mockResolvedValueOnce(config).mockResolvedValueOnce({...config,enabled:true,auth_type:'basic',has_secret:true})
    .mockRejectedValueOnce(new Error('Could not connect')).mockResolvedValueOnce({});
  const {container}=render(<PacsPanel />); await settle();
  expect(container.textContent).toContain('Not configured');
  await click(get(container,'input[type=checkbox]'));
  const auth=get<HTMLSelectElement>(container,'select');
  auth.value='basic'; await fireEvent(auth,new Event('change',{bubbles:true}));
  await submit(container); expect(container.textContent).toContain('PACS settings saved');
  expect(request).toHaveBeenCalledWith('integrations/pacs','PUT',expect.objectContaining({enabled:true,auth_type:'basic'}));
  await click(button(container,'Test connection')); expect(container.textContent).toContain('Could not connect');
  await click(button(container,'Test connection')); expect(container.textContent).toContain('answered the test search');
  const savedAuth=get<HTMLSelectElement>(container,'select');
  savedAuth.value='bearer'; await fireEvent(savedAuth,new Event('change',{bubbles:true}));
  expect(get(container,'[name=secret]').parentElement?.textContent).toContain('Token');
  get<HTMLInputElement>(container,'[name=secret]').value='fixture-token';
  request.mockResolvedValueOnce({...config,enabled:true,auth_type:'bearer',has_secret:true,private_network_allowed:true});
  await submit(container);
  expect(request).toHaveBeenCalledWith('integrations/pacs','PUT',expect.objectContaining({auth_type:'bearer',secret:'fixture-token'}));
  expect(container.textContent).not.toContain('PACS_ALLOW_PRIVATE_NETWORK');
});

test('imaging preserves uploaded-image access when PACS is disconnected and gates requesting for readers',async()=>{
  request.mockImplementation(async path=>path==='imaging/status'?{pacs:false} as never:{orders:[],studies:[
    {id:'s',study_instance_uid:'1.2',description:'',study_date:null,accession_number:'',modality:'DX'},
  ]} as never);
  const props={id:'p',patient:'Milo',clinic};
  const view=render(<PatientImaging {...props} user={staff('clinical.write')} />);
  await settle(); expect(view.container.textContent).toContain('No PACS is connected');
  expect(view.container.textContent).not.toContain('Search PACS');
  expect(button(view.container,'View images').disabled).toBe(true);
  view.rerender(<PatientImaging {...props} user={staff('clinical.read')} />);
  expect(view.container.textContent).not.toContain('Request imaging');
});

test('grooming manages services and appointment transitions, including cancelled and empty dates',async()=>{
  vi.useFakeTimers();
  const service={id:'s',name:'Bath',description:'Wash',default_duration_min:30,price_minor:2500,species_allowed:'dog',notes:'Gentle',active:true};
  const row={id:'g',patient_id:'p',patient:'Milo',species:'dog',client:'Owner',service_id:'s',service:'Bath',groomer_staff_id:'u',
    groomer:'Vet',local_time:'10:00',local_end_time:'10:30',duration_min:30,status:'scheduled',version:1,
    coat_notes:'Short', style_instructions:'Trim',special_handling:'Gentle'};
  let rows=[row,{...row,id:'ready',status:'ready_for_pickup',pickup_ready_at:'10:15'},{...row,id:'done',status:'picked_up',pickup_ready_at:'09:30',picked_up_at:'09:45'}];
  request.mockImplementation(async (path,method,body)=>{
    if(path.startsWith('grooming/appointments?')) return (path.endsWith(day)?rows:[]) as never;
    if(path==='grooming/services' && method==='GET') return [service,{...service,id:'old',active:false}] as never;
    if(path==='grooming/groomers') return [{id:'u',name:'Vet'}] as never;
    if(path.startsWith('clients?')) return [{...client,patients:[{id:'p',name:'Milo',species:'dog'},{id:'old',name:'Old',deceased:true}]}] as never;
    if(path.endsWith('/status')) rows=rows.map(item=>path.includes('/'+item.id+'/')?{...item,...body as object}:item);
    return {} as never;
  });
  const {container}=render(<GroomingScreen clinic={clinic} user={staff('boarding.manage','schedules.manage')} />);
  await settle(); expect(container.textContent).toContain('Special handling: Gentle');
  expect(container.textContent).toContain('1 ready for pickup'); expect(container.textContent).toContain('Picked up at');
  const press=(label:string)=>click(button(container,label));
  await press('Manage services'); await press('Close dialog');
  await press('Manage services');
  get<HTMLInputElement>(container,'dialog [name=name]').value='New service';
  request.mockRejectedValueOnce(new Error('Service unavailable'));
  await submit(get(container,'dialog')); expect(container.textContent).toContain('Service unavailable');
  await submit(get(container,'dialog'));
  expect(request).toHaveBeenCalledWith('grooming/services','POST',expect.objectContaining({name:'New service'}));
  const choose=async(field:HTMLSelectElement,value:string)=>{ field.value=value; await fireEvent(field,new Event('change',{bubbles:true})); };
  await press('Manage services'); await choose(get(container,'dialog select'),'s'); await submit(get(container,'dialog'));
  expect(request).toHaveBeenCalledWith('grooming/services/s','PATCH',expect.objectContaining({name:'Bath',price_minor:2500}));
  await press('Edit booking'); await submit(get(container,'dialog'));
  expect(request).toHaveBeenCalledWith('grooming/appointments/g','PATCH',expect.objectContaining({version:1}));
  await press('Book grooming'); await press('Close dialog');
  await press('Book grooming'); await tick(180);
  const dialog=get(container,'dialog');
  const query=get<HTMLInputElement>(dialog,'input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(query,'Milo');
  await fireEvent(query,new Event('input',{bubbles:true})); await tick(180);
  expect(request.mock.calls.some(([path])=>path==='clients?q=Milo')).toBe(true);
  const [owner,pet,groomer,chosenService]=dialog.querySelectorAll('select');
  await choose(owner,'c'); expect(pet.textContent).not.toContain('Old');
  await choose(pet,'p'); await choose(groomer,'u'); await choose(chosenService,'s');
  expect(dialog.textContent).toContain('Wash · Gentle');
  const duration=get<HTMLInputElement>(dialog,'input[type=number]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(duration,'45');
  await fireEvent(duration,new Event('input',{bubbles:true}));
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('grooming/appointments','POST',expect.objectContaining({patient_id:'p',duration_min:45,groomer_staff_id:'u',service_id:'s'}));
  await press('Check in'); expect(container.textContent).toContain('Checked in');
  await press('Cancel booking'); await press('Close dialog');
  await press('Cancel booking'); get<HTMLTextAreaElement>(container,'dialog textarea').value='Owner called';
  request.mockRejectedValueOnce(new Error('Status unavailable'));
  await submit(get(container,'dialog')); expect(container.textContent).toContain('Status unavailable');
  await submit(get(container,'dialog'));
  expect(request).toHaveBeenCalledWith('grooming/appointments/g/status','POST',expect.objectContaining({status:'cancelled',cancel_reason:'Owner called'}));
  const date=get<HTMLInputElement>(container,'input[type=date]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(date,'2026-01-02');
  await fireEvent(date,new Event('input',{bubbles:true})); expect(container.textContent).toContain('No grooming appointments');
  request.mockRejectedValueOnce(new Error('Grooming unavailable'));
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(date,'2026-01-03');
  await fireEvent(date,new Event('input',{bubbles:true})); expect(container.textContent).toContain('Grooming unavailable');
});
