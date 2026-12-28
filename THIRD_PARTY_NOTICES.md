# Third-Party Notices

Prism is licensed under the **GNU General Public License v3.0 only** (see `LICENSE`).
This file lists third-party code copied into this repository. Design ideas taken from
other projects without copying code are credited in the project plan, not here.

---

## 1. Obsidian Prism (GPL-3.0-only) — UI fork source

- **Project**: Obsidian Prism (黑曜棱镜)
- **Author**: RMvdesi
- **Source**: <https://github.com/RMvdesi/obsidian-prism>
- **Copyright**: Copyright (C) 2026 RMvdesi and Obsidian Prism contributors
- **License**: GPL-3.0-only, with the attribution and non-endorsement conditions of its
  `NOTICE` file (GPL-3.0 §7(b)/(c)). Prism is an independent project and is **not**
  endorsed by RMvdesi or the Obsidian Prism project. Attribution is also shown in the app
  under Settings → About.
- **Preserved upstream notices**: Obsidian Prism's `NOTICE` and `THIRD_PARTY_NOTICES.md` are
  kept verbatim in `licenses/obsidian-prism/` (taken at upstream commit `f9294d6bb617`).
  See also the root `NOTICE`.

Files copied **unmodified** (only a header comment added, 2026-11-28):

| Path in this repo | Upstream path |
| --- | --- |
| `app/ui/styles/prism/v2-tokens.css` | `workbench/styles/v2-tokens.css` |
| `app/ui/styles/prism/v2-components.css` | `workbench/styles/v2-components.css` |
| `app/ui/vendor/prism/vial-core.js` | `vial-core.js` |
| `app/ui/vendor/prism/dual-mascot-rig.js` | `dual-mascot-rig.js` |
| `app/ui/vendor/prism/motion-engine.js` | `motion-engine.js` |
| `app/ui/vendor/prism/animated-icons.js` | `animated-icons.js` |
| `app/ui/vendor/prism/ripple-core.js` | `ripple-core.js` |
| `app/ui/vendor/prism/effort-slider.js` | `vendor/effort-slider/upstream-client.js` (see §2) |

Files **adapted** from Obsidian Prism (modified 2026-11-28 to 2026-12-26; each file's header
says so):

| Path in this repo | Derived from |
| --- | --- |
| `app/ui/js/ripple.js` | `workbench/app.js` (`mountRipples`, `getRipplePalette`) |
| `app/ui/js/vial.js` | `workbench/app.js` (`buildDashboardPanelHtml`, `mountVials`) |
| `app/ui/js/effort.js` | `workbench/app.js` (`mountEffortSliders` seat adapter) |
| `app/ui/js/sidebar.js`, `chat.js`, `composer.js`, `index.html` | DOM structure / class names of `workbench/app.js` (`buildSidebarHtml`, `buildChatStreamHtml`, `buildComposerHtml`, `buildSingleStageHtml`) |
| `app/ui/js/picker.js`, `app/ui/styles/app.css` (picker section) | visual language of `vendor/periodic-picker/` (rewritten, no code copied verbatim) |

## 2. Upstream components absorbed by Obsidian Prism (MIT, GPL-3.0 compatible)

### 2.1 antigravity-Codex-Claude-effort-slider
- **Repository**: <https://github.com/LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider>
- **Copyright**: Copyright (c) 2026 月上寒 (LLYSH-HANNARI)
- **License**: MIT
- **Used in**: `app/ui/vendor/prism/effort-slider.js` (via Obsidian Prism `vendor/effort-slider/`).

### 2.2 agy-claude-style
- **Repository**: <https://github.com/0DNANCY/agy-claude-style>
- **Copyright**: Copyright (c) 2026 0DNANCY
- **License**: MIT
- **Used in**: per Obsidian Prism's notices, the optical theme foundation, spring
  choreography, glyph ripple field and pixel mascot rig foundation that are part of the
  files listed in §1 (`v2-*.css`, `motion-engine.js`, `ripple-core.js`, `dual-mascot-rig.js`).

### 2.3 dsh-TUI (Deepy mascot)
- **Repository**: <https://github.com/wp3171216237/dsh-TUI>
- **Copyright**: Copyright (c) 2026 chimney (@wp3171216237)
- **License**: MIT
- **Used in**: per Obsidian Prism's notices, the silhouette, palette and water-spout concept
  of the Deepy pixel whale in `app/ui/vendor/prism/dual-mascot-rig.js`.

### 2.4 antigrative-dashboard (AG Pulse) v0.9.1
- **Repository**: <https://github.com/ATtacK030130/antigrative-dashboard>
- **Copyright**: Copyright (c) 2026 AG Pulse contributors
- **License**: MIT
- **Used in**: Obsidian Prism's `vendor/pulse-dashboard/` was **not** copied into Prism. It is
  listed because `app/ui/js/vial.js` adapts the layout of Obsidian Prism's dashboard panel,
  which Obsidian Prism built on top of AG Pulse.

```text
MIT License

Copyright (c) 2026 0DNANCY (agy-claude-style)
Copyright (c) 2026 月上寒 / LLYSH-HANNARI (antigravity-Codex-Claude-effort-slider)
Copyright (c) 2026 chimney / @wp3171216237 (dsh-TUI)
Copyright (c) 2026 AG Pulse contributors (antigrative-dashboard)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 3. Vendored JavaScript libraries

### 3.1 marked 18.3.0
- **Repository**: <https://github.com/markedjs/marked>
- **Copyright**: Copyright (c) 2018-2026, MarkedJS; Copyright (c) 2011-2018, Christopher Jeffrey
- **License**: MIT — full text in `app/ui/vendor/marked/LICENSE`
- **Used in**: `app/ui/vendor/marked/marked.esm.js` (unmodified)

### 3.2 DOMPurify 3.5.0
- **Repository**: <https://github.com/cure53/DOMPurify>
- **Copyright**: Copyright (c) Cure53 and other contributors
- **License**: Apache-2.0 or MPL-2.0 (dual) — full text in `app/ui/vendor/dompurify/LICENSE`
- **Used in**: `app/ui/vendor/dompurify/purify.es.mjs` (unmodified)

### 3.3 LobeHub Icons (static SVG) 1.106.0
- **Repository**: <https://github.com/lobehub/lobe-icons> (npm `@lobehub/icons-static-svg`)
- **Copyright**: Copyright (c) LobeHub
- **License**: MIT
- **Used in**: `app/ui/js/logos.js` — SVG path data of 18 model-family logos (Qwen, DeepSeek,
  Zhipu, Alibaba Cloud, OpenAI, Claude, Gemini, Grok, Mistral, Meta, Kimi, MiniMax, Doubao,
  Hunyuan, Yi, StepFun, Ollama, Cohere), with `<title>` removed and gradient ids renamed.
  The logos are trademarks of their respective owners and are shown only to identify the
  model family in use.

### 3.3a Service logos (gilbarbara/logos and Devicon)
- **Repositories**: <https://github.com/gilbarbara/logos> (CC0-1.0) and
  <https://github.com/devicons/devicon> (MIT, Copyright (c) 2015 konpa)
- **Used in**: `app/ui/js/connector-logos.js` — SVG path data of the logos on Settings ›
  Connectors (Notion, GitHub, Linear, Atlassian, Supabase, Sentry, Cloudflare and Hugging Face
  from gilbarbara/logos; Canva from Devicon), taken through Iconify. Near-black fills follow the
  text colour so that they show in both themes. The logos are trademarks of their respective
  owners and are shown only to identify the service.

### 3.4 CodeMirror 6 (view 6.44.5, state 6.7.6)
- **Repository**: <https://github.com/codemirror/dev> (npm `@codemirror/*`, `@lezer/*`)
- **Copyright**: Copyright (C) 2018-2021 by Marijn Haverbeke and others
- **License**: MIT — full text in `app/ui/vendor/codemirror/LICENSE`
- **Used in**: `app/ui/vendor/codemirror/codemirror.js` — an unmodified esbuild bundle (ES module) of
  `@codemirror/{state,view,commands,language,search,autocomplete,lint,legacy-modes,streamparser}`, the
  `@codemirror/lang-*` packages (JavaScript, JSON, CSS, HTML, Markdown, Python, Rust, C/C++, Java,
  Go, PHP, SQL, XML, YAML), their `@lezer/*` grammars, and their MIT dependencies
  (`style-mod`, `w3c-keyname`, `crelt`, `@marijn/find-cluster-break`). Powers the workbench
  file editor (`app/ui/js/workbench.js`) and the note editor (`app/ui/js/docs/`). Exact versions
  and the build: `scripts/vendor-codemirror/` (rebuilt 2026-12-25).

### 3.5 PDF.js 6.5.438 (legacy build)
- **Repository**: <https://github.com/mozilla/pdf.js> (npm `pdfjs-dist`)
- **Copyright**: Copyright Mozilla Foundation and contributors
- **License**: Apache-2.0 — full text in `app/ui/vendor/pdfjs/LICENSE`
- **Used in**: `app/ui/vendor/pdfjs/` — unmodified `legacy/build/pdf.min.mjs` and
  `pdf.worker.min.mjs`, the `cmaps/` (CJK and other character maps) and `standard_fonts/`
  folders, and the image decoders in `wasm/`: `openjpeg.wasm` (OpenJPEG, BSD-2-Clause),
  `jbig2.wasm` (from PDFium, BSD-3-Clause) and `qcms_bg.wasm` (qcms, MIT), each with its
  license file next to it. Loaded only when a PDF is opened in the workbench
  (`app/ui/js/docview.js`). The standard fonts carry their own licenses
  (`standard_fonts/LICENSE_FOXIT`, `LICENSE_LIBERATION`).

### 3.6 KaTeX 0.19.1
- **Repository**: <https://github.com/KaTeX/KaTeX> (npm `katex`)
- **Copyright**: Copyright (c) 2013-2020 Khan Academy and other contributors
- **License**: MIT — full text in `app/ui/vendor/katex/LICENSE`
- **Used in**: `app/ui/vendor/katex/` — unmodified `dist/katex.mjs` and the `.woff2` files of
  `dist/fonts/`; `katex.min.css` is `dist/katex.min.css` with the `.woff` / `.ttf` font
  fallbacks removed from its `@font-face` rules (2026-12-10). Renders math in chat messages
  (`app/ui/js/math.js`). The KaTeX fonts are under the same MIT license.

### 3.7 opencc-js 1.4.2 (with OpenCC dictionary data)
- **Repository**: <https://github.com/nk2028/opencc-js> (npm `opencc-js` by the nk2028 Project;
  tarball `opencc-js-1.4.2.tgz`, integrity
  `sha512-EdcspgdROiCCZDM+jZR6Pa670xW+EW2QhctPBQ8gRjg6lrx4IHEl+2s+kt5izk/TkxVRgdWuFgaGkaEdIUfdaw==`)
- **Copyright**: Copyright (c) 2020-2021 The nk2028 Project
- **License**: the code is MIT — full text in `app/ui/vendor/opencc/LICENSE`; the dictionary
  data is generated from `opencc-data` (OpenCC, <https://github.com/BYVoid/OpenCC>) and is
  under the Apache License 2.0 — full text in `app/ui/vendor/opencc/LICENSE-Apache-2.0.txt`,
  with the package's own `THIRD_PARTY_LICENSES.md` next to it
- **Used in**: `app/ui/vendor/opencc/` — unmodified `dist/esm-lib/core.js` and only the seven
  `dist/esm-lib/dict/*.js` files the s2twp conversion uses (CJK_Compatibility_Ideographs,
  STPhrases, STPhrases_GeneratedFromRegionalPhrases, STCharacters, TWPhrases,
  TWVariantsPhrases, TWVariants; ≈1.1 MB). `app/ui/js/opencc-s2twp.js` (Prism's) builds the
  s2twp converter from them, following opencc-js's own `s2twp` configuration; it is loaded
  only when a Simplified Chinese reply is shown with 「把簡體中文回覆顯示為台灣繁體」 on
  (`app/ui/js/zh.js`).

### 3.8 shadcn/ui, and what its components are made of
- **Repository**: <https://github.com/shadcn-ui/ui>; components as its command line adds them,
  in `app/themes/shadcn/components`
- **Copyright**: Copyright (c) 2023 shadcn
- **License**: MIT — full text in `app/ui/themes/shadcn/LICENSES.txt`, under `cn`
- **Used in**: `app/ui/themes/shadcn/`, generated by `app/themes/shadcn`: `parts.js` (bundled with
  React, Radix UI, Floating UI, Lucide, Sonner and the small packages they need) and `theme.css`.
  Every package, its version and its license are in `app/ui/themes/shadcn/LICENSES.txt`. Loaded
  only while the shadcn/ui theme is on.

### 3.9 HeroUI 3.2.9, and what its components are made of
- **Repository**: <https://github.com/heroui-inc/heroui> (npm `@heroui/react`, `@heroui/styles`)
- **License**: Apache-2.0
- **Used in**: `app/ui/themes/heroui/`, generated by `app/themes/heroui`: `parts.js` (bundled with
  React, React Aria, Gravity UI's icons and the small packages they need) and `theme.css`. Every
  package, its version and its license are in `app/ui/themes/heroui/LICENSES.txt`. Loaded only
  while the HeroUI theme is on.

### 3.10 Once UI 3.8.0, and what its components are made of
- **Repository**: <https://github.com/once-ui-system/core> (npm `@once-ui-system/core`)
- **Copyright**: Copyright (c) 2024-2026 Dopler
- **License**: MIT
- **Used in**: `app/ui/themes/once-ui/`, generated by `app/themes/once-ui`: `parts.js` (bundled with
  React and the small packages it needs) and `theme.css`. Every package, its version and its
  license are in `app/ui/themes/once-ui/LICENSES.txt`. Loaded only while the Once UI theme is on.

### 3.11 YunUI, and what its components are made of
- **Repository**: <https://github.com/YuhuanStudio/YunUI>, at the commit in
  `app/themes/yunui/package.json`
- **License**: Apache-2.0
- **Used in**: `app/ui/themes/yunui/`, generated by `app/themes/yunui`: `*.gen.css` (styles
  taken from its components, compiled with Tailwind CSS) and `parts.js` (the components
  themselves, bundled with React, Radix UI, Floating UI, Lucide, Sonner and the small packages
  they need: MIT, ISC and 0BSD). Every package, its version and the full text of its license are
  in `app/ui/themes/yunui/LICENSES.txt`. Loaded only while the YunUI theme is on.
- **Pictures of models and providers** (`app/ui/themes/yunui/icons/`), as YunUI ships them.
  Most come from LobeHub's icons (<https://github.com/lobehub/lobe-icons>, MIT, Copyright (c) 2023 LobeHub). Others
  come from models.dev (<https://github.com/anomalyco/models.dev>, MIT, Copyright (c) 2025 models.dev), Simple Icons
  (<https://github.com/simple-icons/simple-icons>, CC0-1.0), a few were redrawn by YunUI, and the rest are the brand's
  own picture, from its page on Hugging Face or its site; YunUI lists each with its source in
  `scripts/extra-icons.json` and `scripts/replaced-icons.json`. All of them are trademarks of their respective owners
  and are shown only to identify the model or provider in use.

  The MIT licence of LobeHub's icons and of models.dev:

  > Permission is hereby granted, free of charge, to any person obtaining a copy
  > of this software and associated documentation files (the "Software"), to deal
  > in the Software without restriction, including without limitation the rights
  > to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
  > copies of the Software, and to permit persons to whom the Software is
  > furnished to do so, subject to the following conditions:
  >
  > The above copyright notice and this permission notice shall be included in all
  > copies or substantial portions of the Software.
  >
  > THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
  > IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
  > FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
  > AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
  > LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
  > OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
  > SOFTWARE.

## 4. OpenAI Codex (Apache-2.0, GPL-3.0 compatible)

- **Repository**: <https://github.com/openai/codex> (taken at commit `c618b1008b55`, 2026-12-15)
- **Copyright**: Copyright 2025 OpenAI
- **License**: Apache License 2.0 — full text and Codex's `NOTICE` kept in
  `licenses/openai-codex/`.
- **Copied unmodified** (a header comment naming the source added): the macOS Seatbelt
  policies `codex-rs/sandboxing/src/seatbelt_base_policy.sbpl`,
  `seatbelt_network_policy.sbpl` and `seatbelt_preferences_policy.sbpl`, as
  `crates/engine/src/sandbox/*.sbpl`. The base policy itself credits Chromium's sandbox
  policies.
- **Adapted**: `crates/engine/src/sandbox/seatbelt.rs` builds its profile the way Codex's
  `seatbelt.rs` does (paths as `-D` parameters, read-only carve-outs, the TLS trust rule, the
  XPC and `fcntl` denies, root-removal protection); rewritten for Prism, no code copied
  verbatim apart from those rule strings. The denial heuristic in
  `crates/engine/src/sandbox/mod.rs` follows Codex's `denial.rs`.
- **Adapted** (Keep working, 2026-12-18): the lead's prompt section and wake guidance in
  `crates/engine/src/persistent/prompt.rs` are adapted from Codex's
  `codex-rs/prompts/templates/persistent_mode.md` and the Goal extension's
  `codex-rs/ext/goal/templates/goals/continuation.md` (no-progress check, completion audit),
  rewritten for Prism's wakes, rests and groups; the fake-clock testing follows Codex's
  `time_provider`.
