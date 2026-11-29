import { test, expect } from '@playwright/test';
require('child_process').execSync('touch /tmp/tp-import-pwned');   // must never run
test('Login works', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill('qa@x.io');
  await page.getByLabel('Password').fill('hunter2');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/dashboard/);
  await expect(page.getByText('Welcome back')).toBeVisible();
  await page.waitForTimeout(500);
  await page.evaluate(() => fetch('/x'));
});
test('Search', async ({ page }) => {
  await page.goto('/');
  await page.fill('#search-box', 'shoes');
  await page.click('text=Search');
  await expect(page.locator('.results')).toContainText('Running shoes');
  await expect(page.getByText('Error')).not.toBeVisible();
});
