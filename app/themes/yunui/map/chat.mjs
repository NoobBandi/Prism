// Area: chat (the conversation stream and the boxes above the composer).
// Same shape as controls.mjs.

import { createRoot } from 'react-dom/client';
import { createElement as h } from 'react';
import * as Y from '@yuhuanowo/yunui';
import * as A from '@yuhuanowo/yunui/ai';
import * as C from '@yuhuanowo/yunui/chat';
import * as P from '@yuhuanowo/yunui/patterns';
import { MarkdownRenderer } from '@yuhuanowo/yunui/content';
import { status } from './controls.mjs';

const none = () => {};

// What YunUI's Markdown looks like, read from a page of it. (Prism renders its
// own Markdown: the renderer and its libraries are only used here.)
const sample = document.body.appendChild(document.createElement('div'));
const writer = createRoot(sample);
const PAGE = `x\n\n# x\n\n## x\n\n### x\n\n#### x\n\n##### x\n\n###### x\n\nx\n\n> x\n\n- x\n\n1. x\n\n---\n\n| a |\n| - |\n| x |\n\nx`;
writer.render(h(MarkdownRenderer, { content: PAGE, tableActions: false })); // Prism has its own keys on a table
for (let i = 0; i < 400 && !sample.querySelector('td'); i++) await new Promise((r) => setTimeout(r, 10));
/** The element `tag` of YunUI's Markdown (`find`: where it is, when its tag doesn't say). */
function prose(tag, find = tag) {
  const el = sample.querySelector(find);
  if (!el?.className) throw new Error(`YunUI's Markdown has no classes for ${find} (map/chat.mjs)`);
  // (The first and last child's margins are the page's own, and a heading is no
  // row here: YunUI's is one only to hang its # link beside it.)
  return h(tag, { className: el.className.replace(/(first|last):\S+|(?<![\w-])(group|flex|items-center|gap-2|scroll-mt-20)(?![\w-])/g, '').trim() }, ['hr', 'table', 'thead'].includes(tag) ? undefined : 'x');
}
const btn = (variant, size = 'sm') => h(Y.Button, { variant, size }, 'x');
const badge = (variant) => h(Y.Badge, { variant }, 'x');
const alert = (variant) => h(Y.Alert, { variant }, 'x');
const tabs = h(Y.Tabs, { defaultValue: 'a' }, h(Y.TabsList, null, h(Y.TabsTrigger, { value: 'a' }, 'a'), h(Y.TabsTrigger, { value: 'b' }, 'b')));
const reply = h(C.ChatMessage, { role: 'assistant', name: 'x' }, 'x');
const versions = h(C.MessageVersions, { index: 1, count: 3, onChange: none });
const stats = h(C.GenerationStats, { variant: 'inline', tokensPerSecond: 42, latencyMs: 3000 });
const sources = h(C.ChatSources, { defaultOpen: true, sources: [{ id: '1', name: 'x', domain: 'a.test', url: 'https://a.test' }] });
// One agent run with every kind of row the stream has: tool (with its command,
// output and diff), task (a subagent) and an approval.
const timeline = h(A.AgentTimeline, { defaultOpen: true, blocks: [
  { kind: 'tool', id: '1', verb: 'x', summary: 'x', status: 'done', command: 'x', output: 'x', defaultOpen: true,
    files: [{ id: 'f', file: 'x', additions: 1, deletions: 1, lines: [{ id: 'a', tone: 'add', text: 'a' }, { id: 'd', tone: 'del', text: 'd' }, { id: 'c', tone: 'context', text: 'c' }] }] },
  { kind: 'task', id: '2', label: 'x', status: 'running', defaultOpen: true, details: [{ id: 'd', label: 'x', meta: 'x' }] },
  { kind: 'approval', id: '3', title: 'x', argsText: '{}', allowLabel: 'x', denyLabel: 'x' },
] });
const toolRow = '[data-yunui=agent-tool-row]';
const taskRow = '[data-yunui=agent-task-row]';
const job = h(A.AgentJobCard, { title: 'x', status: 'running', done: 1, total: 2, onCancel: none });
const file = (variant) => h(A.ArtifactCard, { title: 'x', meta: 'x', variant, onOpen: none });
const code = h(P.CodeBlock, { language: 'typescript', filename: 'a.ts', code: '// c\nconst A = foo("s", 1);' });
const table = h(Y.Table, null, h(Y.TableHeader, null, h(Y.TableRow, null, h(Y.TableHead, null, 'a'))), h(Y.TableBody, null, h(Y.TableRow, null, h(Y.TableCell, null, 'a'))));
const question = h(A.ApprovalQuestion, { questions: [{ id: '1', title: 'x', options: [{ id: 'a', label: 'a' }] }], activeQuestionId: '1', answers: {}, onAnswersChange: none });
const check = (checked) => h(Y.Checkbox, { checked, onCheckedChange: none });

export default [
  // A post of Keep working keeps Prism's head
  { to: '.pr-turn-name', from: reply, pick: 'div.font-semibold', look: true },
  // Markdown, as YunUI's renderer sets it
  { to: '.pr-md :not(pre) > code', from: h(Y.InlineCode, null, 'x') },
  { to: '.pr-md p', from: prose('div', 'div.leading-relaxed:not(.text-sm)') },
  { to: '.pr-md h1', from: prose('h1') },
  { to: '.pr-md h2', from: prose('h2') },
  { to: '.pr-md h3', from: prose('h3') },
  { to: '.pr-md h4', from: prose('h4') },
  { to: '.pr-md h5', from: prose('h5') },
  { to: '.pr-md h6', from: prose('h6') },
  { to: '.pr-md blockquote', from: prose('blockquote') },
  { to: '.pr-md ul', from: prose('ul') },
  { to: '.pr-md ol', from: prose('ol') },
  { to: '.pr-md hr', from: prose('hr') },
  // YunUI's frame, and the room its box keeps above and below it
  { to: '.pr-table-wrap', from: prose('div', '.overflow-x-auto') },
  { to: '.pr-table-wrap', from: prose('div', '[data-yunui=reply-table]') },
  { to: '.pr-md table', from: prose('table') },
  { to: '.pr-md th', from: h('table', null, h('thead', null, h('tr', null, prose('th')))), pick: 'th' },
  { to: '.pr-md td', from: h('table', null, h('tbody', null, h('tr', null, prose('td')))), pick: 'td' },
  { to: '.pr-table-btn', from: versions, pick: 'button', look: true },
  // Code blocks still arriving (a finished one is the part `codeBlock`), and their colours
  { to: '.pr-code', from: code },
  { to: '.pr-code-head', from: code, pick: 'div[class~="h-9"]:has(button)', extra: 'border-bottom: 0;' },
  { to: '.pr-code-copy', from: code, pick: 'button' },
  { to: '.tk-k', from: code, pick: '.code-keyword', look: true },
  { to: '.tk-s', from: code, pick: '.code-string', look: true },
  { to: '.tk-n', from: code, pick: '.code-number', look: true },
  { to: '.tk-f', from: code, pick: '.code-function', look: true },
  { to: '.tk-c', from: code, pick: '.code-comment', look: true },
  // Stats and message buttons outside a turn (group rooms, notices)
  { to: '.pr-rstats:not(.is-empty)', from: stats },
  { to: '.pr-msg-act', from: versions, pick: 'button', look: true },
  // Inside subagent cards, which Prism still draws.
  { to: ':is(.pr-agents-head, .pr-agents .pr-tool-head)', from: timeline, pick: `${toolRow} button`, look: true },
  { to: '.pr-agents .pr-tool-label', from: timeline, pick: `${toolRow} button span.font-medium`, look: true },
  { to: '.pr-agents .pr-tool-chip', from: timeline, pick: `${toolRow} button .font-medium ~ .text-muted-foreground`, look: true },
  { to: ':is(.pr-agents .pr-tool-pre, .pr-notice-pre)', from: timeline, pick: 'pre[aria-label$="output"]', look: true },
  { to: '.pr-tool-open-btn', from: btn('secondary', 'xs'), look: true },
  { to: '.pr-web-src-row', from: sources, pick: 'ol li > div', look: true },
  { to: '.pr-tool-badge:not(.is-warn, .is-bad)', from: badge('default'), look: true },
  ...status('.pr-tool-badge.is-warn', 'warning', { inline: true }),
  ...status('.pr-tool-badge.is-bad', 'error', { inline: true }),
  // Subagents (task rows) and background processes (a job)
  { to: '.pr-agent-head', from: timeline, pick: `${taskRow} > button`, look: true },
  { to: ':is(.pr-agent-title, .pr-agents-label)', from: timeline, pick: `${taskRow} > button span.truncate`, look: true },
  { to: '.pr-tool-job', from: job, look: true },
  { to: '.pr-tool-job .pr-tool-open-btn', from: job, pick: '.btn-ghost', look: true },
  // Notices and errors
  { to: '.pr-notice:not([data-level="error"], [data-level="warning"], [data-level="success"])', from: alert('neutral'), look: true },
  { to: '.pr-notice[data-level="error"]', from: alert('error'), look: true },
  { to: '.pr-notice[data-level="warning"]', from: alert('warning'), look: true },
  { to: '.pr-notice[data-level="success"]', from: alert('success'), look: true },
  { to: '.pr-notice[data-level="error"] svg', from: alert('error'), pick: 'span.text-error', look: true },
  { to: '.pr-notice[data-level="warning"] svg', from: alert('warning'), pick: 'span.text-warning', look: true },
  { to: '.pr-notice[data-level="success"] svg', from: alert('success'), pick: 'span.text-success', look: true },
  // The files a turn changed
  { to: '.pr-chg', from: file('card'), look: true },
  { to: '.pr-chg-row', from: file('row'), look: true },
  { to: '.pr-chg-tag:not(.is-del)', from: badge('default'), look: true },
  ...status('.pr-chg-tag.is-del', 'error', { inline: true }),
  // The plan above the composer
  { to: '.pr-pd-sheet', from: job, look: true },
  { to: '.pr-plan-step', from: timeline, pick: `${taskRow} > button span.truncate`, look: true },
  { to: '.pr-pd-pips i:not([data-status="completed"])', from: job, pick: '.yunui-progress', look: true },
  { to: '.pr-pd-pips i[data-status="completed"]', from: job, pick: '.yunui-progress > div', look: true },
  // Approval box
  { to: '.pr-approve.is-inline:not([data-prod="true"])', from: question, look: true },
  // A production host: the red edge says so.
  { to: '.pr-approve.is-inline[data-prod="true"]', from: alert('error'), look: true },
  { to: '.pr-approve-title', from: question, pick: 'h3', look: true },
  { to: '.pr-ap-opt', from: question, pick: 'fieldset div.rounded-xl', look: true },
  { to: '.pr-approve.is-inline .pr-approve-file', from: code, look: true },
  { to: '.pr-approve.is-inline .pr-ap-inset:not(.pr-approve-file)', from: timeline, pick: '[data-yunui=agent-approval-row] pre', look: true },
  // Question cards
  { to: '.pr-ask-iqt', from: question, pick: 'h3', look: true },
  { to: '.pr-ask-opt', from: question, pick: 'fieldset div.rounded-xl', look: true },
  { to: '.pr-ask-opt input:not(:checked) + .pr-ask-tick', from: check(false), look: true },
  { to: '.pr-ask-opt input:checked + .pr-ask-tick', from: check(true), look: true },
  { to: '.pr-ask-tab:not([aria-selected="true"])', from: tabs, pick: '[role=tab][data-state=inactive]', look: true },
  { to: '.pr-ask-tab[aria-selected="true"]', from: tabs, pick: '[role=tab][data-state=active]', look: true },
  { to: '.pr-ask-chip', from: badge('default'), look: true },
  { to: '.pr-ask-input', from: h(Y.Input), pick: 'input', look: true },
  { to: '.pr-ask-actions .pp-ghost', from: btn('ghost'), look: true },
  { to: '.pr-ask-actions .pp-ink', from: question, pick: '.btn-primary', look: true },
];
