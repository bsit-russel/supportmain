import { describe, expect, it } from 'vitest';
import {
  MAX_SIGNATURE_CHARS,
  replyHtml,
  sanitiseMailHtml,
  sanitiseSignature,
  signatureBlock,
  signatureHtml,
  trimQuotedHtml,
} from './html';

describe('replyHtml', () => {
  const html = (body: string) => replyHtml({ body, signature: '', agent: '', font: null }).html;

  it('turns each typed line break into one <br>, so a blank line is one blank line', () => {
    expect(html('Hi,\n\nThanks')).toContain('Hi,<br><br>Thanks');
    expect(html('Hi,\r\n\r\nThanks')).toContain('Hi,<br><br>Thanks');
  });

  it('adds no white-space style, which Exchange’s newlines after <br> would turn into extra lines', () => {
    expect(html('a\nb')).not.toContain('white-space');
  });

  it('keeps indentation and runs of spaces, and escapes markup', () => {
    const out = html('list:\n    - one\n  <b>x</b>');
    expect(out).toContain(' &nbsp;&nbsp;&nbsp;- one');
    expect(out).toContain(' &nbsp;&lt;b&gt;x&lt;/b&gt;');
  });
});

describe('customer email HTML', () => {
  it('keeps formatting and links, removes scripts and handlers', () => {
    const out = sanitiseMailHtml(
      '<p onclick="x()"><b>Hi</b> <a href="javascript:alert(1)">bad</a> <a href="https://a.test">ok</a></p><script>1</script><iframe src="https://a.test"></iframe><style>p{}</style>',
    )!;
    expect(out).toContain('<b>Hi</b>');
    expect(out).toContain('href="https://a.test"');
    expect(out).not.toMatch(/javascript|script|iframe|<style|onclick/i);
  });

  it('refuses a huge email rather than throwing', () => {
    expect(sanitiseMailHtml(`<p>${'a'.repeat(500_000)}</p>`)).toBeNull();
  });

  it('cuts quoted history at the first marker', () => {
    expect(trimQuotedHtml('<p>new</p><div class="gmail_quote">old</div>')).toBe('<p>new</p>');
    expect(trimQuotedHtml('<p>new</p><div id="appendonsend"></div><hr>old')).toBe('<p>new</p>');
    expect(trimQuotedHtml('<p>no history</p>')).toBe('<p>no history</p>');
  });
});

describe('quoted HTML trimming is cheap', () => {
  it('handles a huge run of unfinished tags quickly', () => {
    const started = Date.now();
    trimQuotedHtml('<div '.repeat(200_000) + '<hr '.repeat(50_000));
    // Even with the tell-tale words present the bounded matching stays quick.
    trimQuotedHtml('<div '.repeat(200_000) + 'gmail_quote inline-block border-top');
    expect(Date.now() - started).toBeLessThan(3000);
  });
  it('finds the Outlook desktop separator', () => {
    expect(
      trimQuotedHtml('<p>new</p><div style="border:none;border-top:solid #E1E1E1 1.0pt">old</div>'),
    ).toBe('<p>new</p>');
  });
  it('keeps the formatting but drops embedded pictures from an oversized email', () => {
    const big = `<p>Hi</p><img src="data:image/png;base64,${'A'.repeat(450_000)}">`;
    expect(sanitiseMailHtml(big)).toBe('<p>Hi</p><p>[picture not kept]</p>');
  });
});

describe('signature pictures', () => {
  const img = '<img src="https://a.test/x.png" width="16" height="16" />';
  const cell = (inside: string, attrs = 'style="font-size:0;line-height:16px"') =>
    `<table><tr><td ${attrs}>${inside}</td></tr></table>`;

  it('keeps display and border styles, but never hides anything', () => {
    const out = sanitiseSignature(
      '<img src="https://a.test/x.png" style="display:block;border-width:0;border-style:none" /><span style="display:none">x</span>',
    );
    expect(out).toContain('display:block;border-width:0;border-style:none');
    expect(out).not.toContain('display:none');
  });

  it('makes a picture alone in a font-size:0 cell a block, linked or not', () => {
    for (const inside of [img, `<a href="https://a.test">${img}</a>`, `\n  ${img}\n`]) {
      expect(signatureHtml(cell(inside))).toContain('style="display:block"');
    }
    const styled = img.replace(' />', ' style="border-color:currentcolor" />');
    expect(signatureBlock(cell(styled, 'style="font-size:0px"'), '')).toContain(
      'style="border-color:currentcolor;display:block"',
    );
  });

  it('keeps a centred or right-hand picture where it was', () => {
    expect(sanitiseSignature(cell(img, 'align="center" style="font-size:0"'))).toContain(
      'display:block;margin:0 auto',
    );
    expect(sanitiseSignature(cell(img, 'style="font-size:0;text-align:right"'))).toContain(
      'display:block;margin:0 0 0 auto',
    );
  });

  it('leaves other pictures alone', () => {
    const untouched = [
      cell(img, 'style="font-size:12px"'),
      cell(img, 'style="font-size:0.9em"'),
      cell(`Hi ${img}`),
      cell(img + img),
      `<div style="font-size:0">${img}</div>`,
    ];
    for (const html of untouched) expect(sanitiseSignature(html)).not.toContain('display');
    const inline = img.replace(' />', ' style="display:inline" />');
    expect(sanitiseSignature(cell(inline))).not.toContain('display:block');
  });

  it('is the same when cleaned twice, and does not push a full signature over the limit', () => {
    const once = sanitiseSignature(cell(img));
    expect(sanitiseSignature(once)).toBe(once);
    const filler = 'a'.repeat(MAX_SIGNATURE_CHARS - sanitiseSignature(cell(img)).length);
    const full = cell(img) + filler;
    expect(signatureHtml(signatureHtml(full))).toContain('display:block');
  });

  it('never takes text inside an attribute for the style', () => {
    const tricky = img.replace(' />', ' alt="x style=" title="a onerror=alert(1) b" />');
    const out = sanitiseSignature(cell(tricky));
    expect(out).toContain('alt="x style=" title="a onerror=alert(1) b"');
    expect(out).toContain('style="display:block"');
    expect(sanitiseSignature(out)).toBe(out);
  });

  it('keeps a full signature with centred pictures when it is read again', () => {
    const centred = cell(img, 'align="center" style="font-size:0"');
    const room = MAX_SIGNATURE_CHARS - sanitiseSignature(centred).length;
    const full = sanitiseSignature(centred + 'a'.repeat(room));
    expect(signatureHtml(full)).toBe(full);
  });

  it('counts typed text that looks like the added style towards the limit', () => {
    expect(() => sanitiseSignature('display:block'.repeat(5000))).toThrow(RangeError);
  });

  it('does not change a customer email', () => {
    expect(sanitiseMailHtml(cell(img))).not.toContain('display');
  });
});
