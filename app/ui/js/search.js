// Search dialog (⌘K, or the magnifier beside the sidebar button in the title
// bar): conversations and image sessions by title, folder or model, and what
// was said in them (`search_threads`: the engine reads the saved
// conversations, keeping each one's words until its file changes). Titles
// show at once; message hits follow a moment later, without blocking typing.
// Same modal shell as the "Add provider" palette.

import { featureOn } from './features.js';
import { state } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, morph, fmtDateTime } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { projectFor, folderLabel } from './projects.js';
import { surface } from './parts.js';

const RECENT = 8;
const LIMIT = 60;
/** Message hits asked for, and the pause after typing before asking. */
const MSG_LIMIT = 40;
const MSG_DELAY = 140;

let layer = null;
let shown = null; // the layer's surface (parts.js): the theme's dialog, or Prism's
let st = null;
let acts = null;

const when = (x) => String(x.updated_at || x.created_at || '');
const newestFirst = (a, b) => when(b).localeCompare(when(a));

/** The live group a conversation belongs to (null: not a group's, or the group is gone). */
function groupOf(th) {
  if (!th.group_id && !th.group) return null;
  return (state.groups || []).find((g) => (th.group_id ? g.id === th.group_id : g.name === th.group)) || null;
}

/** A group is one conversation (its room): one row, found by its name or anything said in it. */
function groupItems(q) {
  const rows = new Map();
  for (const th of state.threads) {
    const g = groupOf(th);
    if (!g) continue;
    const row = rows.get(g.id) || { g, at: '', hit: !q || `${g.name} ${g.description || ''}`.toLowerCase().includes(q), latest: null };
    if (when(th) > row.at) {
      row.at = when(th);
      row.latest = th;
    }
    if (q && !row.hit && `${th.title}`.toLowerCase().includes(q)) row.hit = true;
    rows.set(g.id, row);
  }
  return [...rows.values()].filter((r) => r.hit).map((r) => ({ kind: 'group', id: r.latest.id, title: r.g.name, sub: t('search.group'), at: r.at }));
}

function items() {
  const q = st.query.trim().toLowerCase();
  const chats = [
    ...state.threads.filter((th) => !groupOf(th) && (!q || `${th.title} ${th.cwd} ${th.model} ${th.group || ''}`.toLowerCase().includes(q))).map((th) => ({ kind: 'chat', id: th.id, title: th.title || t('sidebar.untitled'), sub: chatSub(th), at: when(th) })),
    ...(featureOn('groups') ? groupItems(q) : []),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, q ? LIMIT : RECENT);
  const images = (featureOn('images') ? state.imageSessions || [] : [])
    .filter((s) => !q || String(s.title || '').toLowerCase().includes(q))
    .sort(newestFirst)
    .slice(0, q ? LIMIT : 3)
    .map((s) => ({ kind: 'image', id: s.id, title: s.title || t('ig.new'), sub: t('search.image'), at: when(s) }));
  const out = [];
  if (chats.length) out.push({ label: q ? t('search.chats') : t('search.recent') }, ...chats);
  if (images.length) out.push({ label: t('search.images') }, ...images);
  // What was said: the hits for the query as typed (stale ones are not shown).
  const m = st.msgs;
  if (q && m && m.q === st.query.trim()) {
    const rows = m.hits.filter((h) => featureOn('groups') || !groupOf(state.threads.find((th) => th.id === h.thread_id) || {})).map((h) => ({
      kind: 'msg',
      id: h.thread_id,
      title: h.group || h.title || t('sidebar.untitled'),
      sub: h.group ? t('search.group') : '',
      at: h.updated_at || '',
      hit: h,
    }));
    if (rows.length) out.push({ label: t('search.messages') }, ...rows);
  } else if (q && m?.loading) {
    out.push({ label: t('search.messages'), busy: true });
  }
  return out;
}

/** Ask the bridge for message hits once typing pauses; only the latest answer counts. */
function searchMessages() {
  clearTimeout(st.msgT);
  const q = st.query.trim();
  if (!q) {
    st.msgs = null;
    return;
  }
  st.msgs = { q: st.msgs?.q === q ? q : '', hits: st.msgs?.q === q ? st.msgs.hits : [], loading: true };
  const seq = ++st.msgSeq;
  const mine = st;
  st.msgT = setTimeout(async () => {
    let hits = [];
    try {
      hits = (await transport.call('search_threads', { query: q, limit: MSG_LIMIT })) || [];
    } catch {
      hits = [];
    }
    // Closed, typed on, or reopened meanwhile: drop it.
    if (st !== mine || seq !== st.msgSeq) return;
    st.msgs = { q, hits, loading: false };
    render();
  }, MSG_DELAY);
}

/** The snippet in three: before the match, the match, after it. */
function snippetParts(h) {
  const chars = Array.from(h.snippet || '');
  const a = Math.max(0, Math.min(chars.length, h.mark_start || 0));
  const b = Math.min(chars.length, a + (h.mark_len || 0));
  return { you: h.role === 'user', before: chars.slice(0, a).join(''), mark: chars.slice(a, b).join(''), after: chars.slice(b).join('') };
}

function snippetHtml(h) {
  const s = snippetParts(h);
  return html`<small class="pr-search-snip" data-testid="search-snippet">${s.you ? html`<b>${t('search.you')}：</b>` : ''}${s.before}<mark>${s.mark}</mark>${s.after}</small>`;
}

const rowIcon = (it) => (it.kind === 'image' ? 'image' : it.kind === 'group' ? 'agents' : it.kind === 'msg' ? (it.hit.group_id ? 'agents' : 'search') : 'message');

function chatSub(th) {
  const p = projectFor(th.cwd);
  return p ? p.name : th.cwd ? folderLabel(th.cwd) : '';
}

function rowHtml(it, i) {
  const ico = rowIcon(it);
  if (it.kind === 'msg') {
    return html`<button type="button" class="pv-pal-row pr-search-row is-msg" data-i="${i}" data-kb="${i === st.kb}" role="option" aria-selected="${i === st.kb}" data-testid="search-message-hit">
      <span class="pr-search-ico">${icon(ico, 14)}</span>
      <span class="pv-pal-name"><span>${it.title}${it.sub ? html`<em class="pr-search-tag">${it.sub}</em>` : ''}</span>${snippetHtml(it.hit)}</span>
      <span class="pv-pal-meta">${it.at ? fmtDateTime(it.at, getLang()) : ''}</span>
    </button>`;
  }
  return html`<button type="button" class="pv-pal-row pr-search-row" data-i="${i}" data-kb="${i === st.kb}" role="option" aria-selected="${i === st.kb}">
    <span class="pr-search-ico">${icon(ico, 14)}</span>
    <span class="pv-pal-name"><span>${it.title}</span>${it.sub ? html`<small>${it.sub}</small>` : ''}</span>
    <span class="pv-pal-meta">${it.at ? fmtDateTime(it.at, getLang()) : ''}</span>
  </button>`;
}

/** The dialog as data, for a theme that draws it (parts.js). */
function searchProps() {
  let group = '';
  const rows = [];
  st.rows = [];
  for (const it of items()) {
    if (it.label) {
      group = it.label;
      continue;
    }
    st.rows.push(it);
    rows.push({
      key: `${it.kind}:${it.id}:${it.hit ? `${it.hit.message_index}:${it.hit.nth}` : ''}`,
      group,
      icon: icon(rowIcon(it), 14).s,
      title: it.title,
      tag: it.kind === 'msg' ? it.sub : '',
      sub: it.kind === 'msg' ? '' : it.sub,
      when: it.at ? fmtDateTime(it.at, getLang()) : '',
      snippet: it.hit ? snippetParts(it.hit) : null,
    });
  }
  const q = st.query.trim();
  const busy = !!st.msgs?.loading && !!q;
  return {
    query: st.query,
    rows,
    busy,
    emptyText: busy ? t('search.searching') : q ? t('sidebar.noMatch', { q }) : t('search.none'),
    youText: `${t('search.you')}：`,
    moveText: t('search.move'),
    openText: t('search.open'),
    labels: { placeholder: t('sidebar.search'), title: t('sidebar.search'), close: t('common.close') },
  };
}

function render() {
  if (!layer || shown?.update()) return;
  if (!layer.querySelector('.pv-pal-list')) return;
  const list = items();
  st.rows = list.filter((x) => !x.label);
  if (st.kb >= st.rows.length) st.kb = Math.max(0, st.rows.length - 1);
  let i = -1;
  const searching = !!st.msgs?.loading && !!st.query.trim();
  const body = list.length
    ? list.map((it) => (it.busy ? html`<div class="pv-pal-group pr-search-busy" data-testid="search-busy">${it.label}<span class="pr-spin is-xs" aria-label="${t('search.searching')}"></span></div>` : it.label ? html`<div class="pv-pal-group">${it.label}</div>` : rowHtml(it, ++i)))
    : html`<div class="pv-pal-empty">${searching ? t('search.searching') : st.query.trim() ? t('sidebar.noMatch', { q: st.query.trim() }) : t('search.none')}</div>`;
  morph(layer.querySelector('.pv-pal-list'), html`${body}`);
  layer.querySelector('[data-kb="true"]')?.scrollIntoView({ block: 'nearest' });
}

/** Open the search dialog. `actions`: { openThread(id), openImage(id) }. */
export function openSearch(actions) {
  if (layer) return closeSearch();
  acts = actions;
  st = { query: '', kb: 0, rows: [], msgs: null, msgSeq: 0, msgT: 0 };
  layer = document.createElement('div');
  layer.className = 'pr-modal-layer pv-layer pr-search-layer';
  layer.dataset.testid = 'search-dialog';
  document.getElementById('stage').appendChild(layer);
  const typed = (q) => {
    st.query = q;
    st.kb = 0;
    searchMessages();
    render();
  };
  layer.addEventListener('keydown', onKey);
  layer.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) return closeSearch();
    const row = e.target.closest('.pr-search-row');
    if (row) choose(+row.dataset.i);
  });
  layer.addEventListener('mousemove', (e) => {
    const row = e.target.closest('.pr-search-row');
    if (!row || +row.dataset.i === st.kb) return;
    st.kb = +row.dataset.i;
    for (const r of layer.querySelectorAll('.pr-search-row')) {
      const on = +r.dataset.i === st.kb;
      r.dataset.kb = String(on);
      r.setAttribute('aria-selected', String(on));
    }
  });
  const box = layer;
  shown = surface(box, 'search', {
    props: searchProps,
    act: { query: typed, choose, close: closeSearch },
    native: () => {
      setHtml(
        box,
        html`<div class="pr-modal-scrim" data-close></div>
          <div class="pv-pal pr-search" role="dialog" aria-modal="true" aria-label="${t('sidebar.search')}">
            <label class="pv-pal-search">${icon('search', 15)}<input type="text" value="${st.query}" placeholder="${t('sidebar.search')}" spellcheck="false" autocomplete="off" role="combobox" aria-expanded="true" /><kbd>esc</kbd></label>
            <div class="pv-pal-list" role="listbox"></div>
            <div class="pv-pal-foot"><span><kbd>↑↓</kbd>${t('search.move')}</span><span><kbd>↵</kbd>${t('search.open')}</span></div>
          </div>`,
      );
      const input = box.querySelector('input');
      input.addEventListener('input', () => typed(input.value));
      requestAnimationFrame(() => input.focus());
      // (On a change of theme the list follows the new box.)
      queueMicrotask(render);
    },
  });
  render();
}

function onKey(e) {
  if (e.isComposing) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeSearch();
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const n = st.rows.length;
    if (!n) return;
    st.kb = (st.kb + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    render();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    choose(st.kb);
  }
}

function choose(i) {
  const it = st?.rows[i];
  if (!it) return;
  const q0 = st.query.trim();
  const a = acts;
  closeSearch();
  if (it.kind === 'image') a?.openImage?.(it.id);
  else if (it.kind === 'msg') a?.openThread?.(it.id, { find: { mi: it.hit.message_index, nth: it.hit.nth, q: q0, role: it.hit.role } });
  else a?.openThread?.(it.id);
}

export function closeSearch() {
  if (!layer) return;
  const el = layer;
  layer = null;
  shown?.end();
  shown = null;
  clearTimeout(st?.msgT);
  st = null;
  el.dataset.closing = '1';
  el.style.pointerEvents = 'none';
  setTimeout(() => el.remove(), 150);
}

export const isSearchOpen = () => !!layer;
