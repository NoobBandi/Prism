// UI strings for the repo map (repo_map tool, [repo_map] settings). Merged into the main dictionaries by ../i18n.js.
export const zhTW = {
  // ── Conversation: tool cards ──
  'verb.repo_map': '專案地圖',

  // ── Settings › General ──
  'repomap.title': '專案地圖',
  'repomap.auto': '對話開始時附上專案地圖',
  'repomap.autoDesc': '在每個新對話的第一則訊息附上一份精簡的專案地圖：主要檔案和最常被用到的型別、函式，讓 Agent 不必逐一讀檔就知道東西在哪。地圖只在對話開始時做一次，不影響提示快取，約占 1,000 tokens。關掉後 Agent 仍可隨時查詢專案地圖。',
};

export const en = {
  'verb.repo_map': 'Map',

  'repomap.title': 'Repo map',
  'repomap.auto': 'Start conversations with a repo map',
  'repomap.autoDesc': 'Adds a compact map of the project to the first message of each new conversation: its main files and the types and functions used most, so the agent knows where things are without reading every file. The map is made once when the conversation starts, so it doesn’t break prompt caching; it takes about 1,000 tokens. With this off the agent can still ask for a map whenever it needs one.',
};
