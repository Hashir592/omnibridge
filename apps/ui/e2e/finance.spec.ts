import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

// T-0322 on the MSW mock of the M16 finance routes (T-1601). No screenshot tests (ADR-046): axe
// and the flows. Each page load starts from the same seeded mock.

async function expectNoSeriousA11yIssues(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

const PDF = {
  name: 'invoice.pdf',
  mimeType: 'application/pdf',
  buffer: Buffer.from('%PDF-1.4 synthetic test file'),
};

/** Types a supplier or category and leaves the field, which closes its list of names. */
async function typeName(form: Locator, label: RegExp, name: string): Promise<void> {
  const box = form.getByRole('combobox', { name: label });
  await box.fill(name);
  await box.press('Tab');
}

async function pick(page: Page, label: string, option: string): Promise<void> {
  await page.getByRole('dialog').getByLabel(label).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

test('[EXP-1] an expense with a VAT-exclusive amount shows net, VAT and gross, with its file', async ({
  page,
}) => {
  await page.goto('/finance/expenses');
  await expect(page.getByRole('table', { name: 'Expenses' })).toBeVisible();
  await expectNoSeriousA11yIssues(page);

  await page.getByRole('button', { name: 'Add expense' }).click();
  const form = page.getByRole('dialog', { name: 'Add expense' });
  // The purchasing company is already chosen.
  await expect(form.getByText('Northfield Trading')).toBeVisible();
  await form.getByRole('button', { name: 'Save expense' }).click();
  await expect(form.getByText('Enter the supplier')).toBeVisible();
  await expectNoSeriousA11yIssues(page);

  await typeName(form, /^Supplier/, 'Fresh Pallets');
  await typeName(form, /^Category/, 'Pallets');
  await form.getByText('VAT exclusive').click();
  await form.getByLabel(/^Net amount/).fill('100');
  await expect(form.getByLabel('Amounts')).toHaveText('Net£100.00VAT£20.00Gross£120.00');
  await form.getByLabel('VAT amount (£)').fill('20.01');
  await expect(form.getByLabel('Amounts')).toHaveText('Net£100.00VAT£20.01Gross£120.01');
  await form.getByLabel('Choose files').setInputFiles(PDF);
  await form.getByRole('button', { name: 'Save expense' }).click();
  await expect(page.getByText('Expense saved')).toBeVisible();

  await page.getByRole('link', { name: 'Fresh Pallets' }).click();
  await expect(page.getByRole('heading', { name: 'Fresh Pallets' })).toBeVisible();
  await expect(page.getByText('£120.01')).toBeVisible();
  await expect(page.getByText('Typed from the invoice')).toBeVisible();
  // EXP-6: no download until the scan has passed, then there is one.
  await expect(page.getByText('Checking for viruses')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download invoice.pdf' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Download invoice.pdf' })).toBeVisible({
    timeout: 10_000,
  });
  await expectNoSeriousA11yIssues(page);
});

test('[EXP-2] a supplier found after leaving the field does not open over the next one', async ({
  page,
}) => {
  await page.goto('/finance/expenses');
  await page.getByRole('button', { name: 'Add expense' }).click();
  const form = page.getByRole('dialog', { name: 'Add expense' });
  const found = (q: string) =>
    page.waitForResponse(
      (r) => r.url().includes(`/finance/suppliers?`) && r.url().includes(`q=${q}`),
    );
  const none = found('Zzz');
  await typeName(form, /^Supplier/, 'Zzz');
  await none;
  const late = found('Bri');
  await typeName(form, /^Supplier/, 'Bri');
  await late;
  await form.getByRole('combobox', { name: /^Category/ }).press('End');
  await expect(page.getByRole('option', { name: 'Brightwell Ltd' })).toHaveCount(0);
  // Coming back to it offers the name after all.
  await form.getByRole('combobox', { name: /^Supplier/ }).click();
  await expect(page.getByRole('option', { name: 'Brightwell Ltd' })).toBeVisible();
});

test('[EXP-1] the list keeps its search box and page in step with what it shows', async ({
  page,
}) => {
  await page.goto('/finance/expenses?page=2');
  const table = page.getByRole('table', { name: 'Expenses' });
  await expect(table).toBeVisible();
  await page.getByRole('button', { name: /Combined/ }).click();
  await page.getByRole('menuitemradio', { name: /Kestrel Home/ }).click();
  await page.keyboard.press('Escape');
  await expect(table.getByRole('link').first()).toBeVisible();
  await expect(page).not.toHaveURL(/page=2/);

  const search = page.getByLabel('Search by supplier or invoice number');
  await search.fill('Ledgerly');
  await expect(page).toHaveURL(/q=Ledgerly/);
  await page
    .getByRole('navigation', { name: 'Finance' })
    .getByRole('link', { name: 'Expenses' })
    .click();
  await expect(search).toHaveValue('');
  await expect(page).not.toHaveURL(/q=/);
});

test('[EXP-4] another company needs a typed reason, on a new expense and on a move', async ({
  page,
}) => {
  await page.goto('/finance/expenses');
  await page.getByRole('button', { name: 'Add expense' }).click();
  const form = page.getByRole('dialog', { name: 'Add expense' });
  await pick(page, 'Company (required)', 'Harbour Goods');
  await typeName(form, /^Supplier/, 'Fresh Pallets');
  await typeName(form, /^Category/, 'Rent');
  await form.getByLabel(/^Total with VAT/).fill('60');
  await form.getByRole('button', { name: 'Save expense' }).click();

  const ask = page.getByRole('dialog', { name: 'Book this to Harbour Goods?' });
  await expect(ask.getByRole('button', { name: 'Save expense' })).toBeDisabled();
  await ask.getByLabel('Reason').fill('too short');
  await expect(ask.getByRole('button', { name: 'Save expense' })).toBeDisabled();
  await ask.getByLabel('Reason').fill('Pallets for this company only');
  await expectNoSeriousA11yIssues(page);
  await ask.getByRole('button', { name: 'Save expense' }).click();
  await expect(page.getByText('Expense saved')).toBeVisible();

  await page.getByRole('link', { name: 'Fresh Pallets' }).click();
  await expect(page.getByText('Pallets for this company only')).toBeVisible();
  await page.getByRole('button', { name: 'Move' }).click();
  const move = page.getByRole('dialog', { name: 'Move to another company' });
  await pick(page, 'Move to (required)', 'Northfield Trading');
  await move.getByLabel('Reason').fill('Booked to the wrong company');
  await move.getByRole('button', { name: 'Move expense' }).click();
  await expect(page.getByText('Expense moved')).toBeVisible();
  const history = page.getByRole('list', { name: 'History' });
  await expect(history).toContainText('Harbour Goods to Northfield Trading');
  await expect(history).toContainText('Booked to the wrong company');
});

test('[IMP-3] an import saves only when every row kept is right', async ({ page }) => {
  await page.goto('/finance/expenses/import');
  await expectNoSeriousA11yIssues(page);
  const header =
    'company,supplier,invoice_number,invoice_date,category,amount,amount_includes_vat,vat_rate,vat_amount,status';
  await page
    .getByLabel('Or paste a table')
    .fill(
      [
        header,
        'Northfield Trading,Paste One,P-1,2026-12-01,Rent,120.00,Y,20,20.00,Unpaid',
        'Nobody Ltd,Paste Two,P-2,2026-12-01,Rent,120.00,Y,20,25.00,Unpaid',
      ].join('\n'),
    );
  await page.getByRole('button', { name: 'Preview' }).click();
  const table = page.getByRole('table', { name: 'Import preview' });
  await expect(table.getByText('2 errors')).toBeVisible();
  await expect(table.getByText('Not one of your companies')).toBeVisible();
  await expect(table.getByText('VAT does not add up')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Save/ })).toBeDisabled();
  await expectNoSeriousA11yIssues(page);

  await page.getByRole('button', { name: 'Remove line 3' }).click();
  await expect(table.getByText('Removed')).toBeVisible();
  await page.getByRole('button', { name: 'Save 1 expense' }).click();
  await expect(page.getByText('1 expense saved')).toBeVisible();
  await page.getByLabel('Search by supplier or invoice number').fill('Paste');
  await expect(page.getByRole('link', { name: 'Paste One' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Paste Two' })).toHaveCount(0);
});

test('[EXP-4] an import for another company asks for a reason, kept with the expense', async ({
  page,
}) => {
  await page.goto('/finance/expenses/import');
  await page
    .getByLabel('Or paste a table')
    .fill(
      [
        'company,supplier,invoice_number,invoice_date,category,amount,amount_includes_vat,vat_rate,status',
        'Harbour Goods,Paste Three,P-3,2026-12-01,Rent,120.00,Y,20,Unpaid',
      ].join('\n'),
    );
  await page.getByRole('button', { name: 'Preview' }).click();
  await page.getByRole('button', { name: 'Save 1 expense' }).click();
  const ask = page.getByRole('dialog', { name: 'Book to another company?' });
  await ask.getByLabel('Reason').fill('Rent of the second unit');
  await expectNoSeriousA11yIssues(page);
  await ask.getByRole('button', { name: 'Save expenses' }).click();
  await expect(page.getByText('1 expense saved')).toBeVisible();
  await page.getByRole('link', { name: 'Paste Three' }).click();
  await expect(page.getByText('Rent of the second unit')).toBeVisible();
});

test('[IMP-4] the prompt copies whole and the customer-details rule stands beside it', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/finance/expenses/import');
  await expect(page.getByText(/Never paste customer details/)).toBeVisible();
  await page.getByRole('button', { name: 'Copy prompt' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain('company,supplier,supplier_vat_number,invoice_number');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download template' }).click();
  expect((await download).suggestedFilename()).toBe('expense-import-template.csv');
});

test('[REC-1] [REC-3] a recurring expense is added, paused, resumed and ended', async ({
  page,
}) => {
  await page.goto('/finance/recurring');
  await expect(page.getByRole('table', { name: 'Recurring expenses' })).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  await page.getByRole('button', { name: 'Add recurring expense' }).click();
  const form = page.getByRole('dialog', { name: 'Add recurring expense' });
  await typeName(form, /^Supplier/, 'Yard Rental');
  await typeName(form, /^Category/, 'Rent');
  await form.getByLabel(/^Total with VAT/).fill('600');
  await form.getByLabel(/Mark as paid automatically/).check();
  await expectNoSeriousA11yIssues(page);
  await form.getByRole('button', { name: 'Add recurring expense' }).click();
  await expect(page.getByText('Recurring expense added')).toBeVisible();

  await page.getByRole('button', { name: 'Pause Yard Rental' }).click();
  await page.getByRole('button', { name: 'Resume Yard Rental' }).click();
  await page.getByRole('button', { name: 'Edit Yard Rental' }).click();
  await expect(page.getByRole('dialog', { name: 'Edit recurring expense' })).toContainText(
    'future entries only',
  );
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'End Yard Rental' }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'End recurring expense' })
    .click();
  await expect(page.getByRole('button', { name: 'Edit Yard Rental' })).toHaveCount(0);
});

test('[EXP-3] bank details show only when an admin asks', async ({ page }) => {
  const asked: string[] = [];
  await page.goto('/finance/suppliers');
  await expect(page.getByRole('table', { name: 'Suppliers' })).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  page.on('request', (r) => {
    if (r.url().includes('bank-details')) asked.push(r.url());
  });
  await page.getByRole('button', { name: 'Bank details of Brightwell Ltd' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Choose Show to read them');
  expect(asked).toEqual([]);
  await dialog.getByRole('button', { name: 'Show' }).click();
  await expect(dialog.getByText('00-00-10')).toBeVisible();
  await expectNoSeriousA11yIssues(page);
});

test('[PAY-1] [PAY-3] the employee form has only the allowed fields', async ({ page }) => {
  await page.goto('/finance/employees');
  await expect(page.getByRole('table', { name: 'Employees' })).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  await page.getByRole('button', { name: 'Add employee' }).click();
  const form = page.getByRole('dialog', { name: 'Add employee' });
  await expect(form.getByRole('textbox')).toHaveCount(5);
  for (const label of [/^Name/, /^Reference/, /^Role/, /^Start date/, /^End date/])
    await expect(form.getByLabel(label)).toHaveCount(1);
  await form.getByLabel(/^Name/).fill('Eli Fictional');
  await form.getByLabel(/^Reference/).fill('E-010');
  await form.getByLabel(/^Role/).fill('Packer');
  await expectNoSeriousA11yIssues(page);
  await form.getByRole('button', { name: 'Save employee' }).click();
  await expect(page.getByText('Employee saved')).toBeVisible();
  await expect(page.getByText('Eli Fictional')).toBeVisible();
});

test('[PAY-2] a payroll record is added once per employee and month, and counts in the totals', async ({
  page,
}) => {
  await page.goto('/finance/payroll');
  await expect(page.getByRole('table', { name: 'Payroll' })).toBeVisible();
  await expectNoSeriousA11yIssues(page);
  const add = async () => {
    await page.getByRole('button', { name: 'Add payroll record' }).click();
    const d = page.getByRole('dialog', { name: 'Add payroll record' });
    await d.getByRole('combobox', { name: /^Employee/ }).fill('Asha');
    await page.getByRole('option', { name: /Asha Example/ }).click();
    await d.getByLabel(/^Total cost/).fill('2500');
    await d.getByLabel(/^Net paid/).fill('2000');
    await d.getByRole('button', { name: 'Save record' }).click();
    return d;
  };
  await add();
  await expect(page.getByText('Payroll record saved')).toBeVisible();
  const again = await add();
  await expect(again.getByRole('alert')).toContainText('already has a record for that month');
  await expectNoSeriousA11yIssues(page);
  await again.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByLabel('Totals of every match')).toContainText('Total cost');
});

test('[EXP-1] an old link to the expenses section still lands on the expenses', async ({
  page,
}) => {
  await page.goto('/finance?section=expenses');
  await expect(page).toHaveURL(/\/finance\/expenses$/);
  await expect(page.getByRole('table', { name: 'Expenses' })).toBeVisible();
});
