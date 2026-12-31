import { describe, expect, it } from 'vitest';
import type { InboundMail } from './connector';
import {
  bodyText,
  cleanMessageId,
  htmlToText,
  ignoredReason,
  isBlocked,
  normaliseBlockPattern,
  parseIdList,
  renderTemplate,
  subjectReference,
  ticketSubject,
  withoutQuotedReply,
} from './parse';

const mail = (over: Partial<InboundMail> = {}): InboundMail => ({
  providerId: 'p1',
  internetMessageId: '<a@b.c>',
  inReplyTo: null,
  references: [],
  from: { address: 'person@customer.test', name: 'Person' },
  to: [],
  cc: [],
  subject: 'Printer is down',
  text: 'Hello',
  html: null,
  headers: {},
  senderVerified: true,
  receivedAt: new Date(),
  attachments: [],
  ...over,
});

describe('message IDs', () => {
  it('compares them without brackets or case', () => {
    expect(cleanMessageId(' <ABC@Host.Test> ')).toBe('abc@host.test');
    expect(parseIdList('<a@x> <b@x>\r\n <C@X>')).toEqual(['a@x', 'b@x', 'c@x']);
    expect(parseIdList(null)).toEqual([]);
    expect(parseIdList('a@x b@x')).toEqual(['a@x', 'b@x']);
  });
});

describe('ticket numbers in a subject', () => {
  it('reads the bracketed new and old styles', () => {
    expect(subjectReference('Re: [261210-0001] Printer')).toEqual({
      prefix: 'T',
      number: 2612100001,
    });
    expect(subjectReference('FW: [T-1042] Printer')).toEqual({ prefix: 'T', number: 1042 });
  });
  it('ignores numbers that are not in brackets, and task numbers', () => {
    expect(subjectReference('Order 261210-0001 is late')).toBeNull();
    expect(subjectReference('[K-261210-0001] a task')).toBeNull();
    expect(subjectReference('[urgent] help')).toBeNull();
  });
  it('writes the reference once at the front of replies', () => {
    expect(ticketSubject('261210-0001', 'Re: RE: Printer')).toBe('[261210-0001] Printer');
    expect(ticketSubject('261210-0001', 'Re: [261210-0001] Printer')).toBe('[261210-0001] Printer');
    expect(ticketSubject('261210-0001', '  ')).toBe('[261210-0001] (no subject)');
    // A number typed or pasted by a person never doubles up, whichever format or place.
    expect(ticketSubject('261210-0001', 'Printer [261210-0001]')).toBe('[261210-0001] Printer');
    expect(ticketSubject('261210-0001', '[T-1042] Re: [261210-0001] Printer down')).toBe(
      '[261210-0001] Printer down',
    );
    expect(ticketSubject('261210-0001', 'Re: [261210-0002] Printer')).toBe('[261210-0001] Printer');
    expect(ticketSubject('261210-0001', 'Order [urgent] 123')).toBe(
      '[261210-0001] Order [urgent] 123',
    );
    expect(ticketSubject('261210-0001', '[261210-0001]')).toBe('[261210-0001] (no subject)');
  });
});

describe('incoming HTML', () => {
  it('keeps only the text', () => {
    const html =
      '<html><head><style>p{color:red}</style><script>alert(1)</script></head><body>' +
      '<p>Hi <b>team</b>,</p><p>Fax &amp; phone&nbsp;down<br>since 9&#58;00</p>' +
      '<img src="http://evil.test/x.png" onerror="boom()"><a href="javascript:x()">click</a>' +
      '<iframe src="http://evil.test"></iframe><ul><li>one</li><li>two</li></ul></body></html>';
    const text = htmlToText(html);
    expect(text).not.toMatch(/alert|color:red|evil|boom|javascript|<|>/);
    expect(text).toContain('Hi team,');
    expect(text).toContain('Fax & phone down\nsince 9:00');
    expect(text).toContain('- one\n- two');
  });
  it('removes comments and control characters', () => {
    expect(htmlToText('a<!-- <script>x</script> -->b\u0000c‮d')).toBe('abcd');
  });
  it('uses the text part when there is one, else the HTML', () => {
    expect(bodyText({ text: ' plain ', html: '<p>html</p>' })).toBe('plain');
    expect(bodyText({ text: '', html: '<p>html</p>' })).toBe('html');
    expect(bodyText({ text: null, html: null })).toBe('');
  });
});

describe('quoted replies', () => {
  it('cuts at "On ... wrote:"', () => {
    const text =
      'Thanks, fixed.\n\nOn Mon, 1 Jan 2026 at 10:00, Support <s@x.test> wrote:\n> Did it work?\n> Tell us';
    expect(withoutQuotedReply(text)).toBe('Thanks, fixed.');
  });
  it('cuts at a wrapped "On ... wrote:"', () => {
    const text =
      'Yes.\n\nOn Monday, 1 January 2026 at 10:00 Someone Long Name\n<s@x.test> wrote:\n> hi';
    expect(withoutQuotedReply(text)).toBe('Yes.');
  });
  it('cuts at an Outlook header block and the original-message line', () => {
    expect(
      withoutQuotedReply('Ok\n\nFrom: Support\nSent: Monday\nTo: Me\nSubject: Re: x\n\nold'),
    ).toBe('Ok');
    expect(withoutQuotedReply('Ok\n\n-----Original Message-----\nFrom: x')).toBe('Ok');
  });
  it('cuts at the Afrikaans, German, French and Spanish forms', () => {
    const cases = [
      'Dankie.\n\nOp Ma, 1 Jan. 2026 om 10:00 het Support <s@x.test> geskryf:\n> Het dit gewerk?',
      'Danke.\n\nAm Mo., 1. Jan. 2026 um 10:00 schrieb Support <s@x.test>:\n> Hat es geklappt?',
      'Merci.\n\nLe lun. 1 janv. 2026 à 10:00, Support <s@x.test> a écrit :\n> Ça marche ?',
      'Gracias.\n\nEl lun, 1 ene 2026 a las 10:00, Support <s@x.test> escribió:\n> ¿Funcionó?',
    ];
    for (const text of cases) expect(withoutQuotedReply(text)).toBe(text.split('\n')[0]);
  });
  it('cuts at localised header blocks and original-message lines', () => {
    expect(
      withoutQuotedReply(
        'Dankie\n\nVan: Support\nGestuur: Maandag\nAan: My\nOnderwerp: Re: x\n\nou',
      ),
    ).toBe('Dankie');
    expect(
      withoutQuotedReply(
        'Danke\n\nVon: Support\nGesendet: Montag\nAn: Mich\nBetreff: AW: x\n\nalt',
      ),
    ).toBe('Danke');
    expect(withoutQuotedReply("Merci\n\n-----Message d'origine-----\nDe : x")).toBe('Merci');
    expect(withoutQuotedReply('Gracias\n\n-----Mensaje original-----\nDe: x')).toBe('Gracias');
    expect(withoutQuotedReply('Dankie\n\n-----Oorspronklike boodskap-----\nVan: x')).toBe('Dankie');
    expect(withoutQuotedReply('Danke\n\n-----Ursprüngliche Nachricht-----\nVon: x')).toBe('Danke');
  });
  it('cuts a trailing block of > lines', () => {
    expect(withoutQuotedReply('Ok\n> old\n>\n> older')).toBe('Ok');
  });
  it('keeps everything when the cut would leave nothing, or the text is not a reply', () => {
    expect(withoutQuotedReply('> only quote')).toBe('> only quote');
    expect(withoutQuotedReply('From: me\nplease help with the form')).toBe(
      'From: me\nplease help with the form',
    );
    expect(withoutQuotedReply('Line one\nLine two > three')).toBe('Line one\nLine two > three');
  });
});

describe('automatic mail', () => {
  it('spots out-of-office answers and bulk mail', () => {
    expect(ignoredReason(mail({ headers: { 'auto-submitted': 'auto-replied' } }))).toBe(
      'auto_reply',
    );
    expect(ignoredReason(mail({ headers: { precedence: 'bulk' } }))).toBe('auto_reply');
    expect(
      ignoredReason(mail({ headers: { 'x-auto-response-suppress': 'DR, OOF, AutoReply' } })),
    ).toBe('auto_reply');
    expect(ignoredReason(mail({ headers: { 'list-id': '<news.x>' } }))).toBe('auto_reply');
    expect(ignoredReason(mail({ subject: 'Automatic reply: Printer' }))).toBe('auto_reply');
    expect(ignoredReason(mail({ subject: 'Out of Office: back Monday' }))).toBe('auto_reply');
  });
  it('spots delivery failures', () => {
    expect(ignoredReason(mail({ from: { address: 'MAILER-DAEMON@mx.test', name: null } }))).toBe(
      'bounce',
    );
    expect(ignoredReason(mail({ subject: 'Undeliverable: Re: [261210-0001] Printer' }))).toBe(
      'bounce',
    );
    expect(
      ignoredReason(
        mail({ headers: { 'content-type': 'multipart/report; report-type=delivery-status' } }),
      ),
    ).toBe('bounce');
    expect(ignoredReason(mail({ headers: { 'return-path': '<>' } }))).toBe('bounce');
  });
  it('lets ordinary mail through', () => {
    expect(ignoredReason(mail())).toBeNull();
    expect(
      ignoredReason(mail({ headers: { 'auto-submitted': 'no', precedence: 'normal' } })),
    ).toBeNull();
    expect(ignoredReason(mail({ subject: 'Automatic door not closing' }))).toBeNull();
  });
});

describe('block list', () => {
  it('matches an address or a whole domain, in any case', () => {
    expect(isBlocked('Spam@Bad.test', ['spam@bad.test'])).toBe(true);
    expect(isBlocked('anyone@bad.test', ['@bad.test'])).toBe(true);
    expect(isBlocked('anyone@notbad.test', ['@bad.test'])).toBe(false);
    expect(isBlocked('a@sub.bad.test', ['@bad.test'])).toBe(false);
    expect(isBlocked('x@y.test', [])).toBe(false);
  });
  it('tidies what is typed', () => {
    expect(normaliseBlockPattern(' Spam@Bad.test ')).toBe('spam@bad.test');
    expect(normaliseBlockPattern('@Bad.test')).toBe('@bad.test');
    expect(normaliseBlockPattern('bad.test')).toBe('@bad.test');
    expect(normaliseBlockPattern('nonsense')).toBeNull();
    expect(normaliseBlockPattern('a b@c.test')).toBeNull();
  });
});

describe('templates', () => {
  it('fills known placeholders and leaves others', () => {
    expect(
      renderTemplate('Hi {{customer}}, ticket {{ ticket }} ({{other}})', {
        customer: 'Sam',
        ticket: '1',
      }),
    ).toBe('Hi Sam, ticket 1 ({{other}})');
  });
});

describe('what a stranger typed, repeated back', () => {
  it('drops links and line breaks and keeps it short', async () => {
    const { plainEcho } = await import('./outbox');
    expect(plainEcho('Pat\r\nSee http://evil.test/x now www.evil.test')).toBe('Pat See now');
    expect(plainEcho('Win at casino.com today')).toBe('Win at today');
    expect(plainEcho('a'.repeat(300))).toHaveLength(100);
  });
});
