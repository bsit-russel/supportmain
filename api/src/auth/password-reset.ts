import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { recordAudit } from '../audit/audit';
import { withOrganisation } from '../db/tenant';
import { loadMailSettings } from '../mail/outbox';
import type { Mailer } from '../mail/mailer';
import { hashPassword, passwordProblem } from './passwords';
import { hashToken } from './sessions';

/** How long a reset link works. */
export const RESET_LINK_MINUTES = 60;
/** At most one reset email per person in this time, so nobody can flood someone's inbox. */
export const RESET_COOLDOWN_SECONDS = 120;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

export function resetEmail(name: string, email: string, link: string) {
  const subject = 'Reset your SupportMain password';
  const text = [
    `Hello ${name},`,
    '',
    `Someone (hopefully you) asked to reset the password for your SupportMain account, ${email}.`,
    '',
    `To choose a new password, open this link within ${RESET_LINK_MINUTES} minutes:`,
    link,
    '',
    'The link works once. If you didn’t ask for this, you can ignore this email: your password stays the same.',
    '',
    'SupportMain',
  ].join('\n');
  const html = `<p>Hello ${escapeHtml(name)},</p>
<p>Someone (hopefully you) asked to reset the password for your SupportMain account, ${escapeHtml(email)}.</p>
<p><a href="${escapeHtml(link)}">Choose a new password</a> (the link works once, for ${RESET_LINK_MINUTES} minutes).</p>
<p>If the button doesn’t work, copy this address into your browser:<br>${escapeHtml(link)}</p>
<p>If you didn’t ask for this, you can ignore this email: your password stays the same.</p>
<p>SupportMain</p>`;
  return { subject, text, html };
}

/** For someone who asked for a reset but has no password: they sign in with Microsoft. */
export function microsoftOnlyEmail(name: string, email: string) {
  const subject = 'Signing in to SupportMain';
  const lines = [
    `Hello ${name},`,
    `Someone (hopefully you) asked to reset the password for your SupportMain account, ${email}.`,
    'Your account has no SupportMain password: choose "Sign in with Microsoft" on the sign-in page. For help with your Microsoft password, ask whoever looks after your Microsoft accounts.',
    'If you didn’t ask for this, you can ignore this email.',
    'SupportMain',
  ];
  return {
    subject,
    text: lines.join('\n\n'),
    html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n'),
  };
}

/**
 * The background job: creates a new reset link for one person and emails it. Runs inside
 * withOrganisation. If the email can't be sent, the link is rolled back and the job retried.
 */
export async function sendPasswordResetEmail(
  client: PoolClient,
  userId: string,
  deps: { mailer: Mailer; deskHost: string },
  /** An admin sent it: then someone without a password gets a link too, to set one. */
  byAdmin = false,
): Promise<void> {
  const { rows } = await client.query<{
    organisation_id: string;
    email: string;
    display_name: string;
    has_password: boolean;
    recent: boolean;
  }>(
    `SELECT u.organisation_id, u.email, u.display_name,
            u.password_hash IS NOT NULL AS has_password,
            EXISTS (SELECT 1 FROM password_reset_tokens t
                    WHERE t.user_id = u.id
                      AND t.created_at > now() - make_interval(secs => $2)) AS recent
     FROM users u WHERE u.id = $1 AND u.status = 'active'`,
    [userId, RESET_COOLDOWN_SECONDS],
  );
  const user = rows[0];
  if (!user || user.recent) return;
  // Self-service never gives a password to an account that signs in with Microsoft only: a
  // password would get round Microsoft's sign-in rules for anyone holding the mailbox.
  if (!user.has_password && !byAdmin) {
    await deps.mailer.send({
      from: (await loadMailSettings(client))?.mailboxAddress ?? undefined,
      to: user.email,
      ...microsoftOnlyEmail(user.display_name, user.email),
    });
    return;
  }

  // A new link replaces any older ones.
  await client.query(
    'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
    [userId],
  );
  const token = randomBytes(32).toString('base64url');
  await client.query(
    `INSERT INTO password_reset_tokens (organisation_id, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
    [user.organisation_id, userId, hashToken(token), RESET_LINK_MINUTES],
  );
  // The token is in the part after #, which browsers never send to a server or in a Referer.
  const link = `https://${deps.deskHost}/reset-password#token=${user.organisation_id}.${token}`;
  await deps.mailer.send({
    from: (await loadMailSettings(client))?.mailboxAddress ?? undefined,
    to: user.email,
    ...resetEmail(user.display_name, user.email, link),
  });
}

export function emailChangedNotice(name: string, oldEmail: string) {
  const subject = 'Your SupportMain email address was changed';
  const lines = [
    `Hello ${name},`,
    `The email address of your SupportMain account was changed by an administrator. It is no longer ${oldEmail}, and you have been signed out.`,
    'If you didn’t expect this, contact your administrator straight away.',
    'SupportMain',
  ];
  return {
    subject,
    text: lines.join('\n\n'),
    html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n'),
  };
}

/** The background job: tells the address an account had before that it was changed. */
export async function sendEmailChangedNotice(
  client: PoolClient,
  userId: string,
  oldEmail: string,
  deps: { mailer: Mailer },
): Promise<void> {
  const { rows } = await client.query<{ display_name: string }>(
    'SELECT display_name FROM users WHERE id = $1',
    [userId],
  );
  if (!rows[0]) return;
  await deps.mailer.send({
    from: (await loadMailSettings(client))?.mailboxAddress ?? undefined,
    to: oldEmail,
    ...emailChangedNotice(rows[0].display_name, oldEmail),
  });
}

/** How long an invitation link works. */
export const INVITE_LINK_DAYS = 7;

export function inviteEmail(name: string, email: string, link: string, microsoft: boolean) {
  const subject = 'You have been invited to SupportMain';
  const microsoftLine = microsoft
    ? 'If your organisation signs in with Microsoft, you can simply choose "Sign in with Microsoft" on the sign-in page instead.'
    : '';
  const text = [
    `Hello ${name},`,
    '',
    `You have been given a SupportMain account, ${email}.`,
    '',
    `To choose your password, open this link within ${INVITE_LINK_DAYS} days:`,
    link,
    '',
    ...(microsoftLine ? [microsoftLine, ''] : []),
    'SupportMain',
  ].join('\n');
  const html = `<p>Hello ${escapeHtml(name)},</p>
<p>You have been given a SupportMain account, ${escapeHtml(email)}.</p>
<p><a href="${escapeHtml(link)}">Choose your password</a> (the link works once, for ${INVITE_LINK_DAYS} days).</p>
<p>If the button doesn’t work, copy this address into your browser:<br>${escapeHtml(link)}</p>
${microsoftLine ? `<p>${escapeHtml(microsoftLine)}</p>\n` : ''}<p>SupportMain</p>`;
  return { subject, text, html };
}

/**
 * The background job: creates a new invitation link for an invited person and emails it.
 * Does nothing once they have accepted (their status is no longer 'invited').
 */
export async function sendInviteEmail(
  client: PoolClient,
  userId: string,
  deps: { mailer: Mailer; deskHost: string; microsoft: boolean },
): Promise<void> {
  const { rows } = await client.query<{
    organisation_id: string;
    email: string;
    display_name: string;
  }>(
    "SELECT organisation_id, email, display_name FROM users WHERE id = $1 AND status = 'invited'",
    [userId],
  );
  const user = rows[0];
  if (!user) return;
  // A new invitation replaces any older ones.
  await client.query(
    'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
    [userId],
  );
  const token = randomBytes(32).toString('base64url');
  await client.query(
    `INSERT INTO password_reset_tokens (organisation_id, user_id, token_hash, expires_at, kind)
     VALUES ($1, $2, $3, now() + make_interval(days => $4), 'invite')`,
    [user.organisation_id, userId, hashToken(token), INVITE_LINK_DAYS],
  );
  const link = `https://${deps.deskHost}/welcome#token=${user.organisation_id}.${token}`;
  await deps.mailer.send({
    from: (await loadMailSettings(client))?.mailboxAddress ?? undefined,
    to: user.email,
    ...inviteEmail(user.display_name, user.email, link, deps.microsoft),
  });
}

export type CompleteResetResult = { ok: true } | { ok: false; message: string };

const LINK_PROBLEM =
  'This link has expired or has already been used. Ask for a new one from the sign-in page, or ask your admin to send a new invitation.';

function parseLink(link: string): { organisationId: string; token: string } | null {
  const [organisationId, token, extra] = link.split('.');
  if (
    extra !== undefined ||
    !organisationId ||
    !UUID.test(organisationId) ||
    !token ||
    !/^[A-Za-z0-9_-]{43}$/.test(token)
  ) {
    return null;
  }
  return { organisationId, token };
}

/** Whether a reset link can still be used, so the page can say so before asking for a password. */
export async function isResetLinkUsable(pool: Pool, link: string): Promise<boolean> {
  const parsed = parseLink(link);
  if (!parsed) return false;
  return withOrganisation(pool, parsed.organisationId, async (client) => {
    const { rowCount } = await client.query(
      `SELECT 1 FROM password_reset_tokens t
       JOIN users u ON u.organisation_id = t.organisation_id AND u.id = t.user_id
       WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > now()
         AND ((t.kind <> 'invite' AND u.status = 'active') OR (t.kind = 'invite' AND u.status = 'invited'))`,
      [hashToken(parsed.token)],
    );
    return Boolean(rowCount);
  });
}

/**
 * Sets a new password from a reset or invitation link. On success the link is used up, any
 * lockout is cleared, an invited person becomes active, and every existing session of that
 * person is signed out.
 */
export async function completePasswordReset(
  pool: Pool,
  link: string,
  newPassword: string,
): Promise<CompleteResetResult> {
  const parsed = parseLink(link);
  if (!parsed) return { ok: false, message: LINK_PROBLEM };
  const { organisationId, token } = parsed;
  return withOrganisation(pool, organisationId, async (client) => {
    const { rows } = await client.query<{
      id: string;
      user_id: string;
      email: string;
      status: string;
    }>(
      `SELECT t.id, t.user_id, u.email, u.status
       FROM password_reset_tokens t
       JOIN users u ON u.organisation_id = t.organisation_id AND u.id = t.user_id
       WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > now()
         AND ((t.kind <> 'invite' AND u.status = 'active') OR (t.kind = 'invite' AND u.status = 'invited'))
       FOR UPDATE OF t`,
      [hashToken(token)],
    );
    const row = rows[0];
    if (!row) return { ok: false, message: LINK_PROBLEM };
    const problem = passwordProblem(newPassword, row.email);
    if (problem) return { ok: false, message: problem };

    await client.query(
      // With an authenticator set up, a new password doesn't restart the count of wrong
      // codes or end a lockout: otherwise a reset would buy more guesses at the code.
      `UPDATE users SET password_hash = $1, status = 'active',
              failed_sign_ins = CASE WHEN totp_enabled_at IS NULL THEN 0 ELSE failed_sign_ins END,
              locked_until = CASE WHEN totp_enabled_at IS NULL THEN NULL ELSE locked_until END
       WHERE id = $2`,
      [await hashPassword(newPassword), row.user_id],
    );
    // The same as the account's count above: kept when there is an authenticator.
    await client.query(
      `DELETE FROM sign_in_failures f USING users u
       WHERE u.id = f.user_id AND f.user_id = $1 AND u.totp_enabled_at IS NULL`,
      [row.user_id],
    );
    await client.query(
      'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
      [row.user_id],
    );
    await client.query(
      'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
      [row.user_id],
    );
    await client.query(
      `UPDATE desktop_devices SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
      [row.user_id],
    );
    await client.query('DELETE FROM desktop_pair_codes WHERE user_id = $1', [row.user_id]);
    await recordAudit(client, organisationId, {
      action: row.status === 'invited' ? 'invitation.accepted' : 'password.changed',
      actorUserId: row.user_id,
      targetType: 'user',
      targetId: row.user_id,
    });
    return { ok: true };
  });
}
