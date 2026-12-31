// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, triageApi, waitlistApi } from '../../../web/api.js';
import { EmergencyTriage, Waitlist } from '../../../web/schedule-operations.js';
import { client, clinic, day, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>{
  const actual=await original();
  return {...actual,api:vi.fn(),waitlistApi:{...actual.waitlistApi,list:vi.fn(),accept:vi.fn(),cancel:vi.fn()},
    triageApi:{...actual.triageApi,list:vi.fn(),update:vi.fn(),register:vi.fn()}};
});
beforeEach(()=>{vi.resetAllMocks();});

test('waitlist polling displays an offer and retries accepting it',async()=>{
  vi.useFakeTimers();
  const row={id:'w',patient:'Milo',client:'Owner',type:'Exam',earliest_date:day,latest_date:day,preferred_time_window:'any',status:'offered',
    latest_offer:{id:'o',status:'sent',channel:'email',slot_starts_at:time,expires_at:time}};
  vi.mocked(waitlistApi.list).mockResolvedValueOnce([]).mockResolvedValueOnce([row] as never).mockResolvedValue([]);
  vi.mocked(waitlistApi.accept).mockRejectedValueOnce(new Error('Offer unavailable')).mockResolvedValueOnce({} as never);
  const onChange=vi.fn();
  const {container}=render(<Waitlist clinic={clinic} user={staff('appointments.book')} onChange={onChange} />);
  await settle(); expect(container.textContent).toContain('No waitlist entries');
  await tick(10000); expect(waitlistApi.list).toHaveBeenCalledWith(true);
  expect(container.textContent).toContain('Milo');
  await click(button(container,'Accept offer')); expect(container.textContent).toContain('Offer unavailable');
  await click(button(container,'Accept offer')); expect(container.textContent).toContain('appointment booked');
  expect(waitlistApi.accept).toHaveBeenCalledWith('o'); expect(onChange).toHaveBeenCalledOnce();
});

test('triage includes resolved entries and uses the version for status changes',async()=>{
  const row={id:'x',version:4,patient:'Milo',client:'Owner',status:'waiting',priority:'stable',chief_complaint:'Cough',arrived_at:time};
  vi.mocked(triageApi.list).mockResolvedValueOnce([]).mockResolvedValue([row] as never);
  vi.mocked(triageApi.update).mockRejectedValueOnce(new Error('Triage changed')).mockResolvedValueOnce({} as never);
  const {container}=render(<EmergencyTriage clinic={{...clinic,doctors:[]}} user={staff('appointments.status')} />);
  await settle(); expect(container.textContent).toContain('No patients in the triage queue');
  await click(get(container,'input[type=checkbox]'));
  expect(triageApi.list).toHaveBeenLastCalledWith({includeResolved:true,passive:false});
  expect(container.textContent).toContain('Cough');
  await click(button(container,'Start treatment')); expect(container.textContent).toContain('Triage changed');
  await click(button(container,'Start treatment'));
  expect(triageApi.update).toHaveBeenLastCalledWith('x',{version:4,status:'in_treatment'});
  expect(container.textContent).not.toContain('Triage changed');
});

test('triage registration finds only living patients and assigns the selected provider',async()=>{
  vi.useFakeTimers();
  vi.mocked(triageApi.list).mockResolvedValue([]);
  vi.mocked(api).mockResolvedValue([{...client,patients:[{id:'p',name:'Milo'},{id:'old',name:'Kit',deceased:true}]}]);
  const {container}=render(<EmergencyTriage clinic={{...clinic,doctors:[{id:'u',name:'Vet',role:'veterinarian'}]}} user={staff('appointments.status')} />);
  await settle(); await click(button(container,'Register walk-in')); await tick(150);
  const dialog=get(container,'dialog'), patient=get<HTMLSelectElement>(dialog,'select');
  expect(patient.textContent).toContain('Milo'); expect(patient.textContent).not.toContain('Kit');
  patient.value='p'; await fireEvent(patient,new Event('change',{bubbles:true}));
  get<HTMLSelectElement>(dialog,'[name=priority]').value='stable';
  get<HTMLSelectElement>(dialog,'[name=assigned_provider_id]').value='u';
  get<HTMLInputElement>(dialog,'[name=chief_complaint]').value='Cough';
  await submit(dialog);
  expect(triageApi.register).toHaveBeenCalledWith(expect.objectContaining({
    patient_id:'p',priority:'stable',assigned_provider_id:'u',chief_complaint:'Cough',
  }));
  expect(container.querySelector('dialog')).toBeNull();
});
