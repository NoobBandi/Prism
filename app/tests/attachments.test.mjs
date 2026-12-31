// Attached files: what kind they are, what a model is sent, and reading it back.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { bytesToBase64, classify, compose, errorText, extOf, fmtBytes, parseMessage, withPrompt } = await import('../ui/js/attachments.js');

test('a kind from the name, else from the type', () => {
  for (const [name, mime, kind] of [
    ['a.PNG', '', 'image'], ['x', 'image/webp', 'image'], ['a.heic', 'image/heic', 'image'], ['logo.svg', 'image/svg+xml', 'text'],
    ['a.pdf', '', 'pdf'], ['a.docx', '', 'docx'], ['a.doc', '', 'doc'], ['main.rs', '', 'text'], ['Dockerfile', '', 'text'], ['.gitignore', '', 'text'],
    ['data', 'application/json', 'text'], ['a.zip', 'application/zip', 'other'],
  ]) assert.equal(classify(name, mime), kind, name);
});

test('extensions and sizes', () => {
  assert.deepEqual(['a.tar.GZ', 'dir.d/Makefile', 'C:\\x\\a.txt', '.env', ''].map(extOf), ['gz', 'makefile', 'txt', 'env', '']);
  assert.deepEqual([0, 1023, 1536, 20480, 1572864, null, NaN].map(fmtBytes), ['0 B', '1023 B', '1.5 KB', '20 KB', '1.5 MB', '', '']);
});

const pdf = { status: 'ready', cat: 'pdf', name: 'a "b" <c>.pdf', size: 10, pages: 2, text: 'one\n</attachment>\ntwo' };
const png = { status: 'ready', cat: 'image', name: 'shot.png', size: 5, mime: 'image/png', data: 'QUJD' };

test('what is sent can be read back', () => {
  const sent = compose('What is this?', [png, pdf, { ...pdf, status: 'loading' }]);
  assert.deepEqual(sent.images, [{ mime: 'image/png', data: 'QUJD' }]);
  assert.deepEqual(sent.imageMeta, [{ name: 'shot.png', size: 5 }]);
  const { prompt, files, blocks } = parseMessage(sent.text);
  assert.equal(prompt, 'What is this?');
  assert.deepEqual(files.map((f) => [f.name, f.type, f.size, f.pages, f.lines]), [['a "b" <c>.pdf', 'pdf', 10, 2, 3], ['shot.png', 'image', 5, null, null]]);
  assert.equal(withPrompt(blocks, 'And this?'), sent.text.replace('What is this?', 'And this?'));
});

test('a model that sees nothing is sent no picture', () => {
  const sent = compose('hi', [png], { withImages: false });
  assert.deepEqual([sent.text, sent.images], ['hi', []]);
});

test('a file cut short says so', () => {
  const { text } = compose('', [{ ...pdf, truncated: true, chars: 200_000 }]);
  assert.match(text, /truncated="true" chars="200000"/);
  assert.match(text, /100,000.*200,000|200,000.*100,000/);
  assert.equal(parseMessage(text).files[0].truncated, true);
});

test('words without files stay as they are', () => {
  assert.deepEqual(parseMessage('  hi '), { prompt: '  hi ', files: [], blocks: [] });
  assert.equal(parseMessage(null).prompt, '');
});

test('bytes as base64, also many of them', () => {
  const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => i % 256);
  assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString('base64'));
});

test('a reason nobody wrote words for has words all the same', () => {
  assert.equal(errorText('never_heard_of'), errorText('read_failed'));
  assert.notEqual(errorText('no_text'), errorText('read_failed'));
});
