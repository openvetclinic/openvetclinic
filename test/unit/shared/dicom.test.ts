import { expect, test } from 'vitest';
import {
  applyWindow, colorFrame, concatBytes, dicomDate, grayValues, isDicom, jpegGrayValues, parseDicom, valueRange,
  type DicomImage,
} from '../../../shared/dicom.js';
import { dicom } from '../../dicom-fixture.mjs';

const implicit = '1.2.840.10008.1.2';
const explicit = '1.2.840.10008.1.2.1';
const bigEndian = '1.2.840.10008.1.2.2';
const jpegSyntax = '1.2.840.10008.1.2.4.50';
const rleSyntax = '1.2.840.10008.1.2.5';

function element(group: number, tag: number, vr: string, value: string | number) {
  const data = typeof value === 'number'
    ? Uint8Array.of(value & 0xff, value >>> 8)
    : new TextEncoder().encode(value.length % 2 === 0 ? value : value + ' ');
  const head = Buffer.alloc(8);
  head.writeUInt16LE(group, 0);
  head.writeUInt16LE(tag, 2);
  head.write(vr, 4);
  head.writeUInt16LE(data.length, 6);
  return Buffer.concat([head, data]);
}

const image = (options: Partial<DicomImage> = {}): DicomImage => ({
  rows: 1, columns: 2, frames: 1, samples: 1, bitsAllocated: 8, bitsStored: 8, signed: false, littleEndian: true,
  planar: false, photometric: 'MONOCHROME2', slope: 1, intercept: 0, window: null, aspect: 1, ...options,
});

test.each([[implicit, true], [explicit, true], [bigEndian, false]] as const)(
  'reads transfer syntax %s and applies signed rescaling', (syntax, littleEndian) => {
    const options = { syntax, signed: true, pixels: [-100, 0, 100, 300], intercept: -10, spacing: '0.5\\0.25' };
    const input = dicom(options);
    expect(isDicom(input)).toBe(true);
    const parsed = parseDicom(input);
    expect(parsed).toMatchObject({ transferSyntax: syntax, unsupported: '', image: {
      rows: 2, columns: 2, littleEndian, signed: true, aspect: 2, window: { center: 40, width: 400 },
    } });
    expect(parsed.metadata).toEqual(expect.arrayContaining([
      ['Patient name', 'Biscuit Demo'], ['Study date', '2026-03-04'], ['Pixel spacing (mm)', '0.5 × 0.25'],
    ]));
    expect(Array.from(grayValues(parsed.image!, 0))).toEqual([-110, -10, 90, 290]);
  },
);

test('uses implicit little endian without metadata and skips undefined sequences', () => {
  const input = dicom({ syntax: implicit, sequence: true });
  const firstDataElement = 140 + input.readUInt16LE(138);
  const parsed = parseDicom(Buffer.concat([input.subarray(0, 132), input.subarray(firstDataElement)]));
  expect(parsed.transferSyntax).toBe(implicit);
  expect(parsed.metadata).toContainEqual(['Patient name', 'Biscuit Demo']);
  expect(parsed.image?.aspect).toBe(1);
});

test('uses UTF-8 metadata, clamps spacing, and falls back from unusable window and slope values', () => {
  const inputs = [
    element(0x0008, 0x0005, 'CS', 'ISO_IR 192'),
    element(0x0010, 0x0010, 'PN', 'Renée^Pip'),
    element(0x0018, 0x1164, 'DS', '100\\1'),
    element(0x0028, 0x1050, 'DS', '10\\20'),
    element(0x0028, 0x1051, 'DS', '0'),
    element(0x0028, 0x1053, 'DS', '0'),
  ];
  const parsed = parseDicom(Buffer.concat([dicom(), ...inputs]));
  expect(parsed.metadata).toContainEqual(['Patient name', 'Renée Pip']);
  expect(parsed.image).toMatchObject({ aspect: 10, window: null, slope: 1 });
  const narrow = parseDicom(Buffer.concat([dicom(), element(0x0028, 0x0034, 'IS', '1\\100')]));
  expect(narrow.image?.aspect).toBe(0.1);
});

test('reads one JPEG frame and rejects mismatched multiframe fragments', () => {
  const fragment = [0xff, 0xd8, 0xff, 0xd9];
  const options = { syntax: jpegSyntax, fragment };
  const input = dicom(options);
  expect(parseDicom(input).image?.jpeg).toEqual([Uint8Array.from(fragment)]);
  const twoFrames = Buffer.concat([input, element(0x0028, 0x0008, 'IS', '2')]);
  expect(parseDicom(twoFrames)).toMatchObject({ image: null, unsupported: 'This multi-frame JPEG layout is not supported.' });
});

test('rejects malformed inputs, deflated files and deeply nested sequences', () => {
  expect(isDicom(new Uint8Array(132))).toBe(false);
  expect(isDicom(new Uint8Array(150))).toBe(false);
  expect(() => parseDicom(new Uint8Array(150))).toThrow('not a DICOM Part 10 file');
  const input = dicom();
  expect(() => parseDicom(input.subarray(0, input.length - 1))).toThrow('truncated');
  const longHeader = Buffer.from([0xe0, 0x7f, 0x10, 0x00, 0x4f, 0x42, 0, 0]);
  expect(() => parseDicom(Buffer.concat([input, longHeader]))).toThrow('truncated');
  expect(() => parseDicom(dicom({ syntax: '1.2.840.10008.1.2.1.99' }))).toThrow('Deflated DICOM files are not supported');
  const undefinedItem = Buffer.from([0xfe, 0xff, 0x00, 0xe0, 0xff, 0xff, 0xff, 0xff]);
  const undefinedSequence = Buffer.from([8, 0, 0x40, 0x11, 0x53, 0x51, 0, 0, 0xff, 0xff, 0xff, 0xff]);
  expect(() => parseDicom(Buffer.concat([input, undefinedSequence, ...Array<Buffer>(18).fill(undefinedItem)])))
    .toThrow('nested too deeply');
});

test('reports why structurally valid but unsupported images cannot be displayed', () => {
  expect(parseDicom(dicom({ rows: 0 })).unsupported).toMatch(/no image pixel data/);
  expect(parseDicom(dicom({ rows: 8193 })).unsupported).toMatch(/larger than 8192/);
  expect(parseDicom(dicom({ syntax: rleSyntax })).unsupported).toMatch(/compressed transfer syntax/);
  expect(parseDicom(dicom({ pixels: [10] })).unsupported).toMatch(/pixel data is incomplete/);
  for (const field of [
    element(0x0028, 0x0002, 'US', 2), element(0x0028, 0x0100, 'US', 32), element(0x0028, 0x0004, 'CS', 'RGB'),
  ]) {
    expect(parseDicom(Buffer.concat([dicom(), field])).unsupported).toMatch(/pixel format is not supported/);
  }
});

test('converts signed stored bits and offsets into the requested grayscale frame', () => {
  const pixels = Uint8Array.of(1, 2, 15, 7);
  expect(Array.from(grayValues(image({ pixels, frames: 2, signed: true, bitsStored: 4, slope: 2, intercept: 1 }), 1)))
    .toEqual([-1, 15]);
  expect(Array.from(jpegGrayValues(image({ slope: 2, intercept: -10 }), Uint8ClampedArray.of(10, 0, 0, 255, 20, 0, 0, 255))))
    .toEqual([10, 30]);
  expect(valueRange(Float32Array.of(9, 4, 2, 11))).toEqual({ center: 7, width: 10 });
  expect(valueRange(Float32Array.of(4))).toEqual({ center: 4.5, width: 1 });
  expect(Array.from(concatBytes([]))).toEqual([]);
  expect(dicomDate('2026')).toBe('2026');
});

test('windowing clamps pixels outside the range and optionally inverts grayscale', () => {
  const values = Float32Array.of(-5, 1, 2, 3, 10);
  const rgba = new Uint8ClampedArray(20);
  applyWindow(values, 2.5, 3, false, rgba);
  expect(Array.from(rgba)).toEqual([0, 0, 0, 255, 0, 0, 0, 255, 128, 128, 128, 255, 255, 255, 255, 255, 255, 255, 255, 255]);
  applyWindow(values, 2.5, 3, true, rgba);
  expect(Array.from(rgba).filter((_, index) => index % 4 === 0)).toEqual([255, 255, 128, 0, 0]);
});

test('color decoding handles interleaved and planar RGB and transforms YBR to RGB', () => {
  const rgba = new Uint8ClampedArray(8);
  colorFrame(image({ samples: 3, photometric: 'RGB', frames: 2, pixels: Uint8Array.of(0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6) }), 1, rgba);
  expect(Array.from(rgba)).toEqual([1, 2, 3, 255, 4, 5, 6, 255]);
  colorFrame(image({ samples: 3, photometric: 'RGB', planar: true, pixels: Uint8Array.of(1, 4, 2, 5, 3, 6) }), 0, rgba);
  expect(Array.from(rgba)).toEqual([1, 2, 3, 255, 4, 5, 6, 255]);
  colorFrame(image({ samples: 3, photometric: 'YBR_FULL', pixels: Uint8Array.of(80, 128, 128, 100, 128, 228) }), 0, rgba);
  expect(Array.from(rgba)).toEqual([80, 80, 80, 255, 240, 29, 100, 255]);
});
