import { useQueryClient } from '@tanstack/react-query';
import { Plus, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { ApiProblem } from '../../auth/api.ts';
import { Button, IconButton } from '../../kit/Button.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { controlClass, Field, Input } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { useToast } from '../../kit/Toast.tsx';
import { cn } from '../../lib/cn.ts';
import { InlineError } from '../catalogue/parts.tsx';
import { adsApi, type AdsProfile, type AdsRule } from './api.ts';
import { CampaignPicker, useCampaignNames } from './campaign-picker.tsx';
import {
  ACTION_LABEL,
  ACTIONS,
  APPLIES_LABEL,
  emptyRule,
  ruleBody,
  ruleForm,
  type ActionKind,
  type ConditionForm,
  type RuleForm,
} from './rule-body.ts';
import { dayName, IS, METRIC, ruleLimits, ruleSentence, unitOf } from './rules.ts';

const options = <K extends string>(names: Record<K, string>, of?: readonly K[]) =>
  (of ?? (Object.keys(names) as K[])).map((value) => ({ value, label: names[value] }));

/** Makes or changes a rule (AD-3). The rule reads as one plain sentence while it is filled in. */
export function RuleDialog({
  rule,
  profiles,
  onClose,
}: {
  rule?: AdsRule | undefined;
  profiles: AdsProfile[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [profile, setProfile] = useState(rule?.profile_id ?? profiles[0]?.id ?? '');
  const [f, setForm] = useState<RuleForm>(() => (rule ? ruleForm(rule) : emptyRule()));
  const [tried, setTried] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const names = useCampaignNames(profile).data?.items ?? [];
  const { errors, body } = ruleBody(f);
  const shown = tried ? errors : {};
  const put = (patch: Partial<RuleForm>) => {
    setForm((old) => ({ ...old, ...patch }));
    setFailure(null);
  };
  const bids = f.action === 'bid_down' || f.action === 'bid_up';
  const budget = f.action === 'set_budget';
  const byDay = budget && f.schedule === 'budget_days';
  const readable = Object.keys(errors).every((k) => k === 'name');

  const save = async () => {
    setTried(true);
    if (Object.keys(errors).length > 0) return;
    setBusy(true);
    const r = await (
      rule
        ? adsApi.updateRule(rule.id, { ...body, expected_version: rule.version })
        : adsApi.createRule({ ...body, profile_id: profile })
    ).catch(() => undefined);
    setBusy(false);
    if (!r?.ok) {
      setFailure(
        (r?.body as ApiProblem | undefined)?.code === 'version_conflict'
          ? 'Somebody else changed this rule. Close it, look at the new version and change it again.'
          : r?.status === 403
            ? 'Only an admin can change rules.'
            : 'The rule could not be saved. Try again in a few minutes.',
      );
      return;
    }
    void qc.invalidateQueries({ queryKey: ['ads', 'rules'] });
    toast({
      title: 'Rule saved, and switched off',
      description: 'Do a dry run to see what it would change. Then you can switch it on.',
      tone: 'success',
    });
    onClose();
  };

  return (
    <Dialog
      open
      size="lg"
      title={rule ? 'Change the rule' : 'New rule'}
      description={
        rule?.on
          ? 'Saving switches the rule off until its new version had a dry run.'
          : 'A rule starts switched off. A dry run shows what it would change.'
      }
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save rule
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <div className="border-l-2 border-brand-600 pl-3" aria-live="polite">
          <p className="text-xs text-ink-muted">In plain words</p>
          <p className="num mt-0.5 text-sm">
            {readable
              ? ruleSentence(
                  body,
                  names.filter((c) => body.campaign_ids?.includes(c.id)).map((c) => c.name),
                )
              : 'Fill in the parts below to read the rule here.'}
          </p>
          {readable && ruleLimits(body) && (
            <p className="num mt-1 text-xs text-ink-muted">{ruleLimits(body)}</p>
          )}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" error={shown.name}>
            <Input
              value={f.name}
              maxLength={80}
              onChange={(name) => {
                put({ name });
              }}
            />
          </Field>
          {!rule && profiles.length > 1 && (
            <Field label="Ads profile">
              <Select
                label="Ads profile"
                options={profiles.map((p) => ({ value: p.id, label: p.name }))}
                value={profile}
                onChange={(v) => {
                  setProfile(v ?? '');
                  put({ campaignIds: null });
                }}
              />
            </Field>
          )}
        </div>

        <Part title="What it looks at">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Applies to">
              <Select
                label="Applies to"
                options={options(APPLIES_LABEL)}
                value={f.appliesTo}
                onChange={(v) => {
                  const appliesTo = (v ?? 'targets') as RuleForm['appliesTo'];
                  const may = ACTIONS[appliesTo];
                  put({
                    appliesTo,
                    action: may.includes(f.action) ? f.action : (may[0] ?? 'pause'),
                  });
                }}
              />
            </Field>
            <Field label="Campaigns">
              <Select
                label="Campaigns"
                options={[
                  { value: 'all', label: 'Every campaign, new ones too' },
                  { value: 'some', label: 'Only the ones I choose' },
                ]}
                value={f.campaignIds === null ? 'all' : 'some'}
                onChange={(v) => {
                  put({ campaignIds: v === 'some' ? (rule?.campaign_ids ?? []) : null });
                }}
              />
            </Field>
          </div>
          {f.campaignIds !== null && (
            <CampaignPicker
              profile={profile}
              picked={f.campaignIds}
              onChange={(campaignIds) => {
                put({ campaignIds });
              }}
            />
          )}
          {shown.campaignIds && <InlineError>{shown.campaignIds}</InlineError>}
        </Part>

        <Part title="What it does">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Action">
              <Select
                label="Action"
                options={options(ACTION_LABEL, ACTIONS[f.appliesTo])}
                value={f.action}
                onChange={(v) => {
                  put({ action: (v ?? 'pause') as ActionKind });
                }}
              />
            </Field>
            {bids && (
              <Field label="By percent" error={shown.percent}>
                <Input
                  inputMode="decimal"
                  value={f.percent}
                  onChange={(percent) => {
                    put({ percent });
                  }}
                />
              </Field>
            )}
            {budget && (
              <Field label="Daily budget in pounds" error={shown.budget}>
                <Input
                  inputMode="decimal"
                  value={f.budget}
                  onChange={(v) => {
                    put({ budget: v });
                  }}
                />
              </Field>
            )}
          </div>
          {budget && (
            <p className="text-xs text-ink-muted">
              Amazon can spend up to twice the daily budget on one day.
            </p>
          )}
        </Part>

        <Part title="When it runs">
          <div className="grid gap-4 sm:grid-cols-2">
            {budget && (
              <Field label="Schedule">
                <Select
                  label="Schedule"
                  options={[
                    { value: 'daily', label: 'Every day, when the figures say so' },
                    { value: 'budget_days', label: 'On certain days of the week' },
                  ]}
                  value={f.schedule}
                  onChange={(v) => {
                    put({ schedule: v === 'budget_days' ? 'budget_days' : 'daily' });
                  }}
                />
              </Field>
            )}
            {!byDay && (
              <Field label="Time, London" error={shown.time}>
                <Input
                  type="time"
                  value={f.time}
                  onChange={(time) => {
                    put({ time });
                  }}
                />
              </Field>
            )}
          </div>
          {byDay && (
            <fieldset>
              <legend className="mb-1.5 font-medium">Days with this budget</legend>
              <div className="flex flex-wrap gap-2">
                {[1, 2, 3, 4, 5, 6, 7].map((d) => {
                  const on = f.days.includes(d);
                  return (
                    <label
                      key={d}
                      className={cn(
                        'flex h-9 items-center gap-2 rounded-ctl border px-3',
                        on ? 'border-side font-medium' : 'border-border text-ink-muted',
                      )}
                    >
                      <input
                        type="checkbox"
                        className="size-4"
                        checked={on}
                        onChange={(e) => {
                          put({
                            days: e.target.checked ? [...f.days, d] : f.days.filter((x) => x !== d),
                          });
                        }}
                      />
                      {dayName(d)}
                    </label>
                  );
                })}
              </div>
              {shown.days && (
                <div className="mt-2">
                  <InlineError>{shown.days}</InlineError>
                </div>
              )}
            </fieldset>
          )}
        </Part>

        {!byDay && (
          <Part title="Only when all of this is true">
            <Conditions
              rows={f.conditions}
              onChange={(conditions) => {
                put({ conditions });
              }}
            />
            {shown.conditions && <InlineError>{shown.conditions}</InlineError>}
            <div className="w-44">
              <Field label="Over the last days" error={shown.lookback}>
                <Input
                  inputMode="numeric"
                  value={f.lookback}
                  onChange={(lookback) => {
                    put({ lookback });
                  }}
                />
              </Field>
            </div>
            <p className="text-xs text-ink-muted">
              A figure that cannot be worked out, such as ACOS without sales, never meets a
              condition.
            </p>
          </Part>
        )}

        {(bids || (budget && !byDay)) && (
          <Part title="Limits">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Most change in a run, percent" error={shown.maxChange}>
                <Input
                  inputMode="decimal"
                  value={f.maxChange}
                  onChange={(maxChange) => {
                    put({ maxChange });
                  }}
                />
              </Field>
              {bids && (
                <>
                  <Field label="Lowest bid in pounds" error={shown.minBid}>
                    <Input
                      inputMode="decimal"
                      value={f.minBid}
                      onChange={(minBid) => {
                        put({ minBid });
                      }}
                    />
                  </Field>
                  <Field label="Highest bid in pounds" error={shown.maxBid}>
                    <Input
                      inputMode="decimal"
                      value={f.maxBid}
                      onChange={(maxBid) => {
                        put({ maxBid });
                      }}
                    />
                  </Field>
                </>
              )}
            </div>
          </Part>
        )}
        {tried && Object.keys(errors).length > 0 && (
          <InlineError>Look at the marked parts above.</InlineError>
        )}
        {failure && <InlineError>{failure}</InlineError>}
      </div>
    </Dialog>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-t border-divider pt-4">
      <h3 className="text-13 font-semibold">{title}</h3>
      {children}
    </section>
  );
}

const UNIT = { money: '£', percent: '%', ratio: '', count: '' } as const;

function Conditions({
  rows,
  onChange,
}: {
  rows: ConditionForm[];
  onChange: (rows: ConditionForm[]) => void;
}) {
  const put = (at: number, patch: Partial<ConditionForm>) => {
    onChange(rows.map((r, i) => (i === at ? { ...r, ...patch } : r)));
  };
  return (
    <div className="flex flex-col gap-2">
      {rows.map((c, i) => {
        const n = String(i + 1);
        const unit = UNIT[unitOf(c.metric)];
        return (
          <div key={n} className="flex flex-wrap items-center gap-2">
            <div className="w-40">
              <Select
                label={`Figure of condition ${n}`}
                options={options(METRIC)}
                value={c.metric}
                onChange={(v) => {
                  put(i, { metric: (v ?? 'spend') as ConditionForm['metric'] });
                }}
              />
            </div>
            <div className="w-32">
              <Select
                label={`Comparison of condition ${n}`}
                options={options(IS)}
                value={c.is}
                onChange={(v) => {
                  put(i, { is: (v ?? 'above') as ConditionForm['is'] });
                }}
              />
            </div>
            <span className="flex items-center gap-1.5">
              {unit === '£' && <span aria-hidden>£</span>}
              <input
                aria-label={`Value of condition ${n}${unit === '%' ? ', percent' : unit === '£' ? ', pounds' : ''}`}
                inputMode="decimal"
                value={c.value}
                onChange={(e) => {
                  put(i, { value: e.target.value });
                }}
                className={cn(controlClass, 'num w-24')}
              />
              {unit === '%' && <span aria-hidden>%</span>}
            </span>
            <IconButton
              label={`Remove condition ${n}`}
              icon={<X />}
              onClick={() => {
                onChange(rows.filter((_, at) => at !== i));
              }}
            />
          </div>
        );
      })}
      {rows.length < 5 && (
        <Button
          size="sm"
          className="w-fit"
          icon={<Plus />}
          onClick={() => {
            onChange([...rows, { metric: 'spend', is: 'at_least', value: '' }]);
          }}
        >
          Add a condition
        </Button>
      )}
    </div>
  );
}
