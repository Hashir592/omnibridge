import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// T-0320 on the MSW mock of the M12 shipping routes (T-1201, T-1202). The desk's tablet
// reference image lives in mockups.spec.ts (ADR-046); here axe and the flows. Each page load
// starts from the same seeded mock. Synthetic values only (S3's handoff of 28 Nov 2026).
const EVRI_CODE = '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d';

async function expectNoSeriousA11yIssues(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

async function openDesk(page: Page, path = '/shipping'): Promise<void> {
  await page.goto(path);
  await expect(page.getByText(/\d+ to dispatch/)).toBeVisible();
}

const queue = (page: Page) => page.getByRole('region', { name: 'Dispatch queue' });
const panel = (page: Page) => page.getByRole('complementary', { name: 'Labels' });

test('[SHP-1] the desk lists orders awaiting dispatch by ship-by, filtered by ship-by and channel', async ({
  page,
}) => {
  await openDesk(page);
  await expect(page.getByText('Label format: Thermal 4 × 6 in')).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  await page.getByRole('button', { name: /Past ship-by/ }).click();
  await expect(page.getByRole('button', { name: /Past ship-by/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page).toHaveURL(/due=overdue/);
  await expect(
    queue(page)
      .getByText(/^Overdue/)
      .first(),
  ).toBeVisible();
  await page
    .getByRole('combobox', { name: 'Channel' })
    .selectOption({ label: 'eBay · northfield-trading' });
  await expect(page).toHaveURL(/channel=/);
});

test('[SHP-2] [SHP-3] labels for two orders: the rule is shown, then tracking, print and packing slips', async ({
  page,
}) => {
  await openDesk(page);
  const boxes = queue(page).getByRole('checkbox', { name: /^Select order / });
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await expect(panel(page)).toContainText('2 orders selected');
  await expect(panel(page)).toContainText('Everything else by Evri Standard');
  await expectNoSeriousA11yIssues(page);

  await panel(page).getByRole('button', { name: 'Create 2 labels' }).click();
  await expect(panel(page)).toContainText('2 labels created');
  await expect(panel(page).getByText(/^Tracking H00YDA/)).toHaveCount(2);
  const pdf = page.waitForEvent('download');
  await panel(page)
    .getByRole('button', { name: /Print labels \(1 PDF, 2 labels\)/ })
    .click();
  expect((await pdf).suggestedFilename()).toBe('labels.pdf');
  // SHP-6: packing slips are off by default, so no button (T-1203).
  await expect(panel(page).getByRole('button', { name: 'Packing slips' })).toHaveCount(0);
  await panel(page).getByRole('button', { name: 'Done' }).click();
  await expect(panel(page)).toContainText('Pick orders to ship');
});

test('[SHP-3] a single order shows which rule chose its service and allows an override', async ({
  page,
}) => {
  await openDesk(page);
  await queue(page)
    .getByRole('checkbox', { name: /^Select order / })
    .first()
    .check();
  await expect(panel(page)).toContainText('Chosen by the rule “Everything else by Evri Standard”.');
  await panel(page)
    .getByRole('combobox', { name: 'Carrier and service' })
    .selectOption({ label: 'Evri Next Day · Evri · Northfield' });
  await expect(panel(page)).toContainText('Changed by you');
});

test('[SHP-5] void sends the order back to the desk and the label to the reconcile list', async ({
  page,
}) => {
  await openDesk(page);
  await queue(page)
    .getByRole('checkbox', { name: /^Select order / })
    .first()
    .check();
  await panel(page).getByRole('button', { name: 'Create label' }).click();
  await expect(panel(page)).toContainText('1 label created');
  await panel(page).getByRole('button', { name: 'Void' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Evri has no way to cancel a label');
  await dialog.getByRole('button', { name: 'Void label' }).click();
  await expect(panel(page)).toContainText('Label voided; back on the desk');

  await page.getByRole('link', { name: 'Reconcile' }).click();
  const table = page.getByRole('table', { name: 'Labels to reconcile' });
  await expect(
    table.getByText('Voided here. Evri has no void, so check it with Evri.'),
  ).toBeVisible();
  await expect(table.getByText('Client UID W18400-1')).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  const before = await table.getByRole('button', { name: 'Mark checked' }).count();
  await table.getByRole('button', { name: 'Mark checked' }).first().click();
  await expect(table.getByRole('button', { name: 'Mark checked' })).toHaveCount(before - 1);
});

test('[SHP-9] Ship together: one label for the group, the same tracking on every order', async ({
  page,
}) => {
  await openDesk(page);
  await queue(page)
    .getByRole('button', { name: /^Same buyer, 3 orders/ })
    .first()
    .click();
  await page.getByRole('menuitem', { name: 'Ship together…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ship together' });
  await expect(dialog.getByRole('button', { name: 'Create 1 label for 3 orders' })).toBeDisabled();
  await dialog.getByText('I checked it.').click();
  await dialog
    .getByRole('checkbox', { name: /^Include / })
    .first()
    .uncheck();
  await expect(dialog.getByRole('button', { name: 'Create 1 label for 2 orders' })).toBeEnabled();
  await dialog
    .getByRole('checkbox', { name: /^Include / })
    .first()
    .check();
  await expectNoSeriousA11yIssues(page);
  await dialog.getByRole('button', { name: 'Create 1 label for 3 orders' }).click();
  await expect(panel(page)).toContainText('1 label created for 3 orders');
  const tracking = await panel(page)
    .getByText(/^Tracking H00YDA/)
    .allTextContents();
  expect(tracking).toHaveLength(3);
  expect(new Set(tracking).size).toBe(1);
});

test('[SHP-9] an order taken out of the group needs a reason and ships on its own', async ({
  page,
}) => {
  await openDesk(page);
  await queue(page)
    .getByRole('button', { name: /^Same buyer, 3 orders/ })
    .first()
    .click();
  await page.getByRole('menuitem', { name: 'Ship together…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ship together' });
  await dialog.getByRole('button', { name: 'Remove from group' }).last().click();
  await expect(dialog.getByRole('button', { name: 'Remove', exact: true })).toBeDisabled();
  await dialog.getByPlaceholder(/Why it ships on its own/).fill('Goes by another carrier');
  await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(page.getByText(/removed from the group/).first()).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: /^Include / })).toHaveCount(2);
});

test('[TRK-3] the order shows each tracking push with its last error', async ({ page }) => {
  await page.goto('/orders/ord_0039');
  const list = page.getByRole('list', { name: 'Tracking sent to the channel' });
  await expect(list).toContainText('Failed');
  await expect(list).toContainText(/last error HTTP_502/);
  await list.getByRole('button', { name: 'Send again' }).click();
  await expect(page.getByText('Tracking queued to send again')).toBeVisible();
});

test('[SHP-6] packing slips are off by default; turned on, the button shows and downloads', async ({
  page,
}) => {
  await page.goto('/shipping/settings');
  await expect(page.getByRole('button', { name: 'Save settings' })).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  const toggle = page.getByRole('checkbox', { name: /Packing slips/ });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Shipping settings saved')).toBeVisible();
  await page.getByRole('link', { name: 'Desk' }).click();
  await queue(page)
    .getByRole('checkbox', { name: /^Select order / })
    .first()
    .check();
  await panel(page).getByRole('button', { name: 'Create label' }).click();
  await expect(panel(page)).toContainText('1 label created');
  const pdf = page.waitForEvent('download');
  await panel(page).getByRole('button', { name: 'Packing slips' }).click();
  expect((await pdf).suggestedFilename()).toBe('packing-slips.pdf');
});

test('[SHP-3] the rules are an ordered list an admin can reorder and save', async ({ page }) => {
  await page.goto('/shipping/rules');
  const list = page.getByRole('list', { name: 'Shipping rules, first match wins' });
  await expect(list.getByRole('listitem').first()).toContainText('Heavy parcels go DPD');
  await expectNoSeriousA11yIssues(page);
  await page.getByRole('button', { name: 'Move Heavy parcels go DPD down' }).click();
  await expect(list.getByRole('listitem').first()).toContainText('Scottish Highlands');
  await page.getByRole('button', { name: 'Save rules' }).click();
  await expect(page.getByText('Shipping rules saved')).toBeVisible();
});

test('[EVRI-2] [SHP-7] an admin connects Evri with the code and sets label costs', async ({
  page,
}) => {
  await page.goto('/connections');
  await page.getByRole('button', { name: 'Connect Evri' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Evri' });
  await expect(dialog).toContainText('It works once, within 72 hours.');
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Evri · Harbour');
  await dialog
    .getByRole('textbox', { name: 'Evri code' })
    .fill(`https://example.test/cb?code=${EVRI_CODE}`);
  await expectNoSeriousA11yIssues(page);
  await dialog.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByText('Evri · Harbour connected')).toBeVisible();

  const carriers = page.getByRole('region', { name: 'Carriers' });
  await carriers
    .locator('section')
    .filter({ hasText: 'Evri · Northfield' })
    .getByRole('button', { name: 'Label costs' })
    .click();
  const costs = page.getByRole('dialog', { name: /Label costs/ });
  await expect(costs.getByRole('textbox', { name: /Cost of Evri Standard/ })).toHaveValue('2.89');
  await costs.getByRole('textbox', { name: /Cost of Evri Signature/ }).fill('3.25');
  await expect(costs.getByRole('table')).toContainText('£3.90');
  await costs.getByRole('button', { name: 'Save costs' }).click();
  await expect(page.getByText('Label costs saved')).toBeVisible();
});

test('[ORD-1] [SHP-2] ticked orders on the list open the desk with them ticked', async ({
  page,
}) => {
  await page.goto('/orders?view=awaiting');
  const table = page.getByRole('table', { name: 'Orders' });
  await table
    .getByRole('checkbox', { name: /^Select order / })
    .nth(0)
    .check();
  await table
    .getByRole('checkbox', { name: /^Select order / })
    .nth(1)
    .check();
  await page.getByRole('button', { name: 'Create labels (2)' }).click();
  await expect(page).toHaveURL(/\/shipping\?orders=/);
  await expect(panel(page)).toContainText('2 orders selected');
});

for (const width of [375, 1440]) {
  test(
    '[SHP-3][ORD-9][NFR-8] paid speed, shortfall and manual service choice at ' + String(width),
    async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        const original = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const request = new Request(input, init);
          const r = await original(request);
          if (!r.ok || new URL(request.url).pathname !== '/api/shipping/desk') return r;
          const desk = (await r.json()) as { items: object[] };
          desk.items = desk.items.map((item, i) => ({
            ...item,
            delivery_service: { code: 'TEST', level: i === 0 ? 'next_day' : 'same_day' },
          }));
          return Response.json(desk);
        };
      });
      await openDesk(page);
      const boxes = queue(page).getByRole('checkbox', { name: /^Select order / });
      await boxes.nth(0).press('Space');
      const service = panel(page).getByRole('combobox', { name: 'Carrier and service' });
      await expect(service).toHaveValue(/\|next_day$/);
      await expect(panel(page)).toContainText(
        'Buyer paid for next day. Your rule suggests Evri Standard.',
      );
      await expectNoSeriousA11yIssues(page);
      await boxes.nth(1).press('Space');
      await expect(panel(page)).toContainText(
        'Buyer paid for same day. No available service is fast enough.',
      );
      await expect(panel(page)).toContainText(
        'Buyer paid for next day. Your rule suggests Evri Standard.',
      );
      await expectNoSeriousA11yIssues(page);
      await boxes.nth(1).press('Space');
      await service.press('Home');
      await expect(service).toHaveValue(/\|standard$/);
      await boxes.nth(1).press('Space');
      await boxes.nth(1).press('Space');
      await expect(service).toHaveValue(/\|standard$/);
      await expect(panel(page)).toContainText('Changed by you');
    },
  );
}
