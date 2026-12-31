// Adding an MCP server from another app's `mcp add` line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseServers } from '../ui/js/mcp-target.js';

const only = (text) => {
  const r = parseServers(text);
  assert.equal(r.kind, 'cli', text);
  return { ...r.items[0], sse: r.sse };
};

test('a program after --', () => {
  const it = only('claude mcp add -s user git -e A=1 B=2 -- uvx mcp-server-git -e x');
  assert.equal(it.name, 'git');
  assert.deepEqual(it.server, { enabled: true, command: 'uvx', args: ['mcp-server-git', '-e', 'x'], env: { A: '1', B: '2' } });
});

test('a program without --: the rest of the line is its own', () => {
  const it = only('codex mcp add fs npx -y pkg --header x');
  assert.deepEqual([it.server.command, ...it.server.args], ['npx', '-y', 'pkg', '--header', 'x']);
});

test('an address, with its headers', () => {
  const it = only('claude mcp add --transport http linear https://mcp.linear.app/mcp -H "X-Team: a:b"');
  assert.equal(it.server.url, 'https://mcp.linear.app/mcp');
  assert.deepEqual(it.server.http_headers, { 'X-Team': 'a:b' });
});

test('a bearer token leaves the headers for its own field', () => {
  const it = only('claude mcp add x https://x.dev/mcp --header "Authorization: Bearer abc.def"');
  assert.equal(it.token, 'abc.def');
  assert.deepEqual(it.server.http_headers, {});
});

test('a token still to be filled in is asked for', () => {
  const it = only('claude mcp add x https://x.dev/mcp --header "Authorization: Bearer YOUR_API_KEY"');
  assert.equal(it.token, '');
  assert.deepEqual(it.missing, ['token']);
});

test('options written with =, the old transport, the sign-in', () => {
  assert.equal(only('gemini mcp add --transport=sse x https://x.dev/sse').sse, true);
  assert.equal(only('codex mcp add x --url https://x.dev --bearer-token-env-var X_TOKEN').server.bearer_token_env_var, 'X_TOKEN');
  assert.deepEqual(only('claude mcp add x https://x.dev --client-id id1 --callback-port 8080').server.oauth, { client_id: 'id1', callback_port: 8080 });
});

test('add-json takes its name from the line', () => {
  const it = only(`claude mcp add-json weather '{"type":"stdio","command":"npx","args":["-y","w"]}'`);
  assert.equal(it.name, 'weather');
  assert.deepEqual(it.server.args, ['-y', 'w']);
});

test('a line without a server says so', () => {
  assert.equal(parseServers('claude mcp add x').error, 'cli');
});
