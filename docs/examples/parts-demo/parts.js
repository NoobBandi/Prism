// Every place a bundled theme can draw, in plain DOM (app/ui/themes/README.md,
// "Places"). The places with data of their own are drawn from it (`OWN`); the
// rest only mark themselves, so what a part is told and may do is easy to see.
// It is not installable: copy what you need into app/ui/themes/<name>/.

import { PLACES } from '../../js/theme-hooks.js';

const CONTROLS = new Set(['BUTTON', 'INPUT', 'TEXTAREA', 'A', 'KBD']);

/** A box: a tag over Prism's content (the <slot>). */
function box(el, props) {
  if (!el.firstChild) {
    const tag = document.createElement('small');
    tag.setAttribute('aria-hidden', 'true');
    tag.style.cssText = 'display:contents;font-size:0';
    el.append(tag, document.createElement('slot'));
  }
  el.firstChild.textContent = props.name;
}

/** A control: one element of its own kind, told what Prism's says. */
function control(el, props, act) {
  const tick = props.name === 'checkbox' || props.name === 'radio';
  const kind = props.name === 'text-area' ? 'textarea' : props.name === 'text-field' || props.name === 'slider' || tick ? 'input' : 'button';
  let c = el.firstChild;
  if (!c) {
    c = el.appendChild(document.createElement(kind));
    if (kind !== 'textarea') c.type = tick ? props.name : props.name === 'slider' ? 'range' : kind === 'button' ? 'button' : 'text';
    c.style.cssText = 'border:1px dashed currentColor;border-radius:6px;background:none;color:inherit;font:inherit;max-width:100%;padding:2px 6px';
    c.addEventListener(kind === 'button' ? 'click' : 'input', () => (kind === 'button' ? el.act.press() : el.act.change(tick ? c.checked : c.value)));
    if (kind !== 'button' && !tick) c.addEventListener('keydown', (e) => ['Enter', 'Escape'].includes(e.key) && !e.isComposing && el.act.key(e.key));
  }
  el.act = act;
  c.disabled = props.disabled;
  c.setAttribute('aria-label', props.label);
  for (const a of ['min', 'max', 'step']) if (props[a] != null) c.setAttribute(a, props[a]);
  if (tick) c.checked = props.checked;
  else if (kind === 'button') c.textContent = `${props.name === 'switch' ? (props.checked ? '◉ ' : '○ ') : props.active ? '● ' : ''}${props.text || props.label}`;
  else {
    c.placeholder = props.placeholder;
    if (c.value !== props.value) c.value = props.value;
  }
}

// A part is given its element; which kind of place it stands for is told by
// whether that element ends up in a shadow root (a box) or beside Prism's.
const part = {
  draw(el, props, act) {
    el.demo = { props, act };
    el.kind ||= CONTROLS.has(props.tag) ? control : box;
    el.kind(el, props, act);
  },
};

// ── Places with data of their own ───────────────────────────────────────────
// Each draws its place from the data alone, with nothing of Prism's but the
// pieces it takes by <slot>.

/** An element: `h('button', { onclick }, 'Stop')`. Falsy children are left out. */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k.startsWith('on')) el[k] = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter(Boolean));
  return el;
}
// (A press leaves the caret in the field it was in.)
const button = (label, onclick, on) => h('button', { type: 'button', onclick, onmousedown: (e) => e.preventDefault(), 'aria-pressed': on == null ? null : String(on), style: 'border:1px solid currentColor;border-radius:6px;background:none;color:inherit;font:inherit;padding:1px 8px' }, label);
const svg = (markup) => Object.assign(h('span', { style: 'display:inline-flex;width:14px' }), { innerHTML: markup || '' });
const slot = (name) => h('slot', { name });
const frame = (name, ...kids) => h('div', { 'data-demo': name, style: 'border:1px dashed currentColor;border-radius:8px;padding:4px 8px;font-size:12px;display:flex;flex-direction:column;gap:4px;min-width:0' }, ...kids);
const line = (...kids) => h('div', { style: 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;min-width:0' }, ...kids);
const at = (e) => e.currentTarget.getBoundingClientRect();

const OWN = {
  'agent-row': (p, act) => [line(button(p.open ? '▾' : '▸', () => act.toggle()), h('b', {}, p.title), p.type && h('i', {}, p.type), p.word, p.now && `${p.now.verb || ''} ${p.now.text}`, p.time), slot('body')],
  'agent-group': (p, act) => [line(button(p.open ? '▾' : '▸', () => act.toggle()), h('b', {}, p.title), p.state, p.time), slot('body')],
  'handoff-row': (p, act) => [line(button(p.open ? '▾' : '▸', () => act.toggle()), h('b', {}, `${p.who.from.name} → ${p.who.to.name}`), p.tags.join(' · '), p.time), p.brief && h('small', {}, p.brief.slice(0, 80)), slot('peek'), slot('body')],
  'keep-chip': (p, act) => (p.kind === 'pill'
    ? [button(`∞ ${p.text}`, (e) => act.press(undefined, at(e)))]
    : [line(button(`∞ ${[p.label, p.done, p.limits].filter(Boolean).join(' · ')}`, () => act.open(), p.open), button('×', () => act.off()))]),
  'keep-popover': (p, act) => {
    const input = h('input', { type: 'text', value: p.value, placeholder: p.placeholder, 'aria-label': p.label, oninput: (e) => act.type(e.target.value), onkeydown: (e) => e.key === 'Enter' && !e.isComposing && act.close() });
    return [h('label', {}, p.label), input,
      p.rows.map((r) => line(h('b', {}, r.label), r.options.map((o) => button(o.label, () => act.set(r.id, o.value), o.checked)))),
      p.notes.map((n) => h('small', {}, n)), p.hint && h('small', {}, p.hint),
      line(p.editLabel && button(p.editLabel, () => act.edit()), button(p.offLabel, () => act.off()))];
  },
  'keep-menu': (p, act) => [p.checks.map((c) => line(c.tone === 'ok' ? '✓' : c.tone === 'bad' ? '✗' : '○', c.name, h('small', {}, c.what))), p.choices.map((c) => (c === 'sep' ? h('hr') : button(c.label, () => act.press(c.id))))],
  'room-menu': (p, act) => [h('b', {}, p.label), p.entries.map((e) => {
    if (e.kind === 'sep') return h('hr');
    if (e.kind === 'label') return h('small', {}, e.label);
    if (e.kind === 'row') return line(h('b', {}, e.label), e.options.map((o) => button(o.label, () => act.press(o.id), o.checked)));
    if (e.kind === 'amount') return line(e.label, h('input', { type: 'number', value: e.value, 'aria-label': e.label, oninput: (ev) => act.change(ev.target.value, e.input) }), button(e.set, () => act.press(e.id)));
    return button(`${e.checked ? '● ' : ''}${e.label}`, () => act.press(e.id), e.checked);
  }), p.foot && h('small', {}, p.foot)],
  'group-budget': (p) => [line(h('b', {}, p.heading), p.run), p.meters.map((m) => line(m.label, h('progress', { max: 100, value: m.at }), m.amount))],
  'group-plan': (p) => [line(h('b', {}, p.heading), p.revision), p.empty ? h('small', {}, p.empty) : slot('body')],
  'image-work': (p, act) => [p.src ? h('img', { src: p.src, alt: p.prompt, style: 'max-width:100%' }) : p.prompt, line(p.mark, p.items.map((i) => button(i.label || i.data.wk, () => act.press(i.id))))],
  'works-bar': (p, act) => [line(p.picking ? h('b', {}, p.count) : p.shows.map((s) => button(s.label, () => act.press(p.items.find((i) => i.data.v === s.value).id), s.active)),
    p.items.filter((i) => i.data.wk && i.data.wk !== 'show').map((i) => button(i.text, () => act.press(i.id))),
    p.items.filter((i) => i.type === 'search').map((i) => h('input', { type: 'search', value: p.query, placeholder: i.placeholder, oninput: (e) => act.change(e.target.value, i.id) })))],
  'works-grid': (p, act) => [p.note && h('small', {}, p.note), p.days.map((d) => [h('h4', {}, d.label), line(d.cells.map((c) => {
    if (!c.src) act.load(c.path);
    return h('figure', { style: 'margin:0;width:140px' }, h('button', { type: 'button', style: 'border:0;padding:0;background:none', onclick: (e) => act.open(c.path, c.gen, at(e)) }, c.src ? h('img', { src: c.src, alt: c.prompt, style: 'width:140px' }) : '…'),
      h('figcaption', {}, button(c.starred ? p.labels.unstar : p.labels.star, () => act.star(c.path, c.gen), c.starred), c.mark));
  }))])],
  'image-batch': (p, act) => [h('b', {}, p.prompt), line(p.facts.map((f) => h('small', {}, f))), p.error && h('em', {}, p.error),
    line(p.cards.map((c) => h('figure', { style: 'margin:0;width:160px' }, c.src && h('img', { src: c.src, alt: p.prompt, style: 'width:160px', onclick: () => act.press(c.id) }),
      line(c.buttons.map((id) => p.items.find((i) => i.id === id)).filter(Boolean).map((i) => h('button', { type: 'button', title: i.label, 'aria-pressed': String(i.active), onclick: () => act.press(i.id) }, svg(i.icon))))))),
    line(p.items.filter((i) => i.tag === 'BUTTON' && ['reuse', 'copy-prompt', 'again', 'refs-all', 'retry', 'setup'].includes(i.data.ig)).map((i) => button(i.text || i.label, () => act.press(i.id))))],
  'image-menu': (p, act) => {
    const item = (id) => p.items.find((i) => i.id === id);
    const pick = (id) => {
      const i = item(id);
      if (!i) return null;
      if (i.tag === 'BUTTON') return h('button', { type: 'button', disabled: i.disabled, title: i.title, 'aria-pressed': String(i.active), onclick: () => act.press(id) }, i.text || i.label);
      return h(i.tag === 'TEXTAREA' ? 'textarea' : 'input', { type: i.type, value: i.value, min: i.min, max: i.max, placeholder: i.placeholder, onchange: (e) => act.change(e.target.value, id) }, i.tag === 'TEXTAREA' ? i.value : '');
    };
    return [h('b', {}, p.title), p.sections.map((s) => [h('small', {}, `${s.title} ${s.value}`), line(s.items.map(pick)), s.note && h('small', {}, s.note)]),
      p.groups.map((g) => [h('small', {}, g.title), line(g.items.map(pick))]), p.sections.length || p.groups.length ? null : line(p.items.map((i) => pick(i.id))), p.notes.map((n) => h('small', {}, n))];
  },
  'file-header': (p, act) => (['file', 'diff'].includes(p.kind) ? [line(h('b', {}, p.parts.join(' / ')), p.dirty && p.labels.unsaved, p.readonly && p.labels.readonly, p.added ? `+${p.added}` : '', p.removed ? `−${p.removed}` : ''),
    line(p.markdown && ['preview', 'source'].map((v) => button(p.labels[v], () => act.view(v), p.markdown === v)), p.canSave && button(p.labels.save, () => act.save()), p.canOpen && button(p.labels.openFile, () => act.open()), button(p.labels.copyPath, () => act.copyPath()), p.canReload && button(p.labels.reload, () => act.reload()))] : []),
  'diff-view': (p) => p.edits.map((e) => [e.label && h('b', {}, e.label), h('pre', { style: 'margin:0;overflow:auto' }, e.rows.map((r) => h('div', { style: `color:${r.type === 'add' ? 'var(--success)' : r.type === 'del' ? 'var(--danger)' : 'inherit'}` }, `${r.new ?? ''}\t${r.type === 'add' ? '+' : r.type === 'del' ? '−' : ' '} ${r.text}`)))]),
  'job-header': (p, act) => [line(h('code', {}, p.command), p.text, p.url && button(p.labels.open, () => act.url()), p.status === 'running' && button(p.stopping ? p.labels.stopping : p.labels.stop, () => act.stop()), button(p.labels.follow, () => act.follow(), p.follow))],
  'browser-bar': (p, act) => [line(button(p.labels.back, () => act.back()), button(p.labels.forward, () => act.forward()), p.loading ? button(p.labels.stop, () => act.stop()) : button(p.labels.reload, () => act.reload()),
    h('input', { type: 'text', value: p.url, placeholder: p.labels.placeholder, style: 'flex:1', onkeydown: (e) => e.key === 'Enter' && !e.isComposing && act.go(e.target.value) }), button(p.labels.external, () => act.external()))],
  'document-bar': (p, act) => [line(p.kind === 'pdf' ? `${p.page} / ${p.pages} · ${p.zoom}` : `${p.ref} ${p.cell}`, p.items.filter((i) => i.data.pdf).map((i) => button(i.label || i.text || i.data.pdf, () => act.press(i.id))))],
  'mention-menu': (p, act) => [h('small', {}, p.title), p.rows.map((r) => h('button', { type: 'button', 'aria-selected': String(r.selected), style: 'display:flex;gap:6px;text-align:left', onmousedown: (e) => e.preventDefault(), onclick: () => act.press(r.id) }, svg(r.icon), h('b', {}, r.name), r.desc))],
  'message-actions': (p, act) => [line(p.version && h('small', {}, p.version), p.items.filter((i) => i.tag === 'BUTTON').map((i) => h('button', { type: 'button', disabled: i.disabled, title: i.label, onclick: (e) => act.press(i.id, at(e)) }, svg(i.icon))), p.note)],
  'first-run': (p, act) => [h('h3', {}, p.title), h('p', {}, p.sub), line(p.presets.map((x) => h('button', { type: 'button', onclick: () => act.preset(x.id) }, svg(x.logo), x.name))), line(p.selfLabel, p.servers.map((x) => button(x.name, () => act.preset(x.id))), button(p.moreServers, () => act.moreServers())), button(`${p.more} ${p.moreKbd}`, () => act.moreProviders())],
  'context-meter': (p, act) => [button(p.percent == null ? String(p.used) : `${p.percent}%`, (e) => act.press(undefined, at(e)))],
};

// Fields keep their words and the caret while their place is drawn again.
const keepFields = new Set(['keep-popover', 'browser-bar', 'works-bar', 'quick-open']);
OWN['quick-open'] = (p, act) => [h('b', {}, p.labels.title), h('input', { type: 'search', value: p.query, placeholder: p.placeholder, oninput: (e) => act.query(e.target.value), onkeydown: (e) => {
  if (e.isComposing) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); act.move(e.key === 'ArrowDown' ? 1 : -1); }
  if (e.key === 'Enter') { e.preventDefault(); act.choose(); }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); act.close(); }
} }), h('small', {}, p.loading ? '…' : p.empty), p.rows.map((r, i) => button(`${r.active ? '● ' : ''}${r.name} ${r.dir}`, () => act.choose(i), r.active))];

function own(el, props, act) {
  const kids = OWN[props.name](props, act);
  const old = keepFields.has(props.name) && el.querySelector('input');
  const fresh = frame(props.name, ...[].concat(kids).flat(Infinity).filter(Boolean));
  if (!kids.length) return el.replaceChildren();
  const next = old && fresh.querySelector('input');
  if (next) {
    const focus = old.getRootNode().activeElement;
    const had = el.contains(focus);
    next.replaceWith(old);
    if (old.value !== next.value && focus !== old) old.value = next.value;
    el.replaceChildren(fresh);
    if (had) old.focus();
    return;
  }
  el.replaceChildren(fresh);
  if (props.name === 'keep-popover' || props.name === 'quick-open') queueMicrotask(() => el.querySelector('input')?.focus());
}

export default Object.fromEntries(PLACES.map(([name]) => [name, OWN[name] ? { draw: own } : part]));
