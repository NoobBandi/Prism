// UI strings for the 家園 view that are not (yet) in i18n.js (GPL-3.0-only).
// Reads the current language from i18n.js (read-only) and falls back to zh-TW.

import { getLang } from '../i18n.js';

const S = {
  'zh-TW': {
    feed: '餵食', play: '玩耍', pet: '摸摸', rest: '睡覺',
    hunger: '飽足', energy: '活力', happiness: '心情',
    rename: '幫牠改名',
    hint: '點一下小可愛',
    'mood.happy': '開心', 'mood.content': '滿足', 'mood.hungry': '肚子餓了',
    'mood.sleepy': '想睡覺', 'mood.sad': '有點悶', 'mood.playful': '想玩耍',
    'doing.sleep': '睡得正香', 'doing.eat': '吃東西中', 'doing.play': '玩得好開心', 'doing.pet': '好舒服～',
    'doing.inside': '在屋裡', 'doing.window': '在窗邊看風景', 'doing.swing': '盪鞦韆中', 'doing.bench': '坐在長椅上',
    'doing.dock': '在碼頭喝水', 'doing.porch': '坐在門廊台階', 'doing.sunbathe': '曬太陽中', 'doing.mail': '去拿信',
    'doing.butterfly': '在看蝴蝶', 'doing.fireflies': '在看螢火蟲', 'doing.shelter': '躲雨中', 'doing.peek': '躲在小屋後面',
    'doing.nuzzle': '撒嬌中',
    'trait.clawd': '活潑貪吃', 'trait.cat': '慵懶愛乾淨',
    close: '關閉',
    resetView: '重設視角',
  },
  en: {
    feed: 'Feed', play: 'Play', pet: 'Pet', rest: 'Sleep',
    hunger: 'Full', energy: 'Energy', happiness: 'Mood',
    rename: 'Rename',
    hint: 'Tap a pet',
    'mood.happy': 'Happy', 'mood.content': 'Content', 'mood.hungry': 'Hungry',
    'mood.sleepy': 'Sleepy', 'mood.sad': 'A bit blue', 'mood.playful': 'Playful',
    'doing.sleep': 'Fast asleep', 'doing.eat': 'Eating', 'doing.play': 'Playing', 'doing.pet': 'Purring~',
    'doing.inside': 'Indoors', 'doing.window': 'At the window', 'doing.swing': 'On the swing', 'doing.bench': 'On the bench',
    'doing.dock': 'Drinking at the dock', 'doing.porch': 'On the porch steps', 'doing.sunbathe': 'Sunbathing', 'doing.mail': 'Fetching the mail',
    'doing.butterfly': 'Watching butterflies', 'doing.fireflies': 'Watching fireflies', 'doing.shelter': 'Sheltering from the rain', 'doing.peek': 'Hiding behind the shed',
    'doing.nuzzle': 'Snuggling',
    'trait.clawd': 'Bouncy & always hungry', 'trait.cat': 'Lazy & tidy',
    close: 'Close',
    resetView: 'Reset view',
  },
};

export function gs(key) {
  let lang = 'zh-TW';
  try { lang = getLang() === 'en' ? 'en' : 'zh-TW'; } catch {}
  return S[lang][key] ?? S['zh-TW'][key] ?? key;
}
