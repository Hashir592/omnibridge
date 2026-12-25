import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0305 client preview screens. No screenshot tests (ADR-046 keeps those to 4 key screens):
// each screen gets an axe check and a keyboard walkthrough instead. The clock is fixed so the
// seeded synthetic data is the same on every run.
const NOW = new Date('2026-10-21T10:00:00Z');

async function open(page: Page, path: string, ready: string): Promise<void> {
  await page.clock.setFixedTime(NOW);
  await page.goto(path);
  await expect(page.getByText(ready).first()).toBeVisible();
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

/**
 * Tabs through the page from the top of the content: every stop is a visible control, and focus
 * reaches at least 2 different ones (a tab strip is one stop). A short page may run out of controls first; that ends the walk.
 */
async function walkWithKeyboard(page: Page, steps = 12): Promise<void> {
  await page.locator('main').click({ position: { x: 2, y: 2 } });
  const seen = new Set<string>();
  for (let i = 0; i < steps; i++) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const r = el.getBoundingClientRect();
      // Position is part of the key: a page may repeat the same button (for example Pause).
      const key = `${el.outerHTML.slice(0, 120)}@${String(Math.round(r.top))},${String(Math.round(r.left))}`;
      return { key, visible: r.width > 0 && r.height > 0 };
    });
    if (!stop) break;
    expect(stop.visible, `focused control is visible: ${stop.key}`).toBe(true);
    seen.add(stop.key);
  }
  expect(seen.size).toBeGreaterThanOrEqual(2);
}

const screens = [
  { name: 'stock list', path: '/stock', ready: 'of 200 SKUs' },
  { name: 'unmapped listings', path: '/stock/listings', ready: 'Not mapped' },
  { name: 'sales and profit', path: '/sales-profit', ready: 'How contribution profit is made' },
  { name: 'expenses', path: '/finance/expenses', ready: 'Invoice date' },
  { name: 'eBay health', path: '/account-health/ebay', ready: 'Transaction defect rate' },
  { name: 'users', path: '/users', ready: 'Two-step sign-in' },
  { name: 'user access', path: '/users/usr_5', ready: 'Tabs this user can see' },
  { name: 'connections', path: '/connections', ready: 'Sales channels' },
  { name: 'eBay messages', path: '/customer-service', ready: 'Choose a conversation' },
  { name: 'eBay feedback', path: '/customer-service/ebay-feedback', ready: 'of 25 ratings' },
  { name: 'ad campaigns', path: '/advertising', ready: 'Budget / day' },
  { name: 'ad rules', path: '/advertising?section=rules', ready: 'Safety caps' },
  { name: 'negative keywords', path: '/advertising?section=negatives', ready: 'Search term' },
  { name: 'forecasting', path: '/forecasting', ready: 'Suggested order' },
  { name: 'reminders', path: '/reminders', ready: 'Coming up' },
  { name: 'notes', path: '/notes', ready: 'Save note' },
  { name: 'audit log', path: '/audit-log', ready: 'Before → after' },
  { name: 'settings', path: '/settings', ready: 'Customer details kept' },
  {
    name: 'settings notifications',
    path: '/settings?section=notifications',
    ready: 'Always on for admins',
  },
  { name: 'my account', path: '/settings?section=security', ready: 'Signed-in devices' },
] as const;

for (const s of screens) {
  test(`[NFR-8] ${s.name} has no serious accessibility issues and works with the keyboard`, async ({
    page,
  }) => {
    await open(page, s.path, s.ready);
    await expectNoSeriousA11yIssues(page);
    await walkWithKeyboard(page);
  });
}

test('[NFR-8] sales and profit on a phone: the keyboard reaches the profit table, axe clean', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, '/sales-profit', 'How contribution profit is made');
  const table = page.getByRole('region', { name: 'Contribution profit', exact: true });
  await table.focus();
  await expect(table).toBeFocused();
  await expect(page.getByRole('table', { name: 'Profit breakdown' })).toBeVisible();
  await expectNoSeriousA11yIssues(page);
});

test('[USR-3] password change by keyboard: the wrong current password, then signed out', async ({
  page,
}) => {
  await open(page, '/sign-in/password-change', 'Current password');
  await expectNoSeriousA11yIssues(page);
  await page.keyboard.type('OldDemoPass2025');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Harbour-Lamp-River-42');
  await page.getByLabel('Confirm new password').fill('Harbour-Lamp-River-42');
  await page.keyboard.press('Enter');
  await expect(page.getByText('This is not your current password')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Password changed' })).toHaveCount(0);
  await page.getByLabel('Current password').fill('synthetic demo only');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Password changed' })).toBeVisible();
  // Every session ended, this one too (USR-3): the next step is to sign in.
  await page.getByRole('link', { name: 'Go to sign in' }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
});

test('[USR-6] sign out everywhere really ends this session', async ({ page }) => {
  await open(page, '/settings?section=security', 'Signed-in devices');
  await page.getByRole('button', { name: 'Sign out everywhere' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out everywhere' }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  // Back in the app there is no session: the sign-in page opens again.
  await page.evaluate(() => {
    history.pushState({}, '', '/settings');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page).toHaveURL(/\/sign-in$/);
});

test('[AUD-4] the audit log filters, pages and opens one entry in full', async ({ page }) => {
  await open(page, '/audit-log', 'Before → after');
  await expect(page.getByRole('status').filter({ hasText: 'shown' })).toHaveText('50 shown');
  await page.getByRole('button', { name: 'Show more' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'shown' })).toHaveText('100 shown');
  await page.getByRole('combobox', { name: 'Action' }).fill('cost');
  await page.getByRole('option', { name: 'Cost price changed' }).click();
  await expect(page).toHaveURL(/action=cogs\.changed/);
  await page.getByRole('button', { name: 'Cost price changed' }).first().click();
  await expect(page.getByRole('dialog')).toContainText('£3.85 → £4.10');
  await expectNoSeriousA11yIssues(page);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page).toHaveURL(/\/audit-log$/);
});

test('[NFR-8] the notification panel opens, lists alerts and closes by keyboard', async ({
  page,
}) => {
  await open(page, '/', 'Needs action');
  await page.getByRole('button', { name: /^Notifications,/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Mark all read')).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  await page.keyboard.press('Escape');
  await expect(page.getByText('Mark all read')).toBeHidden();
});

test('[PERM-3] user access: tab ticks change with the space bar', async ({ page }) => {
  await open(page, '/users/usr_5', 'Tabs this user can see');
  const finance = page.getByRole('checkbox', { name: 'Finance' });
  await finance.focus();
  await expect(finance).not.toBeChecked();
  await page.keyboard.press('Space');
  await expect(finance).toBeChecked();
});

test('[PERM-7] the only admin cannot be made a child', async ({ page }) => {
  await open(page, '/users/usr_1', 'Tabs this user can see');
  await page.getByRole('radio', { name: /^Child/ }).check();
  await expect(page.getByRole('alert')).toContainText('This is the only admin');
  await expect(page.getByRole('button', { name: 'Save access' })).toBeDisabled();
});

test('[TOOL-3] notes warn before saving text that looks like customer details', async ({
  page,
}) => {
  await open(page, '/notes', 'Save note');
  await page.getByRole('tab', { name: 'Write' }).click();
  await page.getByRole('textbox', { name: 'Note' }).fill('Call 07700 900123 tomorrow');
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(page.getByRole('alert')).toContainText('phone number');
});

test('[TOOL-2] a new note is saved, found in the list and deleted', async ({ page }) => {
  await open(page, '/notes', 'Save note');
  await page.getByRole('button', { name: 'New note' }).click();
  await page.getByRole('textbox', { name: 'Title' }).fill('Tape sizes');
  // Leaving asks first, so typed text is never lost by a click.
  await page.getByRole('button', { name: /Supplier lead times/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(page.getByText('Note saved')).toBeVisible();
  const row = page.getByRole('list', { name: 'Notes' }).getByRole('button', { name: /Tape sizes/ });
  await expect(row).toContainText('Private');
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete note' }).click();
  await expect(row).toHaveCount(0);
});

test('[TOOL-1] a reminder is added, snoozed and completed', async ({ page }) => {
  await open(page, '/reminders', 'Coming up');
  await page.getByRole('button', { name: 'New reminder' }).click();
  const form = page.getByRole('dialog', { name: 'New reminder' });
  await form.getByRole('textbox', { name: 'Title' }).fill('Order tape');
  await form.getByRole('textbox', { name: 'Due date' }).fill('01/01/2099');
  await form.getByRole('button', { name: 'Save reminder' }).click();
  const row = page.getByRole('listitem').filter({ hasText: 'Order tape' });
  await expect(row).toContainText('01/01/2099, 09:00');
  await expect(row).toContainText('For you');
  await row.getByRole('button', { name: /Snooze/ }).click();
  await page.getByRole('menuitem', { name: 'Tomorrow' }).click();
  await expect(row).toContainText('02/01/2099, 09:00');
  await row.getByRole('button', { name: 'Mark Order tape done' }).click();
  await expect(page.getByRole('list', { name: 'Done' })).toContainText('Order tape');
  await expect(
    page.getByRole('list', { name: 'Done' }).getByRole('listitem').first(),
  ).toContainText('Order tape');
});

test('[PERM-3] a child user opening an admin page by link sees no data', async ({ page }) => {
  await open(page, '/', 'Needs action');
  await page.getByRole('button', { name: /Sam Admin/ }).click();
  await page.getByRole('menuitemradio', { name: /Pat Packer/ }).click();
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link')).toHaveText([
    /Home/,
    /Orders/,
    /Shipping/,
  ]);
  // Client-side navigation keeps the persona (a full reload resets the mock to the admin).
  await page.evaluate(() => {
    history.pushState({}, '', '/finance');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByText('You do not have access to this page')).toBeVisible();
  await expect(page.getByText('To pay to HMRC')).toHaveCount(0);
});

// [CS-6] Amazon messages moved to amazon-messages.spec.ts with the T-1803 routes (T-0329).
// [SHP-9] Ship together moved to shipping.spec.ts with the M12 routes (T-0320).

// T-0306 client changes: axe on every changed screen, and the new controls by keyboard.
const changed = [
  {
    name: 'orders with a same-buyer group',
    path: '/orders?placed=today&channel=ca_3',
    ready: 'Placed: Today',
  },
  { name: 'shipping desk with a group', path: '/shipping', ready: 'Pick orders to ship' },
  {
    name: 'order detail with the Same buyer panel',
    path: '/orders/ord_0495',
    ready: 'Not the same buyer…',
  },
  {
    name: 'SKU detail on manual allocation',
    path: '/stock/0c0a1e9d-0000-4000-8000-000000000001',
    ready: 'Stock by channel',
  },
] as const;

for (const s of changed) {
  test(`[NFR-8] ${s.name} has no serious accessibility issues and works with the keyboard`, async ({
    page,
  }) => {
    await open(page, s.path, s.ready);
    await expectNoSeriousA11yIssues(page);
    await walkWithKeyboard(page);
  });
}

test('[HOME-3] the Orders today quick view opens with Enter and closes with Esc', async ({
  page,
}) => {
  await open(page, '/', 'Needs action');
  const chevron = page.getByRole('button', { name: "Show today's eBay orders" });
  await chevron.focus();
  await page.keyboard.press('Enter');
  const panel = page.getByRole('region', { name: "Today's eBay orders" });
  await expect(panel.getByText(/View all/)).toBeVisible();
  await expect(page.getByRole('button', { name: "Hide today's eBay orders" })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expectNoSeriousA11yIssues(page);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(page.getByRole('button', { name: "Show today's eBay orders" })).toBeFocused();
});

test('[ORD-9] a same-buyer group is reachable and usable by keyboard', async ({ page }) => {
  await open(page, '/orders?placed=today&channel=ca_3', 'Placed: Today');
  const chip = page.getByRole('button', { name: /^Same buyer, 3 orders/ });
  await chip.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Not the same buyer…' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(chip).toBeFocused();
  // Each member keeps its own row and link, and is labelled as part of the group.
  await expect(page.getByText(/order 2 of 3$/)).toBeVisible();
  await expect(page.getByText(/order 3 of 3$/)).toBeVisible();
  for (const row of await page
    .getByRole('row')
    .filter({ hasText: /Same buyer|of 3/ })
    .all())
    await expect(row.getByRole('link')).toHaveCount(1);
});

// The manual allocation flows moved to stock.spec.ts with the real M09 routes (T-0317).

// [PRF-6] The order profit card left the order page with T-0318: the M10 order routes carry no
// fees or label cost, so it returns with the profit routes (noted for S1 in the T-0318 report).

test('[WEB-1] with the website connector off, no area shows the Website channel', async ({
  page,
}) => {
  await open(page, '/', 'Needs action');
  await expect(page.locator('main')).toContainText('Website');
  await page.getByRole('button', { name: /Sam Admin/ }).click();
  await page.getByRole('menuitemradio', { name: /Robin Admin/ }).click();
  // Client-side navigation keeps the persona (a full reload resets the mock to the admin).
  const go = async (path: string, ready: string) => {
    await page.evaluate((p) => {
      history.pushState({}, '', p);
      dispatchEvent(new PopStateEvent('popstate'));
    }, path);
    await expect(page.getByText(ready).first()).toBeVisible();
    await expect(page.locator('main')).not.toContainText(/website|harbourgoods/i);
  };
  await go('/', 'Needs action');
  await go('/connections', 'Sales channels');
  await go('/orders', 'Awaiting dispatch');
  await page.getByRole('button', { name: 'Channel' }).click();
  await expect(page.getByRole('menuitemcheckbox')).toHaveCount(4);
  await expect(page.getByRole('menuitemcheckbox', { name: /harbourgoods/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await go('/stock', 'Stock');
  await go('/stock/listings', 'Not mapped');
  await go('/sales-profit', 'Sales & Profit');
  await go('/shipping', 'Shipping');
  await expect(page.locator('option[value="website"]')).toHaveCount(0);
});

for (const width of [375, 1440]) {
  test(`[TOOL-2] Read and Write, selected text and keyboard formatting at ${String(width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, '/notes', 'Save note');
    const read = page.getByRole('tab', { name: 'Read' });
    await expect(read).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('tab', { name: 'Write' }).click();
    const body = page.getByRole('textbox', { name: 'Note' });
    await body.fill('Pack glass');
    await body.selectText();
    await page.getByRole('button', { name: 'Bold', exact: true }).click();
    await expect(body).toHaveValue('**Pack glass**');
    await body.fill('Pack glass');
    await body.press('Home');
    await body.press('Shift+End');
    await body.press('Control+b');
    await expect(body).toHaveValue('**Pack glass**');
    await expect(body).toBeFocused();
    await expect
      .poll(() =>
        body.evaluate((el: HTMLTextAreaElement) =>
          el.value.slice(el.selectionStart, el.selectionEnd),
        ),
      )
      .toBe('Pack glass');
    await page.getByRole('button', { name: 'Bulleted list' }).click();
    await expect(body).toHaveValue('- **Pack glass**');
    await body.press('Shift+Tab');
    await expect(page.getByRole('button', { name: 'Numbered list' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(body).toHaveValue('1. **Pack glass**');
    await expectNoSeriousA11yIssues(page);
    await read.click();
    await expect(page.locator('ol li strong')).toHaveText('Pack glass');
    expect(await page.locator('main').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    await expectNoSeriousA11yIssues(page);
  });
  test(`[TOOL-1] cancel then delete a completed reminder at ${String(width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, '/reminders', 'Coming up');
    const remove = page.getByRole('button', { name: 'Delete Renew the unit insurance' });
    await expect(remove).toBeVisible();
    expect(await page.locator('main').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    await expectNoSeriousA11yIssues(page);
    await remove.click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await remove.click();
    await page.getByRole('button', { name: 'Delete reminder' }).click();
    await expect(page.getByText('Reminder deleted')).toBeVisible();
    await expect(remove).toHaveCount(0);
  });
}
