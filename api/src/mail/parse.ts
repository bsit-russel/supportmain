import { createHash } from 'node:crypto';
import type { InboundMail } from './connector';
import { parseReference, type Reference } from '../tickets/references';

const MAX_MESSAGE_ID = 500;

/** A Message-ID the way it is compared: no angle brackets, no spaces, lower case. */
export function cleanMessageId(id: string): string {
  const clean = id
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/^<|>$/g, '')
    .trim()
    .toLowerCase();
  if (clean.length <= MAX_MESSAGE_ID) return clean;
  // Too long for the database's index: a fingerprint stands for it, on both sides of a match.
  return `${createHash('sha256').update(clean).digest('hex')}@long-id.invalid`;
}

/** The IDs in a References or In-Reply-To header, oldest first. */
export function parseIdList(header: string | null | undefined): string[] {
  if (!header) return [];
  return (header.match(/<[^<>\s]+>/g) ?? header.split(/\s+/))
    .map(cleanMessageId)
    .filter((id) => id.length > 0);
}

/**
 * The ticket reference in a subject written as [261210-0001] (or the older [T-1042]). Only the
 * square-bracket form counts, so a number in ordinary words is never taken for a ticket.
 */
export function subjectReference(subject: string): Reference | null {
  for (const match of subject.matchAll(/\[([^\]]{3,20})\]/g)) {
    const ref = parseReference(match[1]!);
    if (ref && ref.prefix === 'T') return ref;
  }
  return null;
}

/**
 * The subject an email about a ticket carries: the ticket's own reference once at the front.
 * Any ticket reference already typed or quoted in it ("[261210-0001]", an older "[T-1042]", or a
 * pasted second one) is taken out first, so a subject never shows two numbers; reply prefixes
 * (Re:, Fw:) go too, so every email about the ticket has the same subject and mail apps group them.
 */
export function ticketSubject(reference: string, subject: string): string {
  let base = subject;
  for (;;) {
    const before = base;
    base = base
      .replace(/\[([^\]]{3,20})\]/g, (whole, inner: string) =>
        parseReference(inner)?.prefix === 'T' ? ' ' : whole,
      )
      .replace(/^\s*(?:(?:re|fw|fwd)\s*:\s*)+/i, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (base === before) break;
  }
  return `[${reference}] ${base || '(no subject)'}`;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code =
        body[1]!.toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : Number(body.slice(1));
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/**
 * The most of an email's plain text or HTML that is read at all. Far more than any real message,
 * and small enough that no email can keep the server busy.
 */
export const MAX_TEXT_IN = 500_000;
export const MAX_HTML_IN = 1_500_000;

/** Elements whose content is not text the sender wrote. */
const SKIPPED_ELEMENTS = new Set([
  'script',
  'style',
  'head',
  'title',
  'template',
  'noscript',
  'object',
  'embed',
  'iframe',
]);
const BLOCK_ELEMENTS = new Set([
  'p',
  'div',
  'tr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'table',
  'ul',
  'ol',
]);

/**
 * Takes the tags out of HTML in one pass from left to right. Written as a scan rather than
 * patterns so a hostile email (thousands of unfinished tags or comments) costs no more than
 * an ordinary one of the same size.
 */
function stripTags(html: string): string {
  const out: string[] = [];
  const tagName = /<(\/?)([a-z][a-z0-9]*)/iy;
  /** Elements already found to have no closing tag further on, so it isn't looked for again. */
  const unclosed = new Set<string>();
  let commentsUnclosed = false;
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open === -1) break;
    out.push(html.slice(at, open));
    at = open;
    if (!commentsUnclosed && html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end !== -1) {
        at = end + 3;
        continue;
      }
      commentsUnclosed = true;
    }
    const close = html.indexOf('>', open + 1);
    // No tag can follow: the rest is text.
    if (close === -1) break;
    at = close + 1;
    tagName.lastIndex = open;
    const tag = tagName.exec(html);
    if (!tag) continue;
    const name = tag[2]!.toLowerCase();
    if (tag[1]) {
      if (BLOCK_ELEMENTS.has(name)) out.push('\n');
      else if (name === 'td' || name === 'th') out.push('\t');
      continue;
    }
    if (SKIPPED_ELEMENTS.has(name) && !unclosed.has(name)) {
      const end = new RegExp(`</${name}\\s*>`, 'gi');
      end.lastIndex = open + tag[0].length;
      if (end.test(html)) {
        at = end.lastIndex;
        continue;
      }
      unclosed.add(name);
    }
    if (name === 'br') out.push('\n');
    else if (name === 'li') out.push('\n- ');
  }
  out.push(html.slice(at));
  return out.join('');
}

/**
 * Turns an HTML email into plain text. This is how incoming HTML is made safe: nothing of the
 * HTML (scripts, styles, links, forms, pictures) is kept or ever shown; only its text is.
 */
export function htmlToText(html: string): string {
  return normaliseText(decodeEntities(stripTags(html.slice(0, MAX_HTML_IN))));
}

/** Control characters and the invisible marks used to disguise text (zero-width, direction overrides). */
const HIDDEN_CHARACTERS = new RegExp(
  // eslint-disable-next-line no-control-regex
  '[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069]',
  'g',
);

/** A line without the spaces and tabs at its end (a pattern for this is slow on long runs). */
function trimLineEnd(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--;
  return end === line.length ? line : line.slice(0, end);
}

/** Plain text with the line endings, trailing spaces and long blank runs tidied. */
export function normaliseText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(HIDDEN_CHARACTERS, '')
    .split('\n')
    .map(trimLineEnd)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The email's text: its plain-text part, or its HTML turned into text. */
export function bodyText(mail: Pick<InboundMail, 'text' | 'html'>): string {
  const plain = mail.text?.slice(0, MAX_TEXT_IN);
  const text = plain?.trim() ? normaliseText(plain) : '';
  if (text) return text;
  return mail.html ? htmlToText(mail.html) : '';
}

// Quoted-reply markers in English, Afrikaans, German, French and Spanish. Each pattern is
// anchored and bounded so a hostile email can't make the matching slow.
const LEAD_IN = /^(on|op|am|le|el) .{5,200}$/i;
const WROTE_END = /(wrote|het .{1,100}geskryf|schrieb(?: .{1,100})?|a [ée]crit|escribi[óo])\s?:$/i;
const HEADER_FROM = /^(from|van|von|de)\s?:\s/i;
const HEADER_SENT = /^(sent|date|gestuur|datum|gesendet|envoy[ée]|enviado|fecha)\s?:\s/im;
const HEADER_TO = /^(to|subject|aan|onderwerp|an|betreff|[àa]|objet|para|asunto)\s?:\s/im;
const ORIGINAL_LINE =
  /^-{2,}\s*(original|forwarded|oorspronklike|ursprüngliche|weitergeleitete|message d'origine|mensaje original)(?: message| boodskap| nachricht)?\s*-{2,}$/i;

/**
 * Drops the earlier conversation an email quotes below the new text, so a reply shows only
 * what the person wrote. Never returns an empty text: if nothing is left, the whole text is kept.
 */
export function withoutQuotedReply(text: string): string {
  const lines = text.split('\n');
  // Where the run of quoted (or blank) lines at the very end begins, found once.
  let quoteTail = lines.length;
  while (quoteTail > 0) {
    const line = lines[quoteTail - 1]!.trim();
    if (line && !line.startsWith('>')) break;
    quoteTail--;
  }
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim();
    const next = lines[i + 1]?.trim() ?? '';
    let quoted: boolean;
    if (line.startsWith('>')) {
      // A block of quoted lines that runs to the end.
      quoted = i >= quoteTail;
    } else if (LEAD_IN.test(line)) {
      // "On Mon, 1 Jan 2026 at 10:00, Name <a@b.c> wrote:" and its Afrikaans, German, French
      // and Spanish forms, sometimes wrapped over two lines.
      quoted = WROTE_END.test(line) || (WROTE_END.test(next) && !WROTE_END.test(line));
    } else if (HEADER_FROM.test(line)) {
      // The Outlook header block: From:, then Sent:/Date: and To:/Subject: within a few lines.
      const block = lines.slice(i + 1, i + 6).join('\n');
      quoted = HEADER_SENT.test(block) && HEADER_TO.test(block);
    } else {
      quoted = ORIGINAL_LINE.test(line) || /^_{10,}$/.test(line);
    }
    if (!quoted) continue;
    const kept = lines.slice(0, i).join('\n').trim();
    return kept || text;
  }
  return text;
}

export type IgnoredReason = 'auto_reply' | 'bounce';

const AUTO_SUBJECT =
  /^\s*(automatic reply|auto(?:matic)?[- ]?reply|autoreply|auto:|out of office|out-of-office|abwesenheit)/i;
const BOUNCE_SUBJECT =
  /^\s*(undeliverable|undelivered mail|delivery status notification|delivery has failed|mail delivery (?:failed|failure|system)|returned mail|failure notice|mail failure)/i;
const BOUNCE_SENDER = /^(mailer-daemon|postmaster|mail-daemon)@/i;

/**
 * Whether an email was written by a machine rather than a person: out-of-office answers, bulk
 * mail and delivery failures. Such mail never makes a ticket and never gets an answer, so two
 * robots can't keep each other talking.
 */
export function ignoredReason(mail: InboundMail): IgnoredReason | null {
  const h = mail.headers;
  const contentType = (h['content-type'] ?? '').toLowerCase();
  if (
    BOUNCE_SENDER.test(mail.from.address) ||
    BOUNCE_SUBJECT.test(mail.subject) ||
    contentType.includes('multipart/report') ||
    contentType.includes('delivery-status') ||
    (h['return-path'] ?? '').replace(/\s/g, '') === '<>'
  ) {
    return 'bounce';
  }
  const autoSubmitted = (h['auto-submitted'] ?? '').trim().toLowerCase();
  const precedence = (h['precedence'] ?? '').trim().toLowerCase();
  const suppress = (h['x-auto-response-suppress'] ?? '').toLowerCase();
  if (
    (autoSubmitted && autoSubmitted !== 'no') ||
    ['bulk', 'junk', 'list', 'auto_reply'].includes(precedence) ||
    /\b(all|oof|autoreply)\b/.test(suppress) ||
    'x-autoreply' in h ||
    'x-autorespond' in h ||
    'list-id' in h ||
    AUTO_SUBJECT.test(mail.subject)
  ) {
    return 'auto_reply';
  }
  return null;
}

/** Whether an address or its domain is on the block list (patterns: a@b.c or @b.c). */
export function isBlocked(address: string, patterns: readonly string[]): boolean {
  const lower = address.trim().toLowerCase();
  const domain = lower.slice(lower.lastIndexOf('@'));
  return patterns.some((p) => {
    const pattern = p.trim().toLowerCase();
    return pattern === lower || (pattern.startsWith('@') && pattern === domain);
  });
}

/** Tidies what an admin types into a block pattern: "a@b.c", "@b.c" or "b.c"; null if not valid. */
export function normaliseBlockPattern(input: string): string | null {
  const text = input
    .trim()
    .toLowerCase()
    .replace(/^mailto:/, '');
  if (/^[^\s@<>]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(text)) return text;
  const domain = text.replace(/^@/, '');
  return /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain) ? `@${domain}` : null;
}

/** Fills {{placeholders}} in an editable email template. Unknown ones are left as typed. */
export function renderTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (whole, key: string) => {
    const value = values[key.toLowerCase()];
    return value === undefined ? whole : value;
  });
}

/** The placeholders an email template may use. */
export const TEMPLATE_PLACEHOLDERS = ['ticket', 'customer', 'subject', 'agent'] as const;

/** The placeholders a closing note may use. */
export const CLOSING_PLACEHOLDERS = [...TEMPLATE_PLACEHOLDERS, 'feedback_link'] as const;

/** A usable email address (loose on purpose: the mail system decides in the end). */
export function isEmailAddress(value: string): boolean {
  // Length first: the pattern is only quick on something address-sized.
  return value.length <= 254 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(value);
}
