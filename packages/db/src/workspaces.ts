import type { ProviderMode, TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import type { ChannelProvider, MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

export interface NewWorkspace {
  name: string;
  /** TEN-10: enforced only when set. */
  maxChannelAccounts?: number | null;
  maxUsers?: number | null;
}

export interface Workspace {
  id: string;
  name: string;
  plan: 'free_internal';
  maxChannelAccounts: number | null;
  maxUsers: number | null;
  /** Workspace settings (TEN-6). */
  timezone: string;
  currency: 'GBP';
  defaultVatRateBp: number;
  /** Fixed and read-only (TEN-6, section 7.3). */
  piiRetentionDays: number;
  /** PLAT-2: set only by the platform console. */
  status: 'active' | 'suspended' | 'archived';
  createdAt: Date;
}

/** The module toggles a workspace can have (PLAT-2, ADR-059). */
export type WorkspaceModule = 'website_connector' | 'advertising';

/** Which modules are on; one that is absent is off. */
export const workspaceModules = (
  stored: Readonly<Record<string, unknown>>,
): Record<WorkspaceModule, boolean> => ({
  website_connector: stored.website_connector === true,
  advertising: stored.advertising === true,
});

/**
 * Turns a module of a workspace on or off. Platform tooling only (the dev seed as ob_ops, the
 * console in M05): web's role has no grant, so a workspace admin cannot switch a module on.
 * False when there is no such workspace.
 */
export async function setWorkspaceModule(
  db: Kysely<MainDb>,
  workspaceId: string,
  module: WorkspaceModule,
  on: boolean,
): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`
    SELECT app.workspace_set_module(${workspaceId}::uuid, ${module}, ${on}) AS ok`.execute(db);
  return rows[0]?.ok === true;
}

/** A step of the first-run wizard (TEN-9); the contract's SETUP_STEPS gives their order. */
export type SetupStep = 'mfa' | 'companies' | 'channels' | 'carriers' | 'users';

/** For each step: whether the real thing exists now, and whether an admin skipped it. */
export type WorkspaceSetup = Record<SetupStep, { done: boolean; skipped: boolean }>;

const numberOrNull = (value: string | null) => (value === null ? null : Number(value));

/** app.workspaces (TEN-6, TEN-10), behind forced RLS: a context sees its own workspace only. */
export class WorkspaceRepository {
  readonly #db: Kysely<MainDb>;
  readonly #environment: ProviderMode;

  /**
   * `environment`: the provider environment this process talks to (PROVIDER_MODE); only `setup`
   * uses it. Defaults to `mock` (dev and CI), as for the credential store.
   */
  constructor(db: Kysely<MainDb>, options: { environment?: ProviderMode } = {}) {
    this.#db = db;
    this.#environment = options.environment ?? 'mock';
  }

  /** Creates the workspace `ctx.workspaceId`; the RLS check allows no other id. */
  async create(ctx: TenantContext, input: NewWorkspace): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .insertInto('app.workspaces')
        .values({
          id: ctx.workspaceId,
          name: input.name,
          max_channel_accounts: input.maxChannelAccounts ?? null,
          max_users: input.maxUsers ?? null,
        })
        .execute(),
    );
  }

  /** PLAT-2, ADR-059: whether a module of the context's workspace is on (off when unset). */
  async moduleOn(ctx: TenantContext, module: WorkspaceModule): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ on: boolean | null }>`
        SELECT (modules ->> ${module})::boolean AS on FROM app.workspaces
         WHERE id = ${ctx.workspaceId}::uuid`.execute(trx),
    );
    return rows[0]?.on === true;
  }

  async get(ctx: TenantContext): Promise<Workspace | undefined> {
    const row = await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .selectFrom('app.workspaces')
        .selectAll()
        .where('id', '=', ctx.workspaceId)
        .executeTakeFirst(),
    );
    if (row === undefined) return undefined;
    return {
      id: row.id,
      name: row.name,
      plan: row.plan,
      maxChannelAccounts: numberOrNull(row.max_channel_accounts),
      maxUsers: numberOrNull(row.max_users),
      timezone: row.timezone,
      currency: row.currency,
      defaultVatRateBp: Number(row.default_vat_rate_bp),
      piiRetentionDays: Number(row.pii_retention_days),
      status: row.status,
      createdAt: row.created_at,
    };
  }

  /** ORD-9: how many hours across midnight two orders of one buyer still go together. */
  async groupGraceHours(ctx: TenantContext): Promise<number | undefined> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ hours: string }>`
        SELECT group_midnight_grace_hours AS hours FROM app.workspaces
         WHERE id = ${ctx.workspaceId}::uuid`.execute(trx),
    );
    return rows[0] === undefined ? undefined : Number(rows[0].hours);
  }

  /** Sets it (0 to 12) for the next grouping, and returns what it was. */
  async setGroupGraceHours(ctx: TenantContext, hours: number): Promise<number | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ hours: string }>`
        SELECT group_midnight_grace_hours AS hours FROM app.workspaces
         WHERE id = ${ctx.workspaceId}::uuid FOR NO KEY UPDATE`.execute(trx);
      if (rows[0] === undefined) return undefined;
      await sql`
        UPDATE app.workspaces SET group_midnight_grace_hours = ${hours}
         WHERE id = ${ctx.workspaceId}::uuid`.execute(trx);
      return Number(rows[0].hours);
    });
  }

  /**
   * TEN-9: the first-run wizard, worked out from what is there now; only a skip is stored. An
   * account is connected as on the Connections page (connectionStatus): not archived, and with an
   * active token of this environment; one that needs signing in again or is paused still counts.
   */
  async setup(ctx: TenantContext, now: Date): Promise<WorkspaceSetup | undefined> {
    const connected = (providers: readonly ChannelProvider[]) => sql<boolean>`EXISTS (
      SELECT 1 FROM app.channel_accounts a
        JOIN app.credentials c ON c.workspace_id = a.workspace_id AND c.channel_account_id = a.id
       WHERE a.workspace_id = w.id AND a.archived_at IS NULL
         AND a.provider = ANY (${[...providers]}::text[])
         AND c.slot = 'current' AND c.is_active AND c.environment = ${this.#environment})`;
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        skipped: string[];
        companies: boolean;
        channels: boolean;
        carriers: boolean;
        users: boolean;
      }>`
        SELECT w.setup_skipped AS skipped,
               EXISTS (SELECT 1 FROM app.companies c WHERE c.workspace_id = w.id) AS companies,
               ${connected(['amazon', 'ebay', 'website'])} AS channels,
               ${connected(['evri', 'dpd'])} AS carriers,
               ((SELECT count(*) FROM app.memberships m WHERE m.workspace_id = w.id) > 1
                OR EXISTS (SELECT 1 FROM app.invites i
                            WHERE i.workspace_id = w.id AND i.accepted_at IS NULL
                              AND i.revoked_at IS NULL AND i.expires_at > ${now})) AS users
          FROM app.workspaces w
         WHERE w.id = ${ctx.workspaceId}::uuid`.execute(trx),
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    const step = (name: SetupStep, done: boolean) => ({
      done,
      skipped: row.skipped.includes(name),
    });
    return {
      // Nobody is in a workspace before MFA (USR-4), so whoever asks has it.
      mfa: step('mfa', true),
      companies: step('companies', row.companies),
      channels: step('channels', row.channels),
      carriers: step('carriers', row.carriers),
      users: step('users', row.users),
    };
  }

  /**
   * Skips a step of the wizard, or takes it up again. Says whether that changed anything;
   * undefined when the workspace is not there.
   */
  async setSetupStep(
    ctx: TenantContext,
    step: SetupStep,
    skipped: boolean,
  ): Promise<boolean | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ steps: string[] }>`
        SELECT setup_skipped AS steps FROM app.workspaces
         WHERE id = ${ctx.workspaceId}::uuid FOR NO KEY UPDATE`.execute(trx);
      const before = rows[0]?.steps;
      if (before === undefined) return undefined;
      if (before.includes(step) === skipped) return false;
      const after = skipped ? [...before, step] : before.filter((s) => s !== step);
      await sql`
        UPDATE app.workspaces SET setup_skipped = ${after}::text[]
         WHERE id = ${ctx.workspaceId}::uuid`.execute(trx);
      return true;
    });
  }
}
