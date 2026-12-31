// Adding an MCP server from the command that starts it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { joinCommand, parseServers, quote, setWindows, splitCommand, targetOf } from '../ui/js/mcp-target.js';

const one = (text) => {
  const r = parseServers(text);
  assert.equal(r.items.length, 1, text);
  return r.items[0];
};

test('a command line becomes a program and its arguments', () => {
  const r = parseServers('$ npx -y @playwright/mcp@latest --headless');
  assert.equal(r.kind, 'command');
  assert.deepEqual(r.items[0].server, { enabled: true, command: 'npx', args: ['-y', '@playwright/mcp@latest', '--headless'], env: {} });
});

test('variables in front of the command are its environment', () => {
  for (const s of ['TOKEN=abc MODE=x uvx srv', 'env TOKEN=abc MODE=x uvx srv']) {
    const { server } = one(s);
    assert.equal(server.command, 'uvx');
    assert.deepEqual(server.env, { TOKEN: 'abc', MODE: 'x' });
  }
});

test('a scoped package alone is run with npx', () => {
  assert.deepEqual(one('@upstash/context7-mcp').server.args, ['-y', '@upstash/context7-mcp']);
});

test('a variable docker hands on has to be filled in', () => {
  const it = one('docker run -i --rm -e GITHUB_TOKEN -e MODE=ro ghcr.io/github/github-mcp-server');
  assert.deepEqual(it.missing, ['GITHUB_TOKEN']);
  assert.deepEqual(it.server.env, { GITHUB_TOKEN: '' });
});

test('nothing typed is not an error to shout about', () => {
  for (const s of ['', '   ', 'A=b', null]) assert.equal(parseServers(s).error, 'blank');
});

test('a command shown again is one that can be read again', () => {
  for (const args of [['a b', "it's", '--x=1'], ['', 'y'], ['$HOME', '~/x', '*']]) {
    const cfg = { command: 'run me', args };
    assert.deepEqual(splitCommand(joinCommand(cfg)), ['run me', ...args.filter((x) => x !== '')]);
  }
  assert.equal(quote('plain-1.2/x'), 'plain-1.2/x');
  assert.equal(targetOf({ url: 'https://x.dev/mcp' }), 'https://x.dev/mcp');
  assert.equal(targetOf({ command: 'npx', args: ['-y', 'x'] }), 'npx -y x');
  assert.equal(targetOf(null), '');
});

test('on Windows a path goes there and back', () => {
  setWindows(true);
  try {
    const cfg = { command: 'C:\\Program Files\\srv.exe', args: ['C:\\data'] };
    assert.deepEqual(splitCommand(joinCommand(cfg)), [cfg.command, ...cfg.args]);
  } finally {
    setWindows(false);
  }
});
