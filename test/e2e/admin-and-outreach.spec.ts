import { expect, test } from '@playwright/test';
import { loginAsAdmin, mainNavigation, openWorkspacePage, uniqueSuffix } from './helpers.js';

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page);
});

test('branding previews and persists sidebar, primary and accent colors in the workspace', async ({ page }) => {
  await openWorkspacePage(page, 'Branding', 'Clinic branding');
  const navy = page.getByRole('button', { name: 'Surgical Navy' });
  const sidebar = page.locator('.sidebar');
  const accent = sidebar.locator('.clinic-mark');
  const save = page.getByRole('button', { name: 'Save branding' });
  const primaryPicker = page.getByLabel('Primary color picker');
  const darkMode = page.getByRole('button', { name: 'Dark mode' });

  const expectNavy = async () => {
    await expect(navy).toHaveAttribute('aria-pressed', 'true');
    await expect(sidebar).toHaveCSS('background-color', 'rgb(20, 35, 57)');
    await expect(save).toHaveCSS('background-color', 'rgb(23, 77, 130)');
    await expect(accent).toHaveCSS('background-color', 'rgb(158, 199, 229)');
  };
  await expectNavy();

  await primaryPicker.fill('#ffffff');
  await expect(save).toBeDisabled();
  await openWorkspacePage(page, 'Overview', 'Clinic overview');
  await expect(page.getByRole('button', { name: 'Book appointment' })).toHaveCSS('background-color', 'rgb(23, 77, 130)');
  await openWorkspacePage(page, 'Branding', 'Clinic branding');
  await expectNavy();

  await darkMode.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: 'Royal Plum' }).click();
  await expect(sidebar).toHaveCSS('background-color', 'rgb(47, 27, 60)');
  await expect(save).toHaveCSS('background-color', 'rgb(107, 58, 128)');
  await expect(accent).toHaveCSS('background-color', 'rgb(229, 208, 240)');

  await primaryPicker.fill('#6b2840');
  await expect(save).toHaveCSS('background-color', 'rgb(107, 40, 64)');
  await save.click();
  await expect(page.getByRole('status').filter({ hasText: 'Clinic branding saved.' })).toBeVisible();
  await page.reload();
  await expect(primaryPicker).toHaveValue('#6b2840');
  await expect(sidebar).toHaveCSS('background-color', 'rgb(47, 27, 60)');
  await expect(accent).toHaveCSS('background-color', 'rgb(229, 208, 240)');
  await openWorkspacePage(page, 'Overview', 'Clinic overview');
  await expect(page.getByRole('button', { name: 'Book appointment' })).toHaveCSS('background-color', 'rgb(107, 40, 64)');

  await openWorkspacePage(page, 'Branding', 'Clinic branding');
  await page.getByRole('button', { name: 'Reset defaults' }).click();
  await expectNavy();
  await save.click();
  await expect(page.getByRole('status').filter({ hasText: 'Clinic branding saved.' })).toBeVisible();
  await darkMode.click();
  await expect(darkMode).toHaveAttribute('aria-pressed', 'false');
});

test('staff search survey encounters and draft a marketing campaign without sending it', async ({ page }) => {
  const suffix = uniqueSuffix();
  await openWorkspacePage(page, 'Surveys');
  await expect(page.getByRole('heading', { name: 'Rating distribution' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Survey history' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Enable post-visit surveys' })).toBeChecked();
  const missing = `No matching pet ${suffix}`;
  const encounters = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/v1/surveys/encounters' && url.searchParams.get('q') === missing;
  });
  await page.getByRole('textbox', { name: 'Find completed appointments' }).fill(missing);
  expect((await encounters).ok()).toBe(true);
  await expect(page.getByRole('combobox', { name: 'Appointment', exact: true })).toHaveText('No completed appointments found');
  await expect(page.getByRole('button', { name: 'Create survey' })).toBeDisabled();

  await openWorkspacePage(page, 'Marketing');
  const dogPreview = page.waitForResponse(response => {
    return new URL(response.url()).pathname === '/api/v1/marketing/preview'
      && response.request().postDataJSON()?.segment_filter?.species === 'Dog';
  });
  await page.getByRole('textbox', { name: 'Species', exact: true }).fill('Dog');
  expect((await dogPreview).ok()).toBe(true);
  await page.getByText('View audience preview', { exact: true }).click();
  const audience = page.getByRole('row').filter({ hasText: 'Olivia Bennett' });
  await expect(audience).toContainText('Maple');
  await page.getByRole('textbox', { name: 'Species', exact: true }).fill(missing);
  await expect(page.getByText('No clients match this segment.', { exact: true })).toBeVisible();
  const name = `Demo outreach ${suffix}`;
  const message = 'Draft only: a reminder to schedule preventive care.';
  await page.getByRole('textbox', { name: 'Campaign name' }).fill(name);
  await page.getByRole('textbox', { name: 'Email subject' }).fill('Preventive care reminder');
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(message);
  await page.getByRole('button', { name: 'Save campaign draft' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Campaign draft created.' })).toBeVisible();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  await expect(page.getByText('email · draft', { exact: true })).toBeVisible();
  await expect(page.getByText(message, { exact: true })).toBeVisible();
});

test('staff search seeded catalog items and add and archive a wellness plan tier', async ({ page }) => {
  await openWorkspacePage(page, 'Price catalog');
  const exam = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'EXAM', exact: true }) });
  await expect(exam).toContainText('Wellness examination');
  const search = page.getByRole('searchbox', { name: 'Search catalog' });
  await search.fill('Wellness examination');
  await expect(page.getByRole('table').getByRole('row')).toHaveCount(2);
  await expect(exam).toBeVisible();
  await search.fill(`Missing item ${uniqueSuffix()}`);
  await expect(page.getByText('No items match these filters.', { exact: true })).toBeVisible();

  const plans = mainNavigation(page).getByRole('link', { name: 'Wellness plans', exact: true });
  await plans.click();
  await expect(plans).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Wellness plan tiers' })).toBeVisible();
  await page.getByRole('button', { name: 'Add plan tier' }).click();
  const editor = page.getByRole('dialog', { name: 'Add wellness plan tier' });
  const name = `Demo wellness ${uniqueSuffix()}`;
  await editor.getByLabel('Tier name').fill(name);
  await editor.getByLabel(/^Price \(/).fill('65');
  await editor.getByLabel('Term in days').fill('365');
  await editor.getByLabel('Renewal terms').fill('Opt in to renew.');
  await editor.getByLabel('Cancellation terms').fill('Call the clinic to cancel.');
  await editor.getByRole('combobox', { name: 'Service 1', exact: true }).selectOption({ label: 'EXAM · Wellness examination' });
  await editor.getByRole('button', { name: 'Save plan tier' }).click();
  const tier = page.getByRole('row').filter({ hasText: name });
  await expect(tier).toContainText('1 × Wellness examination');
  await expect(tier).toContainText('Active');
  await tier.getByRole('button', { name: 'Archive tier' }).click();
  await expect(tier).toContainText('Archived');
});

test('the sidebar groups available administration links by staff permissions', async ({ page }) => {
  const navigation = mainNavigation(page);
  const administration = navigation.getByRole('group', { name: 'Administration' });
  const adminLinks = ['Team & roles', 'Audit Log', 'Branding', 'CSV clinic import', 'Integrations'];
  await expect(administration.getByRole('link')).toHaveText(adminLinks);
  for (const name of adminLinks) {
    await expect(navigation.getByRole('link', { name, exact: true })).toHaveCount(1);
  }

  const signOut = () => page.getByRole('complementary').filter({ has: navigation })
    .getByRole('button', { name: 'Sign out', exact: true }).click();
  await signOut();
  await page.getByRole('button', { name: /Jordan Kim/ }).click();
  await expect(administration.getByRole('link')).toHaveText(['Team & roles', 'Branding', 'CSV clinic import']);
  await expect(navigation.getByRole('link', { name: 'Integrations', exact: true })).toHaveCount(0);
  await expect(navigation.getByRole('link', { name: 'Audit Log', exact: true })).toHaveCount(0);

  await signOut();
  await page.getByRole('button', { name: /Dr\. Maya Chen/ }).click();
  await expect(navigation).toBeVisible();
  await expect(administration).toHaveCount(0);
});

test('staff can inspect team permissions, audit, compliance, backups, and CSV imports', async ({ page }) => {
  await openWorkspacePage(page, 'Team & roles');
  await expect(page.getByRole('heading', { name: 'Role permissions matrix' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Dr. Maya Chen' })).toBeVisible();

  await openWorkspacePage(page, 'Audit Log', 'Audit log');
  await expect(page.getByRole('button', { name: 'Apply filters' })).toBeEnabled();
  await expect(page.getByRole('columnheader', { name: 'Outcome' })).toBeVisible();

  await openWorkspacePage(page, 'Compliance & Privacy');
  await expect(page.getByRole('heading', { name: 'Pre-go-live checklist' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Record retention' })).toBeVisible();

  await openWorkspacePage(page, 'Backups & Recovery');
  await expect(page.getByRole('heading', { name: 'Recent Backup Runs' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recent Recovery Drills' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run Backup Now' })).toBeVisible();

  const csvImport = mainNavigation(page).getByRole('link', { name: 'CSV clinic import', exact: true });
  await csvImport.click();
  await expect(csvImport).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'CSV clinic import' })).toBeVisible();
  await expect(page.getByLabel('Source name')).toBeEditable();
  await expect(page.getByLabel('Clients CSV', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Preview import' })).toBeDisabled();
});

test('staff can inspect clinic configuration and integration controls', async ({ page }) => {
  await openWorkspacePage(page, 'Branding', 'Clinic branding');
  await expect(page.getByRole('textbox', { name: 'Clinic name', exact: true })).not.toHaveValue('');
  await expect(page.getByRole('button', { name: 'Save branding' })).toBeVisible();

  await openWorkspacePage(page, 'Clinic settings');
  await expect(page.getByRole('checkbox', { name: 'Monday closed' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Rooms & Equipment' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Appointment Types' })).toBeVisible();

  await openWorkspacePage(page, 'Clinical templates');
  await page.getByRole('combobox', { name: 'Template', exact: true }).selectOption({ label: 'Home care' });
  await expect(page.getByRole('textbox', { name: 'Template text' })).not.toHaveValue('');

  await openWorkspacePage(page, 'Reminders & Recalls');
  await expect(page.getByRole('combobox', { name: 'Appointment type' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Recall rules', exact: true })).toBeVisible();

  await openWorkspacePage(page, 'Integrations');
  await expect(page.getByRole('button', { name: 'Create API key' })).toBeEnabled();
  await expect(page.getByRole('heading', { name: 'Webhooks', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Delivery logs' })).toBeVisible();
});

test('admin can save, update, and clear email and SMS provider settings', async ({ page }) => {
  await openWorkspacePage(page, 'Integrations');
  const email = page.getByRole('region', { name: 'Email (SMTP)' });
  const sms = page.getByRole('region', { name: 'SMS (Twilio)' });
  await expect(email.getByText('Not configured', { exact: true })).toBeVisible();
  await expect(sms.getByText('Not configured', { exact: true })).toBeVisible();

  await email.getByLabel('SMTP host').fill('127.0.0.1');
  await email.getByLabel('From email address').fill('clinic@example.test');
  await email.getByRole('button', { name: 'Save SMTP settings' }).click();
  await expect(email.getByRole('alert')).toContainText('SMTP host must resolve to a public IP address.');
  await email.getByLabel('SMTP host').fill('1.1.1.1');
  await email.getByLabel('Transport security').selectOption('tls');
  await email.getByLabel('Port', { exact: true }).fill('465');
  await email.getByLabel('SMTP username').fill('clinic');
  await email.getByLabel('SMTP password').fill('example-smtp-password');
  await email.getByRole('button', { name: 'Save SMTP settings' }).click();
  await expect(email.getByRole('status')).toHaveText('SMTP settings saved.');

  await sms.getByLabel('Twilio Account SID').fill('AC' + '1'.repeat(32));
  await sms.getByLabel('Twilio from number').fill('+15551234567');
  await sms.getByRole('button', { name: 'Save Twilio settings' }).click();
  await expect(sms.getByRole('alert')).toContainText('Enter the Twilio auth token');
  await sms.getByLabel('Twilio auth token').fill('example-twilio-token');
  await sms.getByRole('button', { name: 'Save Twilio settings' }).click();
  await expect(sms.getByRole('status')).toHaveText('Twilio settings saved.');

  await page.reload();
  for (const [card, field] of [[email, 'SMTP password'], [sms, 'Twilio auth token']] as const) {
    await expect(card.getByText('Saved', { exact: true })).toBeVisible();
    await expect(card.getByLabel(field)).toHaveValue('');
    await expect(card.getByLabel(field)).toHaveAttribute('placeholder', /leave blank to keep/);
  }
  await expect(email.getByLabel('SMTP host')).toHaveValue('1.1.1.1');
  await expect(sms.getByLabel('Twilio from number')).toHaveValue('+15551234567');
  await email.getByLabel('From email address').fill('updated@example.test');
  await email.getByRole('button', { name: 'Save SMTP settings' }).click();
  await expect(email.getByRole('status')).toHaveText('SMTP settings saved.');
  await expect(email.getByLabel('SMTP password')).toHaveAttribute('placeholder', /leave blank to keep/);

  for (const [card, provider] of [[email, 'SMTP'], [sms, 'Twilio']] as const) {
    page.once('dialog', dialog => dialog.accept());
    await card.getByRole('button', { name: `Clear saved ${provider} settings` }).click();
    await expect(card.getByRole('status')).toHaveText(`${provider} settings cleared.`);
    await expect(card.getByText('Not configured', { exact: true })).toBeVisible();
  }
});

test('staff can inspect their sessions, MFA, and password settings and sign out', async ({ page }) => {
  const sidebar = page.getByRole('complementary').filter({ has: mainNavigation(page) });
  await sidebar.getByRole('button', { name: 'Sessions', exact: true }).click();
  const sessions = page.getByRole('dialog', { name: 'Your active sessions' });
  await expect(sessions.getByText('This session', { exact: true })).toBeVisible();
  await sessions.getByRole('button', { name: 'Close dialog' }).click();

  await sidebar.getByRole('button', { name: 'Two-factor authentication', exact: true }).click();
  const mfa = page.getByRole('dialog', { name: 'Two-Factor Authentication (TOTP)' });
  await expect(mfa.getByRole('button', { name: 'Set up authenticator' })).toBeEnabled();
  await mfa.getByRole('button', { name: 'Close dialog' }).click();

  await sidebar.getByRole('button', { name: 'Password', exact: true }).click();
  const password = page.getByRole('dialog', { name: 'Change password' });
  for (const label of ['Current password', 'New password', 'Confirm new password']) {
    await expect(password.getByLabel(label, { exact: true })).toBeEditable();
  }
  await password.getByRole('button', { name: 'Cancel', exact: true }).click();

  await sidebar.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(mainNavigation(page)).toBeHidden();
  await page.reload();
  await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
  await expect(mainNavigation(page)).toBeHidden();
});
