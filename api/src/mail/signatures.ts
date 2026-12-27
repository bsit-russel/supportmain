import type { PoolClient } from 'pg';
import { signatureHtml } from './html';

export interface EffectiveSignature {
  /** The cleaned HTML signature that ends this person's mail ('' when there is none). */
  html: string;
  /** Where it came from: the person, the nearest group that has one, or the organisation. */
  source: { kind: 'person' | 'group' | 'organisation' | 'none'; name: string | null };
}

/** The nearest group, from the given starting nodes upwards, that has a signature. */
async function nearestGroup(
  client: PoolClient,
  startsSql: string,
  params: unknown[],
): Promise<{ name: string; html: string } | null> {
  const { rows } = await client.query<{ name: string; signature: string }>(
    `WITH RECURSIVE starts AS (${startsSql}), up AS (
       SELECT n.id, n.parent_id, n.name, n.signature, 0 AS depth
       FROM tree_nodes n JOIN starts s ON s.id = n.id
       UNION ALL
       SELECT p.id, p.parent_id, p.name, p.signature, up.depth + 1
       FROM tree_nodes p JOIN up ON p.id = up.parent_id
     )
     SELECT name, signature FROM up
     WHERE btrim(coalesce(signature, '')) <> ''
     ORDER BY depth, name LIMIT 1`,
    params,
  );
  const html = rows[0] ? signatureHtml(rows[0].signature) : '';
  return html ? { name: rows[0]!.name, html } : null;
}

function fromGroupOrOrganisation(
  group: { name: string; html: string } | null,
  organisationSignature: string | null,
): EffectiveSignature {
  if (group) return { html: group.html, source: { kind: 'group', name: group.name } };
  const org = signatureHtml(organisationSignature);
  if (org) return { html: org, source: { kind: 'organisation', name: null } };
  return { html: '', source: { kind: 'none', name: null } };
}

/**
 * The signature that ends a person's mail: their own if a manager
 * set one, else the nearest group above them that has one, starting from the team or
 * department they sit in, else the organisation's. Coordinators are outside the tree, so a
 * coordinator grant does not count as a place. `ignoreOwn` shows what they would get without
 * a signature of their own.
 */
export async function effectiveSignature(
  client: PoolClient,
  userId: string,
  organisationSignature: string | null,
  ignoreOwn = false,
): Promise<EffectiveSignature> {
  if (!ignoreOwn) {
    const own = await client.query<{ signature: string | null }>(
      'SELECT signature FROM users WHERE id = $1',
      [userId],
    );
    const person = signatureHtml(own.rows[0]?.signature ?? null);
    if (person) return { html: person, source: { kind: 'person', name: null } };
  }
  const group = await nearestGroup(
    client,
    `SELECT node_id AS id FROM memberships WHERE user_id = $1
     UNION
     SELECT node_id FROM role_grants
     WHERE user_id = $1 AND node_id IS NOT NULL AND role::text <> 'coordinator'`,
    [userId],
  );
  return fromGroupOrOrganisation(group, organisationSignature);
}

/** What a group's people get when the group has no signature of its own. */
export async function inheritedForNode(
  client: PoolClient,
  nodeId: string,
  organisationSignature: string | null,
): Promise<EffectiveSignature> {
  const group = await nearestGroup(
    client,
    'SELECT parent_id AS id FROM tree_nodes WHERE id = $1 AND parent_id IS NOT NULL',
    [nodeId],
  );
  return fromGroupOrOrganisation(group, organisationSignature);
}
