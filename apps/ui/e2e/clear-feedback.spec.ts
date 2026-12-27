import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

for (const channel of ['Amazon', 'eBay']) {
  for (const width of [375, 1440]) {
    test(`[DEL-4] [NFR-8] clear one ${channel} comment by keyboard at ${String(width)}px, keep the rating`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/customer-service/' + channel.toLowerCase() + '-feedback?rating=negative');
      const table = page.getByRole('table', { name: channel + ' feedback', exact: true });
      const panel = page.getByRole('dialog', { name: channel + ' feedback' });
      await table
        .getByRole('button', { name: /Two of the six jars/ })
        .first()
        .press('Enter');
      const clear = panel.getByRole('button', { name: 'Clear text' });
      await clear.press('Enter');
      const ask = page.getByRole('alertdialog');
      await expect(ask).toContainText('rating stays');
      await expect(ask).toContainText('cannot be undone');
      await expect(ask).toContainText('for good');
      const scan = async () => {
        const { violations } = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();
        expect(
          violations
            .filter((v) => v.impact === 'critical' || v.impact === 'serious')
            .map((v) => v.id),
        ).toEqual([]);
      };
      await scan();
      await ask.getByRole('button', { name: 'Cancel' }).press('Enter');
      await expect(panel).toContainText('Two of the six jars');
      await clear.press('Enter');
      await ask.getByRole('button', { name: 'Clear text' }).press('Enter');
      await expect(panel).toContainText('Comment removed');
      await expect(panel).not.toContainText('Two of the six jars');
      await expect(clear).toHaveCount(0);
      await expect(panel.getByRole('textbox')).toHaveCount(0);
      await scan();
      await page.keyboard.press('Escape');
      const removed = table.getByRole('row').filter({ hasText: 'Comment removed' }).first();
      await expect(removed).toContainText('Negative');
      await expect(removed.getByRole('button', { name: 'Reply' })).toHaveCount(0);
    });
  }
}
