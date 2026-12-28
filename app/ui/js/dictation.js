// Dictation (GPL-3.0-only): the composer's microphone. Prism's Mac app listens
// and recognises with the system's own speech recognition (dictation.rs); this
// mends the text (dictation-text.js), keeps the state of the one dictation that goes and hands the words to the
// box (`into`, editor.js `dictate()`). Emits 'dictation' when what shows
// changes, 'dictation-level' for the loudness.
import { emit } from './state.js';
import { transport } from './transport.js';
import { t, getLang, onLang } from './i18n.js';

export const BARS = 24;
let live = null; // { id, phase: 'starting' | 'download' | 'listening' | 'finishing', p, text, levels, since, into }
let available = false;
let lastId = 0;

export const canDictate = () => available;
export const dictating = () => live;

/** What the person speaks: the language Prism is set to. */
const spoken = () => (getLang() === 'en' ? (navigator.languages || []).find((l) => /^en-/i.test(l)) || 'en-US' : getLang());

async function probe() {
  const s = await transport.call('dictation_status', { lang: spoken() }).catch(() => null);
  if (!!s?.available === available) return;
  available = !!s?.available;
  emit('dictation');
}
export function initDictation() {
  probe();
  onLang(probe);
}

const drop = (id) => id && transport.call('dictation_cancel', { id }).catch(() => {});

/** Ends it here: the words go into the box, or away. */
function close(keep, focus = true) {
  const d = live;
  live = null;
  d.into.end(keep ? d.text : '', { focus });
  emit('dictation');
}

/** Mends Chinese as it is written in Taiwan (dictation-text.js, with its dictionaries: loaded when needed). */
async function mender() {
  if (!/^zh-(TW|Hant)/.test(spoken())) return (s) => s.trimStart();
  return import('./dictation-text.js').then((m) => m.tidyChinese, () => (s) => s);
}

/** What was heard, mended; how much of it is certain. */
function showWords(d) {
  if (!d.tidy) return;
  d.text = d.tidy(d.final + d.partial);
  const sure = d.tidy(d.final);
  let n = 0;
  while (n < sure.length && sure[n] === d.text[n]) n++;
  d.into.show(d.text, n, d.phase === 'listening' || d.phase === 'finishing' ? t('dict.speak') : '');
}

export async function startDictation(into) {
  if (live || !available) return into.end('', {});
  const d = (live = { id: null, phase: 'starting', p: 0, final: '', partial: '', text: '', levels: Array(BARS).fill(0), since: 0, into });
  into.show('', 0, '');
  d.mending = mender().then((fn) => {
    d.tidy = fn;
    if (live === d) showWords(d);
  });
  emit('dictation');
  try {
    const { id } = await transport.call('dictation_start', { lang: spoken() });
    if (live === d) d.id = lastId = id;
    else drop(id);
  } catch (e) {
    if (live !== d) return;
    close(false);
    emit('toast', { level: 'error', text: t('dict.err.failed', { e: e.message || e }) });
  }
}

/** ✓: the last words are still recognised, then all of it goes into the box. */
export function finishDictation() {
  if (live?.phase !== 'listening') return;
  live.phase = 'finishing';
  emit('dictation');
  transport.call('dictation_stop', { id: live.id }).catch(() => live && close(true));
}

/** ✕ */
export function cancelDictation() {
  if (!live) return;
  drop(live.id);
  close(false);
}

/** The box goes to another conversation: what was heard stays with this one. */
export function settleDictation() {
  if (!live) return;
  drop(live.id);
  close(true, false);
}

export async function onDictationEvent(ev) {
  if (!live) return;
  if (live.id == null && ev.id > lastId) live.id = lastId = ev.id; // (before the call's own answer)
  if (ev.id !== live.id) return;
  switch (ev.t) {
    case 'download':
      live.phase = 'download';
      live.p = ev.p || 0;
      emit('dictation');
      break;
    case 'ready':
      live.phase = 'listening';
      live.since = performance.now();
      showWords(live);
      emit('dictation');
      break;
    case 'level':
      live.levels = [...live.levels, ...(ev.v || [])].slice(-BARS);
      emit('dictation-level');
      break;
    case 'text':
      live.final = ev.final || '';
      live.partial = ev.partial || '';
      showWords(live);
      break;
    case 'done': {
      const d = live;
      await d.mending;
      if (live !== d) return;
      const heard = !!live.text.trim();
      close(true);
      if (!heard) emit('toast', { level: 'info', text: t('dict.nothing') });
      break;
    }
    case 'error':
      close(true);
      emit('toast', { level: 'error', text: t(`dict.err.${['mic_denied', 'no_mic', 'download'].includes(ev.code) ? ev.code : 'failed'}`, { e: ev.message || ev.code }) });
      break;
    default:
  }
}
