// What YunUI's components say by themselves (`useT`), in the app's language. Words Prism hands a part come over these.
import { zh } from '../../kit/host.jsx';

const ZH = {
  'common.status': { info: '說明', success: '成功', warning: '警告', error: '錯誤', accent: '重要', neutral: '附註', loading: '載入中…', dismiss: '關閉' },
  'common.select': { placeholder: '請選擇', search: '搜尋…', clearSearch: '清除搜尋', noOptions: '沒有選項' },
  'common.combobox': { placeholder: '選擇或輸入…', creatableText: '使用「{value}」', noResults: '沒有符合的項目' },
  'common.thinking': { label: '思考', active: '進行中', inProgress: '思考中…' },
  common: { copy: '複製', copied: '已複製' },
  'components.confirmModal': { confirm: '確認', cancel: '取消', processing: '處理中…', failed: '發生錯誤，請再試一次。' },
  'components.modal': { close: '關閉', unsaved: '尚未儲存' },
};
const EN = {
  'common.status': { info: 'Information', success: 'Success', warning: 'Warning', error: 'Error', accent: 'Important', neutral: 'Note', loading: 'Loading…', dismiss: 'Dismiss' },
  'common.select': { placeholder: 'Select…', search: 'Search…', clearSearch: 'Clear', noOptions: 'No options' },
  'common.combobox': { placeholder: 'Select or type…', creatableText: 'Use “{value}”', noResults: 'No results' },
  'common.thinking': { label: 'Thinking', active: 'Live', inProgress: 'Thinking…' },
  common: { copy: 'Copy', copied: 'Copied' },
  'components.confirmModal': { confirm: 'Confirm', cancel: 'Cancel', processing: 'Processing…', failed: 'Something went wrong. Try again.' },
  'components.modal': { close: 'Close', unsaved: 'Unsaved' },
};

// One function per namespace and language, kept: a fresh one each draw would be a new effect dependency.
const made = new Map();
export function useT(namespace = '') {
  const lang = zh() ? ZH : EN;
  const key = `${zh()} ${namespace}`;
  if (!made.has(key)) made.set(key, (word, vars) => {
    const text = lang[namespace]?.[word] ?? word;
    return vars ? text.replace(/\{(\w+)\}/g, (all, name) => vars[name] ?? all) : text;
  });
  return made.get(key);
}

/** CommandOutput's words (a command's output, in a reply or in the workbench). */
export const output = () => (zh()
  ? { region: '指令輸出', running: '執行中', exit: (code) => `結束碼 ${code}`, stopped: '已停止', waiting: '尚無輸出', empty: '沒有輸出', showHidden: (n) => `顯示隱藏的 ${n} 行`, hideAgain: (n) => `收起 ${n} 行`, jump: '跳到最新', newLines: (n) => `${n} 行新輸出`, copy: '複製輸出', copied: '已複製', copyFailed: '複製失敗' }
  : { region: 'Command output', running: 'Running', exit: (code) => `Exit ${code}`, stopped: 'Stopped', waiting: 'No output yet', empty: 'No output', showHidden: (n) => `Show ${n} hidden lines`, hideAgain: (n) => `Hide ${n} lines`, jump: 'Jump to latest', newLines: (n) => `${n} new ${n === 1 ? 'line' : 'lines'}`, copy: 'Copy output', copied: 'Copied', copyFailed: 'Copy failed' });
