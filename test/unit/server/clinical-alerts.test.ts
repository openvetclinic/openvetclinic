import { afterEach, expect, test, vi } from 'vitest';
import { alertRules, type AlertCode, type ClinicalAlert } from '../../../shared/clinical-alerts.js';
import { applyAlertRules, ClinicalAlertsController, recordAlert } from '../../../server/clinical-alerts.js';
import { scope } from '../../../server/db.js';
import { mockClient, mockPool, recordId, relatedId, staff, staffId } from './mocks.js';

afterEach(() => vi.restoreAllMocks());
const controller = new ClinicalAlertsController();
const alert = (code: AlertCode): ClinicalAlert => ({ code, ...alertRules[code], what: '', why: '', action: '' });
const configured = { alert_code: 'dose_below_minimum', status: 'retuned', tier_override: 'passive_info', tuning_note: 'Reviewed' };
const context = { actor: staffId, patientId: recordId, source: 'prescription' } as const;
const row = { id: relatedId };

test('alert rules preserve hard stops, retire warnings and apply configured tiers', async () => {
  const db = mockClient();
  await expect(applyAlertRules(db.db, [])).resolves.toEqual([]);
  db.rows([configured, { ...configured, alert_code: 'allergy', status: 'retired' },
    { ...configured, alert_code: 'nsaid_review', status: 'retired' },
    { ...configured, alert_code: 'no_verified_range', tier_override: null }]);
  await expect(applyAlertRules(db.db, ['dose_below_minimum', 'allergy', 'nsaid_review', 'no_verified_range',
    'dose_range_unverified'].map(code => alert(code as AlertCode)))).resolves.toEqual([
    { ...alert('dose_below_minimum'), status: 'retuned', tier: 'passive_info', tuning_note: 'Reviewed' },
    alert('allergy'), { ...alert('no_verified_range'), status: 'retuned', tuning_note: 'Reviewed' }, alert('dose_range_unverified'),
  ]);
});

test('alert events distinguish previews and audit overrides', async () => {
  const db = mockClient();
  const warning = alert('dose_below_minimum');
  db.rows([row]);
  await recordAlert(db.db, warning, context, 'shown', undefined, true);
  expect(db.query.mock.lastCall?.[1]).toEqual([...scope, warning.code, warning.tier, 'shown', null, recordId, null, 'prescription', staffId, { preview: true }]);
  db.rows([row]); db.rows([row]);
  await recordAlert(db.db, warning, { ...context, appointmentId: relatedId }, 'overridden', 'Reviewed');
  expect(db.query.mock.lastCall?.[1]).toContain('clinical_alert.overridden');
  expect(db.query.mock.lastCall?.[1]).toContain('Reviewed');
});

test('analytics include default rules and count actual warning overrides', async () => {
  const db = mockPool();
  db.rows([]); db.rows([configured]); db.rows([{ ...configured, shown_count: 10, warning_count: 2, overridden_count: 2 }]);
  db.rows([row]);
  const result = await controller.analytics();
  expect(result.recent_overrides).toEqual([row]);
  expect(result.metrics).toContainEqual(expect.objectContaining({ alert_code: 'dose_below_minimum', effective_tier: 'passive_info',
    override_rate: 100, needs_review: true }));
  expect(result.metrics).toContainEqual(expect.objectContaining({ alert_code: 'allergy', status: 'active', override_rate: 0, needs_review: false }));
});

test('rule updates protect hard stops and fixes require a recent applicable event', async () => {
  const db = mockPool();
  const user = staff();
  const input = { status: 'retuned', tier_override: 'passive_info', tuning_note: ' Reviewed ' };
  expect(() => controller.updateRule(user, 'allergy', input)).toThrow('Hard-stop rules');
  expect(() => controller.updateRule(user, 'dose_below_minimum', { ...input, status: 'active' })).toThrow('Only a retuned rule');
  for (const change of [input, { status: 'retired', tuning_note: 'Reviewed' }]) {
    db.rows([]); db.rows([]); db.rows([row]); db.rows([]);
    await expect(controller.updateRule(user, 'dose_below_minimum', change)).resolves.toMatchObject({ tuning_note: 'Reviewed' });
    expect(db.query.mock.calls.at(-3)?.[1]?.[4]).toBe('tier_override' in change ? 'passive_info' : null);
  }
  const fix = { patient_id: recordId, alert_code: 'dose_below_minimum', source: 'prescription', outcome: 'fixed' };
  expect(() => controller.recordFix(user, { ...fix, alert_code: 'allergy' })).toThrow('no automatic fix');
  db.rows([]); db.rows([row]);
  await expect(controller.recordFix(user, fix)).rejects.toThrow('No recent matching clinical alert');
  db.rows([]); db.rows([row]); db.rows([row]); db.rows([{ tier: 'interruptive_warning' }]); db.rows([row]); db.rows([]);
  await expect(controller.recordFix(user, { ...fix, appointment_id: relatedId })).resolves.toEqual({ recorded: true });
  expect(db.query.mock.calls.at(-2)?.[1]?.slice(2, 8)).toEqual(['dose_below_minimum', 'interruptive_warning', 'fixed', null, recordId, relatedId]);
});
