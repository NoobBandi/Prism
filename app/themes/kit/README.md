# The theme kit

What it takes to draw Prism with a library of React components. The kit writes each of
Prism's parts once, over about fifty small components; a theme says which of its library's
components each of them is. `../shadcn`, `../heroui` and `../once-ui` are made this way.
`../yunui` writes its own parts, and takes from the kit whatever it doesn't write.

## A new theme

A folder beside this one with three files:

| File | What it is |
| --- | --- |
| `package.json` | The library, `react`, `react-dom`, `esbuild`, `postcss`, `tailwindcss`, `@tailwindcss/postcss`; `"build": "node ../kit/build.mjs ."` |
| `theme.config.mjs` | Its id, name, style sheet and colours |
| `ui.jsx` | Its components, under the kit's names |

`npm run build` writes `app/ui/themes/<id>/` (`parts.js`, `theme.js`, `LICENSES.txt`). Beside
them goes a hand-written `theme.css`, for the little that stays Prism's own markup. List the
theme in `app/ui/themes/index.js`, and its id in `BUILT_IN` (`crates/bridge/src/user_themes.rs`).
`npm run build -- --check` fails when what is built is out of date.

## `ui.jsx`

A part is left out, and drawn by Prism, when a component it needs is missing: a theme can
start with a few and grow. `add(name, needs, …)` in the files here says what each part needs.
The props are the ones used in `../shadcn/ui.jsx`, the shortest complete example.

- **Pressed:** `Button`, `IconButton`, `MenuButton`, `Choice`, `Item`, `NavItem`
- **Filled in:** `Input` (`area`, `secret`, `loose`), `Search`, `Number`, `Select`, `Segmented`, `Tabs`, `Switch`, `Check`, `Field`
- **Boxes:** `Card`, `Group`, `Setting`, `Rows`, `Fold`, `Frame`, `Pre`, `Table`, `Bar`, `Line`, `Nav`, `NavGroup`
- **Over the page:** `Dialog`, `Menu`, `Popover`, `Floating` (`quiet`: it leaves the focus where it is), `Tip`, `Command`, `Toast`
- **Small:** `Text`, `Badge`, `Dot`, `Mark`, `Delta`, `Meter`, `Avatar`, `Bubble`, `Code`, `Kbd`, `Spinner`, `Notice`, `Empty`
- **The message box:** `Box`, `File`, `Suggest`, `Plus`, `Send`, `Stop`
- `icons`: the kit's own icons. `glyphs`: Prism's icon names, for its own markup too
- `NavItem` takes `more` (`label`, `icon`, `onPress`): a button at the row's end that comes with the pointer, in
  `[data-nav-row]` > `[data-nav-more]`; its `end` is `[data-nav-end]` and makes room
- `Input` with `secret` takes `peek`, the words of the button that shows what was typed and hides it
- `wrap(node)`: providers around every part. `parts({ part, region, Icon })`: parts of the theme's own, over the kit's

`attrs` go on the element that is pressed or typed in: Prism finds it by them.

## A new feature in Prism

A feature made of Prism's usual pieces needs nothing here: buttons (`.pr-btn`, `.pv-btn`),
selects, switches, number fields, the rows and cards of Settings, menus (`openMenuAt`),
dialogs (`dialogs.js`), forms (`formModal`) and toasts are drawn by every theme already.
Build it of those first.

For something of a kind there isn't yet:

1. **Name it.** Add its place to `PLACES` (`app/ui/js/theme-hooks.js`), and to `docs/THEME-HOOKS.md`.
2. **Tell of it.** Say what it shows and what can be done with it, as data and actions:
   `describe('my-feature', (el) => ({ props, act }))` beside the code that owns it.
3. **Draw it once.** `add('my-feature', ['Card', 'Button'], region((p, act) => …))` in one of the
   files here, over the components above. All four themes have it, each in its own look.
   Words Prism keeps are typed with `useTyped`, or letters are lost.
4. **Tell its story.** Add it to `../check/stories.mjs`.
5. `npm run build` in each theme.

`node scripts/theme-hooks.mjs` (CI runs it) fails when something is told to themes and not
drawn here. A place whose drawing would be the same words in a frame can hand Prism's own
piece on: `<slot name="…">`.

## Checking

```sh
cargo build -p prism-bridge --bin prism-devserver
cd app/themes/check && npm install && npx playwright install webkit
npm run check                          # every story in every theme, about two minutes
npm run check -- shadcn --story forms  # one of them; --mode dark, --shots <folder>
```

On a Mac the same stories run in the desktop app itself, where a scroll bar takes room, words come from
an input method and the app's own policy holds. One window after another, so about a quarter of an hour:

```sh
cargo build -p prism-app
npm run check -- --desktop
npm run perf    # what each theme costs beside Prism's own look; with nothing else running
```

It uses Prism as a person does, by mouse and keyboard, on the mock engine. On every screen it
looks for places a theme lost, controls still in Prism's own markup, errors and words that
don't fit; the stories answer approvals and questions, type fast into every field and choose
every theme from every other. It also watches what a still picture doesn't show: a conversation that goes aside,
and elements that are taken out and put back while nothing changes.

## Shadow roots

Each part is a React root in a shadow root, so neither side's styles reach the other. The kit
sees to what libraries don't expect there: portals go to a layer over the page, `:root` in
their styles is the host, and they are told what really has the focus and what was really
pressed. `host.inside` in the config puts attributes a library reads from `<html>` on a box inside.

A component that throws brings back Prism's own drawing of that part.

## Approvals

The buttons are the theme's; what is asked about is Prism's own piece (`<slot name="body">`).
