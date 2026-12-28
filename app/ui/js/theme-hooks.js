// Every other place a theme can reach (themes/README.md, "Places").
//
// Each place has a stable name. Its element carries it as `data-ui`, for CSS;
// and a bundled theme with a part of that name draws it: a box draws in the
// box's own shadow root, around Prism's content (<slot>) or instead of it; a
// control is drawn beside Prism's own, which stays in the page, hidden, and
// stays the truth. The part is read from the page and acts on it, so the code
// that draws a place needs to know nothing about themes.

import { drawPart, updatePart, hasPart, dropPart, partProps } from './parts.js';
import { on } from './state.js';
import { transport } from './transport.js';

// [name, selector]. An element takes the first name that fits it.
export const PLACES = [
  // The window: what stands in its places, and what lies over it
  ['main', '#stage > .ag-v2-main'],
  ['page', '#view-chat, #view-images, #view-projects, #view-groups'],
  ['conversation', '.pr-conversation'],
  ['message-list', '.pr-stream'],
  ['user-message', '.ag-v2-turn-user'],
  ['composer-area', '.ag-v2-composer-dock'],
  ['settings-layer', '.pr-set-layer'],
  ['backdrop', '.pr-set-scrim, .pr-modal-scrim'],
  ['toast-area', '.pr-toasts'],
  ['toast', '.pr-toast'],
  ['context-menu', '.pr-ctx'],
  ['context-menu-item', '.pr-ctx-item'],
  // Title bar and sidebar
  ['title-bar', '#titlebar'],
  ['title-bar-button', '.pr-tb-btn'],
  ['sidebar', '#sidebar'],
  ['sidebar-rail', '.pr-sb-rail'],
  ['sidebar-nav', '.pr-sb-nav'],
  ['nav-item', '.pr-sb-item, .pr-sb-rail-btn'],
  ['sidebar-section', '.pr-sb-sec'],
  ['sidebar-group', '.ag-v2-sidebar-group'],
  ['project-folder', '.pr-proj'],
  ['project-row', '.pr-proj-row'],
  ['project-menu', '.pr-proj-menu'],
  ['conversation-row', '[data-testid="conversation-row-sidebar"]'],
  ['sidebar-footer', '.pr-sb-foot'],
  ['update-card', '.pr-upd'],
  ['select-bar', '.pr-sel-bar'],
  // Home and first run
  ['image-home', '.ig-home'],
  ['home', '.pr-home'],
  ['home-greeting', '.pr-home-greet'],
  ['suggestions', '.pr-home-suggest'],
  ['suggestion', '.pr-suggest'],
  ['first-run', '.pv-onb'],
  ['first-run-tile', '.pv-onb-tile, .pv-vtile'],
  ['onboarding-card', '.cg-card, .cg-welcome-card'],
  ['earlier', '.pr-earlier, .gp-earlier'],
  // Projects
  ['projects-page', '.pp-page[data-mode="list"]'],
  ['project-page', '.pp-page[data-mode="detail"]'],
  ['project-card', '.pp-card'],
  ['project-header', '.pp-dhead'],
  ['project-chat-row', '.pp-chat'],
  // Groups and a group's room
  ['groups-list', '.gp-list'],
  ['group-row', '.gp-row'],
  ['group-create', '.gp-page[data-mode="create"]'],
  ['group-member', '.gp-mlayer'],
  ['group-page', '.gp-page'],
  ['group-pick', '.gp-pick'],
  ['group-step2', '.gp-step2'],
  ['room-header', '.gp-rhead'],
  ['room-rail', '.gp-panel'],
  ['feed-row', '.gp-msg, .gp-me, .gp-mark, .gp-day, .gp-note'],
  ['feed-working', '.gp-typing'],
  ['room-composer', '.gp-composer'],
  // Images
  ['images-page', '#view-images'],
  ['image-composer', '.ig-composer'],
  ['image-batch', '.ig-batch'],
  ['image-card', '.ig-card'],
  ['image-work', '.ig-work'],
  ['works-grid', '.ig-wall'],
  ['image-style', '.ig-style'],
  ['works-bar', '.ig-works-bar'],
  ['image-menu', '.ig-menu, .ig-pop'],
  ['image-viewer', '.ig-lightbox, .pr-lightbox'],
  // Documents (the note's own text and properties are content)
  ['docs-start', '.dv-start'],
  ['docs-head', '.dv-head'],
  ['docs-search', '.dv-search'],
  ['docs-rows', '.dv-rows'],
  ['docs-bar', '.dv-bar'],
  ['docs-alert', '.dv-alert'],
  ['docs-empty', '.dv-empty'],
  ['docs-links', '.dv-links'],
  ['docs-side-tabs', '.ds-tabs'],
  ['docs-outline', '.ds-outline'],
  ['docs-near', '.ds-foot'],
  ['docs-map-foot', '.dg-foot'],
  // Workbench
  ['workbench', '#workbench'],
  ['workbench-resize', '.pr-wb-resize'],
  ['workbench-header', '.pr-wb-head'],
  ['workbench-tab', '.pr-wb-tab, .pr-sheet-tab'],
  ['tabs', '.pr-wb-tabs, .pr-sheet-tabs'],
  ['workbench-tool', '.pr-wb-tool'],
  ['file-header', '.pr-wb-filehead'],
  ['workbench-note', '.pr-wb-note'],
  ['diff-view', '.pr-wb-diff'],
  ['job-row', '.pr-wb-job'],
  ['job-header', '.pr-wb-jobhead'],
  // Inspector
  ['inspector', '#inspector'],
  // (A group tab's sections are inspector sections too: their own names come first.)
  ['group-budget', '.pr-insp-sec:has(> .pr-gt-meter)'],
  ['group-plan', '.pr-insp-sec:has(> .pr-gt-plan, > .pr-gt-empty)'],
  ['group-meter', '.pr-gt-meter'],
  ['inspector-close', '.pr-insp-head > .ag-v2-collapse-btn'],
  ['group-tab-head', '.pr-gt-head'],
  ['group-tab-members', '.pr-gt-list'],
  ['inspector-section', '.pr-insp-sec'],
  ['group-tab-member', '.pr-gt-member'],
  // Keep working
  ['keep-menu', '.gp-kw-menu'],
  ['room-menu', '.gp-pop'],
  ['keep-chip', '.pr-kw-chip, .gp-kw-pill'],
  ['keep-popover', '.pr-kw-pop'],
  ['jump', '.pr-jump'],
  // The conversation and its message box (the turns and the box themselves are parts)
  ['composer-box', '.pr-composer'],
  ['composer-meta', '.pr-composer-meta'],
  ['context-meter', '.ag-v2-ctx-trigger'],
  ['mention-menu', '.pr-slash'],
  ['composer-menu', '.pr-fm-card, .pr-fm'],
  ['message-actions', '.pr-msg-actions'],
  ['message-edit', '.pr-edit-card'],
  ['agent-group', '.pr-agents-group'],
  ['handoff-row', '.pr-gh'],
  ['agent-row', '.pr-agent'],
  ['job-output', '.pr-wb-jobout'],
  ['browser-bar', '.pr-br-bar'],
  ['browser-frame', '.pr-br-frame'],
  ['document-bar', '.pr-doc-bar, .pr-sheet-bar'],
  ['quick-open', '.pr-qo'],
  // Settings and dialogs
  ['settings-dialog', '.pr-set-dialog'],
  ['settings-header', '.pr-set-dhead'],
  ['settings-nav', '.pr-set-nav'],
  ['settings-nav-item', '.pr-set-nav-item'],
  ['settings-search', '.pr-set-search'],
  ['settings-card', '.pr-set-card'],
  ['settings-row', '.pr-set-row'],
  ['about-hero', '.pr-ab-hero'],
  ['provider-page', '.pv-page'],
  ['provider-list-head', '.pv-list-head'],
  ['provider-search', '.pv-list input[data-pv-q]'],
  ['provider-add', '.pv-add'],
  ['provider-head', '.pv-head[data-pid]'],
  ['provider-connection', '.pv-conn'],
  ['provider-alert', '.pv-detail-inner > .pv-alert'],
  ['provider-models', '.pv-models'],
  ['provider-advanced', '.pv-adv'],
  ['provider-row', '.pv-row'],
  ['connector-page', '.pr-cn-detail'],
  ['connector-card', '.pr-cn-card'],
  ['mcp-card', '.pr-mcp-card'],
  ['host-card', '.pr-host-card'],
  // (A skill's row is a host row too: its own name comes first.)
  ['skill-roots', '.pr-skill-roots'],
  ['skill-row', '.pr-skill-row'],
  ['host-row', '.pr-host-row'],
  ['theme-card', '.pr-theme-card'],
  ['policy-card', '.pr-policy-card'],
  ['form-dialog', '.pr-mcp-form, .pr-host-form'],
  ['form-layer', '.pr-form-data'],
  ['add-provider', '.pr-add-layer'],
  ['ssh-prompt', '.pr-sp-body'],
  ['tooltip', '.pr-tip'],
  // Primitives
  ['switch', '.pr-switch'],
  ['icon-button', '.pr-icon-btn, .pv-icon-btn, .pv-x, .ag-v2-icon-btn, .pr-mini-btn, .gp-icon-btn, .pp-folder-act'],
  ['button', '.pr-btn, .pv-btn, .pp-ink, .pp-ghost, .pr-code-btn, .pr-table-btn'],
  ['checkbox', 'input[type="checkbox"]'],
  ['radio', 'input[type="radio"]'],
  ['slider', 'input[type="range"]'],
  ['text-area', 'textarea.pv-textarea, textarea.pp-area'],
  // (A question's and a code card's own fields are left to them.)
  ['text-field', 'input[type="text"]:not(.pr-ask-input, .pr-ask-otext, .pr-code-lang), input[type="search"], input.pv-input, input.pp-input, input.pr-input, input.pr-input-field'],
  ['badge', '.pv-badge, .pr-host-badge, .pr-tool-badge, .pr-wb-badge, .pp-count, .pr-mtag'],
  ['chip', '.pr-folder-chip, .pr-branch-chip, .pr-host-chip, .pp-recent-chip, .pr-run-chip'],
  ['card', '.pv-card, .pp-box, .pr-host-box'],
  ['notice', '.pr-notice, .pv-alert, .pr-mcp-formerr, .pr-host-err'],
  ['empty-state', '.pr-wb-empty, .pv-empty, .pp-empty, .pr-skill-empty, .pr-proj-empty, .ag-v2-sidebar-empty, .pr-insp-empty, .pr-qo-empty'],
  ['progress', '.pr-upd-bar, .pr-br-progress'],
  ['spinner', '.pr-spin'],
  ['avatar', '.gp-mf-face, .gp-p-icon, span.pv-logo'],
  ['kbd', '.ag-v2-kbd-hint, kbd'],
  ['list-row', '.pr-qo-row, .pv-pal-row, .pr-agent-type-row, .pv-mrow'],
  ['page-heading', '.pr-host-sechead > div:has(> .pr-host-h), .pr-host-sec > .pr-host-h'],
  ['list-label', '.pr-look-head, .pv-group, .pr-skill-grouphead'],
  ['page-note', '.pr-prompts-empty, .pr-about-p, .pr-set-card > p.pr-set-desc'],
  ['section-header', '.pr-sb-sec-head, .ag-v2-sidebar-group-head, .pr-set-card-title, .pr-host-sechead, .pr-insp-sec-head, .gp-list-head, .pp-box-head'],
  ['code-block', '.pr-code'],
  ['table', '.pr-table-wrap'],
  // Last: what a window is that is nothing more particular (the first name that fits is a place's name).
  ['dialog-layer', '.pr-modal-layer'],
];

const ALL = PLACES.map(([, sel]) => sel).join(',');
// What a box draws in (it can hold a shadow root); what is replaced as a whole.
// Anything else (a form, a label, a table) has its name for CSS only.
const BOXES = new Set(['DIV', 'SPAN', 'SECTION', 'HEADER', 'FOOTER', 'NAV', 'ASIDE', 'ARTICLE', 'MAIN', 'P', 'H1', 'H2', 'H3', 'H4']);
const CONTROLS = new Set(['BUTTON', 'INPUT', 'TEXTAREA', 'A', 'KBD']);
// What asks for a decision stays Prism's own: nothing in it is a part, so no
// key can answer it that didn't before. An SSH prompt may be framed, around
// all of its words.
const DECISIONS = '.pr-approve, .pr-ap-dock, .pr-confirm, .pr-sp';
const KEPT = new Set(['ssh-prompt']);
// What is a theme's own, not a place: what a part draws itself. Prism's content
// handed into a part (in its light DOM, under a `slot`) is still Prism's.
const ours = (el) => {
  const at = el.closest('[slot], [data-part], #theme-overlay');
  return !!at && !at.hasAttribute('slot');
};
const ACTIONABLE = '[data-ui], button, input, select, textarea, a[href], [role="button"], [data-action]';

// A list has hundreds of rows alike: those that look alike (what `nameOf` puts
// in its key) are looked up once.
const names = new Map();
// Some are told by more than their look: what they are in, hold or carry. Those
// are looked up each time.
const LOOSE = PLACES.map(([, sel]) => sel).filter((sel) => /\s|:has|\[(?!data-testid|data-mode|type)/.test(sel.replace(/,\s+/g, ','))).join(',');
const HOLDS = 'pr-insp-sec';
function nameOf(el) {
  const find = () => PLACES.find(([, sel]) => el.matches(sel))?.[0];
  if (el.matches(LOOSE)) return find();
  const key = `${el.tagName}|${el.id}|${el.getAttribute('class')}|${el.getAttribute('type')}|${el.dataset.testid}|${el.dataset.mode}`;
  if (!names.has(key)) names.set(key, find());
  return names.get(key);
}

function stamp(el) {
  const name = el.matches(ALL) ? nameOf(el) : null;
  if (name) {
    if (el.dataset.ui !== name) el.dataset.ui = name;
  } else if (el.hasAttribute('data-ui')) el.removeAttribute('data-ui');
}

// ── What a part is told ─────────────────────────────────────────────────────

/** The words in `el`, without what a theme drew. */
function words(el) {
  let out = '';
  for (const n of el.childNodes) {
    if (n.nodeType === 3) out += n.nodeValue;
    else if (n.nodeType === 1 && !n.hasAttribute('data-part') && n.tagName !== 'svg' && n.tagName !== 'SELECT') out += ` ${words(n)}`;
  }
  return out.replace(/\s+/g, ' ').trim();
}

const is = (el, ...attrs) => attrs.some((a) => ['true', 'page'].includes(el.getAttribute(a)));

function facts(el) {
  const text = words(el);
  const data = { ...el.dataset };
  delete data.ui;
  delete data.uiOff;
  return {
    label: el.getAttribute('aria-label') || el.title || el.dataset.tip || el.closest('label')?.textContent.trim() || text,
    text,
    title: el.title || '',
    icon: el.querySelector('svg')?.outerHTML || '',
    disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
    active: is(el, 'data-active', 'aria-selected', 'aria-pressed', 'aria-current'),
    checked: el.type === 'checkbox' || el.type === 'radio' ? el.checked : is(el, 'aria-checked', 'data-on', 'data-selected'),
    open: is(el, 'data-open', 'aria-expanded'),
    value: typeof el.value === 'string' && el.type !== 'password' ? el.value : '',
    type: el.type || '',
    min: el.getAttribute('min'),
    max: el.getAttribute('max'),
    step: el.getAttribute('step'),
    placeholder: el.getAttribute('placeholder') || '',
    data,
  };
}

const ids = new WeakMap();
const byId = new Map(); // only what a mounted part was told about
let nextId = 0;
const idOf = (el) => {
  let id = ids.get(el);
  if (!id) ids.set(el, (id = ++nextId));
  return id;
};

// What a part may `press` that isn't one of its `items`.
const remember = (el) => (byId.set(idOf(el), new WeakRef(el)), el);

// A place whose owner knows better than the page says what it is: its own
// data and actions, not Prism's markup.
const owners = new Map(); // name → (el) => ({ props, act })

/** Where a menu asked for by a theme hangs from: a point of the page. */
export const anchorAt = (x, y) => Object.assign(document.createElement('span'), { getBoundingClientRect: () => new DOMRect(x, y, 0, 0) });

export function describe(name, told) {
  owners.set(name, told);
}

/** Presses what Prism's click handlers read (`data-*`) from inside `el`, when
 *  its own button isn't in the page (a theme's part holds it). */
export function pressOn(el, data) {
  const b = document.createElement('button');
  b.type = 'button';
  b.hidden = true;
  Object.assign(b.dataset, data);
  el.append(b);
  b.click();
  b.remove();
}

/** The owner's data may have changed without its markup: told again. */
export function redraw(name) {
  if (!parted) return;
  for (const [host, rec] of mounted) if (rec.name === name) update(host);
  // (There was nothing to tell of it before.)
  for (const host of document.querySelectorAll(`[data-ui="${name}"]`)) if (!mounted.has(host) && !ours(host)) mount(host);
}

// Where a part may put Prism's own pieces apart from each other: a
// <slot name="…"> it draws takes the piece.
const PIECES = {
  home: { mark: ':scope > .pv-home-slot', greeting: ':scope > .pr-home-greet', sub: ':scope > .pr-home-sub' },
  'settings-row': { icon: ':scope > .ft-ico', copy: ':scope > .pr-set-copy', control: ':scope > .pr-set-ctrl' },
  'settings-card': { title: ':scope > .pr-set-card-title' },
  'room-header': { name: ':scope > .gp-rname', keep: ':scope > .gp-kw-pillwrap', faces: ':scope > .gp-rfaces' },
  'feed-row': { face: ':scope > .gf', body: ':scope > .gp-msg-body', files: ':scope > .gp-me-files', bubble: ':scope > .gp-me-bubble' },
  'image-composer': { input: ':scope > .ig-input', tray: ':scope > .ig-tray', bar: ':scope > .ig-tools' },
  'mcp-card': { head: ':scope > .pr-host-row' },
  'host-card': { head: ':scope > .pr-host-row' },
  'connector-card': { desc: ':scope > .pr-cn-desc' },
  'connector-page': { problem: ':scope > .pr-mcp-error' },
  'image-batch': { prompt: ':scope > .ig-head', grid: ':scope > .ig-grid' },
  'agent-row': { head: ':scope > .pr-agent-head, :scope > [data-slot]', body: ':scope > .pr-agent-body' },
  'handoff-row': { head: ':scope > .pr-agent-head, :scope > [data-slot]', peek: ':scope > .pr-gh-peek', body: ':scope > .pr-agent-body' },
  'agent-group': { head: ':scope > .pr-agents-head, :scope > [data-slot]', body: ':scope > .pr-agents-body' },
  'group-plan': { body: ':scope > .pr-gt-plan' },
  inspector: { head: ':scope > .pr-insp-head', body: ':scope > .pr-insp-body' },
  'project-page': { composer: ':scope > .pp-composer' },
  'settings-dialog': { body: ':scope > .pr-set-dbody', header: ':scope > .pr-set-dhead' },
};

function assign(host, el, name) {
  for (const [slot, selector] of Object.entries(PIECES[name] || {})) {
    const piece = host.querySelector(selector);
    if (!piece) continue;
    const wanted = !!(el.querySelector(`slot[name="${slot}"]`) || el.partBody?.querySelector(`slot[name="${slot}"]`));
    if (wanted && piece.slot !== slot) piece.slot = slot;
    else if (!wanted && piece.hasAttribute('slot')) piece.removeAttribute('slot');
  }
}

// Null: an owner's place with nothing to tell (closing, or not filled yet).
function told(el, name) {
  if (!owners.has(name)) return { props: propsOf(el, name), act: actsOf(el) };
  const own = owners.get(name)(el);
  // (An owner's place keeps the common actions, for its own element.)
  return own ? { props: { ...own.props, name, tag: el.tagName }, act: { ...actsOf(el), ...own.act } } : null;
}

// What some places say beyond that.
const said = (el, selector) => {
  const at = el.querySelector(selector);
  return at ? words(at) : '';
};
/** Only words: nothing in `el` (a link, a command) that a theme writing them itself would lose. */
const plain = (el) => !el.querySelector(':scope *:not(.pr-set-label, .pr-set-desc, .pr-host-h, svg, svg *)');
const svgOf = (el, selector) => el.querySelector(`${selector} svg`)?.outerHTML || '';

/** An SSH host's or an MCP server's card: what its first row says. */
const hostCard = (el) => ({
  heading: said(el, ':scope > .pr-host-row .pr-host-name'),
  state: said(el, ':scope > .pr-host-row .pr-host-state'),
  target: said(el, ':scope > .pr-host-row .pr-host-target'),
  about: said(el, ':scope > .pr-host-row .pr-host-about'),
  tone: el.querySelector(':scope > .pr-host-row .pr-mcp-dot')?.dataset.tone || '',
  busy: !!el.querySelector(':scope > .pr-host-row .pr-mcp-dot .pr-spin'),
  mark: svgOf(el, ':scope > .pr-host-row .pr-host-tile'),
});

const card = (el) => ({ state: el.dataset.state || '', path: el.dataset.path || '', src: el.querySelector('img')?.src || '', starred: el.dataset.starred === 'true', length: said(el, '.ig-len') });

const MORE = {
  'ssh-prompt': (el) => ({ kind: el.closest('[data-kind]')?.dataset.kind || '' }),
  jump: (el) => ({ shown: el.dataset.show === 'true', count: +said(el, '.pr-jump-n') || 0 }),
  'onboarding-card': (el) => ({
    heading: said(el, '.cg-card-title, .cg-wait-title, h2'),
    body: words(el),
    sub: said(el, '.cg-card-copy > .pv-muted, :scope > p'),
    points: [...el.querySelectorAll('.cg-points li')].map(words),
    fine: said(el, '.cg-fine'),
    account: said(el, '.cg-card-foot > .pv-muted'),
    mark: svgOf(el, '.cg-welcome-logo'),
  }),
  'image-batch': (el) => ({
    id: el.dataset.gen || '',
    prompt: said(el, '.ig-prompt'),
    meta: said(el, '.ig-meta'),
    // The same line piece by piece: the model first, then size, count, seed, time, cost.
    facts: [...el.querySelectorAll('.ig-meta > :not(time)')].map(words).filter(Boolean),
    model: said(el, '.ig-model'),
    refs: [...el.querySelectorAll('.ig-used img')].map((img) => img.getAttribute('src') || ''),
    pending: !!el.querySelector('.ig-bar'),
    error: said(el, '.ig-error'),
    // (A card is a <figure>, which can't hold a part: it is told of here.)
    cards: [...el.querySelectorAll('.ig-card')].map((c) => ({ id: idOf(remember(c)), ...card(c), buttons: [...c.querySelectorAll('button')].map((b) => idOf(remember(b))) })),
  }),
  'image-work': (el) => ({
    gen: el.dataset.gen || '',
    path: el.dataset.path || '',
    src: el.querySelector('img')?.getAttribute('src') || '',
    prompt: el.querySelector('.ig-work-open')?.title || '',
    starred: el.dataset.starred === 'true',
    picking: !!el.querySelector('.ig-work-tick'),
    selected: el.dataset.on === 'true',
    // A video's length, or how many pictures the cell stands for.
    mark: said(el, '.ig-work-n'),
    video: !!el.querySelector('.ig-work-n.is-film'),
  }),
  'works-bar': (el) => ({
    picking: !!el.querySelector('[data-wk="pick-end"]'),
    count: said(el, '.ig-works-n'),
    shows: [...el.querySelectorAll('[data-wk="show"]')].map((b) => ({ value: b.dataset.v, label: words(b), active: b.dataset.active === 'true' })),
    query: el.querySelector('.ig-works-find')?.value || '',
  }),
  // The size, "more" and model pop-overs: their sections, and the choices by their ids in `items`.
  'image-menu': (el) => ({
    title: el.getAttribute('aria-label') || '',
    sections: [...el.querySelectorAll(':scope > section')].map((s) => ({
      title: s.querySelector('h5')?.firstChild?.textContent.trim() || '',
      value: said(s, 'h5 output'),
      note: said(s, ':scope > small'),
      items: [...s.querySelectorAll(ACTIONABLE)].map(idOf),
    })),
    notes: [...el.querySelectorAll(':scope > small')].map(words),
    // The model list: a provider's name, and its models.
    groups: [...el.querySelectorAll('.ig-models-list > h6')].map((h) => {
      const rows = [];
      for (let at = h.nextElementSibling; at && at.tagName === 'BUTTON'; at = at.nextElementSibling) rows.push(idOf(at));
      return { title: words(h), items: rows };
    }),
  }),
  'keep-menu': (el) => ({
    title: said(el, '.gp-kw-vhead > span:first-child'),
    revised: said(el, '.gp-kw-vrev'),
    checks: [...el.querySelectorAll('.gp-kw-vrow')].map((r) => ({ name: said(r, '.gp-kw-vname'), what: said(r, '.gp-kw-vwhat'), last: said(r, '.gp-kw-vlast'), tone: r.dataset.tone || '' })),
    choices: [...el.querySelectorAll('.pr-fm-item, .pr-fm-sep')].map((b) => (b.classList.contains('pr-fm-sep') ? 'sep' : { id: idOf(b), act: b.dataset.act || '', label: words(b), icon: b.querySelector('svg')?.outerHTML || '' })),
  }),
  'room-menu': (el) => ({
    label: el.getAttribute('aria-label') || '',
    foot: said(el, '.gp-pop-foot'),
    entries: [...el.querySelectorAll(':scope > .pr-fm-item, :scope > .pr-fm-sep, :scope > .pr-fm-label, :scope > .gp-kw-seg, :scope > .gp-pop-own')].map((c) => {
      if (c.classList.contains('pr-fm-sep')) return { kind: 'sep' };
      if (c.classList.contains('pr-fm-label')) return { kind: 'label', label: words(c) };
      if (c.classList.contains('gp-pop-own')) {
        const input = c.querySelector('input');
        const set = c.querySelector('button');
        return { kind: 'amount', label: said(c, '.gp-pop-own-l'), value: input.value, set: words(set), current: c.dataset.current === 'true', input: idOf(input), id: idOf(set) };
      }
      if (c.classList.contains('gp-kw-seg')) return { kind: 'row', label: said(c, '.gp-kw-seg-l'), options: [...c.querySelectorAll('button')].map((b) => ({ id: idOf(b), label: words(b), checked: is(b, 'aria-checked') })) };
      return { kind: 'choice', id: idOf(c), value: c.dataset.v || '', label: said(c, '.pr-fm-name') || words(c), desc: said(c, '.gp-pop-sub'), icon: svgOf(c, '.pr-fm-ico'), checked: is(c, 'aria-checked') };
    }),
  }),
  'mention-menu': (el) => ({
    title: said(el, '.pr-slash-label'),
    rows: [...el.querySelectorAll('.pr-slash-item')].map((b) => ({ id: idOf(b), name: said(b, '.pr-slash-name'), desc: said(b, '.pr-slash-desc'), icon: svgOf(b, '.pr-slash-ico'), selected: is(b, 'aria-selected') })),
  }),
  'message-actions': (el) => ({
    side: el.classList.contains('is-user') ? 'user' : 'ai',
    version: said(el, '.pr-ver-n'),
    note: said(el, '.pr-regen-note'),
    // The 原文 / 繁體 switch, when the turn has one.
    zh: el.querySelector('[data-action="zh-orig"]')?.getAttribute('aria-pressed') === 'true' ? 'orig' : el.querySelector('[data-action="zh-conv"]') ? 'conv' : '',
  }),
  'document-bar': (el) => (el.classList.contains('pr-doc-bar')
    ? { kind: 'pdf', page: +said(el, '.pr-pdf-cur') || 1, pages: +(said(el, '.pr-doc-page-n').split('/')[1] || 0), zoom: said(el, '.pr-doc-zoom') }
    : { kind: 'sheet', ref: said(el, '.pr-sheet-ref'), cell: said(el, '.pr-sheet-val') }),
  'group-budget': (el) => ({
    heading: said(el, ':scope > .pr-insp-sec-head > span:first-child'),
    run: said(el, ':scope > .pr-insp-sec-head > .pr-mono'),
    meters: [...el.querySelectorAll(':scope > .pr-gt-meter')].map((m) => ({ label: said(m, '.pr-gt-meter-top > span:first-child'), amount: said(m, '.pr-gt-meter-top > .pr-mono'), at: parseFloat(m.querySelector('.pr-gt-bar i')?.style.width) || 0, warn: m.dataset.warn === 'true' })),
  }),
  // (The plan itself is Markdown Prism draws: <slot name="body">.)
  'group-plan': (el) => ({ heading: said(el, ':scope > .pr-insp-sec-head > span:first-child'), revision: said(el, ':scope > .pr-insp-sec-head > .pr-mono'), empty: said(el, ':scope > .pr-gt-empty') }),
  'image-home': (el) => ({
    heading: said(el, '.pr-home-greet'),
    sub: said(el, '.pr-home-sub'),
    styles: [...el.querySelectorAll('.ig-style')].map((s) => ({ k: s.dataset.k, name: words(s), art: s.style.getPropertyValue('--art') })),
    ideas: [...el.querySelectorAll('.pr-suggest')].map(words),
  }),
  'theme-card': (el) => ({
    heading: said(el, '.pr-theme-name'),
    page: el.querySelector('.pr-theme-preview')?.style.background || '',
    colours: [...el.querySelectorAll('.pr-theme-preview > *, .pr-style-dots > *')].map((c) => c.style.background),
  }),
  'policy-card': (el) => ({ heading: said(el, '.pr-policy-title'), desc: said(el, '.pr-policy-desc'), tone: el.querySelector('.pr-policy-ico')?.dataset.policy || '' }),
  'group-tab-head': (el) => ({ heading: said(el, '.pr-gt-name b'), desc: said(el, '.pr-gt-desc'), paused: said(el, '.pr-gt-paused'), why: el.querySelector('.pr-gt-paused')?.title || '' }),
  'group-tab-members': (el) => ({
    heading: said(el, '.pr-insp-sec-head span'),
    members: [...el.querySelectorAll('.pr-gt-member')].map((m) => ({
      id: m.dataset.member || '',
      color: m.querySelector('.gf')?.dataset.c || '',
      name: m.querySelector('.pr-gt-mname')?.firstChild?.textContent.trim() || '',
      lead: said(m, '.pr-gt-mname em'),
      line: said(m, '.pr-gt-mmodel'),
      tip: m.querySelector('.pr-gt-mmodel')?.title || '',
      state: said(m, '.pr-gt-mstate'),
      at: m.dataset.state || '',
    })),
  }),
  'group-meter': (el) => ({
    heading: said(el, '.pr-gt-meter-top > span'),
    amount: said(el, '.pr-gt-meter-top > .pr-mono'),
    at: parseFloat(el.querySelector('.pr-gt-bar i')?.style.width) || 0,
    warn: el.dataset.warn === 'true',
  }),
  'skill-row': (el) => ({ heading: said(el, '.pr-host-name'), desc: said(el, '.pr-skill-desc') }),
  'mcp-card': (el) => hostCard(el),
  'host-card': (el) => hostCard(el),
  // (A row offered for adding; a card's own row is the card's. A skill says
  // what it is for, and one that can't load only its file and the reason.)
  'host-row': (el) => ({
    offer: el.classList.contains('is-found'),
    heading: el.querySelector('.pr-host-name')?.firstChild?.textContent.trim() || '',
    from: said(el, '.pr-host-name > .pr-mcp-from'),
    line: said(el, '.pr-host-line') || said(el, '.pr-skill-desc'),
    path: said(el, '.pr-skill-ppath'),
    notes: [...el.querySelectorAll('.pr-mytheme-note:not(a)')].map(words),
    mono: !!el.querySelector('.pr-host-line .pr-mono'),
    mark: svgOf(el, '.pr-host-tile'),
  }),
  'connector-card': (el) => ({ heading: said(el, '.pr-cn-name'), state: said(el, '.pr-cn-state'), at: el.dataset.at || '', busy: !!el.querySelector('.pr-cn-state .pr-spin'), logo: el.querySelector('.pr-cn-top > :first-child')?.outerHTML || '' }),
  'provider-row': (el) => ({ heading: said(el, '.pv-row-name > span'), line: said(el, '.pv-row-name > small'), tone: el.querySelector('.pv-row-right [data-tone]')?.dataset.tone || '', busy: !!el.querySelector('.pv-row-right .pr-spin'), logo: el.querySelector('.pv-logo')?.outerHTML || '' }),
  'group-pick': (el) => ({ heading: said(el, '.gp-pick-title'), sub: said(el, '.gp-pick-sub') }),
  'group-step2': (el) => ({ step: said(el, '.gp-step'), steps: [el.dataset.first || '', said(el, 'b')], current: 1, heading: said(el, 'b'), sub: said(el, 'p') }),
  // Who is at work now (or waits for an answer), and on what.
  'feed-working': (el) => ({
    members: [...el.querySelectorAll('.gf:not(.gf-more)')].map((f) => ({ id: f.dataset.id || '', name: f.getAttribute('title') || '', color: f.dataset.c || '' })),
    more: +said(el, '.gf-more').replace('+', '') || 0,
    words: said(el, '.gp-typing-text'),
    elapsed: said(el, 'time'),
    waiting: el.dataset.wait === 'true',
  }),
  // What stands where a file would be: it is read, can't be shown, or is gone.
  'workbench-note': (el) => ({ words: said(el, ':scope > span:last-child'), busy: !!el.querySelector('.pr-spin'), bad: el.classList.contains('is-bad') }),
  // (A server in production, a check that failed: its colour says it.)
  badge: (el) => ({ tone: el.dataset.prod === 'true' || el.classList.contains('is-warn') ? 'warning' : el.dataset.ok === 'false' || el.classList.contains('is-bad') ? 'danger' : el.dataset.ok === 'true' ? 'success' : '' }),
  'skill-roots': (el) => ({
    title: said(el, 'summary'),
    open: el.querySelector('details').open,
    roots: [...el.querySelectorAll('li')].map((li) => ({ path: said(li, '.pr-mono'), scope: said(li, '.pr-dim') })),
    desc: said(el, 'p'),
  }),
  'feed-row': (el) => ({
    level: el.dataset.level || '',
    kind: el.classList.contains('gp-msg') ? 'message' : el.classList.contains('gp-me') ? 'me' : el.classList.contains('gp-day') ? 'day' : el.classList.contains('gp-mark') ? 'mark' : 'note',
    first: el.dataset.first !== 'false',
    who: el.dataset.who || el.dataset.by || '',
    color: el.querySelector('.gf')?.dataset.c || '',
    author: said(el, '.gp-msg-who > b'),
    role: said(el, '.gp-msg-who > span:not(.gp-msg-to)'),
    to: said(el, '.gp-msg-to'),
    time: said(el, 'time'),
    body: said(el, '.gp-bubble, .gp-me-bubble'),
  }),
  // `plain`: `label` and `desc` are all there is to say (else show Prism's words, <slot name="copy">).
  'settings-row': (el) => ({ plain: ((c) => !!c && plain(c))(el.querySelector(':scope > .pr-set-copy')), label: said(el, '.pr-set-label'), desc: said(el, '.pr-set-desc'), hidden: !!el.closest('[inert]'), icon: el.querySelector(':scope > .ft-ico svg')?.outerHTML || '' }),
  'page-heading': (el) => ({ plain: plain(el), heading: el.matches('.pr-host-h') ? words(el) : said(el, '.pr-host-h'), desc: said(el, '.pr-set-desc'), page: !!el.querySelector('.pr-host-h.is-page') }),
  'list-label': (el) => ({ heading: el.firstElementChild ? said(el, ':scope > span:not(.pr-mono)') : words(el), sub: said(el, ':scope > .pr-mono'), icon: el.querySelector(':scope > svg')?.outerHTML || '' }),
  // `rich`: more than a line, or a warning about who a host is: show Prism's words (<slot name="rest">).
  notice: (el) => {
    const err = el.classList.contains('pr-host-err');
    const title = said(el, err ? '.pr-host-err-title > span' : ':scope > span');
    return {
      level: el.dataset.level || (err ? 'error' : ''),
      title,
      lines: err ? [...el.querySelectorAll(':scope > p')].map((x) => [...x.childNodes].filter((n) => !n.matches?.('button, a')).map((n) => (n.nodeType === 3 ? n.nodeValue : words(n))).join('').trim()).filter(Boolean) : [],
      rich: !title || el.dataset.code === 'host_key_changed' || !(err || el.classList.contains('pr-notice')),
    };
  },
  'page-note': (el) => ({ plain: !el.firstElementChild, words: words(el) }),
  'settings-card': (el) => ({
    id: el.dataset.card || '',
    label: said(el, ':scope > .pr-set-card-title > span'),
    sub: said(el, ':scope > .pr-set-card-title > .pr-set-card-sub'),
    icon: el.querySelector(':scope > .pr-set-card-title > svg')?.outerHTML || '',
    // The title matches what the settings search looks for.
    hit: !!el.querySelector(':scope > .pr-set-card-title.is-hit'),
  }),
};

function propsOf(el, name) {
  const items = [];
  for (const child of el.querySelectorAll(ACTIONABLE)) {
    if (ours(child)) continue;
    const id = idOf(child);
    byId.set(id, new WeakRef(child));
    const up = child.parentElement.closest(ACTIONABLE);
    items.push({ id, ui: child.dataset.ui || '', tag: child.tagName, parent: up && up !== el && el.contains(up) ? idOf(up) : null, ...facts(child) });
  }
  return { name, tag: el.tagName, ...facts(el), ...MORE[name]?.(el), items };
}

// ── What it can do ──────────────────────────────────────────────────────────

const fire = (el, event) => el?.dispatchEvent(event);

function actsOf(host) {
  const at = (id) => (id == null ? host : byId.get(id)?.deref());
  return {
    // `box`: where the theme drew the button, for what hangs from it.
    press(id, box) {
      const el = at(id);
      if (!el) return;
      if (box) el.getBoundingClientRect = () => DOMRect.fromRect(box);
      el.click();
    },
    change(value, id) {
      const el = at(id);
      if (!el) return;
      if (el.type === 'checkbox' || el.type === 'radio') return void (el.checked !== !!value && el.click());
      el.value = value;
      fire(el, new Event('input', { bubbles: true }));
      fire(el, new Event('change', { bubbles: true }));
    },
    // Enter and Escape in a field that waits for them.
    key: (key, id) => fire(at(id), new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
    // The right-click menu, at a point of the page.
    menu: (x, y, id) => fire(at(id), new MouseEvent('contextmenu', { clientX: x, clientY: y, bubbles: true, cancelable: true })),
  };
}

// ── Parts ───────────────────────────────────────────────────────────────────

const mounted = new Map(); // place → { name, el, box, json }
const shadows = new WeakMap(); // a box → its shadow root

const bare = (shadow) => shadow.replaceChildren(document.createElement('slot'));
const fits = (host) => host.dataset.ui && hasPart(host.dataset.ui) && !(host.type === 'password') && !ours(host) && (KEPT.has(host.dataset.ui) || !host.closest(DECISIONS));

function unmount(host) {
  const rec = mounted.get(host);
  if (!rec) return;
  mounted.delete(host);
  dropPart(rec.el);
  if (rec.box) {
    bare(shadows.get(host));
    host.removeAttribute('data-parted');
    for (const selector of Object.values(PIECES[rec.name] || {})) host.querySelector(selector)?.removeAttribute('slot');
  }
  else {
    rec.el.remove();
    host.removeAttribute('data-ui-off');
    delete host.focus;
    delete host.getBoundingClientRect;
  }
}

// A tick box or slider that Prism itself keeps out of sight (a card around it is
// what is pressed) has nothing to draw.
function unseen(el) {
  if (el.tagName !== 'INPUT') return false;
  const style = getComputedStyle(el);
  return style.opacity === '0' || style.pointerEvents === 'none' || style.appearance === 'none' && !el.offsetWidth;
}

function mount(host) {
  const name = host.dataset.ui;
  const box = BOXES.has(host.tagName);
  if (!fits(host) || unseen(host)) return;
  // (Nothing can stand in it: app/themes/check tells.)
  if (!box && !CONTROLS.has(host.tagName)) {
    if (host.dataset.uiLost == null) host.dataset.uiLost = '';
    return;
  }
  const data = told(host, name);
  if (!data) return;
  const el = drawPart(name, data.props, data.act);
  if (!el) return failed(name);
  const rec = { name, el, box, json: JSON.stringify(data.props) };
  // Its clicks are its own: the page hears the ones it plays on Prism's element. What carries the Documents page's own
  // marks (docs-view.js) is for the page to hear.
  el.addEventListener('click', (e) => { const at = e.composedPath()[0]; if (at.getRootNode() !== document && !at.closest('[data-dv], [data-i]')) e.stopPropagation(); });
  if (box) {
    let shadow = shadows.get(host);
    if (!shadow) {
      try {
        shadow = host.attachShadow({ mode: 'open' });
      } catch {
        return dropPart(el);
      }
      shadows.set(host, shadow);
    }
    el.style.display = 'contents';
    if (KEPT.has(name) && !el.querySelector('slot:not([name])') && !el.partBody?.querySelector('slot')) {
      console.error(`[prism] the theme's part '${name}' leaves out Prism's words; Prism's own is used`);
      dropPart(el);
      return bare(shadow);
    }
    shadow.replaceChildren(el);
    host.setAttribute('data-parted', ''); // its own frame makes way (styles/theme-parts.css)
    assign(host, el, name);
  } else {
    const focused = host === document.activeElement;
    el.dataset.persist = ''; // the page's morph leaves it alone
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      // Inside a <label> a press would reach Prism's control a second time.
      if (host.closest('label') && !e.composedPath()[0].matches?.('input, button, select, textarea')) e.preventDefault();
    });
    for (const a of ['data-tip', 'data-tip-desc', 'data-tip-side']) if (host.hasAttribute(a)) el.setAttribute(a, host.getAttribute(a));
    host.after(el);
    host.setAttribute('data-ui-off', '');
    // Prism focuses its own, and hangs menus from it.
    const inner = () => el.querySelector('input, textarea, button, [tabindex]') || el.partBody?.shadowRoot?.querySelector('input, textarea, button, [tabindex]');
    host.focus = (opts) => inner()?.focus(opts);
    host.getBoundingClientRect = () => el.getBoundingClientRect();
    if (focused) host.focus();
  }
  mounted.set(host, rec);
  follow(host, rec);
}

// The pill to the latest is only there while there is something below.
function follow(host, rec) {
  if (rec.name === 'jump') rec.el.hidden = host.dataset.show !== 'true';
}

function update(host) {
  const rec = mounted.get(host);
  if (!rec) return;
  if (host.dataset.ui !== rec.name || !fits(host)) return unmount(host);
  if (!rec.box) {
    // Only when it is gone: writing it again is a change to watch, for ever.
    if (!host.hasAttribute('data-ui-off')) host.setAttribute('data-ui-off', '');
    if (host.nextSibling !== rec.el) host.after(rec.el);
  }
  const data = told(host, rec.name);
  const json = data ? JSON.stringify(data.props) : rec.json;
  if (json !== rec.json) {
    rec.json = json;
    if (!updatePart(rec.el, data.props, data.act)) return failed(rec.name);
  }
  follow(host, rec);
  if (rec.box) {
    if (!host.hasAttribute('data-parted')) host.setAttribute('data-parted', '');
    assign(host, rec.el, rec.name);
  }
}

/** A part that threw: every place of its name is Prism's own again. */
function failed(name) {
  for (const [host, rec] of mounted) if (rec.name === name) unmount(host);
}

// ── Watching the page ───────────────────────────────────────────────────────

let parted = false; // the theme draws one of the places

const within = (node, found) => {
  if (node.matches(ALL)) found.add(node);
  if (node.firstElementChild) for (const el of node.querySelectorAll(ALL)) found.add(el);
};

function seen(changes) {
  const added = new Set();
  const dirty = new Set();
  let removed = false;
  for (const m of changes) {
    const at = m.target.nodeType === 1 ? m.target : m.target.parentElement;
    if (!at) continue;
    for (const n of m.addedNodes) if (n.nodeType === 1) within(n, added);
    if (ours(at)) continue;
    if (m.type === 'childList' && at.classList.contains(HOLDS)) added.add(at);
    if (m.type === 'attributes' && m.attributeName === 'class') {
      if (at.matches(ALL) || at.hasAttribute('data-ui')) added.add(at);
    }
    removed ||= m.removedNodes.length > 0;
    if (parted) for (let e = at; e; e = e.parentElement) if (mounted.has(e)) dirty.add(e);
  }
  for (const el of added) if (ours(el)) added.delete(el);
  for (const el of added) stamp(el);
  if (!parted) return;
  if (removed) for (const host of [...mounted.keys()]) if (!host.isConnected) unmount(host);
  for (const host of dirty) update(host);
  for (const el of added) if (el.isConnected && !mounted.has(el)) mount(el);
}

/** Names every place from now on, and draws those the theme has parts for. */
export function initThemeHooks() {
  const watch = new MutationObserver(seen);
  const observe = () => watch.observe(document.body, {
    childList: true,
    subtree: true,
    ...(parted ? { characterData: true, attributes: true } : { attributeFilter: ['class'] }),
  });
  const all = () => document.body.querySelectorAll(ALL);
  on('parts', () => {
    for (const host of [...mounted.keys()]) unmount(host);
    byId.clear();
    parted = PLACES.some(([name]) => hasPart(name));
    watch.disconnect();
    observe();
    if (parted) for (const el of all()) if (!ours(el)) mount(el);
  });
  // A typed value is not a change of the page.
  for (const type of ['input', 'change']) {
    document.addEventListener(type, (e) => {
      if (!parted) return;
      // Once the event is over: a part drawn again before its own field has heard it would put the old words back.
      const from = e.target;
      setTimeout(() => { for (let el = from; el; el = el.parentElement) if (mounted.has(el)) update(el); });
    }, true);
  }
  for (const el of all()) if (!ours(el)) stamp(el);
  observe();
  // For theme authors, in the development server only: what a part is told.
  // `prism.themeProps('sidebar')` in the console.
  if (transport.kind === 'ws' && window.prism) {
    window.prism.themeProps = (name) => {
      const places = [...document.querySelectorAll(`[data-ui="${CSS.escape(name)}"]`)].flatMap((el) => told(el, name)?.props ?? []);
      return places.length ? places : partProps(name);
    };
  }
}
