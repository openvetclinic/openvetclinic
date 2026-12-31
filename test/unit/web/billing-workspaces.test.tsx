// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import type { Charge, ChargeReconciliation, ClinicalOrder } from '../../../shared/billing.js';
import { api, type Appointment } from '../../../web/api.js';
import { CatalogScreen, ChargeEditor, estimateDraftState, EstimateScreen, MissedChargeCheck, ReconciliationScreen } from '../../../web/billing.js';
import { estimateDraftKey, writeDraft } from '../../../web/drafts.js';
import { clinic, day, staff } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{request.mockReset();});
const item={id:'e',code:'EX',description:'Exam',unit:'visit',kind:'service',category:'Consults',tax_category:'medical_exempt',active:true,
  fees:[{id:'fee',level:'standard',effective_on:day,unit_price_minor:2500,minimum_minor:0,dispensing_minor:0,discount_bps:0,tax_bps:0}],components:[]};

test('catalog filters items by status and opens pricing without granting editing',async()=>{
  request.mockResolvedValueOnce([item,{...item,id:'old',code:'OLD',description:'Older exam',active:false}]);
  const {container}=render(<CatalogScreen clinic={clinic} user={staff('catalog.read')} />);
  await settle(); expect(container.textContent).not.toContain('Older exam');
  const status=get<HTMLSelectElement>(container,'.catalog-toolbar label:last-child select');
  status.value='retired';
  await fireEvent(status,new Event('change',{bubbles:true}));
  expect(container.textContent).toContain('Older exam');
  expect(button(container,'View OLD')).toBeTruthy();
  await click(button(container,'View OLD'));
  expect(get(container,'dialog').textContent).toContain('Older exam');
  expect(container.textContent).not.toContain('New item');
});

test('estimate adds catalog lines and submits a draft after a failed save',async()=>{
  const path='appointments/a/estimates';
  const price={code:'EX',description:'Exam',level:'standard',unit_price_minor:2500,effective_on:day,tax_category:'medical_exempt'};
  const saved={version:1,status:'draft',expires_on:day,lines:[{item_id:'e',low_quantity:1,high_quantity:1,price}],currency:'USD'};
  let failed=false;
  request.mockImplementation(async(endpoint,method)=>{
    if(endpoint==='catalog') return [item] as never;
    if(endpoint==='appointments/a') return {id:'a',patient:'Milo',status:'checked_in'} as never;
    if(endpoint===path&&method==='POST'){
      if(!failed){failed=true;throw new Error('Estimate unavailable');}
      return saved as never;
    }
    return [] as never;
  });
  const {container}=render(<EstimateScreen id="a" clinic={clinic} user={staff('estimate.write')} />);
  await settle(); await click(button(container,'Build estimate'));
  const select=get<HTMLSelectElement>(container,'[aria-label="Catalog item 1"]');
  select.value='e'; await fireEvent(select,new Event('change',{bubbles:true}));
  await click(button(container,'Add item'));
  await click([...container.querySelectorAll('button')].filter(node=>node.textContent==='Remove')[1]);
  await submit(container); expect(container.textContent).toContain('Estimate unavailable');
  await submit(container);
  expect(request).toHaveBeenCalledWith(path,'POST',expect.objectContaining({version:0,expires_on:day,
    lines:[expect.objectContaining({item_id:'e',low_quantity:1,high_quantity:1})]}));
  expect(container.textContent).toContain('Version 1 · draft');
  expect(estimateDraftState(1,2,undefined,true)).toBe('outdated');
});

test('a saved estimate shares its exact revision and records an authorized decision',async()=>{
  const path='appointments/a/estimates';
  const price={...item.fees[0],code:item.code,description:item.description,tax_category:item.tax_category};
  const draft={version:2,status:'draft',expires_on:day,
    lines:[{item_id:'e',optional:true,low_quantity:1,high_quantity:2,price}],currency:'USD'};
  const link='https://clinic.example.test/estimate/example';
  request.mockImplementation(async endpoint=>{
    if(endpoint==='appointments/a') return {id:'a',patient:'Milo',status:'checked_in'} as never;
    if(endpoint===path) return [draft,{...draft,version:1,signer:'Owner',decided_at:day+'T10:00:00Z',status:'declined',decision_source:'remote'}] as never;
    if(endpoint===path+'/share') return {url:link,expires_at:day+'T15:00:00Z'} as never;
    if(endpoint===path+'/decision') return {...draft,status:'approved',selected_optional:['e']} as never;
    return [] as never;
  });
  const writeText=vi.fn().mockRejectedValueOnce(new Error('Clipboard unavailable')).mockResolvedValue(undefined);
  vi.stubGlobal('navigator',Object.create(navigator,{clipboard:{value:{writeText}}}));
  const {container}=render(<EstimateScreen id="a" clinic={clinic} user={staff('estimate.write','estimate.decide')} />);
  await settle();
  const revision=get<HTMLSelectElement>(container,'select');
  revision.value='1'; await fireEvent(revision,new Event('change',{bubbles:true}));
  expect(container.textContent).toContain('Decided remotely');
  expect(container.querySelector('form')).toBeNull();
  revision.value='2'; await fireEvent(revision,new Event('change',{bubbles:true}));
  await click(button(container,'Record approval'));
  expect(request).not.toHaveBeenCalledWith(path+'/decision','POST',expect.anything());
  await click(button(container,'Share remote approval link'));
  expect(request).toHaveBeenCalledWith(path+'/share','POST',{version:2});
  await click(button(container,'Copy link'));
  expect(container.textContent).toContain('Select and copy the link manually.');
  await click(button(container,'Copy link'));
  expect(writeText).toHaveBeenCalledWith(link);
  get<HTMLInputElement>(container,'[name=signer]').value='Owner';
  get<HTMLInputElement>(container,'[name=signature]').value='Owner';
  get<HTMLInputElement>(container,'[name=authorized]').checked=true;
  get<HTMLInputElement>(container,'[name=optional]').checked=true;
  await click(button(container,'Record approval'));
  expect(request).toHaveBeenCalledWith(path+'/decision','POST',{
    version:2,status:'approved',signer:'Owner',signature:'Owner',authorized:true,selected_optional:['e'],
  });
  expect(container.textContent).toContain('Version 2 · approved');
});

test('catalog pricing prevents duplicate dates and schedules a future adjusted fee',async()=>{
  const nextDay='2026-01-02';
  let current=item;
  request.mockImplementation(async(path,method,body)=>{
    if(path==='catalog/e/fees'&&method==='POST') current={...item,fees:[...item.fees,{...item.fees[0],...(body as typeof item.fees[number]),id:'future'}]};
    return [current] as never;
  });
  const {container}=render(<CatalogScreen clinic={clinic} user={staff('catalog.manage')} />);
  await settle();
  await click(button(container,'Manage EX'));
  const dialog=get(container,'dialog');
  const form=get(dialog,'form');
  const date=get<HTMLInputElement>(form,'[name=effective_on]');
  const set=async(input:HTMLInputElement,value:string)=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);
    await fireEvent(input,new Event('input',{bubbles:true}));
  };
  expect(date.value).toBe(nextDay);
  await set(date,day);
  expect(button(form,'Save price change').disabled).toBe(true);
  await set(date,nextDay);
  await set(get(form,'[name=price]'),'30.50');
  await set(get(form,'[name=dispensing]'),'2.00');
  expect(form.textContent).toContain('$32.50');
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('catalog/e/fees','POST',expect.objectContaining({
    effective_on:nextDay,level:'standard',unit_price_minor:3050,dispensing_minor:200,
  }));
  expect(dialog.textContent).toContain('Price change saved.');
  expect(dialog.textContent).toContain('Scheduled');
});

test('bundle pricing itemizes components and uses markup when a product has no fixed fee',async()=>{
  const product={...item,id:'product',code:'P',description:'Bandage',kind:'product',fees:[],
    units_per_purchase:4,purchase_cost_minor:800,markup_bps:2500};
  const bundle={...item,id:'bundle',code:'B',description:'Dressing kit',kind:'bundle',fees:[],
    components:[{item_id:'e',quantity:1},{item_id:'product',quantity:2}]};
  request.mockResolvedValue([item,product,bundle]);
  const {container}=render(<CatalogScreen clinic={clinic} user={staff('catalog.read','catalog.manage')} />);
  await settle();
  await click(button(container,'Manage P'));
  let dialog=get(container,'dialog');
  expect(dialog.textContent).toContain('From markup');
  expect(dialog.textContent).toContain('$2.50');
  expect(dialog.textContent).toContain('No fixed prices');
  await click(button(dialog,'Close dialog'));
  await click(button(container,'Manage B'));
  dialog=get(container,'dialog');
  expect(dialog.textContent).toContain('2 × Bandage');
  expect(dialog.textContent).toContain('$30.00');
  await click(button(dialog,'Item details'));
  await click(button(dialog,'Remove component 2'));
  expect(dialog.textContent).toContain('$25.00');
  await click(button(dialog,'Remove component 1'));
  expect(dialog.textContent).toContain('Add components to see the Standard bundle total.');
});

test('reconciliation computes expected cash and saves counted amounts',async()=>{
  const totals={cash:1200,deposits:500,refunds:200,deposits_by_method:{cash:500},refunds_by_method:{cash:200}};
  request.mockResolvedValueOnce(totals).mockRejectedValueOnce(new Error('Reconciliation unavailable')).mockResolvedValueOnce({expected:totals});
  const {container}=render(<ReconciliationScreen clinic={clinic} />);
  expect(button(container,'Record reconciliation').disabled).toBe(true);
  await settle(); expect(container.textContent).toContain('$15.00');
  get<HTMLInputElement>(container,'[name=cash]').value='15.50';
  get<HTMLInputElement>(container,'[name=deposit]').value='10';
  await submit(container); expect(container.textContent).toContain('Reconciliation unavailable');
  await submit(container);
  expect(request).toHaveBeenCalledWith('billing/reconciliation','POST',{business_date:day,cash_count_minor:1550,deposit_minor:1000});
  expect(container.textContent).toContain('Reconciliation recorded');
});

test('catalog creates a service and retires it from the active list',async()=>{
  let stored:typeof item|undefined;
  request.mockImplementation(async(path,method)=>{
    if(path==='catalog'&&method==='POST'){stored=item;return item as never;}
    if(path==='catalog/e'&&method==='PUT'){stored={...item,active:false};return stored as never;}
    return (stored?[stored]:[]) as never;
  });
  const {container}=render(<CatalogScreen clinic={clinic} user={staff('catalog.manage')} />);
  await settle(); expect(container.textContent).toContain('No catalog items yet.');
  await click(button(container,'New item'));
  const dialog=get(container,'dialog');
  get<HTMLInputElement>(dialog,'[name=code]').value='EX';
  get<HTMLInputElement>(dialog,'[name=description]').value='Exam';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('catalog','POST',expect.objectContaining({code:'EX',description:'Exam',kind:'service'}));
  await click(button(container,'Manage EX'));
  await click(button(container,'Item details'));
  await click(button(container,'Retire item'));
  expect(request).toHaveBeenCalledWith('catalog/e','PUT',expect.objectContaining({active:false}));
  expect(container.textContent).toContain('No items match these filters.');
});

test('a tracked product uses a fixed fee when entered and previews markup on its purchase unit',async()=>{
  let created=false;
  request.mockImplementation(async (_path,method)=>{
    if(method==='POST') created=true;
    return (created?[item]:[]) as never;
  });
  const {container}=render(<CatalogScreen clinic={clinic} user={staff('catalog.manage')} />);
  await settle();
  await click(button(container,'New item'));
  const dialog=get(container,'dialog');
  const kind=get<HTMLSelectElement>(dialog,'[name=kind]');
  kind.value='product';
  await fireEvent(kind,new Event('change',{bubbles:true}));
  const set=async(name:string,value:string)=>{
    const input=get<HTMLInputElement>(dialog,'[name='+name+']');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);
    await fireEvent(input,new Event('input',{bubbles:true}));
  };
  await set('units_per_purchase','4');
  await set('purchase_cost','8');
  await set('markup','25');
  expect(dialog.textContent).toContain('$2.50');
  await set('price','3.50');
  get<HTMLInputElement>(dialog,'[name=code]').value='BANDAGE';
  get<HTMLInputElement>(dialog,'[name=description]').value='Bandage';
  get<HTMLInputElement>(dialog,'[name=category]').value='Stock';
  get<HTMLInputElement>(dialog,'[name=purchase_unit]').value='box';
  await click(get(dialog,'[name=track_stock]'));
  const help=button(dialog,'About dispense units');
  help.focus();
  await fireEvent(help,new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  expect(document.activeElement).not.toBe(help);
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('catalog','POST',expect.objectContaining({
    kind:'product',track_stock:true,purchase_unit:'box',purchase_cost_minor:800,units_per_purchase:4,markup_bps:2500,
    initial_fee:expect.objectContaining({level:'standard',effective_on:day,unit_price_minor:350}),
  }));
});

test('bundle creation keeps components distinct, recalculates quantities and retries failed saves',async()=>{
  const product={...item,id:'p',code:'P',description:'Supplies'};
  request.mockImplementation(async()=>[item,product] as never);
  const {container}=render(<CatalogScreen clinic={clinic} user={staff('catalog.manage')} />);
  await settle();
  await click(button(container,'New item'));
  const dialog=get(container,'dialog');
  const change=async(select:HTMLSelectElement,value:string)=>{
    select.value=value;
    await fireEvent(select,new Event('change',{bubbles:true}));
  };
  await change(get(dialog,'[name=kind]'),'bundle');
  expect(dialog.textContent).toContain('Add components to see the Standard bundle total.');
  await click(button(dialog,'Add component'));
  expect(dialog.textContent).toContain('Every component needs a quantity and an active Standard price.');
  await change(get(dialog,'.catalog-component select'),'e');
  await click(button(dialog,'Add component'));
  const [first,second]=dialog.querySelectorAll<HTMLSelectElement>('.catalog-component select');
  expect(second.querySelector('option[value=e]')).toBeNull();
  await change(second,'p');
  const quantity=get<HTMLInputElement>(first.closest('.catalog-component')!,'input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(quantity,'2');
  await fireEvent(quantity,new Event('input',{bubbles:true}));
  expect(dialog.textContent).toContain('$75.00');
  await click(button(dialog,'Remove component 2'));
  expect(dialog.textContent).toContain('$50.00');
  get<HTMLInputElement>(dialog,'[name=code]').value='KIT';
  get<HTMLInputElement>(dialog,'[name=description]').value='Exam kit';
  get<HTMLInputElement>(dialog,'[name=category]').value='Consults';
  request.mockRejectedValueOnce(new Error('Catalog changed'));
  await submit(dialog);
  expect(dialog.textContent).toContain('Catalog changed');
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('catalog','POST',expect.objectContaining({components:[{item_id:'e',quantity:2}]}));
  expect(container.querySelector('dialog')).toBeNull();
});

const appointment={id:'a',patient_id:'p',patient:'Milo',provider_id:'vet',provider:'Vet',status:'checked_in',has_visit:true} as Appointment;
const charge={id:'charge',item_id:'e',quantity:1,provider_id:'vet',estimate_version:1,price:{
  ...item.fees[0],code:item.code,description:item.description,tax_category:item.tax_category,
}} as Charge;
const order:ClinicalOrder={id:'order',tenant_id:'tenant',location_id:'location',appointment_id:'a',patient_id:'p',
  description:'Check weight',order_type:'procedure',quantity:1,price_snapshot:null,estimate_version:null,
  estimate_line_item_id:null,estimate_bundle_id:null,status:'ordered',provider_id:null,provider_name:null,
  catalog_item_id:null,catalog_code:null,catalog_description:null,notes:'',cancelled_reason:null,created_by:'u',
  created_at:day+'T10:00:00Z',started_at:null,completed_at:null,completed_by:null,cancelled_at:null,cancelled_by:null,
  charge_id:null,charge_status:null};

test('estimate history prevents saving an outdated draft and starts a revision from the latest version',async()=>{
  const user=staff('estimate.read','estimate.write');
  const latest={version:2,status:'draft',currency:'USD',expires_on:day,tax_exempt:false,selected_optional:null,
    lines:[{item_id:'e',low_quantity:1,high_quantity:2,optional:false,price:{...charge.price,level:'standard'}}]};
  const older={...latest,version:1,status:'approved',superseded_by_transfer:true,selected_optional:[],
    lines:[{...latest.lines[0],optional:true}]};
  writeDraft(estimateDraftKey(user.id,appointment.id),{version:1,lines:[],level:'standard',expiry:day});
  request.mockImplementation(async path=>({
    'appointments/a':appointment,'appointments/a/estimates':[latest,older],catalog:[item],
  }[path] as never));
  const {container}=render(<EstimateScreen id="a" initialVersion={1} clinic={clinic} user={user} />);
  await settle();
  expect(container.textContent).toContain('Exam (not approved)');
  expect(container.textContent).toContain('The owner or primary pet changed');
  const revision=get<HTMLSelectElement>(container,'select');
  revision.value='2';
  await fireEvent(revision,new Event('change',{bubbles:true}));
  expect(container.textContent).toContain('Version 2 · draft');
  await click(button(container,'Discard outdated draft'));
  await click(button(container,'Create revision'));
  expect(get<HTMLSelectElement>(container,'select[aria-label="Catalog item 1"]').value).toBe('e');
  await click(button(container,'Add item'));
  expect(get(container,'select[aria-label="Catalog item 2"]')).toBeTruthy();
  await click([...container.querySelectorAll('button')].filter(node=>node.textContent==='Remove')[1]);
  expect(container.querySelector('select[aria-label="Catalog item 2"]')).toBeNull();
  await click(button(container,'Cancel'));
  expect(container.textContent).toContain('Version 2 · draft');
});

test('approved estimate lines can become orders or recorded charges, but not both',async()=>{
  const approved={version:2,status:'approved' as const,lines:[{item_id:'e',low_quantity:2,high_quantity:3,optional:false,
    price:charge.price}],selected_optional:null,currency:'USD'} as import('../../../shared/billing.js').Estimate;
  request.mockResolvedValue(undefined);
  const onChange=vi.fn();
  const props={appointment,clinic,user:staff('charges.write'),charges:[],approved,tax_exempt:false,providers:[],onChange};
  const {container,rerender}=render(<ChargeEditor {...props} orders={[]} />);
  await click(button(container,'Create clinical orders'));
  expect(container.textContent).toContain('Select at least one approved estimate line.');
  await click(get(container,'[name=include_e]'));
  await click(button(container,'Create clinical orders'));
  expect(request).toHaveBeenCalledWith('appointments/a/orders/from-estimate','POST',{
    version:2,lines:[{item_id:'e',quantity:2,order_type:undefined,provider_id:null}],
  });
  await click(button(container,'Record selected items'));
  expect(request).toHaveBeenCalledWith('appointments/a/charges/convert','POST',{version:2,lines:[{item_id:'e',quantity:2}]});
  rerender(<ChargeEditor {...props} orders={[{...order,estimate_version:2,estimate_line_item_id:'e'}]} />);
  await click(button(container,'Record selected items'));
  expect(container.textContent).toContain('Use clinical orders to complete any estimate line that already has orders.');
  expect(onChange).toHaveBeenCalledTimes(2);
});

test('charge editor records clinical orders, confirms duplicates and excludes incorrect charges',async()=>{
  request.mockImplementation(async path=>(path==='catalog'?[item]:undefined) as never);
  const onChange=vi.fn();
  const {container}=render(<ChargeEditor appointment={appointment} clinic={clinic} user={staff('charges.write','catalog.read','billing.override','estimate.read')}
    charges={[charge]} orders={[order]} approved={null} tax_exempt={false} providers={[]} onChange={onChange} />);
  await settle();
  expect(container.textContent).toContain('No longer current');
  const addOrder=button(container,'Add clinical order').closest('form')!;
  get<HTMLInputElement>(addOrder,'[name=description]').value='  New treatment  ';
  await submit(addOrder.parentElement!);
  expect(request).toHaveBeenCalledWith('appointments/a/orders','POST',expect.objectContaining({description:'New treatment',quantity:1}));
  await click(button(container,'Start'));
  expect(request).toHaveBeenCalledWith('appointments/a/orders/order/status','POST',{status:'in_progress'});
  await click(button(container,'Cancel'));
  const cancel=get(container,'dialog');
  get<HTMLInputElement>(cancel,'[name=reason]').value='Not needed';
  await submit(cancel);
  expect(request).toHaveBeenCalledWith('appointments/a/orders/order/status','POST',{status:'cancelled',reason:'Not needed'});
  const completed=button(container,'Add completed charge').closest('form')!;
  get<HTMLSelectElement>(completed,'[name=item]').value='e';
  await click(get(completed,'input[type=checkbox]'));
  get<HTMLInputElement>(completed,'[name=price]').value='12.50';
  get<HTMLInputElement>(completed,'[name=reason]').value='Discounted exam';
  await fireEvent(completed,new Event('submit',{bubbles:true,cancelable:true}));
  expect(request.mock.calls.some(([path])=>path==='appointments/a/charges')).toBe(false);
  await click(button(container,'Add another charge'));
  expect(request).toHaveBeenCalledWith('appointments/a/charges','POST',expect.objectContaining({
    item_id:'e',override:{unit_price_minor:1250,reason:'Discounted exam'},
  }));
  const exclude=button(container,'Exclude').closest('form')!;
  get<HTMLInputElement>(exclude,'[name=reason]').value='Recorded in error';
  await fireEvent(exclude,new Event('submit',{bubbles:true,cancelable:true}));
  expect(request).toHaveBeenCalledWith('appointments/a/charges/charge/exclude','POST',{reason:'Recorded in error'});
  expect(onChange).toHaveBeenCalledTimes(5);
});

test('completed orders preserve an inactive provider and can capture a mapped charge after a failed write',async()=>{
  request.mockImplementation(async path=>(path==='catalog'?[item]:undefined) as never);
  const onChange=vi.fn();
  const completed={...order,status:'completed' as const,provider_id:'former',provider_name:'Former vet',
    notes:'Weight recorded',catalog_code:'EX'};
  const {container}=render(<ChargeEditor appointment={appointment} clinic={clinic}
    user={staff('charges.write','catalog.read')} charges={[]} orders={[completed]} approved={null}
    tax_exempt={false} providers={[{id:'vet',name:'Vet'}]} onChange={onChange} />);
  await settle();
  const provider=get<HTMLSelectElement>(container,'select[aria-label="Provider for order Check weight"]');
  expect(provider.selectedOptions[0].textContent).toBe('Former vet');
  expect(container.textContent).toContain('No charge captured');
  request.mockRejectedValueOnce(new Error('Could not assign provider'));
  provider.value='vet';
  await fireEvent(provider,new Event('change',{bubbles:true}));
  expect(request).toHaveBeenCalledWith('appointments/a/orders/order','PATCH',{provider_id:'vet'});
  expect(container.textContent).toContain('Could not assign provider');
  expect(onChange).not.toHaveBeenCalled();
  const form=button(container,'Map & capture charge').closest('form')!;
  get<HTMLSelectElement>(form,'[name=catalog]').value='e';
  await fireEvent(form,new Event('submit',{bubbles:true,cancelable:true}));
  expect(request).toHaveBeenLastCalledWith('appointments/a/orders/order','PATCH',{catalog_item_id:'e'});
  expect(onChange).toHaveBeenCalledOnce();
});

test('missed-charge review maps uncaptured work and acknowledges remaining warnings',async()=>{
  const onAcknowledge=vi.fn(),onChange=vi.fn();
  request.mockResolvedValueOnce([item]).mockRejectedValueOnce(new Error('Capture failed')).mockResolvedValueOnce(undefined);
  const included={...charge,source_action:null,excluded_at:null,exclusion_reason:null};
  const reconciliation:ChargeReconciliation={pending_orders:[order],duplicate_charges:[included],excluded_charges:[{...included,exclusion_reason:'Entered twice'}],
    missed_charges:[{kind:'clinical_order',source_action:'completed',description:'Uncaptured exam',issue:'missing_mapping',
      order_id:'uncaptured',catalog_item_id:null,provider_id:null,estimate_version:null}]};
  const {container}=render(<MissedChargeCheck appointment={appointment} clinic={clinic} user={staff('charges.write','catalog.read')}
    reconciliation={reconciliation} onChange={onChange} onAcknowledge={onAcknowledge} />);
  await settle();
  expect(container.textContent).toContain('Possible duplicate charges');
  expect(container.textContent).toContain('Entered twice');
  const mapping=get<HTMLSelectElement>(container,'[name=item]');
  mapping.value='e';
  await submit(mapping.closest('.missed-charge-row')!);
  expect(container.textContent).toContain('Capture failed');
  await submit(mapping.closest('.missed-charge-row')!);
  expect(request).toHaveBeenCalledWith('appointments/a/orders/uncaptured','PATCH',{catalog_item_id:'e'});
  await click(get(container,'input[type=checkbox]'));
  expect(onAcknowledge).toHaveBeenCalledWith(true);
  expect(onChange).toHaveBeenCalledOnce();
});
