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

/** A platform operator with no workspace: only the console opens for them (PLAT-1). */
export const DEMO_OPERATOR: DemoUser = {
  email: 'demo.operator@example.test',
  password: 'DEV ONLY lantern harbour 2026',
  totpSecret: Buffer.from('DEV-ONLY-TOTP-OPERAT', 'utf8'),
};

/** The key an authenticator app is given, as the set-up screen shows it (base32, in groups). */
export function base32(text: string): Buffer {
  const bits = Array.from(text.replaceAll(/\s/g, ''))
    .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2)));
}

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
 * Runs the operator command (T-2203) the way the runbook does, in its own one-off container, and
 * returns what it printed. On a stack with another name, set COMPOSE_PROJECT_NAME.
 */
export function operatorCommand(...args: string[]): string {
  const compose = join(import.meta.dirname, '../../infra/compose');
  return execFileSync(
    'docker',
    [
      'compose',
      ...['-f', join(compose, 'compose.yaml'), '-f', join(compose, 'compose.dev.yaml')],
      ...['--profile', 'ops', 'run', '--rm', '-T', 'operator', ...args],
    ],
    { encoding: 'utf8' },
  );
}
