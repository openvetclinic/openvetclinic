// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, type Appointment } from '../../../web/api.js';
import { SoapNote } from '../../../web/soap-note.js';
import { VisitScreen } from '../../../web/visit.js';
import { clinic, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{request.mockReset();});
const appointment={id:'a',version:3,patient_id:'p',patient:'Milo',type:'Exam',species:'dog',status:'ready_for_checkout',has_visit:true} as Appointment;
const path='appointments/a/visit';
const soap={subjective:'Cough',objective:'Clear',assessment:'Recheck',plan:'Rest'};

async function input(element:HTMLInputElement|HTMLTextAreaElement,value:string){
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element),'value')!.set!.call(element,value);
  await fireEvent(element,new Event('input',{bubbles:true}));
}

test('SOAP loads a blank record, saves a failed draft on retry, and signs and locks the note',async()=>{
  let failed=false;
  request.mockImplementation(async(endpoint,method,body)=>{
    if(endpoint===path+'/addenda'&&method==='POST') return {id:'correction',body:(body as {body:string}).body,
      author_name:'Vet',signed_at:time} as never;
    if(endpoint===path+'/note'&&method==='PUT'){
      if(!failed){failed=true; throw new Error('Draft save unavailable');}
      const payload=body as {sign:boolean;subjective:string};
      return {...soap,...payload,version:payload.sign?2:1,
        ...(payload.sign?{signed_at:time,signer_name:'Vet'}:{})} as never;
    }
    if(endpoint===path+'/ai-drafts') return {configured:false,enabled:false,drafts:[]} as never;
    if(endpoint===path+'/template') return {...soap,subjective:'History prompt'} as never;
    return {note:null,addenda:[]} as never;
  });
  const onSave=vi.fn(), ready=vi.fn();
  const {container}=render(<SoapNote appointment={appointment} clinic={clinic} user={staff('clinical.write','clinical.sign')}
    actionRevision={0} onSave={onSave} onActionReady={ready} />);
  expect(container.textContent).toContain('Loading note'); await settle();
  expect(container.textContent).toContain('New draft');
  const subjective=get<HTMLTextAreaElement>(container,'.soap-grid textarea');
  await input(subjective,'Cough after exercise');
  await click(button(container,'Save draft'));
  expect(container.textContent).toContain('Unable to reach the server');
  await click(button(container,'Save draft'));
  expect(onSave).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith(path+'/note','PUT',expect.objectContaining({subjective:'Cough after exercise',sign:false}),expect.anything());
  await click(button(container,'Sign note')); await click(button(container,'Sign and lock'));
  expect(request).toHaveBeenCalledWith(path+'/note','PUT',expect.objectContaining({sign:true}),expect.anything());
  expect(container.textContent).toContain('Signed · locked');
  expect(get<HTMLTextAreaElement>(container,'.soap-grid textarea').readOnly).toBe(true);
  await click(button(container,'Add addendum'));
  const dialog=get(container,'dialog');
  await input(get(dialog,'textarea'),'Owner clarified onset');
  await submit(dialog);
  expect(request).toHaveBeenCalledWith(path+'/addenda','POST',expect.objectContaining({body:'Owner clarified onset'}),expect.anything());
  expect(container.textContent).toContain('Owner clarified onset');
});

test('SOAP uses recorded vitals in the objective field and validates clinical read errors',async()=>{
  let visitUnavailable=true;
  request.mockImplementation(async(endpoint)=>{
    if(endpoint.endsWith('/template')) return soap as never;
    if(endpoint.endsWith('/ai-drafts')) return {drafts:[],enabled:false} as never;
    if(visitUnavailable) throw new Error('Visit record unavailable');
    return {note:null} as never;
  });
  const props={appointment,clinic,user:staff('clinical.write'),actionRevision:0,onSave:vi.fn(),onActionReady:vi.fn()};
  const failed=render(<SoapNote {...props} />);
  await settle(); expect(failed.container.textContent).toContain('Visit record unavailable');
  failed.unmount();
  visitUnavailable=false;
  const {container}=render(<SoapNote {...props} />);
  await settle();
  await click(button(container,'Recorded vitals → Objective'));
  expect(container.textContent).toContain('Record weight or vitals before inserting them.');
  await input(get(container,'input[aria-describedby=normal-temperature]'),'40');
  expect(container.textContent).toContain('Outside normal rectal range');
  await click(button(container,'Recorded vitals → Objective'));
  expect(container.querySelectorAll('textarea[maxlength="12000"]')[1]).toHaveProperty('value','Temperature (°C): 40.');
  await click(button(container,'Insert Exam template'));
  expect(container.querySelectorAll('textarea[maxlength="12000"]')[0]).toHaveProperty('value','Cough');
});

test('visit loads appointment details and mounts document and dental sections on demand',async()=>{
  request.mockImplementation(async endpoint=>{
    if(endpoint===path) return {note:{...soap,version:1},addenda:[]} as never;
    if(endpoint===path+'/ai-drafts') return {drafts:[],enabled:false} as never;
    if(endpoint.endsWith('/clinical-documents')) return {consent:[],discharge:[]} as never;
    if(endpoint.endsWith('/dental')) return {species:null,chart:null,entries:[]} as never;
    if(endpoint==='appointments/a') return appointment as never;
    return undefined as never;
  });
  const onChange=vi.fn();
  const {container}=render(<VisitScreen id="a" clinic={clinic} mode="visit" user={staff()} revision={0} onChange={onChange} />);
  await settle();
  expect(container.textContent).toContain('Milo');
  expect(request.mock.calls.some(([endpoint])=>endpoint.endsWith('/clinical-documents'))).toBe(false);
  await click(button(container,'Consent forms'));
  expect(container.textContent).toContain('No consent forms for this visit');
  await click(button(container,'Dental chart'));
  expect(container.textContent).toContain('No chart notes recorded');
});

test('checkout explains status and permission restrictions and builds a custom invoice',async()=>{
  const charges={charges:[],orders:[],approved:null,tax_exempt:false,providers:[]};
  const status={receipt:null,note_signed:false,tax_exempt:false,available_credit_minor:0,pending_orders:[],missed_charges:[],
    excluded_charges:[],duplicate_charges:[]};
  request.mockImplementation(async(endpoint,method)=>{
    if(endpoint==='appointments/a/checkout'&&method==='POST') throw new Error('Payment unavailable');
    if(endpoint.includes('/checkout?')) return status as never;
    if(endpoint.endsWith('/charges')) return charges as never;
    if(endpoint==='appointments/a') return appointment as never;
    return undefined as never;
  });
  const onChange=vi.fn();
  const view=render(<VisitScreen id="a" clinic={clinic} mode="checkout" user={staff()} revision={0} onChange={onChange} />);
  await settle(); expect(view.container.textContent).toContain('Read-only payment view'); view.unmount();
  const {container}=render(<VisitScreen id="a" clinic={clinic} mode="checkout" user={staff('billing.write','billing.override')} revision={0} onChange={onChange} />);
  await settle();
  await click(button(container,'Add custom line'));
  await input(get(container,'[aria-label="Description 1"]'),'Exam');
  await input(get(container,'[aria-label="Unit price 1"]'),'25');
  await input(get(container,'.invoice-fields input[maxlength="160"]:not([aria-label])'),'Unlisted service');
  await submit(button(container,'Record payment').closest('section')!);
  await click(button(container,'Record payment anyway'));
  expect(request).toHaveBeenCalledWith('appointments/a/checkout','POST',expect.objectContaining({
    version:3,expected_total_minor:2500,acknowledge_unsigned:true,lines:[expect.objectContaining({description:'Exam',quantity:1,unit_price_minor:2500})],
  }));
  expect(container.textContent).toContain('Payment unavailable');
  expect(onChange).not.toHaveBeenCalled();
});

test('SOAP requires review of AI output and accepts clinician-edited text',async()=>{
  const generated={...soap,subjective:'Generated history'};
  const ai={id:'draft',status:'pending_review',provider:'openai',model:'test',generated};
  let saved=soap;
  request.mockImplementation(async(endpoint,method,body)=>{
    if(endpoint===path+'/template') return soap as never;
    if(endpoint===path+'/ai-drafts') return (method==='POST'?ai:{configured:true,enabled:true,provider:'openai',model:'test',drafts:[]}) as never;
    if(endpoint===path+'/ai-drafts/draft/accept'){
      saved={...soap,subjective:(body as {subjective:string}).subjective};
      return {...ai,status:'accepted'} as never;
    }
    return {note:{...saved,version:saved===soap?1:2}} as never;
  });
  const onSave=vi.fn();
  const {container}=render(<SoapNote appointment={appointment} clinic={clinic} user={staff('clinical.write','clinical.sign')}
    actionRevision={0} onSave={onSave} onActionReady={vi.fn()} />);
  await settle(); expect(button(container,'Generate AI SOAP draft').disabled).toBe(true);
  await input(get(container,'.ai-scribe-panel textarea'),'  Owner reports cough  ');
  await click(button(container,'Generate AI SOAP draft'));
  expect(request).toHaveBeenCalledWith(path+'/ai-drafts','POST',{transcript:'Owner reports cough'});
  expect(button(container,'Sign note').disabled).toBe(true);
  await input(get(container,'.ai-draft-card textarea'),'Reviewed history');
  await click(button(container,'Accept & append to SOAP'));
  expect(request).toHaveBeenCalledWith(path+'/ai-drafts/draft/accept','POST',expect.objectContaining({
    subjective:'Reviewed history',mode:'append',expected_note_version:1,
  }));
  expect(get(container,'.soap-grid textarea')).toHaveProperty('value','Reviewed history');
  expect(onSave).toHaveBeenCalledOnce();
});

test('posted invoice validates a payment and refreshes the balance and print receipt',async()=>{
  const receipt={invoice_id:'inv',invoice_number:'10',recorded_at:time,currency:'USD',total_minor:2500,balance_due_minor:2500,
    paid_minor:0,refunded_minor:0,credit_minor:0,payments:[],refunds:[],credit_notes:[],
    lines:[{position:1,description:'Exam',quantity:1,unit_price_minor:2500,total_minor:2500,discount_minor:0,tax_minor:0,fee_minor:0}]};
  let paid=false;
  request.mockImplementation(async(endpoint,method)=>{
    if(endpoint==='appointments/a') return appointment as never;
    if(endpoint==='invoices/inv/payments'&&method==='POST'){paid=true;return undefined as never;}
    if(endpoint.includes('/checkout?')) return {receipt:paid?{...receipt,balance_due_minor:0,paid_minor:2500,
      payments:[{id:'cash',method:'cash',amount_minor:2500,payer_name:'Owner'}]}:receipt,available_credit_minor:0} as never;
    if(endpoint.endsWith('/charges')) return {charges:[],orders:[],approved:null,tax_exempt:false,providers:[]} as never;
    return undefined as never;
  });
  const {container}=render(<VisitScreen id="a" clinic={clinic} mode="checkout" user={staff('billing.write')} revision={0} onChange={vi.fn()} />);
  await settle();
  expect(container.textContent).toContain('Invoice #10');
  expect(button(container,'Print 80mm receipt')).toBeTruthy();
  await click(button(container,'Record additional payment'));
  const dialog=get(container,'dialog');
  await submit(dialog);
  expect(dialog.textContent).toContain('Enter a positive amount');
  get<HTMLInputElement>(dialog,'[name=amount]').value='25';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('invoices/inv/payments','POST',{payments:[expect.objectContaining({amount_minor:2500})]});
  expect(container.textContent).toContain('Payment recorded.');
  expect(container.textContent).toContain('Payment · Cash');
});
