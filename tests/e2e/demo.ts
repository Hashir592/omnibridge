import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';

/**
 * DEV ONLY demo sign-ins, the same values as apps/web/src/auth/dev-seed.ts (the seed service puts
 * them in the dev stack's database only). Synthetic; never reuse any of them.
 */
export interface DemoUser {
  email: string;
  password: string;
  totpSecret: Buffer;
}

export const DEMO: DemoUser = {
  email: 'demo.admin@example.test',
  password: 'DEV ONLY lantern harbour 2026',
  totpSecret: Buffer.from('DEV-ONLY-TOTP-SECRET', 'utf8'),
};

/** A child: Home (not built), Orders, Stock & Catalogue and Finance, for two of three companies. */
export const DEMO_CHILD: DemoUser = {
  email: 'demo.child@example.test',
  password: 'DEV ONLY lantern harbour 2026',
  totpSecret: Buffer.from('DEV-ONLY-TOTP-CHILD!', 'utf8'),
};

/** RFC 6238 TOTP (SHA-1, 30 s, 6 digits), as the authenticator app computes it. */
export function totp(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 15;
  const value = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(value).padStart(6, '0');
}

export const step = () => Math.floor(Date.now() / 30_000);

/**
 * DEV ONLY: makes a demo user a platform operator in the dev stack, or takes it back. Only the
 * database owner may set the flag (SEC-3): neither the app nor the dev seed can, so there is no
 * seeded operator and the test sets it here. On a stack with another name, set
 * COMPOSE_PROJECT_NAME.
 */
export function setOperator(user: DemoUser, on: boolean): void {
  const compose = join(import.meta.dirname, '../../infra/compose');
  const out = execFileSync(
    'docker',
    [
      'compose',
      ...['-f', join(compose, 'compose.yaml'), '-f', join(compose, 'compose.dev.yaml')],
      ...['exec', '-T', 'db-main', 'psql', '-U', 'postgres', '-d', 'omnibridge', '-Atc'],
      `UPDATE app.users SET platform_admin = ${String(on)} WHERE email = '${user.email}' RETURNING 1`,
    ],
    { encoding: 'utf8' },
  );
  if (!out.startsWith('1')) throw new Error(`no demo user ${user.email} in this stack: ${out}`);
}
