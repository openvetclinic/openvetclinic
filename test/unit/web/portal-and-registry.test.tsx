// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, ApiError } from '../../../web/api.js';
import { PortalScreen } from '../../../web/portal.js';
import { Registry } from '../../../web/registry.js';
import { client, clinic, day, staff } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{request.mockReset();});
const pet={id:'p',name:'Milo',species:'cat',breed:'Mixed',status:'active',birth_date:day,client_id:'c'};
const summary={...clinic,session:{display_name:'Owner'},client,pets:[pet,{...pet,id:'old',name:'Kit',deceased:true}],appointments:[],
  appointment_types:[{id:'e',name:'Exam'}],appointment_requests:[],discharge_instructions:[],vaccinations:[],prescriptions:[],
  refill_requests:[],invoices:[],receipts:[],balance_due_minor:0};

test('portal sends a sign-in link after retrying a failed request',async()=>{
  request.mockRejectedValueOnce(new ApiError('Sign in',401)).mockRejectedValueOnce(new Error('Mail unavailable'))
    .mockResolvedValueOnce({dev_url:'https://clinic.example.test/demo'});
  const {container}=render(<PortalScreen />);
  await settle();
  get<HTMLInputElement>(container,'input[name=email]').value='owner@example.test';
  await submit(container); expect(container.textContent).toContain('Mail unavailable');
  await submit(container);
  expect(request).toHaveBeenCalledWith('portal/magic-link','POST',{email:'owner@example.test'});
  expect(get(container,'a[href="https://clinic.example.test/demo"]')).toBeTruthy();
});

test('portal verifies sign-in, requests appointments and renders empty activity tabs before logout',async()=>{
  request.mockRejectedValueOnce(new Error('Link expired')).mockResolvedValueOnce({}).mockResolvedValueOnce(summary)
    .mockResolvedValueOnce({}).mockResolvedValueOnce(summary);
  const {container}=render(<PortalScreen token="fixture" />);
  await click(button(container,'Continue to portal')); expect(container.textContent).toContain('Link expired');
  await click(button(container,'Continue to portal')); expect(container.textContent).toContain('Welcome, Owner');
  expect(container.textContent).toContain('In memory'); history.replaceState(null,'',location.pathname);
  await click(button(container,'Appointments')); expect(container.textContent).toContain('No upcoming appointments');
  get<HTMLInputElement>(container,'[name=preferred_date]').value=day;
  await submit(container);
  expect(request).toHaveBeenCalledWith('portal/appointment-requests','POST',expect.objectContaining({preferred_date:day}));
  expect(container.textContent).toContain('Appointment request sent');
  for(const [tab,label] of [['Vaccines','No vaccinations'],['Discharge Instructions','No discharge instructions'],['Prescriptions & Refills','No prescriptions']]){
    await click(button(container,tab)); expect(container.textContent).toContain(label);
  }
  request.mockResolvedValueOnce({online_payments:{configured:false},saved_payment_methods:[]});
  await click(button(container,'Invoices & Receipts')); expect(container.textContent).toContain('No cards on file');
  request.mockResolvedValueOnce({});
  await click(button(container,'Sign out')); expect(container.textContent).toContain('signed out');
});

test('registry searches, filters by tag, books a patient and creates a client',async()=>{
  vi.useFakeTimers();
  const owner={...client,tags:['VIP'],patients:[pet]};
  request.mockImplementation(async(path,method)=>{
    if(path.includes('q=offline')) throw new Error('Registry unavailable');
    return (method==='POST'?{}:path.includes('tag=VIP')?[]:[owner]) as never;
  });
  const book=vi.fn();
  const {container}=render(<Registry clinic={clinic} user={staff('clients.write','appointments.book','clinical.read')} book={book} />);
  expect(container.textContent).toContain('Searching');
  await tick(150);
  await click(button(container,'Book Milo')); expect(book).toHaveBeenCalledWith(pet);
  await click(button(container,'VIP')); await tick(150); expect(container.textContent).toContain('No clients found');
  await click(button(container,'New client')); get<HTMLInputElement>(container,'[name=name]').value='New owner';
  await submit(container); expect(request).toHaveBeenCalledWith('clients','POST',expect.objectContaining({name:'New owner'}));
  const search=get<HTMLInputElement>(container,'[aria-label="Search clients and pets"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(search,'offline');
  await fireEvent(search,new Event('input',{bubbles:true})); await tick(150);
  expect(container.textContent).toContain('Registry unavailable');
});

test('portal shows vaccine certificate availability and creates and cancels a refill',async()=>{
  const vaccination={id:'v',patient_id:'p',patient:'Milo',vaccine_name:'Rabies',administered_on:day,due_on:day,signed_at:day};
  const prescription={id:'rx',drug:'Medication',patient:'Milo',frequency:'Daily',strength:'10',strength_unit:'mg',remaining_refills:1,eligible_patient:true};
  let pending=false;
  const row={id:'r',patient:'Milo',drug:'Medication',status:'pending',refill_number:1};
  request.mockImplementation(async path=>{
    if(path==='portal/refill-requests') pending=true;
    if(path.endsWith('/cancel')) pending=false;
    return {...summary,vaccinations:[vaccination,{...vaccination,id:'u',signed_at:null}],prescriptions:[{...prescription,pending_request_id:pending?'r':null}],
      refill_requests:pending?[row]:[]} as never;
  });
  const {container}=render(<PortalScreen />);
  await settle(); await click(button(container,'Vaccines'));
  expect(get(container,'a[download]').getAttribute('href')).toBe('/api/v1/portal/patients/p/vaccines/v/certificate.pdf');
  expect(container.textContent).toContain('Certificate not available online');
  await click(button(container,'Prescriptions & Refills'));
  get<HTMLTextAreaElement>(container,'[name=notes]').value='One refill please';
  await submit(container);
  expect(request).toHaveBeenCalledWith('portal/refill-requests','POST',{prescription_id:'rx',notes:'One refill please'});
  expect(container.textContent).toContain('Refill request pending');
  await click(button(container,'Cancel refill request'));
  expect(request).toHaveBeenCalledWith('portal/refill-requests/r/cancel','POST',undefined);
  expect(container.textContent).toContain('Refill request cancelled');
});
