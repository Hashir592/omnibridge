import { expect, test } from '@playwright/test';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
test('[NFR-8] a short wide table reserves its horizontal scrollbar after resizing and changing columns', async ({
  page,
}) => {
  await page.setViewportSize({ width: 820, height: 1100 });
  await page.clock.setFixedTime(new Date('2026-10-19T10:00:00Z'));
  await page.goto('/orders?channel=ca_3&placed=today');
  const t = page.getByRole('table', { name: 'Orders' });
  await expect(t.getByRole('row').nth(1)).toBeVisible();
  const check = async (wide: boolean) => {
    await expect
      .poll(() =>
        t.evaluate((el) => ({
          overflow: el.scrollWidth > el.clientWidth,
          bar: el instanceof HTMLElement && el.offsetHeight > el.clientHeight,
          vertical: el.scrollHeight - el.clientHeight,
        })),
      )
      .toEqual({ overflow: wide, bar: wide, vertical: 0 });
  };
  await check(true);
  await page.setViewportSize({ width: 1500, height: 1100 });
  await check(false);
  await page.setViewportSize({ width: 820, height: 1100 });
  await check(true);
  await page.getByRole('button', { name: 'Columns' }).click();
  const flags = page.getByRole('menuitemcheckbox', { name: 'Flags' });
  await expect(flags).toBeChecked();
  await flags.click();
  await check(false);
  await flags.click();
  await check(true);
});
