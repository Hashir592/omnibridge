import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0313 platform console on the MSW mock, which follows the T-0504 and T-0505 routes (PS-032,
// PS-033). No screenshot tests (ADR-046): axe, the gate and the flows. In the mock-ups the demo
// admin is a platform operator and the packer is not.
const NOW = new Date('2026-11-20T10:00:00Z');
const SECRET = 'synthetic-demo-secret-value-0001';

async function openConsole(page: Page, section?: string): Promise<void> {
  await page.clock.setFixedTime(NOW);
  await page.goto(section ? `/platform?section=${section}` : '/platform');
  await page.getByRole('button', { name: 'Open the console' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Platform console' })).toBeVisible();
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

const SECTIONS = [
  { tab: 'Workspaces', table: 'Workspaces' },
  { tab: 'Jobs', table: 'Dead letters' },
  { tab: 'API usage', table: 'API usage' },
  { tab: 'Credentials', table: 'Credential calendar' },
  { tab: 'App secrets', table: 'App secrets' },
] as const;

test('[PLAT-1] [NFR-8] every console section has no serious accessibility issues', async ({
  page,
}) => {
  await openConsole(page);
  for (const s of SECTIONS) {
    await page.getByRole('tab', { name: s.tab }).click();
    await expect(page.getByRole('table', { name: s.table })).toBeVisible();
    await expectNoSeriousA11yIssues(page);
  }
  for (const tab of ['Health', 'Incident banner', 'Maintenance', 'Flags', 'eBay termination']) {
    await page.getByRole('tab', { name: tab }).click();
    // By name: while a tab changes, the panel leaving is still in the page for a moment.
    await expect(page.getByRole('tabpanel', { name: tab })).not.toContainText('Loading');
    await expectNoSeriousA11yIssues(page);
  }
});

test('[PLAT-1] the console is not linked from the app, and a non-operator is refused', async ({
  page,
}) => {
  await page.clock.setFixedTime(NOW);
  await page.goto('/');
  await expect(page.getByRole('navigation').first()).toBeVisible();
  await expect(page.locator('a[href^="/platform"]')).toHaveCount(0);
  // Become the packer (the mock resets on a full load, so stay in the page), then go to /platform.
  await page.getByRole('button', { name: /Sam Admin/ }).click();
  await page.getByRole('menuitemradio', { name: /Pat Packer/ }).click();
  await page.evaluate(() => {
    history.pushState({}, '', '/platform');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.getByRole('button', { name: 'Open the console' }).click();
  await expect(page.getByRole('alert')).toContainText('not open to this account');
  await expect(page.getByRole('heading', { level: 1, name: 'Platform console' })).toHaveCount(1);
  await expect(page.getByRole('tab', { name: 'Workspaces' })).toHaveCount(0);
});

test('[TEN-7] [TEN-2] [PLAT-2] a client is set up in three steps, each offering the next', async ({
  page,
}) => {
  await openConsole(page);
  await page.getByRole('button', { name: 'New workspace' }).click();
  await expectNoSeriousA11yIssues(page);
  await page.getByRole('textbox', { name: /^Workspace name/ }).fill('Example client');
  await page.keyboard.press('Enter');

  await expect(page.getByRole('heading', { name: 'Set up Example client' })).toBeVisible();
  await page.getByRole('button', { name: 'Add company' }).click();
  await expect(page.getByRole('textbox', { name: /^Legal name/ })).toBeFocused();
  await expectNoSeriousA11yIssues(page);
  await page.getByRole('textbox', { name: /^Legal name/ }).fill('Example One Ltd');
  await page.getByRole('textbox', { name: /^Trading name/ }).fill('Example One');
  await page.getByRole('textbox', { name: 'Address line 1' }).fill('1 Example Street');
  await page.getByRole('textbox', { name: /^Town or city/ }).fill('Leeds');
  await page.getByRole('textbox', { name: /^Postcode/ }).fill('LS1 1AA');
  // As a person does: the swatch is what they see, the radio in it is for the keyboard.
  await page.getByTitle('Olive').click();
  await expect(page.getByRole('radio', { name: 'Olive' })).toBeChecked();
  await page.getByRole('button', { name: 'Add company' }).click();
  await expect(page.getByRole('list', { name: 'Companies added now' })).toContainText(
    'Example One',
  );
  await expectNoSeriousA11yIssues(page);

  await page.getByRole('button', { name: 'Invite the first admin' }).click();
  await page.getByRole('textbox', { name: /^Email/ }).fill('first.admin@example.test');
  await expectNoSeriousA11yIssues(page);
  await page.getByRole('button', { name: 'Send invite' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'on its way' })).toBeVisible();
  await page.getByRole('button', { name: 'Back to workspaces' }).click();

  // Leaving halfway is safe: the list shows it has no admin yet, and opens it again.
  const row = page
    .getByRole('table', { name: 'Workspaces' })
    .getByRole('row', { name: /Example client/ });
  await expect(row).toContainText('No admin yet');
  await row.getByRole('button', { name: 'Set up Example client' }).click();
  await expect(page.getByText('already has 1 company')).toBeVisible();
  // Back goes to the list, not to a form that would create the workspace again.
  await page.goBack();
  await expect(page.getByRole('table', { name: 'Workspaces' })).toBeVisible();
});

test('[PLAT-2] status moves ask first; archive is final; counts only', async ({ page }) => {
  await openConsole(page);
  const table = page.getByRole('table', { name: 'Workspaces' });
  const demo = table.getByRole('row', { name: /Demo workspace/ }).first();
  await expect(demo).toContainText('Not yet'); // orders per day is null until M10
  await expect(table.getByRole('row', { name: /Closed workspace/ })).toContainText('Final');

  await page.getByRole('button', { name: 'Suspend Demo workspace' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('signed out');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(demo).toContainText('Active');

  await page.getByRole('button', { name: 'Reactivate Trial workspace' }).click();
  await page.getByRole('button', { name: 'Reactivate Trial workspace' }).last().click();
  await expect(table.getByRole('row', { name: /Trial workspace/ })).toContainText('Active');

  await page.getByRole('button', { name: 'Archive Second demo workspace' }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask).toContainText('cannot be undone');
  await expect(ask).toContainText('every member is removed');
  await ask.getByRole('button', { name: 'Archive Second demo workspace' }).click();
  const second = table.getByRole('row', { name: /Second demo workspace/ });
  await expect(second).toContainText('Archived');
  await expect(second).toContainText('Final');
  await expect(second.getByRole('checkbox', { name: /^Website connector for / })).toBeDisabled();
  await expect(second.getByRole('checkbox', { name: /^Amazon Ads for / })).toBeDisabled();
});

test('[PLAT-2] a dead letter is redriven after asking', async ({ page }) => {
  await openConsole(page, 'jobs');
  const dead = page.getByRole('table', { name: 'Dead letters' });
  await expect(dead.getByRole('row')).toHaveCount(3);
  await page.getByRole('button', { name: /^Redrive notify\.email job/ }).click();
  await page.getByRole('button', { name: 'Redrive job' }).click();
  await expect(dead.getByRole('row')).toHaveCount(2);
  await expect(dead).not.toContainText('notify.email');
});

test('[PLAT-2] the incident banner is checked, shown as a plain line and cleared', async ({
  page,
}) => {
  await openConsole(page, 'incident');
  await expect(page.getByText('No banner. Nobody sees one.')).toBeVisible();
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Write to ops@example.test');
  await page.getByRole('button', { name: 'Show banner' }).click();
  await expect(page.getByText('Leave out email addresses.')).toBeVisible();

  await message.fill('eBay orders are arriving late. We are on it.');
  await page.getByRole('button', { name: 'Show banner' }).click();
  // The console's own line comes from GET /auth/session, as in the app.
  const line = page.getByRole('status').filter({ hasText: 'eBay orders are arriving late' });
  await expect(line.first()).toBeVisible();
  await expect(message).toHaveValue('');

  await page.getByRole('button', { name: 'Clear banner' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Clear banner' }).click();
  await expect(page.getByText('No banner. Nobody sees one.')).toBeVisible();
});

test('[PLAT-4] app secrets are write-only: set-on dates only, field never prefilled', async ({
  page,
}) => {
  await openConsole(page, 'secrets');
  const table = page.getByRole('table', { name: 'App secrets' });
  const ebay = table.getByRole('row', { name: /eBay client ID/ });
  await expect(ebay).toContainText('Not set');
  // Promote shows only where a next value exists.
  await expect(page.getByRole('button', { name: /^Promote the next value of eBay/ })).toHaveCount(
    0,
  );

  await page
    .getByRole('button', { name: 'Set the current value of eBay client ID (App ID)' })
    .click();
  const field = page.getByRole('dialog').getByLabel('Value');
  await expect(field).toHaveValue('');
  await expect(field).toHaveAttribute('type', 'password');
  await field.fill(SECRET);
  await page.getByRole('button', { name: 'Save value' }).click();
  await expect(page.getByRole('dialog', { name: 'Set the current value' })).toHaveCount(0);
  await expect(ebay).toContainText('Set 20/11/2026');
  await expect(page.locator('body')).not.toContainText(SECRET);

  // Opening the form again starts empty: nothing is kept or echoed.
  await page
    .getByRole('button', { name: 'Set the current value of eBay client ID (App ID)' })
    .click();
  await expect(page.getByRole('dialog').getByLabel('Value')).toHaveValue('');
  await page.getByRole('button', { name: 'Cancel' }).click();

  const lwa = table.getByRole('row', { name: /Amazon LWA client secret/ });
  await page
    .getByRole('button', { name: 'Promote the next value of Amazon LWA client secret' })
    .click();
  await page.getByRole('button', { name: 'Promote next value' }).click();
  await expect(lwa.getByRole('cell').nth(2)).toContainText('Not set');
});

test('[PLAT-2] [PLAT-4] the credential calendar lists app secrets as the platform', async ({
  page,
}) => {
  await openConsole(page, 'credentials');
  const table = page.getByRole('table', { name: 'Credential calendar' });
  const lwa = table.getByRole('row', { name: /Amazon LWA client secret/ });
  await expect(lwa).toContainText('Platform');
  await expect(lwa).toContainText('App secret');
  await expect(table.getByRole('row', { name: /eBay refresh token/ })).toContainText(
    'Demo workspace',
  );
});

test('[EBAY-11] [DEL-1] the eBay termination starts only after the typed phrase', async ({
  page,
}) => {
  await openConsole(page, 'ebay-termination');
  const panel = page.getByRole('tabpanel', { name: 'eBay termination' });
  await expect(panel).toContainText('It cannot be undone.');
  await panel.getByRole('button', { name: 'Start eBay termination' }).click();
  const dialog = page.getByRole('dialog');
  const confirm = dialog.getByRole('button', { name: 'Terminate eBay data' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Type TERMINATE EBAY to confirm').fill('terminate ebay');
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Type TERMINATE EBAY to confirm').fill('TERMINATE EBAY');
  await expectNoSeriousA11yIssues(page);
  await confirm.click();
  await expect(panel).toContainText('of 3 accounts');
  await expect(panel.getByRole('button', { name: 'Start eBay termination' })).toHaveCount(0);
  await expectNoSeriousA11yIssues(page);
});

test('[ADS-1] the Amazon Ads module has a switch of its own and leaves the other one alone', async ({
  page,
}) => {
  await openConsole(page);
  const table = page.getByRole('table', { name: 'Workspaces' });
  const ads = table.getByRole('checkbox', { name: /^Amazon Ads for / }).first();
  const site = table.getByRole('checkbox', { name: /^Website connector for / }).first();
  const [adsWas, siteWas] = [await ads.isChecked(), await site.isChecked()];
  await ads.click();
  await expect(ads).toBeChecked({ checked: !adsWas });
  await expect(site).toBeChecked({ checked: siteWas });
});

for (const width of [375, 1440]) {
  test(`[PLAT-2] [PLAT-3] [NFR-8] audit entries, refusal and keyboard details at ${String(width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await openConsole(page, 'audit');
    const table = page.getByRole('table', { name: 'Platform audit' });
    const refused = table.getByRole('row').nth(1);
    await expect(refused).toContainText('Refused');
    await expect(refused.locator('svg')).toBeVisible();
    await expect(table).not.toContainText('operator.refused');
    await expect(table).not.toContainText('workspace.suspended');
    await expectNoSeriousA11yIssues(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await refused.getByRole('button').press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Already an operator');
    await expect(dialog).not.toContainText('already_operator');
    await page.keyboard.press('Escape');
    await table.getByRole('row').nth(2).getByRole('button').press('Enter');
    const before = dialog.getByRole('heading', { name: 'Before' });
    const after = dialog.getByRole('heading', { name: 'After' });
    await expect(before).toBeVisible();
    await expect(dialog).toContainText('Active');
    await expect(dialog).toContainText('Not recorded');
    const a = await before.boundingBox();
    const b = await after.boundingBox();
    expect(a && b && (width < 640 ? b.y > a.y : b.x > a.x)).toBe(true);
    await expectNoSeriousA11yIssues(page);
  });
}

test('[PLAT-2] [PLAT-3] audit pages and filters survive a direct link and exclude unnamed refusals', async ({
  page,
}) => {
  await openConsole(page, 'audit');
  await page.getByRole('button', { name: 'Page 2' }).click();
  await expect(page).toHaveURL(/page=2/);
  await page.getByRole('combobox', { name: 'Result' }).click();
  await page.getByRole('option', { name: 'Refused' }).click();
  await expect(page).toHaveURL(/result=refused/);
  await expect(page).not.toHaveURL(/page=2/);
  const table = page.getByRole('table', { name: 'Platform audit' });
  await expect(table).not.toContainText('Done');
  await page.getByRole('button', { name: 'Clear filters' }).first().click();
  await table.getByRole('row').nth(2).getByRole('button').click();
  await page.getByRole('button', { name: 'Filter by this person' }).click();
  await expect(page).toHaveURL(/user_id=/);
  await expect(page.getByText(/Refused commands are left out/)).toBeVisible();
  await expect(table).not.toContainText('Refused');
  await table.getByRole('row').nth(1).getByRole('button').click();
  await page.getByRole('button', { name: 'Filter by this workspace' }).click();
  await expect(page).toHaveURL(/workspace_id=/);
  await page.getByRole('combobox', { name: 'Action' }).click();
  await page.getByRole('option', { name: 'Suspended a workspace' }).click();
  await expect(page).toHaveURL(/action=workspace.suspended/);
  await page.getByRole('textbox', { name: 'From', exact: true }).fill('20/11/2026');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/from=2026-11-20/);
  const link = page.url();
  await page.reload();
  await page.getByRole('button', { name: 'Open the console' }).click();
  await expect(page).toHaveURL(link);
  await expect(table).toContainText('Suspended a workspace');
  await expect(table).not.toContainText('Refused');
});
