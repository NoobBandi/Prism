// The services one can connect, and the MCP servers that are suggested.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONNECTORS, connectorLogo, connectorOf, serverOf } from '../ui/js/connectors.js';
import { INSTALL, SUGGESTED } from '../ui/js/mcp-suggest.js';
import { en, zhTW } from '../ui/js/i18n/extend.js';

const text = (key) => [en, zhTW].every((l) => l[key]);

test('each service finds itself, has a logo and an address with https', () => {
  for (const c of CONNECTORS) {
    assert.equal(connectorOf({ url: c.url }), c, c.id);
    assert.match(c.url, /^https:\/\//);
    assert.ok(connectorLogo(c.id), c.id);
    assert.ok(text(`cn.s.${c.id}`), `words for ${c.id}`);
  }
  assert.equal(new Set(CONNECTORS.map((c) => c.id)).size, CONNECTORS.length);
});

test('a server of one\'s own is no service', () => {
  assert.equal(connectorOf({ url: 'https://mcp.example.com' }), null);
  assert.equal(connectorOf({ command: 'npx' }), null);
  assert.equal(connectorOf(null), null);
});

test('the first server of a service stands for it', () => {
  const list = [{ config: { command: 'x' } }, { id: 1, config: { url: 'https://MCP.Linear.app/mcp' } }, { id: 2, config: { url: 'https://mcp.linear.app/sse' } }];
  assert.equal(serverOf(list, CONNECTORS.find((c) => c.id === 'linear')).id, 1);
  assert.equal(serverOf(null, CONNECTORS[0]), null);
});

test('each suggested server is recognised, explained, and says where its program comes from', () => {
  for (const s of SUGGESTED) {
    assert.ok([s.server.url, s.server.command, ...(s.server.args || [])].join(' ').includes(s.match), s.id);
    assert.ok(text(`mcp.s.${s.id}`), `words for ${s.id}`);
    if (s.server.command) assert.match(INSTALL[s.server.command][1], /^https:\/\//);
  }
});
