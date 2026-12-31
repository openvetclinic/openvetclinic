import { expect, test } from 'vitest';
import { isReversibleAppointmentMove } from '../../../shared/appointment-undo.js';
import { clinicalAlert } from '../../../shared/clinical-alerts.js';
import { defaultExam, examSystems, hasExamExceptions, photoDataUrl } from '../../../shared/clinical.js';
import { dentalSpeciesFor, teethFor } from '../../../shared/dental-anesthesia.js';
import { clinicalMimeTypes, computeLabFlag, labMeasurement } from '../../../shared/labs.js';
import { amountText, decimalText, drugDisplay, rectalTemperature, speciesKey } from '../../../shared/medication.js';

test('only designated appointment transitions can be reversed', () => {
  for (const state of ['confirmed', 'in_room', 'with_doctor', 'ready_for_checkout'])
    expect(isReversibleAppointmentMove(state)).toBe(true);
  for (const state of ['booked', 'checked_out', 'cancelled', ''])
    expect(isReversibleAppointmentMove(state)).toBe(false);
});

test('exams start normal and distinguish both kinds of exception from missing findings', () => {
  expect(defaultExam).toEqual(Object.fromEntries(Object.keys(examSystems).map(system => [system, 'normal'])));
  const system = Object.keys(examSystems)[0];
  expect(hasExamExceptions(defaultExam)).toBe(false);
  expect(hasExamExceptions({ [system]: 'abnormal' })).toBe(true);
  expect(hasExamExceptions({ [system]: 'not_examined' })).toBe(true);
  expect(hasExamExceptions(null)).toBe(false);
  expect(hasExamExceptions({})).toBe(false);
  expect(photoDataUrl.test('data:image/webp;base64,YQ==')).toBe(true);
  expect(photoDataUrl.test('data:image/svg+xml;base64,YQ==')).toBe(false);
});

test('clinical alerts preserve the rule tier and omit unavailable quick fixes', () => {
  expect(clinicalAlert('allergy', 'Allergy noted', 'Active allergy', 'Review the chart')).toEqual({
    code: 'allergy', title: 'Active chart allergy', tier: 'hard_stop', what: 'Allergy noted',
    why: 'Active allergy', action: 'Review the chart',
  });
  const fix = { label: 'Update dose', patch: { dose: 2 } };
  expect(clinicalAlert('dose_below_minimum', 'Low dose', 'Below reference', 'Review dose', fix))
    .toMatchObject({ tier: 'interruptive_warning', fix });
});

test('canine and feline charts enumerate unique teeth with quadrant and type labels', () => {
  for (const [species, count] of [['canine', 42], ['feline', 30]] as const) {
    const teeth = teethFor(species);
    expect(teeth).toHaveLength(count);
    expect(new Set(teeth.map(tooth => tooth.number)).size).toBe(count);
    expect(teeth[0]).toEqual({ number: 101, quadrant: 'Upper right', type: 'Incisor', label: '101 · Incisor' });
    expect(new Set(teeth.map(tooth => tooth.type))).toEqual(new Set(['Incisor', 'Canine', 'Premolar', 'Molar']));
  }
  expect(dentalSpeciesFor(' DOG ')).toBe('canine');
  expect(dentalSpeciesFor('Canine')).toBe('canine');
  expect(dentalSpeciesFor(' CAT ')).toBe('feline');
  expect(dentalSpeciesFor('Feline')).toBe('feline');
  expect(dentalSpeciesFor('rabbit')).toBeNull();
});

test('lab flags honor abnormal reported values and treat thresholds as inclusive', () => {
  expect(computeLabFlag(1, 2, 4, 'normal')).toBe('low');
  expect(computeLabFlag(5, 2, 4)).toBe('high');
  expect(computeLabFlag(2, 2, 4)).toBe('normal');
  expect(computeLabFlag(4, 2, 4)).toBe('normal');
  expect(computeLabFlag(1, null, null)).toBe('normal');
  expect(computeLabFlag(null, 2, 4)).toBe('normal');
  expect(computeLabFlag(3, 2, 4, 'critical_high')).toBe('critical_high');
});

test('lab measurements preserve useful comments and clinical attachment types', () => {
  expect(labMeasurement(null, 'Negative', '')).toBe('Negative');
  expect(labMeasurement(3, '3', 'mmol/L')).toBe('3 mmol/L');
  expect(labMeasurement(3, 'Manual verification', 'mmol/L')).toBe('3 mmol/L (Manual verification)');
  expect(labMeasurement(0, '', '')).toBe('0');
  expect(clinicalMimeTypes).toContain('application/dicom');
  expect(clinicalMimeTypes).toContain('application/pdf');
});

test('medication labels normalize decimal amounts and distinguish lookalike names', () => {
  expect(decimalText('0002.5000')).toBe('2.5');
  expect(decimalText('.000')).toBe('0');
  expect(amountText(0.000003, 'g')).toBe('0.000003 g');
  expect(drugDisplay('Dopamine / DOBUTAMINE 5mg')).toBe('DOPamine / DOBUTamine 5mg');
  expect(drugDisplay('dopaminergic compound')).toBe('dopaminergic compound');
});

test('temperature guidance recognizes aliases without inventing a range for other species', () => {
  expect(rectalTemperature(' Canine ')).toEqual([37.5, 39.2]);
  expect(rectalTemperature('FELINE')).toEqual([38.1, 39.2]);
  expect(rectalTemperature('Lagomorph')).toEqual([38.6, 40.1]);
  expect(speciesKey(' Parrot ')).toBe('parrot');
  expect(rectalTemperature('')).toBeUndefined();
  expect(rectalTemperature('constructor')).toBeUndefined();
});
