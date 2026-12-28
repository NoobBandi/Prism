// What app/ui/vendor/codemirror/codemirror.js exports. To rebuild it, in this folder:
//
//   npm ci --ignore-scripts && npm run build
//
// Everything comes from this one bundle: CodeMirror compares classes with instanceof, so a second
// copy of @codemirror/state on the page breaks every editor that meets it. For another name, export
// it here. After a version change, update package.json and THIRD_PARTY_NOTICES.md 3.4.

import { StreamLanguage } from '@codemirror/language';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { rust } from '@codemirror/lang-rust';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { cpp } from '@codemirror/lang-cpp';
import { java } from '@codemirror/lang-java';
import { go } from '@codemirror/lang-go';
import { sql } from '@codemirror/lang-sql';
import { xml } from '@codemirror/lang-xml';
import { yaml } from '@codemirror/lang-yaml';
import { php } from '@codemirror/lang-php';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { swift } from '@codemirror/legacy-modes/mode/swift';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { kotlin, csharp } from '@codemirror/legacy-modes/mode/clike';

export { Annotation, ChangeSet, Compartment, EditorSelection, EditorState, Facet, Prec, StateEffect, StateField, Transaction } from '@codemirror/state';
export {
  Decoration, EditorView, ViewPlugin, WidgetType, crosshairCursor, drawSelection, dropCursor, highlightActiveLine,
  highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection, tooltips,
} from '@codemirror/view';
export { defaultKeymap, history, historyKeymap, indentWithTab, redo, selectAll, undo } from '@codemirror/commands';
export {
  HighlightStyle, StreamLanguage, bracketMatching, ensureSyntaxTree, foldGutter, foldKeymap, indentOnInput, indentUnit,
  syntaxHighlighting, syntaxTree,
} from '@codemirror/language';
export { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
export { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, completionStatus, startCompletion } from '@codemirror/autocomplete';
export { markdown, markdownLanguage } from '@codemirror/lang-markdown';
export { tags } from '@lezer/highlight';

const legacy = (mode) => () => StreamLanguage.define(mode);

/** Languages of the workbench's file editor, by the ids app/ui/js/workbench.js uses. */
export const LANGS = {
  js: () => javascript(),
  jsx: () => javascript({ jsx: true }),
  ts: () => javascript({ typescript: true }),
  tsx: () => javascript({ typescript: true, jsx: true }),
  python: () => python(),
  rust: () => rust(),
  html: () => html(),
  vue: () => html(),
  css: () => css(),
  json: () => json(),
  markdown: () => markdown(),
  cpp: () => cpp(),
  java: () => java(),
  go: () => go(),
  sql: () => sql(),
  xml: () => xml(),
  yaml: () => yaml(),
  php: () => php(),
  shell: legacy(shell),
  toml: legacy(toml),
  dockerfile: legacy(dockerFile),
  swift: legacy(swift),
  ruby: legacy(ruby),
  lua: legacy(lua),
  kotlin: legacy(kotlin),
  csharp: legacy(csharp),
};
