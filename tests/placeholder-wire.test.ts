// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { assessTranslation } from '@/dom/placeholders';
import { compactPlaceholders, type WirePiece } from '@/dom/placeholder-wire';
import { buildSegment, placeholderIds, type SegmentModel } from '@/dom/segment';

const WHOLE: WirePiece = { first: true, last: true, final: true };
const ARRIVING: WirePiece = { first: true, last: true, final: false };

function segment(html: string): SegmentModel {
  document.body.innerHTML = html;
  const block = document.body.firstElementChild;
  if (!block) throw new Error('missing block');
  const model = buildSegment(block);
  if (!model) throw new Error('no segment');
  return model;
}

describe('placeholder tags a request leaves out', () => {
  it('sends a block that is one link as plain text and wraps the answer', () => {
    const model = segment('<p><a href="/more">Read the full story</a></p>');
    expect(model.source).toBe('<i1>Read the full story</i1>');

    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe('Read the full story');
    expect(wire?.expand('全文を読む', WHOLE)).toBe('<i1>全文を読む</i1>');
  });

  it('keeps one tag of a link inside spans', () => {
    const model = segment(
      '<p><span><b><a href="/item">1 hour ago</a></b></span> | <a href="/c">1 comment</a></p>',
    );
    expect(model.source).toBe('<i3><i2><i1>1 hour ago</i1></i2></i3> | <i4>1 comment</i4>');

    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe('<i1>1 hour ago</i1> | <i4>1 comment</i4>');
    // The model may move the tags; each one takes its wrappers along.
    expect(wire?.expand('<i4>コメント1件</i4> | <i1>1時間前</i1>', WHOLE)).toBe(
      '<i4>コメント1件</i4> | <i3><i2><i1>1時間前</i1></i2></i3>',
    );
  });

  it('drops the wrapper of a line of links and merges the nested ones', () => {
    const model = segment(
      '<div><span><a href="/s">27 points</a> by <a href="/u">frostbyte7</a> ' +
        '<span><a href="/i">1 hour ago</a></span> | <a href="/c">1 comment</a></span></div>',
    );
    expect(model.source).toBe(
      '<i6><i1>27 points</i1> by <i2>frostbyte7</i2> <i4><i3>1 hour ago</i3></i4> | <i5>1 comment</i5></i6>',
    );

    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe(
      '<i1>27 points</i1> by <i2>frostbyte7</i2> <i3>1 hour ago</i3> | <i5>1 comment</i5>',
    );
    const answer = wire?.expand(
      '<i1>27ポイント</i1> by <i2>frostbyte7</i2> <i3>1時間前</i3> | <i5>1コメント</i5>',
      WHOLE,
    );
    expect(answer).toBe(
      '<i6><i1>27ポイント</i1> by <i2>frostbyte7</i2> <i4><i3>1時間前</i3></i4> | <i5>1コメント</i5></i6>',
    );
    expect(assessTranslation(answer ?? '', placeholderIds(model)).ok).toBe(true);
  });

  it('gives the source back for an answer that repeats the request', () => {
    for (const html of [
      '<p><a href="/a">One link</a></p>',
      '<p><em><a href="/a">Nested link</a></em></p>',
      '<p><span>Lead <a href="/a">link</a> and <b><i>deep</i></b> text</span></p>',
      '<p>Start <span><a href="/a">a</a></span> middle <span><span><a href="/b">b</a></span></span> end</p>',
      '<p><span><a href="/a">first</a> <a href="/b">second</a></span></p>',
    ]) {
      const model = segment(html);
      const wire = compactPlaceholders(model.source, model);
      expect(wire, html).not.toBeNull();
      expect(wire?.expand(wire.text, WHOLE), html).toBe(model.source);
      expect(wire?.text.length, html).toBeLessThan(model.source.length);
    }
  });

  it('leaves a sentence alone when every tag marks a part of it', () => {
    const model = segment('<p>Hello <a href="/w">world</a> and <b>friends</b> today.</p>');
    expect(compactPlaceholders(model.source, model)).toBeNull();
  });

  it('keeps the tag of inline code, whose text is not sent to be translated', () => {
    const alone = segment('<p>Run <code>npm install</code></p>');
    expect(compactPlaceholders(alone.source, alone)).toBeNull();

    const whole = segment('<p><code>install the package</code></p>');
    expect(whole.source).toBe('<i1>install the package</i1>');
    expect(compactPlaceholders(whole.source, whole)).toBeNull();

    const linked = segment('<p><a href="/api"><code>fetch()</code></a> returns a promise</p>');
    expect(linked.source).toBe('<i2><i1>fetch()</i1></i2> returns a promise');
    const wire = compactPlaceholders(linked.source, linked);
    expect(wire?.text).toBe('<i1>fetch()</i1> returns a promise');
    expect(wire?.expand('<i1>fetch()</i1> はプロミスを返します', WHOLE)).toBe(
      '<i2><i1>fetch()</i1></i2> はプロミスを返します',
    );
  });

  it('puts the tags back into text that is still arriving', () => {
    const model = segment(
      '<p><span><a href="/item">1 hour ago</a></span> | <a href="/c">1 comment</a></p>',
    );
    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe('<i1>1 hour ago</i1> | <i3>1 comment</i3>');

    expect(wire?.expand('', ARRIVING)).toBe('');
    // A chunk can end inside a tag; that tag waits for its end.
    expect(wire?.expand('<i', ARRIVING)).toBe('<i');
    expect(wire?.expand('<i1>1時', ARRIVING)).toBe('<i2><i1>1時');
    expect(wire?.expand('<i1>1時間前</i1> | <i3', ARRIVING)).toBe(
      '<i2><i1>1時間前</i1></i2> | <i3',
    );
  });

  it('puts the space just inside a wrapper back with it', () => {
    // The untranslated sibling is not in the source, so the link wraps all of it. The space
    // before `PDF` is inside the link.
    const model = segment(
      '<p><a href="/manual">Read the guide </a><span translate="no">PDF</span></p>',
    );
    expect(model.source).toBe('<i1>Read the guide </i1>');

    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe('Read the guide');
    expect(wire?.expand('ガイドを読む', WHOLE)).toBe('<i1>ガイドを読む </i1>');
    expect(wire?.expand(' ガイドを読む ', WHOLE)).toBe('<i1>ガイドを読む </i1>');
    expect(wire?.expand('ガイド', ARRIVING)).toBe('<i1>ガイド');
  });

  it('puts the line breaks just inside a wrapper back with it', () => {
    // The source of a `pre-wrap` block keeps its line breaks.
    const model = segment('<p><a href="/a">First line. Second line.</a></p>');
    const wire = compactPlaceholders('<i1>\nFirst line.\nSecond line.\n</i1>', model);
    expect(wire?.text).toBe('First line.\nSecond line.');
    expect(wire?.expand('1 行目。\n2 行目。', WHOLE)).toBe('<i1>\n1 行目。\n2 行目。\n</i1>');
    // Cut into two pieces: the leading break goes with the first, the trailing one with the last.
    expect(wire?.expand('1 行目。', { first: true, last: false, final: true })).toBe(
      '<i1>\n1 行目。',
    );
    expect(wire?.expand('2 行目。', { first: false, last: true, final: true })).toBe(
      '2 行目。\n</i1>',
    );
  });

  it('opens the wrapper with the first text and closes it on the last whole piece', () => {
    const model = segment('<p><a href="/long">First sentence. Second sentence.</a></p>');
    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe('First sentence. Second sentence.');

    expect(wire?.expand('', ARRIVING)).toBe('');
    expect(wire?.expand(' 最初', ARRIVING)).toBe('<i1>最初');
    expect(wire?.expand(' 最初の文。 ', WHOLE)).toBe('<i1>最初の文。</i1>');
    // Cut into two pieces: the wrapper opens on the first and closes on the second.
    expect(wire?.expand('最初の文。', { first: true, last: false, final: true })).toBe(
      '<i1>最初の文。',
    );
    expect(wire?.expand('次の', { first: false, last: true, final: false })).toBe('次の');
    expect(wire?.expand('次の文。', { first: false, last: true, final: true })).toBe(
      '次の文。</i1>',
    );
    // An empty answer gets no tags back, so it fails the tag check as it did with them.
    expect(wire?.expand('', WHOLE)).toBe('');
    expect(wire?.expand('  ', WHOLE)).toBe('');
    expect(wire?.expand('', { first: true, last: false, final: true })).toBe('');
    expect(wire?.expand('', { first: false, last: true, final: true })).toBe('');
  });

  it('keeps the tag around a long text that has other tags inside', () => {
    // Without the outer tag this text would be cut where it leaves the inner one: `mont`, `h`.
    const long = 'The harbour office logs every crossing. '.repeat(20).trim();
    const model = segment(`<p><b>hours month<a href="/log">${long}</a></b></p>`);
    expect(model.source).toBe(`<i2>hours month<i1>${long}</i1></i2>`);
    expect(compactPlaceholders(model.source, model)).toBeNull();

    // A long text that is plain inside the tag is cut at its sentences like any paragraph.
    const plain = segment(`<p><a href="/log">${long}</a></p>`);
    expect(compactPlaceholders(plain.source, plain)?.text).toBe(long);

    // A short one stays whole either way.
    const short = segment('<p><b>hours month<a href="/log">The log</a></b></p>');
    expect(compactPlaceholders(short.source, short)?.text).toBe('hours month<i1>The log</i1>');
  });

  it('strips the tags it leaves out from a piece cut from the full source', () => {
    const model = segment(
      '<p><span><a href="/a">First link</a></span> and <span><a href="/b">second</a></span>.</p>',
    );
    expect(model.source).toBe('<i2><i1>First link</i1></i2> and <i4><i3>second</i3></i4>.');

    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe('<i1>First link</i1> and <i3>second</i3>.');
    expect(wire?.strip('<i2><i1>First link</i1></i2> and')).toBe('<i1>First link</i1> and');
    expect(wire?.strip('<i4><i3>second</i3></i4>.')).toBe('<i3>second</i3>.');
  });

  it('reads page text that looks like a tag as text', () => {
    const model = segment('<p><a href="/x">Use &lt;i7&gt; and &lt;/i7&gt; for italics</a></p>');
    expect(model.source).toBe('<i1>Use <i7> and </i7> for italics</i1>');
    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe('Use <i7> and </i7> for italics');
    expect(wire?.expand(wire.text, WHOLE)).toBe(model.source);
  });

  it('does not touch a source whose tags do not nest', () => {
    const model = segment('<p><span><a href="/a">link</a></span> text</p>');
    expect(compactPlaceholders('<i2><i1>link</i2></i1> text', model)).toBeNull();
    expect(compactPlaceholders('<i2><i1>link</i1> text', model)).toBeNull();
  });

  it('peels trailing citation superscripts and reattaches them verbatim', () => {
    const model = segment(
      '<p>Salt marshes are coastal ecosystems.<sup class="reference">[1]</sup><sup class="reference">[2]</sup></p>',
    );
    expect(model.source).toBe('Salt marshes are coastal ecosystems.<i1>[1]</i1><i2>[2]</i2>');
    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe('Salt marshes are coastal ecosystems.');
    expect(wire?.expand('塩性湿地は沿岸の生態系です。', WHOLE)).toBe(
      '塩性湿地は沿岸の生態系です。<i1>[1]</i1><i2>[2]</i2>',
    );
    expect(wire?.expand(wire.text, WHOLE)).toBe(model.source);
  });

  it('peels a trailing citation and then unwraps a single link wrapper', () => {
    const model = segment('<p><a href="/more">Read more</a><sup class="reference">[1]</sup></p>');
    expect(model.source).toBe('<i1>Read more</i1><i2>[1]</i2>');
    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe('Read more');
    expect(wire?.expand('続きを読む', WHOLE)).toBe('<i1>続きを読む</i1><i2>[1]</i2>');
  });

  it('peels a trailing parenthesized domain sitebit and unwraps the title link', () => {
    const model = segment(
      '<div><a href="/a">Disk Utility needs care</a><span> (<a href="/d">eclecticlight.co</a>)</span></div>',
    );
    const wire = compactPlaceholders(model.source, model);
    expect(wire?.text).toBe('Disk Utility needs care');
    expect(wire?.expand('Disk Utility には注意が必要', WHOLE)).toBe(
      '<i1>Disk Utility には注意が必要</i1><i3> (<i2>eclecticlight.co</i2>)</i3>',
    );
  });

  it('maps inline tags to single-token HTML tags when aliasInlineTags is enabled', () => {
    const model = segment('<p>Hello <a href="/w">world</a> and <em>friends</em> today.</p>');
    const wire = compactPlaceholders(model.source, model, { aliasInlineTags: true });
    expect(wire?.text).toBe('Hello <b>world</b> and <i>friends</i> today.');
    expect(wire?.expand('こんにちは、<b>世界</b>と<i>友達</i>。', WHOLE)).toBe(
      'こんにちは、<i1>世界</i1>と<i2>友達</i2>。',
    );
    expect(wire?.expand(wire.text, WHOLE)).toBe(model.source);
  });
});
