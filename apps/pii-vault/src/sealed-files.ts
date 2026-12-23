import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DataKey } from '@omnibridge/crypto';
import type { Pool, PoolClient } from '@omnibridge/pii-db';
import { NotFound } from './vault.ts';

/** A file with no row is left this long, so a store still writing is never swept. */
const ORPHAN_GRACE_MS = 3_600_000;

const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);

/** The vault's transaction with a workspace's data key (Vault.withDataKey). */
export interface DataKeyRunner {
  withDataKey<T>(workspaceId: string, fn: (key: DataKey, c: PoolClient) => Promise<T>): Promise<T>;
}

/** One transaction bound to a workspace, as every table of the vault asks (invariant 1). */
export async function workspaceTx<T>(
  pool: Pool,
  workspaceId: string,
  fn: (c: PoolClient) => Promise<T>,
): Promise<T> {
  const c = await pool.connect();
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

/**
 * Files in the vault's own volume (invariant 11), which no backup reads: one directory per
 * workspace, each file encrypted with AES-256-GCM under the workspace's data key and bound to its
 * table, workspace and ID.
 */
export class SealedFiles {
  readonly #dir: string;
  readonly #table: string;

  constructor(dir: string, table: string) {
    this.#dir = dir;
    this.#table = table;
  }

  #path(workspaceId: string, id: string): string {
    if (!isUuid(workspaceId) || !isUuid(id)) throw new NotFound();
    return join(this.#dir, workspaceId, `${id}.bin`);
  }

  #aad(workspaceId: string, id: string) {
    return { workspaceId, table: this.#table, column: 'file', rowId: id };
  }

  /** Written beside its final name and renamed, so a reader never meets half a file. */
  async write(key: DataKey, workspaceId: string, id: string, content: Buffer): Promise<void> {
    const path = this.#path(workspaceId, id);
    const sealed = key.encrypt(content, this.#aad(workspaceId, id));
    await mkdir(join(this.#dir, workspaceId), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp`;
    const file = await open(tmp, 'w', 0o600);
    try {
      await file.write(sealed);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  }

  async read(key: DataKey, workspaceId: string, id: string): Promise<Buffer> {
    const sealed = await readFile(this.#path(workspaceId, id)).catch(() => {
      throw new NotFound();
    });
    return key.decrypt(sealed, this.#aad(workspaceId, id));
  }

  async remove(workspaceId: string, id: string): Promise<void> {
    await rm(this.#path(workspaceId, id), { force: true });
  }

  /**
   * Deletes every file nobody points at (a restore dropped its row, or a write failed after the file
   * landed) once it is an hour old, and every file older than `maxAgeMs` whatever its row says.
   */
  async sweep(
    stored: (workspaceId: string, ids: string[]) => Promise<readonly string[]>,
    now: number,
    maxAgeMs = Infinity,
  ): Promise<number> {
    let removed = 0;
    const workspaces = await readdir(this.#dir).catch(() => [] as string[]);
    for (const ws of workspaces) {
      if (!isUuid(ws)) continue;
      const names = await readdir(join(this.#dir, ws)).catch(() => [] as string[]);
      const idOf = (name: string) => /^([0-9a-f-]{36})\.bin$/.exec(name)?.[1];
      const ids = names.map(idOf).filter((id): id is string => id !== undefined && isUuid(id));
      const known = new Set(ids.length === 0 ? [] : await stored(ws, ids));
      for (const name of names) {
        const file = join(this.#dir, ws, name);
        const age = now - (await stat(file).catch(() => ({ mtimeMs: now }))).mtimeMs;
        const id = idOf(name);
        const orphan = id === undefined || !known.has(id);
        if (age >= maxAgeMs || (orphan && age >= ORPHAN_GRACE_MS)) {
          await rm(file, { force: true });
          removed += 1;
        }
      }
    }
    return removed;
  }
}
