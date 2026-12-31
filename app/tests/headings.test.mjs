// The headings of a note, and where a link to one leads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headingsOf, lineOfPart } from '../ui/js/docs/parts.js';

const L = (s) => s.split('\n');
const heads = (s) => headingsOf(L(s)).map((h) => `${h.level} ${h.text} @${h.line}`);

test('with # and underlined', () => {
  assert.deepEqual(heads('# One\ntext\n## Two ##\nThree\n===\nFour\n---'), ['1 One @1', '2 Two @3', '1 Three @4', '2 Four @6']);
});

test('what only looks like one', () => {
  assert.deepEqual(heads('#tag\n    # code\n```\n# in code\n```\n- item\n---\n\n---'), []);
  assert.deepEqual(heads('---\n# remark: x\n---\n# Real'), ['1 Real @4']);
  assert.deepEqual(heads('~~~\n```\n# in\n~~~\n# out'), ['1 out @5']);
});

test('the words without their formatting', () => {
  assert.deepEqual(heads('# **Bold** and `code` [[Note|name]] [x](y) ==hi== ^id'), ['1 Bold and code name x hi @1']);
  assert.deepEqual(heads('# <u>line</u> snake_case_name'), ['1 line snake_case_name @1']);
});

const doc = L('# Beans\n## Price\n# Cups\n## Price\nA paragraph ^p1');

test('a link finds its heading whatever the case and the punctuation', () => {
  assert.equal(lineOfPart(doc, 'cups'), 3);
  assert.equal(lineOfPart(L("# What's new?"), 'whats new'), 0);
  assert.equal(lineOfPart(L('# Plan: B'), 'plan b'), 1);
});

test('of two headings with the same words, the one under the heading named before', () => {
  assert.equal(lineOfPart(doc, 'Price'), 2);
  assert.equal(lineOfPart(doc, 'Cups#Price'), 4);
});

test('a block by its name; nothing for what is not there', () => {
  assert.equal(lineOfPart(doc, '^p1'), 5);
  for (const s of ['^p2', 'Tea', '', '#']) assert.equal(lineOfPart(doc, s), 0, s);
});
