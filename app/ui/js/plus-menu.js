// The composer's "+" menu (after Claude Desktop's): attach files, the Keep
// working switch (where a run can start: a chat's or a group's box with no run
// going), submenus that switch Skills and MCP servers on and off without
// leaving the conversation, and one that attaches SSH hosts to this
// conversation (or the next new one). Each submenu ends with a link to its
// Settings page.
//
// Keyboard: ↑↓ move, → or Enter opens a submenu, ← or Esc goes back, Space or
// Enter flips a switch. Hovering a submenu row opens it.

import { draftFolder } from './projects.js';
import { html, setHtml } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { transport } from './transport.js';
import { state, activeView, emit, on } from './state.js';
import { clipIcon } from './attachments.js';
import { hostState, loadHosts, attachedIds, toggleAttached, toneOf, stateText } from './hosts.js';
import { floating } from './parts.js';

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const ATTACH_KEYS = IS_MAC ? '⌘U' : 'Ctrl+U';
const SEARCH_FROM = 7; // a filter field once a list is this long

let main = null; // the open menu element
let sub = null; // the open submenu element
let subKind = null; // 'skills' | 'mcp' | 'hosts'
let anchor = null;
let opts = null;
let hoverTimer = 0;
let skills = null; // last list_skills result (null while loading)
let servers = null; // last mcp_list result
let query = '';

export function isPlusOpen() {
  return !!main;
}

/** Open (or close) the menu under/above `btn`. `onAttach` opens the file
 *  picker. `keep: { on: () => bool, set: (bool) => void, tip? }` adds the
 *  Keep working switch (left out: no switch). */
export function togglePlusMenu(btn, { onAttach, onClose, hosts = true, keep = null } = {}) {
  if (main) return closePlusMenu();
  anchor = btn;
  opts = { onAttach, onClose, hosts, keep };
  theirs = floating('plusMenu', menuProps, menuAct);
  if (theirs) {
    main = theirs;
    anchor.setAttribute('aria-expanded', 'true');
    load();
    return;
  }
  main = document.createElement('div');
  main.className = 'pr-ctx pr-plus';
  main.setAttribute('role', 'menu');
  main.dataset.testid = 'plus-menu';
  stage().appendChild(main);
  renderMain();
  place(main, anchor.getBoundingClientRect());
  anchor.setAttribute('aria-expanded', 'true');
  main.addEventListener('mousedown', (e) => {
    if (!e.target.closest('input')) e.preventDefault();
  });
  main.addEventListener('click', onMainClick);
  main.addEventListener('pointerover', onMainHover);
  main.addEventListener('keydown', onKey);
  // Keyboard users land in the menu; mouse users keep the caret where it was.
  if (btn.matches(':focus-visible')) focusFirst(main);
  load();
}

export function closePlusMenu({ refocus = false } = {}) {
  if (!main) return;
  closeSub();
  const m = main;
  main = null;
  anchor?.setAttribute('aria-expanded', 'false');
  if (theirs) {
    theirs = null;
    m.close();
    // Keys were in the menu (a shadow root's host, or nothing): back to its button.
    if (refocus || document.activeElement === document.body || document.activeElement?.shadowRoot) anchor?.focus({ preventScroll: true });
  } else {
    m.setAttribute('data-leaving', '');
    setTimeout(() => m.remove(), 140);
    if (refocus) anchor?.focus();
  }
  opts?.onClose?.();
}

function stage() {
  return document.getElementById('stage') || document.body;
}

function cwd() {
  const v = activeView();
  const f = draftFolder();
  return (v ? v.session?.cwd : f.none ? '' : f.cwd) || '';
}

async function load() {
  loadHosts();
  const [sk, mc] = await Promise.allSettled([transport.call('list_skills', { cwd: cwd() }), transport.call('mcp_list', {})]);
  skills = sk.status === 'fulfilled' ? sk.value?.skills || [] : [];
  servers = mc.status === 'fulfilled' ? mc.value?.servers || [] : [];
  if (!main) return;
  if (theirs) {
    theirs.update();
    return;
  }
  renderMain();
  if (sub) renderSub();
}

on('mcp-changed', () => {
  if (main) load();
});
// Another theme: what is open was the old one's.
on('parts', () => closePlusMenu());
on('hosts', () => {
  if (!main) return;
  if (theirs) {
    theirs.update();
    return;
  }
  renderMain();
  if (subKind === 'hosts') renderList();
});

// ── Main menu ───────────────────────────────────────────────────────────────

function counts() {
  const sOn = skills ? skills.filter((s) => s.enabled).length : null;
  const mOn = servers ? servers.filter((s) => s.config?.enabled !== false).length : null;
  return { sOn, mOn };
}

function renderMain() {
  const { sOn, mOn } = counts();
  setHtml(
    main,
    html`<button type="button" class="pr-ctx-item" role="menuitem" data-plus="attach" data-testid="plus-attach">
        <span class="pr-ctx-ico">${clipIcon(14)}</span>
        <span class="pr-ctx-label">${t('plus.attach')}</span>
        <span class="pr-ctx-hint">${ATTACH_KEYS}</span>
      </button>
      ${opts?.keep ? keepRow(!!opts.keep.on(), opts.keep.tip) : ''}
      <div class="pr-ctx-sep" role="separator"></div>
      ${subRow('skills', 'sparkle', t('plus.skills'), sOn == null ? '' : t('plus.on', { n: sOn }))}
      ${subRow('mcp', 'plug', t('plus.mcp'), mOn == null ? '' : t('plus.on', { n: mOn }))}
      ${opts?.hosts === false ? '' : subRow('hosts', 'server', t('plus.hosts'), attachedIds().length ? t('plus.hostsOn', { n: attachedIds().length }) : '')}`,
  );
}

// Keep working: a mode, switched here; while it is on the box shows its chip.
function keepRow(on, tip = '') {
  return html`<button type="button" class="pr-ctx-item pr-plus-row is-line" role="menuitemcheckbox" aria-checked="${on}" data-plus="keep" data-testid="plus-keep" title="${tip}">
    <span class="pr-ctx-ico">${icon('infinity', 14)}</span>
    <span class="pr-ctx-label">${t('kw.toggle')}</span>
    <span class="ag-v2-switch pr-switch is-sm" data-on="${on}" aria-hidden="true"></span>
  </button>`;
}

function subRow(kind, ico, label, note) {
  return html`<button type="button" class="pr-ctx-item" role="menuitem" aria-haspopup="menu" aria-expanded="${subKind === kind}" data-plus="sub" data-sub="${kind}" data-testid="plus-${kind}">
    <span class="pr-ctx-ico">${icon(ico, 14)}</span>
    <span class="pr-ctx-label">${label}</span>
    ${note ? html`<span class="pr-plus-note">${note}</span>` : ''}
    ${icon('chevron-right', 13, 'pr-plus-chev')}
  </button>`;
}

function onMainClick(e) {
  const b = e.target.closest('[data-plus]');
  if (!b) return;
  if (b.dataset.plus === 'attach') {
    closePlusMenu();
    opts?.onAttach?.();
  } else if (b.dataset.plus === 'keep') {
    // Flip the switch where it is, then close; turning it on opens the chip's popover.
    const on = b.getAttribute('aria-checked') !== 'true';
    b.setAttribute('aria-checked', String(on));
    b.querySelector('.pr-switch')?.setAttribute('data-on', String(on));
    const set = opts?.keep?.set;
    closePlusMenu();
    set?.(on);
  } else if (b.dataset.plus === 'sub') {
    openSub(b.dataset.sub, b, { focus: e.detail === 0 });
  }
}

function onMainHover(e) {
  const b = e.target.closest('[data-plus]');
  clearTimeout(hoverTimer);
  if (!b) return;
  if (b.dataset.plus === 'sub') {
    if (subKind !== b.dataset.sub) hoverTimer = setTimeout(() => openSub(b.dataset.sub, b), 110);
  } else if (sub) {
    hoverTimer = setTimeout(closeSub, 220);
  }
}

// ── Submenus ────────────────────────────────────────────────────────────────

function openSub(kind, row, { focus = false } = {}) {
  if (!main) return;
  if (subKind !== kind) {
    closeSub({ fade: false });
    subKind = kind;
    query = '';
    sub = document.createElement('div');
    sub.className = 'pr-ctx pr-plus pr-plus-sub';
    sub.setAttribute('role', 'menu');
    sub.dataset.testid = `plus-sub-${kind}`;
    stage().appendChild(sub);
    sub.addEventListener('mousedown', (e) => {
      if (!e.target.closest('input')) e.preventDefault();
    });
    sub.addEventListener('click', onSubClick);
    sub.addEventListener('keydown', onKey);
    sub.addEventListener('input', (e) => {
      if (!e.target.matches('.pr-plus-search input')) return;
      query = e.target.value;
      renderList();
    });
    sub.addEventListener('pointerenter', () => clearTimeout(hoverTimer));
    renderSub();
    subRO.observe(sub);
  }
  for (const r of main.querySelectorAll('[data-sub]')) r.setAttribute('aria-expanded', String(r.dataset.sub === kind));
  placeSub(row);
  if (focus) focusFirst(sub);
}

// It leaves with the menu, or when the pointer moves off it, the way the menus
// do (pr-ctx data-leaving). Keyboard ← / Esc and switching straight to another
// submenu swap it at once (`fade: false`): the focus moves with it.
function closeSub({ fade = true } = {}) {
  if (!sub) return;
  subRO.unobserve(sub);
  const s = sub;
  if (fade) {
    s.setAttribute('data-leaving', '');
    setTimeout(() => s.remove(), 140);
  } else s.remove();
  sub = null;
  subKind = null;
  main?.querySelectorAll('[data-sub]').forEach((r) => r.setAttribute('aria-expanded', 'false'));
}

function listOf(kind) {
  if (kind === 'skills') return skills;
  if (kind === 'hosts') return hostState.list && hostState.list.map((h) => ({ ...h, name: h.id, description: `${h.label} ${h.target}` }));
  return servers;
}

function items() {
  const list = listOf(subKind);
  if (!list) return null;
  const q = query.trim().toLowerCase();
  if (!q) return list;
  return list.filter((x) => `${x.name} ${x.description || ''}`.toLowerCase().includes(q));
}

function renderSub() {
  if (!sub) return;
  const all = listOf(subKind);
  const searchable = (all?.length || 0) >= SEARCH_FROM;
  const manage = subKind === 'skills' ? t('plus.manageSkills') : subKind === 'hosts' ? t('plus.manageHosts') : t('plus.manageMcp');
  const placeholder = subKind === 'skills' ? t('plus.searchSkills') : subKind === 'hosts' ? t('plus.searchHosts') : t('plus.searchMcp');
  const manageIcon = subKind === 'skills' ? 'sparkle' : subKind === 'hosts' ? 'server' : 'plug';
  setHtml(
    sub,
    html`${searchable
        ? html`<label class="pr-plus-search">${icon('search', 13)}<input type="text" spellcheck="false" placeholder="${placeholder}" value="${query}" /></label>
            <div class="pr-ctx-sep" role="separator"></div>`
        : ''}
      ${subKind === 'hosts' && all?.length ? html`<div class="pr-plus-head">${t('plus.hostsHint')}</div>` : ''}
      <div class="pr-plus-list" data-list></div>
      <div class="pr-ctx-sep" role="separator"></div>
      <button type="button" class="pr-ctx-item" role="menuitem" data-plus="manage" data-testid="plus-manage">
        <span class="pr-ctx-ico">${icon(manageIcon, 14)}</span>
        <span class="pr-ctx-label">${manage}</span>
        ${icon('external', 12, 'pr-plus-chev')}
      </button>`,
  );
  renderList();
}

function renderList() {
  const box = sub?.querySelector('[data-list]');
  if (!box) return;
  const list = items();
  if (list == null) {
    setHtml(box, html`<div class="pr-plus-empty"><span class="pr-spin is-xs"></span>${t('plus.loading')}</div>`);
    return;
  }
  if (!list.length) {
    const none = query ? t('plus.noMatch') : subKind === 'skills' ? t('plus.noSkills') : subKind === 'hosts' ? t('plus.noHosts') : t('plus.noMcp');
    setHtml(box, html`<div class="pr-plus-empty">${none}</div>`);
    return;
  }
  // Keyboard focus stays on the same row across reloads.
  const had = box.contains(document.activeElement) ? document.activeElement.dataset.name : null;
  setHtml(box, html`${list.map((x) => (subKind === 'skills' ? skillRow(x) : subKind === 'hosts' ? hostRow(x) : serverRow(x)))}`);
  if (had) [...box.querySelectorAll('[data-name]')].find((r) => r.dataset.name === had)?.focus();
}

function skillRow(s) {
  return html`<button type="button" class="pr-ctx-item pr-plus-row" role="menuitemcheckbox" aria-checked="${!!s.enabled}" data-plus="toggle" data-name="${s.name}" title="${s.description || s.name}">
    <span class="pr-plus-copy"><span class="pr-plus-name">${s.name}</span>${s.description ? html`<span class="pr-plus-desc">${s.description}</span>` : ''}</span>
    <span class="ag-v2-switch pr-switch is-sm" data-on="${!!s.enabled}" aria-hidden="true"></span>
  </button>`;
}

const TONE = { ready: 'ok', starting: 'busy', failed: 'bad', disabled: 'off' };
function serverRow(s) {
  const on = s.config?.enabled !== false;
  const st = on ? s.status?.state || 'starting' : 'disabled';
  const n = (s.status?.tools || []).filter((x) => x.enabled !== false).length;
  const line = st === 'ready' ? t(n === 1 ? 'mcp.tools1' : 'mcp.tools', { n }) : t(st === 'failed' && s.status?.sign_in === 'ready' ? 'mcp.state.signin' : `mcp.state.${st}`);
  return html`<button type="button" class="pr-ctx-item pr-plus-row" role="menuitemcheckbox" aria-checked="${on}" data-plus="toggle" data-name="${s.name}" title="${s.status?.error || s.name}">
    <span class="pr-mcp-dot" data-tone="${TONE[st] || 'off'}" aria-hidden="true">${st === 'starting' ? html`<span class="pr-spin is-xs"></span>` : ''}</span>
    <span class="pr-plus-copy"><span class="pr-plus-name">${s.name}</span><span class="pr-plus-desc">${line}</span></span>
    <span class="ag-v2-switch pr-switch is-sm" data-on="${on}" aria-hidden="true"></span>
  </button>`;
}

function hostRow(h) {
  const on = attachedIds().includes(h.id);
  const tone = toneOf(h.id);
  return html`<button type="button" class="pr-ctx-item pr-plus-row" role="menuitemcheckbox" aria-checked="${on}" data-plus="toggle" data-name="${h.id}" data-testid="plus-host" title="${h.target}">
    <span class="pr-mcp-dot" data-tone="${tone}" aria-hidden="true">${tone === 'busy' ? html`<span class="pr-spin is-xs"></span>` : ''}</span>
    <span class="pr-plus-copy"><span class="pr-plus-name">${h.label}${h.production ? html`<span class="pr-host-prod is-sm">${t('hosts.prodBadge')}</span>` : ''}</span><span class="pr-plus-desc">${h.target !== h.label ? `${h.target} · ` : ''}${t(`hosts.access.${h.production && h.access !== 'read_only' ? 'production' : h.access}`)}${tone === 'bad' ? html` · ${stateText(h.id)}` : ''}</span></span>
    <span class="ag-v2-switch pr-switch is-sm" data-on="${on}" aria-hidden="true"></span>
  </button>`;
}

async function onSubClick(e) {
  const b = e.target.closest('[data-plus]');
  if (!b) return;
  if (b.dataset.plus === 'manage') {
    const tab = subKind === 'skills' ? 'skills' : subKind === 'hosts' ? 'hosts' : 'mcp';
    closePlusMenu();
    emit('open-settings', tab);
    return;
  }
  if (b.dataset.plus !== 'toggle' || b.dataset.busy) return;
  const on = b.getAttribute('aria-checked') !== 'true';
  // Flip at once; the list is reloaded after the call either way.
  b.setAttribute('aria-checked', String(on));
  b.querySelector('.pr-switch')?.setAttribute('data-on', String(on));
  b.dataset.busy = '1';
  await toggle(subKind, b.dataset.name, on);
  delete b.dataset.busy;
}

async function toggle(kind, name, on) {
  if (kind === 'hosts') {
    await toggleAttached(name, on);
    return;
  }
  try {
    if (kind === 'skills') {
      await transport.call('set_skill_enabled', { name, enabled: on });
      const s = skills?.find((x) => x.name === name);
      if (s) s.enabled = on;
      emit('skills-changed');
    } else {
      await transport.call('mcp_set_enabled', { name, enabled: on });
      const s = servers?.find((x) => x.name === name);
      if (s) s.config = { ...(s.config || {}), enabled: on };
    }
  } catch (err) {
    emit('toast', { level: 'error', text: t('err.generic', { e: err?.message || err }) });
  }
  if (main) {
    if (theirs) theirs.update();
    else renderMain();
    load();
  }
}

// ── The theme's menu (the `plusMenu` part) ──────────────────────────────────

let theirs = null;
const busy = new Set(); // switches waiting for their call

const WORDS = {
  skills: ['sparkle', 'plus.skills', 'plus.searchSkills', 'plus.manageSkills', 'plus.noSkills'],
  mcp: ['plug', 'plus.mcp', 'plus.searchMcp', 'plus.manageMcp', 'plus.noMcp'],
  hosts: ['server', 'plus.hosts', 'plus.searchHosts', 'plus.manageHosts', 'plus.noHosts'],
};

/** One switch of a submenu as data. */
function entry(kind, x) {
  if (kind === 'skills') return { name: x.name, label: x.name, desc: x.description || '', title: x.description || x.name, checked: !!x.enabled };
  if (kind === 'mcp') {
    const on = x.config?.enabled !== false;
    const st = on ? x.status?.state || 'starting' : 'disabled';
    const n = (x.status?.tools || []).filter((y) => y.enabled !== false).length;
    const desc = st === 'ready' ? t(n === 1 ? 'mcp.tools1' : 'mcp.tools', { n }) : t(st === 'failed' && x.status?.sign_in === 'ready' ? 'mcp.state.signin' : `mcp.state.${st}`);
    return { name: x.name, label: x.name, desc, title: x.status?.error || x.name, checked: on, tone: TONE[st] || 'off' };
  }
  const tone = toneOf(x.id);
  const access = t(`hosts.access.${x.production && x.access !== 'read_only' ? 'production' : x.access}`);
  const desc = `${x.target !== x.label ? `${x.target} · ` : ''}${access}${tone === 'bad' ? ` · ${stateText(x.id)}` : ''}`;
  return { name: x.id, label: x.label, desc, title: x.target, checked: attachedIds().includes(x.id), tone, badge: x.production ? t('hosts.prodBadge') : '' };
}

function menuProps() {
  const { sOn, mOn } = counts();
  const r = anchor.getBoundingClientRect();
  const notes = {
    skills: sOn == null ? '' : t('plus.on', { n: sOn }),
    mcp: mOn == null ? '' : t('plus.on', { n: mOn }),
    hosts: attachedIds().length ? t('plus.hostsOn', { n: attachedIds().length }) : '',
  };
  const subs = ['skills', 'mcp', ...(opts.hosts === false ? [] : ['hosts'])].map((kind) => {
    const [ico, label, search, manage, none] = WORDS[kind];
    const list = listOf(kind);
    return {
      kind,
      icon: icon(ico, 15).s,
      label: t(label),
      note: notes[kind],
      search: (list?.length || 0) >= SEARCH_FROM ? t(search) : '',
      head: kind === 'hosts' && list?.length ? t('plus.hostsHint') : '',
      items: list && list.map((x) => ({ ...entry(kind, x), find: `${x.name} ${x.description || ''}`.toLowerCase() })),
      manage: t(manage),
      none: t(none),
    };
  });
  return {
    box: { x: r.left, y: r.top, width: r.width, height: r.height },
    attach: { label: t('plus.attach'), hint: ATTACH_KEYS, icon: clipIcon(15).s },
    keep: opts.keep ? { label: t('kw.toggle'), tip: opts.keep.tip || '', on: !!opts.keep.on(), icon: icon('infinity', 15).s } : null,
    subs,
    loadingText: t('plus.loading'),
    noMatchText: t('plus.noMatch'),
  };
}

const menuAct = {
  attach() {
    const run = opts?.onAttach;
    closePlusMenu();
    run?.();
  },
  keep(on) {
    const set = opts?.keep?.set;
    closePlusMenu();
    set?.(on);
  },
  async toggle(kind, name, on) {
    const key = `${kind}:${name}`;
    if (busy.has(key)) return;
    busy.add(key);
    // Flip at once; the list is reloaded after the call either way.
    if (kind === 'skills') skills = skills?.map((x) => (x.name === name ? { ...x, enabled: on } : x));
    else if (kind === 'mcp') servers = servers?.map((x) => (x.name === name ? { ...x, config: { ...(x.config || {}), enabled: on } } : x));
    theirs?.update();
    await toggle(kind, name, on);
    busy.delete(key);
  },
  manage(kind) {
    closePlusMenu();
    emit('open-settings', kind);
  },
  close: () => closePlusMenu(),
};

// ── Keyboard ────────────────────────────────────────────────────────────────

function rows(menu) {
  return [...menu.querySelectorAll('.pr-ctx-item:not([disabled])')];
}

function focusFirst(menu) {
  const input = menu.querySelector('.pr-plus-search input');
  (input || rows(menu)[0])?.focus();
}

function onKey(e) {
  const menu = e.currentTarget;
  const inSub = menu === sub;
  const list = rows(menu);
  const i = list.indexOf(document.activeElement);
  const inInput = e.target.matches?.('input');
  switch (e.key) {
    case 'ArrowDown':
    case 'ArrowUp': {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      const next = i < 0 ? (d > 0 ? 0 : list.length - 1) : (i + d + list.length) % list.length;
      list[next]?.focus();
      break;
    }
    case 'ArrowRight':
      if (!inSub && document.activeElement?.dataset.sub) {
        e.preventDefault();
        openSub(document.activeElement.dataset.sub, document.activeElement, { focus: true });
      }
      break;
    case 'ArrowLeft':
      if (inSub && !inInput) {
        e.preventDefault();
        const kind = subKind;
        closeSub({ fade: false });
        main?.querySelector(`[data-sub="${kind}"]`)?.focus();
      }
      break;
    case 'Escape':
      e.preventDefault();
      e.stopPropagation();
      if (inSub) {
        const kind = subKind;
        closeSub({ fade: false });
        main?.querySelector(`[data-sub="${kind}"]`)?.focus();
      } else closePlusMenu({ refocus: true });
      break;
    case 'Enter':
      if (inInput) {
        e.preventDefault();
        sub?.querySelector('.pr-plus-row')?.click();
      }
      break;
    case 'Tab':
      e.preventDefault();
      break;
    default:
  }
}

// ── Placement ───────────────────────────────────────────────────────────────

// Above the button when there is room (the composer sits low), else below.
function place(el, r) {
  const h = el.offsetHeight;
  const w = el.offsetWidth;
  const below = r.bottom + 6 + h <= window.innerHeight - 8;
  const above = r.top - 6 - h >= 8;
  const top = above || !below ? Math.max(8, r.top - 6 - h) : r.bottom + 6;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  el.style.transformOrigin = `left ${top < r.top ? 'bottom' : 'top'}`;
}

// Beside the main menu, its first row level with `row`; flips left at the edge.
function placeSub(row) {
  if (!sub || !main) return;
  const m = main.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  const w = sub.offsetWidth;
  const h = sub.offsetHeight;
  const right = m.right + 4 + w <= window.innerWidth - 8;
  const left = right ? m.right + 4 : Math.max(8, m.left - 4 - w);
  const top = Math.max(8, Math.min(r.top - 4, window.innerHeight - h - 8));
  sub.style.left = `${left}px`;
  sub.style.top = `${top}px`;
  sub.style.transformOrigin = `${right ? 'left' : 'right'} top`;
}

// A list that grows (loading → loaded, filtering) keeps its submenu on screen.
const subRO = new ResizeObserver(() => {
  if (sub && main) placeSub(main.querySelector(`[data-sub="${subKind}"]`) || main);
});

// A press outside both menus (and the + button) closes them.
document.addEventListener('pointerdown', (e) => {
  // (A theme's menu closes itself.)
  if (!main || theirs) return;
  if (main.contains(e.target) || sub?.contains(e.target) || anchor?.contains(e.target)) return;
  closePlusMenu();
});
addEventListener('blur', () => closePlusMenu());
