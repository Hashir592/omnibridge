import { randomUUID } from 'node:crypto';
import { notificationType, Notifier, type TenantContext } from '@omnibridge/core';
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
import { sessionHeaders, startRoleCluster, stubAuth, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebApp } from './app.ts';

const APP = 'https://app.omnibridge.test';
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
/** Text that must reach nobody but the people it is for: no log, notice or audit event. */
const SECRET = 'Zebra-crossing-7731';
type Body = Record<string, unknown> & { items: Record<string, unknown>[] };

/** T-1401 on real PostgreSQL: reminders and notes, and who can see them (ADR-114 7). */
describe('reminders and notes (T-1401)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let owner: pg.Pool;
  let tenancy: Tenancy;
  let server: ReturnType<typeof buildWebApp>;
  let logged = '';
  let now = new Date('2027-01-30T12:00:00Z');
  const W = randomUUID();
  const admin = randomUUID();
  const maker = randomUUID();
  const helper = randomUUID();
  /** Both tabs, but nothing to do with any of the reminders. */
  const other = randomUUID();
  /** Neither tab. */
  const none = randomUUID();
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W }, fn);

  const send = async (
    userId: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
  ) => {
    const res = await server.inject({
      method,
      url: `/api${url}`,
      headers: {
        ...sessionHeaders({ workspaceId: W, userId, sessionId: `s-${userId}` }),
        origin: APP,
      },
      ...(payload === undefined ? {} : { payload }),
    });
    return {
      status: res.statusCode,
      body: (res.payload === '' ? {} : res.json()) as Body,
    };
  };
  const text = {
    title: `Count the shelf ${SECRET}`,
    details: SECRET,
    due_date: '2027-01-31',
    due_time: '09:00',
    recurrence: 'none',
  };
  const remind = async (over: object = {}) => {
    const res = await send(maker, 'POST', '/reminders', { ...text, assignee_id: helper, ...over });
    expect(res.status).toBe(201);
    return { id: String(res.body.id), body: res.body };
  };
  const write = async (userId: string, over: object = {}) => {
    const res = await send(userId, 'POST', '/notes', { title: SECRET, body: SECRET, ...over });
    expect(res.status).toBe(201);
    return String(res.body.id);
  };
  const ids = async (userId: string, url: string) =>
    (await send(userId, 'GET', url)).body.items.map((r) => r.id);

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    db = createMainDb({ ...cluster.connection('ob_app'), max: 6 });
    tenancy = new Tenancy(db.db);
    const users = new UserRepository(db.db);
    const members = new MembershipRepository(db.db);
    await tenancy.run({ workspaceId: W, companyIds: [], userId: admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name: 'Tools' });
      await users.create(ctx, { id: admin, email: 'admin@example.test', name: 'Ada Admin' });
      await members.add(ctx, { userId: admin, role: 'admin' });
    });
    for (const [id, name, tabs] of [
      [maker, 'Mo Maker', ['reminders', 'notes']],
      [helper, 'Hal Helper', ['reminders', 'notes']],
      [other, 'Oz Other', ['reminders', 'notes']],
      [none, 'Nia None', ['orders']],
    ] as const) {
      await tenancy.run({ workspaceId: W, companyIds: [], userId: id }, (ctx) =>
        users.create(ctx, { id, email: `${id}@example.test`, name }),
      );
      await inW(async (ctx) => {
        await members.add(ctx, { userId: id, role: 'member' });
        await new MemberAccessRepository(db.db).set(ctx, id, {
          role: 'member',
          tabs: [...tabs],
          companyIds: [],
        });
      });
    }
    const clock = { now: () => now };
    server = buildWebApp({
      logger: createLogger({
        service: 'web',
        version: 'test',
        destination: {
          write: (line: string) => {
            logged += line;
            return 0;
          },
        },
      }),
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      tools: {
        reminders: new ReminderRepository(db.db, clock),
        notes: new NoteRepository(db.db, clock),
      },
      notifications: { notifications: new NotificationRepository(db.db) },
    });
    await server.ready();
  }, 180_000);

  afterAll(async () => {
    await server.close();
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  it('[TOOL-1] a reminder is there for its maker and the person it is for; for anybody else it is not', async () => {
    const { id, body } = await remind();
    expect(body).toMatchObject({
      due_at: '2027-01-31T09:00:00.000Z',
      due_date: '2027-01-31',
      due_time: '09:00',
      snoozed: false,
      assignee: { id: helper, name: 'Hal Helper' },
      created_by: { id: maker, name: 'Mo Maker' },
      completed_at: null,
      can_edit: true,
      version: 1,
    });
    for (const [user, canEdit] of [
      [maker, true],
      [helper, false],
    ] as const) {
      const res = await send(user, 'GET', `/reminders/${id}`);
      expect([res.status, res.body.can_edit]).toEqual([200, canEdit]);
      expect(await ids(user, '/reminders')).toContain(id);
    }
    const change = { ...text, assignee_id: helper, expected_version: 1 };
    for (const user of [admin, other]) {
      expect(await ids(user, '/reminders')).not.toContain(id);
      expect((await send(user, 'GET', `/reminders/${id}`)).status).toBe(404);
      expect((await send(user, 'PUT', `/reminders/${id}`, change)).status).toBe(404);
      const version = { expected_version: 1 };
      expect((await send(user, 'POST', `/reminders/${id}/complete`, version)).status).toBe(404);
      const snooze = { ...version, until: 'hour' };
      expect((await send(user, 'POST', `/reminders/${id}/snooze`, snooze)).status).toBe(404);
      expect((await send(user, 'DELETE', `/reminders/${id}`)).status).toBe(404);
    }
    expect((await send(none, 'GET', '/reminders')).status).toBe(403);
    // The person it is for does not change or delete it.
    expect((await send(helper, 'PUT', `/reminders/${id}`, change)).status).toBe(403);
    expect((await send(helper, 'DELETE', `/reminders/${id}`)).status).toBe(403);
    expect((await send(maker, 'DELETE', `/reminders/${id}`)).status).toBe(204);
    expect((await send(maker, 'GET', `/reminders/${id}`)).status).toBe(404);
  });

  it('[TOOL-1][PERM-3] a reminder can only be for somebody with the Reminders tab', async () => {
    const { body } = await send(maker, 'GET', '/reminder-assignees');
    expect(body.items.map((p) => p.name)).toEqual([
      'Mo Maker',
      'Ada Admin',
      'Hal Helper',
      'Oz Other',
    ]);
    for (const assignee of [none, randomUUID()]) {
      const res = await send(maker, 'POST', '/reminders', { ...text, assignee_id: assignee });
      expect([res.status, res.body.code]).toEqual([404, 'not_found']);
    }
  });

  it('[TOOL-1] completing a repeating one makes the next in the future and passes over the missed ones', async () => {
    const { id } = await remind({ due_date: '2027-01-31', recurrence: 'monthly' });
    now = new Date('2027-04-10T08:00:00Z');
    const done = await send(helper, 'POST', `/reminders/${id}/complete`, { expected_version: 1 });
    expect(done.status).toBe(200);
    expect(done.body.completed).toMatchObject({ id, completed_at: now.toISOString(), version: 2 });
    const next = done.body.next as Record<string, unknown>;
    expect(next).toMatchObject({
      due_date: '2027-04-30',
      due_at: '2027-04-30T08:00:00.000Z',
      completed_at: null,
      version: 1,
      created_by: { id: maker },
      assignee: { id: helper },
    });
    // Changing only its title keeps the 31st.
    const kept = await send(maker, 'PUT', `/reminders/${String(next.id)}`, {
      ...text,
      title: 'Another title',
      recurrence: 'monthly',
      due_date: '2027-04-30',
      assignee_id: helper,
      expected_version: 1,
    });
    expect(kept.status).toBe(200);
    // Completed early: the next one is the month after, not this one again.
    const early = await send(helper, 'POST', `/reminders/${String(next.id)}/complete`, {
      expected_version: 2,
    });
    expect((early.body.next as Body).due_date).toBe('2027-05-31');
    const again = await send(helper, 'POST', `/reminders/${id}/complete`, { expected_version: 2 });
    expect([again.status, again.body.code]).toEqual([409, 'conflict']);
    expect(await ids(helper, '/reminders?state=done')).toEqual(
      expect.arrayContaining([id, next.id]),
    );
    now = new Date('2027-01-30T12:00:00Z');
  });

  it('[TOOL-1] two people completing it at once make one next reminder', async () => {
    const { id } = await remind({ recurrence: 'daily', title: 'Raced' });
    const results = await Promise.all(
      [maker, helper, maker, helper].map((u) =>
        send(u, 'POST', `/reminders/${id}/complete`, { expected_version: 1 }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    const { rows } = await owner.query(
      `SELECT 1 FROM app.reminders WHERE title = 'Raced' AND completed_at IS NULL`,
    );
    expect(rows).toHaveLength(1);
  });

  it('[TOOL-1] a snooze moves this time only, and never brings it forward', async () => {
    const { id } = await remind({ due_date: '2027-01-30', due_time: '11:00', recurrence: 'daily' });
    const snooze = async (until: string, version: number) =>
      (await send(helper, 'POST', `/reminders/${id}/snooze`, { until, expected_version: version }))
        .body;
    expect(await snooze('hour', 1)).toMatchObject({
      due_at: '2027-01-30T13:00:00.000Z',
      snoozed: true,
      due_date: '2027-01-30',
      due_time: '11:00',
      version: 2,
    });
    // It is due at 13:00, so tomorrow at its own time; then a week after that.
    expect((await snooze('tomorrow', 2)).due_at).toBe('2027-01-31T11:00:00.000Z');
    expect((await snooze('next_week', 3)).due_at).toBe('2027-02-07T11:00:00.000Z');
    expect(await snooze('hour', 3)).toMatchObject({ status: 409, code: 'version_conflict' });
    // A new time of its own ends the snooze; the title alone does not.
    const edit = async (over: object, version: number) =>
      (
        await send(maker, 'PUT', `/reminders/${id}`, {
          ...text,
          due_date: '2027-01-30',
          due_time: '11:00',
          recurrence: 'daily',
          assignee_id: helper,
          expected_version: version,
          ...over,
        })
      ).body;
    expect(await edit({ title: 'New' }, 4)).toMatchObject({ snoozed: true, title: 'New' });
    expect(await edit({ due_time: '15:00' }, 5)).toMatchObject({
      snoozed: false,
      due_at: '2027-01-30T15:00:00.000Z',
    });
    const { body } = await send(helper, 'POST', `/reminders/${id}/complete`, {
      expected_version: 6,
    });
    expect((body.next as Body).due_at).toBe('2027-01-31T15:00:00.000Z');
  });

  it('[TOOL-1][NTF-2] its notice is for one person: nobody else sees or counts it, an admin included', async () => {
    const { id } = await remind();
    const notices = new NotificationRepository(db.db);
    const as = <T>(userId: string, fn: (ctx: TenantContext) => Promise<T>) =>
      tenancy.run({ workspaceId: W, companyIds: [], userId }, fn);
    const notifier = new Notifier({ store: notices, now: () => now });
    // The worker raises it; here the person it is for stands in, as only they may write it.
    const raise = () =>
      as(helper, (ctx) =>
        notifier.raise(ctx, {
          type: 'reminders.due',
          record: { kind: 'reminder', id },
          userId: helper,
        }),
      );
    await raise();
    expect(notificationType('reminders.due')?.tab).toBe('reminders');
    const seen = async (userId: string) =>
      (await send(userId, 'GET', '/notifications')).body.items.filter(
        (n) => (n.record as { id: string }).id === id,
      );
    expect(await seen(helper)).toHaveLength(1);
    for (const user of [admin, maker, other]) {
      expect(await seen(user)).toEqual([]);
      const count = await send(user, 'GET', '/notifications/unread-count');
      expect(count.body.unread).toBe(0);
      const [notice] = await seen(helper);
      const read = await send(user, 'POST', `/notifications/${String(notice?.id)}/read`);
      expect(read.status).toBe(404);
    }
    // Its maker completes it, and the other person's notice is resolved.
    const done = await send(maker, 'POST', `/reminders/${id}/complete`, { expected_version: 1 });
    expect(done.status).toBe(200);
    expect((await seen(helper))[0]).toMatchObject({ state: 'resolved' });
    // Somebody who cannot see the reminder cannot resolve its notice either.
    await raise();
    const resolveAs = async (userId: string) => {
      const client = await owner.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE ob_app');
        await client.query(
          `SELECT set_config('app.workspace_id', $1, true), set_config('app.user_id', $2, true)`,
          [W, userId],
        );
        await client.query(`SELECT app.reminder_notice_resolve($1, now())`, [id]);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    };
    await resolveAs(other);
    await resolveAs(admin);
    expect((await seen(helper))[0]).toMatchObject({ state: 'unread' });
    await resolveAs(maker);
    expect((await seen(helper))[0]).toMatchObject({ state: 'resolved' });
  });

  it('[TOOL-2] a private note is never served to another user, an admin included', async () => {
    const id = await write(maker);
    expect((await send(maker, 'GET', `/notes/${id}`)).body).toMatchObject({
      body: SECRET,
      shared: false,
      can_edit: true,
      can_delete: true,
    });
    const change = { title: 'x', body: 'x', shared: true, expected_version: 1 };
    for (const user of [admin, helper]) {
      expect(await ids(user, '/notes')).not.toContain(id);
      expect((await send(user, 'GET', `/notes/${id}`)).status).toBe(404);
      expect((await send(user, 'PUT', `/notes/${id}`, change)).status).toBe(404);
      expect((await send(user, 'DELETE', `/notes/${id}`)).status).toBe(404);
    }
    expect((await send(none, 'GET', '/notes')).status).toBe(403);
    expect((await send(maker, 'DELETE', `/notes/${id}`)).status).toBe(204);
  });

  it('[TOOL-2] a shared note is read by all, changed by its author only, and deleted by an admin too', async () => {
    const id = await write(maker, { shared: true });
    const change = { title: 'x', body: 'x', shared: true, expected_version: 1 };
    for (const [user, canDelete] of [
      [admin, true],
      [helper, false],
    ] as const) {
      const res = await send(user, 'GET', `/notes/${id}`);
      expect(res.body).toMatchObject({ body: SECRET, can_edit: false, can_delete: canDelete });
      expect((await send(user, 'PUT', `/notes/${id}`, change)).status).toBe(403);
    }
    const { body } = await send(helper, 'GET', '/notes');
    expect(body.items.find((n) => n.id === id)).toMatchObject({ author: { name: 'Mo Maker' } });
    expect(JSON.stringify(body.items.map((n) => Object.keys(n)))).not.toContain('body');
    expect((await send(helper, 'DELETE', `/notes/${id}`)).status).toBe(403);
    expect((await send(admin, 'DELETE', `/notes/${id}`)).status).toBe(204);
    expect((await send(maker, 'GET', `/notes/${id}`)).status).toBe(404);
  });

  it('[TOOL-2] two edits at once never overwrite each other silently', async () => {
    const id = await write(maker);
    const save = (body: string) =>
      send(maker, 'PUT', `/notes/${id}`, { title: 'T', body, shared: false, expected_version: 1 });
    const results = await Promise.all(['one', 'two', 'three'].map(save));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const won = results.find((r) => r.status === 200);
    expect((await send(maker, 'GET', `/notes/${id}`)).body).toMatchObject({
      body: won?.body.body,
      version: 2,
    });
    expect((await save('late')).body.code).toBe('version_conflict');
  });

  it('[TOOL-2] an admin who deletes a note as it is made private does not take the private one', async () => {
    const id = await write(maker, { shared: true });
    const [unshared, deleted] = await Promise.all([
      send(maker, 'PUT', `/notes/${id}`, {
        title: 'T',
        body: 'B',
        shared: false,
        expected_version: 1,
      }),
      send(admin, 'DELETE', `/notes/${id}`),
    ]);
    // Whoever came second finds it gone, or gone from sight.
    expect([
      [200, 404],
      [404, 204],
    ]).toContainEqual([unshared.status, deleted.status]);
    expect((await send(maker, 'GET', `/notes/${id}`)).status).toBe(
      unshared.status === 200 ? 200 : 404,
    );
  });

  it('[TOOL-1][TOOL-2] no title and no text is in a log, a notice or the audit log', async () => {
    const id = await write(maker, { shared: true });
    await send(maker, 'PUT', `/notes/${id}`, {
      title: SECRET,
      body: SECRET,
      shared: false,
      expected_version: 1,
    });
    const { rows } = await owner.query<{ action: string; row: string }>(
      `SELECT action, e::text AS row FROM app.audit_events e WHERE entity_id = $1 ORDER BY occurred_at`,
      [id],
    );
    expect(rows.map((r) => r.action)).toEqual(['note.shared', 'note.unshared']);
    const { rows: all } = await owner.query<{ row: string }>(
      `SELECT e::text AS row FROM app.audit_events e
       UNION ALL SELECT n::text FROM app.notifications n`,
    );
    expect(all.filter((r) => r.row.includes(SECRET))).toEqual([]);
    expect(logged).not.toBe('');
    expect(logged).not.toContain(SECRET);
  });
});
