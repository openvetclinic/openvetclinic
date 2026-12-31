// @vitest-environment jsdom
import { useState } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { api, type HouseholdMember, type Patient } from '../../../web/api.js';
import { ClientProfileDetails, ClientProfileFields, MarketingConsentFields, profileValues } from '../../../web/client-profile.js';
import { RegistryActionDialog } from '../../../web/registry-actions.js';
import { client, clinic, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit, tick } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
vi.mock(import('../../../web/attendance.js'), () => ({ ClientAttendance: () => <p>Attendance fixture</p> }));
vi.mock(import('../../../web/portal-messages.js'), () => ({ PortalMessages: ({ stamp, write }: { stamp: (s: string) => string; write: boolean }) =>
  <p>{write ? 'Writable' : 'Readonly'} portal: {stamp('2026-01-01T10:00:00Z')}</p> }));
const request = vi.mocked(api);
beforeEach(() => request.mockReset());

test('client profile normalizes multiline data and edits household members and permissions', async () => {
  const email = vi.fn(), sms = vi.fn();
  let members: HouseholdMember[] = [];
  function Profile() {
    const [household, set] = useState<HouseholdMember[]>([]);
    members = household;
    return <><ClientProfileFields client={client} household={household} setHousehold={set} />
      <MarketingConsentFields email={false} sms={true} setEmail={email} setSms={sms} /></>;
  }
  const { container } = render(<Profile />);
  expect(container.textContent).toContain('No additional household');
  await click(button(container, 'Add household member'));
  await click(button(container, 'Add household member'));
  const form = get(container, '.household-member');
  for (const [selector, value] of [['input[maxlength="100"]', 'Pat'], ['input[type=tel]', '123'], ['input[type=email]', 'p@example.test']]) {
    const field = get<HTMLInputElement>(form, selector);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    await fireEvent(field, new Event('input', { bubbles: true }));
  }
  const checkbox = get<HTMLInputElement>(form, 'input[type=checkbox]');
  await click(checkbox);
  expect(members[0]).toEqual({ name: 'Pat', phone: '123', email: 'p@example.test', roles: ['primary'] });
  await click(checkbox);
  expect(members[0].roles).toEqual([]);
  await click(button(form, 'Remove member'));
  expect(members).toHaveLength(1);
  const consents = container.querySelectorAll<HTMLInputElement>('.reminder-options input');
  await click(consents[0]); await click(consents[1]);
  expect(email).toHaveBeenCalledWith(true); expect(sms).toHaveBeenCalledWith(false);
  expect(profileValues({ additional_phones: ' 123\n\n 456 ', additional_emails: '', addresses: 'A', tags: ' VIP ', marketing_consent: 'on' }, members))
    .toEqual({ additional_phones: ['123', '456'], additional_emails: [], addresses: ['A'], tags: ['VIP'], marketing_consent: true, household: members });
});

test('client details display contact preferences and gate clinical panels and edits', () => {
  const view = render(<ClientProfileDetails client={client} clinic={clinic} user={staff()} />);
  expect(view.container.textContent).toContain('No additional household members');
  expect(view.container.textContent).not.toContain('Attendance fixture');
  view.rerender(<ClientProfileDetails client={{ ...client, phone: '123', email: 'x@example.test', additional_phones: ['456'],
    addresses: ['Oak St'], notes: 'Phone first', alerts: 'VIP', referral_source: 'Vet', reminder_email: true, reminder_sms: true,
    marketing_email: true, marketing_sms: true, household: [{ name: 'Pat', email: 'pat@example.test', phone: '', roles: ['authorized_pickup'] }],
  }} clinic={clinic} user={staff('appointments.read', 'clinical.read', 'clinical.write')} />);
  expect(view.container.textContent).toContain('123 · 456');
  expect(view.container.textContent).toContain('Can pick up');
  expect(view.container.textContent).toContain('Writable portal');
  expect(view.container.textContent).toContain('Attendance fixture');
});

const pet = { id: 'p', name: 'Milo', species: 'cat', deceased: true } as Patient;
const owner = { ...client, email: 'owner@example.test', reminder_email: true, patients: [pet, { ...pet, id: 'p2', name: 'Other', microchip: '123' }] };
test.each(['client-merge', 'patient-merge', 'transfer'] as const)('%s selects an eligible target and posts the reason', async kind => {
  vi.useFakeTimers();
  const saved = vi.fn(), close = vi.fn();
  if (kind !== 'patient-merge') request.mockResolvedValueOnce([owner, { ...client, id: 'other', phone: '123', name: 'New owner' }]);
  request.mockRejectedValueOnce(new Error('Record changed')).mockResolvedValueOnce({});
  const { container } = render(<RegistryActionDialog action={{ kind, owner, patient: pet }} saved={saved} close={close} />);
  await tick(150);
  const select = get<HTMLSelectElement>(container, 'select');
  expect([...select.options].map(o => o.value)).not.toContain(kind === 'patient-merge' ? 'p' : 'c');
  const id = kind === 'patient-merge' ? 'p2' : 'other';
  select.value = id; await fireEvent(select, new Event('change', { bubbles: true }));
  get<HTMLTextAreaElement>(container, 'textarea').value = 'Verified';
  await submit(container);
  expect(get(container, '[role=alert]').textContent).toBe('Record changed');
  await submit(container);
  const path = kind === 'client-merge' ? 'clients/c/merge' : 'clients/c/patients/p/' + (kind === 'transfer' ? 'transfer' : 'merge');
  expect(request).toHaveBeenLastCalledWith(path, 'POST', { target_id: id, reason: 'Verified' });
  expect(saved).toHaveBeenCalledWith(kind === 'patient-merge' ? owner.name : 'New owner', id);
  await click(button(container, 'Cancel')); expect(close).toHaveBeenCalledOnce();
});

test('bereavement history loads empty and records emailed and logged cards', async () => {
  const empty = { ownership: [], sympathy_cards: [] };
  const populated = { ownership: [{ id: '1', from_client_name: 'Old', to_client_name: 'New', reason: 'Moved', occurred_at: time }],
    sympathy_cards: [{ id: '1', method: 'email', message: 'Thinking of you', occurred_at: time }, { id: '2', method: 'logged', occurred_at: time }] };
  request.mockResolvedValueOnce(empty).mockResolvedValueOnce({}).mockResolvedValueOnce(populated).mockResolvedValueOnce({}).mockResolvedValueOnce(populated);
  const { container } = render(<RegistryActionDialog action={{ kind: 'history', owner, patient: pet }} close={vi.fn()} saved={vi.fn()} />);
  expect(container.textContent).toContain('Loading patient history');
  await settle();
  expect(container.textContent).toContain('No sympathy cards recorded');
  get<HTMLSelectElement>(container, 'select').value = 'email'; get<HTMLTextAreaElement>(container, 'textarea').value = 'Thinking of you';
  await submit(container);
  expect(request).toHaveBeenCalledWith('clients/c/patients/p/sympathy-cards', 'POST', { method: 'email', message: 'Thinking of you' });
  expect(container.textContent).toContain('Sympathy card emailed.');
  expect(container.textContent).toContain('Old → New');
  await submit(container);
  expect(container.textContent).toContain('Sympathy card logged.');
});
test('registry handles empty or failed destination and history requests', async () => {
  vi.useFakeTimers();
  request.mockRejectedValueOnce(new Error('Client lookup failed')).mockResolvedValueOnce([{ ...client, id: 'new', email: 'x@example.test' }])
    .mockRejectedValueOnce(new Error('History missing')).mockResolvedValueOnce({ ownership: [], sympathy_cards: [] });
  const close = vi.fn(), saved = vi.fn();
  const view = render(<RegistryActionDialog close={close} saved={saved} action={{ kind: 'transfer', owner, patient: pet }} />);
  await tick(150);
  expect(view.container.textContent).toContain('No matching clients');
  expect(view.container.textContent).toContain('Client lookup failed');
  const input = get<HTMLInputElement>(view.container, 'input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'new owner');
  await fireEvent(input, new Event('input', { bubbles: true }));
  await tick(150);
  expect(request.mock.lastCall?.[0]).toBe('clients?q=new%20owner');
  expect(view.container.textContent).toContain('x@example.test');
  view.rerender(<RegistryActionDialog key="failed" close={close} saved={saved} action={{ kind: 'history', owner, patient: pet }} />);
  await settle(); expect(view.container.textContent).toContain('History missing');
  view.rerender(<RegistryActionDialog key="living" close={close} saved={saved} action={{ kind: 'history', owner, patient: { ...pet, deceased: false } }} />);
  await settle(); expect(view.container.textContent).not.toContain('Sympathy cards');
  await click(button(view.container, 'Close dialog')); expect(close).toHaveBeenCalledOnce();
});
