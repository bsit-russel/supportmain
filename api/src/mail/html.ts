import sanitizeHtml from 'sanitize-html';
import { htmlToText } from './parse';

/** The most a stored signature may be once cleaned, inline pictures included. */
export const MAX_SIGNATURE_CHARS = 45_000;

/** A font-family stack that is safe to place inside a style attribute. */
export type FontStack = string;

const TAGS = [
  'a',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'sub',
  'sup',
  'br',
  'hr',
  'p',
  'div',
  'span',
  'font',
  'center',
  'blockquote',
  'pre',
  'code',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'colgroup',
  'col',
  'img',
];

const COLOUR =
  /^(#[0-9a-f]{3,8}|rgba?\(\s*[\d.\s,%/]+\)|hsla?\(\s*[\d.\s,%/deg]+\)|[a-z]{3,30}|transparent)$/i;
const LENGTH = /^-?[\d.]+(px|pt|em|rem|%|cm|mm|in)?$/i;
const LENGTHS =
  /^(-?[\d.]+(px|pt|em|rem|%|cm|mm|in)?|auto)(\s+(-?[\d.]+(px|pt|em|rem|%|cm|mm|in)?|auto)){0,3}$/i;
const FONT_FAMILY = /^[a-z0-9 ,'"._-]{1,200}$/i;
const BORDER = /^[a-z0-9 .#(),%-]{1,100}$/i;

const STYLES: Record<string, RegExp[]> = {
  color: [COLOUR],
  'background-color': [COLOUR],
  background: [COLOUR],
  'font-family': [FONT_FAMILY],
  'font-size': [LENGTH, /^(xx-small|x-small|small|medium|large|x-large|xx-large)$/i],
  'font-weight': [/^(normal|bold|bolder|lighter|[1-9]00)$/i],
  'font-style': [/^(normal|italic|oblique)$/i],
  'text-decoration': [/^(none|underline|line-through)( (solid|none))?$/i],
  'text-align': [/^(left|right|center|justify)$/i],
  'vertical-align': [/^(top|middle|bottom|baseline|sub|super)$/i],
  // Never `none`: nothing in a signature or a customer's email may be hidden.
  display: [/^(block|inline|inline-block|table|table-cell)$/i],
  'line-height': [LENGTH, /^(normal|[\d.]+)$/i],
  'white-space': [/^(normal|nowrap|pre|pre-wrap)$/i],
  margin: [LENGTHS],
  'margin-top': [LENGTH],
  'margin-right': [LENGTH],
  'margin-bottom': [LENGTH],
  'margin-left': [LENGTH],
  padding: [LENGTHS],
  'padding-top': [LENGTH],
  'padding-right': [LENGTH],
  'padding-bottom': [LENGTH],
  'padding-left': [LENGTH],
  width: [LENGTH, /^auto$/i],
  height: [LENGTH, /^auto$/i],
  'max-width': [LENGTH],
  border: [BORDER],
  'border-top': [BORDER],
  'border-right': [BORDER],
  'border-bottom': [BORDER],
  'border-left': [BORDER],
  'border-collapse': [/^(collapse|separate)$/i],
  'border-color': [COLOUR],
  'border-width': [LENGTHS],
  'border-style': [/^(none|solid|dashed|dotted|double)( (none|solid|dashed|dotted|double)){0,3}$/i],
};

const IMAGE_DATA = /^data:image\/(png|jpe?g|gif);base64,[a-z0-9+/=\s]+$/i;

/**
 * Cleans an HTML signature (pasted from Outlook, say) so it is safe to store, show and send:
 * only formatting tags, links, tables and pictures survive. Scripts, styles sheets, forms,
 * event handlers and unsafe addresses are removed. Pictures may be web addresses or small
 * inline PNG, JPEG or GIF data.
 */
export function sanitiseSignature(html: string): string {
  const tidy = cleanHtml(html);
  // What blockPictures adds doesn't count, so a signature that fitted once still fits.
  if (unblockPictures(tidy).length > MAX_SIGNATURE_CHARS) {
    throw new RangeError('The signature is too large. Use smaller pictures, or link to them.');
  }
  // Cleaned once more, so nothing leaves here that the cleaner has not seen.
  return cleanHtml(blockPictures(tidy));
}

/** A cell holding one picture and nothing else, the picture optionally inside a link. */
const PICTURE_CELL =
  /(<td\b[^>]*>)(\s*(?:<a\b[^>]*>\s*)?)(<img\b[^>]*>)(?=\s*(?:<\/a>\s*)?<\/td>)/g;

/**
 * One attribute of cleaned HTML. Matching them one after another steps over each quoted value,
 * so text inside an `alt` or `title` can never be taken for an attribute.
 */
const ATTRIBUTE = /\s([^\s"'/<>=]+)(?:="([^"]*)")?/g;

function attributesOf(tag: string): Map<string, string> {
  return new Map(Array.from(tag.matchAll(ATTRIBUTE), (match) => [match[1]!, match[2] ?? '']));
}

/** Changes the style of each picture that is alone in a font-size:0 cell. */
function restylePictures(
  html: string,
  restyle: (style: string, cell: Map<string, string>) => string,
): string {
  return html.replace(PICTURE_CELL, (whole, cell: string, before: string, img: string) => {
    const cellAttributes = attributesOf(cell);
    const cellStyle = cellAttributes.get('style') ?? '';
    if (!/(?:^|;)\s*font-size:\s*0(?:px|pt|em|%)?\s*(?:;|$)/i.test(cellStyle)) return whole;
    const attributes = attributesOf(img);
    const style = attributes.get('style') ?? '';
    const next = restyle(style, cellAttributes);
    if (next === style) return whole;
    if (next) attributes.set('style', next);
    else attributes.delete('style');
    const written = Array.from(attributes, ([name, value]) => ` ${name}="${value}"`).join('');
    return `${cell}${before}<img${written} />`;
  });
}

/**
 * Signature tables give a picture's cell no font size and the picture's height as line height.
 * That only works when the picture is a block: left on the text line, mail apps such as Gmail
 * make the row about half as tall again. Signatures saved before `display` was kept lost it,
 * so it is put back here, on already cleaned HTML.
 */
function blockPictures(html: string): string {
  return restylePictures(html, (style, cell) => {
    if (/(?:^|;)\s*display:/i.test(style)) return style;
    // A block picture ignores the cell's text alignment, so its margins have to do it.
    const align = (
      cell.get('align') ??
      /(?:^|;)\s*text-align:\s*(center|right)/i.exec(cell.get('style') ?? '')?.[1] ??
      ''
    ).toLowerCase();
    const margin = /(?:^|;)\s*margin/i.test(style)
      ? ''
      : align === 'center'
        ? ';margin:0 auto'
        : align === 'right'
          ? ';margin:0 0 0 auto'
          : '';
    return `${style ? `${style.replace(/;\s*$/, '')};` : ''}display:block${margin}`;
  });
}

/** Takes off what blockPictures adds, for measuring a signature against the size limit. */
function unblockPictures(html: string): string {
  return restylePictures(html, (style) =>
    style.replace(/(?:^|;)display:block(?:;margin:0(?: 0 0)? auto)?$/, ''),
  );
}

/** The most a stored customer email may be once cleaned (the text copy is always kept). */
export const MAX_MAIL_HTML_CHARS = 400_000;

/**
 * Cleans the HTML of a customer's email for showing to agents. Same allow-list as signatures.
 * Returns null when it is too large to keep (the plain text is still there).
 */
export function sanitiseMailHtml(html: string): string | null {
  let tidy = cleanHtml(html);
  if (tidy.length > MAX_MAIL_HTML_CHARS) {
    // Keep the formatting and lose the embedded pictures before giving up on the HTML.
    tidy = tidy.replace(/<img\b[^>]*\bsrc="data:[^"]*"[^>]*>/gi, '<p>[picture not kept]</p>');
  }
  if (!tidy || tidy.length > MAX_MAIL_HTML_CHARS) return null;
  return tidy;
}

function cleanHtml(html: string): string {
  const clean = sanitizeHtml(html, {
    allowedTags: TAGS,
    allowedAttributes: {
      '*': ['style', 'align', 'valign', 'dir'],
      a: ['href', 'title'],
      img: ['src', 'alt', 'width', 'height', 'title'],
      font: ['color', 'face', 'size'],
      table: ['border', 'cellpadding', 'cellspacing', 'width', 'bgcolor'],
      td: ['colspan', 'rowspan', 'width', 'height', 'bgcolor', 'nowrap'],
      th: ['colspan', 'rowspan', 'width', 'height', 'bgcolor', 'nowrap'],
      col: ['width', 'span'],
    },
    allowedStyles: { '*': STYLES },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowedSchemesByTag: { img: ['http', 'https', 'data'] },
    allowedSchemesAppliedToAttributes: ['href', 'src'],
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    transformTags: {
      a: (tag, attribs) => ({
        tagName: tag,
        attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer' },
      }),
      img: (tag, attribs) => {
        const src = attribs.src ?? '';
        const ok = /^data:/i.test(src) ? IMAGE_DATA.test(src) : /^https?:\/\//i.test(src);
        const next = { ...attribs };
        if (!ok) delete next.src;
        return { tagName: tag, attribs: next };
      },
    },
    exclusiveFilter: (frame) => frame.tag === 'img' && !frame.attribs.src,
  });
  return clean.trim();
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** A stored signature or template as HTML. Always cleaned again, whatever put it there. */
export function signatureHtml(value: string | null): string {
  const text = value?.trim();
  if (!text) return '';
  try {
    return sanitiseSignature(text);
  } catch {
    return '';
  }
}

/** Cleans HTML again after placeholders were filled in, keeping it as it is if it is too big. */
function cleanAgain(html: string): string {
  try {
    return sanitiseSignature(html);
  } catch {
    return html;
  }
}

/** The sender's name as it is shown on the greeting: first name and the initial of the last. */
export function agentName(displayName: string): string {
  const words = displayName.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  if (words.length === 1) return words[0]!;
  return `${words[0]} ${[...words[words.length - 1]!][0]!.toUpperCase()}`;
}

/** Makes the font-family value for a font: its own name, a close system font, a generic. */
export function fontStack(name: string, style: string): FontStack {
  const family = name.replace(/[^A-Za-z0-9 ._-]/g, '').trim();
  const [system, generic] =
    style === 'mono'
      ? ["'Courier New'", 'monospace']
      : style === 'serif'
        ? ["'Times New Roman'", 'serif']
        : ['Arial', 'sans-serif'];
  return `'${family}', ${system}, ${generic}`;
}

/** Fills {{agent}} in a signature's HTML (the name is escaped, so it cannot add markup). */
export function fillAgent(html: string, agent: string): string {
  return html.replace(/\{\{\s*agent\s*\}\}/gi, escapeHtml(agent));
}

export interface InlineImage {
  contentId: string;
  contentType: string;
  content: Buffer;
}

/**
 * Mail apps drop pictures that are written into the email as data. Turns them into inline
 * attachments referred to by content ID, which every mail app shows.
 */
export function extractInlineImages(html: string): { html: string; images: InlineImage[] } {
  const images: InlineImage[] = [];
  const out = html.replace(
    /(<img\b[^>]*?\bsrc=")data:image\/(png|jpe?g|gif);base64,([a-z0-9+/=\s]+)(")/gi,
    (_whole, head: string, kind: string, data: string, tail: string) => {
      const contentId = `sig${images.length + 1}-${Math.random().toString(36).slice(2, 10)}@signature`;
      images.push({
        contentId,
        contentType: `image/${kind.toLowerCase().replace('jpg', 'jpeg')}`,
        content: Buffer.from(data.replace(/\s+/g, ''), 'base64'),
      });
      return `${head}cid:${contentId}${tail}`;
    },
  );
  return { html: out, images };
}

/** The signature as it goes under a reply: {{agent}} filled in, or the name above it if unused. */
export function signatureBlock(signature: string, agent: string): string {
  // A signature that doesn't use {{agent}} still gets the agent's name above it.
  const name = agent ? `<div>${escapeHtml(agent)}</div>` : '';
  const withName = !signature
    ? name
    : /\{\{\s*agent\s*\}\}/i.test(signature)
      ? signature
      : `${name}${signature}`;
  return withName ? cleanAgain(fillAgent(withName, agent)) : '';
}

/**
 * Cuts the quoted earlier mail off the end of an email's HTML, at the first marker the common
 * mail apps leave. Returns the HTML as it was when there is no marker.
 */
export function trimQuotedHtml(html: string): string {
  // Each pattern runs only if its tell-tale word is there, and its gaps are bounded, so a
  // hostile email full of unfinished tags can't make the matching slow.
  const lower = html.toLowerCase();
  const markers: [string, RegExp][] = [
    ['gmail_quote', /<div[^>]{0,200}?class="[^"]{0,200}\bgmail_quote\b/i],
    ['type="cite"', /<blockquote[^>]{0,200}type="cite"/i],
    ['appendonsend', /<div[^>]{0,200}id="appendonsend"/i],
    ['divrplyfwdmsg', /<div[^>]{0,200}id="divRplyFwdMsg"/i],
    ['inline-block', /<hr[^>]{0,200}display:\s*inline-block/i],
    ['yahoo_quoted', /<div[^>]{0,200}?class="[^"]{0,200}\byahoo_quoted\b/i],
    ['moz-cite-prefix', /<div[^>]{0,200}?class="[^"]{0,200}\bmoz-cite-prefix\b/i],
    ['border-top', /<div[^>]{0,200}border-top:\s*solid\s*#(?:E1E1E1|B5C4DF)/i],
    ['mail-editor-reference', /<div[^>]{0,200}id="mail-editor-reference-message-container"/i],
    ['<blockquote', /<blockquote\b/i],
    ['original message', /---\s{0,20}original message\s{0,20}---/i],
    ['oorspronklike', /---\s{0,20}oorspronklike boodskap\s{0,20}---/i],
    ['nachricht', /---\s{0,20}urspr(?:ü|u|&uuml;)ngliche nachricht\s{0,20}---/i],
    ["message d'origine", /---\s{0,20}message d(?:'|&#39;)origine\s{0,20}---/i],
    ['mensaje original', /---\s{0,20}mensaje original\s{0,20}---/i],
  ];
  let cut = -1;
  for (const [word, marker] of markers) {
    if (!lower.includes(word)) continue;
    let at = html.search(marker);
    // A longer line of dashes is cut from its first one (walked back, not matched: a pattern
    // that takes any number of dashes is very slow on a long run of them).
    while (at > 0 && html[at] === '-' && html[at - 1] === '-') at--;
    if (at > 0 && (cut === -1 || at < cut)) cut = at;
  }
  return cut === -1 ? html : html.slice(0, cut);
}

/**
 * The HTML of a public reply: the agent's text in the chosen font, then the signature. The
 * font is named with fall-backs, since a mail app can only use fonts the reader has.
 */
export function replyHtml(input: {
  body: string;
  signature: string;
  agent: string;
  font: FontStack | null;
}): { html: string; text: string } {
  const family = input.font ? `font-family:${input.font};` : '';
  // Mail apps collapse runs of spaces, so keep the typed spacing (indented lists, aligned text).
  const paragraphs = escapeHtml(input.body.trim())
    .replace(/\t/g, '    ')
    .replace(/ {2,}/g, (run) => ` ${'&nbsp;'.repeat(run.length - 1)}`)
    .replace(/\r?\n/g, '<br>');
  const signature = signatureBlock(input.signature, input.agent);
  const html =
    `<div style="${family}font-size:11pt;">` +
    `<div>${paragraphs}</div>` +
    (signature ? `<br><div>${signature}</div>` : '') +
    '</div>';
  const text = [input.body.trim(), signature ? htmlToText(signature) : '']
    .filter(Boolean)
    .join('\n\n');
  return { html, text };
}

/** Wraps ready-made HTML (the automatic reply) in the reply font. */
export function wrapInFont(html: string, font: FontStack | null): string {
  const family = font ? `font-family:${font};` : '';
  return `<div style="${family}font-size:11pt;">${html}</div>`;
}

/** Fills a template's {{placeholders}} in HTML: the values are escaped, so they can't add markup. */
export function renderHtmlTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (whole, key: string) => {
    const value = values[key.toLowerCase()];
    return value === undefined ? whole : escapeHtml(value);
  });
}
