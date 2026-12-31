// Logos of makers and services, by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makerLogo } from '../ui/js/maker-logos.js';

const slug = (...a) => /data-maker="([^"]+)"/.exec(makerLogo(...a))?.[1] || '';
const dir = new URL('../ui/assets/makers/', import.meta.url);

test('every logo that is named is there, and every file is used', () => {
  const src = fs.readFileSync(new URL('../ui/js/maker-logos.js', import.meta.url), 'utf8');
  const named = [...src.matchAll(/^const (?:COLOUR|MONO) = new Set\(`([^`]+)`/gm)].flatMap((m) => m[1].trim().split(/\s+/)).sort();
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.svg')).map((f) => f.slice(0, -4)).sort();
  assert.ok(named.length > 100);
  assert.deepEqual(named, files);
});

test('no logo runs or loads anything', () => {
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith('.svg')) assert.doesNotMatch(fs.readFileSync(new URL(f, dir), 'utf8'), /<script|<foreignObject|\son\w+=|(?:href|src)\s*=\s*["'](?!#|data:image\/)/i, f);
  }
});

test('services and models', () => {
  assert.equal(slug('service', ['Groq'], 16), 'groq');
  assert.equal(slug('service', ['', null, 'Cerebras'], 16), 'cerebras');
  assert.equal(slug('service', ['Nobody knows this'], 16), '');
});

test('a server of one\'s own is not taken for a maker because of the model in its name', () => {
  assert.equal(slug('server', ['my claude box'], 16), '');
});
