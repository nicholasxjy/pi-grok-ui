import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem, type AutocompleteProvider, CombinedAutocompleteProvider, CURSOR_MARKER, type EditorTheme,
	getKeybindings, type KeybindingsConfig, KeybindingsManager as TuiKeybindingsManager, renderFakeCursor,
	setKeybindings, stripTerminalSequences, type TUI, TUI_KEYBINDINGS, type TuiMode, visibleWidth,
} from "@earendil-works/pi-tui";
import { slateTheme } from "../src/appearance.ts";
import { SlateEditor } from "../src/editor.ts";

const commandFg = "\x1b[38;2;155;157;246m";
const [fakeCursorStart, fakeCursorEnd] = renderFakeCursor(" ").split(" ");

function makeEditor(theme: Theme, { mode = "fullscreen", rows = 40, getSkillTokens, getSkillHint, keybindings }: {
	mode?: TuiMode;
	rows?: number;
	getSkillTokens?: () => ReadonlySet<string>;
	getSkillHint?: (token: string) => string | undefined;
	keybindings?: TuiKeybindingsManager;
} = {}) {
	const tui = {
		mode,
		terminal: { rows, columns: 100 },
		requestRender() {},
		getScreenLines: () => [],
	} as unknown as TUI;
	const editorTheme: EditorTheme = {
		borderColor: (s) => theme.fg("borderMuted", s),
		selectList: {
			selectedPrefix: (s) => theme.fg("accent", s),
			selectedText: (s) => theme.fg("accent", s),
			description: (s) => theme.fg("muted", s),
			scrollInfo: (s) => theme.fg("muted", s),
			noMatch: (s) => theme.fg("muted", s),
		},
	};
	const keys = {
		getKeys: (id: string) =>
			id === "tui.select.up" ? ["up"]
			: id === "tui.select.down" ? ["down"]
			: id === "tui.select.confirm" ? ["enter"]
			: ["escape"],
		matches: () => false,
	} as unknown as KeybindingsManager;
	const editor = new SlateEditor(tui, editorTheme, (keybindings ?? keys) as KeybindingsManager, () => theme,
		undefined, undefined, undefined, undefined, getSkillTokens, getSkillHint);
	editor.focused = true;
	return editor;
}

function highlightedText(lines: readonly string[]): string[] {
	return lines.flatMap((line) => line.split(commandFg).slice(1).map((span) => stripTerminalSequences(span.split("\x1b[39m")[0])));
}

function clickEditor(editor: SlateEditor, lines: readonly string[], width: number, x: number, y: number): void {
	assert.equal(editor.handleMouse({
		type: "click", button: "left", x, y, screenX: x, screenY: y, width, height: lines.length,
		shift: false, alt: false, ctrl: false,
	})?.handled, true);
}

function assertCursor(lines: readonly string[], row: number, column: number, cell: string): void {
	for (const marker of [CURSOR_MARKER, fakeCursorStart, fakeCursorEnd]) {
		assert.equal(lines.join("\n").split(marker).length - 1, 1, `expected one ${JSON.stringify(marker)}`);
	}
	const offset = lines[row].indexOf(CURSOR_MARKER);
	assert.ok(offset >= 0, `cursor should be on row ${row}`);
	assert.equal(visibleWidth(lines[row].slice(0, offset)), column);
	assert.ok(lines[row].slice(offset).startsWith(CURSOR_MARKER + renderFakeCursor(cell)), JSON.stringify(lines[row]));
}

test("leading slash styling preserves OSC sequences, CJK and emoji in the rendered draft", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	const command = "/中文👩‍💻\x1b]8;;https://example.com\x07cmd\x1b]8;;\x07";
	editor.setText(`${command} arg`);
	const bodyLine = editor.render(60)[1];
	assert.equal(visibleWidth(bodyLine), 60);
	assert.match(stripTerminalSequences(bodyLine), /\/中文👩‍💻cmd arg/);
	assert.ok(bodyLine.includes(`${commandFg}${command}\x1b[39m${theme.getFgAnsi("text")} arg`), JSON.stringify(bodyLine));
});

for (const mode of ["fullscreen", "regular"] as const) {
	test(`${mode} composer colors exact, whitespace-separated skill tokens`, () => {
		const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
		const unicodeSkill = "/x\u0301中👩‍💻";
		let tokens: ReadonlySet<string> = new Set(["/review", unicodeSkill, "bare"]);
		const editor = makeEditor(theme, { mode, getSkillTokens: () => tokens });
		editor.setPaddingX(2);
		const text = `/unknown note\t/review\u00a0${unicodeSkill} bare /re /reviewer /review, /Review x/review\n/review done`;
		editor.setText(text);
		const lines = editor.render(100);
		const leading = mode === "fullscreen" ? ["/unknown"] : [];
		assert.deepEqual(highlightedText(lines), [...leading, "/review", unicodeSkill, "/review"]);
		assert.ok(lines.every((line) => visibleWidth(line) === 100));
		assert.ok(stripTerminalSequences(lines[mode === "fullscreen" ? 1 : 0]).includes(text.split("\n")[0].replace("\t", "    ")));

		tokens = new Set([unicodeSkill]);
		assert.deepEqual(highlightedText(editor.render(100)), [...leading, unicodeSkill]);

		editor.setText(`!echo ${unicodeSkill}`);
		assert.deepEqual(highlightedText(editor.render(100)), []);
	});
}

const probeSkill = "/local-probe";
const probeHint = "<目标 👩‍💻>";
const enter = "\r";
const tab = "\t";
const escape = "\x1b";

async function withEditorKeybindings(config: KeybindingsConfig, run: (keys: TuiKeybindingsManager) => Promise<void>): Promise<void> {
	const previous = getKeybindings();
	const keys = new TuiKeybindingsManager({
		...TUI_KEYBINDINGS,
		"app.interrupt": { defaultKeys: "escape" },
		"app.model.select": { defaultKeys: "ctrl+l" },
	}, config);
	setKeybindings(keys);
	try {
		await run(keys);
	} finally {
		setKeybindings(previous);
	}
}

function makeSkillEditor(mode: TuiMode, keybindings: TuiKeybindingsManager, getSkillHint?: (token: string) => string | undefined) {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme, { mode, keybindings, getSkillTokens: () => new Set([probeSkill]), getSkillHint });
	editor.setPaddingX(1);
	editor.setAutocompleteProvider(new CombinedAutocompleteProvider([
		{ name: "local", description: "Local command" },
		{ name: probeSkill.slice(1), description: "Probe skill" },
		{ name: "help", getArgumentCompletions: () => [{ value: "topic", label: "topic" }] },
	], process.cwd()));
	const submitted: string[] = [];
	editor.onSubmit = (text) => submitted.push(text);
	return { editor, submitted, theme };
}

async function openAutocomplete(editor: SlateEditor, text: string): Promise<void> {
	for (const char of text) editor.handleInput(char);
	// Slash and argument suggestions settle without Pi's attachment debounce.
	await setImmediate();
	assert.ok(editor.isShowingAutocomplete(), `expected autocomplete after typing ${JSON.stringify(text)}`);
}

function assertSelectedCommand(lines: readonly string[], command: string): void {
	const menu = lines.filter((line) => !line.includes(CURSOR_MARKER)).map(stripTerminalSequences);
	assert.ok(menu.some((line) => line.trimStart().startsWith(`▸ ${command} `)), menu.join("\n"));
}

const skillAcceptanceKeys: { label: string; input: string; config: KeybindingsConfig }[] = [
	{ label: "Enter", input: enter, config: {} },
	{ label: "Tab", input: tab, config: {} },
	{ label: "remapped confirm", input: "\x1bOQ", config: { "tui.select.confirm": "f2" } },
	{ label: "remapped Tab", input: "\x1bOR", config: { "tui.input.tab": "f3" } },
];

for (const mode of ["fullscreen", "regular"] as const) {
	const bodyRow = mode === "fullscreen" ? 1 : 0;
	const draftColumn = (mode === "fullscreen" ? 4 : 2) + 1;
	const width = 48;
	const completed = `${probeSkill} `;

	for (const { label, input, config } of skillAcceptanceKeys) {
		test(`${mode} ${label} accepts the selected skill alias and renders its hint until the draft changes`, async () => {
			await withEditorKeybindings(config, async (keys) => {
				const { editor, submitted, theme } = makeSkillEditor(mode, keys, (token) => token === probeSkill ? probeHint : undefined);
				await openAutocomplete(editor, "/local");
				assertSelectedCommand(editor.render(width), "/local");
				editor.handleInput("\x1b[B");
				let lines = editor.render(width);
				assertSelectedCommand(lines, probeSkill);
				assert.ok(lines.find((line) => line.includes(CURSOR_MARKER))?.includes(renderFakeCursor("-") + "probe"));
				assert.ok(lines.every((line) => !line.includes(probeHint)));

				const changes: string[] = [];
				editor.onChange = (text) => changes.push(text);
				editor.handleInput(input);
				assert.deepEqual(submitted, []);
				assert.deepEqual(changes, [completed]);
				assert.equal(editor.getText(), completed);
				assert.equal(editor.isShowingAutocomplete(), false);
				assert.equal(editor.focused, true);
				assert.deepEqual(editor.getCursor(), { line: 0, col: completed.length });

				const endColumn = draftColumn + visibleWidth(completed);
				const assertHint = () => {
					const rows = editor.render(width);
					assertCursor(rows, bodyRow, endColumn, "<");
					assert.ok(rows.every((line) => visibleWidth(line) === width));
					const mutedHint = theme.fg("muted", CURSOR_MARKER + renderFakeCursor("<") + probeHint.slice(1));
					assert.ok(rows[bodyRow].includes(mutedHint));
					assert.deepEqual(rows.map(stripTerminalSequences).flatMap((line, row) => line.includes(probeHint) ? [row] : []), [bodyRow]);
				};
				assertHint();
				const narrow = editor.render(25);
				assertCursor(narrow, bodyRow, endColumn, "<");
				assert.ok(narrow.every((line) => visibleWidth(line) === 25));

				editor.focused = false;
				assert.ok(editor.render(width).every((line) => !line.includes(probeHint) && !line.includes(CURSOR_MARKER)));
				editor.focused = true;
				editor.handleInput("\x1b[D");
				lines = editor.render(width);
				assertCursor(lines, bodyRow, endColumn - 1, " ");
				assert.ok(lines.every((line) => !line.includes(probeHint)));
				editor.handleInput("\x05"); // Ctrl+E moves to the end.
				assertHint();

				editor.handleInput("中");
				lines = editor.render(width);
				assert.equal(editor.getText(), `${completed}中`);
				assertCursor(lines, bodyRow, endColumn + visibleWidth("中"), " ");
				assert.ok(lines.every((line) => !line.includes(probeHint)));
				editor.handleInput("\x7f");
				await setImmediate();
				assert.equal(editor.isShowingAutocomplete(), false);
				assertHint();
				editor.handleInput(enter);
				assert.deepEqual(submitted, [probeSkill]);
				assert.equal(editor.getText(), "");
			});
		});
	}

	test(`${mode} exact skill Enter submits from the open command menu`, async () => {
		await withEditorKeybindings({}, async (keys) => {
			const { editor, submitted } = makeSkillEditor(mode, keys, () => probeHint);
			await openAutocomplete(editor, probeSkill);
			const lines = editor.render(width);
			assertSelectedCommand(lines, probeSkill);
			assert.ok(lines.every((line) => !line.includes(probeHint)));
			editor.handleInput(enter);
			assert.deepEqual(submitted, [probeSkill]);
			assert.equal(editor.getText(), "");
			assert.equal(editor.isShowingAutocomplete(), false);
		});
	});

	test(`${mode} skill hint stays hidden while a native argument menu is open`, async () => {
		await withEditorKeybindings({}, async (keys) => {
			const { editor } = makeSkillEditor(mode, keys, () => probeHint);
			editor.setAutocompleteProvider(new CombinedAutocompleteProvider([{
				name: probeSkill.slice(1),
				getArgumentCompletions: () => [{ value: "topic", label: "topic" }],
			}], process.cwd()));
			await openAutocomplete(editor, probeSkill);
			await openAutocomplete(editor, " ");
			assert.equal(editor.getText(), completed);
			const lines = editor.render(width);
			assert.ok(lines.some((line) => stripTerminalSequences(line).includes("▸ topic")));
			assert.ok(lines.every((line) => !line.includes(probeHint)));

			editor.handleInput(escape);
			assert.equal(editor.isShowingAutocomplete(), false);
			assert.equal(editor.getText(), completed);
			assert.ok(stripTerminalSequences(editor.render(width)[bodyRow]).includes(probeHint));
		});
	});

	test(`${mode} non-skill autocomplete and app actions use Pi keybindings`, async () => {
		await withEditorKeybindings({}, async (keys) => {
			const { editor, submitted } = makeSkillEditor(mode, keys);
			const actions: string[] = [];
			editor.onAction("app.model.select", () => actions.push("model"));
			editor.onEscape = () => actions.push("interrupt");
			await openAutocomplete(editor, "/he");
			editor.handleInput("\x0c"); // Ctrl+L opens the model selector.
			assert.deepEqual(actions, ["model"]);
			assert.equal(editor.getText(), "/he");
			assert.equal(editor.isShowingAutocomplete(), true);
			editor.handleInput(escape);
			assert.equal(editor.isShowingAutocomplete(), false);
			assert.deepEqual(actions, ["model"]);
			editor.handleInput(escape);
			assert.deepEqual(actions, ["model", "interrupt"]);
			assert.deepEqual(submitted, []);

			await openAutocomplete(editor, "l");
			editor.handleInput(enter);
			assert.deepEqual(submitted, ["/help"]);
			assert.equal(editor.getText(), "");

			await openAutocomplete(editor, "/he");
			editor.handleInput(tab);
			assert.deepEqual(submitted, ["/help"]);
			assert.equal(editor.getText(), "/help ");
			await openAutocomplete(editor, "t");
			editor.handleInput(enter);
			assert.deepEqual(submitted, ["/help"]);
			assert.equal(editor.getText(), "/help topic");
			assert.equal(editor.isShowingAutocomplete(), false);
		});
	});

	test(`${mode} inline skill completion uses the provider’s token range and submits raw prose`, async () => {
		await withEditorKeybindings({}, async (keys) => {
			const { editor, submitted, theme } = makeSkillEditor(mode, keys, () => probeHint);
			const directory = "/logs/";
			editor.setAutocompleteProvider({
				getSuggestions: async (lines, line, col) => {
					const prefix = lines[line].slice(0, col).split(/\s+/u).at(-1)!;
					if (prefix === "/l") return { prefix, items: [{ value: directory, label: directory }] };
					return probeSkill.startsWith(prefix) && prefix.startsWith("/")
						? { prefix, items: [{ value: probeSkill.slice(1), label: probeSkill.slice(1) }] }
						: null;
				},
				applyCompletion: (lines, line, col, _item, prefix) => {
					const draft = lines[line];
					const accepted = draft.slice(0, col - prefix.length) + probeSkill;
					const next = [...lines];
					next[line] = accepted + draft.slice(col);
					return { lines: next, cursorLine: line, cursorCol: accepted.length };
				},
			});

			editor.setText("Use ");
			await openAutocomplete(editor, "/l");
			let lines = editor.render(width);
			assert.ok(lines.some(row => stripTerminalSequences(row).includes(directory)));
			assert.ok(lines.every(row => !stripTerminalSequences(row).includes(`/${directory}`)));
			assertCursor(lines, lines.findIndex(row => row.includes(CURSOR_MARKER)), draftColumn + 6, " ");

			await openAutocomplete(editor, "ocal-p");
			lines = editor.render(width);
			assertSelectedCommand(lines, probeSkill);
			assert.ok(lines.some(row => row.includes(CURSOR_MARKER + renderFakeCursor("r") + "obe")));
			editor.handleInput(enter);
			assert.deepEqual(submitted, []);
			assert.equal(editor.getText(), `Use ${probeSkill}`);
			lines = editor.render(width);
			assert.ok(lines[bodyRow].includes(theme.fg("muted", CURSOR_MARKER + renderFakeCursor(" ") + probeHint)));

			editor.setText("Use  later");
			clickEditor(editor, editor.render(width), width, draftColumn + 4, bodyRow);
			await openAutocomplete(editor, "/local-p");
			assertSelectedCommand(editor.render(width), probeSkill);
			editor.handleInput(tab);
			assert.equal(editor.getText(), `Use ${probeSkill} later`);
			assert.deepEqual(submitted, []);
			assert.ok(editor.render(width).every(row => !row.includes(probeHint)));

			editor.setText("Use   later");
			clickEditor(editor, editor.render(width), width, draftColumn + 4, bodyRow);
			await openAutocomplete(editor, probeSkill);
			editor.handleInput(enter);
			assert.deepEqual(submitted, [`Use ${probeSkill}  later`]);
		});
	});

	test(`${mode} skill acceptance needs no hint callback`, async () => {
		await withEditorKeybindings({}, async (keys) => {
			const { editor, submitted } = makeSkillEditor(mode, keys);
			await openAutocomplete(editor, "/local-p");
			editor.handleInput(enter);
			assert.deepEqual(submitted, []);
			assert.equal(editor.getText(), completed);
			assertCursor(editor.render(width), bodyRow, draftColumn + visibleWidth(completed), " ");
		});
	});
}

test("padded skill styling preserves cursor markers inside Unicode and at the token boundary", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const skill = "/x\u0301中👩‍💻";
	const editor = makeEditor(theme, { getSkillTokens: () => new Set([skill]) });
	const width = 46;
	editor.setPaddingX(2);
	editor.setText(`note ${skill} tail`);
	let lines = editor.render(width);
	const skillColumn = 4 + 2 + visibleWidth("note ");
	const emojiColumn = skillColumn + visibleWidth("/x\u0301中");
	clickEditor(editor, lines, width, emojiColumn + 1, 1);
	lines = editor.render(width);
	assertCursor(lines, 1, emojiColumn, "👩‍💻");
	assert.deepEqual(highlightedText(lines), [skill]);
	assert.ok(lines.every((line) => visibleWidth(line) === width));

	const boundary = skillColumn + visibleWidth(skill);
	clickEditor(editor, lines, width, boundary, 1);
	lines = editor.render(width);
	assertCursor(lines, 1, boundary, " ");
	assert.deepEqual(highlightedText(lines), [skill]);
	assert.ok(lines[1].includes(`${commandFg}${skill}\x1b[39m${theme.getFgAnsi("text")}${CURSOR_MARKER}`));

	editor.focused = false;
	const unfocused = editor.render(width);
	assert.deepEqual(highlightedText(unfocused), [skill]);
	assert.deepEqual(unfocused.map((line) => visibleWidth(line)), lines.map((line) => visibleWidth(line)));
	for (const marker of [CURSOR_MARKER, fakeCursorStart, fakeCursorEnd]) {
		assert.ok(unfocused.every((line) => !line.includes(marker)));
	}
});

test("wrapped skill highlights track the native viewport after scrolling", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const chunks = ["/abcdefghi中", "jklmnopqrs👩‍💻", "1234567890中", "abcdefghijkl", "mnopqrstuvwx", "yz0123456789"];
	const skill = chunks.join("");
	const draft = `intro\n${skill}\ntail`;
	const width = 20;
	const getSkillTokens = () => new Set([skill]);
	const editor = makeEditor(theme, { getSkillTokens });
	editor.setPaddingX(1);
	editor.setText(draft);
	const wrapped = editor.render(width);
	assert.deepEqual(highlightedText(wrapped), chunks);
	assert.ok(wrapped.every((line) => visibleWidth(line) === width));

	const shortEditor = makeEditor(theme, { rows: 13, getSkillTokens });
	shortEditor.setPaddingX(1);
	shortEditor.setText(draft);
	const scrolled = shortEditor.render(width);
	assert.deepEqual(highlightedText(scrolled), chunks.slice(2));
	assert.ok(scrolled.every((line) => visibleWidth(line) === width));
	assert.ok(scrolled.every((line) => !line.includes("intro")));
	assertCursor(scrolled, 5, 5 + visibleWidth("tail"), " ");

	clickEditor(shortEditor, scrolled, width, 5, 1);
	const atWrapBoundary = shortEditor.render(width);
	assertCursor(atWrapBoundary, 1, 5, "1");
	assert.deepEqual(highlightedText(atWrapBoundary), chunks.slice(2));
});

test("withCommandSuffix handles wide chars and narrow padding without RangeError or overflow", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	editor.setText("/hi");
	const rendered = editor.render(16);
	const rawLine = rendered.find((l) => l.includes("/hi"))!;
	const out = (editor as unknown as { withCommandSuffix(line: string, suffix: string): string })
		.withCommandSuffix(rawLine, "中文长后缀测试");
	assert.ok(visibleWidth(stripTerminalSequences(out)) <= 16 || visibleWidth(out) <= 16);
});

test("renderCommandMenu handles missing selection arrow without negative firstIndex", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	const items: AutocompleteItem[] = Array.from({ length: 10 }, (_, i) => ({
		value: `cmd${i}`,
		label: `cmd${i}`,
		description: `desc ${i}`,
	}));
	const provider: AutocompleteProvider = {
		getSuggestions: async () => ({ items, prefix: "/c" }),
		applyCompletion: (lines) => ({ lines, cursorLine: 0, cursorCol: 0 }),
	};
	editor.setAutocompleteProvider(provider);
	(editor as unknown as { nativeScroll: { text?: string } }).nativeScroll.text = "(1/10)";
	const menu = [{ text: "  cmd0" }, { text: "  cmd1" }];
	const result = (editor as unknown as {
		renderCommandMenu(menu: { text: string }[], items: readonly AutocompleteItem[], width: number): {
			rows: { text: string }[];
			selectedItem?: AutocompleteItem;
		};
	}).renderCommandMenu(menu, items, 60);
	assert.equal(result.selectedItem, undefined);
	assert.ok(stripTerminalSequences(result.rows[1].text).includes("/cmd0"));
});

test("renderCommandMenu recomputes width when autocomplete items array is mutated in place", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	const items: AutocompleteItem[] = [{ value: "a", label: "a", description: "short" }];
	const renderMenu = (editor as unknown as {
		renderCommandMenu(menu: { text: string }[], items: readonly AutocompleteItem[], width: number): {
			rows: { text: string }[];
		};
	}).renderCommandMenu.bind(editor);

	renderMenu([{ text: "→ a" }], items, 80);
	items.length = 0;
	items.push({ value: "another-command-for-testing", label: "another-command-for-testing", description: "desc" });
	const updated = renderMenu([{ text: "→ another-command-for-testing" }], items, 80);
	const rowText = stripTerminalSequences(updated.rows[1].text);
	assert.ok(rowText.includes("/another-command-for-testing"), `must not truncate to stale widest column: ${JSON.stringify(rowText)}`);
});

test("leading slash styling stops before arguments when command contains combining accents", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	editor.setText("/x\u0301中x\u0301中 arg");
	const lines = editor.render(80);
	const bodyLine = lines.find((l) => l.includes("arg"));
	assert.ok(bodyLine, "rendered editor line should exist");
	assert.match(bodyLine, /\/x\u0301中x\u0301中\x1b\[39m\x1b\[38;2;226;229;233m arg/);
});

test("leading slash styling treats DCS sequences consistently with visibleWidth so args remain unstyled", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	editor.setText("/foo\x1bPabc\x1b\\bar args");
	const lines = editor.render(80);
	const bodyLine = lines.find((l) => l.includes("args"));
	assert.ok(bodyLine, "rendered editor line should exist");
	assert.match(bodyLine, /bar\x1b\[39m\x1b\[38;2;226;229;233m args/);
});

test("unified popup styles @ file items, highlights matched query in accent, and omits duplicate description", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	const items: AutocompleteItem[] = [
		{ value: "src/editor.ts", label: "src/editor.ts", description: "src/editor.ts" },
		{ value: "src/header.ts", label: "src/header.ts", description: "Header module" },
	];
	const result = (editor as unknown as {
		renderCommandMenu(menu: { text: string }[], items: readonly AutocompleteItem[], width: number, kind?: "command" | "file" | "arg", query?: string): {
			rows: { text: string }[];
		};
	}).renderCommandMenu([{ text: "→ src/editor.ts" }, { text: "  src/header.ts" }], items, 70, "file", "ed");
	const firstPlain = stripTerminalSequences(result.rows[1].text);
	assert.ok(!firstPlain.includes("/src/editor.ts"), `file item must not prepend slash: ${firstPlain}`);
	assert.equal(firstPlain.match(/src\/editor\.ts/g)?.length, 1, `duplicate description must be omitted: ${firstPlain}`);
	assert.ok(result.rows[1].text.includes(theme.getFgAnsi("accent")), "matched query must use accent highlight");
	assert.ok(stripTerminalSequences(result.rows[2].text).includes("Header module"), "non-duplicate description stays visible");
});

test("welcome-selected editor shows dimmed border, unfocused chevron, Ask anything… placeholder, and ! bash mode", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	let welcomeSelected = true;
	const tui = {
		mode: "fullscreen",
		terminal: { rows: 40, columns: 100 },
		requestRender() {},
		getScreenLines: () => [],
	} as unknown as TUI;
	const editorTheme: EditorTheme = {
		borderColor: (s) => theme.fg("borderAccent", s),
		selectList: {
			selectedPrefix: (s) => theme.fg("accent", s),
			selectedText: (s) => theme.fg("accent", s),
			description: (s) => theme.fg("muted", s),
			scrollInfo: (s) => theme.fg("muted", s),
			noMatch: (s) => theme.fg("muted", s),
		},
	};
	const keys = { getKeys: () => ["up"], matches: () => false } as unknown as KeybindingsManager;
	const editor = new SlateEditor(tui, editorTheme, keys, () => theme, undefined, undefined, () => welcomeSelected, () => { welcomeSelected = false; });
	editor.focused = true;
	const unfocused = editor.render(60);
	assert.ok(unfocused.some((l) => stripTerminalSequences(l).includes("❯ Ask anything…")));
	assert.ok(unfocused.some((l) => l.includes(theme.getFgAnsi("borderMuted"))), "welcome-selected hairline must dim to borderMuted");
	assert.ok(unfocused.some((l) => l.includes(theme.fg("dim", "Ask anything…"))), "placeholder must use dim");

	welcomeSelected = false;
	editor.setText("!ls -la");
	const bashLines = editor.render(60);
	const bashPlain = bashLines.map(stripTerminalSequences);
	assert.ok(bashLines.every((l) => visibleWidth(l) === 60), "bash mode rows must fit exact width 60");
	assert.match(bashPlain[1], /^  ▎ !ls -la/);
	assert.match(bashPlain[2].trimEnd(), /shell ──$/);
	assert.ok(bashLines[1].includes(`${theme.getFgAnsi("bashMode")}!\x1b[39m${theme.getFgAnsi("text")}ls -la`), "single ! uses bashMode amber followed by text fg");

	editor.setText("!!pwd");
	const noCtxLines = editor.render(60);
	assert.ok(noCtxLines.every((l) => visibleWidth(l) === 60), "no-context bash mode rows must fit exact width 60");
	assert.match(stripTerminalSequences(noCtxLines[2]).trimEnd(), /shell · no context ──$/);
});

test("composer paints explicit text fg across multiline lines and uses open hairline borders without model label", () => {
	for (const appearance of ["dark", "light"] as const) {
		const theme = slateTheme({ appearance, getColorMode: () => "truecolor" });
		const textHex = theme.getFgAnsi("text");
		const dimHex = theme.getFgAnsi("dim");
		let welcomeSelected = false;
		const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 100 }, requestRender() {}, getScreenLines: () => [] } as unknown as TUI;
		const editorTheme: EditorTheme = {
			borderColor: (s) => theme.fg("borderAccent", s),
			selectList: {
				selectedPrefix: (s) => theme.fg("accent", s),
				selectedText: (s) => theme.fg("accent", s),
				description: (s) => theme.fg("muted", s),
				scrollInfo: (s) => theme.fg("muted", s),
				noMatch: (s) => theme.fg("muted", s),
			},
		};
		const keys = { getKeys: () => ["up"], matches: () => false } as unknown as KeybindingsManager;
		const editor = new SlateEditor(tui, editorTheme, keys, () => theme, undefined, undefined, () => welcomeSelected, () => {});
		editor.focused = true;
		editor.setText("line1\nline2\nline3");
		const multi = editor.render(80);
		assert.ok(multi.every((l) => visibleWidth(l) === 80));
		for (const needle of ["line1", "line2", "line3"]) {
			const row = multi.find((l) => l.includes(needle))!;
			assert.ok(row.includes(textHex), `${appearance} ${needle} must carry explicit text fg ${row}`);
		}
		assert.equal(stripTerminalSequences(multi.at(-1)!).trim(), "─".repeat(76));

		editor.setText("");
		welcomeSelected = true;
		const unfocused = editor.render(80);
		assert.ok(unfocused[1].includes(`${dimHex}Ask anything…`), `${appearance} placeholder uses dim`);
	}
});

test("popup extends selection to col width-2 without scrollbar, unbolds padding spaces, styles <arg>, shows file shown/total, and wraps descriptions", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	const internals = editor as unknown as {
		framed: boolean;
		fileTotal?: number;
		renderCommandMenu(
			menu: { text: string; nativeRow?: number }[],
			items: readonly AutocompleteItem[],
			width: number,
			kind?: "command" | "file" | "arg",
			query?: string,
		): { rows: { text: string; nativeRow?: number }[] };
	};
	internals.framed = true;

	const cmdItems: AutocompleteItem[] = [
		{ value: "theme", label: "theme <theme>", description: "Switch theme with a very long description that wraps neatly across multiple lines in the popup" },
		{ value: "help", label: "help", description: "Show help" },
	];
	const cmdMenu = [{ text: "→ theme <theme>", nativeRow: 2 }, { text: "  help", nativeRow: 3 }];
	const cmdRes = internals.renderCommandMenu(cmdMenu, cmdItems, 70, "command", "th");
	assert.ok(cmdRes.rows.every((r) => visibleWidth(r.text) === 70));
	const bodyRows = cmdRes.rows.slice(1, -1);
	assert.ok(bodyRows.length <= 8 && bodyRows.length > 2, `expected wrapped rows <= 8, got ${bodyRows.length}`);
	assert.equal(bodyRows[0].nativeRow, 2);
	assert.equal(bodyRows[1].nativeRow, 2, "wrapped continuation row preserves nativeRow for mouse click");
	assert.ok(!cmdRes.rows[1].text.endsWith(`${theme.getBgAnsi("userMessageBg")} \x1b[49m  `), "no right gap in userMessageBg when no scrollbar");
	assert.ok(cmdRes.rows[1].text.includes(`${theme.getFgAnsi("muted")}${theme.getBgAnsi("selectedBg")} <theme>`), "<theme> placeholder must be muted non-bold");
	assert.ok(!cmdRes.rows[1].text.includes("\x1b[1mtheme <theme>   "), "trailing command padding spaces must not be bold");

	internals.fileTotal = 5;
	const fileItems: AutocompleteItem[] = [
		{ value: "nested.txt", label: "nested.txt", description: "nested.txt" },
		{ value: "sample.txt", label: "sample.txt", description: "sample.txt" },
	];
	const fileRes = internals.renderCommandMenu([{ text: "→ nested.txt" }, { text: "  sample.txt" }], fileItems, 60, "file", "t");
	assert.ok(stripTerminalSequences(fileRes.rows[0].text).includes("2/5"), `expected 2/5 count: ${fileRes.rows[0].text}`);
});

test("SlateEditor renders inline live activity telemetry on top hairline and falls back cleanly when narrow", (t) => {
	let now = 1000;
	t.mock.method(performance, "now", () => now);
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);

	editor.setActivity("Reading", 0);
	const single = editor.render(80);
	const singleTop = stripTerminalSequences(single[0]);
	assert.match(singleTop, /^  ─+ . Reading · 1\.0s ──  $/);
	assert.equal(visibleWidth(single[0]), 80);

	now = 2400;
	editor.setActivity("Running 3 tools", 0);
	const parallel = stripTerminalSequences(editor.render(80)[0]);
	assert.match(parallel, /^  ─+ . Running 3 tools · 2\.4s ──  $/);

	// Narrow width falls back to plain hairline with >= 4 dashes.
	const narrow = stripTerminalSequences(editor.render(20)[0]);
	assert.equal(narrow, `  ${"─".repeat(16)}  `);

	// Thinking status takes precedence over tool/general activity when working indicator is active.
	editor.setWorkingStatusIndicator({ kind: "working", renderInBorder: () => "◇ Thinking…" } as never);
	editor.setThinkingSince(1900);
	const thinkingTop = stripTerminalSequences(editor.render(80)[0]);
	assert.match(thinkingTop, /^  ─+ ◇ Thinking… 0\.5s ──  $/);

	// Clearing activity restores plain hairline.
	editor.setThinkingSince(undefined);
	editor.setActivity(undefined);
	const idleTop = stripTerminalSequences(editor.render(80)[0]);
	assert.equal(idleTop, `  ${"─".repeat(76)}  `);
});
