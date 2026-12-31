import { afterEach, expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { SearchController, searchTerms } from '../../../server/search.js';
import { mockPool, recordId, staff } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const controller = new SearchController();
const owner = { id: recordId, name: 'Hayes' };
const pet = { name: 'Pip' };
const invoice = { invoice_number: '71' };

test('search terms distinguish phones and invoice numbers, and escape LIKE patterns', () => {
  expect(searchTerms('  (555) 1-2  ')).toEqual({ query: '(555) 1-2', pattern: '%(555) 1-2%', phone: '55512', invoice: null });
  expect(searchTerms('# 9223372036854775807').invoice).toBe('9223372036854775807');
  expect(searchTerms('# 9223372036854775808').invoice).toBeNull();
  expect(searchTerms(String.raw`A%_\B`).pattern).toBe(String.raw`%A\%\_\\B%`);
});

test('search binds scoped parameters and protects pets from billing-only staff', async () => {
  const mock = mockPool().direct;
  const limited = staff({ role: 'accounting', permissions: ['clients.read', 'billing.read'] });
  await expect(controller.search(limited, '')).resolves.toEqual({ clients: [], pets: [], invoices: [] });
  await expect(controller.search(staff(), 'Hayes')).resolves.toEqual({ clients: [], pets: [], invoices: [] });
  expect(mock.query).not.toHaveBeenCalled();
  mock.rows([owner]);
  mock.rows([invoice]);
  await expect(controller.search(limited, '#71')).resolves.toEqual({ clients: [owner], pets: [], invoices: [invoice] });
  expect(mock.query.mock.lastCall).toEqual([expect.stringContaining('NULL::text AS pet_name'), [...scope, '71', '%#71%', null]]);
  mock.rows([owner]);
  mock.rows([pet]);
  mock.rows([invoice]);
  await expect(controller.search(staff({ ...limited, permissions: [...limited.permissions, 'clinical.read'] }), recordId))
    .resolves.toEqual({ clients: [owner], pets: [pet], invoices: [invoice] });
  expect(mock.query.mock.lastCall).toEqual([expect.stringContaining('p.name AS pet_name'), [...scope, null, '%' + recordId + '%', recordId]]);
});

test('scans independently gate patient, appointment and inventory matches', async () => {
  const mock = mockPool().direct;
  await expect(controller.scan(staff())).resolves.toEqual({ code: '', patients: [], inventory_items: [] });
  const catalog = { code: '101' };
  mock.rows([catalog]);
  await expect(controller.scan(staff({ role: 'accounting', permissions: ['clients.read', 'catalog.manage'] }), ' 101 '))
    .resolves.toEqual({ code: '101', patients: [], inventory_items: [catalog] });
  for (const permission of [undefined, 'appointments.read', 'appointments.status'] as const) {
    mock.rows([pet]);
    const user = staff({ permissions: permission ? ['clients.read', permission] : ['clients.read'] });
    await expect(controller.scan(user, '101')).resolves.toEqual({ code: '101', patients: [pet], inventory_items: [] });
    expect(mock.query.mock.lastCall?.[1]).toEqual([scope[0], '101', scope[1], Boolean(permission)]);
  }
});
