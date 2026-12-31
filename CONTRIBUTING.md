# Contributing to Prism

Thank you for helping make Prism better! This guide explains how to propose changes and what to expect from review. It is short on purpose; if something is unclear, ask in an issue.

## Ways to help

- **Report a bug.** Search the [issues](https://github.com/NoobBandi/Prism/issues) first. Include the Prism version (Settings › About), your OS, the provider and model, the steps to reproduce, what you expected and what happened. Remove API keys and private paths from logs and screenshots.
- **Suggest a feature.** Open an issue that explains the problem you want solved and how you would use it, not only the solution.
- **Fix a bug or improve the docs.** These are the easiest pull requests to review and merge.
- **Improve a translation.** Prism ships in English and Traditional Chinese.

## Before you start

- **Open an issue before any non-trivial change** (anything beyond a bug fix or a small docs fix) and wait for the maintainer to agree on the approach. This saves you from writing code that cannot be merged.
- **UI and design changes need agreement first.** Prism has a deliberate look and feel; please share a sketch or screenshot in the issue before building it.
- **Want to take an issue?** Leave a comment so the work is not done twice.
- **Keep one pull request about one thing.** Unrelated fixes and refactors go in separate pull requests.

Things that are unlikely to be merged:

- Large refactors or style-only rewrites that do not change behaviour.
- New dependencies without a clear reason (the UI deliberately uses plain ES modules with no bundler).
- Features whose maintenance cost outweighs how many people would use them.
- Changes you have not run yourself.

## Development setup

Requirements:

- Rust 1.80+ ([rustup](https://rustup.rs))
- Node.js 24+
- `git` on your PATH (used for checkpoints and their tests)
- On Linux, the [Tauri system dependencies](https://tauri.app/start/prerequisites/#linux)

```bash
git clone https://github.com/<you>/Prism.git
cd Prism

# Desktop app
cd app && npm install
npx tauri dev                  # run in development
cd ..

# Browser UI against the real engine: http://127.0.0.1:7878/
cargo run -p prism-bridge --bin prism-devserver
# …or against scripted mock events (no provider or API key needed)
cargo run -p prism-bridge --bin prism-devserver -- --mock

# Terminal front-end
cargo run -p prism-cli
```

On macOS, `scripts/macos-dev-signing.sh setup` (once) and then `scripts/macos-dev-signing.sh build` sign local builds with one self-signed certificate, so the keychain stops asking for your password after every rebuild.

### Repository layout

```text
crates/protocol   Types shared by the engine and UI: messages, model requests, stream events, ops
crates/config     ~/.prism/config.toml, provider presets, endpoint resolving, keyring access, MCP
crates/notes      The documents folder: its files and the links between the notes
crates/engine     The agent engine
  provider/         OpenAI-compatible, Anthropic, Gemini, OpenAI Responses, models.dev catalog
  agent/            Thread loop (one tokio task per conversation), cancel, interject, build/plan
  tools/            Tool trait, registry and the built-in tools
  policy/           Approval levels, workspace sandboxing, command rules
  context/          Token metering, compaction, AGENTS.md
  store/            Conversation store, shadow-git checkpoints
crates/cli        `prism` terminal front-end (REPL / exec)
crates/bridge     UI bridge shared by Tauri and the dev server, attachment extraction,
                    plus `prism-devserver` (real and `--mock`)
app/src-tauri     Tauri 2 shell
app/ui            The Prism UI (plain ES modules, no bundler)
docs/BRIDGE.md    UI ↔ engine call protocol
licenses/         Preserved upstream notices
```

### Checks

Run these before you open a pull request. CI runs the same checks.

```bash
cargo test --workspace --exclude prism-app    # engine, config, bridge, CLI tests
cargo check -p prism-app                      # desktop shell compiles
for f in $(find app/ui/js -name '*.js'); do node --check "$f"; done   # UI syntax check
node --test 'app/tests/*.mjs'                 # UI unit tests (Node 22 or later)
```

## Making changes

- **Follow the style of the surrounding code.** The code base is not run through `rustfmt`, so do not reformat whole files; a diff should only touch the lines your change needs.
- **Add tests** for engine, config and bridge changes, and for UI logic that works without a page (`app/tests/<what>.test.mjs`). A module that looks at the page while it loads can be tested too: import `app/tests/lib/page.mjs` first, then the module with `await import(…)`. Test behaviour, not implementation details.
- **Translate new UI text.** Every string shown in the UI goes through `t()` and needs both a `zhTW` and an `en` entry (see `app/ui/js/i18n.js` and `app/ui/js/i18n/`).
- **Test UI changes by hand**, in the app or in the mock devserver, in both languages and in light and dark themes where it matters.
- **Respect the upstream license.** Parts of the UI come from [Obsidian Prism](https://github.com/RMvdesi/obsidian-prism) (GPL-3.0-only), whose terms require modified files to say so:
  - If you change a file whose header says it is derived from Obsidian Prism, keep that header and update its modification dates.
  - Do not edit the files copied unchanged into `app/ui/vendor/prism/` and `app/ui/styles/prism/`; change the code that uses them instead.
  - Do not remove or reword attribution in `NOTICE`, `THIRD_PARTY_NOTICES.md`, `licenses/` or Settings › About.
  - If you add third-party code, its license must be compatible with GPL-3.0-only, and it must be listed in `THIRD_PARTY_NOTICES.md`.

### Icons and colour

These keep the interface calm and even. Follow them in new screens too.

- **No box, circle or border behind an icon.** The exceptions are real buttons, controls on top of a photo, and avatars.
- **Three sizes:** 16 px in one-line rows, 18 px in rows with a title and a second line, 28 px on empty pages (24 px in a small panel).
- **Line icons up.** In a two-line row the icon sits on the title line, and every row of a list gives it the same width.
- **Muted at rest.** Use colour only to show a state, with words beside it that say the same.
- **No neon, glow or gradients** on icons, buttons and cards. Keep motion short, and still when the reduced-motion setting is on. The logo on a new conversation is a book to play with; it moves when somebody touches it and holds still in the background, in battery saver and with motion off.
- **Decoration costs no power.** A page left alone draws nothing: no frames are asked for once the last movement has come to rest, and nothing draws more than 60 times a second.
- **The app icon.** On macOS 26 and later it is `app/src-tauri/icons/Prism.icon`: a background and one picture, the book, with the glass effect turned off: the light on its pages is the artwork's own. At 32 px and below the flat icons use a simpler, larger book. After changing it, push, take `Assets.car` from the **App icon** workflow (or run `icons/build-glass.sh` with Xcode 26) and commit it too. Older macOS, Windows and Linux use the flat icons beside it.
- **Add screenshots** of new or changed screens, in dark and light, to the pull request.

### Commit messages

Commits follow [Conventional Commits](https://www.conventionalcommits.org/): a type, the area in brackets if one fits, a colon, and a short description in plain words.

```text
feat(mcp): sign in to remote servers in the browser
fix(ui): centre the text of small buttons
perf(engine): cache prompts on OpenRouter
docs: explain MCP server settings
chore: release v0.3.0
```

| Type | For |
| --- | --- |
| `feat` | something new for people who use Prism |
| `fix` | a bug fix |
| `perf` | faster, lighter or cheaper, same behaviour |
| `refactor` | code changes that alter no behaviour |
| `style` | code formatting only (a changed look is `feat` or `fix`) |
| `test`, `docs`, `build`, `ci` | what they say |
| `chore` | everything else, such as releases |

Common areas: `engine`, `config`, `bridge`, `cli`, `protocol`, `ui`, `app` (the Tauri shell), or a feature such as `mcp` or `groups`. Mark a breaking change with `!` (`feat(config)!: …`). One change per commit: keep a fix apart from a feature. Keep the subject under about 70 characters and explain the why in the body when it is not obvious.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Make your change, with the checks above passing.
3. Open a pull request and fill in the template:
   - what the change does and why, with a link to the issue (`Fixes #123`);
   - how you tested it;
   - before-and-after screenshots or a short video for anything visible.
4. Respond to review. Push follow-up commits to the same branch; do not open a new pull request for the same change.

Good to know:

- **CI on a first contribution** waits until the maintainer approves it to run; this is a GitHub rule for forks, not a sign that something is wrong.
- **Opening a pull request does not guarantee a merge.** A change may be declined if it does not fit Prism's direction, even when the code is good. Agreeing on the approach in an issue first is the best way to avoid this.
- **Please be patient.** Prism is maintained by one person. A friendly reminder after a week of silence is fine.

### Using AI tools

Prism is an AI coding agent, so of course you may use AI tools to help you. But you are responsible for your contribution:

- Understand every line you submit, and run it yourself before asking for review.
- Write the pull request description and replies in your own words. Keep them short; long generated text is hard to review.
- Writing in another language and translating it is fine; feel free to include your original text as well.

## Security issues

Do not report security problems in a public issue. Use [**Report a vulnerability**](https://github.com/NoobBandi/Prism/security/advisories/new) under the repository's Security tab, so it can be fixed before details are public.

## Conduct

Be kind and assume good intent. Written communication is hard, especially across languages. Harassment or personal attacks are not tolerated, and the maintainer may hide comments, close discussions or block accounts that cross that line.

## License

Prism is licensed under the [GNU General Public License v3.0 only](LICENSE). By submitting a contribution, you agree that it is licensed under the same terms. There is no CLA to sign.
