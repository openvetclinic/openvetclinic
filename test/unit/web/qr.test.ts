import { expect, test } from 'vitest';
import { qrSvgPath } from '../../../web/qr.js';

test.each([[0, 57], [192, 57], [193, 65], [272, 85], [521, 125], [1273, 125]])(
  'QR rendering fits %i bytes into a %i-pixel square with a quiet zone', (bytes, size) => {
    const qr = qrSvgPath('a'.repeat(bytes));
    expect(qr?.size).toBe(size);
    const cells = [...qr!.path.matchAll(/M(\d+),(\d+)h1v1h-1z/g)].map(([, x, y]) => [Number(x), Number(y)]);
    expect(cells.length).toBeGreaterThan(500);
    expect(cells.every(([x, y]) => x >= 4 && y >= 4 && x < size - 4 && y < size - 4)).toBe(true);
    expect(cells).toContainEqual([4, 4]);
    expect(cells).not.toContainEqual([5, 5]);
    expect(cells).toContainEqual([7, 7]);
  },
);

test('QR selection uses UTF-8 byte length and refuses payloads exceeding supported sizes', () => {
  expect(qrSvgPath('é'.repeat(97))?.size).toBe(65);
  expect(qrSvgPath('é'.repeat(637))).toBeNull();
  expect(qrSvgPath('A')?.path).not.toBe(qrSvgPath('B')?.path);
});
