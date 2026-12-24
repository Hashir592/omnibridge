import { randomUUID } from 'node:crypto';
import { Notifier, type TenantContext } from '@omnibridge/core';
import {
  createMainDb,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
  NoteRepository,
  NotificationRepository,
  ReminderRepository,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { emailOnRaise, type JobQueue, type RunningJob } from '@omnibridge/queue';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { notifyEmailHandler } from './notify-mail.ts';
import { remindersDueHandler, sweepReminders } from './reminders.ts';

const SECRET = 'Zebra-crossing-7731';
type Sent = { type: string; key: string; payload: Record<string, unknown> };

/** T-1401: a reminder's notice and email, once for each due time, to one person (ADR-114 7). */
describe('reminders that are due (T-1401)', () => {
  let cluster: RoleCluster;
  let worker: MainDbHandle;
  let web: MainDbHandle;
  let owner: pg.Pool;
  let tenancy: Tenancy;
  let logged = '';
  let now = new Date('2027-01-30T08:00:00Z');
  /** What the queue was given; a repeat of a key is one job, as in pg-boss. */
  let jobs: Sent[] = [];
  const clock = { now: () => now };
  const W = randomUUID();
  const quiet = randomUUID();
  const admin = randomUUID();
  const maker = randomUUID();
  const helper = randomUUID();

  const queue: Pick<JobQueue, 'send'> = {
    send: (def, input) => {
      const known = jobs.some((j) => j.type === def.type && j.key === input.idempotencyKey);
      if (!known)
        jobs.push({
          type: def.type,
          key: input.idempotencyKey,
          payload: input.payload as Record<string, unknown>,
        });
      return Promise.resolve({ id: randomUUID(), created: !known });
    },
  };
  const as = <T>(userId: string, fn: (ctx: TenantContext) => Promise<T>) =>
    new Tenancy(web.db).run({ workspaceId: W, companyIds: [], userId }, fn);
  const reminders = () => new ReminderRepository(web.db, clock);
  const remind = (over: object = {}) =>
    as(maker, (ctx) =>
      reminders().create(ctx, {
        title: SECRET,
        details: SECRET,
        day: '2027-01-30',
        time: '09:00',
        recurrence: 'none',
        assigneeId: helper,
        ...over,
      }),
    );
  const run = (crash = false) => {
    const store = new NotificationRepository(worker.db);
    const notifier = new Notifier({
      store,
      now: clock.now,
      onRaised: async (...args) => {
        await emailOnRaise({ queue, recipients: store })(...args);
        if (crash) throw new Error('the worker stopped here');
      },
    });
    const handler = remindersDueHandler({
      reminders: new ReminderRepository(worker.db, clock),
      notifier,
    });
    return tenancy.runWorkspace({ workspaceId: W }, (ctx) =>
      handler({ ctx } as RunningJob<Record<string, never>>),
    );
  };
  const notices = async () =>
    (
      await owner.query<{ user_id: string; version: string; resolved: boolean; row: string }>(
        `SELECT user_id, version, resolved_at IS NOT NULL AS resolved, n::text AS row
           FROM app.notifications n ORDER BY created_at, id`,
      )
    ).rows;
  const emailJobs = () => jobs.filter((j) => j.type === 'notify.email');
  const setTabs = (userId: string, tabs: string[]) =>
    tenancy.runWorkspace({ workspaceId: W }, (ctx) =>
      new MemberAccessRepository(worker.db).set(ctx, userId, {
        role: 'member',
        tabs,
        companyIds: [],
      }),
    );

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    web = createMainDb({ ...cluster.connection('ob_app'), max: 3 });
    worker = createMainDb({ ...cluster.connection('ob_worker'), max: 3 });
    tenancy = new Tenancy(worker.db);
    const setUp = new Tenancy(web.db);
    for (const [workspaceId, userId] of [
      [W, admin],
      [quiet, randomUUID()],
    ] as const) {
      await setUp.run({ workspaceId, companyIds: [], userId }, async (ctx) => {
        await new WorkspaceRepository(web.db).create(ctx, { name: 'Reminders' });
        await new UserRepository(web.db).create(ctx, {
          id: userId,
          email: `${userId}@example.test`,
          name: 'Ada Admin',
        });
        await new MembershipRepository(web.db).add(ctx, { userId, role: 'admin' });
      });
    }
    for (const id of [maker, helper]) {
      await setUp.run({ workspaceId: W, companyIds: [], userId: id }, (ctx) =>
        new UserRepository(web.db).create(ctx, { id, email: `${id}@example.test`, name: 'Child' }),
      );
      await setUp.runWorkspace({ workspaceId: W }, async (ctx) => {
        await new MembershipRepository(web.db).add(ctx, { userId: id, role: 'member' });
      });
    }
  }, 180_000);
  beforeEach(async () => {
    await owner.query('DELETE FROM app.notifications; DELETE FROM app.reminders');
    jobs = [];
    now = new Date('2027-01-30T08:00:00Z');
    await setTabs(maker, ['reminders']);
    await setTabs(helper, ['reminders']);
  });
  afterAll(async () => {
    await worker.destroy();
    await web.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  it('[TOOL-1] one notice and one email at the due time, to the person it is for, without its text', async () => {
    await remind();
    now = new Date('2027-01-30T08:59:59Z');
    expect(await run()).toEqual({ told: 0 });
    now = new Date('2027-01-30T09:00:00Z');
    expect(await run()).toEqual({ told: 1 });
    expect(await run()).toEqual({ told: 0 });
    const [notice, ...more] = await notices();
    expect(more).toEqual([]);
    expect(notice?.user_id).toBe(helper);
    expect(notice?.row).not.toContain(SECRET);
    expect(emailJobs().map((j) => j.payload.user_id)).toEqual([helper]);

    const mails: { to: string; text: string }[] = [];
    const email = notifyEmailHandler({
      tenancy,
      notifications: new NotificationRepository(worker.db),
      mailer: {
        send: (to, mail) => {
          mails.push({ to, text: JSON.stringify(mail) });
          return Promise.resolve('<mock@id>');
        },
      },
      appOrigin: 'https://app.omnibridge.test',
      logger: createLogger({
        service: 'test',
        version: '0',
        destination: {
          write: (line: string) => {
            logged += line;
            return 0;
          },
        },
      }),
      now: clock.now,
    });
    const payload = emailJobs()[0]?.payload as {
      notification_id: string;
      user_id: string;
      version: number;
    };
    const job = { envelope: { workspace_id: W }, payload } as Parameters<typeof email.prepare>[0];
    const outcome = await email.prepare(job);
    await tenancy.runWorkspace({ workspaceId: W }, (ctx) => email.commit({ ...job, ctx }, outcome));
    expect(await email.prepare(job)).toEqual({ sent: false, reason: 'already_sent' });
    expect(mails).toHaveLength(1);
    expect(mails[0]?.to).toBe(`${helper}@example.test`);
    expect(mails[0]?.text).toContain('Reminder due');
    expect(mails[0]?.text).toContain('/notifications/');
    expect(mails[0]?.text).not.toContain(SECRET);
    expect(logged).not.toContain(SECRET);
  });

  it('[TOOL-1] a run that stops half way tells nobody, and the next one tells once', async () => {
    await remind();
    now = new Date('2027-01-30T09:01:00Z');
    await expect(run(true)).rejects.toThrow('stopped here');
    expect(await notices()).toEqual([]);
    jobs = []; // the queue's part was in the same transaction
    expect(await run()).toEqual({ told: 1 });
    expect(await notices()).toHaveLength(1);
    expect(emailJobs()).toHaveLength(1);
  });

  it('[TOOL-1] two runs at once tell once', async () => {
    await remind();
    now = new Date('2027-01-30T09:01:00Z');
    const told = (await Promise.all([run(), run(), run()])) as { told: number }[];
    expect(told.reduce((n, r) => n + r.told, 0)).toBe(1);
    expect(emailJobs()).toHaveLength(1);
  });

  it('[TOOL-1] a snooze is a new due time with its own notice and email; a completed one has none', async () => {
    const { id } = await remind();
    now = new Date('2027-01-30T09:00:00Z');
    await run();
    await as(helper, (ctx) => reminders().snooze(ctx, id, 1, 'hour'));
    expect((await notices())[0]).toMatchObject({ resolved: true });
    expect(await run()).toEqual({ told: 0 });
    now = new Date('2027-01-30T10:00:00Z');
    expect(await run()).toEqual({ told: 1 });
    expect(await notices()).toMatchObject([{ resolved: false, version: '2' }]);
    expect(emailJobs().map((j) => j.payload.version)).toEqual([1, 2]);

    await as(maker, (ctx) => reminders().snooze(ctx, id, 2, 'hour'));
    await as(helper, (ctx) => reminders().complete(ctx, id, 3));
    now = new Date('2027-01-30T12:00:00Z');
    expect(await run()).toEqual({ told: 0 });
  });

  it('[TOOL-1] a repeating one that nobody completes is told once, not every day', async () => {
    await remind({ recurrence: 'daily' });
    for (const day of ['30', '31']) {
      now = new Date(`2027-01-${day}T09:00:00Z`);
      await run();
    }
    expect(emailJobs()).toHaveLength(1);
  });

  it('[TOOL-1] given to somebody else, the notice moves with it', async () => {
    const { id } = await remind();
    now = new Date('2027-01-30T09:00:00Z');
    await run();
    await as(maker, (ctx) =>
      reminders().update(ctx, id, 1, {
        title: SECRET,
        details: '',
        day: '2027-01-30',
        time: '09:00',
        recurrence: 'none',
        assigneeId: admin,
      }),
    );
    expect(await run()).toEqual({ told: 1 });
    expect(await notices()).toMatchObject([{ user_id: admin, resolved: false }]);
    expect(emailJobs().map((j) => j.payload.user_id)).toEqual([helper, admin]);
  });

  it('[TOOL-1][PERM-3] when the person it is for has lost the tab, its maker is told; with neither, nobody', async () => {
    await remind();
    await setTabs(helper, []);
    now = new Date('2027-01-30T09:00:00Z');
    await run();
    expect((await notices()).map((n) => n.user_id)).toEqual([maker]);
    await owner.query('DELETE FROM app.notifications; DELETE FROM app.reminders');
    await setTabs(helper, ['reminders']);
    await remind();
    await setTabs(helper, []);
    await setTabs(maker, []);
    expect(await run()).toEqual({ told: 0 });
    expect(await notices()).toEqual([]);
  });

  it('[TOOL-1] the sweep sends a job only for a workspace with something to tell', async () => {
    await remind();
    const sweep = () =>
      sweepReminders({
        directory: { listIds: () => Promise.resolve([W, quiet]) },
        tenancy,
        reminders: new ReminderRepository(worker.db, clock),
        queue,
        now,
      });
    expect(await sweep()).toBe(0);
    now = new Date('2027-01-30T09:00:10Z');
    expect(await sweep()).toBe(1);
    // A second sweep in that minute is the same job.
    await sweep();
    expect(jobs.filter((j) => j.type === 'reminders.due')).toHaveLength(1);
  });

  it('[TOOL-2] the worker cannot read a note', async () => {
    await owner.query(
      `INSERT INTO app.notes (workspace_id, id, title, body, shared, author_id, created_at, updated_at)
       VALUES ($1, $2, 'T', 'B', true, $3, now(), now())`,
      [W, randomUUID(), maker],
    );
    const seen = await tenancy.runWorkspace({ workspaceId: W }, (ctx) =>
      new NoteRepository(worker.db).list(ctx, { limit: 20, offset: 0 }),
    );
    expect(seen).toEqual({ items: [], total: 0 });
  });
});
