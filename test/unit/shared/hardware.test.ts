import { expect, test, vi } from 'vitest';
import { createWedgeScanner, parseScaleReading } from '../../../shared/hardware.js';

test.each([
  ['ST,GS,+ 2.5 kg G', 2.5, 'kg', 2.5],
  ['WT: 410 g', 410, 'g', 0.41],
  ['S S 2 LBS', 2, 'lb', 0.90718474],
  ['S 8 oz', 8, 'oz', 0.226796185],
] as const)('parses the stable scale reading %s', (reading, value, unit, weightKg) => {
  const parsed = parseScaleReading(reading);
  expect(parsed).toMatchObject({ value, unit, stable: true });
  expect(parsed?.weightKg).toBeCloseTo(weightKg);
});

test('rejects malformed, nonpositive and overflowing scale readings', () => {
  for (const reading of ['', '-1 kg', '0 g', '1', 'US,2 kg', '2 stones', '9'.repeat(400) + ' kg', '0.' + '0'.repeat(322) + '5 g'])
    expect(parseScaleReading(reading)).toBeNull();
});

function wedge() {
  const onScan = vi.fn();
  const scanner = createWedgeScanner(onScan);
  let timeStamp = 0;
  const key = (key: string, delay = 5, flags: Partial<Parameters<typeof scanner>[0]> = {}, typing = false) => {
    timeStamp += delay;
    return scanner({ key, timeStamp, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, repeat: false, ...flags }, typing);
  };
  return { key, text: (text: string) => [...text].forEach(char => key(char)), onScan };
}

test('a rapid printable burst is trimmed and delivered once at its terminator', () => {
  const { key, text, onScan } = wedge();
  text(' Ab');
  expect(key('Shift')).toBe(false);
  text('C4 ');
  expect(key('Tab')).toBe(true);
  expect(onScan).toHaveBeenCalledExactlyOnceWith('AbC4');
  expect(key('Enter')).toBe(false);
});

test('slow, short, oversized and interrupted input does not produce scans', () => {
  const { key, text, onScan } = wedge();
  text('ABC');
  expect(key('Enter')).toBe(false);
  text('ABCD');
  expect(key('Enter', 50)).toBe(false);
  text('X'.repeat(102));
  expect(key('Enter')).toBe(false);
  for (const flags of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { isComposing: true }, { repeat: true }]) {
    text('ABCD');
    key('E', 5, flags);
    expect(key('Enter')).toBe(false);
  }
  text('ABCD');
  key('E', 5, {}, true);
  expect(key('Enter')).toBe(false);
  text('ABCD');
  key('Backspace');
  expect(key('Enter')).toBe(false);
  text('ABCD');
  key('E', 50);
  expect(key('Enter')).toBe(false);
  expect(onScan).not.toHaveBeenCalled();
});
