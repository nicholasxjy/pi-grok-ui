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
	assert.match(bodyLine, /\/x\u0301中x\u0301中\x1b\[39m arg/);
});

test("highlightSlashCommand treats DCS sequences consistently with visibleWidth so args remain unstyled", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const editor = makeEditor(theme);
	editor.setText("/foo\x1bPabc\x1b\\bar args");
	const lines = editor.render(80);
	const bodyLine = lines.find((l) => l.includes("args"));
	assert.ok(bodyLine, "rendered editor line should exist");
	assert.match(bodyLine, /bar\x1b\[39m args/);
});
