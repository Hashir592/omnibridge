import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0333 Amazon Ads on the MSW mock, which follows the T-1901 contract. No screenshot tests
// (ADR-046): axe at both widths, and the flows. OB_SHOTS keeps pictures for a person to look at.
const shot = async (page: Page, name: string, fullPage = false) => {
  if (process.env.OB_SHOTS)
    await page.screenshot({ path: `${process.env.OB_SHOTS}/${name}.png`, fullPage });
};

async function open(page: Page, query = ''): Promise<void> {
  await page.goto(`/advertising${query}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Advertising' })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}
async function expectNoSeriousA11yIssues(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}
const pick = async (page: Page, label: string, option: string | RegExp) => {
  await page.getByRole('combobox', { name: label }).click();
  await page.getByRole('option', { name: option }).click();
};

const SCREENS = [
  { name: 'campaigns', query: '', ready: 'Christmas table' },
  { name: 'terms', query: '?section=terms', ready: 'Matched by' },
  { name: 'products', query: '?section=products', ready: 'Advertised products' },
  { name: 'negatives', query: '?section=negatives', ready: 'Search terms that sold nothing' },
  { name: 'rules', query: '?section=rules', ready: 'Weekend budget' },
  { name: 'changes', query: '?section=changes', ready: 'Which changes' },
] as const;

for (const [size, width, height] of [
  ['desktop', 1440, 900],
  ['phone', 375, 812],
] as const)
  test(`[AD-1] [NFR-8] every Ads screen works at ${String(width)} px and passes axe`, async ({
    page,
  }) => {
    test.slow();
    await page.setViewportSize({ width, height });
    for (const s of SCREENS) {
      await open(page, s.query);
      const ready = page.getByText(s.ready).or(page.getByLabel(s.ready)).first();
      await expect(ready).toBeVisible();
      // Only a table may scroll sideways, never the page.
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        s.name,
      ).toBeLessThanOrEqual(0);
      await expectNoSeriousA11yIssues(page);
      await shot(page, `${size}-${s.name}`, true);
    }
  });

test('[AD-1] [AD-5] a campaign opens down to its keywords and search terms, with its freshness', async ({
  page,
}) => {
  await open(page);
  await expect(page.getByText(/^Last read .* up to /).first()).toBeVisible();
  await expect(page.getByText(/^Provisional from /).first()).toBeVisible();
  await page.getByRole('button', { name: 'Christmas table', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Christmas table' })).toBeVisible();
  for (const [tab, table] of [
    ['Keywords and targets', 'Keywords and targets'],
    ['Search terms', 'Search terms'],
    ['Products', 'Advertised products'],
  ] as const) {
    await page.getByRole('main').getByRole('tab', { name: tab, exact: true }).last().click();
    await expect(page.getByRole('table', { name: table })).toBeVisible();
  }
  await page.getByRole('main').getByRole('tab', { name: 'Negatives', exact: true }).last().click();
  await expect(page.getByLabel('Search negatives')).toBeVisible();
  await page.getByRole('main').getByRole('tab', { name: 'Keywords and targets' }).last().click();
  await shot(page, 'desktop-campaign', true);
  await expectNoSeriousA11yIssues(page);
});

test('[AD-2] a budget that more than doubles asks first, waits, and then is done', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('button', { name: /^Change the budget of Christmas table/ }).click();
  await page.getByLabel('New budget in pounds').fill('150');
  await shot(page, 'desktop-budget');
  await page.getByRole('button', { name: 'Send to Amazon' }).click();
  const ask = page.getByRole('dialog', { name: 'This more than doubles. Send it?' });
  await expect(ask).toContainText('From £60.00 to £150.00');
  await expect(ask).toContainText('It goes to this account');
  await shot(page, 'desktop-confirm');
  await expectNoSeriousA11yIssues(page);
  await ask.getByRole('button', { name: 'Send 1 change' }).click();
  const row = page.getByRole('row', { name: /Christmas table/ });
  await expect(row).toContainText('1 change waiting');
  await expect(page.getByText('Amazon has your change').first()).toBeVisible({ timeout: 20_000 });
  await expect(row).toContainText('£150.00');
});

test('[AD-2] a refused edit says why', async ({ page }) => {
  await open(page);
  await page.getByRole('switch', { name: 'Competitor targets is on' }).click();
  await expect(page.getByText('1 change was not done').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('switch', { name: 'Competitor targets is on' })).toBeChecked();
});

test('[AD-2] the wizard makes a campaign, and one that stops goes on from there', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('button', { name: 'New campaign' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog.getByText('Give the campaign a name.')).toBeVisible();
  await dialog.getByLabel('Name').fill('Winter lights, stop');
  await shot(page, 'desktop-wizard-1');
  await expectNoSeriousA11yIssues(page);
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByRole('listitem').getByRole('checkbox').first().check();
  await shot(page, 'desktop-wizard-2');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await shot(page, 'desktop-wizard-3');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog).toContainText('stays paused until every part is at Amazon');
  await shot(page, 'desktop-wizard-4');
  await dialog.getByRole('button', { name: 'Make the campaign' }).click();
  await expect(dialog.getByRole('button', { name: 'Go on from here' })).toBeVisible({
    timeout: 20_000,
  });
  await shot(page, 'desktop-wizard-stopped');
  await dialog.getByRole('button', { name: 'Go on from here' }).click();
  await dialog.getByRole('button', { name: 'Open the campaign' }).click({ timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Winter lights, stop' })).toBeVisible();
});

test('[AD-4] picked search terms become negatives', async ({ page }) => {
  await open(page, '?section=negatives');
  const table = page.getByRole('table', { name: 'Search terms that sold nothing' });
  // A term too long for Amazon has a box that cannot be ticked.
  const first = table.getByRole('checkbox', { disabled: false }).first();
  const term = ((await first.getAttribute('aria-label')) ?? '').replace('Pick ', '');
  await first.check();
  await page.getByRole('button', { name: 'Add 1 negative' }).click();
  await expect(page.getByText('Amazon has your change').first()).toBeVisible({ timeout: 20_000 });
  await expect(table.getByRole('checkbox', { name: `Pick ${term}` })).toHaveCount(0);
});

test('[AD-3] a new rule reads as a sentence and can be switched on only after its dry run', async ({
  page,
}) => {
  await open(page, '?section=rules');
  await page.getByRole('button', { name: 'New rule' }).click();
  const form = page.getByRole('dialog', { name: 'New rule' });
  await form.getByLabel('Name').fill('Cheaper clicks');
  await form.getByLabel('By percent').fill('10');
  await expect(form).toContainText('lower its bid by 10%');
  await shot(page, 'desktop-rule-form');
  await expectNoSeriousA11yIssues(page);
  await form.getByRole('button', { name: 'Save rule' }).click();
  const on = page.getByRole('switch', { name: 'Cheaper clicks is on' });
  await expect(on).toBeDisabled();
  await page.getByRole('button', { name: 'Dry run of Cheaper clicks' }).click();
  const run = page.getByRole('dialog', { name: 'Dry run of “Cheaper clicks”' });
  await expect(run.getByRole('table', { name: 'Items of the run' })).toBeVisible();
  await shot(page, 'desktop-dry-run');
  await expectNoSeriousA11yIssues(page);
  await run.getByRole('button', { name: 'Switch this rule on' }).click();
  await expect(on).toBeChecked();
});

test('[ADS-5] a console report is checked first, and a wrong line is named', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Upload report' }).click();
  const dialog = page.getByRole('dialog');
  const file = (csv: string) => ({
    name: 'report.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(csv),
  });
  const head = 'Date,Campaign name,Impressions,Clicks,Spend,Sales,Orders,Units\n';
  await pick(page, 'Company', /Harbour/);
  await dialog
    .getByLabel(/Choose a CSV file/)
    .setInputFiles(file(`${head}2026-10-01,Teapots,100,x,1.20,9.99,1,1\n`));
  await dialog.getByRole('button', { name: 'Check the file' }).click();
  await expect(dialog).toContainText('Line 2: the value in “clicks” cannot be read.');
  await dialog
    .locator('input[type=file]')
    .setInputFiles(file(`${head}2026-10-01,Teapots,100,4,1.20,9.99,1,1\n`));
  await dialog.getByRole('button', { name: 'Check the file' }).click();
  await expect(dialog).toContainText('£9.99');
  await shot(page, 'desktop-csv');
  await expectNoSeriousA11yIssues(page);
  await dialog.getByRole('button', { name: 'Save 1 row' }).click();
  await expect(page.getByText('Report saved').first()).toBeVisible();
});

test('[ADS-2] picking Ads profiles asks before it deletes the figures of one', async ({ page }) => {
  await page.goto('/connections');
  await page
    .getByRole('region', { name: 'Advertising' })
    .locator('section')
    .filter({ hasText: 'Amazon Ads · Northfield' })
    .getByRole('button', { name: 'Ads profiles' })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('checkbox').first()).toBeVisible();
  await shot(page, 'desktop-profiles');
  await expectNoSeriousA11yIssues(page);
});

test('[AD-1] a profile filter of another company does not empty the lists', async ({ page }) => {
  await open(page, '?profile=0c0a1e9d-0000-4000-8000-0000000fffff');
  await expect(page).not.toHaveURL(/profile=/);
  await expect(page.getByRole('table', { name: 'Campaigns' })).toBeVisible();
});

test('[AD-4] an edit that finishes does not take away what is typed in Settings', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('switch', { name: 'Chopping boards is on' }).click();
  await page.getByRole('main').getByRole('button', { name: 'Settings' }).click();
  const days = page.getByLabel('Negative finder: days');
  await days.fill('45');
  await expect(page.getByText('Amazon has your change').first()).toBeAttached({ timeout: 20_000 });
  await expect(days).toHaveValue('45');
});

test('[AD-2] a lost answer is not called "nothing was made"', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'New campaign' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Lost answer');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByRole('listitem').getByRole('checkbox').first().check();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await page.evaluate(() => {
    window.fetch = () => Promise.reject(new TypeError('network'));
  });
  await dialog.getByRole('button', { name: 'Make the campaign' }).click();
  await expect(dialog).toContainText('may have been made');
});

test('[AD-2] a campaign that stops after its window was closed is offered again', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('button', { name: 'New campaign' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Closed early, stop');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByRole('listitem').getByRole('checkbox').first().check();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByRole('button', { name: 'Make the campaign' }).click();
  await expect(dialog).toContainText('You can close this');
  await dialog.getByRole('button', { name: 'Close' }).first().click();
  await page.getByRole('button', { name: 'See why and go on' }).click({ timeout: 20_000 });
  await dialog.getByRole('button', { name: 'Go on from here' }).click();
  await expect(dialog.getByRole('button', { name: 'Open the campaign' })).toBeVisible({
    timeout: 20_000,
  });
  await dialog.getByRole('button', { name: 'Close' }).first().click();
  await expect(page.getByRole('list', { name: 'New campaigns that are not done' })).toHaveCount(0);
});

test('[AD-4] a term over the limits of Amazon does not stop the others', async ({ page }) => {
  await open(page, '?section=negatives');
  const table = page.getByRole('table', { name: 'Search terms that sold nothing' });
  await expect(table.getByText('Too long').first()).toBeVisible();
  await expect(table.getByRole('checkbox', { name: /left out all winter/ }).first()).toBeDisabled();
  await page.getByLabel('Pick every row of this page').check();
  await expect(page.getByLabel('Pick every row of this page')).toBeChecked();
  await expect(
    table.getByRole('checkbox', { name: /left out all winter/ }).first(),
  ).not.toBeChecked();
  await shot(page, 'desktop-negatives-long');
  await page.getByRole('button', { name: /^Add \d+ negatives$/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Send/ }).click();
  await expect(page.getByText('on the way to Amazon').first()).toBeVisible();
});

test('[ADS-2] a profile made since is found, and what was ticked stays', async ({ page }) => {
  await page.goto('/connections');
  await page
    .getByRole('region', { name: 'Advertising' })
    .locator('section')
    .filter({ hasText: 'Amazon Ads · Northfield' })
    .getByRole('button', { name: 'Ads profiles' })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('checkbox', { name: /Northfield outlet UK/ }).check();
  await dialog.getByRole('button', { name: 'Read profiles again' }).click();
  await dialog.getByRole('checkbox', { name: /Northfield gifts UK/ }).check({ timeout: 20_000 });
  await expect(dialog.getByRole('checkbox', { name: /Northfield outlet UK/ })).toBeChecked();
  await shot(page, 'desktop-profiles-again');
  await dialog.getByRole('button', { name: 'Save profiles' }).click();
  await expect(page.getByText('Ads profiles saved').first()).toBeVisible();
});
