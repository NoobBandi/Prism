// Inside one frame of the theme preview: the app itself on sample data, put
// into one scene, and dressed in the theme its window asks for.

import { state, on, emit as emitUi } from './state.js';
import { transport } from './transport.js';
import { loadUserThemes, applyTheme } from './theme.js';
import { openSettingsModal } from './settings.js';
import { confirmDialog, toast } from './dialogs.js';
import { t } from './i18n.js';
import { openDiff } from './workbench.js';
import { setInspectorOpen } from './inspector.js';
import { DIFF as SAMPLE_DIFF } from './preview-sample.js';

const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const until = async (find) => {
  for (let i = 0; i < 100 && !find(); i++) await wait(50);
  return find();
};
const row = () => document.querySelector('[data-testid="conversation-row-sidebar"]');

async function openSample() {
  (await until(row))?.click();
  await until(() => document.querySelector('.pr-md table'));
}

/** Settings on one of its pages. */
const settings = (page) => async () => {
  await until(() => state.config);
  openSettingsModal(page);
  await wait(300);
};

const SCENES = {
  chat: openSample,
  async approval(emit) {
    await openSample();
    emit({ type: 'turn_started' });
    emit({ type: 'tool_call_begin', call_id: 'run', name: 'shell', arguments: { command: 'npm run build && git status' }, read_only: false });
    emit({ type: 'approval_request', request_id: 'ask', call_id: 'run', tool: 'shell', approval: { kind: 'command', command: 'npm run build && git status', cwd: '/Users/you/project' } });
  },
  async menus() {
    const at = await until(row);
    await openSample();
    const box = at.getBoundingClientRect();
    at.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.right - 40, clientY: box.bottom }));
    for (const level of ['info', 'success', 'error']) toast({ level, text: t('ck.ui.pv') });
  },
  settings: settings('general'),
  appearance: settings('appearance'),
  features: settings('features'),
  providers: settings('providers'),
  hosts: settings('hosts'),
  mcp: settings('mcp'),
  skills: settings('skills'),
  about: settings('about'),
  async projects() {
    await until(row);
    emitUi('open-projects', { mode: 'list' });
  },
  async groups() {
    await until(row);
    emitUi('open-groups', { mode: 'detail', id: 'team' });
  },
  async newgroup() {
    await until(row);
    emitUi('open-groups', { mode: 'create' });
  },
  async works() {
    await until(row);
    emitUi('open-works');
  },
  async workbench() {
    await openSample();
    openDiff({ path: 'src/range.ts', diffs: [SAMPLE_DIFF], added: 1, removed: 1 }, '/Users/you/project');
  },
  async inspector() {
    await openSample();
    setInspectorOpen(true);
  },
  async dialog() {
    await openSample();
    confirmDialog({ title: t('th.removeTitle', { name: 'Sample' }), body: t('th.removeBody'), confirm: t('th.remove'), danger: true });
  },
  async home() {
    await until(() => state.config && document.querySelector('.pr-home'));
  },
};

let ready;

async function start() {
  const scene = SCENES[window.__prismPreview] || SCENES.chat;
  // What the engine would send for the sample conversation.
  const emit = (event) => transport.push({ thread_id: 'sample', event });
  await wait(100);
  await scene(emit);
  await wait(300);
}

/** Puts on the theme `id` (a user theme is read from the window that asks). */
async function show({ id, palette, mode }) {
  await ready;
  await loadUserThemes();
  state.prefs.mode = mode;
  state.prefs.looks = { [id]: { palette } };
  const worn = new Promise((ok) => {
    const off = on('theme', () => { off?.(); ok(); });
    applyTheme(id);
  });
  await Promise.race([worn, wait(2000)]);
  // Styles, parts and fonts.
  await wait(150);
  await document.fonts.ready;
}

export function initPreviewFrame() {
  ready = start();
  window.prismPreview = { show };
}
