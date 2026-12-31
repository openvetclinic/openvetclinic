// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { ReceivablesScreen } from '../../../web/ar.js';
import { PurchasingPanel } from '../../../web/purchasing.js';
import { clinic, day, staff } from './batch-fixtures.js';
import { button, click, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn()}));
const request=vi.mocked(api);
beforeEach(()=>{request.mockReset();});

test('purchasing adds a vendor to an empty list and edits it after a catalog load failure',async()=>{
  const vendor={id:'v',name:'Supplier',active:true};
  request.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Vendor save unavailable'))
    .mockResolvedValueOnce(vendor).mockRejectedValueOnce(new Error('Catalog unavailable'));
  const {container}=render(<PurchasingPanel tab="Vendors" location={{...clinic,id:'l'}} products={[]} focusOrder=""
    refreshStock={vi.fn()} onShowOrder={vi.fn()} />);
  await settle(); expect(container.textContent).toContain('No vendors yet');
  await click(button(container,'New vendor'));
  get<HTMLInputElement>(container,'[name=name]').value='Supplier';
  await submit(container); expect(container.textContent).toContain('Vendor save unavailable');
  await submit(container); expect(container.textContent).toContain('Vendor saved');
  expect(request).toHaveBeenCalledWith('inventory/vendors','POST',expect.objectContaining({name:'Supplier',active:true}));
  expect(container.textContent).toContain('Catalog unavailable');
  request.mockResolvedValueOnce({...vendor,name:'New supplier'});
  get<HTMLInputElement>(container,'[name=name]').value='New supplier';
  await submit(container); expect(request).toHaveBeenCalledWith('inventory/vendors/v','PATCH',expect.objectContaining({name:'New supplier'}));
});

test('receivables show an account, update the late-fee policy, and retry flagging it',async()=>{
  const policy={enabled:true,grace_days:15,fee_type:'flat',flat_fee_minor:'500',monthly_interest_bps:0};
  const client={id:'c',name:'Owner',buckets_minor:['1200','0','0','0','0'],total_due_minor:'1200',available_credit_minor:'0',
    late_fees_due_minor:'0',open_invoice_count:0,open_invoices:[]};
  let flagged=false;
  request.mockImplementation(async(path,method)=>{
    if(path==='ar/late-fee-policy') return policy as never;
    if(method==='PATCH') {flagged=true; return {} as never;}
    if(path.startsWith('ar/clients/')) return [] as never;
    return {currency:clinic.currency,as_of_date:day,total_due_minor:'1200',buckets_minor:client.buckets_minor,
      clients:path.includes('collections_only=true')?[]:[{...client,collections_flag:flagged}]} as never;
  });
  const {container}=render(<ReceivablesScreen clinic={clinic} user={staff('billing.read','billing.write')} />);
  await settle(); expect(container.textContent).toContain('Owner');
  await submit(container);
  expect(request).toHaveBeenCalledWith('ar/late-fee-policy','PUT',expect.objectContaining({fee_type:'flat',flat_fee_minor:500}));
  await click(button(container,'Account details for Owner')); expect(container.textContent).toContain('No open invoices');
  request.mockRejectedValueOnce(new Error('Could not flag account'));
  await click(button(container,'Flag for collections')); expect(container.textContent).toContain('Could not flag account');
  await click(button(container,'Flag for collections')); expect(container.textContent).toContain('Collections flag added');
  expect(request).toHaveBeenCalledWith('ar/clients/c/collections-flag','PATCH',{collections_flag:true});
  await click(get(container,'input[type=checkbox]:not([name])')); expect(container.textContent).toContain('No clients match');
});

test('purchasing receives separately tracked lots for a marked order',async()=>{
  const vendor={id:'v',name:'Supplier',active:true};
  const line={id:'line',code:'SUP',description:'Supplies',unit:'each',purchase_unit:'box',units_per_purchase:10,
    unit_cost_minor:500,received_quantity:0,ordered_quantity:2};
  const order={id:'po',order_number:'PO1',vendor_id:'v',vendor_name:'Supplier',lines:[line],status:'draft'};
  request.mockImplementation(async path=>{
    if(path==='inventory/vendors') return [vendor] as never;
    if(path.endsWith('/order')) return {...order,status:'ordered'} as never;
    if(path.endsWith('/receive')) return {...order,status:'received',lines:[{...line,received_quantity:2}]} as never;
    return [order] as never;
  });
  const refreshStock=vi.fn(async()=>{});
  const {container}=render(<PurchasingPanel tab="Purchase orders" location={{...clinic,id:'l'}} products={[]} focusOrder=""
    refreshStock={refreshStock} onShowOrder={vi.fn()} />);
  await settle();
  await click(button(container,'View PO1')); await click(button(container,'Mark ordered'));
  await click(button(container,'Receive stock'));
  await click(button(container,'Add receipt lot'));
  await click(button(container,'Remove lot 2'));
  get<HTMLInputElement>(container,'[name=lot0]').value='Lot A';
  get<HTMLInputElement>(container,'[name=quantity0]').value='2';
  await submit(container);
  expect(request).toHaveBeenCalledWith('inventory/purchase-orders/po/receive','POST',
    {lines:[{line_id:'line',lot_number:'Lot A',expires_on:null,quantity:2}]});
  expect(refreshStock).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('Receipt recorded');
});
