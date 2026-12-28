// Application state + a tiny pub/sub bus. Thread views are built from engine
// events (live) or from persisted ThreadRecords (resume).

import { lsGet, lsSet } from './util.js';
import { estTokens } from './reply-stats.js';
import { t } from './i18n.js';

const bus = new Map();

export function on(type, fn) {
  if (!bus.has(type)) bus.set(type, new Set());
  bus.get(type).add(fn);
  return () => bus.get(type).delete(fn);
}

export function emit(type, data) {
  const set = bus.get(type);
  if (!set) return;
  for (const fn of set) {
    try { fn(data); } catch (e) { console.error(`[prism] '${type}' handler failed`, e); }
  }
}

// "Only in the Garden" (until 0.2): the Garden is gone, and that choice meant
// no companions anywhere else.
if (lsGet('petPresence', 'roam') === 'garden') {
  lsSet('petPresence', 'roam');
  lsSet('mascot', false);
}

export const state = {
  config: null,
  appVersion: '0.2.0', // replaced by the bridge's ping
  mock: false,
  threads: [],
  /** Pinned conversation ids (`list_pins`), most recently pinned first. */
  pins: [],
  /** Image-generation sessions (sidebar rows mixed with chats). */
  imageSessions: [],
  /** Open image session id (null = a new one) while view === 'images'. */
  activeImage: null,
  imagesPage: 'session', // or 'works': the page of everything generated
  /** Models that make videos: { provider, id, name, caps, price }. */
  videoModels: [],
  /** Image generations in flight (a video's job is in its session): tmp id → { sessionId, prompt, started, … }. */
  imagePending: new Map(),
  /** Projects from projects.json: { id, name, cwd, instructions } */
  projects: [],
  /** Background processes the app knows of, by id (the open conversation's and not). */
  jobs: new Map(),
  activeId: null,
  /** thread_id -> ThreadView */
  views: new Map(),
  view: 'home', // 'home' | 'chat' | 'images' | 'projects' | 'groups'
  /** Groups from `list_groups` (groups.json). */
  groups: [],
  /** Keep working across groups (`persistent_summary`): counts, runs, stopped. */
  persist: null,
  /** The Settings dialog is open (over the view). */
  settingsOpen: false,
  cwd: '',
  /** The next new conversation gets no folder (its own scratch folder). */
  noFolder: false,
  /** Prism's folders from `app_paths`: { home, threads, scratch }. */
  paths: null,
  /** provider_id -> { models: ModelInfo[], error, loading } */
  models: new Map(),
  /** Settings for the next new thread. */
  draft: { provider: null, model: null, effort: 'medium', mode: 'build', approval_policy: 'always_ask' },
  prefs: {
    /** The theme (its design), light or dark, and each theme's colour style and accent (theme.js). */
    theme: lsGet('theme', 'prism'),
    mode: lsGet('mode', 'dark'),
    looks: lsGet('looks', {}),
    motion: lsGet('motion', 'ultra'),
    mascot: lsGet('mascot', true),
    petPresence: lsGet('petPresence', 'roam'),
    /** Settings › Features: what is switched off, by id (features.js). */
    features: lsGet('features', {}),
    shownIn: lsGet('shownIn', {}), // theme → the features shown although it leaves them out
    ripple: lsGet('ripple', true),
    powerSaver: lsGet('powerSaver', false),
    serif: lsGet('serif', true),
    sidebarCollapsed: lsGet('sidebarCollapsed', false),
    inspectorOpen: lsGet('inspectorOpen', false),
    inspectorTab: lsGet('inspectorTab', 'plan'),
    /** Settings › 外觀: the stats line under replies. */
    replyStats: lsGet('replyStats', true),
  },
};

let blockSeq = 1;

export function newView(id) {
  return {
    id,
    title: '',
    session: null,
    blocks: [],
    running: false,
    turnStartedAt: 0,
    usage: null,
    plan: [],
    checkpoints: [],
    approvals: [],
    loaded: false,
    /** Background processes of this conversation, by id (see state.jobs). */
    jobs: new Map(),
    /** output-token throughput estimate */
    rate: null,
    streamChars: 0,
    /** The reply streaming now: estimated tokens and when its first delta came (live tok/s). */
    liveTokens: 0,
    liveStart: 0,
    /** Index in `blocks` where the current reply began (its stats go on its text). */
    stepFrom: 0,
    /** Group conversation: the latest GroupStatus (members, run, budgets…). */
    group: null,
    /** Every hand-off of the conversation by id (all runs; GroupStatus has the current one). */
    assignments: new Map(),
    /** Open `ask` questions for the person (Event::Question). */
    questions: [],
    /** Keep working: the conversation's run (PersistentRun), or null. */
    persistent: null,
    /** The latest turn's first checkpoint (restoring it undoes the turn's file changes). */
    turnCheckpoint: null,
    /** The user block of a prompt being answered again (regen.js), until its turn ends. */
    regenFor: null,
  };
}

export function getView(id) {
  if (!id) return null;
  let v = state.views.get(id);
  if (!v) {
    v = newView(id);
    state.views.set(id, v);
  }
  return v;
}

export function activeView() {
  return state.activeId ? getView(state.activeId) : null;
}

function block(kind, props) {
  return { id: blockSeq++, rev: 1, kind, ...props };
}

// The engine's answer for a call the user refused ("The user denied this tool
// call…"); a tool's own "permission denied" error is still an error.
const DENIED = /\buser denied\b|使用者拒絕/i;

/** A shell / ssh_exec result that is only a non-zero exit — the command ran
 *  and said no (grep found nothing, a test failed): its exit code, else null.
 *  The model still gets it as an error; the row shows the code instead of
 *  「失敗」 and doesn't fold open. Timeouts, refusals and tool failures stay
 *  failures. */
export function exitOnly(name, output) {
  const out = String(output || '');
  const m = name === 'shell' ? out.match(/\[exit code: (\d+);[^\]\n]*\]\s*$/) : name === 'ssh_exec' ? out.match(/^\[[^\]\n]+\] exit (\d+) · /) : null;
  return m && m[1] !== '0' ? Number(m[1]) : null;
}

function touch(b) {
  b.rev++;
}

function lastOpen(view, kind) {
  const b = view.blocks[view.blocks.length - 1];
  return b && b.kind === kind && !b.done ? b : null;
}

function closeStreaming(view) {
  for (let i = view.blocks.length - 1; i >= 0 && i >= view.blocks.length - 4; i--) {
    const b = view.blocks[i];
    if ((b.kind === 'text' || b.kind === 'reasoning') && !b.done) {
      b.done = true;
      if (b.kind === 'reasoning') b.endedAt = Date.now();
      touch(b);
    }
  }
}

function findTool(view, callId) {
  for (let i = view.blocks.length - 1; i >= 0; i--) {
    const b = view.blocks[i];
    if (b.kind === 'tool' && b.call_id === callId) return b;
  }
  return null;
}

/** Name of the tool that starts a subagent (its block carries the subagent's view in `sub`). */
export const SPAWN_TOOL = 'spawn_agent';

/** Name of the tool the lead of a group hands work over with (its block holds members' views in `members`). */
export const ASSIGN_TOOL = 'assign';

/** A block by id, also inside subagents' and group members' views; `parent` is the block that holds it. */
export function findBlock(view, id) {
  for (const b of view.blocks) {
    if (b.id === id) return { b, parent: null };
    if (b.sub) {
      const inner = b.sub.blocks.find((x) => x.id === id);
      if (inner) return { b: inner, parent: b };
    }
    for (const m of Object.values(b.members || {})) {
      const inner = m.blocks.find((x) => x.id === id);
      if (inner) return { b: inner, parent: b };
    }
  }
  return { b: null, parent: null };
}

/** Keep the hand-offs of a GroupStatus (or a saved GroupThread) on the view. */
function takeAssignments(view, list) {
  for (const a of list || []) {
    view.assignments.set(a.id, a);
    const b = findTool(view, a.call_id);
    if (b) touch(b);
  }
}

/** Apply one engine event to a view. Returns a hint object for renderers. */
export function applyEvent(view, ev) {
  const hint = { blocks: true };
  switch (ev.type) {
    case 'session_configured':
      view.session = {
        provider: ev.provider,
        model: ev.model,
        cwd: ev.cwd,
        effort: ev.effort,
        mode: ev.mode,
        approval_policy: ev.approval_policy,
        context_window: ev.context_window,
        ssh_hosts: ev.ssh_hosts || [],
        extra_prompt: ev.extra_prompt ?? null,
      };
      if (ev.context_window && view.usage) view.usage.context_window ??= ev.context_window;
      // A conversation that moved to another folder (a group's new work
      // folder): the list shows where it works now.
      {
        const th = ev.cwd && (state.threads || []).find((x) => x.id === view.id);
        if (th && th.cwd !== ev.cwd) {
          th.cwd = ev.cwd;
          queueMicrotask(() => emit('threads'));
        }
      }
      hint.session = true;
      hint.blocks = false;
      break;
    case 'turn_started':
      view.running = true;
      view.turnCheckpoint = null;
      view.turnStartedAt = Date.now();
      view.streamChars = 0;
      view.rate = null;
      view.liveTokens = 0;
      view.liveStart = 0;
      view.stepFrom = view.blocks.length;
      hint.running = true;
      hint.blocks = false;
      break;
    case 'text_delta': {
      let b = lastOpen(view, 'text');
      if (!b) {
        closeStreaming(view);
        b = block('text', { text: '', done: false });
        view.blocks.push(b);
      }
      b.text += ev.delta;
      view.streamChars += ev.delta.length;
      view.stepStart ||= Date.now();
      view.liveTokens += estTokens(ev.delta);
      view.liveStart ||= Date.now();
      touch(b);
      break;
    }
    case 'reasoning_delta': {
      let b = lastOpen(view, 'reasoning');
      if (!b) {
        closeStreaming(view);
        b = block('reasoning', { text: '', done: false, open: false, startedAt: Date.now(), endedAt: 0 });
        view.blocks.push(b);
      }
      b.text += ev.delta;
      view.streamChars += ev.delta.length;
      view.stepStart ||= Date.now();
      view.liveTokens += estTokens(ev.delta);
      view.liveStart ||= Date.now();
      touch(b);
      break;
    }
    case 'assistant_message_complete':
      closeStreaming(view);
      break;
    case 'tool_call_begin': {
      closeStreaming(view);
      const existing = findTool(view, ev.call_id);
      if (existing) {
        Object.assign(existing, { name: ev.name, args: ev.arguments, read_only: ev.read_only });
        touch(existing);
      } else {
        view.blocks.push(
          block('tool', {
            call_id: ev.call_id,
            name: ev.name,
            args: ev.arguments,
            read_only: ev.read_only,
            status: 'running',
            output: '',
            open: false,
            startedAt: Date.now(),
          }),
        );
      }
      break;
    }
    case 'tool_call_end': {
      const b = findTool(view, ev.call_id);
      if (b) {
        const denied = ev.is_error && DENIED.test(ev.output || '');
        b.status = denied ? 'denied' : ev.is_error ? 'error' : 'ok';
        b.output = ev.output;
        b.truncated = ev.truncated;
        b.duration_ms = ev.duration_ms;
        if (ev.is_error && !denied && exitOnly(b.name, ev.output) == null) b.open = true;
        touch(b);
      }
      break;
    }
    case 'file_changes': {
      const b = findTool(view, ev.call_id);
      if (b) {
        b.changes = ev.changes || [];
        touch(b);
      }
      break;
    }
    case 'subagent': {
      // A subagent's own event: it builds the subagent's view on its spawn block.
      const b = findTool(view, ev.call_id);
      if (!b || !ev.event) {
        hint.blocks = false;
        break;
      }
      b.sub ||= newView(`${view.id}/${ev.call_id}`);
      applyEvent(b.sub, ev.event);
      if (ev.event.type === 'turn_complete') b.subReason = ev.event.reason;
      touch(b);
      break;
    }
    case 'group_member': {
      // A group member's own event: it builds that member's view on the assign block.
      const b = findTool(view, ev.call_id);
      if (!b || !ev.event) {
        hint.blocks = false;
        break;
      }
      b.members ||= {};
      const m = (b.members[ev.member] ||= newView(`${view.id}/${ev.call_id}/${ev.member}`));
      m.startedAt ||= Date.now();
      applyEvent(m, ev.event);
      touch(b);
      break;
    }
    case 'group_update':
      view.group = ev.status;
      takeAssignments(view, ev.status?.assignments);
      hint.group = true;
      break;
    case 'question':
      if (!view.questions.some((q) => q.request_id === ev.request_id)) view.questions.push(ev);
      hint.group = true;
      break;
    case 'persistent': {
      const old = view.persistent;
      view.persistent = ev.run || null;
      if (view.loaded || view.blocks.length) persistRows(view, old, view.persistent);
      // An approval or question that turned into a pending request (the person went away): its card goes.
      const live = new Set((view.persistent?.pending || []).map((p) => p.live_request).filter(Boolean));
      if (live.size) {
        view.approvals = view.approvals.filter((a) => !live.has(a.request_id));
        view.questions = view.questions.filter((q) => !live.has(q.request_id));
        hint.approval = true;
      }
      hint.persist = true;
      hint.group = true;
      hint.blocks = false;
      break;
    }
    case 'background':
      if (ev.job) view.jobs.set(ev.job.id, ev.job);
      break;
    case 'approval_request': {
      view.approvals.push(ev);
      const b = findTool(view, ev.call_id);
      if (b) {
        b.status = 'awaiting';
        b.approval = ev.approval;
        touch(b);
      }
      hint.approval = true;
      break;
    }
    case 'plan_update':
      view.plan = ev.items || [];
      hint.plan = true;
      hint.blocks = false;
      break;
    case 'token_usage': {
      // Throughput of the last model step: output tokens / time since its first streamed delta.
      const since = view.stepStart || view.turnStartedAt;
      const elapsed = (Date.now() - since) / 1000;
      if (ev.last && since && elapsed > 0.3 && ev.last.output_tokens > 0) view.rate = ev.last.output_tokens / elapsed;
      view.stepStart = 0;
      view.liveTokens = 0;
      view.liveStart = 0;
      // A finished reply: its numbers go on its text (the newest text since it began).
      if (ev.reply) {
        view.lastReply = ev.reply;
        for (let i = view.blocks.length - 1; i >= (view.stepFrom || 0); i--) {
          const b = view.blocks[i];
          if (b.kind === 'text' && b.text?.trim()) {
            b.stats = ev.reply;
            touch(b);
            hint.blocks = true;
            break;
          }
        }
        view.stepFrom = view.blocks.length;
      }
      view.usage = {
        last: ev.last,
        total: ev.total,
        context_tokens: ev.context_tokens,
        context_window: ev.context_window ?? view.session?.context_window ?? null,
        cost_usd: ev.cost_usd,
        breakdown: ev.breakdown ?? undefined,
      };
      hint.usage = true;
      if (!ev.reply) hint.blocks = false;
      break;
    }
    case 'compacted':
      view.blocks.push(block('notice', { level: 'info', key: 'notice.compacted', vars: { before: ev.tokens_before, after: ev.tokens_after } }));
      // What it is made of comes with the usage event that follows.
      if (view.usage) Object.assign(view.usage, { context_tokens: ev.tokens_after, breakdown: undefined });
      hint.usage = true;
      break;
    case 'checkpoint_created':
      // The turn's own first one (not the snapshot a restore takes).
      if (view.running && !view.turnCheckpoint && !/^before restore/.test(ev.checkpoint?.label || '')) view.turnCheckpoint = ev.checkpoint.id;
      view.checkpoints.push(ev.checkpoint);
      view.blocks.push(block('checkpoint', { checkpoint: ev.checkpoint }));
      hint.checkpoints = true;
      break;
    case 'checkpoint_restored':
      view.blocks.push(block('notice', { level: 'success', key: 'notice.restored', vars: {}, detail: ev.checkpoint_id }));
      hint.checkpoints = true;
      break;
    case 'turn_complete': {
      closeStreaming(view);
      view.running = false;
      if (view.questions.length) {
        view.questions = [];
        hint.group = true;
      }
      for (const b of view.blocks) {
        if (b.kind === 'tool' && (b.status === 'running' || b.status === 'awaiting')) {
          b.status = ev.reason === 'interrupted' ? 'denied' : 'error';
          touch(b);
        }
        // A subagent that never said it ended (the app lost it): end its view too.
        if (b.sub?.running) {
          applyEvent(b.sub, { type: 'turn_complete', reason: ev.reason === 'interrupted' ? 'interrupted' : 'error' });
          b.subReason ||= ev.reason === 'interrupted' ? 'interrupted' : 'error';
          touch(b);
        }
        for (const m of Object.values(b.members || {})) {
          if (!m.running) continue;
          applyEvent(m, { type: 'turn_complete', reason: ev.reason === 'interrupted' ? 'interrupted' : 'error' });
          touch(b);
        }
      }
      view.approvals = [];
      if (ev.reason && ev.reason !== 'completed') {
        view.blocks.push(block('notice', { level: ev.reason === 'error' ? 'error' : 'warning', key: `turn.${ev.reason}`, vars: {} }));
      }
      hint.running = true;
      hint.approval = true;
      hint.turnComplete = ev.reason;
      break;
    }
    case 'title_changed':
      view.title = ev.title;
      hint.title = true;
      hint.blocks = false;
      break;
    case 'warning':
      view.blocks.push(block('notice', { level: 'warning', text: ev.message }));
      break;
    case 'notice':
      if (ev.notice?.kind === 'room') view.blocks.push(roomNotice(ev.notice));
      break;
    case 'error':
      // The engine turned down an edit, a rewind or another answer: nothing
      // changed there, so the conversation shown goes back to what it was.
      if (REFUSED[ev.message] && view.undoEdit) {
        const undo = view.undoEdit;
        view.undoEdit = null;
        undo();
        emit('toast', { level: 'error', text: t(REFUSED[ev.message]) });
        break;
      }
      // `more`: raw error (HTTP body …) shown in the notice's 「詳細資訊」 dropdown.
      view.blocks.push(block('notice', { level: 'error', text: ev.message, more: ev.detail || '' }));
      break;
    case 'provider_updated':
      // The thread rebuilt its connection after the provider settings changed.
      view.blocks.push(block('notice', { level: 'info', key: 'pv.notice.updated', vars: {} }));
      break;
    case 'images_refused': {
      // The model takes no images: the answer goes on without them, and the
      // box says so before the next one is sent.
      view.blocks.push(block('notice', { level: 'warning', key: 'notice.imagesRefused', vars: { model: ev.model, n: ev.count } }));
      const m = state.models.get(ev.provider)?.models?.find((x) => x.id === ev.model);
      if (m) m.supports_images = false;
      emit('models', ev.provider);
      break;
    }
    case 'shutdown_complete':
      view.running = false;
      hint.running = true;
      break;
    default:
      hint.blocks = false;
  }
  return hint;
}

/**
 * Keep working, live: the room's rows a reopened conversation gets from its
 * saved notices and wake messages, made from the run's changes as they come.
 */
function persistRows(view, old, run) {
  if (!run) return;
  const now = Date.now();
  if (!old || old.id !== run.id) {
    if (run.status !== 'working' && run.wakes?.length) return; // a run already going (a reconnect)
    // Before the order (the person's message the UI just added).
    const b = block('persist', { code: 'started', at: now });
    let i = view.blocks.length;
    while (i > 0 && view.blocks[i - 1].kind !== 'user') i--;
    view.blocks.splice(Math.max(0, i - 1), 0, b);
    return;
  }
  // Stuck on the same failure: what Prism posted, before the pause it leads to.
  if (run.blocker && run.blocker.at !== old.blocker?.at) view.blocks.push(block('persist', { code: 'blocker', at: now }));
  if (old.status !== run.status) {
    let code = '';
    if (run.status === 'paused') code = `paused:${run.paused?.reason || ''}`;
    else if (run.status === 'done' || run.status === 'stopped' || run.status === 'expired') code = run.status;
    else if (old.status === 'paused') code = 'resumed';
    if (code) view.blocks.push(block('persist', { code, at: now }));
  }
  // A new wake (not the person's own message, which is its own row).
  const n = run.seq?.wake || 0;
  const why = run.waking?.kind;
  if (run.status === 'working' && n > (old.seq?.wake || 0) && why && why !== 'person' && why !== 'start') {
    closeStreaming(view);
    view.blocks.push(block('wake', { wake: `w${n}`, at: now }));
  }
}

export function addUserBlock(view, text, meta) {
  closeStreaming(view);
  // `meta.imageMeta` = [{name, size}] for the images sent with this message;
  // the chips in the bubble come from there (live session) or from the saved
  // `Part::Image` parts (a reopened thread). See attachments.js.
  const b = block('user', { text, at: Date.now() });
  if (meta?.images?.length) b.images = meta.images;
  if (meta?.imageMeta?.length) b.imageMeta = meta.imageMeta;
  view.blocks.push(b);
}

/** The engine's words for a message it can't find (agent/mod.rs `checked_prompt`). */
const REFUSED = {
  'that message is no longer in the conversation history (it may have been compacted)': 'msg.folded',
  'the message to edit does not match the conversation history': 'msg.mismatch',
};

/**
 * Before asking the engine to change a past message: how to put the
 * conversation shown back if it refuses (it answers with an error event, not
 * from the call). `more` undoes what isn't in the list of blocks. Returns
 * whether it was refused, to ask once the call is back; with `wait` (ms) it
 * gives the answer that long to come.
 */
export function guardEdit(view, more) {
  const kept = view.blocks.slice();
  let refused = false;
  let told;
  const answer = new Promise((r) => (told = r));
  view.undoEdit = () => {
    refused = true;
    told();
    view.blocks.splice(0, view.blocks.length, ...kept);
    more?.();
    emit('blocks', view.id);
  };
  return async (wait = 0) => {
    if (wait && !refused) await Promise.race([answer, new Promise((r) => setTimeout(r, wait))]);
    return refused;
  };
}

/** Rebuild a view from a persisted ThreadRecord. `opts.errorText(info, provider)`
 *  → `{text, more}` words a saved provider error like the live notice (app.js). */
export function loadRecord(view, rec, opts = {}) {
  view.title = rec.title;
  view.session = {
    provider: rec.provider,
    model: rec.model,
    cwd: rec.cwd,
    effort: rec.effort,
    mode: rec.mode,
    approval_policy: rec.approval_policy,
    context_window: view.session?.context_window ?? null,
    ssh_hosts: rec.ssh_hosts || [],
    extra_prompt: rec.extra_prompt ?? null,
  };
  view.plan = rec.plan || [];
  view.checkpoints = rec.checkpoints || [];
  view.turnCheckpoint = rec.turn_checkpoint || null;
  if (rec.group) {
    view.group = groupStatusOf(rec.group);
    view.assignments = new Map((rec.group.assignments || []).map((a) => [a.id, a]));
    view.persistent = rec.group.persistent || null;
  } else {
    // Keep working in a chat: its run is in the record itself.
    view.persistent = rec.persistent || null;
  }
  view.usage = {
    last: null,
    total: rec.total_usage,
    context_tokens: rec.context_tokens,
    context_window: view.session.context_window,
    cost_usd: null,
    breakdown: rec.context_breakdown ?? undefined,
  };
  const blocks = [];
  const tools = new Map();
  const changes = rec.file_changes || {};
  // A group's room keeps what a compaction summarized (group.earlier) before
  // the history, and when the person said each message (group.said_at).
  const earlier = rec.group?.earlier || [];
  const said = rec.group?.said_at || [];
  let prompts = 0;
  // Saved notices (ThreadRecord.notices), each after the first `at` messages.
  const notices = [...(rec.notices || [])].sort((a, b) => a.at - b.at);
  let ni = 0;
  const noticesUpTo = (at) => {
    for (; ni < notices.length && notices[ni].at <= at; ni++) blocks.push(...savedNotice(notices[ni], rec, opts));
  };
  for (const [i, msg] of [...earlier, ...(rec.messages || [])].entries()) {
    const mi = i - earlier.length;
    if (mi >= 0) noticesUpTo(mi);
    const wake = msg.role === 'user' && (msg.parts || []).find((x) => x.type === 'text' && isWakeText(x.text));
    const isPrompt = !wake && msg.role === 'user' && (msg.parts || []).some((x) => x.type === 'text') && !(msg.parts || []).some((x) => x.type === 'text' && x.text.startsWith('[Conversation summary]'));
    const at = isPrompt ? Date.parse(said[prompts++] || '') || undefined : undefined;
    if (msg.role === 'system') continue;
    // A user message keeps its images with its text bubble; a user message that
    // is only images gets a bubble of its own (attachments.js renders chips).
    const images = msg.role === 'user' ? (msg.parts || []).filter((x) => x.type === 'image') : [];
    const meta = images.map((im) => ({ name: '', size: Math.round((im.data.length * 3) / 4) }));
    const imageBlock = images.length ? block('user', { text: '', images, imageMeta: meta }) : null;
    let userBubbles = 0;
    const firstBlock = blocks.length;
    if (wake) {
      // Keep working: Prism's wake message, not the person's words.
      blocks.push(block('wake', { wake: wakeIdOf(wake.text), text: wake.text }));
      continue;
    }
    for (const p of msg.parts || []) {
      if (msg.role === 'user' && p.type === 'text' && p.text.startsWith('[Conversation summary]')) {
        blocks.push(block('notice', { level: 'info', key: 'msg.summary' }));
      } else if (msg.role === 'user' && p.type === 'text') {
        userBubbles++;
        const withImgs = imageBlock && userBubbles === 1;
        // `mi`: the message's index in the record (search results, kept answers).
        blocks.push(block('user', { text: p.text, images: withImgs ? images : undefined, imageMeta: withImgs ? meta : undefined, at: userBubbles === 1 ? at : undefined, mi: mi >= 0 && userBubbles === 1 ? mi : undefined }));
      } else if (p.type === 'reasoning' && p.text) {
        blocks.push(block('reasoning', { text: p.text, done: true, open: false, startedAt: 0, endedAt: 0 }));
      } else if (p.type === 'text' && msg.role === 'assistant' && p.text && p.text !== 'Understood. I will continue from this summary.') {
        blocks.push(block('text', { text: p.text, done: true, mi: mi >= 0 ? mi : undefined }));
      } else if (p.type === 'tool_call') {
        const b = block('tool', { call_id: p.id, name: p.name, args: p.arguments, read_only: false, status: 'ok', output: '', open: false, changes: changes[p.id] });
        const sr = p.name === SPAWN_TOOL ? rec.subagents?.[p.id] : null;
        if (sr) {
          b.sub = subagentView(`${view.id}/${p.id}`, sr, opts);
          b.subReason = sr.reason || null;
        }
        if (p.name === ASSIGN_TOOL && rec.subagents) {
          // Members' steps are saved per hand-off as "<call id>/<member id>".
          for (const [key, rec2] of Object.entries(rec.subagents)) {
            if (!key.startsWith(`${p.id}/`)) continue;
            b.members ||= {};
            b.members[key.slice(p.id.length + 1)] = subagentView(`${view.id}/${key}`, rec2, opts);
          }
        }
        tools.set(p.id, b);
        blocks.push(b);
      } else if (p.type === 'tool_result') {
        const b = tools.get(p.call_id);
        if (b) {
          b.output = p.content;
          const denied = p.is_error && DENIED.test(p.content || '');
          b.status = denied ? 'denied' : p.is_error ? 'error' : 'ok';
        }
      } else if (p.type === 'text' && msg.role === 'user') {
        userBubbles++;
        blocks.push(block('user', { text: p.text }));
      }
    }
    if (imageBlock && !userBubbles) blocks.push(imageBlock);
    // A reply's numbers (Message.stats) go on its last text.
    if (msg.role === 'assistant' && msg.stats) {
      for (let j = blocks.length - 1; j >= firstBlock; j--) {
        if (blocks[j].kind === 'text') {
          blocks[j].stats = msg.stats;
          break;
        }
      }
    }
  }
  noticesUpTo(Infinity);
  view.blocks = blocks;
  view.loaded = true;
}

/** Blocks for a saved notice: an error shows as it did live — the error
 *  (details in its dropdown), then 「這一輪因錯誤結束」. Unknown kinds: nothing. */
function savedNotice(n, rec, opts) {
  if (n.kind === 'persistent') return [block('persist', { code: n.message, at: Date.parse(n.created_at || '') || 0 })];
  if (n.kind === 'room') return [roomNotice(n)];
  if (n.kind !== 'error') return [];
  const words = n.error?.code && opts.errorText ? opts.errorText(n.error, rec.provider) : { text: n.message, more: n.error?.detail || '' };
  return [
    block('notice', { level: 'error', text: words.text || n.message, more: words.more || '' }),
    block('notice', { level: 'error', key: 'turn.error', vars: {} }),
  ];
}

/** A group's round ended with asks nobody got to: `hops:Coder, Writer` or `turns:…`. */
function roomNotice(n) {
  const [, why, names] = /^(\w+):([\s\S]*)$/.exec(n.message || '') || [];
  return block('notice', { level: 'warning', key: why === 'turns' ? 'grp.room.leftTurns' : 'grp.room.leftHops', vars: { names: names || '' } });
}

/** Keep working: the engine's wake message (`[Wake w3] …`). */
export const isWakeText = (s) => typeof s === 'string' && s.startsWith('[Wake ');
/** `w3` from a wake message. */
export const wakeIdOf = (s) => (/^\[Wake (w\d+)\]/.exec(s || '') || [])[1] || '';

/** Hand each background process to the `shell` row that started it (and back). */
export function attachJobs(view) {
  if (!view.jobs.size) return;
  const rows = view.blocks.filter((b) => b.kind === 'tool');
  const before = new Map(rows.map((b) => [b, b.job && `${b.job.id}|${b.job.status}|${b.job.stopping ? 1 : 0}|${b.job.url}`]));
  for (const tool of rows) tool.job = null;
  for (const job of view.jobs.values()) {
    const row = job.call_id ? findTool(view, job.call_id) : null;
    if (row) row.job = job;
  }
  // A row whose process changed is redrawn (the badge says its state).
  for (const b of rows) {
    const now = b.job && `${b.job.id}|${b.job.status}|${b.job.stopping ? 1 : 0}|${b.job.url}`;
    if (before.get(b) !== now) touch(b);
  }
}

/** A subagent's view from its saved record (ThreadRecord.subagents). */
function subagentView(id, sr, opts) {
  const v = newView(id);
  loadRecord(v, {
    title: sr.description,
    provider: sr.provider,
    model: sr.model,
    cwd: '',
    mode: sr.mode,
    messages: sr.messages || [],
    file_changes: sr.file_changes || {},
    notices: sr.notices || [],
    total_usage: sr.total_usage,
    context_tokens: 0,
  }, opts);
  return v;
}

/** A GroupStatus from a saved GroupThread (members' states from the last run's hand-offs). */
export function groupStatusOf(g) {
  const run = g.run || { index: 0 };
  const current = (g.assignments || []).filter((a) => a.run === run.index);
  const members = (g.group?.members || []).map((m) => {
    const mine = current.filter((a) => a.member === m.id);
    const last = mine[mine.length - 1];
    const state = !last ? 'idle' : last.status === 'completed' ? 'done' : last.status === 'failed' ? 'failed' : 'idle';
    return { id: m.id, state, assignment: last?.id || null };
  });
  return { group: g.group, members, run, assignments: current, plan_revision: g.plan_revision || 0 };
}
