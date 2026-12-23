import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { issuePasswordReset } from './auth.ts';
import type { MainDb } from './schema.ts';

/**
 * Platform operators (T-2203: PLAT-1), written only by the operator command. It logs in as
 * ob_owner, the one role that may set `users.platform_admin` (policy users_operator_command,
 * migration 0089), so no code that runs as web, the worker or an ops job can use this class.
 */
export type OperatorRefusal =
  /** The email belongs to somebody who is not an operator: a member, or a former one. */
  'normal_user' | 'already_operator' | 'not_operator';

export class OperatorRefused extends Error {
  readonly code: OperatorRefusal;

  constructor(code: OperatorRefusal) {
    super(code);
    this.name = 'OperatorRefused';
    this.code = code;
  }
}

/** A one-time link to set a password (USR-7). Only the token's hash is stored. */
export interface OperatorLink {
  userId: string;
  token: string;
  expiresAt: Date;
}

interface UserRow {
  id: string;
  platform_admin: boolean;
}

export class OperatorAccounts {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  /**
   * Makes an operator with no workspace and gives their first link. Somebody who was an operator
   * before and belongs to no workspace may come back; anyone else who has a sign-in is refused.
   */
  async add(input: { email: string; name: string }, now: Date): Promise<OperatorLink> {
    return this.#run('add', now, async (trx) => {
      const found = await lookUp(trx, input.email);
      if (found?.platform_admin === true) throw new OperatorRefused('already_operator');
      const id = found?.id ?? randomUUID();
      if (found === undefined) {
        await sql`
          INSERT INTO app.users (id, email, name, platform_admin)
          VALUES (${id}::uuid, ${input.email}, ${input.name}, true)`.execute(trx);
      } else {
        if (!(await wasOperator(trx, id))) throw new OperatorRefused('normal_user');
        await sql`UPDATE app.users SET platform_admin = true, name = ${input.name}
                   WHERE id = ${id}::uuid`.execute(trx);
        // Back after a while: the password and the phone of then no longer count.
        await clearSignIn(trx, id, now);
      }
      await audit(trx, id, 'operator.added', {}, now);
      return link(trx, id, now);
    });
  }

  /**
   * A new link for an operator; the ones before it stop working. With `resetSignIn`, for a lost
   * phone, the two-step sign-in is cleared too. The old password goes with it: whoever knew it
   * could otherwise set up a phone of their own before the operator opens the link.
   */
  async newLink(input: { email: string; resetSignIn: boolean }, now: Date): Promise<OperatorLink> {
    return this.#run('new-link', now, async (trx) => {
      const user = await operator(trx, input.email);
      if (input.resetSignIn) await clearSignIn(trx, user.id, now);
      await audit(
        trx,
        user.id,
        'operator.link_created',
        { two_step_cleared: input.resetSignIn },
        now,
      );
      return link(trx, user.id, now);
    });
  }

  /** Takes the flag away, ends every session and stops open links. */
  async remove(input: { email: string }, now: Date): Promise<{ userId: string; sessions: number }> {
    return this.#run('remove', now, async (trx) => {
      const user = await operator(trx, input.email);
      await sql`UPDATE app.users SET platform_admin = false WHERE id = ${user.id}::uuid`.execute(
        trx,
      );
      await voidLinks(trx, user.id, now);
      const sessions = await endSessions(trx, user.id, now);
      await audit(trx, user.id, 'operator.removed', { sessions_ended: sessions }, now);
      return { userId: user.id, sessions };
    });
  }

  /**
   * One command, in one transaction. A refused one changes nothing and leaves an audit row of its
   * own: which command and why, so somebody trying is seen. Never the email, nor whose it is.
   */
  async #run<T>(
    command: 'add' | 'new-link' | 'remove',
    now: Date,
    work: (trx: Kysely<MainDb>) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.#db.transaction().execute(work);
    } catch (err) {
      if (err instanceof OperatorRefused) {
        await sql`
          INSERT INTO app.platform_operator_refusals (occurred_at, command, reason)
          VALUES (${now}, ${command}, ${err.code})`.execute(this.#db);
      }
      throw err;
    }
  }
}

/** The user with this email, locked; the owner's policies show only the one the settings name. */
async function lookUp(trx: Kysely<MainDb>, email: string): Promise<UserRow | undefined> {
  await sql`SELECT set_config('app.auth_email', ${email}, true)`.execute(trx);
  const { rows } = await sql<UserRow>`
    SELECT id, platform_admin FROM app.users WHERE email = ${email}`.execute(trx);
  const row = rows[0];
  if (row === undefined) return undefined;
  await sql`SELECT set_config('app.auth_user_id', ${row.id}, true)`.execute(trx);
  // Two commands for one person take turns, and the second sees what the first did.
  const locked = await sql<UserRow>`
    SELECT id, platform_admin FROM app.users WHERE id = ${row.id}::uuid FOR UPDATE`.execute(trx);
  return locked.rows[0];
}

async function operator(trx: Kysely<MainDb>, email: string): Promise<UserRow> {
  const user = await lookUp(trx, email);
  if (user?.platform_admin !== true) throw new OperatorRefused('not_operator');
  return user;
}

async function wasOperator(trx: Kysely<MainDb>, userId: string): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`
    SELECT EXISTS (SELECT 1 FROM app.platform_audit_events e
                    WHERE e.user_id = ${userId}::uuid AND e.action = 'operator.added')
       AND NOT EXISTS (SELECT 1 FROM app.memberships m WHERE m.user_id = ${userId}::uuid)
        AS ok`.execute(trx);
  return rows[0]?.ok === true;
}

async function link(trx: Kysely<MainDb>, userId: string, now: Date): Promise<OperatorLink> {
  await voidLinks(trx, userId, now);
  const { token, expiresAt } = await issuePasswordReset(
    {
      createReset: async (hash, user, createdAt, expires) => {
        await sql`
          INSERT INTO app.password_resets (token_hash, user_id, created_at, expires_at)
          VALUES (${hash}, ${user}::uuid, ${createdAt}, ${expires})`.execute(trx);
      },
    },
    userId,
    now,
  );
  return { userId, token, expiresAt };
}

async function voidLinks(trx: Kysely<MainDb>, userId: string, now: Date): Promise<void> {
  await sql`UPDATE app.password_resets SET used_at = ${now}
             WHERE user_id = ${userId}::uuid AND used_at IS NULL`.execute(trx);
}

async function endSessions(trx: Kysely<MainDb>, userId: string, now: Date): Promise<number> {
  const { rows } = await sql<{ n: string }>`
    SELECT app.session_revoke_user(${userId}::uuid, ${now}) AS n`.execute(trx);
  return Number(rows[0]?.n ?? 0);
}

/** Password, two-step sign-in and recovery codes go; the last 10 password hashes stay (USR-3). */
async function clearSignIn(trx: Kysely<MainDb>, userId: string, now: Date): Promise<void> {
  await sql`DELETE FROM app.recovery_codes WHERE user_id = ${userId}::uuid`.execute(trx);
  await sql`DELETE FROM app.user_auth WHERE user_id = ${userId}::uuid`.execute(trx);
  await endSessions(trx, userId, now);
}

async function audit(
  trx: Kysely<MainDb>,
  userId: string,
  action: string,
  params: Readonly<Record<string, unknown>>,
  now: Date,
): Promise<void> {
  // The console's own audit function needs a signed-in admin, and there may be none yet. The row
  // names the operator it is about; `by` says it was the command.
  await sql`
    INSERT INTO app.platform_audit_events (occurred_at, user_id, action, params)
    VALUES (${now}, ${userId}::uuid, ${action},
            ${JSON.stringify({ ...params, by: 'operator_command' })}::jsonb)`.execute(trx);
}
