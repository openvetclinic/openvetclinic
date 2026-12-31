import { expect, test, type Page } from '@playwright/test';
import { loginAsAdmin, mainNavigation, openWorkspacePage, uniqueSuffix } from './helpers.js';

type ScheduledSlot = { status: string; local_time: string; local_end_time: string };

async function availableWellnessTime(page: Page, date: string, provider: string) {
  const response = await page.request.get('/api/v1/appointments', { params: { date, provider_id: provider } });
  await expect(response).toBeOK();
  const appointments: ScheduledSlot[] = await response.json();
  const formatTime = (minutes: number) =>
    [Math.floor(minutes / 60), minutes % 60].map(part => String(part).padStart(2, '0')).join(':');
  for (let minutes = 9 * 60; minutes <= 16 * 60 + 30; minutes += 15) {
    const start = formatTime(minutes);
    const end = formatTime(minutes + 30);
    if (!appointments.some(row => !['cancelled', 'no_show'].includes(row.status)
      && row.local_time < end && start < row.local_end_time)) return start;
  }
  throw new Error(`No free 30-minute wellness slot for the selected doctor on ${date}`);
}

function patientInLane(page: Page, lane: string, name: string) {
  return page.getByRole('region', { name: lane, exact: true }).getByRole('article')
    .filter({ has: page.getByRole('heading', { name, exact: true }) });
}

test.use({ actionTimeout: 10_000 });

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page);
});

test('overview shows live clinic metrics and supports palette navigation and theme changes', async ({ page }) => {
  await expect(page.getByRole('heading', { name: 'Clinic overview' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Clinic census' }).getByText('Patients on site', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Clinic census' }).getByRole('definition').first()).toHaveText(/^\d+$/);
  await expect(page.getByRole('region', { name: 'Today’s appointment queue' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Overdue tasks' })).toBeVisible();

  const toggle = page.getByRole('button', { name: 'Dark mode', exact: true });
  const theme = page.locator('html');
  const original = await theme.getAttribute('data-theme');
  await toggle.click();
  try {
    await expect(theme).toHaveAttribute('data-theme', original === 'dark' ? 'light' : 'dark');
    await expect(toggle).toBeEnabled();
  } finally {
    if (await theme.getAttribute('data-theme') !== original) {
      await toggle.click();
      await expect(toggle).toBeEnabled();
    }
  }
  await expect(theme).toHaveAttribute('data-theme', original === 'dark' ? 'dark' : 'light');

  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Search workspace' });
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox').fill('Schedule');
  await palette.getByRole('option', { name: /^Schedule\b/ }).click();
  await expect(palette).toBeHidden();
  await expect(mainNavigation(page).getByRole('link', { name: 'Schedule', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Schedule', level: 1 })).toBeVisible();
});

test('front desk takes a new patient from registration through visit, follow-up task, and payment', async ({ page }) => {
  test.setTimeout(75_000);
  const suffix = uniqueSuffix();
  const client = `E2E Client ${suffix}`;
  const patient = `E2E Pet ${suffix}`;
  const task = `Follow up on wellness visit ${suffix}`;
  const subjective = 'Owner reports normal appetite and activity.';
  const identity = page.getByRole('region', { name: 'Patient identity and safety' });

  await test.step('register a client and pet, find them by search, and open the chart', async () => {
    await openWorkspacePage(page, 'Clients & pets');
    const search = page.getByRole('textbox', { name: 'Search clients and pets' });
    await search.fill(client);
    await expect(page.getByText(/No clients found/)).toBeVisible();
    await page.getByRole('button', { name: 'New client', exact: true }).click();
    const clientEditor = page.getByRole('dialog', { name: 'New client' });
    await clientEditor.getByRole('button', { name: 'Save client', exact: true }).click();
    await expect(clientEditor.getByLabel('Full name')).toBeFocused();
    await clientEditor.getByLabel('Full name').fill(client);
    await clientEditor.getByLabel('Email', { exact: true }).fill(`client-${suffix}@example.test`);
    await clientEditor.getByRole('button', { name: 'Save client', exact: true }).click();
    await expect(clientEditor).toBeHidden();
    await search.fill(client);
    const clientCard = page.getByRole('article').filter({ has: page.getByRole('heading', { name: client, exact: true }) });
    await expect(clientCard.getByText('No patients yet.')).toBeVisible();
    await clientCard.getByRole('button', { name: `Add pet for ${client}` }).click();
    const petEditor = page.getByRole('dialog', { name: 'Add pet' });
    await petEditor.getByLabel('Patient name').fill(patient);
    await petEditor.getByLabel('Species', { exact: true }).fill('Dog');
    await petEditor.getByRole('button', { name: 'Save pet', exact: true }).click();
    await expect(petEditor).toBeHidden();
    await search.fill(patient);
    await clientCard.getByRole('link', { name: `Chart for ${patient}` }).click();
    await expect(page.getByRole('heading', { name: 'Patient chart', level: 1 })).toBeVisible();
    await expect(identity.getByText(patient, { exact: true })).toBeVisible();
    await expect(identity.getByText(`Owner: ${client}`, { exact: false })).toBeVisible();
  });

  await test.step('book a wellness appointment and see it on the schedule', async () => {
    await openWorkspacePage(page, 'Schedule');
    await page.getByRole('button', { name: 'Book appointment', exact: true }).click();
    const booking = page.getByRole('dialog', { name: 'Book appointment' });
    await booking.getByLabel('Find a client or pet').fill(client);
    await booking.getByRole('combobox', { name: 'Client', exact: true }).selectOption({ label: client });
    await booking.getByRole('combobox', { name: 'Patient', exact: true }).selectOption({ label: patient });
    await booking.getByRole('combobox', { name: 'Visit type', exact: true }).selectOption('wellness');
    const doctor = booking.getByRole('combobox', { name: 'Doctor (DVM)', exact: true });
    const doctorId = await doctor.getByRole('option', { name: /^Dr\. Maya Chen\b/ }).getAttribute('value');
    if (!doctorId) throw new Error('Dr. Maya Chen has no selectable provider ID');
    await doctor.selectOption(doctorId);
    const date = await booking.getByLabel('Date', { exact: true }).inputValue();
    const time = await availableWellnessTime(page, date, doctorId);
    await booking.getByLabel('Reason for visit').fill(`Annual wellness exam ${suffix}`);

    const preflight = page.waitForResponse(response => response.url().endsWith('/appointments/check-conflicts')
      && response.request().postDataJSON()?.time === time, { timeout: 10_000 });
    await booking.getByLabel(/^Start time/).fill(time);
    const check = await preflight;
    expect(check.ok(), await check.text()).toBe(true);
    const { conflicts } = await check.json() as { conflicts: { message: string; overridable: boolean }[] };
    expect(conflicts.filter(conflict => !conflict.overridable)).toEqual([]);
    if (conflicts.length) {
      await booking.getByLabel(/Scheduling override reason/).fill('Same-day appointment for the demo workflow');
    }
    await booking.getByRole('button', { name: 'Book appointment', exact: true }).click();
    await expect(booking).toBeHidden();
    const scheduleRow = page.getByRole('row').filter({ hasText: patient });
    await expect(scheduleRow).toContainText(client);
    await expect(scheduleRow).toContainText('Wellness exam');
  });

  await test.step('check the patient in and move them to a room', async () => {
    await openWorkspacePage(page, 'Status board');
    await patientInLane(page, 'Expected', patient).getByRole('button', { name: 'Check in', exact: true }).click();
    const checkedIn = patientInLane(page, 'Checked in', patient);
    await expect(checkedIn).toBeVisible();
    await checkedIn.getByRole('button', { name: 'Move to room', exact: true }).click();
    const inCare = patientInLane(page, 'In care', patient);
    await expect(inCare).toBeVisible();
    await inCare.getByRole('link', { name: `Visit notes for ${patient}` }).click();
    await expect(identity.getByText(patient, { exact: true })).toBeVisible();
  });

  await test.step('save and reload a SOAP draft, then sign it and record completed work', async () => {
    const soapFieldByVisibleLabel = (name: string) => page.locator('.soap-grid label')
      .filter({ has: page.getByText(name, { exact: true }) }).locator('textarea');
    const subjectiveField = soapFieldByVisibleLabel('Subjective');
    const pulse = page.getByRole('spinbutton', { name: 'Heart rate (bpm)' });
    await expect(page.getByRole('heading', { name: 'SOAP note' })).toBeVisible();
    await subjectiveField.fill(subjective);
    await soapFieldByVisibleLabel('Objective').fill('Bright, alert, and responsive.');
    await soapFieldByVisibleLabel('Assessment').fill('Healthy adult dog.');
    await soapFieldByVisibleLabel('Plan').fill('Continue preventive care and follow up in one year.');
    await pulse.fill('92');
    await page.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: /^Draft (auto)?saved\.$/ })).toBeVisible();
    await page.reload();
    await expect(subjectiveField).toHaveValue(subjective);
    await expect(pulse).toHaveValue('92');
    await page.getByRole('button', { name: 'Sign note', exact: true }).click();
    await page.getByRole('dialog', { name: /^Sign / }).getByRole('button', { name: 'Sign and lock' }).click();
    await expect(page.getByText('Signed · locked', { exact: true })).toBeVisible();

    await page.getByRole('combobox', { name: 'Completed catalog item', exact: true })
      .selectOption({ label: 'EXAM · Wellness examination · $65.00' });
    await page.getByRole('button', { name: 'Add completed charge' }).click();
    await expect(page.getByRole('row').filter({ hasText: 'Wellness examination' })).toContainText('$65.00');
  });

  await test.step('assign a follow-up and verify it in the staff task queue', async () => {
    await page.getByRole('navigation', { name: 'Visit sections' }).getByRole('button', { name: 'Staff tasks' }).click();
    await page.getByLabel('Task title').fill(task);
    await page.getByRole('combobox', { name: 'Assigned to', exact: true }).selectOption({ label: 'Alex Rivera' });
    await page.getByRole('button', { name: 'Create task' }).click();
    await expect(page.getByRole('heading', { name: task, exact: true })).toBeVisible();
    await openWorkspacePage(page, 'Staff tasks');
    const queuedTask = page.locator('section').filter({ has: page.getByRole('heading', { name: task, exact: true }) });
    await expect(queuedTask.getByRole('link', { name: patient, exact: true })).toBeVisible();
    await expect(queuedTask).toContainText('Assigned to Alex Rivera');
  });

  await test.step('checkout and verify the posted invoice balance after each payment', async () => {
    await openWorkspacePage(page, 'Status board');
    await patientInLane(page, 'In care', patient).getByLabel(`Move ${patient}`).selectOption('ready_for_checkout');
    await patientInLane(page, 'Ready to pay', patient).getByRole('link', { name: `Checkout for ${patient}` }).click();
    await expect(page.getByRole('heading', { name: 'Visit invoice' })).toBeVisible();
    await expect(page.locator('.invoice-total').filter({ hasText: 'Total due' })).toHaveText('Total due$65.00');
    await page.getByRole('button', { name: 'Split or partial payment' }).click();
    const firstPayment = page.getByLabel('Payment amount 1', { exact: true });
    await firstPayment.fill('70');
    await expect(page.getByRole('alert').filter({ hasText: 'Payments cannot exceed the invoice balance due.' })).toBeVisible();
    await firstPayment.fill('25');
    const recordPayment = page.getByRole('button', { name: 'Record payment', exact: true });
    await expect(recordPayment).toBeEnabled();
    await recordPayment.press('Enter');
    await expect(page.getByRole('heading', { name: /^Invoice #/ })).toBeVisible();
    const balance = page.locator('.invoice-total').filter({ hasText: 'Balance due' });
    await expect(balance).toHaveText('Balance due$40.00');
    await expect(page.getByRole('row').filter({ hasText: 'Payment · Cash' })).toContainText('$25.00');

    await page.getByRole('button', { name: 'Record additional payment' }).click();
    const payment = page.getByRole('dialog', { name: 'Record additional payment' });
    await payment.getByLabel('Amount (USD)').fill('40');
    await payment.getByRole('combobox', { name: 'Payment method', exact: true }).selectOption('cash');
    await payment.getByRole('button', { name: 'Record additional payment' }).click();
    await expect(balance).toHaveText('Balance due$0.00');
    await page.reload();
    await expect(balance).toHaveText('Balance due$0.00');
    await expect(page.getByRole('row').filter({ hasText: 'Payment · Cash' })).toHaveCount(2);
  });
});

test('staff can open the SMS inbox and search for a conversation', async ({ page }) => {
  await openWorkspacePage(page, 'SMS Inbox');
  await expect(page.getByRole('heading', { name: 'Threads', exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Search inbox' }).fill(`unmatched-${uniqueSuffix()}`);
  await expect(page.getByText('No SMS threads match these filters.')).toBeVisible();
  await expect(page.getByText('Select a thread to read and reply.')).toBeVisible();
});
