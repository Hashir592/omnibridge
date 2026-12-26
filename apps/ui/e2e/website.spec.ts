import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0319 on the MSW mock of the M11 website setup routes and Disconnect (T-1101). Axe and the
// flows; no screenshot tests (ADR-046). Synthetic values only (S3's handoff of 26 Nov 2026).

async function expectNoSeriousA11yIssues(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

async function openConnections(page: Page): Promise<void> {
  await page.goto('/connections');
  await expect(page.getByRole('region', { name: 'Sales channels' })).toBeVisible();
}

test('[WEB-1] connecting a website shows its key and secret once, then never again', async ({
  page,
}) => {
  await openConnections(page);
  await page.getByRole('button', { name: 'Connect website' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect a website' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('shop.example.test');
  await dialog.getByRole('textbox', { name: 'Website address' }).fill('http://shop.example.test');
  await dialog.getByLabel('Website’s API key').fill('PIIMARK-outbound-key-0001');
  await dialog.getByRole('button', { name: 'Connect' }).click();
  await expect(dialog.getByText('The website address must start https://.')).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Website address' }).fill('https://shop.example.test');
  await expectNoSeriousA11yIssues(page);
  await dialog.getByRole('button', { name: 'Connect' }).click();

  const keys = page.getByRole('dialog', { name: 'shop.example.test connected' });
  await expect(keys).toContainText('cannot be shown again');
  await expect(keys).toContainText(/obw_live_EXAMPLEKEY\d+/);
  await expect(keys).toContainText(/obs_EXAMPLESECRET\d+/);
  await expect(keys).toContainText('/api/v1/website/');
  await expect(keys.getByRole('button', { name: 'Copy api key' })).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  // Esc does not close it until the admin says the values were copied.
  await page.keyboard.press('Escape');
  await expect(keys).toBeVisible();
  await expect(keys.getByRole('button', { name: 'Done' })).toBeDisabled();
  await keys.getByRole('checkbox', { name: /I have copied/ }).check();
  await keys.getByRole('button', { name: 'Done' }).click();
  await expect(keys).toBeHidden();

  await page
    .getByRole('region', { name: 'Sales channels' })
    .locator('section')
    .filter({ hasText: 'shop.example.test' })
    .getByRole('button', { name: 'Website settings' })
    .click();
  const settings = page.getByRole('dialog', { name: /Website settings/ });
  await expect(settings).toContainText(/API key ending \w{4}/);
  await expect(settings).not.toContainText(/obw_live_/);
});

test('[WEB-1] a new key and secret are made only after a warning that the old ones stop', async ({
  page,
}) => {
  await openConnections(page);
  await page
    .getByRole('region', { name: 'Sales channels' })
    .locator('section')
    .filter({ hasText: 'harbourgoods.co.uk' })
    .getByRole('button', { name: 'Website settings' })
    .click();
  const dialog = page.getByRole('dialog', { name: /Website settings/ });
  await expect(dialog).toContainText('Inbound URL');
  await expectNoSeriousA11yIssues(page);
  await dialog.getByRole('button', { name: 'Issue a new key and secret…' }).click();
  await expect(dialog).toContainText('The current key and secret stop working at once.');
  await dialog.getByRole('button', { name: 'Make new key and secret' }).click();
  const keys = page.getByRole('dialog', { name: 'New key and signing secret' });
  await expect(keys).toContainText('cannot be shown again');
  await keys.getByRole('checkbox', { name: /I have copied/ }).check();
  await keys.getByRole('button', { name: 'Done' }).click();
});

test('[WEB-1] the website address can be changed; the key is never shown back', async ({
  page,
}) => {
  await openConnections(page);
  await page
    .getByRole('region', { name: 'Sales channels' })
    .locator('section')
    .filter({ hasText: 'harbourgoods.co.uk' })
    .getByRole('button', { name: 'Website settings' })
    .click();
  const dialog = page.getByRole('dialog', { name: /Website settings/ });
  await expect(dialog).toContainText('A key is set. Type a new one only to replace it.');
  await expect(dialog.getByLabel('Website’s API key')).toHaveValue('');
  await dialog
    .getByRole('textbox', { name: 'Website address' })
    .fill('https://www.shop.example.test');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Website settings saved')).toBeVisible();
});

test('[WEB-1] Disconnect works for any account and says what stays', async ({ page }) => {
  await openConnections(page);
  const card = page.getByRole('region', { name: 'Sales channels' }).locator('section').filter({
    hasText: 'eBay · northfield-trading',
  });
  await card.getByRole('button', { name: 'Disconnect' }).click();
  const dialog = page.getByRole('dialog', { name: 'Disconnect eBay · northfield-trading?' });
  await expect(dialog).toContainText('Its listings in OmniBridge end.');
  await expect(dialog).toContainText('Its automatic writes stop');
  await expect(dialog).toContainText('Its orders, stock history and VAT records are kept.');
  await expectNoSeriousA11yIssues(page);
  await dialog.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByText(/listings? ended\. Its orders and records are kept\./)).toBeVisible();
  await expect(card).toContainText('Disconnected');
  await expect(card.getByRole('button', { name: 'Disconnect' })).toHaveCount(0);
});

test('[WEB-1] with the website connector off, there is no website entry at all', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Sam Admin/ }).click();
  await page.getByRole('menuitemradio', { name: /Robin Admin/ }).click();
  // Client-side navigation keeps the persona (a full reload resets the mock to the admin).
  await page.evaluate(() => {
    history.pushState({}, '', '/connections');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('region', { name: 'Sales channels' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect website' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Website settings' })).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText(/harbourgoods/i);
  await expect(
    page
      .getByRole('region', { name: 'Sales channels' })
      .locator('section')
      .filter({ hasText: 'Amazon UK · Northfield' })
      .getByRole('button', { name: 'Disconnect' }),
  ).toBeVisible();
});
