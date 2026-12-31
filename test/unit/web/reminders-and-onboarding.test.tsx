// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { api, onboardingApi } from '../../../web/api.js';
import { Onboarding } from '../../../web/onboarding.js';
import { RefillQueueScreen } from '../../../web/refills.js';
import { ReminderHistory, ReminderSettings } from '../../../web/reminders.js';
import { clinic, day, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => ({ ...await original(), api: vi.fn(),
  onboardingApi: { tours: vi.fn(), team: vi.fn(), save: vi.fn(), reset: vi.fn() },
}));
const request = vi.mocked(api), onboarding = vi.mocked(onboardingApi);
beforeEach(() => { request.mockReset(); Object.values(onboarding).forEach(mock => mock.mockReset()); });

async function input(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
  await fireEvent(field, new Event('input', { bubbles: true }));
}

test('staff review refill and appointment requests with editable decision drafts', async () => {
  const refill = { id: 'r', status: 'pending', patient: 'Milo', drug: 'Drug', client: 'Owner', eligible_patient: true,
    remaining_refills: 1, created_at: time, notes: 'Please refill', reviewed_at: time, refill_number: 2, decision_notes: 'Review' };
  const appointment = { id: 'a', status: 'pending', patient: 'Milo', appointment_type: 'Exam', client: 'Owner', preferred_date: day,
    preferred_window: 'any', reason: 'Checkup', notes: 'Morning', bookings: [{ id: 'b', starts_at: time, reason: 'Exam' }] };
  let refills = [refill, { ...refill, id: 'r2', eligible_patient: false }], appointments = [appointment, { ...appointment, id: 'a2', bookings: [] }];
  request.mockImplementation(async (path, method) => {
    if (path.startsWith('refill-requests?')) return refills as never;
    if (path === 'portal-requests/appointments') return appointments as never;
    if (method === 'POST' && path.includes('refill-requests')) refills = refills.filter(row => !path.includes('/'+row.id+'/'));
    if (method === 'POST' && path.includes('portal-requests')) appointments = appointments.filter(row => !path.includes('/'+row.id+'/'));
    return {} as never;
  });
  const { container } = render(<RefillQueueScreen user={staff('clinical.read','clinical.sign','appointments.read','appointments.book')} clinic={clinic} revision={0} />);
  await settle();
  const first = get(container, 'article');
  const submitVia = (root: ParentNode, label: string) => fireEvent(get(root,'form'), new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: button(root,label) }));
  await submit(first);
  await submitVia(first, 'Deny'); expect(container.textContent).toContain('Enter a reason');
  await input(get(first, 'textarea'), 'Reviewed');
  request.mockRejectedValueOnce(new Error('Approval failed'));
  await submitVia(first, 'Approve');
  expect(container.textContent).toContain('Approval failed');
  expect(get<HTMLTextAreaElement>(first,'textarea').value).toBe('Reviewed');
  await submitVia(first, 'Approve');
  expect(request).toHaveBeenCalledWith('refill-requests/r/approve','POST',{ decision_notes: 'Reviewed' });
  expect(button(container,'Approve').disabled).toBe(true);
  await input(get(container,'textarea'), 'Not eligible');
  await submitVia(container, 'Deny'); expect(container.textContent).toContain('No refill requests match');
  await click(button(container, 'Portal appointment requests'));
  const booking = get<HTMLSelectElement>(container,'[name=appointment_id]');
  booking.value='b'; await fireEvent(booking,new Event('change',{ bubbles:true }));
  await input(get(container,'textarea'),'See you then');
  await submitVia(get(container,'article'),'Approve booking');
  expect(request).toHaveBeenCalledWith('portal-requests/appointments/a/decide','POST',{ status:'scheduled',appointment_id:'b',review_notes:'See you then' });
  await submitVia(container,'Decline'); expect(container.textContent).toContain('No pending portal appointment requests');
  await click(button(container,'Refill requests'));
  const status=get<HTMLSelectElement>(container,'select');
  status.value='all'; await fireEvent(status,new Event('change',{bubbles:true}));
  expect(request.mock.lastCall?.[0]).toBe('refill-requests?status=all');
  request.mockRejectedValueOnce(new Error('Queue unavailable'));
  status.value='approved'; await fireEvent(status,new Event('change',{bubbles:true}));
  expect(container.textContent).toContain('Queue unavailable');
});

test('appointment reminder rules edit channel, timing and template values and recover from save errors', async () => {
  const rule = { type_id: 'surgery/1', name: 'Surgery', is_procedure: true, lead_minutes: 10, confirmation_lead_minutes: 0,
    pre_op_lead_minutes: 30, fasting_lead_minutes: 60, template: 'Visit {clinic}', confirmation_template: 'Booked {clinic}',
    pre_op_template: 'Bring {patient}', fasting_template: 'Fast {fasting_hours} hours' };
  request.mockResolvedValueOnce([rule, { ...rule, type_id: 'exam', name: 'Exam', is_procedure: false }])
    .mockRejectedValueOnce(new Error('Not saved')).mockResolvedValueOnce(rule).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
  const { container } = render(<ReminderSettings clinicName="Oak Clinic" />);
  await settle(); expect(container.textContent).toContain('Visit Oak Clinic');
  const form = get(container,'form');
  for (const box of form.querySelectorAll<HTMLInputElement>('input[type=checkbox]')) await click(box);
  for (const number of form.querySelectorAll<HTMLInputElement>('input[type=number]')) await input(number,'15');
  for (const area of form.querySelectorAll<HTMLTextAreaElement>('textarea')) await input(area,'From {clinic}');
  await submit(container); expect(container.textContent).toContain('Not saved');
  await submit(container);
  expect(request).toHaveBeenCalledWith('reminder-settings/surgery%2F1','PUT',expect.objectContaining({ lead_minutes:15, fasting_lead_minutes:15, template:'From {clinic}' }));
  expect(container.textContent).toContain('Reminder rule saved');
  const type=get<HTMLSelectElement>(container,'select');
  type.value='exam'; await fireEvent(type,new Event('change',{bubbles:true}));
  expect(container.textContent).toContain('only sent for procedure appointment types');
  await click(button(container,'Recall rules')); expect(container.textContent).toContain('No recall rules');
  await click(button(container,'Due recalls & delivery'));
  expect(container.textContent).toContain('No recalls match');
});

test('message history displays empty, delivered, failed and unavailable states', async () => {
  const row = { id:'r',kind:'reminder',channel:'sms',status:'sent',attempts:1,scheduled_at:time,sent_at:time };
  request.mockResolvedValueOnce([]).mockResolvedValueOnce([row,{...row,id:'c',kind:'confirmation',channel:'email',attempts:2,last_error:'Retry',delivered_at:time},
    {...row,id:'p',kind:'fasting',attempts:0,sent_at:null}]).mockRejectedValueOnce(new Error('Unavailable'));
  const props = { patient:'Milo',clinic,onClose:vi.fn() };
  const view = render(<ReminderHistory {...props} id="a" />);
  expect(view.container.textContent).toContain('Loading message history');
  await settle(); expect(view.container.textContent).toContain('No messages were queued');
  view.rerender(<ReminderHistory {...props} id="b" />); await settle();
  expect(view.container.textContent).toContain('2 attempts');
  expect(view.container.textContent).toContain('Retry');
  view.rerender(<ReminderHistory {...props} id="c" />); await settle();
  expect(view.container.textContent).toContain('Unavailable');
});

test('onboarding loads contextual help, navigates a tour, shows team status and resumes focus', async () => {
  const tour = { id:'tour',role:'admin',title:'Clinic basics',description:'Learn',steps:[
    { id:'first',page:'overview',title:'Overview step',description:'Review' },
    { id:'next',page:'chart',fallbackPage:'clients',title:'Chart step',description:'Open chart' },
  ] };
  onboarding.tours.mockResolvedValueOnce({ tours:[tour],progress:[],contextual_help:{ overview:{ title:'Overview help',summary:'Help',actions:['Review queues'],recommendedTour:tour.id } } } as never);
  onboarding.team.mockResolvedValueOnce({ summary:{ staff_count:1,completed_count:0 },staff:[{ id:'u',name:'Vet',role:'admin',active:false,progress:[] }] } as never);
  onboarding.save.mockImplementation(async (id, progress) => ({ tour_id:id,...progress }) as never);
  const navigate = vi.fn().mockReturnValue(true);
  const { container } = render(<Onboarding user={staff('staff.read','staff.manage')} page="overview" pageTitle="Overview" navigate={navigate} />);
  const press=(label:string)=>click(button(container,label));
  await press('Help & Tour'); expect(container.textContent).toContain('Review queues');
  expect(container.textContent).toContain('Recommended here');
  await press('Team Onboarding Progress'); expect(container.textContent).toContain('Not started');
  await press('Team Onboarding Progress');
  onboarding.team.mockRejectedValueOnce(new Error('No team data'));
  await press('Team Onboarding Progress'); expect(container.textContent).toContain('No team data');
  await press('Start tour: Clinic basics');
  expect(container.textContent).toContain('Overview step');
  navigate.mockReturnValueOnce(false);
  await press('Next'); expect(container.textContent).toContain('Overview step');
  onboarding.save.mockRejectedValueOnce(new Error('Progress unavailable'));
  await press('Next'); expect(container.textContent).toContain('Progress unavailable');
  await press('Next'); expect(navigate).toHaveBeenCalledWith('clients');
  await press('Previous'); await press('Next'); await press('Finish Tour');
  expect(container.textContent).toContain('Replay tour');
  onboarding.reset.mockResolvedValueOnce({tour_id:tour.id,status:'in_progress',current_step_index:0,completed_steps:[]} as never);
  await press('Replay tour: Clinic basics');
  expect(onboarding.reset).toHaveBeenCalledWith(tour.id);
  await press('Dismiss');
  await press('Help & Tour');
  expect(container.textContent).toContain('Restart tour');
  button(container,'Close').focus();
  await fireEvent(window,new KeyboardEvent('keydown',{key:'Escape'}));
  expect(document.activeElement).toBe(button(container,'Help & Tour'));
});

test('help retries a failed catalog request and explains an empty catalog', async()=>{
  onboarding.tours.mockRejectedValueOnce(new Error('Help unavailable')).mockResolvedValueOnce({tours:[],progress:[],contextual_help:{}} as never);
  const {container}=render(<Onboarding user={staff()} page="overview" pageTitle="Overview" navigate={vi.fn()} />);
  await click(button(container,'Help & Tour'));
  expect(container.textContent).toContain('Help unavailable');
  await click(button(container,'Close'));
  await click(button(container,'Help & Tour'));
  expect(container.textContent).toContain('No tours are available');
});

test('onboarding resumes a chart step using its fallback and shows recorded staff progress',async()=>{
  const tour={id:'chart-tour',role:'admin',title:'Chart tour',minutes:1,steps:[
    {title:'Review the chart',page:'chart',fallbackPage:'clients',instruction:'Choose a patient',tip:'Review history'},
  ]};
  const progress={tour_id:tour.id,status:'in_progress',current_step_index:0,completed_steps:[]};
  onboarding.tours.mockResolvedValueOnce({tours:[tour],progress:[progress],contextual_help:{}} as never);
  onboarding.team.mockResolvedValueOnce({summary:{staff_count:1,completed_count:1},staff:[{id:'u',name:'Vet',role:'admin',active:true,
    progress:[{...progress,status:'completed'}]}]} as never);
  onboarding.save.mockResolvedValueOnce(progress as never);
  const navigate=vi.fn().mockReturnValue(true);
  const {container}=render(<Onboarding user={staff('staff.read')} page="overview" pageTitle="Overview" navigate={navigate} />);
  await click(button(container,'Help & Tour')); await click(button(container,'Team Onboarding Progress'));
  expect(container.textContent).toContain('chart-tour');
  await click(button(container,'Resume tour: Chart tour'));
  expect(navigate).toHaveBeenCalledWith('clients');
  expect(container.textContent).toContain('Review the chart');
});

test('reminder settings distinguish an unavailable rule list from an empty one',async()=>{
  request.mockRejectedValueOnce(new Error('Rules unavailable')).mockResolvedValueOnce([]);
  const error=render(<ReminderSettings clinicName="Clinic" />);
  await settle(); expect(error.container.textContent).toContain('Rules unavailable');
  const empty=render(<ReminderSettings clinicName="Clinic" />);
  await settle(); expect(empty.container.querySelector('select')).toBeNull();
});
