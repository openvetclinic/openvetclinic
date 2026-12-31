// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api } from '../../../web/api.js';
import { OnCallRota } from '../../../web/on-call-rota.js';
import { CoverageRules, ShiftRotations } from '../../../web/roster-rotations.js';
import { day, staff } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn() }));
const request = vi.mocked(api);
const window = { start_time: '09:00', end_time: '17:00' };
const members = { staff: [{ id: 'u', name: 'Vet' }, { id: 'v', name: 'Tech' }] };
beforeEach(() => { request.mockReset(); vi.spyOn(globalThis.window, 'confirm').mockReturnValue(true); });

test('on-call management creates rotations and handles acknowledgement, generation, handoff and deletion', async () => {
  const rotation = { id: 'r', name: 'Night', tier: 'primary', active: true, rotation_days: 1, staff_ids: ['u','missing'], notes: 'Night cover', ...window };
  const duty = { id: 'd', tier: 'primary', staff_id: 'u', staff_name: 'Vet', staff_role: 'admin', shift_date: day, escalation_notes: 'Call first', ...window };
  let populated = false;
  request.mockImplementation(async (path, method) => {
    if (path.startsWith('staff-shifts?')) return members as never;
    if (path.startsWith('on-call-rota?')) {
      const q = new URLSearchParams(path.split('?')[1]);
      return { start: q.get('start'), end: q.get('end'), rotations: populated ? [rotation, { ...rotation, id: 'b', tier: 'backup', active: false, rotation_days: 2, notes: '' }] : [],
        assignments: populated ? [duty, { ...duty, id: 'e', tier: 'backup', availability_warning: 'Conflict', escalation_notes: '' }] : [] } as never;
    }
    if (path === 'on-call-rota/rotations' && method === 'POST') populated = true;
    return { created: 2, skipped: 1, flagged_appointments: [{}] } as never;
  });
  const view = render(<OnCallRota today={day} user={staff()} canManage={false} />);
  expect(view.container.textContent).toContain('Loading on-call rota');
  await settle(); expect(view.container.textContent).toContain('No on-call duties');
  view.rerender(<OnCallRota today={day} user={staff()} canManage />);
  const press = (label: string) => click(button(view.container, label));
  const save = () => submit(get(view.container, 'dialog'));
  await press('New on-call rotation');
  await press('Add staff position'); await press('Remove position 2');
  get<HTMLInputElement>(view.container, 'dialog [name=name]').value = 'Night';
  await save();
  expect(view.container.textContent).toContain('On-call rotation created');
  expect(view.container.textContent).toContain('Unavailable staff');
  request.mockRejectedValueOnce(new Error('Acknowledgement failed'));
  await press('Acknowledge'); expect(view.container.textContent).toContain('Acknowledgement failed');
  await press('Acknowledge');
  expect(request).toHaveBeenCalledWith('on-call-rota/assignments/d/acknowledge','POST');
  await press('Generate duties'); await save();
  expect(request.mock.calls.some(([path]) => path.includes('/generate'))).toBe(true);
  await press('Assign on-call duty'); await save();
  await press('Handoff'); await save();
  expect(request.mock.calls.some(([path, method]) => path.endsWith('/reassign') && method === 'PATCH')).toBe(true);
  await press('Delete rotation'); await save();
  expect(request).toHaveBeenCalledWith('on-call-rota/rotations/r','DELETE');
  await submit(view.container);
});

test('coverage rules create, edit and delete skill requirements', async () => {
  const rule = { id: 'r', name: 'Floor', active: false, weekdays: [0], min_doctors: 1, min_technicians: 2, min_kennel: 0,
    skill_requirements: [{ skill: 'Surgery', min_count: 1 }] };
  request.mockResolvedValueOnce({ rules: [] }).mockResolvedValueOnce({}).mockResolvedValueOnce({ rules: [rule] })
    .mockResolvedValueOnce({}).mockResolvedValueOnce({ rules: [rule] }).mockResolvedValueOnce({}).mockResolvedValueOnce({ rules: [] });
  const changed = vi.fn(), close = vi.fn();
  const { container } = render(<CoverageRules onChange={changed} onClose={close} />);
  await settle(); expect(container.textContent).toContain('No configured rules');
  const press = (label: string) => click(button(container, label));
  await press('New coverage rule');
  await press('Add skill'); await press('Remove skill'); await press('Add skill');
  const [days,skills]=container.querySelectorAll('.roster-subfields');
  const monday=get<HTMLInputElement>(days,'input');
  await click(monday); await click(monday);
  const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!;
  const [skill,minimum]=skills.querySelectorAll('input');
  set.call(skill,'Anesthesia'); await fireEvent(skill,new Event('input',{bubbles:true}));
  set.call(minimum,'2'); await fireEvent(minimum,new Event('input',{bubbles:true}));
  get<HTMLInputElement>(container, '[name=name]').value = 'Floor';
  await submit(container);
  expect(request).toHaveBeenCalledWith('coverage-rules','POST',expect.objectContaining({ name: 'Floor',skill_requirements:[{skill:'Anesthesia',min_count:2}] }));
  await press('Edit rule'); await submit(container);
  expect(request).toHaveBeenCalledWith('coverage-rules/r','PATCH',expect.objectContaining({ name: 'Floor' }));
  await press('Edit rule'); await press('Delete');
  expect(request).toHaveBeenCalledWith('coverage-rules/r','DELETE');
  expect(changed).toHaveBeenCalledTimes(3);
  await submit(container); expect(close).toHaveBeenCalledOnce();
});

test('shift templates render slots, apply a rotation and save edited templates', async () => {
  const slot = { ...window, week_index: 0, weekday: 1, kind: 'on_call', notes: 'Bring key' };
  const template = { id: 'r', name: 'A/B', active: true, cycle_weeks: 2, notes: 'Alternating', slots: [slot, { ...slot, week_index: 1, kind: 'shift', notes: '' }] };
  let templates: unknown[] = [];
  request.mockImplementation(async (path, method) => {
    if (path.startsWith('staff-shifts?')) return members as never;
    if (path === 'staff-rotations' && !method) return { templates } as never;
    if (method === 'POST') templates = [template];
    if (method === 'DELETE') templates = [];
    return { created: 2, skipped: 0, flagged_appointments: [] } as never;
  });
  const { container } = render(<ShiftRotations today={day} canManage />);
  await settle(); expect(container.textContent).toContain('No multi-week shift rotations');
  const press = (label: string) => click(button(container, label));
  await press('New rotation'); await press('Add slot'); await press('Remove slot');
  const form=get(container,'form');
  const numbers=form.querySelectorAll<HTMLInputElement>('input[type=number]');
  const times=form.querySelectorAll<HTMLInputElement>('input[type=time]');
  const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!;
  for(const [field,value] of [[numbers[0],'3'],[numbers[1],'2'],[times[0],'08:00'],[times[1],'16:00'],
    [get<HTMLInputElement>(form,'fieldset.roster-subfields input[maxlength]'),'Notes']] as const) {
    set.call(field,value);
    await fireEvent(field,new Event('input',{bubbles:true}));
  }
  const [weekday,kind]=form.querySelectorAll('select');
  weekday.value='1'; await fireEvent(weekday,new Event('change',{bubbles:true}));
  kind.value='on_call'; await fireEvent(kind,new Event('change',{bubbles:true}));
  await submit(container);
  expect(request).toHaveBeenCalledWith('staff-rotations','POST',expect.objectContaining({cycle_weeks:3,
    slots:[expect.objectContaining({weekday:1,kind:'on_call',week_index:1,start_time:'08:00',end_time:'16:00',notes:'Notes'})]}));
  expect(container.textContent).toContain('Bring key');
  await press('Apply rotation'); await submit(container);
  expect(request.mock.calls.some(([path]) => path.endsWith('/apply'))).toBe(true);
  await press('Edit rotation'); await submit(container);
  expect(request).toHaveBeenCalledWith('staff-rotations/r','PATCH',expect.objectContaining({ cycle_weeks: 2 }));
  await press('Edit rotation'); await press('Delete');
  expect(request).toHaveBeenCalledWith('staff-rotations/r','DELETE');
});
