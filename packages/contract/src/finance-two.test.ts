import { describe, expect, it } from 'vitest';
import {
  ChannelFeeSchema,
  createTransfer,
  exportFinanceReport,
  fileVatPeriod,
  FINANCE_RANGE_MAX_DAYS,
  financeFigureRoutes,
  financeSourceRoutes,
  getProfitAndLoss,
  getVatSettlement,
  listProfitAndLossRows,
  listVatRows,
  PayoutRowSchema,
  PayoutSchema,
  PNL_LEFT_OUT_LINES,
  PnlFigureSchema,
  PnlLineSchema,
  setChannelInvoiceVat,
  setFeeType,
  TransferSchema,
  unlockVatPeriod,
  updateTransfer,
  VAT_CLAIMABLE_LINES,
  VAT_PAYABLE_LINES,
  VatLineSchema,
  VatSettlementSchema,
} from './index.ts';
import { routeMetadataProblems, type AnyRoute } from './route.ts';

const routes: readonly AnyRoute[] = [...financeSourceRoutes, ...financeFigureRoutes];
const [ONE, TWO] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
const REASON = 'The amount was typed wrong';

describe('the Finance II contract (M17: T-1701, T-1702)', () => {
  it('[FIN-2][PERM-3] every route is on the Finance tab and company-scoped', () => {
    for (const route of routes) {
      expect(routeMetadataProblems(route), route.id).toEqual([]);
      expect([route.tab, route.auth, route.companyScoped], route.id).toEqual([
        'finance',
        'session',
        true,
      ]);
    }
  });

  it('[ICT-4][VQ-1][VQ-3][FEE-2] what only an admin may do; the rest of the tab reads and records transfers', () => {
    const writes = routes.filter((r) => r.method !== 'GET');
    expect(writes.filter((r) => !r.adminOnly).map((r) => r.id)).toEqual(['createTransfer']);
    expect(routes.filter((r) => r.method === 'GET' && r.adminOnly)).toEqual([]);
  });

  it('[EBAY-11] no route or figure ranks, shares out or compares channels', () => {
    for (const route of routes) {
      expect(`${route.id} ${route.path}`, route.id).not.toMatch(/rank|share|compar|versus|top/i);
    }
    expect(Object.keys(PnlFigureSchema.shape).join()).not.toMatch(/share|percent|rank|_bp/);
  });

  it('[FIN-4][EBAY-11] a fee, a payout and its rows have no place for a buyer, a memo or a bank account', () => {
    const keys = [ChannelFeeSchema, PayoutSchema, PayoutRowSchema].flatMap((s) =>
      Object.keys(s.shape),
    );
    expect(keys.filter((k) => /buyer|user|name|memo|note|bank|iban|digits/.test(k))).toEqual([]);
  });

  it('[FEE-2] a fee type that carries VAT must say whether the amount includes it; no other may', () => {
    const ok = (body: object) => setFeeType.body.safeParse(body).success;
    expect(ok({ treatment: 'uk_vat', amount_includes_vat: false })).toBe(true);
    expect(ok({ treatment: 'uk_vat' })).toBe(false);
    expect(ok({ treatment: 'no_vat' })).toBe(true);
    expect(ok({ treatment: 'no_vat', amount_includes_vat: true })).toBe(false);
    // Back to undecided is no decision.
    expect(ok({ treatment: null })).toBe(false);
    const invoice = (pence: unknown) =>
      setChannelInvoiceVat.body.safeParse({ invoice_vat_pence: pence }).success;
    // Negative: the channel gave back more than it charged that month.
    expect([invoice(12_345), invoice(null), invoice(-1420), invoice(1.5)]).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it('[ICT-1][ICT-4] a transfer has two different companies and a line; an edit has a reason and never moves it', () => {
    const line = { description: 'Packing', net_pence: 1000, vat_treatment: 'standard' };
    const body = {
      client_ref: ONE,
      from_company_id: ONE,
      to_company_id: TWO,
      type: 'fulfilment_service',
      transfer_date: '2026-12-01',
      description: 'December',
      lines: [line],
    };
    const made = (more: object) => createTransfer.body.safeParse({ ...body, ...more }).success;
    expect(made({})).toBe(true);
    expect(made({ to_company_id: ONE })).toBe(false);
    expect(made({ lines: [] })).toBe(false);
    // Without a reference of its own, a repeat could not be told from a second transfer.
    expect(made({ client_ref: undefined })).toBe(false);
    // The lines together stay within what one amount may be.
    const big = { ...line, net_pence: 600_000_000 };
    expect([made({ lines: [big] }), made({ lines: [big, big] })]).toEqual([true, false]);
    // The VAT is never the caller's to say.
    expect(made({ lines: [{ ...line, vat_pence: 1 }] })).toBe(false);
    const edit = (more: object) =>
      updateTransfer.body.safeParse({ expected_version: 1, reason: REASON, ...more }).success;
    expect(edit({ lines: [line] })).toBe(true);
    expect(edit({ reason: 'too short' })).toBe(false);
    expect(edit({ lines: [big, big] })).toBe(false);
    // Its VAT comes on top, so the largest transfer still fits its own answer.
    const { net_pence, gross_pence } = TransferSchema.shape;
    expect(net_pence.safeParse(1_000_000_000).success).toBe(true);
    expect(gross_pence.safeParse(1_200_000_000).success).toBe(true);
    expect(edit({ to_company_id: ONE })).toBe(false);
  });

  it('[VQ-2] every line of the settlement is on one side only', () => {
    const sides = [...VAT_PAYABLE_LINES, ...VAT_CLAIMABLE_LINES];
    expect(new Set(sides).size).toBe(sides.length);
    expect(VatLineSchema.options).toEqual(expect.arrayContaining(sides));
  });

  it('[VQ-3] filing names the figures the admin saw, not only their difference; unlocking needs a reason', () => {
    const quarter = { from: '2026-10-01', to: '2026-12-31' };
    const file = (more: object) => fileVatPeriod.body.safeParse({ ...quarter, ...more }).success;
    const key = 'a'.repeat(64);
    expect([file({ figures_key: key }), file({}), file({ settlement_pence: 0 })]).toEqual([
      true,
      false,
      false,
    ]);
    expect(VatSettlementSchema.shape.figures_key.safeParse(key).success).toBe(true);
    const unlock = (reason: string) =>
      unlockVatPeriod.body.safeParse({ ...quarter, reason }).success;
    expect([unlock(REASON), unlock('  oops    ')]).toEqual([true, false]);
  });

  it('[PL-2] what the P&L leaves out has rows, and is never a line that adds up', () => {
    const line = (l: string) =>
      listProfitAndLossRows.query.safeParse({ from: '2026-10-01', to: '2026-10-31', line: l })
        .success;
    for (const l of PNL_LEFT_OUT_LINES) {
      expect([l, line(l), PnlLineSchema.safeParse(l).success]).toEqual([l, true, false]);
    }
    expect([line('cogs'), line('nothing')]).toEqual([true, false]);
  });

  it('[VQ-4][PL-1][XP-1] a range runs forward, over at most two years', () => {
    for (const { query } of [getVatSettlement, getProfitAndLoss, exportFinanceReport]) {
      const ok = (from: string, to: string) => query.safeParse({ from, to }).success;
      expect(ok('2026-10-01', '2026-10-01')).toBe(true);
      expect(ok('2026-10-02', '2026-10-01')).toBe(false);
      expect(ok('2025-01-01', '2027-01-01')).toBe(true);
      expect(ok('2025-01-01', '2027-01-02')).toBe(false);
    }
    expect(FINANCE_RANGE_MAX_DAYS).toBe(731);
    const rows = listVatRows.query.safeParse({
      from: '2026-10-01',
      to: '2026-12-31',
      line: 'sales_vat',
      rate_bp: '2000',
    });
    expect(rows.data).toMatchObject({ rate_bp: 2000, page: 1, limit: 50 });
  });
});
