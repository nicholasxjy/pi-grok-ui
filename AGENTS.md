# Working on pi-grok-ui

This package changes how Pi renders an interactive session. Pi owns tool execution, model selection, keybindings, and session history. The package manifest loads `src/index.ts` and `themes/` directly. For changes to Grok Build visual parity or interaction behavior, start with [DESIGN.md](./DESIGN.md).

## Implementation boundaries

- Keep TUI setup and teardown together in `src/index.ts`. When replacing a component or switching sessions, restore decorated methods and dispose of listeners, timers, and pending Git work. Check `/reload` and `/resume` for duplicate rows or handlers.
- For editor and layout changes, preserve Pi's cursor, autocomplete, input methods, and remapped actions. Measure terminal cells with `@earendil-works/pi-tui` width helpers. Check both fullscreen and regular mode with narrow windows and wide characters.
- For tool rendering, start at `resolveToolRenderer` in `src/tools.ts`. Preserve downstream plugin components and their interactions. Resumed sessions must still show saved arguments and results when the original plugin is unavailable. Older thinking entries may lack a duration.
- For color changes, check both theme JSON files and the Grok-specific colors in `src/palette.ts`. Preserve Pi theme-token fallbacks for users who select a different theme.

## Verification

- Run `npm ci` to install the pinned development dependencies. Use `npm run check` for types and `npm test` for component and renderer behavior.
- For terminal interactions, run `npm run test:pty`. To isolate a scenario, use `python3 test/pty/test_tui.py --help`. The harness runs Pi 1.8.0 inside tmux with an offline fixture provider. [Setup and executable overrides](./README.md#development)
- For changes to colors, glyphs, or alignment against Grok Build 1.0.104, run `python3 test/pty/test_grok_parity.py`. For changes to render caching or streaming output, run `npm run bench` and compare cached redraws and streaming updates separately.
