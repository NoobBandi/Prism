# Themes

A theme is a design. Inside it you choose, in **Settings › Appearance**:

- a **colour style** (palette), from the ones the theme offers,
- a **mode**: light, dark or follow the system (YunUI also has true black),
- an **accent colour**: the colour style's own, one of a few others, or any
  colour you pick. It is shifted toward black or white until it can be read.

The colour style and accent are remembered for each theme. There are three
levels of theme:

1. **Colours.** A `theme.json` with a handful of colours. No CSS needed.
2. **CSS.** Style sheets, with pictures and fonts, for anything colours can't do.
3. **Parts.** Components of the theme's own that draw pieces of the interface.
   **Only themes that come with Prism can have these.**

You can install a theme of level 1 or 2 yourself. Level 3 is JavaScript, and
JavaScript in Prism can do what the interface can do, which includes running
commands on your computer. So Prism **never loads any script** from your themes
folder. A `parts` field is ignored (Settings says so) and script files are not
copied.

## Installing

Themes live in `~/.prism/themes/<id>/` (`$PRISM_HOME/themes/<id>/`). In
**Settings › Appearance**:

- **Import theme** takes a folder, a `.zip` or a single `theme.json`.
- **Open themes folder** shows where they are. You can also put a folder there
  yourself; its name must be the theme's `id`.
- **Check theme** says what is wrong with one ("Check your theme" below).
- **Remove** moves the folder to the Trash. If it was in use, Prism goes back to
  its own theme.

Themes are read at start and each time Settings opens, so after editing a file,
open Settings again to see the change. A theme that can't be used is listed with
the reason. If a theme's CSS ever makes Prism unusable, delete its folder and
start Prism again: it uses the default.

## The folder

```text
my-theme/
  theme.json
  theme.css        optional
  paper.png        optional
  font.woff2       optional
```

```json
{
  "id": "my-theme",
  "name": { "zh-TW": "我的主題", "en": "My theme" },
  "author": "You",
  "version": "1.0.0",
  "homepage": "https://example.com/my-theme",
  "base": "obsidian",
  "styles": ["theme.css"],
  "palettes": [
    {
      "id": "ember",
      "name": "Ember",
      "dark": {
        "colors": { "background": "#101418", "text": "#e8edf2", "accent": "#e0a458" },
        "swatch": ["#101418", "#1b2128", "#e0a458"]
      },
      "light": { "colors": { "background": "#faf7f2", "accent": "#9a6420" } }
    }
  ]
}
```

| Field | |
| --- | --- |
| `id` | 1–40 of `a-z`, `0-9`, `-`. Not the id of a theme that comes with Prism. |
| `name` | A text, or `{ "zh-TW": …, "en": … }`. |
| `author`, `version`, `homepage` | Optional. `homepage` starts with `http://` or `https://`. |
| `base` | `obsidian` (default) or `warm`: the built-in palette that fills in everything you don't give. |
| `scale` | Optional: `radius` (0 to 3), `text` (0.85 to 1.2), `motion` (0 to 1.25), `space` (0.75 to 1.3), `line` (0 to 3) and `shadow` (0 to 2). See "Corners, text and motion". |
| `layout` | Optional: `sidebar` (`left` or `right`), `sidebarWidth` (200 to 360) and `width`, of the conversation (560 to 1400), in px. |
| `fonts` | Optional: `text`, `code` and `title`: fonts the system knows by name, like `"Menlo, monospace"`. A font file of your own goes into the CSS. |
| `icons` | Optional: line icons of your own, by Prism's names (`js/icons.js`): `{ "folder": "icons/folder.svg" }`. Drawn in the colour of the text around them. Those that say something about safety (`shield…`, `alert-triangle`, `ban`, `lock`) stay. |
| `logos` | Optional: pictures of makers and providers: `{ "claude": "claude.svg" }`. |
| `home` | Optional: the picture on a new conversation. |
| `hide` | Optional: what your theme leaves out, a list of `images`, `groups`, `workbench` and `inspector`. See "Leaving things out". |
| `styles` | Optional: `.css` files of the folder, used while the theme is chosen. |
| `palettes` | 1–8 colour styles. |
| `palettes[].id` | Like `id`; different for each palette. |
| `palettes[].name` | Optional. Without one: the theme's name (the `id` when there are several). |
| `palettes[].base` | Optional: instead of the theme's `base`. |
| `palettes[].styles` | Optional: more `.css` files, only while this palette is chosen. |
| `palettes[].dark`, `palettes[].light` | One of them, or both. With one, the other mode can't be chosen. |
| `….colors` | See below. Optional. |
| `….swatch` | Optional: three colours for the card (page, panel, accent). |

Any other field is an error, so a typo doesn't go unnoticed.

## Colours

A colour is a plain CSS colour: a hex (`#1a2b3c`, `#1a2b3ccc`), a name (`teal`,
`transparent`), or `rgb()`, `hsl()`, `hwb()`, `lab()`, `lch()`, `oklab()`,
`oklch()`, `color()`. No `var()` and no `color-mix()`.

| Name | What it colours | Variables it sets |
| --- | --- | --- |
| `background` | the page | `--background`, `--content` |
| `sidebar` | the sidebar | `--sidebar` |
| `surface` | cards and panels | `--surface-1`, `--card` |
| `surfaceRaised` | things on a card | `--surface-2` |
| `surfaceStrong` | one step above that | `--surface-3` |
| `text` | main text | `--foreground` |
| `textSecondary` | secondary text | `--secondary-foreground` |
| `textMuted` | labels and hints | `--muted-foreground` |
| `placeholder` | empty fields | `--placeholder` |
| `accent` | the main colour | `--primary` |
| `onAccent` | text on the accent | `--primary-foreground` |
| `link` | links | `--link` |
| `success`, `warning`, `danger` | states | `--success`, `--warning`, `--danger` |
| `border` | lines | `--border` |
| `code`, `codeHeader` | code blocks | `--code-bg`, `--code-header-bg` |
| `userBubble` | your messages | `--user-bubble-bg` |
| `composer` | the message box | `--composer-bg` |
| `popover` | menus | `--popover-bg`, `--ag-cs-popover-bg` |
| `backdrop` | what dims the app behind Settings and dialogs (give it some transparency) | `--scrim` |
| `radius` | corners, `0` to `24px` (not a colour) | `--ag-v2-radius` |
| `glow`, `glow2` | the two colours of the glow behind the home page | `--glow-1`, `--glow-2` |
| `syntaxKeyword`, `syntaxString`, `syntaxNumber`, `syntaxFunction`, `syntaxType`, `syntaxComment` | the colours inside code | `--tk-k`, `--tk-s`, `--tk-n`, `--tk-f`, `--tk-t`, `--tk-c` |

What you leave out is worked out from what you give:

- From `background` and `text`: the sidebar, the surfaces, the quieter text
  colours, the washes under the pointer, the borders, the code blocks and the
  message box. If you give a `background` that the base's text can't be read on,
  the text becomes white or near black.
- From `accent`: its soft tints, the focus ring, links, and white or near black
  for `onAccent`, whichever reads better.
  The glow too, when you give no `glow`.
- From `success`, `warning`, `danger`: their soft tints and the colours of diffs.
- Everything else comes from `base`.

Your CSS can also set `--viewer-backdrop` (behind an opened picture) and
`--chosen-wash` (the chosen row of a list).

The mapping is in `js/user-themes.js` and `js/theme-colors.js`. All variables are in
`styles/prism/v2-tokens.css`.

## Corners, text and motion

`"scale": { "radius": 1.5, "text": 1.05, "motion": 0.8 }` makes every corner half
as round again, all text 5% larger and every animation a fifth shorter. 1 is
Prism's own; `"radius": 0` is square, `"motion": 0` changes at once. In CSS the
same are variables of `:root`, with the curves beside them:

| Variable | What it does |
| --- | --- |
| `--radius-scale` | corners of 4 to 40px (round buttons stay round) |
| `--text-scale` | the size of all text |
| `--space-scale` | the room inside things and between them |
| `--line-scale` | borders and hairlines |
| `--shadow-scale` | soft shadows; 0 is none |
| `--motion-speed` | how long transitions and entrances take. What runs all the time (a spinner) keeps its pace. |
| `--motion-ease` | the curve of plain transitions (`ease`) |
| `--motion-longest` | nothing a script plays takes longer |

How whole pieces move can be another motion, not only a faster one. Set these in
your CSS on `#stage`; each is Prism's own while it isn't set:

| Variable | What moves |
|---|---|
| `--motion-enter-from` `--motion-enter-filter` `--motion-enter-time` `--motion-enter-ease` | what comes in: a page, a reply, a card (`translateY(6px)`, `blur(4px)` …) |
| `--motion-window-from` `--motion-window-filter` `--motion-window-time` `--motion-window-ease` | a window that opens |
| `--motion-window-to` `--motion-window-out-time` `--motion-window-out-ease` | a window that closes |
| `--motion-fold-time` `--motion-fold-ease` | what folds open and shut |
| `--motion-panel-time` `--motion-panel-ease` | the sidebar, the workbench and the inspector |
| `--motion-open-ease` | a card that asks something, a title that changes |
| `--pr-ease-out` `--pr-ease-resize` | the curves of what scripts play: settling in, growing and shrinking |
| `--pr-ease-out`, `--pr-ease-resize`, `--pr-ease-link` | the curves of what comes in, what opens and closes, and what travels |

A person who turns motion off (Settings › Appearance, or their system) sees none,
whatever a theme says.


## Leaving things out

`"hide": ["inspector"]` takes the panel on the right away: its button, its
shortcut and what else opens it go too, which CSS alone can't do.

| Name | What goes |
|---|---|
| `images`, `groups` | the page, its place and its list in the sidebar, and its search results |
| `workbench` | the button. A file or a change opened from the conversation still opens it |
| `inspector` | the panel, its button, its shortcut and the cost in the title bar |
| `inspector.plan`, `inspector.background`, `inspector.checkpoints`, `inspector.usage` | that tab of the panel; the others stay |

A tab is for what your theme shows better itself. YunUI leaves out `inspector.usage`:
its message box has a window that says what fills the context, and the cost in the
title bar opens that one (`showUsage` of the `composer` part). In a theme without
parts the cost goes with the tab.

The person using your theme has the last word: all of it can be switched on again
in **Settings › Features**, for your theme alone. Some things come back by
themselves while they matter: groups that are at work, and the inspector while
something runs in the background, since it is stopped there. The conversation,
what asks for a decision, and Settings can't be left out.

## The window

`#stage` is a grid with five named places: `title`, `sidebar`, `main`,
`workbench` and `inspector`. Your CSS can stand them anywhere:

```css
/* the title bar at the bottom, the inspector beside the sidebar */
:root {
  grid-template-areas: "sidebar inspector main workbench" "title title title title";
  grid-template-columns: var(--pr-side-col) auto minmax(0, 1fr) auto;
  grid-template-rows: minmax(0, 1fr) var(--pr-top-h);
}
```

Keep `var(--pr-side-col)` for the sidebar's column (its width, folded or not), `auto`
for the two panels (they open and close by themselves) and all five names. On
macOS the window's own buttons stand at the top left. For the sidebar on the
right, `layout` in `theme.json` is enough.

## CSS

Write ordinary, flat rules. To write for one mode or one palette, start at the
root: `:root[data-theme="dark"] .pr-md h2`, `:root[data-style="ember"] …`
(`data-style` is the palette's `id`). Prism rebuilds your style sheet so that each rule
stays inside your theme: `.pr-md h2` becomes
`#stage[data-palette="user-my-theme"] .pr-md h2`. `:root`, `html`, `body` and
`#stage` mean that element itself. A variable you set on `:root` wins over the
colours in `theme.json`.

- `url("paper.png")` may name a picture (`.png`, `.jpg`, `.webp`, `.svg`) or a
  `.woff2` font in your folder, relative to the CSS file. Prism puts it into the
  style sheet.
- Nothing else can be loaded: no web addresses, no `data:` URLs, no `@import`,
  no `image-set()`.
- Allowed at-rules: `@media`, `@supports`, `@container`, `@starting-style`,
  `@keyframes`, `@font-face`.
- While Prism asks for a decision that matters (an approval, an SSH login or host
  key, a confirmation, the menu of the approval levels), in the forms that add
  something and in Settings (but for Appearance), your CSS and fonts are off and
  only your colours are used, so that a theme can't cover or rename what is asked.
- What is written with is never see-through: a translucent text colour is laid on
  its ground first, and left out when it can't be read there.
- Settings must stay within reach. When it can't be opened with your CSS, only your
  colours are used, and Prism says so. ⌥⇧⌘0 (Ctrl+Alt+Shift+0) always brings
  Prism's own look back.
- Not allowed: rules inside rules (CSS nesting), selectors that reach beside the
  theme (`~ .x`, `+ .x` at the start), `<!--`, and backslashes outside quotes.
- The names of `@keyframes` and `@font-face` are not prefixed. They exist only
  while your theme is chosen, but one called like one of Prism's replaces it, so
  start yours with your theme's id.

Class names inside Prism are not a promised interface: a new version may change
them. Variables are the steadier choice, and after them the names of "Places"
(`[data-ui="…"]`). Where one of Prism's own rules is more specific than yours
(its layout names ids), add `!important` to that declaration.
[`docs/examples/theme-starter/`](../../../docs/examples/theme-starter/) does it
that way.

### Limits

At most 64 files and 8 MB a theme; 256 KB a `.css` file, 64 KB `theme.json`,
4 MB a picture or font; a `.zip` of at most 16 MB; 50 themes. Only `.json`,
`.css`, `.png`, `.jpg`, `.webp`, `.svg` and `.woff2` files are used. Hidden
files, `README`, `LICENSE`, `.md`, `.txt` and script files are left out; any
other kind of file, and any link (symlink), makes the theme unusable.

## A complete example

[`docs/examples/theme-starter/`](../../../docs/examples/theme-starter/) is one to copy: two
palettes, each dark and light, of three colours each (the rest is worked out), and a
few lines of CSS. How far a theme goes with components of its own is in the four that
come with Prism, YunUI, shadcn/ui, HeroUI and Once UI (`app/themes/`).

The shortest theme is one file:

```json
{
  "id": "plum",
  "name": "Plum",
  "palettes": [
    { "id": "plum", "dark": { "colors": { "background": "#17111b", "accent": "#c58be0" } } }
  ]
}
```

To try a theme without the desktop app or an API key, from a clone of the
repository:

```bash
PRISM_HOME=/tmp/prism-themes cargo run -p prism-bridge --bin prism-devserver -- --mock
```

Open http://127.0.0.1:7878/, then Settings › Appearance › Import theme. In a
browser there is no file dialog: type the folder's full path.

## Check your theme

Before you share a theme, let Prism look it over. It tells you **all** that is
wrong at once: where (file and line, colour style, mode), what a person would
notice, and how to fix it.

**Errors** make the theme unusable. **Warnings** are things people will notice.
**Hints** are worth a look.

### In Prism

**Settings › Appearance › Check theme**, on any installed theme, also one that
can't be used. After an import the report opens by itself when there is something
to say, and an import that fails shows everything that is wrong, not only the
first thing.

- Besides the files, the report measures the screen: it shows your theme in
  every scene, in each colour style and mode, and compares it with Prism's own
  look (text that can't be read or is cut off or overlaps, controls under
  24 px, things your CSS made invisible).
- **Live mode** watches the theme's folder: save a file, see it at once, with the
  report beside the app.
- **Open preview** (also beside "Import theme", for the theme in use) shows every place on one page, dark and light side by side,
  and can put a second theme beside yours. In the development server it is also
  at `http://127.0.0.1:7878/?theme-preview` (`?theme-preview=user-my-theme&compare=prism`).

### On the command line

The same checks of the files, without the measuring of the screen:

```bash
cargo run -p prism-bridge --bin prism-devserver -- --check-theme path/to/my-theme
```

It takes a folder, a `.zip` or a `theme.json`. It exits 1 when there are errors;
with `--strict` also on warnings. `--json` for tools, `--lang zh-TW` for Chinese.

```text
warning unknown-place  theme.css:5
  There is no place called “sidbar”
  The rule changes nothing.
  → The nearest name is “sidebar”. All names are in docs/THEME-HOOKS.md.
warning low-contrast  theme.json:18 [fog light]
  “link” is hard to read on background, surface, userBubble
  Contrast is 1.6:1, at least 4.5:1 is needed: the text (#d4bc5b) is a strain to read, and the lower the number the closer to invisible.
  → Set “link” under colors in theme.json to something like #7b6d35, or change what is behind it.
0 error(s), 2 warning(s), 0 hint(s)
```

Colours written as `oklch()`, `lab()` and the like are only worked out in the
app; the command line says which it couldn't check.

For a theme in a repository of its own, a GitHub Actions workflow:

```yaml
name: Check theme
on: [push, pull_request]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with: { path: theme }
      - uses: actions/checkout@v7
        with: { repository: NoobBandi/Prism, path: prism }
      - run: sudo apt-get update && sudo apt-get install -y libdbus-1-dev pkg-config
      - run: cargo run --locked --manifest-path prism/Cargo.toml -p prism-bridge --bin prism-devserver -- --check-theme theme --strict
```

## Make your first bundled theme

A bundled theme lives in the repository and may draw parts. This one gives Prism
a title bar of its own, in three files. Run the development server from a clone:

```bash
cargo run -p prism-bridge --bin prism-devserver -- --mock --ui app/ui
```

**1.** `app/ui/themes/first/theme.js`

```js
export default {
  id: 'first',
  name: 'First',
  styles: ['themes/first/theme.css'],
  parts: 'themes/first/parts.js',
  // Without a `scope` the stage's data-palette is the colour style's id, so
  // `obsidian` (or `warm`) keeps Prism's own colours. `preset` goes with it.
  palettes: [{ id: 'obsidian', name: 'First', preset: 'crystal',
    dark: { swatch: ['#0e0e11', '#151519', '#e0a458'] }, light: { swatch: ['#f4f7fb', '#ffffff', '#9a6420'] } }],
  data: () => ({ skin: 'first' }), // data-skin="first" while this theme is chosen
};
```

**2.** `app/ui/themes/first/theme.css` (every rule starts with the theme's own
mark: a style sheet stays loaded after another theme is chosen)

```css
#stage[data-skin="first"] { --primary: #e0a458; }
```

**3.** `app/ui/themes/first/parts.js`

```js
// The title bar from its data: `props` is what to show, `act` what to do.
function draw(el, props, act) {
  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;flex:1;align-items:center;gap:8px;height:100%;white-space:nowrap';
  bar.setAttribute('data-tauri-drag-region', '');
  const button = (control, run) => {
    if (!control) return; // not there on this page
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = control.label;
    b.title = control.tip;
    b.setAttribute('aria-pressed', String(!!control.active));
    b.addEventListener('click', run);
    bar.append(b);
  };
  button(props.toggleSidebar, () => act.toggleSidebar());
  button(props.search, () => act.search());
  const title = document.createElement('strong');
  title.textContent = props.title;
  title.style.cssText = 'flex:1;text-align:center';
  bar.append(title);
  button(props.workbench, () => act.workbench());
  button(props.inspector, () => act.inspector());
  el.replaceChildren(bar); // `draw` is called again on every change
}

export default { 'title-bar': { draw } };
```

**4.** Add it to `app/ui/themes/index.js` (`import first from './first/theme.js'`,
then list it), add `"first"` to `BUILT_IN` in `crates/bridge/src/user_themes.rs`,
reload, and choose it in Settings › Appearance.

### Seeing what a part is told

In the development server, type in the browser's console:

```js
prism.themeProps('title-bar')   // → [ props ] of every place of that name on screen
prism.themeProps('reply')       // (a part with no data-ui: only once your theme draws it)
```

The names are in [`docs/THEME-HOOKS.md`](../../../docs/THEME-HOOKS.md), with
which props are promised to stay.

### When something goes wrong

- `parts.js` can't be loaded (a syntax error, a missing import): the console says
  `[prism] theme parts`, and the theme is used without parts.
- `draw` throws: the console says which part, and Prism draws that part itself
  for as long as the theme stays chosen. The others go on.
- An action or an event handler of yours throws: only that press is lost.
- A style sheet that doesn't load: the theme isn't applied.
- To start over after a change, reload the page.

## A theme that comes with Prism

These can use parts. Make a folder here (`themes/<name>/`), add a `theme.js` and
list it in `themes/index.js`. `yunui/` is an example. A `theme.js` exports:

```js
export default {
  id: '<name>',
  name: 'My design',                      // or { 'zh-TW': '…', en: '…' }
  scope: '<name>',                        // optional: data-palette while it is chosen (see below)
  styles: ['themes/<name>/theme.css'],    // every rule starts with the theme's own mark
  parts: 'themes/<name>/parts.js',        // optional
  black: true,                            // optional: it has a true-black mode
  accents: [{ id: 'rose', color: '#e11d48', name: 'Rose' }],   // optional
  palettes: [{ id: 'one', name: 'One', preset: '<name>',       // the data-light-preset
    dark: { swatch: ['#000', '#111', '#fff'] }, light: { swatch: ['#fff', '#eee', '#000'] } }],
  data: (palette, accent) => ({}),        // optional, see below
};
```

Prism's colour variables are defined for `data-palette` `obsidian` and `warm`.
A theme with a `scope` of its own defines all of them itself; one without keeps
Prism's (name its colour styles `obsidian` or `warm`).

While a theme is chosen the stage (`#stage`) has `data-palette` (the `scope`,
else the colour style's id),
`data-style` (the palette), `data-theme` (`dark` or `light`) and, in true black,
the class `true-black`. `data(palette, accent)` returns more `data-` attributes
for the theme's own CSS (`{ accentSource: 'brand' }` is
`data-accent-source="brand"`; empty values are left out). A theme without
`data` gets its chosen accent as CSS variables, worked out by Prism.

`--glow-1` and `--glow-2` on the stage colour the glow behind the home page.
Without them it keeps Prism's own spectrum.

Add the theme's `id` to `BUILT_IN` in `crates/bridge/src/user_themes.rs`, so that
an installed theme can't take it.

### Parts

The contract is in `js/parts.js`. A parts module's default export maps a part's
name to `{ draw(el, props, act), drop?(el) }`:

- `draw` renders into `el`. It is called again, with the same `el`, on every
  change.
- `drop` is called when the element is thrown away: unmount there.
- `props` is plain data. `act` holds the actions.
- **Fallback:** a part the theme doesn't have is drawn by Prism. So is one whose
  `draw` throws (for the rest of the time that theme is on).

The buttons in an `extra` HTML carry `data-action` attributes that Prism's own
click handler looks for, so put that HTML in the page itself, not in a shadow
root.

**`reasoning`** (the model's thinking), action `toggle()`:

| Prop | |
| --- | --- |
| `id` | the block |
| `streaming` | still arriving |
| `label` | such as "thinking · 12 s", translated |
| `text` | what to show (the original, its translation, or in Traditional Chinese) |
| `open` | unfolded |
| `extra` | Prism's HTML for the actions under it ('' while streaming) |

**`tool`** (one tool call), action `toggle()`:

| Prop | |
| --- | --- |
| `id`, `name` | the block, and the tool's name |
| `label`, `target` | what it does, translated, and on what |
| `status` | `running`, `awaiting`, `ok`, `denied`, `error` or `exit` |
| `statusText` | that, translated |
| `icon` | SVG markup |
| `host` | the SSH host's name, or '' |
| `added`, `removed` | lines changed |
| `sources`, `job`, `duration` | short texts, '' when there is none |
| `open` | unfolded |
| `input`, `output` | arguments and result (`output` is '' until it ends) |
| `truncated` | the output was cut |
| `extra` | Prism's HTML for open-file buttons, the background job and web sources |

Two smaller parts, `replyStats` and `versions`, are described where their props
are made: `replyStatsProps` in `js/reply-stats.js` and `versionsProps` in
`js/regen.js` (`versions` has the action `change(index)`, counting from 0).

#### The conversation

With `reply`, a whole turn is one element; without it Prism draws the turn's
pieces, and the small parts below (`reasoning`, `tool`, `replyStats` …) apply.

**`message`** (the person's message): `id`, `editing`, `locked` (no rewind or
edit while Keep working goes), `prompt`, `body` (Prism's HTML of the prompt, its
code fences as cards; put it in the light DOM, as `slot="body"`), `attachments`
(`name`, `meta`, `title`, `src` for a picture, `icon` for a file), `labels`.
Actions: `rewind()`, `edit()`, `cancel()`, `resend(text)`, `saveOnly(text)`,
`copy()` (a promise), `open(i)` (the picture, large). A button that carries
`data-action` `copy-text`, `edit-user` or `rewind-user` is what the right-click
menu presses.

**`reply`** (everything the agent did for one prompt). Prism renders the
Markdown, subagent cards, questions and Keep-working rows itself and puts them
in the light DOM of the element's `partBody` (set by `draw`), each with a `slot`
name the part places. The part also sets `el.partFind(blockId)`: the element
showing that tool call, thought or notice, or null (Prism scrolls to it).

| Prop | |
| --- | --- |
| `name`, `title`, `model` (`name`, `icon`, `tip`), `face` | the head; with `face` the lead's face is at `slot="face"` |
| `bare` | no head (nothing was said yet and nothing runs) |
| `status` | `null`, or `label`, `phase`, `elapsed`, `active`, `quiet` (the reply itself shows what is going on) |
| `items` | in order, each with `id` and `wake` (part of a Keep-working wake); `type` below |
| `foot` | the actions under the turn, or `null`: `key`, `copy`, `regen`, `versions` (`versionsProps`), `zh` (`''`, `orig`, `conv`), `note`, `viewOnly` |
| `stats` | `null`, or `replyStatsProps` with `latest`, `details` (`[label, value]`), `tip` |
| `sources` | web pages of the turn: `id`, `name`, `href`, `domain` |
| `labels` | words the part shows |

Items: `text` and `node` (the slot named `id`); `reasoning` (`row`); `notice`
(`row`: `id`, `level`, `text`, `more`); `actions` (`actions`, as `foot`); `run`
(thinking, tool calls and checkpoints: `key`, `rows`, `single`, `open`, `live`,
`summary`). A row has `kind` (`tool`, `reasoning`, `checkpoint`, or `stub` while
a folded run was never opened), `id` and `ck` (changes when the row does). A tool
row has the `tool` part's words and also `command`, `args`, `truncated`, `files`
(`file`, `additions`, `deletions`, `lines`), `built` (its contents are there),
`extra` (Prism's HTML, at `slot="x<id>"`).

Actions: `toggle(id, el)` (a row or thought), `run(key, open, el)`,
`translate(id)`, `original(id)`, `restore(id)`, `copyNotice(id)`, `url(url)`,
and by foot key: `copy`, `export`, `regen`, `regenMenu(key, button)`,
`version(key, index, el)`, `zh(key, original)`. `el` is where the person
pressed: Prism keeps that place still.

**`codeBlock`** (a finished code block in Markdown; one still arriving is
Prism's): `code`, `name` (the language), `numbered`, `lines` (`kind`: `context`,
`add` or `remove`; `html`: highlighted), `labels`; action `copied()`. Put each
line in the light DOM, so that find and a selection across the reply reach it.

#### Form controls in Settings

Settings pages are HTML strings. Their native controls stay in the page and stay
the truth; when the theme has the part, it is drawn beside the control, which is
hidden (`js/part-controls.js`). A change is played back on the native control, so
a page needs no code for this.

| Part | For | Props (all have `label` and, except `segmented`, `disabled`) | Action |
| --- | --- | --- | --- |
| `select` | `<select>` without groups or disabled options | `value`, `options: [{value, label}]` | `change(value)` |
| `segmented` | `.pr-seg`, `.pv-seg` with words only | `value`, `options: [{value, label}]`, `wide` (spans its row) | `change(value)` |
| `toggle` | switches | `on` | `toggle()` |
| `press` | buttons, links and members of a team | `icon` (markup), `iconLast`, `kind` (`main`, `danger`, `quiet`, `link`, `person` or empty), `note`, `small`, `wide`, `busy`, `title`, `person: {id, color}`. Never one that answers a decision | `press()` |
| `number` | `<input type="number">` | `value`, `min`, `max`, `step` (`null` when not set) | `change(value)` |

A select's part is given the native control's width. `Esc` in an open list
(`aria-expanded="true"`) closes the list, not Settings.

#### Composer, menus and what floats

A part that stays up (a dialog, a menu, the toasts) is kept through `surface` in
`js/parts.js`: it is drawn again when the theme changes, by the theme or by
Prism. What Prism owns stays Prism's: what is listed, how long a toast lasts,
and what `Enter` and `Esc` answer.

| Part | For | Props | Actions |
| --- | --- | --- | --- |
| `toasts` | every toast that is up | `items: [{id, level, text, open, testid}]`; `level` is `info`, `success`, `error` or `attention`; `open` is the label of the button that opens something, or '' | `open(id)`, `hold(bool)` (the pointer is on them) |
| `search` | ⌘K | `query`, `rows: [{key, group, icon, title, tag, sub, when, snippet}]` (`snippet` is `null` or `{you, before, mark, after}`), `busy`, `emptyText`, `youText`, `moveText`, `openText`, `labels: {placeholder, title, close}` | `query(text)`, `choose(index)`, `close()` |
| `dialog` | confirm, choice and prompt | `kind` (`confirm`, `choice`, `prompt`), `open`, `title`, `body`, `note`, `danger`, `level` (`danger`, `warning` or empty), `confirm`, `cancel`, `closeText`, `choices: [{id, label, primary, focus}]`, `value`, `placeholder` | `ok(text)`, `choose(id)`, `cancel()` |
| `menu` | the right-click menu, a button's menu, the permission mode | `open`, `box: {x, y, width, height}` (what it hangs from), `align`, `focus` (the first item takes it), `items`: `'sep'` or `{id, label, desc, hint, icon, tone, danger, disabled, checked}` (`checked` is `null` for an item without a mark) | `pick(id)`, `close()` |
| `composer` | the whole box of a chat or a group's room, and the line under it | below | below |
| `modeSwitch` | Build / Plan | `value`, `options: [{value, label, desc}]`, `label`, `hint`, `compact` (icons only) | `change(value)` |
| `effort` | the reasoning effort slider | `label`, `steps: [{value, label}]`, `value` | `change(value)` |
| `contextUsage` | the content of the context pop-over | see `usageProps` in `js/vial.js` | `compact()` |
| `modelMenu` | the compact model menu | `open`, `box`, `groups: [{label, rows: [{key, name, icon, caption, checked}]}]`, `empty`, `loading`, `effort` (`null` or `{label, value, fixed, levels}`), `prompt: {label, value, items, manage}`, `moreText`, `plan` (`null` or `{icon, text, link}`) | `choose(key)`, `effort(level)`, `prompt(value)`, `manage()`, `more(query)`, `usage()`, `close()` |
| `modelPicker` | the full model picker, inside Prism's pop-over | see `pickerProps` in `js/picker.js` | `tab(key)`, `query(text)`, `star(key)`, `other()`, `choose(key)`, `effort(level)` |
| `plusMenu` | the composer's + menu and its lists | `open`, `box`, `attach: {label, hint, icon}`, `keep` (`null` or `{label, tip, on, icon}`), `subs: [{kind, icon, label, note, search, head, items, manage, none}]` (`items` is `null` while loading; each `{name, label, desc, title, checked, tone, badge, find}`), `loadingText`, `noMatchText` | `attach()`, `keep(on)`, `toggle(kind, name, on)`, `manage(kind)`, `close()` |
| `attachment` | a file chip, in a composer or a sent message | `name`, `meta`, `title`, `status` (`idle`, `loading`, `error`), `icon`, `removeLabel` ('' when it can't be removed) | `remove()` |
| `lightbox` | a message's picture, large | `open`, `src`, `alt`, `labels`; with several in the message also `items: [{src, alt}]`, `index` | `close()` |

`modelMenu`, `plusMenu` and `lightbox` are opened with `floating` in
`js/parts.js`: they close themselves (`Esc`, a press outside), and are just
closed when the theme changes. `attachment` is drawn beside Prism's own chip,
which stays in the page, hidden (`partChips` in `js/part-controls.js`).

A `dialog` or `search` part draws over Prism's own `.pr-modal-layer`, which
stays in the page to say that something is open. Buttons of a `dialog` that
answer carry `data-ok`, `data-close` or `data-choice`, as Prism's do.

**`swatches`** (Settings › Appearance, the accent colour), action `pick(id)`
(`null`: the colour style's own):

| Prop | |
| --- | --- |
| `label` | what the group chooses, translated |
| `defaultLabel` | the colour style's own, translated |
| `items` | `{ id, color, name }` of each colour, names translated |
| `value` | the chosen id, or `null` |

**`composer`** takes the place of Prism's editor and its bar; `js/composer-model.js`
then stands where the editor does (drafts, history, code and long pastes), and
files, `Esc` and the keys inside an open ``` block stay Prism's. The part answers
`Enter` itself (`send()`; Shift+Enter is a new line, and an Enter that ends a
composition is the input method's), and ↑ in an empty box (`recall()`). Its textarea must be the only one
in the part, and its `/` and `@` lists set `aria-controls` on it while open
(Prism's ⇧Tab and history leave the keys alone then). Its model key sets
`data-composer-model` (the pickers hang from it). The data is made in
`js/composer-part.js`; a group's room (`roomProps`) sends `null` for what it
doesn't have.

| Prop | |
| --- | --- |
| `value`, `placeholder` | the text as typed |
| `running`, `loading`, `interject`, `pauses` | a reply runs; the key is Stop (`loading`: running and nothing typed); words typed meanwhile are sent into it (`interject`: offer Stop beside the key); Stop pauses a Keep-working run |
| `dragging` | files are being dragged over the window: show that they can be dropped (hide Prism's own `.pr-drop-veil` / `.gp-drop-veil` in the theme's CSS) |
| `allowSendEmpty`, `sendDisabled` | files alone can be sent; a file is still being read |
| `attachments` | `[{id, name, meta, status, image, src, pasted}]`; `pasted` is a long paste kept as a chip |
| `commands` | the `/` list: `{id, label, description, icon, insertText}` (`null`: none) |
| `sources` | the `@` list: `{id, label, description, icon}` (`null`: none) |
| `tools` | switches: `{id, label, icon: 'plan' or 'keep', active}` |
| `connectors` | `{id, label, icon, description, status, enabled}`: MCP servers, then SSH hosts |
| `modes` | the permission: `{value, label, options: [{value, label, description, icon, caution}]}` |
| `models`, `model` | `{id, label, group, groupLabel, icon, meta, marks: [{kind, label}]}` and the chosen id |
| `modelMore` | `{id, label}`: rows under the list that open something; choosing one is `model(id)` |
| `effort` | `{value, label, options}` or `null` |
| `meter` | `null`, or `{used, limit, segments, totals, models, full}` for a context meter and its usage window |
| `canCompact`, `showUsage` | compacting is possible; a count that goes up to open the usage window |
| `keep` | Keep working while it is on: see `keepData` |
| `hint` | a room's line about who answers and what Enter does |
| `modeSwitch` | a chat's Build / Plan, as the `modeSwitch` part's data (`tool('plan')` flips it) |
| `note` | the notice above the box: `{title, text, actions: [{id, label, primary}]}` or `null` |
| `line` | under the box: `{folder, branch, hosts, more}` (see `lineData` in `js/composer.js`) |
| `picker` | the full model picker while it is open (`pickerProps`), else `null` |
| `labels` | every word the box shows, translated (`toolLists` names what `command('skills')` opens) |

Actions: `type(text)`, `send()`, `stop()`, `focus()`, `recall()`, `files(list)`,
`remove(id)`, `inline(id)`, `open(id)`, `command(id)`, `tool(id)`,
`connector(id, on)`, `connect(id)`, `manage()`, `policy(value)`, `model(id)`,
`effort(value)`, `compact()`, `folder(id, path)`, `copyPath(path)`,
`host(what, id)`, `note(id)`, `keepDone(text)`, `keepMoney(value)`,
`keepHours(value)`, `keepOff()`, `keepEdit()`, `pickerClose()`, and `picker`
(the picker's actions, as of `modelPicker`).

#### What the agent does and asks

| Part | Props | Actions |
| --- | --- | --- |
| `plan` (dock over the composer) | `state` (`live`, `paused`, `done`), `open`, `current` (the step being worked on), `elapsedMs` (a finished plan's, or `null`), `done`, `total`, `items` (`label`, `status`: `pending`, `running`, `paused`, `stopped` or `done`, `note`), `labels` | `toggle()` |
| `planHistory` (inspector) | `filter`, `filters` (`id`, `label`, `count`, `disabled`), `groups` (`label`, `cards`: `id`, `pinned`, `title`, `state`, `stateLabel`, `done`, `open`, `summary`, `items`, `labels`, `elapsedMs`, `jump`: `block`, `label`), `none` | `filter(id)`, `toggle(id, open)`; the jump button carries `data-plan-jump` |
| `steps` (a reply's run of steps) | `label`, `open`, `live`, `awaiting`, `failed` (text, '' for none), `added`, `removed` | `toggle()`; Prism puts its rows in the light DOM, in the element's `partBody` (set by the part's `draw`) with `slot="body"` |
| `runStatus` | `label`, `phase` (`thinking`, `acting`, `responding`, `waiting`), `elapsed` | |
| `approval` | `title`, `glyph` (SVG), `tool`, `waiting`, `from`, `prod` (a production host's name), `prodTitle`, `prodNote`, `queue` (in words), `more` (how many wait behind), `body` (Prism's HTML of what is asked), `detail` (the same as data: `code`, `file`: `path`, `add`, `del`, `rows`, `empty`, `hide`, `show`, `labels`; `denied`: `title`, `text`; `host`: `label`, `prod`; `target`, `cwd`, `site`, `notes`: `text`, `warn`), `choicesLabel`, `choices` (`decision`, `label`, `note`, `key`, `tell`, `stop`), `selected` | none, see below |
| `askCard` | `items` (`i`, `header`, `question`, `multi`, `options`, `on`, `other`, `otherOn`, `otherValue`, `text`, `missing`, `done`), `tab`, `note`, `sent`, `defaultTip`, `labels`, `extra` | `tab(i)`, `next()`, `pick(i, value, arrowed)`, `confirm(i, value)`, `check(i, value, on)`, `text(i, value)`, `note(value)`, `defaults()`, `send()` |
| `askAnswered` | `title`, `when`, `rows` (`head`, `val`, `marks`) | |
| `changes` (a turn's files) | `headline`, `open`, `active` (one of its files is open in the workbench), `files` (`key`, `icon`, `dir`, `base`, `gone`, `kind`: `created`, `deleted` or `modified`, `active`, `host`, `tag`, `added`, `removed`, `title`, `disabled`, `restore`: `''`, `can`, `done`), `others` (the files beyond those in `files`, the same shape; `[]` when all are shown), `restoreLabel`, `restoreIcon`, `restoredLabel`, `restoredIcon`, `more`, `total` | `open(i)`, `restore(i)`, `toggle()` |
| `backgroundJobs` (inspector) | `sections` (`label`, `count`, `rows`: `kind`, `id`, `name`, `tip`, `status`, `text`, `stoppable`, `stopping`, `stopLabel`, `kindLabel`, `host`, `hostTip`, `url`, `urlLabel`, `tail`, `stoppingText`); `status` also `waiting`, `cancelled` | `open(row)`, `stop(id)`, `url(id)` |
| `webSources` (a search's pages) | `single`, `label`, `icon`, `sources` (`id`, `name`, `href`, `domain`) | `open(url)` |
| `checkpoint` (chip in the conversation) | `label`, `time`, `icon`, `restoreIcon`, `restoreLabel` | `restore()` |
| `checkpoints` (inspector) | `items` (`id`, `label`, `when`, `turn`, `hash`), `restoreLabel`, `icon`, `disabled` | `restore(id)` |
| `request` (a request that waits, a free-text question) | `icon`, `title`, `tag`, `text`, `body` (Prism's HTML), `choicesLabel`, `choices` (`id`, `label`, `note`, `testid`), for a permission also `code` (what would run) and `waiting`, `input` (`placeholder`, `send`), `extra`, `testid` | `choose(id)`, `answer(text)` |
| `keepLine` (a wake, rest, quiet checks, mark) | `text`, `meta`, `icon`, `open`, `live`, `data`, `notes`, `testid` | none: see below |
| `verification` (a finished run's checks) | `title`, `checks` (`name`, `tone`: `ok`, `bad`, `wait`, `idle`, `detail`), `review`, `reviewed`, `issues`, `rounds`, `labels` | |
| `inspectorTabs` | `value`, `items` (`id`, `label`, `icon`, `count`) | `tab(id)` |
| `usagePanel` (inspector) | `used`, `limit`, `segments` (`id`, `label`, `tokens`), `groups` (`label`, `value`, `rows`), `compact` (`label`, `disabled`; its button carries `data-action="compact"`), `labels` | |
| `emptyState` (an inspector tab with nothing) | `icon`, `title`, `hint` | |
| `keepBlocker` | `title`, `sub`, `icon`, `facts` (`head`, `lines`, `mono`) | |
| `keepAway` | `title`, `since`, `summary`, `undo`, `dismiss` (`label`, `icon`, `data`) | none |
| `keepRow` (over the composer; its menu stays Prism's) | `state`, `icon`, `order`, `orderFull`, `stateText`, `verify`, `next`, `money`, `time`, `moneyTip`, `go`, `toggle`, `more` (`label` or `title`, `icon`, `data`, `testid`, `open`) | none |
| `rowHead` (subagent, hand-off, group of them) | `status`, `word` (it in words), `title`, `body` (Prism's HTML: who to whom), `who` (the same as data: `from`, `to`: `seed`, `name`, `color`, `working`), `tags`, `now` (`verb`, `text`, `warn`, `bad`), `badge`, `added`, `removed`, `time`, `tip`, `open`, `data`, `testid` | none |

Where a prop is `data`, spread it on the button: they are the `data-*`
attributes Prism's click handlers read.

**`approval`** has no actions: Prism's keys and clicks work the part. Each answer
is a focusable element with `data-decision` (and `data-tell`, `data-stop` where
set), in the order given, `tabindex` 0 on the `selected` one only. What is asked
must be shown whole: either `body`, in the light DOM (Prism's styles and clicks
work in it), or `detail`, every character of it. A box that comes up without all
its answers is replaced by Prism's own.

## Places

Besides the parts above, every other piece of Prism has a stable name. Its
element carries it as `data-ui`, so a theme's CSS (yours too) can say

```css
[data-ui="sidebar"] [data-ui="conversation-row"] { border-radius: 0; }
```

These names are a promised interface; class names are not. Where each one is:
[`docs/THEME-HOOKS.md`](../../../docs/THEME-HOOKS.md). The names:

`main`, `page`, `conversation`, `message-list`, `user-message`, `composer-area`,
`settings-layer`, `dialog-layer`, `backdrop`, `toast-area`, `toast`, `context-menu`, `context-menu-item`,
`title-bar`, `title-bar-button`, `sidebar`, `sidebar-rail`, `sidebar-nav`,
`nav-item`, `sidebar-section`, `sidebar-group`, `project-folder`, `project-row`,
`project-menu`, `conversation-row`, `sidebar-footer`, `update-card`,
`select-bar`, `image-home`, `home`, `home-greeting`, `suggestions`,
`suggestion`, `first-run`, `first-run-tile`, `onboarding-card`, `earlier`,
`projects-page`, `project-page`, `project-card`, `project-header`,
`project-chat-row`, `groups-list`, `group-row`, `group-page`, `group-pick`, `group-step2`, `room-header`,
`group-create`, `group-member`,
`room-rail`, `feed-row`, `feed-working`, `room-composer`, `images-page`, `image-composer`,
`image-batch`, `image-card`, `image-work`, `works-grid`, `image-style`,
`works-bar`, `image-menu`, `image-viewer`, `docs-start`, `docs-head`, `docs-search`, `docs-rows`, `docs-bar`, `docs-alert`, `docs-empty`, `docs-links`,
`docs-side-tabs`, `docs-outline`, `docs-near`, `docs-map-foot`, `workbench`, `workbench-resize`, `workbench-header`, `workbench-tab`,
`tabs`, `workbench-tool`, `file-header`, `workbench-note`, `diff-view`, `job-row`, `job-header`,
`inspector`, `inspector-section`, `group-meter`, `inspector-close`, `group-tab-head`, `group-tab-members`,
`group-budget`, `group-plan`, `group-tab-member`,
`keep-menu`, `room-menu`, `keep-chip`, `keep-popover`, `jump`, `composer-box`,
`composer-meta`, `context-meter`, `mention-menu`, `composer-menu`,
`message-actions`, `message-edit`, `agent-group`, `handoff-row`, `agent-row`,
`job-output`, `browser-bar`, `browser-frame`, `document-bar`, `quick-open`,
`settings-dialog`, `settings-header`, `settings-nav`, `settings-nav-item`,
`settings-search`, `settings-card`, `settings-row`, `about-hero`,
`provider-page`, `provider-head`, `provider-connection`, `provider-alert`,
`provider-models`, `provider-advanced`,
`provider-row`, `connector-page`, `connector-card`, `mcp-card`, `host-card`, `host-row`,
`skill-roots`, `skill-row`, `theme-card`, `policy-card`, `form-dialog`, `form-layer`, `add-provider`, `provider-list-head`,
`provider-search`, `provider-add`, `ssh-prompt`,
`tooltip`, `switch`, `icon-button`, `button`, `checkbox`, `radio`, `slider`,
`text-area`, `text-field`, `badge`, `chip`, `card`, `notice`, `empty-state`,
`progress`, `spinner`, `avatar`, `kbd`, `list-row`, `page-heading`, `list-label`, `page-note`, `section-header`,
`code-block`, `table`.

### Drawing one (bundled themes)

A part with one of these names draws every place so named (`js/theme-hooks.js`),
also those in Prism's content that another part shows (content in the light DOM
under a `slot` attribute, a reply's body say); what a part draws itself is not a
place. What it draws depends on the element:

- **A box** (`div`, `section`, `nav`, `aside`, …): `el` goes into the box's own
  shadow root. Put a `<slot>` where Prism's content should show; without one the
  part draws the whole box itself, from its props. (A part that draws in a
  shadow root of its own puts the `<slot>` in its `partBody`.)
- **A control** (`button`, `input`, `textarea`, `kbd`): `el` is put beside
  Prism's element, which stays in the page, hidden, and stays the truth.
  Prism's focus and menus go to the part's first focusable element.
- Anything else (a `form`, a `label`, a `pre`) has its name for CSS only.

Props, the same for every name, read from the page:

| Prop | |
| --- | --- |
| `name`, `tag` | the place's name, and its element (`BUTTON`, `DIV`, …) |
| `label`, `text`, `title`, `icon` | what it is called, its words, its tooltip, SVG markup of its first icon |
| `active`, `checked`, `open`, `disabled` | its states |
| `value`, `placeholder`, `type`, `min`, `max`, `step` | of a field (`value` is '' for a password, which is never a part) |
| `data` | its `data-*` attributes: a row's `id`, `running`, `pinned`, `kw`, `selecting`, `selected`, … |
| `items` | the named and pressable things inside it: `id`, `ui` (its name), `tag`, `parent` (the `id` it is inside, or `null`) and the props from `label` to `data` above |

Actions; without an `id` they act on the place itself:

| Action | |
| --- | --- |
| `press(id, box)` | click it; `box` (`x`, `y`, `width`, `height`) is where the theme drew it, for a menu that hangs from it |
| `change(value, id)` | type or choose in a field; `true` / `false` for a checkbox |
| `key(key, id)` | `Enter` or `Escape` in a field that waits for one |
| `menu(x, y, id)` | its right-click menu, at that point |

Some places are on elements that can't hold a part (a `<form>`, `<label>`,
`<figure>`, `<li>`); they have their name for CSS only, and the table says where
their data is. Nothing inside an approval or a confirmation is ever a part. `ssh-prompt` (the
body of an SSH login or host-key prompt, with `kind`) may be framed, but must keep its `<slot>`: the fingerprint and the warning are Prism's
words. A part that throws, or that leaves them out, gives the places back to
Prism. [`docs/examples/parts-demo/`](../../../docs/examples/parts-demo/) draws
every one in plain DOM.

### Whole regions

These are told by their owner, in data of their own, not the props above (only
`name` and `tag` are the same; `press`, `change`, `key` and `menu` act on the
place's own element unless an action of the same name is listed). A part that
draws one without a `<slot>` arranges it freely: order, grouping, badges, menus.

**`sidebar`** (`sidebarModel` in `js/sidebar.js`):

| Prop | |
| --- | --- |
| `collapsed`, `title`, `query` | |
| `newChat` | `label`, `icon`, `kbd`, `active` |
| `places` | `id` (`images`, `projects`, `groups`), `label`, `icon`, `active`, `live` (a group is at work) |
| `settings` | `label`, `icon`, `kbd`, `active`, `update` (a new version is out) |
| `pinned` | rows |
| `projects` | `id`, `name`, `tip`, `open`, `current`, `running`, `showAll`, `preview` (rows shown before "show all"), `rows` (all of them) |
| `chats`, `images` | `[{id: 'today' \| 'week' \| 'older', label, rows}]`; `images` is `null` when the feature is off |
| `works` | `null`, or `label`, `active` |
| `select` | `null`, or `count` while several are being chosen |
| `update` | `null`, or `version`, `status`, `title`, `line`, `percent` (or `null`), `busy`, `error` |
| `empty` | what to say when a search finds nothing, else '' |
| `labels` | every other word it needs (`showAll` and `selected` have `{n}`) |

A row is `id`, `kind` (`chat` or `image`), `title`, `time`, `active`, `running`;
a chat also `tip` (its folder), `pinned`, `selected`, `kw` (Keep working:
`null` or `state`, `label`, `icon`); an image `thumb`, `fresh` (being made for
the first time). Actions: `newChat()`, `place(id)`, `settings()`, `collapse()`,
`search(text)`, `open(id)`, `openImage(id)`, `remove(id)`, `removeImage(id)`,
`copyId(id)`, `copyPath(id)`, `pin(id, on)`, `rename(id)`,
`export(id, 'md' | 'json')`, `menu(id, x, y)` (Prism's right-click menu of the
row), `toggleProject(pid)`, `showAll(pid)`, `newProject()`, `projectChat(pid)`,
`projectPage(pid)`, `editProject(pid)`, `removeProject(pid)`, `works()`,
`select(id)`, `selectMany(ids)`, `selectDelete()`, `selectDone()`, `update()`,
`updateLater()`. What deletes still asks first.

**`title-bar`** (`titlebarModel` in `js/app.js`): `collapsed`; `toggleSidebar`,
`search`, `workbench`, `inspector` (each `null` or `label`, `tip`, `icon`,
`active`; `inspector` also `badge`); `project` (`null` or `label`, `tip`,
`icon`); `title`, `conversationId`, `running` (a word, or ''); `pills` (`text`,
`tip`, `level`); `panels` (false where the workbench and inspector don't apply);
`cost` (`null` or `text`, `icon`). Actions: `toggleSidebar()`, `search()`,
`project()`, `usage()`, `workbench()`, `inspector()`. The window is dragged by
elements that carry `data-tauri-drag-region`: put it on yours.

**`home`** (a new conversation; `js/chat.js`): `greeting`, `sub`, `mark` (the app's picture), and
`firstRun`: `null` once a provider is set up, else `title`, `sub`, `presets`
(`id`, `name`, `logo` markup), `selfLabel`, `servers` (`id`, `name`),
`moreServers`, `more`, `moreKbd`. Actions: `preset(id)`, `moreServers()`,
`moreProviders()`. It takes `<slot name="mark">` (Prism's logo, or its
first-run card: leave it out to draw `firstRun` yourself), `<slot
name="greeting">` and `<slot name="sub">`. The composer under it is its own
place.

**`projects-page`** (the list; `js/projects-view.js`): `title`; `search`
(`show`, `query`); `sort` (`null` or `value`, `options`); `projects` (`id`,
`name`, `description`, `pinned`, `path`, `tip`, `branch`, `status` (`null` or
`tone` `waiting` / `running`, `text`), `count`, `countText`, `ago`, `chats`: the
two that matter most); `recent` (`path`, `name`, `place`, `meta`); `empty`
(`null` or `title`, `body`); `noMatch`; `labels`. A chat is `id`, `title`,
`group`, `work`, `workLabel`, `ago`. Actions: `add()`, `sort(value)`,
`search(text)`, `open(pid)`, `newChat(pid)`, `menu(pid, x, y)`,
`openThread(id)`, `use(path)`.

**`project-page`** (one project): `id`, `title`, `description`, `path`, `tip`,
`branch`, `pinned`, `instructions`, `active` and `chats` (chats as above),
`preview` (how many `chats` Prism shows before "show all"), `showAll`, `hosts`
(`id`, `label`, `target`, `on`, `tone`), `labels`. Actions: `back()`, `pin()`,
`menu(x, y)`, `editInstructions()`, `openThread(id)`, `toggleChats()`,
`toggleHost(id)`, `manageHosts()`. It must take `<slot name="composer">`: the
message box of a new chat in the project.

**Groups** (`js/groups-view.js`). `groups-list`: `title`; `groups` (`id`,
`name`, `description`, `active`, `time`, `avatar` markup, `members` count,
`faces`: the members' `id`, `name` and `color`, lead first,
`preview`: `kind` `need` / `keep` / `working` / `said` / `about`, `text`, and
`from`, `state`, `icon` where they apply); `pauseAll` (`null` or `stopped`,
`label`, `tip`); `labels`. Actions: `open(id)`, `create()`, `pauseAll()`.
`room-header`: `title`, `sub`, `live`, `avatar`, `members` (`id`, `name`,
`color`: the name of the member's colour, `role`, `lead`, `working`, `face` markup), `keep` (`null` or `state`, `text`,
`icon`), `panelOpen`, `canExport`, `labels`; actions `panel()`, `export()`,
`settings()`, `keep()`; slots `name`, `faces`, `keep` (Prism's chip with its
menu). `room-rail`: `title`, `description`, `avatar`, `hasIcon`, `peek`,
`canAdd`, `members` (as above, plus `index`, `model`, `models`: `value`,
`label`, `group`, `current`; and `modelTip`), `settings` (`id`, `icon`, `label`, `value`,
`text`, `options`: `value`, `label`, `sub`; `saved`, `asked` (to be shown), `hint`; `folder` also
`other` and `tip`, `cost` also `custom`: `label`, `set`, `min` (an amount of
one's own, to `pick`), `keep` also `limits` of the same shape), `labels`. Actions: `close()`,
`setName(text)`, `setDescription(text)`, `pick(id, value)` (a setting, a limit,
or `model:<index>`), `chooseFolder()`, `icon('pick' | 'ai' | 'faces')`,
`addMember()`, `editMember(index)`, `delete()`.
`feed-row` has the common props and `kind` (`message`, `me`, `day`, `mark`,
`note`), `first`, `who`, `author`, `role`, `to`, `time`, `body` (its words);
slots `face`, `body`, `files`, `bubble`.

**Images** (`js/images.js`). `image-composer`: `mode` (`image` / `video`),
`modes` (`null` or both), `prompt`, `placeholder`, `busy`, `canSend`, `models`
(`value`, `label`, `group`, `current`), `options` (`id` `ratio` / `tier` /
`count` / `quality` / `seconds`, `label`, `value`, `options`: `value`, `label`,
`disabled`, `why`; a free video length has `min`, `max`, `text`), `seed` and
`negative` (`null` where the model takes none), `sound` (`null`, or on), `refs`
(`index`, `src`, `loading`), `canAddRef`, `dragging` (files are over the window), `problem`, `labels`. Actions:
`setPrompt(text)`, `send()`, `setMode(mode)`, `model(value)`,
`option(id, value)`, `sound()`, `seed(value)`, `seedRoll()`, `negative(text)`,
`addRef()`, `removeRef(index)`, `setup()`. Slots `input` (Prism's own text box,
where `Enter` sends and pictures paste), `tray`, `bar`.
`image-batch` (one request and its results) has the common props and `id`,
`prompt`, `meta` (one line) and `facts` (its pieces), `model`, `refs`
(pictures), `pending`, `error`, `cards` (`id` to press, `state`, `path`, `src`,
`starred`, `length` of a video, `buttons`: ids in `items`); slots `prompt`,
`grid` (Prism's cards, which are `<figure>`s). **`image-viewer`**
(`js/images-viewer.js`): `src`, `prompt`, `meta`, `video`, `index`, `total`,
`buttons` (`id`, `label`, `icon`, `on`), `labels`; actions `press(id)`,
`step(1 | -1)`. `image-home` (nothing made yet): `heading`, `sub`, `styles` (`k`,
`name`, `art`: a CSS image), `ideas`; their buttons are in `items`, in that
order.

**Documents** (`js/docs-view.js`, `js/docs/side.js`, `js/docs/map.js`). What is pressed in these parts carries
what Prism's own buttons do, and the page hears it: `data-dv` (each choice, tool, action and row tells its `dv`), with
`data-path` and `data-line`. A row stands in an element with the class `dv-row`, `data-key`, `data-path` and
`data-kind`, and what is pressed of it has `data-dv-hit`; a tab has `data-tab`. Keys, menus and dragging then work.
`docs-start`: `heading`, `body`, `choices`. `docs-head`: `heading`, `tools` (`dv`, `label`, `icon`, `path`, `menu`,
`pressed`, `id`). `docs-search`: `query`, `placeholder`, `clear`, `note`; in the graph also `type(text)` and `key(event)`,
elsewhere the field has `data-dv-q` and there is `clear()`. `docs-rows`: `groups` (`id`, `label`, `rows`), `none`, `moreLabel`. `docs-bar`: `label`,
`tabs`, `newTab`, `state`, `warn`, `tools`; actions `tab(id)`, `close(id)`. `docs-alert`: `heading`, `body`, `acts`.
`docs-empty`: `icon`, `body`, `action`. `docs-links`: `back`, `named`. `docs-side-tabs`: `value`, `options`; `choose(id)`.
`docs-outline`: `rows` (`i`: pressed with `data-i`), `none`. `docs-near`: `label`, `about`, `value`, `map`; `far(n)`, `map()`.
`docs-map-foot`: `groups`, `count`, `hint`, `zooms`; `toggle(id)`, `zoom(id)`, `point(id)`.

**`workbench-header`** (`js/workbench.js`): `tabs` (`id`, `name`, `kind`,
`title`, `icon`, `active`, `dirty`, `running`), `maximized`, `labels`; actions
`select(id)`, `close(id)`, `quickOpen()`, `newBrowser()`, `maximize()`,
`hide()`. **`inspector`** (`js/inspector.js`): `value`, `tabs` (`id`, `label`,
`icon`, `count`), `closeLabel`; actions `tab(id)`, `close()`; slots `head`
(Prism's tabs and close button) and `body` (the page). **`tooltip`** (`js/tooltip.js`): `shown`, `title`, `desc`,
`rows` (name and value pairs), `side`, `box` (the control's place). **`jump`** (to the latest): `shown`, `count`; its part is
`hidden` while there is nothing below. **`onboarding-card`**: `heading`,
`body`, `sub`, `points`, `fine`, `account`, `mark`, and its buttons and links
in `items`.

**Subagents and hand-offs** (`js/agents.js`, `js/groups.js`). `agent-row`: `id`,
`status` (`running`, `awaiting`, `failed`, `stopped`, `done`), `word` (it in
words), `title`, `type`, `tags`, `now` (`null` or `verb`, `text`, `warn`,
`bad`), `badge` (`null` or `text`, `tone`), `added`, `removed`, `time`, `tip`,
`open`, `prompt`, `model`, `readOnly`, `report` (there is one), `labels`; action
`toggle()`; slots `head` (Prism's head row) and `body` (what unfolds: task,
steps, report). `agent-group` (several started together): `id`, `status`,
`title`, `state`, `total`, `running`, `failed`, `done`, `time`, `open`; action
`toggle()`; slots `head`, `body` (the rows). `handoff-row` (a group's lead hands
work on): `id`, `member`, `status` (also `queued`, `asking`), `word`, `who`
(`from`, `to`: `seed`, `name`, `color`, `working`), `tags`, `now`, `time`, `tip`, `open`,
`brief`, `images` (how many), `labels`; action `toggle()`; slots `head`, `peek`
(pictures), `body`.

**Keep working** (`js/keep-chip.js`, `js/persist-rows.js`). `keep-chip`: in the
box, `kind` `'chip'`, `label`, `done` (the done-when), `limits`, `open`,
`offLabel`, `tip`; actions `open()`, `off()`. In a group's header, `kind`
`'pill'`, `state`, `text`, `icon`, `open` (it is a button: `press()`).
`keep-popover`: `label`, `value`, `placeholder`, `rows` (`id` `cost` / `time`,
`label`, `value`, `options`: `value`, `label`, `checked`; `custom`: `null` or
`label`, `aria`, `value`), `notes`, `hint` and `editLabel` (a group's limits are
set in its panel), `offLabel`; actions `type(text)`, `set(row, value)` (a
`value` of an option), `custom(amount)`, `edit()`, `off()`, `close()`. Focus your
own field; Enter and Esc are yours to handle. `keep-menu`: `title` and `checks`
(`name`, `what`, `last`, `tone`) of what a finish is checked against, `revised`,
`choices` (`'sep'` or `id` to press, `act`, `label`, `icon`). `room-menu` (a
row of the group's panel): `label`, `foot`, `entries` (`kind` `choice`: `id`,
`value`, `label`, `desc`, `icon`, `checked`; `row`: `label`, `options`: `id`,
`label`, `checked`; `amount`: `label`, `value`, `input` to `change`, `id` and
`set` to press; `label`; `sep`). Press a choice with `press(id)`.

**The group's tab** (`js/groups.js`): `group-budget`: `heading`, `run`, `meters`
(`label`, `amount`, `at` percent, `warn`); `group-plan`: `heading`, `revision`,
`empty` (words when there is none); slot `body` (the plan, drawn by Prism).

**The composer and the conversation.** `mention-menu` (`/`, `$`, `@`): `title`,
`rows` (`id`, `name`, `desc`, `icon`, `selected`); `press(id)` picks one (don't
let the press take the focus from the message box). `message-actions`: `side`
(`user` / `ai`), `version` (`'1/2'`), `note`, `zh` (`''`, `orig`, `conv`), its
buttons in `items` (`data.action`). `context-meter`: `used`, `limit`, `percent`
(`null` when unknown), `warn`, `label`; `press(undefined, box)` opens the usage.

**Workbench** (`js/workbench.js`, `js/browser.js`, `js/docview.js`).
`file-header` (over a file or a diff; draw nothing for `kind` `job` and
`browser`): `kind`, `path`, `parts`, `dirty`, `readonly`, `markdown` (`''`,
`preview`, `source`), `added`, `removed`, `canSave`, `canOpen`, `canReload`,
`labels`; actions `save()`, `copyPath()`, `reload()`, `open()`, `view(value)`.
`diff-view`: `path`, `added`, `removed`, `edits` (`label`, `rows`: `type` `add` /
`del` / `ctx` / `hunk` / `meta`, `old`, `new`, `text`). `job-header`: `command`,
`cwd`, `status`, `text`, `tone`, `url`, `stopping`, `follow`, `labels`; actions
`url()`, `stop()`, `follow()`. `quick-open`: `query`, `root`, `placeholder`,
`rows` (`kind` `file` / `url`, `name`, `dir`, `active`), `loading`, `empty`,
`labels`; actions `query(text)`, `move(step)`, `choose(index)`, `close()`; focus
your own field. `browser-bar`: `url`, `loading`, `labels`; actions `back()`,
`forward()`, `reload()`, `stop()`, `external()`, `go(text)`. `document-bar`:
`kind` `pdf` (`page`, `pages`, `zoom`; its buttons in `items`, `data.pdf`) or
`sheet` (`ref`, `cell`).

**Images.** `image-work`: `gen`, `path`, `src`, `prompt`, `starred`, `picking`,
`selected`, `mark` (a video's length, or a count), `video`, and its buttons in
`items`. `works-bar`: `picking`, `count`, `shows` (`value`, `label`, `active`),
`query`; its buttons and search field in `items`. `works-grid` (all works):
`note` (when there is nothing), `picking`, `days` (`label`, `cells`: `gen`,
`path`, `at` (when it was made), `src` (`''` until loaded), `ratio`, `prompt`,
`starred`, `selected`, `video`, `mark`), `labels`; actions `load(path)`,
`open(path, gen, box)`, `star(path, gen)`, `select(path, gen)` (pick or unpick
one, starting to choose several). `image-menu` (size, more, models): `title`, `sections`
(`title`, `value`, `note`, `items`: ids), `notes`, `groups` (models: `title`,
`items`); the choices and fields are in `items`.

**`first-run`** (the card a new install shows; `js/providers/onboard.js`): as
`firstRun` of `home`; actions `preset(id)`, `moreServers()`, `moreProviders()`.

**`about-hero`** (`js/settings.js`): `app`, `tagline`, `logo` (markup),
`version`, `status` (`null` or `tone`, `text`), `update` (`label`, `busy`,
`install`), `releases`; actions `update()`, `releases()`.

**The provider's page** (`js/providers/page.js`, each with `pid` and the words
it needs). `provider-head`: the name, `logo`, `tone`, `status`, `bits`,
`badges`, `model`, `checking`. `provider-connection`: `self`, then `location`,
`host`, `url`, `urlError`, `warnings`, `key`, or for a cloud one `format`,
`baseUrl`, `variant`, `endpoint`. `provider-alert`: `code`, `title`, `hint`,
`link`, `detail`. `provider-models`: `filter`, `query`, `check`, `columns`,
`groups` (a maker's `rows`), `empty`, `showAll`, `preview` (of a sync), `low`.
`provider-advanced`: `open`, `display`, `headers`, `webTools`, `env`,
`overrides` (rows with `caps` and `sampling`), `remove`. Actions of all five:
`click(what, more)` and `change(field, value, more)` (Prism's own page
actions and fields), `input(field, value)` (an address as it is typed),
`search(text)`, `saveKey(text)`, `open(url)`.

**The group forms** (`js/groups-view.js`). `group-create`: `step` (words), `steps` (the names of
both), `current` (0 or 1, as `group-step2` has them), `title`,
`sub`, `groupName`, `description`, `folder`, `from`, `error`, `cancel`,
`next`, `busy`; actions `set('name' | 'description', text)`, `from(value)`,
`folder(path)`, `next()`, `back()`. `group-member` (the member dialog, which
the part draws whole): `title`, `intro`, `seed`, `member`, `color`, `roles`,
`position`, `kind`, `model`, `perm`, `persona`, `lead`, `leadNote`, `error`,
`busy`, `remove`, `cancel`, `close`, `save`; actions `set(field, value)`,
`role(key)`, `remove()`, `close()`, `save()`.
**`form-layer`** (`js/form-data.js`): a form dialog, for the part to draw
whole: `title`, `closeLabel`, `wide`, `blocks`, `error`, `footnote`, `footer`
(buttons: `primary`, `cancel`), `stamp`, `caret` and `turn` (the field Prism put
the caret in). A block's `t` is `field` (`label`, `note`, its `blocks`), `label`,
`text` (a field), `select`, `note` (`segments` with `code` marked, `actions`),
`check`, `seg`, `suggest`, `pairs` (`rows` of `name`,
`value`, `remove`; `add`), `more`, `result`, `chips`, `row` (`blocks` on one
line) or `button` (`link`, `folder`). **No field's
value is in the data**: `value(id)` reads it, and a part must put it into its
box itself, never give it to anything that writes it into an attribute.
Actions: `value(id)`, `set(id, value)`, `press(id)`, `down(id)`,
`paste(id, text)`, `key(id, key, shift)`, `blur(id)`, `close()`. A form with
something this can't say has no `blocks`: show it as it is
(`<slot name="rest">`).
**`add-provider`** (the palette behind ⌘K, `js/providers/palette.js`): while
`step` is `list`, `query`, `items` (`id`, `group`, `name`, `sub`, `meta`, `ok`,
`logo`, `disabled`), `loading`, `empty`, `title`, `placeholder`, `close`,
`keys`; actions `query(text)`, `pick(id)`, `close()`. Its forms come as a
`form-layer`'s data, with `sub` (a note), `logo`, and the blocks `select`
(`value`, `options`) and `label` besides; `escape()` goes back a step.
**`group-tab-head`** has `heading`, `desc`, `paused`, `why`;
**`group-meter`** (a run's budget) `heading`, `amount`, `at` (percent), `warn`;
**`group-tab-members`** `heading` and `members` (`id`, `name`, `color`, `lead`, `line`, `tip`,
`state`, `at`).

**`theme-card`** also has `heading`, `page` and `colours` (CSS, of its
preview), **`policy-card`** `heading`, `desc` and `tone` (the policy), and
**`skill-row`** `heading` and `desc`, with its buttons in `items`.
**`skill-roots`** (where skills are looked for) has `title`, `open`, `roots` (`path`, `scope`) and
`desc`; its button is in `items`.

**`badge`** has the common props and `tone` (`warning`, `danger`, `success` or none).
**`feed-working`** (who is at work in a group's room, while they are): `members`
(`id`, `name`, `color`), `more` (how many aren't among them), `words`, `elapsed`, and
`waiting`: they wait for your answer. **`job-output`** (what a
background program wrote): `text` (as it came), `skipped` (words, when some of it is left out),
`running`, `exitCode`, `command`, `follow`; action `follow(on)`. **`workbench-resize`** (the
panel's edge): `width`, `min`, `max`, `rest` (all px), `label`; actions `live(px)` while it is held
and `keep(px)`. **`workbench-note`** (in place of a file): `words`,
`busy` (it is being read) and `bad` (it can't be shown).

**`mcp-card`** and **`host-card`** have the common props and `heading`,
`state`, `target`, `about`, `tone`, `busy` and `mark` (markup) of their first
row, its buttons in `items`; they take `<slot name="head">` (Prism's row, left
out by a theme that writes it) and a `<slot>` for what hangs under it.
**`host-row`** has `offer` (a found one that can be added; else it is a card's
own row), `heading`, `from` (where it was found), `line` (its command or
address, what a skill is for, or why one can't load), `path` (only of a skill
that can't load), `notes` (of an installed theme: what to know about it, or why
it can't be used), `mono`, `mark`; an installed theme's homepage is the `items`
entry with the tag `A`. **`connector-card`** has
`heading`, `state`, `at`, `busy`, `logo` (markup) and `<slot name="desc">`.
**`connector-page`** (one service's own; `js/connectors-page.js`): `logo`,
`heading`, `desc`, `back`, `disconnect`, `on`, `useLabel`, `access` (`null` or
`text`, `code`, `actions`: `do`, `label`, `main`), `paused`, `sections`
(`title`, `desc`, `tools`: `name`, `said`, `desc`, `on`); action
`press(do, tool)` (`back`, `disconnect`, `toggle`, `tool`, and `do`). It takes
`<slot name="problem">`: what is wrong, with its own words.
**`provider-row`** has `heading`, `line`, `tone`, `busy`, `logo`.
**`group-pick`** (no group chosen) has `heading`, `sub`; **`group-step2`**
`step`, `heading`, `sub`; their button is in `items`.

**`settings-nav`** (the section list): `query`; `groups` (lists of `id`,
`label`, `icon`, `active`); `empty` (when a search finds nothing); `links`
(`label`, `url`); `labels.search`. Actions: `select(id)`, `search(text)`,
`first()` (Enter in the search box), `link(url)`. A part that consumes `Esc` in
its search box should stop it there, or Settings closes.

**`settings-dialog`** (the frame): `title`, `open`, `tab`, `tabLabel`,
`closeLabel`, `clearLabel` (of a search), `nav` (what `settings-nav` is told, so
the frame can draw the section list itself); actions `close()` and those of
`settings-nav`. A frame that draws the list hides Prism's (`.pr-set-nav`) in its
style sheet. It takes `<slot name="header">` and `<slot name="body">` (the
section list and the page), or one `<slot>` for both.

**`settings-card`** and **`settings-row`** have the common props and, for a card,
`id`, `label`, `sub`, `icon`, `hit` (the title matches the search); for a row,
`label`, `desc`, `hidden` (folded away), `icon` (its leading glyph, if any).
A card takes `<slot name="title">` apart from the `<slot>` of its rows; a row
takes `<slot name="copy">` (its words), `<slot name="control">` and `<slot
name="icon">`. A theme that
writes the words itself leaves the `copy` or `title` piece out and keeps the
other.
