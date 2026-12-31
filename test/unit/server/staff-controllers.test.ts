import { afterEach, expect, test, vi } from 'vitest';
import { defaultConfirmation, defaultProcedureReminders } from '../../../shared/reminders.js';
import { documentVisit } from '../../../server/clinical-documents.js';
import { ClinicalTasksController } from '../../../server/clinical-tasks.js';
import { getClientProfile, householdField, profileFields, saveClientProfile, saveMarketingConsent } from '../../../server/client-profile.js';
import { scope, tenant } from '../../../server/db.js';
import { ReminderSettingsController } from '../../../server/reminder-settings.js';
import { SpeciesController } from '../../../server/species.js';
import { mockClient, mockPool, recordId, relatedId, staff, staffId } from './mocks.js';

vi.mock('../../../server/clinical-documents.js', () => ({ documentVisit: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
const audit = { id: 'audit-row' };

test('client profiles normalize tags and household members before persisting and auditing changes', async () => {
  const mock = mockClient();
  const profile = profileFields.parse({ tags: [' New ', 'NEW', ' Preferred '], marketing_consent: true });
  const household = householdField.parse([{ name: ' Mo ', roles: ['authorized_pickup', 'authorized_pickup'] }]);
  expect(profile.tags).toEqual(['new', 'preferred']);
  expect(household).toEqual([{ name: 'Mo', email: '', phone: '', roles: ['authorized_pickup'] }]);
  mock.rows([{ marketing_consent: false }]);
  mock.rows([]);
  mock.rows([audit]);
  mock.rows([]);
  mock.rows([]);
  mock.rows([audit]);
  await saveClientProfile(mock.db, staffId, recordId, { ...profile, household });
  expect(mock.query).toHaveBeenCalledWith(expect.stringContaining('jsonb_populate_record'), [tenant, recordId, profile]);
  expect(mock.query.mock.calls[2]?.[1]).toContain('client.marketing.opted_in');
  expect(mock.query.mock.calls[4]?.[1]).toEqual([tenant, recordId, JSON.stringify(household)]);
  expect(mock.query.mock.calls[5]?.[1]).toContainEqual({ member_count: 1 });
  mock.rows([{ ...profile, household }]);
  await expect(getClientProfile(mock.db, recordId)).resolves.toEqual({ ...profile, household });
  expect(mock.query.mock.lastCall?.[0]).toContain('registry.household_member');
  await expect(getClientProfile(mock.db, recordId)).resolves.toBeUndefined();
});

test('unchanged and omitted profile consent do not audit, and an empty profile does not write', async () => {
  const mock = mockClient();
  await saveClientProfile(mock.db, staffId, recordId, {});
  expect(mock.query).not.toHaveBeenCalled();
  for (const input of [{ notes: 'Updated' }, { marketing_consent: true }]) {
    mock.rows([{ marketing_consent: true }]);
    mock.rows([]);
    await saveClientProfile(mock.db, staffId, recordId, input);
  }
  expect(mock.query).toHaveBeenCalledTimes(4);
  mock.rows([{ marketing_consent: true }]);
  mock.rows([]);
  mock.rows([audit]);
  await saveClientProfile(mock.db, staffId, recordId, { marketing_consent: false });
  expect(mock.query.mock.lastCall?.[1]).toContain('client.marketing.opted_out');
});

test('marketing consent distinguishes changed contacts from explicit staff decisions and no-ops', async () => {
  const mock = mockClient();
  await saveMarketingConsent(mock.db, staffId, recordId, {}, { email: false, sms: false });
  expect(mock.query).not.toHaveBeenCalled();
  mock.rows([], 1);
  mock.rows([audit]);
  mock.rows([], 1);
  mock.rows([audit]);
  await saveMarketingConsent(mock.db, staffId, recordId, { marketing_email: true }, { email: false, sms: true });
  expect(mock.query.mock.calls[0]?.[1]).toEqual([tenant, recordId, true, 'staff', false, true]);
  expect(mock.query.mock.calls[1]?.[1]).toContain('client.marketing_email.opt_in');
  expect(mock.query.mock.calls[2]?.[1]).toEqual([tenant, recordId, false, 'contact_changed', true, false]);
  expect(mock.query.mock.calls[3]?.[1]).toContain('client.marketing_sms.opt_out');
  await saveMarketingConsent(mock.db, staffId, recordId, { marketing_sms: false }, { email: false, sms: false });
  expect(mock.query).toHaveBeenCalledTimes(5);
});

test('reminder settings use defaults, validate fields and only audit an existing appointment type', async () => {
  const mock = mockPool();
  const controller = new ReminderSettingsController();
  const rule = { type_id: 'exam' };
  const input = { email: true, sms: false, lead_minutes: 60, template: ' Upcoming visit ' };
  mock.direct.rows([rule]);
  await expect(controller.list()).resolves.toEqual([rule]);
  expect(mock.direct.query.mock.calls[0]?.[1]).toContain(defaultConfirmation.confirmation_template);
  mock.rows([]);
  mock.rows([rule]);
  mock.rows([audit]);
  await expect(controller.update(staff(), ' exam ', input)).resolves.toEqual(rule);
  expect(mock.query.mock.calls[1]?.[1]).toEqual([...scope, 'exam', true, false, 60, 'Upcoming visit',
    false, false, 0, defaultConfirmation.confirmation_template, false, false, 1440, defaultProcedureReminders.pre_op_template,
    false, false, 720, defaultProcedureReminders.fasting_template]);
  expect(mock.query.mock.calls[2]?.[1]).toContain('reminder.rule.updated');
  expect(() => controller.update(staff(), 'exam', { ...input, lead_minutes: 0 })).toThrow('must be at least 1');
  await expect(controller.update(staff(), 'missing', input)).rejects.toThrow('Appointment type not found.');
});

test('clinical tasks filter statuses and assigned staff separately', async () => {
  const mock = mockPool();
  const controller = new ClinicalTasksController();
  for (const [status, mine, sql, params] of [
    ['open', 'false', 'k.completed_at IS NULL ORDER BY', scope],
    ['completed', 'false', 'k.completed_at IS NOT NULL ORDER BY', scope],
    ['overdue', 'true', 'AND k.assignee_id=$3', [...scope, staffId]],
  ] as const) {
    const task = { id: recordId, title: status };
    mock.rows([]);
    mock.rows([task]);
    mock.rows([]);
    await expect(controller.list(staff(), status, mine)).resolves.toEqual([task]);
    expect(mock.query.mock.calls.at(-2)).toEqual([expect.stringContaining(sql), params]);
    if (status === 'overdue') expect(mock.query.mock.calls.at(-2)?.[0]).toContain('AND k.due_on <');
  }
});

test('clinical task visit and creation honor eligible staff, applying grants and revokes', async () => {
  const mock = mockPool();
  const controller = new ClinicalTasksController();
  const visit = { id: relatedId, patient: 'Pip' } as Awaited<ReturnType<typeof documentVisit>>;
  vi.mocked(documentVisit).mockResolvedValue(visit);
  const roster = [{ id: staffId, name: 'Admin', role: 'admin', effect: null },
    { id: relatedId, name: 'Granted', role: 'receptionist', effect: 'grant' },
    { id: recordId, name: 'Revoked', role: 'technician', effect: 'revoke' }];
  const task = { id: recordId, title: 'Review' };
  const input = { title: ' Review ', assignee_id: relatedId, due_on: '2026-01-05' };
  mock.rows([]);
  mock.rows(roster);
  mock.rows([task]);
  mock.rows([]);
  await expect(controller.visit(recordId)).resolves.toEqual({
    patient: 'Pip', staff: [{ id: staffId, name: 'Admin' }, { id: relatedId, name: 'Granted' }], tasks: [task],
  });
  mock.rows([]);
  mock.rows(roster);
  mock.rows([task]);
  mock.rows([audit]);
  mock.rows([task]);
  mock.rows([]);
  await expect(controller.create(staff(), recordId, input)).resolves.toEqual(task);
  expect(mock.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO clinical.staff_task'),
    [...scope, relatedId, 'Review', '', relatedId, input.due_on, staffId]);
  mock.rows([]);
  mock.rows(roster);
  await expect(controller.create(staff(), recordId, { ...input, assignee_id: recordId })).rejects.toThrow('Choose an active staff member');
});

test('clinical task completion is idempotent and reports missing tasks', async () => {
  const mock = mockPool();
  const controller = new ClinicalTasksController();
  const task = { id: recordId, completed_at: '2026-01-05' };
  for (const count of [1, 0]) {
    mock.rows([]);
    mock.rows([], count);
    mock.rows([task]);
    if (count) mock.rows([audit]);
    mock.rows([]);
    await expect(controller.complete(staff(), recordId, { completed: true })).resolves.toEqual(task);
  }
  expect(mock.query.mock.calls.filter(([, params]) => params?.includes('clinical_task.completed'))).toHaveLength(1);
  await expect(controller.complete(staff(), recordId, { completed: true })).rejects.toThrow('Staff task not found.');
});

test('species and breed lists and mutations use tenant scope and audit each change', async () => {
  const mock = mockPool();
  const controller = new SpeciesController();
  const species = { id: recordId, name: 'Parrot' }, breed = { id: relatedId, name: 'Macaw' };
  mock.direct.rows([species]);
  await expect(controller.list()).resolves.toEqual([species]);
  await expect(controller.manage()).resolves.toEqual([]);
  expect(mock.direct.query.mock.calls.map(([, params]) => params)).toEqual([[tenant, false], [tenant, true]]);
  for (const [action, row, run] of [
    ['species.created', species, () => controller.addSpecies(staff(), { name: ' Parrot ', category: 'avian' })],
    ['species.updated', species, () => controller.editSpecies(staff(), recordId, { active: false })],
    ['breed.created', breed, () => controller.addBreed(staff(), recordId, { name: 'Macaw' })],
    ['breed.updated', breed, () => controller.editBreed(staff(), recordId, relatedId, { sort_order: 10 })],
  ] as const) {
    mock.rows([]);
    if (row === breed) mock.rows([species]);
    mock.rows([row]);
    mock.rows([audit]);
    mock.rows([]);
    await expect(run()).resolves.toEqual(row);
    expect(mock.query.mock.calls.at(-2)?.[1]).toContain(action);
  }
});

test('species translates duplicate names and propagates missing or invalid records', async () => {
  const mock = mockPool();
  const controller = new SpeciesController();
  mock.rows([]);
  mock.query.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: '23505' }));
  await expect(controller.addSpecies(staff(), { name: 'Parrot', category: 'avian' })).rejects.toThrow('This name already exists');
  await expect(controller.editSpecies(staff(), recordId, { active: false })).rejects.toThrow('Species not found');
  await expect(controller.addBreed(staff(), recordId, { name: 'Macaw' })).rejects.toThrow('Species not found');
  mock.rows([]);
  mock.rows([{ id: recordId }]);
  await expect(controller.editBreed(staff(), recordId, relatedId, { active: false })).rejects.toThrow('Breed not found');
  await expect(controller.addSpecies(staff(), { name: 'Parrot', category: 'invalid' })).rejects.toMatchObject({ status: 400 });
});
