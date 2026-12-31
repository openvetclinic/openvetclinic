// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, ApiError } from '../../../web/api.js';
import { ControlledDrugsScreen } from '../../../web/controlled-drugs.js';
import { PrescriptionEditor, Prescriptions } from '../../../web/prescriptions.js';
import { clinic, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{ request.mockReset(); });

test('prescription calculator and writer distinguish errors, reference ranges and safety overrides',async()=>{
  const warning={code:'w',title:'Confirm dose',tier:'interruptive_warning',what:'Dose',why:'Safety',action:'Check'};
  request.mockRejectedValueOnce(new Error('Calculation unavailable'))
    .mockResolvedValueOnce({dose_mg:'2',species:'cat',range:{min:'0.5',max:'1',source:'Clinic'},alerts:[]})
    .mockResolvedValueOnce({dose_mg:'2',species:'cat',range:{min:'1',max:'1',source:'Clinic'},alerts:[]})
    .mockResolvedValueOnce({alerts:[warning]}).mockRejectedValueOnce(new Error('Could not issue'))
    .mockResolvedValueOnce({});
  const saved=vi.fn(), close=vi.fn(), props={id:'p',patient:'Milo',species:'cat',path:'patients/p/prescriptions',saved,close,latestWeight:'4'};
  const view=render(<PrescriptionEditor {...props} writer={false} />);
  await submit(view.container); expect(view.container.textContent).toContain('Calculation unavailable');
  await submit(view.container); expect(view.container.textContent).toContain('Calculated dose');
  view.rerender(<PrescriptionEditor key="write" {...props} writer />);
  const fields=view.container.querySelectorAll<HTMLInputElement>('input');
  async function set(field:HTMLInputElement|HTMLTextAreaElement,value:string) {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')!.set!.call(field,value);
    await fireEvent(field,new Event('input',{bubbles:true}));
  }
  await set(fields[0],'Test medicine'); await set(fields[1],'Ingredient'); await set(fields[3],'1');
  const [, , weight, rate, strength, dose, , , quantity]=fields;
  await set(weight,'4'); await set(rate,'1');
  for(const select of view.container.querySelectorAll<HTMLSelectElement>('select')) {
    select.value=select.options[1].value;
    await fireEvent(select,new Event('change',{bubbles:true}));
  }
  await set(dose,'2');
  for(const field of [weight,rate,strength,dose,quantity]) {
    await fireEvent(field,new FocusEvent('focusout',{bubbles:true}));
  }
  const calc=[...view.container.querySelectorAll('button')].find(node=>node.type==='button'&&node.textContent==='Calculate dose')!;
  await click(calc);
  await click(button(view.container,'Use calculated dose'));
  await submit(view.container); expect(view.container.textContent).toContain('Confirm dose');
  expect(button(view.container,'Issue prescription').disabled).toBe(true);
  await set(get(view.container,'textarea'),'Verified by clinician');
  await submit(view.container); expect(view.container.textContent).toContain('Could not issue');
  await submit(view.container);
  expect(request).toHaveBeenLastCalledWith(props.path,'POST',expect.objectContaining({drug:'Test medicine',dose:'2',override_reason:'Verified by clinician'}));
  expect(saved).toHaveBeenCalledOnce();
  await click(button(view.container,'Close')); expect(close).toHaveBeenCalledOnce();
});

test('prescriptions lists labels, gates writing and shows unavailable records',async()=>{
  const row={id:'rx',drug:'Medication',ingredients:'Ingredient',strength:'5',strength_unit:'mg',dose:'1',dose_unit:'mg',
    duration_days:1,quantity:'5',quantity_unit:'tabs',refills:1,created_at:time,prescriber_name:'Vet'};
  request.mockResolvedValueOnce([]).mockResolvedValueOnce([row,{...row,id:'more',duration_days:2,refills:2}])
    .mockRejectedValueOnce(new Error('Unavailable'));
  const props={patient:'Milo',species:'cat',clinic,user:staff('clinical.sign'),onChange:vi.fn()};
  const view=render(<Prescriptions id="empty" {...props} />);
  await settle(); expect(view.container.textContent).toContain('No prescriptions issued');
  view.rerender(<Prescriptions id="p" {...props} />); await settle();
  expect(get(view.container,'a').getAttribute('href')).toContain('/rx/label.pdf');
  await click(button(view.container,'Write prescription'));
  await click(button(view.container,'Close dialog'));
  await click(button(view.container,'Dose calculator'));
  await click(button(view.container,'Close'));
  view.rerender(<Prescriptions id="error" {...props} user={staff()} />); await settle();
  expect(view.container.textContent).toContain('Unavailable');
  expect(view.container.textContent).not.toContain('Write prescription');
});

test('visit prescriptions apply a suggested fix, attach a billing item and surface server safety alerts',async()=>{
  const fix={label:'Use suggested rate',patch:{rate_mg_kg:'0.5',dose:'2',dose_unit:'mg'}};
  const warning={code:'w',title:'Dose review',tier:'interruptive_warning',what:'Dose',why:'Safety',action:'Check',fix};
  const blocked={...warning,tier:'hard_stop',title:'Do not prescribe'};
  request.mockResolvedValueOnce({dose_mg:'2.12345678',alerts:[warning]})
    .mockRejectedValueOnce(new Error('Audit failed')).mockResolvedValueOnce({alerts:[]})
    .mockRejectedValueOnce(new ApiError('Blocked',409,{alerts:[blocked]}));
  const saved=vi.fn();
  const {container}=render(<PrescriptionEditor id="p" path="patients/p/prescriptions" patient="Milo" species="cat" latestWeight="4"
    writer saved={saved} close={vi.fn()} visit={{appointmentId:'a',billingFields:<><input name="catalog_item_id" defaultValue="med" /><input name="charge_quantity" defaultValue="3" /></>}} />);
  const fields=container.querySelectorAll<HTMLInputElement>('input');
  for(const [index,value] of [[0,'Medication'],[1,'Ingredient'],[3,'1']] as const) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(fields[index],value);
    await fireEvent(fields[index],new Event('input',{bubbles:true}));
  }
  await click(button(container,'Calculate dose'));
  expect(container.textContent).toContain('Enter a clinically appropriate dose manually');
  await click(button(container,'Use suggested rate'));
  expect(container.textContent).toContain('Dose changed; the fix could not be logged');
  expect(request).toHaveBeenCalledWith('clinical-alerts/events','POST',expect.objectContaining({source:'visit_action',appointment_id:'a',outcome:'fixed'}));
  await submit(container);
  expect(request).toHaveBeenCalledWith('appointments/a/clinical-actions','POST',expect.objectContaining({catalog_item_id:'med',quantity:3,
    prescription:expect.objectContaining({dose:'2',dose_unit:'mg'})}));
  expect(container.textContent).toContain('Do not prescribe');
  expect(button(container,'Record prescription').disabled).toBe(true);
  expect(saved).not.toHaveBeenCalled();
});

test('calculator can apply a dose adjustment without recording a clinical audit event',async()=>{
  const fix={label:'Use suggested rate',patch:{rate_mg_kg:'0.5',dose:'2',dose_unit:'mg'}};
  request.mockResolvedValueOnce({dose_mg:'4',alerts:[{code:'w',title:'Dose review',tier:'interruptive_warning',fix}]})
    .mockResolvedValueOnce({dose_mg:'2',alerts:[]});
  const {container}=render(<PrescriptionEditor id="p" path="patients/p/prescriptions" patient="Milo" species="cat" latestWeight="4"
    writer={false} logFixes={false} saved={vi.fn()} close={vi.fn()} />);
  await submit(container); await click(button(container,'Use suggested rate'));
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith('patients/p/prescriptions/calculate','POST',expect.objectContaining({rate_mg_kg:'0.5'}));
  expect(container.textContent).toContain('Calculated dose: 2 mg');
});

test('controlled drug records require a second staff member and update their ledger after attestations',async()=>{
  const bottle={id:'b',bottle_code:'B1',drug:'Medication',strength:'1',strength_unit:'mg',unit:'mL',schedule:'II',balance:'5',lot:'LOT',discrepancy:true};
  const entry={id:'e',kind:'count',amount:'3',actor_id:'other',actor_name:'Tech',created_at:time,reference:'Check',patient_name:'Milo',client_name:'Owner'};
  let registered=false, pending=false, dispense=false, entries:unknown[]=[];
  request.mockImplementation(async(path,method)=>{
    if(path==='controlled-drugs' && !method) return (registered?[{...bottle,pending},{...bottle,id:'other',discrepancy:false}]:[]) as never;
    if(path==='controlled-drugs' && method==='POST') {registered=true; return {id:'b'} as never;}
    if(!method && path.endsWith('/entries')) return entries as never;
    if(path.endsWith('/entries')) {pending=true; entries=[entry]; return {} as never;}
    if(path.endsWith('/witness')) { pending=false; entries=[{...entry,witnessed_at:time,witness_name:'Vet',discrepancy:true,balance_after:'3'}]; return {} as never; }
    if(path.endsWith('/cancel')) { pending=false; entries=[]; return {} as never; }
    if(path.endsWith('/prescriptions') && dispense) return [{id:'rx',patient:'Milo',client:'Owner',created_at:time}] as never;
    return [] as never;
  });
  const {container}=render(<ControlledDrugsScreen user={staff('clinical.sign','controlled.record','clinical.read','reports.export')} clinic={clinic} />);
  await settle(); expect(container.textContent).toContain('No bottles registered');
  const press=(label:string)=>click(button(container,label));
  await press('Register bottle'); await press('Close dialog');
  await press('Register bottle');
  request.mockRejectedValueOnce(new Error('Registration failed'));
  await submit(container); expect(container.textContent).toContain('Registration failed');
  await submit(container);
  expect(container.textContent).toContain('Physical count discrepancy');
  expect(container.textContent).toContain('No movements or counts recorded');
  await press('Record physical count'); await submit(container);
  expect(container.textContent).toContain('Pending entries do not change');
  expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/entries$/),'POST',expect.objectContaining({kind:'count'}));
  await press('Cancel entry'); await press('Back');
  await press('Cancel entry'); await press('Close dialog');
  await press('Witness entry');
  request.mockRejectedValueOnce(new Error('Witness required'));
  await press('Confirm witness'); expect(container.textContent).toContain('Witness required');
  await press('Confirm witness'); expect(container.textContent).toContain('Count discrepancy');
  expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/entries\/e\/witness$/),'POST',{});
  await press('Record dispense'); await settle();
  expect(button(container,'Send for witness').disabled).toBe(true);
  await press('Cancel');
  request.mockImplementationOnce(async()=>{throw new Error('Prescription lookup failed');});
  await press('Record dispense');
  expect(container.textContent).toContain('Prescription lookup failed');
  await press('Cancel');
  dispense=true;
  await press('Record dispense');
  get<HTMLSelectElement>(container,'[name=prescription_id]').value='rx';
  request.mockRejectedValueOnce(new Error('Dispense failed'));
  await submit(container); expect(container.textContent).toContain('Dispense failed');
  await submit(container);
  expect(request).toHaveBeenCalledWith('controlled-drugs/b/entries','POST',expect.objectContaining({kind:'dispense',prescription_id:'rx'}));
  await press('Cancel entry'); await press('Confirm cancellation');
  expect(request).toHaveBeenCalledWith('controlled-drugs/b/entries/e/cancel','POST',{});
  await press('Record waste'); expect(container.textContent).toContain('Waste reason / method');
  await press('Close dialog');
  const select=get<HTMLSelectElement>(container,'select');
  request.mockRejectedValueOnce(new Error('Ledger not available'));
  select.value='other'; await fireEvent(select,new Event('change',{bubbles:true}));
  expect(request).toHaveBeenLastCalledWith('controlled-drugs/other/entries');
  expect(container.textContent).toContain('Ledger not available');
  await press('Refresh'); expect(container.textContent).toContain('No movements or counts recorded');
});

test('controlled drug readers cannot edit and authors cannot witness their own entries',async()=>{
  const bottle={id:'b',bottle_code:'B1',drug:'Medication',strength:'1',strength_unit:'mg',unit:'mL',schedule:'II',balance:'5'};
  const entry={id:'e',kind:'waste',amount:'1',actor_id:'u',actor_name:'Vet',created_at:time};
  request.mockImplementation(async path=>(path==='controlled-drugs'?[bottle]:[entry]) as never);
  const view=render(<ControlledDrugsScreen user={staff('controlled.record')} clinic={clinic} />);
  await settle();
  expect(view.container.textContent).toContain('Needs a second staff member');
  expect(view.container.textContent).not.toContain('Witness entry');
  expect(view.container.textContent).not.toContain('Record dispense');
  expect(button(view.container,'Cancel entry')).toBeTruthy();
  view.rerender(<ControlledDrugsScreen user={staff()} clinic={clinic} />);
  expect(view.container.textContent).not.toContain('Cancel entry');
  expect(view.container.textContent).not.toContain('Register bottle');
  expect(view.container.textContent).not.toContain('Export bottle report');
  view.rerender(<ControlledDrugsScreen user={staff('clinical.sign')} clinic={clinic} />);
  expect(view.container.textContent).not.toContain('Register bottle');
  request.mockRejectedValueOnce(new Error('Unable to load bottles'));
  view.rerender(<ControlledDrugsScreen key="error" user={staff()} clinic={clinic} />);
  await settle(); expect(view.container.textContent).toContain('Unable to load bottles');
});
