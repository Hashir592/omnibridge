import { randomUUID } from 'node:crypto';
import { messageTextExpiry, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { NewOutboundWrite } from './outbound.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

export interface EbayAccountRef {
  channelAccountId: string;
  companyId: string;
}

/** A conversation as eBay has it now. */
export interface EbayConversationInput {
  /** The id its messages carry in the vault; a new one when left out. */
  id?: string;
  externalId: string;
  itemId: string | null;
  unread: number;
  archived: boolean;
  lastMessageAt: Date;
  lastMessageFrom: 'buyer' | 'seller';
  /** eBay has older messages than the ones read. */
  olderOnEbay: boolean;
  /** Nothing up to then may be kept: the vault refused a deleted buyer (AT-10). */
  deletedThrough?: Date;
}

/** One message whose text and buyer the vault already holds under `piiRef` (DP-5). */
export interface EbayMessageInput {
  externalId: string;
  sender: 'buyer' | 'seller';
  writtenAt: Date;
  attachments: number;
  piiRef: string;
}

export interface EbayInboxFilter {
  companyId?: string | undefined;
  channelAccountId?: string | undefined;
  view: 'open' | 'unread' | 'archived';
}

export interface EbayConversationRow {
  id: string;
  /** eBay's ID. */
  externalId: string;
  channelAccountId: string;
  companyId: string;
  /** The newest message's vault record, for the buyer's mask; null once the content is deleted. */
  buyerRef: string | null;
  itemId: string | null;
  itemTitle: string | null;
  orderId: string | null;
  orderRef: string | null;
  lastMessageAt: Date;
  lastMessageFrom: 'buyer' | 'seller';
  unread: number;
  archived: boolean;
  olderOnEbay: boolean;
}

export type EbayMessageState = 'sending' | 'sent' | 'failed';

export interface EbayMessageRow {
  id: string;
  sender: 'buyer' | 'seller';
  sentByName: string | null;
  writtenAt: Date;
  attachments: number;
  piiRef: string;
  state: EbayMessageState;
}

export interface ReplyTemplate {
  id: string;
  name: string;
  text: string;
}

/** What a user changes on a conversation; each goes to eBay as its own write. */
export type EbayConversationChange = 'read' | 'archived';

interface ConversationSqlRow {
  id: string;
  external_id: string;
  channel_account_id: string;
  company_id: string;
  buyer_ref: string | null;
  item_id: string | null;
  item_title: string | null;
  order_id: string | null;
  order_ref: string | null;
  last_message_at: Date;
  last_message_from: 'buyer' | 'seller';
  unread: string;
  archived: boolean;
  older_on_ebay: boolean;
}

interface MessageSqlRow {
  id: string;
  sender: 'buyer' | 'seller';
  sent_by_name: string | null;
  written_at: Date;
  attachments: string;
  pii_ref: string;
  state: EbayMessageState;
}

const conversationRow = (r: ConversationSqlRow): EbayConversationRow => ({
  id: r.id,
  externalId: r.external_id,
  channelAccountId: r.channel_account_id,
  companyId: r.company_id,
  buyerRef: r.buyer_ref,
  itemId: r.item_id,
  itemTitle: r.item_title,
  orderId: r.order_id,
  orderRef: r.order_ref,
  lastMessageAt: r.last_message_at,
  lastMessageFrom: r.last_message_from,
  unread: Number(r.unread),
  archived: r.archived,
  olderOnEbay: r.older_on_ebay,
});

const messageRow = (r: MessageSqlRow): EbayMessageRow => ({
  id: r.id,
  sender: r.sender,
  sentByName: r.sent_by_name,
  writtenAt: r.written_at,
  attachments: Number(r.attachments),
  piiRef: r.pii_ref,
  state: r.state,
});

/**
 * An order row is company-scoped, so another company's order reads as none. A listing sold in
 * several variations has a row for each, all with eBay's one title.
 */
const CONVERSATION = sql`
  SELECT v.id, v.external_id, v.channel_account_id, v.company_id, v.item_id, v.last_message_at,
         v.last_message_from, v.unread, v.archived, v.older_on_ebay,
         o.id AS order_id, o.external_order_id AS order_ref,
         (SELECT m.pii_ref FROM app.ebay_messages m
           WHERE m.workspace_id = v.workspace_id AND m.conversation_id = v.id
           ORDER BY m.written_at DESC, m.id LIMIT 1) AS buyer_ref,
         (SELECT l.title FROM app.listings l
           WHERE l.workspace_id = v.workspace_id AND l.channel_account_id = v.channel_account_id
             AND l.external_id = v.item_id
           ORDER BY l.last_seen_at DESC, l.id LIMIT 1) AS item_title
    FROM app.ebay_conversations v
    LEFT JOIN app.orders o ON o.workspace_id = v.workspace_id AND o.id = v.order_id`;

const MESSAGE = sql`
  SELECT m.id, m.sender, u.name AS sent_by_name, m.written_at, m.attachments, m.pii_ref, m.state
    FROM app.ebay_messages m
    LEFT JOIN app.users u ON u.id = m.sent_by`;

/** The eBay messages inbox in db-main (T-1502): who, when and what about; never the text (DP-5). */
export class EbayInboxRepository {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  // ---- Reading eBay (the worker) ---------------------------------------------------------------

  async account(
    ctx: TenantContext,
    channelAccountId: string,
  ): Promise<{ username: string | null; readAt: Date | null; fullAt: Date | null }> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ username: string | null; read_at: Date | null; full_at: Date | null }>`
        SELECT username, messages_read_at AS read_at, messages_full_at AS full_at
          FROM app.ebay_accounts
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid`.execute(trx),
    );
    const r = rows[0];
    return {
      username: r?.username ?? null,
      readAt: r?.read_at ?? null,
      fullAt: r?.full_at ?? null,
    };
  }

  /** The seller's own eBay username, which tells our messages from the buyer's. */
  async setUsername(ctx: TenantContext, account: EbayAccountRef, username: string): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`INSERT INTO app.ebay_accounts (workspace_id, channel_account_id, company_id, username)
          VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                  ${account.companyId}::uuid, ${username})
          ON CONFLICT (workspace_id, channel_account_id)
          DO UPDATE SET username = excluded.username`.execute(trx),
    );
  }

  /** HLT-5: every conversation up to `at` is here. `full`: the read covered all 30 days. */
  async read(ctx: TenantContext, account: EbayAccountRef, at: Date, full: boolean): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`INSERT INTO app.ebay_accounts (workspace_id, channel_account_id, company_id,
                                         messages_read_at, messages_full_at)
          VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                  ${account.companyId}::uuid, ${at}, ${full ? at : null})
          ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
            SET messages_read_at = excluded.messages_read_at,
                messages_full_at = coalesce(excluded.messages_full_at,
                                            ebay_accounts.messages_full_at)`.execute(trx),
    );
  }

  /**
   * What is here of these conversations: whether their newest message is stored, and up to when
   * the text was deleted. One with nothing new, or nothing newer than that, is not fetched.
   */
  async known(
    ctx: TenantContext,
    channelAccountId: string,
    conversations: readonly { externalId: string; latestId: string }[],
  ): Promise<Map<string, { id: string; deletedThrough: Date | null; stored: boolean }>> {
    if (conversations.length === 0) return new Map();
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ external_id: string; id: string; deleted_through: Date | null; stored: boolean }>`
        SELECT v.external_id, v.id, v.deleted_through,
               EXISTS (SELECT 1 FROM app.ebay_messages m
                        WHERE m.workspace_id = v.workspace_id AND m.conversation_id = v.id
                          AND m.external_id = x.latest_id) AS stored
          FROM unnest(${sql.val(conversations.map((c) => c.externalId))}::text[],
                      ${sql.val(conversations.map((c) => c.latestId))}::text[])
               AS x (external_id, latest_id)
          JOIN app.ebay_conversations v
            ON v.workspace_id = ${ctx.workspaceId}::uuid
           AND v.channel_account_id = ${channelAccountId}::uuid
           AND v.external_id = x.external_id`.execute(trx),
    );
    return new Map(
      rows.map((r) => [
        r.external_id,
        { id: r.id, deletedThrough: r.deleted_through, stored: r.stored },
      ]),
    );
  }

  /**
   * Which of these messages are not here yet, so only their text goes to the vault. While a reply
   * of ours is on its way, the seller's messages wait: eBay may already show that reply.
   */
  async missing(
    ctx: TenantContext,
    conversationId: string,
    messages: readonly { externalId: string; sender: 'buyer' | 'seller' }[],
  ): Promise<Set<string>> {
    return withTenantTransaction(this.#db, ctx, (trx) =>
      this.#missing(trx, ctx, conversationId, messages),
    );
  }

  /** Which of eBay's message IDs are stored for this conversation. */
  async storedIds(
    ctx: TenantContext,
    conversationId: string,
    externalIds: readonly string[],
  ): Promise<Set<string>> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ external_id: string }>`
        SELECT external_id FROM app.ebay_messages
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND conversation_id = ${conversationId}::uuid
           AND external_id = ANY (${sql.val(externalIds)}::text[])`.execute(trx),
    );
    return new Set(rows.map((r) => r.external_id));
  }

  async #missing(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    conversationId: string,
    messages: readonly { externalId: string; sender: 'buyer' | 'seller' }[],
  ): Promise<Set<string>> {
    const { rows } = await sql<{ external_id: string | null; state: EbayMessageState }>`
      SELECT external_id, state FROM app.ebay_messages
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND conversation_id = ${conversationId}::uuid
         AND (state = 'sending'
              OR external_id = ANY (${sql.val(messages.map((m) => m.externalId))}::text[]))`.execute(
      trx,
    );
    const here = new Set(rows.map((r) => r.external_id));
    const sending = rows.some((r) => r.state === 'sending');
    return new Set(
      messages
        .filter((m) => !here.has(m.externalId) && !(sending && m.sender === 'seller'))
        .map((m) => m.externalId),
    );
  }

  /**
   * One conversation as eBay has it, with messages the vault already took. A message that is here,
   * or not newer than the deleted text, is left out (CS-2). `news` counts the buyer's new ones.
   */
  async store(
    ctx: TenantContext,
    account: EbayAccountRef,
    input: EbayConversationInput,
    messages: readonly EbayMessageInput[],
    now: Date,
  ): Promise<{ id: string; created: boolean; news: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const newId = input.id ?? randomUUID();
      const { rows } = await sql<{ id: string; deleted_through: Date | null; created: boolean }>`
        INSERT INTO app.ebay_conversations AS v
               (workspace_id, id, origin, channel_account_id, company_id, external_id, item_id,
                last_message_at, last_message_from, unread, archived, older_on_ebay,
                deleted_through, created_at, updated_at)
        VALUES (${ctx.workspaceId}::uuid, ${newId}::uuid, 'ebay', ${account.channelAccountId}::uuid,
                ${account.companyId}::uuid, ${input.externalId}, ${input.itemId},
                ${input.lastMessageAt}, ${input.lastMessageFrom}, ${input.unread},
                ${input.archived}, ${input.olderOnEbay}, ${input.deletedThrough ?? null},
                ${now}, ${now})
        ON CONFLICT (workspace_id, channel_account_id, external_id) DO UPDATE
          SET item_id = coalesce(excluded.item_id, v.item_id),
              last_message_from = CASE WHEN excluded.last_message_at >= v.last_message_at
                                       THEN excluded.last_message_from
                                       ELSE v.last_message_from END,
              last_message_at = greatest(v.last_message_at, excluded.last_message_at),
              unread = CASE WHEN v.read_write_id IS NULL THEN excluded.unread ELSE v.unread END,
              archived = CASE WHEN v.archive_write_id IS NULL THEN excluded.archived
                              ELSE v.archived END,
              older_on_ebay = v.older_on_ebay OR excluded.older_on_ebay,
              deleted_through = greatest(v.deleted_through, excluded.deleted_through),
              updated_at = excluded.updated_at
        RETURNING v.id, v.deleted_through, v.xmax = 0 AS created`.execute(trx);
      const row = rows[0];
      if (row === undefined) throw new Error('the conversation was not stored');
      const { id, deleted_through: gone, created } = row;
      const live = messages.filter((m) => gone === null || m.writtenAt > gone);
      if (live.length < messages.length) {
        await sql`UPDATE app.ebay_conversations SET older_on_ebay = true
                   WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      }
      const missing = await this.#missing(trx, ctx, id, live);
      const add = live.filter((m) => missing.has(m.externalId));
      if (add.length === 0) return { id, created, news: 0 };
      const { rows: stored } = await sql<{ sender: string }>`
        INSERT INTO app.ebay_messages
               (workspace_id, id, origin, channel_account_id, company_id, conversation_id,
                external_id, sender, written_at, attachments, pii_ref)
        SELECT ${ctx.workspaceId}::uuid, x.id, 'ebay', ${account.channelAccountId}::uuid,
               ${account.companyId}::uuid, ${id}::uuid,
               x.external_id, x.sender, x.written_at, x.attachments, x.pii_ref
          FROM unnest(${sql.val(add.map(() => randomUUID()))}::uuid[],
                      ${sql.val(add.map((m) => m.externalId))}::text[],
                      ${sql.val(add.map((m) => m.sender))}::text[],
                      ${sql.val(add.map((m) => m.writtenAt.toISOString()))}::timestamptz[],
                      ${sql.val(add.map((m) => m.attachments))}::bigint[],
                      ${sql.val(add.map((m) => m.piiRef))}::uuid[])
               AS x (id, external_id, sender, written_at, attachments, pii_ref)
        ON CONFLICT ON CONSTRAINT ebay_messages_external DO NOTHING
        RETURNING sender`.execute(trx);
      return {
        id,
        created,
        news: stored.filter((m) => m.sender === 'buyer').length,
      };
    });
  }

  /**
   * CS-1: read and archived as eBay has them, except where a change made here is on its way.
   * Answers the conversations that need no notice any more: read or archived now.
   */
  async setStates(
    ctx: TenantContext,
    channelAccountId: string,
    states: readonly { externalId: string; unread: number; archived: boolean }[],
    now: Date,
  ): Promise<string[]> {
    if (states.length === 0) return [];
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ id: string; done: boolean }>`
          UPDATE app.ebay_conversations v
             SET unread = CASE WHEN v.read_write_id IS NULL THEN x.unread ELSE v.unread END,
                 archived = CASE WHEN v.archive_write_id IS NULL THEN x.archived
                                 ELSE v.archived END,
                 updated_at = ${now}
            FROM unnest(${sql.val(states.map((s) => s.externalId))}::text[],
                        ${sql.val(states.map((s) => s.unread))}::bigint[],
                        ${sql.val(states.map((s) => s.archived))}::boolean[])
                 AS x (external_id, unread, archived)
           WHERE v.workspace_id = ${ctx.workspaceId}::uuid
             AND v.channel_account_id = ${channelAccountId}::uuid
             AND v.external_id = x.external_id
             AND (v.unread <> x.unread OR v.archived <> x.archived)
          RETURNING v.id, v.unread = 0 OR v.archived AS done`.execute(trx),
    );
    return rows.filter((r) => r.done).map((r) => r.id);
  }

  /** CS-2: a conversation's vault records by the time they go; none once the text has gone. */
  async activity(
    ctx: TenantContext,
    conversationId: string,
  ): Promise<{ piiRefs: string[]; deleteAfter: Date }[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ pii_ref: string; written_at: Date; last_message_at: Date }>`
        SELECT m.pii_ref, m.written_at, v.last_message_at
          FROM app.ebay_conversations v
          JOIN app.ebay_messages m
            ON m.workspace_id = v.workspace_id AND m.conversation_id = v.id
         WHERE v.workspace_id = ${ctx.workspaceId}::uuid AND v.id = ${conversationId}::uuid
         ORDER BY m.written_at, m.id`.execute(trx),
    );
    const byTime = new Map<number, string[]>();
    for (const r of rows) {
      const at = messageTextExpiry(r.written_at, r.last_message_at).getTime();
      byTime.set(at, [...(byTime.get(at) ?? []), r.pii_ref]);
    }
    return [...byTime].map(([at, piiRefs]) => ({ piiRefs, deleteAfter: new Date(at) }));
  }

  /**
   * CS-1: conversations about a listing with no order yet, each with the orders for that listing
   * that came in since it was last looked at, newest first. The vault says which is the buyer's.
   */
  async withoutOrder(
    ctx: TenantContext,
    channelAccountId: string,
    limit: number,
  ): Promise<{ id: string; piiRef: string; orders: { id: string; piiRef: string }[] }[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ id: string; pii_ref: string; orders: { id: string; piiRef: string }[] }>`
        SELECT v.id, m.pii_ref, c.orders
          FROM app.ebay_conversations v
          JOIN LATERAL (
            SELECT m.pii_ref FROM app.ebay_messages m
             WHERE m.workspace_id = v.workspace_id AND m.conversation_id = v.id
             ORDER BY m.written_at DESC, m.id LIMIT 1) m ON true
          JOIN LATERAL (
            SELECT jsonb_agg(jsonb_build_object('id', x.id, 'piiRef', x.pii_ref)
                             ORDER BY x.placed_at DESC, x.id) AS orders
              FROM (SELECT DISTINCT o.id, o.pii_ref, o.placed_at
                      FROM app.listings l
                      JOIN app.order_lines ol
                        ON ol.workspace_id = l.workspace_id AND ol.listing_id = l.id
                      JOIN app.orders o ON o.workspace_id = ol.workspace_id AND o.id = ol.order_id
                     WHERE l.workspace_id = v.workspace_id
                       AND l.channel_account_id = v.channel_account_id
                       AND l.external_id = v.item_id
                       AND o.channel_account_id = v.channel_account_id AND o.pii_ref IS NOT NULL
                       AND (v.order_checked_at IS NULL OR o.created_at > v.order_checked_at)
                     ORDER BY o.placed_at DESC, o.id LIMIT 500) x) c ON c.orders IS NOT NULL
         WHERE v.workspace_id = ${ctx.workspaceId}::uuid
           AND v.channel_account_id = ${channelAccountId}::uuid
           AND v.item_id IS NOT NULL AND v.order_id IS NULL
         ORDER BY v.last_message_at DESC, v.id LIMIT ${limit}`.execute(trx),
    );
    return rows.map((r) => ({ id: r.id, piiRef: r.pii_ref, orders: r.orders }));
  }

  /** The order found, or none among those that existed at `checkedAt`. */
  async linkOrder(
    ctx: TenantContext,
    conversationId: string,
    orderId: string | null,
    checkedAt: Date,
  ): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ebay_conversations
             SET order_id = ${orderId}::uuid, order_checked_at = ${checkedAt}
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND id = ${conversationId}::uuid`.execute(trx),
    );
  }

  // ---- The inbox (the web app) -----------------------------------------------------------------

  /** CS-1: one page of a view, newest first, with the count of every view and the data's age. */
  async list(
    ctx: TenantContext,
    filter: EbayInboxFilter,
    page: { offset: number; limit: number },
    countUpTo: number,
  ): Promise<{
    items: EbayConversationRow[];
    views: Record<EbayInboxFilter['view'], number>;
    updatedAt: Date | null;
  }> {
    const account = sql`
      a.workspace_id = ${ctx.workspaceId}::uuid AND a.provider = 'ebay' AND a.archived_at IS NULL
      AND (${filter.companyId ?? null}::uuid IS NULL
           OR a.company_id = ${filter.companyId ?? null}::uuid)
      AND (${filter.channelAccountId ?? null}::uuid IS NULL
           OR a.id = ${filter.channelAccountId ?? null}::uuid)`;
    const view = {
      open: sql`NOT v.archived`,
      unread: sql`NOT v.archived AND v.unread > 0`,
      archived: sql`v.archived`,
    };
    const shown = sql`v.workspace_id = ${ctx.workspaceId}::uuid AND v.channel_account_id IN (
      SELECT a.id FROM app.channel_accounts a WHERE ${account})`;
    const count = (which: EbayInboxFilter['view']) => sql`
      (SELECT count(*) FROM (SELECT 1 FROM app.ebay_conversations v
                              WHERE ${shown} AND ${view[which]} LIMIT ${countUpTo}) x)`;
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<ConversationSqlRow>`
        ${CONVERSATION} WHERE ${shown} AND ${view[filter.view]}
         ORDER BY v.last_message_at DESC, v.id
         LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: counts } = await sql<Record<EbayInboxFilter['view'], string>>`
        SELECT ${count('open')} AS open, ${count('unread')} AS unread,
               ${count('archived')} AS archived`.execute(trx);
      const { rows: ages } = await sql<{ oldest: Date | null }>`
        SELECT CASE WHEN bool_and(e.messages_read_at IS NOT NULL)
                    THEN min(e.messages_read_at) END AS oldest
          FROM app.channel_accounts a
          LEFT JOIN app.ebay_accounts e
            ON e.workspace_id = a.workspace_id AND e.channel_account_id = a.id
         WHERE ${account}`.execute(trx);
      const n = counts[0];
      return {
        items: rows.map(conversationRow),
        views: {
          open: Number(n?.open ?? 0),
          unread: Number(n?.unread ?? 0),
          archived: Number(n?.archived ?? 0),
        },
        updatedAt: ages[0]?.oldest ?? null,
      };
    });
  }

  /** CS-1: one conversation and its newest `max` messages, oldest first. */
  async thread(
    ctx: TenantContext,
    id: string,
    max: number,
  ): Promise<
    | { conversation: EbayConversationRow; messages: EbayMessageRow[]; deleteAfter: Date | null }
    | undefined
  > {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const conversation = await this.#conversation(trx, ctx, id);
      if (conversation === undefined) return undefined;
      const { rows } = await sql<MessageSqlRow>`
        ${MESSAGE} WHERE m.workspace_id = ${ctx.workspaceId}::uuid
                     AND m.conversation_id = ${id}::uuid
         ORDER BY m.written_at DESC, m.id LIMIT ${max + 1}`.execute(trx);
      return {
        conversation: {
          ...conversation,
          olderOnEbay: conversation.olderOnEbay || rows.length > max,
        },
        messages: rows.slice(0, max).reverse().map(messageRow),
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
  ): Promise<EbayConversationRow | undefined> {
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
  ): Promise<EbayMessageRow | undefined> {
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
  ): Promise<EbayMessageRow | undefined> {
    return withTenantTransaction(this.#db, ctx, (trx) =>
      this.#message(trx, ctx, conversationId, clientRef),
    );
  }

  /**
   * CS-1: a reply whose text the vault holds, once per `client_ref`. `deleted`: the conversation's
   * text has gone, so it takes no reply here. Undefined: not one the user may see.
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
  ): Promise<{ created: boolean; message: EbayMessageRow } | 'deleted' | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ account_id: string; company_id: string; present: boolean }>`
        SELECT v.channel_account_id AS account_id, v.company_id,
               EXISTS (SELECT 1 FROM app.ebay_messages m
                        WHERE m.workspace_id = v.workspace_id
                          AND m.conversation_id = v.id) AS present
          FROM app.ebay_conversations v
         WHERE v.workspace_id = ${ctx.workspaceId}::uuid AND v.id = ${input.conversationId}::uuid
           FOR UPDATE OF v`.execute(trx);
      const conversation = rows[0];
      if (conversation === undefined) return undefined;
      const before = await this.#message(trx, ctx, input.conversationId, input.clientRef);
      if (before !== undefined) return { created: false, message: before };
      if (!conversation.present) return 'deleted';
      await sql`
        INSERT INTO app.ebay_messages
               (workspace_id, id, origin, channel_account_id, company_id, conversation_id, sender,
                sent_by, written_at, pii_ref, state, client_ref)
        VALUES (${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, 'ebay',
                ${conversation.account_id}::uuid,
                ${conversation.company_id}::uuid, ${input.conversationId}::uuid, 'seller',
                ${input.userId}::uuid, ${input.at}, ${input.piiRef}::uuid, 'sending',
                ${input.clientRef}::uuid)`.execute(trx);
      const message = await this.#message(trx, ctx, input.conversationId, input.clientRef);
      if (message === undefined) throw new Error('the reply was not stored');
      return { created: true, message };
    });
  }

  async setReplyWrite(ctx: TenantContext, messageId: string, writeId: string): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ebay_messages SET write_id = ${writeId}::uuid
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${messageId}::uuid`.execute(trx),
    );
  }

  /** CS-1: read, unread, archived or open, here at once. `changed` names what eBay must learn. */
  async update(
    ctx: TenantContext,
    id: string,
    set: { read?: boolean | undefined; archived?: boolean | undefined },
    now: Date,
  ): Promise<{ conversation: EbayConversationRow; changed: EbayConversationChange[] } | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ unread: string; archived: boolean }>`
        SELECT unread, archived FROM app.ebay_conversations
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid FOR UPDATE`.execute(
        trx,
      );
      const before = rows[0];
      if (before === undefined) return undefined;
      const changed: EbayConversationChange[] = [];
      const wasRead = Number(before.unread) === 0;
      if (set.read !== undefined && set.read !== wasRead) changed.push('read');
      if (set.archived !== undefined && set.archived !== before.archived) changed.push('archived');
      if (changed.length > 0) {
        const unread = changed.includes('read') ? (set.read === true ? 0 : 1) : before.unread;
        await sql`UPDATE app.ebay_conversations
                     SET unread = ${unread}, archived = ${set.archived ?? before.archived},
                         updated_at = ${now}
                   WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      }
      const conversation = await this.#conversation(trx, ctx, id);
      return conversation === undefined ? undefined : { conversation, changed };
    });
  }

  /** The write that takes the change to eBay. A later change of the same kind replaces it. */
  async setChangeWrite(
    ctx: TenantContext,
    id: string,
    change: EbayConversationChange,
    writeId: string,
  ): Promise<void> {
    const column = sql.ref(change === 'read' ? 'read_write_id' : 'archive_write_id');
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ebay_conversations SET ${column} = ${writeId}::uuid
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx),
    );
  }

  /** False once a later change replaced this write, so an old one never undoes it on eBay. */
  async isCurrentChange(ctx: TenantContext, writeId: string): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`SELECT 1 FROM app.ebay_conversations
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND (read_write_id = ${writeId}::uuid OR archive_write_id = ${writeId}::uuid)`.execute(
        trx,
      ),
    );
    return rows.length > 0;
  }

  /**
   * What became of a write: a reply is sent (with eBay's ID and time) or failed, and a change is
   * no longer on its way. Answers the conversation; undefined for a write of something else.
   */
  async settled(ctx: TenantContext, writeId: string, now: Date): Promise<string | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: writes } = await sql<{ state: string; message_id: string; sent_at: Date }>`
        SELECT state, result ->> 'message_id' AS message_id,
               coalesce((result ->> 'sent_at')::timestamptz, sent_at) AS sent_at
          FROM app.outbound_writes
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${writeId}::uuid
           AND state IN ('sent', 'failed', 'cancelled')`.execute(trx);
      const write = writes[0];
      if (write === undefined) return undefined;
      const { rows: changes } = await sql<{ id: string }>`
        UPDATE app.ebay_conversations
           SET read_write_id = nullif(read_write_id, ${writeId}::uuid),
               archive_write_id = nullif(archive_write_id, ${writeId}::uuid)
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND (read_write_id = ${writeId}::uuid OR archive_write_id = ${writeId}::uuid)
        RETURNING id`.execute(trx);
      if (changes[0] !== undefined) return changes[0].id;
      const sent = write.state === 'sent';
      const { rows: replies } = await sql<{ conversation_id: string }>`
        UPDATE app.ebay_messages m
           SET state = ${sent ? 'sent' : 'failed'},
               external_id = CASE WHEN ${sent} AND NOT EXISTS (
                   SELECT 1 FROM app.ebay_messages x
                    WHERE x.workspace_id = m.workspace_id
                      AND x.conversation_id = m.conversation_id
                      AND x.external_id = ${write.message_id})
                 THEN ${write.message_id} ELSE m.external_id END,
               written_at = CASE WHEN ${sent} THEN ${write.sent_at} ELSE m.written_at END
         WHERE m.workspace_id = ${ctx.workspaceId}::uuid AND m.write_id = ${writeId}::uuid
           AND m.state = 'sending'
        RETURNING m.conversation_id`.execute(trx);
      const id = replies[0]?.conversation_id;
      if (id !== undefined && sent) {
        await sql`UPDATE app.ebay_conversations
                     SET last_message_at = ${write.sent_at}, last_message_from = 'seller',
                         updated_at = ${now}
                   WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid
                     AND last_message_at <= ${write.sent_at}`.execute(trx);
      }
      return id;
    });
  }

  // ---- Saved replies ---------------------------------------------------------------------------

  async templates(ctx: TenantContext): Promise<ReplyTemplate[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<ReplyTemplate>`
        SELECT id, name, body AS text FROM app.reply_templates
         WHERE workspace_id = ${ctx.workspaceId}::uuid ORDER BY position, id`.execute(trx),
    );
    return rows.map(({ id, name, text }) => ({ id, name, text }));
  }

  /** The whole list, in its order. */
  async putTemplates(ctx: TenantContext, templates: readonly ReplyTemplate[]): Promise<void> {
    await withTenantTransaction(this.#db, ctx, async (trx) => {
      await sql`DELETE FROM app.reply_templates
                 WHERE workspace_id = ${ctx.workspaceId}::uuid`.execute(trx);
      if (templates.length === 0) return;
      await sql`
        INSERT INTO app.reply_templates (workspace_id, id, position, name, body)
        SELECT ${ctx.workspaceId}::uuid, x.id, x.position - 1, x.name, x.body
          FROM unnest(${sql.val(templates.map((t) => t.id))}::uuid[],
                      ${sql.val(templates.map((t) => t.name))}::text[],
                      ${sql.val(templates.map((t) => t.text))}::text[])
               WITH ORDINALITY AS x (id, name, body, position)`.execute(trx);
    });
  }
}

type WriteTarget = Pick<EbayConversationRow, 'id' | 'externalId' | 'channelAccountId'>;

/** CS-1: the write that sends a reply: IDs only, its text is read from the vault (invariant 7a). */
export function ebayReplyWrite(
  conversation: WriteTarget,
  message: Pick<EbayMessageRow, 'id' | 'piiRef' | 'writtenAt'>,
): NewOutboundWrite {
  return {
    channelAccountId: conversation.channelAccountId,
    provider: 'ebay',
    operation: 'ebay.message_reply',
    urgent: true,
    idempotencyKey: `ebay.message_reply:${message.id}`,
    payload: {
      conversation_id: conversation.id,
      external_id: conversation.externalId,
      pii_ref: message.piiRef,
      written_at: message.writtenAt.toISOString(),
    },
  };
}

/** CS-1: the write that marks a conversation read or unread, archived or open, on eBay. */
export function ebayChangeWrite(
  conversation: WriteTarget,
  change: EbayConversationChange,
  value: boolean,
): NewOutboundWrite {
  return {
    channelAccountId: conversation.channelAccountId,
    provider: 'ebay',
    operation: 'ebay.conversation_update',
    urgent: false,
    idempotencyKey: `ebay.conversation_update:${randomUUID()}`,
    payload: { external_id: conversation.externalId, change, value },
  };
}

/**
 * CS-2, DP-5: messages whose text a deletion run removed go with it, and their conversation
 * remembers up to when, so a later read of eBay never brings the text back. One that still has
 * messages says that its older ones are on eBay only (the 90 days, ADR-110).
 */
export async function forgetEbayMessages(
  trx: Transaction<MainDb>,
  ctx: TenantContext,
  piiRefs: readonly string[],
): Promise<void> {
  await sql`
    WITH gone AS (
      DELETE FROM app.ebay_messages
       WHERE workspace_id = ${ctx.workspaceId}::uuid
         AND pii_ref = ANY (${sql.val(piiRefs)}::uuid[])
      RETURNING conversation_id, written_at)
    UPDATE app.ebay_conversations v
       SET deleted_through = greatest(v.deleted_through, g.through),
           older_on_ebay = v.older_on_ebay OR EXISTS (
             SELECT 1 FROM app.ebay_messages m
              WHERE m.workspace_id = v.workspace_id AND m.conversation_id = v.id
                AND m.pii_ref <> ALL (${sql.val(piiRefs)}::uuid[]))
      FROM (SELECT conversation_id, max(written_at) AS through FROM gone GROUP BY 1) g
     WHERE v.workspace_id = ${ctx.workspaceId}::uuid AND v.id = g.conversation_id`.execute(trx);
}
