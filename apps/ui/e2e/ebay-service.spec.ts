import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0328 on the MSW mock of the T-1502 routes: eBay messages, feedback and health.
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

async function become(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: /Sam Admin/ }).click();
  await page.getByRole('menuitemradio', { name }).click();
}

/** Counts the logged reads of message text. */
function countViews(page: Page): () => number {
  let n = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/view')) n += 1;
  });
  return () => n;
}

const rows = (page: Page) => page.getByRole('list', { name: 'Conversations' }).getByRole('button');

test('[CS-1] [CS-2] text loads only when a conversation is opened, and opening marks it read', async ({
  page,
}) => {
  const views = countViews(page);
  await page.goto('/customer-service');
  await expect(page.getByText('Choose a conversation')).toBeVisible();
  await expect(page.locator('main')).not.toContainText('PIIMARK');
  await rows(page).first().hover();
  expect(views()).toBe(0);
  await expectNoSeriousA11yIssues(page);

  const unread = page.getByRole('tab', { name: /^Unread/ });
  const before = Number((await unread.textContent())?.replace(/\D/g, ''));
  await rows(page).first().click();
  await expect(page.getByRole('log', { name: 'Messages' })).toBeVisible();
  await expect(page).toHaveURL(/c=/);
  await expectNoSeriousA11yIssues(page);
  await rows(page)
    .getByLabel(/unread$/)
    .first()
    .click();
  await expect(page.getByRole('button', { name: 'Mark unread' })).toBeVisible();
  await expect(unread).not.toContainText(String(before));
  await page.getByRole('button', { name: 'Mark unread' }).click();
  await expect(page.getByRole('button', { name: 'Mark read' })).toBeVisible();

  const archived = page.getByRole('tab', { name: /^Archived/ });
  const done = Number((await archived.textContent())?.replace(/\D/g, ''));
  await page.getByRole('button', { name: 'Archive' }).click();
  await expect(archived).toContainText(String(done + 1));
  expect(views()).toBeLessThanOrEqual(2);
});

test('[CS-1] a reply with a saved text goes out by keyboard and shows as on its way', async ({
  page,
}) => {
  await page.goto('/customer-service');
  await rows(page).nth(2).click();
  await page.getByRole('combobox', { name: 'Insert a saved reply' }).click();
  await page.getByRole('option', { name: 'Combined postage' }).click();
  const box = page.getByRole('textbox', { name: 'Reply' });
  await expect(box).toHaveValue(/combine postage/);
  await page.getByRole('button', { name: 'Send reply' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('log')).toContainText('On its way to eBay');
  await expect(box).toHaveValue('');
});

test('[CS-1] an admin edits the saved replies', async ({ page }) => {
  await page.goto('/customer-service');
  await page.getByRole('button', { name: 'Saved replies' }).click();
  const dialog = page.getByRole('dialog', { name: 'Saved replies', exact: true });
  await expect(dialog.getByRole('listitem')).toHaveCount(3);
  await expectNoSeriousA11yIssues(page);
  await dialog.getByRole('button', { name: 'Remove Combined postage' }).click();
  await dialog.getByRole('button', { name: 'Save replies' }).click();
  await expect(dialog).toBeHidden();
  await rows(page).nth(2).click();
  await page.getByRole('combobox', { name: 'Insert a saved reply' }).click();
  await expect(page.getByRole('listbox').getByRole('option')).toHaveCount(2);
});

test('[CS-3] [HLT-3] feedback: counts, a public reply after a clear question, eBay only', async ({
  page,
}) => {
  await page.goto('/customer-service/ebay-feedback');
  await expect(page.getByText('of 25 ratings')).toBeVisible();
  await expect(page.getByRole('table', { name: 'eBay feedback counts' })).toContainText('1,046');
  await expect(page.locator('main').getByText(/^Amazon UK/)).toHaveCount(0);
  await page.getByRole('tab', { name: 'Negative' }).click();
  await expect(page).toHaveURL(/rating=negative/);
  await page
    .getByRole('table', { name: 'eBay feedback', exact: true })
    .getByRole('button', { name: 'Reply' })
    .click();
  const panel = page.getByRole('dialog', { name: 'eBay feedback' });
  await expectNoSeriousA11yIssues(page);
  await panel
    .getByRole('textbox', { name: 'Reply in public' })
    .fill('Sorry. A new set is on its way.');
  await panel.getByRole('button', { name: 'Reply…' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Post reply' }).click();
  await expect(panel).toContainText('On its way to eBay');
  await expect(panel.getByRole('textbox')).toHaveCount(0);
});

test('[CS-3] a rating without words can be answered, and a removed comment cannot', async ({
  page,
}) => {
  await page.goto('/customer-service/ebay-feedback');
  const row = (text: string) =>
    page
      .getByRole('table', { name: 'eBay feedback', exact: true })
      .getByRole('row')
      .filter({ hasText: text });
  const panel = page.getByRole('dialog', { name: 'eBay feedback' });
  // One comment was deleted after a deletion request (ADR-109).
  await expect(row('Comment removed')).toHaveCount(1);
  await expect(row('Comment removed').getByRole('button', { name: 'Reply' })).toHaveCount(0);
  await row('Comment removed').getByRole('button', { name: 'Comment removed' }).click();
  await expect(panel).toContainText('Deleted for good after a deletion request');
  await expect(panel.getByRole('textbox')).toHaveCount(0);
  await expectNoSeriousA11yIssues(page);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  // One buyer wrote nothing.
  await expect(row('No comment to show')).toHaveCount(1);
  await row('No comment to show').getByRole('button', { name: 'Reply' }).click();
  await expect(panel).toContainText('The buyer left only a rating.');
  await expect(panel.getByRole('textbox', { name: 'Reply in public' })).toBeVisible();
});

test('[HLT-2] [HLT-3] [AT-22] eBay health has both cycles for each account and no Amazon figure', async ({
  page,
}) => {
  await page.goto('/account-health/ebay');
  await expect(page.getByRole('table', { name: 'eBay metrics' })).toHaveCount(2);
  const main = page.locator('main');
  await expect(main).toContainText('Below Standard');
  await expect(main).toContainText('Updated 26 h ago');
  await expect(main).not.toContainText(/order defect|late shipment|threshold|amazon uk/i);
  await expectNoSeriousA11yIssues(page);
});

test('[HLT-5] a workspace that has just connected says so on every screen', async ({ page }) => {
  await page.goto('/account-health/ebay');
  await become(page, /Robin Admin/);
  await expect(page.getByText('The first read is on its way')).toBeVisible();
  await expect(page.getByText(/could not be read, so these figures are older/)).toBeVisible();
  for (const path of ['/customer-service', '/customer-service/ebay-feedback']) {
    await go(page, path);
    await expect(page.getByText('The first read is on its way')).toBeVisible();
  }
});

test('[NTF-1] [CS-1] an eBay message notice opens its conversation', async ({ page }) => {
  await page.goto('/notifications?state=resolved');
  await page.getByRole('link', { name: /New eBay message/ }).click();
  await expect(page).toHaveURL(/\/customer-service\?c=/);
  await expect(page.getByRole('log', { name: 'Messages' })).toBeVisible();
});

test('[NFR-8] on a phone a conversation takes the page, and Back returns to the list', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/customer-service');
  await rows(page).nth(1).click();
  await expect(page.getByRole('log', { name: 'Messages' })).toBeVisible();
  await expect(rows(page).first()).toBeHidden();
  await expectNoSeriousA11yIssues(page);
  await page.getByRole('button', { name: 'Back to conversations' }).click();
  await expect(rows(page).first()).toBeVisible();
});

test('[PERM-3] a user without the tabs opens none of these pages', async ({ page }) => {
  const views = countViews(page);
  await page.goto('/account-health');
  await become(page, /Pat Packer/);
  for (const path of [
    '/account-health/ebay',
    '/customer-service?c=x',
    '/customer-service/ebay-feedback',
  ]) {
    await go(page, path);
    await expect(page.getByText('You do not have access to this page')).toBeVisible();
  }
  expect(views()).toBe(0);
});
