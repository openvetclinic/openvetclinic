import { afterEach, expect, test, vi } from 'vitest';
import { CoverageRulesController, evaluateCoverage, loadCoverageRules, weekdayIndex } from '../../../server/coverage-rules.js';
import { scope } from '../../../server/db.js';
import { mockPool, recordId, staff } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const rule = { id: recordId, name: 'Monday', weekdays: [0], min_doctors: 1, min_technicians: 2, min_kennel: 0,
  skill_requirements: [{ skill: 'first aid', min_count: 2 }, { skill: 'surgery', min_count: 1 }], active: true };

test('coverage uses weekday rules, skill counts and deduplicated warnings, with default staffing otherwise', () => {
  const counts = { doctors: 0, technicians: 0, kennel: 0, skills: new Map([['first aid', 1]]) };
  expect(weekdayIndex('2026-01-04')).toBe(6);
  expect(evaluateCoverage('2026-01-04', [rule], counts)).toEqual({
    warnings: ['No veterinarian scheduled', 'No technician scheduled'], rule_alerts: [],
  });
  const result = evaluateCoverage('2026-01-05', [rule, { ...rule, name: 'Also Monday' }], counts);
  expect(result.warnings).toEqual(['No veterinarian scheduled', 'Needs at least 2 technicians (scheduled: 0)',
    'Needs at least 2 staff with skill: first aid (scheduled: 1)', 'Needs at least 1 staff with skill: surgery (scheduled: 0)']);
  expect(result.rule_alerts).toHaveLength(8);
  expect(result.rule_alerts[0]).toEqual({ rule_id: recordId, rule_name: rule.name, message: result.warnings[0] });
});

test('rule management normalizes weekdays and skills, merges updates, and rejects missing rules', async () => {
  const db = mockPool();
  const controller = new CoverageRulesController();
  const user = staff();
  await expect(controller.list()).resolves.toEqual({ rules: [] });
  db.direct.rows([rule]);
  await expect(loadCoverageRules(true)).resolves.toMatchObject({ rows: [rule] });
  expect(db.direct.query.mock.lastCall?.[1]).toEqual([...scope, true]);
  db.rows([]); db.rows([rule]); db.rows([rule]);
  await expect(controller.create(user, { name: ' Monday ', weekdays: [5, 0, 5], skill_requirements: [{ skill: ' First   AID ', min_count: 2 }] }))
    .resolves.toEqual(rule);
  expect(db.query.mock.calls[1]?.[1]).toEqual([...scope, 'Monday', [0, 5], 0, 0, 0, '[{"skill":"first aid","min_count":2}]', true]);
  await expect(controller.create(user, { name: 'Monday', weekdays: [0], skill_requirements: [
    { skill: 'First Aid', min_count: 1 }, { skill: 'first aid', min_count: 2 },
  ] })).rejects.toThrow('Each skill must be listed only once');
  db.rows([]); db.rows([rule]); db.rows([{ ...rule, active: false }]); db.rows([rule]);
  await expect(controller.update(user, recordId, { active: false })).resolves.toMatchObject({ active: false });
  expect(db.query.mock.calls.at(-3)?.[1]).toContain('Monday');
  db.rows([]); db.rows([rule]); db.rows([rule]);
  await expect(controller.remove(user, recordId)).resolves.toEqual({ deleted: true });
  await expect(controller.remove(user, recordId)).rejects.toThrow('Coverage rule not found');
});
