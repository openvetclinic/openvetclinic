import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';

export function uniqueSuffix() {
  return randomUUID().split('-')[0];
}

export function mainNavigation(page: Page) {
  return page.getByRole('navigation', { name: 'Main navigation' });
}

export async function openWorkspacePage(page: Page, link: string, heading = link) {
  const target = mainNavigation(page).getByRole('link', { name: link, exact: true });
  await target.click();
  await expect(target).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: heading, level: 1, exact: true })).toBeVisible();
}

export async function loginAsAdmin(page: Page) {
  await page.goto('/');
  await page.getByLabel('Email', { exact: true }).fill('admin@willowcreek.vet');
  await page.getByLabel('Password', { exact: true }).fill('demo1234');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(mainNavigation(page)).toBeVisible();
}
