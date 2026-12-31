// The words of the interface in both languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { t } from '../ui/js/i18n.js';

const js = new URL('../ui/js/', import.meta.url);
const files = fs.readdirSync(new URL('i18n/', js)).filter((f) => f.endsWith('.js'));
const all = await Promise.all(files.map(async (f) => [f, await import(new URL(`i18n/${f}`, js))]));
const holes = (s) => [...new Set(String(s).match(/\{\w+\}/g) || [])].sort();

for (const [f, { en, zhTW }] of all) {
  test(`${f}: the same keys and the same places to fill in`, () => {
    // English may have a second form for one ("1 step"); Chinese needs none.
    for (const k of Object.keys(en)) assert.ok(k in zhTW || (k.endsWith('.one') && k.slice(0, -4) in zhTW), `${k} is missing in Chinese`);
    for (const k of Object.keys(zhTW)) assert.ok(k in en, `${k} is missing in English`);
    for (const k of Object.keys(en)) if (k in zhTW) assert.deepEqual(holes(en[k]), holes(zhTW[k]), k);
  });
  test(`${f}: English has no Chinese in it`, () => {
    for (const [k, v] of Object.entries(en)) assert.doesNotMatch(String(v).replace(/「[^」]*」|繁體中文|简体中文|簡體中文|正體中文/g, ''), /[\u3400-\u9fff]/, k);
  });
}

test('no two files give the same key', () => {
  const at = new Map();
  for (const [f, { en }] of all) for (const k of Object.keys(en)) {
    assert.equal(at.get(k), undefined, `${k} in ${f}`);
    at.set(k, f);
  }
});

test('a key nobody wrote is shown as it is', () => assert.equal(t('no.such.key'), 'no.such.key'));
