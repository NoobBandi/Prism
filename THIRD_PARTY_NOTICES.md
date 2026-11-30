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
| `app/ui/assets/logo.svg`, `app/src-tauri/app-icon.png`, `app/src-tauri/icons/*` | `assets/logo.svg` (PNG/ICNS/ICO rendered from it) |

Files **adapted** from Obsidian Prism (modified, 2026-11-28):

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

```text
MIT License

Copyright (c) 2026 0DNANCY (agy-claude-style)
Copyright (c) 2026 月上寒 / LLYSH-HANNARI (antigravity-Codex-Claude-effort-slider)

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

### 3.4 SunCalc 1.9.0
- **Repository**: <https://github.com/mourner/suncalc>
- **Copyright**: Copyright (c) 2011-2015, Vladimir Agafonkin
- **License**: BSD-2-Clause
- **Used in**: `app/ui/vendor/prism/suncalc.js` (unmodified) — sun/moon position and
  twilight-phase math driving the 家園 (Garden) view's real-time sky.
