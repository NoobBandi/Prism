// Adding an MCP server from an address or an install link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseServers } from '../ui/js/mcp-target.js';

test('an address, with or without its scheme', () => {
  for (const [text, url] of [
    ['https://mcp.x.dev/mcp', 'https://mcp.x.dev/mcp'],
    ['mcp.x.dev/mcp', 'https://mcp.x.dev/mcp'],
    ['localhost:3000/mcp', 'http://localhost:3000/mcp'],
    ['127.0.0.1:3000', 'http://127.0.0.1:3000'],
  ]) {
    const r = parseServers(text);
    assert.equal(r.kind, 'url', text);
    assert.equal(r.items[0].server.url, url);
  }
});

test('an address that ends in /sse uses the old transport', () => {
  assert.equal(parseServers('https://x.dev/sse').sse, true);
  assert.equal(parseServers('https://x.dev/mcp').sse, false);
});

test('install links of Cursor and VS Code', () => {
  const json = { command: 'npx', args: ['-y', '工具'] };
  const b64 = Buffer.from(JSON.stringify(json)).toString('base64');
  const cursor = parseServers(`cursor://anysphere.cursor-deeplink/mcp/install?name=tool&config=${encodeURIComponent(b64)}`);
  assert.equal(cursor.kind, 'link');
  assert.equal(cursor.items[0].name, 'tool');
  assert.deepEqual(cursor.items[0].server.args, json.args);
  const code = parseServers(`vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'w', ...json }))}`);
  assert.equal(code.items[0].name, 'w');
});
