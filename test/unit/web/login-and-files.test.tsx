// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_BRANDING } from '../../../shared/branding.js';
import { api, oidcApi } from '../../../web/api.js';
import { ClinicalAttachments, PortalDocuments } from '../../../web/attachments.js';
import { LoginScreen, TokenScreen } from '../../../web/login.js';
import { clinic, staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'), async original => {
  const actual = await original();
  return { ...actual, api: vi.fn(), oidcApi: { ...actual.oidcApi, status: vi.fn() } };
});
vi.mock(import('../../../web/dicom-viewer.js'), () => ({ DicomViewer: ({ url }: { url: string }) => <p>{url}</p> }));
const request = vi.mocked(api), oidc = vi.mocked(oidcApi.status);
beforeEach(() => { request.mockReset(); oidc.mockReset().mockResolvedValue({ enabled: false, provider_name: '' } as never); });
async function change(field: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
  await fireEvent(field, new Event('input', { bubbles: true }));
}

test('sign in handles bad credentials, password MFA, SSO recovery, and demo sign-in', async () => {
  oidc.mockResolvedValueOnce({ enabled: true, provider_name: 'Clinic ID' } as never);
  request.mockRejectedValueOnce(new Error('Invalid login')).mockResolvedValueOnce({ challenge_token: 'test-token' })
    .mockRejectedValueOnce(new Error('Invalid code')).mockResolvedValueOnce({ user: staff() }).mockResolvedValueOnce({ user: staff() });
  const onLogin = vi.fn();
  history.replaceState(null, '', '?sso_error=account&keep=1');
  const view = render(<LoginScreen branding={{ ...DEFAULT_BRANDING, clinic_name: 'Clinic', location_name: 'Main' }} notice="Password updated" ssoError="account" onLogin={onLogin} />);
  expect(location.search).toBe('?keep=1'); history.replaceState(null, '', location.pathname);
  await settle();
  expect(get(view.container, '[href="/api/v1/auth/oidc/start"]').textContent).toContain('Clinic ID');
  expect(view.container.textContent).toContain('could not be matched');
  await change(get(view.container, '[name=email]'), 'vet@example.test');
  await change(get(view.container, '[name=password]'), 'fixture-password');
  await submit(view.container); expect(view.container.textContent).toContain('Invalid login');
  await submit(view.container); expect(view.container.textContent).toContain('Two-factor verification');
  await change(get(view.container, '[autocomplete=one-time-code]'), '123456');
  await submit(view.container); expect(view.container.textContent).toContain('Invalid code');
  await submit(view.container);
  expect(request).toHaveBeenLastCalledWith('auth/mfa/verify','POST',{ challenge_token:'test-token',code:'123456' });
  await click(button(view.container, 'Back to sign in'));
  await click(get(view.container, '.demo-account-btn'));
  expect(onLogin).toHaveBeenCalledTimes(2);
});

test('password token screen checks the link, validates confirmation and retries saving', async () => {
  request.mockResolvedValueOnce({ purpose:'invite' }).mockRejectedValueOnce(new Error('Save failed'))
    .mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Link expired'));
  const onCompleted=vi.fn();
  const view = render(<TokenScreen token="a+b" onCompleted={onCompleted} />);
  expect(view.container.textContent).toContain('Checking your link');
  await settle(); expect(view.container.textContent).toContain('Accept staff invitation');
  const password=get<HTMLInputElement>(view.container,'[name=password]'), confirm=get<HTMLInputElement>(view.container,'[name=confirm]');
  password.value='example-password'; confirm.value='other-password';
  await submit(view.container); expect(view.container.textContent).toContain('Passwords do not match');
  confirm.value=password.value;
  await submit(view.container); expect(view.container.textContent).toContain('Save failed');
  await submit(view.container); expect(onCompleted).toHaveBeenCalledOnce();
  expect(request).toHaveBeenLastCalledWith('auth/complete-token','POST',{token:'a+b',password:'example-password'});
  view.rerender(<TokenScreen key="expired" token="expired" onCompleted={onCompleted} />);
  await settle(); expect(view.container.textContent).toContain('Link expired');
});

test('SSO MFA completes without a password challenge token and returning to login preserves a session notice', async()=>{
  oidc.mockResolvedValueOnce({enabled:true});
  const onLogin=vi.fn();
  request.mockResolvedValueOnce({user:staff()});
  const {container}=render(<LoginScreen ssoMfa notice="Your session expired" onLogin={onLogin} />);
  await settle(); await change(get(container,'[autocomplete=one-time-code]'),'123456');
  await submit(container);
  expect(request).toHaveBeenCalledWith('auth/mfa/verify','POST',{challenge_token:undefined,code:'123456'});
  expect(onLogin).toHaveBeenCalledOnce();
  await click(button(container,'Back to sign in'));
  expect(container.textContent).toContain('Your session expired');
  expect(get(container,'a[href="/api/v1/auth/oidc/start"]').textContent).toContain('Single Sign-On');
});

test('reset links render the password requirements and complete the reset',async()=>{
  request.mockResolvedValueOnce({purpose:'reset'}).mockResolvedValueOnce({});
  const completed=vi.fn();
  const {container}=render(<TokenScreen token="reset" onCompleted={completed} />);
  await settle(); expect(container.textContent).toContain('Reset staff password');
  const password=get<HTMLInputElement>(container,'[name=password]');
  expect(password.minLength).toBe(8);
  password.value='fixture-password';
  get<HTMLInputElement>(container,'[name=confirm]').value=password.value;
  await submit(container);
  expect(request).toHaveBeenLastCalledWith('auth/complete-token','POST',{token:'reset',password:'fixture-password'});
  expect(completed).toHaveBeenCalledOnce();
});

const attachment = { id:'f', title:'Radiographs', file_name:'image.dcm', mime_type:'application/dicom', category:'other', size_bytes:2048,
  uploaded_by_name:'Vet', uploaded_by_portal:true, created_at:time, notes:'Notes' };
test('clinical attachments validate files, upload DICOM, preview formats and delete', async () => {
  request.mockResolvedValueOnce([]).mockResolvedValueOnce({})
    .mockResolvedValueOnce([attachment,{...attachment,id:'pdf',title:'PDF',mime_type:'application/pdf'},{...attachment,id:'jpg',title:'Photo',mime_type:'image/jpeg'}])
    .mockRejectedValueOnce(new Error('Delete failed')).mockResolvedValueOnce({}).mockResolvedValueOnce([]);
  const onChange=vi.fn();
  const { container } = render(<ClinicalAttachments id="p" patient="Milo" appointmentId="a" clinic={clinic} user={staff('clinical.write')} onChange={onChange} />);
  await settle(); expect(container.textContent).toContain('No attachments yet');
  await click(button(container,'Upload attachment')); await submit(container);
  expect(container.textContent).toContain('Choose a non-empty');
  const bad=new File(['text'],'notes.txt',{type:'text/plain'});
  const camera=get<HTMLInputElement>(container,'input[capture]');
  Object.defineProperty(camera,'files',{value:[bad]});
  await fireEvent(camera,new Event('change',{bubbles:true})); await submit(container);
  expect(container.textContent).toContain('Choose a non-empty');
  const file = new File(['fixture'],'image.dcm');
  Object.defineProperty(file,'arrayBuffer',{ value:async()=>Uint8Array.of(65).buffer });
  const field=get<HTMLInputElement>(container,'input[type=file]');
  Object.defineProperty(field,'files',{value:[file]});
  await fireEvent(field,new Event('change',{bubbles:true})); await submit(container);
  expect(request).toHaveBeenCalledWith('patients/p/attachments','POST',expect.objectContaining({ mime_type:'application/dicom',content_base64:'QQ==',appointment_id:'a' }));
  for(const [index,title] of ['Radiographs','PDF','Photo'].entries()) {
    await click(button(container.querySelectorAll('li')[index],'Preview'));
    expect(get(container,'dialog').textContent).toContain(title);
    expect(get(container,'dialog a[download]')).toBeTruthy();
    await click(button(container,'Close dialog'));
  }
  await click(button(container,'Delete')); await click(button(container,'Delete attachment'));
  expect(container.textContent).toContain('Delete failed');
  await click(button(container,'Delete attachment'));
  expect(request).toHaveBeenCalledWith('patients/p/attachments/f','DELETE');
  expect(onChange).toHaveBeenCalledTimes(2);
});

test('clinical upload from a camera encodes a photo without requiring an onChange callback',async()=>{
  request.mockResolvedValueOnce([]).mockResolvedValueOnce({}).mockResolvedValueOnce([]);
  const {container}=render(<ClinicalAttachments id="p" patient="Milo" clinic={clinic} user={staff('clinical.write')} />);
  await settle();
  await click(button(container,'Upload attachment'));
  const camera=get<HTMLInputElement>(container,'input[capture]');
  Object.defineProperty(camera,'files',{value:[],configurable:true});
  await fireEvent(camera,new Event('change',{bubbles:true}));
  const photo=new File(['fixture'],'capture.jpg',{type:'image/jpeg'});
  Object.defineProperty(photo,'arrayBuffer',{value:async()=>Uint8Array.of(65).buffer});
  Object.defineProperty(camera,'files',{value:[photo]});
  await fireEvent(camera,new Event('change',{bubbles:true})); await submit(container);
  expect(request).toHaveBeenCalledWith('patients/p/attachments','POST',expect.objectContaining({mime_type:'image/jpeg',file_name:'capture.jpg'}));
});

test('portal documents switch pets and show loading, empty and invalid upload states', async () => {
  request.mockResolvedValueOnce([attachment]).mockRejectedValueOnce(new Error('Unavailable'));
  const stamp=()=> 'Yesterday';
  const view=render(<PortalDocuments pets={[]} stamp={stamp} />);
  expect(view.container.textContent).toContain('No pets are listed');
  view.rerender(<PortalDocuments key="pets" pets={[{id:'p',name:'Milo'},{id:'q',name:'Other'}]} stamp={stamp} />);
  await settle(); expect(view.container.textContent).toContain('Yesterday');
  await submit(view.container); expect(view.container.textContent).toContain('Choose a non-empty');
  const pet=get<HTMLSelectElement>(view.container,'select');
  pet.value='q'; await fireEvent(pet,new Event('change',{bubbles:true}));
  expect(view.container.textContent).toContain('Unavailable');
});

test('portal upload serializes a PDF and refreshes documents without exposing clinical actions',async()=>{
  request.mockResolvedValueOnce([]).mockResolvedValueOnce({}).mockResolvedValueOnce([{...attachment,mime_type:'application/pdf'}]);
  const file=new File(['fixture'],'results.pdf',{type:'application/pdf'});
  Object.defineProperty(file,'arrayBuffer',{value:async()=>Uint8Array.of(65).buffer});
  const formData=FormData.prototype.get;
  vi.spyOn(FormData.prototype,'get').mockImplementation(function(this: FormData,key:string) {
    return key==='document'?file:formData.call(this,key);
  });
  const {container}=render(<PortalDocuments pets={[{id:'p',name:'Milo'}]} stamp={value=>value} />);
  await settle(); expect(container.textContent).toContain('No uploaded documents');
  get<HTMLInputElement>(container,'[name=title]').value='Results';
  await submit(container);
  expect(request).toHaveBeenCalledWith('portal/patients/p/attachments','POST',expect.objectContaining({title:'Results',mime_type:'application/pdf',content_base64:'QQ=='}));
  expect(container.textContent).toContain('Radiographs');
  expect(container.textContent).not.toContain('Delete');
});

test('clinical attachment readers can preview but cannot modify and see loading failures',async()=>{
  request.mockResolvedValueOnce([{...attachment,uploaded_by_portal:false,notes:'',size_bytes:200,mime_type:'image/jpeg'}])
    .mockRejectedValueOnce(new Error('Attachments unavailable'));
  const props={patient:'Milo',clinic,user:staff('clinical.read')};
  const view=render(<ClinicalAttachments id="p" {...props} />);
  await settle();
  expect(view.container.textContent).not.toContain('Client portal');
  expect(view.container.textContent).not.toContain('Upload attachment');
  expect(view.container.textContent).not.toContain('Delete');
  await click(button(view.container,'Preview')); expect(get(view.container,'dialog img').getAttribute('alt')).toBe('Radiographs');
  await click(button(view.container,'Close dialog'));
  view.rerender(<ClinicalAttachments id="p" {...props} user={staff('clinical.write')} />);
  await click(button(view.container,'Upload attachment'));
  const input=get<HTMLInputElement>(view.container,'input[type=file]');
  Object.defineProperty(input,'files',{value:[]});
  await fireEvent(input,new Event('change',{bubbles:true}));
  expect(view.container.textContent).not.toContain('Selected:');
  await click(button(view.container,'Cancel'));
  view.rerender(<ClinicalAttachments key="error" id="other" {...props} />);
  await settle(); expect(view.container.textContent).toContain('Attachments unavailable');
});
