import { BadRequestException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { loadMailSettings } from './outbox';

export const MAX_COPIED = 10;

const ADDRESS = /^[^\s@<>",;()[\]\\]{1,64}@[^\s@<>",;()[\]\\]{1,255}\.[a-z0-9-]{2,}$/i;

/** Lower-cases, checks and de-duplicates a typed list of email addresses. */
export function cleanAddresses(list: readonly string[], label: string): string[] {
  const seen = new Set<string>();
  for (const raw of list) {
    const address = raw.trim().toLowerCase();
    if (!address) continue;
    if (address.length > 320 || !ADDRESS.test(address)) {
      throw new BadRequestException(`${raw.trim()} is not a valid email address (${label}).`);
    }
    if (seen.has(address)) throw new BadRequestException(`${address} is listed twice (${label}).`);
    seen.add(address);
  }
  if (seen.size > MAX_COPIED) {
    throw new BadRequestException(`${label} can have at most ${MAX_COPIED} addresses at a time.`);
  }
  return [...seen];
}

export interface CopyChanges {
  /** People to add to the ticket's copied list. */
  ccAdd: string[];
  /** People to take off it. */
  ccRemove: string[];
}

/**
 * Checks the Cc changes of a public reply against the ticket: nobody added may be the support
 * mailbox or the customer the reply goes to.
 * Only the people being added are checked, so an old list that breaks today's rules (a long
 * list from an email) never blocks a reply. Returns the cleaned lists.
 */
export async function checkCopies(
  client: PoolClient,
  workItemId: string,
  input: { ccAdd?: readonly string[]; ccRemove?: readonly string[] },
): Promise<CopyChanges> {
  const ccAdd = cleanAddresses(input.ccAdd ?? [], 'Cc');
  const ccRemove = [...new Set((input.ccRemove ?? []).map((a) => a.trim().toLowerCase()))];
  if (!ccAdd.length) return { ccAdd, ccRemove };
  const settings = await loadMailSettings(client);
  const { rows } = await client.query<{ email: string | null }>(
    `SELECT r.email FROM work_items w LEFT JOIN requesters r ON r.id = w.requester_id
     WHERE w.id = $1`,
    [workItemId],
  );
  const mailbox = settings?.mailboxAddress?.toLowerCase() ?? '';
  const to = rows[0]?.email?.toLowerCase();
  const taken = new Map<string, string>();
  if (mailbox) taken.set(mailbox, 'is the support mailbox');
  if (to) taken.set(to, 'is the customer, who already gets the reply');
  for (const address of ccAdd) {
    const why = taken.get(address);
    if (why) throw new BadRequestException(`${address} ${why}, so it can't be in Cc.`);
  }
  return { ccAdd, ccRemove };
}
