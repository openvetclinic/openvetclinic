// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { RosterScreen } from '../../../web/roster.js';
import { addDays, RequestWorkspace, TimeClockWorkspace } from '../../../web/workforce.js';
import { clinic, day, staff, time } from './batch-fixtures.js';
import { button, click, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{request.mockReset();});

test('time-off requests keep entered data on error and clear the form after submission',async()=>{
  request.mockResolvedValueOnce({requests:[]}).mockRejectedValueOnce(new Error('Could not submit time off'))
    .mockResolvedValueOnce({}).mockResolvedValueOnce({requests:[]});
  const {container}=render(<RequestWorkspace kind="time-off-requests" clinic={clinic} user={staff()} />);
  await settle(); expect(container.textContent).toContain('No requests yet');
  const reason=get<HTMLInputElement>(container,'[name=reason]');
  reason.value='Appointment';
  await submit(container); expect(container.textContent).toContain('Could not submit time off'); expect(reason.value).toBe('Appointment');
  await submit(container); expect(container.textContent).toContain('Request submitted'); expect(reason.value).toBe('');
  expect(request).toHaveBeenCalledWith('time-off-requests','POST',expect.objectContaining({reason:'Appointment',start_date:day}));
});

test('time clock retries clock-in and updates the status through a break and clock-out',async()=>{
  const entry={id:'e',staff_name:'Vet',staff_role:'admin',work_date:day,clock_in_at:time,break_minutes:10,net_hours:1,notes:'Ward'};
  let active:unknown=null;
  request.mockImplementation(async path=>{
    if(path.startsWith('time-clock?')) return {active,entries:active?[entry]:[]} as never;
    active=path.endsWith('clock-out')?null:path.endsWith('break-start')?{...entry,break_start_at:time}:entry;
    return active as never;
  });
  const {container}=render(<TimeClockWorkspace clinic={clinic} user={staff()} />);
  await settle(); expect(container.textContent).toContain('No time entries');
  request.mockRejectedValueOnce(new Error('Clock unavailable'));
  await click(button(container,'Clock in')); expect(container.textContent).toContain('Clock unavailable');
  await click(button(container,'Clock in')); expect(container.textContent).toContain('Clocked in since');
  await click(button(container,'Start break')); expect(container.textContent).toContain('On break since');
  await click(button(container,'End break')); expect(container.textContent).toContain('Clocked in since');
  await click(button(container,'Clock out')); expect(container.textContent).toContain('You are clocked out');
});

test('a manager approves time off and sees each flagged appointment once',async()=>{
  const row={id:'r',staff_id:'u',staff_name:'Vet',start_date:day,end_date:day,start_time:'08:00',end_time:'12:00',status:'pending'};
  const flagged={id:'a',patient:'Milo',local_time:'09:00'};
  let pending=true;
  request.mockImplementation(async(path,method)=>{
    if(path.startsWith('staff-shifts?')) return {staff:[],shifts:[],coverage:[]} as never;
    if(method==='POST'){pending=false; return {flagged_appointments:[flagged,flagged]} as never;}
    return {requests:[{...row,status:pending?'pending':'approved'}]} as never;
  });
  const {container}=render(<RequestWorkspace kind="time-off-requests" clinic={clinic} user={staff('schedules.manage')} />);
  await settle(); await click(button(container,'Approve request from Vet'));
  const dialog=get(container,'dialog');
  get<HTMLTextAreaElement>(dialog,'[name=review_note]').value='Coverage arranged';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('time-off-requests/r/decide','POST',{decision:'approved',review_note:'Coverage arranged'});
  expect(get(container,'[role=status]').textContent?.match(/Milo/g)).toHaveLength(1);
});

test('weekly roster filters roles and navigates dates after a failed load',async()=>{
  request.mockImplementation(async path=>{
    if(path==='staff-credentials/alerts') return {alerts:[]} as never;
    if(path==='my-roster') return {unread_count:2} as never;
    if(path.includes('role=technician')) throw new Error('Roster unavailable');
    return {staff:[],coverage:[],shifts:[]} as never;
  });
  const {container}=render(<RosterScreen clinic={clinic} user={staff('schedules.read')} />);
  await settle(); expect(container.textContent).toContain('No active staff');
  expect(get(container,'[aria-label="2 unread notifications"]')).toBeTruthy();
  await click(button(container,'Technicians')); expect(container.textContent).toContain('Roster unavailable');
  await click(button(container,'Doctors (DVM)')); expect(container.textContent).not.toContain('Roster unavailable');
  await click(button(container,'Previous week'));
  expect(request).toHaveBeenCalledWith('staff-shifts?start='+addDays(day,-7)+'&end='+addDays(day,-1)+'&all_staff=true&role=veterinarian');
  await click(button(container,'Next week')); await click(button(container,'Next week')); await click(button(container,'This week'));
  expect(request).toHaveBeenLastCalledWith('staff-shifts?start='+day+'&end='+addDays(day,6)+'&all_staff=true&role=veterinarian');
});

test('weekly roster adds, edits, and removes a shift while reporting appointment conflicts',async()=>{
  const member={id:'u',name:'Vet',role:'veterinarian'};
  const shift={id:'s',staff_id:'u',shift_date:day,start_time:'08:00',end_time:'17:00',kind:'shift',notes:'Ward'};
  let shifts:unknown[]=[];
  request.mockImplementation(async(path,method)=>{
    if(path==='staff-credentials/alerts') return {alerts:[]} as never;
    if(path==='my-roster') return {unread_count:0} as never;
    if(method==='POST'||method==='PATCH'||method==='DELETE'){
      shifts=method==='DELETE'?[]:[shift];
      return {flagged_appointments:[{patient:'Milo',local_time:'09:00'}]} as never;
    }
    return {staff:[member],coverage:[{date:day,doctors:1,technicians:0,warnings:['No technician'],rule_alerts:[]}],shifts} as never;
  });
  const {container}=render(<RosterScreen clinic={clinic} user={staff('schedules.read','schedules.manage')} />);
  await settle();
  expect(container.textContent).toContain('No technician');
  await click(button(container,'Add shift for Vet on '+day)); await submit(get(container,'dialog'));
  expect(request).toHaveBeenCalledWith('staff-shifts','POST',expect.objectContaining({staff_id:'u',shift_date:day}));
  expect(container.textContent).toContain('Milo');
  await click(get(container,'.shift-chip'));
  const dialog=get(container,'dialog');
  get<HTMLTextAreaElement>(dialog,'textarea').value='ICU';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('staff-shifts/s','PATCH',expect.objectContaining({notes:'ICU'}));
  await click(get(container,'.shift-chip')); await click(button(get(container,'dialog'),'Delete'));
  expect(request).toHaveBeenCalledWith('staff-shifts/s','DELETE');
  expect(container.querySelector('.shift-chip')).toBeNull();
});
