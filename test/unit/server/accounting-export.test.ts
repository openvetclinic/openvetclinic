import { expect, test } from 'vitest';
import { accountingCsv } from '../../../server/accounting-export.js';
import { scope } from '../../../server/db.js';
import { mockClient } from './mocks.js';

const ctx = { from: '2026-01-01', to: '2026-01-02', time_zone: 'UTC', currency: 'USD' };
const row = { kind: 'invoice', number: '17', customer: '=Pip', day: ctx.from, item: 'Exam', description: 'Initial exam',
  quantity: 300, unit_rate: '1.00', amount: '300', tax: '30', discount: '0', method: '', reference: '', status: 'open', currency: 'USD' };

test('accounting exports include headers for empty results and preserve exact signed line totals', async () => {
  const db = mockClient();
  expect((await accountingCsv(db.db, scope, 'xero', ctx)).split('\r\n')).toHaveLength(2);
  db.rows([row, { ...row, number: '18', quantity: 3, amount: '302', tax: '5', discount: '2' },
    { ...row, number: '19', quantity: 3, unit_rate: '-1.00', amount: '-302', tax: '-5', discount: '-2' },
    { ...row, number: '20', unit_rate: '-1.00', amount: '-300' }]);
  const lines = (await accountingCsv(db.db, scope, 'quickbooks', ctx)).trimEnd().split('\r\n');
  expect(lines).toHaveLength(7);
  expect(lines[1]).toContain(`"17","'=Pip",`);
  expect(lines.slice(1, 6).map(line => line.split(',').slice(6, 11).map(cell => cell.slice(1, -1)))).toEqual([
    ['300', '1.00', '3.00', '0.30', '0.00'], ['1', '1.00', '1.00', '0.02', '0.01'],
    ['2', '1.01', '2.02', '0.03', '0.01'], ['1', '-1.00', '-1.00', '-0.02', '-0.01'],
    ['2', '-1.01', '-2.02', '-0.03', '-0.01'],
  ]);
  db.rows([row]);
  const xero = await accountingCsv(db.db, scope, 'xero', ctx);
  expect(xero).toContain(`"'=Pip","17","2026-01-01","2026-01-01","Initial exam","300","1.00",,,"0.30",,"USD","","open","invoice"`);
  expect(db.query.mock.lastCall?.[1]).toEqual([...scope, ctx.from, ctx.to, ctx.time_zone, ctx.currency, false]);
});
