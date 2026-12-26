/*
 * How big a run is. `small` proves the scripts on a dev machine; `full` is PRD 9.1's design size
 * (CAP-2 to CAP-4). Every number can be set with LOAD_<NAME>, for example LOAD_ORDERS=5000.
 * Imports nothing, so k6 can read it too.
 */

/** CAP-3: 1,000 channel accounts in 100 workspaces. Five Amazon, four eBay and one Evri each. */
export const ACCOUNTS_PER_WORKSPACE = 10;
export const SELLING_ACCOUNTS = 9;

export interface Profile {
  /** Workspace 1 is the big one; the others share out the rest of the orders. */
  workspaces: number;
  skus: number;
  /** One SKU is listed on this many of the nine selling accounts. */
  listingsPerSku: number;
  /** Orders in the big workspace, spread over the last 365 days. */
  orders: number;
  otherSkus: number;
  otherOrders: number;
  /** CAP-3: users at work at the same time, each with a session of their own. */
  users: number;
  /** Extra users who open every page of the big workspace, one after the other. */
  pageUsers: number;
  /** Seconds a user looks at a page before the next one: a random time between the two. */
  thinkMin: number;
  thinkMax: number;
  /** How long the load is held. */
  seconds: number;
  /** CAP-2: the burst, held for the whole run. */
  ordersPerMinute: number;
  /** CAP-8. */
  labels: number;
  /** SKUs that the two websites of the run sell. */
  websiteSkus: number;
}

export const PROFILES: Readonly<Record<'small' | 'full', Profile>> = {
  small: {
    workspaces: 3,
    skus: 500,
    listingsPerSku: 4,
    orders: 2_000,
    otherSkus: 50,
    otherOrders: 100,
    users: 10,
    pageUsers: 2,
    thinkMin: 1,
    thinkMax: 2,
    seconds: 120,
    ordersPerMinute: 20,
    labels: 50,
    websiteSkus: 100,
  },
  // 100,000 + 99 x 9,500 is 1,040,500 orders a year: 20,000 a week.
  full: {
    workspaces: 100,
    skus: 50_000,
    listingsPerSku: 4,
    orders: 100_000,
    otherSkus: 200,
    otherOrders: 9_500,
    users: 500,
    pageUsers: 5,
    thinkMin: 5,
    thinkMax: 15,
    seconds: 600,
    ordersPerMinute: 20,
    labels: 50,
    websiteSkus: 100,
  },
};

const snake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** The least and the most a number may be: the seed needs 18 SKUs for its two-line orders. */
const LIMITS: Readonly<Record<keyof Profile, readonly [number, number]>> = {
  workspaces: [1, 1_000],
  skus: [18, 500_000],
  listingsPerSku: [1, SELLING_ACCOUNTS],
  orders: [365, 5_000_000],
  otherSkus: [18, 500_000],
  otherOrders: [1, 5_000_000],
  users: [1, 5_000],
  pageUsers: [1, 100],
  thinkMin: [0, 600],
  thinkMax: [0, 600],
  seconds: [60, 14_400],
  ordersPerMinute: [1, 6_000],
  labels: [1, 200],
  websiteSkus: [2, 1_000],
};

export function profileFrom(
  size: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Profile {
  if (size !== 'small' && size !== 'full') throw new Error('load test: the size is small or full');
  const profile = { ...PROFILES[size] };
  for (const key of Object.keys(LIMITS) as (keyof Profile)[]) {
    const name = `LOAD_${snake(key).toUpperCase()}`;
    const given = env[name];
    if (given !== undefined && given !== '') {
      if (!/^[0-9]{1,8}$/.test(given)) throw new Error(`load test: ${name} must be a whole number`);
      profile[key] = Number(given);
    }
    const [least, most] = LIMITS[key];
    if (profile[key] < least || profile[key] > most) {
      throw new Error(`load test: ${name} must be ${String(least)} to ${String(most)}`);
    }
  }
  if (profile.thinkMin > profile.thinkMax) {
    throw new Error('load test: LOAD_THINK_MIN is above LOAD_THINK_MAX');
  }
  if (profile.websiteSkus > profile.skus) {
    throw new Error('load test: LOAD_WEBSITE_SKUS is above LOAD_SKUS');
  }
  return profile;
}

/** The most virtual users that post the orders. */
export const ORDER_VUS = 20;
/**
 * k6 numbers all its virtual users in one row, so a browsing one can have any number up to the
 * sum. With a user for each number no two of them ever share a session.
 */
export const spreadUsers = (profile: Profile) => profile.users + profile.pageUsers + ORDER_VUS + 2;
/** One admin for the setup, the labels and the year's figures, then the page users. */
export const bigUsers = (profile: Profile) => profile.pageUsers + 1;

/** The numbers as psql variables: `listings_per_sku=4`. */
export function sqlVariables(profile: Profile): string[] {
  const all = { ...profile, spreadUsers: spreadUsers(profile), bigUsers: bigUsers(profile) };
  return Object.entries(all).map(([key, value]) => `${snake(key)}=${String(value)}`);
}

const ident = (group: string, n: number) =>
  `10ad7e57-0000-4000-${group}-${n.toString(16).padStart(12, '0')}`;
/** The ids say who made the row: seed and clean-up both work on this range and no other. */
export const workspaceId = (n: number) => ident('8000', n);
export const userId = (n: number) => ident('9000', n);

/**
 * The workspace of user `n`, counted from 1. The spread users come first, over all workspaces; the
 * ones after them work in the big one. tests/load/sql/seed-users.sql does the same.
 */
export const workspaceOfUser = (profile: Profile, n: number) =>
  n <= spreadUsers(profile) ? ((n - 1) % profile.workspaces) + 1 : 1;
