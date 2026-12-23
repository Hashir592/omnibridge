import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0329 on the MSW mock of the T-1803 routes: Amazon buyer messages and their set-up (CS-6).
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

const INBOX = '/customer-service/amazon-messages';
const rows = (page: Page) => page.getByRole('list', { name: 'Conversations' }).getByRole('button');
const messages = (page: Page) => page.getByRole('log', { name: 'Messages' });

test('[CS-6] text loads only when a conversation is opened; done moves it, and back', async ({
  page,
}) => {
  let views = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/view')) views += 1;
  });
  await page.goto(INBOX);
  await expect(page.getByText('Choose a conversation')).toBeVisible();
  await expect(page.getByText('3 h left to reply')).toBeVisible();
  await expect(page.getByText('Reply 5 h late')).toBeVisible();
  await expect(page.locator('main')).not.toContainText('PIIMARK');
  await rows(page).first().hover();
  expect(views).toBe(0);
  await expectNoSeriousA11yIssues(page);

  await rows(page).filter({ hasText: '3 h left to reply' }).click();
  await expect(messages(page)).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  expect(views).toBe(1);
  expect(page.url()).not.toContain('PIIMARK');
  const done = page.getByRole('tab', { name: /^Done/ });
  const before = Number((await done.textContent())?.replace(/\D/g, ''));
  await page.getByRole('button', { name: 'Mark done' }).click();
  await expect(done).toContainText(String(before + 1));
  await page.getByRole('button', { name: 'Move to inbox' }).click();
  await expect(done).toContainText(String(before));
  expect(views).toBe(1);
});

test('[CS-6] a reply goes out by keyboard; another link is refused and the text stays', async ({
  page,
}) => {
  await page.goto(INBOX);
  await rows(page).filter({ hasText: '3 h left to reply' }).click();
  const box = page.getByRole('textbox', { name: 'Reply' });
  await box.fill('Please see https://example.com');
  await page.getByRole('button', { name: 'Send reply' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText(/Take out the link/)).toBeVisible();
  await expect(box).toHaveValue('Please see https://example.com');
  await box.fill('It arrives tomorrow.');
  await page.getByRole('button', { name: 'Send reply' }).focus();
  await page.keyboard.press('Enter');
  await expect(messages(page)).toContainText('On its way to Amazon');
  await expect(box).toHaveValue('');
});

test('[CS-6] files: only the clean one downloads', async ({ page }) => {
  await page.goto(INBOX);
  await rows(page).getByLabel('2 unread').click();
  const log = messages(page);
  await expect(log).toContainText('Removed: it held a virus');
  await expect(log).toContainText('1 file was too large');
  await expect(log.getByRole('button', { name: /^Download/ })).toHaveCount(1);
  await expectNoSeriousA11yIssues(page);
  const download = page.waitForEvent('download');
  await log.getByRole('button', { name: /^Download/ }).click();
  expect((await download).suggestedFilename()).toBe('PIIMARK-photo-of-the-jar.jpg');
});

test('[CS-6] [AT-22] Amazon and eBay conversations are never in one list', async ({ page }) => {
  await page.goto(INBOX);
  await expect(rows(page).first()).toBeVisible();
  await expect(page.locator('main').getByText(/^eBay ·/)).toHaveCount(0);
  await page.getByRole('link', { name: 'eBay messages' }).click();
  await expect(rows(page).first()).toBeVisible();
  await expect(page.locator('main').getByText(/^Amazon UK/)).toHaveCount(0);
});

test('[CS-6] an admin sets up buyer messages in Connections and tests the address', async ({
  page,
}) => {
  await page.goto('/connections');
  await page.getByRole('button', { name: 'Set up buyer messages' }).click();
  const dialog = page.getByRole('dialog', { name: 'Buyer messages' });
  await expect(dialog).toContainText('amazon-msg+demo5555500000@omnibridge.example');
  await expect(dialog).toContainText('Waiting for Amazon');
  await expectNoSeriousA11yIssues(page);
  await dialog.getByRole('button', { name: 'Send test' }).click();
  await expect(dialog).toContainText('The test is on its way');
  await expect(dialog).toContainText('The test arrived', { timeout: 20_000 });
});

test('[CS-6] [NFR-8] on a tablet an open conversation takes the page and leads back', async ({
  page,
}) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.goto(INBOX);
  await rows(page).first().click();
  await expect(messages(page)).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(820);
  await page.getByRole('button', { name: 'Back to conversations' }).click();
  await expect(rows(page).first()).toBeVisible();
});
