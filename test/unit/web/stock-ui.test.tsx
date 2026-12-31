// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { InventoryScreen, StockReportScreen } from '../../../web/inventory.js';
import { clinic, day } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original=>({...await original(),api:vi.fn()}));
vi.mock(import('../../../web/purchasing.js'), async original=>({...await original(),PurchasingPanel: ({ refreshStock,onShowOrder }: { refreshStock:()=>Promise<void>;onShowOrder:(id:string)=>void })=>
  <><button onClick={()=>void refreshStock()}>Refresh fixture stock</button><button onClick={()=>onShowOrder('o')}>Show fixture order</button></>,
}));
const request=vi.mocked(api);
beforeEach(()=>{ request.mockReset(); });
const location={id:'main',currency:'USD',today:day};
const locations=[{id:'main',name:'Main'},{id:'west',name:'West'}];
const product={id:'p',code:'SKU',description:'Supply',active:true,unit:'each',purchase_unit:'box',units_per_purchase:5};
const lots=[{id:'l',item_id:'p',lot_number:'Expired lot',expires_on:'2025-12-30',on_hand:2},
  {id:'n',item_id:'p',lot_number:'Soon lot',expires_on:'2026-01-15',on_hand:2},
  {id:'f',item_id:'p',lot_number:'Future lot',expires_on:null,on_hand:4}];
async function choose(field:HTMLSelectElement,value:string) { field.value=value; await fireEvent(field,new Event('change',{bubbles:true})); }

test('inventory filters expiring stock, records all movement types and switches location and workspace',async()=>{
  const stock={location,locations,lots,products:[product,{...product,id:'empty',description:'Out of stock',active:false}],movements:[
    {id:'m',kind:'count',quantity:2,counted_quantity:3,reason:'Inventory',item_id:'p',lot_number:'Expired lot'},
  ]};
  request.mockImplementation(async path=>{
    if(path.startsWith('inventory?')) throw new Error('Location unavailable');
    return stock as never;
  });
  const {container}=render(<InventoryScreen showReport />);
  expect(container.textContent).toContain('Loading stock');
  await settle(); expect(container.textContent).toContain('Out of stock');
  await click(get(container,'input[type=checkbox]'));
  expect(container.textContent).not.toContain('Future lot');
  expect(container.textContent).toContain('Expiring soon');
  await choose(get(container,'[name=item_id]'),'p'); expect(container.textContent).toContain('1 box = 5 each');
  for(const kind of ['receive','count','adjust','transfer']) {
    await choose(get(container,'form select'),kind);
    get<HTMLInputElement>(container,'[name=quantity]').value=kind==='adjust'?'-1':'2';
    if(kind==='receive') get<HTMLInputElement>(container,'[name=expires_on]').value=day;
    else get<HTMLSelectElement>(container,'[name=lot_id]').value='l';
    await submit(container);
    expect(request).toHaveBeenCalledWith('inventory/movements','POST',expect.objectContaining({kind,location_id:'main',quantity:kind==='adjust'?-1:2}));
  }
  expect(container.textContent).toContain('Stock movement recorded');
  await click(button(container,'Vendors'));
  await click(button(container,'Refresh fixture stock'));
  await click(button(container,'Show fixture order'));
  expect(button(container,'Purchase orders').getAttribute('aria-pressed')).toBe('true');
  await choose(get(container,'select'),'west');
  expect(container.textContent).toContain('Location unavailable');
});

test('stock report totals values and shrinkage, filters locations and date ranges and handles errors',async()=>{
  request.mockResolvedValueOnce({location,locations,rows:[{item_id:'p',code:'SKU',description:'Supply',unit:'each',opening:2,closing:1,
    net_used:1,turnover:null,value_minor:1200,shrinkage:1,shrinkage_minor:200}],expiring:lots.map(l=>({...l,code:'SKU'}))})
    .mockResolvedValueOnce({location,locations,rows:[],expiring:[]}).mockRejectedValueOnce(new Error('Report unavailable'));
  const {container}=render(<StockReportScreen clinic={clinic} showStock />);
  await settle(); expect(container.textContent).toContain('Closing value $12.00');
  await choose(get(container,'select'),'west');
  expect(request.mock.lastCall?.[0]).toContain('location_id=west');
  expect(container.textContent).toContain('No stock movements');
  get<HTMLInputElement>(container,'[name=from]').value='2025-12-01';
  await submit(container);
  expect(request.mock.lastCall?.[0]).toContain('from=2025-12-01');
  expect(container.textContent).toContain('Report unavailable');
});

test('stock movement failures leave the form ready to retry',async()=>{
  request.mockResolvedValueOnce({location,locations,lots:[],products:[product],movements:[]})
    .mockRejectedValueOnce(new Error('Movement rejected'));
  const {container}=render(<InventoryScreen showReport={false} />);
  await settle();
  expect(container.querySelector('a[href="#reports/inventory"]')).toBeNull();
  await submit(container);
  expect(container.textContent).toContain('Movement rejected');
  expect(button(container,'Save movement').disabled).toBe(false);
});
