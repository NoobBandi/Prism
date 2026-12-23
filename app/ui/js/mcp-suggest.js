// MCP servers offered on Settings › MCP. Only ones that work with Prism as it
// is (no browser sign-in), from the tools' own makers; `text` has each one's
// line in both languages (mcp.s.<id>).
export const SUGGESTED = [
  { id: 'playwright', label: 'Playwright', icon: 'globe', server: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] }, match: '@playwright/mcp' },
  { id: 'chrome-devtools', label: 'Chrome DevTools', icon: 'code', server: { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] }, match: 'chrome-devtools-mcp' },
  { id: 'context7', label: 'Context7', icon: 'file-code', server: { url: 'https://mcp.context7.com/mcp' }, match: 'context7' },
  { id: 'microsoft-learn', label: 'Microsoft Learn', icon: 'file', server: { url: 'https://learn.microsoft.com/api/mcp' }, match: 'learn.microsoft.com/api/mcp' },
  { id: 'filesystem', label: 'Filesystem', icon: 'folder', server: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '<folder>'] }, match: '@modelcontextprotocol/server-filesystem', folder: true },
  { id: 'github', label: 'GitHub', icon: 'git-branch', server: { url: 'https://api.githubcopilot.com/mcp/' }, match: 'githubcopilot.com/mcp', token: 'https://github.com/settings/personal-access-tokens' },
];

/** What a program that isn't installed comes with, and where to get it. */
export const INSTALL = {
  npx: ['Node.js', 'https://nodejs.org/'],
  npm: ['Node.js', 'https://nodejs.org/'],
  node: ['Node.js', 'https://nodejs.org/'],
  uvx: ['uv', 'https://docs.astral.sh/uv/getting-started/installation/'],
  uv: ['uv', 'https://docs.astral.sh/uv/getting-started/installation/'],
  docker: ['Docker', 'https://docs.docker.com/get-started/get-docker/'],
  bunx: ['Bun', 'https://bun.sh/'],
  bun: ['Bun', 'https://bun.sh/'],
  pnpm: ['pnpm', 'https://pnpm.io/installation'],
  python3: ['Python', 'https://www.python.org/downloads/'],
  python: ['Python', 'https://www.python.org/downloads/'],
};
