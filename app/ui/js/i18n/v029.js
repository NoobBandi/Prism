// UI strings added in v0.2.9. Merged into the main dictionaries by ../i18n.js.
export const zhTW = {
  // ── Conversation list: session id ──
  'sidebar.copyId': '複製 Session ID',
  'sidebar.copiedId': '已複製 Session ID',
  'sidebar.copyPath': '複製對話紀錄檔路徑',
  'sidebar.copiedPath': '已複製對話紀錄檔路徑',
  'sidebar.open': '開啟對話',

  // ── No working folder ──
  'folder.none': '不指定資料夾',
  'folder.noneSub': '對話用自己的暫存資料夾',
  'folder.scratch': '暫存資料夾',
  'folder.scratchLabel': '這個對話沒有指定資料夾',
  'folder.scratchHint': 'Agent 建立的檔案放在這個對話專用的暫存資料夾，刪除對話時會一起刪除。',

  // ── Workbench: Markdown preview ──
  'wb.mdPreview': '預覽',
  'wb.mdSource': '原始碼',
  'wb.mdToggle': '切換預覽與原始碼',
  'wb.mdImageMissing': '找不到圖片：{p}',

  // ── Settings dialog ──
  'settings.search': '搜尋設定',
  'settings.noMatch': '找不到「{q}」',
  'settings.close': '關閉設定',
  'settings.docs': '說明文件',
  'settings.issues': '回報問題',

  // ── Settings › About ──
  'about.info': '資訊',
  'about.source': '原始碼',
  'about.data': '資料位置',
  'about.dataDesc': '設定、對話紀錄、技能與 checkpoints',
  'about.reveal': '打開資料夾',
  'about.logs': '記錄檔',
  'tool.exit': '結束碼 {n}',
  'tool.exitTitle': '指令跑完了，結束碼是 {n}（例如 grep 沒找到東西、測試沒過）',
  'about.logsDesc': '警告與錯誤（prism.log），排查問題時看這裡',
  'about.releases': '版本紀錄',
};

export const en = {
  'sidebar.copyId': 'Copy session ID',
  'sidebar.copiedId': 'Session ID copied',
  'sidebar.copyPath': 'Copy transcript file path',
  'sidebar.copiedPath': 'Transcript file path copied',
  'sidebar.open': 'Open conversation',

  'folder.none': 'No folder',
  'folder.noneSub': 'Uses its own scratch folder',
  'folder.scratch': 'Scratch folder',
  'folder.scratchLabel': 'This conversation has no folder',
  'folder.scratchHint': 'Files the agent makes go in a scratch folder of its own, deleted together with the conversation.',

  'wb.mdPreview': 'Preview',
  'wb.mdSource': 'Source',
  'wb.mdToggle': 'Switch between preview and source',
  'wb.mdImageMissing': 'Image not found: {p}',

  'settings.search': 'Search settings',
  'settings.noMatch': 'Nothing matches “{q}”',
  'settings.close': 'Close settings',
  'settings.docs': 'Documentation',
  'settings.issues': 'Report an issue',

  'about.info': 'Details',
  'about.source': 'Source code',
  'about.data': 'Data folder',
  'about.dataDesc': 'Settings, conversations, skills and checkpoints',
  'about.reveal': 'Show folder',
  'about.logs': 'Logs',
  'tool.exit': 'exit {n}',
  'tool.exitTitle': 'The command ran and exited with code {n} (grep found nothing, a test failed …)',
  'about.logsDesc': 'Warnings and errors (prism.log), for tracking down problems',
  'about.releases': 'Release notes',
};
