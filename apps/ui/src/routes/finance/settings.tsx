/** Finance settings (PL-2, ICT-5, XP-2, FIN-5): for the whole workspace, changed by admins. */
import { useState } from 'react';
import { Card, SimpleTable, Td, Tr } from '../../components/Card.tsx';
import { LoadingRows } from '../../components/LoadingRows.tsx';
import { Button } from '../../kit/Button.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { Switch } from '../../kit/Switch.tsx';
import { formatUkDate, todayLondon } from '../../lib/dates.ts';
import {
  figuresApi,
  type ChannelVat,
  type CostBasis,
  type FinanceSettings,
  type FinanceSettingsUpdate,
} from './figures-api.ts';
import {
  AccountCell,
  LoadFailed,
  RadioList,
  useAccounts,
  useAdmin,
  useFinance,
  useSaved,
} from './figures-parts.tsx';
import { VAT_ACCOUNTING } from './figures-rules.ts';
import { CompanyCell, FinancePageShell, InlineError, useSubmit } from './parts.tsx';

const BASIS: Record<CostBasis, { label: string; text: string }> = {
  cogs: {
    label: 'When an item is sold',
    text: 'The cost price of what was sold. Stock purchases stay out of the P&L.',
  },
  purchases: {
    label: 'When stock is bought',
    text: 'Stock purchases and stock recharges. Cost prices are not used.',
  },
};

export function FinanceSettingsPage() {
  const q = useFinance(['settings'], figuresApi.settings);
  return (
    <FinancePageShell>
      {q.isError ? (
        <Card>
          <LoadFailed what="The finance settings" retry={() => void q.refetch()} />
        </Card>
      ) : q.data ? (
        <Loaded settings={q.data} />
      ) : (
        <Card>
          <LoadingRows rows={5} />
        </Card>
      )}
    </FinancePageShell>
  );
}

function Loaded({ settings: d }: { settings: FinanceSettings }) {
  const admin = useAdmin();
  const saved = useSaved();
  const { account } = useAccounts();
  const s = useSubmit<FinanceSettings>();
  const [basis, setBasis] = useState<CostBasis | null>(null);
  const [editing, setEditing] = useState<ChannelVat | null>(null);
  const put = (body: FinanceSettingsUpdate) =>
    s.submit(
      () => figuresApi.updateSettings(body),
      'The setting could not be saved. Try again.',
      () => {
        setBasis(null);
        saved('Finance settings saved');
      },
    );
  const switches = [
    {
      key: 'stock_recharge_suggestions',
      label: 'Suggest stock recharges',
      text: 'Once a month OmniBridge drafts a transfer for stock one company bought and another sold. Nothing counts until an admin confirms it.',
      on: d.stock_recharge_suggestions,
    },
    {
      key: 'xero_journals',
      label: 'Xero journals',
      text: 'Adds manual journals and account codes to Reports.',
      on: d.xero_journals,
    },
  ] as const;
  const rows = [...d.channel_vat].sort((a, b) =>
    (account(a.channel_account_id)?.name ?? '').localeCompare(
      account(b.channel_account_id)?.name ?? '',
    ),
  );
  return (
    <>
      {!admin && <p className="text-13 text-ink-muted">Only an admin can change these.</p>}
      {s.refusal && <InlineError>{s.refusal}</InlineError>}
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card title="Profit and loss">
          <div className="flex flex-col gap-4 px-5 py-4">
            <RadioList
              legend="When does a product’s cost count?"
              value={basis ?? d.cost_basis}
              onChange={setBasis}
              disabled={!admin}
              options={(['cogs', 'purchases'] as const).map((value) => ({
                value,
                ...BASIS[value],
              }))}
            />
            {basis !== null && basis !== d.cost_basis && (
              <div className="flex flex-col gap-3 border-t border-divider pt-3 text-13">
                <p>This changes every P&L at once, also for past months.</p>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="primary"
                    busy={s.busy}
                    onClick={() => void put({ cost_basis: basis })}
                  >
                    Change it
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => {
                      setBasis(null);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Card>
        <Card title="Helpers">
          <ul className="px-5 py-1">
            {switches.map((x) => (
              <li
                key={x.key}
                className="flex items-start justify-between gap-6 border-b border-divider py-3 text-13 last:border-0"
              >
                <span>
                  <span className="font-medium">{x.label}</span>
                  <span className="mt-0.5 block text-xs text-ink-muted">{x.text}</span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="text-ink-muted">{x.on ? 'On' : 'Off'}</span>
                  <Switch
                    label={x.label}
                    checked={x.on}
                    disabled={!admin || s.busy}
                    onChange={(on) => void put({ [x.key]: on })}
                  />
                </span>
              </li>
            ))}
          </ul>
        </Card>
      </div>
      <Card title="Who accounts for the VAT on sales">
        {rows.length === 0 ? (
          <p className="px-5 py-4 text-13 text-ink-muted">
            Your channel accounts appear here once one is connected.
          </p>
        ) : (
          <SimpleTable
            label="VAT on sales by account"
            head={[
              { label: 'Channel account' },
              { label: 'Company' },
              { label: 'Now' },
              { label: 'Later' },
              ...(admin ? [{ label: 'Action' }] : []),
            ]}
          >
            {rows.map((c) => (
              <Tr key={c.channel_account_id}>
                <Td>
                  <AccountCell id={c.channel_account_id} />
                </Td>
                <Td>
                  <CompanyCell id={c.company_id} />
                </Td>
                <Td>
                  {VAT_ACCOUNTING[c.accounting]}
                  {c.since && (
                    <span className="num block text-xs text-ink-muted">
                      since {formatUkDate(c.since)}
                    </span>
                  )}
                </Td>
                <Td>
                  {c.next ? (
                    <>
                      {VAT_ACCOUNTING[c.next.accounting]}
                      <span className="num block text-xs text-ink-muted">
                        from {formatUkDate(c.next.from)}
                      </span>
                    </>
                  ) : (
                    <span className="text-ink-muted">No change set</span>
                  )}
                </Td>
                {admin && (
                  <Td>
                    <Button
                      size="sm"
                      aria-label={`Change ${account(c.channel_account_id)?.name ?? 'this account'}`}
                      onClick={() => {
                        setEditing(c);
                      }}
                    >
                      Change
                    </Button>
                  </Td>
                )}
              </Tr>
            ))}
          </SimpleTable>
        )}
        <p className="border-t border-divider px-5 py-3 text-xs text-ink-muted">
          Sales the marketplace accounts for count as income, but owe no VAT here.
        </p>
      </Card>
      {editing && (
        <ChannelVatDialog
          row={editing}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

function ChannelVatDialog({ row, onClose }: { row: ChannelVat; onClose: () => void }) {
  const { account } = useAccounts();
  const saved = useSaved();
  const s = useSubmit<ChannelVat>();
  const [accounting, setAccounting] = useState(row.accounting);
  const [from, setFrom] = useState<string | null>(todayLondon());
  const save = () => {
    if (!from) {
      s.setErrors({ from: 'Enter the first day' });
      return;
    }
    void s.submit(
      () => figuresApi.setChannelVat(row.channel_account_id, accounting, from),
      'The change could not be saved. Try again.',
      () => {
        saved('VAT setting saved');
        onClose();
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !s.busy) onClose();
      }}
      title={account(row.channel_account_id)?.name ?? 'Channel account'}
      description="Who accounts for the VAT on its sales, from a day on."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={s.busy} onClick={save}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <RadioList
          legend="VAT on sales"
          value={accounting}
          onChange={setAccounting}
          options={[
            {
              value: 'seller_accounts_for_vat',
              label: VAT_ACCOUNTING.seller_accounts_for_vat,
              text: 'It is owed in the VAT settlement',
            },
            {
              value: 'marketplace_accounts_for_vat',
              label: VAT_ACCOUNTING.marketplace_accounts_for_vat,
              text: 'The sales are shown for information only',
            },
          ]}
        />
        <Field
          label="From"
          required
          error={s.errors.from}
          hint="A day in a filed VAT period cannot be chosen."
        >
          <DatePicker value={from} onChange={setFrom} className="w-44" />
        </Field>
        {s.refusal && <InlineError>{s.refusal}</InlineError>}
      </div>
    </Dialog>
  );
}
