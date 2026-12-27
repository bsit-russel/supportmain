import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '../db/test-helpers';
import { withOrganisation } from '../db/tenant';
import { addDefaultTicketTypes } from './defaults';

describe.skipIf(!testDatabaseUrl)('work item and ticket tables', () => {
  let db: TestDatabase;
  let orgA: string;
  let orgB: string;
  let userA: string;
  let userB: string;
  let teamA: string;
  let teamB: string;
  let typeA: string;
  let typeB: string;

  async function one(sql: string, params: unknown[]): Promise<string> {
    const result = await db.pool.query(sql, params);
    return result.rows[0].id as string;
  }

  /** Adds a ticket work item, with any extra columns given. */
  const item = (org: string, extra: Record<string, unknown> = {}) => {
    const columns = Object.keys(extra);
    const placeholders = columns.map((_, i) => '$' + String(i + 2));
    return one(
      `INSERT INTO work_items (organisation_id, kind, subject${columns.map((c) => ', ' + c).join('')})
       VALUES ($1, 'ticket', 'Printer is jammed'${placeholders.map((p) => ', ' + p).join('')})
       RETURNING id`,
      [org, ...Object.values(extra)],
    );
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    orgA = await one("INSERT INTO organisations (name, slug) VALUES ('A', 'a') RETURNING id", []);
    orgB = await one("INSERT INTO organisations (name, slug) VALUES ('B', 'b') RETURNING id", []);
    const user =
      "INSERT INTO users (organisation_id, email, display_name) VALUES ($1, $2, 'U') RETURNING id";
    userA = await one(user, [orgA, 'a@example.com']);
    userB = await one(user, [orgB, 'b@example.com']);
    const team =
      "INSERT INTO tree_nodes (organisation_id, kind, name) VALUES ($1, 'team', 'T') RETURNING id";
    teamA = await one(team, [orgA]);
    teamB = await one(team, [orgB]);
    for (const org of [orgA, orgB]) {
      await withOrganisation(db.appPool, org, (client) => addDefaultTicketTypes(client, org));
    }
    const type = "SELECT id FROM ticket_types WHERE organisation_id = $1 AND name = 'fault'";
    typeA = await one(type, [orgA]);
    typeB = await one(type, [orgB]);
  });

  afterAll(async () => {
    await db.drop();
  });

  it('starts a ticket as New with Medium priority, unassigned', async () => {
    const id = await item(orgA);
    const { rows } = await db.pool.query(
      'SELECT status, priority, assignee_user_id, closed_at FROM work_items WHERE id = $1',
      [id],
    );
    expect(rows[0]).toEqual({
      status: 'new',
      priority: 'medium',
      assignee_user_id: null,
      closed_at: null,
    });
  });

  it('offers the nine statuses and four priorities', async () => {
    const { rows } = await db.pool.query(`
      SELECT enum_range(NULL::work_item_status)::text[] AS statuses,
             enum_range(NULL::work_item_priority)::text[] AS priorities`);
    expect(rows[0].statuses).toEqual([
      'new',
      'open',
      'reopened',
      'pending',
      'on_hold',
      'resolved',
      'closed_no_response',
      'merged',
      'cancelled',
    ]);
    expect(rows[0].priorities).toEqual(['low', 'medium', 'high', 'urgent']);
  });

  it('refuses a blank subject', async () => {
    await expect(
      db.pool.query(
        "INSERT INTO work_items (organisation_id, kind, subject) VALUES ($1, 'ticket', '   ')",
        [orgA],
      ),
    ).rejects.toThrow(/work_items_subject_not_blank/);
  });

  it('keeps the closed time in step with the status', async () => {
    await expect(item(orgA, { status: 'resolved' })).rejects.toThrow(
      /work_items_closed_at_matches_status/,
    );
    await expect(item(orgA, { status: 'open', closed_at: new Date() })).rejects.toThrow(
      /work_items_closed_at_matches_status/,
    );
    expect(await item(orgA, { status: 'closed_no_response', closed_at: new Date() })).toBeTruthy();
  });

  it('links assignee, team, type and tags only within one organisation', async () => {
    const id = await item(orgA, { assignee_user_id: userA, team_node_id: teamA });
    await expect(item(orgA, { assignee_user_id: userB })).rejects.toThrow(/work_items_assignee_fk/);
    await expect(item(orgA, { team_node_id: teamB })).rejects.toThrow(/work_items_team_fk/);

    const ticket =
      'INSERT INTO tickets (organisation_id, work_item_id, type_id) VALUES ($1, $2, $3)';
    await db.pool.query(ticket, [orgA, id, typeA]);
    const other = await item(orgA);
    await expect(db.pool.query(ticket, [orgA, other, typeB])).rejects.toThrow(/tickets_type_fk/);
    await expect(db.pool.query(ticket, [orgB, other, typeB])).rejects.toThrow(
      /tickets_work_item_fk/,
    );

    const tag = "INSERT INTO tags (organisation_id, name) VALUES ($1, 'Printers') RETURNING id";
    const tagA = await one(tag, [orgA]);
    const tagB = await one(tag, [orgB]);
    // Tags ignore capitals, so the same label can't be added twice.
    await expect(
      db.pool.query("INSERT INTO tags (organisation_id, name) VALUES ($1, 'printers')", [orgA]),
    ).rejects.toThrow(/tags_org_name_unique/);
    const link =
      'INSERT INTO work_item_tags (organisation_id, work_item_id, tag_id) VALUES ($1, $2, $3)';
    await db.pool.query(link, [orgA, id, tagA]);
    await expect(db.pool.query(link, [orgA, id, tagB])).rejects.toThrow(/work_item_tags_tag_fk/);
  });

  it("never shows one organisation another's tickets, types or tags", async () => {
    const id = await item(orgB);
    await db.pool.query(
      'INSERT INTO tickets (organisation_id, work_item_id, type_id) VALUES ($1, $2, $3)',
      [orgB, id, typeB],
    );
    const tagB = await one(
      "INSERT INTO tags (organisation_id, name) VALUES ($1, 'Only B') RETURNING id",
      [orgB],
    );
    await db.pool.query(
      'INSERT INTO work_item_tags (organisation_id, work_item_id, tag_id) VALUES ($1, $2, $3)',
      [orgB, id, tagB],
    );
    await withOrganisation(db.appPool, orgA, async (client) => {
      for (const table of ['work_items', 'tickets', 'ticket_types', 'tags', 'work_item_tags']) {
        const { rows } = await client.query(
          `SELECT count(*)::int AS total, count(*) FILTER (WHERE organisation_id = $1)::int AS own
           FROM ${table}`,
          [orgA],
        );
        expect(rows[0].total, table).toBe(rows[0].own);
      }
      const asked = await client.query('SELECT 1 FROM work_items WHERE id = $1', [id]);
      expect(asked.rowCount).toBe(0);
      const update = await client.query("UPDATE work_items SET subject = 'x' WHERE id = $1", [id]);
      expect(update.rowCount).toBe(0);
    });
  });

  it("links a project's company and mail contacts only within one organisation, and hides them from others", async () => {
    const company =
      "INSERT INTO companies (organisation_id, name) VALUES ($1, 'Acme') RETURNING id";
    const companyA = await one(company, [orgA]);
    const companyB = await one(company, [orgB]);
    const requester =
      'INSERT INTO requesters (organisation_id, email, company_id) VALUES ($1, $2, $3) RETURNING id';
    const contactA = await one(requester, [orgA, 'thandi@acme.co.za', companyA]);
    const contactB = await one(requester, [orgB, 'thandi@acme.co.za', companyB]);
    const ticket = `INSERT INTO tickets (organisation_id, work_item_id, type_id, kind, company_id)
                    VALUES ($1, $2, $3, 'project', $4)`;
    const idA = await item(orgA);
    const idB = await item(orgB);
    await expect(db.pool.query(ticket, [orgA, idA, typeA, companyB])).rejects.toThrow(
      /tickets_company_fk/,
    );
    await db.pool.query(ticket, [orgA, idA, typeA, companyA]);
    await db.pool.query(ticket, [orgB, idB, typeB, companyB]);
    const link =
      'INSERT INTO ticket_contacts (organisation_id, work_item_id, requester_id) VALUES ($1, $2, $3)';
    await expect(db.pool.query(link, [orgA, idA, contactB])).rejects.toThrow(
      /ticket_contacts_requester_fk/,
    );
    await expect(db.pool.query(link, [orgA, idB, contactA])).rejects.toThrow(
      /ticket_contacts_work_item_fk/,
    );
    await db.pool.query(link, [orgA, idA, contactA]);
    await db.pool.query(link, [orgB, idB, contactB]);
    await withOrganisation(db.appPool, orgA, async (client) => {
      const { rows } = await client.query(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE organisation_id = $1)::int AS own
         FROM ticket_contacts`,
        [orgA],
      );
      expect(rows[0]).toEqual({ total: 1, own: 1 });
      const asked = await client.query('SELECT 1 FROM ticket_contacts WHERE work_item_id = $1', [
        idB,
      ]);
      expect(asked.rowCount).toBe(0);
      const removed = await client.query('DELETE FROM ticket_contacts WHERE work_item_id = $1', [
        idB,
      ]);
      expect(removed.rowCount).toBe(0);
      // Rows can't be written for another organisation either.
      await client.query('SAVEPOINT s');
      await expect(client.query(link, [orgB, idB, contactB])).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT s');
    });
  });
  it("keeps a project's phases and subtasks inside one organisation", async () => {
    const idA = await item(orgA);
    const idB = await item(orgB);
    const phase =
      "INSERT INTO project_phases (organisation_id, work_item_id, name) VALUES ($1, $2, 'Plan') RETURNING id";
    // A phase can't point at another organisation's ticket.
    await expect(db.pool.query(phase, [orgA, idB])).rejects.toThrow(/project_phases_ticket_fk/);
    const phaseA = await one(phase, [orgA, idA]);
    const phaseB = await one(phase, [orgB, idB]);
    const subtask =
      "INSERT INTO project_subtasks (organisation_id, work_item_id, phase_id, title) VALUES ($1, $2, $3, 'Do it')";
    await expect(db.pool.query(subtask, [orgA, idA, phaseB])).rejects.toThrow(
      /project_subtasks_phase_fk/,
    );
    await db.pool.query(subtask, [orgA, idA, phaseA]);
    await db.pool.query(subtask, [orgB, idB, phaseB]);
    // One owner at most, and booked time needs an agent owner.
    await expect(
      db.pool.query(
        `INSERT INTO project_subtasks (organisation_id, work_item_id, phase_id, title, owner_user_id, owner_external)
         VALUES ($1, $2, $3, 'X', $4, 'Acme')`,
        [orgA, idA, phaseA, userA],
      ),
    ).rejects.toThrow(/project_subtasks_one_owner/);
    await expect(
      db.pool.query(
        `INSERT INTO project_subtasks (organisation_id, work_item_id, phase_id, title, scheduled_start, scheduled_end)
         VALUES ($1, $2, $3, 'X', now(), now() + interval '1 hour')`,
        [orgA, idA, phaseA],
      ),
    ).rejects.toThrow(/project_subtasks_schedule_valid/);
    await withOrganisation(db.appPool, orgA, async (client) => {
      for (const table of ['project_phases', 'project_subtasks']) {
        const { rows } = await client.query(
          `SELECT count(*)::int AS total, count(*) FILTER (WHERE organisation_id = $1)::int AS own FROM ${table}`,
          [orgA],
        );
        expect(rows[0], table).toEqual({ total: 1, own: 1 });
      }
      const removed = await client.query('DELETE FROM project_subtasks WHERE work_item_id = $1', [
        idB,
      ]);
      expect(removed.rowCount).toBe(0);
    });
  });
});
