import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

async function open(page: Page, path: string) {
  await page.clock.setFixedTime(new Date('2026-10-19T10:00:00Z'));
  await page.goto(path);
  await page.locator('main h1').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
}
async function box(element: Locator) {
  return element.evaluate((el) => {
    const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
    return { left, right, top, bottom, width, height };
  });
}
const table = (page: Page) => page.locator('main [role=table]');
for (const width of [320, 375, 820, 1440]) {
  test.describe(String(width) + 'px', () => {
    test.use({ viewport: { width, height: width === 820 ? 1180 : 900 }, hasTouch: width < 1024 });
    test('[NFR-8][ORD-9] the header and group action fit without overlap', async ({ page }) => {
      await open(page, '/orders?channel=ca_3&placed=today');
      const group = page.getByRole('button', { name: /^Same buyer, 3 orders/ });
      await expect(group).toBeVisible();
      if (width < 1024) {
        let edge = 0;
        for (const name of [
          /Open menu/,
          /Company:/,
          /Search orders, SKUs and pages/,
          /Notifications,/,
        ]) {
          const r = await box(page.locator('header').getByRole('button', { name }));
          expect(r.left).toBeGreaterThanOrEqual(edge);
          expect(r.width).toBeGreaterThanOrEqual(40);
          expect(r.height).toBeGreaterThanOrEqual(40);
          expect(r.right).toBeLessThanOrEqual(width);
          edge = r.right;
        }
      }
      await expect(group).toHaveText('Same buyer · 3');
      const action = await box(group);
      if (width < 1024) expect(action.height).toBeGreaterThanOrEqual(40);
      const cell = group.locator('xpath=ancestor::*[@role="cell"]');
      const r = await box(cell);
      expect(action.left).toBeGreaterThanOrEqual(r.left);
      expect(action.right).toBeLessThan(r.right);
      expect(await group.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
      const time = cell.locator('time');
      if (await time.isVisible()) {
        const t = await box(time);
        expect(t.right < action.left || t.bottom < action.top).toBe(true);
      }
      if (width < 640)
        expect(r.right - (await box(table(page))).left).toBeLessThanOrEqual(
          (await box(table(page))).width / 2,
        );
      if (width !== 320) {
        const { violations } = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();
        expect(violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([]);
      }
    });
  });
}
test.describe('phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });
  test('[NFR-8] listing title is available and Map fits beside the pin', async ({ page }) => {
    await open(page, '/stock/listings');
    const t = table(page);
    const row = t.getByRole('row').nth(1);
    const cell = row.getByRole('cell').first();
    await expect(cell).toBeVisible();
    await t.evaluate((e) => {
      e.scrollLeft = e.scrollWidth;
    });
    const pin = await box(cell),
      area = await box(t);
    expect(pin.right - area.left).toBeLessThanOrEqual(area.width / 2);
    const map = await box(row.getByRole('button', { name: /^Map listing/ }));
    expect(map.left).toBeGreaterThanOrEqual(pin.right);
    expect(map.right).toBeLessThanOrEqual(area.right);
    const full = cell.getByRole('button', { name: /Show full/ });
    await full.tap();
    await expect(page.getByRole('dialog')).toContainText('Copper oven glove');
    await page.keyboard.press('Escape');
    await full.press('Enter');
    await expect(page.getByRole('dialog')).toContainText('Copper oven glove');
  });
  test('[NFR-8][FIN-2] a direct link reveals the current section and a change reveals the next', async ({
    page,
  }) => {
    await open(page, '/finance/payroll');
    const nav = page.getByRole('navigation', { name: 'Finance' });
    const active = nav.locator('[aria-current=page]');
    await expect(active).toHaveText('Payroll');
    await expect(active).toBeInViewport({ ratio: 1 });
    await expect(active).not.toBeFocused();
    const next = nav.getByRole('link', { name: 'Employees' });
    await next.click();
    // While the next page loads both links are current for a moment.
    await expect(next).toHaveAttribute('aria-current', 'page');
    await expect(active).toHaveCount(1);
    await expect(active).toHaveText('Employees');
    await expect(active).toBeInViewport({ ratio: 1 });
    expect(await page.locator('main').evaluate((e) => e.scrollTop)).toBe(0);
  });
  test('[NFR-8][ORD-9] filters count, removal, keyboard expansion and bulk selection', async ({
    page,
  }) => {
    await open(page, '/orders?channel=ca_3&placed=today');
    const filters = page.getByRole('button', { name: /^Filters/ });
    await expect(filters).toHaveAccessibleName('Filters 2');
    const buyer = page.getByRole('textbox', { name: /Search by buyer/ });
    await expect(buyer).toBeHidden();
    const first = page.getByRole('textbox', { name: /Search by order/ });
    await expect(first).toBeVisible();
    await filters.press('Enter');
    await expect(buyer).toBeVisible();
    expect((await box(buyer)).top).toBeGreaterThanOrEqual((await box(first)).bottom);
    await filters.tap();
    await page.getByRole('button', { name: /Remove Placed/ }).click();
    await expect(filters).toHaveAccessibleName('Filters 1');
    await table(page).getByRole('checkbox').nth(1).check();
    await expect(page.getByRole('region', { name: 'Bulk actions' })).toBeVisible();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(filters).toBeVisible();
  });
  test('[NFR-8][AUD-4] audit filter remains removable when closed', async ({ page }) => {
    await open(page, '/audit-log?action=auth.login');
    const filters = page.getByRole('button', { name: 'Filters 1' });
    await expect(filters).toBeVisible();
    await page.getByRole('button', { name: /Remove .*Signed in/ }).tap();
    await expect(page).not.toHaveURL(/action=/);
    await expect(page.getByRole('button', { name: 'Filters 0' })).toBeVisible();
  });
  test('[NFR-8] the pager follows the only row and omits navigation', async ({ page }) => {
    await open(page, '/stock?view=oversold');
    const t = table(page);
    const end = await box(t.getByRole('row').nth(1));
    const pager = page.getByRole('navigation', { name: 'Pagination' });
    expect((await box(pager)).top - end.bottom).toBeLessThan(5);
    await expect(pager.getByRole('button')).toHaveCount(0);
    await expect(pager.getByRole('combobox')).toBeVisible();
  });
});

test('[NFR-8] scrolling a 100-row page reaches the end without mounting the whole page', async ({
  page,
}) => {
  await open(page, '/orders?size=100');
  const t = table(page);
  await expect(page.getByRole('navigation', { name: 'Pagination' })).toContainText(
    '1-100 of 500 orders',
  );
  await t.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(t.locator('[aria-rowindex="101"]')).toBeInViewport();
  expect(await t.getByRole('row').count()).toBeLessThan(60);
});

test('[NFR-8] loading, failure and an empty result keep the same table height and only the last has a count', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  // Hold back only the search. Retry then uses the regular empty mock result.
  await page.addInitScript(() => {
    const fetchPage = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (
        url.pathname === '/api/stock' &&
        url.searchParams.get('q') === 'no-such-sku' &&
        !document.body.hasAttribute('data-retry')
      ) {
        if (!document.body.hasAttribute('data-failed')) {
          await new Promise<void>((resolve) => {
            window.addEventListener(
              'fail-search',
              () => {
                resolve();
              },
              { once: true },
            );
          });
        }
        return new Response(null, { status: 503 });
      }
      return fetchPage(input, init);
    };
  });
  await page.clock.install({ time: new Date('2026-10-19T10:00:00Z') });
  await page.goto('/stock?q=no-such-sku');
  const t = table(page);
  const pager = page.getByRole('navigation', { name: 'Pagination' });
  await expect(page.getByTestId('table-skeleton')).toBeVisible();
  const height = (await box(t)).height;
  await expect(pager).toHaveCount(0);
  await page.evaluate(() => {
    document.body.setAttribute('data-failed', '');
    window.dispatchEvent(new Event('fail-search'));
  });
  // Let TanStack Query make its normal retries after 1, 2 and 4 seconds.
  await page.clock.runFor(8000);
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeVisible();
  await expect(pager).toHaveCount(0);
  expect((await box(t)).height).toBe(height);
  await page.evaluate(() => {
    document.body.setAttribute('data-retry', '');
  });
  await retry.click();
  await expect(pager).toContainText('0 SKUs');
  expect((await box(t)).height).toBe(height);
});

test.describe('phone views', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });
  test('[NFR-8] a direct Orders link reveals the selected view without moving focus or the page', async ({
    page,
  }) => {
    await open(page, '/orders?view=attention');
    const selected = page.getByRole('tab', { selected: true });
    await expect(selected).toHaveAccessibleName(/^Needs attention/);
    await expect(selected).toBeInViewport({ ratio: 1 });
    await expect(selected).not.toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await page.locator('main').evaluate((e) => e.scrollTop)).toBe(0);
  });
  test('[NFR-8][ORD-9] the warning triangle fits inside a phone group chip', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await open(page, '/orders?channel=ca_3&placed=today');
    const limit = (await box(page.getByRole('button', { name: /^Same buyer, 3 orders/ }))).width;
    await page.goto('/__ui');
    const chip = page.getByRole('button', {
      name: 'Same buyer, 20 orders, with warnings. Open group actions',
    });
    await chip.scrollIntoViewIfNeeded();
    const triangle = chip.locator('svg.lucide-triangle-alert');
    await expect(triangle).toBeVisible();
    const r = await box(chip),
      icon = await box(triangle);
    expect(r.width).toBeLessThanOrEqual(limit);
    expect(r.height).toBeGreaterThanOrEqual(40);
    expect(icon.width).toBeGreaterThanOrEqual(12);
    expect(icon.left).toBeGreaterThanOrEqual(r.left);
    expect(icon.right).toBeLessThan(r.right);
    expect(await chip.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  });
});
