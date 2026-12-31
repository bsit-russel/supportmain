import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  doublePrecision,
  date,
  foreignKey,
  bigint,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

/**
 * Rules for every table:
 * - it carries an organisation_id (the organisations table uses its own id);
 * - links to other tables are composite (organisation_id, id), so a row can never point
 *   at a row of another organisation;
 * - row-level security policies are added in the migration that follows each table.
 */

const citext = customType<{ data: string }>({ dataType: () => 'citext' });
const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/**
 * Locked: can't sign in, still listed. Disabled: can't sign in, kept in a separate list.
 * Deleted: personal details erased and shown as "Former staff member"; it can't come back.
 */
export const userStatus = pgEnum('user_status', [
  'invited',
  'active',
  'disabled',
  'locked',
  'deleted',
]);
export const nodeKind = pgEnum('node_kind', ['division', 'department', 'team']);
export const roleName = pgEnum('role_name', [
  'global_admin',
  'c_level',
  'executive',
  'lead',
  'team_lead',
  'coordinator',
]);
export const linkKind = pgEnum('link_kind', ['reset', 'invite']);
export const workItemKind = pgEnum('work_item_kind', ['ticket', 'task']);
export const workItemStatus = pgEnum('work_item_status', [
  'new',
  'open',
  /** A customer wrote again after the ticket closed; open until an agent answers. */
  'reopened',
  'pending',
  'on_hold',
  'resolved',
  'closed_no_response',
  /** Folded into another ticket by a merge; works like Resolved, never picked by hand. */
  'merged',
  /** Logged by mistake or as a test: customer details removed, left out of reports and search. */
  'cancelled',
]);
export const workItemPriority = pgEnum('work_item_priority', ['low', 'medium', 'high', 'urgent']);
export const referencePrefix = pgEnum('reference_prefix', ['T', 'K']);
export const messageKind = pgEnum('message_kind', ['reply', 'note']);
export const ticketChannel = pgEnum('ticket_channel', ['email', 'portal', 'agent']);
/** Service tickets are customer work (SLA); project tickets are pre-planned internal work. */
export const ticketKind = pgEnum('ticket_kind', ['service', 'project']);

export const organisations = pgTable(
  'organisations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    /** IANA time zone, for example Africa/Johannesburg. */
    timeZone: text('time_zone').notNull().default('Africa/Johannesburg'),
    /**
     * Coordinators usually work for a whole department. A team only offers a Coordinators
     * field once it has more members than this (or already has a coordinator).
     */
    coordinatorTeamSize: integer('coordinator_team_size').notNull().default(10),
    createdAt: createdAt(),
  },
  (t) => [
    check('organisations_coordinator_team_size', sql`${t.coordinatorTeamSize} BETWEEN 1 AND 1000`),
  ],
);

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    email: citext('email').notNull(),
    displayName: text('display_name').notNull(),
    /** Argon2 hash; empty for people who only sign in with SSO. */
    passwordHash: text('password_hash'),
    status: userStatus('status').notNull().default('invited'),
    /** Wrong passwords in a row; reset by a successful sign-in or when a lockout starts. */
    failedSignIns: integer('failed_sign_ins').notNull().default(0),
    /** Password sign-in is refused until this time after too many wrong passwords. */
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    /** Authenticator-app secret, encrypted with MFA_ENCRYPTION_KEY (see auth/mfa-crypto.ts). */
    totpSecret: text('totp_secret'),
    /** Set once the person has confirmed their authenticator app; null while setting up. */
    totpEnabledAt: timestamp('totp_enabled_at', { withTimezone: true }),
    /** The last 30-second step a code was accepted for, so a code can't be used twice. */
    totpLastStep: bigint('totp_last_step', { mode: 'number' }),
    /** When the account was deleted (its personal details erased). */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    /**
     * Marked by name as doing service and project work, whatever their group's switches say.
     * Left over from before the switches (tree_nodes.works_*): it can be taken away, not given.
     */
    projectWork: boolean('project_work').notNull().default(false),
    /** A signature set for this person by a manager; it beats their group's. */
    signature: text('signature'),
    /** A job title shown next to the name in the organogram (for example CEO); empty means the role. */
    jobTitle: text('job_title'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('users_org_email_unique').on(t.organisationId, t.email),
    unique('users_org_id_unique').on(t.organisationId, t.id),
  ],
);

/** The management tree: departments, sub-departments and teams, to any depth. */
export const treeNodes = pgTable(
  'tree_nodes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    parentId: uuid('parent_id'),
    kind: nodeKind('kind').notNull(),
    name: text('name').notNull(),
    /**
     * Whether its people work service tickets and project tickets: on or off for this group and
     * everything below it, or empty to follow the group above (and, with nothing set anywhere,
     * just the Visibility table).
     */
    worksService: boolean('works_service'),
    worksProjects: boolean('works_projects'),
    /** The signature for mail sent by people in this group; empty means it inherits. */
    signature: text('signature'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('tree_nodes_org_id_unique').on(t.organisationId, t.id),
    foreignKey({
      name: 'tree_nodes_parent_fk',
      columns: [t.organisationId, t.parentId],
      foreignColumns: [t.organisationId, t.id],
    }),
    index('tree_nodes_parent_idx').on(t.organisationId, t.parentId),
  ],
);

/**
 * Team-to-team access: the people of one group (and of the groups below it) may also see, and
 * perhaps open and change, the tickets of another group (and of the groups below that). Only
 * ever adds to what the tree and the Visibility table allow; a row means at least See.
 */
export const nodeTicketAccess = pgTable(
  'node_ticket_access',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    /** Whose people get the access. */
    nodeId: uuid('node_id').notNull(),
    /** Whose tickets they get it to. */
    targetNodeId: uuid('target_node_id').notNull(),
    canOpen: boolean('can_open').notNull().default(false),
    canEdit: boolean('can_edit').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.nodeId, t.targetNodeId] }),
    foreignKey({
      name: 'node_ticket_access_node_fk',
      columns: [t.organisationId, t.nodeId],
      foreignColumns: [treeNodes.organisationId, treeNodes.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'node_ticket_access_target_fk',
      columns: [t.organisationId, t.targetNodeId],
      foreignColumns: [treeNodes.organisationId, treeNodes.id],
    }).onDelete('cascade'),
    check('node_ticket_access_not_self', sql`${t.nodeId} <> ${t.targetNodeId}`),
    check('node_ticket_access_order', sql`${t.canOpen} OR NOT ${t.canEdit}`),
  ],
);

/** Which people belong to which node (usually a team). */
export const memberships = pgTable(
  'memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('memberships_user_node_unique').on(t.userId, t.nodeId),
    foreignKey({
      name: 'memberships_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      name: 'memberships_node_fk',
      columns: [t.organisationId, t.nodeId],
      foreignColumns: [treeNodes.organisationId, treeNodes.id],
    }),
    index('memberships_node_idx').on(t.organisationId, t.nodeId),
  ],
);

/**
 * Role grants. A lead or coordinator grant sits on a node and applies to that node and
 * everything below it. A super admin grant has no node and applies to the whole organisation.
 */
export const roleGrants = pgTable(
  'role_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    nodeId: uuid('node_id'),
    role: roleName('role').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('role_grants_unique').on(t.userId, t.nodeId, t.role).nullsNotDistinct(),
    check(
      'role_grants_node_matches_role',
      sql`(${t.role}::text IN ('global_admin', 'c_level')) = (${t.nodeId} IS NULL)`,
    ),
    foreignKey({
      name: 'role_grants_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      name: 'role_grants_node_fk',
      columns: [t.organisationId, t.nodeId],
      foreignColumns: [treeNodes.organisationId, treeNodes.id],
    }),
    index('role_grants_user_idx').on(t.organisationId, t.userId),
  ],
);

/**
 * Signed-in sessions. The browser holds a random token in a cookie; only its SHA-256 hash is
 * stored here, so a copy of the database cannot be used to sign in.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: createdAt(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    /** The session ends here at the latest, however active it is. */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** When the second factor was confirmed for this session; null until then. */
    mfaVerifiedAt: timestamp('mfa_verified_at', { withTimezone: true }),
    /**
     * When a person with no local password last proved who they are again with a fresh Microsoft
     * sign-in; used once to confirm a super admin takeover step, then cleared.
     */
    reauthAt: timestamp('reauth_at', { withTimezone: true }),
    /** How the person signed in: 'password' or 'microsoft'. */
    authMethod: text('auth_method').notNull().default('password'),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    /**
     * Set while a super admin is viewing the app as someone else. The session then acts as
     * that person, but read-only: every change is refused until viewing stops.
     */
    viewAsUserId: uuid('view_as_user_id'),
    /** Why the session ended: 'manual' (signed out), 'timeout' (no activity) or 'expired'. */
    endReason: text('end_reason'),
  },
  (t) => [
    foreignKey({
      name: 'sessions_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      name: 'sessions_view_as_user_fk',
      columns: [t.organisationId, t.viewAsUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
    index('sessions_user_idx').on(t.organisationId, t.userId),
  ],
);

/**
 * How long each role can be inactive before being signed out. A role without a row uses the
 * default (480 minutes, or SESSION_IDLE_MINUTES). Someone with several
 * roles gets the shortest time; see the session_idle_minutes database function.
 */
export const idleTimeouts = pgTable(
  'idle_timeouts',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    role: text('role').notNull(),
    minutes: integer('minutes').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.role] }),
    check(
      'idle_timeouts_role',
      sql`${t.role} IN ('global_admin', 'c_level', 'executive', 'lead', 'team_lead', 'coordinator', 'member')`,
    ),
    check('idle_timeouts_minutes', sql`${t.minutes} BETWEEN 5 AND 1440`),
  ],
);

/**
 * The Visibility table (Admin, Settings): for each group and kind of ticket, whether it may see
 * tickets in lists, open them and change them. A missing row means everything is allowed, and
 * super admins have no row because they always may. Someone in several groups gets the most
 * any of them allows.
 */
export const visibilityRules = pgTable(
  'visibility_rules',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    grp: text('grp').notNull(),
    kind: ticketKind('kind').notNull(),
    canSee: boolean('can_see').notNull().default(true),
    canOpen: boolean('can_open').notNull().default(true),
    canEdit: boolean('can_edit').notNull().default(true),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.grp, t.kind] }),
    check(
      'visibility_rules_group',
      sql`${t.grp} IN ('c_level', 'executive', 'lead', 'team_lead', 'coordinator', 'member', 'service_work', 'project_work')`,
    ),
    check(
      'visibility_rules_order',
      sql`(${t.canOpen} OR NOT ${t.canEdit}) AND (${t.canSee} OR NOT ${t.canOpen})`,
    ),
  ],
);

/**
 * Changes to the built-in list of webmail domains (gmail.com and so on) that can never be given
 * to one customer: listed = true adds a domain, listed = false takes a built-in one off the list.
 */
export const genericDomainOverrides = pgTable(
  'generic_domain_overrides',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    domain: text('domain').notNull(),
    listed: boolean('listed').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.domain] }),
    check('generic_domain_overrides_lower', sql`${t.domain} = lower(${t.domain})`),
  ],
);

/**
 * Which groups may use a named ability beyond the usual ticket rules (so far "mark_spam":
 * marking an email ticket as spam and blocking its sender). A group with no row keeps the
 * default; super admins always may. One row per group the admin has set.
 */
export const groupAbilities = pgTable(
  'group_abilities',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    ability: text('ability').notNull(),
    grp: text('grp').notNull(),
    allowed: boolean('allowed').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.ability, t.grp] }),
    check(
      'group_abilities_ability',
      sql`${t.ability} IN ('mark_spam', 'finance_view', 'finance_edit', 'manage_customers')`,
    ),
    check(
      'group_abilities_group',
      sql`${t.grp} IN ('c_level', 'executive', 'lead', 'team_lead', 'coordinator', 'member', 'project_work')`,
    ),
  ],
);

/**
 * Password reset and invitation links. Only a SHA-256 hash of each link's token is stored.
 * A link works once: a reset link for an hour, an invitation for a week.
 */
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    kind: linkKind('kind').notNull().default('reset'),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'password_reset_tokens_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    index('password_reset_tokens_user_idx').on(t.organisationId, t.userId),
  ],
);

/** Single-use recovery codes for when the authenticator app is lost. Only hashes are stored. */
export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    codeHash: text('code_hash').notNull(),
    createdAt: createdAt(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'recovery_codes_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    index('recovery_codes_user_idx').on(t.organisationId, t.userId),
  ],
);

/**
 * The audit log: who did what, and when. Append-only: the app can add and read rows but
 * never change or delete them (no UPDATE or DELETE rights, see the migration). Person IDs
 * have no foreign key, so the record outlives the account.
 */
export const auditEvents = pgTable(
  'audit_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    /** Who did it; null when unknown (for example a sign-in with an unknown address). */
    actorUserId: uuid('actor_user_id'),
    /** Who was really signed in, when it differs (a super admin viewing as someone). */
    realActorUserId: uuid('real_actor_user_id'),
    /** What happened, for example 'sign_in.succeeded' or 'role.granted'. */
    action: text('action').notNull(),
    /** What it happened to: 'user', 'node' or 'session', and its ID. */
    targetType: text('target_type'),
    targetId: uuid('target_id'),
    /** Extra facts, such as the role granted or the reason a sign-in failed. */
    details: jsonb('details').notNull().default({}),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
  },
  (t) => [
    index('audit_events_time_idx').on(t.organisationId, t.occurredAt),
    index('audit_events_actor_idx').on(t.organisationId, t.actorUserId, t.occurredAt),
    index('audit_events_target_idx').on(t.organisationId, t.targetId, t.occurredAt),
  ],
);

/** Customer companies. Their email domains decide which company a requester belongs to. */
export const companies = pgTable(
  'companies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    name: citext('name').notNull(),
    notes: text('notes'),
    /** The contact who gets billing matters; shown in the Agreements table. */
    billingContactId: uuid('billing_contact_id').references((): AnyPgColumn => requesters.id),
    /** Archived companies keep their history but are no longer offered. */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('companies_org_id_unique').on(t.organisationId, t.id),
    unique('companies_org_name_unique').on(t.organisationId, t.name),
    check('companies_name_not_blank', sql`length(btrim(${t.name}::text)) > 0`),
  ],
);

/**
 * A company's email domains, such as example.co.za. Each domain belongs to one company.
 * The customer portal (Phase 4) accepts tickets only from these domains.
 */
export const companyDomains = pgTable(
  'company_domains',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    companyId: uuid('company_id').notNull(),
    domain: citext('domain').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('company_domains_org_domain_unique').on(t.organisationId, t.domain),
    check(
      'company_domains_domain_valid',
      sql`${t.domain}::text ~ '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$'`,
    ),
    foreignKey({
      name: 'company_domains_company_fk',
      columns: [t.organisationId, t.companyId],
      foreignColumns: [companies.organisationId, companies.id],
    }).onDelete('cascade'),
    index('company_domains_company_idx').on(t.organisationId, t.companyId),
  ],
);

/** The people tickets are for: customers, identified by email address. */
export const requesters = pgTable(
  'requesters',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    email: citext('email').notNull(),
    /** Empty until known (for example an email that arrived without a name). */
    displayName: text('display_name'),
    phone: text('phone'),
    companyId: uuid('company_id'),
    /** A VIP contact's tickets get attention faster (shown with a star). */
    vip: boolean('vip').notNull().default(false),
    /** When their personal details were deleted on request; the row stays for past tickets. */
    erasedAt: timestamp('erased_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('requesters_org_id_unique').on(t.organisationId, t.id),
    unique('requesters_org_email_unique').on(t.organisationId, t.email),
    foreignKey({
      name: 'requesters_company_fk',
      columns: [t.organisationId, t.companyId],
      foreignColumns: [companies.organisationId, companies.id],
    }),
    index('requesters_company_idx').on(t.organisationId, t.companyId),
  ],
);

/**
 * A customer's sites (offices, branches): each has its own address. A site keeps at least one
 * contact (enforced in the API) and is archived, never deleted, so history stays readable.
 */
export const companySites = pgTable(
  'company_sites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    companyId: uuid('company_id').notNull(),
    name: text('name').notNull(),
    address: text('address').notNull(),
    notes: text('notes'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('company_sites_org_id_unique').on(t.organisationId, t.id),
    check('company_sites_name_not_blank', sql`length(btrim(${t.name})) > 0`),
    check('company_sites_address_not_blank', sql`length(btrim(${t.address})) > 0`),
    foreignKey({
      name: 'company_sites_company_fk',
      columns: [t.organisationId, t.companyId],
      foreignColumns: [companies.organisationId, companies.id],
    }),
    index('company_sites_company_idx').on(t.organisationId, t.companyId),
  ],
);

/** Which contacts work at which sites (many to many). Both belong to the same company. */
export const siteContacts = pgTable(
  'site_contacts',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    siteId: uuid('site_id').notNull(),
    requesterId: uuid('requester_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.siteId, t.requesterId] }),
    foreignKey({
      name: 'site_contacts_site_fk',
      columns: [t.organisationId, t.siteId],
      foreignColumns: [companySites.organisationId, companySites.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'site_contacts_requester_fk',
      columns: [t.organisationId, t.requesterId],
      foreignColumns: [requesters.organisationId, requesters.id],
    }).onDelete('cascade'),
    index('site_contacts_requester_idx').on(t.organisationId, t.requesterId),
  ],
);

/** Kinds of ticket (Question, Incident, ...). Admins can rename, add and retire them. */
export const ticketTypes = pgTable(
  'ticket_types',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    name: citext('name').notNull(),
    /** Order in lists. */
    position: integer('position').notNull().default(0),
    /** Retired types stay on old tickets but are no longer offered. */
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    /**
     * The built-in Project type: tickets of this type are project tickets. One per
     * organisation; it can't be renamed or retired, and only admins, managers and coordinators
     * may use it.
     */
    isProject: boolean('is_project').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    unique('ticket_types_org_id_unique').on(t.organisationId, t.id),
    unique('ticket_types_org_name_unique').on(t.organisationId, t.name),
    uniqueIndex('ticket_types_one_project_idx')
      .on(t.organisationId)
      .where(sql`${t.isProject}`),
  ],
);

/**
 * Saved reply texts. With no owner a response is shared with everyone who works tickets
 * (managed by people holding responses.manage); with an owner it is that agent's own.
 */
export const cannedResponses = pgTable(
  'canned_responses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    ownerUserId: uuid('owner_user_id'),
    title: citext('title').notNull(),
    body: text('body').notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'canned_responses_owner_fk',
      columns: [t.organisationId, t.ownerUserId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
    check('canned_responses_title_not_blank', sql`length(btrim(${t.title}::text)) > 0`),
    check('canned_responses_body_not_blank', sql`length(btrim(${t.body})) > 0`),
    uniqueIndex('canned_responses_shared_title_unique')
      .on(t.organisationId, t.title)
      .where(sql`${t.ownerUserId} IS NULL`),
    uniqueIndex('canned_responses_own_title_unique')
      .on(t.organisationId, t.ownerUserId, t.title)
      .where(sql`${t.ownerUserId} IS NOT NULL`),
  ],
);

/**
 * A piece of work: a ticket (from a customer) or a task (internal, Phase 3). Both share
 * status, priority, assignee, team and due date, so they can sit on the same board.
 */
export const workItems = pgTable(
  'work_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    kind: workItemKind('kind').notNull(),
    subject: text('subject').notNull(),
    status: workItemStatus('status').notNull().default('new'),
    priority: workItemPriority('priority').notNull().default('medium'),
    /** Who it is for (tickets); empty for internal tasks. */
    requesterId: uuid('requester_id'),
    /** The agent working on it; empty while it waits in the Unassigned pool. */
    assigneeUserId: uuid('assignee_user_id'),
    /** The team (or other tree node) it belongs to. */
    teamNodeId: uuid('team_node_id'),
    dueAt: timestamp('due_at', { withTimezone: true }),
    /** When the assignee is booked to action it, for their Upcoming calendar. Both or neither. */
    scheduledStart: timestamp('scheduled_start', { withTimezone: true }),
    scheduledEnd: timestamp('scheduled_end', { withTimezone: true }),
    /** The booked slot is a visit on site (shown as a site visit when the ticket has a site). */
    scheduleOnSite: boolean('schedule_on_site').notNull().default(false),
    /** Minutes before the booked start to remind the assignee; empty for no reminder. */
    scheduleRemindMinutes: integer('schedule_remind_minutes'),
    /** The booked start that was last reminded, so each reminder goes out once. */
    scheduleRemindedFor: timestamp('schedule_reminded_for', { withTimezone: true }),
    createdByUserId: uuid('created_by_user_id'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    /** When it last moved to Resolved and closed or Closed - No Response; empty while open. */
    closedAt: timestamp('closed_at', { withTimezone: true }),
    /** Words of the subject, for ticket search ('simple': no language-specific stemming). */
    searchVector: tsvector('search_vector')
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('simple', subject)`),
  },
  (t) => [
    unique('work_items_org_id_unique').on(t.organisationId, t.id),
    check('work_items_subject_not_blank', sql`length(btrim(${t.subject})) > 0`),
    check(
      'work_items_closed_at_matches_status',
      // Compared as text, so the migration that added 'cancelled' could use it straight away.
      sql`(${t.status}::text IN ('resolved', 'closed_no_response', 'merged', 'cancelled')) = (${t.closedAt} IS NOT NULL)`,
    ),
    check(
      'work_items_schedule_valid',
      sql`(${t.scheduledStart} IS NULL) = (${t.scheduledEnd} IS NULL)
          AND (${t.scheduledEnd} IS NULL OR ${t.scheduledEnd} > ${t.scheduledStart})`,
    ),
    check(
      'work_items_schedule_extras_valid',
      sql`${t.scheduledStart} IS NOT NULL
          OR (NOT ${t.scheduleOnSite} AND ${t.scheduleRemindMinutes} IS NULL)`,
    ),
    check(
      'work_items_schedule_remind_range',
      sql`${t.scheduleRemindMinutes} IS NULL OR ${t.scheduleRemindMinutes} BETWEEN 0 AND 10080`,
    ),
    foreignKey({
      name: 'work_items_requester_fk',
      columns: [t.organisationId, t.requesterId],
      foreignColumns: [requesters.organisationId, requesters.id],
    }),
    foreignKey({
      name: 'work_items_assignee_fk',
      columns: [t.organisationId, t.assigneeUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      name: 'work_items_team_fk',
      columns: [t.organisationId, t.teamNodeId],
      foreignColumns: [treeNodes.organisationId, treeNodes.id],
    }),
    foreignKey({
      name: 'work_items_created_by_fk',
      columns: [t.organisationId, t.createdByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
    index('work_items_status_idx').on(t.organisationId, t.kind, t.status),
    index('work_items_assignee_idx').on(t.organisationId, t.assigneeUserId),
    index('work_items_team_idx').on(t.organisationId, t.teamNodeId),
    index('work_items_requester_idx').on(t.organisationId, t.requesterId),
    index('work_items_schedule_idx').on(t.organisationId, t.assigneeUserId, t.scheduledStart),
    index('work_items_search_idx').using('gin', t.searchVector),
  ],
);

/** What only tickets have. One row per work item of kind 'ticket'. */
export const tickets = pgTable(
  'tickets',
  {
    workItemId: uuid('work_item_id').primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    typeId: uuid('type_id'),
    /** How it arrived. */
    channel: ticketChannel('channel').notNull().default('agent'),
    kind: ticketKind('kind').notNull().default('service'),
    /**
     * The customer company a project ticket is for (a project needs no individual requester).
     * Empty for service tickets, whose company comes from their requester.
     */
    companyId: uuid('company_id'),
    /** The closed ticket this one follows up, when a customer replied after it was closed. */
    followUpOfId: uuid('follow_up_of_id'),
    /** The ticket this one was merged into (closed, read-only); empty for every other ticket. */
    mergedIntoId: uuid('merged_into_id'),
    /** The customer site the ticket is about (one of its customer's sites); optional. */
    siteId: uuid('site_id'),
  },
  (t) => [
    foreignKey({
      name: 'tickets_site_fk',
      columns: [t.organisationId, t.siteId],
      foreignColumns: [companySites.organisationId, companySites.id],
    }),
    index('tickets_site_idx').on(t.organisationId, t.siteId),
    foreignKey({
      name: 'tickets_merged_into_fk',
      columns: [t.organisationId, t.mergedIntoId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }),
    foreignKey({
      name: 'tickets_follow_up_fk',
      columns: [t.organisationId, t.followUpOfId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }),
    foreignKey({
      name: 'tickets_company_fk',
      columns: [t.organisationId, t.companyId],
      foreignColumns: [companies.organisationId, companies.id],
    }),
    index('tickets_company_idx').on(t.organisationId, t.companyId),
    foreignKey({
      name: 'tickets_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'tickets_type_fk',
      columns: [t.organisationId, t.typeId],
      foreignColumns: [ticketTypes.organisationId, ticketTypes.id],
    }),
  ],
);

/** Free-text labels, shared across the organisation so they can be suggested and filtered. */
export const tags = pgTable(
  'tags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    name: citext('name').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('tags_org_id_unique').on(t.organisationId, t.id),
    unique('tags_org_name_unique').on(t.organisationId, t.name),
    check('tags_name_not_blank', sql`length(btrim(${t.name}::text)) > 0`),
  ],
);

export const workItemTags = pgTable(
  'work_item_tags',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    tagId: uuid('tag_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workItemId, t.tagId] }),
    foreignKey({
      name: 'work_item_tags_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'work_item_tags_tag_fk',
      columns: [t.organisationId, t.tagId],
      foreignColumns: [tags.organisationId, tags.id],
    }).onDelete('cascade'),
    index('work_item_tags_tag_idx').on(t.organisationId, t.tagId),
  ],
);

/**
 * Readable references such as T-1042 (ticket) or K-2087 (task). Each work item has one
 * current reference; converting a ticket to a task adds a new one and keeps the old one
 * pointing at the same item. References are never deleted or reused (see the migration).
 */
export const workItemReferences = pgTable(
  'work_item_references',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    prefix: referencePrefix('prefix').notNull(),
    /** The day (YYMMDD) times 10 000 plus that day's count; see references.ts. */
    number: bigint('number', { mode: 'number' }).notNull(),
    workItemId: uuid('work_item_id').notNull(),
    /** The one shown on the item; older references still find it. */
    isCurrent: boolean('is_current').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    unique('work_item_references_unique').on(t.organisationId, t.prefix, t.number),
    uniqueIndex('work_item_references_one_current')
      .on(t.workItemId)
      .where(sql`${t.isCurrent}`),
    foreignKey({
      name: 'work_item_references_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }),
    check('work_item_references_number_positive', sql`${t.number} > 0`),
  ],
);

/** The last reference number handed out, per organisation and prefix. */
export const referenceCounters = pgTable(
  'reference_counters',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    prefix: referencePrefix('prefix').notNull(),
    lastNumber: bigint('last_number', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.organisationId, t.prefix] })],
);

/**
 * The conversation on a work item: public replies (seen by the requester) and internal
 * notes (agents only). A reply is written by an agent or by the requester; a note always by
 * an agent.
 */
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    kind: messageKind('kind').notNull(),
    authorUserId: uuid('author_user_id'),
    authorRequesterId: uuid('author_requester_id'),
    /** Plain text, as typed. */
    body: text('body').notNull(),
    /** A customer email's HTML, cleaned (`sanitiseMailHtml`); null for typed messages and old mail. */
    bodyHtml: text('body_html'),
    /** For a customer's email: whether the mail provider confirmed who sent it. */
    senderVerified: boolean('sender_verified'),
    /** This reply is the resolution note: posting it set the ticket to Resolved and closed. */
    isResolution: boolean('is_resolution').notNull().default(false),
    /**
     * The project subtask this internal note completed, so its time can be traced
     * to the subtask and phase. A plain reference: completed subtasks can't be removed.
     */
    projectSubtaskId: uuid('project_subtask_id'),
    /** The ticket this message was moved here from when tickets were merged. */
    mergedFromId: uuid('merged_from_id'),
    /** Whether it can show its ticket as unread. False only for messages from before that. */
    countsUnread: boolean('counts_unread').notNull().default(true),
    createdAt: createdAt(),
    /** Words of the message, for ticket search. */
    searchVector: tsvector('search_vector')
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('simple', body)`),
  },
  (t) => [
    unique('messages_org_id_unique').on(t.organisationId, t.id),
    check(
      'messages_one_author',
      sql`(${t.authorUserId} IS NULL) <> (${t.authorRequesterId} IS NULL)`,
    ),
    check('messages_notes_by_agents', sql`${t.kind} = 'reply' OR ${t.authorUserId} IS NOT NULL`),
    check(
      'messages_resolution_is_agent_reply',
      sql`NOT ${t.isResolution} OR (${t.kind} = 'reply' AND ${t.authorUserId} IS NOT NULL)`,
    ),
    foreignKey({
      name: 'messages_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }),
    foreignKey({
      name: 'messages_merged_from_fk',
      columns: [t.organisationId, t.mergedFromId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }),
    foreignKey({
      name: 'messages_author_user_fk',
      columns: [t.organisationId, t.authorUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      name: 'messages_author_requester_fk',
      columns: [t.organisationId, t.authorRequesterId],
      foreignColumns: [requesters.organisationId, requesters.id],
    }),
    index('messages_work_item_idx').on(t.organisationId, t.workItemId, t.createdAt),
    index('messages_search_idx').using('gin', t.searchVector),
  ],
);

/**
 * People who follow a ticket without (or as well as) being assigned to it. The person it is
 * assigned to counts as following it whether or not they are listed; they are added here when
 * a ticket is given to them, and can't stop following it while it is theirs. Anyone mentioned
 * in an internal note is added too.
 */
/** How far each person has read each ticket's conversation. */
export const ticketReads = pgTable(
  'ticket_reads',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    userId: uuid('user_id').notNull(),
    /** When the newest message they have been shown was written. */
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workItemId, t.userId] }),
    foreignKey({
      name: 'ticket_reads_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'ticket_reads_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
  ],
);

export const ticketWatchers = pgTable(
  'ticket_watchers',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    userId: uuid('user_id').notNull(),
    /** Who added them; the person themselves when they chose to watch. */
    addedByUserId: uuid('added_by_user_id'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workItemId, t.userId] }),
    foreignKey({
      name: 'ticket_watchers_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'ticket_watchers_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
    index('ticket_watchers_user_idx').on(t.organisationId, t.userId),
  ],
);

/**
 * The company contacts chosen on a project ticket to receive mail updates about it. Only
 * people at the ticket's company can be listed (checked by the API).
 */
export const ticketContacts = pgTable(
  'ticket_contacts',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    requesterId: uuid('requester_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workItemId, t.requesterId] }),
    foreignKey({
      name: 'ticket_contacts_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'ticket_contacts_requester_fk',
      columns: [t.organisationId, t.requesterId],
      foreignColumns: [requesters.organisationId, requesters.id],
    }).onDelete('cascade'),
    index('ticket_contacts_requester_idx').on(t.organisationId, t.requesterId),
  ],
);

/** The people @mentioned in an internal note. */
export const messageMentions = pgTable(
  'message_mentions',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    messageId: uuid('message_id').notNull(),
    userId: uuid('user_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.userId] }),
    foreignKey({
      name: 'message_mentions_message_fk',
      columns: [t.organisationId, t.messageId],
      foreignColumns: [messages.organisationId, messages.id],
    }),
    foreignKey({
      name: 'message_mentions_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
  ],
);

/** Files attached to a message. The content is in file storage (FILES_DIR), under storage_key. */
export const attachments = pgTable(
  'attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    messageId: uuid('message_id').notNull(),
    fileName: text('file_name').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    storageKey: text('storage_key').notNull().unique(),
    /**
     * Whether the virus scanner has passed the file: clean, or pending when the scanner could
     * not be reached (downloads are blocked until a retry passes it), or removed when a later scan
     * found a virus (the file is deleted; the row stays, because attachments are never deleted).
     */
    scanStatus: text('scan_status').notNull().default('clean'),
    scanTries: integer('scan_tries').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    check('attachments_scan_status', sql`${t.scanStatus} IN ('clean', 'pending', 'removed')`),
    foreignKey({
      name: 'attachments_message_fk',
      columns: [t.organisationId, t.messageId],
      foreignColumns: [messages.organisationId, messages.id],
    }),
    index('attachments_message_idx').on(t.organisationId, t.messageId),
  ],
);

/**
 * A work item's history: who changed what, and when. Append-only, like the audit log.
 * Values are kept as they were shown at the time (names, not just IDs), so the history
 * still reads correctly after a team or type is renamed.
 */
export const workItemEvents = pgTable(
  'work_item_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    /** Who made the change; empty for the system (for example an email or an automation). */
    actorUserId: uuid('actor_user_id'),
    /** What changed: 'created', 'status', 'priority', 'assignee', 'team', 'tags' and so on. */
    change: text('change').notNull(),
    fromValue: jsonb('from_value'),
    toValue: jsonb('to_value'),
  },
  (t) => [
    foreignKey({
      name: 'work_item_events_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }),
    index('work_item_events_work_item_idx').on(t.organisationId, t.workItemId, t.occurredAt),
  ],
);

/**
 * Time an agent spent on a work item. The duration is worked out from the start and end
 * times by the database. Rounding to blocks and the time-group multipliers (after hours,
 * public holidays) are applied when time is reported, not stored here.
 */
export const timeEntries = pgTable(
  'time_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    userId: uuid('user_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }).notNull(),
    durationMinutes: integer('duration_minutes')
      .notNull()
      .generatedAlwaysAs(sql`(ceil(extract(epoch from (ended_at - started_at)) / 60))::integer`),
    billable: boolean('billable').notNull().default(true),
    /** Worked at the customer's site, so travel is billed separately. */
    onSite: boolean('on_site').notNull().default(false),
    /** Kilometres travelled for an on-site visit, billed separately at the price per km. */
    travelKm: numeric('travel_km', { precision: 6, scale: 1 }),
    note: text('note'),
    /** The reply or note the time was logged with: the context billing shows for it. */
    messageId: uuid('message_id'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'time_entries_message_fk',
      columns: [t.organisationId, t.messageId],
      foreignColumns: [messages.organisationId, messages.id],
    }),
    check('time_entries_travel_km', sql`${t.travelKm} IS NULL OR ${t.travelKm} BETWEEN 0 AND 2000`),
    check('time_entries_end_after_start', sql`${t.endedAt} > ${t.startedAt}`),
    check('time_entries_at_most_a_day', sql`${t.endedAt} - ${t.startedAt} <= interval '24 hours'`),
    foreignKey({
      name: 'time_entries_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }),
    foreignKey({
      name: 'time_entries_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }),
    index('time_entries_work_item_idx').on(t.organisationId, t.workItemId, t.startedAt),
    index('time_entries_user_idx').on(t.organisationId, t.userId, t.startedAt),
  ],
);

/**
 * Each person's own to-do list (like Google Tasks), shown under Tasks in their Upcoming panel.
 * Private to the person: only they see their tasks. Not linked to tickets.
 */
export const personalTasks = pgTable(
  'personal_tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    title: text('title').notNull(),
    /** The day it's due, if any. */
    dueDate: date('due_date'),
    /** The time of day it's due (organisation time zone); empty means due any time that day. */
    dueTime: time('due_time'),
    /** When to remind the person (a browser notification while the app is open), if set. */
    remindAt: timestamp('remind_at', { withTimezone: true }),
    /** The reminder time that was last sent as a notification, so each is sent only once. */
    remindedFor: timestamp('reminded_for', { withTimezone: true }),
    /** When it was ticked off; null while still to do. */
    doneAt: timestamp('done_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('personal_tasks_title', sql`length(${t.title}) BETWEEN 1 AND 200`),
    check('personal_tasks_due_time', sql`${t.dueTime} IS NULL OR ${t.dueDate} IS NOT NULL`),
    foreignKey({
      name: 'personal_tasks_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
    index('personal_tasks_user_idx').on(t.organisationId, t.userId),
  ],
);

/**
 * A message for one person that shows in the bell in the app (and as a push message when
 * they have turned that on): a ticket assigned to them, escalated to their team or replied to.
 * Only its owner reads it.
 */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    /** What happened: 'assigned', 'escalated', 'reply' or 'note'. */
    kind: text('kind').notNull(),
    /** The ticket it is about, if any (no foreign key: it stays readable if the ticket goes). */
    ticketId: uuid('ticket_id'),
    /** The ticket's reference at the time, such as T-12, for the link. */
    ticketReference: text('ticket_reference'),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    createdAt: createdAt(),
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'notifications_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
    index('notifications_user_idx').on(t.organisationId, t.userId, t.createdAt),
  ],
);

/** A browser a person has allowed to receive push messages while SupportMain is closed. */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'push_subscriptions_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
    uniqueIndex('push_subscriptions_endpoint_unique').on(t.endpoint),
    index('push_subscriptions_user_idx').on(t.organisationId, t.userId),
  ],
);

/**
 * How a person likes their ticket list to look (layout, table columns, wrap, sort). Kept on
 * their profile so it follows them to any computer. One row per person; only its owner reads
 * or changes it.
 */
export const ticketListPreferences = pgTable(
  'ticket_list_preferences',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    prefs: jsonb('prefs').notNull().default({}),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'ticket_list_preferences_pk', columns: [t.organisationId, t.userId] }),
    foreignKey({
      name: 'ticket_list_preferences_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A person's own Home dashboard: which widgets they placed and how many blocks wide and high
 * each is. One row per person; no row means the default
 * layout for their role. Kept on the server so it follows them to any device.
 */
export const homeLayouts = pgTable(
  'home_layouts',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    widgets: jsonb('widgets').notNull().default([]),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'home_layouts_pk', columns: [t.organisationId, t.userId] }),
    foreignKey({
      name: 'home_layouts_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A person's one quick timer or alarm, for the Home widget:
 * at most one per person, not tied to tasks or the calendar. Running means `fires_at` is set;
 * a paused countdown keeps `remaining_ms` instead. `notified_at` is set when the API has told
 * them (bell and push), so each one rings once.
 */
export const quickTimers = pgTable(
  'quick_timers',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    kind: text('kind').notNull(),
    firesAt: timestamp('fires_at', { withTimezone: true }),
    remainingMs: integer('remaining_ms'),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'quick_timers_pk', columns: [t.organisationId, t.userId] }),
    foreignKey({
      name: 'quick_timers_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
    check('quick_timers_kind_check', sql`${t.kind} IN ('countdown', 'alarm')`),
    check(
      'quick_timers_state_check',
      sql`(${t.firesAt} IS NOT NULL) <> (${t.remainingMs} IS NOT NULL)`,
    ),
  ],
);

/**
 * A person's own settings: one row per person holding the
 * options from the Settings page, for now the Accessibility choice to use the browser's own
 * scrollbars. Kept on the server so it follows them to any device. No row means the defaults.
 */
export const userSettings = pgTable(
  'user_settings',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    nativeScrollbars: boolean('native_scrollbars').notNull().default(false),
    /** Which view of a project's plan opens: the subtask board (default) or the list. */
    planView: text('plan_view').notNull().default('board'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'user_settings_pk', columns: [t.organisationId, t.userId] }),
    foreignKey({
      name: 'user_settings_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
  ],
);

/**
 * Desktop companion apps paired to a person. A device holds a
 * narrow token (only the hash is stored) that can read the person's own notifications and set
 * their own status, nothing else. Revoked by the person (or by being disabled), never deleted,
 * so the audit trail still has a name for it.
 */
export const desktopDevices = pgTable(
  'desktop_devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    createdAt: createdAt(),
    /** Last time the app asked for news: a device is "online" while this is recent. */
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    /** True when the app said the computer had been idle at its last check. */
    idle: boolean('idle').notNull().default(false),
    /** When the current idle stretch began (null while not idle). */
    idleSince: timestamp('idle_since', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'desktop_devices_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
    uniqueIndex('desktop_devices_token_unique').on(t.tokenHash),
    index('desktop_devices_user_idx').on(t.organisationId, t.userId),
  ],
);

/** One-time pairing codes: the person asks for one in the web app and types it into the app. */
export const desktopPairCodes = pgTable(
  'desktop_pair_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    codeHash: text('code_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'desktop_pair_codes_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
    uniqueIndex('desktop_pair_codes_hash_unique').on(t.codeHash),
  ],
);

/**
 * A person's chosen status. No row, or `status` null, means
 * "automatic": Online while they are using SupportMain or the desktop app, Away when the
 * computer is idle, Offline otherwise. Away, Lunch and Do not disturb are chosen by hand;
 * Lunch ends by itself at `until` and can be used once a day (`lunch_on`).
 */
export const userPresence = pgTable(
  'user_presence',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    status: text('status'),
    until: timestamp('until', { withTimezone: true }),
    lunchOn: date('lunch_on', { mode: 'string' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'user_presence_pk', columns: [t.organisationId, t.userId] }),
    foreignKey({
      name: 'user_presence_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
    check(
      'user_presence_status_check',
      sql`${t.status} IS NULL OR ${t.status} IN ('away', 'lunch', 'dnd')`,
    ),
  ],
);

/** Organisation-wide status settings (Admin, User Settings): how long Lunch lasts. */
export const presenceSettings = pgTable(
  'presence_settings',
  {
    organisationId: uuid('organisation_id')
      .primaryKey()
      .references(() => organisations.id),
    lunchMinutes: integer('lunch_minutes').notNull().default(60),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('presence_settings_lunch_check', sql`${t.lunchMinutes} BETWEEN 5 AND 240`)],
);

/**
 * How a person likes a data table: which columns they hide and
 * how wide each one is, as a percentage of the table, one row per person and table. Kept on the
 * server so it follows them to any device. No row means every column at its default width.
 */
export const tablePreferences = pgTable(
  'table_preferences',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    tableKey: text('table_key').notNull(),
    hidden: jsonb('hidden')
      .notNull()
      .default(sql`'[]'::jsonb`),
    widths: jsonb('widths')
      .notNull()
      .default(sql`'{}'::jsonb`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'table_preferences_pk',
      columns: [t.organisationId, t.userId, t.tableKey],
    }),
    foreignKey({
      name: 'table_preferences_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
  ],
);

/**
 * Timesheet and billing settings, one row per organisation.
 * Multipliers are stored in hundredths (150 = 1.5x), separately for pay and billing. No row
 * means the defaults: business 1x, after hours 1.5x, Sundays and holidays 2x, 15-minute
 * blocks, South African holidays on. Time is classified when a report is made, never stored.
 */
export const timeSettings = pgTable(
  'time_settings',
  {
    organisationId: uuid('organisation_id')
      .primaryKey()
      .references(() => organisations.id),
    roundingMinutes: integer('rounding_minutes').notNull().default(15),
    zaHolidays: boolean('za_holidays').notNull().default(true),
    businessPay: integer('business_pay').notNull().default(100),
    businessBill: integer('business_bill').notNull().default(100),
    afterHoursPay: integer('after_hours_pay').notNull().default(150),
    afterHoursBill: integer('after_hours_bill').notNull().default(150),
    sundayHolidayPay: integer('sunday_holiday_pay').notNull().default(200),
    sundayHolidayBill: integer('sunday_holiday_bill').notNull().default(200),
    /** Travel is billed per kilometre, in cents (0 = not set). */
    pricePerKmCents: integer('price_per_km_cents').notNull().default(0),
    /** A block-hours customer is warned when this percent of the purchased time is left. */
    blockWarnPercent: integer('block_warn_percent').notNull().default(20),
    /** The organisation's currency code (ISO 4217) for rates, amounts and travel. */
    currency: text('currency').notNull().default('ZAR'),
    /** Completing a project subtask needs time spent above 0 minutes (off by default). */
    subtaskTimeRequired: boolean('subtask_time_required').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('time_settings_rounding', sql`${t.roundingMinutes} BETWEEN 1 AND 120`),
    check(
      'time_settings_currency',
      sql`${t.currency} IN ('ZAR', 'USD', 'EUR', 'GBP', 'AUD', 'NZD', 'CAD', 'AED', 'BWP', 'NAD', 'MZN', 'KES')`,
    ),
    check('time_settings_travel', sql`${t.pricePerKmCents} BETWEEN 0 AND 1000000`),
    check('time_settings_block_warn', sql`${t.blockWarnPercent} BETWEEN 0 AND 100`),
    check(
      'time_settings_multipliers',
      sql`${t.businessPay} BETWEEN 0 AND 1000 AND ${t.businessBill} BETWEEN 0 AND 1000
        AND ${t.afterHoursPay} BETWEEN 0 AND 1000 AND ${t.afterHoursBill} BETWEEN 0 AND 1000
        AND ${t.sundayHolidayPay} BETWEEN 0 AND 1000 AND ${t.sundayHolidayBill} BETWEEN 0 AND 1000`,
    ),
  ],
);

/**
 * Edits to the public-holiday calendar. The South African holidays are worked out by the
 * code (`api/src/sla/holidays.ts`); these rows change them: 'added' is a holiday of our own
 * (a one-off declared day or an import), 'removed' switches a worked-out date off.
 */
export const holidayEdits = pgTable(
  'holiday_edits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    date: date('date').notNull(),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('holiday_edits_unique').on(t.organisationId, t.date, t.kind),
    check('holiday_edits_kind', sql`${t.kind} IN ('added', 'removed')`),
  ],
);

/**
 * A project ticket's plan is a list of ordered phases.
 * A phase is done when all its subtasks are ticked.
 */
export const projectPhases = pgTable(
  'project_phases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    name: text('name').notNull(),
    position: integer('position').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    unique('project_phases_org_id_unique').on(t.organisationId, t.id),
    check('project_phases_name', sql`length(btrim(${t.name})) BETWEEN 1 AND 100`),
    foreignKey({
      name: 'project_phases_ticket_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    index('project_phases_ticket_idx').on(t.organisationId, t.workItemId, t.position),
  ],
);

/**
 * A saved set of phases and subtasks, shared across the
 * organisation. It holds names, order and an optional "due N days after start" per subtask,
 * and never assignees, dates or booked time. `phases` is a list of
 * `{ name, subtasks: [{ title, dueDays }] }`, checked by the API before it is saved.
 */
export const projectTemplates = pgTable(
  'project_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    name: citext('name').notNull(),
    phases: jsonb('phases').notNull(),
    createdByUserId: uuid('created_by_user_id'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('project_templates_name_unique').on(t.organisationId, t.name),
    check('project_templates_name', sql`length(btrim(${t.name}::text)) BETWEEN 1 AND 100`),
    check('project_templates_phases', sql`jsonb_typeof(${t.phases}) = 'array'`),
    foreignKey({
      name: 'project_templates_created_by_fk',
      columns: [t.organisationId, t.createdByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

/**
 * A step inside a phase, ticked off when done. Its owner is optional: an agent (tracked like
 * normal work: Tasks page, calendar, reminders) or an outside person or company, typed as a
 * name (a label only). A subtask can have a due date and time, and its agent owner can book a
 * time slot with a reminder.
 */
export const projectSubtasks = pgTable(
  'project_subtasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    phaseId: uuid('phase_id').notNull(),
    title: text('title').notNull(),
    position: integer('position').notNull().default(0),
    ownerUserId: uuid('owner_user_id'),
    /** An outside person or company; a label only. */
    ownerExternal: text('owner_external'),
    dueDate: date('due_date'),
    /** Time of day (organisation time zone); needs a due date. */
    dueTime: time('due_time'),
    /** The owner's booked time on their calendar. Both or neither; needs an agent owner. */
    scheduledStart: timestamp('scheduled_start', { withTimezone: true }),
    scheduledEnd: timestamp('scheduled_end', { withTimezone: true }),
    /** Minutes before the booked start to remind the owner; empty for no reminder. */
    remindMinutes: integer('remind_minutes'),
    /** The booked start that was last reminded, so each reminder goes out once. */
    remindedFor: timestamp('reminded_for', { withTimezone: true }),
    /** When work on it was started (board column "In progress"); empty means not started. */
    startedAt: timestamp('started_at', { withTimezone: true }),
    /** When it was put on hold (board column "On hold"); empty means not on hold. */
    onHoldAt: timestamp('on_hold_at', { withTimezone: true }),
    doneAt: timestamp('done_at', { withTimezone: true }),
    doneByUserId: uuid('done_by_user_id'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('project_subtasks_title', sql`length(btrim(${t.title})) BETWEEN 1 AND 300`),
    check(
      'project_subtasks_one_owner',
      sql`${t.ownerUserId} IS NULL OR ${t.ownerExternal} IS NULL`,
    ),
    check(
      'project_subtasks_external_name',
      sql`${t.ownerExternal} IS NULL OR length(btrim(${t.ownerExternal})) BETWEEN 1 AND 100`,
    ),
    check('project_subtasks_due_time', sql`${t.dueTime} IS NULL OR ${t.dueDate} IS NOT NULL`),
    check(
      'project_subtasks_schedule_valid',
      sql`(${t.scheduledStart} IS NULL) = (${t.scheduledEnd} IS NULL)
          AND (${t.scheduledEnd} IS NULL OR ${t.scheduledEnd} > ${t.scheduledStart})
          AND (${t.scheduledStart} IS NULL OR ${t.ownerUserId} IS NOT NULL)
          AND (${t.remindMinutes} IS NULL OR (${t.scheduledStart} IS NOT NULL
               AND ${t.remindMinutes} BETWEEN 0 AND 10080))`,
    ),
    foreignKey({
      name: 'project_subtasks_phase_fk',
      columns: [t.organisationId, t.phaseId],
      foreignColumns: [projectPhases.organisationId, projectPhases.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'project_subtasks_ticket_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'project_subtasks_owner_fk',
      columns: [t.organisationId, t.ownerUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
    foreignKey({
      name: 'project_subtasks_done_by_fk',
      columns: [t.organisationId, t.doneByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
    index('project_subtasks_phase_idx').on(t.organisationId, t.phaseId, t.position),
    index('project_subtasks_ticket_idx').on(t.organisationId, t.workItemId),
    index('project_subtasks_owner_idx').on(t.organisationId, t.ownerUserId),
  ],
);

/**
 * SLA targets. One row per priority for the organisation's
 * default (no company), and optionally one per priority for a customer company, which
 * overrides the default for that priority only. Targets are minutes of clock time, counted
 * in business hours or round the clock ('always', for break-fix customers).
 */
export const slaTargets = pgTable(
  'sla_targets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    companyId: uuid('company_id'),
    priority: workItemPriority('priority').notNull(),
    responseMinutes: integer('response_minutes').notNull(),
    resolutionMinutes: integer('resolution_minutes').notNull(),
    /** 'hours' counts only the company's opening hours; 'always' counts every minute. */
    clock: text('clock').notNull().default('hours'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('sla_targets_unique').on(t.organisationId, t.companyId, t.priority).nullsNotDistinct(),
    check('sla_targets_clock', sql`${t.clock} IN ('hours', 'always')`),
    check(
      'sla_targets_minutes',
      sql`${t.responseMinutes} > 0 AND ${t.resolutionMinutes} >= ${t.responseMinutes}
          AND ${t.resolutionMinutes} <= 525600`,
    ),
    foreignKey({
      name: 'sla_targets_company_fk',
      columns: [t.organisationId, t.companyId],
      foreignColumns: [companies.organisationId, companies.id],
    }).onDelete('cascade'),
  ],
);

/**
 * Opening hours the 'hours' clock counts: the organisation's default (no company) and
 * optionally one for a customer company. `week` is seven entries, Sunday first, each null
 * (closed) or [startMinute, endMinute] from local midnight in the organisation's time zone.
 */
export const slaCalendars = pgTable(
  'sla_calendars',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    companyId: uuid('company_id'),
    week: jsonb('week').notNull(),
    /** South African public holidays count as closed days. */
    skipHolidays: boolean('skip_holidays').notNull().default(true),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('sla_calendars_unique').on(t.organisationId, t.companyId).nullsNotDistinct(),
    foreignKey({
      name: 'sla_calendars_company_fk',
      columns: [t.organisationId, t.companyId],
      foreignColumns: [companies.organisationId, companies.id],
    }).onDelete('cascade'),
  ],
);

/** The organisation's SLA warning settings: when to warn and whom (one row per organisation). */
export const slaSettings = pgTable('sla_settings', {
  organisationId: uuid('organisation_id')
    .primaryKey()
    .references(() => organisations.id),
  amberPercent: integer('amber_percent').notNull().default(80),
  redPercent: integer('red_percent').notNull().default(90),
  /** Who is told at each stage: assignee, team_lead, manager, executive, coordinator. */
  amberNotify: text('amber_notify').array().notNull(),
  redNotify: text('red_notify').array().notNull(),
  breachNotify: text('breach_notify').array().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A service ticket's SLA clock state. The due and warning times are worked out by the SLA
 * module (`api/src/sla`) whenever something affects the clock; the worker only compares them
 * with the time. They are empty while the clock is paused or finished.
 */
export const ticketSla = pgTable(
  'ticket_sla',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    responseMinutes: integer('response_minutes').notNull(),
    resolutionMinutes: integer('resolution_minutes').notNull(),
    always: boolean('always').notNull().default(false),
    /** When an agent first replied to the customer (or the ticket closed without a reply). */
    firstResponseAt: timestamp('first_response_at', { withTimezone: true }),
    responseAmberAt: timestamp('response_amber_at', { withTimezone: true }),
    responseRedAt: timestamp('response_red_at', { withTimezone: true }),
    responseDueAt: timestamp('response_due_at', { withTimezone: true }),
    resolutionAmberAt: timestamp('resolution_amber_at', { withTimezone: true }),
    resolutionRedAt: timestamp('resolution_red_at', { withTimezone: true }),
    resolutionDueAt: timestamp('resolution_due_at', { withTimezone: true }),
    /** Warnings already sent: 0 none, 1 amber, 2 red, 3 breached. */
    responseStage: integer('response_stage').notNull().default(0),
    resolutionStage: integer('resolution_stage').notNull().default(0),
    /** The finished clock's verdict; empty while it is still running or paused. */
    responseBreached: boolean('response_breached'),
    resolutionBreached: boolean('resolution_breached'),
    /** Business minutes used so far (as at `usedAt`), for the live display. */
    responseUsedMs: bigint('response_used_ms', { mode: 'number' }).notNull().default(0),
    resolutionUsedMs: bigint('resolution_used_ms', { mode: 'number' }).notNull().default(0),
    /** Set when a policy changed, so the next sweep works the clock out again. */
    stale: boolean('stale').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'ticket_sla_pk', columns: [t.organisationId, t.workItemId] }),
    foreignKey({
      name: 'ticket_sla_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    // The worker looks for warnings that have come due among clocks not yet breached.
    index('ticket_sla_response_warn_idx')
      .on(t.responseAmberAt)
      .where(sql`${t.responseStage} < 3`),
    index('ticket_sla_resolution_warn_idx')
      .on(t.resolutionAmberAt)
      .where(sql`${t.resolutionStage} < 3`),
    index('ticket_sla_stale_idx').on(t.organisationId, t.stale),
  ],
);

/** The stretches in which a ticket's SLA clock ran (status New or In progress). */
export const ticketSlaRuns = pgTable(
  'ticket_sla_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    check('ticket_sla_runs_order', sql`${t.endedAt} IS NULL OR ${t.endedAt} >= ${t.startedAt}`),
    foreignKey({
      name: 'ticket_sla_runs_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    index('ticket_sla_runs_item_idx').on(t.organisationId, t.workItemId, t.startedAt),
    uniqueIndex('ticket_sla_runs_one_open')
      .on(t.workItemId)
      .where(sql`${t.endedAt} IS NULL`),
  ],
);

/**
 * The support mailbox and how email is handled. One row per organisation, filled in by an
 * admin in the first-run set-up and Admin, Mail. No address is built into the software; until
 * `enabled` is set and a mailbox address is given, nothing is read or sent.
 */
export const mailSettings = pgTable(
  'mail_settings',
  {
    organisationId: uuid('organisation_id')
      .primaryKey()
      .references(() => organisations.id),
    enabled: boolean('enabled').notNull().default(false),
    /** The shared mailbox that is read and replied from. */
    mailboxAddress: citext('mailbox_address'),
    /** The type given to tickets made from email; when empty, the "Service request" type. */
    defaultTypeId: uuid('default_type_id'),
    /** Appended to every reply sent from the mailbox, below the agent's own name. */
    signature: text('signature'),
    /** The font public replies (and the signature) are sent in; empty means the mail app's own. */
    replyFontId: uuid('reply_font_id'),
    autoReplyEnabled: boolean('auto_reply_enabled').notNull().default(false),
    autoReplySubject: text('auto_reply_subject'),
    autoReplyBody: text('auto_reply_body'),
    /** The closing note put in the reply box when an agent resolves a ticket (plain text). */
    resolvedNoteBody: text('resolved_note_body'),
    /** A review or feedback link the closing notes can use as {{feedback_link}}. */
    feedbackUrl: text('feedback_url'),
    /** Sent automatically when a ticket is closed as Closed - No Response. */
    noResponseEnabled: boolean('no_response_enabled').notNull().default(false),
    noResponseSubject: text('no_response_subject'),
    noResponseBody: text('no_response_body'),
    /**
     * Only email received from this moment is turned into tickets (set when email is switched
     * on or the address changes, then moved forward as mail is read), so old mail in the inbox
     * never floods in and mail a person has opened is still picked up.
     */
    readFrom: timestamp('read_from', { withTimezone: true }),
    /** When the mailbox was last read successfully. */
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    /** Set while the mailbox keeps failing; cleared by the first success. */
    failingSince: timestamp('failing_since', { withTimezone: true }),
    lastError: text('last_error'),
    /** When the admins were last told that mail is failing (at most once a day). */
    alertedAt: timestamp('alerted_at', { withTimezone: true }),
    /** Which mailbox type is used: 'microsoft' (Graph) or 'google' (Gmail). One at a time. */
    provider: text('provider').notNull().default('microsoft'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('mail_settings_provider_check', sql`${t.provider} IN ('microsoft', 'google')`)],
);

/**
 * Every email that has been read or sent, by its Internet Message-ID, so a reply can be
 * matched to its ticket by the In-Reply-To and References headers, and the same email is
 * never imported twice. Emails that were set aside (auto-replies, blocked senders) are kept
 * with no ticket.
 */
export const mailMessages = pgTable(
  'mail_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    /** The Message-ID header, without the angle brackets. */
    internetMessageId: text('internet_message_id').notNull(),
    /** The mailbox's own ID for it (Microsoft Graph's message ID), used to reply in thread. */
    providerId: text('provider_id'),
    direction: text('direction').notNull(),
    /** message (a ticket message), auto_reply (the automatic answer) or ignored. */
    kind: text('kind').notNull(),
    /** Why it was ignored: auto_reply, bounce, blocked, own_mailbox. */
    ignoredReason: text('ignored_reason'),
    workItemId: uuid('work_item_id'),
    messageId: uuid('message_id'),
    fromAddress: citext('from_address'),
    createdAt: createdAt(),
  },
  (t) => [
    index('mail_messages_provider_idx')
      .on(t.organisationId, t.providerId)
      .where(sql`direction = 'in'`),
    unique('mail_messages_unique').on(t.organisationId, t.internetMessageId),
    check('mail_messages_direction', sql`${t.direction} IN ('in', 'out')`),
    check('mail_messages_kind', sql`${t.kind} IN ('message', 'auto_reply', 'closing', 'ignored')`),
    foreignKey({
      name: 'mail_messages_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'mail_messages_message_fk',
      columns: [t.organisationId, t.messageId],
      foreignColumns: [messages.organisationId, messages.id],
    }).onDelete('set null'),
    index('mail_messages_work_item_idx').on(t.organisationId, t.workItemId, t.createdAt),
  ],
);

/**
 * Email waiting to go out: agent replies and automatic answers. Saved in the same transaction
 * as the reply itself, then sent by the mail sweep, which retries with a growing wait when
 * Microsoft throttles or the mailbox is down.
 */
export const mailOutbox = pgTable(
  'mail_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    /** The reply being sent; empty for an automatic answer. */
    messageId: uuid('message_id'),
    kind: text('kind').notNull(),
    toAddresses: text('to_addresses').array().notNull(),
    ccAddresses: text('cc_addresses')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    subject: text('subject').notNull(),
    /** The text of the email, signature included. */
    body: text('body').notNull(),
    /** The HTML version of a public reply (font and signature); empty for plain-text mail. */
    bodyHtml: text('body_html'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    /** Given up after too many tries. */
    failedAt: timestamp('failed_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    check('mail_outbox_kind', sql`${t.kind} IN ('reply', 'auto_reply', 'closing')`),
    foreignKey({
      name: 'mail_outbox_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'mail_outbox_message_fk',
      columns: [t.organisationId, t.messageId],
      foreignColumns: [messages.organisationId, messages.id],
    }).onDelete('cascade'),
    index('mail_outbox_due_idx').on(t.organisationId, t.nextAttemptAt),
  ],
);

/**
 * How often each email not yet imported has been tried. Counted before the try, so an email
 * that crashes or hangs the server is set aside after a few restarts.
 */
export const mailImportAttempts = pgTable(
  'mail_import_attempts',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    internetMessageId: text('internet_message_id').notNull(),
    attempts: integer('attempts').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'mail_import_attempts_pk',
      columns: [t.organisationId, t.internetMessageId],
    }),
  ],
);

/**
 * Wrong passwords and codes for one person from one address, so guessing from there locks that
 * address out without locking the person out everywhere.
 */
export const signInFailures = pgTable(
  'sign_in_failures',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id').notNull(),
    address: text('address').notNull(),
    failures: integer('failures').notNull(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'sign_in_failures_pk',
      columns: [t.organisationId, t.userId, t.address],
    }),
    foreignKey({
      name: 'sign_in_failures_user_fk',
      columns: [t.organisationId, t.userId],
      foreignColumns: [users.organisationId, users.id],
    }).onDelete('cascade'),
  ],
);

/** Senders that create no tickets: one address, or a whole domain (written @example.com). */
export const mailBlocks = pgTable(
  'mail_blocks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    pattern: citext('pattern').notNull(),
    reason: text('reason'),
    createdByUserId: uuid('created_by_user_id'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('mail_blocks_unique').on(t.organisationId, t.pattern),
    foreignKey({
      name: 'mail_blocks_user_fk',
      columns: [t.organisationId, t.createdByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

/**
 * Fonts an admin uploaded for public replies. We supply none: the licensee confirms they hold
 * a licence that allows web use, and the confirmation is recorded with who and when.
 */
export const mailFonts = pgTable(
  'mail_fonts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    /** The font's family name, as used in the style sheet and the email. */
    name: text('name').notNull(),
    /** What to fall back to in mail apps that do not have the font. */
    style: text('style').notNull().default('sans'),
    format: text('format').notNull(),
    fileKey: text('file_key').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    /** Licence type, text or web address, supplied by the licensee. */
    licenceNote: text('licence_note'),
    uploadedByUserId: uuid('uploaded_by_user_id'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('mail_fonts_name_unique').on(t.organisationId, sql`lower(${t.name})`),
    check('mail_fonts_style_check', sql`${t.style} IN ('sans', 'serif', 'mono')`),
    check('mail_fonts_format_check', sql`${t.format} IN ('woff2', 'woff', 'ttf', 'otf')`),
    foreignKey({
      name: 'mail_fonts_user_fk',
      columns: [t.organisationId, t.uploadedByUserId],
      foreignColumns: [users.organisationId, users.id],
    }),
  ],
);

/** People copied in on a ticket's emails. They get every public reply too. */
export const ticketCc = pgTable(
  'ticket_cc',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    workItemId: uuid('work_item_id').notNull(),
    email: citext('email').notNull(),
    displayName: text('display_name'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workItemId, t.email] }),
    foreignKey({
      name: 'ticket_cc_work_item_fk',
      columns: [t.organisationId, t.workItemId],
      foreignColumns: [workItems.organisationId, workItems.id],
    }).onDelete('cascade'),
  ],
);

/**
 * A customer's support agreement: Managed (unlimited support, not
 * billable by default), Block hours (prepaid blocks counted down by billed hours) or Ad hoc
 * (always billable). No row means ad hoc with no rate. The hourly rate is in cents and is the
 * same for remote and on-site work.
 */
export const companyAgreements = pgTable(
  'company_agreements',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    companyId: uuid('company_id').notNull(),
    type: text('type').notNull(),
    hourlyRateCents: integer('hourly_rate_cents'),
    /**
     * How many months a block of hours stays valid, counting the month it was bought in
     * (1 = until the end of that month). Unused hours roll over until then; null = never
     * expire. Set per customer.
     */
    blockValidityMonths: integer('block_validity_months').default(1),
    /**
     * An automatic monthly allowance (billed minutes) that adds a block on the first of every
     * month from `monthlyFrom`, valid for the same months as any other block. Null = off.
     */
    monthlyMinutes: integer('monthly_minutes'),
    monthlyFrom: date('monthly_from'),
    /**
     * Finance details for the Agreements table: one agreement per
     * customer. Money is whole cents in the organisation's currency; no accounting is done.
     */
    name: text('name'),
    amountCents: bigint('amount_cents', { mode: 'number' }),
    /** monthly, quarterly, yearly or once_off. */
    billingCycle: text('billing_cycle'),
    dateStart: date('date_start'),
    dateEnd: date('date_end'),
    /** Set by hand; the other statuses follow from the dates. */
    cancelled: boolean('cancelled').notNull().default(false),
    siteId: uuid('site_id'),
    departmentNodeId: uuid('department_node_id'),
    subcontractor: text('subcontractor'),
    territory: text('territory'),
    prorate: boolean('prorate').notNull().default(false),
    companyType: text('company_type'),
    /** Overrides the next invoice date worked out from the start date and billing cycle. */
    nextInvoiceOn: date('next_invoice_on'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.companyId] }),
    foreignKey({
      name: 'company_agreements_site_fk',
      columns: [t.organisationId, t.siteId],
      foreignColumns: [companySites.organisationId, companySites.id],
    }),
    foreignKey({
      name: 'company_agreements_department_fk',
      columns: [t.organisationId, t.departmentNodeId],
      foreignColumns: [treeNodes.organisationId, treeNodes.id],
    }),
    check(
      'company_agreements_cycle',
      sql`${t.billingCycle} IS NULL OR ${t.billingCycle} IN ('monthly', 'quarterly', 'yearly', 'once_off')`,
    ),
    check(
      'company_agreements_dates',
      sql`${t.dateEnd} IS NULL OR ${t.dateStart} IS NULL OR ${t.dateEnd} >= ${t.dateStart}`,
    ),
    check(
      'company_agreements_amount',
      sql`${t.amountCents} IS NULL OR ${t.amountCents} BETWEEN 0 AND 100000000000`,
    ),
    foreignKey({
      name: 'company_agreements_company_fk',
      columns: [t.organisationId, t.companyId],
      foreignColumns: [companies.organisationId, companies.id],
    }),
    check(
      'company_agreements_validity',
      sql`${t.blockValidityMonths} IS NULL OR ${t.blockValidityMonths} BETWEEN 1 AND 60`,
    ),
    check(
      'company_agreements_monthly',
      sql`(${t.monthlyMinutes} IS NULL AND ${t.monthlyFrom} IS NULL) OR (${t.monthlyMinutes} BETWEEN 1 AND 600000 AND ${t.monthlyFrom} IS NOT NULL)`,
    ),
    check('company_agreements_type', sql`${t.type} IN ('managed', 'block_hours', 'ad_hoc')`),
    check(
      'company_agreements_rate',
      sql`${t.hourlyRateCents} IS NULL OR ${t.hourlyRateCents} BETWEEN 0 AND 100000000`,
    ),
  ],
);

/** Blocks of hours a block-hours customer has bought; the time used is worked out in reports. */
export const companyBlocks = pgTable(
  'company_blocks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    companyId: uuid('company_id').notNull(),
    /** Purchased billed minutes (hours x 60). */
    minutes: integer('minutes').notNull(),
    purchasedOn: date('purchased_on').notNull(),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'company_blocks_company_fk',
      columns: [t.organisationId, t.companyId],
      foreignColumns: [companies.organisationId, companies.id],
    }),
    index('company_blocks_company_idx').on(t.companyId),
    check('company_blocks_minutes', sql`${t.minutes} BETWEEN 1 AND 600000`),
  ],
);

/**
 * The Microsoft 365 app (Entra) details, entered in the first-run setup wizard instead of the
 * server's settings file. The secret is encrypted with MFA_ENCRYPTION_KEY and never sent to
 * the web. When there is no row, the MS_* values in .env (if any) are used.
 */
export const microsoftSettings = pgTable('microsoft_settings', {
  organisationId: uuid('organisation_id')
    .primaryKey()
    .references(() => organisations.id),
  tenantId: text('tenant_id').notNull(),
  clientId: text('client_id').notNull(),
  clientSecretEnc: text('client_secret_enc').notNull(),
  /** "Sign in with Microsoft" is offered only when this is on (password sign-in always works). */
  signInEnabled: boolean('sign_in_enabled').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The Google Workspace mail connection. Signing in as the support mailbox itself (OAuth, not
 * domain-wide delegation, which cannot be limited to one mailbox) gives a refresh token that
 * reaches only that mailbox. The client secret and the token are encrypted with
 * MFA_ENCRYPTION_KEY and never sent to the web. `pending_*` hold a connect attempt in progress.
 */
export const googleSettings = pgTable('google_settings', {
  organisationId: uuid('organisation_id')
    .primaryKey()
    .references(() => organisations.id),
  clientId: text('client_id').notNull(),
  clientSecretEnc: text('client_secret_enc').notNull(),
  refreshTokenEnc: text('refresh_token_enc'),
  /** The mailbox the admin signed in as. */
  connectedAddress: text('connected_address'),
  connectedAt: timestamp('connected_at', { withTimezone: true }),
  pendingState: text('pending_state'),
  pendingVerifierEnc: text('pending_verifier_enc'),
  pendingAt: timestamp('pending_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The site address and certificate choice from the first-run setup wizard. `tlsMode` is
 * 'internal' (Caddy's own certificates), 'acme' (Let's Encrypt over HTTP), 'dns' (Let's
 * Encrypt through a DNS challenge, so the server need not be reachable from the internet) or
 * 'custom' (a certificate the admin uploaded). Secrets are encrypted; nothing here is ever
 * sent back to the web except as "is set".
 */
export const siteSettings = pgTable('site_settings', {
  organisationId: uuid('organisation_id')
    .primaryKey()
    .references(() => organisations.id),
  deskHost: text('desk_host').notNull(),
  portalHost: text('portal_host').notNull(),
  kbHost: text('kb_host').notNull(),
  tlsMode: text('tls_mode').notNull().default('internal'),
  dnsProvider: text('dns_provider'),
  dnsTokenEnc: text('dns_token_enc'),
  certPem: text('cert_pem'),
  certKeyEnc: text('cert_key_enc'),
  /** The addresses the proxy last accepted; only these are used by the app (see RuntimeSettings). */
  appliedDeskHost: text('applied_desk_host'),
  appliedPortalHost: text('applied_portal_host'),
  appliedKbHost: text('applied_kb_host'),
  /** When the proxy last accepted this configuration, and the last error if it did not. */
  appliedAt: timestamp('applied_at', { withTimezone: true }),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The install's look: one accent colour, `#rrggbb`, that every
 * "teal" in the web app follows. No row means the default teal. Read by the sign-in screen too.
 */
export const themeSettings = pgTable(
  'theme_settings',
  {
    organisationId: uuid('organisation_id')
      .primaryKey()
      .references(() => organisations.id),
    accent: text('accent'),
    lightPage: text('light_page'),
    lightCard: text('light_card'),
    darkPage: text('dark_page'),
    darkCard: text('dark_card'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('theme_settings_accent_check', sql`${t.accent} ~ '^#[0-9a-fA-F]{6}$'`),
    check('theme_settings_light_page_check', sql`${t.lightPage} ~ '^#[0-9a-fA-F]{6}$'`),
    check('theme_settings_light_card_check', sql`${t.lightCard} ~ '^#[0-9a-fA-F]{6}$'`),
    check('theme_settings_dark_page_check', sql`${t.darkPage} ~ '^#[0-9a-fA-F]{6}$'`),
    check('theme_settings_dark_card_check', sql`${t.darkCard} ~ '^#[0-9a-fA-F]{6}$'`),
  ],
);

/** Which steps of the first-run setup wizard are done or skipped, and whether it was dismissed. */
export const setupWizard = pgTable('setup_wizard', {
  organisationId: uuid('organisation_id')
    .primaryKey()
    .references(() => organisations.id),
  steps: jsonb('steps').notNull().default({}),
  dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** The latest release found by the update check (one row per organisation). */
export const updateChecks = pgTable('update_checks', {
  organisationId: uuid('organisation_id')
    .primaryKey()
    .references(() => organisations.id),
  latestVersion: text('latest_version'),
  /** The parsed changelog (array of entries), as JSON. */
  changelog: jsonb('changelog').notNull().default([]),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  checkError: text('check_error'),
  /** The version the super admins were last told about, so each is announced once. */
  notifiedVersion: text('notified_version'),
});

/** Every attempt to update; the host's update service reports into it through the API. */
export const updateRuns = pgTable(
  'update_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    fromVersion: text('from_version').notNull(),
    toVersion: text('to_version').notNull(),
    state: text('state').notNull().default('requested'),
    step: text('step').notNull().default(''),
    message: text('message').notNull().default(''),
    manual: boolean('manual').notNull().default(false),
    requestedBy: uuid('requested_by').references(() => users.id),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('update_runs_one_active')
      .on(t.organisationId)
      .where(sql`${t.state} IN ('requested', 'running')`),
  ],
);

/**
 * Changes to the values of `time_settings` that move money (rounding, multipliers, price per
 * km), dated: a report uses the value in force on the day the work
 * was done. A field with no rows here has the value in `time_settings` for all work.
 */
export const timeRateChanges = pgTable(
  'time_rate_changes',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    field: text('field').notNull(),
    effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
    value: integer('value').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'time_rate_changes_pk',
      columns: [t.organisationId, t.field, t.effectiveFrom],
    }),
    check(
      'time_rate_changes_field',
      sql`${t.field} IN ('rounding_minutes', 'business_pay', 'business_bill', 'after_hours_pay',
        'after_hours_bill', 'sunday_holiday_pay', 'sunday_holiday_bill', 'price_per_km_cents')`,
    ),
    check('time_rate_changes_value', sql`${t.value} BETWEEN 0 AND 1000000`),
  ],
);

/**
 * A customer's hourly rate by the day it applies from. No rows means the rate on the
 * agreement applies to all work; a null rate means no price from that day.
 */
export const companyRates = pgTable(
  'company_rates',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    companyId: uuid('company_id').notNull(),
    effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
    hourlyRateCents: integer('hourly_rate_cents'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'company_rates_pk',
      columns: [t.organisationId, t.companyId, t.effectiveFrom],
    }),
    foreignKey({
      name: 'company_rates_company_fk',
      columns: [t.organisationId, t.companyId],
      foreignColumns: [companies.organisationId, companies.id],
    }).onDelete('cascade'),
    check(
      'company_rates_rate',
      sql`${t.hourlyRateCents} IS NULL OR ${t.hourlyRateCents} BETWEEN 0 AND 100000000`,
    ),
  ],
);

/**
 * Block coverage frozen when a month closes: the billed minutes of
 * a block-hours customer's blocks that an entry used, kept so later edits to blocks, the
 * allowance, the validity or old entries cannot change what past months were charged.
 */
export const blockCoverFrozen = pgTable(
  'block_cover_frozen',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    entryId: uuid('entry_id').notNull(),
    companyId: uuid('company_id').notNull(),
    month: date('month', { mode: 'string' }).notNull(),
    /** Weighted billed minutes the blocks paid, and the entry's weighted billed minutes then. */
    coveredMinutes: doublePrecision('covered_minutes').notNull(),
    billedWeighted: doublePrecision('billed_weighted').notNull(),
    frozenAt: timestamp('frozen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'block_cover_frozen_pk', columns: [t.organisationId, t.entryId] }),
    index('block_cover_frozen_company_idx').on(t.organisationId, t.companyId),
    check('block_cover_frozen_minutes', sql`${t.coveredMinutes} >= 0 AND ${t.billedWeighted} >= 0`),
  ],
);

/**
 * Scheduled backups (Settings, Admin, Backups). One row per
 * organisation. The passphrase every backup is encrypted with and the SMB password are
 * themselves encrypted with MFA_ENCRYPTION_KEY and never sent to the web.
 */
export const backupSettings = pgTable(
  'backup_settings',
  {
    organisationId: uuid('organisation_id')
      .primaryKey()
      .references(() => organisations.id),
    passphraseEnc: text('passphrase_enc'),
    enabled: boolean('enabled').notNull().default(true),
    runAt: time('run_at').notNull().default('01:00'),
    keepDaily: integer('keep_daily').notNull().default(7),
    keepWeekly: integer('keep_weekly').notNull().default(4),
    /** Where the second copy goes: nowhere, a mounted folder, or a Windows/NAS (SMB) share. */
    targetType: text('target_type').notNull().default('none'),
    targetPath: text('target_path'),
    smbHost: text('smb_host'),
    smbShare: text('smb_share'),
    smbFolder: text('smb_folder'),
    smbUser: text('smb_user'),
    smbPasswordEnc: text('smb_password_enc'),
    /** The local date the last scheduled backup was started on, so it runs once a day. */
    lastScheduledOn: date('last_scheduled_on'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('backup_settings_target', sql`${t.targetType} IN ('none', 'path', 'smb')`)],
);

/**
 * One backup, restore or connection test. The web asks by adding a 'requested' row; the backup
 * service (api/src/backup/runner.ts) does the work and records how it went.
 */
export const backupRuns = pgTable(
  'backup_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    kind: text('kind').notNull(),
    trigger: text('trigger').notNull().default('manual'),
    state: text('state').notNull().default('requested'),
    step: text('step').notNull().default(''),
    message: text('message').notNull().default(''),
    fileName: text('file_name'),
    /** For a restore or a download: which copy to read ('local' or 'remote'). */
    location: text('location'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    copyState: text('copy_state').notNull().default('none'),
    copyMessage: text('copy_message').notNull().default(''),
    /** The passphrase typed for a restore, encrypted; cleared when the run ends. */
    passphraseEnc: text('passphrase_enc'),
    requestedBy: uuid('requested_by'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** When the super admins were told that it failed. */
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    /** For a restore: leave email switched off afterwards. */
    mailOff: boolean('mail_off').notNull().default(false),
  },
  (t) => [
    index('backup_runs_recent_idx').on(t.organisationId, t.requestedAt),
    check('backup_runs_kind', sql`${t.kind} IN ('backup', 'restore', 'test', 'download')`),
    check('backup_runs_state', sql`${t.state} IN ('requested', 'running', 'succeeded', 'failed')`),
  ],
);

/** The backup files that exist, as the backup service last saw them. */
export const backupFiles = pgTable(
  'backup_files',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    location: text('location').notNull(),
    name: text('name').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.organisationId, t.location, t.name] })],
);
