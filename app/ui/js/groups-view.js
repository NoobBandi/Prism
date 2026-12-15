// Groups page: the teams a conversation can be handed to. A group is a lead
// and up to eleven members, each on its own model with its own persona;
// writers change files, reviewers and advisors only look, image members draw.
// Pages: list → detail(id) (start a group conversation, see its members and
// budgets) → edit(id); list → create. With no groups yet the page is the
// create form, filled in with a starter team.
// Same building blocks as the Projects page (pp-* styles in projects.css).

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, morph, $, basename } from './util.js';
import { icon } from './icons.js';
import { t, onLang } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { enabledOf, providerLabel } from './providers/core.js';
import { modelLabel } from './picker.js';

let root;
let acts;
let page = { mode: 'list', id: null };
let form = null; // { group, error, busy }
let imageModels = null;

const byId = (id) => (state.groups || []).find((g) => g.id === id) || null;
const PERMS = ['writer', 'reviewer', 'advisor'];
const POLICIES = ['always_ask', 'dangerous_only', 'full_auto'];

export async function loadGroups() {
  try {
    state.groups = (await transport.call('list_groups')) || [];
  } catch {
    state.groups = [];
  }
  emit('groups');
}

export function initGroupsView(el, actions) {
  root = el;
  acts = actions;
  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  root.addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.target.matches('[data-gp-start]')) start(e.target);
    else save();
  });
  root.addEventListener('keydown', (e) => {
    const ta = e.target.closest('.pp-start-input');
    if (ta && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      start(ta.closest('form'));
    }
  });
  const rerender = () => state.view === 'groups' && !form && render();
  on('groups', rerender);
  on('config', rerender);
  on('models', () => state.view === 'groups' && render());
  onLang(() => state.view === 'groups' && render());
}

/** Shows a page: {mode:'list'} | {mode:'create'} | {mode:'detail'|'edit', id}. */
export async function showGroups(next = { mode: 'list' }) {
  page = { mode: next.mode || 'list', id: next.id || null };
  form = null;
  if (!state.groups?.length) await loadGroups();
  if (!imageModels) {
    imageModels = [];
    transport.call('image_models').then((r) => {
      imageModels = r || [];
      if (state.view === 'groups') render();
    }).catch(() => {});
  }
  if ((page.mode === 'detail' || page.mode === 'edit') && !byId(page.id)) page = { mode: 'list', id: null };
  if (page.mode === 'create' || (page.mode === 'list' && !state.groups.length)) form = { group: starter(), error: '', busy: false };
  if (page.mode === 'edit') form = { group: structuredClone(byId(page.id)), error: '', busy: false };
  render();
  if (page.mode === 'detail') $('.pp-start-input', root)?.focus();
}

export function groupsTitle() {
  if ((page.mode === 'detail' || page.mode === 'edit') && byId(page.id)) return byId(page.id).name;
  if (form && !form.group.id) return t('grp.createTitle');
  return t('grp.section');
}

// ── models ──────────────────────────────────────────────────────────────────

/** Chat models to pick from: [provider, model, label], every provider's enabled models. */
function chatModels() {
  const out = [];
  for (const [pid, p] of Object.entries(state.config?.providers || {})) {
    let ids = enabledOf(p);
    if (!ids.length) ids = (state.models.get(pid)?.models || []).map((m) => m.id);
    for (const id of ids) out.push([pid, id]);
  }
  return out;
}

function firstChat() {
  const d = state.draft;
  if (d?.provider && d?.model) return [d.provider, d.model];
  return chatModels()[0] || ['', ''];
}

function starter() {
  const [p, m] = firstChat();
  const img = imageModels?.[0];
  const mk = (name, persona, permission, kind = 'chat') => ({
    id: '', name, persona, provider: kind === 'image' ? img?.provider || p : p, model: kind === 'image' ? img?.id || 'qwen-image-plus' : m,
    kind, permission, can_assign: false, output_dir: null, image_size: null,
  });
  const members = [
    mk(t('grp.tpl.leadName'), t('grp.tpl.leadPersona'), 'writer'),
    mk(t('grp.tpl.devName'), t('grp.tpl.devPersona'), 'writer'),
    mk(t('grp.tpl.revName'), t('grp.tpl.revPersona'), 'reviewer'),
    mk(t('grp.tpl.artName'), t('grp.tpl.artPersona'), 'writer', 'image'),
  ];
  return {
    id: '', name: t('grp.tpl.name'), description: t('grp.tpl.desc'), members, lead: '', approval_policy: 'dangerous_only',
    budgets: { max_assignments: 40, max_steps: 400, max_cost_usd: 5, max_minutes: 60 }, created_at: '', updated_at: '',
  };
}

const kindLabel = (m) => (m.kind === 'image' ? t('grp.kind.image') : t(`grp.perm.${m.permission}`));

// ── rendering ───────────────────────────────────────────────────────────────

function render() {
  if (!root) return;
  let body;
  if (form) body = formHtml();
  else if (page.mode === 'detail') body = detailHtml(byId(page.id));
  else body = listHtml(state.groups || []);
  morph(root, html`<div class="pp-scroll ag-v2-scroll"><div class="pp-page gp-page" data-mode="${form ? 'edit' : page.mode}">${body}</div></div>`);
  emit('groups-title');
}

function listHtml(groups) {
  return html`
    <header class="pp-head">
      <h1 class="pp-title">${t('grp.section')}</h1>
      <button type="button" class="pp-ink" data-gp="new" data-testid="group-new">${icon('plus', 14)}<span>${t('grp.new')}</span></button>
    </header>
    <p class="pp-muted gp-intro">${t('grp.intro')}</p>
    <div class="pp-grid">${groups.map(cardHtml)}</div>`;
}

function cardHtml(g) {
  const lead = g.members.find((m) => m.id === g.lead);
  return html`<article class="pp-card" data-key="gc-${g.id}" data-testid="group-card">
    <button type="button" class="pp-card-hit" data-gp="open" data-id="${g.id}" aria-label="${g.name}"></button>
    <div class="pp-card-top">
      <span class="pp-card-ico">${icon('agents', 15)}</span>
      <h3 class="pp-card-name">${g.name}</h3>
    </div>
    <p class="pp-card-desc" data-empty="${!g.description}">${g.description || t('grp.noDesc')}</p>
    <div class="gp-faces">${g.members.map((m) => html`<span class="gp-face" data-lead="${m.id === g.lead}" data-kind="${m.kind}">${m.name}</span>`)}</div>
    <div class="pp-card-foot">
      <span class="pp-card-path">${lead ? t('grp.ledBy', { name: lead.name }) : ''}</span>
      <span class="pp-card-meta">${t('grp.nMembers', { n: g.members.length })}</span>
    </div>
  </article>`;
}

function detailHtml(g) {
  if (!g) return '';
  const cwd = state.noFolder ? '' : state.cwd;
  const b = g.budgets || {};
  return html`
    <button type="button" class="pp-back" data-gp="back">${icon('arrow-left', 14)}<span>${t('grp.all')}</span></button>
    <header class="pp-dhead">
      <span class="pp-dhead-ico">${icon('agents', 18)}</span>
      <div class="pp-dhead-text">
        <h1 class="pp-title">${g.name}</h1>
        ${g.description ? html`<span class="gp-dhead-desc">${g.description}</span>` : ''}
      </div>
      <button type="button" class="pp-ghost" data-gp="edit" data-id="${g.id}" data-testid="group-edit">${icon('pencil', 13)}<span>${t('pp.editShort')}</span></button>
    </header>
    <div class="pp-detail">
      <div class="pp-main">
        <form class="pp-start" data-gp-start data-id="${g.id}">
          <textarea class="pp-start-input pr-selectable" rows="2" placeholder="${t('grp.startPh', { name: g.name })}" spellcheck="false" data-testid="group-start-input"></textarea>
          <div class="pp-start-foot">
            <span class="pp-start-hint">${icon('folder', 12)}<span>${cwd ? basename(cwd) : t('grp.scratch')}</span><span class="pp-dot">·</span><span>${t('grp.startHint')}</span></span>
            <button type="submit" class="pp-ink is-sm" data-testid="group-start">${t('pp.start')}<kbd class="pr-sp-key">↵</kbd></button>
          </div>
        </form>
        <section class="pp-chats">
          <h2 class="pp-h2">${t('grp.members')}<span class="pp-count">${g.members.length}</span></h2>
          <div class="pp-chat-list">
            ${g.members.map((m) => html`<div class="gp-mrow">
              <span class="gp-mico" data-kind="${m.kind}">${icon(m.kind === 'image' ? 'image' : m.permission === 'writer' ? 'pencil' : 'search', 13)}</span>
              <span class="gp-mtext"><b>${m.name}${m.id === g.lead ? html`<em>${t('grp.lead')}</em>` : ''}</b><small>${m.persona || t('grp.noPersona')}</small></span>
              <span class="gp-mside"><span>${kindLabel(m)}</span><small class="pr-mono">${modelLabel(m.provider, m.model)}</small></span>
            </div>`)}
          </div>
        </section>
      </div>
      <aside class="pp-side">
        <div class="pp-box pp-facts">
          <div class="pp-box-head"><span class="pp-h2">${t('grp.budget')}</span></div>
          <div><span>${t('grp.b.assignments')}</span><b>${b.max_assignments}</b></div>
          <div><span>${t('grp.b.steps')}</span><b>${b.max_steps}</b></div>
          <div><span>${t('grp.b.cost')}</span><b>$${b.max_cost_usd}</b></div>
          <div><span>${t('grp.b.minutes')}</span><b>${b.max_minutes}</b></div>
        </div>
        <div class="pp-box pp-facts">
          <div class="pp-box-head"><span class="pp-h2">${t('grp.approvals')}</span></div>
          <p class="pp-muted">${t(`policy.${g.approval_policy}`)} — ${t(`policy.${g.approval_policy}Desc`)}</p>
        </div>
        <p class="pp-hint gp-side-hint">${t('grp.guardsHint')}</p>
      </aside>
    </div>`;
}

function modelOptions(m) {
  const cur = JSON.stringify([m.provider, m.model]);
  const groups = new Map();
  const list = m.kind === 'image' ? (imageModels || []).map((x) => [x.provider, x.id, x.name]) : chatModels();
  for (const [pid, id, name] of list) {
    if (!groups.has(pid)) groups.set(pid, []);
    groups.get(pid).push([id, name]);
  }
  const known = list.some(([pid, id]) => pid === m.provider && id === m.model);
  return html`
    ${!known && m.model ? html`<option value="${cur}" selected>${providerLabel(m.provider)} · ${m.model}</option>` : ''}
    ${!m.model ? html`<option value="" selected disabled>${t('grp.pickModel')}</option>` : ''}
    ${[...groups].map(([pid, ids]) => html`<optgroup label="${providerLabel(pid)}">${ids.map(
      ([id, name]) => html`<option value="${JSON.stringify([pid, id])}" ${pid === m.provider && id === m.model ? 'selected' : ''}>${name || modelLabel(pid, id)}</option>`,
    )}</optgroup>`)}`;
}

function memberHtml(m, i, g) {
  const isLead = g.lead ? m.id === g.lead || (!m.id && g.lead === `#${i}`) : i === leadIndex(g);
  return html`<div class="gp-member" data-i="${i}" data-kind="${m.kind}" data-testid="group-member-editor">
    <div class="gp-member-top">
      <input class="pp-input gp-name" data-f="name" type="text" value="${m.name}" maxlength="40" placeholder="${t('grp.f.name')}" spellcheck="false" autocomplete="off" />
      <select class="pp-input gp-select" data-f="kind" aria-label="${t('grp.f.kind')}">
        <option value="chat" ${m.kind === 'chat' ? 'selected' : ''}>${t('grp.kind.chat')}</option>
        <option value="image" ${m.kind === 'image' ? 'selected' : ''}>${t('grp.kind.image')}</option>
      </select>
      ${m.kind === 'chat'
        ? html`<select class="pp-input gp-select" data-f="permission" aria-label="${t('grp.f.permission')}">${PERMS.map((p) => html`<option value="${p}" ${m.permission === p ? 'selected' : ''}>${t(`grp.perm.${p}`)}</option>`)}</select>`
        : ''}
      <button type="button" class="pp-ghost is-icon" data-gp="remove-member" data-i="${i}" aria-label="${t('grp.removeMember')}" title="${t('grp.removeMember')}" ${g.members.length < 2 ? 'disabled' : ''}>${icon('trash', 13)}</button>
    </div>
    <div class="gp-member-row">
      <select class="pp-input gp-select gp-model" data-f="model" aria-label="${t('grp.f.model')}">${modelOptions(m)}</select>
      ${m.kind === 'chat'
        ? html`<label class="gp-lead"><input type="radio" name="lead" value="${i}" ${isLead ? 'checked' : ''} /><span>${t('grp.lead')}</span></label>`
        : ''}
    </div>
    <textarea class="pp-input pp-area gp-persona" data-f="persona" rows="2" placeholder="${m.kind === 'image' ? t('grp.f.stylePh') : t('grp.f.personaPh')}">${m.persona}</textarea>
  </div>`;
}

function leadIndex(g) {
  const i = g.members.findIndex((m) => m.id && m.id === g.lead);
  if (i >= 0) return i;
  if (typeof g.lead === 'string' && g.lead.startsWith('#')) return +g.lead.slice(1);
  return Math.max(0, g.members.findIndex((m) => m.kind === 'chat'));
}

function formHtml() {
  const g = form.group;
  const editing = !!g.id;
  const first = !editing && !(state.groups || []).length;
  const b = g.budgets;
  return html`
    ${first ? '' : html`<button type="button" class="pp-back" data-gp="${editing ? 'back-detail' : 'back'}" data-id="${g.id}">${icon('arrow-left', 14)}<span>${editing ? g.name : t('grp.all')}</span></button>`}
    <form class="pp-form gp-form" novalidate>
      <header class="pp-form-head">
        <h1 class="pp-title">${editing ? t('grp.editTitle') : first ? t('grp.firstTitle') : t('grp.createTitle')}</h1>
        <p class="pp-sub">${t('grp.what')}</p>
      </header>
      <label class="pp-field">
        <span class="pp-label">${t('grp.f.groupName')}</span>
        <input class="pp-input" name="name" type="text" value="${g.name}" maxlength="60" spellcheck="false" autocomplete="off" />
      </label>
      <label class="pp-field">
        <span class="pp-label">${t('grp.f.desc')} <em>${t('proj.optional')}</em></span>
        <input class="pp-input" name="description" type="text" value="${g.description}" maxlength="140" spellcheck="false" autocomplete="off" />
      </label>
      <div class="pp-field">
        <span class="pp-label">${t('grp.members')} <em>${t('grp.membersHint')}</em></span>
        <div class="gp-members">${g.members.map((m, i) => memberHtml(m, i, g))}</div>
        <button type="button" class="pp-ghost gp-add" data-gp="add-member" ${g.members.length >= 12 ? 'disabled' : ''}>${icon('plus', 13)}<span>${t('grp.addMember')}</span></button>
      </div>
      <div class="pp-field">
        <span class="pp-label">${t('grp.approvals')}</span>
        <select class="pp-input gp-select" name="approval_policy">${POLICIES.map((p) => html`<option value="${p}" ${g.approval_policy === p ? 'selected' : ''}>${t(`policy.${p}`)}</option>`)}</select>
        <span class="pp-hint">${t('grp.approvalsHint')}</span>
      </div>
      <div class="pp-field">
        <span class="pp-label">${t('grp.budget')} <em>${t('grp.budgetHint')}</em></span>
        <div class="gp-budgets">
          <label><span>${t('grp.b.assignments')}</span><input class="pp-input" name="max_assignments" type="number" min="1" max="500" value="${b.max_assignments}" /></label>
          <label><span>${t('grp.b.steps')}</span><input class="pp-input" name="max_steps" type="number" min="1" max="10000" value="${b.max_steps}" /></label>
          <label><span>${t('grp.b.cost')}</span><input class="pp-input" name="max_cost_usd" type="number" min="0.01" step="0.5" value="${b.max_cost_usd}" /></label>
          <label><span>${t('grp.b.minutes')}</span><input class="pp-input" name="max_minutes" type="number" min="1" max="1440" value="${b.max_minutes}" /></label>
        </div>
      </div>
      ${form.error ? html`<div class="pp-error">${icon('info', 13)}<span>${form.error}</span></div>` : ''}
      <div class="pp-form-foot">
        ${editing ? html`<button type="button" class="pp-ghost gp-delete" data-gp="delete" data-id="${g.id}">${icon('trash', 13)}<span>${t('grp.delete')}</span></button><span class="gp-grow"></span>` : ''}
        ${first ? '' : html`<button type="button" class="pp-ghost" data-gp="${editing ? 'back-detail' : 'back'}" data-id="${g.id}">${t('common.cancel')}</button>`}
        <button type="submit" class="pp-ink" data-testid="group-save" ${form.busy ? 'disabled' : ''}>${editing ? t('proj.save') : t('grp.create')}</button>
      </div>
    </form>`;
}

// ── behaviour ───────────────────────────────────────────────────────────────

/** Copies typed values into `form` before a re-render replaces the inputs. */
function capture() {
  if (!form) return;
  const g = form.group;
  const val = (n) => root.querySelector(`[name="${n}"]`)?.value;
  g.name = val('name') ?? g.name;
  g.description = val('description') ?? g.description;
  g.approval_policy = val('approval_policy') ?? g.approval_policy;
  for (const k of ['max_assignments', 'max_steps', 'max_minutes']) g.budgets[k] = parseInt(val(k), 10) || g.budgets[k];
  g.budgets.max_cost_usd = parseFloat(val('max_cost_usd')) || g.budgets.max_cost_usd;
  for (const el of root.querySelectorAll('.gp-member')) {
    const m = g.members[+el.dataset.i];
    if (!m) continue;
    m.name = el.querySelector('[data-f="name"]').value;
    m.persona = el.querySelector('[data-f="persona"]').value;
  }
  const lead = root.querySelector('input[name="lead"]:checked');
  if (lead) {
    const m = g.members[+lead.value];
    g.lead = m?.id || `#${lead.value}`;
  }
}

function onChange(e) {
  if (!form) return;
  const el = e.target.closest('.gp-member [data-f]');
  if (!el) return;
  capture();
  const m = form.group.members[+el.closest('.gp-member').dataset.i];
  const f = el.dataset.f;
  if (f === 'kind') {
    m.kind = el.value;
    if (m.kind === 'image') {
      const img = imageModels?.[0];
      m.provider = img?.provider || m.provider;
      m.model = img?.id || '';
      m.permission = 'writer';
    } else {
      [m.provider, m.model] = firstChat();
    }
    render();
  } else if (f === 'permission') {
    m.permission = el.value;
  } else if (f === 'model' && el.value) {
    [m.provider, m.model] = JSON.parse(el.value);
  }
}

async function save() {
  if (!form || form.busy) return;
  capture();
  const g = structuredClone(form.group);
  // A lead picked by position (a new member has no id yet) becomes its name; the
  // backend makes ids from names and keeps the lead pointing at the same member.
  if (typeof g.lead === 'string' && g.lead.startsWith('#')) {
    const m = g.members[+g.lead.slice(1)];
    g.lead = m?.id || m?.name || '';
  }
  if (!g.lead) g.lead = (g.members.find((m) => m.kind === 'chat') || {}).name || '';
  for (const m of g.members) if (!m.id) m.id = '';
  form.busy = true;
  form.error = '';
  render();
  try {
    const saved = await transport.call('save_group', { group: g });
    await loadGroups();
    form = null;
    showGroups({ mode: 'detail', id: saved.id });
  } catch (err) {
    form.busy = false;
    form.error = err.message || String(err);
    render();
  }
}

async function start(f) {
  const g = byId(f?.dataset.id);
  const text = $('.pp-start-input', f)?.value.trim();
  if (!g || !text) return;
  acts.startGroup(g, text);
}

async function onClick(e) {
  const a = e.target.closest('[data-gp]');
  if (!a) return;
  const id = a.dataset.id;
  switch (a.dataset.gp) {
    case 'new':
      showGroups({ mode: 'create' });
      break;
    case 'open':
      showGroups({ mode: 'detail', id });
      break;
    case 'back':
      showGroups({ mode: 'list' });
      break;
    case 'back-detail':
      showGroups(byId(id) ? { mode: 'detail', id } : { mode: 'list' });
      break;
    case 'edit':
      showGroups({ mode: 'edit', id });
      break;
    case 'add-member': {
      capture();
      const [p, m] = firstChat();
      form.group.members.push({ id: '', name: '', persona: '', provider: p, model: m, kind: 'chat', permission: 'writer', can_assign: false, output_dir: null, image_size: null });
      render();
      root.querySelector('.gp-member:last-child [data-f="name"]')?.focus();
      break;
    }
    case 'remove-member': {
      capture();
      const i = +a.dataset.i;
      const [gone] = form.group.members.splice(i, 1);
      const g = form.group;
      if (gone && (g.lead === gone.id || g.lead === `#${i}`)) g.lead = '';
      else if (typeof g.lead === 'string' && g.lead.startsWith('#') && +g.lead.slice(1) > i) g.lead = `#${+g.lead.slice(1) - 1}`;
      render();
      break;
    }
    case 'delete': {
      const g = byId(id);
      const ok = await confirmDialog({ title: t('grp.delete'), body: t('grp.deleteConfirm', { name: g?.name || '' }), confirm: t('grp.delete'), danger: true });
      if (!ok) return;
      try {
        await transport.call('delete_group', { id });
        await loadGroups();
        showGroups({ mode: 'list' });
      } catch (err) {
        emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
      }
      break;
    }
  }
}
