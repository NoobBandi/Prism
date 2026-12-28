// The real desktop app (a debug build, macOS), with the few things of a Playwright page the stories use. Presses, keys
// and words go through the window, as the system sends them (app/src-tauri/src/dev_drive.rs).
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.join(import.meta.dirname, '../../..');
const KEYS = { Enter: ['\r', 36], Escape: ['\u001b', 53], Backspace: ['\u007f', 51], Tab: ['\t', 48], ArrowUp: ['\uf700', 126], ArrowDown: ['\uf701', 125], ArrowLeft: ['\uf702', 123], ArrowRight: ['\uf703', 124], a: ['a', 0], p: ['p', 35], k: ['k', 40], z: ['z', 6] };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Starts the app with a home of its own. `start` runs in the page before its own scripts would be used. */
export async function desktopPage() {
  // Behind a locked screen a window gets no keys and draws nothing: what is seen then says nothing about the app.
  if (/CGSSessionScreenIsLocked"\s*=\s*Yes/.test(execFileSync('ioreg', ['-n', 'Root', '-d1', '-w0']).toString())) throw new Error('the screen is locked: unlock it, then run this again');
  const home = mkdtempSync(path.join(tmpdir(), 'prism-check-'));
  const drive = path.join(home, 'drive');
  mkdirSync(drive);
  // Under a name of its own: what the page keeps is then not the app's of whoever runs this.
  const app = path.join(home, 'prism-theme-check');
  copyFileSync(path.join(root, 'target/debug/prism-app'), app);
  // Scroll bars that take room, as with a mouse, whether one is plugged in or not.
  const child = spawn(app, ['-AppleShowScrollBars', 'Always'], { env: { ...process.env, PRISM_MOCK: '1', PRISM_HOME: home, PRISM_NO_KEYRING: '1', PRISM_OFFLINE_CATALOG: '1', PRISM_DEV_DRIVE: drive }, stdio: 'ignore' });
  let gone = false;
  child.once('exit', () => { gone = true; });

  let turn = Promise.resolve();
  const tell = (command) => (turn = turn.catch(() => {}).then(async () => {
    const [cmd, out] = [path.join(drive, 'cmd.json'), path.join(drive, 'out.json')];
    rmSync(out, { force: true });
    writeFileSync(`${cmd}.tmp`, JSON.stringify(command));
    renameSync(`${cmd}.tmp`, cmd);
    for (let i = 0; i < 6000; i++) {
      if (existsSync(out)) {
        const v = JSON.parse(readFileSync(out, 'utf8'));
        if (v?.error) throw new Error(`${command.do}: ${v.error}`);
        return v;
      }
      if (gone) throw new Error('the app ended');
      await pause(5);
    }
    throw new Error(`no answer to ${command.do}`);
  }));
  const js = async (code) => { const v = await tell({ do: 'eval', js: code }); return v ? JSON.parse(v) : undefined; };
  let serial = 0;
  const evaluate = async (fn, arg) => {
    const id = `r${serial++}`;
    const call = typeof fn === 'string' ? fn : `(${fn})(${JSON.stringify(arg)})`;
    await js(`(window.__said ??= {}, Promise.resolve().then(() => ${call}).then((v) => { __said.${id} = { v }; }, (e) => { __said.${id} = { e: String(e?.message || e) }; }), 1)`);
    for (let i = 0; i < 2000; i++) {
      const got = await js(`(() => { const s = window.__said?.${id}; if (!s) return 0; delete __said.${id}; return s; })()`);
      if (got) { if ('e' in got) throw new Error(got.e); return got.v; }
      await pause(10);
    }
    throw new Error('the page does not answer');
  };
  const ready = async () => {
    for (let i = 0; i < 150; i++) {
      await pause(100);
      if (await js("document.readyState === 'complete' && !!document.querySelector('#stage [data-ui]')").catch(() => false)) return;
    }
    throw new Error('the window did not open');
  };
  await ready();
  const number = await tell({ do: process.env.FRONT ? 'front' : 'behind' });
  let [x, y, down] = [0, 0, false];
  const mouse = (kind, more) => tell({ do: 'mouse', kind, x, y, ...more });
  const page = {
    evaluate,
    waitForTimeout: pause,
    async reload() { await js('(setTimeout(() => location.reload()), 1)'); await pause(300); await ready(); },
    screenshot: ({ path: file }) => { execFileSync('screencapture', ['-x', '-o', '-l', String(number), file]); },
    mouse: {
      async move(tx, ty, { steps = 1 } = {}) {
        const [fx, fy] = [x, y];
        for (let i = 1; i <= steps; i++) { x = fx + ((tx - fx) * i) / steps; y = fy + ((ty - fy) * i) / steps; await mouse(down ? 'drag' : 'move'); }
      },
      async down(o) { down = true; await mouse('down', o); },
      async up(o) { down = false; await mouse('up', o); },
      async click(tx, ty, o) { await page.mouse.move(tx, ty); await page.mouse.down(o); await page.mouse.up(o); },
      async dblclick(tx, ty) { await page.mouse.click(tx, ty); await page.mouse.down({ clicks: 2 }); await page.mouse.up({ clicks: 2 }); },
    },
    keyboard: {
      async press(keys) {
        const parts = keys.split('+');
        const [text, code] = KEYS[parts.pop()];
        await tell({ do: 'key', text, code, cmd: parts.includes('ControlOrMeta'), shift: parts.includes('Shift') });
      },
      async type(text) { for (const c of text) await tell({ do: 'insert', text: c }); },
      /** As an input method does: the letters it is given show, then the words take their place. */
      async compose(letters, words) {
        for (let i = 1; i <= letters.length; i++) await tell({ do: 'insert', text: letters.slice(0, i), marked: true });
        await tell({ do: 'insert', text: words });
      },
    },
  };
  return { page, home, tell, end: async () => { child.kill('SIGKILL'); await pause(100); rmSync(home, { recursive: true, force: true }); } };
}
