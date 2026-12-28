// UI strings for the command sandbox. Merged into the main dictionaries by ../i18n.js.
export const zhTW = {
  // ── Settings › General ──
  'sandbox.title': '沙盒',
  'sandbox.sub': '限制 Agent 執行的指令能動到哪裡',
  'sandbox.enable': '在沙盒裡執行指令',
  'sandbox.enableDesc': '指令可以讀取任何檔案，但只能寫入這個對話的資料夾、暫存資料夾和建置工具的快取（cargo、npm、pip…）。指令被擋下時，Prism 會問你要不要在沙盒外重新執行，「全自動」時也會問；選「以後都允許」就不再問同一類指令。',
  'sandbox.network': '允許連上網路',
  'sandbox.networkDesc': '關掉後，指令只能連到這台電腦（localhost）。npm install、git fetch 這類指令需要網路。',
  'sandbox.outside': '在沙盒外執行的指令',
  'sandbox.outsideDesc': '你選過「以後都允許」的指令。所有對話和群組都直接在沙盒外執行，可以寫入任何地方。',
  'sandbox.remove': '移除 {c}',
  'sandbox.unavailable': '這個系統還不支援',
  'sandbox.unavailableDesc': '目前只有 macOS 有沙盒。在這台電腦上，指令會照常執行，由權限等級把關。',

  // ── Approval dialog ──
  'sandbox.qRerun': '要在沙盒外重新執行這個指令嗎？',
  'sandbox.blocked': '沙盒擋下了這個指令',
  'sandbox.rerunHint': '允許後，這個指令會在沙盒外再執行一次，可以寫入任何地方。',
  'sandbox.always': '以後都允許 {c}',
  'sandbox.and': '、',
  'sandbox.alwaysNote': '所有對話和群組都不再問，可以在設定 › 一般移除',
  'sandbox.alwaysFail': '沒能記住，只在這次對話有效：{e}',
};

export const en = {
  // ── Settings › General ──
  'sandbox.title': 'Sandbox',
  'sandbox.sub': 'Limits what the agent’s commands can touch',
  'sandbox.enable': 'Run commands in a sandbox',
  'sandbox.enableDesc': 'Commands can read any file but write only in this conversation’s folder, temp folders and build-tool caches (cargo, npm, pip…). When the sandbox stops a command, Prism asks whether to run it again outside the sandbox, in Full auto too; “Always allow” ends that for the same kind of command.',
  'sandbox.network': 'Allow network access',
  'sandbox.networkDesc': 'When off, commands can only reach this computer (localhost). Commands like npm install and git fetch need the network.',
  'sandbox.outside': 'Commands that run outside the sandbox',
  'sandbox.outsideDesc': 'The ones you chose “Always allow” for. In every chat and group they run outside the sandbox and can write anywhere.',
  'sandbox.remove': 'Remove {c}',
  'sandbox.unavailable': 'Not available on this system',
  'sandbox.unavailableDesc': 'Only macOS has a sandbox for now. On this computer commands run as usual, guarded by the approval level.',

  // ── Approval dialog ──
  'sandbox.qRerun': 'Run this command again outside the sandbox?',
  'sandbox.blocked': 'The sandbox stopped this command',
  'sandbox.rerunHint': 'If you allow it, the command runs once more outside the sandbox and can write anywhere.',
  'sandbox.always': 'Always allow {c}',
  'sandbox.and': ' and ',
  'sandbox.alwaysNote': 'Never asked again in any chat or group; remove it in Settings › General',
  'sandbox.alwaysFail': 'Could not be remembered, so it holds for this chat only: {e}',
};
