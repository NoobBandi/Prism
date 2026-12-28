# The YunUI theme

Puts [YunUI](https://github.com/YuhuanStudio/YunUI)'s components on Prism's own controls, and draws Prism's parts with them.

`build.mjs` renders the real YunUI components, collects the styles that apply to them and writes them for Prism's controls, as the files in `map/` pair them, one for each area of the app, to `app/ui/themes/yunui/<area>.gen.css`. Those files are committed: running or building Prism needs none of this.

```bash
cd app/themes/yunui
npm install
npm run build              # after changing a map or a part
npm run build:css -- chat  # one area's map only
npm run build:parts        # the parts only
npm run update             # pin YunUI's newest commit on main, then build
npm run update -- v0.2.21  # or a tag or commit
npm run check              # after merging upstream: is a control gone, is the CSS out of date?
```

- **Parts:** `parts/` holds the pieces YunUI draws itself: a whole reply (`reply.jsx`), the composer (`box.jsx`), decisions (`decide.jsx`), and `regions/` for the sidebar, title bar, home, Settings, Projects, Groups and Images. Each only translates Prism's data into the props of YunUI components. The bigger the component, the more an update of YunUI carries over by itself.
- **Colours:** YunUI's presets and palettes go to `palettes.gen.css` (only the variables that change) and `palettes.gen.js` (names and swatches for Settings). Its rules for a brand colour and true black are generated with the controls'. Chinese names are in `names.mjs`; a new preset builds without one.
- **Give another control YunUI's look:** add a line to its area in `map/`: `fit: true` for YunUI's shape, height, padding and type in Prism's place, `look: true` (paint only) where that breaks Prism's markup.
- **What no map covers yet:** the control keeps Prism's shape in YunUI's colours (`tokens.mjs`). YunUI is never written again by hand here: a part is YunUI, or it is Prism's own. `app/ui/themes/yunui/<area>.css` only holds what a generated part needs to show on Prism's markup.
- **How Prism finds the theme:** `app/ui/themes/index.js`, read by `app/ui/js/theme.js`.
