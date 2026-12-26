import { createHash } from 'node:crypto';
import { createLogger } from '@omnibridge/logger';
import type { Email } from '@omnibridge/mail';
import { describe, expect, it } from 'vitest';
import { sendSignupLinks } from './signup-mails.ts';

const APP = 'https://app.example.test';
const NOW = new Date('2026-12-26T10:00:00Z');

/** app.signups as the worker sees it, and a mail server that refuses the addresses in `refuse`. */
function fixture(emails: readonly string[], options: { refuse?: string[]; gone?: string[] } = {}) {
  const waiting = new Set(emails);
  const stored = new Map<string, string>();
  const marked: { email: string; hash: string }[] = [];
  const mails: { to: string; email: Email }[] = [];
  const limits: number[] = [];
  const lines: string[] = [];
  const run = () =>
    sendSignupLinks({
      signups: {
        due: (_now, limit) => {
          limits.push(limit);
          return Promise.resolve([...waiting]);
        },
        link: (email, tokenHash) => {
          if (options.gone?.includes(email) === true) return Promise.resolve(false);
          stored.set(email, tokenHash.toString('hex'));
          return Promise.resolve(true);
        },
        mailed: (email, tokenHash) => {
          marked.push({ email, hash: tokenHash.toString('hex') });
          waiting.delete(email);
          return Promise.resolve();
        },
      },
      mailer: {
        send: (to, email) => {
          if (options.refuse?.includes(to) === true) {
            return Promise.reject(
              Object.assign(new Error(`550 <${to}> refused`), { code: 'EENVELOPE' }),
            );
          }
          mails.push({ to, email });
          return Promise.resolve('id');
        },
      },
      appOrigin: APP,
      logger: createLogger({
        service: 'worker',
        version: 'test',
        destination: { write: (line: string) => (lines.push(line), true) },
      }),
      now: () => NOW,
    });
  /** The token in the link that was mailed. */
  const tokenOf = (to: string) =>
    /\/signup\/([\w-]+)/.exec(mails.find((m) => m.to === to)?.email.text ?? '')?.[1] ?? '';
  return { run, stored, marked, mails, limits, lines, tokenOf };
}

describe('auth.signup-mails (TEN-8)', () => {
  it('[TEN-8] a link is mailed once and marked; only the SHA-256 of its token is stored', async () => {
    const f = fixture(['ann@example.test', 'bob@example.test']);
    expect(await f.run()).toBe(2);
    expect(f.mails.map((m) => m.to)).toEqual(['ann@example.test', 'bob@example.test']);
    const token = f.tokenOf('ann@example.test');
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(token).not.toBe(f.tokenOf('bob@example.test'));
    expect(f.mails[0]?.email.text).toContain(`${APP}/signup/${token}`);
    expect(f.mails[0]?.email.text).toContain('24 hours');
    const hash = createHash('sha256').update(token).digest('hex');
    expect(f.stored.get('ann@example.test')).toBe(hash);
    expect(f.marked[0]).toEqual({ email: 'ann@example.test', hash });
    expect(await f.run()).toBe(0);
    expect(f.mails).toHaveLength(2);
    expect(f.limits).toEqual([20, 20]);
  });

  it('[TEN-8] nothing is mailed when the link could not be stored', async () => {
    const f = fixture(['ann@example.test', 'bob@example.test'], { gone: ['ann@example.test'] });
    expect(await f.run()).toBe(1);
    expect(f.mails.map((m) => m.to)).toEqual(['bob@example.test']);
    expect(f.marked.map((m) => m.email)).toEqual(['bob@example.test']);
  });

  it('[TEN-8] a mail that fails does not stop the next one, and the run fails so it is retried', async () => {
    const f = fixture(['ann@example.test', 'bob@example.test'], { refuse: ['ann@example.test'] });
    await expect(f.run()).rejects.toThrow('1 sign-up mails failed, 1 sent');
    expect(f.mails.map((m) => m.to)).toEqual(['bob@example.test']);
    // Not marked: it is still due.
    expect(f.marked.map((m) => m.email)).toEqual(['bob@example.test']);
    expect(f.lines.join('')).toContain('EENVELOPE');
  });

  it('[TEN-8][MAIL-2] an address that is not plain gets no mail, and is not looked at again', async () => {
    const odd = '"ann, bob"@example.test';
    const f = fixture([odd]);
    expect(await f.run()).toBe(0);
    expect(f.mails).toEqual([]);
    expect(f.marked).toEqual([{ email: odd, hash: f.stored.get(odd) }]);
    expect(f.lines.join('')).toContain('auth.mail_skipped');
    await f.run();
    expect(f.marked).toHaveLength(1);
  });

  it('[TEN-8][SEC-5] no address and no token is in a log line or in the error', async () => {
    const odd = '"ann, bob"@example.test';
    const f = fixture([odd, "o'neil@example.test", 'bob@example.test'], {
      refuse: ["o'neil@example.test"],
    });
    const error: unknown = await f.run().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    const said = `${f.lines.join('')}${String(error)}${error instanceof Error ? (error.stack ?? '') : ''}`;
    expect(f.lines).toHaveLength(2);
    for (const secret of [
      'example.test',
      'neil',
      'ann',
      'bob',
      f.tokenOf('bob@example.test'),
      ...f.stored.values(),
    ]) {
      expect(secret).not.toBe('');
      expect(said).not.toContain(secret);
    }
  });
});
