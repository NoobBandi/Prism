// What is typed in the address bar of the built-in browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostOf, toUrl } from '../ui/js/browser.js';

test('addresses, this computer, or a search', () => {
  for (const [s, url] of [
    ['https://a.b/c', 'https://a.b/c'],
    ['github.com/x', 'https://github.com/x'],
    ['a.b.dev:8080/x', 'https://a.b.dev:8080/x'],
    ['localhost:3000', 'http://localhost:3000'],
    ['127.0.0.1/x', 'http://127.0.0.1/x'],
    ['[::1]:80', 'http://[::1]:80'],
    ['rust book', 'https://duckduckgo.com/?q=rust%20book'],
    ['what is node.js', 'https://duckduckgo.com/?q=what%20is%20node.js'],
  ]) assert.equal(toUrl(s), url, s);
});

test('other schemes are not opened', () => {
  for (const s of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'mailto:a@b.c', '', '  ', null]) assert.equal(toUrl(s), null, String(s));
});

test('the host of an address', () => {
  assert.equal(hostOf('https://a.b:8080/c'), 'a.b:8080');
  assert.equal(hostOf('not one'), 'not one');
});
