import { createHash, randomUUID } from 'node:crypto';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createMainDb,
  migrateMain,
  SIGNUP_LINK_MS,
  SignupMails,
  type MainDbHandle,
} from './index.ts';

const sha = (v: string) => createHash('sha256').update(v).digest();
const T0 = new Date('2026-12-26T09:00:00.000Z');
const HOUR = 3_600_000;
const at = (ms: number) => new Date(T0.getTime() + ms);
const EMAIL = 'ann@example.test';

/** The worker's side of open sign-up (0120, TEN-8) on a real db-main, with web's requests. */
describe('sign-up mails (TEN-8)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let web: pg.Pool;
  let worker: MainDbHandle;
  let mails: SignupMails;
  const operator = randomUUID();

  /** The platform flag `public_signup`. */
  const flag = (on: boolean) =>
    root.query(
      `INSERT INTO app.platform_settings (key, value, updated_at, updated_by)
       VALUES ('public_signup', to_jsonb($1::boolean), $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [on, T0, operator],
    );

  /** One request at the sign-up page, as web makes it. */
  const request = async (email: string, now: Date) => {
    const { rows } = await web.query<{ verdict: string }>(
      `SELECT app.signup_allow('request', $1, $2, $3, $4) AS verdict`,
      [sha(`key ${email}`), email, '192.0.2.10', now],
    );
    return rows[0]?.verdict;
  };

  /** The email a link is for, as web looks it up; undefined when the link does not work. */
  const find = async (token: string, now: Date) => {
    const { rows } = await web.query<{ email: string; user_exists: boolean; expires_at: Date }>(
      'SELECT * FROM app.signup_find($1, $2)',
      [sha(token), now],
    );
    return rows[0];
  };

  const count = async (table: 'signups' | 'signup_attempts') => {
    const { rows } = await root.query<{ n: number }>(`SELECT count(*)::int AS n FROM app.${table}`);
    return rows[0]?.n;
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    // ob_app is a member of ob_auth, which holds web's sign-up functions (ADR-051).
    web = new pg.Pool({ ...cluster.connection('ob_app'), max: 1 });
    worker = createMainDb({ ...cluster.connection('ob_worker'), max: 2 });
    mails = new SignupMails(worker.db);
    await root.query(
      `INSERT INTO app.users (id, email, name, platform_admin)
       VALUES ($1, 'operator@example.test', 'Operator', true)`,
      [operator],
    );
  }, 300_000);

  afterAll(async () => {
    await web.end();
    await worker.destroy();
    await root.end();
    await cluster.container.stop();
  });

  beforeEach(async () => {
    await root.query('DELETE FROM app.signups');
    await root.query('DELETE FROM app.signup_attempts');
    await flag(true);
  });

  it('[TEN-8] while the flag is off nothing is stored, due or linked', async () => {
    await flag(false);
    expect(await request(EMAIL, T0)).toBe('closed');
    expect(await count('signups')).toBe(0);
    // One that was asked for before it was turned off waits, and is due once it is on again.
    await flag(true);
    expect(await request(EMAIL, T0)).toBe('ok');
    await flag(false);
    expect(await mails.due(T0, 20)).toEqual([]);
    expect(await mails.link(EMAIL, sha('one'), T0)).toBe(false);
    await flag(true);
    expect(await mails.due(T0, 20)).toEqual([EMAIL]);
  });

  it('[TEN-8][CAP-3] S5-20261226-03: a refused request stores no row, whichever cap refused it', async () => {
    const ask = (email: string, ip: string) =>
      web
        .query<{ verdict: string }>(
          `SELECT app.signup_allow('request', $1, $2, $3, $4) AS verdict`,
          [sha(`key ${email}`), email, ip, T0],
        )
        .then((r) => r.rows[0]?.verdict);
    for (let n = 0; n < 10; n += 1) {
      expect(await ask(`one-${String(n)}@example.test`, '192.0.2.1')).toBe('ok');
    }
    for (let n = 0; n < 20; n += 1) {
      expect(await ask(`more-${String(n)}@example.test`, '192.0.2.1')).toBe('capped');
    }
    expect(await count('signup_attempts')).toBe(10);
    for (let n = 10; n < 100; n += 1) {
      const from = `192.0.2.${String(10 + Math.floor(n / 10))}`;
      expect(await ask(`one-${String(n)}@example.test`, from)).toBe('ok');
    }
    expect(await ask('last@example.test', '192.0.2.99')).toBe('global_capped');
    expect(await count('signup_attempts')).toBe(100);
  });

  it('[TEN-8][CAP-3] S5-20261226-03: an unknown link waits for no other address, and its own cap holds', async () => {
    const guess = (pool: pg.Pool, ip: string) =>
      pool
        .query<{ verdict: string }>(
          `SELECT app.signup_allow('complete', NULL, NULL, $1, $2) AS verdict`,
          [ip, T0],
        )
        .then((r) => r.rows[0]?.verdict);
    // Somebody holds the platform-wide lock, as a request for a link does.
    const holder = await root.connect();
    const impatient = new pg.Pool({
      ...cluster.connection('ob_app'),
      max: 8,
      statement_timeout: 5_000,
    });
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_advisory_xact_lock(hashtext('app.signup_allow'))`);
      expect(await guess(impatient, '192.0.2.40')).toBe('ok');
      // Forty at the same moment from one address: 30 an hour may go on.
      const many = await Promise.all(
        Array.from({ length: 40 }, () => guess(impatient, '192.0.2.41')),
      );
      expect(many.filter((v) => v === 'ok')).toHaveLength(30);
      expect(many.filter((v) => v === 'capped')).toHaveLength(10);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await impatient.end();
    }
  });

  it('[TEN-8][CAP-3] S5-20261226-03: each of the three counts reads an index of allowed rows only', async () => {
    // Many people in one hour, none over a cap.
    await root.query(
      `INSERT INTO app.signup_attempts (kind, key, ip, attempted_at, allowed)
       SELECT k, decode(md5(k || g), 'hex'), '10.0.0.0'::inet + g, now() - g * interval '1 second', true
         FROM generate_series(1, 3000) g, unnest(ARRAY['request', 'complete']) k`,
    );
    await root.query('ANALYZE app.signup_attempts');
    const plan = async (where: string) => {
      const { rows } = await root.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT count(*) FROM app.signup_attempts a
          WHERE a.allowed AND ${where} AND a.attempted_at > now() - interval '1 hour'`,
      );
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    };
    const used = [
      ["a.kind = 'complete' AND a.key = '\\x01'", 'signup_attempts_by_key'],
      ["a.kind = 'complete' AND a.ip = '192.0.2.1'", 'signup_attempts_by_ip'],
    ] as const;
    for (const [where, index] of used) expect(await plan(where)).toContain(index);
    const { rows } = await root.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'app' AND indexname = ANY ($1)`,
      [[...used.map(([, index]) => index), 'signup_attempts_requests']],
    );
    expect(rows).toHaveLength(3);
    for (const { indexdef } of rows) expect(indexdef).toMatch(/WHERE \(?allowed/);
  });

  it('[TEN-8] a request is due until its link was mailed; the link then works for 24 hours', async () => {
    expect(await request(EMAIL, T0)).toBe('ok');
    expect(await mails.due(T0, 20)).toEqual([EMAIL]);
    expect(await mails.link(EMAIL, sha('one'), T0)).toBe(true);
    // Stored but not mailed (the worker stopped here): still due.
    expect(await mails.due(T0, 20)).toEqual([EMAIL]);
    // Another link's mail says nothing about this one.
    await mails.mailed(EMAIL, sha('other'));
    expect(await mails.due(T0, 20)).toEqual([EMAIL]);
    await mails.mailed(EMAIL, sha('one'));
    expect(await mails.due(T0, 20)).toEqual([]);
    expect(await mails.link(EMAIL, sha('two'), T0)).toBe(false);
    expect(await mails.link('nobody@example.test', sha('two'), T0)).toBe(false);
    expect(await find('one', T0)).toEqual({
      email: EMAIL,
      user_exists: false,
      expires_at: at(SIGNUP_LINK_MS),
    });
    expect(await find('one', at(SIGNUP_LINK_MS))).toBeUndefined();
  });

  it('[TEN-8] the oldest request comes first, and never more than the limit', async () => {
    await request('late@example.test', at(2_000));
    await request('early@example.test', T0);
    await request('middle@example.test', at(1_000));
    expect(await mails.due(at(3_000), 2)).toEqual(['early@example.test', 'middle@example.test']);
  });

  it('[TEN-8] asked again after the mail, it is due again; the old link works until the new one is stored', async () => {
    await request(EMAIL, T0);
    await mails.link(EMAIL, sha('one'), T0);
    await mails.mailed(EMAIL, sha('one'));
    expect(await request(EMAIL, at(HOUR / 2))).toBe('ok');
    expect(await mails.due(at(HOUR / 2), 20)).toEqual([EMAIL]);
    expect((await find('one', at(HOUR / 2)))?.email).toBe(EMAIL);
    expect(await mails.link(EMAIL, sha('two'), at(HOUR / 2))).toBe(true);
    expect(await find('one', at(HOUR / 2))).toBeUndefined();
    expect((await find('two', at(HOUR / 2)))?.expires_at).toEqual(at(HOUR / 2 + SIGNUP_LINK_MS));
    expect(await count('signups')).toBe(1);
  });

  it('[TEN-8] after five tries it is given up, until somebody asks again', async () => {
    await request(EMAIL, T0);
    for (const n of [1, 2, 3, 4, 5]) {
      expect(await mails.due(T0, 20), `try ${String(n)}`).toEqual([EMAIL]);
      expect(await mails.link(EMAIL, sha(`try ${String(n)}`), T0)).toBe(true);
    }
    expect(await mails.due(T0, 20)).toEqual([]);
    expect(await request(EMAIL, at(1_000))).toBe('ok');
    expect(await mails.due(at(1_000), 20)).toEqual([EMAIL]);
  });

  it('[TEN-8] what is older than 24 hours is gone, whether the flag is on or off', async () => {
    for (const on of [true, false]) {
      await flag(true);
      await request('never-mailed@example.test', T0);
      await request(EMAIL, T0);
      await mails.link(EMAIL, sha(`late link ${String(on)}`), at(HOUR));
      await mails.mailed(EMAIL, sha(`late link ${String(on)}`));
      await flag(on);
      await mails.due(at(SIGNUP_LINK_MS), 20);
      expect([await count('signups'), await count('signup_attempts')]).toEqual([2, 2]);
      // The one without a link goes 24 hours after its request, the other 24 hours after its link.
      await mails.due(at(SIGNUP_LINK_MS + 1), 20);
      expect([await count('signups'), await count('signup_attempts')]).toEqual([1, 0]);
      await mails.due(at(HOUR + SIGNUP_LINK_MS + 1), 20);
      expect(await count('signups')).toBe(0);
    }
  });

  it('[TEN-8][SEC-3] neither role reads the tables, and each may call only its own functions', async () => {
    for (const pool of [web, worker.pool]) {
      for (const table of ['signups', 'signup_attempts']) {
        await expect(pool.query(`SELECT * FROM app.${table}`)).rejects.toThrow(/permission denied/);
      }
    }
    const forWorker: [string, unknown[]][] = [
      ['SELECT * FROM app.signup_mails_due($1, 20)', [T0]],
      ['SELECT app.signup_link($1, $2, $3)', [EMAIL, sha('x'), T0]],
      ['SELECT app.signup_mailed($1, $2)', [EMAIL, sha('x')]],
    ];
    for (const [text, values] of forWorker) {
      await expect(web.query(text, values), text).rejects.toThrow(/permission denied for function/);
    }
    const forWeb: [string, unknown[]][] = [
      ['SELECT app.signup_open()', []],
      [`SELECT app.signup_allow('request', $1, $2, '192.0.2.10', $3)`, [sha('key'), EMAIL, T0]],
      ['SELECT * FROM app.signup_find($1, $2)', [sha('x'), T0]],
      [
        `SELECT app.signup_complete($1, $2, 'Name', $3, 'Ann', NULL, $4)`,
        [sha('x'), randomUUID(), operator, T0],
      ],
    ];
    for (const [text, values] of forWeb) {
      await expect(worker.pool.query(text, values), text).rejects.toThrow(
        /permission denied for function/,
      );
    }
  });
});
