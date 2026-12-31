// "Ask AI" in notes (GPL-3.0-only): the requests and the choice of the model
// for docs/ask.js. The model is the one used here last, else the default one;
// it is chosen as in a conversation (picker.js), without changing the one there.
import { nearest, levelsFor } from './reasoning.js';
import { on, state } from './state.js';
import { transport } from './transport.js';
import { closePicker, isPickerOpen, modelChipHtml, togglePicker } from './picker.js';
import { chatIds, defaultRef, errorLine, parseErr } from './providers/core.js';
import { openAddPalette } from './providers/palette.js';
import { lsGet, lsSet } from './util.js';

let live = null; // { id, on, provider }
let lastId = 0;

const same = (a) => (b) => a?.provider === b.provider && a?.model === b.model;

/** `{ provider, model, effort }`, or null. Without a choice made here it does not reason: that is quicker. */
function chosen() {
  const providers = state.config?.providers || {};
  const kept = lsGet('docsAiModel', null);
  const level = (provider, model, effort = 'off') => {
    const levels = levelsFor(provider, model);
    return levels ? nearest(effort, levels) || 'off' : effort;
  };
  if (kept?.model && providers[kept.provider]) return { ...kept, effort: level(kept.provider, kept.model, kept.effort) };
  const all = Object.keys(providers).flatMap((provider) => chatIds(provider).map((model) => ({ provider, model })));
  const usual = [defaultRef(), state.draft].find((m) => m?.model && providers[m.provider]);
  const found = all.find(same(usual)) || usual || all[0];
  return found ? { provider: found.provider, model: found.model, effort: level(found.provider, found.model) } : null;
}
let drawn = () => {};
let swept = () => {};
const choice = {
  current: () => chosen() || {},
  setModel(provider, model) {
    const was = chosen();
    lsSet('docsAiModel', { provider, model, effort: was?.effort });
    drawn();
    if (!same(was)({ provider, model })) swept();
  },
  setEffort(effort) {
    const { provider, model } = chosen();
    lsSet('docsAiModel', { provider, model, effort });
    drawn();
  },
};

const stop = (id) => transport.call('note_ai_stop', { id }).catch(() => {});

/** Asks; `on` gets the `note_ai` events, an error as one line. Gives what stops it. */
function ask(args, on) {
  const { provider, model, effort } = chosen();
  const mine = { id: null, on, provider };
  live = mine;
  transport.call('note_ai_start', { provider, model, effort, ...args }).then(({ id }) => {
    lastId = Math.max(lastId, id);
    if (live === mine) mine.id = id;
    else stop(id);
  }, (e) => {
    if (live !== mine) return;
    live = null;
    on({ t: 'error', error: errorLine(parseErr(e), { provider }) });
  });
  return () => {
    if (live !== mine) return;
    live = null;
    if (mine.id !== null) stop(mine.id);
  };
}

export function onNoteAiEvent(ev) {
  if (!live) return;
  if (live.id === null && ev.id > lastId) live.id = lastId = ev.id; // (before the call's own answer)
  if (ev.id !== live.id) return;
  const { on, provider } = live;
  if (ev.t !== 'text') live = null;
  on(ev.t === 'error' ? { t: 'error', error: errorLine(ev.error, { provider }) } : ev);
}

/** For createAsk(). */
export const noteAi = {
  chosen,
  ask,
  setUp: () => openAddPalette(),
  chip: () => modelChipHtml({ of: choice, testid: 'docs-ask-model' }),
  /** `box` holds the chip. */
  pick: (box) => togglePicker(box, { of: choice }),
  picking: () => isPickerOpen(choice),
  pickEnd: () => closePicker(),
  /** `draw()`: the chip may say something else now; `sweep()`: another model was chosen. */
  onChange(draw, sweep) {
    for (const what of ['picker-toggle', 'models', 'config']) on(what, draw);
    [drawn, swept] = [draw, sweep];
  },
};
