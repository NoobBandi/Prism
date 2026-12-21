// UI script errors go to Prism's log (<PRISM_HOME>/logs/prism.log) through
// the bridge's `log_client_error`: the message and where it happened, never
// page content. A few per session, so an error in a render loop can't flood it.

import { transport } from './transport.js';

const MAX_PER_SESSION = 20;
let sent = 0;
const seen = new Set();

function report(kind, message, source, line) {
  const msg = String(message || '').slice(0, 500);
  const key = `${kind}|${msg}|${source || ''}|${line || ''}`;
  if (!msg || seen.has(key) || sent >= MAX_PER_SESSION) return;
  seen.add(key);
  sent += 1;
  // Only the file name of a script, not the full URL.
  const src = source ? String(source).split('/').pop().split('?')[0] : '';
  transport.call('log_client_error', { kind, message: msg, source: src, line: line || null, transport: transport.kind }).catch(() => {});
}

window.addEventListener('error', (e) => {
  // Resource load failures (an <img> that 404s) have no message: not script errors.
  if (!e.message) return;
  report('error', e.message, e.filename, e.lineno);
});

window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  // Bridge calls that fail are logged by the bridge, with the command: a
  // plain string (Tauri) or an Error made in transport.js (WebSocket).
  if (!(r instanceof Error)) return;
  const at = r.stack ? (r.stack.split('\n').find((l) => /\.js:\d+/.test(l)) || '') : '';
  if (/transport\.js:/.test(at)) return;
  const message = `${r.name}: ${r.message}`;
  const m = at.match(/([^/\s(]+\.js):(\d+)/);
  report('unhandled rejection', message, m ? m[1] : '', m ? Number(m[2]) : null);
});
