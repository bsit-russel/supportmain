/** Response from the API health endpoint. */
export interface HealthResponse {
  status: 'ok';
}

/** The signed-in person, as returned by the sign-in and "who am I" endpoints. */
export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface LoginResponse {
  user: AuthUser;
  /** A password alone never completes sign-in: this says which MFA step comes next. */
  mfa: MfaState;
}

/** Which ways of signing in the login screen should offer. */
export interface SignInOptions {
  /** Sign in with Microsoft (shown first when available). */
  microsoft: boolean;
}

/**
 * Where a signed-in person stands with multi-factor authentication:
 * 'verified' = done; 'code' = must enter an authenticator code; 'setup' = must set up an
 * authenticator app first. Until 'verified', only the MFA endpoints work.
 */
export type MfaState = 'verified' | 'code' | 'setup';

export interface MeResponse {
  /** Who the app acts as (the person being viewed as, while viewing as someone). */
  user: AuthUser;
  mfa: MfaState;
  /** Minutes without activity before this person is signed out. */
  idleMinutes: number;
  /** Present while a super admin views the app as someone else, read-only. */
  viewingAs?: { realUser: AuthUser };
}

/** The roles an inactivity timeout can be set for; 'member' is everyone in a team. */
export type IdleRole =
  'global_admin' | 'c_level' | 'executive' | 'lead' | 'team_lead' | 'coordinator' | 'member';

/** Minutes without activity before people are signed out, per role. */
export interface IdleTimeoutSettings {
  /** Used for any role without its own time. */
  defaultMinutes: number;
  /** Null means the role uses the default. */
  roles: Record<IdleRole, number | null>;
}

/** How long a session has before it times out for inactivity. */
export interface IdleStatus {
  secondsLeft: number;
}

export interface MfaSetupStart {
  /** otpauth:// address for the QR code. */
  uri: string;
  /** The same secret, for typing in by hand. */
  secret: string;
}

export interface MfaRecoveryCodes {
  /** Shown once: each code works once if the authenticator app is lost. */
  recoveryCodes: string[];
}

/** Things a person may do. See api/src/access/permissions.ts for what each role allows. */
export type Permission =
  | 'organisation.configure'
  | 'tree.manage'
  | 'people.manage'
  | 'reports.view'
  | 'tickets.assign'
  | 'tickets.work'
  | 'customers.manage'
  | 'responses.manage';

export interface AccessSummary {
  globalAdmin: boolean;
  /** C-level: manages the whole organisation, short of its settings. */
  cLevel?: boolean;
  /** Holds the coordinator role somewhere: the Unassigned pool is their main job. */
  coordinator?: boolean;
  /** May create project tickets and change a ticket's kind. */
  projects?: boolean;
  /** May mark an email ticket as spam and block its sender (Admin, Settings, Visibility). */
  markSpam?: boolean;
  /** May see, and may change, the Agreements table in Billing (Admin, Settings, Visibility). */
  financeView?: boolean;
  financeEdit?: boolean;
  /** May add and change customers and their sites, and see rates (Admin, Settings, Visibility). */
  manageCustomers?: boolean;
  /** Teams whose tickets the person may also open and change, through team-to-team access. */
  teamAccess?: { open: string[]; edit: string[] };
  /**
   * The kinds of ticket the person may open and change, from Admin, Settings, Visibility.
   * Missing means both (the server checks every action again; this only hides buttons).
   */
  kinds?: { open: TicketKind[]; edit: TicketKind[] };
  /** Node ID to the permissions held there. */
  nodes: Record<string, Permission[]>;
}

export type NodeKind = 'division' | 'department' | 'team';

/**
 * The fixed shape of the structure: C-level at the root, then
 * divisions, then departments, then teams. What may sit directly under a parent of this kind
 * (null is the top, below C-level).
 */
export function childKinds(parent: NodeKind | null): NodeKind[] {
  if (parent === null) return ['division'];
  if (parent === 'division') return ['department'];
  if (parent === 'department') return ['team'];
  return [];
}
export type NodeRole = 'executive' | 'lead' | 'team_lead' | 'coordinator';

/** A division, department or team in the management tree. */
export interface TreeNodeView {
  id: string;
  parentId: string | null;
  kind: NodeKind;
  name: string;
}

export type UserStatus = 'invited' | 'active' | 'disabled' | 'locked' | 'deleted';

/** A person, as the admin screens show them. */
export interface PersonView {
  id: string;
  email: string;
  displayName: string;
  status: UserStatus;
  globalAdmin: boolean;
  /** Whether the person is in the C-level group, above every division. */
  cLevel: boolean;
  /** Nodes the person is a member of. */
  memberOf: string[];
  /** Executive, manager (lead), team lead and coordinator grants. */
  roles: { role: NodeRole; nodeId: string }[];
  /** Whether the person asking can lock or disable this person. */
  canLock: boolean;
  /** A job title such as CEO, shown next to the name in the organogram; empty means none. */
  jobTitle: string | null;
  /** Whether the person asking can set this person's job title (their own branch and below). */
  canTitle: boolean;
  /** Has a local password and has also signed in with Microsoft (one account doing both jobs). */
  signsInBothWays: boolean;
}

/** Whether this install still needs first-run setup. */
export interface SetupStatus {
  needed: boolean;
}

export interface SetupRequest {
  /** The one-time code printed in the API log. */
  code: string;
  organisationName: string;
  /** IANA time zone, for example Africa/Johannesburg. */
  timeZone: string;
  displayName: string;
  email: string;
  password: string;
}

/** One of the signed-in person's sessions, for "Your sessions". */
export interface SessionView {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  authMethod: 'password' | 'microsoft';
  /** The session this request came from. */
  current: boolean;
}

/** Everything the audit log records (the web app has a label for each). */
export type AuditAction =
  | 'sign_in.succeeded'
  | 'sign_in.failed'
  | 'sign_in.locked'
  | 'sign_in.disabled'
  | 'sign_out'
  | 'session.signed_out'
  | 'sessions.signed_out_others'
  | 'mfa.set_up'
  | 'mfa.verified'
  | 'mfa.recovery_code_used'
  | 'mfa.failed'
  | 'mfa.recovery_codes_replaced'
  | 'mfa.reset'
  | 'password.reset_requested'
  | 'password.changed'
  | 'invitation.accepted'
  | 'user.invited'
  | 'user.invitation_resent'
  | 'user.disabled'
  | 'user.enabled'
  | 'user.job_title_changed'
  | 'user.locked'
  | 'user.unlocked'
  | 'user.deleted'
  | 'user.updated'
  | 'user.password_reset_sent'
  | 'global_admin.granted'
  | 'global_admin.confirm_failed'
  | 'global_admin.revoked'
  | 'backup.settings_changed'
  | 'backup.requested'
  | 'backup.tested'
  | 'backup.restore_requested'
  | 'backup.restored'
  | 'backup.download_requested'
  | 'backup.downloaded'
  | 'update.checked'
  | 'update.requested'
  | 'theme.changed'
  | 'desktop.paired'
  | 'desktop.unpaired'
  | 'presence.settings_changed'
  | 'update.succeeded'
  | 'update.failed'
  | 'role.granted'
  | 'role.revoked'
  | 'membership.added'
  | 'membership.removed'
  | 'node.created'
  | 'node.renamed'
  | 'node.moved'
  | 'node.removed'
  | 'view_as.started'
  | 'view_as.stopped'
  | 'people.viewed'
  | 'tickets.listed'
  | 'ticket_type.created'
  | 'ticket_type.renamed'
  | 'ticket_type.retired'
  | 'ticket_type.restored'
  | 'ticket_type.reordered'
  | 'canned_response.created'
  | 'canned_response.updated'
  | 'canned_response.deleted'
  | 'tickets.bulk_assigned'
  | 'tickets.merged'
  | 'ticket.viewed'
  | 'ticket.created'
  | 'ticket.cancelled'
  | 'ticket.marked_spam'
  | 'ticket.customer_created'
  | 'ticket.customer_linked'
  | 'mail.generic_domains_changed'
  | 'mail.settings_changed'
  | 'setup.microsoft_changed'
  | 'setup.google_changed'
  | 'setup.google_connected'
  | 'setup.google_disconnected'
  | 'setup.mail_provider_changed'
  | 'setup.site_changed'
  | 'setup.site_applied'
  | 'setup.certificate_uploaded'
  | 'setup.step_changed'
  | 'mail.sender_blocked'
  | 'mail.sender_unblocked'
  | 'mail.font_uploaded'
  | 'mail.signature_changed'
  | 'mail.font_removed'
  | 'ticket.report_exported'
  | 'ticket.billing_exported'
  | 'attachment.downloaded'
  | 'attachment.previewed'
  | 'attachment.zipped'
  | 'time_report.viewed'
  | 'time_report.exported'
  | 'timesheet.viewed'
  | 'timesheet.exported'
  | 'time_settings.changed'
  | 'project_template.saved'
  | 'project_template.deleted'
  | 'agreement.changed'
  | 'agreement.block_added'
  | 'agreement.block_removed'
  | 'finance.viewed'
  | 'finance.agreement_changed'
  | 'finance.exported'
  | 'sla_report.viewed'
  | 'sla_report.exported'
  | 'holiday.changed'
  | 'teams.viewed'
  | 'audit.viewed'
  | 'setup.completed'
  | 'idle_timeout.changed'
  | 'visibility.changed'
  | 'sla.settings_changed'
  | 'sla.company_changed'
  | 'visibility.project_work_changed'
  | 'visibility.group_work_changed'
  | 'visibility.team_access_changed'
  | 'tree_settings.changed'
  | 'customers.viewed'
  | 'tasks.viewed'
  | 'company.created'
  | 'company.updated'
  | 'company.archived'
  | 'company.restored'
  | 'site.created'
  | 'site.updated'
  | 'site.archived'
  | 'site.restored'
  | 'company_domain.added'
  | 'company_domain.removed'
  | 'contact.created'
  | 'contact.updated'
  | 'contact.exported'
  | 'contact.erased'
  | 'user.exported';

/** The groups the audit log can be filtered by. */
export type AuditGroup =
  'sign_in' | 'mfa' | 'people' | 'tree' | 'view_as' | 'personal_data' | 'setup';

/** One audit log entry, as the admin view shows it. */
export interface AuditEntry {
  id: string;
  occurredAt: string;
  action: AuditAction;
  actor: { id: string; displayName: string | null } | null;
  realActor: { id: string; displayName: string | null } | null;
  target: { type: string; id: string; name: string | null } | null;
  details: Record<string, unknown>;
  ipAddress: string | null;
}

export interface AuditPage {
  entries: AuditEntry[];
  /** Pass as `before` to get the next, older page; null at the end. */
  next: string | null;
}

/** Ticket and task statuses, in workflow order. */
export type WorkItemStatus =
  | 'new'
  | 'open'
  | 'pending'
  | 'on_hold'
  | 'reopened'
  | 'resolved'
  | 'closed_no_response'
  | 'merged'
  | 'cancelled';

/** Medium is the default when none is given. */
export type WorkItemPriority = 'low' | 'medium' | 'high' | 'urgent';

/** How a ticket arrived. */
export type TicketChannel = 'email' | 'portal' | 'agent';

/**
 * Service tickets are customer work and get their due time from the SLA; project tickets are
 * pre-planned internal work with no SLA and a hand-set due date.
 */
export type TicketKind = 'service' | 'project';

/** A ticket as the desk shows it. */
export interface TicketView {
  id: string;
  /** Has a message this person hasn't seen. Only lists work it out. */
  unread?: boolean;
  /** The readable reference, such as T-1042. */
  reference: string;
  subject: string;
  status: WorkItemStatus;
  priority: WorkItemPriority;
  type: { id: string; name: string } | null;
  channel: TicketChannel;
  kind: TicketKind;
  requester: {
    id: string;
    email: string;
    displayName: string | null;
    company: { id: string; name: string } | null;
    vip: boolean;
  } | null;
  /**
   * The customer company: a project ticket's own company (project tickets need no
   * requester), or a service ticket's requester's company.
   */
  company: { id: string; name: string } | null;
  /** The company contacts who get mail updates on a project ticket; empty for service tickets. */
  contacts: { id: string; email: string; displayName: string | null }[];
  assignee: { id: string; displayName: string } | null;
  team: { id: string; name: string } | null;
  dueAt: string | null;
  /** When the assignee is booked to action it; both or neither. */
  scheduledStart: string | null;
  scheduledEnd: string | null;
  /** The booked slot is a visit on site (it shows as a site visit when the ticket has a site). */
  scheduleOnSite: boolean;
  /** Minutes before the booked start to remind the assignee; null for no reminder. */
  scheduleRemindMinutes: number | null;
  /** The customer site the ticket is about, if any. */
  site: TicketSite | null;
  tags: string[];
  /** People copied in on the ticket's emails; they get every public reply too. */
  cc: { email: string; displayName: string | null }[];
  /** The closed ticket this one follows up (the customer wrote again after it was closed). */
  followUpOf: { id: string; reference: string } | null;
  /** The ticket this one was merged into: it is closed and can't be changed any more. */
  mergedInto: { id: string; reference: string } | null;
  /**
   * An email ticket whose sender is not yet a known customer (no company owns their email
   * domain): shown with a prompt to create the customer profile.
   */
  unknownSender: boolean;
  /** A project ticket's plan progress (ticked subtasks out of all of them); null for service tickets. */
  progress: { done: number; total: number } | null;
  /** Minutes of time logged on the ticket (as logged, not rounded). */
  timeSpentMinutes: number;
  /** Files attached anywhere in the conversation (removed ones not counted); 0 shows no paperclip. */
  attachmentCount: number;
  /** A service ticket's SLA clocks; null for project tickets and tickets not yet worked out. */
  sla: TicketSla | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

/**
 * One SLA clock on a ticket. `running` counts now, `paused` waits for the customer or a hold,
 * `met` and `late` are finished. The warning colour comes from comparing the times with now.
 */
export interface TicketSlaClock {
  state: 'running' | 'paused' | 'met' | 'late';
  targetMinutes: number;
  /** When it is (or was) due; empty while a paused clock has not yet got there. */
  dueAt: string | null;
  amberAt: string | null;
  redAt: string | null;
  /**
   * Business minutes left until it is due (counted in the customer's hours, or round the clock
   * for a 24/7 customer), as at the time the ticket was loaded; negative once past due. Empty
   * for finished clocks and paused clocks that have not reached their due time.
   */
  leftMinutes: number | null;
}

export interface TicketSla {
  response: TicketSlaClock;
  resolution: TicketSlaClock;
  /** True when the clock counts every minute (24/7) instead of opening hours. */
  always: boolean;
}

export type SlaClockKind = 'hours' | 'always';

/** Response and resolution targets for one priority, in minutes. */
export interface SlaTarget {
  priority: WorkItemPriority;
  responseMinutes: number;
  resolutionMinutes: number;
  clock: SlaClockKind;
}

/** Weekly opening hours, Sunday first; each day is [startMinute, endMinute] from midnight or null. */
export type SlaWeek = ([number, number] | null)[];

export interface SlaHours {
  week: SlaWeek;
  /** Public holidays count as closed days. */
  skipHolidays: boolean;
}

/** Who gets an SLA warning. */
export type SlaRecipient = 'assignee' | 'team_lead' | 'manager' | 'executive' | 'coordinator';

/** The organisation's default SLA settings (Admin, Settings, SLA). */
export interface SlaSettingsView {
  timeZone: string;
  targets: SlaTarget[];
  hours: SlaHours;
  amberPercent: number;
  redPercent: number;
  amberNotify: SlaRecipient[];
  redNotify: SlaRecipient[];
  breachNotify: SlaRecipient[];
}

export type UpdateSlaSettingsRequest = Omit<SlaSettingsView, 'timeZone'>;

/** A customer company's SLA: what it overrides, and what applies once overrides are counted. */
export interface CompanySlaView {
  /** Targets this company sets itself; the others use the default. */
  overrides: SlaTarget[];
  /** What applies to each priority, with overrides taken into account. */
  effective: SlaTarget[];
  /** The company's own opening hours, or null to use the default hours. */
  ownHours: SlaHours | null;
  /** The opening hours in use. */
  effectiveHours: SlaHours;
}

export interface UpdateCompanySlaRequest {
  overrides: SlaTarget[];
  ownHours: SlaHours | null;
}

export interface TicketPage {
  tickets: TicketView[];
  /** Pass as `offset` to get the next page; null at the end. */
  next: string | null;
}

export interface CreateTicketRequest {
  subject: string;
  /** Required for service tickets; optional for project tickets, which belong to a company. */
  requesterEmail?: string;
  requesterName?: string;
  /** Project tickets only, and required for them: the customer company. */
  companyId?: string;
  /** Project tickets only: contacts at the company who get mail updates (at most 50). */
  contactIds?: string[];
  priority?: WorkItemPriority;
  /** Required. The Project type makes it a project ticket (admins, managers, coordinators). */
  typeId: string;
  /** Project tickets only: start the plan from this saved template. */
  templateId?: string;
  /** Required: a team the creator works, or null for the coordinators' Unassigned pool. */
  teamNodeId: string | null;
  assigneeUserId?: string | null;
  dueAt?: string | null;
  tags?: string[];
  /** An active site of the ticket's customer; null for none. Left out, it fills in by itself. */
  siteId?: string | null;
}

/** A customer site as shown on a ticket and in a calendar visit. */
export interface TicketSite {
  id: string;
  name: string;
  address: string;
}

/** An active customer site, for the ticket list's site filter. */
export interface SiteFilterOption {
  id: string;
  name: string;
  companyName: string;
}

/** A site a ticket can be set to: its customer's active sites, the requester's own first. */
export interface TicketSiteOption extends TicketSite {
  /** The requester is one of the site's contacts. */
  forRequester: boolean;
}

export interface UpdateTicketRequest {
  /** The customer site the ticket is about; null clears it. */
  siteId?: string | null;
  subject?: string;
  status?: WorkItemStatus;
  priority?: WorkItemPriority;
  typeId?: string;
  dueAt?: string | null;
  tags?: string[];
  requesterEmail?: string;
  requesterName?: string;
  /** Project tickets only: the customer company (it can be changed, not cleared). */
  companyId?: string;
  /** Project tickets only: replaces the contacts who get mail updates. */
  contactIds?: string[];
}

/** Leave a field out to keep it; null clears it (back to the Unassigned pool for both). */
export interface AssignTicketRequest {
  teamNodeId?: string | null;
  assigneeUserId?: string | null;
  /** When the person should action it; null clears it. Needs a person. */
  schedule?: {
    start: string;
    end: string;
    /** A visit on site. Left out, a moved booking keeps what it had (a new one is not). */
    onSite?: boolean;
    /** Minutes before the start to remind; null for none. Left out, a moved booking keeps its own (a new one gets 15). */
    remindMinutes?: number | null;
  } | null;
}

/** Someone a ticket in a team can be given to. */
export interface AgentOption {
  id: string;
  displayName: string;
}

/** A person who works a team, for assigning a ticket by name (their team fills in). */
export interface AssignablePerson {
  id: string;
  displayName: string;
  /** The team they work (it fills in when they are picked); null for managers and above. */
  teamId: string | null;
  /** For managers and above: their level, shown instead of a team. */
  title?: string;
}

export interface TicketTypeView {
  id: string;
  name: string;
  /** The built-in Project type: its tickets are project tickets. */
  project?: boolean;
}

/** A ticket type as admins see it: retired ones included, with how many tickets use it. */
export interface TicketTypeAdminView extends TicketTypeView {
  retired: boolean;
  /** The built-in Project type: can't be renamed or retired. */
  builtIn?: boolean;
  tickets: number;
}

/** The standard ITIL types an admin can add from a menu. */
export interface TicketTypeAdminList {
  types: TicketTypeAdminView[];
  /** Standard types not on the list yet. */
  suggestions: string[];
}

/** A saved reply text. Shared ones belong to everyone; personal ones to one agent. */
export interface CannedResponseView {
  id: string;
  title: string;
  body: string;
  shared: boolean;
  /** Whether the signed-in person may change or delete it. */
  editable: boolean;
}

/** Merges the other tickets into `keep`: all must be the same customer's service tickets. */
export interface MergeTicketsRequest {
  tickets: string[];
  keep: string;
}

export interface MergeTicketsResult {
  kept: string;
  merged: string[];
}

/** Tickets that were changed by a bulk action, and why the others were skipped. */
export interface BulkAssignResult {
  changed: number;
  skipped: { reference: string; reason: string }[];
}

export interface AttachmentView {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  /** True while the virus scanner has not passed the file; it can't be downloaded yet. */
  scanning?: boolean;
  /** True when the file was deleted because a virus was found in it. */
  removed?: boolean;
  /** How it can be previewed in the desk (picture, PDF, text); null means download-only. */
  preview?: AttachmentPreview | null;
}

/** How a file may be previewed inside the desk; anything else is download-only. */
export type AttachmentPreview = 'image' | 'pdf' | 'text';

/** One file in a ticket's Attachments panel, with the message it arrived in. */
export interface AttachmentListItem {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  receivedAt: string;
  messageId: string;
  /** Who sent the message the file came with (a customer, or an agent). */
  from: { type: 'agent' | 'requester'; displayName: string | null };
  scanning: boolean;
  removed: boolean;
  preview: AttachmentPreview | null;
  /** The first file with identical content, when this one is a repeat. */
  duplicateOf: string | null;
  /** Times this content was sent in all (counted on its first copy). */
  copies: number;
  newerVersion: boolean;
  earlierVersion: boolean;
}

/** One entry in a ticket's conversation: a public reply or an internal note. */
export interface MessageView {
  id: string;
  kind: 'reply' | 'note';
  author:
    | { type: 'agent'; id: string; displayName: string }
    | {
        type: 'requester';
        id: string;
        displayName: string | null;
        email: string;
        /** A contact of a customer: their email's pictures from the web are shown. */
        known?: boolean;
      };
  body: string;
  /** A customer email's cleaned HTML, when it had one; null otherwise (show the body). */
  bodyHtml: string | null;
  /** This reply resolved the ticket. */
  isResolution: boolean;
  createdAt: string;
  attachments: AttachmentView[];
  /** People @mentioned in an internal note; empty for everything else. */
  mentions: { id: string; displayName: string }[];
  /** The reference of the ticket this message was moved from when tickets were merged. */
  mergedFrom: string | null;
}

/** Who follows a ticket, and what the signed-in person may do about it. */
export interface WatcherList {
  watchers: { id: string; displayName: string; assignee: boolean }[];
  /** The signed-in person follows it (they are listed, or it is assigned to them). */
  watching: boolean;
  /** They may stop following it: not while it is assigned to them. */
  canStop: boolean;
  /** They may add or remove other people: only those who can change the ticket. */
  canManage: boolean;
}

/** One entry in a ticket's history: who changed what, and when. */
export interface TicketChange {
  id: string;
  occurredAt: string;
  /** Empty when the system made the change (an email, an automation). */
  actor: { id: string; displayName: string | null } | null;
  change:
    | 'created'
    | 'subject'
    | 'status'
    | 'priority'
    | 'type'
    | 'requester'
    | 'company'
    | 'site'
    | 'contacts'
    | 'cc'
    | 'team'
    | 'assignee'
    | 'due'
    | 'tags'
    | 'time'
    | 'escalated'
    | 'watcher'
    | 'scheduled'
    | 'plan'
    | 'merge';
  /**
   * The old and new values as shown at the time. Names for type, requester, team and
   * assignee ({ id, name }) and a project ticket's company; for cc, how many people were
   * removed and added (numbers, never addresses); for tags and contacts, `from` is
   * the removed ones and `to` the added ones (contacts as { id, name }).
   */
  from: unknown;
  to: unknown;
}

/** Time an agent logged on a ticket. */
export interface TimeEntryView {
  id: string;
  user: { id: string; displayName: string };
  startedAt: string;
  endedAt: string;
  /** Worked out from the start and end, rounded up to whole minutes. */
  durationMinutes: number;
  billable: boolean;
  /** Worked at the customer's site (travel is billed separately); otherwise remote. */
  onSite: boolean;
  /** Kilometres travelled to the site, billed separately at the price per km. */
  travelKm: number | null;
  note: string | null;
  /** The start of the reply or note it was logged with, if any. */
  context: string | null;
  /** The reply or note it was logged with, so the screen can jump to it. */
  messageId: string | null;
}

/** The answer to "could this time be logged?" (nothing is saved). */
export type TimeCheckResult =
  | { ok: true }
  | {
      ok: false;
      reason: string;
      /** Your own entry it overlaps, on this or another ticket. */
      clash?: { reference: string; startedAt: string; endedAt: string };
    };

export interface TimeEntryRequest {
  startedAt: string;
  endedAt: string;
  billable?: boolean;
  onSite?: boolean;
  /** Only kept for on-site work. */
  travelKm?: number | null;
  note?: string | null;
}

/** One line of the time report: totals for a customer or an agent over the period. */
export interface TimeReportRow {
  /** The company or person's ID; null for time on tickets with no company. */
  id: string | null;
  name: string;
  entries: number;
  minutes: number;
  billableMinutes: number;
  onSiteMinutes: number;
  /** Each entry rounded up to the time block (15 minutes by default). */
  roundedMinutes: number;
  /** Rounded minutes of billable entries, so the share of worked time that is billable shows. */
  billableRoundedMinutes: number;
  /** Rounded time times the pay multipliers: hours for payroll. */
  payMinutes: number;
  /** Billable rounded time times the billing multipliers: hours to bill. */
  billedMinutes: number;
  /** Rounded minutes in each time group. */
  business: number;
  afterHours: number;
  sundayHoliday: number;
  /** Billed minutes taken off the customer's blocks of hours instead of being charged. */
  blockMinutes: number;
  /** Charged minutes times the customer's hourly rate, in cents (0 when no rate is set). */
  amountCents: number;
  /** Kilometres travelled, and what they cost at the price per km, in cents. */
  travelKm: number;
  travelCents: number;
}

/** The three time groups, in the order they are shown. */
export type TimeGroupKey = 'business' | 'afterHours' | 'sundayHoliday';

/** Timesheet settings (Admin): rounding block, holidays and the multipliers per group. */
export interface TimeSettingsView {
  roundingMinutes: number;
  /** Whether the built-in South African public holidays count. */
  zaHolidays: boolean;
  /** What travel costs per kilometre, in cents (0 = not priced). */
  pricePerKmCents: number;
  /** Block-hours customers are warned when this percent of a block is left. */
  blockWarnPercent: number;
  /** ISO 4217 code used for rates, amounts and travel (one per organisation). */
  currency: Currency;
  /** Completing a project subtask needs time above 0 minutes (off by default). */
  subtaskTimeRequired: boolean;
  groups: { key: TimeGroupKey; label: string; pay: number; bill: number }[];
  /** Dated changes to the values above, newest first (only from the settings endpoints). */
  changes?: TimeRateChange[];
}

/** A value of the time settings that moves money, and is dated. */
export type DatedTimeField =
  | 'rounding_minutes'
  | 'business_pay'
  | 'business_bill'
  | 'after_hours_pay'
  | 'after_hours_bill'
  | 'sunday_holiday_pay'
  | 'sunday_holiday_bill'
  | 'price_per_km_cents';

export interface TimeRateChange {
  field: DatedTimeField;
  from: string;
  /** Multipliers in hundredths, the km price in cents, rounding in minutes. */
  value: number;
  previous: number;
}

export interface HolidayView {
  date: string;
  name: string;
  /** 'za' is the built-in South African list; 'added' is one of our own. */
  source: 'za' | 'added';
  /** A built-in holiday that has been switched off for this organisation. */
  removed: boolean;
}

/** One row of a timesheet's entries: an entry cut by day and by time group. */
export interface TimesheetEntry {
  id: string;
  /** The time group of this stretch. */
  group: TimeGroupKey;
  date: string;
  start: string;
  end: string;
  ticket: string;
  subject: string;
  company: string;
  billable: boolean;
  onSite: boolean;
  note: string;
  rawMinutes: number;
  roundedMinutes: number;
  business: number;
  afterHours: number;
  sundayHoliday: number;
  payMinutes: number;
  billedMinutes: number;
}

export interface TimesheetTotals {
  rawMinutes: number;
  roundedMinutes: number;
  business: number;
  afterHours: number;
  sundayHoliday: number;
  payMinutes: number;
  billedMinutes: number;
}

export interface TimesheetView {
  user: { id: string; displayName: string };
  from: string;
  to: string;
  /** The overtime report: only the stretches outside business hours. */
  overtime: boolean;
  entries: TimesheetEntry[];
  days: ({ date: string; holiday: string | null } & TimesheetTotals)[];
  total: TimesheetTotals;
  settings: TimeSettingsView;
}

export interface TimeReport {
  from: string;
  to: string;
  groupBy: 'customer' | 'agent';
  rows: TimeReportRow[];
  total: Omit<TimeReportRow, 'id' | 'name'>;
}

/** How the ticket list can be ordered. */
export type TicketSort = 'newest' | 'oldest' | 'updated' | 'priority' | 'due' | 'scheduled';

/** A column the Table layout can be sorted by (with a direction). */
export type TicketColumnSort =
  | 'reference'
  | 'subject'
  | 'requester'
  | 'status'
  | 'priority'
  | 'type'
  | 'channel'
  | 'team'
  | 'assignee'
  | 'company'
  | 'site'
  | 'due'
  | 'scheduled'
  | 'created'
  | 'updated'
  | 'closed';

export type TicketLayout = 'card' | 'classic' | 'compact' | 'table' | 'inbox';

/** The columns of the Table layout. Contact and Subject can be moved but not hidden. */
export type TicketColumn =
  | 'reference'
  | 'contact'
  | 'subject'
  | 'status'
  | 'priority'
  | 'type'
  | 'channel'
  | 'team'
  | 'assignee'
  | 'company'
  | 'site'
  | 'tags'
  | 'due'
  | 'scheduled'
  | 'created'
  | 'updated'
  | 'closed'
  | 'timeSpent';

/** How a person likes the ticket list to look. Saved to their profile, not the browser. */
export interface TicketListPrefs {
  layout: TicketLayout;
  /** VIP contacts' tickets first (cards, table and inbox). */
  vipFirst: boolean;
  /** Table: the columns shown, in order (always including contact and subject). */
  columns: TicketColumn[];
  /** Table: wrap long text instead of clipping it. */
  wrap: boolean;
  /** Table: column widths in pixels the person has set (by column, plus contact and subject). */
  widths: Record<string, number>;
  /** Table: the column the person sorted by, or null for the view's own order. */
  sortColumn: TicketColumnSort | null;
  sortDir: 'asc' | 'desc';
}

/** The modules a person can place on their Home dashboard (a module can be placed once). */
export type HomeModuleId =
  'upcoming' | 'my-tickets' | 'ticket-counts' | 'pool' | 'unassigned' | 'audit' | 'clock' | 'timer';

/** One placed widget: the module and its size in whole blocks. The order is the grid's order. */
export interface HomeWidget {
  id: HomeModuleId;
  /** Blocks wide (shrunk to fit on a screen with fewer columns, never saved smaller). */
  w: number;
  /** Blocks high. */
  h: number;
  /**
   * Where it was dropped on the grid, in whole blocks from the top left (from 0). Left out, the
   * widget flows in order; it is only honoured while it fits, overlaps nothing and is snapped
   * against another widget.
   */
  col?: number;
  row?: number;
}

/** A person's saved Home dashboard; widgets is null until they change the default. */
export interface HomeLayout {
  widgets: HomeWidget[] | null;
}

/** A person's one quick timer or alarm (Home widget); null when they have none. */
export interface QuickTimer {
  kind: 'countdown' | 'alarm';
  /** running: counting to `firesAt`; paused: stopped with `remainingMs` left; done: it rang. */
  state: 'running' | 'paused' | 'done';
  /** When it rings (running, done). */
  firesAt: string | null;
  /** How long is left (paused only). */
  remainingMs: number | null;
  /** The server's clock now, so the widget can count down correctly on a wrong-clocked PC. */
  serverNow: string;
}

/** What the quick timer endpoints answer: the timer, or null when there is none. */
export interface QuickTimerResponse {
  timer: QuickTimer | null;
}

/** A person's own Settings page options, saved on their profile (not in the browser). */
export interface UserSettings {
  /** Accessibility: use the browser's own scrollbars instead of the slim custom ones. */
  nativeScrollbars: boolean;
  /** Which view of a project's plan opens: the list or the subtask board. */
  planView: 'list' | 'board';
}

/** What a save sends: only the options that change. */
export type UpdateUserSettings = Partial<UserSettings>;

/** Which columns of a data table a person hides, and each column's width as a percentage of the table. */
export interface TablePreferences {
  hidden: string[];
  widths: Record<string, number>;
}

/** Counts of the signed-in person's own open tickets, for the Home dashboard. */
export interface MyTicketCounts {
  /** Open tickets assigned to the person. */
  mine: number;
  /** Of those, past their due time. */
  overdue: number;
  /** Of those, waiting for the customer (Awaiting reply). */
  awaiting: number;
}

/** One item on a person's own to-do list. */
export interface PersonalTaskView {
  id: string;
  title: string;
  /** YYYY-MM-DD, or null. */
  dueDate: string | null;
  /** HH:MM (organisation time zone) it is due, or null for any time that day. */
  dueTime: string | null;
  /** When it was ticked off, or null while still to do. */
  /** ISO time to remind the owner at, or null. */
  remindAt: string | null;
  doneAt: string | null;
  /** Done on an earlier day (organisation time zone): moves to the Completed section. */
  archived: boolean;
  createdAt: string;
}

/** Settings for departments and teams. */
export interface TreeSettings {
  /** A team offers a Coordinators field once it has more members than this. */
  coordinatorTeamSize: number;
}

/** A customer company in the Customers list. */
export interface CompanySummary {
  id: string;
  name: string;
  domains: string[];
  contactCount: number;
  vipCount: number;
  siteCount: number;
  archived: boolean;
  /** Block-hours customers: running low, or used up (time is now charged by the hour). */
  blockStatus: BlockStatus | null;
}

export type BlockStatus = 'low' | 'used_up';

/** A customer contact (a requester) at a company. */
export interface ContactView {
  id: string;
  email: string;
  displayName: string | null;
  phone: string | null;
  vip: boolean;
  /** The company's sites this contact is linked to (active and archived). */
  siteIds: string[];
}

/** One of a customer's sites, with the contacts linked to it (always at least one). */
export interface SiteView {
  id: string;
  name: string;
  address: string;
  notes: string | null;
  archived: boolean;
  contacts: { id: string; email: string; displayName: string | null }[];
}

/** One company with its email domains and contacts. */
export interface CompanyDetail {
  id: string;
  name: string;
  notes: string | null;
  archived: boolean;
  blockStatus: BlockStatus | null;
  domains: { id: string; domain: string }[];
  contacts: ContactView[];
  /** The contact who gets billing matters; filled into the Agreements table. */
  billingContactId: string | null;
  sites: SiteView[];
}

/** What is known about an email address typed on the New ticket form. */
export interface ContactLookup {
  /** A saved contact with exactly this address, if there is one. */
  contact: { displayName: string | null; vip: boolean } | null;
  /** The company that owns the address's domain, if any. */
  company: { id: string; name: string } | null;
}

/** A saved contact offered while typing an email address. */
export interface ContactSuggestion {
  email: string;
  displayName: string | null;
  vip: boolean;
  company: string | null;
}

/** Someone who has a ticket open right now (live, from the socket). */
export interface RealtimePresence {
  userId: string;
  name: string;
  /** True while they are typing a reply or note. */
  replying: boolean;
}

/** One message in a person's notification bell. */
export interface NotificationView {
  id: string;
  kind:
    | 'assigned'
    | 'reassigned'
    | 'escalated'
    | 'reply'
    | 'note'
    | 'mention'
    | 'watching'
    | 'status'
    | 'resolved'
    | 'cancelled'
    | 'reminder'
    | 'sla'
    | 'mail'
    | 'update'
    | 'backup';
  title: string;
  body: string;
  /** The ticket's reference, such as T-12, to open it; null when there is none. */
  ticketReference: string | null;
  createdAt: string;
  read: boolean;
}

export interface NotificationList {
  unread: number;
  items: NotificationView[];
  /** A desktop app is watching and will ring and show a card itself. */
  desktopWatching?: boolean;
}

/** Whether browser push is set up on the server, and the key the browser needs to subscribe. */
export interface PushStatus {
  enabled: boolean;
  publicKey: string | null;
}

/**
 * What a person looks like to colleagues. Online and Offline
 * come from activity (SupportMain open or the desktop app running); Away, Lunch and Do not
 * disturb can also be chosen by hand.
 */
export const PRESENCE_STATUSES = ['online', 'away', 'lunch', 'dnd', 'offline'] as const;
export type PresenceStatus = (typeof PRESENCE_STATUSES)[number];
/** What a person can choose: Online means "automatic" (clears a hand-picked status). */
export const CHOOSABLE_STATUSES = ['online', 'away', 'lunch', 'dnd'] as const;
export type ChoosableStatus = (typeof CHOOSABLE_STATUSES)[number];

export interface MyPresence {
  /** The status colleagues see right now. */
  status: PresenceStatus;
  /** Set when the person picked Away, Lunch or Do not disturb by hand. */
  chosen: Exclude<ChoosableStatus, 'online'> | null;
  /** When a chosen status ends by itself (Lunch, or Away or Do not disturb picked for a time). */
  until: string | null;
  /** True once Lunch has been used today. */
  lunchUsedToday: boolean;
  lunchMinutes: number;
}

/** One line of a person's recent status changes (kept in memory, newest last, at most 10). */
export interface PresenceLogEntry {
  at: string;
  text: string;
}

export interface PresenceSettings {
  lunchMinutes: number;
}

/** A paired desktop app, as its owner sees it in Settings. */
export interface DesktopDeviceView {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  /** True while the app has checked in within the last minute. */
  online: boolean;
}

export interface DesktopPairCode {
  /** Shown once; typed into the desktop app. */
  code: string;
  expiresAt: string;
}

/** How many open tickets are waiting in the Unassigned pool. */
export interface PoolCount {
  count: number;
}

/** What a calendar entry is. Site visits come with the site-visit feature (not built yet). */
export type CalendarItemKind = 'ticket' | 'task' | 'site_visit';

/** One entry on the Calendar page. */
export interface CalendarItem {
  /** Unique within a response: the work item or task id, plus what the entry is for. */
  key: string;
  kind: CalendarItemKind;
  title: string;
  /** Ticket reference (for the link), or null. */
  reference: string | null;
  /** Why it is on the calendar: a ticket's due time, a booked time slot, or a task's due date, or a task's reminder (a task with no due date). */
  why: 'due' | 'scheduled' | 'task' | 'reminder' | 'subtask' | 'booked';
  /** When it starts. For all-day entries this is the start of the day in the organisation's time zone. */
  start: string;
  /** When it ends, or null for a single point in time. */
  end: string | null;
  /** True when only the day is known (a task due on a day with no time). */
  allDay: boolean;
  /** The day (YYYY-MM-DD, organisation time zone) an all-day entry sits on. */
  date: string | null;
  /** Whose it is: the person it is assigned to or the owner of the task. */
  owner: { id: string; name: string };
  /** For a booked ticket slot: the ticket's due time, so a move can offer to push it out. */
  dueAt: string | null;
  /** For a task with a due date: its reminder time, so a move can shift it too. */
  remindAt: string | null;
  /** A booked ticket slot ticked "On-site" on a ticket with a site: where the visit is. */
  visit: { site: string; address: string } | null;
  /** For a booked subtask slot: minutes before it to remind, kept when it is moved. */
  remindMinutes: number | null;
}

export interface CalendarResponse {
  /** Whose calendar this is; null when it shows a whole team or department. */
  person: { id: string; displayName: string } | null;
  /** The team or department shown, when a group is shown. */
  node: { id: string; name: string; kind: 'division' | 'department' | 'team' } | null;
  items: CalendarItem[];
}

/** A step in a project phase. */
export interface ProjectSubtaskView {
  id: string;
  title: string;
  done: boolean;
  /** Work has started (board column In progress); always true once complete. */
  started: boolean;
  /** Parked for now (board column On hold); never true once complete. */
  onHold: boolean;
  doneAt: string | null;
  /** An agent on the system, or null. */
  owner: { id: string; displayName: string } | null;
  /** An outside person or company (a label only), or null. */
  ownerExternal: string | null;
  /** YYYY-MM-DD, or null. */
  dueDate: string | null;
  /** HH:MM (organisation time zone), or null for any time that day. */
  dueTime: string | null;
  /** The owner's booked time; both or neither. */
  scheduledStart: string | null;
  scheduledEnd: string | null;
  /** Minutes before the booked start the owner is reminded, or null. */
  remindMinutes: number | null;
}

export interface ProjectPhaseView {
  id: string;
  name: string;
  subtasks: ProjectSubtaskView[];
  done: number;
  total: number;
  /** All subtasks ticked (and there is at least one). */
  complete: boolean;
}

/** A project ticket's plan: ordered phases with their subtasks, and the overall progress. */
export interface ProjectPlan {
  phases: ProjectPhaseView[];
  done: number;
  total: number;
  /** Whole percent, 0 when there are no subtasks. */
  percent: number;
  /** Whether the person may change the plan (add, rename, reorder, remove, assign). */
  canEdit: boolean;
  /** Whether the person may reopen a completed subtask (project roles and managers and up). */
  canReopen: boolean;
  /** Whether the person may export the internal billing report (same people). */
  canBill: boolean;
  /** Completing a subtask needs time spent above 0 minutes (Admin, Time switch). */
  timeRequired: boolean;
}

/** A phase of a saved template: names and order only, with an optional due offset. */
export interface ProjectTemplatePhase {
  name: string;
  subtasks: {
    title: string;
    /** Due this many days after the plan starts; null for no date. */ dueDays: number | null;
  }[];
}

/** A saved set of phases and subtasks, shared across the organisation. */
export interface ProjectTemplateSummary {
  id: string;
  name: string;
  phaseCount: number;
  subtaskCount: number;
  createdByName: string | null;
  createdAt: string;
  /** Whether the person may delete it (project roles and whoever saved it). */
  canDelete: boolean;
}

export interface ProjectTemplateDetail extends ProjectTemplateSummary {
  phases: ProjectTemplatePhase[];
}

export interface SaveTemplateRequest {
  name: string;
}

/**
 * Marks a subtask complete, with a required note that becomes an internal note on the ticket
 * and optional time spent (logged as time on that note). `phaseNote` is only for the subtask
 * that finishes its phase.
 */
export interface CompleteSubtaskRequest {
  note: string;
  time?: { minutes: number; billable?: boolean } | null;
  phaseNote?: string | null;
}

/** Reopens a completed subtask; the reason becomes an internal note. */
export interface ReopenSubtaskRequest {
  reason: string;
}

export interface AddSubtaskRequest {
  title: string;
  ownerUserId?: string | null;
  ownerExternal?: string | null;
  dueDate?: string | null;
  dueTime?: string | null;
}

/** Leave a field out to keep it; null clears it. */
export interface UpdateSubtaskRequest {
  title?: string;
  ownerUserId?: string | null;
  ownerExternal?: string | null;
  dueDate?: string | null;
  dueTime?: string | null;
  /** Move to another phase of the same ticket (to the end of it). */
  phaseId?: string;
  /** Move between Not started (false) and In progress (true) on the subtask board. */
  started?: boolean;
  /** Put on hold (true) or take off hold (false) on the subtask board. */
  onHold?: boolean;
}

/** The owner's own booked time on a subtask; null clears it. */
export interface BookSubtaskRequest {
  booking: { start: string; end: string; remindMinutes: number | null } | null;
}

/** A subtask owned by the signed-in agent, for their Tasks page. */
export interface MyProjectSubtask {
  id: string;
  title: string;
  done: boolean;
  dueDate: string | null;
  dueTime: string | null;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  phase: string;
  ticket: { reference: string; subject: string };
}

/**
 * The groups the Visibility table has a row for. "service_work" and "project_work" are the
 * people of teams and departments whose Service or Project switch is on; each only has a say
 * over its own kind of ticket.
 */
export type VisibilityGroup = IdleRole | 'service_work' | 'project_work';

/** What one group may do with one kind of ticket. Seeing is needed to open, opening to edit. */
export interface VisibilityRule {
  see: boolean;
  open: boolean;
  edit: boolean;
}

export type VisibilityRules = Record<VisibilityGroup, Record<TicketKind, VisibilityRule>>;

/** A group with its Service and Project switches; null follows the group above it. */
export interface GroupWork {
  id: string;
  name: string;
  kind: NodeKind;
  parentId: string | null;
  service: boolean | null;
  project: boolean | null;
}

/**
 * Team-to-team access: the people of one group (and below it) may also see the tickets of
 * another (and below that), and perhaps open and change them. It only ever adds access.
 */
export interface TeamAccess {
  nodeId: string;
  targetId: string;
  open: boolean;
  edit: boolean;
}

/** What the spanner window saves for one group; anything left out stays as it is. */
export interface GroupAccessRequest {
  service?: boolean | null;
  project?: boolean | null;
  /** The whole list of groups whose tickets this one may also see. */
  teamAccess?: Omit<TeamAccess, 'nodeId'>[];
}

export interface ProjectWorkPerson {
  id: string;
  displayName: string;
}

/** Admin, Settings, Visibility. */
export interface VisibilitySettings {
  rules: VisibilityRules;
  /** Every group with its Service and Project switches. */
  groups: GroupWork[];
  /** Every team-to-team grant. */
  teamAccess: TeamAccess[];
  /** The groups that may manage customers and sites, and see rates. */
  customerGroups: VisibilityGroup[];
  /** The groups that may mark an email ticket as spam (super admins always may). */
  spamGroups: VisibilityGroup[];
  /** The groups that may see the Agreements table, and those that may change it. */
  financeViewGroups: VisibilityGroup[];
  financeEditGroups: VisibilityGroup[];
  /** People marked by name as doing project work, from before the switches (only removable). */
  people: ProjectWorkPerson[];
}

/** One signature as the organogram's settings popup shows it. */
export interface SignatureView {
  /** The signature set here (cleaned HTML), or null when this one inherits. */
  own: string | null;
  /** What mail from here ends with now, and where that came from. */
  effective: {
    html: string;
    source: { kind: 'person' | 'group' | 'organisation' | 'none'; name: string | null };
  };
  /** What it would fall back to if the signature set here were removed. */
  inherited: {
    html: string;
    source: { kind: 'group' | 'organisation' | 'none'; name: string | null };
  };
}

/** The closing notes (Admin, Mail): for Resolved and closed, and for Closed - No Response. */
export interface ClosingNotes {
  /** Put in the reply box, as editable text, when an agent resolves a ticket. */
  resolved: string;
  /** A review or feedback link, used where a note says {{feedback_link}}. */
  feedbackUrl: string;
  /** Sent automatically when a ticket is closed as Closed - No Response. */
  noResponse: { enabled: boolean; subject: string; body: string };
}

/** The support mailbox and email handling (Admin, Mail). */
export interface MailSettingsView {
  /** Whether the server has the Microsoft 365 app details (set in its settings file). */
  serverConfigured: boolean;
  /** Which mailbox type is in use (Admin, SSO Provider). */
  provider: MailProviderId;
  enabled: boolean;
  mailboxAddress: string | null;
  defaultTypeId: string | null;
  /** The signature as cleaned HTML ({{agent}} is filled in when a reply is sent). */
  signature: string | null;
  /** The font public replies are written and sent in; null means the system font. */
  replyFontId: string | null;
  fonts: MailFontView[];
  autoReply: { enabled: boolean; subject: string; body: string };
  closingNotes: ClosingNotes;
  /** The placeholders the closing notes may use. */
  closingPlaceholders: string[];
  status: {
    lastCheckedAt: string | null;
    /** Set while the mailbox keeps failing. */
    failingSince: string | null;
    lastError: string | null;
  };
  blocks: MailBlockView[];
  /** The placeholders the auto-reply may use, such as {{ticket}}. */
  placeholders: string[];
}

/** A font an admin uploaded for public replies. */
export interface MailFontView {
  id: string;
  name: string;
  /** What mail apps without the font fall back to. */
  style: 'sans' | 'serif' | 'mono';
  format: 'woff2' | 'woff' | 'ttf' | 'otf';
  sizeBytes: number;
  licenceNote: string | null;
  uploadedBy: string | null;
  uploadedAt: string;
}

/** One of the free fonts shipped with the app, for the one-click add. */
export interface RecommendedFontView {
  slug: string;
  name: string;
  style: 'sans' | 'serif' | 'mono';
  /** Already added to this organisation. */
  added: boolean;
}

/** What the reply box needs to show public replies in the chosen font. */
export interface ReplyFontView {
  /** The CSS font-family value, or null for the system font. */
  stack: string | null;
  /** Whether email is switched on, so public replies are emailed to the customer. */
  emailOn: boolean;
  /** The chosen font's file, to load in the browser; null when none is chosen. */
  font: { id: string; name: string; format: 'woff2' | 'woff' | 'ttf' | 'otf' } | null;
}

export interface MailBlockView {
  id: string;
  pattern: string;
  reason: string | null;
  createdAt: string;
}

export interface UpdateMailSettingsRequest {
  enabled: boolean;
  mailboxAddress: string | null;
  defaultTypeId: string | null;
  /** Left out, the organisation signature is kept (it is edited from the organogram now). */
  signature?: string | null;
  replyFontId?: string | null;
  autoReply: { enabled: boolean; subject: string; body: string };
  /** Left out, the closing notes are kept. */
  closingNotes?: ClosingNotes;
}

/** Makes a customer company and contact from an unknown sender's email. */
/** The webmail domains that can't be given to one customer (built in, plus the admin's changes). */
export interface GenericDomainsView {
  domains: string[];
  /** Built-in entries, so the screen can tell what a reset would bring back. */
  builtIn: string[];
}

export interface CreateCustomerFromSenderRequest {
  companyName: string;
  /** Also let anyone from the sender's email domain match this company in future. */
  addDomain: boolean;
}

export interface MailCheckResult {
  ok: boolean;
  message: string;
}

/** The currencies an organisation can choose (international licensees); ISO 4217 codes. */
export type Currency =
  'ZAR' | 'USD' | 'EUR' | 'GBP' | 'AUD' | 'NZD' | 'CAD' | 'AED' | 'BWP' | 'NAD' | 'MZN' | 'KES';

/** How a customer's support is paid for. */
export type AgreementType = 'managed' | 'block_hours' | 'ad_hoc';

export interface BlockView {
  id: string;
  /** Purchased billed minutes. */
  minutes: number;
  purchasedOn: string;
  note: string | null;
  /** The last day it can be used (null = never expires). */
  expiresOn: string | null;
  /** Billed minutes of this block still unused, and whether it has expired. */
  leftMinutes: number;
  expired: boolean;
  /** Added by the monthly allowance (not a purchase): it can't be removed. */
  automatic: boolean;
}

/** A customer's agreement, hourly rate and blocks of hours (customers.manage only). */
export interface AgreementView {
  type: AgreementType;
  /** In cents; the same for remote and on-site work. The rate in force today. */
  hourlyRateCents: number | null;
  /** Dated rate changes, newest first. */
  rateChanges: { from: string; hourlyRateCents: number | null; previous: number | null }[];
  /** Months a block stays valid, counting its purchase month; null = never expires. */
  blockValidityMonths: number | null;
  blocks: BlockView[];
  /** Unused billed minutes lost because their block expired. */
  expiredMinutes: number;
  /** Automatic monthly allowance: billed minutes added on the first of each month from `monthlyFrom` (YYYY-MM-01); null = off. */
  monthlyMinutes: number | null;
  monthlyFrom: string | null;
  /** Block hours only: billed minutes bought, used and left, and whether it is running low. Time beyond the blocks is charged by the hour. */
  purchasedMinutes: number;
  usedMinutes: number;
  leftMinutes: number;
  status: BlockStatus | null;
}

export type BillingCycle = 'monthly' | 'quarterly' | 'yearly' | 'once_off';
export type AgreementStatus = 'active' | 'upcoming' | 'expired' | 'cancelled';

/** One row of the Agreements table in Billing: one per customer. */
export interface FinanceAgreementRow {
  companyId: string;
  companyName: string;
  /** Changed on the customer page (it decides how time is billed), shown here. */
  type: AgreementType;
  name: string | null;
  /** The customer's primary billing contact, set on the customer page. */
  contactName: string | null;
  /** Cents, in the organisation's currency. */
  amountCents: number | null;
  billingCycle: BillingCycle | null;
  dateStart: string | null;
  dateEnd: string | null;
  /** Worked out from the dates; Cancelled is set by hand. Empty when there is no start date. */
  status: AgreementStatus | null;
  cancelled: boolean;
  siteId: string | null;
  siteName: string | null;
  departmentId: string | null;
  departmentName: string | null;
  subcontractor: string | null;
  territory: string | null;
  prorate: boolean;
  companyType: string | null;
  /** Worked out from the start date and billing cycle, unless an override is set. */
  nextInvoiceOn: string | null;
  nextInvoiceOverride: string | null;
  /** Whether the customer follows the default SLA or has its own targets or hours. */
  sla: 'default' | 'custom';
}

export interface FinanceAgreementList {
  currency: string;
  canEdit: boolean;
  rows: FinanceAgreementRow[];
  /** Every territory and company type typed before, for the pick-lists. */
  territories: string[];
  companyTypes: string[];
}

/** What a finance editor changes on one customer's agreement. */
export interface FinanceAgreementInput {
  name: string | null;
  amountCents: number | null;
  billingCycle: BillingCycle | null;
  dateStart: string | null;
  dateEnd: string | null;
  cancelled: boolean;
  siteId: string | null;
  departmentId: string | null;
  subcontractor: string | null;
  territory: string | null;
  prorate: boolean;
  companyType: string | null;
  nextInvoiceOverride: string | null;
}

export interface FinanceOptions {
  sites: { id: string; name: string }[];
  departments: { id: string; name: string }[];
}

/** SLA compliance for tickets created in a period (service tickets only). */
export interface SlaClockCounts {
  met: number;
  breached: number;
  /** Still running or paused: no verdict yet. */
  pending: number;
}

export interface SlaReportGroup {
  id: string | null;
  name: string;
  tickets: number;
  response: SlaClockCounts;
  resolution: SlaClockCounts;
  /** Business minutes (paused time left out), over finished clocks only. */
  avgResponseMinutes: number | null;
  avgResolutionMinutes: number | null;
}

export interface SlaBreach {
  ticketId: string;
  ticket: string;
  subject: string;
  company: string;
  priority: string;
  team: string;
  assignee: string;
  clock: 'response' | 'resolution';
  targetMinutes: number;
  /** Business minutes used; null while the ticket is still open (the clock is still running). */
  usedMinutes: number | null;
  /** Minutes over the target once the clock has finished; null while the ticket is still open. */
  overByMinutes: number | null;
}

export interface SlaReport {
  from: string;
  to: string;
  total: SlaReportGroup;
  byPriority: SlaReportGroup[];
  byCustomer: SlaReportGroup[];
  byTeam: SlaReportGroup[];
  breaches: SlaBreach[];
}

/** What a new time entry on a ticket starts as. */
export interface TimeDefaults {
  billable: boolean;
  agreement: AgreementType | null;
}

// --- First-run setup wizard (Admin, Setup) ---

export type WizardStepId = 'site' | 'mail' | 'signin';
export type WizardStepState = 'open' | 'done' | 'skipped';

/** How the site gets its certificates. */
export type TlsMode = 'internal' | 'acme' | 'dns' | 'custom';
export type DnsProvider = 'cloudflare';

export interface WizardSiteView {
  deskHost: string;
  portalHost: string;
  kbHost: string;
  tlsMode: TlsMode;
  dnsProvider: DnsProvider | null;
  /** A DNS API token is saved (it is never sent back). */
  hasDnsToken: boolean;
  certificate: {
    subject: string;
    names: string[];
    validTo: string;
  } | null;
  /** Whether the server can reach the proxy to apply changes (CADDY_ADMIN_URL). */
  canApply: boolean;
  appliedAt: string | null;
  lastError: string | null;
  /** True when the saved settings differ from what the proxy last accepted. */
  pendingApply: boolean;
}

export interface WizardMicrosoftView {
  tenantId: string;
  clientId: string;
  /** A client secret is saved (it is never sent back). */
  hasSecret: boolean;
  signInEnabled: boolean;
  /** 'app': entered here. 'server': the server's settings file. 'none': not set up. */
  source: 'app' | 'server' | 'none';
  /** The sign-in redirect address to enter in Entra (from the site address). */
  redirectUri: string;
}

/** The mailbox types: one is in use at a time (Admin, SSO Provider). */
export type MailProviderId = 'microsoft' | 'google';

export interface WizardGoogleView {
  /** The Google Cloud OAuth client ID (not secret). */
  clientId: string;
  /** A client secret is saved (it is never sent back). */
  hasSecret: boolean;
  /** The mailbox the admin signed in as; null until it is connected. */
  connectedAddress: string | null;
  connectedAt: string | null;
  /** The redirect address to enter in Google Cloud (from the site address). */
  redirectUri: string;
}

export interface WizardView {
  steps: Record<WizardStepId, WizardStepState>;
  /** Which mailbox type is in use. */
  provider: MailProviderId;
  google: WizardGoogleView;
  dismissed: boolean;
  /** True when something is still open and the wizard has not been dismissed. */
  needsAttention: boolean;
  /** Every step is done or skipped: the Setup tab is then hidden from Admin. */
  complete: boolean;
  site: WizardSiteView;
  microsoft: WizardMicrosoftView;
  mail: { enabled: boolean; mailboxAddress: string | null };
}

export interface UpdateWizardSiteRequest {
  deskHost: string;
  portalHost: string;
  kbHost: string;
  tlsMode: TlsMode;
  dnsProvider?: DnsProvider | null;
  /** Leave out to keep the saved token. */
  dnsToken?: string;
}

export interface UpdateWizardMicrosoftRequest {
  tenantId: string;
  clientId: string;
  /** Leave out to keep the saved secret. */
  clientSecret?: string;
  signInEnabled: boolean;
}

export interface UpdateWizardGoogleRequest {
  clientId: string;
  /** Leave out to keep the saved secret. */
  clientSecret?: string;
}

export interface WizardCheckResult {
  ok: boolean;
  message: string;
}

export interface WizardHostCheck {
  host: string;
  addresses: string[];
  /** Plain-language result for this name. */
  message: string;
  ok: boolean;
}

// --- Software updates (Settings, Admin, Updates; super admins only) ---

/** One version's notes from CHANGELOG.md. */
export interface ChangelogEntry {
  version: string;
  date: string | null;
  /** What changed, one line each (plain text). */
  notes: string[];
  /** Lines the admin must act on after updating, such as a recalculation. */
  actions: string[];
}

export type UpdateRunState = 'requested' | 'running' | 'succeeded' | 'failed';

/** One attempt to update, as the Updates page shows it. */
export interface UpdateRunView {
  id: string;
  fromVersion: string;
  toVersion: string;
  state: UpdateRunState;
  /** What the updater is doing, or was doing when it stopped. */
  step: string;
  /** The result in plain words, or what went wrong. */
  message: string;
  /** True when someone has to fix something by hand (the message says what). */
  manual: boolean;
  requestedAt: string;
  finishedAt: string | null;
  requestedBy: string;
}

export interface UpdatesView {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  /** Why the last check failed, or null. */
  checkError: string | null;
  /** Switched off with UPDATE_CHECK=false in .env. */
  checkEnabled: boolean;
  /** Notes for every version after the current one, newest first. */
  changelog: ChangelogEntry[];
  /** The update service on the server is installed, so Update now can work. */
  canRun: boolean;
  /** The latest attempt (running, or the last finished one). */
  run: UpdateRunView | null;
}
export * from './accent';
export * from './backgrounds';

export type BackupTargetType = 'none' | 'path' | 'smb';

/** Settings, Admin, Backups. Passwords are never sent to the web, only whether they are set. */
export interface BackupSettingsView {
  hasPassphrase: boolean;
  enabled: boolean;
  /** HH:MM, in the organisation's time zone. */
  runAt: string;
  keepDaily: number;
  keepWeekly: number;
  targetType: BackupTargetType;
  targetPath: string;
  smbHost: string;
  smbShare: string;
  smbFolder: string;
  smbUser: string;
  hasSmbPassword: boolean;
}

export interface BackupRunView {
  id: string;
  kind: 'backup' | 'restore' | 'test' | 'download';
  trigger: 'manual' | 'schedule';
  state: 'requested' | 'running' | 'succeeded' | 'failed';
  step: string;
  message: string;
  fileName: string | null;
  sizeBytes: number | null;
  copyState: 'none' | 'copied' | 'failed';
  copyMessage: string;
  requestedAt: string;
  finishedAt: string | null;
  requestedBy: string | null;
}

export interface BackupFileView {
  location: 'local' | 'remote';
  name: string;
  sizeBytes: number;
}

export interface BackupsView {
  settings: BackupSettingsView;
  runs: BackupRunView[];
  files: BackupFileView[];
}

/** A place that still names a contact in text someone else wrote, for a person to check. */
export interface PrivacyMention {
  /** A ticket or task reference; null for notes on a customer or site. */
  reference: string | null;
  title: string;
  where: string;
}

/** What deleting a contact's personal data would remove, shown before confirming. */
export interface ErasurePreview {
  email: string;
  displayName: string | null;
  tickets: number;
  messages: number;
  files: number;
  /** Sites where they are the only contact. */
  onlyContactFor: string[];
  /** Their address is on the blocked senders list, where it stays. */
  blocked: boolean;
  mentions: PrivacyMention[];
  /** There are more places than are listed. */
  moreMentions: boolean;
}

export interface ErasureResult {
  mentions: PrivacyMention[];
  moreMentions: boolean;
  /** Files that could not be removed from disk (their names are already gone). */
  filesLeft: number;
}
