# pi-grok-ui

A Grok Build-style terminal UI for Pi. Fullscreen mode adds a welcome menu, a Git status bar, and a sticky prompt you can click to jump back to your question. Regular mode keeps the conversation in terminal scrollback. Both modes show skill invocations as user prompts and let you expand tool calls and thinking blocks.

## Install from Git

Requires Git, Node.js 22.19.0 or later, and Pi `>=1.8.0 <2`. Install the extension and both themes, then launch Pi.

```sh
pi install git:github.com/nicholasxjy/pi-grok-ui
pi
```

- **Project only.** Run `pi install -l git:github.com/nicholasxjy/pi-grok-ui` in the project root. Pi loads the package once you trust the project.
- **Local checkout.** Run `pi -e ./src/index.ts` to try it once or `pi install "$PWD"` to install it.
- **Manage.** Check the installation with `pi list`. Update with `pi update git:github.com/nicholasxjy/pi-grok-ui`.

## Configuration

Merge the fields you want into `~/.pi/agent/settings.json` (user) or `.pi/settings.json` (trusted project). `pi install` writes the `packages` entry. The other fields below select the day theme and add Codemode to your existing tools.

```json
{
  "packages": ["git:github.com/nicholasxjy/pi-grok-ui"],
  "theme": "grok-ui-day",
  "defaultTools": ["+codemode"]
}
```

| Pi setting | Values and effect |
| --- | --- |
| `theme` | `grok-ui-day`, `grok-ui-night`, `system`, or another Pi theme. Leave unset to match the terminal's light or dark appearance at startup. |
| `tuiMode` | `fullscreen` (default) or `regular`. For one launch, use `pi --tui-mode regular`. |
| `quietStartup` | `false` (default) shows loaded resources below the welcome screen. `true` or `"header"` hides the list. |
| `hideThinkingBlock` | With `false` (default), both modes preview the last three wrapped lines of thinking in place. An `…` above them marks earlier lines. The block folds to a single `Thought` row as soon as thinking ends, with elapsed time when available. With `true`, the live preview is hidden. |
| `editorPaddingX` / `outputPad` | Horizontal padding in cells. The editor accepts `0`–`3` (default `0`), the transcript `0` or `1` (default `1`). |
| `autocompleteMaxVisible` | `3`–`20` (Pi default `5`). The slash menu shows up to eight entries at the default and caps custom limits at eight. |
| `defaultTools` | `"+codemode"` adds nested tool calls. For one launch, use `pi --tools +codemode`. |
| `defaultProvider` / `defaultModel` / `defaultThinkingLevel` | Set the startup provider, model, and reasoning level shown in the editor or footer. `/model` opens Pi's model picker. |

Use `/grok-theme` to open the picker or `/grok-theme auto` / `/grok-theme day` to switch directly. All accepted arguments are listed below. `system`, `grok-ui-day`, and `grok-ui-night` also appear in `/settings`.

- **Auto** — `auto`, `system`, `grokauto`, `grok-auto`, `grok-ui-auto` (switches to Pi's `system` theme to inherit the terminal's light/dark colors)
- **Day** — `day`, `grokday`, `grok-day`, `light`, `grok-ui-day`
- **Night** — `night`, `groknight`, `grok-night`, `dark`, `grok-ui-night`

Use `/reload` after editing settings or keybindings. Pi also controls scrolling, terminal colors, and image display. [Full Pi settings reference](https://docs.pi.dev/latest/settings)

## Controls

| Action | Default controls |
| --- | --- |
| Navigate the welcome or `/` menu | ↑ / ↓ to select, Enter to confirm, Esc to clear the selection. Tab completes a command. `/new` reopens the welcome screen. |
| Send or insert a newline | Enter to send, Shift+Enter or Ctrl+J for a newline. |
| Inspect a long user prompt | In fullscreen, click the prompt to expand or collapse it. With an empty editor, → expands and ← collapses the selected or most recent long prompt. |
| Run a skill | Type `/name` and any arguments. Enter or Tab completes a partial name. Enter sends the completed command. The transcript shows the invocation and time in both modes. |
| Browse skills | `/skills` lists loaded skills. Space opens a group and Enter shows a skill’s description and file path. `/skills review` opens matching details directly. Space on a skill toggles it for this session. |
| Expand tool output | Ctrl+O (`app.tools.expand`), or click a tool row in fullscreen. Reading a skill definition appears as `Skill name`. |
| Inspect thinking | Ctrl+T (`app.thinking.toggle`) toggles visibility. With an empty editor, Ctrl+E opens the full text of the selected or latest block unless you rebound that key. Press it again to return to the live preview or fold a completed block. In fullscreen, click a block to toggle it or use ← / → on the selected block. |

A standalone skill name inside a sentence, such as `please use /review here`, supports completion and uses the command color. The model receives the sentence as typed. A leading `/review` loads the instructions and passes the arguments to the skill. `Ctrl+O` expands model tool output and keeps the skill invocation on its user row.

The slash menu lists skills loaded by Pi. When a skill shares a name with a command, the menu shows a qualified invocation such as `/local:review`. Pi’s `/skill:name` form remains available. Set `enableSkillCommands` to `false` to turn off skill command completion and short aliases.

Sent prompts preserve literal Markdown and inline `@file` references. Fullscreen shows the submission time on the first line and aligns wrapped text beneath it. Recognized skill and prompt-template names use the command color. In regular mode, ordinary messages use Grok’s minimal presentation with a bold prompt and the full text in terminal scrollback.

`/hotkeys` lists active bindings. To add a second expansion key, merge `{"app.tools.expand": ["ctrl+o", "ctrl+shift+o"]}` into `~/.pi/agent/keybindings.json`. [Pi keybindings reference](https://docs.pi.dev/latest/keybindings)

The Git bar shows the branch and net lines added or removed across staged and unstaged changes to tracked files, relative to `HEAD`. Completed tool and Codemode calls fold to a single summary line (including edit diff counts and Codemode call counts) while live output and errors stay visible; press `Ctrl+O` or click a tool row to expand commands, diffs, nested calls, and full output. Title a shell command with a leading `# Summary: ...` or a Codemode script with `// Summary: ...` (after `// @options:` if present). Load `pi-grok-ui` before extensions whose tool renderers stop the resolver chain.

## Development

Run `npm ci`, `npm run check`, and `npm test`. The offline TUI suite (`npm run test:pty`) requires Python 3, tmux, Git, and Pi 1.8.0. Override the executable with `PI_BIN` or the extension entry point with `GROK_EXTENSION`. `npm run bench` measures cached redraws and narrow-window streaming. [Design and acceptance criteria (Chinese)](./DESIGN.md)
