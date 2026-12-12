# Working on pi-slate-ui

This package customizes how Pi renders an interactive terminal session using an editorial, hierarchy-first design. Pi owns tool execution, model selection, keybindings, and session history. The package manifest loads `src/index.ts` and `themes/` directly. For design system rules and hierarchy specs, start with [DESIGN.md](./DESIGN.md).

## Implementation boundaries

- Keep TUI setup and teardown together in `src/index.ts`. When replacing a component or switching sessions, restore decorated methods and dispose of listeners, timers, and pending Git work. Check `/reload` and `/resume` for duplicate rows or handlers.
- Keep canvas transparency native: never paint opaque viewport backgrounds or send private terminal color-override sequences; only localized bands (user prompt, selection, running/expanded tool panels) may use background theme tokens.
- For editor, statusline, and layout changes, preserve Pi's cursor, autocomplete, input methods, and remapped actions. Measure terminal cells with `@earendil-works/pi-tui` width helpers (`visibleWidth`, `truncateToWidth`). Keep adaptive statusline shrink order deterministic (`dir -> git -> ctx -> model`) and collapse hint rows below 18 terminal rows.
- For tool rendering, start at `resolveToolRenderer` in `src/tools.ts`. Preserve downstream plugin components and their interactions. Resumed sessions must still show saved arguments and results when the original plugin is unavailable. Older thinking entries may lack a duration.
- For color changes, keep `themes/slate-dark.json` and `themes/slate-light.json` calibrated for APCA tier separation, 256-color monotonicity, and deuteranopia/protanopia distinction, and preserve Pi theme-token fallbacks in `src/palette.ts`.

## Verification

- Run `npm ci` to install the pinned development dependencies. Use `npm run check` for types and `npm test` for component and renderer behavior.
- Run `npm run test:design` to verify static OKLCH/APCA/256-color/CVD invariants and live PTY layout/chrome/theme-switch invariants.
- For full terminal interaction scenarios, run `npm run test:pty`. To isolate a scenario, use `python3 test/pty/test_tui.py --help`. The harness runs Pi 1.8.0 inside tmux with an offline fixture provider. [Setup and executable overrides](./README.md#development)
- For changes to render caching or streaming output, run `npm run bench` and compare cached redraws and streaming updates separately.
