import { afterEach, expect, test, vi } from 'vitest';
import { ROLE_TOURS } from '../../../shared/onboarding.js';
import { PERMISSIONS } from '../../../shared/rbac.js';
import { scope } from '../../../server/db.js';
import { OnboardingController } from '../../../server/onboarding.js';
import { mockPool, recordId, staff, staffId } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const clinician = staff({ role: 'receptionist', permissions: ['appointments.read', 'billing.write', 'clients.read'] });
const tour = ROLE_TOURS.find(tour => tour.role === clinician.role)!;
const completed = tour.steps.map((_, i) => i);
const start = { status: 'in_progress', current_step_index: 0, completed_steps: [] };
const end = { status: 'completed', current_step_index: completed.length - 1, completed_steps: completed };

test('onboarding returns available tours and only requests progress for those tours', async () => {
  const mock = mockPool();
  const controller = new OnboardingController();
  mock.direct.rows([{ tour_id: tour.id, ...start }]);
  await expect(controller.tours(clinician)).resolves.toMatchObject({ tours: [tour], progress: [{ tour_id: tour.id, ...start }] });
  expect(mock.direct.query.mock.calls[0]?.[1]).toEqual([...scope, staffId, [tour.id]]);
  await expect(controller.tours(staff({ role: 'receptionist' }))).resolves.toMatchObject({ tours: [], progress: [] });
  await expect(controller.tours(staff({ permissions: PERMISSIONS }))).resolves.toMatchObject({ tours: ROLE_TOURS });
});

test('onboarding rejects unavailable tours, skipped steps, out-of-range steps and incomplete completions', () => {
  const controller = new OnboardingController();
  expect(() => controller.save(clinician, 'unavailable', start)).toThrow('Tour not available.');
  for (const input of [{ ...start, current_step_index: completed.length }, { ...start, completed_steps: [1] },
    { ...start, current_step_index: 2 }, { ...start, completed_steps: completed },
    { ...end, current_step_index: 0 }, { ...end, completed_steps: [] }]) {
    expect(() => controller.save(clinician, tour.id, input)).toThrow('Tour step progress is invalid.');
  }
});

test('onboarding audits first completions, and completed tours can only be reopened by reset', async () => {
  const mock = mockPool();
  const controller = new OnboardingController();
  for (const prior of [[], [{ status: 'completed' }]]) {
    mock.rows([]);
    mock.rows([]);
    mock.rows(prior);
    mock.rows([{ tour_id: tour.id, ...end }]);
    if (!prior.length) mock.rows([{ id: recordId }]);
    mock.rows([]);
    await expect(controller.save(clinician, tour.id, end)).resolves.toMatchObject(end);
  }
  expect(mock.query.mock.calls.filter(([, params]) => params?.includes('onboarding.tour.completed'))).toHaveLength(1);
  mock.rows([]);
  mock.rows([]);
  mock.rows([{ status: 'completed' }]);
  await expect(controller.save(clinician, tour.id, start)).rejects.toThrow('Reset the completed tour');
  mock.rows([]);
  mock.rows([]);
  mock.rows([{ status: 'completed' }]);
  mock.rows([{ tour_id: tour.id, ...start }]);
  await expect(controller.reset(clinician, tour.id)).resolves.toMatchObject(start);
  expect(mock.query.mock.calls.at(-2)?.[1]).toEqual([...scope, staffId, tour.id, clinician.role, 'in_progress', 0, '[]', true]);
});

test('onboarding team summary counts active staff and their own tour statuses only', async () => {
  const mock = mockPool().direct;
  const roles = ['completed', 'in_progress', 'dismissed'] as const;
  const members = [...roles.map(status => ({ role: clinician.role, active: true, progress: [{ tour_id: tour.id, status }] })),
    { role: clinician.role, active: true, progress: [] }, { role: clinician.role, active: false, progress: [] }];
  mock.rows(members);
  const controller = new OnboardingController();
  await expect(controller.teamProgress(staff())).resolves.toEqual({ staff: members,
    summary: { staff_count: 4, completed_count: 1, in_progress_count: 1, dismissed_count: 1, not_started_count: 1 },
  });
  await expect(controller.teamProgress(staff())).resolves.toMatchObject({ summary: { staff_count: 0 } });
});
