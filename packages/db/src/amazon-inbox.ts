import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type Transaction } from 'kysely';
import { expiryGroups } from './message-expiry.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/** Whose inbound address an email came to. */
export interface AmazonMessageAddress {
  workspaceId: string;
  companyId: string;
  channelAccountId: string;
}

/** One buyer message whose words the vault already holds under `piiRef` (DP-5). */
export interface AmazonMessageInput {
  /** The id its record carries in the vault: a conversation that is here, or a new one. */
  conversationId: string;
  externalId: string;
  writtenAt: Date;
  orderId: string | null;
  piiRef: string;
  files: readonly {
    id: string;
    contentType: string;
    sizeBytes: number;
    state: 'clean' | 'infected' | 'scan_failed';
  }[];
  filesLeftOut: number;
}

/** The Amazon messages inbox in db-main (T-1803, CS-6): who, when and which order; never the text. */
export class AmazonInboxRepository {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  /** The account a token belongs to; undefined for an unknown one, or an archived account. */
  async address(token: string): Promise<AmazonMessageAddress | undefined> {
    const { rows } = await sql<{
      workspace_id: string;
      company_id: string;
      channel_account_id: string;
    }>`SELECT * FROM app.amazon_message_address(${token})`.execute(this.#db);
    const r = rows[0];
    return r === undefined
      ? undefined
      : {
          workspaceId: r.workspace_id,
          companyId: r.company_id,
          channelAccountId: r.channel_account_id,
        };
  }

  /** The mailbox was read to its end. */
  async mailboxRead(at: Date): Promise<void> {
    await sql`SELECT app.amazon_mailbox_read(${at})`.execute(this.#db);
  }

  /** Gives the account its address. Again: the token it has stays. Answers the token in force. */
  async start(
    ctx: TenantContext,
    account: { channelAccountId: string; companyId: string },
    token: string,
    now: Date,
  ): Promise<string> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await sql`INSERT INTO app.amazon_message_accounts
                       (workspace_id, channel_account_id, company_id, token, created_at)
                VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                        ${account.companyId}::uuid, ${token}, ${now})
                ON CONFLICT (workspace_id, channel_account_id) DO NOTHING`.execute(trx);
      const { rows } = await sql<{ token: string }>`
        SELECT token FROM app.amazon_message_accounts
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${account.channelAccountId}::uuid`.execute(trx);
      const kept = rows[0]?.token;
      if (kept === undefined) throw new Error('the address was not stored');
      return kept;
    });
  }

  /** Whether this email's message is here, and which of the orders it names are the account's. */
  async look(
    ctx: TenantContext,
    channelAccountId: string,
    externalId: string,
    orderRefs: readonly string[],
  ): Promise<{ known: boolean; orders: Map<string, string> }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const known = await this.#known(trx, ctx, channelAccountId, externalId);
      const { rows } = await sql<{ ref: string; id: string }>`
        SELECT external_order_id AS ref, id FROM app.orders
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid
           AND external_order_id = ANY (${sql.val(orderRefs)}::text[])`.execute(trx);
      return { known, orders: new Map(rows.map((r) => [r.ref, r.id])) };
    });
  }

  async #known(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    channelAccountId: string,
    externalId: string,
  ): Promise<boolean> {
    const { rows } = await sql`
      SELECT 1 FROM app.amazon_messages
       WHERE workspace_id = ${ctx.workspaceId}::uuid
         AND channel_account_id = ${channelAccountId}::uuid
         AND external_id = ${externalId}`.execute(trx);
    return rows.length > 0;
  }

  /**
   * CS-6: which of a buyer's conversations a message belongs to: the one about its order, else the
   * newest about no order. One that names no order goes to the newest. A conversation whose words
   * have gone takes no more: undefined starts a new one.
   */
  async pick(
    ctx: TenantContext,
    channelAccountId: string,
    candidates: readonly string[],
    orderId: string | null,
  ): Promise<string | undefined> {
    if (candidates.length === 0) return undefined;
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ id: string }>`
        SELECT v.id FROM app.amazon_conversations v
         WHERE v.workspace_id = ${ctx.workspaceId}::uuid
           AND v.channel_account_id = ${channelAccountId}::uuid
           AND v.id = ANY (${sql.val(candidates)}::uuid[])
           AND (${orderId}::uuid IS NULL OR v.order_id IS NULL OR v.order_id = ${orderId}::uuid)
           AND EXISTS (SELECT 1 FROM app.amazon_messages m
                        WHERE m.workspace_id = v.workspace_id AND m.conversation_id = v.id)
         ORDER BY (${orderId}::uuid IS NOT NULL AND v.order_id IS NOT NULL) DESC,
                  v.last_message_at DESC, v.id
         LIMIT 1`.execute(trx),
    );
    return rows[0]?.id;
  }

  /** One buyer message, once per email. `false`: it was here already, and nothing changed. */
  async store(
    ctx: TenantContext,
    account: { channelAccountId: string; companyId: string },
    m: AmazonMessageInput,
    now: Date,
  ): Promise<boolean> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      // Two readers of the mailbox, should there ever be two, store an email one after the other.
      await sql`SELECT pg_advisory_xact_lock(
                         hashtextextended(${`amazon_messages:${account.channelAccountId}`}, 0))`.execute(
        trx,
      );
      if (await this.#known(trx, ctx, account.channelAccountId, m.externalId)) return false;
      // An email that came late never moves the conversation back.
      await sql`
        INSERT INTO app.amazon_conversations AS v
               (workspace_id, id, origin, channel_account_id, company_id, order_id, last_message_at,
                last_message_from, unread, done, waiting_since, created_at, updated_at)
        VALUES (${ctx.workspaceId}::uuid, ${m.conversationId}::uuid, 'amazon',
                ${account.channelAccountId}::uuid, ${account.companyId}::uuid, ${m.orderId}::uuid,
                ${m.writtenAt}, 'buyer', 1, false, ${m.writtenAt}, ${now}, ${now})
        ON CONFLICT (workspace_id, id) DO UPDATE
          SET order_id = coalesce(v.order_id, excluded.order_id),
              last_message_from = CASE WHEN excluded.last_message_at >= v.last_message_at
                                       THEN 'buyer' ELSE v.last_message_from END,
              waiting_since = CASE WHEN v.done THEN excluded.last_message_at
                                   WHEN excluded.last_message_at >= v.last_message_at
                                     OR v.waiting_since IS NOT NULL
                                   THEN least(v.waiting_since, excluded.last_message_at) END,
              last_message_at = greatest(v.last_message_at, excluded.last_message_at),
              unread = v.unread + 1, done = false, updated_at = excluded.updated_at`.execute(trx);
      const id = randomUUID();
      await sql`
        INSERT INTO app.amazon_messages
               (workspace_id, id, origin, channel_account_id, company_id, conversation_id,
                external_id, sender, written_at, files_left_out, pii_ref)
        VALUES (${ctx.workspaceId}::uuid, ${id}::uuid, 'amazon', ${account.channelAccountId}::uuid,
                ${account.companyId}::uuid, ${m.conversationId}::uuid, ${m.externalId}, 'buyer',
                ${m.writtenAt}, ${m.filesLeftOut}, ${m.piiRef}::uuid)`.execute(trx);
      if (m.files.length > 0) {
        await sql`
          INSERT INTO app.amazon_message_files
                 (workspace_id, id, company_id, message_id, position, content_type, size_bytes, state)
          SELECT ${ctx.workspaceId}::uuid, x.id, ${account.companyId}::uuid, ${id}::uuid,
                 x.position - 1, x.content_type, x.size_bytes, x.state
            FROM unnest(${sql.val(m.files.map((f) => f.id))}::uuid[],
                        ${sql.val(m.files.map((f) => f.contentType))}::text[],
                        ${sql.val(m.files.map((f) => f.sizeBytes))}::bigint[],
                        ${sql.val(m.files.map((f) => f.state))}::text[])
                 WITH ORDINALITY AS x (id, content_type, size_bytes, state, position)`.execute(trx);
      }
      await sql`UPDATE app.amazon_message_accounts
                   SET last_received_at = greatest(last_received_at, ${m.writtenAt})
                 WHERE workspace_id = ${ctx.workspaceId}::uuid
                   AND channel_account_id = ${account.channelAccountId}::uuid`.execute(trx);
      return true;
    });
  }

  /** CS-6: a conversation's vault records by the time they go; none once the text has gone. */
  async activity(
    ctx: TenantContext,
    conversationId: string,
  ): Promise<{ piiRefs: string[]; deleteAfter: Date }[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ pii_ref: string; written_at: Date; last_message_at: Date }>`
        SELECT m.pii_ref, m.written_at, v.last_message_at
          FROM app.amazon_conversations v
          JOIN app.amazon_messages m
            ON m.workspace_id = v.workspace_id AND m.conversation_id = v.id
         WHERE v.workspace_id = ${ctx.workspaceId}::uuid AND v.id = ${conversationId}::uuid
         ORDER BY m.written_at, m.id`.execute(trx),
    );
    const last = rows[0]?.last_message_at;
    return last === undefined
      ? []
      : expiryGroups(
          rows.map((r) => ({ piiRef: r.pii_ref, writtenAt: r.written_at })),
          last,
        );
  }
}

/**
 * CS-6, DP-5: messages whose text a deletion run removed go with it, and their files' rows. One that
 * still has messages says that older ones went (the 90 days, ADR-110); one with none waits for no
 * answer and has nothing unread.
 */
export async function forgetAmazonMessages(
  trx: Transaction<MainDb>,
  ctx: TenantContext,
  piiRefs: readonly string[],
): Promise<void> {
  await sql`
    WITH gone AS (
      DELETE FROM app.amazon_messages
       WHERE workspace_id = ${ctx.workspaceId}::uuid
         AND pii_ref = ANY (${sql.val(piiRefs)}::uuid[])
      RETURNING conversation_id),
    touched AS (
      SELECT g.conversation_id AS id, EXISTS (
               SELECT 1 FROM app.amazon_messages m
                WHERE m.workspace_id = ${ctx.workspaceId}::uuid
                  AND m.conversation_id = g.conversation_id
                  AND m.pii_ref <> ALL (${sql.val(piiRefs)}::uuid[])) AS goes_on
        FROM (SELECT DISTINCT conversation_id FROM gone) g)
    UPDATE app.amazon_conversations v
       SET older_deleted = t.goes_on,
           unread = CASE WHEN t.goes_on THEN v.unread ELSE 0 END,
           waiting_since = CASE WHEN t.goes_on THEN v.waiting_since END
      FROM touched t
     WHERE v.workspace_id = ${ctx.workspaceId}::uuid AND v.id = t.id`.execute(trx);
}
