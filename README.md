# pi-slate-ui

An editorial terminal UI for Pi with a compact bottom statusline, foldable tool output and thinking, and dark and light themes that use your terminal background.

- The statusline shows your directory, Git changes, model, and context usage, with shortcuts when space allows.
- Running and failed tools stay visible. Completed tools fold into one-line summaries.
- Fullscreen mode includes a welcome menu and keeps the latest prompt in view on long turns. Regular mode preserves native scrollback.

## Install

Requires Git, Node.js 22.19.0 or newer, and Pi `>=1.8.0 <2`.

```sh
pi install git:github.com/nicholasxjy/pi-slate-ui
pi
```

Add `-l` to install for the current project only. From a local checkout, run `pi -e ./src/index.ts` to try the extension.

## Use

| Action | Command or shortcut |
| --- | --- |
| Choose a theme | `/ui-theme` opens the picker. Pass `dark`, `light`, or `auto` to switch directly. |
| Open the skill browser | `/skills` |
| Expand tool output | `Ctrl+O` or click a tool row in fullscreen. |
| Toggle thinking | `Ctrl+T` |
| Launch with native scrollback | `pi --tui-mode regular` |

For persistent settings such as `theme` (`slate-dark`, `slate-light`, or `system`) and `tuiMode`, edit `~/.pi/agent/settings.json` or the project's `.pi/settings.json`. [Pi settings](https://docs.pi.dev/latest/settings)

## Development

```sh
npm ci
npm run check
npm test
npm run test:design
```

The design and full interaction suites (`npm run test:pty` for the latter) use Python 3, `tmux`, Git, and Pi 1.8.0. Use `PI_BIN` to select the Pi executable and `SLATE_EXTENSION` to override the extension entry point. Run `npm run bench` for rendering benchmarks. [Design and architecture (Chinese)](./DESIGN.md)
