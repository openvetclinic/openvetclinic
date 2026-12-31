import { describe, expect, test } from 'vitest';
import {
  amount, convertedBundles, defaultDispenseUnit, estimateLineCharged, estimateLines,
  inferClinicalOrderType, isDispenseUnitForKind, proportionalTax, range, variance,
  type Charge, type Estimate, type EstimateLine, type Price,
} from '../../../shared/billing.js';
import { checkoutParts, wellnessAmount, wellnessRedemptions, type WellnessContext } from '../../../shared/wellness.js';

const exam: Price = {
  id: 'fee', code: 'EXAM', description: 'Exam', level: 'standard', effective_on: '2026-01-01',
  unit_price_minor: 1000, minimum_minor: 0, dispensing_minor: 0, discount_bps: 0, tax_bps: 0,
};
const lab: Price = { ...exam, code: 'LAB', description: 'Lab', unit_price_minor: 500 };
const packagePrice: Price = {
  ...exam, code: 'PACKAGE', components: [{ item_id: 'exam', quantity: 1, price: exam }, { item_id: 'lab', quantity: 2, price: lab }],
};
const quote = (item_id: string, price: Price, optional = false): EstimateLine =>
  ({ item_id, price, optional, low_quantity: 1, high_quantity: 2 });
const charge = (item_id: string, price: Price, quantity = 1, estimate_bundle_id?: string, estimate_version = 2): Charge =>
  ({ id: item_id, item_id, price, quantity, estimate_version, estimate_bundle_id });
const estimate: Estimate = {
  version: 2, currency: 'USD', expires_on: '2026-01-31', lines: [quote('package', packagePrice), quote('exam', exam, true)],
  tax_exempt: false, status: 'approved', superseded_by_transfer: false, signer: null, decided_at: null,
  selected_optional: null, decision_source: null,
};

describe('catalog and pricing', () => {
  test('accepts units by kind and chooses the first unit for each kind', () => {
    expect((['service', 'product', 'bundle'] as const).map(defaultDispenseUnit)).toEqual(['visit', 'each', 'bundle']);
    expect(isDispenseUnitForKind('product', 'tablet')).toBe(true);
    expect(isDispenseUnitForKind('service', 'tablet')).toBe(false);
  });

  test.each([['Diagnostic', 'service', 'lab'], ['PHARMACY', 'product', 'prescription'],
    ['Dental', 'bundle', 'procedure'], ['Consultation', 'service', 'service']] as const)(
    'classifies a %s %s as %s', (category, kind, expected) => expect(inferClinicalOrderType(category, kind)).toBe(expected),
  );

  test('applies the fee floor, discount and tax in order, rounding minor units', () => {
    const price = { ...exam, unit_price_minor: 101, minimum_minor: 205, dispensing_minor: 10, discount_bps: 1000, tax_bps: 750 };
    expect(amount(price, 1)).toEqual({ fee_minor: 104, discount_minor: 21, tax_minor: 14, total_minor: 198 });
    expect(amount(price, 3, { taxExempt: true })).toEqual({ fee_minor: 10, discount_minor: 31, tax_minor: 0, total_minor: 282 });
    expect(amount({ ...price, tax_category: 'medical_exempt' }, 1).total_minor).toBe(184);
    expect(amount(price, 0)).toEqual({ fee_minor: 0, discount_minor: 0, tax_minor: 0, total_minor: 0 });
    expect(amount(packagePrice, 2).total_minor).toBe(4000);
    expect(proportionalTax(1, 2, 1)).toBe(1);
    expect(proportionalTax(1, 0, 1)).toBe(0);
  });
});

describe('estimate reconciliation', () => {
  const [bundle, optional] = estimate.lines;
  const examPart = charge('exam', exam, 1, 'package');
  const labPart = charge('lab', lab, 2, 'package');

  test('includes only selected optional items and computes the quote bounds', () => {
    expect(estimateLines(estimate)).toEqual([bundle]);
    expect(estimateLines({ ...estimate, selected_optional: ['exam'] })).toEqual([bundle, optional]);
    expect(range([bundle])).toEqual([2000, 4000]);
    expect(range([])).toEqual([0, 0]);
  });

  test('matches direct charges and complete bundles only at the quoted bundle version', () => {
    expect(estimateLineCharged(optional, 2, [charge('exam', exam)])).toBe(true);
    expect(estimateLineCharged(optional, 2, [examPart])).toBe(false);
    expect(estimateLineCharged(bundle, 2, [examPart])).toBe(false);
    expect(estimateLineCharged(bundle, 3, [examPart, labPart])).toBe(false);
    expect(estimateLineCharged(bundle, 2, [examPart, labPart])).toBe(true);
    expect(convertedBundles(2, estimate.lines, [examPart])).toEqual([
      { item_id: 'package', parts: [{ perBundle: 1, charge: examPart }, { perBundle: 2, charge: undefined }] },
    ]);
  });

  test('reconciles expanded bundle lines and flags off-quote work', () => {
    expect(variance(estimate, [examPart, labPart], [])).toEqual({
      low: 2000, high: 4000, actual: 2000, custom_total: 0, custom_count: 0, overage: false,
      items: [
        { code: 'EXAM', quantity: 1, actual: 1000, low: 1000, high: 2000, low_quantity: 1, high_quantity: 2 },
        { code: 'LAB', quantity: 2, actual: 1000, low: 1000, high: 2000, low_quantity: 2, high_quantity: 4 },
      ],
    });
    expect(variance(estimate, [charge('lab', lab)], []).overage).toBe(true);
    expect(variance(estimate, [], [{ quantity: 2, unit_price_minor: 100 }])).toMatchObject({
      actual: 200, custom_total: 200, custom_count: 1, overage: true,
    });
    expect(variance(estimate, [], []).overage).toBe(false);
  });
});

describe('wellness coverage', () => {
  const plan: WellnessContext = { enrollment_id: 'member', name: 'Plan', services: [
    { item_id: 'exam', description: exam.description, quantity: 2, remaining: 2 },
    { item_id: 'free', description: 'Free service', quantity: 1, remaining: 1 },
  ] };

  test('expands charges into component positions and quantities', () => {
    expect(checkoutParts(charge('package', packagePrice, 2))).toEqual([
      { item_id: 'exam', price: exam, quantity: 2, component: 0 },
      { item_id: 'lab', price: lab, quantity: 4, component: 1 },
    ]);
    expect(checkoutParts(charge('exam', exam, 2))).toEqual([{ item_id: 'exam', price: exam, quantity: 2, component: 0 }]);
  });

  test('recalculates tax on unpaid units and reports the actual savings', () => {
    const taxed = { ...exam, tax_bps: 1000 };
    expect(wellnessAmount(taxed, 2, 1, false)).toEqual({
      fee_minor: 0, discount_minor: 1000, tax_minor: 100, total_minor: 1100, savings_minor: 1100,
    });
    expect(wellnessAmount(taxed, 2, 0, false)).toMatchObject({ total_minor: 2200, savings_minor: 0 });
  });

  test('shares the available units across charges and skips zero savings', () => {
    expect(wellnessRedemptions(plan, [charge('package', packagePrice), charge('exam', exam, 3),
      charge('free', { ...exam, unit_price_minor: 0 })], false)).toEqual([
      { charge_id: 'package', component: 0, quantity: 1, description: 'Exam', savings_minor: 1000 },
      { charge_id: 'exam', component: 0, quantity: 1, description: 'Exam', savings_minor: 1000 },
    ]);
    expect(wellnessRedemptions(plan, [], false)).toEqual([]);
  });
});
