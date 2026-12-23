// The one field that says where an SSH host is: `user@host:port`, a Host from
// ~/.ssh/config, an ssh:// address or a whole pasted `ssh …` command.
// Pure functions (no DOM), used by the host form in hosts-page.js.

/** ssh's options that take a value (`man ssh`). */
const WITH_VALUE = 'BbcDEeFIiJLlmOoPpQRSWw';

/** Words of a command line; quotes and backslashes as a shell reads them. */
function words(s) {
  const out = [];
  let cur = null;
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = '';
      else if (c === '\\' && q === '"' && /["\\$`]/.test(s[i + 1] || '')) cur += s[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      q = c;
      cur ??= '';
    } else if (c === '\\' && /[\r\n]/.test(s[i + 1] || '')) {
      i++; // a line continued on the next one
    } else if (c === '\\' && i + 1 < s.length) {
      cur = (cur ?? '') + s[++i];
    } else if (/\s/.test(c)) {
      if (cur != null) out.push(cur);
      cur = null;
    } else cur = (cur ?? '') + c;
  }
  if (cur != null) out.push(cur);
  return out;
}

const blank = () => ({ host: '', user: '', port: null, identity_file: '', proxy_jump: '', ignored: [], badPort: false });

function setPort(r, v) {
  if (/^\d{1,5}$/.test(v) && +v >= 1 && +v <= 65535) r.port = +v;
  else r.badPort = true;
}

/** `[user@]host[:port]`, IPv6 in brackets when a port follows. */
function destination(s, r) {
  let rest = s.replace(/^ssh:\/\//i, '');
  if (rest !== s) rest = rest.replace(/\/.*$/, '');
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    r.user = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }
  const v6 = rest.match(/^\[([^\]]+)\](?::(.*))?$/);
  if (v6) {
    r.host = v6[1];
    if (v6[2] != null) setPort(r, v6[2]);
  } else if ((rest.match(/:/g) || []).length === 1) {
    const [h, p] = rest.split(':');
    r.host = h;
    setPort(r, p);
  } else r.host = rest;
}

export const isCommand = (text) => /^\s*ssh\s/.test(text || '');

/**
 * What the field says: `{ host, user, port, identity_file, proxy_jump,
 * ignored, badPort }`. `ignored` names the parts of a pasted command a saved
 * host has no place for (tunnels, a command to run…).
 */
export function parseTarget(text) {
  const r = blank();
  const s = String(text || '').trim();
  if (!isCommand(s)) {
    destination(s, r);
    return r;
  }
  const w = words(s).slice(1);
  let i = 0;
  let dest = null;
  for (; i < w.length; i++) {
    const a = w[i];
    if (a === '--') continue;
    if (a[0] !== '-' || a === '-') {
      if (dest != null) break; // the command to run on the host
      dest = a;
      continue;
    }
    for (let k = 1; k < a.length; k++) {
      const f = a[k];
      if (!WITH_VALUE.includes(f)) {
        if ('AXY'.includes(f)) r.ignored.push(`-${f}`);
        continue;
      }
      const v = a.slice(k + 1) || w[++i] || '';
      if (f === 'p') setPort(r, v);
      else if (f === 'l') r.user = v;
      else if (f === 'i') r.identity_file = v;
      else if (f === 'J') r.proxy_jump = v;
      else if (f === 'o') {
        const [, key = '', val = ''] = v.match(/^\s*(\w+)\s*[=\s]\s*(.*)$/) || [];
        const o = key.toLowerCase();
        if (o === 'port') setPort(r, val);
        else if (o === 'user') r.user = val;
        else if (o === 'identityfile') r.identity_file = val;
        else if (o === 'proxyjump') r.proxy_jump = val;
        else r.ignored.push(`-o ${key || v}`);
      } else r.ignored.push(`-${f} ${v}`.trim());
      break;
    }
  }
  if (dest != null) {
    // Options win over the destination's own user and port, as in ssh.
    const { user, port } = r;
    destination(dest, r);
    if (user) r.user = user;
    if (port) r.port = port;
  }
  if (i < w.length) r.ignored.push(w.slice(i).join(' '));
  return r;
}

/** The field's text of a saved host (or a parsed one). */
export function targetText(c) {
  const host = c.alias || c.hostname || c.host || '';
  const h = c.port && host.includes(':') ? `[${host}]` : host;
  return `${c.user ? `${c.user}@` : ''}${h}${c.port && c.port !== 22 ? `:${c.port}` : ''}`;
}
