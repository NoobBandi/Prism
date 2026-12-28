// Prism bridge transport (see docs/BRIDGE.md).
// window.prism.call(cmd, args) -> Promise<result>; window.prism.on(fn) for events.
// Auto-selects Tauri IPC when window.__TAURI__ exists, otherwise the dev WebSocket server.
// A frame of the theme preview gets sample data instead (preview-sample.js).

import { sampleTransport } from './preview-sample.js';

const listeners = new Set();
const statusListeners = new Set();

function emit(payload) {
  for (const fn of listeners) {
    try { fn(payload); } catch (e) { console.error('[prism] event listener failed', e); }
  }
}

let currentStatus = 'connecting';
function setStatus(s) {
  currentStatus = s;
  for (const fn of statusListeners) {
    try { fn(s); } catch {}
  }
}

function createTauriTransport() {
  const tauri = window.__TAURI__;
  tauri.event.listen('prism://event', (e) => emit(e.payload));
  queueMicrotask(() => setStatus('open'));
  return {
    kind: 'tauri',
    call(cmd, args = {}) {
      return tauri.core.invoke('prism_call', { cmd, args: args ?? {} });
    },
    pickFolder() {
      return tauri.core.invoke('pick_folder');
    },
    pickFile(ext, label) {
      return tauri.core.invoke('pick_file', { ext, label });
    },
    saveText(name, text, { ext = '', label = '' } = {}) {
      return tauri.core.invoke('save_text_file', { name, text, ext, label });
    },
  };
}

function createWsTransport() {
  const url = location.protocol.startsWith('http')
    ? `ws://${location.host}/ws`
    : 'ws://127.0.0.1:7878/ws';
  let ws = null;
  let nextId = 1;
  let backoff = 400;
  const pending = new Map();
  const queue = [];

  function connect() {
    setStatus('connecting');
    ws = new WebSocket(url);
    ws.addEventListener('open', () => {
      backoff = 400;
      setStatus('open');
      while (queue.length) ws.send(queue.shift());
    });
    ws.addEventListener('message', (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (msg && 'event' in msg) {
        emit(msg.event);
        return;
      }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if ('err' in msg) p.reject(new Error(msg.err));
      else p.resolve(msg.ok);
    });
    ws.addEventListener('close', () => {
      setStatus('closed');
      for (const [, p] of pending) p.reject(new Error('connection closed'));
      pending.clear();
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 5000);
    });
  }
  connect();

  return {
    kind: 'ws',
    call(cmd, args = {}) {
      const id = nextId++;
      const data = JSON.stringify({ id, cmd, args: args ?? {} });
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
        else queue.push(data);
      });
    },
    pickFolder: null,
    pickFile: null,
    saveText: null,
  };
}

function createPreviewTransport(scene) {
  queueMicrotask(() => setStatus('open'));
  return sampleTransport(scene);
}

const impl = window.__prismPreview ? createPreviewTransport(window.__prismPreview) : window.__TAURI__ ? createTauriTransport() : createWsTransport();

export const transport = {
  kind: impl.kind,
  get status() {
    return currentStatus;
  },
  call: (cmd, args) => impl.call(cmd, args),
  /** Native folder dialog (Tauri only). Returns null when unavailable. */
  pickFolder: impl.pickFolder ? () => impl.pickFolder() : null,
  /** Native open dialog for files of the types `ext` (Tauri only). */
  pickFile: impl.pickFile ? (ext, label) => impl.pickFile(ext, label) : null,
  /** Native save dialog that writes `text` (Tauri only): the saved path, or null when cancelled.
   *  Null without the app (save.js downloads the file instead). */
  saveText: impl.saveText ? (name, text, opts) => impl.saveText(name, text, opts) : null,
  on(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  /** An event as the engine would send it (the theme preview's samples). */
  push: emit,
  onStatus(fn) {
    statusListeners.add(fn);
    fn(transport.status);
    return () => statusListeners.delete(fn);
  },
};

window.prism = { call: transport.call, on: transport.on };
