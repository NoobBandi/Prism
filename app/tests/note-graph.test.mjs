// The graph of the notes: colours, lines, and the notes around one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { around, shape } from '../ui/js/docs/graph-data.js';

const raw = (paths, links, missing = []) => ({
  nodes: paths.map((path, i) => ({ path, title: path, missing: missing.includes(path), degree: links.filter((l) => l.includes(i)).length })),
  links,
});

test('two notes that link to each other are one line', () => {
  const g = shape(raw(['a/1.md', 'a/2.md', 'b/3.md'], [[0, 1], [1, 0], [1, 2]]), ['a', 'b']);
  assert.deepEqual(g.links, [{ a: 0, b: 1, both: true }, { a: 1, b: 2, both: false }]);
});

test('a folder has a colour; a note alone or not written yet has none', () => {
  const g = shape(raw(['a/1.md', 'b/2.md', 'c.md', 'New'], [[0, 1], [0, 3]], ['New']), ['a', 'b']);
  assert.deepEqual(g.nodes.map((n) => n.group), ['f0', 'f1', 'lone', 'missing']);
  assert.equal(g.nodes[3].from, 'a/1.md');
  assert.equal(g.notes, 3);
  assert.deepEqual(g.groups.map((x) => [x.id, x.n]), [['f0', 1], ['f1', 1], ['lone', 1], ['missing', 1]]);
});

test('of many folders the smallest share a quiet colour', () => {
  const paths = Array.from({ length: 10 }, (_, f) => Array.from({ length: f < 7 ? 3 : 1 }, (_, i) => `d${f}/${i}.md`)).flat();
  const g = shape(raw(paths, paths.slice(1).map((_, i) => [0, i + 1])), Array.from({ length: 10 }, (_, f) => `d${f}`));
  assert.equal(g.groups.length, 8);
  assert.deepEqual(g.groups.at(-1), { id: 'rest', hue: null, n: 3 });
});

const chain = shape(raw(['a.md', 'b.md', 'c.md', 'd.md'], [[0, 1], [1, 2], [2, 3]]), []);

test('only the notes as many links away as asked for, inside the box', () => {
  assert.deepEqual(around(chain, 'a.md', 1, 300, 400).nodes.map((n) => n.path), ['a.md', 'b.md']);
  const { nodes, links, sel } = around(chain, 'b.md', 2, 300, 400);
  assert.equal(nodes[sel].path, 'b.md');
  assert.equal(nodes.length, 4);
  assert.equal(links.length, 3);
  for (const n of nodes) assert.ok(n.x >= 0 && n.x <= 300 && n.y >= 0 && n.y <= 400, `${n.x} ${n.y}`);
});

test('the same picture every time; nothing for a note that is not there', () => {
  assert.deepEqual(around(chain, 'b.md', 2, 300, 400), around(chain, 'b.md', 2, 300, 400));
  assert.equal(around(chain, 'x.md', 1, 300, 400).sel, -1);
});

test('a note with very many links shows some and counts the rest', () => {
  const star = shape(raw(['hub.md', ...Array.from({ length: 150 }, (_, i) => `${i}.md`)], Array.from({ length: 150 }, (_, i) => [0, i + 1])), []);
  const r = around(star, 'hub.md', 1, 300, 400);
  assert.equal(r.nodes.length, 120);
  assert.equal(r.more, 31);
});
