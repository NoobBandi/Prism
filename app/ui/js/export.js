// Export as Markdown: one answer, a whole conversation, or a group's room.
//
// A conversation file reads like the conversation: a title, its date and
// model (a group: its members), then each message under "## 你" / "## Prism"
// (in a group, the speaker's name). Answers keep their Markdown as written,
// so code blocks and tables stay intact; only their headings go one level
// down, under the speaker's. Tool calls are one quiet line each
// ("> - 執行 `cargo test`"); thinking is left out. Pictures are a placeholder
// line (yours) or a link to the file (a group's image member), never base64.
//
// Export as JSON: the conversation's thread record as the bridge returns it
// (`get_thread`), pretty-printed. Keys are never part of a thread record; as a
// second line of defence any field named like a secret (api_key, password,
// access_token …) is left out.

import { state, getView, on, emit, exitOnly } from './state.js';
import { transport } from './transport.js';
import { t } from './i18n.js';
import { parseMessage } from './attachments.js';
import { toolVerb, argsSummary } from './tools.js';
import { roomRows } from './group-room.js';
import { modelLabel } from './picker.js';
import { providerLabel } from './providers/core.js';
import { saveNote } from './docs/chat.js';
import { saveText, fileName, convTitle, isoMinute } from './save.js';

let loadThread = null;

/** `loadThread(id)` fetches a conversation's record (app.js). */
export function initExport(fns) {
  loadThread = fns.loadThread;
  on('export-conversation', (ev) => exportConversation(ev.id));
  on('note-conversation', async ({ id }) => {
    const md = chatMarkdown(await loaded(id), state.threads.find((x) => x.id === id));
    // The note has its title already.
    if (md) saveNote(convTitle(id), md.replace(/^# .*\n+/, ''));
    else emit('toast', { level: 'info', text: t('exp.empty') });
  });
  on('export-conversation-json', (ev) => exportConversationJson(ev.id));
  on('export-group', (ev) => exportGroup(ev.id));
}

const MD = { mime: 'text/markdown', ext: 'md', label: 'Markdown' };

/** Save one answer's Markdown (`text`) as a file named after its conversation. */
export function exportMessage(text, id = state.activeId) {
  const body = String(text || '').trim();
  if (!body) return null;
  return saveText(fileName(convTitle(id), 'md'), `${body}\n`, MD);
}

async function loaded(id) {
  const v = getView(id);
  if (!v.loaded && loadThread) await loadThread(id);
  return v;
}

/** Export the conversation `id`: a group's thread exports the whole room. */
export async function exportConversation(id) {
  if (!id) return null;
  const th = (state.threads || []).find((x) => x.id === id);
  const g = th?.group_id ? (state.groups || []).find((x) => x.id === th.group_id) : null;
  if (g) return exportGroup(g.id);
  const view = await loaded(id);
  const md = chatMarkdown(view, th);
  if (!md) {
    emit('toast', { level: 'info', text: t('exp.empty') });
    return null;
  }
  return saveText(fileName(convTitle(id), 'md'), md, MD);
}

const JSON_FILE = { mime: 'application/json', ext: 'json', label: 'JSON' };

/** Field names that would hold a secret (never in a thread record; dropped if one ever is). */
const SECRET = /^(api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|access[_-]?token|refresh[_-]?token|id[_-]?token|authorization|bearer|cookie)$/i;

/** `v` without fields named like secrets, at any depth. */
export function withoutSecrets(v) {
  if (Array.isArray(v)) return v.map(withoutSecrets);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) if (!SECRET.test(k)) out[k] = withoutSecrets(x);
  return out;
}

/** Export the conversation `id` as its thread record (JSON, pretty-printed). */
export async function exportConversationJson(id) {
  if (!id) return null;
  let rec = null;
  try {
    rec = await transport.call('get_thread', { thread_id: id });
  } catch {
    rec = null;
  }
  // A brand-new conversation is saved after its first message.
  if (!rec?.messages?.length) {
    emit('toast', { level: 'info', text: t('exp.empty') });
    return null;
  }
  return saveText(fileName(convTitle(id), 'json'), `${JSON.stringify(withoutSecrets(rec), null, 2)}\n`, JSON_FILE);
}

/** Export a group's room: all of its threads, oldest first. */
export async function exportGroup(gid) {
  const g = (state.groups || []).find((x) => x.id === gid);
  if (!g) return null;
  const threads = (state.threads || [])
    .filter((th) => (th.group_id ? th.group_id === g.id : th.group === g.name))
    .sort((a, b) => Date.parse(a.created_at || a.updated_at) - Date.parse(b.created_at || b.updated_at));
  const segs = [];
  for (const th of threads) segs.push({ th, view: await loaded(th.id) });
  const md = groupMarkdown(g, segs);
  if (!md) {
    emit('toast', { level: 'info', text: t('exp.empty') });
    return null;
  }
  return saveText(fileName(g.name, 'md'), md, MD);
}

// ── Pieces ──────────────────────────────────────────────────────────────────

/** `s` as inline code (longer fences when it holds backticks). */
function code(s) {
  const run = Math.max(0, ...(s.match(/`+/g) || []).map((x) => x.length));
  const f = '`'.repeat(run + 1);
  return run ? `${f} ${s} ${f}` : `${f}${s}${f}`;
}

const oneLine = (s, n = 120) => {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n)}…` : x;
};

// Tools whose summary is a path, a command or a pattern: shown as code.
const CODEY = /^(read_file|write_file|edit_file|apply_patch|list_dir|grep|glob|shell|shell_output|shell_stop|ssh_exec|ssh_read_file|ssh_write_file|ssh_apply_patch|repo_map)$/;
// Keep working's own steps: a post or a finish is a message, not a step.
const NOT_STEPS = new Set(['post', 'finish', 'rest']);

/** One tool call in words: "執行 `cargo test`", "讀取 `src/lib.rs`（失敗）"; '' to leave out. */
export function toolLine(b) {
  if (NOT_STEPS.has(b.name)) return '';
  const a = b.args && typeof b.args === 'object' ? b.args : {};
  let what = b.name === 'spawn_agent' ? oneLine(a.description || a.prompt || '', 100) : oneLine(argsSummary(b.name, a).replace(/^\$ /, ''));
  if (what && CODEY.test(b.name)) what = code(what);
  const exit = b.status === 'error' ? exitOnly(b.name, b.output) : null;
  const end = exit != null ? t('exp.toolExit', { n: exit }) : b.status === 'error' ? t('exp.toolFailed') : b.status === 'denied' ? t('exp.toolDenied') : '';
  return `${toolVerb(b.name)}${what ? ` ${what}` : ''}${end}`;
}

/** A message inside the file: its own headings one level down (under the
 *  speaker's "##"), code fences untouched. */
export function nested(md) {
  let fence = '';
  return String(md || '')
    .split('\n')
    .map((line) => {
      const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (f) {
        if (!fence) fence = f[1];
        else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = '';
        return line;
      }
      return !fence && /^#{1,5}\s/.test(line) ? `#${line}` : line;
    })
    .join('\n');
}

/** A run of tool lines as one quiet quote (a long run says how many more). */
function stepsMd(lines) {
  const MAX = 12;
  const shown = lines.length > MAX ? [...lines.slice(0, MAX - 1), t('exp.moreSteps', { n: lines.length - (MAX - 1) })] : lines;
  return shown.map((l) => `> - ${l}`).join('\n');
}

/** Your message: its words, then a line per attached file and picture. */
function userMd(b) {
  const parsed = parseMessage(b.text || '');
  const marks = parsed.files.filter((f) => f.type === 'image');
  const out = [];
  if (parsed.prompt.trim()) out.push(parsed.prompt.trim());
  const extra = [];
  (b.images || []).forEach((_, i) => {
    extra.push(t('exp.image', { name: b.imageMeta?.[i]?.name || marks[i]?.name || t('exp.imageN', { n: i + 1 }) }));
  });
  for (const f of parsed.files) if (f.type !== 'image') extra.push(t('exp.file', { name: f.name }));
  // Pictures named in the text but not carried (a reopened message without its data).
  if (!(b.images || []).length) for (const m of marks) extra.push(t('exp.image', { name: m.name }));
  if (extra.length) out.push(extra.map((x) => `*${x}*`).join('  \n'));
  return out.join('\n\n');
}

/** The file's head as blocks: the title, then "- 日期：…" lines. */
function headMd(title, meta) {
  const lines = meta.filter(([, v]) => v).map(([k, v]) => `- ${k}：${v}`);
  return lines.length ? [`# ${title}`, lines.join('\n')] : [`# ${title}`];
}

const modelOf = (provider, model) => {
  if (!model) return '';
  const name = modelLabel(provider, model) || model;
  return provider ? `${name}（${providerLabel(provider)}）` : name;
};

// The file is a list of blocks (a heading, a message, a run of steps) with a
// blank line between them; nothing inside a message is touched (code keeps
// its blank lines).
const finish = (out) => `${out.join('\n\n')}\n`;

// ── A chat ──────────────────────────────────────────────────────────────────

/** A conversation as Markdown ('' when it has no messages). */
export function chatMarkdown(view, th = null) {
  const s = view.session || {};
  const title = view.title || th?.title || t('sidebar.untitled');
  const out = headMd(title, [
    [t('exp.date'), isoMinute(th?.created_at || view.blocks.find((b) => b.at)?.at || th?.updated_at)],
    [t('exp.model'), modelOf(s.provider || th?.provider, s.model || th?.model)],
  ]);
  const ai = view.group?.group ? view.group.group.members.find((m) => m.id === view.group.group.lead)?.name || 'Prism' : 'Prism';
  let who = null;
  let steps = [];
  let said = 0;
  const flush = () => {
    if (steps.length) out.push(stepsMd(steps));
    steps = [];
  };
  const speak = (name) => {
    if (who === name) return;
    flush();
    out.push(`## ${name}`);
    who = name;
  };
  const say = (text) => {
    flush();
    out.push(nested(text.trim()));
    said++;
  };
  for (const b of view.blocks) {
    if (b.kind === 'user') {
      const md = userMd(b);
      if (!md) continue;
      speak(t('exp.you'));
      say(md);
    } else if (b.kind === 'wake') {
      // Keep working: Prism woke itself; what it does next is its own.
      flush();
      who = null;
    } else if (b.kind === 'text') {
      if (!b.text?.trim()) continue;
      speak(ai);
      say(b.text);
    } else if (b.kind === 'tool') {
      if ((b.name === 'post' || b.name === 'finish') && (b.args?.text || b.args?.summary) && b.status !== 'error') {
        speak(ai);
        say(String(b.args.text || b.args.summary));
        continue;
      }
      const line = toolLine(b);
      if (!line) continue;
      speak(ai);
      steps.push(line);
    } else if (b.kind === 'notice' && b.level === 'error' && !b.key) {
      speak(ai);
      flush();
      out.push(`> ${t('exp.error')}：${oneLine(b.text, 300)}`);
    }
  }
  flush();
  return said ? finish(out) : '';
}

// ── A group's room ──────────────────────────────────────────────────────────

/** The room as Markdown, as it reads in the room ('' when nothing was said). */
export function groupMarkdown(g, segs) {
  const lead = g.members.find((m) => m.id === g.lead);
  const members = [...(lead ? [lead] : []), ...g.members.filter((m) => m !== lead)]
    .map((m) => {
      const bits = [m === lead ? t('grp.lead') : m.title || '', m.model ? modelLabel(m.provider, m.model) || m.model : ''].filter(Boolean);
      return bits.length ? `${m.name}（${bits.join('，')}）` : m.name;
    })
    .join('、');
  const first = segs[0]?.th;
  const out = headMd(g.name, [
    [t('exp.date'), isoMinute(first?.created_at || first?.updated_at)],
    [t('exp.members'), members],
  ]);
  const rows = segs.length ? roomRows(segs, g) : [];
  let prev = null;
  let said = 0;
  let day = '';
  for (const r of rows) {
    if (r.day) {
      const d = isoMinute(r.t).slice(0, 10);
      // A new day after the first: a quiet date line.
      if (d && day && d !== day) out.push('---', `*${d}*`);
      if (d) day = d;
      continue;
    }
    if (r.me) {
      const md = userMd(r.b);
      if (!md) continue;
      if (!prev?.me) out.push(`## ${t('exp.you')}`);
      out.push(nested(md));
      prev = r;
      said++;
    } else if (r.say) {
      const same = prev?.say && prev.say.id === r.say.id && prev.to?.id === r.to?.id && !!prev.ask === !!r.ask;
      if (!same) {
        const to = r.to ? ` · ${t(r.ask ? 'grp.room.asks' : 'grp.room.answers', { name: r.to.name })}` : '';
        out.push(`## ${r.say.name || ''}${to}`);
      }
      if (r.text?.trim()) out.push(nested(r.text.trim()));
      for (const p of r.images || []) out.push(`![${t('exp.picture', { name: r.say.name || '' })}](<${p}>)`);
      if (r.finish && r.evidence) out.push(`> ${oneLine(r.evidence, 300)}`);
      prev = r;
      said++;
    } else if (r.note) {
      out.push(`> ${oneLine(r.note, 300)}`);
      prev = r;
    } else if (r.answered) {
      const lines = [`> ${t('ask.answered', { who: r.who?.name || '' })}`, '>', ...(r.rows || []).map((x) => `> - ${x.head}：${x.val}`)];
      if (r.note) lines.push(`> - ${t('ask.note')}：${r.note}`);
      out.push(lines.join('\n'));
      prev = r;
    }
  }
  return said ? finish(out) : '';
}
