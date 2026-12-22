import type { Kysely } from 'kysely';
import type { MainDb } from './schema.ts';

/** T-2203: a stub, so the tests fail on what it does. */
export interface OperatorLink {
  userId: string;
  token: string;
  expiresAt: Date;
}

export class OperatorAccounts {
  readonly db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.db = db;
  }

  add(input: { email: string; name: string }, now: Date): Promise<OperatorLink> {
    return Promise.resolve({ userId: input.email, token: '', expiresAt: now });
  }
}
