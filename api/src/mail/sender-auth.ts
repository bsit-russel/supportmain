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
 * The header's results, each as its words, with comments in brackets left out. Semicolons,
 * spaces and brackets inside quotes don't count. Parts of the header come from the sender
 * (their domain names and addresses), so anything that isn't laid out the way a provider
 * writes it (an unclosed quote or bracket, a bracket in the middle of a word) returns null
 * and the whole header is distrusted.
 */
function resultParts(header: string): string[][] | null {
  const parts: string[][] = [[]];
  let word = '';
  let depth = 0;
  let quoted = false;
  const endWord = () => {
    if (word) parts[parts.length - 1]!.push(word.toLowerCase());
    word = '';
  };
  const boundary = (char: string | undefined) => char === undefined || /[\s;()]/.test(char);
  for (let i = 0; i < header.length; i++) {
    const char = header[i]!;
    if (char === '\\') {
      if (depth === 0) word += char + (header[i + 1] ?? '');
      i += 1;
    } else if (quoted) {
      if (char === '"') quoted = false;
      if (depth === 0) word += char;
    } else if (char === '"') {
      quoted = true;
      if (depth === 0) word += char;
    } else if (char === '(') {
      if (depth === 0) {
        if (!boundary(header[i - 1])) return null;
        endWord();
      }
      depth += 1;
    } else if (char === ')') {
      if (depth === 0) return null;
      depth -= 1;
      if (depth === 0 && !boundary(header[i + 1])) return null;
    } else if (depth === 0) {
      if (char === ';') {
        endWord();
        parts.push([]);
      } else if (/\s/.test(char)) {
        endWord();
      } else {
        word += char;
      }
    }
  }
  if (quoted || depth !== 0) return null;
  endWord();
  return parts.filter((p) => p.length > 0);
}

interface MethodResult {
  method: string;
  result: string;
  properties: Map<string, string>;
}

function methodResult(words: readonly string[]): MethodResult | null {
  const first = /^(spf|dkim|dmarc|compauth)=([a-z]+)$/.exec(words[0] ?? '');
  if (!first) return null;
  const properties = new Map<string, string>();
  for (const word of words.slice(1)) {
    const equals = word.indexOf('=');
    if (equals < 1) continue;
    const key = word.slice(0, equals);
    if (!properties.has(key)) properties.set(key, word.slice(equals + 1));
  }
  return { method: first[1]!, result: first[2]!, properties };
}

/**
 * Microsoft's reasons for compauth=pass that mean the From domain itself was authenticated.
 * The others rest on reverse DNS, a broken signature or a lookup that failed.
 */
const AUTHENTICATED_REASONS = new Set(['100', '101', '102', '109', '111', '115']);

/** The domain of "@example.com", "user@example.com" or "example.com". */
const domainPart = (value: string | undefined): string => {
  const domain = (value ?? '').slice((value ?? '').lastIndexOf('@') + 1).replace(/\.$/, '');
  // Only an ordinary domain name: nothing that could be read two ways.
  return /^[\p{L}\p{N}_.-]+$/u.test(domain) ? domain : '';
};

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
  if (!parts) return false;
  // Gmail signs its own results with its name; without it the header is the sender's own.
  if (check.provider === 'google' && parts[0]?.[0]?.toLowerCase() !== 'mx.google.com') return false;
  const all = parts.map(methodResult).filter((r): r is MethodResult => r !== null);
  const of = (method: string) => all.filter((r) => r.method === method);

  const dmarc = of('dmarc');
  // A verdict about some other From domain than the one we read means we read it differently.
  if (
    dmarc.some(
      (r) => r.properties.has('header.from') && !aligned(r.properties.get('header.from'), from),
    )
  ) {
    return false;
  }
  const compauth = of('compauth');
  if (check.provider === 'microsoft' && compauth.some((r) => r.result === 'fail')) return false;
  // DMARC speaks about the From line itself, so where there is an answer it decides.
  const decided = dmarc.filter((r) => ['pass', 'bestguesspass', 'fail'].includes(r.result));
  if (decided.length > 0) {
    return decided.every((r) => r.result !== 'fail' && r.properties.has('header.from'));
  }
  // The domain publishes no DMARC rule: a signature or sending server of that same domain.
  // Gmail names the signer in header.i, Microsoft in header.d.
  const signer = check.provider === 'google' ? 'header.i' : 'header.d';
  if (
    of('dkim').some((r) => r.result === 'pass' && aligned(r.properties.get(signer), from)) ||
    of('spf').some((r) => r.result === 'pass' && aligned(r.properties.get('smtp.mailfrom'), from))
  ) {
    return true;
  }
  return (
    check.provider === 'microsoft' &&
    compauth.some(
      (r) => r.result === 'pass' && AUTHENTICATED_REASONS.has(r.properties.get('reason') ?? ''),
    )
  );
}
