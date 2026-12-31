// The name an MCP server gets when the text doesn't give one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanName, nameFor, parseServers } from '../ui/js/mcp-target.js';

test('from the package, without "mcp" and "server"', () => {
  for (const [line, name] of [
    ['npx -y @playwright/mcp@latest', 'playwright'],
    ['npx -y @modelcontextprotocol/server-filesystem /tmp', 'filesystem'],
    ['uvx mcp-server-git --repository .', 'git'],
    ['uvx --from git+https://github.com/oraios/serena serena start', 'serena'],
    ['npx -y chrome-devtools-mcp@latest', 'chrome-devtools'],
    ['docker run -i --rm -e TOKEN ghcr.io/github/github-mcp-server', 'github'],
    ['python -m my_tool', 'my_tool'],
    ['node /srv/weather/dist/index.js', 'weather'],
    ['/usr/local/bin/notes-mcp', 'notes'],
  ]) assert.equal(parseServers(line).items[0].name, name, line);
});

test('from the address, without what comes before and after the name', () => {
  for (const [url, name] of [
    ['https://mcp.context7.com/mcp', 'context7'],
    ['https://learn.microsoft.com/api/mcp', 'microsoft'],
    ['https://mcp.shop.com.tw/x', 'shop'],
    ['http://localhost:3000/mcp', 'local'],
    ['http://127.0.0.1:3000/mcp', 'local'],
  ]) assert.equal(nameFor({ url }), name, url);
});

test('a made-up name is marked as one', () => {
  assert.equal(parseServers('https://mcp.context7.com/mcp').items[0].named, false);
  assert.equal(parseServers('claude mcp add docs -- npx x').items[0].named, true);
});

test('names hold only what a tool name may', () => {
  assert.equal(cleanName('  My server! (new) '), 'My-server-new');
  assert.equal(cleanName('x'.repeat(50)).length, 32);
  assert.equal(cleanName('---'), '');
  assert.equal(nameFor({}), 'server');
});
