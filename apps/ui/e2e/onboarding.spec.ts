import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const link = '/signup/demo-signup-link';
const received = 'If this address can be used, a link is on its way';

async function checkPage(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0);
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    violations.filter((v) => v.impact === 'critical' || v.impact === 'serious').map((v) => v.id),
  ).toEqual([]);
}

// Exercise the demo's real setup reads and writes. Intercept only a failed read or a child role.
async function workspace(page: Page, mode: 'new' | 'child' | 'empty-member' | 'failed' = 'new') {
  await page.addInitScript((mode) => {
    if (mode !== 'child')
      sessionStorage.setItem('demo-new-workspace', 'PIIMARK-' + 'w'.repeat(192));
    if (mode === 'new') return;
    const original = window.fetch.bind(window);
    let failed = mode === 'failed';
    window.fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path.startsWith('/api/workspace/setup')) {
        if (mode === 'child') document.body.dataset.requested = 'yes';
        if (failed) {
          failed = false;
          return new Response(null, { status: 503 });
        }
      }
      const r = await original(req);
      // A normal mock sign-in selects a seeded workspace. Keep the failed-read case company-free.
      if (mode === 'failed' && path === '/api/auth/session' && r.ok) {
        return Response.json({
          ...((await r.json()) as object),
          companies: [],
          channel_accounts: [],
        });
      }
      if ((mode === 'child' || mode === 'empty-member') && path === '/api/auth/session' && r.ok) {
        const info = (await r.json()) as { workspace: { role: string } | null };
        if (info.workspace) info.workspace.role = 'member';
        return Response.json(info);
      }
      return r;
    };
  }, mode);
}

test('[TEN-8] closed sign-up gives the request address and no sign-in link to create an account', async ({
  page,
}) => {
  await page.goto('/signup');
  await expect(page.getByText(/open by request/i)).toBeVisible();
  await expect(page.getByRole('link', { name: 'support@omnibridge.co.uk' })).toHaveAttribute(
    'href',
    /^mailto:support@/,
  );
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Create an account' })).toHaveCount(0);
});

test.describe('Open sign-up', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem('demo-signup', 'on');
    });
  });
  test('[TEN-8] one email field, a field error, and identical answers for new and known emails', async ({
    page,
  }) => {
    for (const email of ['sam.admin@example.test', 'new-seller@example.test']) {
      await page.goto('/sign-in');
      await page.getByRole('link', { name: 'Create an account' }).press('Enter');
      const field = page.getByLabel('Email', { exact: true });
      await expect(page.locator('form input')).toHaveCount(1);
      await field.fill('not-an-address');
      await field.press('Enter');
      await expect(field).toHaveAttribute('aria-invalid', 'true');
      await field.fill(email);
      await field.press('Enter');
      await expect(page.getByText(received, { exact: true })).toBeVisible();
      await expect(page.locator('main')).not.toContainText(email);
    }
  });
  test('[TEN-8][USR-3][TEN-9] a new person sets a password, sets up MFA, accepts the terms and reaches setup', async ({
    page,
  }) => {
    await page.goto(link);
    await expect(page.getByText('new.user@example.test', { exact: true })).toBeVisible();
    await page.getByLabel('Workspace name').fill('Demo shop');
    await page.getByLabel('Full name').fill('PIIMARK-Test');
    const password = page.getByLabel('Password', { exact: true });
    const confirm = page.getByLabel('Confirm password');
    await password.fill('new.user is here');
    await confirm.fill('other');
    await confirm.press('Enter');
    await expect(password).toHaveAttribute('aria-invalid', 'true');
    await expect(confirm).toHaveAttribute('aria-invalid', 'true');
    await password.fill('a fake password');
    await confirm.fill('a fake password');
    await confirm.press('Enter');
    await expect(page.getByRole('alert')).toContainText('leaked passwords');
    await password.fill('calm river lantern');
    await confirm.fill('calm river lantern');
    await confirm.press('Enter');
    await page.getByLabel('Authentication code').fill('123456');
    await page.getByRole('button', { name: 'Turn on two-step sign in' }).click();
    await page.getByLabel('I have saved these codes somewhere safe').check();
    await page.getByRole('button', { name: 'Continue to OmniBridge' }).click();
    await page.getByLabel(/I have read/).check();
    await page.getByRole('button', { name: 'Accept and continue' }).click();
    await expect(page).toHaveURL(/\/setup$/);
    await expect(page.getByRole('heading', { name: 'Set up your workspace' })).toBeVisible();
    await expect(page.getByText('Demo shop', { exact: true })).toBeVisible();
  });
  test('[TEN-8][USR-3] an existing user confirms their password with 401 and Retry-After feedback', async ({
    page,
  }) => {
    await page.goto('/signup/existing-signup-link');
    await page.getByLabel('Workspace name').fill('Demo shop');
    await expect(page.getByLabel('Full name')).toHaveCount(0);
    const pw = page.getByLabel('Your OmniBridge password');
    await pw.fill('wrong');
    await pw.press('Enter');
    await expect(pw).toHaveAttribute('aria-invalid', 'true');
    await pw.fill('synthetic demo only');
    await pw.press('Enter');
    await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
    await page.goto('/signup/limited-signup-link');
    await page.getByLabel('Workspace name').fill('Demo shop');
    await pw.fill('wrong');
    await pw.press('Enter');
    await expect(page.getByRole('alert')).toContainText('2 minutes');
  });
  test('[TEN-8] an expired link offers a new link', async ({ page }) => {
    await page.goto('/signup/expired-signup-link');
    await expect(page.getByRole('heading', { name: 'This link no longer works' })).toBeVisible();
    await page.getByRole('link', { name: 'Ask for a new link' }).click();
    await expect(page.getByLabel('Email')).toBeVisible();
  });
  for (const width of [375, 1440]) {
    test('[NFR-8][TEN-8] sign-up fits and passes axe at ' + String(width), async ({ page }) => {
      await page.setViewportSize({ width, height: 850 });
      await page.goto('/signup');
      await expect(page.getByLabel('Email')).toBeVisible();
      await checkPage(page);
      await page.goto(link);
      await expect(page.getByLabel('Confirm password')).toBeVisible();
      await checkPage(page);
    });
  }
});

async function addCompany(page: Page) {
  await page.getByRole('button', { name: 'Add company', exact: true }).press('Enter');
  const d = page.getByRole('dialog', { name: 'Add company' });
  const save = d.getByRole('button', { name: 'Add company', exact: true });
  await save.press('Enter');
  await expect(d.getByLabel(/^Legal name/)).toBeFocused();
  await d.getByLabel(/^Legal name/).fill('PIIMARK-Workshop Ltd');
  await d.getByLabel(/^Trading name/).fill('PIIMARK-Workshop');
  await d.getByLabel(/^Address line 1/).fill('PIIMARK-Workshop Road');
  await d.getByLabel(/^Town or city/).fill('PIIMARK-Leeds');
  await d.getByLabel(/^Postcode/).fill('LS1 1AA');
  await save.press('Enter');
  await expect(d).toBeHidden();
}

test('[TEN-2] a company added in Settings appears in the switcher immediately', async ({
  page,
}) => {
  await page.goto('/settings?section=companies');
  await addCompany(page);
  await expect(page.getByRole('table', { name: 'Companies' })).toContainText('PIIMARK-Workshop');
  await page.getByRole('button', { name: /Company: Combined/ }).click();
  await expect(page.getByRole('menu')).toContainText('PIIMARK-Workshop');
});

test('[TEN-9][TEN-2] only server state completes a step, skipped steps resume, Home follows completion', async ({
  page,
}) => {
  await workspace(page);
  await page.goto('/');
  const finish = page.getByRole('link', { name: 'Finish setting up' });
  await finish.press('Enter');
  const steps = page.getByRole('list', { name: 'Set-up steps' }).getByRole('listitem');
  await expect(steps).toHaveCount(5);
  await expect(steps.nth(0)).toContainText('Done');
  await expect(steps.nth(0).getByRole('button', { name: 'Skip for now' })).toHaveCount(0);
  await addCompany(page);
  await expect(steps.nth(1)).toContainText('Done');
  await steps.nth(2).getByRole('link').click();
  await expect(page).toHaveURL(/\/connections/);
  await page.goBack();
  await expect(steps.nth(2)).toContainText('To do');
  await steps.nth(2).getByRole('button', { name: 'Skip for now' }).click();
  await expect(steps.nth(2)).toContainText('Skipped');
  await steps.nth(2).getByRole('button', { name: 'Resume' }).click();
  await expect(steps.nth(2)).toContainText('To do');
  for (const i of [2, 3, 4]) {
    await steps.nth(i).getByRole('button', { name: 'Skip for now' }).click();
    await expect(steps.nth(i)).toContainText('Skipped');
  }
  await page.getByRole('link', { name: 'Go to Home' }).click();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  await expect(finish).toHaveCount(0);
});

test('[TEN-9] a child never sees setup or reads the admin route', async ({ page }) => {
  await workspace(page, 'child');
  await page.goto('/setup');
  await expect(page.getByText('You do not have access to this page')).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  await expect(page.getByText('Finish setting up')).toHaveCount(0);
  await expect(page.locator('body')).not.toHaveAttribute('data-requested', 'yes');
});

test('[TEN-9] setup has a retry after a failed read', async ({ page }) => {
  await workspace(page, 'failed');
  await page.goto('/setup');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('list', { name: 'Set-up steps' })).toBeVisible();
});

for (const width of [375, 1440]) {
  test(
    '[TEN-9][TEN-2][NFR-8] setup and first company work at ' + String(width),
    async ({ page }) => {
      await workspace(page);
      await page.setViewportSize({ width, height: 850 });
      await page.goto('/setup');
      const button = page.getByRole('button', { name: 'Add company' });
      await expect(button).toBeVisible();
      await checkPage(page);
      await button.press('Enter');
      await expect(page.getByLabel(/Purchasing company/)).toBeChecked();
      await expect(page.getByLabel(/Fulfilment provider/)).toBeChecked();
      await checkPage(page);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    },
  );
}

const firstCompany = 'Add your first company in Settings to get started.';
const pages = [
  ['/orders', 'All orders'],
  ['/stock', 'All SKUs'],
  ['/finance', 'VAT'],
  ['/connections', 'Connect Amazon'],
] as const;

for (const [path, restored] of pages) {
  for (const width of [375, 1440]) {
    test(
      '[TEN-2][TEN-9][NFR-8] first company on ' + path + ' at ' + String(width),
      async ({ page }) => {
        await workspace(page);
        await page.setViewportSize({ width, height: 850 });
        await page.goto(path);
        const prompt = page.getByText(firstCompany);
        await expect(prompt).toBeVisible();
        const main = page.getByRole('main');
        await expect(main.getByRole('table')).toHaveCount(0);
        await expect(main.getByRole('tablist')).toHaveCount(0);
        await expect(main.getByRole('button')).toHaveCount(1);
        await expect(main).not.toContainText('Ask your admin');
        await checkPage(page);
        await main.getByRole('button', { name: 'Go to Companies' }).press('Enter');
        await expect(page).toHaveURL(/settings\?section=companies/);
        if (width === 1440) {
          await addCompany(page);
          await page.goBack();
          // The order tab gains its count after loading. Wait for the new company's empty view.
          const view =
            path === '/orders'
              ? main.getByRole('tab', { name: `${restored} 0`, exact: true, selected: true })
              : main.getByText(restored, { exact: true }).first();
          await expect(view).toBeVisible();
          await expect(prompt).toHaveCount(0);
        }
      },
    );
  }
  if (path !== '/connections') {
    test(
      '[TEN-2][PERM-3] a member with no company on ' +
        path +
        ' gets guidance without admin actions',
      async ({ page }) => {
        await workspace(page, 'empty-member');
        await page.goto(path);
        const main = page.getByRole('main');
        await expect(main).toContainText('An admin needs to add a company');
        await expect(main).toContainText('or give you access to one');
        await expect(main).not.toContainText('No companies yet');
        await checkPage(page);
        await expect(main.getByRole('button')).toHaveCount(0);
        await expect(main.getByRole('link')).toHaveCount(0);
      },
    );
  }
}

test('[TEN-9] a failed setup read after sign-in goes to Home', async ({ page }) => {
  await workspace(page, 'failed');
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill('pat.packer@example.test');
  await page.getByLabel('Password', { exact: true }).fill('synthetic demo only');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
  await page.keyboard.type('123456');
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
});

for (const [path, title] of [
  ['/orders', 'No orders yet'],
  ['/orders?view=awaiting', 'No orders awaiting dispatch'],
  ['/stock', 'No stock yet'],
  ['/stock?view=manual', 'No manual allocations'],
  ['/stock/movements', 'No stock movements yet'],
  ['/stock/listings?view=all', 'No listings yet'],
  ['/stock/listings?view=mapped', 'No mapped listings yet'],
  ['/stock/skus?view=bundles', 'No bundles yet'],
  ['/finance/employees?view=inactive', 'No inactive employees'],
  ['/finance/expenses?view=unpaid', 'No unpaid expenses'],
] as const) {
  test(
    '[NFR-8] empty list explains its contents without a false reset on ' + path,
    async ({ page }) => {
      await page.addInitScript(() => {
        const get = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const req = new Request(input, init);
          const r = await get(req);
          if (
            r.ok &&
            [
              '/api/orders',
              '/api/stock',
              '/api/stock/movements',
              '/api/catalogue/listings',
              '/api/catalogue/skus',
              '/api/finance/employees',
              '/api/finance/expenses',
            ].includes(new URL(req.url).pathname)
          ) {
            return Response.json({ ...((await r.json()) as object), items: [], total: 0 });
          }
          return r;
        };
      });
      await page.goto(path);
      await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
      await expect(page.getByRole('main')).not.toContainText(/clear (a |the )?(filter|search)/i);
    },
  );
}

test('[TEN-9] an admin with a company lands on Home and can resume unfinished setup', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const get = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const req = new Request(input, init);
      const r = await get(req);
      if (r.ok && new URL(req.url).pathname === '/api/workspace/setup') {
        const setup = (await r.json()) as {
          finished: boolean;
          steps: { step: string; state: string }[];
        };
        setup.finished = false;
        for (const step of setup.steps) if (step.step === 'users') step.state = 'todo';
        return Response.json(setup);
      }
      return r;
    };
  });
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill('sam.admin@example.test');
  await page.getByLabel('Password', { exact: true }).fill('synthetic demo only');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
  await page.keyboard.type('123456');
  await page
    .getByRole('button', { name: /Demo workspace/ })
    .first()
    .press('Enter');
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Finish setting up' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'Set up your workspace' })).toBeVisible();
});
