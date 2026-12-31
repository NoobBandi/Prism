// Links follow a heading that gets other words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headingsOf, renamedParts } from '../ui/js/docs/parts.js';

const go = (was, now, i, used) => renamedParts(headingsOf(was.split('\n')), headingsOf(now.split('\n')), i, i, used);

test('links to it get the new words, others stay', () => {
  assert.deepEqual(go('# A\n# B', '# New\n# B', 0, ['A', 'B', '^x']), { A: 'New' });
  assert.deepEqual(go('# A', '# A', 0, ['a']), { a: 'A' });
});

test('links to what stands under it get them, too', () => {
  assert.deepEqual(go('# A\n## X\n# B\n## X', '# C\n## X\n# B\n## X', 0, ['A#X', 'B#X']), { 'A#X': 'C#X' });
});

test('new words that another heading has already: the link says which one', () => {
  assert.deepEqual(go('# A\n## P\n# B\n## Q', '# A\n## P\n# B\n## P', 3, ['Q']), { Q: 'B#P' });
});

test('signs a link cannot have are left out; without words nothing changes', () => {
  assert.deepEqual(go('# A', '# C# [draft] | x', 0, ['A']), { A: 'C draft x' });
  assert.deepEqual(go('# A', '# ', 0, ['A']), {});
});
