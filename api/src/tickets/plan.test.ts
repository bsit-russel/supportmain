import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { MyProjectSubtask, ProjectPlan, TicketChange, TicketView } from '@supportmain/shared';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { createSession, SESSION_COOKIE } from '../auth/sessions';
import { loadConfig } from '../config/config';
import { APP_CONFIG } from '../config/config.module';
import { DB_POOL } from '../db/db.module';
import { DEMO_ORGANISATION_ID as ORG, seedDemo } from '../db/seed';
import { withOrganisation } from '../db/tenant';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { TaskRemindersService } from '../personal-tasks/reminders.service';
import { buildPlanReport, dueText } from './plan-report';

describe('report dates', () => {
  it('writes a due day, with the time when there is one', () => {
    expect(dueText(null, null)).toBe('');
    expect(dueText('2026-12-24', null)).toMatch(/24 Dec 2026/);
    expect(dueText('2026-12-24', '09:30')).toMatch(/24 Dec 2026 09:30/);
  });
});

describe('progress report', () => {
  it('makes a PDF', async () => {
    const pdf = await buildPlanReport({
      reference: 'T-1',
      subject: 'Office move',
      company: 'Acme',
      status: 'Open',
      assignee: null,
      dueAt: null,
      timeZone: 'Africa/Johannesburg',
      generatedAt: new Date(),
      accent: '#1d4ed8',
      plan: {
        canEdit: false,
        canReopen: false,
        canBill: false,
        timeRequired: false,
        done: 1,
        total: 2,
        percent: 50,
        phases: [
          {
            id: 'p',
            name: 'Cabling',
            done: 1,
            total: 2,
            complete: false,
            subtasks: [
              { id: 'a', title: 'Pull cable', done: true } as never,
              { id: 'b', title: 'Label ports', done: false, ownerExternal: 'Acme' } as never,
            ],
          },
        ],
      },
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});

describe.skipIf(!testDatabaseUrl)('project plan API', () => {
  let db: TestDatabase;
  let app: INestApplication;
  let base: string;
  let reminders: TaskRemindersService;
  const users = new Map<string, string>();
  const nodes = new Map<string, string>();
  const cookies = new Map<string, string>();
  let ref: string;
  let service: string;

  const config = () =>
    loadConfig({
      APP_TIME_ZONE: 'Africa/Johannesburg',
      DATABASE_URL: db.appUrl,
      DESK_HOST: 'desk.example.com',
      PORTAL_HOST: 'portal.example.com',
      KB_HOST: 'kb.example.com',
      MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    });

  async function send(who: string, method: string, path: string, body?: unknown) {
    if (!cookies.has(who)) {
      const value = await withOrganisation(db.appPool, ORG, (client) =>
        createSession(client, ORG, users.get(who)!, config().session, {}, 'password', true),
      );
      cookies.set(who, `${SESSION_COOKIE}=${value}`);
    }
    return fetch(`${base}${path}`, {
      method,
      headers: {
        cookie: cookies.get(who)!,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function ok<T>(res: Response): Promise<T> {
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return (await res.json()) as T;
  }

  const plan = (who: string) => send(who, 'GET', `/tickets/${ref}/plan`);
  const path = (rest = '') => `/tickets/${ref}/plan${rest}`;
  const finish = (who: string, id: string, body: Record<string, unknown> = {}) =>
    send(who, 'POST', path(`/subtasks/${id}/complete`), { note: 'Went fine.', ...body });
  const reopen = (who: string, id: string, reason = 'Closed by mistake') =>
    send(who, 'POST', path(`/subtasks/${id}/reopen`), { reason });

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.appPool);
    for (const row of (await db.pool.query('SELECT id, email FROM users')).rows) {
      users.set((row.email as string).split('@')[0]!, row.id);
    }
    for (const row of (await db.pool.query('SELECT id, name FROM tree_nodes')).rows) {
      nodes.set(row.name, row.id);
    }
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config())
      .overrideProvider(DB_POOL)
      .useValue(new Pool({ connectionString: db.appUrl }))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    reminders = app.get(TaskRemindersService);

    const projectType = (await db.pool.query('SELECT id FROM ticket_types WHERE is_project'))
      .rows[0].id as string;
    const serviceType = (await db.pool.query('SELECT id FROM ticket_types WHERE NOT is_project'))
      .rows[0].id as string;
    const company = (
      await db.pool.query(
        "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Acme') RETURNING id",
        [ORG],
      )
    ).rows[0].id as string;
    const made = await ok<TicketView>(
      await send('lerato', 'POST', '/tickets', {
        subject: 'Office move',
        teamNodeId: nodes.get('Service Desk'),
        typeId: projectType,
        companyId: company,
      }),
    );
    ref = made.reference;
    service = (
      await ok<TicketView>(
        await send('anika', 'POST', '/tickets', {
          subject: 'Mouse',
          requesterEmail: 'a@b.co.za',
          teamNodeId: nodes.get('Service Desk'),
          typeId: serviceType,
        }),
      )
    ).reference;
  });

  afterAll(async () => {
    await app?.close();
    await db.drop();
  });

  it('starts empty, and only project tickets have a plan', async () => {
    expect(await ok<ProjectPlan>(await plan('anika'))).toMatchObject({
      phases: [],
      total: 0,
      percent: 0,
      canEdit: true,
    });
    expect((await send('anika', 'GET', `/tickets/${service}/plan`)).status).toBe(400);
    expect(
      (await send('anika', 'POST', `/tickets/${service}/plan/phases`, { name: 'X' })).status,
    ).toBe(400);
  });

  it('takes project notes on a project ticket, and refuses a public reply there', async () => {
    const reply = await send('anika', 'POST', `/tickets/${ref}/messages`, {
      kind: 'reply',
      body: 'Hello customer',
    });
    expect(reply.status).toBe(400);
    expect(await reply.text()).toContain('project notes');
    const note = await send('anika', 'POST', `/tickets/${ref}/messages`, {
      kind: 'note',
      body: 'Site visit booked',
    });
    expect(note.status).toBeLessThan(300);
  });

  it('adds, renames and reorders phases, and removes them with their subtasks', async () => {
    for (const name of ['Survey', 'Cabling', 'Handover']) {
      await ok(await send('anika', 'POST', path('/phases'), { name }));
    }
    let p = await ok<ProjectPlan>(await plan('anika'));
    expect(p.phases.map((x) => x.name)).toEqual(['Survey', 'Cabling', 'Handover']);
    const [survey, cabling, handover] = p.phases.map((x) => x.id);
    p = await ok(
      await send('anika', 'PUT', path('/phases/order'), { order: [cabling, survey, handover] }),
    );
    expect(p.phases.map((x) => x.name)).toEqual(['Cabling', 'Survey', 'Handover']);
    // A list that isn't exactly the phases is refused.
    expect((await send('anika', 'PUT', path('/phases/order'), { order: [cabling] })).status).toBe(
      409,
    );
    p = await ok(await send('anika', 'PATCH', path(`/phases/${survey}`), { name: 'Site survey' }));
    expect(p.phases.map((x) => x.name)).toEqual(['Cabling', 'Site survey', 'Handover']);
    expect((await send('anika', 'POST', path('/phases'), { name: '  ' })).status).toBe(400);
    await ok(
      await send('anika', 'POST', path(`/phases/${handover}/subtasks`), { title: 'Sign-off' }),
    );
    p = await ok(await send('anika', 'DELETE', path(`/phases/${handover}`)));
    expect(p.phases.map((x) => x.name)).toEqual(['Cabling', 'Site survey']);
    expect(p.total).toBe(0);
  });

  it('adds subtasks with an agent or an outside owner, never both', async () => {
    let p = await ok<ProjectPlan>(await plan('anika'));
    const [cabling, survey] = p.phases.map((x) => x.id);
    const add = (phase: string, body: Record<string, unknown>) =>
      send('anika', 'POST', path(`/phases/${phase}/subtasks`), body);
    await ok(
      await add(cabling!, {
        title: 'Pull cable',
        ownerUserId: users.get('anika'),
        dueDate: '2026-12-24',
        dueTime: '09:30',
      }),
    );
    await ok(await add(cabling!, { title: 'Label ports', ownerExternal: 'Acme IT' }));
    await ok(await add(survey!, { title: 'Measure rooms' }));
    expect(
      (await add(cabling!, { title: 'X', ownerUserId: users.get('anika'), ownerExternal: 'Y' }))
        .status,
    ).toBe(400);
    expect((await add(cabling!, { title: 'X', dueTime: '09:00' })).status).toBe(400);
    expect((await add(cabling!, { title: '' })).status).toBe(400);
    // Someone who doesn't work tickets can't own one.
    const outsider = (
      await db.pool.query(
        "INSERT INTO users (organisation_id, email, display_name, status) VALUES ($1, 'zz@example.com', 'ZZ', 'active') RETURNING id",
        [ORG],
      )
    ).rows[0].id as string;
    expect((await add(cabling!, { title: 'X', ownerUserId: outsider })).status).toBe(400);
    p = await ok(await plan('anika'));
    const c = p.phases[0]!;
    expect(c.subtasks.map((t) => t.title)).toEqual(['Pull cable', 'Label ports']);
    expect(c.subtasks[0]).toMatchObject({
      owner: { id: users.get('anika') },
      dueDate: '2026-12-24',
      dueTime: '09:30',
    });
    expect(c.subtasks[1]).toMatchObject({ owner: null, ownerExternal: 'Acme IT' });
    expect(p.total).toBe(3);
  });

  it('completes subtasks with a note and time, finishes phases and counts progress', async () => {
    let p = await ok<ProjectPlan>(await plan('anika'));
    const [cabling] = p.phases;
    const [pull, label] = cabling!.subtasks;
    // A note is required.
    expect((await finish('anika', pull!.id, { note: '  ' })).status).toBe(400);
    p = await ok(
      await finish('anika', pull!.id, { note: 'Ran it along the ceiling.', time: { minutes: 30 } }),
    );
    expect(p).toMatchObject({ done: 1, total: 3, percent: 33 });
    expect(p.phases[0]).toMatchObject({ done: 1, total: 2, complete: false });
    // The note is an internal note on the ticket, with the time logged against it.
    const note = (
      await db.pool.query(
        `SELECT m.body, m.kind, te.ended_at - te.started_at AS spent
         FROM messages m LEFT JOIN time_entries te ON te.message_id = m.id
         WHERE m.body LIKE 'Subtask complete: “Pull cable”%'`,
      )
    ).rows[0];
    expect(note.kind).toBe('note');
    expect(note.body).toContain('Ran it along the ceiling.');
    expect(note.spent).toMatchObject({ minutes: 30 });
    // Already complete, and a phase note only comes with the subtask that finishes the phase.
    expect((await finish('anika', pull!.id)).status).toBe(409);
    p = await ok(await finish('anika', label!.id, { phaseNote: 'Cabling went smoothly.' }));
    expect(p.phases[0]).toMatchObject({ complete: true });
    expect(p.phases[1]).toMatchObject({ complete: false });
    expect(
      (
        await db.pool.query(
          "SELECT 1 FROM messages WHERE body LIKE 'Phase complete: “Cabling”%Cabling went smoothly.'",
        )
      ).rowCount,
    ).toBe(1);
    // Nobody on the team can undo it: no un-ticking, editing, removing or reopening.
    expect(
      (await send('anika', 'PATCH', path(`/subtasks/${label!.id}`), { done: false })).status,
    ).toBe(400);
    expect(
      (await send('anika', 'PATCH', path(`/subtasks/${label!.id}`), { title: 'New' })).status,
    ).toBe(409);
    expect((await send('anika', 'DELETE', path(`/subtasks/${label!.id}`))).status).toBe(409);
    expect((await send('admin', 'DELETE', path(`/phases/${cabling!.id}`))).status).toBe(409);
    expect((await reopen('anika', label!.id)).status).toBe(403);
    expect((await ok<ProjectPlan>(await plan('anika'))).canReopen).toBe(false);
    // Managers and project roles can, with a reason that becomes a note.
    expect(
      (await send('lerato', 'POST', path(`/subtasks/${label!.id}/reopen`), { reason: ' ' })).status,
    ).toBe(400);
    p = await ok(await reopen('lerato', label!.id));
    expect(p.canReopen).toBe(true);
    expect(p.phases[0]!.complete).toBe(false);
    expect((await reopen('lerato', label!.id)).status).toBe(409);
    expect(
      (
        await db.pool.query(
          "SELECT 1 FROM messages WHERE body LIKE 'Subtask reopened: “Label ports”%Closed by mistake'",
        )
      ).rowCount,
    ).toBe(1);
    const view = await ok<TicketView>(await send('anika', 'GET', `/tickets/${ref}`));
    expect(view.progress).toEqual({ done: 1, total: 3 });
    const list = await ok<{ tickets: TicketView[] }>(
      await send('anika', 'GET', '/tickets?kind=project'),
    );
    expect(list.tickets.find((t) => t.reference === ref)!.progress).toEqual({ done: 1, total: 3 });
  });

  it('lets the team and project roles change the plan, but others only look', async () => {
    const p = await ok<ProjectPlan>(await plan('johan'));
    expect(p.canEdit).toBe(false);
    expect(p.total).toBe(3);
    const sub = p.phases[0]!.subtasks[0]!;
    expect((await send('johan', 'POST', path('/phases'), { name: 'Sneaky' })).status).toBe(403);
    expect(
      (await send('johan', 'PATCH', path(`/subtasks/${sub.id}`), { title: 'No' })).status,
    ).toBe(403);
    expect((await send('johan', 'DELETE', path(`/subtasks/${sub.id}`))).status).toBe(403);
    // A manager outside the team still plans projects.
    expect((await ok<ProjectPlan>(await plan('lerato'))).canEdit).toBe(true);
    await ok(await send('admin', 'POST', path('/phases'), { name: 'Extra' }));
    await ok(
      await send(
        'admin',
        'DELETE',
        path(`/phases/${(await ok<ProjectPlan>(await plan('admin'))).phases.at(-1)!.id}`),
      ),
    );
  });

  it('lets a subtask owner outside the team complete it, but not change anything else', async () => {
    const p = await ok<ProjectPlan>(await plan('anika'));
    const survey = p.phases[1]!;
    const added = await ok<ProjectPlan>(
      await send('anika', 'POST', path(`/phases/${survey.id}/subtasks`), {
        title: 'Check power',
        ownerUserId: users.get('johan'),
      }),
    );
    const sub = added.phases[1]!.subtasks.find((t) => t.title === 'Check power')!;
    expect(
      (await send('johan', 'PATCH', path(`/subtasks/${sub.id}`), { title: 'Mine now' })).status,
    ).toBe(403);
    // A project manager outside the team can complete it too, and reopen it again.
    expect((await finish('lerato', sub.id)).status).toBe(200);
    expect((await reopen('lerato', sub.id)).status).toBe(200);
    const ticked = await ok<ProjectPlan>(await finish('johan', sub.id));
    expect(ticked.phases[1]!.subtasks.find((t) => t.id === sub.id)!.done).toBe(true);
    await ok(await reopen('lerato', sub.id));
    await ok(await send('anika', 'DELETE', path(`/subtasks/${sub.id}`)));
  });

  it('moves a subtask between Not started and In progress for its owner and the team only', async () => {
    const p = await ok<ProjectPlan>(await plan('anika'));
    const survey = p.phases[1]!;
    const added = await ok<ProjectPlan>(
      await send('anika', 'POST', path(`/phases/${survey.id}/subtasks`), {
        title: 'Board card',
        ownerUserId: users.get('johan'),
      }),
    );
    const find = (plan: ProjectPlan) =>
      plan.phases[1]!.subtasks.find((t) => t.title === 'Board card')!;
    const sub = find(added);
    expect(sub.started).toBe(false);
    // Its owner (outside the team) may start it, but not rename or reassign it in the same call.
    expect(
      find(await ok(await send('johan', 'PATCH', path(`/subtasks/${sub.id}`), { started: true })))
        .started,
    ).toBe(true);
    expect(
      (await send('johan', 'PATCH', path(`/subtasks/${sub.id}`), { started: false, title: 'X' }))
        .status,
    ).toBe(403);
    expect(
      find(await ok(await send('anika', 'PATCH', path(`/subtasks/${sub.id}`), { started: false })))
        .started,
    ).toBe(false);
    // On hold: the owner may park it, and completing clears the hold.
    expect(
      find(await ok(await send('johan', 'PATCH', path(`/subtasks/${sub.id}`), { onHold: true })))
        .onHold,
    ).toBe(true);
    expect(
      find(
        await ok(
          await send('johan', 'PATCH', path(`/subtasks/${sub.id}`), {
            started: true,
            onHold: false,
          }),
        ),
      ),
    ).toMatchObject({ onHold: false, started: true });
    await ok(await send('anika', 'PATCH', path(`/subtasks/${sub.id}`), { onHold: true }));
    // Completing counts as started; reopening leaves it in progress; complete ones can't be moved.
    await ok(await finish('johan', sub.id));
    expect(find(await ok<ProjectPlan>(await plan('anika'))).onHold).toBe(false);
    expect(find(await ok<ProjectPlan>(await plan('anika'))).started).toBe(true);
    expect(
      (await send('anika', 'PATCH', path(`/subtasks/${sub.id}`), { started: false })).status,
    ).toBe(409);
    await ok(await reopen('lerato', sub.id));
    const again = find(await ok<ProjectPlan>(await plan('anika')));
    expect(again.done).toBe(false);
    expect(again.started).toBe(true);
    // The team can hand a card to someone else (the board's person columns).
    const handed = find(
      await ok(
        await send('anika', 'PATCH', path(`/subtasks/${sub.id}`), {
          ownerUserId: users.get('anika'),
        }),
      ),
    );
    expect(handed.owner?.id).toBe(users.get('anika'));
    await ok(await send('anika', 'DELETE', path(`/subtasks/${sub.id}`)));
  });

  it('moves subtasks between phases, reorders them and clears a booking when the owner changes', async () => {
    let p = await ok<ProjectPlan>(await plan('anika'));
    const [cabling, survey] = p.phases;
    const label = cabling!.subtasks[1]!;
    p = await ok(
      await send('anika', 'PATCH', path(`/subtasks/${label.id}`), { phaseId: survey!.id }),
    );
    expect(p.phases[1]!.subtasks.map((t) => t.title)).toEqual(['Measure rooms', 'Label ports']);
    p = await ok(
      await send('anika', 'PUT', path(`/phases/${survey!.id}/subtasks/order`), {
        order: [label.id, p.phases[1]!.subtasks[0]!.id],
      }),
    );
    expect(p.phases[1]!.subtasks.map((t) => t.title)).toEqual(['Label ports', 'Measure rooms']);
    expect(
      (await send('anika', 'PATCH', path(`/subtasks/${label.id}`), { phaseId: users.get('anika') }))
        .status,
    ).toBe(404);
  });

  describe('booked time and reminders', () => {
    let subtask: string;
    const hour = 3_600_000;
    const slot = () => ({
      start: new Date(Date.now() + 2 * hour).toISOString(),
      end: new Date(Date.now() + 3 * hour).toISOString(),
    });

    beforeAll(async () => {
      const p = await ok<ProjectPlan>(await plan('anika'));
      subtask = p.phases[0]!.subtasks[0]!.id; // Pull cable, owned by anika
      // Pull cable was completed earlier; a manager reopens it.
      await ok(await reopen('lerato', subtask));
    });

    it('lets only the owner book their own time', async () => {
      const body = { booking: { ...slot(), remindMinutes: 15 } };
      expect((await send('lerato', 'PUT', path(`/subtasks/${subtask}/booking`), body)).status).toBe(
        403,
      );
      expect((await send('johan', 'PUT', path(`/subtasks/${subtask}/booking`), body)).status).toBe(
        403,
      );
      const p = await ok<ProjectPlan>(
        await send('anika', 'PUT', path(`/subtasks/${subtask}/booking`), body),
      );
      expect(p.phases[0]!.subtasks[0]).toMatchObject({ remindMinutes: 15 });
      expect(p.phases[0]!.subtasks[0]!.scheduledStart).toBe(body.booking.start);
      const bad = {
        booking: { start: body.booking.end, end: body.booking.start, remindMinutes: null },
      };
      expect((await send('anika', 'PUT', path(`/subtasks/${subtask}/booking`), bad)).status).toBe(
        400,
      );
    });

    it('shows booked time and due dates on the owner’s calendar', async () => {
      const from = new Date(Date.now() - 24 * hour).toISOString();
      const to = new Date(Date.now() + 48 * hour).toISOString();
      const cal = await ok<{ items: { key: string; why: string; reference: string | null }[] }>(
        await send('anika', 'GET', `/calendar?from=${from}&to=${to}`),
      );
      expect(cal.items.find((i) => i.key === `${subtask}:booked`)).toMatchObject({
        why: 'booked',
        reference: ref,
      });
      const wide = await ok<{ items: { key: string; why: string }[] }>(
        await send('anika', 'GET', `/calendar?from=2026-12-20T00:00:00Z&to=2026-12-30T00:00:00Z`),
      );
      expect(wide.items.find((i) => i.key === `${subtask}:subtask`)).toMatchObject({
        why: 'subtask',
      });
    });

    it('lists the owner’s subtasks for the Tasks page', async () => {
      const mine = await ok<MyProjectSubtask[]>(await send('anika', 'GET', '/project-subtasks'));
      expect(mine.map((t) => t.title)).toContain('Pull cable');
      expect(mine[0]!.ticket.reference).toBe(ref);
      expect(
        await ok<MyProjectSubtask[]>(await send('lerato', 'GET', '/project-subtasks')),
      ).toEqual([]);
      // A colleague can look at it, and that is recorded.
      const theirs = await ok<MyProjectSubtask[]>(
        await send('lerato', 'GET', `/project-subtasks?userId=${users.get('anika')}`),
      );
      expect(theirs.map((t) => t.title)).toContain('Pull cable');
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM audit_events WHERE action = 'tasks.viewed' AND target_id = $1",
            [users.get('anika')],
          )
        ).rowCount,
      ).toBeGreaterThan(0);
    });

    it('reminds the owner once, before the booked start', async () => {
      const count = () =>
        db.pool
          .query(
            "SELECT count(*)::int AS n FROM notifications WHERE kind = 'reminder' AND title LIKE 'Booked time%'",
          )
          .then((r) => r.rows[0].n as number);
      // Two hours away with a 15 minute reminder: not yet.
      await reminders.sweep();
      expect(await count()).toBe(0);
      // Move the booking so the reminder time has come.
      const start = new Date(Date.now() + 10 * 60_000).toISOString();
      const end = new Date(Date.now() + 70 * 60_000).toISOString();
      await ok(
        await send('anika', 'PUT', path(`/subtasks/${subtask}/booking`), {
          booking: { start, end, remindMinutes: 15 },
        }),
      );
      expect(await reminders.sweep()).toBe(1);
      expect(await count()).toBe(1);
      expect(await reminders.sweep()).toBe(0);
      // Changing the booking makes it due again.
      await ok(
        await send('anika', 'PUT', path(`/subtasks/${subtask}/booking`), {
          booking: {
            start,
            end: new Date(Date.parse(end) + 60_000).toISOString(),
            remindMinutes: 15,
          },
        }),
      );
      expect(await reminders.sweep()).toBe(1);
    });

    it('stops reminders for ticked subtasks, and clears the booking when the owner changes', async () => {
      await ok(await finish('anika', subtask));
      await db.pool.query('UPDATE project_subtasks SET reminded_for = NULL WHERE id = $1', [
        subtask,
      ]);
      expect(await reminders.sweep()).toBe(0);
      await ok(await reopen('lerato', subtask));
      const p = await ok<ProjectPlan>(
        await send('anika', 'PATCH', path(`/subtasks/${subtask}`), {
          ownerUserId: users.get('johan'),
        }),
      );
      expect(p.phases[0]!.subtasks[0]).toMatchObject({
        owner: { id: users.get('johan') },
        scheduledStart: null,
        remindMinutes: null,
      });
      // The new owner is told, and the old owner can't book any more.
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM notifications WHERE user_id = $1 AND kind = 'assigned' AND body LIKE '%Pull cable%'",
            [users.get('johan')],
          )
        ).rowCount,
      ).toBe(1);
      expect(
        (await send('anika', 'PUT', path(`/subtasks/${subtask}/booking`), { booking: null }))
          .status,
      ).toBe(403);
    });
  });

  it('refuses a phase or subtask of another ticket, even to someone who may edit both', async () => {
    const projectType = (await db.pool.query('SELECT id FROM ticket_types WHERE is_project'))
      .rows[0].id as string;
    const company = (await db.pool.query('SELECT id FROM companies LIMIT 1')).rows[0].id as string;
    const other = await ok<TicketView>(
      await send('lerato', 'POST', '/tickets', {
        subject: 'Other project',
        teamNodeId: nodes.get('Service Desk'),
        typeId: projectType,
        companyId: company,
      }),
    );
    const otherPlan = await ok<ProjectPlan>(
      await send('lerato', 'POST', `/tickets/${other.reference}/plan/phases`, { name: 'Theirs' }),
    );
    const theirPhase = otherPlan.phases[0]!.id;
    const mine = await ok<ProjectPlan>(await plan('lerato'));
    const mySub = mine.phases.flatMap((p) => p.subtasks)[0]!;
    const sneaky = (method: string, rest: string, body?: unknown) =>
      send('lerato', method, rest, body);
    expect(
      (await sneaky('POST', path(`/phases/${theirPhase}/subtasks`), { title: 'X' })).status,
    ).toBe(404);
    expect(
      (await sneaky('PATCH', path(`/subtasks/${mySub.id}`), { phaseId: theirPhase })).status,
    ).toBe(404);
    expect(
      (
        await sneaky('PATCH', `/tickets/${other.reference}/plan/subtasks/${mySub.id}`, {
          title: 'Y',
        })
      ).status,
    ).toBe(404);
    expect(
      (await sneaky('DELETE', `/tickets/${other.reference}/plan/subtasks/${mySub.id}`)).status,
    ).toBe(404);
  });

  it('refuses completion by people who neither own the subtask nor change the plan, and ignores time overlap', async () => {
    const p = await ok<ProjectPlan>(await plan('anika'));
    const sub = p.phases
      .flatMap((x) => x.subtasks)
      .find((t) => !t.done && t.owner?.id !== users.get('johan'))!;
    // Johan works another team and doesn't own it.
    expect((await finish('johan', sub.id)).status).toBe(403);
    expect((await finish('anika', users.get('anika')!)).status).toBe(404);
    // Only how long it took matters: time that overlaps other logged time is still saved.
    const now = Date.now();
    await db.pool.query(
      `INSERT INTO time_entries (organisation_id, work_item_id, user_id, started_at, ended_at)
       SELECT $1, work_item_id, $2, $3, $4 FROM project_subtasks WHERE id = $5`,
      [ORG, users.get('anika'), new Date(now - 3_600_000), new Date(now + 60_000), sub.id],
    );
    expect(
      (await finish('anika', sub.id, { time: { minutes: 30 }, note: 'Overlap note' })).status,
    ).toBe(200);
    const spent = await db.pool.query(
      `SELECT extract(epoch FROM te.ended_at - te.started_at) / 60 AS minutes
       FROM time_entries te JOIN messages m ON m.id = te.message_id
       WHERE m.body LIKE '%Overlap note'`,
    );
    expect(Number(spent.rows[0].minutes)).toBe(30);
    await ok(await reopen('lerato', sub.id));
    await db.pool.query('DELETE FROM time_entries WHERE user_id = $1', [users.get('anika')]);
  });

  it('gives project roles an internal billing report with phases, notes and totals', async () => {
    const p = await ok<ProjectPlan>(await plan('anika'));
    const sub = p.phases.flatMap((x) => x.subtasks).find((t) => !t.done && !t.owner)!;
    await ok(
      await finish('anika', sub.id, {
        note: '=SUM(1)\nSecond line, with comma',
        time: { minutes: 90, billable: false },
      }),
    );
    // Only the project roles (managers and up), not the ticket's own team.
    expect((await send('anika', 'GET', path('/billing.csv'))).status).toBe(403);
    expect((await send('johan', 'GET', path('/billing.pdf'))).status).toBe(403);
    expect((await send('lerato', 'GET', path('/billing.xls'))).status).toBe(400);
    const res = await send('lerato', 'GET', path('/billing.csv'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('content-disposition')).toContain('-billing.csv');
    const csv = await res.text();
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(
      'Date,Start,End,Minutes,Hours,Billable,Location,Agent,Third party,Logged by,Phase,Subtask,Note,Ticket,Subject,Company',
    );
    // The completion note goes in its own column, quoted, without its heading line.
    expect(csv).toContain(`,90,1.50,No,Remote,`);
    // A note starting with = is defused so spreadsheets don't run it as a formula.
    expect(csv).toContain(`,${sub.title},"'=SUM(1)\nSecond line, with comma",`);
    expect(csv).toContain(',Acme');
    // For a third party's subtask the Agent column is empty, their name is in Third party, and
    // the person who entered the time is in Logged by.
    if (sub.ownerExternal) {
      expect(csv).toMatch(new RegExp(`,Remote,,${sub.ownerExternal},[^,]+,[^,]*,${sub.title},`));
    }
    expect(csv).not.toContain('Subtask complete:');
    const pdf = await send('lerato', 'GET', path('/billing.pdf'));
    expect(pdf.status).toBe(200);
    expect(
      Buffer.from(await pdf.arrayBuffer())
        .subarray(0, 5)
        .toString(),
    ).toBe('%PDF-');
    const { rows } = await db.pool.query(
      "SELECT details FROM audit_events WHERE action = 'ticket.billing_exported' ORDER BY occurred_at",
    );
    expect(rows.map((r) => r.details.format)).toEqual(['csv', 'pdf']);
    expect((await ok<ProjectPlan>(await plan('lerato'))).canBill).toBe(true);
    expect((await ok<ProjectPlan>(await plan('anika'))).canBill).toBe(false);
    await ok(await reopen('lerato', sub.id));
  });

  it('records plan changes in the ticket history', async () => {
    const history = await ok<TicketChange[]>(
      await send('lerato', 'GET', `/tickets/${ref}/history`),
    );
    const text = history.filter((h) => h.change === 'plan').map((h) => h.to as string);
    expect(text).toContain('Added the phase “Survey”');
    expect(text.some((t) => t.startsWith('Completed the subtask “Pull cable”'))).toBe(true);
  });

  it('gives a PDF report, records the export and holds nothing for service tickets', async () => {
    const res = await send('johan', 'GET', path('/report'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toContain('progress-report.pdf');
    expect(
      Buffer.from(await res.arrayBuffer())
        .subarray(0, 5)
        .toString(),
    ).toBe('%PDF-');
    const { rows } = await db.pool.query(
      "SELECT actor_user_id FROM audit_events WHERE action = 'ticket.report_exported'",
    );
    expect(rows).toHaveLength(1);
    expect((await send('anika', 'GET', `/tickets/${service}/plan/report`)).status).toBe(400);
  });

  describe('phase templates', () => {
    type Summary = {
      id: string;
      name: string;
      phaseCount: number;
      subtaskCount: number;
      canDelete: boolean;
    };
    let templateId: string;
    let names: string[] = [];
    let projectType: string;
    let company: string;

    beforeAll(async () => {
      projectType = (await db.pool.query('SELECT id FROM ticket_types WHERE is_project')).rows[0]
        .id as string;
      company = (await db.pool.query('SELECT id FROM companies LIMIT 1')).rows[0].id as string;
    });

    it('saves names, order and due offsets, never owners, dates or progress', async () => {
      await db.pool.query(
        `UPDATE project_subtasks st SET due_date =
           (w.created_at AT TIME ZONE 'Africa/Johannesburg')::date + 5
         FROM work_items w WHERE w.id = st.work_item_id AND st.title = 'Pull cable'`,
      );
      // Only people who can change the plan save one, and it needs a name.
      expect((await send('johan', 'POST', path('/templates'), { name: 'Nope' })).status).toBe(403);
      expect((await send('anika', 'POST', path('/templates'), { name: ' ' })).status).toBe(400);
      names = (await ok<ProjectPlan>(await plan('anika'))).phases.map((x) => x.name);
      const saved = await ok<Summary>(
        await send('anika', 'POST', path('/templates'), { name: 'Standard rollout' }),
      );
      templateId = saved.id;
      expect(saved).toMatchObject({
        name: 'Standard rollout',
        phaseCount: names.length,
        canDelete: true,
      });
      const stored = (
        await db.pool.query('SELECT phases FROM project_templates WHERE id = $1', [templateId])
      ).rows[0].phases as { name: string; subtasks: { title: string; dueDays: number | null }[] }[];
      expect(stored.map((p) => p.name)).toEqual(names);
      expect(stored.flatMap((x) => x.subtasks).find((t) => t.title === 'Pull cable')!.dueDays).toBe(
        5,
      );
      expect(JSON.stringify(stored)).not.toMatch(/owner|done|scheduled|due_date/i);
      // Names are unique, whatever the case.
      expect(
        (await send('anika', 'POST', path('/templates'), { name: 'standard ROLLOUT' })).status,
      ).toBe(409);
    });

    it('lists templates for everyone who works tickets', async () => {
      const list = await ok<Summary[]>(await send('johan', 'GET', '/project-templates'));
      expect(list.map((t) => t.name)).toEqual(['Standard rollout']);
      expect(list[0]!.canDelete).toBe(false);
    });

    it('applies a template to the end of a plan, with fresh subtasks and due dates from today', async () => {
      expect((await send('johan', 'POST', path('/apply-template'), { templateId })).status).toBe(
        403,
      );
      const before = await ok<ProjectPlan>(await plan('anika'));
      const p = await ok<ProjectPlan>(
        await send('anika', 'POST', path('/apply-template'), { templateId }),
      );
      expect(p.phases).toHaveLength(before.phases.length + names.length);
      const added = p.phases.slice(before.phases.length);
      expect(added.map((x) => x.name)).toEqual(names);
      const cable = added
        .find((x) => x.name === 'Cabling')!
        .subtasks.find((t) => t.title === 'Pull cable')!;
      expect(cable).toMatchObject({ done: false, owner: null, ownerExternal: null });
      const today = (
        await db.pool.query(
          "SELECT to_char((now() AT TIME ZONE 'Africa/Johannesburg')::date + 5, 'YYYY-MM-DD') AS d",
        )
      ).rows[0].d as string;
      expect(cable.dueDate).toBe(today);
      expect(
        added
          .flatMap((x) => x.subtasks)
          .every(
            (t) => !t.done && t.owner === null && (t.title === 'Pull cable' || t.dueDate === null),
          ),
      ).toBe(true);
      expect(
        (await send('anika', 'POST', path('/apply-template'), { templateId: randomUUID() })).status,
      ).toBe(404);
    });

    it('starts a new project ticket from a template, and only project tickets', async () => {
      const made = await ok<TicketView>(
        await send('lerato', 'POST', '/tickets', {
          subject: 'Second office',
          teamNodeId: nodes.get('Service Desk'),
          typeId: projectType,
          companyId: company,
          templateId,
        }),
      );
      const p = await ok<ProjectPlan>(
        await send('lerato', 'GET', `/tickets/${made.reference}/plan`),
      );
      expect(p.phases.map((x) => x.name)).toEqual(names);
      expect(p.total).toBeGreaterThan(0);
      const body = {
        subject: 'X',
        teamNodeId: nodes.get('Service Desk'),
        typeId: projectType,
        companyId: company,
      };
      expect(
        (await send('lerato', 'POST', '/tickets', { ...body, templateId: randomUUID() })).status,
      ).toBe(400);
      const serviceType = (
        await db.pool.query('SELECT id FROM ticket_types WHERE NOT is_project LIMIT 1')
      ).rows[0].id as string;
      expect(
        (
          await send('anika', 'POST', '/tickets', {
            subject: 'Mouse',
            requesterEmail: 'a@b.co.za',
            teamNodeId: nodes.get('Service Desk'),
            typeId: serviceType,
            templateId,
          })
        ).status,
      ).toBe(400);
    });

    it('lets project roles and the author delete one, and no one else', async () => {
      expect((await send('johan', 'DELETE', `/project-templates/${templateId}`)).status).toBe(403);
      // Saved by a project role: the team member who didn't save it can't delete it.
      const theirs = await ok<Summary>(
        await send('lerato', 'POST', path('/templates'), { name: 'Lerato’s' }),
      );
      expect((await send('anika', 'DELETE', `/project-templates/${theirs.id}`)).status).toBe(403);
      expect((await send('anika', 'DELETE', `/project-templates/${templateId}`)).status).toBe(204);
      expect((await send('lerato', 'DELETE', `/project-templates/${theirs.id}`)).status).toBe(204);
      expect((await send('lerato', 'DELETE', `/project-templates/${theirs.id}`)).status).toBe(404);
      expect(await ok<Summary[]>(await send('lerato', 'GET', '/project-templates'))).toEqual([]);
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM audit_events WHERE action IN ('project_template.saved', 'project_template.deleted')",
          )
        ).rowCount,
      ).toBe(4);
    });

    it('keeps another organisation’s templates out of sight', async () => {
      const other = (
        await db.pool.query(
          "INSERT INTO organisations (name, slug) VALUES ('Other', 'other') RETURNING id",
        )
      ).rows[0].id as string;
      await db.pool.query(
        `INSERT INTO project_templates (organisation_id, name, phases) VALUES ($1, 'Secret', '[]')`,
        [other],
      );
      expect(await ok<Summary[]>(await send('lerato', 'GET', '/project-templates'))).toEqual([]);
    });
  });

  it('can require time above 0 minutes to complete a subtask, when the setting is on', async () => {
    const add = await ok<ProjectPlan>(
      await send('anika', 'POST', path('/phases'), { name: 'Billing check' }),
    );
    const phase = add.phases.at(-1)!;
    const made = await ok<ProjectPlan>(
      await send('anika', 'POST', path(`/phases/${phase.id}/subtasks`), { title: 'Check hours' }),
    );
    const id = made.phases.at(-1)!.subtasks[0]!.id;
    expect(made.timeRequired).toBe(false);
    const put = (on: boolean) =>
      send('admin', 'PUT', '/timesheets/settings', {
        blockWarnPercent: 20,
        currency: 'ZAR',
        subtaskTimeRequired: on,
      });
    await ok(await put(true));
    expect((await ok<ProjectPlan>(await plan('anika'))).timeRequired).toBe(true);
    // No time, or 0 minutes, is refused by the server; the subtask stays open.
    expect((await finish('anika', id)).status).toBe(400);
    expect((await finish('anika', id, { time: { minutes: 0 } })).status).toBe(400);
    expect((await finish('anika', id, { time: null })).status).toBe(400);
    const p = await ok<ProjectPlan>(await finish('anika', id, { time: { minutes: 5 } }));
    expect(p.phases.at(-1)!.subtasks[0]!.done).toBe(true);
    // Off again: time is optional as before.
    await ok(await put(false));
    const again = await ok<ProjectPlan>(
      await send('anika', 'POST', path(`/phases/${phase.id}/subtasks`), { title: 'No time' }),
    );
    const second = again.phases.at(-1)!.subtasks.find((t) => t.title === 'No time')!;
    expect((await finish('anika', second.id)).status).toBeLessThan(300);
  });

  it('can’t be changed once the ticket is cancelled', async () => {
    const r = await send('lerato', 'POST', `/tickets/${ref}/cancel`);
    expect(r.status).toBe(200);
    expect((await send('admin', 'POST', path('/phases'), { name: 'Late' })).status).toBe(409);
  });
});
