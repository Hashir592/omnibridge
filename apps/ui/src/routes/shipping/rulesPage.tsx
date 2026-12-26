import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { useAppState } from '../../app/session.tsx';
import { shippingApi, type ShippingRule, type ShippingRuleDraft } from '../../auth/api.ts';
import { TabGate } from '../../components/TabGate.tsx';
import { NumberField, parseKg } from '../../components/NumberField.tsx';
import { Button } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field } from '../../kit/Field.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { cn } from '../../lib/cn.ts';
import { ShippingNav, useShippingBasics } from './parts.tsx';
import {
  choiceKey,
  conditionText,
  kg,
  parseChoice,
  parsePrefixes,
  serviceOptions,
} from './rules.ts';

/**
 * SHP-3: the shipping rules, an ordered list where the first enabled match wins. Anyone with the
 * Shipping tab reads them; only admins change them, and the whole list is saved at once.
 */
export function ShippingRulesPage() {
  return (
    <TabGate tab="shipping">
      <Rules />
    </TabGate>
  );
}

type Draft = ShippingRuleDraft & { key: string };

const input =
  'h-10 w-full rounded-ctl border border-border bg-card px-3 text-13 outline-none focus:border-brand-600';

function Rules() {
  const { session, persona, company } = useAppState();
  const toast = useToast();
  const qc = useQueryClient();
  const admin = !!session?.user.isAdmin;
  const { carriers } = useShippingBasics();
  const query = useQuery({
    queryKey: ['shipping', 'rules', persona],
    queryFn: shippingApi.rules,
    enabled: !!session,
  });
  const [draft, setDraft] = useState<Draft[] | null>(null);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const list: Draft[] = draft ?? (query.data ?? []).map((r) => ({ ...r, key: r.id }));
  const changed = draft !== null;
  const account = (id: string) =>
    session?.channelAccounts.find((a) => a.id === id)?.name ?? 'another company’s account';
  const companyName = (id: string) => company(id)?.tradingName ?? 'another company';
  const serviceName = (r: ShippingRuleDraft) => {
    const c = carriers.data?.find((x) => x.id === r.carrier_account_id);
    const s = c?.services.find((x) => x.code === r.service_code);
    return c && s ? `${s.name} · ${c.display_name}` : 'A carrier account you cannot see';
  };

  const move = (i: number, by: -1 | 1) => {
    const next = [...list];
    const [r] = next.splice(i, 1);
    if (r) next.splice(i + by, 0, r);
    setDraft(next);
  };
  const save = async () => {
    setBusy(true);
    const r = await shippingApi.saveRules(
      list.map((d) => ({
        ...(d.id === undefined ? {} : { id: d.id }),
        name: d.name,
        enabled: d.enabled,
        conditions: d.conditions,
        carrier_account_id: d.carrier_account_id,
        service_code: d.service_code,
      })),
    );
    setBusy(false);
    if (!r.ok) {
      toast({ title: 'The rules could not be saved. Try again.', tone: 'error' });
      return;
    }
    setDraft(null);
    void qc.invalidateQueries({ queryKey: ['shipping'] });
    toast({ title: 'Shipping rules saved', tone: 'success' });
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[1100px] px-4 pt-3 pb-12 lg:px-6">
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <h1 className="text-[22px] leading-7 font-semibold tracking-[-0.015em]">
              Shipping rules
            </h1>
            <p className="mt-0.5 text-13 text-ink-muted">
              The desk suggests the first enabled rule that matches an order. Packers can always
              choose another service.
            </p>
          </div>
          {admin && (
            <div className="ml-auto flex gap-2">
              {changed && (
                <Button
                  onClick={() => {
                    setDraft(null);
                  }}
                >
                  Undo changes
                </Button>
              )}
              <Button
                icon={<Plus />}
                onClick={() => {
                  setEditing({
                    key: `new-${String(Date.now())}`,
                    name: '',
                    enabled: true,
                    conditions: {},
                    carrier_account_id: '',
                    service_code: '',
                  });
                }}
              >
                Add rule
              </Button>
              <Button variant="primary" disabled={!changed || busy} onClick={() => void save()}>
                Save rules
              </Button>
            </div>
          )}
        </div>
        <div className="mt-2 mb-4">
          <ShippingNav />
        </div>
        {!admin && (
          <p className="mb-3 text-13 text-ink-muted">Only an admin can change the rules.</p>
        )}
        {query.isError ? (
          <p className="flex items-center gap-1.5 text-13 text-danger">
            <TriangleAlert className="size-4" aria-hidden /> The rules could not load. Try again.
          </p>
        ) : !query.data ? (
          <div aria-busy className="h-40" />
        ) : list.length === 0 ? (
          <p className="rounded-card border border-border bg-card px-5 py-8 text-13 text-ink-muted shadow-card">
            No rules yet. Without a rule, the desk suggests the first carrier service.
          </p>
        ) : (
          <ol
            aria-label="Shipping rules, first match wins"
            className="rounded-card border border-border bg-card shadow-card"
          >
            {list.map((r, i) => (
              <li
                key={r.key}
                className={cn(
                  'grid grid-cols-[24px_minmax(0,1fr)] sm:grid-cols-[32px_minmax(0,1fr)_auto] items-start gap-3 border-b border-divider px-5 py-3 last:border-0',
                  !r.enabled && 'text-ink-muted',
                )}
              >
                <span className="num pt-0.5 text-13 text-ink-muted">{i + 1}.</span>
                <span className="min-w-0 wrap-anywhere">
                  <span className="block text-13 font-medium">
                    {r.name}
                    {!r.enabled && <span className="font-normal text-ink-muted"> (off)</span>}
                  </span>
                  <span className="block text-xs text-ink-muted">
                    {conditionText(r.conditions, account, companyName)} → {serviceName(r)}
                  </span>
                </span>
                {admin && (
                  <span className="col-start-2 flex flex-wrap items-center gap-1 sm:col-start-auto">
                    <label className="mr-2 flex items-center gap-1.5 text-xs text-ink-muted">
                      <input
                        type="checkbox"
                        className="size-4"
                        checked={r.enabled}
                        aria-label={`Rule ${r.name} is on`}
                        onChange={() => {
                          setDraft(
                            list.map((x) => (x.key === r.key ? { ...x, enabled: !x.enabled } : x)),
                          );
                        }}
                      />
                      On
                    </label>
                    <IconButton
                      label={`Move ${r.name} up`}
                      disabled={i === 0}
                      onClick={() => {
                        move(i, -1);
                      }}
                    >
                      <ArrowUp className="size-4" aria-hidden />
                    </IconButton>
                    <IconButton
                      label={`Move ${r.name} down`}
                      disabled={i === list.length - 1}
                      onClick={() => {
                        move(i, 1);
                      }}
                    >
                      <ArrowDown className="size-4" aria-hidden />
                    </IconButton>
                    <IconButton
                      label={`Edit ${r.name}`}
                      onClick={() => {
                        setEditing(r);
                      }}
                    >
                      <Pencil className="size-4" aria-hidden />
                    </IconButton>
                    <IconButton
                      label={`Delete ${r.name}`}
                      onClick={() => {
                        setDraft(list.filter((x) => x.key !== r.key));
                      }}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </IconButton>
                  </span>
                )}
              </li>
            ))}
          </ol>
        )}
        {changed && (
          <p className="mt-3 text-13 text-ink-muted">
            Changes are not saved yet. Save rules to use them on the desk.
          </p>
        )}
      </div>
      {editing && (
        <RuleDialog
          rule={editing}
          onClose={() => {
            setEditing(null);
          }}
          onDone={(r) => {
            const exists = list.some((x) => x.key === r.key);
            setDraft(exists ? list.map((x) => (x.key === r.key ? r : x)) : [...list, r]);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

function IconButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="grid size-8 place-items-center rounded-ctl text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-30"
    >
      {children}
    </button>
  );
}

function RuleDialog({
  rule,
  onClose,
  onDone,
}: {
  rule: Draft;
  onClose: () => void;
  onDone: (r: Draft) => void;
}) {
  const { session } = useAppState();
  const { carriers } = useShippingBasics();
  const c = rule.conditions;
  const [name, setName] = useState(rule.name);
  const [provider, setProvider] = useState(c.provider ?? '');
  const [accountId, setAccountId] = useState(c.channel_account_id ?? '');
  const [companyId, setCompanyId] = useState(c.company_id ?? '');
  const [wMin, setWMin] = useState<number | null>(c.weight_min_g ?? null);
  const [wMax, setWMax] = useState<number | null>(c.weight_max_g ?? null);
  const [nMin, setNMin] = useState(c.item_count_min?.toString() ?? '');
  const [nMax, setNMax] = useState(c.item_count_max?.toString() ?? '');
  const [prefixes, setPrefixes] = useState(c.postcode_prefixes?.join(', ') ?? '');
  const [service, setService] = useState(
    rule.carrier_account_id
      ? choiceKey({ carrierId: rule.carrier_account_id, serviceCode: rule.service_code })
      : '',
  );
  const [error, setError] = useState<string | null>(null);
  const count = (t: string) => (t.trim() === '' ? undefined : Number(t));

  const done = () => {
    const parsed = parsePrefixes(prefixes);
    const lo = count(nMin);
    const hi = count(nMax);
    if (name.trim() === '') {
      setError('Give the rule a name.');
      return;
    }
    if (!service) {
      setError('Choose the carrier and service this rule picks.');
      return;
    }
    if (parsed === null) {
      setError('Postcode starts are 1 to 4 letters or numbers, separated by commas.');
      return;
    }
    if ([lo, hi].some((x) => x !== undefined && (!Number.isInteger(x) || x < 0))) {
      setError('Item counts are whole numbers.');
      return;
    }
    if (wMin !== null && wMax !== null && wMin > wMax) {
      setError('The lowest weight is above the highest.');
      return;
    }
    if (lo !== undefined && hi !== undefined && lo > hi) {
      setError('The lowest item count is above the highest.');
      return;
    }
    const ch = parseChoice(service);
    onDone({
      ...rule,
      name: name.trim(),
      carrier_account_id: ch.carrierId,
      service_code: ch.serviceCode,
      conditions: {
        ...(provider
          ? { provider: provider as NonNullable<ShippingRule['conditions']['provider']> }
          : {}),
        ...(accountId ? { channel_account_id: accountId } : {}),
        ...(companyId ? { company_id: companyId } : {}),
        ...(wMin !== null ? { weight_min_g: wMin } : {}),
        ...(wMax !== null ? { weight_max_g: wMax } : {}),
        ...(lo !== undefined ? { item_count_min: lo } : {}),
        ...(hi !== undefined ? { item_count_max: hi } : {}),
        ...(parsed.length ? { postcode_prefixes: parsed } : {}),
      },
    });
  };

  return (
    <Dialog
      open
      size="lg"
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={rule.name ? `Edit “${rule.name}”` : 'Add a shipping rule'}
      description="Leave a condition empty to match every order. The first enabled rule that matches wins."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={done}>
            Done
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-4">
        <div className="col-span-2">
          <Field label="Name" required>
            <input
              aria-label="Name"
              value={name}
              maxLength={100}
              onChange={(e) => {
                setName(e.target.value);
              }}
              className={input}
            />
          </Field>
        </div>
        <Field label="Channel">
          <select
            aria-label="Channel"
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value);
            }}
            className={input}
          >
            <option value="">Any channel</option>
            <option value="amazon">Amazon</option>
            <option value="ebay">eBay</option>
            {session?.modules.website_connector && <option value="website">Website</option>}
          </select>
        </Field>
        <Field label="Channel account">
          <select
            aria-label="Channel account"
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value);
            }}
            className={input}
          >
            <option value="">Any account</option>
            {(session?.channelAccounts ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Company">
          <select
            aria-label="Company"
            value={companyId}
            onChange={(e) => {
              setCompanyId(e.target.value);
            }}
            className={input}
          >
            <option value="">Any company</option>
            {(session?.companies ?? []).map((co) => (
              <option key={co.id} value={co.id}>
                {co.tradingName}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Postcode starts" hint="For example IV, KW, HS">
          <input
            aria-label="Postcode starts"
            value={prefixes}
            onChange={(e) => {
              setPrefixes(e.target.value);
            }}
            className={input}
          />
        </Field>
        <Field label="Weight from (kg)">
          <NumberField
            aria-label="Weight from (kg)"
            inputMode="decimal"
            value={wMin ?? 0}
            format={(g) => (wMin === null ? '' : kg(g))}
            parse={(t) => (t.trim() === '' ? 0 : parseKg(t))}
            onCommit={(g) => {
              setWMin(g === 0 ? null : g);
            }}
            className={input}
          />
        </Field>
        <Field label="Weight up to (kg)">
          <NumberField
            aria-label="Weight up to (kg)"
            inputMode="decimal"
            value={wMax ?? 0}
            format={(g) => (wMax === null ? '' : kg(g))}
            parse={(t) => (t.trim() === '' ? 0 : parseKg(t))}
            onCommit={(g) => {
              setWMax(g === 0 ? null : g);
            }}
            className={input}
          />
        </Field>
        <Field label="Items from">
          <input
            aria-label="Items from"
            inputMode="numeric"
            value={nMin}
            onChange={(e) => {
              setNMin(e.target.value);
            }}
            className={input}
          />
        </Field>
        <Field label="Items up to">
          <input
            aria-label="Items up to"
            inputMode="numeric"
            value={nMax}
            onChange={(e) => {
              setNMax(e.target.value);
            }}
            className={input}
          />
        </Field>
        <div className="col-span-2">
          <Field label="Then use" required>
            <select
              aria-label="Then use"
              value={service}
              onChange={(e) => {
                setService(e.target.value);
              }}
              className={input}
            >
              <option value="">Choose a carrier service</option>
              {serviceOptions(carriers.data ?? []).map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                  {o.note ? ` (${o.note})` : ''}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {error && (
          <p role="alert" className="col-span-2 flex items-start gap-1.5 text-13 text-danger">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
