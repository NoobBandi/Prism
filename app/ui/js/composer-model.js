// The box's text behind a theme's composer (the `composer` part): the same
// interface createEditor returns, with no DOM of its own. Code stays as ```
// fences in the text; a very long paste is a chip kept beside it.

import { pasteKind } from './editor.js';

export function createComposerModel({ onChange, textarea }) {
  let text = '';
  let pasted = []; // { id, text }
  let files = [];
  let seq = 0;
  let histIdx = -1;
  let histDraft = null;
  let getHistory = () => [];
  const changed = () => onChange?.();

  const value = () =>
    [text.replace(/\s+$/, ''), ...pasted.map((a) => `\`\`\`text\n${a.text.replace(/\s+$/, '')}\n\`\`\``)].filter((x) => x.trim()).join('\n\n').trim();

  function focus() {
    const ta = textarea();
    if (!ta) return;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  /** Types `s` over the selection, so ⌘Z takes it back; `caret`: from the end of `s`. */
  function insert(s, caret = 0) {
    const ta = textarea();
    if (!ta) return;
    ta.focus({ preventScroll: true });
    if (!document.execCommand('insertText', false, s)) {
      ta.setRangeText(s, ta.selectionStart, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
    if (caret) ta.setSelectionRange(ta.selectionEnd - caret, ta.selectionEnd - caret);
  }

  /** A fenced block on lines of its own where the caret is. */
  function fence(lang = '', body = '') {
    const ta = textarea();
    if (!ta) return;
    const before = ta.value.slice(0, ta.selectionStart);
    const after = ta.value.slice(ta.selectionEnd);
    const lead = before && !before.endsWith('\n') ? '\n' : '';
    const tail = after && !after.startsWith('\n') ? '\n' : '';
    // Empty: the caret waits inside it. Filled: after it.
    const close = body ? `\n\`\`\`\n` : `\n\`\`\``;
    insert(`${lead}\`\`\`${lang}\n${body.replace(/\s+$/, '')}${close}${tail}`, body ? 0 : close.length + tail.length);
  }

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
    text = histIdx === -1 ? histDraft || '' : hist[hist.length - 1 - histIdx];
    changed();
    requestAnimationFrame(focus);
    return true;
  }

  /** Inside a ``` block that isn't closed yet: Enter and Tab belong to the code. */
  const inFence = (ta) => (ta.value.slice(0, ta.selectionStart).match(/^```/gm)?.length || 0) % 2 === 1;

  /** Keys the theme's box doesn't know. True: done with here. */
  function keydown(e, ta) {
    if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.shiftKey && inFence(ta)) {
      // ``` alone on the line being left closes the block: that Enter is a newline too.
      insert('\n');
      return true;
    }
    if (e.key === 'Tab' && !e.shiftKey && inFence(ta)) {
      insert('  ');
      return true;
    }
    if (histIdx === -1 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
    if (e.key === 'ArrowUp' && ta.selectionStart === 0) return recall(-1);
    if (e.key === 'ArrowDown' && ta.selectionStart === ta.value.length) return recall(1);
    return false;
  }

  /** A paste of code or of something very long. True: taken. */
  function paste(cd, ta) {
    const p = !inFence(ta) && pasteKind(cd);
    if (!p) return false;
    if (p.code) fence(p.lang, p.text);
    else {
      pasted.push({ id: `a${++seq}`, text: p.text });
      changed();
    }
    return true;
  }

  return {
    value,
    /** As typed (value() is trimmed, with the chips). */
    text: () => text,
    isEmpty: () => !value(),
    /** What the box reports as typed. */
    type(next) {
      if (next === text) return;
      text = next;
      histIdx = -1;
      changed();
    },
    setValue(md = '', { focus: take = true } = {}) {
      text = md;
      pasted = [];
      changed();
      if (take) requestAnimationFrame(focus);
    },
    clear() {
      text = '';
      pasted = [];
      files = [];
      histIdx = -1;
      histDraft = null;
      changed();
    },
    focus,
    keydown,
    paste,
    recall: () => recall(-1),
    newCode: () => fence(),
    setHistory: (fn) => (getHistory = fn),
    files: () => files.slice(),
    setFiles(list) {
      files = (list || []).slice();
      changed();
    },
    addFile(f) {
      files.push(f);
      changed();
    },
    removeFile(id) {
      files = files.filter((f) => f.id !== id);
      changed();
    },
    pasted: () => pasted,
    setPasted(list) {
      pasted = list.map((a) => ({ id: `a${++seq}`, text: a.text }));
      changed();
    },
    removePasted(id, { inline = false } = {}) {
      const a = pasted.find((x) => x.id === id);
      pasted = pasted.filter((x) => x !== a);
      if (inline && a) text = [text.replace(/\s+$/, ''), a.text].filter(Boolean).join('\n');
      changed();
    },
    refreshFiles: () => changed(),
    refreshSlash: () => changed(),
    closeSlash() {},
    hasCode: () => /^```/m.test(text),
  };
}
