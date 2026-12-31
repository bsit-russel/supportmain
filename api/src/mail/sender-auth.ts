/**
 * Whether the mail provider could confirm that an email really comes from the domain in its
 * From line. Anyone can type any From address, so only a confirmed email may be added to an
 * existing ticket or bring other people onto one.
 *
 * The answer comes from the Authentication-Results header the provider puts at the top of
 * every email it receives from outside (SPF, DKIM and DMARC). Only the topmost one counts:
 * anything below it may have been typed by the sender.
 */

/** A header longer than this is not read (real ones are a few hundred characters). */
const MAX_HEADER = 10_000;

/**
 * The header's results, one string per method: comments in brackets are left out, and a
 * semicolon inside quotes or a comment doesn't split.
 */
function resultParts(header: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < header.length; i++) {
    const char = header[i]!;
    if (char === '\\') {
      if (depth === 0) current += char + (header[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (quoted) {
      if (char === '"') quoted = false;
      if (depth === 0) current += char;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')' && depth > 0) {
      depth -= 1;
    } else if (char === '"') {
      quoted = true;
      if (depth === 0) current += char;
    } else if (depth === 0) {
      if (char === ';') {
        parts.push(current);
        current = '';
      } else {
        current += char;
      }
    }
  }
  parts.push(current);
  return parts.map((p) => p.trim().toLowerCase()).filter(Boolean);
}

interface MethodResult {
  method: string;
  result: string;
  properties: Map<string, string>;
}

function methodResult(part: string): MethodResult | null {
  const tokens = part.split(/\s+/);
  const first = /^(spf|dkim|dmarc|compauth)=([a-z]+)$/.exec(tokens[0] ?? '');
  if (!first) return null;
  const properties = new Map<string, string>();
  for (const token of tokens.slice(1)) {
    const equals = token.indexOf('=');
    if (equals < 1) continue;
    const key = token.slice(0, equals);
    if (!properties.has(key)) properties.set(key, token.slice(equals + 1));
  }
  return { method: first[1]!, result: first[2]!, properties };
}

/** The domain of "@example.com", "user@example.com" or "example.com". */
const domainPart = (value: string | undefined): string =>
  (value ?? '').slice((value ?? '').lastIndexOf('@') + 1).replace(/\.$/, '');

/** The same domain, or one inside the other (mail.example.com signs for example.com). */
function aligned(signed: string | undefined, from: string): boolean {
  const domain = domainPart(signed);
  if (!domain.includes('.')) return false;
  return domain === from || domain.endsWith(`.${from}`) || from.endsWith(`.${domain}`);
}

export interface SenderCheck {
  provider: 'google' | 'microsoft';
  /** The address SupportMain read from the From line. */
  from: string;
  /** The topmost Authentication-Results header, if the email has one. */
  results: string | undefined;
  /** Microsoft's own mark on mail sent from inside the same organisation. */
  authAs?: string;
}

export function senderVerified(check: SenderCheck): boolean {
  const from = domainPart(check.from.trim().toLowerCase());
  if (!from) return false;
  // Exchange removes this header from anything that arrives from outside.
  if (check.provider === 'microsoft' && check.authAs?.trim().toLowerCase() === 'internal') {
    return true;
  }
  const header = check.results ?? '';
  if (!header || header.length > MAX_HEADER) return false;
  const parts = resultParts(header);
  // Gmail signs its own results with its name; without it the header is the sender's own.
  if (check.provider === 'google' && parts[0]?.split(/\s+/)[0] !== 'mx.google.com') return false;
  const all = parts.map(methodResult).filter((r): r is MethodResult => r !== null);
  const of = (method: string) => all.filter((r) => r.method === method);

  // DMARC speaks about the From line itself, so where there is an answer it decides.
  const dmarc = of('dmarc').filter((r) => ['pass', 'bestguesspass', 'fail'].includes(r.result));
  if (dmarc.length > 0) {
    return dmarc.every(
      (r) => r.result !== 'fail' && aligned(r.properties.get('header.from'), from),
    );
  }
  // The domain publishes no DMARC rule: a signature or sending server of that same domain.
  if (
    of('dkim').some(
      (r) =>
        r.result === 'pass' &&
        aligned(r.properties.get('header.d') ?? r.properties.get('header.i'), from),
    ) ||
    of('spf').some((r) => r.result === 'pass' && aligned(r.properties.get('smtp.mailfrom'), from))
  ) {
    return true;
  }
  // Microsoft's own verdict; reasons starting with 1 mean the sender was authenticated.
  return (
    check.provider === 'microsoft' &&
    of('compauth').some(
      (r) => r.result === 'pass' && (r.properties.get('reason') ?? '').startsWith('1'),
    ) &&
    of('compauth').every((r) => r.result === 'pass')
  );
}
