import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

// T-0326 (ADR-105 4): an admin edits a company in Settings, on the MSW mock of S3's two routes.
test('[TEN-2] [NFR-8] an admin edits a company, and the new name shows in the list', async ({
  page,
}) => {
  await page.goto('/settings?section=companies');
  const table = page.getByRole('table', { name: 'Companies' });
  await table.getByRole('button', { name: 'Edit Harbour Goods' }).click();
  await expect(page.getByRole('heading', { name: 'Edit Harbour Goods' })).toBeVisible();
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id),
  ).toEqual([]);

  // The stored colour is one of the eight swatches, so it is not offered twice.
  await expect(page.getByRole('radio')).toHaveCount(8);
  const name = page.getByRole('textbox', { name: /^Trading name/ });
  await name.fill('');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Enter the trading name.')).toBeVisible();
  await expect(name).toBeFocused();

  await name.fill('Harbour Homeware');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(table).toContainText('Harbour Homeware');

  // Back opens the form again, with what is stored now.
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Edit Harbour Homeware' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(table).toBeVisible();
});

test('[ORD-9] [NFR-8] an admin sets the hours across midnight, from 0 to 12', async ({ page }) => {
  await page.goto('/settings');
  const hours = page.getByRole('textbox', { name: /^Hours across midnight/ });
  await expect(hours).toHaveValue('3');
  await hours.fill('13');
  await page.getByRole('button', { name: 'Save setting' }).click();
  await expect(page.getByText('From 0 to 12')).toBeVisible();
  await expect(hours).toBeFocused();
  await hours.fill('0');
  await page.getByRole('button', { name: 'Save setting' }).click();
  await expect(page.getByText('Setting saved')).toBeVisible();
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id),
  ).toEqual([]);
});
