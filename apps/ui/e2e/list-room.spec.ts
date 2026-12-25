import { expect, test } from '@playwright/test';

// The list is the part people work in, so it gets most of the window: two lines above it, one
// below (docs/design/README.md, "Lists"). The size is Hashir's screen: 1920 x 1080 at 110% zoom.
test.use({ viewport: { width: 1745, height: 800 } });

const lists = [
  { path: '/finance/expenses', table: 'Expenses', min: 580 },
  { path: '/finance/transfers', table: 'Transfers', min: 580 },
  { path: '/finance/employees', table: 'Employees', min: 580 },
  { path: '/finance/payroll', table: 'Payroll', min: 580 },
  { path: '/stock', table: 'Stock by SKU', min: 580 },
  { path: '/stock/movements', table: 'Stock change log', min: 580 },
  { path: '/orders', table: 'Orders', min: 580 },
] as const;

for (const l of lists) {
  test(`[NFR-8] the ${l.table} table gets most of the window`, async ({ page }) => {
    await page.goto(l.path);
    const table = page.locator('main [role="table"]');
    await expect(table.getByRole('row').nth(1)).toBeVisible();
    const box = await table.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(l.min);
  });
}
