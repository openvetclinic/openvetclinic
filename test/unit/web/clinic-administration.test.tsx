// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { clinicSettingsApi, complianceApi } from '../../../web/api.js';
import { ClinicSettingsScreen } from '../../../web/clinic-settings.js';
import { ComplianceScreen } from '../../../web/compliance.js';
import { day, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>{
  const actual=await original();
  return {...actual,clinicSettingsApi:{...actual.clinicSettingsApi,get:vi.fn(),saveHours:vi.fn(),addClosure:vi.fn(),deleteClosure:vi.fn(),
    addResource:vi.fn(),updateResource:vi.fn()},
    complianceApi:{...actual.complianceApi,overview:vi.fn(),addCheck:vi.fn(),placeHold:vi.fn(),releaseHold:vi.fn()}};
});
beforeEach(()=>{vi.resetAllMocks();});

test('clinic settings save closing days and add and delete a partial closure',async()=>{
  vi.mocked(clinicSettingsApi.get).mockResolvedValue({hours:[],closures:[],resources:[],appointment_types:[],online_staff:[]} as never);
  vi.mocked(clinicSettingsApi.saveHours).mockRejectedValueOnce(new Error('Could not save hours'))
    .mockImplementationOnce(async hours=>({hours} as never));
  const {container}=render(<ClinicSettingsScreen manageSpecies={false} />);
  expect(container.textContent).toContain('Loading clinic settings'); await settle();
  expect(container.textContent).toContain('No closures configured');
  await click(get(container,'[aria-label="Monday closed"]'));
  expect(get<HTMLInputElement>(container,'[aria-label="Monday open time"]').disabled).toBe(true);
  await submit(container); expect(container.textContent).toContain('Could not save hours');
  await submit(container); expect(container.textContent).toContain('Opening hours saved');
  expect(vi.mocked(clinicSettingsApi.saveHours).mock.lastCall?.[0][1]).toMatchObject({weekday:1,is_closed:true});
  const closure=button(container,'Add closure').closest('section')!;
  await click(get(closure,'input[type=checkbox]'));
  get<HTMLInputElement>(closure,'[name=closure_date]').value=day;
  get<HTMLInputElement>(closure,'[name=start_time]').value='09:00';
  get<HTMLInputElement>(closure,'[name=end_time]').value='11:00';
  get<HTMLInputElement>(closure,'[name=reason]').value='Training';
  vi.mocked(clinicSettingsApi.addClosure).mockImplementationOnce(async body=>({...body,id:'cl',flagged_appointments:[]} as never));
  await submit(closure);
  expect(clinicSettingsApi.addClosure).toHaveBeenCalledWith({closure_date:day,all_day:false,start_time:'09:00',end_time:'11:00',reason:'Training'});
  await click(button(closure,'Delete closure: Training')); expect(clinicSettingsApi.deleteClosure).toHaveBeenCalledWith('cl');
  expect(closure.textContent).toContain('No closures configured');
});

test('compliance renders empty registers and saves checklist changes after a failed submission',async()=>{
  const overview={checklist_items:[],legal_holds:[],incidents:[],privacy_requests:[],subjects:{clients:[],patients:[]}};
  vi.mocked(complianceApi.overview).mockResolvedValue(overview as never);
  vi.mocked(complianceApi.addCheck).mockRejectedValueOnce(new Error('Checklist unavailable')).mockResolvedValueOnce({} as never);
  const {container}=render(<ComplianceScreen user={staff('compliance.manage')} />);
  await settle();
  for(const [tab,empty] of [['Legal Holds','No legal holds'],['Incident Log','No incidents'],['Privacy Requests','No privacy requests']]){
    await click(button(container,tab)); expect(container.textContent).toContain(empty);
  }
  await click(button(container,'Checklist')); await click(button(container,'Add checklist item'));
  const dialog=get(container,'dialog');
  get<HTMLInputElement>(dialog,'[name=title]').value='Review training';
  await submit(dialog); expect(dialog.textContent).toContain('Checklist unavailable');
  await submit(dialog); expect(container.textContent).toContain('Checklist saved');
  expect(complianceApi.addCheck).toHaveBeenCalledWith(expect.objectContaining({title:'Review training'}));
});

test('clinic resources can be added, edited, and deactivated',async()=>{
  vi.mocked(clinicSettingsApi.get).mockResolvedValue({hours:[],closures:[],resources:[],appointment_types:[],online_staff:[]} as never);
  const row={id:'r',name:'Exam room',kind:'room',category:'exam',notes:'',active:true,created_at:time} as const;
  vi.mocked(clinicSettingsApi.addResource).mockResolvedValue(row);
  vi.mocked(clinicSettingsApi.updateResource).mockImplementation(async(_id,data)=>({...row,...data}));
  const {container}=render(<ClinicSettingsScreen manageSpecies={false} />);
  await settle();
  const resources=button(container,'Add resource').closest('section')!;
  expect(resources.textContent).toContain('No rooms or equipment configured');
  get<HTMLInputElement>(resources,'[name=name]').value=row.name;
  await submit(resources);
  expect(clinicSettingsApi.addResource).toHaveBeenCalledWith(expect.objectContaining({name:row.name,active:true}));
  await click(button(resources,'Edit Exam room'));
  const editor=button(resources,'Save resource').closest('form')!;
  get<HTMLInputElement>(editor,'[name=name]').value='Exam room A';
  await submit(editor.parentElement!);
  expect(clinicSettingsApi.updateResource).toHaveBeenCalledWith('r',expect.objectContaining({name:'Exam room A'}));
  await click(button(resources,'Deactivate Exam room A'));
  expect(clinicSettingsApi.updateResource).toHaveBeenCalledWith('r',{active:false});
});

test('a patient-scoped legal hold can be placed and released',async()=>{
  const subjects=[{id:'c',name:'Owner',patients:[{id:'p',name:'Milo'}]}];
  let legal_holds:unknown[]=[];
  const hold={id:'h',status:'active',scope_type:'patient',case_reference:'Case 12',subject_name:'Milo',reason:'Retention'};
  vi.mocked(complianceApi.overview).mockImplementation(async()=>({
    checklist_items:[],legal_holds,incidents:[],privacy_requests:[],subjects,
  } as never));
  vi.mocked(complianceApi.placeHold).mockImplementation(async()=>{legal_holds=[hold]; return hold as never;});
  vi.mocked(complianceApi.releaseHold).mockImplementation(async()=>{legal_holds=[{...hold,status:'released'}]; return {} as never;});
  const {container}=render(<ComplianceScreen user={staff('compliance.manage')} />);
  await settle(); await click(button(container,'Legal Holds'));
  await click(button(container,'Place legal hold'));
  let dialog=get(container,'dialog');
  const scope=get<HTMLSelectElement>(dialog,'[name=scope_type]');
  scope.value='patient'; await fireEvent(scope,new Event('change',{bubbles:true}));
  get<HTMLSelectElement>(dialog,'[name=patient_id]').value='p';
  get<HTMLInputElement>(dialog,'[name=case_reference]').value='Case 12';
  get<HTMLTextAreaElement>(dialog,'[name=reason]').value='Retention';
  await submit(dialog);
  expect(complianceApi.placeHold).toHaveBeenCalledWith(expect.objectContaining({scope_type:'patient',patient_id:'p',case_reference:'Case 12'}));
  await click(button(container,'Release hold')); dialog=get(container,'dialog');
  get<HTMLTextAreaElement>(dialog,'[name=release_reason]').value='Resolved';
  await submit(dialog);
  expect(complianceApi.releaseHold).toHaveBeenCalledWith('h','Resolved');
  expect(container.textContent).toContain('Legal hold released');
});
