import { expect, test, type APIRequestContext, type Page, type Request } from '@playwright/test';
import {
  base32,
  DEMO,
  DEMO_CHILD,
  DEMO_OPERATOR,
  operatorCommand,
  step,
  totp,
  type DemoUser,
} from './demo.ts';

// T-0323 (ADR-103): the app shell on the real stack, with no mock server anywhere. It failed
// before the shell read GET /auth/session: the menu was empty and the app asked for a mock.

/** Every menu item a user of the demo workspace should have, with its page's heading. */
const ADMIN_MENU = [
  ['Home', 'Home'],
  ['Orders', 'Orders'],
  ['Shipping', 'Shipping'],
  ['Stock & Catalogue', 'Stock & Catalogue'],
  ['Customer Service', 'Customer Service'],
  ['Account Health', 'Account Health'],
  ['Sales & Profit', 'Sales & Profit'],
  ['Forecasting', 'Forecasting'],
  ['Finance', 'Finance'],
  ['Reminders', 'Reminders'],
  ['Notes', 'Notes'],
  ['Connections', 'Connections'],
  ['Users', 'Users'],
  ['Settings', 'Settings'],
  ['Audit Log', 'Audit Log'],
] as const;
const CHILD_MENU = ADMIN_MENU.filter(([label]) =>
  ['Home', 'Orders', 'Stock & Catalogue', 'Finance'].includes(label),
);

/** The one 404 that is an answer: the contract's "open sign-up is off" (getSignup: 204, or 404). */
const isSignupOff = (method: string, status: number, url: string) =>
  method === 'GET' && status === 404 && new URL(url).pathname === '/api/auth/signup';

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
    if (isSignupOff(r.request().method(), r.status(), r.url())) return;
    if (r.status() >= 400) note(`${String(r.status())}: ${r.request().method()} ${r.url()}`);
  });
  page.on('requestfinished', done);
  page.on('requestfailed', (r) => {
    done(r);
    note(`failed: ${r.url()} ${r.failure()?.errorText ?? ''}`);
  });
  page.on('console', (m) => {
    // Chromium also writes a console line for it, which names the request only by its address.
    const { url } = m.location();
    if (/status of 404/.test(m.text()) && url !== '' && isSignupOff('GET', 404, url)) return;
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

/** The first two sign-in screens: the password, then a code that was not used before. */
async function enterCode(page: Page, user: DemoUser): Promise<void> {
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
}

/** Signs in through the real screens: password, code, and the terms on a fresh stack (WWW-7). */
async function signIn(page: Page, user: DemoUser, beforeLastStep: () => void): Promise<void> {
  await enterCode(page, user);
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

/** The console of an operator without a workspace: it is the only thing their sign-in opens. */
async function openConsole(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Platform console/ }).click();
  await expect(page.getByRole('table', { name: 'Workspaces' })).toBeVisible();
}

/** Accepts the terms where they are asked for, then waits for the way into the console. */
async function acceptTerms(page: Page): Promise<void> {
  const terms = page.getByRole('heading', { name: 'Accept the terms' });
  const console = page.getByRole('button', { name: /^Platform console/ });
  await expect(terms.or(console)).toBeVisible();
  if (await terms.isVisible()) {
    await page
      .getByLabel('I have read and accept the terms of service and the privacy policy')
      .check();
    await page.getByRole('button', { name: 'Accept and continue' }).click();
  }
  await expect(console).toBeVisible();
}

/** The dev stack's mail catcher; OB_MAILPIT_URL names another when that port is taken. */
const MAILPIT = process.env.OB_MAILPIT_URL ?? 'http://localhost:8025';
const mailTo = async (request: APIRequestContext, email: string): Promise<number> => {
  const found = await request.get(`${MAILPIT}/api/v1/search`, {
    params: { query: `to:${email}` },
  });
  return ((await found.json()) as { messages: unknown[] }).messages.length;
};

const workspaceRow = (page: Page, name: string) =>
  page.getByRole('table', { name: 'Workspaces' }).getByRole('row', { name: new RegExp(name) });

// T-2203 (ADR-107): how the live system starts. Nothing is set by hand in the database.
test('[PLAT-1] [USR-4] [USR-7] [TEN-7] the command makes an operator, whose link leads to two-step sign-in, the console, a new workspace and an invite', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const run = String(Date.now());
  const operator = `first.operator.${run}@example.test`;
  const password = `DEV ONLY orchard lantern ${run}`;
  const printed = operatorCommand('add', '--email', operator, '--name', 'Olive Example');
  const link = /https:\/\/\S+\/reset-password\?token=[\w-]+/.exec(printed)?.[0] ?? '';

  const { problems, arm, settled } = watch(page);
  arm();
  await page.goto(link);
  await page.getByLabel('New password', { exact: true }).fill(password);
  await page.getByLabel('Confirm new password').fill(password);
  await page.getByRole('button', { name: 'Save new password' }).click();
  await page.getByRole('link', { name: 'Go to sign in' }).click();
  await page.getByRole('textbox', { name: 'Email' }).fill(operator);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();

  await expect(page.getByRole('heading', { name: 'Set up two-step sign in' })).toBeVisible();
  const key = await page.getByText(/^[A-Z2-7]{4}( [A-Z2-7]{1,4})+$/).innerText();
  await page
    .getByRole('textbox')
    .first()
    .fill(totp(base32(key), step()));
  await page.getByRole('button', { name: 'Turn on two-step sign in' }).click();
  await expect(page.getByRole('list', { name: 'Recovery codes' })).toBeVisible();
  await page.getByLabel('I have saved these codes somewhere safe').check();
  await page.getByRole('button', { name: 'Continue to OmniBridge' }).click();
  await acceptTerms(page);
  await openConsole(page);

  const client = `First client ${run}`;
  const admin = `new.admin.${run}@example.test`;
  await page.getByRole('button', { name: 'New workspace' }).click();
  await page.getByRole('textbox', { name: /^Workspace name/ }).fill(client);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await page.getByRole('button', { name: 'Do this later' }).click();
  await page.getByRole('textbox', { name: /^Email/ }).fill(admin);
  await page.getByRole('button', { name: 'Send invite' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'on its way' })).toContainText(admin);
  await page.getByRole('button', { name: 'Back to workspaces' }).click();
  await expect(workspaceRow(page, client)).toContainText('1 invite open');
  await settled();
  expect(problems).toEqual([]);
  await expect.poll(() => mailTo(request, admin), { timeout: 45_000 }).toBe(1);

  // The link was for once, and whoever runs the command can end it all again.
  await page.goto(link);
  await expect(page.getByRole('heading', { name: 'This link no longer works' })).toBeVisible();
  operatorCommand('remove', '--email', operator);
  await page.goto('/platform');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

// T-0326 (ADR-105): a new client is set up from the console alone, with the real server, database
// and mail, by the dev seed's operator, who belongs to no workspace.
test.describe('the platform console', () => {
  test('[PLAT-1] [TEN-7] [TEN-2] an operator creates a workspace, adds a company, invites its first admin and takes the invite back', async ({
    page,
    request,
  }) => {
    test.setTimeout(150_000);
    const { problems, arm, settled } = watch(page);
    await enterCode(page, DEMO_OPERATOR);
    arm();
    await acceptTerms(page);
    await openConsole(page);

    // Unique, so the test can run again on the same stack.
    const run = String(Date.now());
    const client = `Example client ${run}`;
    const email = `first.admin.${run}@example.test`;
    await page.getByRole('button', { name: 'New workspace' }).click();
    await page.getByRole('textbox', { name: /^Workspace name/ }).fill(client);
    await page.getByRole('textbox', { name: 'Maximum users' }).fill('5');
    await page.getByRole('button', { name: 'Create workspace' }).click();

    await expect(page.getByRole('heading', { name: `Set up ${client}` })).toBeVisible();
    await page.getByRole('textbox', { name: /^Legal name/ }).fill('Example One Ltd');
    await page.getByRole('textbox', { name: /^Trading name/ }).fill('Example One');
    await page.getByRole('textbox', { name: 'Company number' }).fill('01234567');
    await page.getByRole('textbox', { name: 'VAT number' }).fill('123 4567 89');
    await page.getByRole('textbox', { name: /^Address line 1/ }).fill('1 Example Street');
    await page.getByRole('textbox', { name: 'Address line 2' }).fill('Unit 2');
    await page.getByRole('textbox', { name: /^Town or city/ }).fill('Leeds');
    await page.getByRole('textbox', { name: /^Postcode/ }).fill('ls1 1aa');
    await page.getByRole('button', { name: 'Add company' }).click();
    await expect(page.getByRole('list', { name: 'Companies added now' })).toContainText(
      'Example One',
    );

    await page.getByRole('button', { name: 'Invite the first admin' }).click();
    await page.getByRole('textbox', { name: /^Email/ }).fill(email);
    await page.getByRole('button', { name: 'Send invite' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'on its way' })).toContainText(email);

    await page.getByRole('button', { name: 'Back to workspaces' }).click();
    const row = workspaceRow(page, client);
    await expect(row).toContainText('No admin yet');
    await expect(row).toContainText('1 invite open');
    await settled();
    expect(problems).toEqual([]);

    // The invite really reaches them (Mailpit catches the dev stack's mail).
    await expect.poll(() => mailTo(request, email), { timeout: 45_000 }).toBe(1);

    // It went to the wrong person: the console takes it back.
    await page.getByRole('button', { name: `Set up ${client}` }).click();
    await page.getByRole('button', { name: /First admin/ }).click();
    await page.getByRole('button', { name: 'Take back open invites' }).click();
    await page.getByRole('button', { name: 'Take back 1 invite' }).click();
    await expect(page.getByText(/invite is open/)).toHaveCount(0);
    await page.getByRole('button', { name: /^Workspaces$/ }).click();
    await expect(row).not.toContainText('invite open');
    await settled();
    expect(problems).toEqual([]);
  });
});
