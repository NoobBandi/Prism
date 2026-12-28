// "Ask AI" in notes (GPL-3.0-only): the requests and the choice of the model
// for docs/ask.js. The model is the one used here last, else the default one.
import { state } from './state.js';
import { transport } from './transport.js';
import { modelLogo } from './icons.js';
import { modelLabel } from './picker.js';
import { chatIds, defaultRef, errorLine, parseErr, providerLabel } from './providers/core.js';
import { openAddPalette } from './providers/palette.js';
import { lsGet, lsSet } from './util.js';

let live = null; // { id, on, provider }
let lastId = 0;

const withLooks = ({ provider, model }) => ({ provider, model, name: modelLabel(provider, model), from: providerLabel(provider), logo: modelLogo(provider, model, 16) });
const all = () => Object.keys(state.config?.providers || {}).flatMap((provider) => {
  const ids = chatIds(provider);
  return (ids.length ? ids : defaultRef()?.provider === provider && defaultRef().model ? [defaultRef().model] : []).map((model) => ({ provider, model }));
});
const same = (a) => (b) => a?.provider === b.provider && a?.model === b.model;

function chosen() {
  const list = all();
  const found = [lsGet('docsAiModel', null), defaultRef(), state.draft].map((m) => list.find(same(m))).find(Boolean) || list[0];
  return found ? withLooks(found) : null;
}

const stop = (id) => transport.call('note_ai_stop', { id }).catch(() => {});

/** Asks; `on` gets the `note_ai` events, an error as one line. Gives what stops it. */
function ask(args, on) {
  const { provider, model } = chosen();
  const mine = { id: null, on, provider };
  live = mine;
  transport.call('note_ai_start', { provider, model, ...args }).then(({ id }) => {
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
  models: () => all().map(withLooks),
  chosen,
  choose: ({ provider, model }) => lsSet('docsAiModel', { provider, model }),
  ask,
  setUp: () => openAddPalette(),
};
