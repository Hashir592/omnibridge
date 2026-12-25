import { londonDate, parseUtc } from '@omnibridge/core';
import { adsProfiles, dig, isRaw, refuse, type AdsCaller, type Raw } from './ads-account.ts';
import { ADS_UK_PROFILE, ADS_SECOND_UK_PROFILE } from './ads-data.ts';
import {
  asinOf,
  productCreative,
  resolved,
  seedBook,
  stamp,
  themeTarget,
  THEMES,
  type AdsBook,
} from './ads-seed.ts';
import type { MockApp, ScenarioStore } from './scenarios.ts';

/*
 * POST adsApi/v1/{query,create,update}/{campaigns,adGroups,ads,targets} (ADS-3, T-1902). Where
 * Amazon's documents are silent the mock chooses, and is strict where a mistake could hide:
 * - a query without stateFilter leaves archived items out, and a filter it does not know is a 400;
 * - EXACT_MATCH of a name minds capitals, BROAD_MATCH is a part of the name and does not;
 * - campaignIdFilter also finds the targets of the campaign's ad groups, which name both IDs;
 * - lastUpdatedDateTime moves only when a value changed;
 * - amounts have at most two decimals; a start day may be today (London);
 * - only Sponsored Products can be created; an automatic campaign's own targets come with its
 *   first ad group.
 */

const AD_PRODUCTS = ['SPONSORED_PRODUCTS', 'SPONSORED_BRANDS', 'SPONSORED_DISPLAY'] as const;
type AdProduct = (typeof AD_PRODUCTS)[number];
type PerProduct = Readonly<Record<AdProduct, number>>;
const limits = (sp: number, sb: number, sd: number): PerProduct => ({
  SPONSORED_PRODUCTS: sp,
  SPONSORED_BRANDS: sb,
  SPONSORED_DISPLAY: sd,
});
const isProduct = (v: unknown): v is AdProduct => (AD_PRODUCTS as readonly unknown[]).includes(v);

/** Why Amazon refuses one item. */
interface Refusal {
  readonly code: string;
  readonly field: string;
}
const no = (code: string, field: string): Refusal => ({ code, field });
const isRefusal = (v: Raw | Refusal): v is Refusal => 'code' in v && 'field' in v;

interface Entity {
  readonly plural: keyof AdsBook;
  readonly single: string;
  readonly id: string;
  /** Items in a query page, and in one create or update call. */
  readonly page: PerProduct;
  readonly write: PerProduct;
  /** Most values of each filter; a filter not named here is refused. */
  readonly filters: Readonly<Record<string, PerProduct>>;
}
const HUNDRED = limits(100, 100, 100);
const ANY = limits(1000, 1000, 1000);
const STATES = limits(3, 3, 3);
const ONE = limits(1, 1, 1);
const ENTITIES: readonly Entity[] = [
  {
    plural: 'campaigns',
    single: 'campaign',
    id: 'campaignId',
    page: limits(1000, 100, 100),
    write: limits(1000, 10, 100),
    filters: { campaignIdFilter: limits(1000, 10, 1000), nameFilter: HUNDRED, stateFilter: STATES },
  },
  {
    plural: 'adGroups',
    single: 'adGroup',
    id: 'adGroupId',
    page: limits(1000, 100, 100),
    write: limits(1000, 10, 100),
    filters: {
      adGroupIdFilter: limits(1000, 100, 100),
      campaignIdFilter: HUNDRED,
      nameFilter: HUNDRED,
      stateFilter: STATES,
    },
  },
  {
    plural: 'ads',
    single: 'ad',
    id: 'adId',
    page: ANY,
    write: ANY,
    filters: {
      adIdFilter: HUNDRED,
      adGroupIdFilter: HUNDRED,
      campaignIdFilter: HUNDRED,
      nameFilter: limits(10, 10, 10),
      stateFilter: STATES,
    },
  },
  {
    plural: 'targets',
    single: 'target',
    id: 'targetId',
    page: limits(1000, 5000, 5000),
    write: ANY,
    filters: {
      targetIdFilter: HUNDRED,
      adGroupIdFilter: HUNDRED,
      campaignIdFilter: HUNDRED,
      negativeFilter: ONE,
      targetTypeFilter: HUNDRED,
      matchTypeFilter: HUNDRED,
      keywordFilter: HUNDRED,
      stateFilter: STATES,
    },
  },
];

const keywordOf = (row: Raw) => dig(row, 'targetDetails', 'keywordTarget', 'keyword');
const lower = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/** The value of a row that a filter looks at. */
function filtered(row: Raw, filter: string): unknown {
  if (filter === 'keywordFilter') return keywordOf(row);
  if (filter === 'matchTypeFilter') return dig(row, 'targetDetails', 'keywordTarget', 'matchType');
  return row[filter.slice(0, -'Filter'.length)];
}

/** True when the row passes; `spec` is checked before. */
function passes(row: Raw, filter: string, spec: unknown): boolean {
  const include = dig(spec, 'include');
  const value = filtered(row, filter);
  if (!Array.isArray(include)) return false;
  if (dig(spec, 'queryTermMatchType') === 'BROAD_MATCH') {
    return include.some((part) => lower(value).includes(lower(part)));
  }
  return include.includes(value);
}

/** A query's answer, or why it is refused. */
function query(entity: Entity, rows: readonly Raw[], body: unknown): Raw | string {
  if (!isRaw(body)) return 'body';
  const { adProductFilter, maxResults, nextToken, ...filters } = body;
  const products = dig(adProductFilter, 'include');
  const product: unknown = Array.isArray(products) && products.length === 1 ? products[0] : null;
  if (!isProduct(product)) return 'adProductFilter takes exactly one ad product';
  const max = maxResults ?? entity.page[product];
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > entity.page[product]) {
    return `maxResults is 1 to ${String(entity.page[product])}`;
  }
  for (const [name, spec] of Object.entries(filters)) {
    const most = entity.filters[name]?.[product];
    const include = dig(spec, 'include');
    if (most === undefined) return `${name} is not known`;
    if (!Array.isArray(include) || include.length < 1 || include.length > most) {
      return `${name} takes 1 to ${String(most)} values`;
    }
    const how = dig(spec, 'queryTermMatchType');
    const words = name === 'nameFilter' || name === 'keywordFilter';
    if (words && how !== 'EXACT_MATCH' && how !== 'BROAD_MATCH') {
      return `${name} needs queryTermMatchType`;
    }
  }
  // The next page must be asked for with the same filters.
  const same = JSON.stringify([product, filters]);
  let offset = 0;
  if (nextToken !== undefined) {
    const [at, asked] =
      typeof nextToken === 'string'
        ? Buffer.from(nextToken, 'base64url').toString('utf8').split('|', 2)
        : [];
    offset = Number(at);
    if (asked !== Buffer.from(same).toString('base64url') || !Number.isInteger(offset)) {
      return 'nextToken does not belong to this query';
    }
  }
  const asked = { stateFilter: { include: ['ENABLED', 'PAUSED'] }, ...filters };
  const found = rows.filter(
    (row) =>
      row['adProduct'] === product &&
      Object.entries(asked).every(([name, spec]) => passes(row, name, spec)),
  );
  const end = offset + max;
  const token = `${String(end)}|${Buffer.from(same).toString('base64url')}`;
  return {
    [entity.plural]: found.slice(offset, end),
    ...(end < found.length ? { nextToken: Buffer.from(token).toString('base64url') } : {}),
  };
}

// ---- One item of a create or an update ---------------------------------------------------------

/** An amount in pounds within Amazon's UK limits. */
function amount(value: unknown, min: number, max: number, field: string): Refusal | undefined {
  if (typeof value !== 'number' || Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) {
    return no('FIELD_VALUE_IS_INVALID', field);
  }
  if (value < min) return no('FIELD_VALUE_IS_BELOW_MINIMUM_LIMIT', field);
  if (value > max) return no('FIELD_VALUE_IS_ABOVE_MAXIMUM_LIMIT', field);
  return undefined;
}

const bidLimits = (product: unknown) =>
  product === 'SPONSORED_BRANDS' ? { min: 0.1, max: 31 } : { min: 0.02, max: 1000 };
const bidRefusal = (value: unknown, product: unknown, field: string) =>
  amount(value, bidLimits(product).min, bidLimits(product).max, field);

/** A campaign's budget, sent whole; the period must be the one the ad product or campaign has. */
function budget(product: unknown, sent: unknown, known: unknown): Raw | Refusal {
  const one: unknown = Array.isArray(sent) && sent.length === 1 ? sent[0] : undefined;
  if (!isRaw(one) || one['budgetType'] !== 'MONETARY') {
    return no('FIELD_VALUE_IS_INVALID', 'budgets');
  }
  const before = dig(known, '0', 'recurrenceTimePeriod');
  const period = one['recurrenceTimePeriod'];
  if (product === 'SPONSORED_DISPLAY') {
    // Amazon's request for Sponsored Display has no such field.
    if (period !== undefined) return no('BAD_REQUEST', 'budgets.recurrenceTimePeriod');
  } else if (period !== 'DAILY' && !(period === 'LIFETIME' && product === 'SPONSORED_BRANDS')) {
    return no('FIELD_VALUE_IS_INVALID', 'budgets.recurrenceTimePeriod');
  } else if (known !== undefined && period !== before) {
    return no('FIELD_VALUE_CANNOT_EDIT', 'budgets.recurrenceTimePeriod');
  }
  const value = dig(one, 'budgetValue', 'monetaryBudgetValue', 'monetaryBudget', 'value');
  const [min, max] = period === 'LIFETIME' ? [100, 20_000_000] : [1, 1_000_000];
  const bad = amount(value, min, max, 'budgets.monetaryBudget.value');
  if (bad !== undefined) return bad;
  return {
    budgetType: 'MONETARY',
    ...(product === 'SPONSORED_DISPLAY'
      ? before === undefined
        ? {}
        : { recurrenceTimePeriod: before }
      : { recurrenceTimePeriod: period }),
    budgetValue: { monetaryBudgetValue: { monetaryBudget: { value, currencyCode: 'GBP' } } },
  };
}

function nameRefusal(value: unknown, most: number): Refusal | undefined {
  if (typeof value !== 'string' || value !== value.trim()) {
    return no('FIELD_VALUE_IS_INVALID', 'name');
  }
  if (value === '') return no('FIELD_VALUE_IS_EMPTY', 'name');
  if (value.length > most) return no('FIELD_SIZE_IS_ABOVE_MAXIMUM_LIMIT', 'name');
  return undefined;
}

/** Amazon's rules for the words of a keyword; a negative phrase is shorter. */
function keywordRefusal(details: unknown, negative: boolean): Refusal | undefined {
  const keyword = dig(details, 'keywordTarget', 'keyword');
  const match = dig(details, 'keywordTarget', 'matchType');
  if (typeof keyword !== 'string' || keyword === '' || keyword !== keyword.trim()) {
    return no('FIELD_VALUE_IS_INVALID', 'targetDetails.keywordTarget.keyword');
  }
  if (match !== 'EXACT' && match !== 'PHRASE' && match !== 'BROAD') {
    return no('FIELD_VALUE_IS_INVALID', 'targetDetails.keywordTarget.matchType');
  }
  const words = keyword.split(/\s+/).length;
  if (keyword.length > 80 || words > (negative && match === 'PHRASE' ? 4 : 10)) {
    return no('FIELD_SIZE_IS_ABOVE_MAXIMUM_LIMIT', 'targetDetails.keywordTarget.keyword');
  }
  return undefined;
}

/** What makes a target the same as another at its level: its kind, words and match type. */
const targetKey = (t: Raw) =>
  JSON.stringify([
    t['targetLevel'],
    t['targetLevel'] === 'CAMPAIGN' ? t['campaignId'] : t['adGroupId'],
    t['negative'],
    t['targetType'],
    lower(keywordOf(t)) || lower(dig(t, 'targetDetails', 'productTarget', 'product', 'productId')),
    dig(t, 'targetDetails', 'keywordTarget', 'matchType') ??
      dig(t, 'targetDetails', 'productTarget', 'matchType'),
  ]);

const creatable = (state: unknown) => state === 'ENABLED' || state === 'PAUSED';
const live = (row: Raw) => row['state'] !== 'ARCHIVED';
const skuOf = (ad: Raw) =>
  dig(ad, 'creative', 'productCreative', 'productCreativeSettings', 'advertisedProduct');

const BID_STRATEGIES: readonly unknown[] = [
  'MANUAL',
  'RULE_BASED',
  'SALES_DOWN_ONLY',
  'SALES_UP_AND_DOWN',
];

type NewId = () => string;

function newCampaign(book: AdsBook, item: Raw, now: string, id: NewId): Raw | Refusal {
  const auto = dig(item, 'autoCreationSettings', 'autoCreateTargets');
  const strategy = dig(item, 'optimizations', 'bidSettings', 'bidStrategy');
  const bad = nameRefusal(item['name'], 128);
  if (bad !== undefined) return bad;
  if (typeof auto !== 'boolean') return no('FIELD_VALUE_IS_NULL', 'autoCreationSettings');
  if (item['marketplaceScope'] !== 'SINGLE_MARKETPLACE') {
    return no('FIELD_VALUE_IS_INVALID', 'marketplaceScope');
  }
  if (item['marketplaces'] !== undefined && dig(item, 'marketplaces', '0') !== 'GB') {
    return no('UNSUPPORTED_MARKETPLACE', 'marketplaces');
  }
  if (strategy !== undefined && !BID_STRATEGIES.includes(strategy)) {
    return no('FIELD_VALUE_IS_INVALID', 'optimizations.bidSettings.bidStrategy');
  }
  try {
    const start = parseUtc(String(item['startDateTime']));
    if (londonDate(start) < londonDate(new Date(now))) {
      return no('DATE_CANNOT_BE_IN_PAST', 'startDateTime');
    }
  } catch {
    return no('FIELD_VALUE_IS_INVALID', 'startDateTime');
  }
  if (book.campaigns.some((c) => c['name'] === item['name'])) {
    return no('FIELD_VALUE_NOT_UNIQUE', 'name');
  }
  const money = budget(item['adProduct'], item['budgets'], undefined);
  if (isRefusal(money)) return money;
  return {
    ...item,
    ...stamp(now),
    campaignId: id(),
    countries: ['GB'],
    budgets: [money],
    status: { deliveryStatus: 'NOT_DELIVERING' },
  };
}

/** The live parent of a new item, or why there is none. */
function parentOf(rows: readonly Raw[], field: string, id: unknown): Raw | Refusal {
  const parent = rows.find((r) => r[field] === id);
  if (parent === undefined) return no('RESOURCE_ID_NOT_FOUND', field);
  return live(parent) ? parent : no('ARCHIVED_PARENT_CANNOT_CREATE', field);
}

function newAdGroup(book: AdsBook, item: Raw, now: string, id: NewId): Raw | Refusal {
  const campaign = parentOf(book.campaigns, 'campaignId', item['campaignId']);
  if (isRefusal(campaign)) return campaign;
  const defaultBid = dig(item, 'bid', 'defaultBid');
  const bad =
    nameRefusal(item['name'], 255) ?? bidRefusal(defaultBid, item['adProduct'], 'bid.defaultBid');
  if (bad !== undefined) return bad;
  const siblings = book.adGroups.filter((g) => g['campaignId'] === item['campaignId']);
  if (siblings.some((g) => g['name'] === item['name'])) return no('FIELD_VALUE_NOT_UNIQUE', 'name');
  const adGroup = {
    ...item,
    ...stamp(now),
    adGroupId: id(),
    bid: { defaultBid, currencyCode: 'GBP' },
  };
  if (dig(campaign, 'autoCreationSettings', 'autoCreateTargets') === true) {
    for (const theme of THEMES) {
      book.targets.push({
        adProduct: item['adProduct'],
        campaignId: item['campaignId'],
        adGroupId: adGroup.adGroupId,
        targetId: id(),
        targetLevel: 'AD_GROUP',
        negative: false,
        state: 'ENABLED',
        ...stamp(now),
        ...themeTarget(theme),
      });
    }
  }
  return adGroup;
}

function newAd(book: AdsBook, item: Raw, now: string, id: NewId): Raw | Refusal {
  const adGroup = parentOf(book.adGroups, 'adGroupId', item['adGroupId']);
  if (isRefusal(adGroup)) return adGroup;
  // Only an answer has the campaign's ID.
  if (item['campaignId'] !== undefined)
    return no('FIELD_VALUE_MUST_BE_EMPTY_OR_NULL', 'campaignId');
  if (item['adType'] !== 'PRODUCT_AD') return no('ACTION_NOT_SUPPORTED', 'adType');
  const product = skuOf(item);
  const sku = dig(product, 'productId');
  if (dig(product, 'productIdType') !== 'SKU' || typeof sku !== 'string' || sku === '') {
    return no('FIELD_VALUE_IS_INVALID', 'creative.productCreative');
  }
  const asin = asinOf(sku);
  if (asin === null) return no('PRODUCT_INELIGIBLE', 'creative.productCreative');
  const twin = book.ads.some(
    (a) => live(a) && a['adGroupId'] === item['adGroupId'] && dig(skuOf(a), 'productId') === sku,
  );
  if (twin) return no('FIELD_VALUE_NOT_UNIQUE', 'creative.productCreative');
  return {
    ...item,
    ...stamp(now),
    adId: id(),
    campaignId: adGroup['campaignId'],
    creative: productCreative({ productIdType: 'SKU', productId: sku, ...resolved(asin) }),
  };
}

function newTarget(book: AdsBook, item: Raw, now: string, id: NewId): Raw | Refusal {
  const { negative, targetType, targetDetails } = item;
  if (typeof negative !== 'boolean') return no('FIELD_VALUE_IS_NULL', 'negative');
  // Exactly one parent says the level.
  if ((item['adGroupId'] === undefined) === (item['campaignId'] === undefined)) {
    return no('BAD_REQUEST', 'adGroupId');
  }
  const atCampaign = item['campaignId'] !== undefined;
  const parent = atCampaign
    ? parentOf(book.campaigns, 'campaignId', item['campaignId'])
    : parentOf(book.adGroups, 'adGroupId', item['adGroupId']);
  if (isRefusal(parent)) return parent;
  if (atCampaign && !negative) return no('ACTION_NOT_SUPPORTED', 'campaignId');
  if (targetType === 'KEYWORD') {
    const bad = keywordRefusal(targetDetails, negative);
    if (bad !== undefined) return bad;
  } else if (targetType === 'PRODUCT') {
    const asin = dig(targetDetails, 'productTarget', 'product', 'productId');
    if (typeof asin !== 'string' || asin === '') {
      return no('FIELD_VALUE_IS_INVALID', 'targetDetails.productTarget');
    }
  } else {
    return no('ACTION_NOT_SUPPORTED', 'targetType');
  }
  const bid = dig(item, 'bid', 'bid');
  const bad = bid === undefined ? undefined : bidRefusal(bid, item['adProduct'], 'bid.bid');
  if (bad !== undefined) return bad;
  const target: Raw = {
    ...item,
    ...stamp(now),
    targetId: id(),
    campaignId: parent['campaignId'],
    targetLevel: atCampaign ? 'CAMPAIGN' : 'AD_GROUP',
    ...(bid === undefined ? {} : { bid: { bid, currencyCode: 'GBP' } }),
  };
  const key = targetKey(target);
  return book.targets.some((t) => live(t) && targetKey(t) === key)
    ? no('FIELD_VALUE_NOT_UNIQUE', 'targetDetails')
    : target;
}

const MAKE = { campaigns: newCampaign, adGroups: newAdGroup, ads: newAd, targets: newTarget };

function create(book: AdsBook, entity: Entity, item: Raw, now: string, id: NewId): Raw | Refusal {
  if (!isProduct(item['adProduct'])) return no('FIELD_VALUE_IS_INVALID', 'adProduct');
  if (item['adProduct'] !== 'SPONSORED_PRODUCTS') return no('ACTION_NOT_SUPPORTED', 'adProduct');
  if (!creatable(item['state'])) return no('FIELD_VALUE_IS_INVALID', 'state');
  const made = MAKE[entity.plural](book, item, now, id);
  if (!isRefusal(made)) book[entity.plural].push(made);
  return made;
}

/** The fields an update may carry, besides the ID. */
const EDITABLE: Readonly<Record<keyof AdsBook, readonly string[]>> = {
  campaigns: ['name', 'state', 'budgets'],
  adGroups: ['name', 'state', 'bid'],
  ads: ['state'],
  targets: ['state', 'bid'],
};

function update(book: AdsBook, entity: Entity, item: Raw): Raw | Refusal {
  const { [entity.id]: id, ...changes } = item;
  const row = book[entity.plural].find((r) => r[entity.id] === id);
  if (row === undefined) return no('RESOURCE_ID_NOT_FOUND', entity.id);
  if (!live(row)) return no('ARCHIVED_RESOURCE_CANNOT_EDIT', entity.id);
  if (
    entity.plural !== 'campaigns' &&
    !book.campaigns.some((c) => c['campaignId'] === row['campaignId'] && live(c))
  ) {
    return no('ARCHIVED_PARENT_CANNOT_EDIT', entity.id);
  }
  const next: Raw = {};
  for (const [field, value] of Object.entries(changes)) {
    if (!EDITABLE[entity.plural].includes(field)) return no('FIELD_VALUE_CANNOT_EDIT', field);
    if (field === 'state') {
      if (!creatable(value)) return no('FIELD_VALUE_IS_INVALID', field);
      next[field] = value;
    } else if (field === 'name') {
      const bad = nameRefusal(value, entity.plural === 'campaigns' ? 128 : 255);
      if (bad !== undefined) return bad;
      const taken = book[entity.plural].some(
        (r) =>
          r !== row &&
          r['name'] === value &&
          (entity.plural === 'campaigns' || r['campaignId'] === row['campaignId']),
      );
      if (taken) return no('FIELD_VALUE_NOT_UNIQUE', field);
      next[field] = value;
    } else if (field === 'budgets') {
      const money = budget(row['adProduct'], value, row['budgets']);
      if (isRefusal(money)) return money;
      next[field] = [money];
    } else {
      const key = entity.plural === 'targets' ? 'bid' : 'defaultBid';
      const bid = dig(value, key);
      const bad = bidRefusal(bid, row['adProduct'], `bid.${key}`);
      if (bad !== undefined) return bad;
      next[field] = { [key]: bid, currencyCode: 'GBP' };
    }
  }
  const changed = Object.entries(next).some(
    ([field, value]) => JSON.stringify(row[field]) !== JSON.stringify(value),
  );
  if (changed) {
    // Always later than before, also for two changes in one millisecond.
    const before = Date.parse(String(row['lastUpdatedDateTime']));
    const at = new Date(Math.max(Date.now(), before + 1)).toISOString();
    Object.assign(row, next, { lastUpdatedDateTime: at });
  }
  return row;
}

export function adsCampaignRoutes(app: MockApp, scenarios: ScenarioStore, caller: AdsCaller): void {
  const books = new Map<string, AdsBook>();
  let ids = 800_000_000_000_000;
  const newId = () => String((ids += 1));

  /** The book of the profile in the scope header, or undefined when a refusal was sent. */
  const bookOf = (account: string, scope: unknown): AdsBook | undefined => {
    if (!adsProfiles(account).some((p) => String(p.profileId) === scope)) return undefined;
    const key = JSON.stringify([account, scope]);
    const known = books.get(key);
    if (known !== undefined) return known;
    const uk = scope === ADS_UK_PROFILE || scope === ADS_SECOND_UK_PROFILE;
    const made = uk ? seedBook() : { campaigns: [], adGroups: [], ads: [], targets: [] };
    books.set(key, made);
    return made;
  };

  for (const entity of ENTITIES) {
    for (const operation of ['query', 'create', 'update'] as const) {
      app.post<{ Body: unknown }>(
        `/amazon_ads/adsApi/v1/${operation}/${entity.plural}`,
        (request, reply) => {
          const account = caller(request, reply, 'v1');
          if (account === undefined) return reply;
          const scope = request.headers['amazon-advertising-api-scope'];
          if (scope === undefined || scope === '') {
            return refuse(reply, 400, 'BAD_REQUEST', 'Amazon-Advertising-API-Scope is needed');
          }
          const book = bookOf(account, scope);
          if (book === undefined) {
            return refuse(reply, 401, 'UNAUTHORIZED', 'No right to this profile');
          }
          if (operation === 'query') {
            const answer = query(entity, book[entity.plural], request.body);
            return typeof answer === 'string' ? refuse(reply, 400, 'BAD_REQUEST', answer) : answer;
          }

          const has = (scenario: 'ads_edit_refused' | 'ads_edit_silent' | 'lost_answer') =>
            scenarios.take('amazon_ads', account, scenario);
          if (scenarios.on('amazon_ads', account, 'ads_view_only')) {
            return refuse(reply, 403, 'FORBIDDEN', 'This sign-in may only view');
          }
          const items = dig(request.body, entity.plural);
          if (!Array.isArray(items) || items.length === 0 || !items.every(isRaw)) {
            return refuse(reply, 400, 'BAD_REQUEST', entity.plural);
          }
          // An update does not name its ad product: the items found say it.
          const most = Math.min(
            ...items
              .map((item) =>
                operation === 'create'
                  ? item['adProduct']
                  : book[entity.plural].find((r) => r[entity.id] === item[entity.id])?.[
                      'adProduct'
                    ],
              )
              .map((product) => entity.write[isProduct(product) ? product : 'SPONSORED_PRODUCTS']),
          );
          if (items.length > most) {
            return refuse(reply, 400, 'BAD_REQUEST', `At most ${String(most)} ${entity.plural}`);
          }

          const refused = has('ads_edit_refused');
          const silent = has('ads_edit_silent');
          const now = new Date().toISOString();
          const seen = new Set<unknown>();
          const success: Raw[] = [];
          const error: Raw[] = [];
          items.forEach((item, index) => {
            if (index === 0 && silent) return;
            let done: Raw | Refusal;
            if (index === 0 && refused) {
              done = no('ACTION_NOT_SUPPORTED', entity.single);
            } else if (operation === 'create') {
              done = create(book, entity, item, now, newId);
            } else if (seen.has(item[entity.id])) {
              done = no('DUPLICATE_RESOURCE_ID_FOUND', entity.id);
            } else {
              seen.add(item[entity.id]);
              done = update(book, entity, item);
            }
            if (isRefusal(done)) {
              error.push({
                index,
                errors: [
                  { code: done.code, message: `Mock: ${done.code}`, fieldLocation: done.field },
                ],
              });
            } else {
              // A copy: a later item of this call must not change this answer.
              success.push({ index, [entity.single]: { ...done } });
            }
          });
          if (has('lost_answer')) return refuse(reply, 502, 'BAD_GATEWAY', 'Mock: answer lost');
          return reply.code(207).send({ success, error });
        },
      );
    }
  }
}
