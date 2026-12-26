/**
 * T-1902 (AD-2, SAFE-2, ADR-116 14): edits at Amazon Ads through the outbound path. Both operations
 * read what Amazon has before they write, note a send before it goes, and after a lost answer look
 * before anything is sent again. Short transactions only, none across a provider call (invariant 3).
 */
import {
  adsKeywordKey,
  londonDate,
  type AdsEditProblem,
  type TenantContext,
} from '@omnibridge/core';
import {
  adsEditLevel,
  type AdsChangeRepository,
  type AdsChangeResult,
  type AdsDraftPart,
  type AdsDraftRepository,
  type AdsOpenChange,
  type AdsOpenDraft,
  type AdsOpenWrite,
  type AdsPartKind,
  type AdsSeen,
} from '@omnibridge/db';
import {
  ADS_REPORT_REFUSALS,
  ADS_WRITE_MAX,
  type AdsNewKeyword,
  type AdsWriteResult,
  type AmazonAdsAdapter,
  type AmazonAdsWriter,
} from '@omnibridge/provider-ads';
import {
  isUnreadable,
  ProviderPending,
  ProviderRejected,
  ProviderUnavailable,
  type AccessToken,
  type OutboundOperation,
  type OutboundSend,
  type Page,
} from '@omnibridge/provider-kit';
import { z } from 'zod';

/** The names calls are counted under (RL-5). */
const API = {
  token: 'ads.token',
  campaigns: 'ads.campaigns',
  adGroups: 'ads.ad_groups',
  ads: 'ads.product_ads',
  targets: 'ads.targets',
  edit: 'ads.edit',
} as const;

export interface AdsEditDeps {
  adapter: () => Promise<AmazonAdsAdapter>;
  changes: Pick<AdsChangeRepository, 'open' | 'markSent' | 'settle'>;
  drafts: Pick<AdsDraftRepository, 'open' | 'markSent' | 'made' | 'finish' | 'stop'>;
  /** A short transaction of the write's workspace. */
  inWorkspace: <T>(workspaceId: string, fn: (ctx: TenantContext) => Promise<T>) => Promise<T>;
  /** The two switches as they are now (invariant 20). */
  gate: (
    ctx: TenantContext,
    channelAccountId: string,
  ) => Promise<{ maintenance: boolean; paused: boolean; closed: boolean }>;
  now?: () => Date;
}

/** Amazon has not said what became of something: the write comes back later and looks. */
const notSure = () => new ProviderUnavailable('amazon_ads');

const PROBLEM: Readonly<Record<'exists' | 'gone' | 'out_of_range' | 'refused', AdsEditProblem>> = {
  exists: 'already_there',
  gone: 'not_found',
  out_of_range: 'out_of_range',
  refused: 'refused_by_amazon',
};

/** Every page of a list. */
async function readAll<T>(
  write: Pick<OutboundSend, 'call'>,
  api: string,
  page: (at: string | undefined) => Promise<Page<T>>,
): Promise<T[]> {
  const items: T[] = [];
  let at: string | undefined;
  do {
    const next = at;
    const got = await write.call(api, () => page(next));
    items.push(...got.items);
    at = got.next ?? undefined;
  } while (at !== undefined);
  return items;
}

/**
 * One write that notes itself first. Only a lost or unreadable answer leaves the note, as Amazon may
 * have done it then; any other failure says that it did not.
 */
async function sendNoted<R>(
  write: Pick<OutboundSend, 'call'>,
  note: (sent: boolean) => Promise<void>,
  send: () => Promise<R>,
): Promise<R> {
  return write.call(API.edit, async () => {
    await note(true);
    try {
      return await send();
    } catch (err) {
      if (!(err instanceof ProviderUnavailable || isUnreadable(err))) await note(false);
      throw err;
    }
  });
}

const keywordKey = (match: string | null, text: string) => `${match ?? ''} ${adsKeywordKey(text)}`;
const noAccess = (err: unknown) =>
  err instanceof ProviderRejected && err.code === ADS_REPORT_REFUSALS.noAccess;

// ---- Edits -----------------------------------------------------------------------------------------

interface Run {
  adapter: AmazonAdsWriter;
  token: AccessToken;
  write: OutboundSend;
  open: AdsOpenWrite;
  settle: (results: AdsChangeResult[], seen?: AdsSeen) => Promise<void>;
  /** Goes back to the queue when one of them was withdrawn since it was read. */
  markSent: (changes: readonly AdsOpenChange[], sent: boolean) => Promise<void>;
  /** Just before a write: goes on only while both switches are off. */
  mayGoOn: () => Promise<void>;
}

const problemOf = (change: AdsOpenChange, problem: AdsEditProblem): AdsChangeResult => ({
  id: change.id,
  done: false,
  problem,
});

/** What Amazon answered for each change; `again` are the ones it did not do or said nothing of. */
function answersOf(
  sent: readonly AdsOpenChange[],
  answers: readonly (AdsWriteResult | undefined)[],
) {
  const results: AdsChangeResult[] = [];
  const notDone: AdsOpenChange[] = [];
  let unsure = 0;
  sent.forEach((change, i) => {
    const answer = answers[i] ?? { result: 'unknown' as const };
    if (answer.result === 'done') {
      results.push({ id: change.id, done: true, amazonId: answer.id });
    } else if (answer.result === 'retry') notDone.push(change);
    else if (answer.result === 'unknown') unsure += 1;
    else results.push(problemOf(change, PROBLEM[answer.result]));
  });
  return { results, notDone, complete: notDone.length + unsure === 0 };
}

interface Current {
  state: 'enabled' | 'paused' | 'archived';
  pence: number | null;
  /** Of a campaign's budget. */
  period: 'daily' | 'lifetime' | null;
}

/** The rows of the changes as Amazon has them now, by Amazon's ID. */
async function readCurrent({ adapter, token, write, open }: Run): Promise<Map<string, Current>> {
  const { amazonProfileId: profile, adProduct } = open;
  const ids = [...new Set(open.changes.map((c) => c.amazonId))];
  switch (levelOf(open)) {
    case 'campaign': {
      const found = await readAll(write, API.campaigns, (at) =>
        adapter.findCampaigns(token, profile, adProduct, { ids }, at),
      );
      return new Map(
        found.map((c) => [
          c.id,
          { state: c.state, pence: c.budget?.pence ?? null, period: c.budget?.period ?? null },
        ]),
      );
    }
    case 'ad_group': {
      const found = await readAll(write, API.adGroups, (at) =>
        adapter.findAdGroups(token, profile, { ids }, at),
      );
      return new Map(
        found.map((g) => [g.id, { state: g.state, pence: g.defaultBidPence, period: null }]),
      );
    }
    default: {
      const found = await readAll(write, API.targets, (at) =>
        adapter.findTargets(token, profile, { ids }, at),
      );
      return new Map(found.map((t) => [t.id, { state: t.state, pence: t.bidPence, period: null }]));
    }
  }
}

const levelOf = (open: AdsOpenWrite) => {
  const [first] = open.changes;
  if (first === undefined) throw new Error('An open Ads write has a change');
  return adsEditLevel(first.kind);
};

/** The value a change sets, as the row has it. */
const valueOf = (change: AdsOpenChange, row: Current): string | number | null =>
  change.new.word === null ? row.pence : row.state;
const wanted = (value: AdsOpenChange['new']): string | number | null => value.word ?? value.pence;

/** Values: read, compared with what the person saw, and only then written. */
async function changeValues(run: Run): Promise<void> {
  const { adapter, token, write, open } = run;
  const now = await readCurrent(run);
  const results: AdsChangeResult[] = [];
  const toSend: AdsOpenChange[] = [];
  for (const change of open.changes) {
    const row = now.get(change.amazonId);
    if (row === undefined || row.state === 'archived') results.push(problemOf(change, 'not_found'));
    else if (valueOf(change, row) === wanted(change.new)) {
      results.push({ id: change.id, done: true });
    } else if (valueOf(change, row) !== wanted(change.old)) {
      results.push(problemOf(change, 'changed_at_amazon'));
    } else if (change.sent && change.over) {
      // It is not there, and its rule no longer wants it. Amazon may still be doing the first one.
      results.push(problemOf(change, 'not_confirmed'));
    } else toSend.push(change);
  }
  const seen = (rows: ReadonlyMap<string, Current>, ours: (rowId: string) => boolean): AdsSeen => ({
    level: levelOf(open) === 'addition' ? 'target' : (levelOf(open) as AdsSeen['level']),
    rows: [...new Map(open.changes.map((c) => [c.rowId, c.amazonId]))].flatMap(([id, amazonId]) => {
      const row = rows.get(amazonId);
      return row === undefined ? [] : [{ id, state: row.state, pence: row.pence, ours: ours(id) }];
    }),
  });
  // An edit that was sent before may be what Amazon has now.
  const sentBefore = new Set(open.changes.flatMap((c) => (c.sent ? [c.rowId] : [])));
  await run.settle(
    results,
    seen(now, (id) => sentBefore.has(id)),
  );
  if (toSend.length === 0) return;

  // A row's state and its money go as one item.
  const items = [...Map.groupBy(toSend, (c) => c.amazonId)].map(([id, changes]) => ({
    id,
    changes,
    state: changes.find((c) => c.new.word !== null)?.new.word as 'enabled' | 'paused' | undefined,
    pence: changes.find((c) => c.new.pence !== null)?.new.pence ?? undefined,
  }));
  const { amazonProfileId: profile, adProduct } = open;
  await run.mayGoOn();
  const answers = await sendNoted(
    write,
    (sent) => run.markSent(toSend, sent),
    () => {
      switch (levelOf(open)) {
        case 'campaign':
          return adapter.updateCampaigns(
            token,
            profile,
            adProduct,
            items.map(({ id, state, pence }) => ({
              id,
              ...(state === undefined ? {} : { state }),
              ...(pence === undefined
                ? {}
                : { budget: { period: now.get(id)?.period ?? 'daily', pence } }),
            })),
          );
        case 'ad_group':
          return adapter.updateAdGroupBids(
            token,
            profile,
            items.map(({ id, pence }) => ({ id, defaultBidPence: pence ?? 0 })),
          );
        default:
          return adapter.updateTargets(
            token,
            profile,
            items.map(({ id, state, pence }) => ({
              id,
              ...(state === undefined ? {} : { state }),
              ...(pence === undefined ? {} : { bidPence: pence }),
            })),
          );
      }
    },
  );
  const flat = items.flatMap((item, i) => item.changes.map((c) => [c, answers[i]] as const));
  const said = answersOf(
    flat.map(([c]) => c),
    flat.map(([, a]) => a),
  );
  const changed = new Map(now);
  items.forEach((item, i) => {
    const row = now.get(item.id);
    if (row === undefined || answers[i]?.result !== 'done') return;
    changed.set(item.id, {
      ...row,
      state: item.state ?? row.state,
      pence: item.pence ?? row.pence,
    });
  });
  await run.settle(
    said.results.map((r) => (r.done ? { id: r.id, done: true } : r)),
    seen(changed, () => true),
  );
  await run.markSent(said.notDone, false);
  if (!said.complete) throw notSure();
}

/** Keywords and negatives: looked for where they go, and only the missing ones are sent. */
async function add(run: Run): Promise<void> {
  const { adapter, token, write, open } = run;
  const negative = open.changes[0]?.kind === 'negative_add';
  const there = new Map<string, string>();
  for (const level of ['ad_group', 'campaign'] as const) {
    const parentIds = [
      ...new Set(
        open.changes.filter((c) => c.atCampaign === (level === 'campaign')).map((c) => c.amazonId),
      ),
    ];
    if (parentIds.length === 0) continue;
    const found = await readAll(write, API.targets, (at) =>
      adapter.findTargets(token, open.amazonProfileId, { level, parentIds, negative }, at),
    );
    for (const t of found) {
      const parent = level === 'campaign' ? t.campaignId : t.adGroupId;
      if (t.state === 'archived' || t.matchType === null || parent === null) continue;
      there.set(`${parent} ${keywordKey(t.matchType, t.text)}`, t.id);
    }
  }
  const idOf = (c: AdsOpenChange) =>
    there.get(`${c.amazonId} ${keywordKey(c.new.word, c.text ?? '')}`);
  const results: AdsChangeResult[] = [];
  const toSend: AdsOpenChange[] = [];
  let lost = 0;
  for (const change of open.changes) {
    const amazonId = idOf(change);
    if (amazonId !== undefined) {
      // Sent before: this is ours. Not sent: somebody else made it.
      results.push(
        change.sent ? { id: change.id, done: true, amazonId } : problemOf(change, 'already_there'),
      );
    } else if (change.sent) lost += 1;
    else toSend.push(change);
  }
  await run.settle(results);
  if (toSend.length > 0) {
    await run.mayGoOn();
    const answers = await sendNoted(
      write,
      (sent) => run.markSent(toSend, sent),
      () => adapter.createKeywords(token, open.amazonProfileId, toSend.map(keywordOf)),
    );
    const said = answersOf(toSend, answers);
    await run.settle(said.results);
    await run.markSent(said.notDone, false);
    if (!said.complete) throw notSure();
  }
  // Amazon can take a while to show what it made; it is never sent a second time.
  if (lost > 0) throw notSure();
}

function keywordOf(c: AdsOpenChange): AdsNewKeyword {
  const text = c.text ?? '';
  const matchType = c.new.word;
  if (c.kind === 'negative_add') {
    if (matchType !== 'exact' && matchType !== 'phrase') throw new Error('Not a negative match');
    const level = c.atCampaign ? 'campaign' : 'ad_group';
    return { negative: true, level, parentId: c.amazonId, matchType, text };
  }
  if (matchType !== 'exact' && matchType !== 'phrase' && matchType !== 'broad') {
    throw new Error('Not a match type');
  }
  return { negative: false, adGroupId: c.amazonId, matchType, bidPence: c.new.pence, text };
}

// ---- A new campaign --------------------------------------------------------------------------------

/** A part was refused: the draft stops there, paused at Amazon. */
class PartRefused extends Error {
  readonly problem: AdsEditProblem;

  constructor(problem: AdsEditProblem) {
    super(problem);
    this.problem = problem;
  }
}

interface Making {
  adapter: AmazonAdsWriter;
  token: AccessToken;
  write: OutboundSend;
  draft: AdsOpenDraft;
  /** The London day. */
  today: string;
  /** Amazon's IDs, once these two are made. */
  campaignId: string;
  adGroupId: string;
}

const PARTS: readonly AdsPartKind[] = ['campaign', 'ad_group', 'product', 'keyword', 'negative'];
/** What a part is found by, among those of its kind in the new campaign. */
const partKey = (p: Pick<AdsDraftPart, 'text' | 'matchType'>) =>
  p.matchType === null ? p.text : keywordKey(p.matchType, p.text);

/** The parts of one kind that Amazon has, by key. */
async function findParts(m: Making, kind: AdsPartKind): Promise<Map<string, string>> {
  const { adapter, token, write, draft } = m;
  const profile = draft.amazonProfileId;
  const live = <T extends { id: string; state: string }>(
    items: readonly T[],
    key: (item: T) => string | null,
  ) =>
    new Map(
      items.flatMap((i) => {
        const k = i.state === 'archived' ? null : key(i);
        return k === null ? [] : [[k, i.id] as const];
      }),
    );
  switch (kind) {
    case 'campaign':
      return live(
        await readAll(write, API.campaigns, (at) =>
          adapter.findCampaigns(token, profile, 'sponsored_products', { name: draft.name }, at),
        ),
        (c) => c.name,
      );
    case 'ad_group':
      return live(
        await readAll(write, API.adGroups, (at) =>
          adapter.findAdGroups(token, profile, { campaignId: m.campaignId }, at),
        ),
        (g) => g.name,
      );
    case 'product':
      return live(
        await readAll(write, API.ads, (at) =>
          adapter.findProductAds(token, profile, m.adGroupId, at),
        ),
        (a) => a.sku,
      );
    default: {
      const parents = { level: 'ad_group', parentIds: [m.adGroupId] } as const;
      return live(
        await readAll(write, API.targets, (at) =>
          adapter.findTargets(token, profile, { ...parents, negative: kind === 'negative' }, at),
        ),
        (t) => (t.matchType === null ? null : partKey(t)),
      );
    }
  }
}

async function makeParts(
  m: Making,
  kind: AdsPartKind,
  parts: readonly AdsDraftPart[],
): Promise<readonly AdsWriteResult[]> {
  const { adapter, token, draft } = m;
  const profile = draft.amazonProfileId;
  switch (kind) {
    case 'campaign':
      return [
        await adapter.createCampaign(token, profile, {
          name: draft.name,
          targeting: draft.targeting,
          dailyBudgetPence: draft.dailyBudgetPence,
          // It may have waited past its day: Amazon takes no start in the past.
          startDate: draft.startDate < m.today ? m.today : draft.startDate,
          bidStrategy: draft.bidStrategy,
        }),
      ];
    case 'ad_group':
      return [
        await adapter.createAdGroup(token, profile, {
          campaignId: m.campaignId,
          name: parts[0]?.text ?? '',
          defaultBidPence: draft.defaultBidPence,
        }),
      ];
    case 'product':
      return adapter.createProductAds(
        token,
        profile,
        m.adGroupId,
        parts.map((p) => p.text),
      );
    default:
      return adapter.createKeywords(
        token,
        profile,
        parts.map((p): AdsNewKeyword =>
          kind === 'keyword'
            ? {
                negative: false,
                adGroupId: m.adGroupId,
                matchType: p.matchType ?? 'exact',
                bidPence: p.bidPence,
                text: p.text,
              }
            : {
                negative: true,
                level: 'ad_group',
                parentId: m.adGroupId,
                matchType: p.matchType === 'phrase' ? 'phrase' : 'exact',
                text: p.text,
              },
        ),
      );
  }
}

/** Every part of one kind is at Amazon when this returns. */
async function completeKind(
  m: Making,
  kind: AdsPartKind,
  look: boolean,
  store: {
    made: (parts: { kind: AdsPartKind; position: number; amazonId: string }[]) => Promise<void>;
    markSent: (parts: readonly AdsDraftPart[], sent: boolean) => Promise<void>;
    mayGoOn: () => Promise<void>;
  },
): Promise<void> {
  let open = m.draft.parts.filter((p) => p.kind === kind && p.amazonId === null);
  if (open.length === 0) return;
  const idOf = (part: AdsDraftPart, amazonId: string) => {
    part.amazonId = amazonId;
    return { kind, position: part.position, amazonId };
  };
  if (look || open.some((p) => p.sent)) {
    const found = await findParts(m, kind);
    await store.made(
      open.flatMap((p) => {
        const amazonId = found.get(partKey(p));
        return amazonId === undefined ? [] : [idOf(p, amazonId)];
      }),
    );
    open = open.filter((p) => p.amazonId === null);
    // Sent and not there yet. It is not sent again before a person says so (Resume).
    if (open.some((p) => p.sent)) throw notSure();
  }
  const size = kind === 'campaign' || kind === 'ad_group' ? 1 : ADS_WRITE_MAX.sponsored_products;
  for (let i = 0; i < open.length; i += size) {
    const part = open.slice(i, i + size);
    await store.mayGoOn();
    const answers = await sendNoted(
      m.write,
      (sent) => store.markSent(part, sent),
      () => makeParts(m, kind, part),
    );
    await store.made(
      part.flatMap((p, n) => {
        const answer = answers[n];
        return answer?.result === 'done' ? [idOf(p, answer.id)] : [];
      }),
    );
    const of = (result: AdsWriteResult['result']) =>
      part.filter((_, n) => (answers[n]?.result ?? 'unknown') === result);
    const refused = answers.flatMap((a) =>
      a.result === 'gone' || a.result === 'out_of_range' || a.result === 'refused'
        ? [PROBLEM[a.result]]
        : [],
    );
    await store.markSent(
      part.filter(
        (_, n) => !['done', 'exists', 'unknown'].includes(answers[n]?.result ?? 'unknown'),
      ),
      false,
    );
    const [problem] = refused;
    if (problem !== undefined) throw new PartRefused(problem);
    // "It exists already" is ours: the campaign is new, and its name has our own reference in it.
    if (of('exists').length + of('retry').length + of('unknown').length > 0) throw notSure();
  }
}

/** The last step: on, after a look at the campaign itself. */
async function switchOn(m: Making, mayGoOn: () => Promise<void>): Promise<void> {
  const { adapter, token, write, draft } = m;
  const [now] = await readAll(write, API.campaigns, (at) =>
    adapter.findCampaigns(
      token,
      draft.amazonProfileId,
      'sponsored_products',
      { ids: [m.campaignId] },
      at,
    ),
  );
  if (now === undefined || now.state === 'archived') throw new PartRefused('not_found');
  if (now.state === 'enabled') return;
  // The budget is what was confirmed; another one was set by somebody who had a reason.
  if (now.budget?.pence !== draft.dailyBudgetPence) throw new PartRefused('changed_at_amazon');
  await mayGoOn();
  const [answer] = await write.call(API.edit, () =>
    adapter.updateCampaigns(token, draft.amazonProfileId, 'sponsored_products', [
      { id: m.campaignId, state: 'enabled' },
    ]),
  );
  const result = answer?.result ?? 'unknown';
  if (result === 'done') return;
  if (result === 'retry' || result === 'unknown') throw notSure();
  throw new PartRefused(PROBLEM[result]);
}

const idOfOnly = (draft: AdsOpenDraft, kind: AdsPartKind) =>
  draft.parts.find((p) => p.kind === kind)?.amazonId ?? '';

// ---- The operations --------------------------------------------------------------------------------

export function adsEditOperations(
  deps: AdsEditDeps,
): Readonly<Record<string, OutboundOperation<unknown>>> {
  const now = deps.now ?? (() => new Date());
  const common = {
    provider: 'amazon_ads',
    api: API.edit,
    authApi: API.token,
    governsCalls: true,
    authenticate: async (credential) => (await deps.adapter()).authenticate(credential),
  } satisfies Partial<OutboundOperation<unknown>>;

  /** Invariant 20: the looks before a write take time, so the switches are read again. */
  const switchesOff = (write: OutboundSend) => async () => {
    const gate = await deps.inWorkspace(write.workspaceId, (ctx) =>
      deps.gate(ctx, write.channelAccountId),
    );
    // Back to the queue, where the switch holds it until it is turned off, or the closed workspace
    // ends it.
    if (gate.maintenance || gate.paused || gate.closed)
      throw new ProviderPending('amazon_ads', now(), {});
  };

  const changes: OutboundOperation<{ batch_id: string }> = {
    ...common,
    operation: 'amazon_ads.changes',
    payload: z.strictObject({ batch_id: z.uuid() }),
    send: async (token, _payload, write) => {
      const inWorkspace = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
        deps.inWorkspace(write.workspaceId, fn);
      const open = await inWorkspace((ctx) => deps.changes.open(ctx, write.id));
      if (open === undefined) return { open: 0 };
      const settle: Run['settle'] = (results, seen) =>
        inWorkspace((ctx) => deps.changes.settle(ctx, open.profileId, results, seen));
      const readOnly = (list: readonly AdsOpenChange[]) =>
        settle(list.map((c) => problemOf(c, c.sent ? 'not_confirmed' : 'read_only')));
      if (!open.writable) {
        await readOnly(open.changes);
        return { open: 0 };
      }
      const run: Run = {
        adapter: await deps.adapter(),
        token,
        write,
        open,
        settle,
        markSent: async (list, sent) => {
          const ids = list.map((c) => c.id);
          const marked = await inWorkspace((ctx) =>
            deps.changes.markSent(ctx, ids, sent ? now() : null),
          );
          if (!marked) throw new ProviderPending('amazon_ads', now(), {});
        },
        mayGoOn: switchesOff(write),
      };
      try {
        await (levelOf(open) === 'addition' ? add(run) : changeValues(run));
      } catch (err) {
        if (!noAccess(err)) throw err;
        const left = await inWorkspace((ctx) => deps.changes.open(ctx, write.id));
        await readOnly(left?.changes ?? []);
      }
      return { open: 0 };
    },
  };

  const create: OutboundOperation<{ draft_id: string; resumed: boolean }> = {
    ...common,
    operation: 'amazon_ads.campaign_create',
    payload: z.strictObject({ draft_id: z.uuid(), resumed: z.boolean() }),
    send: async (token, { resumed }, write) => {
      const inWorkspace = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
        deps.inWorkspace(write.workspaceId, fn);
      const draft = await inWorkspace((ctx) => deps.drafts.open(ctx, write.id));
      if (draft === undefined) return { made: false };
      const stop = (problem: AdsEditProblem) =>
        inWorkspace((ctx) => deps.drafts.stop(ctx, draft.id, problem));
      if (!draft.writable) {
        await stop('read_only');
        return { made: false };
      }
      const m: Making = {
        adapter: await deps.adapter(),
        token,
        write,
        draft,
        today: londonDate(now()),
        campaignId: idOfOnly(draft, 'campaign'),
        adGroupId: idOfOnly(draft, 'ad_group'),
      };
      const mayGoOn = switchesOff(write);
      try {
        for (const kind of PARTS) {
          await completeKind(m, kind, resumed, {
            made: (parts) => inWorkspace((ctx) => deps.drafts.made(ctx, draft, parts)),
            markSent: (parts, sent) =>
              inWorkspace((ctx) => deps.drafts.markSent(ctx, draft.id, parts, sent ? now() : null)),
            mayGoOn,
          });
          m.campaignId = idOfOnly(draft, 'campaign');
          m.adGroupId = idOfOnly(draft, 'ad_group');
        }
        if (draft.switchOn) await switchOn(m, mayGoOn);
        await inWorkspace((ctx) => deps.drafts.finish(ctx, draft.id, draft.switchOn));
        return { made: true };
      } catch (err) {
        if (err instanceof PartRefused) await stop(err.problem);
        else if (noAccess(err)) await stop('read_only');
        else throw err;
        return { made: false };
      }
    },
  };

  return { [changes.operation]: changes, [create.operation]: create };
}
