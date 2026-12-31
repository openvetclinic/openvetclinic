// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, type Appointment, type Patient } from '../../../web/api.js';
import { InsurancePoliciesDialog, InvoiceInsurance } from '../../../web/insurance.js';
import { PatientWorkspace, usePatientWorkspace } from '../../../web/patient-context.js';
import { VisitActions } from '../../../web/visit-actions.js';
import { day, staff } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
vi.mock(import('../../../web/prescriptions.js'), () => ({ PrescriptionEditor: ({ saved }: { saved: () => void }) =>
  <button onClick={saved}>Save prescription fixture</button> }));
const request = vi.mocked(api);
beforeEach(() => request.mockReset());
const policy = { id: 'pol', insurer: 'Insurance', policy_number: 'ABC', holder: 'Owner', starts_on: day, ends_on: null, version: 1 };

test('pet policies add and edit, sort entries and report write failures', async () => {
  const patient = { id: 'p', name: 'Milo' } as Patient, changed = vi.fn();
  request.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Duplicate')).mockResolvedValueOnce(policy)
    .mockResolvedValueOnce({ ...policy, holder: 'Other', ends_on: day, version: 2 });
  const view = render(<InsurancePoliciesDialog patient={patient} user={staff()} close={vi.fn()} changed={changed} />);
  expect(view.container.textContent).toContain('Loading policies');
  await settle(); expect(view.container.textContent).toContain('No policies recorded');
  view.rerender(<InsurancePoliciesDialog patient={patient} user={staff('billing.write')} close={vi.fn()} changed={changed} />);
  await click(button(view.container, 'Add policy')); await click(button(view.container, 'Cancel'));
  await click(button(view.container, 'Add policy'));
  get<HTMLInputElement>(view.container, '[name=insurer]').value = 'Insurance';
  await submit(view.container); expect(view.container.textContent).toContain('Duplicate');
  await submit(view.container);
  expect(request).toHaveBeenLastCalledWith('patients/p/insurance-policies', 'POST',
    expect.objectContaining({ insurer: 'Insurance', starts_on: null, ends_on: null }));
  await click(button(view.container, 'Edit policy'));
  get<HTMLInputElement>(view.container, '[name=ends_on]').value = day;
  await submit(view.container);
  expect(request).toHaveBeenLastCalledWith('patients/p/insurance-policies/pol', 'PUT', expect.objectContaining({ version: 1, ends_on: day }));
  expect(changed).toHaveBeenCalledTimes(2);
});

test('invoice claims create and transition a claim while preventing new claims on void invoices', async () => {
  const data = { patient_id: 'p', policies: [policy], claims: [], voided: false };
  const claim = { ...policy, id: 'cl', policy_id: 'pol', status: 'draft', notes: '', claim_reference: '' };
  request.mockResolvedValueOnce(data).mockResolvedValueOnce(claim).mockRejectedValueOnce(new Error('Conflict'))
    .mockResolvedValueOnce({ ...claim, status: 'submitted', notes: 'Sent', claim_reference: '123' })
    .mockResolvedValueOnce([policy]).mockResolvedValueOnce({ ...data, voided: true, policies: [] });
  const props = { invoice: 'i', patientName: 'Milo', user: staff('billing.write','billing.read','clinical.read','clinical.export'), voided: false };
  const view = render(<InvoiceInsurance {...props} />);
  await settle(); expect(view.container.textContent).toContain('No claims recorded');
  get<HTMLSelectElement>(view.container, '[name=policy_id]').value = 'pol';
  await submit(view.container);
  expect(request).toHaveBeenLastCalledWith('invoices/i/insurance-claims', 'POST', { policy_id: 'pol' });
  expect(get(view.container, 'a').getAttribute('href')).toBe('/api/v1/invoices/i/insurance-claims/cl/form.pdf');
  await click(button(view.container, 'Update claim'));
  get<HTMLSelectElement>(view.container, '[name=status]').value = 'submitted';
  await submit(view.container); expect(view.container.textContent).toContain('Conflict');
  await submit(view.container);
  expect(view.container.textContent).toContain('Claim reference');
  await click(button(view.container, 'Update claim'));
  await click(button(view.container, 'Cancel'));
  await click(button(view.container, 'Update claim'));
  await click(button(view.container, 'Close dialog'));
  await click(button(view.container, 'Pet insurance policies'));
  expect(view.container.textContent).toContain('Pet insurance policies');
  await click(button(view.container, 'Close dialog'));
  view.rerender(<InvoiceInsurance {...props} voided />); await settle();
  expect(view.container.querySelector('.invoice-claim-create')).toBeNull();
});

test('one-step visit actions gate permissions and readiness, record care, and reuse prescription editor', async () => {
  const appointment = { id: 'a', patient_id: 'p', patient: 'Milo', status: 'in_room', local_date: day, species: 'cat' } as Appointment;
  const catalog = [{ id: 'item', code: 'VAC', description: 'Rabies', kind: 'product', track_stock: true, components: [] },
    { id: 'bundle', code: 'B', description: 'Bundle', kind: 'bundle', components: [{ quantity: 2, description: 'Service', track_stock: false }] }];
  const empty = { actions: [], catalog, lots: [{ id: 'lot', item_id: 'item', lot_number: '1', on_hand: 3, expires_on: day }] };
  const rows = { ...empty, actions: [{ id: 'ar', kind: 'vaccine', note_text: 'Vaccinated', note_section: 'addendum',
    charge_id: 'c', charge_posted: true, stock_summary: [{ id: 's', quantity: -1, lot_number: '1' }] }] };
  request.mockResolvedValueOnce(empty).mockRejectedValueOnce(new Error('Inventory changed')).mockResolvedValueOnce({})
    .mockResolvedValueOnce(rows).mockResolvedValueOnce({}).mockResolvedValueOnce(rows).mockResolvedValueOnce(rows);
  const props = { appointment, onRecorded: vi.fn(), user: staff('clinical.write','clinical.sign','charges.write') };
  const view = render(<VisitActions {...props} ready={false} />);
  await settle(); expect(view.container.textContent).toContain('Save any pending SOAP edits');
  view.rerender(<VisitActions {...props} ready />);
  await click(button(view.container, 'Treatment / Bundle'));
  async function select(value: string) {
    const input = get<HTMLSelectElement>(view.container, '[name=catalog_item_id]'); input.value = value;
    await fireEvent(input, new Event('change', { bubbles: true }));
  }
  await select('bundle'); expect(view.container.textContent).toContain('Bundle includes 2 × Service');
  await submit(view.container); expect(view.container.textContent).toContain('Inventory changed');
  await submit(view.container);
  expect(request).toHaveBeenCalledWith('appointments/a/clinical-actions', 'POST', { kind: 'treatment', catalog_item_id: 'bundle', quantity: 1 });
  await click(button(view.container, 'Vaccination')); await select('item');
  get<HTMLSelectElement>(view.container, '[name=stock_lot_id]').value = 'lot';
  await submit(view.container);
  expect(request).toHaveBeenCalledWith('appointments/a/clinical-actions', 'POST',
    expect.objectContaining({ kind: 'vaccine', vaccination: expect.objectContaining({ vaccine_name: 'Rabies', stock_lot_id: 'lot' }) }));
  expect(view.container.textContent).toContain('1 used · lot 1');
  await click(button(view.container, 'Prescription'));
  await click(button(view.container, 'Save prescription fixture'));
  expect(props.onRecorded).toHaveBeenCalledTimes(3);
  view.rerender(<VisitActions {...props} ready user={staff()} />);
  expect(view.container.querySelector('button')).toBeNull();
});
test('insurance distinguishes failed reads, missing policy coverage and policies without recorded dates', async () => {
  const patient = { id: 'p', name: 'Milo' } as Patient;
  request.mockRejectedValueOnce(new Error('Policies unavailable')).mockResolvedValueOnce([
    { ...policy, insurer: 'Zeta', holder: '', starts_on: null }, { ...policy, id: 'p2' },
  ]).mockResolvedValueOnce({ ...policy, insurer: 'Alpha' })
    .mockRejectedValueOnce(new Error('Claims unavailable'))
    .mockResolvedValueOnce({ patient_id: 'p', policies: [], claims: [], voided: false });
  const list = render(<InsurancePoliciesDialog patient={patient} user={staff()} close={vi.fn()} />);
  await settle(); expect(list.container.textContent).toContain('Policies unavailable');
  list.rerender(<InsurancePoliciesDialog key="read" patient={patient} user={staff('billing.write')} close={vi.fn()} />);
  await settle(); expect(list.container.textContent).toContain('Coverage dates not recorded');
  await click(button(list.container, 'Edit policy'));
  await submit(list.container);
  expect([...list.container.querySelectorAll('section h3')].map(node => node.textContent)).toEqual(['Alpha · ABC','Insurance · ABC']);
  const user = staff('billing.write');
  const invoice = render(<InvoiceInsurance invoice="i" patientName="Milo" user={user} voided={false} />);
  await settle(); expect(invoice.container.textContent).toContain('Claims unavailable');
  invoice.rerender(<InvoiceInsurance invoice="j" patientName="Milo" user={user} voided={false} />);
  await settle(); expect(invoice.container.textContent).toContain('No policy covers');
});

test('visit actions allow manual vaccines without billing and handle read failures and stock shortages', async () => {
  const appointment = { id: 'a', patient_id: 'p', patient: 'Milo', status: 'in_room', local_date: day, species: 'cat' } as Appointment;
  const catalog = [{ id: 'item', code: 'VAC', description: 'Rabies', kind: 'product', track_stock: true, components: [] }];
  const record = { id: 'ar', kind: 'vaccine', note_text: 'Vaccinated', note_section: 'plan', stock_summary: [] };
  const data = { actions: [record, { ...record, id: 'ar2', charge_id: 'c', charge_excluded: true },
    { ...record, id: 'ar3', charge_id: 'd', charge_posted: false }], catalog, lots: [] };
  request.mockRejectedValueOnce(new Error('Actions unavailable')).mockResolvedValueOnce(data)
    .mockResolvedValueOnce({}).mockResolvedValueOnce(data);
  const props = { appointment, onRecorded: vi.fn(), ready: true };
  const view = render(<VisitActions {...props} user={staff('clinical.write')} />);
  await settle(); expect(view.container.textContent).toContain('Actions unavailable');
  view.rerender(<VisitActions key="manual" {...props} user={staff('clinical.write')} />);
  await settle();
  expect(view.container.textContent).toContain('SOAP · plan');
  expect(view.container.textContent).toContain('Excluded');
  expect(view.container.textContent).toContain('Draft charge');
  await click(button(view.container, 'Vaccination'));
  expect(view.container.querySelector('[name=catalog_item_id]')).toBeNull();
  const name = get<HTMLInputElement>(view.container, 'form input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Manual vaccine');
  await fireEvent(name, new Event('input', { bubbles: true }));
  get<HTMLInputElement>(view.container, '[name=tag_number]').value = 'T1';
  get<HTMLInputElement>(view.container, '[name=due_on]').value = day;
  await submit(view.container);
  expect(request).toHaveBeenCalledWith('appointments/a/clinical-actions','POST',expect.objectContaining({
    kind: 'vaccine', vaccination: expect.objectContaining({ vaccine_name: 'Manual vaccine', tag_number: 'T1', due_on: day }),
  }));
  view.rerender(<VisitActions key="manual" {...props} user={staff('clinical.write','charges.write')} />);
  await click(button(view.container, 'Vaccination'));
  const select = get<HTMLSelectElement>(view.container, '[name=catalog_item_id]');
  select.value = 'item'; await fireEvent(select, new Event('change', { bubbles: true }));
  expect(view.container.textContent).toContain('No unexpired stock');
  await click(button(view.container, 'Close dialog'));
  expect(view.container.querySelector('dialog')).toBeNull();
});

test('one-step visit recording respects a declined confirmation after switching patients', async () => {
  const appointment = { id: 'a', patient_id: 'p', patient: 'Milo', status: 'in_room', local_date: day, species: 'cat' } as Appointment;
  request.mockResolvedValueOnce({ actions: [], catalog: [], lots: [] });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const onRecorded = vi.fn();
  function Visit() {
    const { select } = usePatientWorkspace();
    return <>
      <button onClick={() => { select('other', 'Other', false); select('p', 'Milo', false); }}>Switch patients</button>
      <VisitActions appointment={appointment} user={staff('clinical.write')} ready onRecorded={onRecorded} />
    </>;
  }
  const { container } = render(<PatientWorkspace><Visit /></PatientWorkspace>);
  await settle();
  await click(button(container, 'Switch patients'));
  await click(button(container, 'Vaccination'));
  await submit(container);
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('for Milo'));
  expect(request).toHaveBeenCalledTimes(1);
  expect(onRecorded).not.toHaveBeenCalled();
});
