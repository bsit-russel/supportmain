import { describe, expect, it } from 'vitest';
import { parseAddressList, plainFromLine } from './gmail-connector';
import { trimQuotedHtml } from './html';
import {
  bodyText,
  cleanMessageId,
  htmlToText,
  isEmailAddress,
  parseIdList,
  withoutQuotedReply,
} from './parse';
import { senderVerified } from './sender-auth';

describe('a hostile email body', () => {
  /** Each of these took from seconds to minutes with the earlier pattern-based clean-up. */
  const bodies: [string, { text: string | null; html: string | null }][] = [
    ['a long run of spaces', { text: `a${' '.repeat(500_000)}x`, html: null }],
    ['unfinished comments', { text: null, html: '<!--'.repeat(200_000) }],
    ['unfinished tags', { text: null, html: '<'.repeat(1_000_000) }],
    ['unfinished list items', { text: null, html: '<li '.repeat(200_000) }],
    ['scripts that never close', { text: null, html: '<script>'.repeat(150_000) }],
    ['closing tags that never end', { text: null, html: `<style>${'</style '.repeat(100_000)}` }],
  ];
  it.each(bodies)('is read quickly: %s', (_name, mail) => {
    const started = performance.now();
    withoutQuotedReply(bodyText(mail));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('is read quickly: many quoted lines followed by one that is not', () => {
    const started = performance.now();
    withoutQuotedReply(`hi\n${'>\n'.repeat(250_000)}x`);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('is read quickly: a very long line of dashes in HTML', () => {
    const started = performance.now();
    const words = "original message oorspronklike nachricht message d'origine mensaje original";
    trimQuotedHtml(`<p>a</p>${'-'.repeat(1_000_000)} ${words}`);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(trimQuotedHtml('<p>New</p>---------- Original Message ----------<p>Old</p>')).toBe(
      '<p>New</p>',
    );
  });

  it('is read quickly: a From line of escaped quotes', () => {
    const started = performance.now();
    expect(plainFromLine([`"${'\\"'.repeat(200_000)}`])).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('keeps a long Message-ID short enough to index', () => {
    const id = `<${'a'.repeat(6000)}@x.test>`;
    expect(cleanMessageId(id).length).toBeLessThan(100);
    expect(parseIdList(id)).toEqual([cleanMessageId(id)]);
  });

  it('is cut to a fixed size', () => {
    expect(bodyText({ text: 'a'.repeat(2_000_000), html: null }).length).toBeLessThanOrEqual(
      500_000,
    );
    const started = performance.now();
    expect(isEmailAddress(`a@${'.'.repeat(200_000)} `)).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('still turns ordinary HTML into the same text', () => {
    expect(
      htmlToText(
        '<html><head><title>t</title></head><body><!-- c --><p>Hi<br/>there</p>' +
          '<ul><li class="a">one</li></ul><table><tr><td>a</td><td>b</td></tr></table>' +
          '<script>alert(1)</script > 1 < 2',
      ),
    ).toBe('Hi\nthere\n\n- one\na\tb\n\n 1 < 2');
  });
});

describe('the From line', () => {
  const trick = '"x\\",victim@customer.com,\\"" <attacker@evil.com>';

  it('is not fooled by an escaped quote', () => {
    expect(parseAddressList(trick).map((a) => a.address)).toEqual(['attacker@evil.com']);
    expect(
      parseAddressList('(victim@customer.com,) <attacker@evil.com>').map((a) => a.address),
    ).toEqual(['attacker@evil.com']);
  });

  it('keeps the address after a bracket that never closes, unconfirmed', () => {
    const header = 'Pat Smith (Acme <pat@acme.test>';
    expect(parseAddressList(header).map((a) => a.address)).toEqual(['pat@acme.test']);
    expect(plainFromLine([header])).toBe(false);
  });

  it('is only plain with exactly one address in the ordinary form', () => {
    expect(plainFromLine(['Pat <pat@acme.test>'])).toBe(true);
    expect(plainFromLine(['pat@acme.test'])).toBe(true);
    expect(plainFromLine(['"Smith, <Pat>" <pat@acme.test>'])).toBe(true);
    expect(plainFromLine([trick])).toBe(true);
    for (const header of [
      'victim@customer.com, <attacker@evil.com>',
      '<victim@customer.com> <attacker@evil.com>',
      'victim@customer.com attacker@evil.com',
      '"unfinished <attacker@evil.com>',
    ]) {
      expect(plainFromLine([header]), header).toBe(false);
    }
    expect(plainFromLine(['a@b.co', 'c@d.co'])).toBe(false);
  });
});

describe('the sender check', () => {
  const google = (results: string | undefined, from = 'pat@acme.test') =>
    senderVerified({ provider: 'google', from, results });
  const microsoft = (results: string | undefined, authAs?: string) =>
    senderVerified({ provider: 'microsoft', from: 'pat@acme.test', results, authAs });

  it('accepts what the provider confirmed for the From domain', () => {
    expect(google('mx.google.com; dmarc=pass (p=REJECT) header.from=acme.test')).toBe(true);
    expect(google('mx.google.com; dkim=pass header.i=@acme.test header.s=a header.b=x')).toBe(true);
    expect(google('mx.google.com; spf=pass (ok) smtp.mailfrom=bounce@mail.acme.test')).toBe(true);
    expect(
      microsoft(
        'spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=acme.test; dkim=none ' +
          '(message not signed) header.d=none;dmarc=bestguesspass action=none ' +
          'header.from=acme.test;compauth=pass reason=109',
      ),
    ).toBe(true);
    expect(microsoft(undefined, 'Internal')).toBe(true);
  });

  it('refuses results that the sender’s own names have bent out of shape', () => {
    const spoof = [
      'mx.google.com; dkim=pass header.i=@acme.test(.evil.test header.s=s; dmarc=fail header.from=acme.test',
      'mx.google.com; spf=pass smtp.mailfrom=acme.test(.evil.test; x=y).evil.test',
      'mx.google.com; dkim=pass header.i="x header.i=@acme.test y"@evil.test',
      'mx.google.com; spf=pass (domain of ") ; dmarc=pass header.from=acme.test ("@evil.test) smtp.mailfrom=evil.test',
      'mx.google.com; dkim=pass header.d=acme.test header.i=@evil.test',
    ];
    for (const results of spoof) expect(google(results), results).toBe(false);
    expect(
      microsoft(
        'dmarc=none header.from=evil.test;dkim=pass header.d=evil.test;compauth=pass reason=100',
      ),
    ).toBe(false);
    expect(microsoft('dmarc=none header.from=acme.test;compauth=pass reason=104')).toBe(false);
    expect(microsoft('dkim=pass header.d=acme.test;compauth=fail reason=000')).toBe(false);
  });

  it('refuses everything else', () => {
    expect(google(undefined)).toBe(false);
    // Not Gmail's own header: the sender could have written it.
    expect(google('evil.example; dmarc=pass header.from=acme.test')).toBe(false);
    expect(google('mx.google.com; dmarc=fail header.from=acme.test')).toBe(false);
    expect(google('mx.google.com; dmarc=pass header.from=evil.test')).toBe(false);
    expect(google('mx.google.com; dkim=pass header.i=@evil.test; spf=none')).toBe(false);
    expect(google('mx.google.com; spf=softfail smtp.mailfrom=pat@acme.test')).toBe(false);
    // A pass hidden in a comment or a quoted address doesn't count.
    expect(google('mx.google.com; spf=none (x; dmarc=pass header.from=acme.test)')).toBe(false);
    expect(
      google('mx.google.com; spf=fail smtp.mailfrom="a; dmarc=pass header.from=acme.test"@e.test'),
    ).toBe(false);
    // DMARC decides when it has an answer, whatever else passed.
    expect(
      google('mx.google.com; spf=pass smtp.mailfrom=acme.test; dmarc=fail header.from=acme.test'),
    ).toBe(false);
    expect(microsoft('compauth=fail reason=000')).toBe(false);
    expect(microsoft('compauth=pass reason=703')).toBe(false);
    expect(microsoft(undefined, 'Anonymous')).toBe(false);
    expect(
      senderVerified({
        provider: 'google',
        from: 'pat@acme.test',
        results: undefined,
        authAs: 'Internal',
      }),
    ).toBe(false);
  });
});
