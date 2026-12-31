// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, type Patient } from '../../../web/api.js';
import { WellnessEnrollmentDialog, WellnessPlansScreen } from '../../../web/wellness.js';
import { client, clinic, day, staff } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{ request.mockReset(); });
const plan={id:'t',name:'Wellness',price_minor:5000,term_days:365,species:'cat',renewal_terms:'Annual',cancellation_terms:'Contact clinic',
  active:true,services:[{item_id:'s',quantity:2,description:'Exam',remaining:1}]};
test('wellness plans create, validate and archive tiers with included services',async()=>{
  request.mockResolvedValueOnce([]).mockResolvedValueOnce([{id:'s',code:'EX',description:'Exam',kind:'service',active:true},
    {id:'s2',code:'FOLLOW',description:'Follow-up',kind:'service',active:true}])
    .mockResolvedValueOnce(plan).mockRejectedValueOnce(new Error('Could not archive')).mockResolvedValueOnce({});
  const {container}=render(<WellnessPlansScreen user={staff('catalog.read','catalog.manage')} clinic={clinic} />);
  await settle(); expect(container.textContent).toContain('No wellness plans');
  await click(button(container,'Add plan tier'));
  await click(button(container,'Add another service')); await click(button(container,'Remove service 2'));
  const price=get<HTMLInputElement>(container,'[name=price]');
  price.value=''; await submit(container); expect(container.textContent).toContain('Enter a price');
  price.value='50.00'; await submit(container);
  expect(request).toHaveBeenCalledWith('wellness-plans','POST',expect.objectContaining({price_minor:5000}));
  expect(container.textContent).toContain('2 × Exam');
  await click(button(container,'Archive tier')); expect(container.textContent).toContain('Could not archive');
  await click(button(container,'Archive tier')); expect(container.textContent).toContain('Archived');
  await click(button(container,'Add plan tier'));
  get<HTMLInputElement>(container,'[name=price]').value='0.00';
  request.mockRejectedValueOnce(new Error('Tier unavailable'));
  await submit(container); expect(container.textContent).toContain('Tier unavailable');
  expect(request).toHaveBeenCalledWith('wellness-plans','POST',expect.objectContaining({price_minor:0}));
  await click(button(container,'Close dialog'));
});

test('wellness enrollment is read-only without billing permission and explains missing tiers for writers',async()=>{
  request.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([{...plan,species:'dog'}]);
  const patient={id:'p',name:'Milo',species:'cat',status:'active'} as Patient;
  const close=vi.fn();
  const props={patient,owner:client,clinic,close};
  const view=render(<WellnessEnrollmentDialog {...props} user={staff('billing.read')} />);
  await settle(); expect(view.container.querySelector('form')).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  view.rerender(<WellnessEnrollmentDialog {...props} user={staff('billing.write')} />);
  await settle(); expect(view.container.textContent).toContain('No active tier covers this species');
  await click(button(view.container,'Close dialog'));
  expect(close).toHaveBeenCalledOnce();
});

test('wellness enrollment records consent, payments and refunds, and cancels enrollment',async()=>{
  const enrollment={id:'e',plan,status:'active',client_id:client.id,starts_on:day,ends_on:day,consent_name:client.name,
    services:plan.services,transactions:[{id:'p',kind:'payment',amount_minor:1000,method:'cash',reference:'Initial'}]};
  let current:unknown[]=[];
  request.mockImplementation(async(path,method)=>{
    if(path==='wellness-plans') return [plan,{...plan,id:'dog',species:'dog'}] as never;
    if(!method) return current as never;
    if(path.endsWith('/cancel')) current=[{...enrollment,status:'cancelled',cancellation_reason:'Moved',client_id:'old'}];
    else if(path.endsWith('/transactions')) current=[{...enrollment,transactions:[...enrollment.transactions,
      {id:'refund',kind:'refund',amount_minor:250,method:'cash',reference:'Adjustment'}]}];
    else current=[enrollment];
    return {} as never;
  });
  const patient={id:'p',name:'Milo',species:'cat',status:'active'} as Patient;
  const {container}=render(<WellnessEnrollmentDialog patient={patient} owner={client} clinic={clinic} user={staff('billing.write','billing.refund')} close={vi.fn()} />);
  await settle(); expect(container.textContent).toContain('No wellness plan enrollments');
  const select=get<HTMLSelectElement>(container,'select');
  expect([...select.options].map(o=>o.value)).not.toContain('dog');
  select.value='t'; await fireEvent(select,new Event('change',{bubbles:true}));
  await click(get(container,'[name=owner_consented]')); await submit(container);
  expect(request).toHaveBeenCalledWith('patients/p/wellness-enrollments','POST',expect.objectContaining({plan_id:'t',owner_consented:true}));
  for(const [action,label] of [['payment','Record plan payment'],['refund','Record plan refund']]) {
    await click(button(container,label));
    await click(button(container,'Back')); await click(button(container,label));
    await submit(container); expect(container.textContent).toContain('Enter a positive amount');
    get<HTMLInputElement>(container,'[name=amount]').value='2.50';
    await submit(container);
    expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/transactions$/),'POST',expect.objectContaining({kind:action,amount_minor:250}));
  }
  await click(button(container,'Cancel enrollment'));
  get<HTMLTextAreaElement>(container,'[name=reason]').value='Moved';
  await submit(container); expect(container.textContent).toContain('Previous owner');
});

test('a failed enrollment lookup is surfaced without exposing enrollment for inactive patients',async()=>{
  const patient={id:'p',name:'Milo',species:'cat',status:'inactive'} as Patient;
  const props={patient,owner:client,clinic,user:staff('billing.write'),close:vi.fn()};
  request.mockRejectedValueOnce(new Error('Enrollment unavailable')).mockResolvedValueOnce([plan])
    .mockResolvedValueOnce([]).mockResolvedValueOnce([plan]);
  const view=render(<WellnessEnrollmentDialog {...props} />);
  await settle(); expect(view.container.textContent).toContain('Enrollment unavailable');
  view.rerender(<WellnessEnrollmentDialog key="retry" {...props} />);
  await settle(); expect(view.container.textContent).toContain('No wellness plan enrollments');
  expect(view.container.querySelector('form')).toBeNull();
});

test('plans require a qualifying service and show catalog errors',async()=>{
  request.mockResolvedValueOnce([{...plan,species:'',active:false}])
    .mockResolvedValueOnce([{id:'p',kind:'product',active:true},{id:'s',kind:'service',active:false}])
    .mockRejectedValueOnce(new Error('Plans unavailable')).mockResolvedValueOnce([]);
  const user=staff('catalog.read','catalog.manage');
  const view=render(<WellnessPlansScreen clinic={clinic} user={user} />);
  await settle(); expect(button(view.container,'Add plan tier').disabled).toBe(true);
  expect(view.container.textContent).toContain('Add an active service to the price catalog');
  expect(view.container.textContent).toContain('All species');
  view.rerender(<WellnessPlansScreen key="error" clinic={clinic} user={user} />);
  await settle(); expect(view.container.textContent).toContain('Plans unavailable');
});
