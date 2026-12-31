import { randomBytes } from 'node:crypto';
import type { OutboundAttachment } from './connector';

/** Removes line breaks so a value can never add a header of its own. */
const oneLine = (value: string): string => value.replace(/[\r\n]+/g, ' ').trim();

const isAscii = (value: string): boolean => /^[\x20-\x7e]*$/.test(value);

/** Folds a long header value at its spaces so no line passes about 76 characters (the limit is 998). */
const fold = (name: string, value: string): string => {
  const lines: string[] = [];
  let line = `${name}:`;
  for (const word of value.split(' ')) {
    if (line.length + word.length + 1 > 76 && line.length > name.length + 1) {
      lines.push(line);
      line = ` ${word}`;
    } else {
      line += ` ${word}`;
    }
  }
  lines.push(line);
  return lines.join('\r\n');
};

/** RFC 2047 "encoded words" for a header value that is not plain ASCII (at most 75 characters each). */
export function encodeHeaderText(value: string): string {
  const text = oneLine(value);
  if (isAscii(text)) return text;
  const words: string[] = [];
  let current = '';
  for (const char of text) {
    // 45 bytes of text become 60 base64 characters, which fits in an encoded word.
    if (Buffer.byteLength(current + char) > 45) {
      words.push(current);
      current = '';
    }
    current += char;
  }
  if (current) words.push(current);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join('\r\n ');
}

/** A name as a quoted header parameter, with the RFC 2231 form for non-ASCII names. */
function parameter(name: string, value: string): string {
  const text = oneLine(value);
  const ascii = text.replace(/[^\x20-\x7e]/g, '_').replace(/(["\\])/g, '\\$1');
  return isAscii(text)
    ? `${name}="${ascii}"`
    : `${name}="${ascii}"; ${name}*=UTF-8''${encodeURIComponent(text).replace(/'/g, '%27')}`;
}

const base64Lines = (content: Buffer | string): string =>
  (Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'))
    .toString('base64')
    .replace(/(.{76})/g, '$1\r\n')
    .replace(/\r\n$/, '');

const boundary = (): string => `=_sm_${randomBytes(12).toString('hex')}`;

interface Part {
  headers: string[];
  body: string;
}

const render = (part: Part): string => `${part.headers.join('\r\n')}\r\n\r\n${part.body}`;

function multipart(subtype: string, parts: Part[]): Part {
  const b = boundary();
  return {
    headers: [`Content-Type: multipart/${subtype}; boundary="${b}"`],
    body: parts.map((p) => `--${b}\r\n${render(p)}`).join('\r\n') + `\r\n--${b}--`,
  };
}

function textPart(type: 'plain' | 'html', content: string): Part {
  return {
    headers: [`Content-Type: text/${type}; charset="UTF-8"`, 'Content-Transfer-Encoding: base64'],
    body: base64Lines(content),
  };
}

/** A file's type for the header; email forwarded as a file is not allowed to be encoded, so it goes as a plain file. */
const safeType = (type: string): string => {
  const t = oneLine(type).toLowerCase();
  return !t || t.startsWith('message/') || t.startsWith('multipart/')
    ? 'application/octet-stream'
    : t;
};

function filePart(a: OutboundAttachment): Part {
  const inline = Boolean(a.contentId);
  return {
    headers: [
      `Content-Type: ${safeType(a.contentType)}; ${parameter('name', a.name)}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: ${inline ? 'inline' : 'attachment'}; ${parameter('filename', a.name)}`,
      ...(inline ? [`Content-ID: <${oneLine(a.contentId!).replace(/[<>]/g, '')}>`] : []),
    ],
    body: base64Lines(a.content),
  };
}

export interface MimeInput {
  automatic?: 'auto-generated' | 'auto-replied';
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  html?: string;
  attachments: OutboundAttachment[];
  messageId: string;
  inReplyTo?: string | null;
  references?: string[];
  date?: Date;
}

/**
 * Builds the raw email (RFC 822) that Gmail's send takes: plain text and HTML as alternatives,
 * pictures shown inside the HTML (a signature logo) next to the HTML, other files as
 * attachments. Names and subjects with accents are encoded; line breaks are stripped from
 * every header value so nothing typed can add a header.
 */
export function buildMime(input: MimeInput): string {
  const alternatives = input.html
    ? multipart('alternative', [textPart('plain', input.text), textPart('html', input.html)])
    : textPart('plain', input.text);
  const inlineFiles = input.attachments.filter((a) => a.contentId);
  const files = input.attachments.filter((a) => !a.contentId);
  let body = alternatives;
  if (inlineFiles.length > 0) body = multipart('related', [body, ...inlineFiles.map(filePart)]);
  if (files.length > 0) body = multipart('mixed', [body, ...files.map(filePart)]);

  const headers = [
    `From: ${oneLine(input.from)}`,
    fold('To', input.to.map(oneLine).join(', ')),
    ...(input.cc.length > 0 ? [fold('Cc', input.cc.map(oneLine).join(', '))] : []),
    `Subject: ${encodeHeaderText(input.subject)}`,
    `Date: ${(input.date ?? new Date()).toUTCString()}`,
    `Message-ID: ${oneLine(input.messageId)}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${oneLine(input.inReplyTo)}`] : []),
    ...(input.references && input.references.length > 0
      ? [fold('References', input.references.map(oneLine).join(' '))]
      : []),
    ...(input.automatic
      ? [
          `Auto-Submitted: ${input.automatic}`,
          'X-Auto-Response-Suppress: OOF, AutoReply, DR, RN, NRN',
        ]
      : []),
    'MIME-Version: 1.0',
    ...body.headers,
  ];
  return `${headers.join('\r\n')}\r\n\r\n${body.body}\r\n`;
}
