import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

async function open(page: Page, path: string, width: number) {
  await page.clock.setFixedTime(new Date('2026-10-19T10:00:00Z'));
  await page.setViewportSize({ width, height: width === 820 ? 1180 : 900 });
  await page.goto(path);
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
}
async function clean(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([]);
}
async function bounds(el: Locator) {
  await expect(el).toBeVisible();
  return el.evaluate(
    (node) =>
      node.getBoundingClientRect().toJSON() as {
        left: number;
        right: number;
        top: number;
        bottom: number;
        height: number;
      },
  );
}

test('[NFR-8][INV-2] the full buffer account name sits above the controls at 375 px', async ({
  page,
}) => {
  await open(page, '/stock/buffers', 375);
  const row = page.getByRole('list', { name: 'Buffers per account' }).getByRole('listitem').first();
  const name = row.getByText('Amazon UK · Northfield');
  const field = await bounds(row.getByRole('textbox'));
  expect((await bounds(name)).bottom).toBeLessThanOrEqual(field.top);
  expect(await name.evaluate((n) => n.scrollWidth <= n.clientWidth)).toBe(true);
  await clean(page);
});

for (const [path, heads] of [
  ['payouts', ['Payout', 'State', 'Paid out']],
  ['fees', ['Charged', 'Fee', 'Gross', 'Net', 'VAT']],
] as const) {
  test(`[NFR-8][FEE-1][FEE-4] ${path} has its key amounts in view at 1440 px`, async ({ page }) => {
    await open(page, '/finance/' + path, 1440);
    const table = page.getByRole('table');
    const right = (await bounds(table)).right;
    const row = table.getByRole('row').nth(1);
    await expect(row).toBeVisible();
    for (const [i, header] of heads.entries()) {
      await expect(table.getByRole('columnheader').nth(i)).toHaveText(header);
      expect((await bounds(row.getByRole('cell').nth(i))).right).toBeLessThanOrEqual(right);
    }
    await clean(page);
  });
}

test.describe('shipping tablet', () => {
  test.use({ hasTouch: true });
  for (const [path, label] of [
    ['/shipping/reconcile', 'Mark checked'],
    ['/orders/returns', 'Return to stock, order'],
  ] as const) {
    test(`[NFR-8][ORD-7][SHP-5] ${label} fits before scrolling at 820 px`, async ({ page }) => {
      await open(page, path, 820);
      const table = page.getByRole('table');
      const action = await bounds(table.getByRole('button', { name: label }).first());
      expect(action.right).toBeLessThanOrEqual((await bounds(table)).right);
      expect(action.height).toBeGreaterThanOrEqual(40);
      const row = table.getByRole('row').nth(1);
      await expect(row).toContainText(/\d\d\/\d\d\/\d{4} \d\d:\d\d/);
      if (path === '/shipping/reconcile') {
        await expect(row).toContainText('Client UID');
        await expect(row).toContainText('Evri · Northfield');
      } else {
        const returned = table.getByText(/^Amazon return ·/).first();
        await expect(returned).toBeVisible();
        expect(await returned.evaluate((n) => n.scrollWidth <= n.clientWidth)).toBe(true);
        await expect(row).toContainText('VAT');
        await expect(table.getByRole('columnheader', { name: 'Answer by' })).toBeVisible();
      }
      await clean(page);
    });
  }
});

test('[NFR-8][PRF-3] sales figures keep every digit and do not overlap at 375 px', async ({
  page,
}) => {
  await open(page, '/sales-profit', 375);
  // Exercise both ends of the requested display range without changing the server's figures.
  for (const [label, value] of [
    ['Gross sales', '£9,999,999.99'],
    ['Contribution profit', '−£9,999,999.99'],
  ] as const) {
    const amount = page
      .getByText(label, { exact: true })
      .first()
      .locator('..')
      .locator('div')
      .nth(1);
    await expect(amount).toContainText('£');
    const fits = await amount.evaluate((el, amountText) => {
      el.textContent = amountText;
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = range.getBoundingClientRect();
      return (
        range.getClientRects().length === 1 && box.right <= el.getBoundingClientRect().right + 1
      );
    }, value);
    expect(fits).toBe(true);
  }
  await clean(page);
});

test('[NFR-8] rule controls follow the whole rule on a phone', async ({ page }) => {
  await open(page, '/shipping/rules', 375);
  const row = page
    .getByRole('list', { name: /Shipping rules/ })
    .getByRole('listitem')
    .first();
  const description = await bounds(row.getByText(/→/));
  expect((await bounds(row.getByRole('checkbox'))).top).toBeGreaterThanOrEqual(description.bottom);
  for (const button of await row.getByRole('button').all()) {
    expect((await bounds(button)).top).toBeGreaterThanOrEqual(description.bottom);
  }
  await clean(page);
});

test('[NFR-8][HLT-1][EBAY-11] Amazon puts the at-risk account first', async ({ page }) => {
  await open(page, '/account-health', 1440);
  await expect(page.locator('main h2').first()).toContainText('Amazon UK · Harbour');
  await expect(page.locator('main h2').nth(1)).toContainText('Amazon UK · Northfield');
  await clean(page);
});

test('[NFR-8][INT-4] connections put attention before paused and sort other accounts by name', async ({
  page,
}) => {
  await open(page, '/connections', 1440);
  const group = page.getByRole('region', { name: 'Sales channels' });
  const cards = group.locator('header h2');
  await expect(cards).toContainText([
    'Amazon UK · Harbour',
    'eBay · kestrel-home',
    'Amazon UK · Kestrel',
    'Amazon UK · Northfield',
    'eBay · northfield-trading',
    'harbourgoods.co.uk',
  ]);
  await clean(page);
});

test('[NFR-8][USR-9] the access review names both companies under their count', async ({
  page,
}) => {
  await open(page, '/users/access-reviews', 375);
  const row = page
    .getByRole('table', { name: 'Current access' })
    .getByRole('row')
    .filter({ hasText: 'Pat Packer' });
  const companies = row.getByRole('cell').last();
  await expect(companies).toContainText(/2.*Northfield Trading.*Harbour Goods/);
  expect(await companies.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await clean(page);
});
