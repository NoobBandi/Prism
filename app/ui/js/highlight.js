// Lightweight syntax highlighting for code blocks (no dependencies).
// Coverage over precision: one tokenizer handles the C family (JS/TS, Go,
// Rust, Java, C/C++, C#, Swift, Kotlin, PHP), Python, shell, JSON/YAML/TOML,
// SQL, CSS and HTML well enough for chat answers. Output is escaped HTML,
// split into one <span class="pr-ln"> per line (spans never cross lines),
// and coloured with Prism's spectral stops via .tk-* classes in chat.css.

import { esc } from './util.js';

const LANG_ALIAS = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  py: 'python', rb: 'ruby', rs: 'rust', golang: 'go', kt: 'kotlin', cs: 'csharp',
  sh: 'shell', bash: 'shell', zsh: 'shell', console: 'shell', shellscript: 'shell', ps1: 'shell', powershell: 'shell',
  yml: 'yaml', md: 'markdown', htm: 'html', xml: 'html', svg: 'html', vue: 'html',
  'c++': 'cpp', cc: 'cpp', h: 'c', hpp: 'cpp', patch: 'diff', plaintext: 'text', txt: 'text', '': 'text',
};

const LANG_NAME = {
  javascript: 'JavaScript', typescript: 'TypeScript', python: 'Python', ruby: 'Ruby', rust: 'Rust', go: 'Go',
  java: 'Java', kotlin: 'Kotlin', swift: 'Swift', c: 'C', cpp: 'C++', csharp: 'C#', php: 'PHP',
  shell: 'Shell', json: 'JSON', yaml: 'YAML', toml: 'TOML', sql: 'SQL', css: 'CSS', scss: 'SCSS',
  html: 'HTML', markdown: 'Markdown', diff: 'Diff', text: 'Text', dockerfile: 'Dockerfile', makefile: 'Makefile',
};

export function normLang(lang) {
  const l = String(lang || '').toLowerCase();
  return LANG_ALIAS[l] || l || 'text';
}

export function langName(lang) {
  const l = normLang(lang);
  return LANG_NAME[l] || l.charAt(0).toUpperCase() + l.slice(1);
}

const KW = {
  c: 'auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while include define ifdef ifndef endif',
  javascript: 'as async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield',
  typescript: 'abstract any as asserts async await boolean break case catch class const constructor continue declare default delete do else enum export extends finally for from function get if implements import in infer instanceof interface is keyof let module namespace never new number object of private protected public readonly return satisfies set static string super switch symbol this throw try type typeof unique unknown var void while with yield',
  go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var string int int64 int32 uint byte rune bool error float64 any',
  rust: 'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while i32 i64 u8 u32 u64 usize f64 bool str String Vec Option Result Some Ok Err',
  java: 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new package private protected public return short static super switch synchronized this throw throws try void volatile while var record',
  kotlin: 'as break class continue do else false for fun if in interface is null object package return super this throw true try typealias val var when while data sealed override open private public internal suspend',
  swift: 'as break case class continue default defer do else enum extension fallthrough for func guard if import in init inout internal is let nil private protocol public return self static struct super switch throw throws try var where while async await',
  csharp: 'abstract as async await base bool break case catch class const continue decimal default delegate do double else enum event explicit extern finally fixed float for foreach if implicit in int interface internal is lock long namespace new object operator out override params private protected public readonly ref return sealed short static string struct switch this throw try typeof uint ulong using var virtual void while',
  php: 'abstract and array as break case catch class clone const continue declare default do echo else elseif empty endif extends final finally fn for foreach function global if implements include interface isset list match namespace new or private protected public require return static switch throw trait try unset use var while yield',
  python: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield self cls print',
  ruby: 'alias and begin break case class def defined do else elsif end ensure for if in module next not or redo rescue retry return self super then undef unless until when while yield require attr_accessor puts',
  shell: 'if then else elif fi for while until do done case esac in function return local export source alias echo cd sudo set unset exit',
  sql: 'select from where and or not insert into values update set delete create table drop alter add primary key foreign references join left right inner outer on as group by order having limit offset distinct union all index view case when then else end is null like in between exists count sum avg min max',
  css: 'important media supports keyframes import from to',
};
KW.cpp = `${KW.c} class namespace template typename public private protected virtual override new delete this using try catch throw nullptr auto bool true false std`;
KW.scss = KW.css;
const LITERALS = new Set(['true', 'false', 'null', 'nil', 'None', 'True', 'False', 'undefined', 'NaN', 'Infinity', 'iota']);

const kwCache = new Map();
function kwSet(lang) {
  if (!kwCache.has(lang)) kwCache.set(lang, new Set((KW[lang] || '').split(/\s+/).filter(Boolean)));
  return kwCache.get(lang);
}

const HASH_COMMENT = new Set(['python', 'ruby', 'shell', 'yaml', 'toml', 'dockerfile', 'makefile']);
const SLASH_COMMENT = new Set(['c', 'cpp', 'csharp', 'java', 'javascript', 'typescript', 'go', 'rust', 'swift', 'kotlin', 'php', 'scss', 'json']);

function tokenRegex(lang) {
  const parts = [];
  if (lang === 'html' || lang === 'markdown') parts.push('<!--[\\s\\S]*?-->');
  if (SLASH_COMMENT.has(lang) || lang === 'css') parts.push('\\/\\*[\\s\\S]*?(?:\\*\\/|$)');
  if (SLASH_COMMENT.has(lang)) parts.push('\\/\\/[^\\n]*');
  if (HASH_COMMENT.has(lang) || lang === 'php') parts.push('#[^\\n]*');
  if (lang === 'sql') parts.push('--[^\\n]*');
  if (lang === 'python') parts.push('"""[\\s\\S]*?(?:"""|$)', "'''[\\s\\S]*?(?:'''|$)");
  parts.push('"(?:\\\\.|[^"\\\\\\n])*"?', "'(?:\\\\.|[^'\\\\\\n])*'?");
  if (['javascript', 'typescript', 'go', 'shell', 'kotlin'].includes(lang)) parts.push('`[^`]*`?');
  parts.push('\\b(?:0[xX][\\da-fA-F_]+|\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)(?:[A-Za-z_]\\w*)?\\b');
  if (lang === 'shell') parts.push('\\$\\{?[A-Za-z_][\\w]*\\}?', '(?<=^|\\s)--?[A-Za-z][\\w-]*');
  if (lang === 'html') parts.push('<\\/?[A-Za-z][\\w-]*', '\\/?>');
  if (lang === 'css' || lang === 'scss') parts.push('[.#][A-Za-z_-][\\w-]*', '[a-z-]+(?=\\s*:)');
  parts.push('@[A-Za-z_][\\w]*', '[A-Za-z_$][\\w$]*');
  try {
    return new RegExp(parts.join('|'), 'gm');
  } catch {
    // Engines without lookbehind: drop the flag rule.
    return new RegExp(parts.filter((x) => !x.startsWith('(?<=')).join('|'), 'gm');
  }
}
const reCache = new Map();

function classify(tok, lang, src, end) {
  const c = tok[0];
  if (tok.startsWith('//') || tok.startsWith('/*') || tok.startsWith('<!--') || (c === '#' && (HASH_COMMENT.has(lang) || lang === 'php')) || (lang === 'sql' && tok.startsWith('--'))) return 'c';
  if (c === '"' || c === "'" || c === '`') {
    if ((lang === 'json' || lang === 'yaml' || lang === 'toml') && /^\s*:/.test(src.slice(end, end + 4))) return 'p';
    return 's';
  }
  if (/^\d/.test(tok)) return 'n';
  if (c === '$' && lang === 'shell') return 'v';
  if (c === '-' && lang === 'shell') return 'a';
  if (c === '<' || (c === '/' && tok.endsWith('>')) || tok === '>') return 'k';
  if (c === '@') return 'd';
  if ((lang === 'css' || lang === 'scss') && (c === '.' || c === '#')) return 'f';
  if ((lang === 'css' || lang === 'scss') && /^[a-z-]+$/.test(tok) && /^\s*:/.test(src.slice(end, end + 3))) return 'p';
  if (LITERALS.has(tok)) return 'n';
  const kws = kwSet(lang);
  if (kws.has(tok) || (lang === 'sql' && kws.has(tok.toLowerCase()))) return 'k';
  if (lang === 'shell') {
    // first word of a command line reads as the command
    const lineStart = src.lastIndexOf('\n', end - tok.length - 1) + 1;
    if (!src.slice(lineStart, end - tok.length).trim().replace(/^\$\s*/, '')) return 'f';
    return '';
  }
  if (/^\s*\(/.test(src.slice(end, end + 3))) return 'f';
  if ((lang === 'yaml' || lang === 'toml') && /^\s*[:=]/.test(src.slice(end, end + 3))) return 'p';
  if (/^[A-Z][A-Za-z0-9_]*$/.test(tok) && tok.length > 1 && !['python', 'shell', 'sql'].includes(lang)) return 't';
  return '';
}

/** Tokens as [{ cls, text }] covering `src` completely. */
function tokenize(src, lang) {
  if (lang === 'text' || lang === 'markdown' || !src) return [{ cls: '', text: src }];
  if (!reCache.has(lang)) reCache.set(lang, tokenRegex(lang));
  const re = reCache.get(lang);
  re.lastIndex = 0;
  const out = [];
  let last = 0;
  for (const m of src.matchAll(re)) {
    const tok = m[0];
    if (!tok) continue;
    if (m.index > last) out.push({ cls: '', text: src.slice(last, m.index) });
    out.push({ cls: classify(tok, lang, src, m.index + tok.length), text: tok });
    last = m.index + tok.length;
  }
  if (last < src.length) out.push({ cls: '', text: src.slice(last) });
  return out;
}

/** Highlighted HTML, one `.pr-ln` per source line. Diffs get row kinds. */
export function highlightLines(src, lang) {
  const l = normLang(lang);
  const text = String(src || '').replace(/\n$/, '');
  if (l === 'diff') {
    return text.split('\n').map((line) => {
      const kind = /^(\+\+\+|---)\s/.test(line) ? 'meta' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : line.startsWith('@@') ? 'hunk' : '';
      return `<span class="pr-ln"${kind ? ` data-diff="${kind}"` : ''}>${esc(line) || ' '}</span>`;
    });
  }
  const lines = [''];
  for (const { cls, text: t } of tokenize(text, l)) {
    const pieces = t.split('\n');
    pieces.forEach((p, i) => {
      if (i > 0) lines.push('');
      if (p) lines[lines.length - 1] += cls ? `<span class="tk-${cls}">${esc(p)}</span>` : esc(p);
    });
  }
  return lines.map((h) => `<span class="pr-ln">${h || ' '}</span>`);
}
