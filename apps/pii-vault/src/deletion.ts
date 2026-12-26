import { open, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool, PoolClient } from '@omnibridge/pii-db';
import type {
  DeleteRequest,
  DeleteResponse,
  FeedbackClearedRequest,
} from '@omnibridge/vault-client/schemas';
import { workspaceLock } from './vault.ts';

/** At most this many records per call; the response says `more` and the caller calls again. */
export const DELETE_BATCH = 5000;

/** One deleted record, IDs only. */
interface Target {
  pii_ref: string;
  channel_account_id: string | null;
}

/**
 * Label files are PII and live in the vault's volume (invariant 11, T-1201's LabelStore). They go
 * with their buyer records, whatever the trigger (`deleteFor`), and at their own 30-day date in
 * each expiry run (`expire`), so each goes at the earlier of the two.
 */
export interface LabelFiles {
  deleteFor(workspaceId: string, piiRefs: readonly string[]): Promise<number>;
  expire(workspaceId: string, at: Date): Promise<number>;
}

/** The files of several stores, as one: a deletion run takes a record's files wherever they are. */
export function allFiles(...stores: readonly LabelFiles[]): LabelFiles {
  const each = async (run: (store: LabelFiles) => Promise<number>) => {
    let n = 0;
    for (const store of stores) n += await run(store);
    return n;
  };
  return {
    deleteFor: (workspaceId, piiRefs) => each((s) => s.deleteFor(workspaceId, piiRefs)),
    expire: (workspaceId, at) => each((s) => s.expire(workspaceId, at)),
  };
}

export const NO_LABEL_FILES: LabelFiles = {
  deleteFor: () => Promise.resolve(0),
  expire: () => Promise.resolve(0),
};

/**
 * The off-site tombstone journal (invariant 10): one JSON line per deleted ref (IDs only), expiry
 * change (IDs and a date), deleted channel account (its ID), feedback text cleared by hand (its ID)
 * or eBay deletion entry (a MAC and dates), never a value, appended and fsynced before the delete commits, so a restore can always re-apply it. In dev and CI the
 * directory is a local volume standing in for the B2 bucket (T-0405 ships it off-site).
 */
export class DeletionJournal {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }

  async append(lines: readonly Record<string, string | null>[]): Promise<void> {
    if (lines.length === 0) return;
    await mkdir(this.#dir, { recursive: true });
    const day = (lines[0]?.at ?? new Date().toISOString()).slice(0, 10);
    const file = await open(join(this.#dir, `tombstones-${day}.jsonl`), 'a', 0o600);
    try {
      await file.write(lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
      await file.sync();
    } finally {
      await file.close();
    }
  }
}

/**
 * The one deletion service (DEL-1, DEL-2, invariant 10). Every trigger comes here with a scope of
 * IDs. A run: picks the records, journals their refs off-site, then in one transaction hard-deletes
 * fields, blind indexes and records and writes the db-pii tombstones and the run log; after the
 * commit it VACUUMs the tables, so no deleted value stays in a dead tuple. An expiry run picks and
 * journals inside that transaction, with the records locked: one that its order has just stored
 * again, with a new date, is neither deleted nor journalled. Idempotent: a repeat
 * finds nothing left, deletes nothing and logs zero, still reports what its run id deleted, and
 * VACUUMs again (in case the first VACUUM failed).
 */
export class DeletionService {
  readonly #pool: Pool;
  readonly #journal: DeletionJournal;
  readonly #labels: LabelFiles;
  readonly #now: () => Date;
  readonly #onWorkspaceClosed: (workspaceId: string) => void;

  constructor(options: {
    pool: Pool;
    journal: DeletionJournal;
    labels?: LabelFiles;
    now?: () => Date;
    /** Drops cached keys of a closed workspace (its stored keys are deleted with it). */
    onWorkspaceClosed?: (workspaceId: string) => void;
  }) {
    this.#pool = options.pool;
    this.#journal = options.journal;
    this.#labels = options.labels ?? NO_LABEL_FILES;
    this.#now = options.now ?? (() => new Date());
    this.#onWorkspaceClosed = options.onWorkspaceClosed ?? (() => undefined);
  }

  /** DEL-4: a feedback text cleared by hand in db-main, so a restore of an older copy clears it. */
  async feedbackCleared(req: FeedbackClearedRequest): Promise<void> {
    await this.#journal.append([
      {
        at: this.#now().toISOString(),
        workspace_id: req.workspace_id,
        type: 'feedback_text_cleared',
        provider: req.provider,
        feedback_id: req.feedback_id,
      },
    ]);
  }

  async delete(req: DeleteRequest): Promise<DeleteResponse> {
    const ws = req.workspace_id;
    const at = this.#now();
    const expiry = req.scope.type === 'expiry';
    // Journal first: if the delete then fails, re-applying these tombstones is harmless.
    const journal = (picked: readonly Target[]) =>
      this.#journal.append(
        picked.map((t) => ({
          at: at.toISOString(),
          workspace_id: ws,
          run_id: req.run_id,
          trigger: req.trigger,
          pii_ref: t.pii_ref,
          channel_account_id: t.channel_account_id,
        })),
      );
    let targets: Target[] = [];
    if (!expiry) {
      // Picked in a short transaction of its own, journalled after it, as before F-M10-end-24.
      targets = await this.#tx(ws, (c) => this.#targets(c, req, at));
      await journal(targets);
    }
    if (req.scope.type === 'workspace' && targets.length < DELETE_BATCH) {
      // The closure itself is journalled too, so a restore closes the workspace again (T-0405).
      await this.#journal.append([
        {
          at: at.toISOString(),
          workspace_id: ws,
          run_id: req.run_id,
          trigger: req.trigger,
          type: 'workspace_closed',
        },
      ]);
    }
    // T-1804, T-1805 (AMZ-13, EBAY-11), and a closed workspace's eBay account (DEL-1): the account's
    // data in db-main went when this run was queued. The journal is where a restore of an older db-main learns it
    // (infra/backup/apply-account-deletions.sql).
    if (
      (req.trigger === 'amazon_revocation' ||
        req.trigger === 'ebay_termination' ||
        req.trigger === 'workspace_closure') &&
      req.scope.type === 'channel_account' &&
      targets.length < DELETE_BATCH
    ) {
      await this.#journal.append([
        {
          at: at.toISOString(),
          workspace_id: ws,
          run_id: req.run_id,
          trigger: req.trigger,
          type: 'account_deleted',
          channel_account_id: req.scope.channel_account_id,
        },
      ]);
    }
    const result = await this.#tx(ws, async (c) => {
      if (expiry) {
        targets = await this.#targets(c, req, at);
        await journal(targets);
      }
      const refs = targets.map((t) => t.pii_ref);
      // Closure's last batch: hold off any ingest for this workspace until it commits (ADR-065).
      if (req.scope.type === 'workspace' && targets.length < DELETE_BATCH) {
        await c.query('SELECT pg_advisory_xact_lock($1::bigint)', [workspaceLock(ws)]);
      }
      // Records before their fields, as an ingest or a correction takes them (no deadlock).
      await c.query(
        `SELECT 1 FROM vault.records WHERE workspace_id = $1 AND pii_ref = ANY($2::uuid[])
          ORDER BY pii_ref FOR UPDATE`,
        [ws, refs],
      );
      const fields = await c.query(
        'DELETE FROM vault.record_fields WHERE workspace_id = $1 AND pii_ref = ANY($2::uuid[])',
        [ws, refs],
      );
      const index = await c.query(
        'DELETE FROM vault.blind_index WHERE workspace_id = $1 AND pii_ref = ANY($2::uuid[])',
        [ws, refs],
      );
      const records = await c.query<Target>(
        `DELETE FROM vault.records WHERE workspace_id = $1 AND pii_ref = ANY($2::uuid[])
         RETURNING pii_ref, channel_account_id`,
        [ws, refs],
      );
      if (records.rows.length > 0) {
        await c.query(
          `INSERT INTO vault.tombstones (workspace_id, pii_ref, run_id, deleted_at, channel_account_id)
           SELECT $1, t.pii_ref, $2, $3, t.channel_account_id
             FROM unnest($4::uuid[], $5::uuid[]) AS t(pii_ref, channel_account_id)
           ON CONFLICT DO NOTHING`,
          [
            ws,
            req.run_id,
            at,
            records.rows.map((r) => r.pii_ref),
            records.rows.map((r) => r.channel_account_id),
          ],
        );
      }
      let more = targets.length === DELETE_BATCH;
      if (req.scope.type === 'workspace' && !more) {
        // An ingest that committed after the targets were read: not done yet, call again.
        const left = await c.query('SELECT 1 FROM vault.records WHERE workspace_id = $1 LIMIT 1', [
          ws,
        ]);
        more = (left.rowCount ?? 0) > 0;
      }
      if (req.scope.type === 'workspace' && !more) {
        // Closure: the keys go last, once no record is left that they could open. The marker
        // makes the vault refuse any later ingest for this workspace (ADR-065, F-M04h-04).
        await c.query('DELETE FROM vault.workspace_keys WHERE workspace_id = $1', [ws]);
        await c.query('DELETE FROM vault.workspace_directory WHERE workspace_id = $1', [ws]);
        await c.query(
          `INSERT INTO vault.closed_workspaces (workspace_id, closed_at) VALUES ($1, $2)
           ON CONFLICT DO NOTHING`,
          [ws, at],
        );
      }
      const counts = {
        records: records.rowCount ?? 0,
        fields: fields.rowCount ?? 0,
        index: index.rowCount ?? 0,
      };
      await c.query(
        `INSERT INTO vault.deletion_runs (workspace_id, run_id, at, trigger, scope_type, records, fields, index_entries)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          ws,
          req.run_id,
          at,
          req.trigger,
          req.scope.type,
          counts.records,
          counts.fields,
          counts.index,
        ],
      );
      const deleted = await c.query<Target>(
        `SELECT pii_ref, channel_account_id FROM vault.tombstones
          WHERE workspace_id = $1 AND run_id = $2 ORDER BY pii_ref`,
        [ws, req.run_id],
      );
      return { counts, deleted: deleted.rows, more, removed: records.rows.map((r) => r.pii_ref) };
    });
    const { removed, ...answer } = result;
    if (removed.length > 0) await this.#labels.deleteFor(ws, removed);
    // Invariant 11: a label also goes at its own date (30 days), whichever comes first.
    if (expiry) await this.#labels.expire(ws, at);
    // Invariant 10: VACUUM cannot run in a transaction; it clears the dead tuples just made. It
    // runs whenever the run has tombstones, so a retry after a failed VACUUM runs it again even
    // though it finds nothing left to delete (ADR-065, F-M04h-03).
    if (removed.length > 0 || answer.deleted.length > 0) {
      await this.#pool.query('VACUUM vault.record_fields, vault.blind_index, vault.records');
    }
    if (req.scope.type === 'workspace' && !result.more) this.#onWorkspaceClosed(ws);
    return { run_id: req.run_id, ...answer };
  }

  /** The records this scope covers that still exist, at most one batch. */
  async #targets(c: PoolClient, req: DeleteRequest, at: Date): Promise<Target[]> {
    const ws = req.workspace_id;
    const scope = req.scope;
    const base = 'SELECT pii_ref, channel_account_id FROM vault.records WHERE workspace_id = $1';
    const limit = `ORDER BY pii_ref LIMIT ${String(DELETE_BATCH)}`;
    switch (scope.type) {
      case 'expiry':
        // Locked until they are deleted: a record whose date moves meanwhile is left alone.
        return (
          await c.query<Target>(`${base} AND delete_after <= $2 ${limit} FOR UPDATE`, [ws, at])
        ).rows;
      case 'subjects':
        return (
          await c.query<Target>(
            `${base} AND subject_type = $2 AND subject_id = ANY($3::text[]) ${limit}`,
            [ws, scope.subject_type, scope.subject_ids],
          )
        ).rows;
      case 'refs':
        return (
          await c.query<Target>(`${base} AND pii_ref = ANY($2::uuid[]) ${limit}`, [
            ws,
            scope.pii_refs,
          ])
        ).rows;
      case 'channel_account':
        return (
          await c.query<Target>(`${base} AND channel_account_id = $2 ${limit}`, [
            ws,
            scope.channel_account_id,
          ])
        ).rows;
      case 'workspace':
        return (await c.query<Target>(`${base} ${limit}`, [ws])).rows;
    }
  }

  async #tx<T>(workspaceId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.#pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.workspace_id', $1, true)`, [workspaceId]);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }
}
