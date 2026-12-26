import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0336 on the MSW mocks: campaigns that are not finished, dry runs that answer "running" first, the
// upload's refusals, the stand-in VAT rate on the P&L and a filing where only a check changed. No
// screenshot tests (ADR-046). OB_SHOTS keeps pictures for a person to look at.
const SIZES = [
  ['desktop', 1440, 900],
  ['phone', 375, 812],
] as const;

const shot = async (page: Page, name: string) => {
  if (process.env.OB_SHOTS) await page.screenshot({ path: `${process.env.OB_SHOTS}/${name}.png` });
};
async function expectClean(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
  // Only a table may scroll sideways, never the page.
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0);
}
async function advertising(page: Page, query = ''): Promise<void> {
  await page.goto(`/advertising${query}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Advertising' })).toBeVisible();
}
const unfinished = (page: Page) =>
  page.getByRole('list', { name: 'New campaigns that are not done' });

for (const [size, width, height] of SIZES) {
  test(`[AD-2] [NFR-8] a stopped campaign says where and why, and Resume finishes it (${size})`, async ({
    page,
  }) => {
    test.slow();
    await page.setViewportSize({ width, height });
    await advertising(page);
    await expect(page.getByRole('table', { name: 'Campaigns' })).toBeVisible();
    await expect(unfinished(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'New campaign' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name').fill('Winter lights, stop');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('listitem').getByRole('checkbox').first().check();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Make the campaign' }).click();
    await expect(dialog).toContainText('You can close this');
    await dialog.getByRole('button', { name: 'Close' }).first().click();

    await expect(unfinished(page)).toContainText('Stopped at: the products.', { timeout: 20_000 });
    await expect(unfinished(page)).toContainText('Amazon refused this part.');
    await expectClean(page);
    await shot(page, `${size}-unfinished`);
    // It belongs to the campaigns, not to the other sections.
    await page.getByRole('link', { name: 'Search terms' }).click();
    await expect(page.getByRole('table', { name: 'Search terms' })).toBeVisible();
    await expect(unfinished(page)).toHaveCount(0);
    await page.getByRole('link', { name: 'Campaigns' }).click();

    await page.getByRole('button', { name: 'Resume Winter lights, stop' }).click();
    await expect(unfinished(page)).toContainText('Being made at Amazon');
    await shot(page, `${size}-resumed`);
    await expect(unfinished(page)).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByText('“Winter lights, stop” is at Amazon').first()).toBeVisible();
  });

  test(`[PRF-5] [NFR-8] the P&L says how many order lines stand at a stand-in rate (${size})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/finance/profit-and-loss');
    await expect(page.getByRole('list', { name: 'What can still change' })).toContainText(
      '4 order lines have no VAT rate yet, so a stand-in rate counts.',
    );
    await expectClean(page);
    await shot(page, `${size}-pnl`);
  });

  test(`[VQ-3] [NFR-8] a filing where only a check changed says so and asks again (${size})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/finance');
    await page.getByRole('button', { name: 'Mark as filed' }).click();
    const file = page.getByRole('dialog', { name: /^File / });
    await expect(file.getByText('To check before you file')).toBeVisible();
    // Somebody decides that a fee type has no VAT: nothing was claimed on it, so no amount changes.
    await page.evaluate(async () => {
      const { items } = (await (await fetch('/api/finance/fee-types')).json()) as {
        items: Array<{ id: string; treatment: string | null }>;
      };
      for (const t of items.filter((x) => x.treatment === null))
        await fetch(`/api/finance/fee-types/${t.id}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ treatment: 'no_vat' }),
        });
    });
    await file.getByRole('button', { name: 'File and lock' }).click();
    await expect(file.getByText(/Every amount is the same/)).toBeVisible();
    await expect(file).toContainText('No fee type waits for a decision any more.');
    await expectClean(page);
    await shot(page, `${size}-file-again`);
    await file.getByRole('button', { name: 'File and lock anyway' }).click();
    await expect(page.getByText('Period filed and locked')).toBeVisible();
  });
}

test('[AD-3] a dry run whose window was closed still lets its rule be switched on', async ({
  page,
}) => {
  await advertising(page, '?section=rules');
  await page.getByRole('button', { name: 'New rule' }).click();
  const form = page.getByRole('dialog', { name: 'New rule' });
  await form.getByLabel('Name').fill('Cheaper clicks');
  await form.getByRole('button', { name: 'Save rule' }).click();
  await page.getByRole('button', { name: 'Dry run of Cheaper clicks' }).click();
  const run = page.getByRole('dialog', { name: 'Dry run of “Cheaper clicks”' });
  await expect(run).toContainText('Working out what the rule would change');
  await run.getByRole('button', { name: 'Close' }).first().click();
  const on = page.getByRole('switch', { name: 'Cheaper clicks is on' });
  await expect(on).toBeEnabled({ timeout: 15_000 });
  await on.click();
  await expect(on).toBeChecked();
});

test('[ADS-5] a report that cannot be saved says what to do', async ({ page }) => {
  await advertising(page);
  await page.getByRole('button', { name: 'Upload report' }).click();
  const dialog = page.getByRole('dialog');
  await page.getByRole('combobox', { name: 'Company' }).click();
  await page.getByRole('option', { name: /Harbour/ }).click();
  const check = async (csv: string) => {
    await dialog
      .locator('input[type=file]')
      .setInputFiles({ name: 'report.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await dialog.getByRole('button', { name: 'Check the file' }).click();
  };
  const figures = 'Campaign name,Impressions,Clicks,Spend,Sales,Currency';
  await check(`${figures}\nTeapots,100,4,1.20,9.99,GBP\n`);
  await expect(dialog).toContainText('set the time unit to Daily');
  await check(`Date,Customer search term,${figures}\n2026-10-01,cup,Teapots,1,1,1.20,9.99,GBP\n`);
  await expect(dialog).toContainText('Choose the right one under Report');
  await check(`Date,${figures}\n2099-10-01,Teapots,100,4,1.20,9.99,GBP\n`);
  await expect(dialog).toContainText('Line 2: the date is after today.');
  const euro = '2026-10-01,Teapots,100,4,1.20,9.99,EUR\n';
  await check(`Date,${figures}\n${euro}${euro}`);
  await expect(dialog).toContainText(
    'Line 2 and 1 more: the money in “currency” is not in pounds.',
  );
  await expectClean(page);
  await shot(page, 'desktop-upload');
});
