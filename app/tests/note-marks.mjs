// Bold, colours and links in notes: what is written into the file, and that it
// is read again as what was asked for. Run: node app/tests/note-marks.mjs
import assert from 'node:assert/strict';
import { EditorState, markdown, markdownLanguage } from '../ui/vendor/codemirror/codemirror.js';
import { clearFormat, dropLink, formatsNow, setFormat, setLink } from '../ui/js/docs/marks.js';
import { noteSyntax } from '../ui/js/docs/syntax.js';

const syntax = markdown({ base: markdownLanguage, extensions: noteSyntax });
/** `[` and `]` in the text are the ends of the selection here: ‹ and ›. */
function open(marked) {
  const from = marked.indexOf('‹');
  const to = marked.indexOf('›') - 1;
  return EditorState.create({ doc: marked.replace(/[‹›]/g, ''), selection: { anchor: from, head: to }, extensions: syntax });
}
const shown = (s) => {
  const { from, to } = s.selection.main;
  const d = s.doc.toString();
  return `${d.slice(0, from)}‹${d.slice(from, to)}›${d.slice(to)}`;
};
const apply = (s, spec) => (spec ? s.update(spec).state : s);
const RED = '<span style="color:#e03e3e">';

let n = 0;
const is = (from, k, v, want) => {
  n++;
  assert.equal(shown(apply(open(from), setFormat(open(from), k, v))), want, `${k}=${v} on ${from}`);
};
is('先‹不要›做', 'hl', 'green', '先==🟢‹不要›==做');
is('先‹不要›做', 'hl', 'yellow', '先==‹不要›==做');
is('先==🟢‹不要›==做', 'hl', 'red', '先==🔴‹不要›==做');
is('先==🟢‹不要›==做', 'hl', null, '先‹不要›做');
is('先==🟢不‹要›做==', 'hl', null, '先==🟢不==‹要›==🟢做==');
is('先==🟢不‹要›做==', 'hl', 'blue', '先==🟢不====🔵‹要›====🟢做==');
is('先‹不要›做', 'color', 'red', `先${RED}‹不要›</span>做`);
is(`先${RED}‹不要›</span>做`, 'color', null, '先‹不要›做');
is(`先${RED}‹不要›</span>做`, 'hl', 'green', `先==🟢${RED}‹不要›</span>==做`);
is('先‹不要›做', 'b', true, '先**‹不要›**做');
is('先**‹不要›**做', 'b', null, '先‹不要›做');
is('先**不‹要做›**', 'b', null, '先**不**‹要做›');
is('先**不**‹要做›', 'b', true, '先**不‹要做›**');
// Beside letters the marks have to touch the words.
is('他說‹「不要」›就走', 'b', true, '他說‹「**不要**」›就走');
is('他說‹「不要」›就走', 'hl', 'green', '他說==🟢‹「不要」›==就走');
is('‹ 不要。 ›', 'b', true, '‹ **不要。** ›');
is(`先${RED}‹不要›</span>做`, 'b', true, `先${RED}**‹不要›**</span>做`);
is(`go ${RED}‹now›</span> or`, 'b', true, `go **${RED}‹now›</span>** or`);
is('先**‹不要›**做', 's', true, '先~~**‹不要›**~~做');
is('a **b ‹c** d› e', 'i', true, 'a **b *‹c*** *d›* e');
// Each line on its own; what is not words stays as it is.
is('- ‹一\n- [ ] 二›\n', 'hl', 'yellow', '- ==‹一==\n- [ ] ==二›==\n');
is('> [!tip] ‹提示\n> 二 ^abc›', 'b', true, '> [!tip] **‹提示**\n> **二** ^abc›');
is('‹一\n\n```\nx\n```\n\n二›', 'b', true, '**‹一**\n\n```\nx\n```\n\n**二›**');
is('## ‹標題›', 'hl', 'purple', '## ==🟣‹標題›==');
is('看‹[[成本]] 吧›', 'hl', 'blue', '看==🔵‹[[成本]] 吧›==');
is('看 ‹[[成本]]›', 'color', 'red', '看 ‹[[成本]]›');
is('用‹x*y›吧', 'code', true, '用`‹x*y›`吧');
is('用`‹x*y›`吧', 'code', null, '用‹x*y›吧');
is('先‹不要›做', 'u', true, '先<u>‹不要›</u>做');
is('先<u>不‹要›做</u>', 'u', null, '先<u>不</u>‹要›<u>做</u>');
is(`先${RED}‹不要›</span>做`, 'u', true, `先<u>${RED}‹不要›</span></u>做`);
// Marks of other apps are understood and keep their colour.
is('a <mark style="background: #FFB86CA6;">‹b›</mark> c', 'b', true, 'a <mark style="background:#ffb86ca6">**‹b›**</mark> c');
is('a <font color="red">‹b›</font> c', 'color', null, 'a ‹b› c');
is('__a__ ‹b›', 'hl', 'yellow', '__a__ ==‹b›==');

const now = (s) => formatsNow(open(s));
assert.equal(now('‹![[a.png]]›'), null);
assert.equal(now('‹\n\n›'), null);
assert.deepEqual([now('==🔵‹a b›==').hl, now('==🔵‹a== b›').hl, now('他「**‹好›**」').b, now('‹「**好**」›的').b], ['blue', null, true, true]);
assert.deepEqual([now('‹[[a|b]]›').link, now('‹a›').link, now('‹a [[b]]›').canLink, now('‹a\nb›').canLink], [true, false, false, false]);

for (const [from, want] of [[`先==🟢${RED}**‹不要›**</span>==做`, '先‹不要›做'], ['a **b ‹c** <u>d</u>› [[e|f]]', 'a **b** ‹c d› [[e|f]]'], ['- ‹**一**\n- `二`›', '- ‹一\n- 二›'], ['‹**[[a]]**›', '‹[[a]]›']]) assert.equal(shown(apply(open(from), clearFormat(open(from)))), want, from);
assert.deepEqual([now('‹a› **b**').any, now('‹a **b**›').any, now('<u>‹a›</u>').u], [false, true, true]);

const link = (s, to) => shown(apply(open(s), setLink(open(s), to)));
assert.equal(link('看‹成本›吧', { target: '成本' }), '看‹[[成本]]›吧');
assert.equal(link('看‹這裡›吧', { target: '成本試算' }), '看‹[[成本試算|這裡]]›吧');
assert.equal(link('看‹這裡›吧', { address: 'https://a.b/c' }), '看‹[這裡](https://a.b/c)›吧');
assert.equal(link('看==🟢‹這裡›==吧', { address: 'https://a.b/c(d)' }), '看==🟢‹[這裡](<https://a.b/c(d)>)›==吧');
for (const s of ['看‹[這裡](https://a.b/c)›吧', '看‹[[成本|這裡]]›吧', '看‹[[這裡]]›吧']) assert.equal(shown(apply(open(s), dropLink(open(s)))), '看‹這裡›吧');

// Anything on anything: the words stay, and what was asked for is there.
let seed = 7;
const rnd = (k) => (seed = (seed * 48271) % 2147483647) % k;
const pick = (list) => list[rnd(list.length)];
const WORDS = ['先不要', '外送', '，', '「好」', '。', ' ', 'now', ' go ', '[[成本]]', '`x`', '-', '38', '元', '!', '\\*', 'é', '👍'];
const VALUES = { b: [true], i: [true], s: [true], hl: ['red', 'yellow', 'green'], color: ['blue', 'red', '#123456'], code: [true] };
const bare = (s) => s.replace(/\\.|<\/?span[^>]*>|==[🔴🟢]?|\*|~~|`/gu, (m) => (m[0] === '\\' ? m : ''));
let refused = 0;
let steps = 0;
for (let round = 0; round < 1500; round++) {
  let s = EditorState.create({ doc: Array.from({ length: 2 + rnd(7) }, () => pick(WORDS)).join(''), extensions: syntax });
  let words = bare(s.doc.toString());
  for (let step = 0; step < 6; step++) {
    const [a, b] = [rnd(s.doc.length + 1), rnd(s.doc.length + 1)];
    s = s.update({ selection: { anchor: Math.min(a, b), head: Math.max(a, b) } }).state;
    if (a === b || !formatsNow(s)) continue;
    const k = pick(Object.keys(VALUES));
    const v = rnd(4) ? pick(VALUES[k]) : null;
    const spec = setFormat(s, k, v);
    steps++;
    if (!spec) {
      if (v ? !formatsNow(s)[k] : formatsNow(s)[k]) refused++;
      if (process.env.SHOW && (v ? !formatsNow(s)[k] : formatsNow(s)[k])) console.log('refused', k, v, shown(s));
      continue;
    }
    const was = shown(s);
    s = s.update(spec).state;
    if (k === 'code') words = bare(s.doc.toString()); // there a \ is a character
    else assert.equal(bare(s.doc.toString()), words, `${k}=${v} on ${was} → ${shown(s)}`);
    if (formatsNow(s) && v === null && k !== 'code') assert.ok(!formatsNow(s)[k], `${k} off: ${was} → ${shown(s)}`);
  }
}
console.log(`ok: ${n} fixed cases, ${steps} random steps, ${refused} refused`);
