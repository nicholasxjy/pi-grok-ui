import assert from "node:assert/strict";
import { test } from "node:test";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, type AutocompleteProvider, type EditorTheme, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { TUI } from "@earendil-works/pi-tui";
import { grokTheme } from "../src/appearance.ts";
import { GrokEditor } from "../src/editor.ts";

function makeEditor(theme: Theme) {
	const tui = {
		mode: "fullscreen",
		terminal: { rows: 40, columns: 100 },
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
	const editor = new GrokEditor(tui, editorTheme, keys, () => theme, () => "model · provider");
	editor.focused = true;
	return editor;
}

test("highlightSlashCommand handles CJK/emoji and skips OSC sequences cleanly", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	editor.setText("/中文👩‍💻cmd arg");
	const lines = editor.render(60);
	const bodyLine = lines.find((l) => l.includes("cmd"));
	assert.ok(bodyLine, "rendered editor line should contain command");
	assert.equal(visibleWidth(bodyLine), 60);
	assert.ok(!bodyLine.includes("\uFFFD"), "must not corrupt graphemes");

	// Directly verify highlightSlashCommand skips OSC sequences before the slash command
	const pad = " ".repeat(editor.getPaddingX());
	const withOsc = `\x1b]8;;https://example.com\x07\x1b]8;;\x07${pad}/中文👩‍💻cmd arg`;
	const highlighted = (editor as unknown as { highlightSlashCommand(line: string, fg: string): string })
		.highlightSlashCommand(withOsc, "\x1b[38;2;122;162;247m");
	assert.ok(highlighted.startsWith(`\x1b]8;;https://example.com\x07\x1b]8;;\x07${pad}\x1b[38;2;122;162;247m/中文👩‍💻cmd\x1b[39m`), highlighted);
});

test("withCommandSuffix handles wide chars and narrow padding without RangeError or overflow", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	editor.setText("/hi");
	const rendered = editor.render(16);
	const rawLine = rendered.find((l) => l.includes("/hi"))!;
	const out = (editor as unknown as { withCommandSuffix(line: string, suffix: string): string })
		.withCommandSuffix(rawLine, "中文长后缀测试");
	assert.ok(visibleWidth(stripTerminalSequences(out)) <= 16 || visibleWidth(out) <= 16);
});

test("renderCommandMenu handles missing selection arrow without negative firstIndex", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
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
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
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

test("highlightSlashCommand stops before arguments when command contains combining accents", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	editor.setText("/x\u0301中x\u0301中 arg");
	const lines = editor.render(80);
	const bodyLine = lines.find((l) => l.includes("arg"));
	assert.ok(bodyLine, "rendered editor line should exist");
	assert.match(bodyLine, /\/x\u0301中x\u0301中\x1b\[39m\x1b\[38;2;225;225;225m arg/);
});

test("highlightSlashCommand treats DCS sequences consistently with visibleWidth so args remain unstyled", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	editor.setText("/foo\x1bPabc\x1b\\bar args");
	const lines = editor.render(80);
	const bodyLine = lines.find((l) => l.includes("args"));
	assert.ok(bodyLine, "rendered editor line should exist");
	assert.match(bodyLine, /bar\x1b\[39m\x1b\[38;2;225;225;225m args/);
});

test("unified popup styles @ file items, highlights matched query in blue, and omits duplicate description", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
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
	assert.ok(result.rows[1].text.includes("\x1b[38;2;122;162;247m"), "matched query must use command blue highlight");
	assert.ok(stripTerminalSequences(result.rows[2].text).includes("Header module"), "non-duplicate description stays visible");
});

test("welcome-selected editor shows dimmed border, unfocused chevron, Type a message… placeholder, and ! bash mode", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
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
	const editor = new GrokEditor(tui, editorTheme, keys, () => theme, () => "Model · Provider", undefined, undefined, () => welcomeSelected, () => { welcomeSelected = false; });
	editor.focused = true;
	const unfocused = editor.render(60);
	assert.ok(unfocused.some((l) => stripTerminalSequences(l).includes("❯ Type a message…")));
	assert.ok(unfocused.some((l) => l.includes("\x1b[38;2;50;50;55m╭───")), "welcome-selected border must dim to borderMuted");
	assert.ok(unfocused.some((l) => l.includes("\x1b[38;2;78;78;78mType a message…")), "placeholder must use #4E4E4E");

	welcomeSelected = false;
	editor.setText("!ls -la");
	const bashLines = editor.render(60);
	const bashPlain = bashLines.map(stripTerminalSequences);
	assert.ok(bashLines.every((l) => visibleWidth(l) === 60), "bash mode rows must fit exact width 60");
	assert.match(bashPlain[1], /^  │ !ls -la/);
	assert.match(bashPlain[2].trimEnd(), /Run shell command ─╯$/);
	assert.ok(bashLines[1].includes("\x1b[38;2;224;175;104m!\x1b[39m\x1b[38;2;225;225;225mls -la"), "single ! uses bashMode amber followed by text fg");

	editor.setText("!!pwd");
	const noCtxLines = editor.render(60);
	assert.ok(noCtxLines.every((l) => visibleWidth(l) === 60), "no-context bash mode rows must fit exact width 60");
	assert.match(stripTerminalSequences(noCtxLines[2]).trimEnd(), /Run shell command \(no context\) ─╯$/);
});

test("composer paints explicit text fg across multiline lines, colors unfocused day placeholder #9F9F9F, and paints uniform model label", () => {
	for (const [appearance, textHex, phHex, modelFocused, modelUnfocused] of [
		["dark", "\x1b[38;2;225;225;225m", "\x1b[38;2;78;78;78m", "\x1b[38;2;128;128;128m", "\x1b[38;2;92;92;92m"],
		["light", "\x1b[38;2;38;38;38m", "\x1b[38;2;159;159;159m", "\x1b[38;2;136;136;136m", "\x1b[38;2;170;170;170m"],
	] as const) {
		const theme = grokTheme({ appearance, getColorMode: () => "truecolor" });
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
		const editor = new GrokEditor(tui, editorTheme, keys, () => theme, () => "Mock Model · Local (low)", undefined, undefined, () => welcomeSelected, () => {});
		editor.focused = true;
		editor.setText("line1\nline2\nline3");
		const multi = editor.render(80);
		assert.ok(multi.every((l) => visibleWidth(l) === 80));
		for (const needle of ["line1", "line2", "line3"]) {
			const row = multi.find((l) => l.includes(needle))!;
			assert.ok(row.includes(textHex), `${appearance} ${needle} must carry explicit text fg ${row}`);
		}
		const botFocused = multi.at(-1)!;
		assert.ok(botFocused.includes(`${modelFocused}Mock Model · Local (low)\x1b[39m`), "focused model label must be uniformly colored");

		editor.setText("");
		welcomeSelected = true;
		const unfocused = editor.render(80);
		assert.ok(unfocused[1].includes(`${phHex}Type a message…`), `${appearance} placeholder uses ${phHex}`);
		assert.ok(unfocused[2].includes(`${modelUnfocused}Mock Model · Local (low)\x1b[39m`), "unfocused model label uses grayBrightUnfocused");
	}
});

test("popup extends selection to col width-2 without scrollbar, unbolds padding spaces, styles <arg>, shows file shown/total, and wraps descriptions", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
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

	// 1. Without scrollbar: selection extends cleanly to col width - 2, padding spaces are not bold, <theme> is muted non-bold
	const cmdItems: AutocompleteItem[] = [
		{ value: "theme", label: "theme <theme>", description: "Switch theme with a very long description that wraps neatly across multiple lines in the popup" },
		{ value: "help", label: "help", description: "Show help" },
	];
	const cmdMenu = [{ text: "→ theme <theme>", nativeRow: 2 }, { text: "  help", nativeRow: 3 }];
	const cmdRes = internals.renderCommandMenu(cmdMenu, cmdItems, 70, "command", "th");
	assert.ok(cmdRes.rows.every((r) => visibleWidth(r.text) === 70));
	// Total candidate visual rows (excluding top/bottom rules) must be <= 8 and carry nativeRow on continuation lines
	const bodyRows = cmdRes.rows.slice(1, -1);
	assert.ok(bodyRows.length <= 8 && bodyRows.length > 2, `expected wrapped rows <= 8, got ${bodyRows.length}`);
	assert.equal(bodyRows[0].nativeRow, 2);
	assert.equal(bodyRows[1].nativeRow, 2, "wrapped continuation row preserves nativeRow for mouse click");
	// Selection bg (#363636 = 48;2;54;54;54) reaches trailing padding before 2-col outer margin; no trailing #242424 gap (48;2;36;36;36) before margin!
	assert.ok(!cmdRes.rows[1].text.endsWith("\x1b[48;2;36;36;36m \x1b[49m  "), "no right gap in userMessageBg when no scrollbar");
	// <theme> is muted (#6C6C6C) and non-bold
	assert.ok(cmdRes.rows[1].text.includes("\x1b[38;2;108;108;108m\x1b[48;2;54;54;54m <theme>"), "<theme> placeholder must be muted non-bold");
	// Command padding gap after <theme> must not have bold SGR around pure spaces
	assert.ok(!cmdRes.rows[1].text.includes("\x1b[1mtheme <theme>   "), "trailing command padding spaces must not be bold");

	// 2. @ file popup displays shown/total
	internals.fileTotal = 5;
	const fileItems: AutocompleteItem[] = [
		{ value: "nested.txt", label: "nested.txt", description: "nested.txt" },
		{ value: "sample.txt", label: "sample.txt", description: "sample.txt" },
	];
	const fileRes = internals.renderCommandMenu([{ text: "→ nested.txt" }, { text: "  sample.txt" }], fileItems, 60, "file", "t");
	assert.ok(stripTerminalSequences(fileRes.rows[0].text).includes("2/5"), `expected 2/5 count: ${fileRes.rows[0].text}`);
});
