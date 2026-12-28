// Notes: turning lines into another kind. Run: node app/tests/note-blocks.mjs
import assert from 'node:assert/strict';
import { EditorState, markdown, markdownLanguage } from '../ui/vendor/codemirror/codemirror.js';
import { KINDS, kindNow, turnInto } from '../ui/js/docs/blocks.js';
import { noteSyntax } from '../ui/js/docs/syntax.js';

const syntax = markdown({ base: markdownLanguage, extensions: noteSyntax });
/** ‹ and › in the text are the ends of the selection; only ‹: the caret. */
function open(marked) {
  const from = marked.indexOf('‹');
  const to = marked.includes('›') ? marked.indexOf('›') - 1 : from;
  return EditorState.create({ doc: marked.replace(/[‹›]/g, ''), selection: { anchor: from, head: to }, extensions: syntax });
}
const shown = (s) => {
  const { from, to } = s.selection.main;
  const d = s.doc.toString();
  return from === to ? `${d.slice(0, from)}‹${d.slice(from)}` : `${d.slice(0, from)}‹${d.slice(from, to)}›${d.slice(to)}`;
};
const apply = (s, spec) => (spec ? s.update(spec).state : s);
let n = 0;
const is = (from, kind, want) => {
  n++;
  assert.equal(shown(apply(open(from), turnInto(open(from), kind))), want, `${kind}: ${from}`);
};

is('‹買杯子›', 'h2', '## ‹買杯子›');
is('買‹杯›子', 'h1', '# 買‹杯›子');
is('# 買‹杯›子', 'h3', '### 買‹杯›子');
is('## ‹買杯子›', 'text', '‹買杯子›');
is('‹一\n二›', 'ul', '- ‹一\n- 二›');
is('‹一\n\n二›', 'ol', '1. ‹一\n\n2. 二›');
is('- ‹一\n    - 二\n    - 三\n- 四›', 'ol', '1. ‹一\n    1. 二\n    2. 三\n2. 四›');
is('- ‹一\n    - 二›', 'todo', '- [ ] ‹一\n    - [ ] 二›');
is('- [x] ‹一\n- 二›', 'todo', '- [x] ‹一\n- [ ] 二›');
is('- [x] ‹一›', 'ul', '- ‹一›');
is('‹一\n\n二›', 'quote', '> ‹一\n>\n> 二›');
is('‹一\n二›', 'callout', '> [!tip] ‹一\n> 二›');
is('> [!tip] ‹一\n> 二›', 'text', '‹一\n二›');
is('> [!tip] ‹一\n> 二›', 'quote', '> ‹一\n> 二›');
is('- ‹一\n- 二›', 'quote', '> - ‹一\n> - 二›');
is('‹一\n二›', 'code', '```\n‹一\n二›\n```');
is('```js\n‹一\n二›\n```', 'text', '‹一\n二›');
is('```\n一‹\n二\n```\n', 'ul', '‹- 一\n- 二›\n');
is('‹', 'h1', '# ‹');
is('‹', 'todo', '- [ ] ‹');
// What stands next to it does not become part of it, nor it of that.
is('- 一\n- ‹二›', 'text', '- 一\n\n‹二›');
is('- ‹一›\n- 二', 'text', '‹一›\n- 二');
is('‹一›\n二', 'ul', '- ‹一›\n\n二');
is('‹一›\n二', 'quote', '> ‹一›\n\n二');
// Not text: a table and code among the lines stay.
is('‹一\n\n| a |\n|---|\n| b |\n\n二›', 'h2', '## ‹一\n\n| a |\n|---|\n| b |\n\n## 二›');
is('‹一\n\n```\nx\n```\n二›', 'code', '‹一\n\n```\nx\n```\n二›');
is('‹一\n›二', 'h1', '# ‹一\n›二');

assert.deepEqual(['‹a', '# a‹', '#### a‹', '- a‹', '1. a‹', '- [x] a‹', '> a‹', '> [!tip] a\n> b‹', '```\na‹\n```', '| a |\n|---|\n| b‹ |', '‹- a\nb›', '#tag‹'].map((s) => kindNow(open(s))), ['text', 'h1', 'h4', 'ul', 'ol', 'todo', 'quote', 'callout', 'code', null, '', 'text']);

// Whatever the lines are: they are of the kind then, and their words are the same.
const PARTS = ['字', '# 標', '### 標 b', '- 一', '- [x] 二', '    - 三', '3. 四', '> 五', '', '**粗** [[a]]', '> [!note] 六', 'x_y'];
let seed = 7;
const rnd = (k) => (seed = (seed * 1103515245 + 12345) % 2147483648) % k;
const words = (s) => s.replace(/\[!\w+\]/g, '').replace(/```/g, '').split('\n').map((l) => l.replace(/^[\s>]*(?:#{1,6} |[-*+] (?:\[[ x]\] )?|\d+[.)] )?/, '').trim()).filter(Boolean).join('|');
for (let i = 0; i < 4000; i++) {
  const doc = Array.from({ length: 1 + rnd(6) }, () => PARTS[rnd(PARTS.length)]).join('\n');
  const [a, b] = [rnd(doc.length + 1), rnd(doc.length + 1)].sort((x, y) => x - y);
  let s = EditorState.create({ doc, selection: { anchor: a, head: b }, extensions: syntax });
  for (const kind of [0, 0, 0].map(() => KINDS.filter(Boolean)[rnd(11)])) {
    const before = s.doc.toString();
    const at = shown(s);
    s = apply(s, turnInto(s, kind));
    assert.equal(words(s.doc.toString()), words(before), `${kind}: ${JSON.stringify(at)} → ${JSON.stringify(shown(s))}`);
  }
}

console.log(`ok: ${n} fixed cases, 12000 random steps`);
