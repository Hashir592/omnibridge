import { sql, type Kysely } from 'kysely';
import type { MainDb } from './schema.ts';

/** How long a sign-up link works (TEN-8): app.signup_link (0120) stores the same 24 hours. */
export const SIGNUP_LINK_MS = 24 * 3_600_000;

/**
 * The worker's side of open sign-up (TEN-8, 0120), as ob_worker. A sign-up has no workspace yet, so
 * these run outside any tenant context and reach app.signups only through its definer functions.
 */
export class SignupMails {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  /** Emails that wait for a link, oldest first. Also deletes what is past its 24 hours. */
  async due(now: Date, limit: number): Promise<string[]> {
    const { rows } = await sql<{ email: string }>`
      SELECT email FROM app.signup_mails_due(${now}, ${limit})`.execute(this.#db);
    return rows.map((r) => r.email);
  }

  /** Stores the SHA-256 of the link about to be mailed; false when nothing waits any more. */
  async link(email: string, tokenHash: Buffer, now: Date): Promise<boolean> {
    const { rows } = await sql<{ stored: boolean }>`
      SELECT app.signup_link(${email}, ${tokenHash}, ${now}) AS stored`.execute(this.#db);
    return rows[0]?.stored === true;
  }

  /** The mail with this link went out: nothing more is due until somebody asks again. */
  async mailed(email: string, tokenHash: Buffer): Promise<void> {
    await sql`SELECT app.signup_mailed(${email}, ${tokenHash})`.execute(this.#db);
  }
}
