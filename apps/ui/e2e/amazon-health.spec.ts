import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0327 on the MSW mock of the T-1802 routes: Amazon health, feedback and review requests.
async function expectNoSeriousA11yIssues(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

/** Changes the page without a reload, which would reset the mock user. */
async function go(page: Page, path: string): Promise<void> {
  await page.evaluate((p) => {
    history.pushState({}, '', p);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

test('[HLT-1] [AT-22] Amazon health has a card per account and no eBay figure', async ({
  page,
}) => {
  await page.goto('/account-health');
  await expect(page.getByRole('table', { name: 'Amazon metrics' })).toHaveCount(2);
  const main = page.locator('main');
  await expect(main).not.toContainText(/transaction defect|seller level|late delivery|kestrel/i);
  await expectNoSeriousA11yIssues(page);

  // eBay's page has its own address and its own figures only.
  await page.getByRole('link', { name: 'eBay', exact: true }).click();
  await expect(page).toHaveURL(/\/account-health\/ebay$/);
  await expect(page.getByRole('table', { name: 'eBay metrics' }).first()).toBeVisible();
  await expect(main).not.toContainText(/order defect rate|valid tracking|seller feedback/i);
  await expect(page.getByRole('button', { name: 'Edit thresholds' })).toHaveCount(0);
});

test('[HLT-1] an admin changes a threshold and the band follows', async ({ page }) => {
  await page.goto('/account-health');
  const row = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: /Amazon UK · Northfield/ }) })
    .getByRole('table', { name: 'Amazon metrics' })
    .getByRole('row', { name: /^Late Shipment Rate/ });
  await expect(row).toContainText('Good');
  await page.getByRole('button', { name: 'Edit thresholds' }).click();
  const dialog = page.getByRole('dialog', { name: 'Amazon thresholds' });
  const amber = dialog.getByRole('textbox', { name: 'Late Shipment Rate, at risk, percent' });
  await expectNoSeriousA11yIssues(page);
  await amber.fill('9');
  await page.keyboard.press('Enter');
  await expect(dialog.getByText('At risk cannot be higher than critical.')).toBeVisible();
  await expect(amber).toBeFocused();
  await amber.fill('1.5');
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(row).toContainText('At risk from 1.5%');
  await expect(row).not.toContainText('Good');
});

test('[CS-4] [AT-22] View all opens that account’s Amazon feedback, and only Amazon’s', async ({
  page,
}) => {
  await page.goto('/account-health');
  await page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: /Amazon UK · Harbour/ }) })
    .getByRole('link', { name: 'View all' })
    .click();
  const table = page.getByRole('table', { name: 'Amazon feedback' });
  await expect(page.getByText('of 12 ratings')).toBeVisible();
  await expect(table.getByText(/^eBay/)).toHaveCount(0);
  await expectNoSeriousA11yIssues(page);

  await page.getByRole('tab', { name: 'Negative' }).click();
  await expect(page).toHaveURL(/rating=negative/);
  await expect(table.getByText('Negative').first()).toBeVisible();
  // A long comment is cut in the row and whole in the side panel.
  await table
    .getByRole('button', { name: /^Two of the six jars/ })
    .first()
    .click();
  const panel = page.getByRole('dialog', { name: 'Amazon feedback' });
  await expect(panel).toContainText('it was not ready in time.');
  await expectNoSeriousA11yIssues(page);
  await page.keyboard.press('Escape');
  await page.getByRole('combobox', { name: 'Amazon account' }).click();
  await page.getByRole('option', { name: 'All Amazon accounts' }).click();
  await expect(page).not.toHaveURL(/account=/);
});

test('[CS-4] [TEN-5] a company with fewer pages opens on its first page, not on an empty one', async ({
  page,
}) => {
  await page.goto('/customer-service/amazon-feedback?page=5');
  await expect(page.getByText('of 226 ratings')).toBeVisible();
  await page.getByRole('button', { name: /^Company:/ }).click();
  await page.getByRole('menuitemradio', { name: 'Harbour Goods' }).click();
  await expect(page.getByText('1-12 of 12 ratings')).toBeVisible();
  await expect(page.getByText('No Amazon feedback yet')).toHaveCount(0);
  await expect(page).not.toHaveURL(/page=/);
});

test('[CS-5] an admin turns review requests on after a clear question', async ({ page }) => {
  await page.goto('/customer-service/review-requests');
  await expect(page.getByText(/sends no buyer data/)).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  const toggle = page.getByRole('switch', { name: /Harbour/ });
  await expect(toggle).not.toBeChecked();
  await toggle.focus();
  await page.keyboard.press('Space');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Turn on' }).click();
  await expect(toggle).toBeChecked();
});

test('[PERM-3] a user without the tabs opens none of these pages', async ({ page }) => {
  await page.goto('/account-health');
  await page.getByRole('button', { name: /Sam Admin/ }).click();
  await page.getByRole('menuitemradio', { name: /Pat Packer/ }).click();
  for (const path of ['/account-health', '/customer-service/amazon-feedback'] as const) {
    await go(page, path);
    await expect(page.getByText('You do not have access to this page')).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
  }
});

test('[ORD-7] Amazon returns show the reason, the A-to-z flag and an estimated deadline', async ({
  page,
}) => {
  await page.goto('/orders/returns');
  const table = page.getByRole('table', { name: 'Returns and refunds' });
  const claim = table.getByRole('row').filter({ hasText: 'A-to-z claim' }).first();
  await expect(claim).toContainText('Amazon return');
  await expect(claim).toContainText('Estimate');
  await expect(table.getByRole('columnheader', { name: 'Answer by' })).toBeVisible();
  await expect(claim).toContainText(/\d{2}\/\d{2}\/\d{4}/);
  await expectNoSeriousA11yIssues(page);
});
