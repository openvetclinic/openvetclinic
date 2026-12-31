import { expect, test, type APIResponse, type Page } from '@playwright/test';
import { loginAsAdmin, mainNavigation, openWorkspacePage, uniqueSuffix } from './helpers.js';

async function json<T>(response: APIResponse): Promise<T> {
  await expect(response).toBeOK();
  return response.json();
}

async function createFixture<T>(page: Page, path: string, data: Record<string, unknown>) {
  return json<T>(await page.request.post('/api/v1/' + path, { data }));
}

function offsetDate(date: string, days: number) {
  return new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
}

test.use({ actionTimeout: 10_000 });

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page);
});

test('inpatient census links to the seeded hourly flowsheet and read-only wall board', async ({ page }) => {
  await openWorkspacePage(page, 'Inpatient');
  await expect(page.getByRole('heading', { name: 'Current census' })).toBeVisible();
  const admission = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Fig', exact: true }) });
  await expect(admission).toContainText('Overnight hydration and observation');
  await admission.getByRole('link', { name: 'Open flowsheet' }).click();
  await expect(page.getByRole('heading', { name: 'Fig · Flowsheet' })).toBeVisible();
  const grid = page.getByRole('region', { name: 'Scrollable hourly treatment grid' });
  await expect(grid.getByRole('rowheader', { name: /Fluid therapy/ })).toBeVisible();
  await grid.getByRole('button', { name: /^Vitals check .*:/ }).first().click();
  const treatment = page.getByRole('dialog', { name: /^Vitals check · / });
  await expect(treatment.getByLabel('Notes', { exact: true })).toBeVisible();
  await treatment.getByRole('button', { name: 'Close dialog' }).click();

  await page.getByRole('link', { name: /Back to inpatient/ }).click();
  await page.getByRole('link', { name: 'Wall TV view' }).click();
  await expect(page.getByRole('heading', { name: 'Clinic status board' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^Inpatient Ward \d+ admitted$/ })).toBeVisible();
  await expect(page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Fig', exact: true }) })
    .filter({ hasText: /ICU ·/ })).toBeVisible();
  await expect(mainNavigation(page)).toBeHidden();
});

test('staff filter lab results and request and view imaging from a patient chart', async ({ page }) => {
  const suffix = uniqueSuffix();
  const { patients } = (await json<{ name: string; patients: { id: string; name: string }[] }[]>(
    await page.request.get('/api/v1/clients', { params: { q: 'Fig' } }))).find(client => client.name === 'Marcus Lee')!;
  const patientId = patients.find(patient => patient.name === 'Fig')!.id;
  const doctors = await json<{ name: string; id: string }[]>(await page.request.get('/api/v1/labs/doctors'));
  const doctor = doctors.find(row => row.name === 'Dr. Maya Chen')!;
  const abnormal = `E2E chemistry abnormal ${suffix}`;
  const normal = `E2E chemistry normal ${suffix}`;
  for (const [panel, glucose] of [[abnormal, 145], [normal, 90]] as const) {
    const orders = `patients/${patientId}/labs/orders`;
    const { id } = await createFixture<{ id: string }>(page, orders, {
      assigned_doctor_id: doctor.id, destination_type: 'in_house', provider_name: 'Demo analyzer',
      panel_code: 'CHEM10', panel_name: panel, specimen: 'Serum',
    });
    await createFixture(page, `${orders}/${id}/results`, {
      results: [{ analyte_code: 'GLU', analyte_name: 'Glucose', value_numeric: glucose, unit: 'mg/dL', ref_low: '70', ref_high: '120' }],
    });
  }

  await openWorkspacePage(page, 'Lab results', 'Lab results queue');
  await page.getByRole('combobox', { name: 'Doctor', exact: true }).selectOption('all');
  const flagged = page.getByRole('heading', { name: `Fig · ${abnormal}` });
  const unflagged = page.getByRole('heading', { name: `Fig · ${normal}` });
  await expect(unflagged).toBeVisible();
  await page.getByRole('checkbox', { name: 'Abnormal only' }).check();
  await expect(unflagged).toBeHidden();
  await expect(flagged).toBeVisible();
  const flaggedResult = page.getByRole('listitem').filter({ has: flagged });
  await expect(flaggedResult.getByRole('row').filter({ hasText: 'Glucose' })).toContainText('145');
  await flagged.getByRole('link', { name: 'Fig', exact: true }).click();

  const description = `Demo radiograph ${suffix}`;
  await page.getByRole('navigation', { name: 'Chart sections' }).getByRole('button', { name: 'Imaging', exact: true }).click();
  await page.getByRole('combobox', { name: 'Modality', exact: true }).selectOption('DX');
  await page.getByLabel('Study requested').fill(description);
  await page.getByRole('button', { name: 'Request imaging' }).click();
  await expect(page.getByText(description, { exact: true })).toBeVisible();
  const worklist = mainNavigation(page).getByRole('link', { name: 'Imaging worklist', exact: true });
  await worklist.click();
  await expect(worklist).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Imaging worklist' })).toBeVisible();
  const request = page.getByRole('listitem').filter({ hasText: description });
  await expect(request).toContainText('Accession');
  await request.getByRole('link', { name: 'Open patient imaging' }).click();
  const chartOrder = page.getByRole('listitem').filter({ hasText: description });
  await expect(chartOrder).toContainText('requested');
  await chartOrder.getByRole('button', { name: 'Cancel request' }).click();
  await expect(chartOrder).toContainText('cancelled');
});

test('staff approve a portal refill, filter decisions, and view a controlled bottle ledger', async ({ page }) => {
  const suffix = uniqueSuffix();
  const email = `refill-${suffix}@example.test`;
  const patient = `Refill Pet ${suffix}`;
  const { id: ownerId } = await createFixture<{ id: string }>(page, 'clients', { name: `Refill Client ${suffix}`, email });
  const { id: patientId } = await createFixture<{ id: string }>(page, `clients/${ownerId}/patients`, { name: patient, species: 'Dog' });
  const { id: prescription } = await createFixture<{ id: string }>(page, `patients/${patientId}/prescriptions`, {
    drug: 'Gabapentin', ingredients: 'gabapentin', strength: '100', strength_unit: 'mg/capsule',
    dose: '1', dose_unit: 'capsules', route: 'By mouth', frequency: 'Every 24 hours', duration_days: 3,
    quantity: '3', quantity_unit: 'capsules', refills: 1, review_warnings: true,
  });
  const { dev_token: token } = await createFixture<{ dev_token?: string }>(page, 'portal/magic-link', { email });
  expect(token, 'The local demo should return a portal sign-in token').toBeTruthy();
  await createFixture(page, 'portal/verify', { token });
  await createFixture(page, 'portal/refill-requests', { prescription_id: prescription });

  await openWorkspacePage(page, 'Refill queue', 'DVM refill approval queue');
  const refill = page.getByRole('article').filter({ has: page.getByRole('heading', { name: `${patient} · Gabapentin` }) });
  await expect(refill).toContainText('1 refills remaining');
  await refill.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Refill approved.' })).toBeVisible();
  await expect(refill).toBeHidden();
  await page.getByRole('combobox', { name: 'Status', exact: true }).selectOption('approved');
  await expect(refill).toContainText('Reviewed by Alex Rivera');

  const { today } = await json<{ today: string }>(await page.request.get('/api/v1/clinic'));
  const bottle = `E2E-${suffix.toUpperCase()}`;
  const lot = `Demo lot ${suffix}`;
  await createFixture(page, 'controlled-drugs', {
    bottle_code: bottle, drug: 'Demo controlled product', strength: '5', strength_unit: 'mg/tablet',
    schedule: 'IV', lot, unit: 'tablets', opening_quantity: '20', received_on: today,
    supplier_name: 'Demo supplier', supplier_address: '1 Example Street', supplier_registration: 'DEMO-SUPPLIER',
    receipt_reference: bottle, registrant_name: 'Demo clinic', registrant_address: '2 Example Street', registrant_number: 'DEMO-CLINIC',
  });
  await openWorkspacePage(page, 'Controlled drug log');
  await page.getByRole('combobox', { name: 'Bottle', exact: true }).selectOption({ label: `${bottle} · Demo controlled product` });
  await expect(page.getByText(`Schedule IV · Lot ${lot}`)).toBeVisible();
  await expect(page.getByText('20 tablets', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Bottle activity' })).toBeVisible();
  await expect(page.getByText('No movements or counts recorded.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Export bottle report' })).toHaveAttribute('href', /\/report\.csv$/);
});

test('staff filter the roster, log boarding care, and check in a grooming appointment', async ({ page }) => {
  const suffix = uniqueSuffix();
  await openWorkspacePage(page, 'Staff roster');
  await expect(page.getByRole('heading', { name: 'Weekly roster' })).toBeVisible();
  const doctor = page.getByRole('row').filter({ hasText: 'Dr. Maya Chen' });
  const kennelStaff = page.getByRole('row').filter({ hasText: 'Sam Patel' });
  await expect(doctor).toBeVisible();
  await expect(kennelStaff).toBeVisible();
  await page.getByRole('group', { name: 'Filter by staff role' }).getByRole('button', { name: 'Doctors (DVM)' }).click();
  await expect(kennelStaff).toBeHidden();
  await expect(doctor).toBeVisible();

  await openWorkspacePage(page, 'Boarding', 'Boarding schedule');
  await expect(page.getByRole('heading', { name: 'Kennel & run calendar' })).toBeVisible();
  const stay = page.getByRole('row').filter({ has: page.getByRole('button', { name: 'Details & care' }) }).filter({ hasText: 'Maple' });
  await expect(stay).toContainText('Large Run 1');
  await stay.getByRole('button', { name: 'Details & care' }).click();
  const care = page.getByRole('dialog', { name: 'Maple · R-1' });
  await expect(care.getByRole('heading', { name: 'Daily care log' })).toBeVisible();
  const note = `Demo meal observed ${suffix}`;
  await care.getByLabel('Notes', { exact: true }).fill(note);
  await care.getByRole('button', { name: 'Log care' }).click();
  await expect(care.getByText(note, { exact: true })).toBeVisible();
  await care.getByRole('button', { name: 'Close dialog' }).click();

  await openWorkspacePage(page, 'Grooming');
  await page.getByRole('button', { name: 'Book grooming', exact: true }).click();
  const booking = page.getByRole('dialog', { name: 'Book grooming' });
  await booking.getByLabel('Find client or pet').fill('Maple');
  await booking.getByRole('combobox', { name: 'Client', exact: true }).selectOption({ label: 'Olivia Bennett' });
  await booking.getByRole('combobox', { name: 'Patient', exact: true }).selectOption({ label: 'Maple (Dog)' });
  await booking.getByRole('combobox', { name: 'Groomer', exact: true }).selectOption({ label: 'Sam Patel' });
  await booking.getByRole('combobox', { name: 'Service', exact: true }).selectOption({ label: 'Bath & brush · 45 min · $45.00' });
  const coat = `Demo coat note ${suffix}`;
  await booking.getByLabel('Coat notes').fill(coat);
  await booking.getByRole('button', { name: 'Book grooming', exact: true }).click();
  await expect(booking).toBeHidden();
  const appointment = page.getByRole('article').filter({ hasText: coat });
  await expect(appointment.getByRole('heading', { name: 'Maple Scheduled' })).toBeVisible();
  await appointment.getByRole('button', { name: 'Check in', exact: true }).click();
  await expect(appointment.getByRole('heading', { name: 'Maple Checked in' })).toBeVisible();
  await appointment.getByRole('button', { name: 'Cancel booking', exact: true }).click();
  const cancel = page.getByRole('dialog', { name: 'Cancel grooming booking' });
  await cancel.getByLabel('Cancellation reason').fill('Release the demo grooming slot for the next run');
  await cancel.getByRole('button', { name: 'Confirm cancellation' }).click();
  await expect(appointment.getByRole('heading', { name: 'Maple Cancelled' })).toBeVisible();
});

test('staff filter expiry lots, manage a purchasing vendor, and view dated operational reports', async ({ page }) => {
  const suffix = uniqueSuffix();
  const { location } = await json<{ location: { id: string; today: string } }>(await page.request.get('/api/v1/inventory'));
  const { id: item } = await createFixture<{ id: string }>(page, 'catalog', {
    code: `E2E-${suffix}`, description: `Demo stock product ${suffix}`, kind: 'product', category: 'Supplies', unit: 'each',
    track_stock: true, purchase_unit: 'box', units_per_purchase: 10,
  });
  const soon = `Expiring-${suffix}`;
  const later = `Current-${suffix}`;
  for (const [lot, days] of [[soon, 10], [later, 60]] as const) {
    await createFixture(page, 'inventory/movements', { kind: 'receive', location_id: location.id, item_id: item,
      lot_number: lot, expires_on: offsetDate(location.today, days), quantity: 1, reason: 'Demo stock setup' });
  }

  await openWorkspacePage(page, 'Inventory');
  const soonRow = page.getByRole('row').filter({ hasText: soon }).filter({ hasText: 'Expiring soon' });
  const laterLot = page.getByRole('cell', { name: later, exact: true });
  await expect(soonRow).toContainText('10 each');
  await expect(laterLot).toBeVisible();
  await page.getByRole('checkbox', { name: 'Expired or expiring in 30 days' }).check();
  await expect(laterLot).toBeHidden();
  await expect(soonRow).toBeVisible();

  const tabs = page.getByRole('navigation', { name: 'Inventory sections' });
  await tabs.getByRole('button', { name: 'Vendors', exact: true }).click();
  await page.getByRole('button', { name: 'New vendor', exact: true }).click();
  const vendor = `Demo vendor ${suffix}`;
  await page.getByLabel('Vendor name').fill(vendor);
  await page.getByRole('button', { name: 'Save vendor', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: vendor })).toContainText('Active');
  await tabs.getByRole('button', { name: 'Purchase orders', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Purchase orders', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New purchase order', exact: true })).toBeEnabled();

  await openWorkspacePage(page, 'Reports', 'Daily clinic dashboard');
  const reportNav = page.getByRole('navigation', { name: 'Report types' });
  await expect(page.getByRole('table', { name: 'Appointments & patients' })).toBeVisible();
  await reportNav.getByRole('link', { name: 'Operations' }).click();
  await expect(page.getByRole('heading', { name: 'Operational report' })).toBeVisible();
  const utilization = page.getByRole('heading', { name: 'Provider utilization' });
  await expect(utilization).toBeVisible();
  await page.getByLabel('From', { exact: true }).fill(offsetDate(location.today, 1));
  await page.getByLabel('Through', { exact: true }).fill(location.today);
  const applyDates = page.getByRole('button', { name: 'Apply dates' });
  await applyDates.click();
  await expect(page.getByRole('alert')).toContainText('with the start on or before the end');
  await expect(utilization).toBeHidden();

  const yesterday = offsetDate(location.today, -1);
  await page.getByLabel('From', { exact: true }).fill(yesterday);
  const report = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/v1/reports/operational' && url.searchParams.get('from') === yesterday
      && url.searchParams.get('to') === location.today;
  }, { timeout: 10_000 });
  await applyDates.click();
  expect((await report).ok()).toBe(true);
  await expect(utilization).toBeVisible();
  await expect(page.getByRole('alert')).toBeHidden();
});
