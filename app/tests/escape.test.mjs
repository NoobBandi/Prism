// Text from models and tools never becomes markup, and hidden characters are shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { esc, html, raw, showHidden } from '../ui/js/util.js';

test('everything put into a template is escaped', () => {
  assert.equal(html`<b title="${'"x"'}">${'<img onerror=\'1\'> & co'}</b>`.s, '<b title="&quot;x&quot;">&lt;img onerror=&#39;1&#39;&gt; &amp; co</b>');
  assert.equal(esc(null), '');
});

test('templates and lists of them go in as they are', () => {
  assert.equal(html`<ul>${['a', '<'].map((x) => html`<li>${x}</li>`)}</ul>`.s, '<ul><li>a</li><li>&lt;</li></ul>');
  assert.equal(html`${raw('<i></i>')}${null}${undefined}${0}${false}`.s, '<i></i>0false');
});

test('an object that only looks like trusted markup is escaped', () => {
  assert.doesNotMatch(html`${{ s: '<script>', toString: () => '<script>' }}`.s, /<script>/);
});

test('characters that change how a text reads are written out', () => {
  assert.equal(showHidden('rm \u202egpj.exe'), 'rm ⟨U+202E⟩gpj.exe');
  assert.equal(showHidden('a\u200bb\x1b[2K\rc'), 'a⟨U+200B⟩b⟨U+001B⟩[2K⟨U+000D⟩c');
  assert.equal(showHidden('tag\u{e0041}'), 'tag⟨U+E0041⟩');
});

test('ordinary text stays, with its line ends, tabs and joined emoji', () => {
  for (const s of ['a\tb\r\nc\n', '中文，和 emoji 👩‍💻 👩🏽‍🚀', 'é ñ']) assert.equal(showHidden(s), s);
  assert.equal(showHidden(null), '');
});
