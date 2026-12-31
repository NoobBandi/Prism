// Which words of a note are the address of a web page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressAt, webPage } from '../ui/js/docs/web.js';

test('addresses with https:// and without', () => {
  for (const s of ['https://a.b/c?d=1#e', 'http://localhost:3000', 'github.com', 'example.co:8080/x']) assert.equal(addressAt(`${s} and more`), s, s);
});

test('a name with a dot that is something else', () => {
  for (const s of ['Prism.app', 'main.rs', 'notes.md', 'run.sh', 'libfoo.so', 'and.it', 'v1.2.3', 'e.g.', 'a@b.com']) assert.equal(addressAt(s), '', s);
  assert.equal(addressAt('youtu.be/abc'), 'youtu.be/abc');
  assert.equal(addressAt('my.site.app'), 'my.site.app');
});

test('in the middle of a word, a path or an e-mail address there is none', () => {
  for (const c of ['a', '/', '@', '.', '-']) assert.equal(addressAt('github.com', c), '', c);
  for (const c of ['', ' ', '(', '「', '，']) assert.equal(addressAt('github.com', c), 'github.com', c);
});

test('the punctuation of the sentence is not part of it', () => {
  assert.equal(addressAt('https://a.b/c.'), 'https://a.b/c');
  assert.equal(addressAt('https://a.b/c), then'), 'https://a.b/c');
  assert.equal(addressAt('https://en.wikipedia.org/wiki/A_(b)'), 'https://en.wikipedia.org/wiki/A_(b)');
  assert.equal(addressAt('https://a.b/c**'), 'https://a.b/c');
});

test('Chinese goes on after an address without a space', () => {
  assert.equal(addressAt('https://a.b/c這裡'), 'https://a.b/c');
  assert.equal(addressAt('https://a.b/文件/頁'), 'https://a.b/文件/頁');
  assert.equal(addressAt('github.com上面'), 'github.com');
});

test('where a link leads', () => {
  assert.equal(webPage('github.com/x'), 'https://github.com/x');
  assert.equal(webPage('https://a.b'), 'https://a.b');
  assert.equal(webPage('mailto:a@b.c'), 'mailto:a@b.c');
  for (const s of ['Other note', 'notes.md', 'javascript:alert(1)', 'file:///etc/passwd', '']) assert.equal(webPage(s), '', s);
});
