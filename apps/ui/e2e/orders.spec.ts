import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0318 on the MSW mock of the M10 order routes (T-1001, T-1002). No new screenshot tests
// (ADR-046): the Orders and Order detail references live in mockups.spec.ts. Axe and the flows.
// The scenario group "ord_0494" (three orders from one buyer on Amazon UK · Harbour) is seeded.

async function expectNoSeriousA11yIssues(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

/** An order id the mock answers for, read through the list route itself. */
async function firstOrder(page: Page, query: string): Promise<string> {
  const id = await page.evaluate(async (q) => {
    const r = await fetch(`/api/orders?${q}`);
    const body = (await r.json()) as { items: Array<{ id: string }> };
    return body.items[0]?.id ?? '';
  }, query);
  expect(id).not.toBe('');
  return id;
}

test('[ORD-1] [ORD-5] the list shows every order with masked buyers only', async ({ page }) => {
  await page.goto('/orders');
  const table = page.getByRole('table', { name: 'Orders' });
  await expect(page.getByText('of 500 orders')).toBeVisible();
  for (const header of ['Order', 'Channel', 'Status', 'Ship by', 'Total', 'Ship to'])
    await expect(table.getByRole('columnheader', { name: header, exact: true })).toBeVisible();
  await expect(table.getByText(/^[A-Z]\. [A-Z]\*\*\*$/).first()).toBeVisible();
  await expectNoSeriousA11yIssues(page);
});

test('[ORD-2] a ref search sits in the URL; a buyer search goes only in a POST body', async ({
  page,
}) => {
  await page.goto('/orders');
  await expect(page.getByText('of 500 orders')).toBeVisible();
  await page.getByRole('textbox', { name: 'Search by order ref or SKU' }).fill('W184');
  await expect(page).toHaveURL(/q=W184/);
  await expect(page.getByText(/of \d+ orders?/)).not.toHaveText(/of 500 orders/);

  const search = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().includes('/api/orders/search'),
  );
  await page.getByRole('textbox', { name: 'Search by buyer name or postcode' }).fill('CF10');
  const request = await search;
  expect(request.postDataJSON()).toEqual({ buyer_postcode: 'CF10' });
  expect(request.url()).not.toMatch(/cf10/i);
  await expect(page.getByRole('button', { name: /Buyer search/ })).toBeVisible();
  expect(page.url()).not.toMatch(/cf10/i);

  // A second buyer search is a new request, not the first one's results.
  const again = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().includes('/api/orders/search'),
  );
  await page.getByRole('textbox', { name: 'Search by buyer name or postcode' }).fill('G2');
  expect((await again).postDataJSON()).toEqual({ buyer_postcode: 'G2' });
  await expect(page.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
});

test('[ORD-2] the Due today view and a status filter narrow the list', async ({ page }) => {
  await page.goto('/orders?view=awaiting');
  await expect(page.getByRole('tab', { name: /Awaiting dispatch/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  const table = page.getByRole('table', { name: 'Orders' });
  await expect(table.getByText('Awaiting dispatch').first()).toBeVisible();
  await expect(table.getByText('Delivered')).toHaveCount(0);
});

test('[ORD-5] the full details show only on request, each time from the server', async ({
  page,
}) => {
  await page.goto('/orders/ord_0494');
  const customer = page.locator('section', {
    has: page.getByRole('heading', { name: 'Customer' }),
  });
  await expect(customer).toContainText('P. P***');
  await expect(customer.locator('address')).toHaveCount(0);

  const reveal = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().endsWith('/api/orders/ord_0494/customer'),
  );
  await customer.getByRole('button', { name: 'Show full details' }).click();
  await reveal;
  await expect(customer.locator('address')).toContainText('Priya Pemberton');
  await expect(customer).toContainText('Each view of the full details is logged');
  await expectNoSeriousA11yIssues(page);

  // Away and back inside the app: masked again, nothing kept in memory or browser storage.
  const panel = page.locator('section', { has: page.getByRole('heading', { name: 'Same buyer' }) });
  await panel.getByRole('link', { name: '204-4186765-0667276' }).click();
  await expect(page.getByRole('heading', { name: '204-4186765-0667276' })).toBeVisible();
  await panel.getByRole('link', { name: '205-6353169-8798145' }).click();
  await expect(page.getByRole('heading', { name: '205-6353169-8798145' })).toBeVisible();
  await expect(customer.getByRole('button', { name: 'Show full details' })).toBeVisible();
  await expect(customer.locator('address')).toHaveCount(0);
  const stored = await page.evaluate(() => {
    const values: string[] = [];
    for (const store of [localStorage, sessionStorage])
      for (let i = 0; i < store.length; i++) values.push(store.getItem(store.key(i) ?? '') ?? '');
    return values.join(' ');
  });
  expect(stored).not.toContain('Pemberton');
});

test('[ORD-6] a cancelled order says its customer details were deleted', async ({ page }) => {
  await page.goto('/orders');
  await expect(page.getByText('of 500 orders')).toBeVisible();
  const id = await firstOrder(page, 'status=cancelled&limit=20');
  await page.goto(`/orders/${id}`);
  await expect(
    page.getByText(/Customer details deleted on \d{2}\/\d{2}\/\d{4} under the 30-day rule/),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show full details' })).toHaveCount(0);
});

test('[AMZ-14] an Amazon order says own labels have no Buy Shipping protection; FBA and other orders do not', async ({
  page,
}) => {
  await page.goto('/orders');
  await expect(page.getByText('of 500 orders')).toBeVisible();
  const find = (provider: string, fba: boolean) =>
    page.evaluate(
      async ([p, f]) => {
        // FBA orders are few in the mock data: look through every page of 100.
        for (let n = 1; n <= 5; n += 1) {
          const r = await fetch(`/api/orders?limit=100&page=${String(n)}`);
          const body = (await r.json()) as {
            items: Array<{ id: string; provider: string; flags: string[] }>;
          };
          const hit = body.items.find((o) => o.provider === p && o.flags.includes('fba') === f);
          if (hit !== undefined) return hit.id;
        }
        return '';
      },
      [provider, fba] as const,
    );
  const note = /no Amazon Buy Shipping claims protection/;
  const amazon = await find('amazon', false);
  const byAmazon = await find('amazon', true);
  const ebay = await find('ebay', false);
  expect([amazon, byAmazon, ebay]).not.toContain('');
  await page.goto(`/orders/${amazon}`);
  await expect(page.getByText(note)).toBeVisible();
  // Amazon ships an FBA order itself: no label is bought here, and nothing is sent.
  for (const other of [byAmazon, ebay]) {
    await page.goto(`/orders/${other}`);
    await expect(page.getByRole('heading', { name: 'Shipping', level: 2 })).toBeVisible();
    await expect(page.getByText(note)).toHaveCount(0);
  }
});

test('[ORD-6] internal notes save, with the no-customer-details warning', async ({ page }) => {
  await page.goto('/orders/ord_0494');
  await expect(page.getByText('Do not store customer details here.')).toBeVisible();
  await page.getByRole('textbox', { name: 'Internal notes' }).fill('Packed with care.');
  await page.getByRole('button', { name: 'Save notes' }).click();
  await expect(page.getByText(/^Saved \d{2}\/\d{2}\/\d{4}/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save notes' })).toBeDisabled();
});

test('[ORD-7] returns and refunds list every channel’s refunds', async ({ page }) => {
  await page.goto('/orders');
  await page.getByRole('link', { name: 'Returns and refunds' }).click();
  const table = page.getByRole('table', { name: 'Returns and refunds' });
  await expect(table.getByRole('link').first()).toBeVisible();
  await expect(table.getByText(/^£\d/).first()).toBeVisible();
  await expectNoSeriousA11yIssues(page);
});

test('[INV-3] a refund’s goods go back in stock once, after a question; a refund of money only says why not', async ({
  page,
}) => {
  await page.goto('/orders/returns?size=100');
  const table = page.getByRole('table', { name: 'Returns and refunds' });
  const buttons = table.getByRole('button', { name: /^Return to stock, order/ });
  await expect(buttons.first()).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  const notices = page.getByRole('region', { name: 'Notifications' });
  const names = await buttons.evaluateAll((all) => all.map((b) => b.getAttribute('aria-label')));
  // One of each: a full refund with its goods, and a refund of money only.
  const seen = { done: false, refused: false };
  for (const name of names.slice(0, 12)) {
    const button = table.getByRole('button', { name: name ?? '', exact: true });
    await button.click();
    await page
      .getByRole('alertdialog', { name: 'Return these goods to stock?' })
      .getByRole('button', { name: 'Return to stock' })
      .click();
    const bad = notices.getByText('Not put back in stock');
    await expect(notices.getByText('Back in stock', { exact: true }).or(bad)).toBeVisible();
    if (await bad.isVisible()) {
      seen.refused = true;
      await expect(notices.getByText(/names no goods/)).toBeVisible();
      await expect(button).toBeVisible();
    } else {
      seen.done = true;
      await expect(button).toHaveCount(0);
    }
    if (seen.done && seen.refused) break;
    // One notice at a time, so the next answer is read from its own.
    await notices.getByLabel('Dismiss').click();
    await expect(notices.getByLabel('Dismiss')).toHaveCount(0);
  }
  expect(seen).toEqual({ done: true, refused: true });
});

test('[ORD-8] the CSV export holds no customer details', async ({ page }) => {
  await page.goto('/orders');
  await expect(page.getByText('of 500 orders')).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const file = await download;
  const path = await file.path();
  const { readFileSync } = await import('node:fs');
  const csv = readFileSync(path, 'utf8');
  expect(csv.split('\n')[0]).toBe(
    'order_ref,channel_account,placed_at,status,items,total_gbp,ship_by',
  );
  expect(csv).not.toMatch(/\*\*\*/);
});

test('[ORD-9] "Not the same buyer" dismisses the group with a reason', async ({ page }) => {
  await page.goto('/orders/ord_0495');
  await page.getByRole('button', { name: 'Not the same buyer…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Not the same buyer?' });
  await dialog.getByRole('button', { name: 'Dismiss group' }).click();
  await expect(dialog.getByText('Say why these are different buyers')).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Reason' }).fill('Two people at one address');
  await dialog.getByRole('button', { name: 'Dismiss group' }).click();
  await expect(page.getByText('Group dismissed')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Same buyer' })).toHaveCount(0);
});
