// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { MfaDialog, MfaSettings } from '../../../web/mfa.js';
import { SpeciesSettings } from '../../../web/species.js';
import { WallBoard } from '../../../web/wall-board.js';
import { button, click, fireEvent, get, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
const request = vi.mocked(api);
beforeEach(() => { request.mockReset(); });

test('wall board rotates overflow, omits duplicate inpatients, and retains the last snapshot on error', async () => {
  vi.useFakeTimers();
  const patients = Array.from({ length: 4 }, (_, i) => ({
    patient_id: String(i), patient: 'Pet ' + i, area: 'lobby', physical_location: 'Desk', provider: 'Vet', kind: 'appointment',
  }));
  request.mockResolvedValueOnce({ patients: [...patients, { ...patients[0], patient: 'Duplicate', kind: 'inpatient' }] })
    .mockResolvedValueOnce([
      { id: 'w', patient: 'Ward pet', ward: 'Ward', kennel_code: 'K1', attending_vet: 'Vet', assigned_tech: 'Tech', overdue_count: 2 },
      { id: 'z', patient: 'Well pet', overdue_count: 0 },
    ]).mockRejectedValueOnce(new Error('Feed unavailable')).mockResolvedValueOnce([])
    .mockResolvedValueOnce({ patients: [] }).mockResolvedValueOnce([]);
  const props = { name: 'Clinic', clinic: { locale: 'en-US', time_zone: 'UTC', date_format: 'MDY', time_format: '24h' } as const,
    connection: 'live' };
  const view = render(<WallBoard {...props} revision={0} />);
  expect(view.container.textContent).toContain('Loading clinic status');
  await settle();
  expect(view.container.textContent).toContain('Pet 0');
  expect(view.container.textContent).not.toContain('Duplicate');
  expect(view.container.textContent).toContain('2 overdue');
  expect(view.container.textContent).toContain('Live updates · Page 1 of 2');
  await tick(8000);
  expect(view.container.textContent).toContain('Pet 3');
  expect(view.container.textContent).not.toContain('Pet 0');
  await tick(7000);
  expect(view.container.textContent).toContain('Showing the last update. Feed unavailable');
  view.rerender(<WallBoard {...props} revision={1} connection="polling" />);
  await settle();
  expect(view.container.textContent).toContain('No patients currently admitted');
  expect(view.container.textContent).toContain('Refreshes every 15s');
  expect(view.container.textContent).not.toContain('Feed unavailable');
});

test('species settings add and update species and breeds, and display save errors', async () => {
  const breed = { id: 'b', name: 'Mixed', active: false, sort_order: 2 };
  const species = { id: 's', name: 'Cat', active: false, sort_order: 3, category: 'companion', breeds: [breed] };
  request.mockResolvedValueOnce([]).mockResolvedValueOnce(species).mockResolvedValueOnce([species])
    .mockResolvedValueOnce(species).mockResolvedValueOnce([species])
    .mockResolvedValueOnce(breed).mockResolvedValueOnce([species])
    .mockResolvedValueOnce(breed).mockResolvedValueOnce([species])
    .mockRejectedValueOnce(new Error('Breed exists'));
  const { container } = render(<SpeciesSettings />);
  await settle();
  get<HTMLInputElement>(container, 'input[name=name]').value = 'Cat';
  await submit(container);
  expect(request).toHaveBeenCalledWith('species', 'POST', { name: 'Cat', active: true, sort_order: 0, category: 'other' });
  expect(container.textContent).toContain('Cat (inactive)');
  expect(container.textContent).toContain('Mixed (inactive)');
  expect(container.textContent).toContain('List updated.');
  await submit(container);
  expect(request).toHaveBeenCalledWith('species/s', 'PATCH', { name: 'Cat', active: false, sort_order: 3, category: 'companion' });
  await submit(get(container, 'details'));
  expect(request).toHaveBeenCalledWith('species/s/breeds/b', 'PATCH', { name: 'Mixed', active: false, sort_order: 2 });
  const addForm = get<HTMLFormElement>(container, 'section.workflow-stack > form');
  const name = get<HTMLInputElement>(addForm, 'input[name=name]');
  name.value = 'Siamese';
  await fireEvent(addForm, new Event('submit', { bubbles: true, cancelable: true }));
  expect(request).toHaveBeenCalledWith('species/s/breeds', 'POST', { name: 'Siamese', active: true, sort_order: 0 });
  expect(name.value).toBe('');
  await fireEvent(addForm, new Event('submit', { bubbles: true, cancelable: true }));
  expect(get(container, '[role=alert]').textContent).toBe('Breed exists');
  const select = get<HTMLSelectElement>(container, 'label > select');
  select.value = ''; await fireEvent(select, new Event('change', { bubbles: true }));
  expect(container.querySelector('details')).toBeNull();
});

test('species initial fetch failures appear instead of empty input forms', async () => {
  request.mockRejectedValueOnce(new Error('Lists unavailable'));
  const { container } = render(<SpeciesSettings />);
  await settle();
  expect(get(container, '[role=alert]').textContent).toBe('Lists unavailable');
  expect(container.querySelector('form')).toBeNull();
});

const status = { enabled: false, required: false, recovery_codes_remaining: 0 };
const setup = { secret: 'FIXTURE', otpauth_uri: 'otpauth://totp/Clinic?secret=FIXTURE' };

test('MFA enrollment can be cancelled, retried, and completed with copyable recovery codes', async () => {
  const onChanged = vi.fn(), onClose = vi.fn(), writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
  request.mockResolvedValueOnce(status).mockResolvedValueOnce(setup).mockResolvedValueOnce(setup)
    .mockRejectedValueOnce(new Error('Incorrect code')).mockResolvedValueOnce({ recovery_codes: ['one', 'two'] })
    .mockResolvedValueOnce({ ...status, enabled: true, recovery_codes_remaining: 2 });
  const { container } = render(<MfaDialog onChanged={onChanged} onClose={onClose} />);
  expect(container.textContent).toContain('Loading account security');
  await settle();
  await click(button(container, 'Set up authenticator'));
  expect(get(container, '[aria-label="Authenticator setup QR code"] path').getAttribute('d')).toBeTruthy();
  for (const input of container.querySelectorAll<HTMLInputElement>('input[readonly]')) await fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
  await click(button(container, 'Cancel setup'));
  await click(button(container, 'Set up authenticator'));
  get<HTMLInputElement>(container, 'input[name=code]').value = '123456';
  await submit(container);
  expect(get(container, '[role=alert]').textContent).toBe('Incorrect code');
  await submit(container);
  expect(request).toHaveBeenCalledWith('auth/mfa/enroll/confirm', 'POST', { code: '123456' });
  await click(button(container, 'Copy recovery codes'));
  expect(writeText).toHaveBeenCalledWith('one\ntwo');
  expect(button(container, 'Copied')).toBeTruthy();
  await click(button(container, 'Done'));
  expect(container.textContent).toContain('2 recovery codes remaining');
  expect(onChanged).toHaveBeenCalledOnce();
});

test('MFA enables regeneration, protects required accounts, and disables optional accounts', async () => {
  const onChanged = vi.fn();
  request.mockResolvedValueOnce({ ...status, enabled: true, required: true })
    .mockResolvedValueOnce({ recovery_codes: ['new'] }).mockResolvedValueOnce({ ...status, enabled: true })
    .mockResolvedValueOnce({}).mockResolvedValueOnce(status);
  const { container } = render(<MfaSettings onChanged={onChanged} />);
  await settle();
  expect(container.textContent).toContain('Required by your clinic');
  expect(container.textContent).not.toContain('Disable MFA');
  await click(button(container, 'Regenerate recovery codes'));
  await click(button(container, 'Cancel'));
  await click(button(container, 'Regenerate recovery codes'));
  get<HTMLInputElement>(container, 'input[name=password]').value = 'fixture';
  await submit(container);
  expect(request).toHaveBeenCalledWith('auth/mfa/recovery-codes/regenerate', 'POST', { password: 'fixture' });
  await click(button(container, 'Done'));
  await click(button(container, 'Disable MFA'));
  get<HTMLInputElement>(container, 'input[name=password]').value = 'fixture';
  get<HTMLInputElement>(container, 'input[name=code]').value = '123456';
  await submit(container);
  expect(request).toHaveBeenCalledWith('auth/mfa/disable', 'POST', { password: 'fixture', code: '123456' });
  expect(container.textContent).toContain('Not enabled');
  expect(onChanged).toHaveBeenCalledTimes(2);
});

test('MFA status failure is displayed without a misleading loading message', async () => {
  request.mockRejectedValueOnce(new Error('Account unavailable'));
  const { container } = render(<MfaSettings onChanged={vi.fn()} />);
  await settle();
  expect(get(container, '[role=alert]').textContent).toBe('Account unavailable');
  expect(container.textContent).not.toContain('Loading account security');
});
