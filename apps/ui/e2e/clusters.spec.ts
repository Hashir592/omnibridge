import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

// T-0332: the clusters of Sales & Profit, on the mock server.
for (const size of [
  { width: 1440, height: 900 },
  { width: 375, height: 812 },
]) {
  test(`[PRF-3][NFR-8] clusters at ${String(size.width)} px: change one, no sideways scroll, axe clean`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await page.goto('/sales-profit?by=cluster');
    const clusters = page.getByRole('region', { name: 'Clusters' });
    await expect(clusters.getByRole('listitem').first()).toBeVisible();
    const clean = async () => {
      const wide = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(wide).toBeLessThanOrEqual(0);
      const { violations } = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      expect(violations.map((v) => `${v.id}: ${v.nodes[0]?.html ?? ''}`)).toEqual([]);
    };
    await clean();
    await clusters
      .getByRole('button', { name: /^Change / })
      .first()
      .click();
    const form = page.getByRole('dialog', { name: 'Change this cluster' });
    await form.getByLabel(/^Name/).fill('Both marketplaces');
    await clean();
    await form.getByRole('button', { name: 'Save change' }).click();
    await expect(form).toBeHidden();
    await expect(clusters.getByText('Both marketplaces')).toBeVisible();
    // The breakdown above follows.
    await expect(
      page.getByRole('table', { name: 'Profit breakdown' }).getByText('Both marketplaces'),
    ).toBeVisible();
  });
}

test('[PRF-3] a newly connected account can join a cluster with zero sales', async ({ page }) => {
  await page.goto('/sales-profit?by=cluster');
  await page.getByRole('button', { name: 'New cluster' }).click();
  const form = page.getByRole('dialog', { name: 'New cluster' });
  await form.getByLabel(/^Name/).fill('New shop');
  await form.getByRole('checkbox', { name: /Amazon UK · Kestrel/ }).check();
  await form.getByRole('button', { name: 'Save cluster' }).click();
  const row = page
    .getByRole('table', { name: 'Profit breakdown' })
    .getByRole('row')
    .filter({ hasText: 'New shop' });
  await expect(row.getByRole('cell').nth(1)).toHaveText('£0.00');
  await expect(
    page
      .getByRole('region', { name: 'Clusters' })
      .getByRole('listitem')
      .filter({ hasText: 'New shop' }),
  ).toContainText('Amazon UK · Kestrel');
});
