// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, ApiError, type Appointment, type Patient } from '../../../web/api.js';
import { BoardingScreen } from '../../../web/boarding.js';
import { OfflineWorkspace, useOfflineWorkspace } from '../../../web/offline.js';
import { AppointmentTable, Board, Booking, Schedule } from '../../../web/schedule.js';
import { UndoWorkspace } from '../../../web/undo.js';
import { client, clinic as base, day, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{request.mockReset();});
const clinic={...base,location:'Main',doctors:[],technicians:[],kennel_staff:[]};
const summary={checked_in:0,arriving_today:0,departing_today:0,available_today:1,active_kennels:1};

test('boarding shows empty dates and retries loading on week navigation',async()=>{
  request.mockRejectedValueOnce(new Error('Calendar unavailable')).mockResolvedValueOnce({kennels:[],reservations:[],blocks:[],summary});
  const {container}=render(<BoardingScreen clinic={clinic} user={staff('boarding.read')} />);
  await settle(); expect(container.textContent).toContain('Calendar unavailable');
  await click(button(container,'Next week'));
  expect(request).toHaveBeenLastCalledWith('boarding/calendar?start=2026-01-08&end=2026-01-15');
  expect(container.textContent).toContain('No kennels configured yet.');
  expect(container.textContent).not.toContain('Book boarding');
});

test('boarding adds a cleaning block then removes it after a failed delete',async()=>{
  const kennel={id:'k',name:'Indoor run',code:'K1',size:'medium',species_allowed:'any',daily_rate_minor:2500,active:true};
  const block={id:'b',kennel_id:'k',kennel_code:'K1',starts_on:day,ends_on:'2026-01-02',block_type:'cleaning',reason:'Deep clean'};
  let blocks:typeof block[]=[];
  let failed=false;
  request.mockImplementation(async(path,method)=>{
    if(method==='POST') blocks=[block];
    else if(method==='DELETE'){
      if(!failed){failed=true;throw new Error('Cannot remove block');}
      blocks=[];
    }
    return {kennels:[kennel],reservations:[],blocks,summary} as never;
  });
  const {container}=render(<BoardingScreen clinic={clinic} user={staff('boarding.manage')} />);
  await settle(); await click(button(container,'Block kennel'));
  const dialog=get(container,'dialog');
  get<HTMLSelectElement>(dialog,'[name=kennel_id]').value='k';
  get<HTMLInputElement>(dialog,'[name=reason]').value='Deep clean';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('boarding/blocks','POST',{kennel_id:'k',starts_on:day,ends_on:'2026-01-02',block_type:'cleaning',reason:'Deep clean'});
  await click(get(container,'.boarding-chip'));
  await click(button(container,'Remove block'));
  expect(container.textContent).toContain('Cannot remove block');
  await click(button(container,'Remove block'));
  expect(request).toHaveBeenCalledWith('boarding/blocks/b','DELETE');
  expect(container.querySelector('.boarding-chip')).toBeNull();
});

test('schedule filters appointment roles and navigates whole weeks',async()=>{
  const row={id:'a',patient_id:'p',client_id:'c',patient:'Milo',client:'Owner',provider:'Vet',provider_role:'veterinarian',starts_at:time,
    status:'booked',species:'dog',type:'Exam'} as Appointment;
  const props={rows:[row,{...row,id:'b',patient:'Luna',provider_role:'technician' as const}],clinic,day,user:staff('appointments.read'),
    setDay:vi.fn(),setView:vi.fn(),book:vi.fn(),onChange:vi.fn(),settingsError:'',pending:false};
  const {container,rerender}=render(<Schedule {...props} view="list" pending />);
  expect(container.textContent).toContain('Loading appointments');
  rerender(<Schedule {...props} view="list" />);
  expect(container.textContent).toContain('Milo');
  await click(button(container,'Technicians'));
  expect(container.textContent).not.toContain('Milo');
  expect(container.textContent).toContain('Luna');
  rerender(<Schedule {...props} view="week" />);
  await click(button(container,'Next week'));
  expect(props.setDay).toHaveBeenCalledWith('2026-01-08');
  await click(get(container,'.week-day-link'));
  expect(props.setView).toHaveBeenCalledWith('list');
  rerender(<Schedule {...props} view="rooms" rows={[]} />);
  expect(container.textContent).toContain('No rooms or appointments to show.');
});

test('calendar views group scheduled visits by room, equipment, week and care team',async()=>{
  const team={...clinic,doctors:[{id:'vet',name:'Vet',role:'veterinarian' as const}],
    technicians:[{id:'tech',name:'Tech',role:'technician' as const}]};
  const row={id:'a',patient_id:'p',client_id:'c',patient:'Milo',client:'Owner',provider:'Vet',provider_role:'veterinarian',
    provider_id:'vet',technician_id:'tech',technician:'Tech',starts_at:time,status:'booked',species:'dog',type:'Exam',
    room_id:'room',room_name:'Room 1',room_category:'exam',local_date:day,needs_scheduling_review:true,scheduling_review_note:'Confirm',
    equipment:[{id:'scale',name:'Scale',category:'general'}]} as Appointment;
  const shift={staff_id:'vet',start_time:time,end_time:day+'T11:00:00Z'};
  request.mockResolvedValue({shifts:[{...shift,kind:'shift'},{...shift,kind:'break'},{...shift,kind:'time_off'}]});
  const props={rows:[row],clinic:team,day,user:staff('appointments.read','schedules.read'),
    setDay:vi.fn(),setView:vi.fn(),book:vi.fn(),onChange:vi.fn(),settingsError:'',pending:false};
  const {container,rerender}=render(<Schedule {...props} view="rooms" />);
  await settle();
  expect(get(container,'article.calendar-card').textContent).toContain('Milo');
  expect(container.textContent).toContain('Room 1');
  expect(container.textContent).toContain('Scale · 1 visit');
  rerender(<Schedule {...props} view="week" />);
  const dayCard=get(container,'details.calendar-card');
  await click(get(dayCard,'summary'));
  expect(dayCard.textContent).toContain('Needs review: Confirm');
  rerender(<Schedule {...props} view="providers" />);
  expect(container.textContent).toContain('Break');
  expect(container.textContent).toContain('Off');
  expect(container.textContent).toContain('Assisting Vet');
  expect(container.textContent).toContain('Tech: Tech');
});

async function select(element:HTMLSelectElement,value:string){
  element.value=value;
  await fireEvent(element,new Event('change',{bubbles:true}));
}

test('calendar shows date-specific clinic closures and opens the selected day from week view',async()=>{
  const setDay=vi.fn(),setView=vi.fn();
  const settings={hours:[{weekday:4,is_closed:true,open_time:'',close_time:''}],
    closures:[{id:'training',closure_date:day,all_day:false,start_time:'12:00',end_time:'14:00',
      reason:'Team training',created_at:time}],online_staff:[],appointment_types:[],resources:[]};
  const props={rows:[],clinic,user:staff('appointments.read'),day,setDay,setView,book:vi.fn(),onChange:vi.fn(),
    settings,settingsError:'',pending:false};
  const {container,rerender}=render(<Schedule {...props} view="week" />);
  expect(get(container,'[aria-label="Clinic hours and closures"]').textContent).toContain('Closed regular hours');
  expect(get(container,'[title="Team training"]').textContent).toContain('Closure');
  await click(get(container,'.selected-day button'));
  expect(setDay).toHaveBeenCalledWith(day);
  expect(setView).toHaveBeenCalledWith('list');
  rerender(<Schedule {...props} view="list" settings={{...settings,hours:[]}} />);
  expect(get(container,'[aria-label="Clinic hours and closures"]').textContent).toContain('Partial-day clinic closure');
  await click(button(container,'Today'));
  expect(setDay).toHaveBeenLastCalledWith('');
});

test('booking fetches eligible patients and preflights the requested time before saving',async()=>{
  vi.useFakeTimers();
  const patient={id:'p',client_id:'c',name:'Milo',species:'dog'} as const;
  const options={...clinic,doctors:[{id:'vet',name:'Vet',role:'veterinarian' as const}],
    types:[{id:'exam',name:'Exam',duration_minutes:20,provider_role:'veterinarian' as const,requires_technician:false,
      is_procedure:false,is_telemedicine:false,color:'green',required_room_category:null,required_equipment_ids:[],
      eligible_provider_ids:[],eligible_primary_provider_ids:[],eligible_technician_ids:[]}]};
  request.mockImplementation(async(path,method)=>{
    if(path.startsWith('clients?')) return [{...client,patients:[patient]}] as never;
    if(path.startsWith('staff-shifts?')) return {shifts:[]} as never;
    if(path==='appointments/check-conflicts') return {conflicts:[]} as never;
    if(path==='appointments'&&method==='POST') return {id:'a'} as never;
    throw new Error('Unexpected request: '+path);
  });
  const onSaved=vi.fn();
  const {container}=render(<Booking clinic={options} day={day} user={staff('appointments.book')} offline={false} onClose={vi.fn()} onSaved={onSaved} />);
  expect(button(container,'Book appointment').disabled).toBe(true);
  await tick(150);
  await select(get(container,'select:has(option[value=c])'),'c');
  await select(get(container,'select:has(option[value=p])'),'p');
  const start=get<HTMLInputElement>(container,'[name=time]');
  start.value='10:00';
  await select(get(container,'[name=type_id]'),'exam');
  await select(get(container,'[name=provider_id]'),'vet');
  await tick(600);
  expect(request.mock.calls.some(([path])=>path==='appointments/check-conflicts')).toBe(true);
  get<HTMLTextAreaElement>(container,'[name=reason]').value='Wellness';
  await submit(container);
  expect(request).toHaveBeenCalledWith('appointments','POST',expect.objectContaining({
    patient_id:'p',provider_id:'vet',type_id:'exam',date:day,time:'10:00',reason:'Wellness',
  }));
  expect(onSaved).toHaveBeenCalledWith(day);
});

test('a technician-led video booking handles a write conflict and retries with the required reason',async()=>{
  vi.useFakeTimers();
  const visitType={id:'video',name:'Video follow-up',duration_minutes:30,provider_role:'technician' as const,
    requires_technician:true,is_procedure:false,is_telemedicine:true,color:'green',required_room_category:null,
    required_equipment_ids:[],eligible_provider_ids:['tech'],eligible_primary_provider_ids:['tech'],
    eligible_technician_ids:['assistant']};
  const options={...clinic,types:[visitType],technicians:[
    {id:'tech',name:'Alex',role:'technician' as const},{id:'assistant',name:'Sam',role:'technician' as const},
  ]};
  const patient={id:'p',name:'Milo',species:'dog'};
  let writes=0;
  request.mockImplementation(async path=>{
    if(path.startsWith('clients?')) return [{...client,patients:[patient]}] as never;
    if(path.startsWith('staff-shifts?')) return {shifts:[]} as never;
    if(path==='appointments/check-conflicts') return {conflicts:[]} as never;
    if(path==='appointments'&&++writes===1) throw new ApiError('Supply an override reason',409);
    return {id:'a'} as never;
  });
  const onSaved=vi.fn();
  const {container}=render(<Booking clinic={options} day={day} settingsError="Unavailable"
    user={staff('appointments.book')} offline={false} onClose={vi.fn()} onSaved={onSaved} />);
  await settle();
  expect(container.textContent).toContain('Room and equipment choices could not be loaded');
  await tick(150);
  await select(get(container,'select:has(option[value=c])'),'c');
  await select(get(container,'select:has(option[value=p])'),'p');
  await select(get(container,'[name=type_id]'),'video');
  get<HTMLInputElement>(container,'[name=time]').value='10:00';
  await select(get(container,'[name=provider_id]'),'tech');
  await select(get(container,'[name=technician_id]'),'assistant');
  await tick(600);
  get<HTMLInputElement>(container,'[name=video_link]').value='https://visit.example.test';
  get<HTMLTextAreaElement>(container,'[name=reason]').value='Follow up';
  await submit(container);
  expect(container.textContent).toContain('Supply an override reason');
  expect(onSaved).not.toHaveBeenCalled();
  const reason=get<HTMLInputElement>(container,'[name=override_reason]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(reason,'Approved overlap');
  await fireEvent(reason,new Event('input',{bubbles:true}));
  await submit(container);
  expect(request).toHaveBeenLastCalledWith('appointments','POST',expect.objectContaining({
    patient_id:'p',technician_id:'assistant',provider_id:'tech',override_reason:'Approved overlap',video_link:'https://visit.example.test',
  }));
  expect(onSaved).toHaveBeenCalledOnce();
});

test('booking sends procedure details, resources and additional pets with a recurring request',async()=>{
  vi.useFakeTimers();
  const patient:Patient={id:'p',client_id:'c',name:'Milo',species:'dog',breed:'',sex:'',birth_date:null,microchip:'',
    alerts:'',deceased:false,status:'active',deceased_on:null,deceased_cause:'',reproductive_status:'',
    estimated_age_months:null,estimated_age_on:null,markings:'',rabies_tag:'',insurer:'',insurance_policy:''};
  const options={...clinic,doctors:[{id:'vet',name:'Vet',role:'veterinarian' as const}],
    types:[{id:'procedure',name:'Procedure',duration_minutes:30,provider_role:'veterinarian' as const,requires_technician:false,
      is_procedure:true,is_telemedicine:false,color:'green',required_room_category:'exam',required_equipment_ids:['scale'],
      eligible_provider_ids:['vet'],eligible_primary_provider_ids:['vet'],eligible_technician_ids:[]}]};
  const settings={hours:[],closures:[],appointment_types:[{...options.types[0],active:true,online_bookable:false,
    online_allow_new_clients:false,online_lead_time_hours:0,online_max_days_ahead:30,online_deposit_cents:0,online_provider_ids:[]}],
    online_staff:[],resources:[
    {id:'room',name:'Room 1',kind:'room' as const,category:'exam',notes:'',active:true,created_at:time},
    {id:'scale',name:'Scale',kind:'equipment' as const,category:'general',notes:'',active:true,created_at:time},
  ]};
  request.mockImplementation(async path=>{
    if(path.startsWith('clients?')) return [{...client,patients:[patient,{...patient,id:'second',name:'Luna'}]}] as never;
    if(path.startsWith('staff-shifts?')) return {shifts:[]} as never;
    if(path==='appointments/check-conflicts') return {conflicts:[{message:'Staff shift overlaps',overridable:true}]} as never;
    throw new Error('Unexpected request: '+path);
  });
  const fetchSeries=vi.fn<typeof fetch>().mockResolvedValue(new Response('{"id":"series","appointments":[]}'));
  vi.stubGlobal('fetch',fetchSeries);
  const onSaved=vi.fn();
  const {container}=render(<Booking clinic={options} day={day} patient={patient} settings={settings} user={staff('appointments.book')}
    offline={false} onClose={vi.fn()} onSaved={onSaved} />);
  await settle();
  get<HTMLInputElement>(container,'[name=time]').value='10:00';
  await select(get(container,'[name=type_id]'),'procedure');
  await select(get(container,'[name=provider_id]'),'vet');
  await select(get(container,'[name=room_id]'),'room');
  await click(get(container,'[name=additional_patient_ids]'));
  await click(get(container,'input[type=checkbox]:not([name])'));
  const form=get(container,'form');
  await select(get(form,'select:has(option[value=biweekly])'),'biweekly');
  await tick(600);
  expect(form.textContent).toContain('Staff shift overlaps');
  const override=get<HTMLInputElement>(form,'[name=override_reason]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(override,'On-call cover confirmed');
  await fireEvent(override,new Event('input',{bubbles:true}));
  get<HTMLInputElement>(form,'[name=fasting_hours]').value='8';
  get<HTMLTextAreaElement>(form,'[name=pre_op_instructions]').value='Bring medication list';
  get<HTMLTextAreaElement>(form,'[name=reason]').value='Treatment';
  await submit(container);
  expect(fetchSeries).toHaveBeenCalledWith('/api/v1/appointments/series',expect.objectContaining({method:'POST'}));
  expect(JSON.parse(String(fetchSeries.mock.calls[0][1]?.body))).toMatchObject({
    patient_id:'p',date:day,time:'10:00',provider_id:'vet',type_id:'procedure',room_id:'room',equipment_ids:[],
    additional_patient_ids:['second'],fasting_hours:8,pre_op_instructions:'Bring medication list',
    frequency:'biweekly',override_reason:'On-call cover confirmed',
  });
  expect(onSaved).toHaveBeenCalledWith(day);
});

test('boarding matches a kennel to the selected patient and records the stay',async()=>{
  vi.useFakeTimers();
  const kennel={id:'k',name:'Indoor run',code:'K1',size:'medium',species_allowed:'any',daily_rate_minor:2500,active:true};
  request.mockImplementation(async(path)=>{
    if(path.startsWith('clients?')) return [{...client,patients:[{id:'p',name:'Milo',species:'dog'}]}] as never;
    if(path.startsWith('boarding/kennels/match?')) return {kennels:[kennel],species:'dog',weight_kg:null,size_tier:'medium'} as never;
    return {kennels:[kennel],reservations:[],blocks:[],summary} as never;
  });
  const {container}=render(<BoardingScreen clinic={clinic} user={staff('boarding.manage')} />);
  await settle();
  await click(button(container,'Book boarding'));
  const dialog=get(container,'dialog');
  expect(button(dialog,'Book boarding').disabled).toBe(true);
  await tick(150);
  await select(get(dialog,'select:has(option[value=c])'),'c');
  await select(get(dialog,'select:has(option[value=p])'),'p');
  expect(dialog.textContent).toContain('No weight recorded');
  expect(button(dialog,'Book boarding').disabled).toBe(false);
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('boarding/reservations','POST',expect.objectContaining({
    patient_id:'p',kennel_id:'k',check_in_date:day,check_out_date:'2026-01-03',vaccines_verified:false,
  }));
});

test('boarding details record daily care and check in a reservation',async()=>{
  const kennel={id:'k',name:'Indoor run',code:'K1',size:'medium',species_allowed:'any',daily_rate_minor:2500,active:true};
  let reservation={id:'r',patient:'Milo',patient_id:'p',client:'Owner',kennel_id:'k',kennel_code:'K1',kennel_name:'Indoor run',
    species:'dog',check_in_date:day,check_out_date:'2026-01-03',status:'reserved',vaccines_verified:true,version:1};
  request.mockImplementation(async(path,method,body)=>{
    if(path.endsWith('/care-logs')){
      if(method!=='POST') return [] as never;
      return {...body as object,id:'log',recorded_at:time,recorded_by:'Nurse'} as never;
    }
    if(path.endsWith('/status')) reservation={...reservation,status:'checked_in',version:2};
    return {kennels:[kennel],reservations:[reservation],blocks:[],summary} as never;
  });
  const {container}=render(<BoardingScreen clinic={clinic} user={staff('boarding.manage')} />);
  await settle();
  await click(button(container,'Details & care'));
  const dialog=get(container,'dialog');
  expect(dialog.textContent).toContain('No care entries logged yet.');
  get<HTMLInputElement>(dialog,'[name=notes]').value='Ate full meal';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('boarding/reservations/r/care-logs','POST',{category:'feeding',status:'completed',notes:'Ate full meal'});
  expect(dialog.textContent).toContain('Ate full meal');
  await click(button(dialog,'Check in boarder'));
  expect(request).toHaveBeenCalledWith('boarding/reservations/r/status','POST',{status:'checked_in',version:1,cancel_reason:undefined});
  expect(get(container,'.boarding-chip').textContent).toContain('Checked in');
});

test('board requires early check-in acknowledgment and announces a successful move',async()=>{
  const row={id:'a',patient_id:'p',client_id:'c',patient:'Milo',client:'Owner',provider:'Vet',provider_role:'veterinarian',
    starts_at:time,status_at:time,status:'booked',species:'dog',type:'Exam',version:1,local_date:'2026-01-02'} as Appointment;
  request.mockImplementation(async(path)=>{
    if(path==='board/on-site') return {locations:[],patients:[]} as never;
    if(path==='appointments/a/status') return {version:2} as never;
    throw new Error('Not available');
  });
  const onChange=vi.fn();
  const {container}=render(<Board rows={[row]} clinic={clinic} user={staff('appointments.status')} onChange={onChange} revision={0} />);
  await settle();
  await select(get(container,'select[aria-label="Move Milo"]'),'checked_in');
  expect(get(container,'dialog').textContent).toContain('Check in Milo early?');
  expect(request.mock.calls.some(([path])=>path==='appointments/a/status')).toBe(false);
  await click(button(container,'Confirm early check-in'));
  expect(request).toHaveBeenCalledWith('appointments/a/status','POST',{status:'checked_in',version:1,reason:undefined,acknowledge_future:true});
  expect(onChange).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('Moved Milo');
});

test('appointment list reschedules a visit and cancels it with a reason',async()=>{
  vi.useFakeTimers();
  const row={id:'a',patient_id:'p',client_id:'c',patient:'Milo',client:'Owner',provider:'Vet',provider_id:'vet',provider_role:'veterinarian',
    starts_at:time,ends_at:day+'T10:30:00Z',status_at:time,status:'booked',species:'dog',type:'Exam',version:1,local_date:day,
    local_time:'10:00',equipment:[],needs_scheduling_review:true,scheduling_review_note:'Staff changed',patients:null,
    is_telemedicine:false,video_link:null,booked_online:false,deposit_required_cents:0,technician_id:null,technician:null,
    room_id:null,room_name:null,room_category:null,type_id:'exam',type_color:'green',requires_technician:false,
    reason:'',local_end_time:'10:30',has_visit:false,breed:'',alerts:'',series_id:null,occurrence_index:null,is_procedure:false,
    drop_off_at:null,pick_up_at:null,local_drop_off_time:null,local_pick_up_time:null,pre_op_instructions:'',fasting_hours:null} satisfies Appointment;
  request.mockImplementation(async(path)=>{
    if(path.startsWith('clients?')) return [client] as never;
    if(path==='appointments/check-conflicts') return {conflicts:[]} as never;
    return {version:2} as never;
  });
  const onChange=vi.fn(),onRescheduled=vi.fn();
  const {container}=render(<UndoWorkspace><AppointmentTable rows={[row]} clinic={{...clinic,types:[]}} user={staff('appointments.book','appointments.status')}
    onChange={onChange} onRescheduled={onRescheduled} /></UndoWorkspace>);
  expect(container.textContent).toContain('Staff changed');
  request.mockRejectedValueOnce(new Error('Review changed'));
  await click(button(container,'Dismiss review'));
  expect(container.textContent).toContain('Review changed');
  await click(button(container,'Dismiss review'));
  expect(request).toHaveBeenCalledWith('appointments/a/resolve-review','POST',{version:1});
  await click(button(container,'Reschedule Milo'));
  const dialog=get(container,'dialog');
  const date=get<HTMLInputElement>(dialog,'[name=date]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(date,'2026-01-03');
  await fireEvent(date,new Event('input',{bubbles:true}));
  await tick(500);
  request.mockRejectedValueOnce(new ApiError('Supply an override reason',409));
  await submit(dialog);
  expect(dialog.textContent).toContain('Supply an override reason');
  expect(onRescheduled).not.toHaveBeenCalled();
  const override=get<HTMLInputElement>(dialog,'[name=override_reason]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(override,'Approved overlap');
  await fireEvent(override,new Event('input',{bubbles:true}));
  await tick(500);
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('appointments/a','PATCH',expect.objectContaining({
    date:'2026-01-03',time:'10:00',provider_id:'vet',version:1,override_reason:'Approved overlap',
  }));
  expect(onRescheduled).toHaveBeenCalledWith('2026-01-03');
  await click(button(container,'Undo'));
  expect(request).toHaveBeenCalledWith('appointments/a','PATCH',expect.objectContaining({
    date:day,time:'10:00',version:2,duration_minutes:30,
  }));
  expect(onRescheduled).toHaveBeenLastCalledWith(day);
  await select(get(container,'[aria-label="Change status for Milo"]'),'confirmed');
  await click(button(container,'Undo'));
  expect(request).toHaveBeenCalledWith('appointments/a/status/undo','POST',{version:2});
  await select(get(container,'[aria-label="Change status for Milo"]'),'cancelled');
  const cancel=get(container,'dialog');
  get<HTMLTextAreaElement>(cancel,'textarea').value='Owner called';
  await submit(cancel);
  expect(request).toHaveBeenCalledWith('appointments/a/status','POST',{
    status:'cancelled',reason:'Owner called',version:1,acknowledge_future:false,
  });
  expect(onChange).toHaveBeenCalledTimes(6);
});

test('overview shows appointment details without prices and lets staff review message history',async()=>{
  const row={id:'a',patient_id:'p',client_id:'c',patient:'Milo',client:'Owner',provider:'Vet',provider_id:'vet',
    provider_role:'veterinarian',technician:'Alex',technician_id:'alex',room_id:'room-1',room_name:'Exam Room 1',room_category:'exam',
    type_id:'follow-up',type_color:'green',requires_technician:false,ends_at:day+'T10:30:00Z',reason:'',version:1,
    local_date:day,local_time:'10:00',local_end_time:'10:30',needs_scheduling_review:false,scheduling_review_note:'',
    has_visit:false,breed:'',series_id:null,occurrence_index:null,is_procedure:true,local_drop_off_time:'10:00',local_pick_up_time:'15:00',
    starts_at:time,status_at:time,status:'booked',species:'dog',type:'Follow-up',equipment:[],alerts:'Nervous',
    patients:[{id:'p',name:'Milo',species:'dog',breed:''},{id:'p2',name:'Luna',species:'dog',breed:''}],
    is_telemedicine:true,video_link:'https://visit.example.test',booked_online:true,deposit_required_cents:2000,
    drop_off_at:time,pick_up_at:day+'T15:00:00Z',fasting_hours:8,pre_op_instructions:'No breakfast'} satisfies Appointment;
  request.mockResolvedValueOnce([]);
  const props={rows:[row],clinic,user:staff('appointments.read','clinical.read'),onChange:vi.fn()};
  const {container,rerender}=render(<AppointmentTable {...props} overview />);
  expect(get(container,'[aria-label="Appointment queue table"] a[href="#chart/p"]').textContent).toBe('Milo');
  expect(container.textContent).toContain('Multi-pet');
  expect(container.textContent).toContain('Alert: Nervous');
  expect(container.textContent).toContain('Fasting: 8 hours');
  expect(get(container,'.queue-visit-details').textContent).toContain('Exam Room 1');
  expect(container.textContent).not.toContain('Deposit required');
  const actions=button(container,'Actions for Milo');
  expect(container.querySelector('[role=menu]')).toBeNull();
  await click(actions);
  expect(actions.getAttribute('aria-expanded')).toBe('true');
  await click(button(get(container,'[role=menu]'),'Messages'));
  expect(actions.getAttribute('aria-expanded')).toBe('false');
  expect(request).toHaveBeenCalledWith('appointments/a/reminders');
  expect(get(container,'dialog').textContent).toContain('No messages were queued');
  await click(button(container,'Close dialog'));
  expect(container.querySelector('dialog')).toBeNull();
  rerender(<AppointmentTable {...props} />);
  expect(container.textContent).toContain('Deposit required');
  expect(get(container,'a[href="https://visit.example.test"]').textContent).toBe('Join video visit');
});

test('overview actions are grouped by permission and dismiss without stretching the queue',async()=>{
  const row={id:'a',patient_id:'p',client_id:'c',patient:'Milo',client:'Owner',provider:'Vet',provider_role:'veterinarian',
    starts_at:time,status_at:time,status:'checked_in',species:'dog',type:'Exam',version:1,local_date:day,has_visit:true} as Appointment;
  const onChange=vi.fn();
  const props={rows:[row,{...row,id:'b',patient:'Luna'}],clinic,onChange,overview:true};
  const {container,rerender}=render(<AppointmentTable {...props} user={staff('appointments.read','appointments.status','clinical.read')} />);
  const milo=button(container,'Actions for Milo');
  const luna=button(container,'Actions for Luna');
  const key=(target:EventTarget,name:string)=>fireEvent(target,new KeyboardEvent('keydown',{key:name,bubbles:true,cancelable:true}));
  await key(milo,'ArrowDown');
  const menu=get(container,'[role=menu]');
  expect(document.activeElement).toBe(get(menu,'a[href="#visit/a"]'));
  await key(document.activeElement!,'ArrowDown');
  expect(document.activeElement).toBe(get(menu,'a[href="#chart/p"]'));
  expect(menu.querySelector('select')).toBeNull();
  expect(menu.querySelector('.is-danger')?.textContent).toBe('Cancel booking');
  await key(document.activeElement!,'Escape');
  expect(document.activeElement).toBe(milo);
  expect(container.querySelector('[role=menu]')).toBeNull();
  await click(milo);
  await click(luna);
  expect(milo.getAttribute('aria-expanded')).toBe('false');
  expect(container.querySelectorAll('[role=menu]')).toHaveLength(1);
  await click(get(container,'th'));
  expect(luna.getAttribute('aria-expanded')).toBe('false');
  await click(milo);
  request.mockRejectedValueOnce(new Error('Status unavailable'));
  await click(button(get(container,'[role=menu]'),'With doctor'));
  expect(container.querySelector('[role=menu]')).toBeNull();
  expect(get(container,'[role=alert]').textContent).toBe('Status unavailable');
  await click(milo);
  request.mockResolvedValueOnce({version:2});
  await click(button(get(container,'[role=menu]'),'With doctor'));
  expect(request).toHaveBeenLastCalledWith('appointments/a/status','POST',{
    status:'with_doctor',version:1,reason:undefined,acknowledge_future:false,
  });
  expect(onChange).toHaveBeenCalledTimes(1);
  await click(milo);
  await click(button(get(container,'[role=menu]'),'Cancel booking'));
  expect(container.querySelector('[role=menu]')).toBeNull();
  expect(get(container,'dialog').textContent).toContain('Cancel Milo’s appointment?');
  await click(button(container,'Keep appointment'));
  rerender(<AppointmentTable {...props} user={staff('appointments.read')} />);
  await click(milo);
  expect([...get(container,'[role=menu]').querySelectorAll('[role=menuitem]')].map(item=>item.textContent)).toEqual(['Messages']);
  await fireEvent(window,new Event('resize'));
  expect(container.querySelector('[role=menu]')).toBeNull();
  rerender(<AppointmentTable {...props} user={staff('clinical.tasks')} />);
  await click(milo);
  expect(get(container,'[role=menu] a').getAttribute('href')).toBe('#tasks/a');
  await click(get(container,'th'));
  rerender(<AppointmentTable {...props} user={staff()} />);
  expect(container.querySelector('.queue-menu-trigger')).toBeNull();
});

test('overview intake opens its own dialog after the queue menu closes',async()=>{
  const row={id:'a',patient:'Milo',client:'Owner',provider:'Vet',starts_at:time,status:'booked',species:'dog',type:'Exam'} as Appointment;
  request.mockResolvedValueOnce([]);
  const {container}=render(<AppointmentTable rows={[row]} clinic={clinic} user={staff('appointments.book')} onChange={vi.fn()} overview />);
  await click(button(container,'Actions for Milo'));
  await click(button(get(container,'[role=menu]'),'Send intake form'));
  expect(container.querySelector('[role=menu]')).toBeNull();
  expect(get(container,'dialog').textContent).toContain('Send intake form · Milo');
  expect(request).toHaveBeenCalledWith('intake-forms?appointmentId=a','GET',undefined,expect.objectContaining({passive:true}));
});

test('overview offers offline check-in and hides it once queued',async()=>{
  const row={id:'a',patient_id:'p',patient:'Milo',client:'Owner',provider:'Vet',starts_at:time,local_date:day,
    status:'booked',version:1,species:'dog',type:'Exam'} as Appointment;
  const user=staff('appointments.read','appointments.status','clinical.read');
  const onChange=vi.fn();
  function Queue() {
    const workspace=useOfflineWorkspace(user,true,onChange);
    return <OfflineWorkspace.Provider value={workspace}>
      <AppointmentTable rows={[row]} clinic={clinic} user={user} onChange={onChange} overview />
    </OfflineWorkspace.Provider>;
  }
  const {container}=render(<Queue />);
  const trigger=button(container,'Actions for Milo');
  await click(trigger);
  const labels=()=>[...get(container,'[role=menu]').querySelectorAll('[role=menuitem]')].map(item=>item.textContent);
  expect(labels()).toEqual(['Patient summary','Check in']);
  await click(button(get(container,'[role=menu]'),'Check in'));
  expect(get(container,'[role=status]').textContent).toBe('Queued offline');
  expect(request).not.toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalled();
  await click(trigger);
  expect(labels()).toEqual(['Patient summary']);
});

test('series cancellation keeps the appointment on API failure and reports successful cancellation',async()=>{
  const row={id:'a',patient_id:'p',client_id:'c',patient:'Milo',client:'Owner',provider:'Vet',provider_role:'veterinarian',
    starts_at:time,status_at:time,status:'booked',species:'dog',type:'Exam',version:1,local_date:day,
    series_id:'series',occurrence_index:2} as Appointment;
  const fetchCancel=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('{"message":"Series changed"}',{status:409}))
    .mockResolvedValueOnce(new Response('{"id":"series","status":"cancelled","cancelled_count":2}'))
    .mockResolvedValueOnce(new Response('{"id":"series","status":"cancelled","cancelled_count":0}'));
  vi.stubGlobal('fetch',fetchCancel);
  const onChange=vi.fn();
  const {container}=render(<AppointmentTable rows={[row]} clinic={clinic} user={staff('appointments.status')} onChange={onChange} />);
  await click(button(container,'Cancel remaining series for Milo'));
  const dialog=get(container,'dialog');
  get<HTMLTextAreaElement>(dialog,'[name=reason]').value='Client requested';
  await submit(dialog);
  expect(dialog.textContent).toContain('Series changed');
  expect(onChange).not.toHaveBeenCalled();
  await submit(dialog);
  expect(fetchCancel).toHaveBeenLastCalledWith('/api/v1/appointments/series/series/cancel',expect.objectContaining({
    method:'POST',body:JSON.stringify({reason:'Client requested'}),
  }));
  expect(container.querySelector('dialog')).toBeNull();
  expect(container.textContent).toContain('Remaining series appointments cancelled.');
  expect(onChange).toHaveBeenCalledOnce();
  await click(button(container,'Cancel remaining series for Milo'));
  const empty=get(container,'dialog');
  get<HTMLTextAreaElement>(empty,'[name=reason]').value='Client requested';
  await submit(empty);
  expect(container.textContent).toContain('No remaining appointments to cancel.');
});

test('board shows physical location filters and retries a failed location move',async()=>{
  const onChange=vi.fn();
  request.mockImplementation(async(path)=>{
    if(path==='board/on-site') return {locations:[{name:'Room 1',area:'exam'}],patients:[
      {patient_id:'p',patient:'Milo',kind:'appointment',appointment_id:'a',physical_location:'Lobby',area:'lobby',
        status:'checked_in',status_at:time,provider:'Vet',technician:'Tech'},
    ]} as never;
    throw new Error('Location unavailable');
  });
  const {container}=render(<Board rows={[]} clinic={clinic} user={staff('appointments.status')} onChange={onChange} revision={0} />);
  await settle();
  const panel=get(container,'[aria-label="Patients on site"]');
  expect(panel.textContent).toContain('Vet · Tech');
  const location=get<HTMLSelectElement>(panel,'select');
  await select(location,'@Room 1');
  expect(panel.textContent).toContain('Location unavailable');
  request.mockResolvedValueOnce(undefined);
  await select(location,'default');
  expect(request).toHaveBeenLastCalledWith('appointments/a/location','PATCH',{physical_location:null});
  expect(onChange).toHaveBeenCalledOnce();
});

test('dragging an appointment into a valid lane updates its status, while Escape abandons the drag',async()=>{
  const row={id:'a',patient_id:'p',client_id:'c',patient:'Milo',client:'Owner',provider:'Vet',provider_role:'veterinarian',
    starts_at:time,status_at:time,status:'booked',species:'dog',type:'Exam',version:1,local_date:day} as Appointment;
  request.mockImplementation(async(path)=>{
    if(path==='board/on-site') return {locations:[],patients:[]} as never;
    if(path==='appointments/a/status') return {version:2} as never;
    throw new Error('Not available');
  });
  const onChange=vi.fn();
  const {container}=render(<Board rows={[row]} clinic={clinic} user={staff('appointments.status')} onChange={onChange} revision={0} />);
  await settle();
  vi.spyOn(get(container,'.lanes'),'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,600,200));
  vi.spyOn(get(container,'[data-lane=expected]'),'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,100,200));
  vi.spyOn(get(container,'[data-lane=checked_in]'),'getBoundingClientRect').mockReturnValue(new DOMRect(100,0,100,200));
  const handle=get(container,'.drag-handle');
  const pointer=(type:string,x:number)=>Object.assign(new MouseEvent(type,{clientX:x,clientY:40,bubbles:true,cancelable:true}),
    {pointerType:'mouse',pointerId:1});
  await fireEvent(handle,pointer('pointerdown',50));
  await fireEvent(window,pointer('pointermove',150));
  expect(get(container,'.board-drag-ghost').textContent).toContain('Milo');
  await fireEvent(window,new KeyboardEvent('keydown',{key:'Escape'}));
  expect(container.querySelector('.board-drag-ghost')).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
  vi.spyOn(get(container,'[data-lane=checked_out]'),'getBoundingClientRect').mockReturnValue(new DOMRect(400,0,100,200));
  await fireEvent(handle,pointer('pointerdown',50));
  await fireEvent(window,pointer('pointermove',450));
  await fireEvent(window,pointer('pointerup',450));
  expect(container.textContent).toContain('Patients must complete checkout');
  expect(onChange).not.toHaveBeenCalled();
  await fireEvent(handle,pointer('pointerdown',50));
  await fireEvent(window,pointer('pointermove',150));
  await fireEvent(window,pointer('pointerup',150));
  expect(request).toHaveBeenCalledWith('appointments/a/status','POST',{status:'checked_in',version:1,acknowledge_future:false});
  expect(onChange).toHaveBeenCalledOnce();
});

test('dragging a future arrival requires confirmation and a conflict refreshes the board',async()=>{
  const row={id:'a',patient_id:'p',patient:'Milo',provider:'Vet',starts_at:time,status_at:time,
    status:'booked',species:'dog',type:'Exam',version:1,local_date:'2026-01-02'} as Appointment;
  let attempts=0;
  request.mockImplementation(async path=>{
    if(path==='board/on-site') return {locations:[],patients:[]} as never;
    if(path==='appointments/a/status'){
      if(++attempts===1) throw new ApiError('Appointment changed',409);
      return {version:2} as never;
    }
    throw new Error('Not available');
  });
  const onChange=vi.fn();
  const {container}=render(<Board rows={[row]} clinic={clinic} user={staff('appointments.status')} onChange={onChange} revision={0} />);
  await settle();
  vi.spyOn(get(container,'.lanes'),'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,600,200));
  vi.spyOn(get(container,'[data-lane=checked_in]'),'getBoundingClientRect').mockReturnValue(new DOMRect(100,0,100,200));
  const handle=get(container,'.drag-handle');
  const pointer=(type:string,x:number)=>Object.assign(new MouseEvent(type,{clientX:x,clientY:40,bubbles:true,cancelable:true}),
    {pointerType:'mouse',pointerId:1});
  const drag=async()=>{
    await fireEvent(handle,pointer('pointerdown',50));
    await fireEvent(window,pointer('pointermove',150));
    await fireEvent(window,pointer('pointerup',150));
  };
  await drag();
  await click(button(container,'Keep scheduled'));
  expect(attempts).toBe(0);
  await drag();
  await click(button(container,'Confirm early check-in'));
  expect(get(container,'dialog').textContent).toContain('Appointment changed');
  expect(onChange).toHaveBeenCalledOnce();
  await click(button(container,'Confirm early check-in'));
  expect(request).toHaveBeenLastCalledWith('appointments/a/status','POST',{status:'checked_in',version:1,acknowledge_future:true});
  expect(container.querySelector('dialog')).toBeNull();
  expect(onChange).toHaveBeenCalledTimes(2);
});
