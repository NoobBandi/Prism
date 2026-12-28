// What a theme's composer (the `composer` part) is given: plain data about the
// box, its menus and the context meter. composer.js owns the actions.

import { state, activeView } from './state.js';
import { current } from './session.js';
import { transport } from './transport.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { modelLabel, modelChoices, effortChoices, hostedPicker } from './picker.js';
import { MONEY, HOURS, dollars, hoursLabel, limitsChipText } from './keep-chip.js';
import { usageSnapshot } from './vial.js';
import { fmtBytes, metaLine, errorText, MAX_FILES } from './attachments.js';
import { hostState, loadHosts, attachedIds, toneOf, stateText } from './hosts.js';

const POLICIES = ['always_ask', 'dangerous_only', 'full_auto'];
const POLICY_ICONS = { always_ask: 'shield-check', dangerous_only: 'shield-alert', full_auto: 'bolt' };

// MCP servers, for the box's list of outside services.
let servers = [];
export async function loadConnectors() {
  loadHosts();
  try {
    servers = (await transport.call('mcp_list', {}))?.servers || [];
  } catch {
    servers = [];
  }
}

export const setServer = (name, enabled) => {
  servers = servers.map((s) => (s.name === name ? { ...s, config: { ...(s.config || {}), enabled } } : s));
};

function connectors(withHosts = true) {
  const mcp = servers.map((s) => {
    const on = s.config?.enabled !== false;
    const st = on ? s.status?.state || 'starting' : 'disabled';
    const n = (s.status?.tools || []).filter((x) => x.enabled !== false).length;
    const description = st === 'ready' ? t(n === 1 ? 'mcp.tools1' : 'mcp.tools', { n }) : t(st === 'failed' && s.status?.sign_in === 'ready' ? 'mcp.state.signin' : `mcp.state.${st}`);
    return { id: `mcp:${s.name}`, label: s.name, icon: icon('plug', 16).s, description, status: st === 'failed' ? 'failed' : st === 'starting' ? 'connecting' : 'connected', enabled: on };
  });
  const attached = attachedIds();
  const hosts = ((withHosts && hostState.list) || []).map((h) => {
    const tone = toneOf(h.id);
    const access = t(`hosts.access.${h.production && h.access !== 'read_only' ? 'production' : h.access}`);
    const description = [h.production ? t('hosts.prodBadge') : '', access, attached.includes(h.id) || tone === 'bad' ? stateText(h.id) : ''].filter(Boolean).join(' · ');
    return { id: `ssh:${h.id}`, label: h.label, icon: icon('server', 16).s, description, status: 'connected', enabled: attached.includes(h.id) };
  });
  return mcp.concat(hosts);
}

function attachments(files, pasted, imagesUnseen) {
  return files
    .map((f) => {
      const image = f.cat === 'image';
      const ready = f.status === 'ready';
      const warn = image && ready && imagesUnseen;
      const meta = f.status === 'loading' ? t(f.cat === 'pdf' || f.cat === 'docx' ? 'att.extracting' : 'att.reading')
        : f.status === 'error' ? errorText(f.error)
        : warn ? t('att.noVisionTip')
        : image ? fmtBytes(f.size) : metaLine(f) + (f.truncated ? ` · ${t('att.truncated')}` : '');
      return { id: f.id, name: f.name, meta, status: ready ? 'idle' : f.status, image, src: image && ready && f.data ? `data:${f.mime};base64,${f.data}` : '' };
    })
    .concat(pasted.map((a) => {
      const c = a.text.length >= 1000 ? `${(a.text.length / 1000).toFixed(1)}k` : a.text.length;
      return { id: a.id, name: t('ed.pasted'), meta: `${t('ed.pastedMeta', { l: a.text.split('\n').length, c })} · ${a.text.trim().split('\n')[0].slice(0, 60)}`, status: 'idle', pasted: true };
    }));
}

/** The context meter and the usage window behind it. */
function usage(view) {
  const s = usageSnapshot(view);
  const total = s.total || {};
  const cached = total.cached_input_tokens || 0;
  const written = total.cache_write_tokens || 0;
  // What the window is made of, from the engine when it says; else the last request.
  const breakdown = view?.usage?.breakdown;
  const segments = breakdown
    ? breakdown.map((p) => {
        const key = `usage.seg.${p.id}`;
        return { id: p.id, label: t(key) === key ? p.id : t(key), tokens: p.tokens, kind: p.id === 'reserved' ? 'reserved' : 'used', items: p.items };
      })
    : [['cached', s.parts.cached], ['input', s.parts.inp], ['output', s.parts.out]].filter(([, v]) => v > 0).map(([id, tokens]) => ({ id, label: t(`usage.${id}`), tokens }));
  const cur = current();
  const totals = s.total
    ? { input: Math.max(0, (total.input_tokens || 0) - cached - written), cacheRead: cached, ...(written ? { cacheWrite: written } : {}), output: total.output_tokens || 0, ...(total.reasoning_tokens ? { reasoning: total.reasoning_tokens } : {}), cost: s.cost ?? null }
    : null;
  return {
    used: s.used,
    limit: s.win || 0,
    segments,
    totals,
    models: s.total && cur.model
      ? [{ id: cur.model, name: modelLabel(cur.provider, cur.model), detail: s.rate ? `${s.rate.toFixed(1)} tok/s` : '', usd: s.cost ?? null }]
      : [],
    full: s.pct >= 80,
  };
}

function labels(running, pauses, withHosts = true) {
  return {
    prompt: t('cmp.prompt'),
    sources: t('grp.mention'),
    commands: t('ed.commands'),
    model: t('composer.model'),
    noSources: t('cmp.noMention'),
    noCommands: t('cmp.noCommand'),
    noModels: t('picker.empty'),
    noMatchingSources: t('cmp.noMention'),
    noMatchingCommands: t('cmp.noCommand'),
    searchModels: t('pk.search'),
    noMatchingModels: t('cmp.noModel'),
    send: running ? t('composer.interject') : t('composer.send'),
    stop: pauses ? t('kw.act.pause') : t('composer.stop'),
    drop: t('att.drop'),
    attach: t('plus.attach'),
    more: t('plus.label'),
    tools: t('plus.label'),
    connectors: t('cmp.connectors'),
    connect: t('hosts.connect'),
    reconnect: t('hosts.reconnect'),
    connecting: t('mcp.state.starting'),
    manageConnectors: t('plus.manageMcp'),
    attachments: t('cmp.attachments'),
    remove: t('att.remove'),
    open: t('att.preview'),
    inline: t('ed.inline'),
    stopHint: pauses ? t('kw.foot.pauseHint') : t('composer.stopHint'),
    interjectHint: t('cmp.interjectHint'),
    compact: t('usage.compact'),
    modelMore: t('cmp.more'),
    toolLists: t(withHosts ? 'cmp.toolLists' : 'cmp.toolListsRoom'),
    usage: {
      context: t('usage.context'),
      freeSpace: t('cmp.free'),
      details: t('cmp.details'),
      title: t('inspector.usage'),
      close: t('common.close'),
      tokens: t('cmp.tokens'),
      models: t('cmp.models'),
      limits: t('cmp.limits'),
      input: t('usage.input'),
      output: t('usage.output'),
      answer: t('cmp.answer'),
      reasoning: t('usage.reasoning'),
      cacheRead: t('usage.cached'),
      cacheWrite: t('cmp.cacheWrite'),
      total: t('usage.total'),
      cost: t('usage.cost'),
    },
    // Sentences with a value in them: {a} and {b} are filled where drawn.
    usageText: { of: t('cmp.of'), left: t('cmp.left'), contextUsed: t('cmp.used'), fromCache: t('cmp.fromCache'), connectorsOn: t('plus.on', { n: '{a}' }) },
  };
}

/** Keep working's chip and its pop-over. A chat chooses its limits (`lim`);
 *  a group's room says its own (`hint`, with `edit` to where they are set). */
export function keepData({ done, lim = null, def, free, hint = '', edit = false, asked = 0 }) {
  const none = !!lim && !free && lim.no_spend_limit;
  const own = lim && !MONEY.includes(lim.max_cost_usd);
  return {
    name: t('kw.toggle'),
    tip: t('kw.chip.tip'),
    off: t('kw.off'),
    asked,
    done: done || '',
    doneLabel: t('kw.pop.label'),
    donePlaceholder: t('kw.pop.ph'),
    limitText: lim ? limitsChipText(lim, def, free) : '',
    money: lim && !free
      ? {
          label: t('kw.p.cost'),
          ownLabel: t('kw.lim.customAria'),
          value: none ? 'none' : String(lim.max_cost_usd),
          options: [
            ...MONEY.map((v) => ({ value: String(v), label: dollars(v) })),
            ...(own && !none ? [{ value: String(lim.max_cost_usd), label: dollars(lim.max_cost_usd) }] : []),
            { value: 'none', label: t('kw.lim.none') },
            { value: 'own', label: t('kw.lim.custom') },
          ],
        }
      : null,
    time: lim ? { label: t('kw.lim.time'), value: String(lim.deadline_hours), options: HOURS.map((h) => ({ value: String(h), label: hoursLabel(h) })) } : null,
    notes: [hint, lim && free ? t('kw.lim.free') : '', none ? t('kw.lim.noneNote') : ''].filter(Boolean),
    edit: edit ? t('kw.lim.groupEdit') : '',
  };
}

/**
 * The part's data. `box`: { value, placeholder, running, pauses, hasText,
 * loading, files, pasted, imagesUnseen, commands, mentions, keepOffered, mode,
 * keep, note, line }.
 */
export function composerProps(box) {
  const view = activeView();
  const running = box.running;
  const models = modelChoices();
  const more = [
    { id: '__all', label: t('cmp.allModels') },
    { id: '__prompt', label: `${t('pk.prompt')} · ${models.prompt}` },
    ...(models.plan ? [{ id: '__plan', label: `${models.plan.text} · ${models.plan.link}` }] : []),
  ];
  const sources = box.mentions.map((m) => ({ id: m.id, label: m.note ? m.name : m.id, description: m.desc, note: !!m.note, icon: icon(m.note ? 'book' : 'agents', 14).s }));
  const usageData = usage(view);
  const policy = current().approval_policy || 'always_ask';
  const tools = [{ id: 'plan', label: t('mode.plan'), icon: 'plan', active: box.mode === 'plan', description: '⇧Tab' }];
  if (box.keepOffered) tools.push({ id: 'keep', label: t('kw.toggle'), icon: 'keep', active: false });
  return {
    value: box.value,
    placeholder: box.placeholder,
    running,
    // Words typed while a reply runs are sent into it (Enter): the key is then
    // the send key again, and Stop moves beside it.
    loading: running && !box.hasText,
    dragging: !!box.dragging,
    interject: running && box.hasText,
    pauses: box.pauses,
    allowSendEmpty: box.files.some((f) => f.status === 'ready') || box.pasted.length > 0,
    sendDisabled: box.loading,
    maxFiles: MAX_FILES,
    attachments: attachments(box.files, box.pasted, box.imagesUnseen),
    quote: box.quote || '',
    commands: box.commands,
    sources: sources.length ? sources : null,
    tools,
    connectors: connectors(),
    modes: {
      value: policy,
      label: t('composer.policy'),
      options: POLICIES.map((p) => ({ value: p, label: t(`policy.${p}`), description: t(`policy.${p}Desc`), icon: icon(POLICY_ICONS[p], 14).s, caution: p === 'full_auto' })),
    },
    models: state.config?.providers && Object.keys(state.config.providers).length ? models.items : [],
    // What stands under the model list (all models, the extra prompt, the plan).
    modelMore: state.config?.providers && Object.keys(state.config.providers).length ? more.map(({ id, label }) => ({ id, label })) : [],
    model: models.selected,
    effort: effortChoices(),
    meter: view ? usageData : null,
    modeSwitch: box.modeSwitch,
    canCompact: !!view && !running,
    keep: box.keep,
    note: box.note,
    line: box.line,
    picker: hostedPicker(),
    showUsage: box.usageAsked,
    labels: labels(running, box.pauses),
  };
}

/**
 * The same part for a group's room: no model, permission or context of its own.
 * `box`: { value, placeholder, running, pauses, files, hint, mentions,
 * commands, keepOffered, keep }.
 */
export function roomProps(box) {
  const hasText = !!box.value.trim() || box.files.some((f) => f.status === 'ready');
  return {
    value: box.value,
    placeholder: box.placeholder,
    running: box.running,
    loading: box.running && !hasText,
    dragging: !!box.dragging,
    interject: box.running && hasText,
    pauses: box.pauses,
    allowSendEmpty: box.files.some((f) => f.status === 'ready'),
    sendDisabled: box.files.some((f) => f.status === 'loading'),
    attachments: attachments(box.files, [], false),
    commands: box.commands,
    sources: box.mentions.length ? box.mentions.map((m) => ({ id: m.id, label: m.note ? m.name : m.id, description: m.desc, note: !!m.note, icon: icon(m.note ? 'book' : 'agents', 14).s })) : null,
    tools: box.keepOffered ? [{ id: 'keep', label: t('kw.toggle'), icon: 'keep', active: false }] : [],
    connectors: connectors(false),
    hint: box.hint,
    keep: box.keep,
    labels: labels(box.running, box.pauses, false),
  };
}
