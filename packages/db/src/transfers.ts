import { randomUUID } from 'node:crypto';
import {
  auditTexts,
  pence,
  transferReference,
  transferTotals,
  type TenantContext,
  type TransferGroup,
  type TransferVat,
} from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { AuditLog, type AuditActor } from './audit.ts';
import { CompanyRepository, type Company } from './companies.ts';
import {
  FinanceRefused,
  one,
  requireCompany,
  type FinanceActor,
  type PageSlice,
  type Trx,
} from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * Transfers between companies in db-main (T-1701: ICT-1 to ICT-4, ADR-112 6). Row-level security
 * shows one only to somebody with both of its companies. Every change makes a new version, which
 * keeps what it was, who changed it, why, and its PDF.
 */

export type TransferType = 'fulfilment_service' | 'overhead_recharge' | 'stock_recharge' | 'other';
export type TransferState = 'draft' | 'posted' | 'dismissed' | 'deleted';
export type TransferAction =
  'suggested' | 'created' | 'edited' | 'confirmed' | 'dismissed' | 'deleted';

export interface TransferLine {
  description: string;
  net: bigint;
  vat: TransferVat;
}

export interface TransferValues {
  type: TransferType;
  date: string;
  description: string;
  lines: TransferLine[];
}

export interface TransferInput extends TransferValues {
  clientRef: string;
  fromCompanyId: string;
  toCompanyId: string;
}

export interface TransferRow {
  id: string;
  reference: string | null;
  state: TransferState;
  fromCompanyId: string;
  toCompanyId: string;
  type: TransferType;
  date: string;
  description: string;
  net: bigint;
  vat: bigint;
  gross: bigint;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** One transfer of the register. Null where the user may see only their own side. */
export interface RegisterRow {
  reference: string;
  date: string;
  type: TransferType;
  fromCompanyId: string | null;
  toCompanyId: string | null;
  description: string | null;
  lines: TransferLine[] | null;
  net: bigint;
  vat: bigint;
  edits: number | null;
}

export interface TransferHistory {
  at: Date;
  action: TransferAction;
  version: number;
  userName: string | null;
  reason: string | null;
  changes: { field: string; before: string | null; after: string | null }[];
}

export interface TransferDetail extends TransferRow {
  lines: TransferLine[];
  groups: TransferGroup[];
  pdfVersions: { version: number; createdAt: Date }[];
  history: TransferHistory[];
}

/** What the "Intercompany transfer record" prints (ICT-3). */
export interface TransferRecord extends TransferValues {
  reference: string;
  version: number;
  from: Company;
  to: Company;
  groups: TransferGroup[];
  net: bigint;
  vat: bigint;
  gross: bigint;
  madeAt: Date;
}

export interface TransferFilter {
  companyId?: string;
  state?: TransferState;
  type?: TransferType;
  from?: string;
  to?: string;
}

export interface TransferOptions {
  /** Draws the PDF of a posted version (ICT-3). Pure: it runs inside the transaction. */
  render: (record: TransferRecord) => Promise<Uint8Array>;
  now?: () => Date;
}

export class TransferRepository {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;
  readonly #render: (record: TransferRecord) => Promise<Uint8Array>;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: TransferOptions) {
    this.#db = db;
    this.#audit = new AuditLog(db);
    this.#render = options.render;
    this.#now = options.now ?? (() => new Date());
  }

  /** Newest first. A company matches on either side; drafts and posted ones unless asked. */
  list(
    ctx: TenantContext,
    filter: TransferFilter,
    page: PageSlice,
  ): Promise<{ items: TransferRow[]; total: number; drafts: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const mine = sql`t.workspace_id = ${ctx.workspaceId}::uuid`;
      const all = [
        mine,
        filter.state === undefined
          ? sql`t.state IN ('draft', 'posted')`
          : sql`t.state = ${filter.state}`,
      ];
      if (filter.companyId !== undefined)
        all.push(sql`${filter.companyId}::uuid IN (t.from_company_id, t.to_company_id)`);
      if (filter.type !== undefined) all.push(sql`t.type = ${filter.type}`);
      if (filter.from !== undefined) all.push(sql`t.transfer_date >= ${filter.from}::date`);
      if (filter.to !== undefined) all.push(sql`t.transfer_date <= ${filter.to}::date`);
      const where = sql.join(all, sql` AND `);
      const { rows } = await sql<TransferDbRow>`
        SELECT ${COLUMNS} FROM app.intercompany_transfers t WHERE ${where}
         ORDER BY t.transfer_date DESC, t.created_at DESC, t.id
         LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: counts } = await sql<{ n: string; drafts: string }>`
        SELECT (SELECT count(*) FROM app.intercompany_transfers t WHERE ${where})::text AS n,
               (SELECT count(*) FROM app.intercompany_transfers t
                 WHERE ${mine} AND t.state = 'draft')::text AS drafts`.execute(trx);
      const count = one(counts);
      return { items: rows.map(toTransfer), total: Number(count.n), drafts: Number(count.drafts) };
    });
  }

  /**
   * XP-1 (5): the posted transfers of a range with their lines. Somebody with one of the two
   * companies gets their own side: its date, type and sums, and nothing of the other company.
   */
  register(
    ctx: TenantContext,
    filter: { companyId?: string; from: string; to: string },
    limit: number,
  ): Promise<RegisterRow[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const { rows } = await sql<{
        reference: string;
        date: string;
        type: TransferType;
        from_company_id: string | null;
        to_company_id: string | null;
        description: string | null;
        lines: StoredLine[] | null;
        net: string;
        vat: string;
        edits: string | null;
      }>`
        SELECT 'ICT-' || lpad(f.number::text, greatest(5, length(f.number::text)), '0') AS reference,
               f.transfer_date::text AS date, f.type,
               max(f.company_id::text) FILTER (WHERE f.side = 'from') AS from_company_id,
               max(f.company_id::text) FILTER (WHERE f.side = 'to') AS to_company_id,
               t.description, v.lines, f.net_pence::text AS net, f.vat_pence::text AS vat,
               CASE WHEN t.id IS NOT NULL THEN
                 (SELECT count(*) FROM app.intercompany_transfer_versions e
                   WHERE e.workspace_id = t.workspace_id AND e.transfer_id = t.id
                     AND e.action = 'edited')::text END AS edits
          FROM app.transfer_figures(${filter.from}::date, ${filter.to}::date) f
          LEFT JOIN app.intercompany_transfers t
            ON t.workspace_id = ${ctx.workspaceId}::uuid AND t.id = f.transfer_id
          LEFT JOIN app.intercompany_transfer_versions v
            ON v.workspace_id = t.workspace_id AND v.transfer_id = t.id AND v.version = t.version
         GROUP BY f.transfer_id, f.number, f.transfer_date, f.type, f.net_pence, f.vat_pence,
                  t.workspace_id, t.id, t.description, v.lines
        HAVING ${filter.companyId === undefined ? sql`true` : sql`bool_or(f.company_id = ${filter.companyId}::uuid)`}
         ORDER BY f.transfer_date, f.number LIMIT ${limit}`.execute(trx);
      return rows.map((r) => ({
        reference: r.reference,
        date: r.date,
        type: r.type,
        fromCompanyId: r.from_company_id,
        toCompanyId: r.to_company_id,
        description: r.description,
        lines: r.lines === null ? null : r.lines.map(toLine),
        net: BigInt(r.net),
        vat: BigInt(r.vat),
        edits: r.edits === null ? null : Number(r.edits),
      }));
    });
  }

  get(ctx: TenantContext, id: string): Promise<TransferDetail> {
    return withTenantTransaction(this.#db, ctx, (trx) => detail(trx, ctx, id));
  }

  /** ICT-2: posted at once. The same `clientRef` again gives back the first one. */
  create(ctx: TenantContext, by: FinanceActor, input: TransferInput): Promise<TransferDetail> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      await requireCompany(trx, bound, input.fromCompanyId);
      await requireCompany(trx, bound, input.toCompanyId);
      // Two copies of one request wait for each other, so the second finds the first one's transfer.
      const key = `transfer:${bound.workspaceId}:${input.clientRef}`;
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
      const { rows: made } = await sql<{ id: string }>`
        SELECT id FROM app.intercompany_transfers
         WHERE workspace_id = ${bound.workspaceId}::uuid
           AND client_ref = ${input.clientRef}::uuid`.execute(trx);
      if (made[0] !== undefined) return detail(trx, bound, made[0].id);
      const id = randomUUID();
      const sums = totals(input.lines);
      const now = this.#now();
      const number = await nextNumber(trx, bound);
      const { rows } = await sql`
        INSERT INTO app.intercompany_transfers (workspace_id, id, client_ref, number, state,
          from_company_id, to_company_id, type, transfer_date, description, net_pence, vat_pence,
          gross_pence, version, created_at, updated_at)
        VALUES (${bound.workspaceId}::uuid, ${id}::uuid, ${input.clientRef}::uuid, ${number},
          'posted', ${input.fromCompanyId}::uuid, ${input.toCompanyId}::uuid, ${input.type},
          ${input.date}::date, ${input.description}, ${sums.net}, ${sums.vat}, ${sums.gross}, 1,
          ${now}, ${now})
        ON CONFLICT ON CONSTRAINT intercompany_transfers_client DO NOTHING RETURNING id`.execute(
        trx,
      );
      // Made by a request for companies this user may not both see.
      if (rows.length === 0) throw new FinanceRefused('not_found');
      await this.#version(trx, bound, by, id, 'created', input, null);
      await this.#audit.record(bound, {
        action: 'intercompany.created',
        ...by,
        entityId: id,
        after: {
          from_company_id: input.fromCompanyId,
          to_company_id: input.toCompanyId,
          ...audited(input),
          version: 1,
        },
      });
      return detail(trx, bound, id);
    });
  }

  /** ICT-4: a draft or a posted one, by an admin, with a reason (the route says so). */
  update(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    expectedVersion: number,
    reason: string,
    patch: Partial<TransferValues>,
  ): Promise<TransferDetail> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await lock(trx, bound, id, expectedVersion);
      if (before.state !== 'draft' && before.state !== 'posted') {
        throw new FinanceRefused('not_posted');
      }
      const old = await latest(trx, bound, id);
      const values: TransferValues = {
        type: patch.type ?? old.type,
        date: patch.date ?? old.date,
        description: patch.description ?? old.description,
        lines: patch.lines ?? old.lines,
      };
      if (changes(old, values).length === 0) return detail(trx, bound, id);
      const sums = totals(values.lines);
      await sql`
        UPDATE app.intercompany_transfers
           SET type = ${values.type}, transfer_date = ${values.date}::date,
               description = ${values.description}, net_pence = ${sums.net}, vat_pence = ${sums.vat},
               gross_pence = ${sums.gross}, version = version + 1, updated_at = ${this.#now()}
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await this.#version(trx, bound, by, id, 'edited', values, reason);
      const lines = auditTexts(old.lines.map(lineText), values.lines.map(lineText));
      await this.#audit.record(bound, {
        action: 'intercompany.edited',
        ...by,
        entityId: id,
        // FIN-3: an edit of the words or the lines shows, also when the sums stay the same.
        before: {
          ...audited(old),
          description: old.description,
          lines: lines.before,
          version: before.version,
        },
        after: {
          ...audited(values),
          description: values.description,
          lines: lines.after,
          version: before.version + 1,
        },
        reason,
      });
      return detail(trx, bound, id);
    });
  }

  /** ICT-4: it counts nowhere from now on; its history and its PDFs stay. */
  delete(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    expectedVersion: number,
    reason: string,
  ): Promise<TransferDetail> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await lock(trx, bound, id, expectedVersion);
      if (before.state !== 'posted') throw new FinanceRefused('not_posted');
      await setState(trx, bound, id, 'deleted', null, this.#now());
      await this.#version(trx, bound, by, id, 'deleted', await latest(trx, bound, id), reason);
      await this.#audit.record(bound, {
        action: 'intercompany.deleted',
        ...by,
        entityId: id,
        before: { version: before.version },
        after: { version: before.version + 1 },
        reason,
      });
      return detail(trx, bound, id);
    });
  }

  /**
   * ICT-5: OmniBridge's own suggestion, a draft for an admin. Its `clientRef` stands for what it
   * suggests, so it is made once, also when the admin said no. True when it is new.
   */
  suggest(ctx: TenantContext, input: TransferInput): Promise<boolean> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const sums = totals(input.lines);
      const now = this.#now();
      const id = randomUUID();
      const { rows } = await sql`
        INSERT INTO app.intercompany_transfers (workspace_id, id, client_ref, state,
          from_company_id, to_company_id, type, transfer_date, description, net_pence, vat_pence,
          gross_pence, version, created_at, updated_at)
        VALUES (${bound.workspaceId}::uuid, ${id}::uuid, ${input.clientRef}::uuid, 'draft',
          ${input.fromCompanyId}::uuid, ${input.toCompanyId}::uuid, ${input.type},
          ${input.date}::date, ${input.description}, ${sums.net}, ${sums.vat}, ${sums.gross}, 1,
          ${now}, ${now})
        ON CONFLICT ON CONSTRAINT intercompany_transfers_client DO NOTHING RETURNING id`.execute(
        trx,
      );
      if (rows.length === 0) return false;
      const by: FinanceActor = { actor: { kind: 'system' } };
      await this.#version(trx, bound, by, id, 'suggested', input, null);
      return true;
    });
  }

  /** ICT-5: an admin says yes to a suggested transfer, which posts it, or no. */
  decide(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    expectedVersion: number,
    decision: 'confirm' | 'dismiss',
  ): Promise<TransferDetail> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await lock(trx, bound, id, expectedVersion);
      if (before.state !== 'draft') throw new FinanceRefused('not_a_draft');
      const confirmed = decision === 'confirm';
      const number = confirmed ? await nextNumber(trx, bound) : null;
      await setState(trx, bound, id, confirmed ? 'posted' : 'dismissed', number, this.#now());
      const values = await latest(trx, bound, id);
      await this.#version(trx, bound, by, id, confirmed ? 'confirmed' : 'dismissed', values, null);
      await this.#audit.record(bound, {
        action: confirmed ? 'intercompany.confirmed' : 'intercompany.dismissed',
        ...by,
        entityId: id,
        before: { version: before.version },
        after: { version: before.version + 1 },
      });
      return detail(trx, bound, id);
    });
  }

  /** ICT-3: the kept PDF of one version. */
  pdf(
    ctx: TenantContext,
    id: string,
    version: number,
  ): Promise<{ reference: string; pdf: Buffer }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ number: string | null; pdf: Buffer | null }>`
        SELECT t.number, v.pdf FROM app.intercompany_transfer_versions v
          JOIN app.intercompany_transfers t
            ON t.workspace_id = v.workspace_id AND t.id = v.transfer_id
         WHERE v.workspace_id = ${ctx.workspaceId}::uuid AND v.transfer_id = ${id}::uuid
           AND v.version = ${version}`.execute(trx);
      const row = rows[0];
      if (row?.pdf == null || row.number === null) throw new FinanceRefused('not_found');
      return { reference: transferReference(Number(row.number)), pdf: row.pdf };
    });
  }

  /** Keeps the version the transfer has now, with its PDF when it is posted. */
  async #version(
    trx: Trx,
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    action: TransferAction,
    values: TransferValues,
    reason: string | null,
  ): Promise<void> {
    const row = await read(trx, ctx, id);
    const now = this.#now();
    const pdf =
      row.state === 'posted' && row.reference !== null
        ? await this.#render({
            ...values,
            ...totals(values.lines),
            reference: row.reference,
            version: row.version,
            from: await company(this.#db, ctx, row.fromCompanyId),
            to: await company(this.#db, ctx, row.toCompanyId),
            madeAt: now,
          })
        : null;
    const lines = values.lines.map((l) => ({
      description: l.description,
      net_pence: Number(l.net),
      vat_treatment: l.vat,
    }));
    await sql`
      INSERT INTO app.intercompany_transfer_versions (workspace_id, transfer_id, version,
        from_company_id, to_company_id, action, user_id, reason, type, transfer_date, description,
        lines, pdf, created_at)
      VALUES (${ctx.workspaceId}::uuid, ${id}::uuid, ${row.version}, ${row.fromCompanyId}::uuid,
        ${row.toCompanyId}::uuid, ${action}, ${userId(by.actor)}::uuid, ${reason}, ${values.type},
        ${values.date}::date, ${values.description}, ${JSON.stringify(lines)}::jsonb,
        ${pdf === null ? null : Buffer.from(pdf)}::bytea, ${now})`.execute(trx);
  }
}

const userId = (actor: AuditActor): string | null =>
  actor.kind === 'system' ? null : actor.userId;

interface StoredLine {
  description: string;
  net_pence: number;
  vat_treatment: TransferVat;
}

const toLine = (l: StoredLine): TransferLine => ({
  description: l.description,
  net: BigInt(l.net_pence),
  vat: l.vat_treatment,
});

const totals = (lines: readonly TransferLine[]) =>
  transferTotals(lines.map((l) => ({ net: pence(l.net), vat: l.vat })));

/** The next number; the row lock keeps the series without gaps or doubles. */
async function nextNumber(trx: Trx, ctx: TenantContext): Promise<number> {
  const { rows } = await sql<{ last_number: string }>`
    INSERT INTO app.intercompany_numbers AS n (workspace_id, last_number)
    VALUES (${ctx.workspaceId}::uuid, 1)
    ON CONFLICT (workspace_id) DO UPDATE SET last_number = n.last_number + 1
    RETURNING last_number`.execute(trx);
  return Number(one(rows).last_number);
}

async function company(db: Kysely<MainDb>, ctx: TenantContext, id: string): Promise<Company> {
  const found = await new CompanyRepository(db).get(ctx, id);
  if (found === undefined) throw new FinanceRefused('not_found');
  return found;
}

interface TransferDbRow {
  id: string;
  number: string | null;
  state: TransferState;
  from_company_id: string;
  to_company_id: string;
  type: TransferType;
  transfer_date: string;
  description: string;
  net_pence: string;
  vat_pence: string;
  gross_pence: string;
  version: string;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = sql`t.id, t.number, t.state, t.from_company_id, t.to_company_id, t.type,
  t.transfer_date::text AS transfer_date, t.description, t.net_pence, t.vat_pence, t.gross_pence,
  t.version, t.created_at, t.updated_at`;

function toTransfer(r: TransferDbRow): TransferRow {
  return {
    id: r.id,
    reference: r.number === null ? null : transferReference(Number(r.number)),
    state: r.state,
    fromCompanyId: r.from_company_id,
    toCompanyId: r.to_company_id,
    type: r.type,
    date: r.transfer_date,
    description: r.description,
    net: BigInt(r.net_pence),
    vat: BigInt(r.vat_pence),
    gross: BigInt(r.gross_pence),
    version: Number(r.version),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function read(
  trx: Trx,
  ctx: TenantContext,
  id: string,
  suffix: RawBuilder<unknown> = sql``,
): Promise<TransferRow> {
  const { rows } = await sql<TransferDbRow>`
    SELECT ${COLUMNS} FROM app.intercompany_transfers t
     WHERE t.workspace_id = ${ctx.workspaceId}::uuid AND t.id = ${id}::uuid ${suffix}`.execute(trx);
  const row = rows[0];
  if (row === undefined) throw new FinanceRefused('not_found');
  return toTransfer(row);
}

/** Held until the change is in; somebody else's change since then is a conflict. */
async function lock(
  trx: Trx,
  ctx: TenantContext,
  id: string,
  expectedVersion: number,
): Promise<TransferRow> {
  const row = await read(trx, ctx, id, sql`FOR UPDATE`);
  if (row.version !== expectedVersion) throw new FinanceRefused('version_conflict');
  return row;
}

async function setState(
  trx: Trx,
  ctx: TenantContext,
  id: string,
  state: TransferState,
  number: number | null,
  now: Date,
): Promise<void> {
  await sql`
    UPDATE app.intercompany_transfers
       SET state = ${state}, number = coalesce(number, ${number}::bigint), version = version + 1,
           updated_at = ${now}
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
}

interface VersionRow extends TransferValues {
  version: number;
  action: TransferAction;
  userName: string | null;
  reason: string | null;
  hasPdf: boolean;
  createdAt: Date;
}

async function versions(trx: Trx, ctx: TenantContext, id: string): Promise<VersionRow[]> {
  const { rows } = await sql<{
    version: string;
    action: TransferAction;
    user_name: string | null;
    reason: string | null;
    type: TransferType;
    transfer_date: string;
    description: string;
    lines: StoredLine[];
    has_pdf: boolean;
    created_at: Date;
  }>`
    SELECT v.version, v.action, u.name AS user_name, v.reason, v.type,
           v.transfer_date::text AS transfer_date, v.description, v.lines,
           v.pdf IS NOT NULL AS has_pdf, v.created_at
      FROM app.intercompany_transfer_versions v LEFT JOIN app.users u ON u.id = v.user_id
     WHERE v.workspace_id = ${ctx.workspaceId}::uuid AND v.transfer_id = ${id}::uuid
     ORDER BY v.version DESC`.execute(trx);
  return rows.map((r) => ({
    version: Number(r.version),
    action: r.action,
    userName: r.user_name,
    reason: r.reason,
    type: r.type,
    date: r.transfer_date,
    description: r.description,
    lines: r.lines.map(toLine),
    hasPdf: r.has_pdf,
    createdAt: r.created_at,
  }));
}

const latest = async (trx: Trx, ctx: TenantContext, id: string): Promise<TransferValues> =>
  one(await versions(trx, ctx, id));

async function detail(trx: Trx, ctx: TenantContext, id: string): Promise<TransferDetail> {
  const row = await read(trx, ctx, id);
  const all = await versions(trx, ctx, id);
  const { lines } = one(all);
  return {
    ...row,
    lines,
    groups: totals(lines).groups,
    pdfVersions: all
      .filter((v) => v.hasPdf)
      .map((v) => ({ version: v.version, createdAt: v.createdAt })),
    history: all.map((v, i) => ({
      at: v.createdAt,
      action: v.action,
      version: v.version,
      userName: v.userName,
      reason: v.reason,
      changes: changes(all[i + 1], v),
    })),
  };
}

const lineText = (l: TransferLine) => `${l.description}: ${String(l.net)} (${l.vat})`;

/** What each version says, as text; the names are the contract's fields. */
function shown(v: TransferValues): Record<string, string> {
  const sums = totals(v.lines);
  return {
    type: v.type,
    transfer_date: v.date,
    description: v.description,
    lines: v.lines.map(lineText).join('\n'),
    net_pence: String(sums.net),
    vat_pence: String(sums.vat),
  };
}

function changes(
  before: TransferValues | undefined,
  after: TransferValues,
): TransferHistory['changes'] {
  const old = before === undefined ? {} : shown(before);
  return Object.entries(shown(after)).flatMap(([field, value]) => {
    const was = (old as Record<string, string | undefined>)[field] ?? null;
    return was === value ? [] : [{ field, before: was, after: value }];
  });
}

function audited(v: TransferValues): Record<string, unknown> {
  const sums = totals(v.lines);
  return { type: v.type, date: v.date, net_pence: Number(sums.net), vat_pence: Number(sums.vat) };
}
