// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_BRANDING } from '../../../shared/branding.js';
import { BrandingScreen, PasswordDialog, SessionsDialog, TeamScreen } from '../../../web/admin.js';
import { api, oidcApi, type OidcConfig } from '../../../web/api.js';
import { staff, time } from './batch-fixtures.js';
import { button, click, fireEvent, get, render, settle, submit } from './helpers.js';

vi.mock(import('../../../web/api.js'),async original=>({...await original(),api:vi.fn(),
  oidcApi:{status:vi.fn(),config:vi.fn(),save:vi.fn(),discover:vi.fn(),link:vi.fn(),unlink:vi.fn()},
}));
const request=vi.mocked(api);
const oidc=vi.mocked(oidcApi);
beforeEach(()=>{
  request.mockReset();
  for(const mock of [oidc.config,oidc.save,oidc.discover,oidc.link,oidc.unlink]) mock.mockReset();
  oidc.config.mockRejectedValue(new Error('Configuration unavailable'));
});

test('password changes require matching confirmation and report failed requests before closing on success',async()=>{
  const onClose=vi.fn();
  request.mockRejectedValueOnce(new Error('Incorrect current password')).mockResolvedValueOnce(undefined);
  const {container,rerender}=render(<PasswordDialog offline onClose={onClose} />);
  await submit(container); expect(request).not.toHaveBeenCalled();
  rerender(<PasswordDialog offline={false} onClose={onClose} />);
  get<HTMLInputElement>(container,'[name=current_password]').value='old-password';
  get<HTMLInputElement>(container,'[name=new_password]').value='new-password';
  await submit(container); expect(container.textContent).toContain('do not match');
  get<HTMLInputElement>(container,'[name=confirm_password]').value='new-password';
  await submit(container); expect(container.textContent).toContain('Incorrect current password');
  await submit(container); expect(onClose).toHaveBeenCalledOnce();
  expect(request).toHaveBeenLastCalledWith('auth/password','POST',{current_password:'old-password',new_password:'new-password'});
});

test('sessions stay unavailable offline and reload after revoking other devices',async()=>{
  const onClose=vi.fn();
  const {container,rerender}=render(<SessionsDialog offline onClose={onClose} />);
  expect(button(container,'Sign out other sessions').disabled).toBe(true);
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce([{current:true,last_activity_at:time},{current:false,last_activity_at:time}])
    .mockRejectedValueOnce(new Error('Revocation failed')).mockResolvedValueOnce(undefined).mockResolvedValueOnce([]);
  rerender(<SessionsDialog offline={false} onClose={onClose} />);
  await settle();
  expect(container.textContent).toContain('Other session');
  await click(button(container,'Sign out other sessions'));
  expect(container.textContent).toContain('Revocation failed');
  await click(button(container,'Sign out other sessions'));
  expect(container.textContent).toContain('No active sessions.');
  expect(button(container,'Sign out other sessions').disabled).toBe(true);
});

test('staff creation omits a blank initial password and lets an administrator add a grant',async()=>{
  const newStaff={id:'new',name:'Riley',email:'riley@example.test',role:'receptionist',active:false,grants:[],active_session_count:0};
  let created=false;
  request.mockImplementation(async(path,method)=>{
    if(path==='staff'&&method==='POST'){created=true;return newStaff as never;}
    if(path==='staff') return (created?[newStaff]:[]) as never;
    if(path==='staff-credentials') return {credentials:[],skills:[]} as never;
    throw new Error('Unavailable');
  });
  const {container}=render(<TeamScreen user={staff('staff.read','staff.manage')} />);
  await settle();
  expect(container.textContent).toContain('0 active accounts · 0 total');
  await click(button(container,'Add staff member'));
  const dialog=get(container,'dialog');
  get<HTMLInputElement>(dialog,'[name=name]').value='Riley';
  get<HTMLInputElement>(dialog,'[name=email]').value='riley@example.test';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('staff','POST',{name:'Riley',email:'riley@example.test',role:'receptionist'});
  expect(container.textContent).toContain('Riley');
  await click(button(container,'Grants'));
  const dialogGrants=get(container,'dialog');
  const choice=get<HTMLSelectElement>(dialogGrants,'select');
  choice.value='appointments.read';
  await fireEvent(choice,new Event('change',{bubbles:true}));
  await click(button(dialogGrants,'Remove View schedule & status board'));
  expect(dialogGrants.textContent).toContain('No overrides');
  choice.value='appointments.read';
  await fireEvent(choice,new Event('change',{bubbles:true}));
  const effect=get<HTMLSelectElement>(dialogGrants,'label select');
  effect.value='revoke';
  await fireEvent(effect,new Event('change',{bubbles:true}));
  await fill(get(dialogGrants,'input'),'Temporary coverage');
  request.mockRejectedValueOnce(new Error('Grants changed'));
  await submit(dialogGrants);
  expect(dialogGrants.textContent).toContain('Grants changed');
  expect(request).toHaveBeenLastCalledWith('staff/new/grants','PUT',{
    grants:[{permission:'appointments.read',effect:'revoke',reason:'Temporary coverage'}],
  });
  effect.value='grant';
  await fireEvent(effect,new Event('change',{bubbles:true}));
  request.mockResolvedValueOnce(undefined);
  await submit(dialogGrants);
  expect(request).toHaveBeenCalledWith('staff/new/grants','PUT',{
    grants:[{permission:'appointments.read',effect:'grant',reason:'Temporary coverage'}],
  });
});

test('branding previews changes and saves the current theme after a failed write',async()=>{
  const branding={...DEFAULT_BRANDING,clinic_name:'Pet Clinic',location_name:'Main'};
  const onUpdated=vi.fn();
  request.mockImplementation(async(path,method)=>{
    if(path==='branding'&&method==='PUT') throw new Error('Branding unavailable');
    throw new Error('Localization unavailable');
  });
  const {container}=render(<BrandingScreen branding={branding} onUpdated={onUpdated} onLocalizationUpdated={vi.fn()} />);
  await settle();
  await submit(container); expect(container.textContent).toContain('Branding unavailable');
  request.mockResolvedValueOnce(branding);
  await submit(container);
  expect(onUpdated).toHaveBeenCalledWith(branding);
  expect(container.textContent).toContain('Clinic branding saved.');
});

async function fill(element:HTMLInputElement,value:string){
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(element,value);
  await fireEvent(element,new Event('input',{bubbles:true}));
}

test('single sign-on settings test discovery, save configuration and manage staff links',async()=>{
  const config:OidcConfig={enabled:false,provider_name:'Clinic ID',issuer_url:'https://id.example.test',client_id:'clinic',
    scopes:'openid email',auto_link_by_email:false,has_client_secret:true,callback_url:null,links:[]};
  const member={id:'r',name:'Riley',email:'riley@example.test',active:true,role:'receptionist',grants:[],active_session_count:1};
  request.mockImplementation(async path=>(path==='staff'?[member]:{credentials:[],skills:[],alerts:[]}) as never);
  oidc.config.mockResolvedValue(config);
  oidc.discover.mockRejectedValueOnce(new Error('Discovery unavailable')).mockResolvedValueOnce({issuer:config.issuer_url});
  oidc.save.mockResolvedValue({...config,provider_name:'Updated ID'});
  oidc.link.mockResolvedValue({staff_id:'r',subject:'subject',issuer_url:config.issuer_url,email:null,linked_at:time,last_login_at:null});
  oidc.unlink.mockResolvedValue(undefined);
  const {container}=render(<TeamScreen user={staff('staff.manage')} />);
  await settle();
  await click(button(container,'Test Discovery'));
  expect(container.textContent).toContain('Discovery unavailable');
  await click(button(container,'Test Discovery'));
  expect(container.textContent).toContain('Discovery succeeded for https://id.example.test');
  const settings=button(container,'Save SSO settings').closest('form')!;
  await fill(get(settings,'input[maxlength="100"]'),'Updated ID');
  await click(get(settings,'input[type=checkbox]'));
  await fireEvent(settings,new Event('submit',{bubbles:true,cancelable:true}));
  expect(oidc.save).toHaveBeenCalledWith(expect.objectContaining({provider_name:'Updated ID',enabled:true}));
  const identity=button(container,'Save identity link').closest('form')!;
  const memberChoice=get<HTMLSelectElement>(identity,'select');
  memberChoice.value='r';
  await fireEvent(memberChoice,new Event('change',{bubbles:true}));
  await fill(get(identity,'input'),'  subject  ');
  await fireEvent(identity,new Event('submit',{bubbles:true,cancelable:true}));
  expect(oidc.link).toHaveBeenCalledWith('r','subject');
  expect(container.textContent).toContain('Staff identity linked.');
  await click(button(container,'Unlink identity'));
  expect(oidc.unlink).toHaveBeenCalledWith('r');
  expect(container.textContent).toContain('Staff identity unlinked.');
  await fill(get(settings,'input[type=url]'),'https://replacement.example.test');
  const [enable,autoLink,clearSecret]=settings.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
  expect(enable).toBeTruthy();
  await click(autoLink);
  await click(clearSecret);
  expect(get<HTMLInputElement>(settings,'input[type=password]').disabled).toBe(true);
  oidc.save.mockResolvedValueOnce({...config,issuer_url:'https://replacement.example.test',auto_link_by_email:true,
    has_client_secret:false});
  await fireEvent(settings,new Event('submit',{bubbles:true,cancelable:true}));
  expect(oidc.save).toHaveBeenLastCalledWith(expect.objectContaining({
    issuer_url:'https://replacement.example.test',auto_link_by_email:true,clear_client_secret:true,
  }));
  expect(memberChoice.value).toBe('');
  expect(container.textContent).toContain('Unlinked identities can link again');
});

test('localization previews invalid currency and persists a corrected clinic setting',async()=>{
  const brand={...DEFAULT_BRANDING,clinic_name:'Pet Clinic',location_name:'Main'};
  const locale={locale:'en-US',currency:'USD',time_zone:'UTC',date_format:'MDY',time_format:'24h',weight_unit:'kg'};
  let rejected=false;
  request.mockImplementation(async(_path,method,body)=>{
    if(method==='PUT'&&!rejected){rejected=true;throw new Error('Localization unavailable');}
    return (method==='PUT'?body:locale) as never;
  });
  const onUpdated=vi.fn();
  const {container}=render(<BrandingScreen branding={brand} onUpdated={vi.fn()} onLocalizationUpdated={onUpdated} />);
  await settle();
  const form=button(container,'Save localization').closest('form')!;
  const currency=get<HTMLInputElement>(form,'input[placeholder="USD"]');
  await fill(currency,'XX');
  expect(form.textContent).toContain('Enter a supported locale');
  await fill(currency,'eur');
  expect(currency.value).toBe('EUR');
  await fireEvent(form,new Event('submit',{bubbles:true,cancelable:true}));
  expect(container.textContent).toContain('Localization unavailable');
  expect(onUpdated).not.toHaveBeenCalled();
  await fill(get(form,'input[placeholder="en-US"]'),'en-GB');
  for(const [select,value] of [...form.querySelectorAll('select')].map(select=>[select,select.options[1].value] as const)){
    select.value=value;
    await fireEvent(select,new Event('change',{bubbles:true}));
  }
  await fireEvent(form,new Event('submit',{bubbles:true,cancelable:true}));
  expect(request).toHaveBeenLastCalledWith('clinic/localization','PUT',expect.objectContaining({locale:'en-GB',currency:'EUR'}));
  expect(form.textContent).toContain('Clinic localization saved.');
  expect(onUpdated).toHaveBeenCalledOnce();
});

test('branding rejects unsupported logos, previews a preset and retries a failed save',async()=>{
  const defaults={...DEFAULT_BRANDING,clinic_name:'Pet Clinic',location_name:'Main'};
  const brand={...defaults,logo_data_url:'data:image/png;base64,AA=='};
  let failed=false;
  request.mockImplementation(async(path,method,body)=>{
    if(path==='clinic/localization') return {locale:'en-US',currency:'USD',time_zone:'UTC',date_format:'MDY',time_format:'24h',weight_unit:'kg'} as never;
    if(method==='PUT'){
      if(!failed){failed=true;throw new Error('Branding unavailable');}
      return body as never;
    }
    return brand as never;
  });
  const onUpdated=vi.fn();
  const {container}=render(<BrandingScreen branding={brand} onUpdated={onUpdated} onLocalizationUpdated={vi.fn()} />);
  await click(button(container,'Remove logo'));
  const uploader=get<HTMLInputElement>(container,'input[type=file]');
  Object.defineProperty(uploader,'files',{value:[new File(['mock'],'invalid.txt',{type:'text/plain'})]});
  await fireEvent(uploader,new Event('change',{bubbles:true}));
  expect(container.textContent).toContain('Upload a PNG, JPEG, WebP, or GIF image.');
  const preset=get<HTMLButtonElement>(container,'.preset-card[aria-pressed=false]');
  await click(preset);
  expect(preset.getAttribute('aria-pressed')).toBe('true');
  await submit(container);
  expect(container.textContent).toContain('Branding unavailable');
  await click(button(container,'Reset defaults'));
  await submit(container);
  expect(onUpdated).toHaveBeenCalledWith(defaults);
});

test('branding validates upload size, previews an accepted image and persists edited clinic identity',async()=>{
  const branding={...DEFAULT_BRANDING,clinic_name:'Pet Clinic',location_name:'Main'};
  request.mockImplementation(async(path,_method,body)=>{
    if(path==='branding') return body as never;
    throw new Error('Localization unavailable');
  });
  const onUpdated=vi.fn();
  const {container}=render(<BrandingScreen branding={branding} onUpdated={onUpdated} onLocalizationUpdated={vi.fn()} />);
  const uploader=get<HTMLInputElement>(container,'input[type=file]');
  const upload=async(file:File)=>{
    Object.defineProperty(uploader,'files',{configurable:true,value:[file]});
    await fireEvent(uploader,new Event('change',{bubbles:true}));
  };
  await upload(new File([new Uint8Array(512*1024+1)],'big.png',{type:'image/png'}));
  expect(container.textContent).toContain('Logo image must be 512 KB or smaller.');
  let finishReading:()=>void;
  const loaded=new Promise<void>(resolve=>{finishReading=resolve;});
  const read=FileReader.prototype.readAsDataURL;
  vi.spyOn(FileReader.prototype,'readAsDataURL').mockImplementation(function(this:FileReader,file){
    this.addEventListener('loadend',()=>finishReading(),{once:true});
    read.call(this,file);
  });
  await act(async()=>{
    Object.defineProperty(uploader,'files',{configurable:true,value:[new File([new Uint8Array([0])],'logo.png',{type:'image/png'})]});
    uploader.dispatchEvent(new Event('change',{bubbles:true}));
    await loaded;
  });
  expect(get<HTMLImageElement>(container,'img[alt="Clinic logo preview"]').getAttribute('src')).toBe('data:image/png;base64,AA==');
  const fields=container.querySelectorAll<HTMLInputElement>('.branding-fields input:not([type])');
  for(const [index,value] of ['Updated Clinic','North','Caring for pets'].entries()) await fill(fields[index],value);
  const primary=get<HTMLInputElement>(container,'[aria-label="Primary color picker"]');
  await fill(primary,'#ffffff');
  expect(button(container,'Save branding').disabled).toBe(true);
  await fill(primary,branding.primary_color);
  await submit(container);
  expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({
    clinic_name:'Updated Clinic',location_name:'North',tagline:'Caring for pets',logo_data_url:'data:image/png;base64,AA==',
  }));
});

test('team actions issue a recovery link, report clipboard errors, and revoke active sessions',async()=>{
  const member={id:'r',name:'Riley',email:'riley@example.test',active:true,role:'receptionist',grants:[],active_session_count:2};
  let revoked=false;
  request.mockImplementation(async(path,method)=>{
    if(path==='staff') return [{...member,active_session_count:revoked?0:2}] as never;
    if(path==='staff-credentials') return {credentials:[],skills:[]} as never;
    if(path==='staff-credentials/alerts') return {alerts:[]} as never;
    if(path==='staff/r/tokens') return {path:'/staff/recovery/demo'} as never;
    if(path==='staff/r/sessions/revoke'&&method==='POST') revoked=true;
    return undefined as never;
  });
  const writeText=vi.fn().mockRejectedValueOnce(new Error('Denied')).mockResolvedValueOnce(undefined);
  vi.stubGlobal('navigator',Object.create(navigator,{clipboard:{value:{writeText}}}));
  const {container}=render(<TeamScreen user={staff('staff.manage')} />);
  await settle();
  await click(button(container,'Invite / Reset link'));
  let dialog=get(container,'dialog');
  await click(button(dialog,'Generate recovery link'));
  expect(request).toHaveBeenCalledWith('staff/r/tokens','POST',{purpose:'recovery'});
  const link=new URL('/staff/recovery/demo',location.href).href;
  expect(get(dialog,'input')).toHaveProperty('value',link);
  await click(button(dialog,'Copy link'));
  expect(dialog.textContent).toContain('Could not copy the link');
  await click(button(dialog,'Copy link'));
  expect(writeText).toHaveBeenCalledWith(link);
  await click(button(dialog,'Close dialog'));
  await click(button(container,'Revoke sessions'));
  dialog=get(container,'dialog');
  await click(button(dialog,'Revoke sessions'));
  expect(request).toHaveBeenCalledWith('staff/r/sessions/revoke','POST');
  expect(button(container,'Revoke sessions').disabled).toBe(true);
});

test('editing your own account preserves its active status and MFA reset requires confirmation',async()=>{
  const user=staff('staff.manage');
  const member={...user,active:true,grants:[],active_session_count:1};
  let required=false;
  request.mockImplementation(async(path,method)=>{
    if(path==='staff') return [{...member,mfa_required:required}] as never;
    if(path==='staff-credentials') return {credentials:[],skills:[]} as never;
    if(path==='staff-credentials/alerts') return {alerts:[]} as never;
    if(path==='admin/staff/u/mfa/policy'&&method==='PATCH') required=true;
    return undefined as never;
  });
  const confirm=vi.spyOn(window,'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const onSelfUpdated=vi.fn();
  const {container}=render(<TeamScreen user={user} onSelfUpdated={onSelfUpdated} />);
  await settle();
  await click(button(container,'Edit Vet'));
  const dialog=get(container,'dialog');
  expect(get<HTMLSelectElement>(dialog,'[name=active]').disabled).toBe(true);
  get<HTMLInputElement>(dialog,'[name=name]').value='Updated';
  await submit(dialog);
  expect(request).toHaveBeenCalledWith('staff/u','PUT',{active:true,name:'Updated',email:user.email,role:user.role});
  await click(button(container,'Require MFA'));
  expect(request).toHaveBeenCalledWith('admin/staff/u/mfa/policy','PATCH',{mfa_required:true});
  expect(button(container,'Make MFA optional')).toBeTruthy();
  await click(button(container,'Reset MFA'));
  expect(request).not.toHaveBeenCalledWith('admin/staff/u/mfa/reset','POST',undefined);
  await click(button(container,'Reset MFA'));
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledWith('admin/staff/u/mfa/reset','POST',undefined);
  expect(onSelfUpdated).toHaveBeenCalledTimes(3);
});
