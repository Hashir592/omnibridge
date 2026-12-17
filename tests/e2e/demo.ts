import { createHmac } from 'node:crypto';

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
