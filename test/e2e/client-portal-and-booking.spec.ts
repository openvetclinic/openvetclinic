import { expect, test, type Page } from '@playwright/test';
import { uniqueSuffix } from './helpers.js';

async function signInToDemoPortal(page: Page) {
  await page.goto('/#portal');
  await page.getByLabel('Email address', { exact: true }).fill('olivia@example.test');
  await page.getByRole('button', { name: 'Send sign-in link' }).click();
  await page.getByRole('link', { name: 'Open demo sign-in link' }).click();
  await page.getByRole('button', { name: 'Continue to portal', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Welcome, Olivia Bennett' })).toBeVisible();
}

test('the seeded household can view pet records, send a message, and select an online booking slot', async ({ page }) => {
  await signInToDemoPortal(page);
  await expect(page.getByRole('heading', { name: 'Maple', exact: true })).toBeVisible();
  const tabs = page.getByRole('navigation', { name: 'Client portal' });
  const sections = [
    ['Appointments', 'Upcoming appointments', 'Request an appointment'],
    ['Vaccines', 'Vaccines'],
    ['Discharge Instructions', 'Discharge instructions'],
    ['Prescriptions & Refills', 'Prescriptions & Refills', 'Refill requests'],
    ['Invoices & Receipts', 'Invoices & Receipts', 'Balance due', 'Payment receipts'],
    ['Documents', 'Documents', 'Upload a document'],
    ['Messages', 'Messages'],
  ];
  for (const [tabName, ...headings] of sections) {
    const tab = tabs.getByRole('button', { name: tabName, exact: true });
    await tab.click();
    await expect(tab).toHaveAttribute('aria-pressed', 'true');
    for (const name of headings) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  }

  const messages = page.getByRole('region', { name: 'Messages', exact: true });
  await messages.getByRole('combobox', { name: 'Pet (optional)' }).selectOption({ label: 'Maple' });
  const subject = `Demo question ${uniqueSuffix()}: When is Maple due for a wellness visit?`;
  await messages.getByRole('textbox', { name: 'Message', exact: true }).fill(subject);
  await messages.getByRole('button', { name: 'Send message' }).click();
  const sent = messages.getByRole('listitem').filter({ hasText: subject });
  await expect(sent).toContainText('Olivia Bennett');
  await expect(sent).toContainText('Maple');
  await expect(messages.getByRole('textbox', { name: 'Message', exact: true })).toBeEmpty();

  await page.getByRole('link', { name: 'Book a visit online' }).click();
  await expect(page).toHaveURL(/#book$/);
  await expect(page.getByRole('heading', { name: 'Book a visit for your pet' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Visit type' }).selectOption('wellness');
  const date = page.getByLabel('Date', { exact: true });
  const firstDay = await date.inputValue();
  const lastDay = await date.getAttribute('max');
  const days = Math.round((Date.parse(lastDay ?? '') - Date.parse(firstDay)) / 86_400_000);
  let openDay: string | undefined;
  for (let offset = 1; offset <= days && !openDay; offset++) {
    const candidate = new Date(Date.parse(firstDay) + offset * 86_400_000).toISOString().slice(0, 10);
    const response = await page.request.get('/api/v1/online-booking/slots', { params: { type_id: 'wellness', date: candidate } });
    await expect(response).toBeOK();
    if ((await response.json()).slots.length > 0) openDay = candidate;
  }
  expect(openDay, 'The demo calendar should have a future wellness slot').toBeDefined();
  await date.fill(openDay!);
  const slot = page.getByRole('group', { name: 'Available times' }).getByRole('button').first();
  await expect(slot).toHaveAttribute('aria-pressed', 'false');
  await slot.click();
  await expect(slot).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('You’re signed in as Olivia Bennett.', { exact: true })).toBeVisible();
  const pet = page.getByRole('checkbox', { name: 'Maple · Dog' });
  await pet.check();
  await expect(pet).toBeChecked();
  await page.getByRole('textbox', { name: 'Why are you booking?' }).fill('Annual wellness exam');
  await expect(page.getByRole('button', { name: 'Confirm booking', exact: true })).toBeEnabled();
});
