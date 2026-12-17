import { expect, test, type Page, type Request } from '@playwright/test';
import { DEMO, DEMO_CHILD, step, totp, type DemoUser } from './demo.ts';

// T-0323 (ADR-103): the app shell on the real stack, with no mock server anywhere. It failed
// before the shell read GET /auth/session: the menu was empty and the app asked for a mock.

/** Every menu item a user of the demo workspace should have, with its page's heading. */
const ADMIN_MENU = [
  ['Orders', 'Orders'],
  ['Shipping', 'Shipping'],
  ['Stock & Catalogue', 'Stock & Catalogue'],
  ['Finance', 'Finance'],
  ['Connections', 'Connections'],
  ['Users', 'Users'],
  ['Settings', 'Settings'],
  ['Audit Log', 'Audit Log'],
] as const;
// The child is ticked for Home too, which is not built: it must not show.
const CHILD_MENU = ADMIN_MENU.filter(([label]) =>
  ['Orders', 'Stock & Catalogue', 'Finance'].includes(label),
);

/** What went wrong on the page: a failed or mock request, a console error, an uncaught error. */
function watch(page: Page): { problems: string[]; arm: () => void; settled: () => Promise<void> } {
  const problems: string[] = [];
  const open = new Set<Request>();
  let quietSince = Date.now();
  const done = (r: Request) => {
    open.delete(r);
    quietSince = Date.now();
  };
  let armed = false;
  const note = (text: string) => {
    if (armed) problems.push(text);
  };
  page.on('request', (r) => {
    open.add(r);
    if (r.url().includes('/api/mock')) note(`mock call: ${r.url()}`);
  });
  page.on('response', (r) => {
    if (r.status() >= 400) note(`${String(r.status())}: ${r.request().method()} ${r.url()}`);
  });
  page.on('requestfinished', done);
  page.on('requestfailed', (r) => {
    done(r);
    note(`failed: ${r.url()} ${r.failure()?.errorText ?? ''}`);
  });
  page.on('console', (m) => {
    if (m.type() === 'error') note(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => {
    note(`uncaught: ${e.message}`);
  });
  return {
    problems,
    arm: () => {
      armed = true;
    },
    // Not "networkidle": a click in a single-page app does not reset it, so it is always true here.
    settled: async () => {
      await expect.poll(() => open.size === 0 && Date.now() - quietSince > 300).toBe(true);
      await expect(page.locator('main [aria-busy="true"]')).toHaveCount(0);
    },
  };
}

/** Signs in through the real screens: password, code, and the terms on a fresh stack (WWW-7). */
async function signIn(page: Page, user: DemoUser, beforeLastStep: () => void): Promise<void> {
  await page.goto('/sign-in');
  await page.getByRole('textbox', { name: 'Email' }).fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();

  // Each code works once, so a retry, or the other sign-in test, waits for the next one.
  for (let verified = false; !verified;) {
    const used = step();
    const reply = page.waitForResponse((r) => r.url().endsWith('/api/auth/mfa/verify'));
    await page.getByRole('textbox').first().fill(totp(user.totpSecret, used));
    verified = (await reply).ok();
    if (!verified) await page.waitForTimeout((used + 1) * 30_000 - Date.now() + 500);
  }
  // From here on nothing may fail: every request is the signed-in app's own.
  beforeLastStep();
  const terms = page.getByRole('heading', { name: 'Accept the terms' });
  const menu = page.getByRole('navigation', { name: 'Main' });
  await expect(terms.or(menu)).toBeVisible();
  if (await terms.isVisible()) {
    await page
      .getByLabel('I have read and accept the terms of service and the privacy policy')
      .check();
    await page.getByRole('button', { name: 'Accept and continue' }).click();
  }
  await expect(menu).toBeVisible();
}

const CASES = [
  { who: 'the demo admin', user: DEMO, menu: ADMIN_MENU, companies: 3 },
  { who: 'a child', user: DEMO_CHILD, menu: CHILD_MENU, companies: 2 },
];

for (const { who, user, menu, companies } of CASES) {
  test(`[PERM-1] [PERM-2] [TEN-5] ${who} signs in and opens every menu item`, async ({ page }) => {
    // Room to wait out 30-second TOTP steps.
    test.setTimeout(150_000);
    const { problems, arm, settled } = watch(page);
    await signIn(page, user, arm);

    const links = page.getByRole('navigation', { name: 'Main' }).getByRole('link');
    await expect(links).toHaveCount(menu.length);
    // Shipping carries a count after its name.
    const shown = (await links.allInnerTexts()).map((t) => t.split('\n')[0]?.trim());
    expect(shown).toEqual(menu.map(([label]) => label));

    // Sign-in opened the first of them, not an empty page.
    await expect(page.getByRole('heading', { level: 1, name: menu[0][1] })).toBeVisible();
    // Combined is the permitted companies only.
    const switcher = page.getByRole('button', { name: /^Company:/ });
    await expect(switcher).toContainText(`${String(companies)} companies`);

    for (const [label, heading] of menu) {
      await links.filter({ hasText: label }).click();
      await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
      await settled();
      // An error state or a "no access" page is a failure even when every request succeeded.
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByText(/could not (be )?load|do not have access/i)).toHaveCount(0);
      expect(problems, label).toEqual([]);
    }

    // One company narrows every figure (TEN-5), and signing out ends the session.
    await switcher.click();
    await expect(page.getByRole('menuitemradio')).toHaveCount(companies + 1);
    await page.getByRole('menuitemradio').nth(1).click();
    await page.keyboard.press('Escape');
    await settled();
    expect(problems, 'one company').toEqual([]);
    await page.getByRole('button', { name: 'Your account' }).click();
    await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  });
}
