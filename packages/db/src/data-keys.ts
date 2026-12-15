import type { TenantContext } from '@omnibridge/core';
import { generateDataKey, unwrapDataKey, type DataKey, type Keyring } from '@omnibridge/crypto';
import type { Kysely } from 'kysely';
import type { MainDb } from './schema.ts';

/**
 * A workspace's data keys in db-main (SEC-6, app.data_keys), wrapped by the secrets master key:
 * provider credentials and suppliers' bank details (EXP-3) are sealed under them. Every method
 * takes a transaction already scoped to `ctx`.
 */
export class WorkspaceDataKeys {
  readonly #keyring: Keyring;

  constructor(keyring: Keyring) {
    if (keyring.purpose !== 'secrets') {
      throw new Error('Workspace data keys in db-main use the secrets master key only');
    }
    this.#keyring = keyring;
  }

  /** The newest data key of the workspace, created on first use. */
  async active(db: Kysely<MainDb>, ctx: TenantContext): Promise<DataKey> {
    const newest = () =>
      db
        .selectFrom('app.data_keys')
        .select(['version', 'kek_version', 'wrapped_key'])
        .where('workspace_id', '=', ctx.workspaceId)
        .orderBy('version', 'desc')
        .limit(1)
        .executeTakeFirst();
    const existing = await newest();
    if (existing !== undefined) return this.unwrap(ctx, existing);

    const { dataKey, wrapped } = generateDataKey(this.#keyring, ctx.workspaceId, 1);
    const inserted = await db
      .insertInto('app.data_keys')
      .values({
        workspace_id: ctx.workspaceId,
        version: wrapped.version,
        kek_version: wrapped.kekVersion,
        wrapped_key: wrapped.wrapped,
      })
      .onConflict((oc) => oc.columns(['workspace_id', 'version']).doNothing())
      .executeTakeFirst();
    if (Number(inserted.numInsertedOrUpdatedRows ?? 0n) === 1) return dataKey;
    // A concurrent transaction created the key first: use theirs.
    const theirs = await newest();
    if (theirs === undefined) throw new Error('Data key vanished while it was being created');
    return this.unwrap(ctx, theirs);
  }

  /** The data key of one version, for a value sealed under it. */
  async version(db: Kysely<MainDb>, ctx: TenantContext, version: string): Promise<DataKey> {
    const row = await db
      .selectFrom('app.data_keys')
      .select(['version', 'kek_version', 'wrapped_key'])
      .where('workspace_id', '=', ctx.workspaceId)
      .where('version', '=', version)
      .executeTakeFirstOrThrow();
    return this.unwrap(ctx, row);
  }

  unwrap(
    ctx: TenantContext,
    row: { version: string; kek_version: string; wrapped_key: Buffer },
  ): DataKey {
    return unwrapDataKey(this.#keyring, {
      workspaceId: ctx.workspaceId,
      version: Number(row.version),
      kekVersion: Number(row.kek_version),
      wrapped: row.wrapped_key,
    });
  }
}
