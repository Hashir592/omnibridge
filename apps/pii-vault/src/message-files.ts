import type { Pool } from '@omnibridge/pii-db';
import { MESSAGE_FILE_MAX_BYTES } from '@omnibridge/vault-client/schemas';
import type { LabelFiles } from './deletion.ts';
import { SealedFiles, workspaceTx, type DataKeyRunner } from './sealed-files.ts';
import { NotFound, type Actor } from './vault.ts';

export class BadFile extends Error {}

/**
 * Files an Amazon buyer sent (CS-6, DEL-1). The worker stores one only after its virus scan was
 * clean; nothing else ever holds it. A file has no date of its own: `deleteFor` runs when its message
 * is deleted (any trigger), and `expire`, in each hourly run, takes what a failed run left behind.
 */
export class MessageFileStore implements LabelFiles {
  readonly #pool: Pool;
  readonly #vault: DataKeyRunner;
  readonly #files: SealedFiles;
  readonly #now: () => Date;

  constructor(options: { pool: Pool; dir: string; vault: DataKeyRunner; now?: () => Date }) {
    this.#pool = options.pool;
    this.#vault = options.vault;
    this.#files = new SealedFiles(options.dir, 'message_files');
    this.#now = options.now ?? (() => new Date());
  }

  /** Stores a file of a message that is here. Once: a repeat keeps the first. */
  async store(req: {
    workspaceId: string;
    fileId: string;
    piiRef: string;
    content: Buffer;
  }): Promise<{ stored: boolean }> {
    if (req.content.length === 0 || req.content.length > MESSAGE_FILE_MAX_BYTES)
      throw new BadFile();
    return this.#vault.withDataKey(req.workspaceId, async (key, c) => {
      // Locked, so a deletion run waits and then finds this file with its message.
      const { rowCount } = await c.query(
        `SELECT 1 FROM vault.records
          WHERE workspace_id = $1 AND pii_ref = $2 AND kind = 'amazon_message' FOR SHARE`,
        [req.workspaceId, req.piiRef],
      );
      if (rowCount !== 1) throw new NotFound();
      const inserted = await c.query(
        `INSERT INTO vault.message_files (workspace_id, file_id, pii_ref, bytes, created_at)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [req.workspaceId, req.fileId, req.piiRef, req.content.length, this.#now()],
      );
      if ((inserted.rowCount ?? 0) === 0) return { stored: false };
      // The row commits after the file is on disk.
      await this.#files.write(key, req.workspaceId, req.fileId, req.content);
      return { stored: true };
    });
  }

  /** One file of one message, logged as a full read of it (DP-7). */
  async read(
    req: { workspaceId: string; fileId: string; piiRef: string },
    actor: Actor,
  ): Promise<Buffer> {
    const key = await this.#vault.withDataKey(req.workspaceId, async (dataKey, c) => {
      const { rowCount } = await c.query(
        `SELECT 1 FROM vault.message_files f
           JOIN vault.records r ON r.workspace_id = f.workspace_id AND r.pii_ref = f.pii_ref
          WHERE f.workspace_id = $1 AND f.file_id = $2 AND f.pii_ref = $3`,
        [req.workspaceId, req.fileId, req.piiRef],
      );
      if (rowCount !== 1) throw new NotFound();
      await c.query(
        `INSERT INTO vault.access_log (workspace_id, at, caller, capability, purpose, actor_user_id, pii_ref, result_count)
         VALUES ($1, $2, $3, 'read_full', 'inbox', $4, $5, 1)`,
        [req.workspaceId, this.#now(), actor.caller, actor.userId ?? null, req.piiRef],
      );
      return dataKey;
    });
    return this.#files.read(key, req.workspaceId, req.fileId);
  }

  /** DEL-1: the files of deleted messages go with them. */
  async deleteFor(workspaceId: string, piiRefs: readonly string[]): Promise<number> {
    return this.#remove(workspaceId, 'f.pii_ref = ANY($2::uuid[])', [piiRefs]);
  }

  /** Files whose message is gone: a run that failed after deleting it left them. */
  async expire(workspaceId: string): Promise<number> {
    return this.#remove(
      workspaceId,
      `NOT EXISTS (SELECT 1 FROM vault.records r
                    WHERE r.workspace_id = f.workspace_id AND r.pii_ref = f.pii_ref)`,
      [],
    );
  }

  /** Daily and at start: a file with no row goes once it is an hour old. */
  async sweepOrphans(): Promise<number> {
    return this.#files.sweep(
      (workspaceId, ids) =>
        workspaceTx(this.#pool, workspaceId, async (c) => {
          const { rows } = await c.query<{ file_id: string }>(
            `SELECT file_id FROM vault.message_files
              WHERE workspace_id = $1 AND file_id = ANY($2::uuid[])`,
            [workspaceId, ids],
          );
          return rows.map((r) => r.file_id);
        }),
      this.#now().getTime(),
    );
  }

  /** The rows, then their files, then the commit: a failed unlink rolls the rows back. */
  async #remove(workspaceId: string, where: string, params: unknown[]): Promise<number> {
    const n = await workspaceTx(this.#pool, workspaceId, async (c) => {
      const { rows } = await c.query<{ file_id: string }>(
        `DELETE FROM vault.message_files f WHERE f.workspace_id = $1 AND ${where} RETURNING f.file_id`,
        [workspaceId, ...params],
      );
      for (const r of rows) await this.#files.remove(workspaceId, r.file_id);
      return rows.length;
    });
    if (n > 0) await this.#pool.query('VACUUM vault.message_files');
    return n;
  }
}
