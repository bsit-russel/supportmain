import type { AuditAction } from '@supportmain/shared';
import type { PoolClient } from 'pg';
import type { ActiveSession, SessionMeta } from '../auth/sessions';

export interface AuditEvent {
  action: AuditAction;
  actorUserId?: string | null;
  realActorUserId?: string | null;
  targetType?: 'user' | 'node' | 'session' | 'organisation' | 'ticket' | 'contact';
  targetId?: string | null;
  details?: Record<string, unknown>;
  meta?: SessionMeta;
  /** When it happened, if not now (for example, when a session timed out). */
  occurredAt?: Date;
}

/**
 * Adds an entry to the audit log. Call it with the same client (and so in the same
 * transaction) as the change it records, so the change and its record succeed or fail
 * together. Never put secrets (passwords, codes, tokens) in details.
 */
export async function recordAudit(
  client: PoolClient,
  organisationId: string,
  event: AuditEvent,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events (organisation_id, actor_user_id, real_actor_user_id, action,
                               target_type, target_id, details, ip_address, user_agent,
                               occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10, now()))`,
    [
      organisationId,
      event.actorUserId ?? null,
      event.realActorUserId ?? null,
      event.action,
      event.targetType ?? null,
      event.targetId ?? null,
      JSON.stringify(event.details ?? {}),
      event.meta?.ipAddress ?? null,
      event.meta?.userAgent?.slice(0, 500) ?? null,
      event.occurredAt ?? null,
    ],
  );
}

/** The actor fields for a signed-in session, including who is really behind a view-as. */
export function actorOf(
  session: ActiveSession,
): Pick<AuditEvent, 'actorUserId' | 'realActorUserId'> {
  return {
    actorUserId: session.userId,
    realActorUserId: session.viewingAs ? session.realUserId : null,
  };
}

/** A repeated look at the same thing within this many minutes is recorded only once. */
