// Adding MCP servers from the settings of another app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromEntry, fromTomlServers, parseServers } from '../ui/js/mcp-target.js';

const S = '{"command":"npx","args":["-y","a"]}';

test('the maps the apps use, with one server or several', () => {
  for (const key of ['mcpServers', 'servers', 'mcp_servers']) assert.equal(parseServers(`{"${key}":{"a":${S}}}`).items[0].name, 'a', key);
  assert.deepEqual(parseServers(`{"mcp":{"servers":{"a":${S},"b":${S}}}}`).items.map((x) => x.name), ['a', 'b']);
  assert.equal(parseServers(S).items[0].server.command, 'npx');
});

test('as people paste it: comments, trailing commas, lost braces, a Markdown block', () => {
  for (const s of [
    `{"mcpServers":{"a":${S},},} `,
    `{\n// my server\n"a":${S} /* here */}`,
    `"a": ${S}`,
    `"a": ${S},`,
    `{"mcpServers":{"a":${S}}`,
    `\`\`\`json\n{"a":${S}}\n\`\`\``,
  ]) assert.equal(parseServers(s).items[0]?.name, 'a', s);
});

test('// inside a string is no comment', () => {
  assert.equal(parseServers('{"a":{"url":"https://x.dev/mcp"}}').items[0].server.url, 'https://x.dev/mcp');
});

test('fields under other names', () => {
  assert.equal(fromEntry({ serverUrl: 'https://x.dev' }).server.url, 'https://x.dev');
  assert.deepEqual(fromEntry({ command: ['npx', '-y', 'a'], environment: { N: 1 } }).server, { enabled: true, command: 'npx', args: ['-y', 'a'], env: { N: '1' } });
  assert.deepEqual(fromEntry({ command: 'npx -y a' }).server.args, ['-y', 'a']);
  assert.equal(fromEntry({ command: '/opt/my tools/srv' }).server.command, '/opt/my tools/srv');
  assert.deepEqual(fromEntry({ url: 'https://x.dev', oauth: { clientId: 'c', callbackPort: 99999 } }).server.oauth, { client_id: 'c' });
});

test('a server that was off stays off', () => {
  assert.equal(fromEntry({ command: 'a', disabled: true }).server.enabled, false);
  assert.equal(fromEntry({ command: 'a', enabled: false }).server.enabled, false);
  assert.equal(fromEntry({ command: 'a' }).server.enabled, true);
});

test('what is no server is not taken for one', () => {
  for (const v of [null, 'npx', [], {}, { command: 5 }]) assert.equal(fromEntry(v), null);
  assert.equal(parseServers('{"theme":"dark"}').error, 'empty');
  assert.equal(parseServers('{"a": nonsense').error, 'json');
});

test('TOML is left to the bridge, and what it read is taken', () => {
  assert.equal(parseServers('[mcp_servers.git]\ncommand = "uvx"').kind, 'toml');
  assert.deepEqual(fromTomlServers({ git: { command: 'uvx' } }).items.map((x) => x.name), ['git']);
  assert.equal(fromTomlServers(null).error, 'empty');
});
