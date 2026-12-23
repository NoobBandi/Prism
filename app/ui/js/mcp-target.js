// What a person has in hand when they add an MCP server: a URL, the command
// that starts it, a `claude mcp add …` line, JSON or TOML from another app's
// settings, or an install link. parseServers() reads any of them. Pure: no
// DOM, no i18n (errors are codes).

import { words } from './shellwords.js';

/** One word for a command line, quoted when it has to be. */
export const quote = (s) => (/^[\w@%+=:,./~\-\\[\]{}*?!^]+$/.test(s) && !(s.includes('\\') && (!WIN || s.endsWith('\\'))) ? s : `'${s.replaceAll("'", "'\\''")}'`);
let WIN = false;
/** Windows paths keep their backslashes. */
export const setWindows = (on) => {
  WIN = on;
};
export const splitCommand = (line) => words(line, { win: WIN });
export const joinCommand = (cfg) => [cfg.command, ...(cfg.args || [])].filter((x) => x != null && x !== '').map(quote).join(' ');

/** What the box shows for a saved server. */
export const targetOf = (cfg) => cfg?.url || (cfg?.command ? joinCommand(cfg) : '');

export const cleanName = (s) =>
  String(s || '')
    .replace(/[^A-Za-z0-9_]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');

// ── Names ───────────────────────────────────────────────────────────────────

const RUNNERS = /^(npx|bunx|pnpx|uvx|pipx|uv|pnpm|yarn|bun|npm|deno|docker|podman)$/;
const NEXT_VALUE = new Set(['-p', '--package', '--from', '--with', '--python', '-v', '--volume', '--mount', '-e', '--env', '--env-file', '--name', '--network', '-w', '--workdir', '--registry', '--platform', '--entrypoint', '-u', '--user', '--add-host', '--directory', '--project']);
const PLAIN = new Set(['mcp', 'server', 'mcp-server', 'server-mcp', 'index', 'main', 'dist', 'build', 'src', 'bin', 'run', 'cli', 'app', 'latest']);
const base = (p) => p.split(/[\\/]/).filter(Boolean).pop() || '';

/** `@playwright/mcp@latest` → playwright, `mcp-server-git` → git. */
function shortName(pkg) {
  let s = pkg.replace(/^(?:git\+)?https?:\/\/[^/]+\//, '').replace(/(?<=.)@[^@/]*$/, '').replace(/[:=]{1,2}[\w.-]+$/, '');
  const parts = s.replace(/^@/, '').split(/[\\/]/).filter(Boolean).map((x) => x.replace(/\.(?:c|m)?[jt]s$|\.py$|\.exe$|\.git$/, ''));
  for (const p of parts.reverse()) {
    const bare = p
      .toLowerCase()
      .replace(/^(?:mcp[-_]server[-_]|server[-_]|mcp[-_])/, '')
      .replace(/(?:[-_]mcp[-_]server|[-_]server[-_]mcp|[-_]mcp|[-_]server)$/, '');
    if (bare && !PLAIN.has(bare)) return cleanName(bare);
  }
  return '';
}

function nameOfCommand(command, args) {
  const prog = base(command).replace(/\.(cmd|exe)$/i, '');
  const free = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-m' && /^python/.test(prog)) return shortName(args[i + 1] || '') || prog;
    if (NEXT_VALUE.has(args[i])) i++;
    else if (args[i][0] !== '-') free.push(args[i]);
  }
  if (RUNNERS.test(prog)) {
    while (/^(run|dlx|exec|x|tool|container)$/.test(free[0] || '')) free.shift();
    return (free[0] && shortName(free[0])) || prog;
  }
  if (/^(node|python[\d.]*|ruby|sh|bash|zsh|tsx|java|cmd)$/.test(prog)) {
    const inner = free.map(shortName).find(Boolean);
    return inner || prog;
  }
  return shortName(prog) || cleanName(prog);
}

function nameOfUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return '';
  }
  if (/^[\d.]+$|^\[|^localhost$/.test(u.hostname)) return 'local';
  const parts = u.hostname.split('.');
  // The part before the public suffix (co.uk, com.tw … count as one).
  let i = parts.length - 2;
  if (i > 0 && parts[i].length <= 3 && parts[parts.length - 1].length === 2) i--;
  return cleanName(parts[Math.max(i, 0)].toLowerCase());
}

export const nameFor = (server) => (server.url ? nameOfUrl(server.url) : server.command ? nameOfCommand(server.command, server.args || []) : '') || 'server';

// ── Values still to fill in ─────────────────────────────────────────────────

const HOLE = /\$\{(?:input|env):[^}]+\}|\$\{[A-Za-z_][\w:.-]*\}|<[A-Za-z][^<>=]{1,40}>|\b(?:YOUR|REPLACE|INSERT|ENTER)[-_][A-Z0-9][A-Z0-9_-]*|\byour[-_][a-z0-9_-]*(?:key|token|secret|pat|id|path|folder)[a-z0-9_-]*|\bx{4,}\b/;

/** `YOUR_API_KEY`, `${input:token}`, `<folder>`: something the text left to the reader. */
export const holesIn = (s) => String(s || '').match(new RegExp(HOLE.source, 'g')) || [];
const isHole = (v) => /^(?:\.{3}|…|\*+)$/.test(String(v).trim()) || holesIn(v).length > 0;
/** `${input:github_token}` → github_token, `YOUR_API_KEY` → API_KEY. */
export const holeName = (h) => h.replace(/^\$\{(?:input:|env:)?|\}$|^<|>$/g, '').replace(/^your[-_ ](?=.)/i, '');

/** Whether an argument's or variable's name says that its value is a secret. */
export const secretName = (k) => /key|token|secret|passw|credential|auth|cookie|\bpat\b|_pat\b|dsn|(?:database|db|postgres|mongo|redis)\w*_ur[il]/i.test(k);

// ── Shapes ──────────────────────────────────────────────────────────────────

const str = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v != null && typeof v !== 'object').map(([k, v]) => [k, String(v)]));

/** A finished item: the bearer token out of the headers, unfilled values blank. */
function item(name, server, { given = true } = {}) {
  const it = { name: cleanName(name), named: given && !!cleanName(name), server: { ...server }, token: '', missing: [] };
  const s = it.server;
  if (s.url) {
    const headers = { ...(s.http_headers || {}) };
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'authorization' && /^bearer\b/i.test(headers[k].trim())) {
        const v = headers[k].trim().replace(/^bearer\s*/i, '');
        if (isHole(v) || !v) it.missing.push('token');
        else it.token = v;
        delete headers[k];
      } else if (isHole(headers[k])) {
        headers[k] = '';
        it.missing.push(k);
      }
    }
    s.http_headers = headers;
  } else {
    const env = { ...(s.env || {}) };
    for (const k of Object.keys(env)) {
      if (isHole(env[k]) || !env[k]) {
        env[k] = '';
        it.missing.push(k);
      }
    }
    // `docker run -e NAME` hands on a variable the text tells people to set.
    if (/^(docker|podman)$/.test(base(s.command || '')))
      (s.args || []).forEach((a, i) => {
        const k = (a === '-e' || a === '--env') && s.args[i + 1];
        if (k && !k.includes('=') && !(k in env)) {
          env[k] = '';
          it.missing.push(k);
        }
      });
    s.env = env;
  }
  if (!it.name) it.name = cleanName(nameFor(s));
  return it;
}

/** A client ID made by hand, and the port of its callback address. */
const oauthOf = (id, port) => (id && typeof id === 'string' && !isHole(id) ? { client_id: id, ...(+port > 0 && +port < 65536 ? { callback_port: +port } : {}) } : null);

/** One entry of an `mcpServers` map, whatever the app calls its fields. */
export function fromEntry(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const enabled = v.disabled !== true && v.enabled !== false;
  const url = v.url || v.serverUrl || v.httpUrl;
  if (url) {
    const server = { enabled, url: String(url), http_headers: str(v.headers || v.http_headers) };
    if (v.bearer_token_env_var) server.bearer_token_env_var = v.bearer_token_env_var;
    // Claude Code writes camelCase, Codex snake_case.
    const oauth = oauthOf(v.oauth?.clientId || v.oauth?.client_id, v.oauth?.callbackPort || v.oauth?.callback_port);
    if (oauth) server.oauth = oauth;
    return { server, sse: v.type === 'sse' || v.transport === 'sse' };
  }
  let command = v.command;
  let args = Array.isArray(v.args) ? v.args.map(String) : [];
  if (Array.isArray(command)) [command, ...args] = [...command.map(String), ...args];
  if (!command || typeof command !== 'string') return null;
  // `"command": "npx -y x"`: the whole line in one field.
  if (!args.length && /\s/.test(command.trim()) && !/^(?:[A-Za-z]:)?[\\/]/.test(command.trim())) [command, ...args] = splitCommand(command);
  const server = { enabled, command, args, env: str(v.env || v.environment) };
  if (v.cwd) server.cwd = String(v.cwd);
  return { server };
}

const fail = (code) => ({ kind: 'none', items: [], error: code });

function fromMap(map, kind) {
  const items = [];
  let sse = false;
  for (const [name, v] of Object.entries(map)) {
    const e = fromEntry(v);
    if (!e) continue;
    sse ||= !!e.sse;
    items.push(item(name, e.server));
  }
  return items.length ? { kind, items, sse } : fail('empty');
}

/** JSON as people paste it: with comments, trailing commas, or the outer braces lost. */
function looseJson(text) {
  // Comments go, but not a `//` inside a string.
  const t = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : '')).replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (m) => (m[0] === '"' ? m : '')).trim().replace(/,$/, '');
  for (const s of [t, `{${t}}`, `${t}}`, `{${t}`]) {
    try {
      const v = JSON.parse(s);
      if (v && typeof v === 'object') return v;
    } catch {}
  }
  return null;
}

function fromJson(text) {
  const j = looseJson(text);
  if (!j) return fail('json');
  const map = j.mcpServers || j.servers || j.mcp_servers || j.mcp?.servers || j;
  if (map === j) {
    const one = fromEntry(j);
    if (one) return { kind: 'json', items: [item(typeof j.name === 'string' ? j.name : '', one.server)], sse: !!one.sse };
  }
  return typeof map === 'object' && !Array.isArray(map) ? fromMap(map, 'json') : fail('empty');
}

/** Servers the bridge read from TOML (`mcp_parse_toml`). */
export const fromTomlServers = (map) => fromMap(map || {}, 'toml');

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const pair = (s, sep) => {
  const i = s.indexOf(sep);
  return i > 0 ? [s.slice(0, i).trim(), s.slice(i + 1).trim()] : null;
};

/** `claude mcp add …`, `codex mcp add …`, `gemini mcp add …`. */
function fromCli(w) {
  const add = w.findIndex((x) => x === 'add' || x === 'add-json');
  const rest = w.slice(add + 1);
  const free = [];
  const env = {};
  const headers = {};
  let url = '';
  let tokenVar = '';
  let transport = '';
  let cwd = '';
  let clientId = '';
  let port = '';
  let command = null;
  for (let i = 0; i < rest.length; i++) {
    let a = rest[i];
    if (a === '--') {
      command = rest.slice(i + 1);
      break;
    }
    let inline = null;
    if (/^--[\w-]+=/.test(a)) {
      inline = a.slice(a.indexOf('=') + 1);
      a = a.slice(0, a.indexOf('='));
    }
    const val = () => inline ?? rest[++i] ?? '';
    if (a === '-e' || a === '--env') {
      // Several can follow one flag.
      let p = pair(val(), '=');
      if (p) env[p[0]] = p[1];
      while (inline == null && ASSIGN.test(rest[i + 1] || '')) {
        p = pair(rest[++i], '=');
        env[p[0]] = p[1];
      }
    } else if (a === '-H' || a === '--header') {
      const p = pair(val(), ':');
      if (p) headers[p[0]] = p[1];
    } else if (a === '--url') url = val();
    else if (a === '--bearer-token-env-var') tokenVar = val();
    else if (a === '-t' || a === '--transport' || a === '--type') transport = val();
    else if (a === '--cwd') cwd = val();
    else if (a === '--client-id') clientId = val();
    else if (a === '--callback-port') port = val();
    else if (/^(?:-s|--scope|--timeout|--description|--include-tools|--exclude-tools)$/.test(a)) val();
    else if (a[0] === '-' && a.length > 1) continue;
    else {
      free.push(a);
      // The command: everything after it is its own.
      if (free.length === 2 && !/^https?:\/\//i.test(a) && w[add] !== 'add-json') {
        command = rest.slice(i);
        free.pop();
        break;
      }
    }
  }
  const name = free[0] || '';
  if (w[add] === 'add-json') {
    const r = fromJson(free[1] || '');
    if (r.items[0]) r.items[0] = { ...r.items[0], name: cleanName(name) || r.items[0].name, named: !!cleanName(name) };
    return { ...r, kind: r.items.length ? 'cli' : 'none' };
  }
  url ||= /^https?:\/\//i.test(free[1] || '') ? free[1] : '';
  if (url) {
    const server = { enabled: true, url, http_headers: headers };
    if (tokenVar) server.bearer_token_env_var = tokenVar;
    const oauth = oauthOf(clientId, port);
    if (oauth) server.oauth = oauth;
    return { kind: 'cli', items: [item(name, server)], sse: transport === 'sse' };
  }
  if (!command?.length) return fail('cli');
  const server = { enabled: true, command: command[0], args: command.slice(1), env };
  if (cwd) server.cwd = cwd;
  return { kind: 'cli', items: [item(name, server)] };
}

/** `cursor://…/install?name=…&config=<base64>`, `vscode:mcp/install?<json>`. */
function fromLink(text) {
  const q = text.slice(text.indexOf('?') + 1);
  const params = new URLSearchParams(q);
  const raw = params.get('config');
  const tries = raw ? [raw, () => decodeURIComponent(escape(atob(raw.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/'))))] : [() => decodeURIComponent(q)];
  for (const f of tries) {
    try {
      const j = JSON.parse(typeof f === 'string' ? f : f());
      const e = fromEntry(j);
      if (e) return { kind: 'link', items: [item(params.get('name') || j.name || '', e.server)], sse: !!e.sse };
    } catch {}
  }
  return null;
}

/**
 * { kind: 'url'|'command'|'cli'|'json'|'link'|'toml'|'none',
 *   items: [{ name, named, server, token, missing }], sse, error }
 * `toml` has no items yet: the bridge reads it (mcp_parse_toml).
 * `named`: the text gave the name, it wasn't made up from the package or host.
 */
export function parseServers(input) {
  let text = String(input || '').trim();
  // A block copied out of Markdown.
  const fence = text.match(/^```[\w-]*\s*\n([\s\S]*?)\n?```$/);
  if (fence) text = fence[1].trim();
  if (!text) return fail('blank');
  if (/^\s*\[mcp_servers\./m.test(text)) return { kind: 'toml', items: [], text };
  if (/^[{[]/.test(text) || /^"[^"\n]+"\s*:\s*\{/.test(text)) return fromJson(text);
  if (/^(?:cursor|vscode|vscode-insiders):|^https?:\/\/\S+[?&]config=/i.test(text)) {
    const r = fromLink(text);
    if (r) return r;
  }
  if (/^https?:\/\/\S+$/i.test(text)) return { kind: 'url', items: [item('', { enabled: true, url: text }, { given: false })], sse: /\/sse\/?$/.test(text) };
  // Without the scheme: a domain with a path, or this computer.
  if (/^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/\S*)?$/i.test(text)) return { kind: 'url', items: [item('', { enabled: true, url: `http://${text}` }, { given: false })] };
  if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/\S*$/i.test(text)) return { kind: 'url', items: [item('', { enabled: true, url: `https://${text}` }, { given: false })] };

  let w = splitCommand(text.replace(/^(?:\$|>|%)\s+/, ''));
  if (/^(?:claude|codex|gemini|qwen)(?:\.exe)?$/.test(base(w[0] || '')) && w.includes('mcp') && w.some((x) => x === 'add' || x === 'add-json')) return fromCli(w);
  if (/^code(?:-insiders)?$/.test(w[0]) && w[1] === '--add-mcp') return fromJson(w[2] || '');
  // KEY=value before the command, with or without `env`.
  const env = {};
  if (w[0] === 'env' && ASSIGN.test(w[1] || '')) w = w.slice(1);
  while (ASSIGN.test(w[0] || '')) {
    const [k, v] = pair(w.shift(), '=') || [];
    if (k) env[k] = v;
  }
  if (!w.length) return fail('blank');
  // A scoped npm package alone can only be meant for npx.
  if (w.length === 1 && /^@[\w.-]+\/[\w.-]+(?:@[\w.-]+)?$/.test(w[0])) w = ['npx', '-y', w[0]];
  return { kind: 'command', items: [item('', { enabled: true, command: w[0], args: w.slice(1), env }, { given: false })] };
}
