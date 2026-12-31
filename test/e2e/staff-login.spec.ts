import { expect, test } from '@playwright/test';

test('staff can sign in and open the clinic workspace', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Email', { exact: true }).fill('admin@willowcreek.vet');
  await page.getByLabel('Password', { exact: true }).fill('demo1234');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Clinic overview' })).toBeVisible();
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(navigation.getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
  await expect(navigation.getByRole('link', { name: 'Schedule' })).toBeVisible();
});

test('staff sign-in requires credentials and rejects an invalid password', async ({ page }) => {
  await page.goto('/');
  const email = page.getByLabel('Email', { exact: true });
  const password = page.getByLabel('Password', { exact: true });
  const signIn = page.getByRole('button', { name: 'Sign in', exact: true });

  await signIn.click();
  await expect(email).toBeFocused();
  await email.fill('admin@willowcreek.vet');
  await signIn.click();
  await expect(password).toBeFocused();

  await password.fill('not-the-demo-password');
  await signIn.click();
  await expect(page.getByRole('alert')).toHaveText('Invalid email or password.');
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toHaveCount(0);
});
