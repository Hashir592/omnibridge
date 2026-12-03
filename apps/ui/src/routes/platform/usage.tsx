import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { platformApi, type EbayRateLimit } from '../../auth/api.ts';
import { Card, SimpleTable, Stack, Td, Tr } from '../../components/Card.tsx';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { addDays, formatUkDate, todayLondon } from '../../lib/dates.ts';
import { formatDateTime, formatInt, formatTime } from '../../lib/format.ts';
import { CONSOLE, ConsoleFailure, Loading } from './parts.tsx';
import { capShare, daysUntil, LIVE_POLL_MS, SECRET_LABEL } from './rules.ts';
import { useWorkspaceNames } from './workspaces.tsx';

/**
 * RL-5: usage against limits right now. Each call writes its row as it is made, so polling every
 * 15 seconds is real time. eBay's app-wide budget shows where non-urgent work stops (80%) and
 * where everything stops (95%).
 */
export function LiveUsageSection() {
  const name = useWorkspaceNames();
  const live = useQuery({
    queryKey: [CONSOLE, 'api-usage-live'],
    queryFn: platformApi.liveUsage,
    refetchInterval: LIVE_POLL_MS,
  });

  return (
    <Card
      title="Today, live"
      aside={
        live.data && (
          <span className="text-xs text-ink-muted" aria-live="off">
            Updated {formatTime(new Date(live.dataUpdatedAt).toISOString())}, every 15 seconds
          </span>
        )
      }
    >
      {live.isError ? (
        <ConsoleFailure error={live.error} retry={() => void live.refetch()} />
      ) : live.isPending ? (
        <Loading />
      ) : (
        <>
          {live.data.ebay_budget.length > 0 && (
            <section aria-label="eBay daily budget" className="border-b border-divider px-5 py-3">
              <h3 className="mb-2 text-sm font-semibold">eBay daily budget (US Pacific day)</h3>
              <ul className="flex flex-col gap-3">
                {live.data.ebay_budget.map((b) => {
                  const share = capShare(b.calls, b.cap) ?? 0;
                  const tone =
                    b.calls >= b.hard_limit
                      ? 'danger'
                      : b.calls >= b.non_urgent_limit
                        ? 'warning'
                        : null;
                  return (
                    <li key={b.api} className="text-13">
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="font-mono text-xs">{b.api}</span>
                        <span className="num">
                          {formatInt(b.calls)} of {formatInt(b.cap)} ({String(share)}%)
                        </span>
                      </div>
                      <span
                        className="relative mt-1 block h-1.5 overflow-hidden rounded-full bg-[#e2e5ea]"
                        role="meter"
                        aria-valuenow={share}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${b.api}: ${String(share)}% of eBay's daily budget`}
                      >
                        <span
                          className={
                            tone === 'danger'
                              ? 'block h-full bg-danger'
                              : tone === 'warning'
                                ? 'block h-full bg-warning'
                                : 'block h-full bg-brand-600'
                          }
                          style={{ width: `${String(Math.min(share, 100))}%` }}
                        />
                      </span>
                      {tone && (
                        <span className="mt-1 block">
                          <StatusLabel tone={tone}>
                            {tone === 'danger'
                              ? 'Hard limit reached: every call waits until the day resets.'
                              : 'Above 80%: non-urgent work waits.'}
                          </StatusLabel>
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {live.data.ebay_rate_limits.length > 0 && (
            <EbayRateLimits rows={live.data.ebay_rate_limits} />
          )}
          {live.data.items.length === 0 ? (
            <EmptyState title="No API calls yet today" body="Rows appear as each call is made." />
          ) : (
            <SimpleTable
              label="Calls today"
              head={[
                { label: 'Workspace' },
                { label: 'Provider and API' },
                { label: 'Calls', align: 'right' },
                { label: 'Daily cap', align: 'right' },
                { label: 'Last call', align: 'right' },
              ]}
            >
              {live.data.items.map((u) => (
                <Tr key={`${u.channel_account_id}-${u.api}`}>
                  <Td>
                    <Stack
                      value={name(u.workspace_id)}
                      sub={`Account ${u.channel_account_id.slice(0, 8)}`}
                    />
                  </Td>
                  <Td>
                    <Stack
                      value={PROVIDER[u.provider] ?? u.provider}
                      sub={<span className="font-mono">{u.api}</span>}
                    />
                  </Td>
                  <Td align="right">{formatInt(u.calls)}</Td>
                  <Td align="right">
                    {u.cap === null ? (
                      <span className="text-ink-muted">None</span>
                    ) : (
                      formatInt(u.cap)
                    )}
                  </Td>
                  <Td align="right">{formatTime(u.updated_at)}</Td>
                </Tr>
              ))}
            </SimpleTable>
          )}
        </>
      )}
    </Card>
  );
}

/**
 * EBAY-8: what eBay itself reports, read hourly: the app's own limits (no account) and each
 * account's. Used at 80% or more is marked, as the governor then holds non-urgent work.
 */
function EbayRateLimits({ rows }: { rows: EbayRateLimit[] }) {
  const read = rows.reduce((a, r) => (r.read_at < a ? r.read_at : a), rows[0]?.read_at ?? '');
  return (
    <section aria-label="eBay's own rate limits" className="border-b border-divider">
      <div className="flex items-baseline justify-between gap-3 px-5 pt-3">
        <h3 className="text-sm font-semibold">eBay's own figures</h3>
        {read && (
          <span className="num text-xs text-ink-muted">
            Read hourly, last {formatDateTime(read)}
          </span>
        )}
      </div>
      <SimpleTable
        label="eBay rate limits"
        head={[
          { label: 'Limit for' },
          { label: 'API and resource' },
          { label: 'Used', align: 'right' },
          { label: 'Resets', align: 'right' },
        ]}
      >
        {rows.map((r) => {
          const used = r.limit - r.remaining;
          const share = capShare(used, r.limit) ?? 0;
          return (
            <Tr
              key={`${r.channel_account_id ?? 'app'}-${r.api_context}-${r.api_name}-${r.resource}`}
            >
              <Td>
                {r.channel_account_id === null
                  ? 'The app'
                  : `Account ${r.channel_account_id.slice(0, 8)}`}
              </Td>
              <Td>
                <Stack
                  value={`${r.api_context} / ${r.api_name}`}
                  sub={<span className="font-mono">{r.resource}</span>}
                />
              </Td>
              <Td align="right">
                <Stack
                  value={
                    <span className="num">
                      {formatInt(used)} of {formatInt(r.limit)} ({String(share)}%)
                    </span>
                  }
                  sub={
                    share >= 80 ? <StatusLabel tone="warning">Above 80%</StatusLabel> : undefined
                  }
                />
              </Td>
              <Td align="right">
                <span className="num">{formatDateTime(r.reset_at)}</span>
              </Td>
            </Tr>
          );
        })}
      </SimpleTable>
    </section>
  );
}

const RANGES = [
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
  { value: '92', label: 'Last 92 days' },
];

const PROVIDER: Record<string, string> = {
  amazon: 'Amazon',
  ads: 'Amazon Ads',
  amazon_ads: 'Amazon Ads',
  ebay: 'eBay',
};

/** PLAT-2: API calls per provider, API and account, per the provider's own day, against the cap. */
export function UsageSection() {
  const name = useWorkspaceNames();
  const [days, setDays] = useState('7');
  const to = todayLondon();
  const from = addDays(to, 1 - Number(days));
  const usage = useQuery({
    queryKey: [CONSOLE, 'api-usage', from, to],
    queryFn: () => platformApi.apiUsage(from, to),
  });

  return (
    <Card
      title="API usage history"
      aside={
        <>
          <span className="hidden text-xs text-ink-muted sm:inline">
            eBay days run on US Pacific time
          </span>
          <Select
            label="Period"
            className="w-40"
            options={RANGES}
            value={days}
            onChange={(v) => {
              if (v) setDays(v);
            }}
          />
        </>
      }
    >
      {usage.isError ? (
        <ConsoleFailure error={usage.error} retry={() => void usage.refetch()} />
      ) : usage.isPending ? (
        <Loading />
      ) : usage.data.length === 0 ? (
        <EmptyState
          title="No API calls in this period"
          body="Calls are counted once channel accounts are connected."
        />
      ) : (
        <SimpleTable
          label="API usage"
          head={[
            { label: 'Day' },
            { label: 'Workspace' },
            { label: 'Provider and API' },
            { label: 'Calls', align: 'right' },
            { label: 'Daily cap', align: 'right' },
            { label: 'Used', align: 'right' },
          ]}
        >
          {usage.data.map((u) => {
            const share = capShare(u.calls, u.cap);
            return (
              <Tr key={`${u.channel_account_id}-${u.api}-${u.day}`}>
                <Td className="num whitespace-nowrap">{formatUkDate(u.day)}</Td>
                <Td>
                  <Stack
                    value={name(u.workspace_id)}
                    sub={`Account ${u.channel_account_id.slice(0, 8)}`}
                  />
                </Td>
                <Td>
                  <Stack
                    value={PROVIDER[u.provider] ?? u.provider}
                    sub={<span className="font-mono">{u.api}</span>}
                  />
                </Td>
                <Td align="right">{formatInt(u.calls)}</Td>
                <Td align="right">
                  {u.cap === null ? <span className="text-ink-muted">None</span> : formatInt(u.cap)}
                </Td>
                <Td align="right">
                  {share === null ? (
                    <span className="text-ink-muted">–</span>
                  ) : share >= 80 ? (
                    <StatusLabel tone={share >= 100 ? 'danger' : 'warning'}>
                      {`${String(share)}%`}
                    </StatusLabel>
                  ) : (
                    `${String(share)}%`
                  )}
                </Td>
              </Tr>
            );
          })}
        </SimpleTable>
      )}
    </Card>
  );
}

const WITHIN = [
  { value: '30', label: 'Next 30 days' },
  { value: '90', label: 'Next 90 days' },
  { value: '365', label: 'Next 365 days' },
];

const KIND_LABEL: Record<string, string> = {
  'ebay.refresh_token': 'eBay refresh token',
  'ads.refresh_token': 'Amazon Ads refresh token',
  'amazon.refresh_token': 'Amazon refresh token',
};

/**
 * PLAT-2: what expires soon, never a value. A row with no workspace is an app secret of the
 * platform itself (PS-033), such as Amazon's LWA client secret, 180 days after it was set.
 */
export function CredentialsSection() {
  const name = useWorkspaceNames();
  const [within, setWithin] = useState('30');
  const list = useQuery({
    queryKey: [CONSOLE, 'credential-expiry', within],
    queryFn: () => platformApi.credentialExpiry(Number(within)),
  });

  return (
    <Card
      title="Credential calendar"
      aside={
        <Select
          label="Expiring within"
          className="w-40"
          options={WITHIN}
          value={within}
          onChange={(v) => {
            if (v) setWithin(v);
          }}
        />
      }
    >
      {list.isError ? (
        <ConsoleFailure error={list.error} retry={() => void list.refetch()} />
      ) : list.isPending ? (
        <Loading />
      ) : list.data.length === 0 ? (
        <EmptyState
          title="Nothing expires in this period"
          body="Choose a longer period to look further ahead."
        />
      ) : (
        <SimpleTable
          label="Credential calendar"
          head={[
            { label: 'Expires' },
            { label: 'Credential' },
            { label: 'Belongs to' },
            { label: 'Slot' },
          ]}
        >
          {list.data.map((c) => {
            const left = daysUntil(c.expires_at);
            return (
              <Tr key={`${c.kind}-${c.channel_account_id ?? 'app'}-${c.slot}`}>
                <Td className="whitespace-nowrap">
                  <Stack
                    value={
                      <StatusLabel tone={left < 0 ? 'danger' : left <= 14 ? 'warning' : 'neutral'}>
                        {formatDateTime(c.expires_at)}
                      </StatusLabel>
                    }
                    sub={
                      left < 0
                        ? 'Expired'
                        : left === 0
                          ? 'Today'
                          : `In ${String(left)} ${left === 1 ? 'day' : 'days'}`
                    }
                  />
                </Td>
                <Td>
                  <Stack
                    value={SECRET_LABEL[c.kind] ?? KIND_LABEL[c.kind] ?? c.kind}
                    sub={<span className="font-mono">{c.kind}</span>}
                  />
                </Td>
                <Td>
                  {c.workspace_id === null ? (
                    <Stack value="Platform" sub="App secret" />
                  ) : (
                    <Stack
                      value={name(c.workspace_id)}
                      sub={
                        c.channel_account_id
                          ? `Account ${c.channel_account_id.slice(0, 8)}`
                          : undefined
                      }
                    />
                  )}
                </Td>
                <Td>{c.slot === 'current' ? 'Current' : 'Next'}</Td>
              </Tr>
            );
          })}
        </SimpleTable>
      )}
    </Card>
  );
}
