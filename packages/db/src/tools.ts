import { randomUUID } from 'node:crypto';
import {
  londonInstant,
  nextReminder,
  snoozedUntil,
  type ReminderRecurrence,
  type ReminderSnooze,
  type TenantContext,
} from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import { AuditLog, type AuditActor } from './audit.ts';
import { one, type PageSlice, type Trx } from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/*
 * Reminders and Notes (T-1401: TOOL-1, TOOL-2; ADR-114 7; migration 0103). Who may see a row is
 * row-level security: a reminder's maker and the user it is for, a private note's author. Neither
 * text goes in a log, an audit event or a notice.
 */

/** Why nothing was saved. */
export type ToolRefusal = 'not_found' | 'not_yours' | 'done' | 'version_conflict' | 'no_assignee';

export class ToolRefused extends Error {
  readonly code: ToolRefusal;
  constructor(code: ToolRefusal) {
    super(`Change refused: ${code}`);
    this.name = 'ToolRefused';
    this.code = code;
  }
}

/** `name` is null for somebody who has left the workspace. */
export interface ToolPerson {
  id: string;
  name: string | null;
}

/** Who asks: a request's context always has its user. */
function me(ctx: TenantContext): string {
  if (ctx.userId === undefined) throw new Error('Reminders and notes need a signed-in user');
  return ctx.userId;
}

// ---- Reminders (TOOL-1) ------------------------------------------------------------------------

export interface ReminderInput {
  title: string;
  details: string;
  /** The day and the time on the London clock. */
  day: string;
  time: string;
  recurrence: ReminderRecurrence;
  assigneeId: string;
}

export interface Reminder {
  id: string;
  title: string;
  details: string;
  dueAt: Date;
  day: string;
  time: string;
  snoozed: boolean;
  recurrence: ReminderRecurrence;
  assignee: ToolPerson;
  createdBy: ToolPerson;
  completedAt: Date | null;
  version: number;
}

interface ReminderDbRow {
  id: string;
  title: string;
  details: string;
  due_at: Date;
  start_day: string;
  due_day: string;
  due_time: string;
  snoozed: boolean;
  recurrence: ReminderRecurrence;
  assignee_id: string;
  assignee_name: string | null;
  created_by: string;
  created_by_name: string | null;
  completed_at: Date | null;
  version: number;
}

const REMINDER = sql`
  r.id, r.title, r.details, r.due_at, r.start_day::text AS start_day, r.due_day::text AS due_day,
  r.due_time, r.snoozed, r.recurrence, r.assignee_id, a.name AS assignee_name, r.created_by,
  c.name AS created_by_name, r.completed_at, r.version::int AS version`;
const PEOPLE = sql`
  LEFT JOIN app.users a ON a.id = r.assignee_id LEFT JOIN app.users c ON c.id = r.created_by`;

const toReminder = (r: ReminderDbRow): Reminder => ({
  id: r.id,
  title: r.title,
  details: r.details,
  dueAt: r.due_at,
  day: r.due_day,
  time: r.due_time,
  snoozed: r.snoozed,
  recurrence: r.recurrence,
  assignee: { id: r.assignee_id, name: r.assignee_name },
  createdBy: { id: r.created_by, name: r.created_by_name },
  completedAt: r.completed_at,
  version: r.version,
});

/** A member with the Reminders tab: an admin, or somebody with it ticked. */
const HAS_TAB = sql`(m.role = 'admin' OR EXISTS (
  SELECT 1 FROM app.membership_tabs t
   WHERE t.workspace_id = m.workspace_id AND t.user_id = m.user_id AND t.tab = 'reminders'))`;

export class ReminderRepository {
  readonly #db: Kysely<MainDb>;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
  }

  /**
   * Open: the longest overdue first. Done: the last completed first. With `dueBy`, a London day,
   * those due on it or before (HOME-2).
   */
  list(
    ctx: TenantContext,
    state: 'open' | 'done',
    page: PageSlice,
    dueBy?: string,
  ): Promise<{ items: Reminder[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const where = sql`r.workspace_id = ${ctx.workspaceId}::uuid
        AND r.completed_at IS ${state === 'open' ? sql`NULL` : sql`NOT NULL`}
        AND ${dueBy === undefined ? sql`TRUE` : sql`(r.due_at AT TIME ZONE 'Europe/London')::date <= ${dueBy}::date`}`;
      const order = state === 'open' ? sql`r.due_at, r.id` : sql`r.completed_at DESC, r.id`;
      const { rows } = await sql<ReminderDbRow>`
        SELECT ${REMINDER} FROM app.reminders r ${PEOPLE} WHERE ${where}
         ORDER BY ${order} LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: counts } = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM app.reminders r WHERE ${where}`.execute(trx);
      return { items: rows.map(toReminder), total: Number(one(counts).n) };
    });
  }

  /** Who a reminder can be for: the members with the Reminders tab, the caller first. */
  assignees(ctx: TenantContext): Promise<ToolPerson[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<ToolPerson>`
        SELECT u.id, u.name FROM app.memberships m JOIN app.users u ON u.id = m.user_id
         WHERE m.workspace_id = ${ctx.workspaceId}::uuid AND ${HAS_TAB}
         ORDER BY u.id <> ${me(ctx)}::uuid, u.name, u.id`.execute(trx);
      return rows;
    });
  }

  get(ctx: TenantContext, id: string): Promise<Reminder | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const row = await this.#read(trx, ctx, id);
      return row === undefined ? undefined : toReminder(row);
    });
  }

  create(ctx: TenantContext, input: ReminderInput): Promise<Reminder> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await this.#requireAssignee(trx, ctx, input.assigneeId);
      return this.#insert(trx, ctx, {
        ...input,
        startDay: input.day,
        createdBy: me(ctx),
        dueAt: londonInstant(input.day, input.time),
      });
    });
  }

  /** By the user who made it, while it is open. A new date or time ends a snooze. */
  update(
    ctx: TenantContext,
    id: string,
    expectedVersion: number,
    input: ReminderInput,
  ): Promise<Reminder> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const old = await this.#open(trx, ctx, id, expectedVersion);
      if (old.created_by !== me(ctx)) throw new ToolRefused('not_yours');
      const newAssignee = input.assigneeId !== old.assignee_id;
      if (newAssignee) await this.#requireAssignee(trx, ctx, input.assigneeId);
      const sameDay = input.day === old.due_day;
      const moved = !sameDay || input.time !== old.due_time;
      // The form shows the 28th for a reminder of the 31st: sent back unchanged, it stays the 31st.
      const startDay = sameDay && input.recurrence === old.recurrence ? old.start_day : input.day;
      // Another time or another person is told anew.
      const again = moved || newAssignee;
      await sql`
        UPDATE app.reminders SET
               title = ${input.title}, details = ${input.details}, recurrence = ${input.recurrence},
               start_day = ${startDay}::date, due_day = ${input.day}::date, due_time = ${input.time},
               due_at = ${moved ? londonInstant(input.day, input.time) : old.due_at},
               snoozed = ${!moved && old.snoozed}, assignee_id = ${input.assigneeId}::uuid,
               notified_at = CASE WHEN ${again} THEN NULL ELSE notified_at END,
               updated_at = ${this.#now()}, version = version + 1
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      if (again) await this.#resolveNotice(trx, id);
      return this.#reread(trx, ctx, id);
    });
  }

  /**
   * Completes it and, when it repeats, adds the next time: after now and after this one, so missed
   * times never pile up and one completed early is not asked for again.
   */
  complete(
    ctx: TenantContext,
    id: string,
    expectedVersion: number,
  ): Promise<{ completed: Reminder; next: Reminder | null }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const old = await this.#open(trx, ctx, id, expectedVersion);
      const now = this.#now();
      await sql`
        UPDATE app.reminders SET completed_at = ${now}, updated_at = ${now}, version = version + 1
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await this.#resolveNotice(trx, id);
      const own = londonInstant(old.due_day, old.due_time);
      const next = nextReminder(old.recurrence, old.start_day, old.due_time, own > now ? own : now);
      return {
        completed: await this.#reread(trx, ctx, id),
        next:
          next === undefined
            ? null
            : await this.#insert(trx, ctx, {
                title: old.title,
                details: old.details,
                recurrence: old.recurrence,
                startDay: old.start_day,
                day: next.day,
                time: old.due_time,
                dueAt: next.at,
                assigneeId: old.assignee_id,
                createdBy: old.created_by,
              }),
      };
    });
  }

  /** Moves this time only, never to an earlier one. */
  snooze(
    ctx: TenantContext,
    id: string,
    expectedVersion: number,
    until: ReminderSnooze,
  ): Promise<Reminder> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const old = await this.#open(trx, ctx, id, expectedVersion);
      const now = this.#now();
      const from = old.due_at > now ? old.due_at : now;
      await sql`
        UPDATE app.reminders SET due_at = ${snoozedUntil(until, old.due_time, from)}, snoozed = true,
               notified_at = NULL, updated_at = ${now}, version = version + 1
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await this.#resolveNotice(trx, id);
      return this.#reread(trx, ctx, id);
    });
  }

  /** By the user who made it. A repeating one does not come back. */
  remove(ctx: TenantContext, id: string): Promise<void> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const old = await this.#lock(trx, ctx, id);
      if (old.created_by !== me(ctx)) throw new ToolRefused('not_yours');
      await this.#resolveNotice(trx, id);
      await sql`DELETE FROM app.reminders
        WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
    });
  }

  /** The worker's minute sweep: is a reminder of this workspace due that nobody was told of? */
  hasDue(ctx: TenantContext): Promise<boolean> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ due: boolean }>`
        SELECT EXISTS (SELECT 1 FROM app.reminders r WHERE ${this.#due(ctx)}) AS due`.execute(trx);
      return one(rows).due;
    });
  }

  /**
   * The worker: marks what is due as told and returns whom to tell, up to 100 at a time. The
   * caller raises each notice in the same transaction. The user it is for, or its maker when that
   * user has left or no longer has the tab; `userId` is null when neither may see it.
   */
  takeDue(ctx: TenantContext): Promise<{ id: string; userId: string | null }[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ id: string; user_id: string | null }>`
        WITH due AS (
          SELECT r.id FROM app.reminders r WHERE ${this.#due(ctx)}
           ORDER BY r.due_at, r.id LIMIT 100 FOR UPDATE SKIP LOCKED)
        UPDATE app.reminders r SET notified_at = ${this.#now()}
          FROM due WHERE r.workspace_id = ${ctx.workspaceId}::uuid AND r.id = due.id
        RETURNING r.id, (
          SELECT m.user_id FROM app.memberships m
           WHERE m.workspace_id = r.workspace_id AND m.user_id IN (r.assignee_id, r.created_by)
             AND ${HAS_TAB}
           ORDER BY m.user_id <> r.assignee_id LIMIT 1) AS user_id`.execute(trx);
      return rows.map((r) => ({ id: r.id, userId: r.user_id }));
    });
  }

  #due(ctx: TenantContext) {
    // A workspace that is suspended or closed is told nothing; one that opens again is.
    return sql`r.workspace_id = ${ctx.workspaceId}::uuid AND r.completed_at IS NULL
      AND r.notified_at IS NULL AND r.due_at <= ${this.#now()}
      AND EXISTS (SELECT 1 FROM app.workspaces w
                   WHERE w.id = r.workspace_id AND w.status = 'active')`;
  }

  async #read(trx: Trx, ctx: TenantContext, id: string): Promise<ReminderDbRow | undefined> {
    const { rows } = await sql<ReminderDbRow>`
      SELECT ${REMINDER} FROM app.reminders r ${PEOPLE}
       WHERE r.workspace_id = ${ctx.workspaceId}::uuid AND r.id = ${id}::uuid`.execute(trx);
    return rows[0];
  }

  async #reread(trx: Trx, ctx: TenantContext, id: string): Promise<Reminder> {
    const row = await this.#read(trx, ctx, id);
    if (row === undefined) throw new Error('the reminder that was just written is gone');
    return toReminder(row);
  }

  /** Locks the row first, so what is read next is what the change is made on. */
  async #lock(trx: Trx, ctx: TenantContext, id: string): Promise<ReminderDbRow> {
    const { rows } = await sql`
      SELECT 1 FROM app.reminders r
       WHERE r.workspace_id = ${ctx.workspaceId}::uuid AND r.id = ${id}::uuid
       FOR NO KEY UPDATE`.execute(trx);
    const row = rows.length === 0 ? undefined : await this.#read(trx, ctx, id);
    if (row === undefined) throw new ToolRefused('not_found');
    return row;
  }

  async #open(trx: Trx, ctx: TenantContext, id: string, version: number): Promise<ReminderDbRow> {
    const row = await this.#lock(trx, ctx, id);
    if (row.completed_at !== null) throw new ToolRefused('done');
    if (row.version !== version) throw new ToolRefused('version_conflict');
    return row;
  }

  async #requireAssignee(trx: Trx, ctx: TenantContext, userId: string): Promise<void> {
    const { rows } = await sql`
      SELECT 1 FROM app.memberships m
       WHERE m.workspace_id = ${ctx.workspaceId}::uuid AND m.user_id = ${userId}::uuid
         AND ${HAS_TAB}`.execute(trx);
    if (rows.length === 0) throw new ToolRefused('no_assignee');
  }

  async #resolveNotice(trx: Trx, id: string): Promise<void> {
    await sql`SELECT app.reminder_notice_resolve(${id}::uuid, ${this.#now()})`.execute(trx);
  }

  async #insert(
    trx: Trx,
    ctx: TenantContext,
    r: ReminderInput & { startDay: string; dueAt: Date; createdBy: string },
  ): Promise<Reminder> {
    const id = randomUUID();
    const now = this.#now();
    await sql`
      INSERT INTO app.reminders (workspace_id, id, title, details, recurrence, start_day, due_day,
                                 due_time, due_at, assignee_id, created_by, created_at, updated_at)
      VALUES (${ctx.workspaceId}, ${id}, ${r.title}, ${r.details}, ${r.recurrence}, ${r.startDay},
              ${r.day}, ${r.time}, ${r.dueAt}, ${r.assigneeId}, ${r.createdBy}, ${now},
              ${now})`.execute(trx);
    return this.#reread(trx, ctx, id);
  }
}

// ---- Notes (TOOL-2) ----------------------------------------------------------------------------

export interface NoteInput {
  title: string;
  body: string;
  shared: boolean;
}

export interface NoteSummary {
  id: string;
  title: string;
  shared: boolean;
  author: ToolPerson;
  updatedAt: Date;
  version: number;
}

export interface Note extends NoteSummary {
  body: string;
}

interface NoteDbRow {
  id: string;
  title: string;
  shared: boolean;
  author_id: string;
  author_name: string | null;
  updated_at: Date;
  version: number;
}

const NOTE = sql`n.id, n.title, n.shared, n.author_id, u.name AS author_name, n.updated_at, n.version::int AS version`;

const toNote = (n: NoteDbRow): NoteSummary => ({
  id: n.id,
  title: n.title,
  shared: n.shared,
  author: { id: n.author_id, name: n.author_name },
  updatedAt: n.updated_at,
  version: n.version,
});

export class NoteRepository {
  readonly #db: Kysely<MainDb>;
  readonly #now: () => Date;
  readonly #audit: AuditLog;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
    this.#audit = new AuditLog(db);
  }

  /** The caller's own notes and the shared ones, last edited first, without their text. */
  list(ctx: TenantContext, page: PageSlice): Promise<{ items: NoteSummary[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<NoteDbRow>`
        SELECT ${NOTE} FROM app.notes n LEFT JOIN app.users u ON u.id = n.author_id
         WHERE n.workspace_id = ${ctx.workspaceId}::uuid
         ORDER BY n.updated_at DESC, n.id LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: counts } = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM app.notes n
         WHERE n.workspace_id = ${ctx.workspaceId}::uuid`.execute(trx);
      return { items: rows.map(toNote), total: Number(one(counts).n) };
    });
  }

  get(ctx: TenantContext, id: string): Promise<Note | undefined> {
    return withTenantTransaction(this.#db, ctx, (trx) => this.#read(trx, ctx, id));
  }

  create(ctx: TenantContext, by: ToolActor, input: NoteInput): Promise<Note> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const id = randomUUID();
      const now = this.#now();
      await sql`
        INSERT INTO app.notes (workspace_id, id, title, body, shared, author_id, created_at,
                               updated_at)
        VALUES (${ctx.workspaceId}, ${id}, ${input.title}, ${input.body}, ${input.shared},
                ${me(ctx)}, ${now}, ${now})`.execute(trx);
      if (input.shared)
        await this.#audit.record(ctx, { action: 'note.shared', entityId: id, ...by });
      return this.#reread(trx, ctx, id);
    });
  }

  /** By its author only, on the version they read, so two edits never overwrite each other. */
  update(
    ctx: TenantContext,
    by: ToolActor,
    id: string,
    expectedVersion: number,
    input: NoteInput,
  ): Promise<Note> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const old = await this.#lock(trx, ctx, id);
      if (old.author.id !== me(ctx)) throw new ToolRefused('not_yours');
      if (old.version !== expectedVersion) throw new ToolRefused('version_conflict');
      await sql`
        UPDATE app.notes SET title = ${input.title}, body = ${input.body}, shared = ${input.shared},
               updated_at = ${this.#now()}, version = version + 1
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      if (input.shared !== old.shared) {
        const action = input.shared ? 'note.shared' : 'note.unshared';
        await this.#audit.record(ctx, { action, entityId: id, ...by });
      }
      return this.#reread(trx, ctx, id);
    });
  }

  /** By its author; an admin may delete a shared one. Only a shared note's deletion is audited. */
  remove(ctx: TenantContext, by: ToolActor, id: string, isAdmin: boolean): Promise<void> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const old = await this.#lock(trx, ctx, id);
      if (old.author.id !== me(ctx) && !isAdmin) throw new ToolRefused('not_yours');
      await sql`DELETE FROM app.notes
        WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      if (old.shared) {
        await this.#audit.record(ctx, {
          action: 'note.deleted',
          entityId: id,
          before: { author_id: old.author.id },
          ...by,
        });
      }
    });
  }

  async #read(trx: Trx, ctx: TenantContext, id: string): Promise<Note | undefined> {
    const { rows } = await sql<NoteDbRow & { body: string }>`
      SELECT ${NOTE}, n.body FROM app.notes n LEFT JOIN app.users u ON u.id = n.author_id
       WHERE n.workspace_id = ${ctx.workspaceId}::uuid AND n.id = ${id}::uuid`.execute(trx);
    const row = rows[0];
    return row === undefined ? undefined : { ...toNote(row), body: row.body };
  }

  async #reread(trx: Trx, ctx: TenantContext, id: string): Promise<Note> {
    const row = await this.#read(trx, ctx, id);
    if (row === undefined) throw new Error('the note that was just written is gone');
    return row;
  }

  /** Locks the row first: a note made private a moment ago is then no longer there to delete. */
  async #lock(trx: Trx, ctx: TenantContext, id: string): Promise<Note> {
    const { rows } = await sql`
      SELECT 1 FROM app.notes n
       WHERE n.workspace_id = ${ctx.workspaceId}::uuid AND n.id = ${id}::uuid
       FOR UPDATE`.execute(trx);
    const row = rows.length === 0 ? undefined : await this.#read(trx, ctx, id);
    if (row === undefined) throw new ToolRefused('not_found');
    return row;
  }
}

/** Who shares or deletes a note, for the audit log. */
export interface ToolActor {
  actor: AuditActor;
  ip?: string;
}
