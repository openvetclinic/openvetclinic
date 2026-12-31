// @vitest-environment jsdom
import { expect, test, vi } from 'vitest';
import { parseDicom } from '../../../shared/dicom.js';
import { api } from '../../../web/api.js';
import { DicomViewer } from '../../../web/dicom-viewer.js';
import { Alert, Badge, ClinicalAlertList, Dialog, Empty, initials, LoadingSkeleton, PatientBanner, PetIcon, RoleBadge, SkipLink } from '../../../web/ui.js';
import { day } from './batch-fixtures.js';
import { button, click, fireEvent, get, mockFetch, render, settle } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
vi.mock(import('../../../shared/dicom.js'), async original => ({ ...await original(), parseDicom: vi.fn(),
  grayValues: () => Float32Array.of(0, 40), colorFrame: (_image: unknown, _i: number, out: Uint8ClampedArray) => out.set([10,20,30,255]),
  jpegGrayValues: () => Float32Array.of(0, 40),
}));
const request = vi.mocked(api);
const parse = vi.mocked(parseDicom);

test.each([['gray', 1, false], ['color', 3, false], ['JPEG gray', 1, true], ['JPEG color', 3, true]])('DICOM renders %s frames and handles image controls', async (_, samples, jpeg) => {
  const image = { rows: 1, columns: 2, samples, frames: 2, aspect: 2, photometric: 'MONOCHROME1',
    ...(jpeg ? { jpeg: [Uint8Array.of(1), Uint8Array.of(2)] } : { window: { width: 40, center: 20 } }) };
  parse.mockReturnValueOnce({ image, metadata: [['Modality','DX']] } as never);
  const drawImage = vi.fn(), putImageData = vi.fn();
  class Pixels {
    data: Uint8ClampedArray;
    constructor(public width: number, public height: number) { this.data = new Uint8ClampedArray(width * height * 4); }
  }
  class Offscreen {
    getContext() { return { drawImage, putImageData, getImageData: () => new Pixels(2, 1) }; }
  }
  vi.stubGlobal('ImageData', Pixels);
  vi.stubGlobal('OffscreenCanvas', Offscreen);
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 2, height: 1 })));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return { canvas: this, drawImage } as never;
  });
  const fetch = mockFetch().mockResolvedValueOnce({ ok: true, arrayBuffer: async () => Uint8Array.of(1).buffer } as Response);
  const view = render(<DicomViewer url="/image.dcm" />);
  expect(view.container.textContent).toContain('Loading DICOM image');
  await settle();
  expect(fetch.mock.lastCall?.[1]).toMatchObject({ credentials: 'same-origin' });
  expect(view.container.textContent).toContain('DX');
  expect(putImageData).toHaveBeenCalled();
  expect(get<HTMLCanvasElement>(view.container, 'canvas').height).toBe(2);
  expect(button(view.container, 'Window/level').disabled).toBe(samples === 3);
  const press = (name: string) => click(button(view.container, name));
  await press('Zoom in'); await press('Zoom out');
  const stage = get<HTMLElement>(view.container, '.dicom-stage');
  stage.setPointerCapture = vi.fn();
  await fireEvent(stage, new WheelEvent('wheel', { deltaY: -1, cancelable: true }));
  await fireEvent(stage, new WheelEvent('wheel', { deltaY: 1, cancelable: true }));
  const pointer = (type: string, x: number, y: number) => fireEvent(stage, new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
  await pointer('pointermove', 0, 0); await pointer('pointerdown', 2, 3); await pointer('pointermove', 8, 9); await pointer('pointerup', 8, 9);
  await press('Pan');
  await pointer('pointerdown', 0, 0); await pointer('pointermove', 4, 5); await pointer('pointercancel', 4, 5);
  expect(get(view.container, 'canvas').getAttribute('style')).toContain('translate(4px, 5px)');
  await press('Invert'); await press('Reset'); await press('Window/level');
  expect(view.container.textContent).toContain('Zoom 100%');
  if(samples===1) {
    const [width,level]=view.container.querySelectorAll<HTMLInputElement>('.dicom-sliders input');
    const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!;
    set.call(width,'60'); await fireEvent(width,new Event('input',{bubbles:true}));
    set.call(level,'25'); await fireEvent(level,new Event('input',{bubbles:true}));
    expect(view.container.textContent).toContain('Window 60 · Level 25');
  }
  const frame = [...view.container.querySelectorAll<HTMLInputElement>('input')].at(-1)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(frame, '1');
  await fireEvent(frame, new Event('input', { bubbles: true }));
  expect(view.container.textContent).toContain('Frame 2 of 2');
});

test('DICOM distinguishes transport, unsupported metadata, and decode errors', async () => {
  parse.mockReturnValueOnce({ unsupported: 'Unsupported syntax', metadata: [['Modality','CT']] } as never)
    .mockReturnValueOnce({ metadata: [], image: { jpeg: [Uint8Array.of(1)], frames: 1 } } as never);
  const raw = { ok: true, arrayBuffer: async () => new ArrayBuffer(1) } as Response;
  vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValueOnce(new Error('Invalid image')));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  mockFetch().mockResolvedValueOnce({ ok: false, json: async () => ({ message: 'Access denied' }) } as Response)
    .mockResolvedValueOnce(raw).mockResolvedValueOnce(raw);
  const view = render(<DicomViewer url="/denied" />);
  await settle(); expect(view.container.textContent).toContain('Access denied');
  view.rerender(<DicomViewer url="/unsupported" />);
  await settle(); expect(view.container.textContent).toContain('Unsupported syntax');
  view.rerender(<DicomViewer url="/corrupt" />);
  await settle(); expect(view.container.textContent).toContain('could not be decoded');
});

test('UI primitives label dialogs and status, focus landmarks and dispatch clinical fixes', async () => {
  const alert = { code: 'a', tier: 'interruptive_warning', title: 'Check', what: 'Weight', why: 'Dose', action: 'Recheck', fix: { label: 'Review' } } as const;
  const close = vi.fn(), fix = vi.fn(), reason = vi.fn();
  function Screen({ hard = false }: { hard?: boolean }) {
    return <><SkipLink /><main id="main-content" tabIndex={-1}><Empty>No rows</Empty><Badge status="checked_in" />
      <RoleBadge role="admin" /><PetIcon species="dog" /><PetIcon species="cat" /><PetIcon species="bird" /><Alert error="" />
      <LoadingSkeleton label="Pending" /><Dialog title="Details" hint="Choose carefully" onClose={close}>
        <ClinicalAlertList alerts={[alert, { ...alert, code: 'b', tier: hard ? 'hard_stop' : 'informational', fix: undefined }] as never}
          onFix={fix} disabled={false} overrideReason="" onReasonChange={reason} />
      </Dialog></main></>;
  }
  const view = render(<Screen />);
  const main = get(view.container, 'main');
  main.scrollIntoView = vi.fn();
  await click(get(view.container, '.skip-link')); expect(document.activeElement).toBe(main);
  const dialog = get(view.container, 'dialog');
  expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toBe('Details');
  await fireEvent(dialog, new Event('cancel', { cancelable: true })); await click(button(view.container, 'Close dialog'));
  expect(close).toHaveBeenCalledTimes(2);
  await click(button(view.container, 'Review')); expect(fix).toHaveBeenCalledWith(alert);
  const input = get<HTMLTextAreaElement>(view.container, 'textarea');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Vet confirmed');
  await fireEvent(input, new Event('input', { bubbles: true })); expect(reason).toHaveBeenCalledWith('Vet confirmed');
  view.rerender(<Screen hard />); expect(view.container.querySelector('textarea')).toBeNull();
  expect(initials(' eve peterson smith ')).toBe('EP');
  expect(initials(' ')).toBe('OV');
});

test('patient banner shows safety, estimated age, deceased status and unavailable details', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-02-10T12:00:00Z'));
  const identity = { id: 'p', species: 'cat', breed: 'Mix', sex: 'F', reproductive_status: 'Spayed', client: 'Owner',
    birth_date: '2024-01-20', estimated_age_months: null, status: 'active', photo_data_url: '/pet.svg',
    latest_weight: { weight_kg: '5', date: day }, alerts: 'Sensitive', safety: [{ id: 'a', title: 'Latex', kind: 'allergy' }] };
  request.mockReset().mockResolvedValueOnce(identity).mockResolvedValueOnce({ ...identity, birth_date: null, estimated_age_months: 2,
    estimated_age_on: day, deceased: true, deceased_on: day, deceased_cause: 'Illness', photo_data_url: null, latest_weight: null })
    .mockResolvedValueOnce({ ...identity, birth_date: null, status: 'transferred', safety: [], alerts: '' })
    .mockRejectedValueOnce(new Error('Unavailable'));
  const view = render(<PatientBanner id="p" name="Milo" chartLink status="booked" passive />);
  expect(view.container.textContent).toContain('Loading patient safety details');
  await settle();
  expect(view.container.textContent).toMatch(/2 yr 0 mo.*Latex/);
  expect(get(view.container, 'a').getAttribute('href')).toBe('#chart/p');
  view.rerender(<PatientBanner id="p" name="Milo" revision={1} inDialog />); await settle();
  expect(view.container.textContent).toMatch(/Est. 3 mo.*Deceased.*Illness/);
  view.rerender(<PatientBanner id="p" name="Milo" revision={2} />); await settle();
  expect(view.container.textContent).toMatch(/Age unknown.*Transferred/);
  view.rerender(<PatientBanner id="p" name="Milo" revision={3} />); await settle();
  expect(view.container.textContent).toContain('Patient safety details unavailable');
  view.rerender(<PatientBanner id="p" name="Milo" showDetails={false} />);
  expect(view.container.textContent?.trim()).toBe('Milo');
});
