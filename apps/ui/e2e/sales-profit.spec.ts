import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

async function checkDialog(page: Page) {
  const dialog = page.getByRole('dialog', { name: /cluster/i }).first();
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await checkAxe(page);
}

async function checkAxe(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(violations.map((v) => v.id)).toEqual([]);
}

for (const width of [375, 1440]) {
  test(`[PRF-3][PRF-4][EBAY-11] manage clusters and refresh money after each change at ${String(width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/sales-profit');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const tab = page.getByRole('tab', { name: 'By cluster' });
    await tab.scrollIntoViewIfNeeded();
    await expect(tab).toBeInViewport({ ratio: 1 });
    await tab.click();
    const figures = page.locator('table[aria-label="Profit breakdown"]');
    await expect(figures).toContainText('Not in a cluster');
    await expect(figures).not.toContainText('%');
    if (width === 375) {
      const region = page.getByRole('region', { name: 'Profit breakdown' });
      await region.focus();
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => region.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    }
    await checkAxe(page);
    await button('Manage clusters').click();
    await expect(button('Edit Amazon accounts')).toBeVisible();
    await checkDialog(page);
    await button('New cluster').click();
    const input = page.getByRole('textbox', { name: /Cluster name/ });
    await input.fill('Direct sales');
    await expect(
      page.getByRole('checkbox', { name: /Northfield.*Amazon accounts/ }).first(),
    ).toBeDisabled();
    const website = page.getByRole('checkbox', { name: /harbourgoods/ });
    await website.focus();
    await page.keyboard.press('Space');
    await checkDialog(page);
    await button('Save cluster').click();
    await expect(figures).toContainText('Direct sales');
    const sales = (name: string) =>
      figures.locator('tr').filter({ hasText: name }).locator('td').nth(1);
    const before = await sales('Direct sales').innerText();
    await button('Edit Direct sales').click();
    await expect(website).toBeChecked();
    const extra = page.getByRole('checkbox', { name: /Amazon UK.*Kestrel/ });
    await extra.check();
    await input.fill('Online shop');
    await button('Save cluster').click();
    await expect(figures).toContainText('Online shop');
    await expect(figures.locator('tr').filter({ hasText: 'Online shop' })).toContainText(
      '2 channel accounts',
    );
    await expect(sales('Online shop')).toHaveText(before);
    await button('Delete Online shop').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(figures).toContainText('Online shop');
    await button('Delete Online shop').click();
    await button('Delete cluster').click();
    await expect(figures).not.toContainText('Online shop');
    await expect(figures).toContainText('Not in a cluster');
  });
}
