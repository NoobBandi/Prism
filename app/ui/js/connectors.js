// The services on Settings › Connectors: each is an MCP server its own makers
// run, reached at a fixed address and signed in to in the browser. A line in
// both languages is at cn.s.<id>. Only services whose sign-in takes Prism are
// here. `token`: where someone who uses a token instead makes one.
import { raw } from './util.js';
import { CONNECTOR_LOGOS } from './connector-logos.js';

export const CONNECTORS = [
  { id: 'notion', label: 'Notion', url: 'https://mcp.notion.com/mcp', match: 'mcp.notion.com' },
  { id: 'github', label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', match: 'githubcopilot.com/mcp', token: 'https://github.com/settings/personal-access-tokens' },
  { id: 'linear', label: 'Linear', url: 'https://mcp.linear.app/mcp', match: 'mcp.linear.app' },
  { id: 'atlassian', label: 'Atlassian', url: 'https://mcp.atlassian.com/v2/mcp', match: 'mcp.atlassian.com' },
  { id: 'canva', label: 'Canva', url: 'https://mcp.canva.com/mcp', match: 'mcp.canva.com' },
  { id: 'supabase', label: 'Supabase', url: 'https://mcp.supabase.com/mcp', match: 'mcp.supabase.com' },
  { id: 'sentry', label: 'Sentry', url: 'https://mcp.sentry.dev/mcp', match: 'mcp.sentry.dev' },
  { id: 'cloudflare', label: 'Cloudflare', url: 'https://mcp.cloudflare.com/mcp', match: 'mcp.cloudflare.com' },
  { id: 'huggingface', label: 'Hugging Face', url: 'https://huggingface.co/mcp?login', match: 'huggingface.co/mcp' },
];

/** The server a service's card stands for: the first of them. */
export const serverOf = (list, c) => (list || []).find((s) => connectorOf(s.config) === c) || null;

/** The service a server's settings point at, or null (a server of one's own). */
export const connectorOf = (config) => (config?.url && CONNECTORS.find((c) => config.url.toLowerCase().includes(c.match))) || null;

export function connectorLogo(id, size = 24) {
  const l = CONNECTOR_LOGOS[id];
  return l ? raw(`<svg class="pr-cn-logo" width="${size}" height="${size}" viewBox="${l.vb}" aria-hidden="true">${l.body}</svg>`) : '';
}
