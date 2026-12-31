// Colouring code in replies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { highlightLines, langName, normLang } from '../ui/js/highlight.js';

const plain = (h) => h.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const kinds = (s, lang) => Object.fromEntries([...highlightLines(s, lang).join('\n').matchAll(/<span class="tk-(\w)">([^<]*)<\/span>/g)].map((m) => [plain(m[2]), m[1]]));

test('names of languages', () => {
  assert.deepEqual(['TS', 'sh', 'c++', '', null, 'zig'].map(normLang), ['typescript', 'shell', 'cpp', 'text', 'text', 'zig']);
  assert.deepEqual(['py', 'cs', 'zig'].map(langName), ['Python', 'C#', 'Zig']);
});

test('no character is lost or added, in any language', () => {
  const src = 'a <b> & "c\n\'d" // e\n/* f\n g */ # h\n`i ${j}`\n--k $l @m 0x1F 1_000.5e3\n\n中文 👍';
  for (const lang of ['js', 'ts', 'py', 'rust', 'go', 'sh', 'json', 'yaml', 'toml', 'sql', 'css', 'scss', 'html', 'php', 'text', 'md', 'nope']) {
    const lines = highlightLines(src, lang);
    assert.equal(lines.length, src.split('\n').length, lang);
    assert.equal(lines.map(plain).join('\n').replace(/^ $/gm, ''), src, lang);
  }
});

test('a colour never crosses the end of a line', () => {
  for (const line of highlightLines('/* one\ntwo\nthree */ x', 'js')) assert.equal(line.split('<span').length, line.split('</span>').length);
});

test('comments, words of the language, texts and numbers', () => {
  const js = kinds('const x = "s"; // n\nrun(42)', 'js');
  assert.deepEqual([js.const, js['"s"'], js['// n'], js.run, js['42']], ['k', 's', 'c', 'f', 'n']);
  const sh = kinds('npm install --save $HOME # why', 'sh');
  assert.deepEqual([sh.npm, sh['--save'], sh.$HOME, sh['# why']], ['f', 'a', 'v', 'c']);
  assert.equal(kinds('{"key": "v"}', 'json')['"key"'], 'p');
  assert.equal(kinds('SELECT a FROM b', 'sql').SELECT, 'k');
});

test('a diff has kinds of lines, and its text is escaped', () => {
  const [a, b, c, d, e] = highlightLines('+++ b/x\n@@ -1 +1 @@\n-<i>\n+y\n z', 'diff');
  assert.match(a, /data-diff="meta"/);
  assert.match(b, /data-diff="hunk"/);
  assert.match(c, /data-diff="del">-&lt;i&gt;/);
  assert.match(d, /data-diff="add"/);
  assert.doesNotMatch(e, /data-diff/);
});
