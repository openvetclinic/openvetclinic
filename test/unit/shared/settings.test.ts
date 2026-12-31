import { expect, expectTypeOf, test } from 'vitest';
import { AI_SCRIBE_PROVIDERS, AI_SCRIBE_PROVIDER_META } from '../../../shared/ai-scribe.js';
import { agingBuckets, agingLabels, collectionsChannels, lateFeeTypes, paymentPlanCadences } from '../../../shared/ar.js';
import type { BackupRun, BackupStatus, RecoveryDrill } from '../../../shared/backups.js';
import { contrastRatio, DEFAULT_BRANDING, LOGO_DATA_URL_RE, validateBrandingContrast } from '../../../shared/branding.js';
import { importFields, importFiles, importRecordKinds } from '../../../shared/clinic-import.js';
import { imagingModalities } from '../../../shared/imaging.js';
import { claimStatuses, claimTransitions } from '../../../shared/insurance.js';
import { supportedCurrency, supportedLocale, supportedTimeZone } from '../../../shared/localization.js';
import { defaultProcedureReminders, defaultReminder, renderReminder } from '../../../shared/reminders.js';
import { formatWeight, isWeightWarning, kgToLb, lbToKg, parseWeight, parseWeightInUnit, weightDeviation } from '../../../shared/weight.js';

test('only compatible AI providers may configure their endpoint URL', () => {
  expect(Object.keys(AI_SCRIBE_PROVIDER_META)).toEqual([...AI_SCRIBE_PROVIDERS]);
  expect(AI_SCRIBE_PROVIDERS.filter(provider => AI_SCRIBE_PROVIDER_META[provider].customUrlEditable)).toEqual(['openai_compatible']);
  for (const provider of AI_SCRIBE_PROVIDERS) {
    const meta = AI_SCRIBE_PROVIDER_META[provider];
    expect(new URL(meta.defaultBaseUrl).protocol).toBe('https:');
    expect(meta.defaultModel).not.toBe('');
  }
});

test('the backup status contract exposes typed run and recovery drill records', () => {
  expectTypeOf<BackupStatus['latest_backup']>().toEqualTypeOf<BackupRun | null>();
  expectTypeOf<BackupStatus['latest_drill']>().toEqualTypeOf<RecoveryDrill | null>();
  expectTypeOf<BackupStatus['recovery_hold']>().toEqualTypeOf<boolean>();
});

test('aging bucket labels correspond to ledger codes and collection settings are distinct', () => {
  expect(agingLabels.map(label => label.replace(' days', '').replace('–', '-'))).toEqual([...agingBuckets]);
  expect(collectionsChannels).toEqual(['phone', 'email', 'letter', 'note']);
  expect(paymentPlanCadences).toEqual(['weekly', 'biweekly', 'monthly']);
  expect(lateFeeTypes).toEqual(['flat', 'percent']);
});

test('cutover CSV schemas all require a source identifier and have no duplicate columns', () => {
  expect(importFiles).toEqual(['clients', 'patients', 'catalog', 'opening_balances', 'appointments', 'reminders']);
  expect(Object.keys(importRecordKinds)).toEqual(importFiles);
  for (const name of importFiles) {
    const { required, optional } = importFields[name];
    expect(required).toContain('source_id');
    expect(new Set([...required, ...optional]).size).toBe(required.length + optional.length);
  }
});

test('common imaging modalities have a clinical display label', () => {
  expect(imagingModalities).toMatchObject({ DX: 'Digital radiograph', IO: 'Dental radiograph', US: 'Ultrasound', OT: 'Other' });
});

test('insurance requires submission and approval before payment and permits resubmission after denial', () => {
  expect(Object.keys(claimTransitions)).toEqual([...claimStatuses]);
  expect(claimTransitions).toEqual({
    draft: ['submitted'], submitted: ['approved', 'denied'], approved: ['paid'], denied: ['submitted'], paid: [],
  });
});

test('validates locales, two-fraction-digit currencies and named time zones', () => {
  expect(supportedLocale('en-GB')).toBe(true);
  expect(supportedLocale('zz-ZZ')).toBe(false);
  expect(supportedLocale('en_US')).toBe(false);
  expect(supportedCurrency('USD')).toBe(true);
  expect(supportedCurrency('JPY')).toBe(false);
  expect(supportedCurrency('ZZZ')).toBe(false);
  expect(supportedTimeZone('America/Chicago')).toBe(true);
  expect(supportedTimeZone('+05:00')).toBe(false);
  expect(supportedTimeZone('America/Nowhere')).toBe(false);
});

test('branding checks contrast pairs and only accepts supported image logo URLs', () => {
  expect(contrastRatio('#000000', '#ffffff')).toBe(21);
  expect(contrastRatio('#0a0a0a', '#0a0a0a')).toBe(1);
  expect(validateBrandingContrast(DEFAULT_BRANDING).map(check => check.passes)).toEqual([true, true, true]);
  expect(validateBrandingContrast({ sidebar_color: '#ffffff', primary_color: '#000000', accent_color: '#eeeeee' })
    .map(check => check.passes)).toEqual([false, false, true]);
  expect(LOGO_DATA_URL_RE.test('data:image/gif;base64,YQ==')).toBe(true);
  expect(LOGO_DATA_URL_RE.test('https://example.test/logo.png')).toBe(false);
});

test('reminders replace supported tokens, preserving unknown tokens and legitimate zero values', () => {
  const details = { clinic: 'Willow', date: 'Tuesday', time: '09:00', patient: 'Pip', drop_off: '08:00', fasting_hours: 0 };
  expect(renderReminder(defaultReminder.template, details))
    .toBe('Reminder from Willow: You have a veterinary appointment on Tuesday at 09:00.');
  expect(renderReminder(defaultProcedureReminders.fasting_template, details))
    .toBe('Willow: Follow the clinic instructions for Pip to fast for 0 hours before drop-off at 08:00 on Tuesday.');
  expect(renderReminder('{pick_up}|{pre_op_instructions}|{unknown}', { ...details, pick_up: null })).toBe('||{unknown}');
  expect(renderReminder('', details)).toBe('');
});

test('weight parsing and display respect locale, accuracy and allowed bounds', () => {
  expect(kgToLb(0.45359237)).toBeCloseTo(1);
  expect(lbToKg(1)).toBeCloseTo(0.45359237);
  expect(formatWeight(2.5, 'kg', 'de-DE')).toBe('2,5 kg (5,512 lb)');
  expect(formatWeight(2.5, 'lb')).toBe('5.512 lb (2.5 kg)');
  expect(parseWeightInUnit(' 2,5 ', 'kg')).toBe(2.5);
  expect(parseWeightInUnit('2,5', 'lb')).toBe(1.134);
  expect(parseWeightInUnit('abc', 'lb')).toBeNull();
  expect(parseWeightInUnit('0', 'lb')).toBeNull();
  expect(parseWeightInUnit('99999', 'lb')).toBeNull();
  expect(parseWeight('.001')).toBe(0.001);
  expect(parseWeight(9999)).toBe(9999);
  for (const invalid of ['', '-1', '0', '1.0001', '9999.001']) expect(parseWeight(invalid)).toBeNull();
});

test('the weight warning starts strictly above a ten percent change', () => {
  expect(weightDeviation(11, 10)).toBe(10);
  expect(isWeightWarning(11, 10)).toBe(false);
  expect(isWeightWarning(11.001, 10)).toBe(true);
  expect(isWeightWarning(8.999, 10)).toBe(true);
});
