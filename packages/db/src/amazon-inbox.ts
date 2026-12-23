import { randomUUID } from 'node:crypto';
import { messageTextExpiry, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type Transaction } from 'kysely';
import { expiryGroups } from './message-expiry.ts';
import type { NewOutboundWrite } from './outbound.ts';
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

export interface AmazonInboxFilter {
  companyId?: string | undefined;
  channelAccountId?: string | undefined;
  view: 'open' | 'unread' | 'done';
}

export interface AmazonConversationRow {
  id: string;
  channelAccountId: string;
  companyId: string;
  /** The newest message's vault record, for the buyer's mask; null once the content is deleted. */
  buyerRef: string | null;
  orderId: string | null;
  orderRef: string | null;
  lastMessageAt: Date;
  lastMessageFrom: 'buyer' | 'seller';
  unread: number;
  done: boolean;
  /** The first buyer message nobody answered yet. */
  waitingSince: Date | null;
  olderDeleted: boolean;
}

export interface AmazonFileRow {
  id: string;
  /** Its place in the list of names the vault keeps. */
  position: number;
  contentType: string;
  sizeBytes: number;
  state: 'clean' | 'infected' | 'scan_failed';
}

export interface AmazonMessageRow {
  id: string;
  sender: 'buyer' | 'seller';
  sentByName: string | null;
  writtenAt: Date;
  filesLeftOut: number;
  piiRef: string;
  state: 'sending' | 'sent' | 'failed';
  files: AmazonFileRow[];
}

/** How an account's address stands. */
export interface AmazonMessagingRow {
  companyId: string;
  token: string | null;
  lastReceivedAt: Date | null;
  test: { state: 'sending' | 'arrived' | 'failed'; sentAt: Date } | null;
}

interface ConversationSqlRow {
  id: string;
  channel_account_id: string;
  company_id: string;
  buyer_ref: string | null;
  order_id: string | null;
  order_ref: string | null;
  last_message_at: Date;
  last_message_from: 'buyer' | 'seller';
  unread: string;
  done: boolean;
  waiting_since: Date | null;
  older_deleted: boolean;
}

interface MessageSqlRow {
  id: string;
  sender: 'buyer' | 'seller';
  sent_by_name: string | null;
  written_at: Date;
  files_left_out: string;
  pii_ref: string;
  state: AmazonMessageRow['state'];
  files: {
    id: string;
    position: number;
    content_type: string;
    size_bytes: number;
    state: AmazonFileRow['state'];
  }[];
}

const conversationRow = (r: ConversationSqlRow): AmazonConversationRow => ({
  id: r.id,
  channelAccountId: r.channel_account_id,
  companyId: r.company_id,
  buyerRef: r.buyer_ref,
  orderId: r.order_id,
  orderRef: r.order_ref,
  lastMessageAt: r.last_message_at,
  lastMessageFrom: r.last_message_from,
  unread: Number(r.unread),
  done: r.done,
  waitingSince: r.waiting_since,
  olderDeleted: r.older_deleted,
});

const messageRow = (r: MessageSqlRow): AmazonMessageRow => ({
  id: r.id,
  sender: r.sender,
  sentByName: r.sent_by_name,
  writtenAt: r.written_at,
  filesLeftOut: Number(r.files_left_out),
  piiRef: r.pii_ref,
  state: r.state,
  files: r.files.map((f) => ({
    id: f.id,
    position: f.position,
    contentType: f.content_type,
    sizeBytes: f.size_bytes,
    state: f.state,
  })),
});

/** An order row is company-scoped, so another company's order reads as none. */
const CONVERSATION = sql`
  SELECT v.id, v.channel_account_id, v.company_id, v.last_message_at, v.last_message_from, v.unread,
         v.done, v.waiting_since, v.older_deleted, o.id AS order_id,
         o.external_order_id AS order_ref,
         (SELECT m.pii_ref FROM app.amazon_messages m
           WHERE m.workspace_id = v.workspace_id AND m.conversation_id = v.id
           ORDER BY m.written_at DESC, m.id LIMIT 1) AS buyer_ref
    FROM app.amazon_conversations v
    LEFT JOIN app.orders o ON o.workspace_id = v.workspace_id AND o.id = v.order_id`;

const MESSAGE = sql`
  SELECT m.id, m.sender, u.name AS sent_by_name, m.written_at, m.files_left_out, m.pii_ref, m.state,
         (SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'position', f.position,
                   'content_type', f.content_type, 'size_bytes', f.size_bytes, 'state', f.state)
                   ORDER BY f.position), '[]')
            FROM app.amazon_message_files f
           WHERE f.workspace_id = m.workspace_id AND f.message_id = m.id) AS files
    FROM app.amazon_messages m
    LEFT JOIN app.users u ON u.id = m.sent_by`;

/** A test email on its way: another click sends no second one. */
const TEST_AGAIN_MS = 2 * 60_000;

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

  // ---- What a user sees and does -----------------------------------------------------------------

  /** CS-6: one page of a view, newest first; each view's count, up to `countUpTo`. */
  async list(
    ctx: TenantContext,
    filter: AmazonInboxFilter,
    page: { offset: number; limit: number },
    countUpTo: number,
  ): Promise<{
    items: AmazonConversationRow[];
    views: Record<AmazonInboxFilter['view'], number>;
    updatedAt: Date | null;
  }> {
    const view = {
      open: sql`NOT v.done`,
      unread: sql`NOT v.done AND v.unread > 0`,
      done: sql`v.done`,
    };
    const shown = sql`v.workspace_id = ${ctx.workspaceId}::uuid AND v.channel_account_id IN (
      SELECT a.id FROM app.channel_accounts a
       WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.provider = 'amazon'
         AND a.archived_at IS NULL
         AND (${filter.companyId ?? null}::uuid IS NULL
              OR a.company_id = ${filter.companyId ?? null}::uuid)
         AND (${filter.channelAccountId ?? null}::uuid IS NULL
              OR a.id = ${filter.channelAccountId ?? null}::uuid))`;
    const count = (which: AmazonInboxFilter['view']) => sql`
      (SELECT count(*) FROM (SELECT 1 FROM app.amazon_conversations v
                              WHERE ${shown} AND ${view[which]} LIMIT ${countUpTo}) x)`;
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<ConversationSqlRow>`
        ${CONVERSATION} WHERE ${shown} AND ${view[filter.view]}
         ORDER BY v.last_message_at DESC, v.id
         LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: counts } = await sql<
        Record<AmazonInboxFilter['view'], string> & { read_at: Date | null }
      >`
        SELECT ${count('open')} AS open, ${count('unread')} AS unread, ${count('done')} AS done,
               app.amazon_mailbox_read_at() AS read_at`.execute(trx);
      const n = counts[0];
      return {
        items: rows.map(conversationRow),
        views: {
          open: Number(n?.open ?? 0),
          unread: Number(n?.unread ?? 0),
          done: Number(n?.done ?? 0),
        },
        updatedAt: n?.read_at ?? null,
      };
    });
  }

  /** CS-6: one conversation and its newest `max` messages, oldest first. */
  async thread(
    ctx: TenantContext,
    id: string,
    max: number,
  ): Promise<
    | {
        conversation: AmazonConversationRow;
        messages: AmazonMessageRow[];
        deleteAfter: Date | null;
      }
    | undefined
  > {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const conversation = await this.#conversation(trx, ctx, id);
      if (conversation === undefined) return undefined;
      const { rows } = await sql<MessageSqlRow>`
        ${MESSAGE} WHERE m.workspace_id = ${ctx.workspaceId}::uuid
                     AND m.conversation_id = ${id}::uuid
         ORDER BY m.written_at DESC, m.id LIMIT ${max}`.execute(trx);
      return {
        conversation,
        messages: rows.reverse().map(messageRow),
        deleteAfter:
          rows.length === 0
            ? null
            : messageTextExpiry(conversation.lastMessageAt, conversation.lastMessageAt),
      };
    });
  }

  async #conversation(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    id: string,
  ): Promise<AmazonConversationRow | undefined> {
    const { rows } = await sql<ConversationSqlRow>`
      ${CONVERSATION} WHERE v.workspace_id = ${ctx.workspaceId}::uuid
                        AND v.id = ${id}::uuid`.execute(trx);
    return rows[0] === undefined ? undefined : conversationRow(rows[0]);
  }

  async #message(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    conversationId: string,
    clientRef: string,
  ): Promise<AmazonMessageRow | undefined> {
    const { rows } = await sql<MessageSqlRow>`
      ${MESSAGE} WHERE m.workspace_id = ${ctx.workspaceId}::uuid
                   AND m.conversation_id = ${conversationId}::uuid
                   AND m.client_ref = ${clientRef}::uuid`.execute(trx);
    return rows[0] === undefined ? undefined : messageRow(rows[0]);
  }

  /** The reply this `client_ref` already made: a resend answers it and stores no text again. */
  async reply(
    ctx: TenantContext,
    conversationId: string,
    clientRef: string,
  ): Promise<AmazonMessageRow | undefined> {
    return withTenantTransaction(this.#db, ctx, (trx) =>
      this.#message(trx, ctx, conversationId, clientRef),
    );
  }

  /** The websites of a company, which its replies may link to. */
  async sites(ctx: TenantContext, companyId: string): Promise<string[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ base_url: string }>`
        SELECT w.base_url FROM app.website_connections w
          JOIN app.channel_accounts a
            ON a.workspace_id = w.workspace_id AND a.id = w.channel_account_id
         WHERE w.workspace_id = ${ctx.workspaceId}::uuid AND w.company_id = ${companyId}::uuid
           AND a.archived_at IS NULL
         ORDER BY w.base_url`.execute(trx),
    );
    return rows.map((r) => r.base_url);
  }

  /**
   * CS-6: a reply whose text the vault holds, once per `client_ref`. `deleted`: the conversation's
   * text has gone, so it takes no reply. Undefined: not one the user may see.
   */
  async addReply(
    ctx: TenantContext,
    input: {
      conversationId: string;
      clientRef: string;
      piiRef: string;
      userId: string;
      at: Date;
    },
  ): Promise<{ created: boolean; message: AmazonMessageRow } | 'deleted' | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ account_id: string; company_id: string; present: boolean }>`
        SELECT v.channel_account_id AS account_id, v.company_id,
               EXISTS (SELECT 1 FROM app.amazon_messages m
                        WHERE m.workspace_id = v.workspace_id
                          AND m.conversation_id = v.id) AS present
          FROM app.amazon_conversations v
         WHERE v.workspace_id = ${ctx.workspaceId}::uuid AND v.id = ${input.conversationId}::uuid
           FOR UPDATE OF v`.execute(trx);
      const conversation = rows[0];
      if (conversation === undefined) return undefined;
      const before = await this.#message(trx, ctx, input.conversationId, input.clientRef);
      if (before !== undefined) return { created: false, message: before };
      if (!conversation.present) return 'deleted';
      await sql`
        INSERT INTO app.amazon_messages
               (workspace_id, id, origin, channel_account_id, company_id, conversation_id, sender,
                sent_by, written_at, pii_ref, state, client_ref)
        VALUES (${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, 'amazon',
                ${conversation.account_id}::uuid, ${conversation.company_id}::uuid,
                ${input.conversationId}::uuid, 'seller', ${input.userId}::uuid, ${input.at},
                ${input.piiRef}::uuid, 'sending', ${input.clientRef}::uuid)`.execute(trx);
      const message = await this.#message(trx, ctx, input.conversationId, input.clientRef);
      if (message === undefined) throw new Error('the reply was not stored');
      return { created: true, message };
    });
  }

  async setReplyWrite(ctx: TenantContext, messageId: string, writeId: string): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.amazon_messages SET write_id = ${writeId}::uuid
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${messageId}::uuid`.execute(trx),
    );
  }

  /**
   * Called right before a reply's email goes to the mail server. `false`: an earlier attempt got
   * this far and never said what became of it, so the email may have been sent.
   */
  async handOver(ctx: TenantContext, writeId: string, at: Date): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.amazon_messages SET handed_over_at = ${at}
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND write_id = ${writeId}::uuid
             AND state = 'sending' AND handed_over_at IS NULL
          RETURNING id`.execute(trx),
    );
    return rows.length > 0;
  }

  /** The mail server never took it: the next attempt may send it. */
  async handBack(ctx: TenantContext, writeId: string): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.amazon_messages SET handed_over_at = NULL
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND write_id = ${writeId}::uuid`.execute(trx),
    );
  }

  /** CS-6: read or unread, done or open again. Done waits for no answer; open again waits as before. */
  async update(
    ctx: TenantContext,
    id: string,
    set: { read?: boolean | undefined; done?: boolean | undefined },
    now: Date,
  ): Promise<AmazonConversationRow | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await sql`
        UPDATE app.amazon_conversations v
           SET unread = CASE ${set.read ?? null}::boolean
                          WHEN true THEN 0 WHEN false THEN greatest(v.unread, 1)
                          ELSE v.unread END,
               done = coalesce(${set.done ?? null}::boolean, v.done), updated_at = ${now}
         WHERE v.workspace_id = ${ctx.workspaceId}::uuid AND v.id = ${id}::uuid`.execute(trx);
      return this.#conversation(trx, ctx, id);
    });
  }

  /**
   * What became of a reply's write: sent, or failed. Sent, it answers what the buyer wrote before it;
   * a message that came while it was on its way still waits. Answers the conversation; undefined for
   * a write of something else.
   */
  async settled(ctx: TenantContext, writeId: string, now: Date): Promise<string | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: replies } = await sql<{
        id: string;
        conversation_id: string;
        written_at: Date;
        sent: boolean;
        sent_at: Date | null;
      }>`
        SELECT m.id, m.conversation_id, m.written_at, w.state = 'sent' AS sent,
               coalesce((w.result ->> 'sent_at')::timestamptz, w.sent_at) AS sent_at
          FROM app.amazon_messages m
          JOIN app.outbound_writes w ON w.workspace_id = m.workspace_id AND w.id = m.write_id
         WHERE m.workspace_id = ${ctx.workspaceId}::uuid AND m.write_id = ${writeId}::uuid
           AND m.state = 'sending' AND w.state IN ('sent', 'failed', 'cancelled')`.execute(trx);
      const reply = replies[0];
      if (reply === undefined) return undefined;
      // The conversation first, as a new message does, so the two never wait for each other.
      await sql`SELECT 1 FROM app.amazon_conversations
                 WHERE workspace_id = ${ctx.workspaceId}::uuid
                   AND id = ${reply.conversation_id}::uuid FOR UPDATE`.execute(trx);
      const at = reply.sent ? (reply.sent_at ?? now) : reply.written_at;
      await sql`UPDATE app.amazon_messages
                   SET state = ${reply.sent ? 'sent' : 'failed'}, written_at = ${at}
                 WHERE workspace_id = ${ctx.workspaceId}::uuid
                   AND id = ${reply.id}::uuid`.execute(trx);
      if (reply.sent) {
        await sql`
          UPDATE app.amazon_conversations v
             SET last_message_at = greatest(v.last_message_at, ${at}), updated_at = ${now},
                 last_message_from = CASE WHEN w.since IS NULL THEN 'seller' ELSE 'buyer' END,
                 waiting_since = w.since
            FROM (SELECT min(m.written_at) AS since FROM app.amazon_messages m
                   WHERE m.workspace_id = ${ctx.workspaceId}::uuid
                     AND m.conversation_id = ${reply.conversation_id}::uuid
                     AND m.sender = 'buyer' AND m.written_at > ${reply.written_at}) w
           WHERE v.workspace_id = ${ctx.workspaceId}::uuid
             AND v.id = ${reply.conversation_id}::uuid`.execute(trx);
      }
      return reply.conversation_id;
    });
  }

  /** One file of a conversation, and the vault record it is under. */
  async file(
    ctx: TenantContext,
    conversationId: string,
    fileId: string,
  ): Promise<(AmazonFileRow & { piiRef: string }) | undefined> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<MessageSqlRow>`
        ${MESSAGE} WHERE m.workspace_id = ${ctx.workspaceId}::uuid
                     AND m.conversation_id = ${conversationId}::uuid
                     AND m.id = (SELECT f.message_id FROM app.amazon_message_files f
                                  WHERE f.workspace_id = ${ctx.workspaceId}::uuid
                                    AND f.id = ${fileId}::uuid)`.execute(trx),
    );
    const message = rows[0] === undefined ? undefined : messageRow(rows[0]);
    const file = message?.files.find((f) => f.id === fileId);
    return message === undefined || file === undefined
      ? undefined
      : { ...file, piiRef: message.piiRef };
  }

  // ---- Setting it up -----------------------------------------------------------------------------

  /** An Amazon account's address and how it stands; undefined for one the user may not see. */
  async messaging(
    ctx: TenantContext,
    channelAccountId: string,
  ): Promise<AmazonMessagingRow | undefined> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        company_id: string;
        token: string | null;
        last_received_at: Date | null;
        test_state: 'sending' | 'arrived' | 'failed' | null;
        test_sent_at: Date | null;
      }>`
        SELECT a.company_id, s.token, s.last_received_at, s.test_state, s.test_sent_at
          FROM app.channel_accounts a
          LEFT JOIN app.amazon_message_accounts s
            ON s.workspace_id = a.workspace_id AND s.channel_account_id = a.id
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.id = ${channelAccountId}::uuid
           AND a.provider = 'amazon' AND a.archived_at IS NULL`.execute(trx),
    );
    const r = rows[0];
    return r === undefined
      ? undefined
      : {
          companyId: r.company_id,
          token: r.token,
          lastReceivedAt: r.last_received_at,
          test:
            r.test_state === null || r.test_sent_at === null
              ? null
              : { state: r.test_state, sentAt: r.test_sent_at },
        };
  }

  /** A new test email under this id. `false`: one is on its way, or the account has no address. */
  async startTest(
    ctx: TenantContext,
    channelAccountId: string,
    testId: string,
    now: Date,
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.amazon_message_accounts
             SET test_id = ${testId}::uuid, test_state = 'sending', test_sent_at = ${now}
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND (test_state IS DISTINCT FROM 'sending'
                  OR test_sent_at <= ${new Date(now.getTime() - TEST_AGAIN_MS)})
          RETURNING test_id`.execute(trx),
    );
    return rows.length > 0;
  }

  /** The token to send this test to; undefined once a newer test replaced it, or it has ended. */
  async testAddress(
    ctx: TenantContext,
    channelAccountId: string,
    testId: string,
  ): Promise<string | undefined> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ token: string }>`
        SELECT token FROM app.amazon_message_accounts
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid AND test_id = ${testId}::uuid
           AND test_state = 'sending'`.execute(trx),
    );
    return rows[0]?.token;
  }

  /** What became of a test email. `false`: this account has no such test. */
  async endTest(
    ctx: TenantContext,
    channelAccountId: string,
    testId: string,
    state: 'arrived' | 'failed',
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.amazon_message_accounts
             SET test_state = CASE WHEN test_state = 'arrived' THEN 'arrived' ELSE ${state} END
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid AND test_id = ${testId}::uuid
          RETURNING test_id`.execute(trx),
    );
    return rows.length > 0;
  }
}

/** CS-6: the write that sends a reply: IDs only, its text and address are in the vault (7a). */
export function amazonReplyWrite(
  conversation: Pick<AmazonConversationRow, 'id' | 'channelAccountId'>,
  message: Pick<AmazonMessageRow, 'id' | 'piiRef'>,
): NewOutboundWrite {
  return {
    channelAccountId: conversation.channelAccountId,
    provider: 'amazon',
    operation: 'amazon.message_reply',
    urgent: true,
    idempotencyKey: `amazon.message_reply:${message.id}`,
    payload: { conversation_id: conversation.id, pii_ref: message.piiRef },
  };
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
