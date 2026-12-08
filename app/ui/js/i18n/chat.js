// UI strings for the v0.2.0 chat work (plan §3.8): auto-follow, collapsed
// thinking / tools and file attachments. Merged into the main dictionaries by
// ../i18n.js; keys here override nothing that already exists there.
export const zhTW = {
  // ── Attachments: composer chips, the drop veil, the vision notice ──
  'att.add': '附加檔案',
  'att.addHint': '附加圖片、文字／程式碼檔、PDF 或 Word（也能拖放或貼上）',
  'att.drop': '放這裡附加檔案',
  'att.tooMany': '一次最多附加 {n} 個檔案',
  'att.remove': '移除',
  'att.text': '文字',
  'att.pages': '{n} 頁',
  'att.truncated': '已截斷',
  'att.truncTip': '檔案太大，只帶了前 {n} 個字元',
  'att.truncNote': '[… 已截斷：只帶前 {n} 個字元，檔案共 {total} 個字元]',
  'att.reading': '讀取中…',
  'att.extracting': '抽出文字中…',
  'att.noVisionTip': '目前的模型看不到圖片',
  'att.visionNo': '{model} 不支援圖片',
  'att.visionAsk': '有 {n} 張圖片。改用能看圖片的模型，還是只送文字？',
  'att.visionOnly': '有 {n} 張圖片，但目前的模型看不到。',
  'att.visionUnknown': '不確定 {model} 能不能看圖片',
  'att.pickModel': '換模型',
  'att.sendWithout': '只送文字',
  'att.sendAnyway': '照樣送出',
  'att.err.no_text': '這份檔案沒有文字可抽出（可能是掃描檔）',
  'att.err.too_large': '檔案太大，無法附加',
  'att.err.bad_file': '檔案損壞，或副檔名和內容不符',
  'att.err.unsupported': '不支援這種檔案',
  'att.err.encrypted': '這個檔案有密碼保護，讀不了',
  'att.err.not_found': '找不到檔案',
  'att.err.read_failed': '檔案讀取失敗',
  'att.err.doc_legacy': '不支援舊版 Word（.doc），請另存為 .docx',

  // ── Auto-follow and collapsed runs ──
  'chat.jumpNew': '{n} 則新內容',
  'think.live': '思考中 · {n} 秒',
};

export const en = {
  // ── Attachments: composer chips, the drop veil, the vision notice ──
  'att.add': 'Attach files',
  'att.addHint': 'Attach images, text / code files, PDFs or Word docs (drag-drop and paste work too)',
  'att.drop': 'Drop files here',
  'att.tooMany': 'Up to {n} files at a time',
  'att.remove': 'Remove',
  'att.text': 'Text',
  'att.pages': '{n} pages',
  'att.truncated': 'truncated',
  'att.truncTip': 'File too large — only the first {n} characters are included',
  'att.truncNote': '[… truncated: first {n} of {total} characters]',
  'att.reading': 'reading…',
  'att.extracting': 'extracting text…',
  'att.noVisionTip': 'The current model cannot see images',
  'att.visionNo': "{model} doesn't support images",
  'att.visionAsk': '{n} image(s). Use a model that can see them, or send text only?',
  'att.visionOnly': '{n} image(s), but the current model cannot see them.',
  'att.visionUnknown': "It's unknown whether {model} can see images",
  'att.pickModel': 'Pick a model',
  'att.sendWithout': 'Send text only',
  'att.sendAnyway': 'Send anyway',
  'att.err.no_text': 'This document has no text to extract (it may be scanned)',
  'att.err.too_large': 'The file is too large to attach',
  'att.err.bad_file': 'The file is corrupt, or its extension does not match',
  'att.err.unsupported': 'That file type is not supported',
  'att.err.encrypted': 'This file is password-protected',
  'att.err.not_found': 'The file could not be found',
  'att.err.read_failed': 'The file could not be read',
  'att.err.doc_legacy': 'Old Word (.doc) files are not supported; save it as .docx',

  // ── Auto-follow and collapsed runs ──
  'chat.jumpNew': '{n} new',
  'think.live': 'Thinking · {n}s',
};
