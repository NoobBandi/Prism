// The theme preview's bridge: fixed sample data in place of the engine, so the
// real app can be shown with a theme (theme-preview.js). Nothing leaves it.

const zh = () => new URLSearchParams(location.search).get('lang') !== 'en';
const say = (a, b) => (zh() ? a : b);

export const DIFF = `--- a/src/range.ts
+++ b/src/range.ts
@@ -1,4 +1,4 @@
 export function days(from: Date, to: Date) {
-  return (to.getTime() - from.getTime()) / 864e5;
+  return Math.round((to.getTime() - from.getTime()) / 864e5) + 1;
 }
`;

const reply = () => say(
  `改好了。\`days()\` 現在**包含頭尾兩天**，細節見[說明](https://example.com)。

| 輸入 | 之前 | 現在 |
| --- | --- | --- |
| 1/1 – 1/1 | 0 | 1 |
| 1/1 – 1/3 | 2 | 3 |

\`\`\`ts
// 一天是 864e5 毫秒
const n = days(start, end);
\`\`\`

> 夏令時間那天會差一小時，所以用四捨五入。`,
  `Done. \`days()\` now **counts both ends**; see [the notes](https://example.com).

| Input | Before | After |
| --- | --- | --- |
| 1/1 – 1/1 | 0 | 1 |
| 1/1 – 1/3 | 2 | 3 |

\`\`\`ts
// A day is 864e5 milliseconds
const n = days(start, end);
\`\`\`

> The day clocks change is an hour short, hence the rounding.`,
);

const thread = () => ({
  id: 'sample', title: say('修好日期範圍', 'Fix the date range'), provider: 'sample', model: 'sample-large', cwd: '/Users/you/project', effort: 'medium', mode: 'build',
  approval_policy: 'always_ask', created_at: '2026-01-05T09:00:00Z', updated_at: '2026-01-05T09:02:00Z', total_usage: null, context_tokens: 18000,
  plan: [
    { step: say('找出算錯的地方', 'Find the wrong count'), status: 'completed' },
    { step: say('修正並跑測試', 'Fix it and run the tests'), status: 'in_progress' },
    { step: say('更新說明', 'Update the docs'), status: 'pending' },
  ],
  file_changes: { edit: [{ path: 'src/range.ts', diff: DIFF, added: 1, removed: 1 }] },
  notices: [{ at: 99, kind: 'room', message: 'turns:Coder' }],
  messages: [
    { role: 'user', parts: [{ type: 'text', text: say('日期範圍少算一天，幫我修好。', 'The date range is one day short. Please fix it.') }] },
    { role: 'assistant', parts: [
      { type: 'reasoning', text: say('先讀檔案，再改。', 'Read the file first, then change it.') },
      { type: 'tool_call', id: 'read', name: 'read_file', arguments: { path: 'src/range.ts' } },
      { type: 'tool_call', id: 'edit', name: 'edit_file', arguments: { path: 'src/range.ts', old_string: 'a', new_string: 'b' } },
      { type: 'tool_call', id: 'test', name: 'shell', arguments: { command: 'npm test' } },
    ] },
    { role: 'user', parts: [
      { type: 'tool_result', call_id: 'read', content: 'export function days(from: Date, to: Date) {' },
      { type: 'tool_result', call_id: 'edit', content: 'ok' },
      { type: 'tool_result', call_id: 'test', content: '1 failing', is_error: true },
    ] },
    { role: 'assistant', parts: [{ type: 'text', text: reply() }] },
  ],
});

const summaries = () => [
  { id: 'sample', title: thread().title, cwd: '/Users/you/project', updated_at: new Date().toISOString(), model: 'sample-large', provider: 'sample' },
  { id: 'other', title: say('整理發佈說明', 'Tidy the release notes'), cwd: '/Users/you/project', updated_at: new Date(Date.now() - 60000).toISOString(), model: 'sample-large', provider: 'sample' },
];

const config = () => ({
  language: zh() ? 'zh-TW' : 'en', default_provider: 'sample', default_model: 'sample-large', default: { provider: 'sample', model: 'sample-large' }, effort: 'medium', mode: 'build',
  approval_policy: 'always_ask', auto_compact_threshold: 0.8, max_steps: 50, tool_output_limit: 16384,
  providers: { sample: { name: 'Sample', kind: 'openai_compat', base_url: 'https://example.com/v1', models: ['sample-large'], enabled_models: ['sample-large'] } },
  has_key: { sample: true }, key_source: { sample: 'config' }, runs_locally: { sample: false },
  shell: { allow: ['ls', 'git status'], deny: ['rm -rf /'], timeout_secs: 120 }, ssh_hosts: {},
});

const HOSTS = [{ id: 'staging', label: 'Staging web', target: 'deploy@staging', access: 'ask', production: true, facts: null, used_by: 0, status: { host: 'staging', state: 'idle' }, host: { label: 'Staging web', alias: 'staging', access: 'ask' } }];

const FOUND_HOSTS = [
  { alias: 'staging', already: true, file: '~/.ssh/config', hostname: '203.0.113.10', port: 22, proxy_jump: null, user: 'deploy' },
  { alias: 'bastion', already: false, file: '~/.ssh/config', hostname: 'bastion.example.com', port: 22, proxy_jump: null, user: 'ops' },
];

const skills = () => ({
  user_dir: '~/.prism/skills',
  roots: [['project', '~/project/.prism/skills'], ['user', '~/.prism/skills']],
  problems: [{ path: '~/.prism/skills/draft/SKILL.md', message: 'description is missing (it tells the model when to use the skill)' }],
  skills: [
    { name: 'release-notes', description: say('依專案格式，從 git 紀錄寫發佈說明。', 'Write release notes from the git log, in the project’s format.'), enabled: true, path: '~/project/.prism/skills/release-notes/SKILL.md', scope: 'project' },
    { name: 'pdf', description: say('讀取、填寫與合併 PDF。', 'Read, fill and merge PDF files.'), enabled: false, path: '~/.prism/skills/pdf/SKILL.md', scope: 'user' },
  ],
});

const servers = () => ({
  callback: 'http://127.0.0.1:14562/callback',
  servers: [
    { name: 'github', config: { command: 'npx', args: ['-y', 'server-github'], enabled: true }, status: { state: 'ready', server_name: 'github', server_version: '1.0.0', tools: [{ name: 'search_repositories', description: 'Search for repositories', enabled: true, read_only: true }, { name: 'create_issue', description: 'Create an issue', enabled: true, read_only: false }] } },
    { name: 'postgres', config: { command: 'uvx', args: ['mcp-server-postgres'], enabled: true }, status: { state: 'failed', error: 'command not found: uvx', tools: [] } },
    { name: 'docs', config: { url: 'https://example.com/mcp', enabled: false }, status: { state: 'disabled', tools: [] } },
  ],
});

const projects = () => [
  { id: 'range', name: say('日期工具', 'Date tools'), cwd: '/Users/you/project', description: say('處理日期範圍的小函式庫。', 'A small library for date ranges.'), instructions: '', created_at: '2026-01-02T09:00:00Z', ssh_hosts: ['staging'], pinned: true },
  { id: 'site', name: say('網站', 'Website'), cwd: '/Users/you/site', description: '', instructions: '', created_at: '2026-01-01T09:00:00Z', ssh_hosts: [], pinned: false },
];

const member = (id, name, title, color, permission) => ({ id, name, title, color, persona: '', provider: 'sample', model: 'sample-large', kind: 'agent', permission, can_assign: id === 'lead' });
const groups = () => [{
  id: 'team', name: say('網站小組', 'Site team'), description: say('一起改版網站。', 'Redesigns the site together.'), lead: 'lead', approval_policy: 'dangerous_only', reply: 'auto', folder: '/Users/you/project',
  budgets: { max_assignments: 500, max_steps: 5000, max_cost_usd: 5, max_minutes: 1440 }, created_at: '2026-01-02T09:00:00Z', updated_at: '2026-01-02T09:00:00Z',
  members: [member('lead', 'Lead', say('負責人', 'Lead'), 'blue', 'writer'), member('coder', 'Coder', say('工程師', 'Engineer'), 'green', 'writer'), member('review', 'Reviewer', say('審查', 'Reviewer'), 'rose', 'reader')],
}];

const works = () => ['sea', 'hill', 'city', 'tree'].map((id, i) => ({
  id, prompt: say(['海邊的清晨', '山坡上的小屋', '夜晚的城市', '一棵大樹'][i], ['Morning by the sea', 'A cabin on a hill', 'A city at night', 'One large tree'][i]), model: 'sample-image', session_id: 's', session_title: '',
  created_at: new Date(Date.now() - i * 40000000).toISOString(), images: [`${id}.png`], starred: i === 1 ? [`${id}.png`] : [], size: '1024*1024',
}));

/** `scene`: home has nothing yet, the others a conversation. */
export function sampleTransport(scene) {
  const empty = scene === 'home';
  const answers = {
    ping: () => ({ app_version: '0.0.0', mock: false }),
    get_config: config,
    list_models: () => [{ id: 'sample-large', provider_id: 'sample', name: 'Sample Large', context_window: 200000, supports_reasoning: true, supports_tools: true, reasoning: { levels: ['low', 'medium', 'high'] } }],
    list_threads: () => (empty ? [] : summaries()),
    get_thread: thread,
    model_info: () => ({ context_window: 200000 }),
    // The themes of the window that shows this one.
    list_themes: () => window.parent.__prismThemes || { themes: [], broken: [] },
    default_cwd: () => '/Users/you/project',
    git_head: () => ({ branch: 'main', root: '/Users/you/project', commit: null }),
    ssh_hosts: () => (empty ? [] : HOSTS),
    ssh_import_candidates: () => FOUND_HOSTS,
    list_skills: skills,
    found_skills: () => ({ skills: [{ app: 'Claude', name: 'weekly-report', description: say('寫每週進度報告。', 'Write the weekly report.'), path: '~/.claude/skills/weekly-report' }] }),
    mcp_list: servers,
    mcp_found: () => ({ servers: [{ app: 'Cursor', name: 'sentry', url: 'https://example.com/mcp', command: null, args: [] }] }),
    list_projects: () => (empty ? [] : projects()),
    list_groups: () => (empty ? [] : groups()),
    image_library: works,
    chatgpt_status: () => ({ accounts: [], signed_in: false, show_welcome: false }),
    persistent_list: () => ({ runs: [], needs_you: 0, paused: 0, resting: 0, working: 0, stopped: false }),
  };
  const lists = ['list_pins', 'image_sessions', 'image_models', 'video_models', 'background_list', 'provider_presets', 'list_agents', 'mcp_status'];
  const nothing = ['app_paths', 'set_presence', 'jobs_all'];
  return {
    kind: 'preview',
    // What has no sample is never answered: the page waits, as for a slow engine.
    call: (cmd) => (answers[cmd] ? Promise.resolve(answers[cmd]()) : lists.includes(cmd) ? Promise.resolve([]) : nothing.includes(cmd) ? Promise.resolve(null) : new Promise(() => {})),
  };
}
