import { getResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ChannelFee,
  FigureRows,
  ProfitAndLoss,
  VatPeriods,
  VatSettlement,
} from '../routes/finance/figures-api.ts';
import { setPersona } from '../app/persona.ts';
import { resetFinanceFigures } from './financeFiguresApi.ts';
import { handlers } from './handlers.ts';

// The screens are built on this mock, so it must keep the server's promise: a figure is the sum of
// its rows (FIN-2), for every line of every period.

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  const res = await getResponse(
    handlers,
    new Request(`http://localhost/api/finance${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }),
  );
  if (!res) throw new Error(`no mock handler for ${path}`);
  return res;
}
const get = async <T>(path: string): Promise<T> => {
  const res = await send('GET', path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
};

beforeEach(resetFinanceFigures);
afterEach(() => {
  setPersona('admin');
});

describe('the books behind the finance figures', () => {
  it('[FIN-2] [VQ-4] every VAT figure is the sum of its rows, per company and per account', async () => {
    for (const company of ['co_1', 'co_2', 'co_3']) {
      const { items } = await get<VatPeriods>(`/vat/companies/${company}/periods`);
      for (const p of items) {
        const days = `from=${p.from}&to=${p.to}`;
        const s = await get<VatSettlement>(`/vat/companies/${company}/settlement?${days}`);
        expect(s.settlement_pence).toBe(p.settlement_pence);
        expect(s.payable_pence - s.claimable_pence).toBe(s.settlement_pence);
        for (const part of [{ channel_account_id: null, figures: s.figures }, ...s.accounts])
          for (const f of part.figures) {
            const rows = await get<FigureRows>(
              `/vat/companies/${company}/rows?${days}&line=${f.line}${f.rate_bp === null ? '' : `&rate_bp=${String(f.rate_bp)}`}${part.channel_account_id ? `&channel_account_id=${part.channel_account_id}` : ''}&limit=100`,
            );
            expect(rows.total_pence, `${company} ${p.from} ${f.line}`).toBe(f.amount_pence);
          }
      }
    }
  });

  it('[VQ-1] [VQ-3] there is a running, an open, a filed and an unlocked period, and a repayment', async () => {
    const one = await get<VatPeriods>('/vat/companies/co_1/periods');
    expect(one.items.map((p) => p.state)).toEqual(['running', 'open', 'open', 'filed', 'filed']);
    const open = one.items[1];
    const s = await get<VatSettlement>(
      `/vat/companies/co_1/settlement?from=${open?.from ?? ''}&to=${open?.to ?? ''}`,
    );
    for (const [name, n] of Object.entries(s.checks)) expect(n, name).toBeGreaterThan(0);
    const lists = await Promise.all(
      ['co_2', 'co_3'].map((c) => get<VatPeriods>(`/vat/companies/${c}/periods`)),
    );
    expect(lists.some((l) => !l.cycle_confirmed)).toBe(true);
    expect(lists.some((l) => l.items.some((p) => p.settlement_pence < 0))).toBe(true);
  });

  it('[PL-1] [PL-3] a P&L adds up to its rows, and combined takes the transfers out', async () => {
    const { items } = await get<VatPeriods>('/vat/companies/co_1/periods');
    const days = `from=${items[2]?.from ?? ''}&to=${items[0]?.to ?? ''}`;
    for (const who of ['', '&company_id=co_1']) {
      const d = await get<ProfitAndLoss>(`/profit-and-loss?${days}${who}`);
      for (const f of [...d.income, ...d.cost_of_sales, ...d.overheads]) {
        if (f.amount_pence === null) {
          expect(f.line).toBe('ad_spend');
          continue;
        }
        const rows = await get<FigureRows>(
          `/profit-and-loss/rows?${days}${who}&line=${f.line}${f.channel_account_id ? `&channel_account_id=${f.channel_account_id}` : ''}${f.category ? `&category_id=${f.category.id}` : ''}`,
        );
        expect(rows.total_pence, f.line).toBe(f.amount_pence);
      }
      expect(d.totals.net_profit_pence).toBe(
        d.totals.income_pence - d.totals.cost_of_sales_pence - d.totals.overheads_pence,
      );
      expect(d.transfers_removed_pence > 0).toBe(who === '');
    }
  });

  it('[FEE-2] a decision changes past fees; a filed period stays shut until it is unlocked', async () => {
    const before = await get<{ items: ChannelFee[]; total: number }>('/fees?vat_source=undecided');
    const type = before.items[0]?.fee_type.id ?? '';
    const put = await send('PUT', `/fee-types/${type}`, {
      treatment: 'uk_vat',
      amount_includes_vat: true,
    });
    expect(put.status).toBe(200);
    const after = await get<{ items: ChannelFee[] }>(`/fees?fee_type_id=${type}`);
    expect(after.items.every((f) => f.vat_source === 'derived' && f.vat_pence !== 0)).toBe(true);

    const { items } = await get<VatPeriods>('/vat/companies/co_1/periods');
    const filed = items.find((p) => p.state === 'filed');
    const refused = await send('POST', '/transfers', {
      client_ref: crypto.randomUUID(),
      type: 'other',
      transfer_date: filed?.from,
      from_company_id: 'co_1',
      to_company_id: 'co_2',
      description: 'Too late',
      lines: [{ description: 'One', net_pence: 100, vat_treatment: 'zero' }],
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'period_filed' });
  });
});
