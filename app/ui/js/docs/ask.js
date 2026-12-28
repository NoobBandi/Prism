// "Ask AI" beside a note (GPL-3.0-only): a tab of the panel on the right. It
// asks about the words selected in the note, else about all of it, and an
// answer goes into the note when that is pressed. Nothing changes before.
// ../docs-ask.js has the requests and the models, editor.js the passage.

import { t, onLang } from '../i18n.js';
import { icon } from '../icons.js';
import { emit } from '../state.js';
import { fmtTokens, setHtml } from '../util.js';
import { wordChanges } from './difference.js';
import { popup, popupButton } from './table.js';

const LONGEST = 24000; // as note_ai.rs
const TURNS = 30; // kept for a note, while Prism runs
const EARLIER = 4; // sent along
const TASKS = [['improve', 'wand'], ['fix', 'check-circle'], ['shorter', 'scissors'], ['longer', 'plus'], ['list', 'list'], ['translate', 'languages'], ['summary', 'quote'], ['explain', 'bulb']];
/** For all of a note; the ones without a task of their own are asked in words. */
const WHOLE = [['summary', 'quote'], ['todos', 'check-square'], ['unclear', 'search'], ['goOn', 'pencil']];
/** Their answer stands beside the passage, not for it. */
const ABOUT = new Set(['summary', 'explain']);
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
const short = (s, n) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);
/** On one line, without the marks of Markdown. */
const oneLine = (s) => s.replace(/\*\*|~~|==[\p{S}]?|`|<\/?\w[^<>]*>|!?\[\[(?:[^\]|]*\|)?|\]\]/gu, '').replace(/\s+/g, ' ').trim();

/**
 * `ai`: see noteAi() in ../docs-ask.js. `editor()`: the note's editor, or null;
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

  // ── What it is about ──

  function drawAbout() {
    const all = !picked;
    const words = all ? t('de.ai.whole') : short(oneLine(picked.text), 80);
    setHtml(about, icon(all ? 'file' : 'quote', 14));
    about.append(make('span', '', words));
    about.title = all ? '' : short(picked.text, 400);
    about.dataset.whole = String(all);
    input.placeholder = t(all ? 'de.ai.askNote' : 'de.ai.askWords');
    input.setAttribute('aria-label', t('de.ai'));
    if (!turns.length) drawLog();
  }
  /** The selection in the note is another one. */
  function pick() {
    const now = editor()?.passage() || null;
    if (now?.text === picked?.text && now?.from === picked?.from) return;
    picked = now;
    if (el.isConnected) drawAbout();
  }

  const suggestions = () => (picked
    ? TASKS.map(([id, ico]) => ({ label: t(`de.ai.${id}`) + (id === 'translate' ? '…' : ''), ico, run: id === 'translate' ? (at) => languages(at) : () => ask({ task: id }, t(`de.ai.${id}`)) }))
    : WHOLE.map(([id, ico]) => ({ label: t(`de.ai.${id}`), ico, run: () => ask(id === 'summary' ? { task: id } : { task: 'ask', wish: t(`de.ai.${id}Wish`) }, t(`de.ai.${id}`)) })));
  function menu(at, label, list) {
    const p = popup('da-menu', label, () => input.focus());
    for (const { label: name, ico, art, detail, picked: on, run } of list) {
      const b = popupButton('', '', () => {
        p.close();
        run(at);
      });
      if (art || ico) setHtml(b, art || icon(ico, 16));
      b.append(make('span', '', name));
      if (detail) b.append(make('small', '', detail));
      if (on) {
        const tick = make('i');
        setHtml(tick, icon('check', 14));
        b.append(tick);
      }
      b.setAttribute('role', 'menuitem');
      p.el.append(b);
    }
    p.show(0, 0);
    const [r, size] = [at.getBoundingClientRect(), p.el.getBoundingClientRect()];
    p.show(Math.min(r.left, window.innerWidth - size.width - 8), r.top - size.height - 6 > 8 ? r.top - size.height - 6 : r.bottom + 6);
  }
  const languages = (at) => menu(at.isConnected ? at : input, t('de.ai.toLanguage'), LANGUAGES.map(([label, language]) => ({ label, run: () => ask({ task: 'translate', language }, `${t('de.ai.translate')}${/^\w/.test(label) ? ' ' : ''}${label}`) })));

  // ── The field ──

  function drawFoot() {
    const now = ai.chosen();
    const model = popupButton('da-model', '', () => (now
      ? menu(model, t('de.ai.model'), ai.models().map((m) => ({ label: m.name, detail: m.from, art: m.logo, picked: m.provider === now.provider && m.model === now.model, run: () => {
        ai.choose(m);
        drawFoot();
        input.focus();
      } })))
      : ai.setUp()));
    if (now) {
      setHtml(model, now.logo);
      model.append(make('span', '', now.name));
      model.title = t('de.ai.model');
    } else model.textContent = t('de.ai.noModel');
    const tasks = iconButton(t('de.ai.tasks'), 'wand', () => menu(tasks, t('de.ai.tasks'), suggestions()));
    const send = running ? iconButton(t('de.ai.stop'), 'stop', halt) : iconButton(t('de.ai.send'), 'arrow-up', sendWords);
    send.classList.add('da-send');
    send.disabled = !running && !input.value.trim();
    foot.replaceChildren(tasks, model, send);
  }
  function fit() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(150, input.scrollHeight)}px`;
    const send = foot.querySelector('.da-send');
    if (send && !running) send.disabled = !input.value.trim();
  }
  function sendWords() {
    const words = input.value.trim();
    if (!words || running) return;
    if (ask({ task: 'ask', wish: words }, words)) {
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
      if (running) halt();
      else editor()?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });

  // ── Asking ──

  /** `args`: the task; `says`: how it stands in the conversation; `again`: the turn it takes the place of. */
  function ask(args, says, again = null) {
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
    const turn = { path, args, says, about, answer: '', state: 'run', changes: args.task === 'fix' };
    const earlier = (again ? turns.slice(0, turns.indexOf(again)) : turns).filter((x) => x.answer && x.state === 'done').slice(-EARLIER);
    if (again) turns.splice(turns.indexOf(again), 1, turn);
    else turns.push(turn);
    if (turns.length > TURNS) turns.shift().view?.destroy();
    kept.set(path, turns);
    running = turn;
    again?.view?.destroy();
    drawLog();
    drawFoot();
    log.scrollTop = log.scrollHeight;
    const passage = (x) => ({ ...x.args, text: x.about.text, whole: !!x.about.whole, cell: !!x.about.cell });
    stop = ai.ask({ ...passage(turn), title: path.split('/').pop().replace(/\.(md|markdown)$/i, ''), before: about.before || '', after: about.after || '', earlier: earlier.map((x) => ({ ...passage(x), answer: x.answer })) }, (ev) => {
      if (ev.t === 'text') turn.answer = ev.text;
      else if (ev.t === 'done') {
        Object.assign(turn, { answer: ev.text, cut: !!ev.cut, usage: ev.usage });
        end(turn, ev.text.trim() ? '' : t('de.ai.empty'));
        return;
      } else {
        end(turn, ev.error);
        return;
      }
      drawTurn(turn);
    });
    return true;
  }
  function end(turn, error) {
    Object.assign(turn, { state: error ? 'error' : 'done', error });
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
    if (turn.answer.trim()) end(turn, '');
    else {
      turns = turns.filter((x) => x !== turn);
      kept.set(turn.path, turn.path === path ? turns : (kept.get(turn.path) || []).filter((x) => x !== turn));
      running = null;
      stop = null;
      if (turn.args.task === 'ask' && !input.value) input.value = turn.args.wish;
      drawLog();
      drawFoot();
      fit();
    }
  }

  // ── The conversation ──

  function drawLog() {
    if (turns.length) {
      const clear = make('button', 'da-clear', t('de.ai.clear'));
      clear.type = 'button';
      clear.onclick = () => {
        if (running) halt();
        for (const x of turns) x.view?.destroy();
        turns = [];
        kept.delete(path);
        drawLog();
        input.focus();
      };
      log.replaceChildren(clear, ...turns.map((x) => (x.el ||= make('div', 'da-turn'))));
      turns.forEach(drawTurn);
      return;
    }
    const list = make('div', 'da-first');
    list.append(make('p', '', t(picked ? 'de.ai.forWords' : 'de.ai.forNote')));
    for (const { label, ico, run } of suggestions()) {
      const b = popupButton('', '', () => run(b));
      setHtml(b, icon(ico, 16));
      b.append(make('span', '', label));
      list.append(b);
    }
    if (!picked) list.append(make('p', 'da-tip', t('de.ai.tip')));
    log.replaceChildren(list);
  }

  const compared = (turn) => {
    if (turn.comparedOf !== turn.answer) Object.assign(turn, { comparedOf: turn.answer, parts: wordChanges(turn.about.text, turn.answer) });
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
      turn.out = make('div', 'da-out');
      turn.acts = make('div', 'da-acts');
      root.append(ask, turn.out, turn.acts);
    }
    const { out } = turn;
    const kind = turn.state === 'error' ? 'error' : !turn.answer ? 'wait' : turn.state === 'done' && turn.changes && compared(turn) ? 'changes' : 'text';
    if (kind !== out.dataset.kind || kind !== 'text') {
      turn.view?.destroy();
      turn.view = null;
      out.replaceChildren();
      out.dataset.kind = kind;
    }
    if (kind === 'error') out.append(make('p', '', turn.error));
    else if (kind === 'wait') out.append(make('span', 'pr-spin is-sm'), make('span', '', t('de.ai.thinking')));
    else if (kind === 'changes') {
      const parts = compared(turn);
      const p = make('p');
      if (parts.every((x) => !x.how)) p.append(t('de.ai.nothing'));
      else for (const { how, text } of parts) p.append(how ? make(how < 0 ? 'del' : 'ins', '', text) : text);
      out.append(p);
    } else if (turn.view) turn.view.setText(turn.answer);
    else turn.view = preview(out, turn.answer);
    if (turn.state !== 'run') drawActs(turn);
    else turn.acts.replaceChildren();
    if (near) log.scrollTop = log.scrollHeight;
  }

  function drawActs(turn) {
    const { acts, about } = turn;
    acts.replaceChildren();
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
      if (editor()?.put(about, turn.answer, how)) turn.put = how;
      else emit('toast', { level: 'info', text: t('de.ai.gone') });
      drawActs(turn);
    };
    if (turn.state === 'done') {
      if (can && turn.put) acts.append(make('span', 'da-done', t(turn.put === 'over' ? 'de.ai.isOver' : 'de.ai.isIn')));
      else if (can) {
        const over = () => {
          const b = word('over', t('de.ai.over'), put('over'));
          const gone = !editor().holds(about);
          b.disabled = gone;
          if (gone) b.title = t('de.ai.gone');
        };
        const under = () => word('under', t(about.whole ? 'de.ai.toNote' : 'de.ai.under'), put(about.whole ? 'caret' : 'under'));
        if (about.whole) under();
        else if (ABOUT.has(turn.args.task)) {
          under();
          over();
        } else {
          over();
          under();
        }
        acts.firstChild.classList.add('is-main');
      }
      acts.append(make('span', 'da-gap'));
      if (!about.whole && !ABOUT.has(turn.args.task) && compared(turn)) {
        ico('changes', t('de.ai.changes'), 'file-edit', () => {
          turn.changes = !turn.changes;
          drawTurn(turn);
        }).setAttribute('aria-pressed', String(turn.changes));
      }
      ico('copy', t('de.ai.copy'), 'copy', () => {
        navigator.clipboard.writeText(turn.answer).then(() => emit('toast', { level: 'info', text: t('de.ai.copied') }), () => {});
      });
    }
    ico('retry', t('de.ai.retry'), 'refresh', () => ask(turn.args, turn.says, turn));
    if (turn.state === 'done') {
      const note = [turn.cut && t('de.ai.cut'), about.cut && t('de.ai.cutNote', { n: LONGEST.toLocaleString() }), turn.usage && t('de.ai.took', { i: fmtTokens(turn.usage.input_tokens), o: fmtTokens(turn.usage.output_tokens) })].filter(Boolean);
      for (const x of note) acts.append(make('small', '', x));
    }
  }

  onLang(() => {
    if (el.isConnected) show(path, true);
  });

  /** The note in front; its conversation comes back with it. */
  function show(next, anew = false) {
    if (next !== path || anew) {
      path = next;
      turns = kept.get(path) || [];
      picked = null;
    }
    picked = editor()?.passage() || null;
    drawLog();
    drawAbout();
    drawFoot();
    fit();
    log.scrollTop = log.scrollHeight;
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
      clearTimeout(edited);
      edited = setTimeout(() => {
        if (!el.isConnected || !editor()) return;
        const text = editor().text();
        for (const x of turns) {
          if (x.state !== 'done' || !x.acts) continue;
          // Taken back with ⌘Z: it can be put there again.
          if (x.put && (x.put === 'over' ? text.startsWith(x.about.text, x.about.from) && !text.startsWith(x.answer, x.about.from) : !text.includes(x.answer))) x.put = null;
          if (!x.put) drawActs(x);
        }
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
