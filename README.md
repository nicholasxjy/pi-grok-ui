# pi-slate-ui

An editorial, hierarchy-first terminal UI extension for Pi. It removes topbar chrome in favor of an adaptive two-row `agy`-style bottom statusline, pairs OKLCH-calibrated dark and light themes with native terminal background inheritance, and organizes messages, thinking, and tools into a quiet, unified two-column grid. Regular mode preserves native terminal scrollback.

## Install from Git

Requires Git, Node.js 22.19.0 or later, and Pi `>=1.8.0 <2`.

```sh
pi install git:github.com/nicholasxjy/pi-slate-ui
pi
```

- **Project only.** Run `pi install -l git:github.com/nicholasxjy/pi-slate-ui` in the project root. Pi loads the package once you trust the project.
- **Local checkout.** Run `pi -e ./src/index.ts` to try it once or `pi install "$PWD"` to install it.
- **Manage.** Check the installation with `pi list`. Update with `pi update git:github.com/nicholasxjy/pi-slate-ui`.

## Configuration

Merge the fields you want into `~/.pi/agent/settings.json` (user) or `.pi/settings.json` (trusted project).

```json
{
  "packages": ["git:github.com/nicholasxjy/pi-slate-ui"],
  "theme": "slate-dark",
  "defaultTools": ["+codemode"]
}
```

| Pi setting | Values and effect |
| --- | --- |
| `theme` | `slate-dark`, `slate-light`, `system`, or any built-in Pi theme. Slate inherits your terminal's native background color instead of painting an opaque canvas. |
| `tuiMode` | `fullscreen` (default) or `regular`. For one launch, use `pi --tui-mode regular`. |
| `quietStartup` | `false` (default) shows loaded resources cleanly in regular mode. `true` or `"header"` hides the list. |
| `hideThinkingBlock` | With `false` (default), both modes preview the last three wrapped lines of thinking on a muted rail (`…` marks earlier lines) and fold to `◇ Thought · X.Xs` when done. |
| `editorPaddingX` / `outputPad` | Horizontal cell padding. Both work cleanly alongside Slate's unified 2-column editorial rail. |
| `autocompleteMaxVisible` | `3`–`20` (Pi default `5`). The slash/file menu renders cleanly with inline counts and scrollbar up to eight visible rows. |
| `defaultTools` | `"+codemode"` adds nested JS tool execution. For one launch, use `pi --tools +codemode`. |
| `defaultProvider` / `defaultModel` / `defaultThinkingLevel` | Set startup provider, model, and reasoning effort displayed in the bottom statusline. |

Use `/ui-theme` to open the picker, or switch directly:

- **Auto** — `/ui-theme auto` or `/ui-theme system` (switches to Pi's `system` theme)
- **Dark** — `/ui-theme dark` (also accepts `night` or `slate-dark`)
- **Light** — `/ui-theme light` (also accepts `day` or `slate-light`)

Use `/reload` after editing settings or keybindings. [Full Pi settings reference](https://docs.pi.dev/latest/settings)

## Statusline & Layout

- **Adaptive statusline (`agy`-style).** Below the open-sides hairline composer, row 1 shows `directory │ git branch +added −removed │ model · effort │ context gauge` with `│` separators, automatically compacting low-priority segments (`dir -> git -> ctx -> model`) at narrow widths. Context usage turns `warning` at `75%+` and `error` at `90%+`. Row 2 shows contextual key hints and collapses automatically when terminal height drops below 18 rows.
- **3-tier tool hierarchy.** Completed tools fold to a single quiet line (`│ ✓ Read path`, `│ ✓ Edit file +2 -1`, `│ ✓ Code Mode · summary · N calls`). Live output stays visible with a pulsing indicator, and failed calls stay expanded on a bold `┃` error rail.
- **Editorial welcome & sticky prompt.** First-run fullscreen opens a quiet centered action menu (`Resume session`, `Select model`, `Changelog`, `Quit`) that disappears on your first draft character. Long scrolled turns keep your latest prompt anchored cleanly with a centered `▲` click-to-jump handle.

## Controls

| Action | Default controls |
| --- | --- |
| Navigate welcome or `/` menu | `↑` / `↓` to select, `Enter` to confirm, `Esc` to clear, `Tab` to complete. `/new` reopens the welcome screen. |
| Send or insert a newline | `Enter` to send, `Shift+Enter` or `Ctrl+J` for a newline. |
| Shell commands | Prefix with `!` (adds output to context) or `!!` (no context). |
| Expand long user prompts | Click the prompt in fullscreen, or use `→` / `←` when the editor is empty. |
| Run or browse skills | `/name args` runs a skill cleanly as a user prompt; inline `/name` highlights in prose. `/skills` opens the interactive skill browser. |
| Expand tool output | `Ctrl+O` (`app.tools.expand`), or click a tool row in fullscreen. |
| Inspect thinking | `Ctrl+T` toggles visibility; `Ctrl+E` (or click / `←` / `→` in fullscreen) expands or folds individual thinking blocks. |

Title shell commands with `# Summary: ...` or Codemode scripts with `// Summary: ...` (after `// @options:` if present). Load `pi-slate-ui` before extensions whose custom tool renderers terminate Pi's resolver chain.

## Development

Run `npm ci`, `npm run check`, `npm test`, and `npm run test:design` (verifies static OKLCH/APCA/CVD theme invariants plus live PTY breakpoint/chrome/theme checks).

The full end-to-end suite (`npm run test:pty`) requires Python 3, `tmux`, Git, and Pi 1.8.0. Override the Pi executable with `PI_BIN` or the extension entry point with `SLATE_EXTENSION`. Run `npm run bench` to measure cached redraws, narrow streaming, and expanded Codemode updates. [Design system & architecture (Chinese)](./DESIGN.md)
