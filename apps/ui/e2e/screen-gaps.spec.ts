import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const stock = '/stock/0c0a1e9d-0000-4000-8000-000000000001';

async function clean(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([]);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0);
}

async function accountHeadersFit(page: Page) {
  const headers = page.locator('main header');
  expect(await headers.count()).toBeGreaterThan(0);
  expect(
    await headers.evaluateAll((items) => items.every((el) => el.scrollWidth <= el.clientWidth)),
  ).toBe(true);
}

for (const width of [375, 1440]) {
  test.describe(String(width) + ' px', () => {
    test.use({ viewport: { width, height: 900 } });
    test('[TEN-5][NFR-8] the company switcher narrows Connections and Combined restores it', async ({
      page,
    }) => {
      await page.goto('/connections');
      await page.getByRole('region', { name: 'Sales channels' }).waitFor();
      const cards = page.locator('main header h2 > span > span.truncate');
      await expect(cards).toContainText(['Amazon UK · Harbour', 'Evri · Northfield']);
      const company = page.getByRole('button', { name: /Company:/ });
      await company.press('Enter');
      await page.getByRole('menuitemradio', { name: 'Harbour Goods' }).press('Enter');
      await expect(page.getByText(/Other companies’ accounts are hidden/)).toBeVisible();
      await expect(cards).toHaveText([
        'Amazon UK · Harbour',
        'harbourgoods.co.uk',
        'DPD · Harbour',
      ]);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toBeHidden();
      await accountHeadersFit(page);
      await clean(page);
      await company.press('Enter');
      await page.getByRole('menuitemradio', { name: /Combined/ }).press('Enter');
      await expect(cards).toContainText(['Amazon UK · Harbour', 'Evri · Northfield']);
    });
    for (const [text, path, label] of [
      ['connection needs signing in again', '/connections', 'Needs signing in again'],
      ['Amazon account needs attention', '/account-health', 'Amber or red accounts'],
    ] as const)
      test(
        '[HOME-2][NFR-8] ' + label + ' opens from Home and clears by keyboard',
        async ({ page }) => {
          await page.goto('/');
          await page
            .getByRole('listitem')
            .filter({ hasText: text })
            .getByRole('link')
            .press('Enter');
          await expect(page).toHaveURL(
            (url) => url.pathname === path && url.searchParams.get('accounts') === 'ca_3',
          );
          const cards = page.locator('main header h2');
          await expect(cards).toHaveCount(1);
          await expect(cards.first()).toContainText('Amazon UK · Harbour');
          await expect(page.getByText(label, { exact: true })).toBeVisible();
          await accountHeadersFit(page);
          await clean(page);
          await page.getByRole('link', { name: 'Clear filter' }).press('Enter');
          await expect(page).toHaveURL((url) => !url.search);
          await expect(cards).toContainText(['Amazon UK · Northfield']);
        },
      );
    test('[SAFE-1][INV-10][NFR-8] saving names each changed listing and follows its push', async ({
      page,
    }) => {
      await page.goto(stock);
      await page.getByRole('button', { name: 'Edit allocation' }).press('Enter');
      const box = page.getByRole('textbox', { name: 'Allocation for Amazon UK · Northfield' });
      await box.press('Control+a');
      await box.press('5');
      await page.getByRole('button', { name: 'Save allocation' }).press('Enter');
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText(/Amazon UK · Northfield.*BB-BAM-M100.*\d+ → 5/);
      await clean(page);
      await dialog.getByRole('button', { name: 'Save allocation' }).press('Enter');
      const results = page.getByRole('list', { name: 'Push results' });
      const amazon = results.getByRole('listitem').filter({ hasText: 'Amazon UK · Northfield' });
      await expect(amazon).toContainText(/Waiting/);
      await expect(amazon).toContainText('Sent', { timeout: 10000 });
    });
    test('[SAFE-1][INV-10][NFR-8] Back to Auto names each account and follows its new push', async ({
      page,
    }) => {
      await page.goto(stock);
      await page.getByRole('radio', { name: 'Auto' }).press('Enter');
      const dialog = page.getByRole('alertdialog');
      const results = page.getByRole('list', { name: 'Push results' });
      const amazon = results.getByRole('listitem').filter({ hasText: 'Amazon UK · Northfield' });
      await expect(dialog).toContainText(/Amazon UK · Northfield.*\d+ → \d+/);
      await expect(dialog).toContainText('eBay · kestrel-home');
      await clean(page);
      await dialog.getByRole('button', { name: 'Switch to Auto' }).press('Enter');
      await expect(amazon).toContainText(/Waiting/);
      await expect(amazon).toContainText('Sent', { timeout: 10000 });
      await expect(results).toContainText(/Held: sends when the account resumes/);
      await clean(page);
    });
  });
}

test('[HOME-2] eBay account IDs restrict the eBay route alone', async ({ page }) => {
  await page.goto('/account-health/ebay?accounts=ca_5');
  await page.getByRole('table', { name: 'eBay metrics' }).first().waitFor();
  const headings = page.locator('main header h2');
  await expect(headings).toHaveCount(1);
  await expect(headings.first()).toContainText('eBay · kestrel-home');
  await page.getByRole('link', { name: 'Clear filter' }).press('Enter');
  await expect(headings).toHaveCount(2);
});

test('[USR-9] a review waits for the people, reports a failed read and can retry', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const send = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href)
        .pathname;
      if (path === '/api/users' && !sessionStorage.getItem('ready'))
        return Promise.resolve(new Response(null, { status: 503 }));
      return send(input, init);
    };
  });
  await page.goto('/users/access-reviews');
  const complete = page.getByRole('button', { name: 'Mark review complete' });
  await complete.waitFor();
  await expect(complete).toBeDisabled();
  await expect(page.getByText('Loading people…')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page.getByText('People could not load')).toBeVisible({ timeout: 15000 });
  await expect(complete).toBeDisabled();
  await page.evaluate(() => {
    sessionStorage.setItem('ready', '1');
  });
  await page.getByRole('button', { name: 'Try again' }).press('Enter');
  await expect(page.getByRole('table', { name: 'Current access' })).toContainText('Pat Packer');
  await expect(complete).toBeEnabled();
  await clean(page);
});

test('[NFR-8][USR-1] a phone invite explains the one-person sign-in rule', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/users');
  await page.getByRole('button', { name: 'Invite user' }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Invite a user' });
  await expect(dialog).toContainText('One person, one sign-in. Never a shared mailbox.');
  await clean(page);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('[SAFE-1][NFR-8] the old and new quantities scroll inside a short phone confirmation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 480 });
  await page.goto(stock);
  await page.getByRole('radio', { name: 'Auto' }).press('Enter');
  const dialog = page.getByRole('alertdialog');
  const changes = dialog.getByRole('list', { name: 'Listing quantities, old to new' });
  await expect(changes.getByRole('listitem')).toHaveCount(4);
  await changes.press('End');
  await expect.poll(() => changes.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const confirm = dialog.getByRole('button', { name: 'Switch to Auto' });
  expect(await confirm.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
    480,
  );
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});
