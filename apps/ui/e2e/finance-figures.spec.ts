import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0330 on the MSW mock of the M17 finance routes. No screenshot tests (ADR-046): axe, a phone's
// width and the flows. Each page load starts from the same seeded mock.

async function expectNoSeriousA11yIssues(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

const screens = [
  { name: 'VAT', path: '/finance', ready: 'For your information, never added above' },
  { name: 'P&L', path: '/finance/profit-and-loss?compare=true', ready: 'Left out' },
  { name: 'fees', path: '/finance/fees', ready: 'Derived' },
  { name: 'fee types', path: '/finance/fees?view=types', ready: 'Not decided' },
  { name: 'channel invoices', path: '/finance/fees?view=invoices', ready: 'Amazon UK' },
  { name: 'payouts', path: '/finance/payouts', ready: 'Still changing' },
  { name: 'transfers', path: '/finance/transfers', ready: 'ICT-' },
  { name: 'reports', path: '/finance/reports', ready: 'Expenses register' },
  { name: 'finance settings', path: '/finance/settings', ready: 'Who accounts for the VAT' },
] as const;

for (const s of screens) {
  test(`[NFR-8] ${s.name}: no serious accessibility issue, and it fits a phone`, async ({
    page,
  }) => {
    await page.goto(s.path);
    await expect(page.getByText(s.ready).first()).toBeVisible();
    await expectNoSeriousA11yIssues(page);
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.getByText(s.ready).first()).toBeAttached();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      375,
    );
  });
}

test('[VQ-3] [VQ-4] a period is checked, opened to its rows, filed and stays on screen', async ({
  page,
}) => {
  await page.goto('/finance');
  const settlement = page.getByRole('table', { name: 'VAT settlement' });
  await settlement.getByRole('button', { name: /VAT on sales at 20%/ }).click();
  const rows = page.getByRole('dialog', { name: /VAT on sales at 20%/ });
  await expect(rows.getByRole('table')).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  await page.keyboard.press('Escape');
  await expect(rows).toHaveCount(0);

  await page.getByRole('button', { name: 'Mark as filed' }).click();
  const file = page.getByRole('dialog', { name: /^File / });
  await expect(file.getByText('To check before you file')).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  await file.getByRole('button', { name: 'File and lock' }).click();
  await expect(page.getByText('Period filed and locked')).toBeVisible();
  await expect(page.getByText('These are the figures as filed.')).toBeVisible();
});

test('[FEE-2] a decided fee type leaves the list of types to decide', async ({ page }) => {
  await page.goto('/finance/fees?view=types');
  await page
    .getByRole('button', { name: /^Decide / })
    .first()
    .click();
  // By name: a toast is a dialog too.
  const dialog = page.getByRole('dialog', { name: 'Digital services fee' });
  await dialog.getByLabel(/^UK VAT at 20%/).click();
  await dialog.getByLabel(/^Yes/).click();
  await expect(dialog.getByText(/also changes past fees/)).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Decide / })).toHaveCount(2);
});

test('[ICT-1] [ICT-4] a transfer is confirmed, then opens with its history', async ({ page }) => {
  await page.goto('/finance/transfers');
  const table = page.getByRole('table', { name: 'Transfers' });
  const historic = table.getByRole('row').filter({ hasText: /Storage for \d{4}-\d{2}/ });
  await expect(historic.getByText('Posted')).toHaveCount(6);
  await expect(table.getByText('Posted')).toHaveCount(6 + 3);
  await page.getByRole('button', { name: /^Confirm/ }).click();
  await expect(table.getByText('Posted')).toHaveCount(6 + 4);
  await page.getByRole('link', { name: 'Rent and electricity, shared unit' }).click();
  await expect(page.getByRole('list', { name: 'History' })).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  await page.getByRole('button', { name: 'Change', exact: true }).click();
  await expect(page.getByLabel('Reason for the change')).toBeVisible();
  await expectNoSeriousA11yIssues(page);
});

test('[PL-1] an old link to the P&L section still lands on the P&L', async ({ page }) => {
  await page.goto('/finance?section=pnl');
  await expect(page).toHaveURL(/\/finance\/profit-and-loss/);
  await expect(page.getByText('Where the income went')).toBeVisible();
});
