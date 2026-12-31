import { afterEach, expect, test, vi } from 'vitest';
import { scope } from '../../../server/db.js';
import { lockStock, stockProduct, useStock } from '../../../server/inventory.js';
import { activeRecallRule, createRecall, getRecallPatient } from '../../../server/recalls.js';
import { recordVaccination, vaccination, VaccinesController } from '../../../server/vaccines.js';
import { mockClient, mockPool, recordId, relatedId, staff } from './mocks.js';

vi.mock(import('../../../server/inventory.js'), async actual => ({
  ...await actual(), lockStock: vi.fn(), stockProduct: vi.fn(), useStock: vi.fn(),
}));
vi.mock(import('../../../server/recalls.js'), () => ({ activeRecallRule: vi.fn(), createRecall: vi.fn(), getRecallPatient: vi.fn() }));
const user = staff();
const controller = new VaccinesController();
const administered_on = '2026-05-04';
const vaccine = { vaccine_name: 'Rabies', administered_on, rabies_tag: 'R1' };
const stock = { catalog_item_id: recordId, stock_lot_id: relatedId };
const row = { id: relatedId };
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

test('recording tracked rabies vaccination consumes stock and schedules recall from its rule', async () => {
  const db = mockClient({ auditRows: true });
  vi.mocked(getRecallPatient).mockResolvedValue({ deceased: false } as Awaited<ReturnType<typeof getRecallPatient>>);
  vi.mocked(stockProduct).mockResolvedValue({ track_stock: true } as Awaited<ReturnType<typeof stockProduct>>);
  const due_on = '2027-05-04';
  vi.mocked(activeRecallRule).mockResolvedValue({ id: recordId, due_on, name: 'Annual rabies' } as Awaited<ReturnType<typeof activeRecallRule>>);
  db.rows([{ id: relatedId, lot_number: 'LOT-1', expires_on: null }]); db.rows([row]);
  await expect(recordVaccination(db.db, user, recordId, vaccination.parse({ ...vaccine, ...stock }))).resolves.toEqual(row);
  expect(lockStock).toHaveBeenCalledWith(db.db);
  expect(db.query.mock.calls[1][1]).toEqual([...scope, recordId, null, recordId, 'Rabies', '', '', 'LOT-1', null, '', '', '', administered_on, due_on, 'R1', '', user.id, relatedId]);
  expect(useStock).toHaveBeenCalledWith(db.db, recordId, 1, administered_on, { actor: user.id, vaccination: relatedId }, relatedId);
  expect(createRecall).toHaveBeenCalledWith(db.db, expect.objectContaining({ dueOn: due_on, title: 'Annual rabies' }));
  expect(db.query.mock.calls[2][0]).toContain('UPDATE registry.patient');
});

test('list and create respect the patient and appointment, with no stock or recall for untracked vaccine', async () => {
  const db = mockPool({ auditRows: true });
  vi.mocked(getRecallPatient).mockResolvedValue({ deceased: false } as Awaited<ReturnType<typeof getRecallPatient>>);
  await expect(controller.list(recordId)).resolves.toEqual([]);
  db.rows([]); db.rows([{ id: relatedId }]); db.rows([row]);
  await expect(controller.create(user, recordId, { vaccine_name: 'Bordetella', administered_on, appointment_id: relatedId })).resolves.toEqual(row);
  expect(getRecallPatient).toHaveBeenCalledWith(db.db, recordId, true);
  expect(useStock).not.toHaveBeenCalled();
  expect(createRecall).not.toHaveBeenCalled();
});

test.each([
  [{ ...vaccine, due_on: '2026-05-03' }, /Due date must be on or after/],
  [{ ...vaccine, stock_lot_id: relatedId }, /catalog item first/],
  [{ ...vaccine, catalog_item_id: recordId }, /Select a stock lot/],
  [{ ...vaccine, vaccine_name: 'Bordetella' }, /only for a rabies vaccine/],
] as const)('vaccination rejects invalid dates, lot or tag (%j)', async (input, error) => {
  const db = mockClient({ auditRows: true });
  vi.mocked(getRecallPatient).mockResolvedValue({ deceased: false } as Awaited<ReturnType<typeof getRecallPatient>>);
  vi.mocked(stockProduct).mockResolvedValue({ track_stock: true } as Awaited<ReturnType<typeof stockProduct>>);
  await expect(recordVaccination(db.db, user, recordId, vaccination.parse(input))).rejects.toThrow(error);
  expect(db.query).not.toHaveBeenCalled();
});

test.each([['Rabies', false], ['Bordetella', true]] as const)('signed %s certificate preserves a snapshot and can be exported', async (vaccine_name, populated) => {
  const db = mockPool({ auditRows: true });
  const data = Object.fromEntries(['phone', 'email', 'breed', 'birth_date', 'microchip', 'rabies_tag', 'antigen', 'manufacturer', 'lot_number', 'expiration_date', 'dose', 'route', 'site', 'due_on']
    .map(key => [key, populated ? key + ' value' : '']));
  const signing_time = new Date('2026-05-04T12:00:00Z');
  db.rows([]); db.rows([{ ...data, vaccine_name, signing_time, clinic: 'Test Clinic', patient: 'Pip' }]); db.rows([row]);
  await expect(controller.sign(user, recordId, relatedId)).resolves.toEqual(row);
  const lines = db.query.mock.calls[2][1]?.[5];
  expect(lines).toEqual(expect.arrayContaining([populated ? 'Vaccination Certificate' : 'Rabies Vaccination Certificate',
    'Patient: Pip', populated ? 'Microchip: microchip value' : 'Microchip: —', 'Signed at: 2026-05-04T12:00:00.000Z']));
  db.rows([]); db.rows([{ certificate_lines: lines }]);
  expect((await controller.certificate(user, recordId, relatedId)).getHeaders().type).toBe('application/pdf');
});

test('certificate operations reject already signed or not yet signed vaccinations', async () => {
  const db = mockPool({ auditRows: true });
  db.rows([]); db.rows([{ signed_at: administered_on }]);
  await expect(controller.sign(user, recordId, relatedId)).rejects.toThrow(/already signed/);
  db.rows([]); db.rows([{ certificate_lines: null }]);
  await expect(controller.certificate(user, recordId, relatedId)).rejects.toThrow(/Sign the vaccination/);
});
