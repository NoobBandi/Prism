// Composer editor: a plain textarea that grows real code blocks.
//
// What it does (the features most chat/coding apps converge on):
//   • Typing ``` at the start of a line turns it into a code block right away
//     (Slack/Notion style; also after an IME commit or Shift+Enter, and a whole
//     ```…``` typed out is split into blocks). The language is detected as you
//     type and can be set in the block header. Tab indents, Enter is a newline;
//     ``` on the last line, Esc or ↓ at the end leaves it. Backspace in an empty
//     block removes it.
//   • Paste: code copied from VS Code (its clipboard carries the language) or
//     anything that looks like code (≥ 3 lines) becomes a code block with a
//     detected language — one click turns it back into plain text. Very long
//     plain text becomes a compact "pasted text" chip instead of flooding the box.
//   • "/" at the start opens quick commands; ↑ in an empty box recalls earlier
//     messages; drafts are kept per conversation.
//   • ⌘/Ctrl+Enter always sends; Enter sends outside code blocks.
//   • Files (attachments.js) show as chips in the same row as pasted text;
//     pasting files or a screenshot attaches them (`onFiles`).
// The message is serialised to Markdown (code blocks fenced, pasted chips
// appended as fenced text), so the engine and transcripts stay plain text.
// Files are kept apart (`files()`); the composer serialises them.

import { html, setHtml, morph, reveal, still, $ } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { paintNotes, markSelected, noteKey, snapNotes, keyDir } from './docs/chips.js';
import { fileChipHtml, imageChipHtml, openLightbox } from './attachments.js';

const LONG_CHARS = 2400;
const LONG_LINES = 40;

// ── Language detection ──────────────────────────────────────────────────────

const VSCODE_LANG = { typescriptreact: 'tsx', javascriptreact: 'jsx', shellscript: 'bash', plaintext: '', 'objective-c': 'objc', csharp: 'cs' };

export function looksLikeCode(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  if (lines.length < 3) return false;
  let score = 0;
  for (const l of lines) {
    if (
      /[;{}]\s*$/.test(l) ||
      /^\s{2,}\S/.test(l) ||
      /^\t+\S/.test(l) ||
      /^\s*(import|export|from|def|class|fn|let|const|var|function|pub|use|impl|struct|enum|#include|package|public|private|return|if|elif|else|for|while|match|async|await|SELECT|INSERT|UPDATE|CREATE)\b/.test(l) ||
      /=>|::|->|\)\s*\{|^\s*<\/?[a-zA-Z][\w-]*[\s>]|^\s*[#$]\s|^\s*\/\/|^\s*#!/.test(l)
    )
      score += 1;
  }
  return score / lines.length >= 0.45;
}

export function detectLang(text) {
  const s = text.trim();
  if (/^[[{]/.test(s)) {
    try {
      JSON.parse(s);
      return 'json';
    } catch {}
  }
  const has = (re) => re.test(text);
  if (has(/^(diff --git|--- a\/|\+\+\+ b\/|@@ )/m)) return 'diff';
  if (has(/\bfn\s+\w+\s*[(<]|\blet\s+mut\b|\bimpl\b|\bpub\s+(fn|struct|enum)\b|::\w+|println!\(/)) return 'rust';
  if (has(/^\s*(def|class)\s+\w+.*:\s*$|^\s*from\s+[\w.]+\s+import\b|^\s*import\s+\w+\s*$|\bself\.\w+|print\(f?["']/m)) return 'python';
  if (has(/^\s*package\s+\w+|\bfunc\s+(\(\w+\s+\*?\w+\)\s*)?\w+\(|:=/m)) return 'go';
  if (has(/^\s*#include\s*[<"]|\bstd::|\bint\s+main\s*\(/m)) return 'cpp';
  if (has(/\bpublic\s+(static\s+)?(class|void)\b|System\.out\./)) return 'java';
  if (has(/^\s*import\s+(SwiftUI|Foundation|UIKit)|\bfunc\s+\w+\(.*\)\s*->/m)) return 'swift';
  if (has(/<\/?[A-Z]\w*[\s/>]|className=|useState\(/)) return /:\s*(string|number|boolean)\b|interface\s+\w+/.test(text) ? 'tsx' : 'jsx';
  if (has(/\binterface\s+\w+|\btype\s+\w+\s*=|:\s*(string|number|boolean|void)\b|\bas\s+const\b/)) return 'ts';
  if (has(/\b(const|let|var)\s+\w+\s*=|=>|\bfunction\s+\w*\(|console\.log|require\(|module\.exports/)) return 'js';
  if (has(/^\s*<(!doctype|html|div|span|head|body|section|template)\b/im)) return 'html';
  if (has(/^\s*[.#]?[\w-]+(\s*[,>+~]\s*[.#]?[\w-]+)*\s*\{\s*$/m) && has(/^\s*[\w-]+\s*:\s*[^;]+;\s*$/m)) return 'css';
  if (has(/^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\s/im)) return 'sql';
  if (has(/^#!\/(usr\/)?bin\/(env\s+)?(ba|z)?sh|^\s*\$\s|^\s*(sudo|npm|pnpm|yarn|cargo|git|cd|ls|brew|pip|curl)\s/m)) return 'bash';
  if (has(/^\s*\[[\w.-]+\]\s*$/m) && has(/^\s*[\w-]+\s*=\s*\S/m)) return 'toml';
  if (has(/^\s*[\w-]+:\s*(\S.*)?$/m) && !has(/[;{}]/)) return 'yaml';
  return '';
}

// ── Markdown (de)serialisation ──────────────────────────────────────────────

/** Splits markdown into [{kind:'text'|'code', text, lang}] on ``` fences. */
export function parseFences(md) {
  const out = [];
  const re = /^```([\w+#.-]*)[ \t]*\n([\s\S]*?)\n?^```[ \t]*$/gm;
  let last = 0;
  let m;
  while ((m = re.exec(md))) {
    const before = md.slice(last, m.index).replace(/\n+$/, '');
    if (before || !out.length) out.push({ kind: 'text', text: before });
    out.push({ kind: 'code', lang: m[1] || '', text: m[2] });
    last = m.index + m[0].length;
    // Blank lines after a block only set it apart (value() writes one).
    while (md[last] === '\n') last += 1;
  }
  out.push({ kind: 'text', text: md.slice(last) });
  return out;
}

// ── Editor ──────────────────────────────────────────────────────────────────

/** The space between two pieces of text, one of them dictated: beside Latin words, not between Chinese. */
function glue(a, b) {
  if (!a || !b || /\s$/.test(a) || /^\s/.test(b)) return '';
  const latin = /[\p{Script=Latin}\p{N}]/u;
  const [p, n] = [[...a].at(-1), [...b][0]];
  const wide = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u;
  return (latin.test(n) && !/[\u3000-\u303f\uff00-\uffef([{/"'“‘]/u.test(p)) || (latin.test(p) && /\p{Script=Han}/u.test(n)) || (/[.,!?;:)]/.test(p) && !wide.test(n)) ? ' ' : '';
}

export function createEditor({ host, attachRow, first, onChange, onSubmit, onEscape, commands, skills = () => [], mentions = () => [], onFiles, imageWarn }) {
  const attachments = []; // { id, text }
  let files = []; // attachments.js items: { id, cat, name, status, … }
  let attachSeq = 0;
  let slash = null; // { kind: 'cmd' | 'skill', items, idx, ta, from }
  let histIdx = -1;
  let histDraft = null;
  let getHistory = () => [];

  // The tags over `[[note]]`s (docs/chips.js): one layer per text segment, first in the box.
  const tags = document.createElement('div');
  tags.className = 'pr-note-tags';
  tags.setAttribute('aria-hidden', 'true');
  host.prepend(tags);

  let heard = null; // the words of a dictation, standing in for the text segment they go into
  let lastText = first;
  const segs = () => [...host.children].filter((el) => el !== tags && el !== heard);
  const isCode = (el) => el?.classList?.contains('pr-code-seg');
  const areaOf = (seg) => (isCode(seg) ? $('.pr-code-input', seg) : seg);

  function autosize(ta) {
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }
  const sizeAll = () => {
    segs().forEach((s) => autosize(areaOf(s)));
    paintTags();
  };
  const texts = () => segs().filter((s) => !isCode(s));
  function paintTags() {
    const list = texts();
    while (tags.children.length > list.length) tags.lastChild.remove();
    list.forEach((ta, i) => {
      let m = tags.children[i];
      if (!m) {
        m = document.createElement('div');
        m.className = 'pr-note-mirror';
        tags.append(m);
      }
      paintNotes(ta, m);
    });
  }
  const markTags = () => texts().forEach((ta, i) => tags.children[i] && markSelected(ta, tags.children[i]));

  function textSeg(value = '') {
    const ta = document.createElement('textarea');
    ta.className = 'ag-v2-composer-input pr-input pr-seg-text is-extra';
    ta.rows = 1;
    ta.spellcheck = false;
    ta.value = value;
    return ta;
  }

  function codeSeg(lang = '', value = '', { pasted = false } = {}) {
    const el = document.createElement('div');
    el.className = 'pr-code-seg';
    el.dataset.lang = lang;
    setHtml(
      el,
      html`<div class="pr-code-head">
          <span class="pr-code-glyph" aria-hidden="true">${icon('code', 12)}</span>
          <input class="pr-code-lang" value="${lang}" placeholder="${t('ed.lang')}" spellcheck="false" aria-label="${t('ed.lang')}" />
          <span class="pr-code-hint">${t('ed.codeHint')}</span>
          ${pasted ? html`<button type="button" class="pr-code-btn" data-ed="unwrap" title="${t('ed.unwrapDesc')}">${icon('undo', 11)}<span>${t('ed.unwrap')}</span></button>` : ''}
          <button type="button" class="pr-code-btn is-icon" data-ed="remove-code" title="${t('ed.removeCode')}" aria-label="${t('ed.removeCode')}">${icon('x-circle', 12)}</button>
        </div>
        <textarea class="pr-code-input" rows="1" wrap="off" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>`,
    );
    $('.pr-code-input', el).value = value;
    syncLang(el);
    return el;
  }

  /** Shows the detected language as the header placeholder until one is typed. */
  function syncLang(seg) {
    const inp = $('.pr-code-lang', seg);
    if (inp.value.trim()) return;
    const guess = detectLang($('.pr-code-input', seg).value);
    inp.placeholder = guess || t('ed.lang');
    seg.dataset.lang = guess;
  }

  /**
   * Turns fences typed into a text segment into real code blocks:
   * a complete ```…``` pair is split out; an opening ``` line becomes a block
   * as soon as the third backtick lands (or once the caret has moved past it),
   * and whatever follows it moves into the block.
   */
  function fenceCheck(ta) {
    const v = ta.value;
    const m = /^```([\w+#.-]*)[ \t]*$/m.exec(v);
    if (!m) return false;
    const pos = ta.selectionStart;
    const lineEnd = m.index + m[0].length;
    if (/^```[\w+#.-]*[ \t]*\n[\s\S]*?\n```[ \t]*$/m.test(v)) {
      const parts = parseFences(v);
      ta.value = parts[0].kind === 'text' ? parts[0].text : '';
      let cur = ta;
      for (const p of parts.slice(parts[0].kind === 'text' ? 1 : 0)) {
        const el = p.kind === 'code' ? codeSeg(p.lang, p.text) : textSeg(p.text);
        cur.after(el);
        cur = el;
      }
      if (isCode(cur)) cur.after(textSeg(''));
      sizeAll();
      changed();
      focusSeg(isCode(cur) ? cur.nextElementSibling : cur);
      return true;
    }
    const onFenceLine = pos >= m.index && pos <= lineEnd;
    if (onFenceLine && !(m[1] === '' && pos === lineEnd)) return false; // still typing ```lang
    const before = v.slice(0, m.index).replace(/\n+$/, '');
    const rest = v.slice(lineEnd).replace(/^\n/, '');
    const caret = Math.max(0, pos - lineEnd - 1);
    ta.value = before;
    autosize(ta);
    const code = insertCode(ta, m[1], rest);
    const area = $('.pr-code-input', code);
    const at = onFenceLine ? 0 : Math.min(caret, rest.length);
    area.setSelectionRange(at, at);
    return true;
  }

  /** Inserts a code block after `seg`; following text goes into a new text segment. */
  function insertCode(seg, lang, value, { after = '', pasted = false, focus = true } = {}) {
    const code = codeSeg(lang, value, { pasted });
    seg.after(code);
    let next = code.nextElementSibling;
    if (after || !next) {
      const tx = textSeg(after);
      code.after(tx);
      next = tx;
    }
    if (pasted) code.animate([{ opacity: 0, transform: 'translateY(4px) scale(.99)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.23,1,.32,1)' });
    sizeAll();
    const ta = $('.pr-code-input', code);
    if (focus) {
      if (pasted) {
        next.focus();
        next.setSelectionRange(0, 0);
      } else {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    }
    changed();
    return code;
  }

  /** Removes a code block, merging the text around it. */
  function removeCode(code, { keepText = false } = {}) {
    const prev = code.previousElementSibling;
    const next = code.nextElementSibling;
    const body = keepText ? $('.pr-code-input', code).value : '';
    const caretAt = prev && !isCode(prev) ? prev.value.length : 0;
    code.remove();
    if (prev && !isCode(prev)) {
      const join = [prev.value, body, next && !isCode(next) ? next.value : ''].filter((x) => x !== '').join('\n');
      if (next && !isCode(next)) next.remove();
      prev.value = join;
      prev.focus();
      const pos = keepText ? caretAt + (caretAt ? 1 : 0) + body.length : caretAt;
      prev.setSelectionRange(pos, pos);
    } else if (next && !isCode(next)) {
      next.value = [body, next.value].filter(Boolean).join('\n');
      next.focus();
    }
    sizeAll();
    changed();
  }

  function focusSeg(seg, atEnd = true) {
    const ta = areaOf(seg);
    ta.focus();
    const p = atEnd ? ta.value.length : 0;
    ta.setSelectionRange(p, p);
  }

  function leaveCode(code) {
    let next = code.nextElementSibling;
    if (!next) {
      next = textSeg('');
      code.after(next);
      sizeAll();
    }
    focusSeg(next, false);
  }

  // ── attachments (long pastes) ──
  // The chips are patched in place (a re-render doesn't replay their pop-in);
  // the row opens and closes its room in the box instead of making it jump,
  // and a chip that goes folds away (data-reveal, set by attachments.js).
  let attachOpen = false;
  function renderAttach() {
    const show = !!(attachments.length || files.length);
    if (!show) {
      if (!attachOpen) return;
      attachOpen = false;
      reveal(attachRow, false, {
        done: () => {
          attachRow.hidden = true;
          attachRow.replaceChildren();
        },
      });
      return;
    }
    const opening = !attachOpen;
    attachOpen = true;
    attachRow.hidden = false;
    const warn = !!imageWarn?.();
    morph(
      attachRow,
      html`${files.map((f) => (f.cat === 'image' ? imageChipHtml(f, { removable: true, warn }) : fileChipHtml(f, { removable: true })))}${attachments.map((a) => {
        const lines = a.text.split('\n').length;
        const head = a.text.trim().split('\n')[0].slice(0, 80);
        return html`<div class="pr-paste-chip" data-id="${a.id}">
          <button type="button" class="pr-paste-main" data-ed="peek" data-id="${a.id}" title="${t('ed.peek')}">
            <span class="pr-paste-ico">${icon('file', 18)}</span>
            <span class="pr-paste-copy"><b>${t('ed.pasted')}</b><small>${t('ed.pastedMeta', { l: lines, c: a.text.length >= 1000 ? `${(a.text.length / 1000).toFixed(1)}k` : a.text.length })} · ${head}</small></span>
          </button>
          <button type="button" class="pr-paste-x" data-ed="inline" data-id="${a.id}" title="${t('ed.inline')}">${icon('edit', 12)}</button>
          <button type="button" class="pr-paste-x" data-ed="drop" data-id="${a.id}" title="${t('ed.drop')}" aria-label="${t('ed.drop')}">${icon('x-circle', 12)}</button>
          ${a.peek ? html`<pre class="pr-paste-peek">${a.text.split('\n').slice(0, 14).join('\n')}${lines > 14 ? '\n…' : ''}</pre>` : ''}
        </div>`;
      })}`,
    );
    if (opening) reveal(attachRow, true);
  }

  // ── serialisation ──
  function value() {
    const parts = [];
    for (const s of segs()) {
      if (isCode(s)) {
        const body = $('.pr-code-input', s).value.replace(/\s+$/, '');
        const lang = $('.pr-code-lang', s).value.trim() || detectLang(body);
        if (body) parts.push(`\`\`\`${lang}\n${body}\n\`\`\``);
      } else if (s.value.trim()) parts.push(s.value.replace(/\s+$/, ''));
    }
    for (const a of attachments) parts.push(`\`\`\`text\n${a.text.replace(/\s+$/, '')}\n\`\`\``);
    return parts.join('\n\n').trim();
  }
  const isEmpty = () => !value();

  // `still`: the text is swapped wholesale (a draft, a recalled message), so
  // the chips row follows at once.
  function setValue(md = '', { focus = true, still: quiet = false } = {}) {
    for (const s of segs()) if (s !== first) s.remove();
    attachments.length = 0;
    if (quiet) still(renderAttach);
    else renderAttach();
    const parts = parseFences(md);
    first.value = parts[0]?.kind === 'text' ? parts[0].text : '';
    let cur = first;
    for (const p of parts.slice(parts[0]?.kind === 'text' ? 1 : 0)) {
      const el = p.kind === 'code' ? codeSeg(p.lang, p.text) : textSeg(p.text);
      if (p.kind === 'code') $('.pr-code-input', el).value = p.text;
      cur.after(el);
      cur = el;
    }
    if (isCode(cur)) cur.after(textSeg(''));
    sizeAll();
    if (focus) focusSeg(segs()[segs().length - 1]);
    changed();
  }

  function clear() {
    files = [];
    setValue('', { focus: false });
    histIdx = -1;
    histDraft = null;
  }

  function changed() {
    const had = host.dataset.hasCode;
    host.dataset.hasCode = String(segs().some(isCode));
    if (had !== host.dataset.hasCode) sizeAll();
    else paintTags();
    onChange?.();
  }

  // ── slash commands ──
  function slashQuery() {
    if (document.activeElement !== first || segs().length > 1) return null;
    const m = /^\/(\S*)$/.exec(first.value);
    return m && first.selectionStart === first.value.length ? m[1].toLowerCase() : null;
  }
  /** `$skill` being typed before the caret: { ta, from, q }. */
  function skillQuery() {
    const ta = document.activeElement;
    if (!ta || !host.contains(ta) || !ta.matches('textarea.pr-seg-text') || ta.selectionStart !== ta.selectionEnd) return null;
    const m = /(^|\s)\$([\w.-]{0,64})$/.exec(ta.value.slice(0, ta.selectionStart));
    return m ? { ta, from: ta.selectionStart - m[2].length - 1, q: m[2].toLowerCase() } : null;
  }
  /** `@member` (group conversations) or `@note` being typed before the caret: { ta, from, q }. */
  function mentionQuery() {
    const ta = document.activeElement;
    if (!ta || !host.contains(ta) || !ta.matches('textarea.pr-seg-text') || ta.selectionStart !== ta.selectionEnd) return null;
    const m = /(^|\s)@([^\s@]{0,40})$/.exec(ta.value.slice(0, ta.selectionStart));
    return m ? { ta, from: ta.selectionStart - m[2].length - 1, q: m[2].toLowerCase() } : null;
  }
  function renderSlash() {
    const q = slashQuery();
    let items = q == null ? [] : commands().filter((c) => c.id.startsWith(q) || t(c.label).toLowerCase().includes(q));
    let kind = 'cmd';
    let at = null;
    if (!items.length && (at = skillQuery())) {
      kind = 'skill';
      const all = skills() || [];
      items = all
        .filter((s) => s.name.toLowerCase().startsWith(at.q))
        .concat(all.filter((s) => !s.name.toLowerCase().startsWith(at.q) && s.name.toLowerCase().includes(at.q)))
        .slice(0, 8)
        .map((s) => ({ id: s.name, desc: s.description }));
    }
    if (!items.length && (at = mentionQuery())) {
      kind = 'member';
      items = (mentions(at.q) || []).slice(0, 8);
    }
    let pop = $('.pr-slash', host.parentElement);
    if (!items.length) {
      pop?.remove();
      slash = null;
      return;
    }
    slash = { kind, items, idx: slash?.kind === kind ? Math.min(slash.idx || 0, items.length - 1) : 0, ta: at?.ta, from: at?.from };
    if (!pop) {
      pop = document.createElement('div');
      pop.className = 'pr-slash';
      pop.setAttribute('role', 'listbox');
      host.parentElement.appendChild(pop);
    }
    setHtml(
      pop,
      kind === 'member'
        ? html`${items.map(
            (c, i) => html`${i && !c.note === !items[i - 1].note ? '' : html`<div class="pr-slash-label">${t(c.note ? 'dv.nav' : 'grp.mention')}</div>`}<button type="button" role="option" class="pr-slash-item is-skill ${c.note ? 'is-note' : ''}" data-ed="slash" data-id="${c.id}" aria-selected="${i === slash.idx}">
              <span class="pr-slash-ico">${icon(c.note ? 'book' : 'agents', 13)}</span><span class="pr-slash-name">${c.note ? c.name : `@${c.id}`}</span><span class="pr-slash-desc">${c.desc}</span>
              ${i === slash.idx ? html`<kbd>↵</kbd>` : ''}</button>`,
          )}`
        : kind === 'skill'
        ? html`<div class="pr-slash-label">${t('ed.skills')}</div>${items.map(
            (c, i) => html`<button type="button" role="option" class="pr-slash-item is-skill" data-ed="slash" data-id="${c.id}" aria-selected="${i === slash.idx}">
              <span class="pr-slash-ico">${icon('sparkle', 13)}</span><span class="pr-slash-name">$${c.id}</span><span class="pr-slash-desc">${c.desc}</span>
              ${i === slash.idx ? html`<kbd>↵</kbd>` : ''}</button>`,
          )}`
        : html`<div class="pr-slash-label">${t('ed.commands')}</div>${items.map(
            (c, i) => html`<button type="button" role="option" class="pr-slash-item" data-ed="slash" data-id="${c.id}" aria-selected="${i === slash.idx}">
              <span class="pr-slash-ico">${icon(c.icon, 13)}</span><span class="pr-slash-name">/${c.id}</span><span class="pr-slash-desc">${t(c.label)}</span>
              ${i === slash.idx ? html`<kbd>↵</kbd>` : ''}</button>`,
          )}`,
    );
  }
  function runSlash(id) {
    if (slash?.kind === 'skill' || slash?.kind === 'member') {
      const { ta, from, kind } = slash;
      $('.pr-slash', host.parentElement)?.remove();
      slash = null;
      const end = ta.selectionStart;
      const ins = id.startsWith('[[') ? `${id} ` : `${kind === 'member' ? '@' : '$'}${id} `;
      ta.value = ta.value.slice(0, from) + ins + ta.value.slice(end).replace(/^ /, '');
      ta.selectionStart = ta.selectionEnd = from + ins.length;
      ta.focus();
      autosize(ta);
      changed();
      return;
    }
    const c = commands().find((x) => x.id === id);
    $('.pr-slash', host.parentElement)?.remove();
    slash = null;
    first.value = '';
    autosize(first);
    changed();
    c?.run();
  }

  // ── history (↑ / ↓ in an empty box) ──
  function recall(dir) {
    const hist = getHistory();
    if (!hist.length) return false;
    if (histIdx === -1) {
      if (dir > 0) return false;
      histDraft = value();
    }
    const next = histIdx + (dir < 0 ? 1 : -1);
    if (next >= hist.length) return true;
    histIdx = next;
    const text = histIdx === -1 ? histDraft || '' : hist[hist.length - 1 - histIdx];
    setValue(text, { still: true });
    return true;
  }

  // ── events ──
  host.addEventListener('input', (e) => {
    const ta = e.target;
    if (ta.matches('textarea')) autosize(ta);
    if (ta.matches('.pr-code-lang')) {
      const seg = ta.closest('.pr-code-seg');
      seg.dataset.lang = ta.value.trim();
      syncLang(seg);
    }
    if (ta.matches('.pr-code-input') && !e.isComposing) {
      const seg = ta.closest('.pr-code-seg');
      syncLang(seg);
      // ``` typed on the last line closes the block, like Slack.
      const v = ta.value;
      if (ta.selectionStart === v.length && /(^|\n)[ \t]*```$/.test(v) && v.trim() !== '```') {
        ta.value = v.replace(/\n?[ \t]*```$/, '');
        autosize(ta);
        leaveCode(seg);
        changed();
        return;
      }
    }
    if (ta.matches('textarea.pr-seg-text') && !e.isComposing && fenceCheck(ta)) return;
    if (ta !== first || !first.value.startsWith('/')) histIdx = -1;
    renderSlash();
    changed();
  });

  // IMEs (注音/拼音) commit text without a regular input pass.
  host.addEventListener('compositionend', (e) => {
    if (e.target.matches?.('textarea.pr-seg-text')) queueMicrotask(() => fenceCheck(e.target));
  });

  host.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const ta = e.target;
    const code = ta.closest?.('.pr-code-seg');

    if (slash && (ta === first || ta === slash.ta)) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        slash.idx = (slash.idx + (e.key === 'ArrowDown' ? 1 : -1) + slash.items.length) % slash.items.length;
        renderSlash();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        runSlash(slash.items[slash.idx].id);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        $('.pr-slash', host.parentElement)?.remove();
        slash = null;
        return;
      }
    }

    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      onSubmit();
      return;
    }

    if (ta.matches('.pr-code-lang')) {
      if (e.key === 'Enter' || e.key === 'ArrowDown') {
        e.preventDefault();
        focusSeg(code, false);
      }
      return;
    }

    if (code && ta.matches('.pr-code-input')) {
      const v = ta.value;
      const pos = ta.selectionStart;
      const lineStart = v.lastIndexOf('\n', pos - 1) + 1;
      if (e.key === 'Tab') {
        e.preventDefault();
        if (e.shiftKey) {
          if (v.slice(lineStart, lineStart + 2) === '  ') {
            ta.setRangeText('', lineStart, lineStart + 2, 'preserve');
          }
        } else ta.setRangeText('  ', pos, ta.selectionEnd, 'end');
        autosize(ta);
        changed();
        return;
      }
      if (e.key === 'Enter') {
        const line = v.slice(lineStart, pos);
        if (/^\s*```\s*$/.test(line) && pos === v.length) {
          // ``` on the last line closes the block.
          e.preventDefault();
          ta.value = v.slice(0, lineStart).replace(/\n$/, '');
          autosize(ta);
          leaveCode(code);
          changed();
          return;
        }
        // Keep the indentation of the current line.
        const indent = /^[ \t]*/.exec(v.slice(lineStart))[0];
        if (indent && !e.shiftKey) {
          e.preventDefault();
          ta.setRangeText(`\n${indent}`, pos, ta.selectionEnd, 'end');
          autosize(ta);
          changed();
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        leaveCode(code);
        return;
      }
      // A closing bracket on a blank indented line steps back one level.
      if ((e.key === '}' || e.key === ']' || e.key === ')') && /^ {2,}$/.test(v.slice(lineStart, pos))) {
        ta.setRangeText('', pos - 2, pos, 'end');
        return;
      }
      if (e.key === 'Backspace' && !v && ta.selectionStart === 0) {
        e.preventDefault();
        removeCode(code);
        return;
      }
      if (e.key === 'ArrowDown' && pos === v.length && code.nextElementSibling) {
        e.preventDefault();
        focusSeg(code.nextElementSibling, false);
        return;
      }
      if (e.key === 'ArrowUp' && v.lastIndexOf('\n', pos - 1) === -1 && code.previousElementSibling) {
        e.preventDefault();
        focusSeg(code.previousElementSibling, true);
        return;
      }
      return;
    }

    // Plain text segment.
    if (!ta.matches('textarea')) return;
    if (noteKey(e, ta)) return markTags();
    const v = ta.value;
    const pos = ta.selectionStart;
    if (e.key === 'Enter' && !e.shiftKey) {
      const lineStart = v.lastIndexOf('\n', pos - 1) + 1;
      const lineEnd = v.indexOf('\n', pos) === -1 ? v.length : v.indexOf('\n', pos);
      const fence = /^```([\w+#.-]*)\s*$/.exec(v.slice(lineStart, lineEnd));
      if (fence) {
        e.preventDefault();
        ta.value = v.slice(0, lineStart).replace(/\n$/, '');
        autosize(ta);
        insertCode(ta, fence[1] || '', '', { after: v.slice(lineEnd + 1) });
        return;
      }
      e.preventDefault();
      onSubmit();
      return;
    }
    if (e.key === 'ArrowUp' && ta === first && segs().length === 1 && !attachments.length && (!v || histIdx !== -1) && pos === 0) {
      if (recall(-1)) e.preventDefault();
      return;
    }
    if (e.key === 'ArrowDown' && histIdx !== -1 && segs().length === 1 && pos === v.length) {
      if (recall(1)) e.preventDefault();
      return;
    }
    const prev = ta.previousElementSibling;
    const next = ta.nextElementSibling;
    if (e.key === 'Backspace' && pos === 0 && ta.selectionEnd === 0 && isCode(prev)) {
      e.preventDefault();
      focusSeg(prev, true);
      return;
    }
    if (e.key === 'ArrowUp' && v.lastIndexOf('\n', pos - 1) === -1 && isCode(prev)) {
      e.preventDefault();
      focusSeg(prev, true);
      return;
    }
    if (e.key === 'ArrowDown' && v.indexOf('\n', pos) === -1 && isCode(next)) {
      e.preventDefault();
      focusSeg(next, false);
      return;
    }
    if (e.key === 'Escape') onEscape?.(e);
  });

  // A caret never rests inside a tag, whichever way it came there.
  host.addEventListener('keyup', (e) => {
    if (!e.isComposing && e.target.matches?.('textarea.pr-seg-text')) snapNotes(e.target, keyDir(e));
  });
  document.addEventListener('mouseup', () => {
    const ta = document.activeElement;
    if (ta?.matches?.('textarea.pr-seg-text') && host.contains(ta)) requestAnimationFrame(() => snapNotes(ta));
  });
  document.addEventListener('selectionchange', markTags);
  host.addEventListener('focusin', (e) => {
    if (e.target.matches?.('textarea.pr-seg-text')) lastText = e.target;
    markTags();
  });
  host.addEventListener('focusout', () => requestAnimationFrame(markTags));
  new ResizeObserver(() => paintTags()).observe(first);

  host.addEventListener('paste', (e) => {
    const ta = e.target;
    if (!ta.matches?.('textarea')) return;
    const cd = e.clipboardData;
    // Files / screenshots on the clipboard become attachments (Finder copies
    // also carry the file name as text; the files win).
    const pasted = [...(cd?.files || [])];
    if (pasted.length && onFiles) {
      e.preventDefault();
      onFiles(pasted);
      return;
    }
    if (ta.matches('.pr-code-input')) return;
    const text = (cd?.getData('text/plain') || '').replace(/\r\n?/g, '\n');
    if (!text) return;
    let vsLang = null;
    try {
      const meta = cd.getData('vscode-editor-data');
      if (meta) vsLang = JSON.parse(meta).mode || '';
    } catch {}
    const lines = text.split('\n').length;
    const multi = lines >= 3 || (vsLang != null && lines >= 2);
    if (multi && (vsLang != null || looksLikeCode(text))) {
      e.preventDefault();
      const lang = vsLang != null ? (VSCODE_LANG[vsLang] ?? vsLang) : detectLang(text);
      const v = ta.value;
      const s = ta.selectionStart;
      const before = v.slice(0, s).replace(/\n$/, '');
      const after = v.slice(ta.selectionEnd).replace(/^\n/, '');
      ta.value = before;
      autosize(ta);
      insertCode(ta, lang, text.replace(/\s+$/, ''), { after, pasted: true });
      return;
    }
    if (text.length > LONG_CHARS || lines > LONG_LINES) {
      e.preventDefault();
      attachments.push({ id: `a${++attachSeq}`, text });
      renderAttach();
      changed();
    }
  });

  host.parentElement.addEventListener('click', (e) => {
    const b = e.target.closest('[data-ed]');
    if (!b) return;
    const code = b.closest('.pr-code-seg');
    switch (b.dataset.ed) {
      case 'remove-code':
        removeCode(code);
        break;
      case 'unwrap':
        removeCode(code, { keepText: true });
        break;
      case 'slash':
        runSlash(b.dataset.id);
        break;
      default:
    }
  });

  attachRow.addEventListener('click', (e) => {
    const f = e.target.closest('[data-att]');
    if (f?.dataset.att === 'remove') {
      files = files.filter((x) => x.id !== f.dataset.id);
      renderAttach();
      changed();
      focusSeg(segs()[segs().length - 1]);
      return;
    }
    if (f?.dataset.att === 'view') return openLightbox(f.getAttribute('src'), f.getAttribute('alt') || '');
    const b = e.target.closest('[data-ed]');
    if (!b) return;
    const a = attachments.find((x) => x.id === b.dataset.id);
    if (!a) return;
    if (b.dataset.ed === 'peek') a.peek = !a.peek;
    if (b.dataset.ed === 'drop' || b.dataset.ed === 'inline') attachments.splice(attachments.indexOf(a), 1);
    if (b.dataset.ed === 'inline') {
      let ta = segs()[segs().length - 1];
      if (isCode(ta)) {
        ta.after(textSeg(''));
        ta = ta.nextElementSibling;
      }
      ta.value = [ta.value.replace(/\s+$/, ''), a.text].filter(Boolean).join('\n');
      autosize(ta);
      ta.focus();
    }
    renderAttach();
    changed();
  });

  renderAttach();
  return {
    value,
    isEmpty,
    /** Swap the text (another draft, a message to edit): no animation. */
    setValue: (md, o = {}) => setValue(md, { still: true, ...o }),
    clear,
    focus: () => focusSeg(segs()[segs().length - 1]),
    /** Opens an empty code block at the end (the /code command). */
    newCode: () => {
      const last = segs()[segs().length - 1];
      if (isCode(last)) return focusSeg(last);
      last.value = last.value.replace(/\s+$/, '');
      autosize(last);
      insertCode(last, '', '');
    },
    setHistory: (fn) => (getHistory = fn),
    /**
     * Dictation: the words show where the caret is while they come, the
     * uncertain end of them grey. `show(text, sure, hint)`; `end(text)` types
     * them in (one step for undo), or leaves the box as it was.
     */
    dictate: () => {
      const ta = texts().includes(lastText) ? lastText : texts().at(-1) || first;
      const at = ta.selectionEnd;
      const [before, after] = [ta.value.slice(0, at), ta.value.slice(at)];
      const el = document.createElement('div');
      el.className = `${ta.className.replace('pr-seg-text', '')} pr-heard`;
      return {
        show: (text, sure, hint) => {
          if (!heard) {
            ta.after((heard = el));
            ta.classList.add('is-away');
            paintTags();
          }
          const a = glue(before, text);
          setHtml(el, html`${before}${a}${text.slice(0, sure)}<span class="pr-heard-dim">${text ? text.slice(sure) : `${before && !/\s$/.test(before) ? ' ' : ''}${hint}`}</span><i></i>${text ? glue(text, after) : ''}${after}`);
          $('i', el).scrollIntoView({ block: 'nearest' });
        },
        end: (text, { focus = true } = {}) => {
          heard?.remove();
          heard = null;
          ta.classList.remove('is-away');
          if (text) {
            const said = glue(before, text) + text + glue(text, after);
            if (focus) ta.focus();
            ta.setSelectionRange(at, at);
            if (!focus || document.activeElement !== ta || !document.execCommand('insertText', false, said)) {
              ta.setRangeText(said, at, at, 'end');
              changed();
            }
          }
          sizeAll();
          if (focus) ta.focus();
        },
      };
    },
    // ── files ──
    files: () => files.slice(),
    /** Replace the file list (per-conversation drafts): no animation. */
    setFiles: (list) => {
      files = (list || []).slice();
      still(renderAttach);
      changed();
    },
    addFile: (f) => {
      files.push(f);
      renderAttach();
      changed();
    },
    updateFile: (id, patch) => {
      const f = files.find((x) => x.id === id);
      if (!f) return;
      Object.assign(f, patch);
      renderAttach();
      changed();
    },
    /** Re-render the chips (e.g. the model changed: vision warnings). */
    refreshFiles: () => renderAttach(),
    hasCode: () => segs().some(isCode),
    /** Re-draw the notes' tags (their names arrived, or changed). */
    refreshNotes: () => paintTags(),
    /** Re-draw the / or $ menu (its items arrived later). */
    refreshSlash: () => renderSlash(),
    closeSlash: () => {
      $('.pr-slash', host.parentElement)?.remove();
      slash = null;
    },
    sizeAll,
  };
}
