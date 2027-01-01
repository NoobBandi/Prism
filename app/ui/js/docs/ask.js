// "Ask AI" beside a note (GPL-3.0-only): a tab of the panel on the right. It
// asks about the words selected in the note, else about all of it, and an
// answer goes into the note when that is pressed. Nothing changes before.
// ../docs-ask.js has the requests and the models, editor.js the passage.

import { getLang, t, onLang } from '../i18n.js';
import { icon } from '../icons.js';
import { sweep } from '../motion.js';
import { emit } from '../state.js';
import { fmtDuration, fmtTokens, morph, prefersReducedMotion, setHtml, settleIn } from '../util.js';
import { wordChanges } from './difference.js';
import { around, editsOf, hunksOf, isSmall, place, plain, textWith } from './edits.js';
import { popup, popupButton } from './table.js';

const LONGEST = 24000; // as note_ai.rs
const TURNS = 30; // kept for a note, while Prism runs
const EARLIER = 4; // sent along
const TASKS = [['improve', 'wand'], ['fix', 'check-circle'], ['shorter', 'scissors'], ['longer', 'plus'], ['list', 'list'], ['translate', 'languages'], ['summary', 'quote'], ['explain', 'bulb']];
/** For all of a note; the ones without a task of their own are asked in words. */
const WHOLE = [['fix', 'check-circle'], ['summary', 'quote'], ['todos', 'check-square'], ['unclear', 'search'], ['goOn', 'pencil']];
/** Of these, the ones that are tasks themselves. */
const OWN = new Set(['fix', 'summary']);
/** Of these, and of a passage: text for the note. */
const ADDS = new Set(['summary', 'todos', 'goOn']);
/**
 * What an answer is good for: `over` the passage, to `add` to the note, to
 * `read`, or `unsure`. With own words the model says it: `answer` is text it
 * made for the note, next to what it `told` the person.
 */
export function useOf({ args: { task }, about, kind, answer, adds }) {
  if (adds || task === 'summary') return 'add';
  if (task === 'explain') return 'read';
  if (task !== 'ask' && !about.whole) return 'over';
  if (!answer) return 'read';
  if (kind === 'new' || (kind === 'change' && about.whole)) return 'add';
  return kind === 'change' ? 'over' : 'unsure';
}
const gone = (x) => [x.view, x.toldView].forEach((v) => v?.destroy());
/** What of an answer is copied or put into the note. */
const textOf = (x) => (x.off?.size && x.answer ? textWith(x.hunks, x.off) : x.answer || x.told);
const LANGUAGES = [
  ['English', 'English'],
  ['繁體中文', 'Traditional Chinese, as written in Taiwan'],
  ['简体中文', 'Simplified Chinese'],
  ['日本語', 'Japanese'],
  ['한국어', 'Korean'],
  ['Español', 'Spanish'],
  ['Français', 'French'],
  ['Deutsch', 'German'],
];

const make = (tag, cls = '', text = '') => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
};
const iconButton = (name, ico, run) => {
  const b = popupButton('da-ico', '', run);
  setHtml(b, icon(ico, 16));
  b.title = name;
  b.setAttribute('aria-label', name);
  return b;
};
const still = () => prefersReducedMotion() || document.getElementById('stage')?.dataset.motion === 'off';
const middle = (r) => r.top + r.height / 2;
const short = (s, n) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);
/** On one line, without the marks of Markdown. */
const oneLine = (s) => plain(s).replace(/\s+/g, ' ').trim();

/**
 * `ai`: see noteAi in ../docs-ask.js. `editor()`: the note's editor, or null;
 * `preview(el, text)`: an answer drawn as notes are.
 */
export function createAsk({ ai, editor, preview }) {
  const el = make('div', 'da');
  const log = make('div', 'da-log ag-v2-scroll');
  const box = make('div', 'da-box');
  const about = make('div', 'da-about');
  const input = Object.assign(make('textarea'), { rows: 1, spellcheck: false, maxLength: 4000 });
  const foot = make('div', 'da-foot');
  box.append(about, input, foot);
  el.append(log, box);

  const kept = new Map(); // path of a note → its turns
  let path = '';
  let turns = [];
  let picked = null; // the passage; null: all of the note
  let running = null;
  let stop = null;
  let composed = -Infinity;
  let edited = 0;
  let clock = 0;
  let kindShown = ''; // of the suggestions on screen
  let edits = 0; // counted, for their ids
  let looked = 0; // the one under the pointer, or gone to

  // ── What it is about ──

  function drawAbout() {
    const all = !picked;
    const words = all ? t('de.ai.whole') : short(oneLine(picked.text), 80);
    const other = about.dataset.whole !== String(all);
    setHtml(about, icon(all ? 'file' : 'quote', 14));
    about.append(make('span', '', words));
    if (other) settleIn(about, { y: 6 });
    about.title = all ? '' : short(picked.text, 400);
    about.dataset.whole = String(all);
    input.placeholder = t(all ? 'de.ai.askNote' : 'de.ai.askWords');
    input.setAttribute('aria-label', t('de.ai'));
    if (!turns.length && kindShown !== String(all)) drawLog();
  }
  /** The selection in the note is another one. */
  function pick() {
    const now = editor()?.passage() || null;
    if (now?.text === picked?.text && now?.from === picked?.from) return;
    picked = now;
    if (el.isConnected) drawAbout();
  }

  const suggestions = () => (picked
    ? TASKS.map(([id, ico]) => ({ label: t(`de.ai.${id}`) + (id === 'translate' ? '…' : ''), ico, run: id === 'translate' ? (at) => languages(at) : (at) => ask({ task: id }, t(`de.ai.${id}`), { at }) }))
    : WHOLE.map(([id, ico]) => ({ label: t(`de.ai.${id}`), ico, run: (at) => ask(OWN.has(id) ? { task: id, language: getLang() === 'en' ? 'English' : 'Traditional Chinese, as written in Taiwan' } : { task: 'ask', wish: t(`de.ai.${id}Wish`) }, t(`de.ai.${id}`), { at, adds: ADDS.has(id) }) })));
  function menu(at, label, list) {
    const p = popup('da-menu', label, () => input.focus());
    for (const { label: name, ico, run } of list) {
      const b = popupButton('', '', () => {
        p.close();
        run(at);
      });
      if (ico) setHtml(b, icon(ico, 16));
      b.append(make('span', '', name));
      b.setAttribute('role', 'menuitem');
      p.el.append(b);
    }
    p.show(0, 0);
    const [r, size] = [at.getBoundingClientRect(), p.el.getBoundingClientRect()];
    p.show(Math.min(r.left, window.innerWidth - size.width - 8), r.top - size.height - 6 > 8 ? r.top - size.height - 6 : r.bottom + 6);
  }
  const languages = (at) => menu(at.isConnected ? at : input, t('de.ai.toLanguage'), LANGUAGES.map(([label, language]) => ({ label, run: () => ask({ task: 'translate', language }, `${t('de.ai.translate')}${/^\w/.test(label) ? ' ' : ''}${label}`, { at }) })));

  // ── The field ──

  const tasks = iconButton('', 'wand', () => menu(tasks, t('de.ai.tasks'), suggestions()));
  const model = make('span', 'da-model');
  const send = popupButton('da-ico da-send', '', () => (running ? halt() : sendWords()));
  for (const x of ['arrow-up', 'stop']) {
    const b = make('b');
    setHtml(b, icon(x, 16));
    send.append(b);
  }
  foot.append(tasks, model, send);
  model.onclick = (e) => {
    if (!e.target.closest('button')) return;
    if (ai.chosen()) ai.pick(box);
    else ai.setUp();
  };
  ai.onChange(() => el.isConnected && drawFoot(), () => sweep(box));
  const name = (b, words) => {
    b.title = words;
    b.setAttribute('aria-label', words);
  };
  function drawFoot() {
    morph(model, ai.chip());
    name(tasks, t('de.ai.tasks'));
    name(send, t(running ? 'de.ai.stop' : 'de.ai.send'));
    send.classList.toggle('is-running', !!running);
    send.disabled = !running && !input.value.trim();
  }
  function fit() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(150, input.scrollHeight)}px`;
    if (!running) send.disabled = !input.value.trim();
  }
  function sendWords() {
    const words = input.value.trim();
    if (!words || running) return;
    if (ask({ task: 'ask', wish: words }, words, { at: input })) {
      input.value = '';
      fit();
    }
  }
  input.addEventListener('input', fit);
  input.addEventListener('compositionend', () => {
    composed = performance.now();
  });
  el.addEventListener('keydown', (e) => {
    // Enter while a word is being composed belongs to the input method (WebKit sends it just after the end).
    if (e.isComposing || e.keyCode === 229 || performance.now() - composed < 100) return;
    if (e.key === 'Enter' && !e.shiftKey && e.target === input) sendWords();
    else if (e.key === 'Escape') {
      if (ai.picking()) {
        ai.pickEnd();
        input.focus();
      } else if (running) halt();
      else editor()?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });

  // ── Asking ──

  /** `args`: the task; `says`: how it stands in the conversation; `again`: the turn it takes the place of; `at`: where it was said. */
  function ask(args, says, { again = null, at = null, adds = false } = {}) {
    if (!ai.chosen()) {
      ai.setUp();
      return false;
    }
    if (running) halt();
    if (!again) pick();
    let about = again?.about || picked;
    if (!about) {
      const text = editor()?.text() || '';
      about = { whole: true, text: text.slice(0, LONGEST), cut: text.length > LONGEST };
    }
    if (!about.text.trim()) {
      emit('toast', { level: 'info', text: t('de.ai.blank') });
      return false;
    }
    if (about.text.length > LONGEST) {
      emit('toast', { level: 'info', text: t('de.ai.tooLong', { n: LONGEST.toLocaleString() }) });
      return false;
    }
    const turn = { path, args, says, about, adds, told: '', answer: '', edits: [], off: new Set(), state: 'run', changes: args.task === 'fix' && !about.whole, since: performance.now() };
    const earlier = (again ? turns.slice(0, turns.indexOf(again)) : turns).filter((x) => (textOf(x) || x.edits.length) && x.state === 'done').slice(-EARLIER);
    if (again) turns.splice(turns.indexOf(again), 1, turn);
    else turns.push(turn);
    if (turns.length > TURNS) gone(turns.shift());
    kept.set(path, turns);
    running = turn;
    // A model that thinks for long: how long already.
    clearInterval(clock);
    clock = setInterval(() => (running && !textOf(running) && !running.edits.length ? drawClock(running) : clearInterval(clock)), 1000);
    if (again) gone(again);
    const said = at?.isConnected ? at.getBoundingClientRect() : box.getBoundingClientRect();
    drawLog();
    drawFoot();
    log.scrollTop = log.scrollHeight;
    if (!again) rise(turn, said);
    if (!about.whole) editor()?.working(about);
    const passage = (x) => ({ ...x.args, text: x.about.text, whole: !!x.about.whole, cell: !!x.about.cell });
    stop = ai.ask({ ...passage(turn), title: path.split('/').pop().replace(/\.(md|markdown)$/i, ''), before: about.before || '', after: about.after || '', earlier: earlier.map((x) => ({ ...passage(x), say: x.told, answer: x.answer, kind: x.kind, edits: x.edits.map(({ from, to, why }) => ({ from, to, why })) })) }, (ev) => {
      if (ev.edits?.length > turn.edits.length) propose(turn, ev.edits.slice(turn.edits.length));
      if (ev.t === 'text') Object.assign(turn, { told: ev.say || '', answer: ev.text, kind: ev.kind });
      else if (ev.t === 'done') {
        Object.assign(turn, { told: ev.say || '', answer: ev.text, kind: ev.kind, cut: !!ev.cut, usage: ev.usage });
        // Nothing to improve: the words about it are enough.
        if (turn.told && turn.answer.trim() === turn.about.text.trim()) turn.answer = '';
        // A model that wrote the whole note again: what is other in it.
        if (about.whole && !adds && !turn.edits.length && turn.answer.length > about.text.length / 2) {
          const parts = wordChanges(about.text, turn.answer);
          if (isSmall(parts)) {
            propose(turn, editsOf(hunksOf(parts)));
            turn.answer = '';
          }
        }
        // Next to an answer, a few changes are marked; many of them could not be read.
        if (turn.told && turn.kind === 'change') turn.changes = isSmall(compared(turn));
        if (!textOf(turn).trim() && !turn.edits.length && about.whole && args.task === 'fix') turn.told = t('de.ai.nothing');
        end(turn, textOf(turn).trim() || turn.edits.length ? '' : t('de.ai.empty'));
        return;
      } else {
        end(turn, ev.error);
        return;
      }
      drawTurn(turn);
    });
    return true;
  }
  /** The question goes from where it was said to its place in the conversation. */
  function rise(turn, from) {
    const p = turn.el?.querySelector('.da-ask');
    if (!p || still()) return;
    const by = Math.max(-220, Math.min(220, middle(from) - middle(p.getBoundingClientRect())));
    p.animate([{ opacity: 0.2, transform: `translateY(${by}px)` }, { opacity: 1, offset: 0.55 }, { opacity: 1, transform: 'none' }], { duration: 420, easing: 'cubic-bezier(.16, 1, .3, 1)' });
  }
  function end(turn, error) {
    Object.assign(turn, { state: error ? 'error' : 'done', error, ended: true });
    if (turn.path === path) editor()?.working(null);
    if (running === turn) {
      running = null;
      stop = null;
      drawFoot();
    }
    drawTurn(turn);
  }
  /** Stopped by hand: what is there already can be used. */
  function halt() {
    const turn = running;
    if (!turn) return;
    stop();
    if (textOf(turn).trim() || turn.edits.length) end(turn, '');
    else {
      turns = turns.filter((x) => x !== turn);
      kept.set(turn.path, turn.path === path ? turns : (kept.get(turn.path) || []).filter((x) => x !== turn));
      running = null;
      stop = null;
      if (turn.path === path) editor()?.working(null);
      if (turn.args.task === 'ask' && !input.value) input.value = turn.args.wish;
      drawLog();
      drawFoot();
      fit();
    }
  }

  // ── The conversation ──

  function drawLog() {
    kindShown = turns.length ? '' : String(!picked);
    if (turns.length) {
      const clear = make('button', 'da-clear', t('de.ai.clear'));
      clear.type = 'button';
      clear.onclick = () => {
        if (running) halt();
        turns.forEach(gone);
        turns = [];
        kept.delete(path);
        mark();
        drawLog();
        input.focus();
      };
      log.replaceChildren(clear, ...turns.map((x) => (x.el ||= make('div', 'da-turn'))));
      turns.forEach(drawTurn);
      return;
    }
    const list = make('div', 'da-first');
    list.append(make('p', '', t(picked ? 'de.ai.forWords' : 'de.ai.forNote')));
    for (const [i, { label, ico, run }] of suggestions().entries()) {
      const b = popupButton('', '', () => run(b));
      b.style.setProperty('--i', i);
      setHtml(b, icon(ico, 16));
      b.append(make('span', '', label));
      list.append(b);
    }
    if (!picked) list.append(make('p', 'da-tip', t('de.ai.tip')));
    log.replaceChildren(list);
  }

  const compared = (turn) => {
    if (turn.comparedOf !== turn.answer) {
      const parts = wordChanges(turn.about.text, turn.answer);
      Object.assign(turn, { comparedOf: turn.answer, parts, hunks: parts && hunksOf(parts), off: new Set() });
    }
    return turn.parts;
  };

  function drawTurn(turn) {
    const root = turn.el;
    if (!root?.isConnected) return;
    const near = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    if (!root.firstChild) {
      const ask = make('div', 'da-ask');
      if (!turn.about.whole) ask.append(make('q', '', short(oneLine(turn.about.text), 120)));
      ask.append(make('p', '', turn.says));
      turn.saidIn = make('div', 'da-told');
      turn.out = make('div', 'da-out');
      turn.acts = make('div', 'da-acts');
      root.append(ask, turn.saidIn, turn.out, turn.acts);
    }
    const { out } = turn;
    const kind = turn.state === 'error' ? 'error' : turn.edits.length ? 'edits' : !turn.answer ? (turn.told ? 'none' : 'wait') : turn.state === 'done' && turn.changes && compared(turn) ? 'changes' : 'text';
    if (turn.told && turn.toldView) turn.toldView.grow(turn.told);
    else if (turn.told) turn.toldView = preview(turn.saidIn, turn.told);
    if (kind !== out.dataset.kind || !/^(text|edits)$/.test(kind)) {
      turn.view?.destroy();
      turn.view = null;
      out.replaceChildren();
      out.dataset.kind = kind;
    }
    if (kind === 'error') out.append(make('p', '', turn.error));
    else if (kind === 'wait') {
      const dot = make('span', 'ag-v2-live-dot');
      dot.dataset.tone = 'live';
      out.append(dot, make('span', '', t('de.ai.thinking')), make('span', 'da-time'));
      drawClock(turn);
    }
    else if (kind === 'changes') {
      const p = make('p');
      if (compared(turn).every((x) => !x.how)) p.append(t('de.ai.nothing'));
      else turn.hunks.forEach((h, i) => p.append(h.same ?? drawHunk(turn, h, i)));
      out.append(p);
    } else if (kind === 'edits') drawEdits(turn);
    else if (kind === 'text' && turn.view) turn.view.grow(textOf(turn));
    else if (kind === 'text') turn.view = preview(out, textOf(turn));
    if (turn.state !== 'run') {
      drawActs(turn);
      turn.acts.classList.toggle('is-in', !!turn.ended);
      turn.ended = false;
    }
    else turn.acts.replaceChildren();
    if (near) log.scrollTop = log.scrollHeight;
  }

  /** One change within a passage; a press leaves it out. */
  function drawHunk(turn, { old, next }, i) {
    const x = make('span', 'da-hunk');
    for (const [tag, text] of [['del', old], ['ins', next]]) {
      if (!text) continue;
      const part = make(tag, '', text);
      part.style.setProperty('--i', Math.min(i >> 1, 12));
      x.append(part);
    }
    if (turn.state !== 'done') return x;
    const draw = () => {
      const on = !turn.off.has(i);
      x.classList.toggle('is-off', !on);
      x.setAttribute('aria-pressed', String(on));
      x.title = t(on ? 'de.ai.leave' : 'de.ai.still');
    };
    const turnOver = () => {
      if (turn.put) return;
      if (!turn.off.delete(i)) turn.off.add(i);
      draw();
      drawActs(turn);
    };
    Object.assign(x, { tabIndex: 0, role: 'button', onclick: turnOver });
    x.onkeydown = (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      turnOver();
    };
    draw();
    return x;
  }

  // ── Changes to single places of the note ──

  const openOf = (turn) => turn.edits.filter((e) => e.state === 'open' && e.there);
  function propose(turn, list) {
    turn.edits.push(...list.map((e) => ({ why: '', ...e, state: 'open', id: ++edits })));
    if (turn.path !== path) return;
    find(turn);
    mark();
  }
  /** Looks for their words in the note as it is now. */
  const find = (turn, anew = false) => editor() && place(turn.edits, editor().text(), editor().start(), anew);
  /** In the note, the words of the newest proposals are marked. */
  function mark() {
    const turn = turns.findLast((x) => x.edits.length);
    editor()?.propose(turn ? openOf(turn) : [], looked);
  }
  function look(id) {
    if (looked === id) return;
    looked = id;
    mark();
  }
  /** `to`: 'in' makes the change, 'out' leaves it, 'open' takes either back. */
  function settle(turn, list, to) {
    const was = list.filter((e) => e.state === 'in');
    const ok = to === 'in' ? editor()?.change(list) : !was.length || editor()?.change(was.map(({ at, from, to: now }) => ({ at, from: now, to: from })));
    if (!ok) emit('toast', { level: 'info', text: t('de.ai.gone') });
    else for (const e of list) e.state = to;
    find(turn);
    mark();
    drawTurn(turn);
  }
  function drawEdits(turn) {
    const can = !!editor() && !editor().view.state.readOnly;
    const text = editor()?.text() || '';
    for (const e of turn.edits) {
      if (!e.el) {
        e.el = make('div', 'da-edit');
        e.go = popupButton('da-edit-go', '', () => {
          if (e.state === 'out') return;
          looked = e.id;
          editor()?.reveal(e.at);
          mark();
        });
        e.acts = make('span', 'da-edit-acts');
        e.el.append(e.go, e.acts);
        e.el.onmouseenter = () => look(e.id);
        e.el.onmouseleave = () => look(0);
      }
      if (e.el.parentNode !== turn.out) turn.out.append(e.el);
      e.el.hidden = !e.there && e.state !== 'in';
      const says = `${e.state} ${can} ${t('de.ai.use')}`;
      if (e.el.hidden || e.says === says) continue;
      const again = !!e.says;
      e.says = says;
      e.el.dataset.state = e.state;
      const [start, after] = around(text, e).map(plain);
      const before = start.trimStart();
      // (Unless the marks are what changes.)
      const [from, to] = plain(e.from) === plain(e.to) ? [e.from, e.to] : [plain(e.from), plain(e.to)];
      const words = make('span', 'da-edit-words');
      if (e.state === 'in') words.append(before, make('b', '', to), after);
      else if (e.state === 'out') words.append(before, from, after);
      else {
        const parts = wordChanges(from, to);
        const shown = isSmall(parts) ? parts : [{ how: -1, text: from }, { how: 1, text: to }];
        words.append(before, ...shown.filter((x) => x.text).map((x) => (x.how ? make(x.how < 0 ? 'del' : 'ins', '', x.text) : x.text)), after);
      }
      e.go.replaceChildren(words, ...(e.why && e.state === 'open' ? [make('small', '', e.why)] : []));
      e.go.title = e.state === 'out' ? '' : t('de.ai.goTo');
      const button = (says1, ico, to) => {
        const b = iconButton(t(says1), ico, () => settle(turn, [e], to));
        b.dataset.e = to;
        return b;
      };
      e.acts.replaceChildren(...(!can ? [] : e.state === 'open' ? [button('de.ai.use', 'check', 'in'), button('de.ai.skip', 'x', 'out')] : [button(e.state === 'in' ? 'de.ai.back' : 'de.ai.still', 'undo', 'open')]));
      if (again) settleIn(words, { y: 4 });
    }
  }
  // A press on marked words of the note: their change beside it.
  document.addEventListener('click', (ev) => {
    const id = el.isConnected && +ev.target.closest?.('.lv-edit')?.dataset.edit;
    const e = id && turns.flatMap((x) => x.edits).find((x) => x.id === id);
    if (!e) return;
    look(id);
    e.el?.scrollIntoView({ block: 'nearest', behavior: still() ? 'auto' : 'smooth' });
  });

  function drawClock({ out, since }) {
    const past = performance.now() - since;
    const at = out?.querySelector('.da-time');
    if (at) at.textContent = past < 2900 ? '' : fmtDuration(Math.round(past / 1000) * 1000);
  }

  function drawActs(turn) {
    const { acts, about } = turn;
    acts.replaceChildren();
    const use = useOf(turn);
    const can = !!editor() && !editor().view.state.readOnly;
    const word = (id, says, run) => {
      const b = popupButton('da-word', says, run);
      b.dataset.a = id;
      acts.append(b);
      return b;
    };
    const ico = (id, says, name, run) => {
      const b = iconButton(says, name, run);
      b.dataset.a = id;
      acts.append(b);
      return b;
    };
    const put = (how) => () => {
      if (editor()?.put(about, textOf(turn), how)) turn.put = how;
      else emit('toast', { level: 'info', text: t('de.ai.gone') });
      drawActs(turn);
      settleIn(acts.querySelector('.da-done'), { y: 6 });
    };
    const left = openOf(turn);
    if (turn.state === 'done' && turn.edits.length) {
      if (can && left.length) word('all', t('de.ai.all', { n: left.length }), () => settle(turn, openOf(turn), 'in')).classList.add('is-main');
      else {
        const made = turn.edits.filter((e) => e.state === 'in').length;
        const done = make('span', 'da-done');
        if (made) setHtml(done, icon('check', 14));
        if (made || can) done.append(t('de.ai.made', { n: made }));
        acts.append(done);
      }
      acts.append(make('span', 'da-gap'));
    } else if (turn.state === 'done') {
      if (can && turn.put) {
        const done = make('span', 'da-done');
        setHtml(done, icon('check', 14));
        done.append(t(turn.put === 'over' ? 'de.ai.isOver' : 'de.ai.isIn'));
        acts.append(done);
      }
      else if (can) {
        const over = () => {
          const b = word('over', t('de.ai.over'), put('over'));
          const lost = !editor().holds(about);
          b.disabled = lost || (turn.changes && textOf(turn) === about.text);
          if (lost) b.title = t('de.ai.gone');
        };
        const under = [t(about.whole ? 'de.ai.toNote' : 'de.ai.under'), put(about.whole ? 'caret' : 'under')];
        if (use === 'over') over();
        // An answer to a question is there to be read; it can still be kept.
        if (use === 'read') ico('under', under[0], 'insert-below', under[1]);
        else word('under', ...under);
        if (use === 'unsure' && !about.whole) over();
        if (use === 'over' || use === 'add') acts.firstChild.classList.add('is-main');
      }
      if (use !== 'read' || turn.put) acts.append(make('span', 'da-gap'));
      if ((use === 'over' || use === 'unsure') && !about.whole && compared(turn)) {
        ico('changes', t('de.ai.changes'), 'file-edit', () => {
          turn.changes = !turn.changes;
          drawTurn(turn);
        }).setAttribute('aria-pressed', String(turn.changes));
      }
      const copy = ico('copy', t('de.ai.copy'), 'copy', () => {
        navigator.clipboard.writeText(textOf(turn)).then(() => {
          setHtml(copy, icon('check', 16));
          settleIn(copy.firstElementChild, { y: 5 });
          setTimeout(() => {
            setHtml(copy, icon('copy', 16));
            settleIn(copy.firstElementChild, { y: -5 });
          }, 1400);
        }, () => {});
      });
    }
    ico('retry', t('de.ai.retry'), 'refresh', () => ask(turn.args, turn.says, { again: turn, adds: turn.adds }));
    if (turn.state === 'done') {
      const lost = turn.edits.filter((e) => e.state === 'open' && !e.there).length;
      const note = [lost && t('de.ai.lost', { n: lost }), turn.cut && t('de.ai.cut'), about.cut && t('de.ai.cutNote', { n: LONGEST.toLocaleString() }), turn.usage && t('de.ai.took', { i: fmtTokens(turn.usage.input_tokens), o: fmtTokens(turn.usage.output_tokens) })].filter(Boolean);
      for (const x of note) acts.append(make('small', '', x));
    }
  }

  onLang(() => {
    if (el.isConnected) show(path, true);
  });

  /** The note in front; its conversation comes back with it. */
  function show(next, anew = false) {
    kindShown = '';
    if (next !== path || anew) {
      path = next;
      turns = kept.get(path) || [];
      picked = null;
    }
    picked = editor()?.passage() || null;
    for (const x of turns) if (x.edits.length) find(x, true);
    looked = 0;
    mark();
    drawLog();
    drawAbout();
    drawFoot();
    fit();
    log.scrollTop = log.scrollHeight;
    if (running?.path === path && !running.about.whole) editor()?.working(running.about);
  }

  return {
    el,
    show,
    pick,
    focus: () => input.focus(),
    /** The note's text changed: the passages move along, and may be others now. */
    edited(changes) {
      for (const { about } of turns) {
        if (!about.whole) about.from = changes.mapPos(Math.min(about.from, changes.length), 1);
      }
      for (const e of turns.flatMap((x) => x.edits)) {
        // Words that were deleted come back behind their place.
        if (e.at >= 0) e.at = changes.mapPos(Math.min(e.at, changes.length), (e.state === 'in' ? e.to : e.there) ? 1 : -1);
      }
      clearTimeout(edited);
      edited = setTimeout(() => {
        if (!el.isConnected || !editor()) return;
        const text = editor().text();
        for (const x of turns) {
          if (x.edits.length) {
            find(x);
            drawTurn(x);
          }
          if (x.state !== 'done' || !x.acts) continue;
          // Taken back with ⌘Z: it can be put there again.
          if (x.put && (x.put === 'over' ? text.startsWith(x.about.text, x.about.from) && !text.startsWith(textOf(x), x.about.from) : !text.includes(textOf(x)))) x.put = null;
          if (!x.put && !x.edits.length) drawActs(x);
        }
        mark();
      }, 200);
    },
    /** A note has another name or place now. */
    moved(from, to) {
      for (const [p, list] of [...kept]) {
        if (p !== from && !p.startsWith(`${from}/`)) continue;
        kept.delete(p);
        kept.set(to + p.slice(from.length), list);
        for (const x of list) x.path = to + p.slice(from.length);
        if (path === p) path = to + p.slice(from.length);
      }
    },
  };
}
