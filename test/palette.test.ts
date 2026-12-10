import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AssistantMessageComponent, BashExecutionComponent, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { GrokEditor } from "../src/editor.ts";
import { SessionHeader } from "../src/header.ts";
import { resolveThemeAlias } from "../src/appearance.ts";
import grokUI from "../src/index.ts";
import { canvasBgAnsi, grokExtra, installCanvasBackground, paintFrameBackground } from "../src/palette.ts";
import { ThinkingTranscript } from "../src/thinking.ts";
import { resolveToolRenderer } from "../src/tools.ts";
import { type AutocompleteItem, Container, type EditorTheme, type MarkdownTheme, type TUI, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { context } from "./fixtures.ts";
import day from "../themes/grok-ui-day.json" with { type: "json" };
import night from "../themes/grok-ui-night.json" with { type: "json" };

test("theme JSON files satisfy Pi theme schema and match exact Grok 1.0.104 colors", () => {
	const schemaPath = new URL("../node_modules/@earendil-works/pi-coding-agent/schemas/theme.schema.json", import.meta.url);
	const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
		properties: { colors: { required: string[]; properties: Record<string, unknown>; additionalProperties: boolean } };
	};
	const allowedKeys = new Set(Object.keys(schema.properties.colors.properties));
	for (const theme of [night, day]) {
		assert.ok(["dark", "light"].includes(theme.appearance));
		assert.match(theme.name, /^[^/]+$/);
		for (const required of schema.properties.colors.required) {
			assert.ok(required in theme.colors, `${theme.name} missing ${required}`);
		}
		for (const [key, value] of Object.entries(theme.colors)) {
			assert.ok(allowedKeys.has(key), `${theme.name} unexpected key ${key}`);
			assert.match(value, /^$|#[0-9A-Fa-f]{6}$/, `${theme.name}.${key}=${value}`);
		}
	}

	assert.equal(night.colors.muted, "#6C6C6C");
	assert.equal(night.colors.dim, "#585858");
	assert.equal(night.colors.scrollbarTrack, "#1C1C1C");
	assert.equal(night.colors.toolOutput, "#B2B2B2");
	assert.equal(night.colors.mdCodeBlock, "#B2B2B2");
	assert.equal(night.colors.syntaxComment, "#51597D");

	assert.equal(day.colors.muted, "#767676");
	assert.equal(day.colors.dim, "#A5A5A5");
	assert.equal(day.colors.scrollbarTrack, "#E4E4E4");
	assert.equal(day.colors.toolOutput, "#444444");
	assert.equal(day.colors.syntaxComment, "#909090");
});

test("resolveThemeAlias supports auto, groknight, grokday, and legacy aliases", () => {
	for (const alias of ["auto", "system", "GROKAUTO", "grok-auto", "grok-ui-auto"]) {
		assert.equal(resolveThemeAlias(alias), "auto", alias);
	}
	for (const alias of ["night", "groknight", "GROK-NIGHT", "dark", "grok-ui-night"]) {
		assert.equal(resolveThemeAlias(alias), "night", alias);
	}
	for (const alias of ["day", "grokday", "Grok-Day", "light", "grok-ui-day"]) {
		assert.equal(resolveThemeAlias(alias), "day", alias);
	}
	assert.equal(resolveThemeAlias("tokyonight"), undefined);
	assert.equal(resolveThemeAlias(""), undefined);
});

test("grokExtra and canvasBgAnsi stay strictly scoped to Grok themes", () => {
	const nightTheme = new Theme(night.colors, night.colors, "truecolor", { name: "grok-ui-night", appearance: "dark" });
	const dayTheme = new Theme(day.colors, day.colors, "truecolor", { name: "grok-ui-day", appearance: "light" });
	const systemDark = new Theme(night.colors, night.colors, "truecolor", { name: "system", appearance: "dark" });
	const systemLight = new Theme(day.colors, day.colors, "truecolor", { name: "system", appearance: "light" });
	const thirdParty = new Theme(night.colors, night.colors, "truecolor", { name: "dark", appearance: "dark" });
	const unnamed = new Theme(night.colors, night.colors, "truecolor");

	assert.equal(grokExtra(nightTheme)?.bgBase, "#141414");
	assert.equal(grokExtra(nightTheme)?.unfocusedPlaceholder, "#4E4E4E");
	assert.equal(grokExtra(dayTheme)?.bgBase, "#EEEEEE");
	assert.equal(grokExtra(dayTheme)?.unfocusedPlaceholder, "#9F9F9F");
	assert.equal("dimSuccess" in grokExtra(nightTheme)!, false);
	assert.equal("dimError" in grokExtra(nightTheme)!, false);
	assert.equal(canvasBgAnsi(nightTheme), "\x1b[48;2;20;20;20m");
	assert.equal(canvasBgAnsi(dayTheme), "\x1b[48;2;238;238;238m");

	assert.equal(grokExtra(systemDark), undefined);
	assert.equal(grokExtra(systemLight), undefined);
	assert.equal(grokExtra(thirdParty), undefined);
	assert.equal(grokExtra(unnamed), undefined);
	assert.equal(canvasBgAnsi(systemDark), "");
	assert.equal(canvasBgAnsi(systemLight), "");
	assert.equal(canvasBgAnsi(thirdParty), "");
	assert.equal(canvasBgAnsi(unnamed), "");
});

test("paintFrameBackground paints canvas cells without corrupting RGB parameters or OSC/APC payloads", () => {
	const bg = "\x1b[48;2;20;20;20m";
	assert.equal(paintFrameBackground("plain write", bg), "plain write");
	assert.equal(paintFrameBackground("\x1b[?2026hhello\x1b[?2026l", ""), "\x1b[?2026hhello\x1b[?2026l");

	const frame = [
		"\x1b[?2026h",
		"\x1b[2J",
		"\x1b[1;1H\x1b[2K",
		"\x1b[38;2;0;128;0mgreen\x1b[39m",
		"\x1b[38;5;0mblack\x1b[39m",
		"\x1b[0;48;2;36;36;36mband\x1b[49m",
		"\x1b[48;2;28;28;28mpanel\x1b[22;39;49m",
		"\x1b[mreset",
		"\x1b]8;;https://example.com\x07link\x1b]8;;\x07",
		"\x1b_Ga=T,f=100;0m49m\x1b\\",
		"\x1b[?2026l",
	].join("");

	const painted = paintFrameBackground(frame, bg);
	assert.ok(painted.startsWith(`\x1b[?2026h${bg}`));
	assert.ok(painted.includes(`${bg}\x1b[2J`));
	assert.ok(painted.includes(`\x1b[1;1H${bg}\x1b[2K`));
	// Must NOT insert bg after RGB/indexed fg parameters ending in `0m`
	assert.ok(painted.includes("\x1b[38;2;0;128;0mgreen"));
	assert.ok(painted.includes("\x1b[38;5;0mblack"));
	// Combined reset + explicit bg keeps the explicit bg, and trailing 49m restores canvas bg
	assert.ok(painted.includes(`\x1b[0;48;2;36;36;36mband\x1b[49m${bg}`));
	assert.ok(painted.includes(`\x1b[48;2;28;28;28mpanel\x1b[22;39;49m${bg}`));
	assert.ok(painted.includes(`\x1b[m${bg}reset`));
	// OSC / APC preserved verbatim
	assert.ok(painted.includes("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"));
	assert.ok(painted.includes("\x1b_Ga=T,f=100;0m49m\x1b\\"));
	// Clean reset right before end of synchronized frame
	assert.ok(painted.endsWith("\x1b[0m\x1b[?2026l"));
});

test("paintFrameBackground preserves colon SGR backgrounds, handles trailing semicolons, and skips exit-alt-screen frames", () => {
	const bg = "\x1b[48;2;20;20;20m";
	const frame = [
		"\x1b[?2026h",
		"\x1b[0;48:2::28:28:28mpanel\x1b[49m",
		"\x1b[0;48:5:235midx\x1b[49m",
		"\x1b[0;38:2::200:200:200mfg\x1b[39m",
		"\x1b[48;2;1;2;3;mtrailing\x1b[49m",
		"\x1b[?2026l",
	].join("");

	const painted = paintFrameBackground(frame, bg);
	assert.ok(painted.includes(`\x1b[0;48:2::28:28:28mpanel\x1b[49m${bg}`));
	assert.ok(painted.includes(`\x1b[0;48:5:235midx\x1b[49m${bg}`));
	assert.ok(painted.includes(`\x1b[0;38:2::200:200:200m${bg}fg`));
	assert.ok(painted.includes(`\x1b[48;2;1;2;3;m${bg}trailing`));

	const exitAltScreen = "\x1b[?2026h\x1b[?1049l\x1b[?25h\x1b[?2026l";
	assert.equal(paintFrameBackground(exitAltScreen, bg), exitAltScreen);
});

test("installCanvasBackground tracks regular/fullscreen mode transitions and restores terminal.write on dispose", () => {
	const writes: string[] = [];
	const originalWrite = (data: string) => { writes.push(data); };
	const terminal = { write: originalWrite };
	let renderCount = 0;
	const tui = {
		mode: "regular" as "regular" | "fullscreen",
		terminal,
		requestRender() { renderCount++; },
	} as unknown as TUI;

	const bg = "\x1b[48;2;20;20;20m";
	const controller = installCanvasBackground(tui, () => bg);
	const sampleFrame = "\x1b[?2026hhello\x1b[?2026l";

	// In regular mode, synchronized frames are not painted.
	terminal.write(sampleFrame);
	assert.equal(writes.at(-1), sampleFrame);

	// Switching to fullscreen activates canvas painting after sync().
	(tui as { mode: "regular" | "fullscreen" }).mode = "fullscreen";
	controller.sync();
	assert.equal(renderCount, 1);
	terminal.write(sampleFrame);
	assert.equal(writes.at(-1), `\x1b[?2026h${bg}hello\x1b[0m\x1b[?2026l`);

	// Switching back to regular stops painting immediately.
	(tui as { mode: "regular" | "fullscreen" }).mode = "regular";
	terminal.write(sampleFrame);
	assert.equal(writes.at(-1), sampleFrame);

	controller.dispose();
	assert.equal(terminal.write, originalWrite);
});

test("paintFrameBackground preserves ST-terminated multi-chunk Kitty APC payloads followed by BEL-terminated OSC 8", () => {
	const bg = "\x1b[48;2;20;20;20m";
	const chunks = Array.from({ length: 16 }, (_, idx) => `\x1b_Gm=${idx < 15 ? 1 : 0};AAAA0m49m\x1b\\`).join("");
	const frame = `\x1b[?2026h\x1b[1;1H${chunks}\x1b]8;;https://example.com\x07link\x1b]8;;\x07\x1b[0m\x1b[?2026l`;
	const painted = paintFrameBackground(frame, bg);
	assert.ok(painted.includes(chunks), "multi-chunk Kitty APC payload must stay untouched");
	assert.ok(painted.includes("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), "trailing OSC 8 BEL link must stay untouched");
	assert.ok(painted.includes(`\x1b[0m${bg}\x1b[0m\x1b[?2026l`));
});

test("non-Grok custom theme falls back cleanly to host theme tokens across all components without leaking Grok hex colors", () => {
	const base = Object.fromEntries(Object.entries(night.colors).map(([k, v]) => [k, v ? "#123456" : ""])) as typeof night.colors;
	base.text = "#ABCDEF";
	base.accent = "#FEDCBA";
	base.muted = "#654321";
	base.dim = "#456789";
	base.success = "#11AA22";
	base.error = "#DD2233";
	base.toolTitle = "#EEEEEE";
	base.toolOutput = "#CCCCCC";
	base.toolPendingBg = "#232323";
	base.toolSuccessBg = "#113311";
	base.toolErrorBg = "#331111";
	base.selectedBg = "#444444";
	base.userMessageBg = "#222222";
	const custom = new Theme(base, base, "truecolor", { name: "custom-fallback", appearance: "dark" });
	assert.equal(grokExtra(custom), undefined);

	const keys = {
		getKeys: () => ["up"],
		matches: () => false,
	} as unknown as KeybindingsManager;
	const doc = new Container();
	const chat = new Container();
	const headerContainer = new Container();
	const tui = {
		mode: "fullscreen",
		terminal: { rows: 32, columns: 90 },
		children: [doc],
		requestRender() {},
		getScreenLines: () => [],
		startAnimation() {},
		stopAnimation() {},
	} as unknown as TUI;

	const header = new SessionHeader(tui, custom, {
		location: () => ({ branch: "main", directory: "~/repo", diff: "" }),
		usage: () => "1k / 100k",
		keys: () => keys,
		model: () => "Custom · Host",
		canNavigate: () => true,
		open: () => {},
	}, true);
	headerContainer.addChild(header);
	doc.addChild(headerContainer);
	doc.addChild(new Container());
	doc.addChild(chat);

	const editorTheme: EditorTheme = {
		borderColor: (s) => custom.fg("borderMuted", s),
		selectList: {
			selectedPrefix: (s) => custom.fg("accent", s),
			selectedText: (s) => custom.fg("accent", s),
			description: (s) => custom.fg("muted", s),
			scrollInfo: (s) => custom.fg("muted", s),
			noMatch: (s) => custom.fg("muted", s),
		},
	};
	const editor = new GrokEditor(tui, editorTheme, keys, () => custom, () => "Custom · Host", undefined, undefined, () => false, () => {});
	editor.focused = true;
	const mdTheme: MarkdownTheme = {
		heading: (t) => custom.fg("mdHeading", t),
		link: (t) => custom.fg("mdLink", t),
		linkUrl: (t) => custom.fg("mdLinkUrl", t),
		code: (t) => custom.fg("mdCode", t),
		codeBlock: (t) => custom.fg("mdCodeBlock", t),
		codeBlockBorder: (t) => custom.fg("mdCodeBlockBorder", t),
		quote: (t) => custom.fg("mdQuote", t),
		quoteBorder: (t) => custom.fg("mdQuoteBorder", t),
		hr: (t) => custom.fg("mdHr", t),
		listBullet: (t) => custom.fg("mdListBullet", t),
		bold: (t) => `\x1b[1m${t}\x1b[22m`,
		italic: (t) => `\x1b[3m${t}\x1b[23m`,
		underline: (t) => `\x1b[4m${t}\x1b[24m`,
		strikethrough: (t) => `\x1b[9m${t}\x1b[29m`,
	};
	const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const prevTheme = (globalThis as Record<symbol, unknown>)[themeKey];
	(globalThis as Record<symbol, unknown>)[themeKey] = custom;
	const transcript = new ThinkingTranscript({ getSettings: () => ({ outputPad: 1, hideThinkingBlock: false }), appendEntry() {} } as never, tui, custom);
	try {
		const asst = new AssistantMessageComponent({
			role: "assistant",
			content: [{ type: "text", text: "# H1\n\n> quote\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```" }],
			api: "anthropic-messages",
			provider: "custom",
			model: "custom",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		}, false, mdTheme, "Thought", 1, []);
		const bashComp = new BashExecutionComponent("echo ok", tui, false, 1);
		bashComp.appendOutput("ok\n");
		bashComp.setComplete(0, false);
		chat.addChild(asst);
		chat.addChild(bashComp);
		transcript.prepare(header);

		editor.setText("!ls -la");
		const popupItems: AutocompleteItem[] = [{ value: "tree", label: "tree", description: "View tree" }];
		const menu = (editor as unknown as {
			renderCommandMenu(menu: { text: string }[], items: readonly AutocompleteItem[], width: number, kind?: "command", query?: string): { rows: { text: string }[] };
		}).renderCommandMenu([{ text: "→ tree" }], popupItems, 60, "command", "t");

		const ctx = context({ cwd: "/repo", expanded: true, outputPad: 1, args: { path: "a.ts", oldText: "a", newText: "b" } });
		const toolLines = [
			resolveToolRenderer("read", () => undefined, () => true).renderCall!({ path: "a.ts" }, custom, ctx).render(80),
			resolveToolRenderer("edit", () => undefined, () => true).renderResult!({ content: [], details: { diff: " 1 a\n-2 b\n+2 c" } }, { expanded: true, isPartial: false }, custom, ctx).render(80),
			resolveToolRenderer("write", () => undefined, () => true).renderCall!({ path: "b.ts", content: "hi\n" }, custom, context({ cwd: "/repo", expanded: false, outputPad: 1 })).render(80),
			resolveToolRenderer("bash", () => undefined, () => true).renderResult!({ content: [{ type: "text", text: "out" }], details: {} }, { expanded: true, isPartial: false }, custom, ctx).render(80),
			resolveToolRenderer("grep", () => undefined, () => true).renderCall!({ pattern: "alpha", path: "." }, custom, ctx).render(80),
		].flat();

		const allLines = [
			...header.render(90),
			...editor.render(90),
			...menu.rows.map((r) => r.text),
			...asst.render(90),
			...bashComp.render(90),
			...toolLines,
		];
		for (const line of allLines) {
			assert.ok(visibleWidth(line) <= 90, `overflow in non-Grok fallback: ${JSON.stringify(stripTerminalSequences(line))}`);
			for (const grokRgb of ["20;20;20m", "28;28;28m", "54;54;54m", "120;120;120m", "255;158;100m"]) {
				assert.ok(!line.includes(grokRgb), `Grok-only RGB ${grokRgb} leaked into custom fallback theme: ${JSON.stringify(line)}`);
			}
		}
	} finally {
		transcript.dispose();
		(globalThis as Record<symbol, unknown>)[themeKey] = prevTheme;
	}
});

test("/grok-theme auto switches to Pi system theme, clears canvas painting, and survives session_start", async () => {
	const handlers = new Map<string, Array<(event: never, ctx: ExtensionContext) => unknown>>();
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	let configuredTheme: string | undefined;

	const pi = {
		on(event: string, handler: (event: never, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerToolRenderer() {},
		registerEntryRenderer() {},
		registerCommand(name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) {
			commands.set(name, options);
		},
		getCommands: () => [],
		getSettings: () => ({ theme: configuredTheme }),
		getThinkingLevel: () => "off",
		appendEntry() {},
	} as unknown as ExtensionAPI;

	grokUI(pi);

	const grokThemeCommand = commands.get("grok-theme");
	assert.ok(grokThemeCommand);

	const nightTheme = new Theme(night.colors, night.colors, "truecolor", { name: "grok-ui-night", appearance: "dark" });
	const dayTheme = new Theme(day.colors, day.colors, "truecolor", { name: "grok-ui-day", appearance: "light" });
	const systemTheme = new Theme(night.colors, night.colors, "truecolor", { name: "system", appearance: "dark" });
	const themes = new Map<string, Theme>([
		["grok-ui-night", nightTheme],
		["grok-ui-day", dayTheme],
		["system", systemTheme],
	]);

	const writes: string[] = [];
	const terminal = { rows: 32, columns: 90, write(data: string) { writes.push(data); } };
	let renderCount = 0;
	const tui = {
		mode: "fullscreen",
		terminal,
		children: [new Container()],
		requestRender() { renderCount++; },
		getScreenLines: () => [],
		startAnimation() {},
		stopAnimation() {},
		addInputListener: () => () => {},
		onTerminalColorSchemeChange: () => () => {},
	} as unknown as TUI;

	let activeTheme = systemTheme;
	const setThemeCalls: Array<string | Theme> = [];
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	const notifications: Array<{ message: string; level: string | undefined }> = [];
	let selectResult: string | undefined;

	const editorTheme: EditorTheme = {
		borderColor: (s) => activeTheme.fg("borderMuted", s),
		selectList: {
			selectedPrefix: (s) => activeTheme.fg("accent", s),
			selectedText: (s) => activeTheme.fg("accent", s),
			description: (s) => activeTheme.fg("muted", s),
			scrollInfo: (s) => activeTheme.fg("muted", s),
			noMatch: (s) => activeTheme.fg("muted", s),
		},
	};
	const keys = { getKeys: () => [], matches: () => false } as unknown as KeybindingsManager;

	const ctx = {
		mode: "tui",
		cwd: "/tmp/grok-ui-test",
		model: undefined,
		sessionManager: { getBranch: () => [], getEntries: () => [], getEntry: () => undefined },
		getContextUsage: () => undefined,
		ui: {
			get theme() { return activeTheme; },
			getTheme: (name: string) => themes.get(name),
			setTheme(choice: string | Theme) {
				setThemeCalls.push(choice);
				if (typeof choice === "string") {
					const found = themes.get(choice);
					if (!found) return { success: false, error: `Unknown theme: ${choice}` };
					activeTheme = found;
					configuredTheme = choice;
				} else {
					activeTheme = choice;
				}
				return { success: true };
			},
			setWorkingIndicator() {},
			setWorkingMessage() {},
			setHiddenThinkingLabel() {},
			addAutocompleteProvider() {},
			setHeader() {},
			setEditorComponent(factory: (instance: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => unknown) {
				factory(tui, editorTheme, keys);
			},
			setFooter() {},
			async select(title: string, options: string[]) {
				selectCalls.push({ title, options });
				return selectResult;
			},
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
		},
	} as unknown as ExtensionContext;

	const emit = async (event: string) => {
		for (const handler of handlers.get(event) ?? []) {
			await handler({ type: event, reason: "startup" } as never, ctx);
		}
	};

	try {
		// Unset settings.theme still selects Grok Night on startup and installs canvas fill.
		await emit("session_start");
		assert.equal(activeTheme.name, "grok-ui-night");
		const sampleFrame = "\x1b[?2026hhello\x1b[?2026l";
		terminal.write(sampleFrame);
		assert.equal(writes.at(-1), `\x1b[?2026h\x1b[48;2;20;20;20mhello\x1b[0m\x1b[?2026l`);

		// No-arg /grok-theme offers auto first and switches to system.
		const rendersBefore = renderCount;
		selectResult = "auto";
		await grokThemeCommand.handler("", ctx as never);
		assert.deepEqual(selectCalls, [{ title: "Grok UI palette", options: ["auto", "night", "day"] }]);
		assert.equal(setThemeCalls.at(-1), "system");
		assert.equal(activeTheme.name, "system");
		assert.ok(renderCount > rendersBefore, "canvas.sync() should trigger redraw when clearing bgBase");
		terminal.write(sampleFrame);
		assert.equal(writes.at(-1), sampleFrame);

		// /grok-theme day -> /grok-theme system switches back to system and clears canvas fill.
		await grokThemeCommand.handler("day", ctx as never);
		assert.equal(activeTheme.name, "grok-ui-day");
		terminal.write(sampleFrame);
		assert.equal(writes.at(-1), `\x1b[?2026h\x1b[48;2;238;238;238mhello\x1b[0m\x1b[?2026l`);

		await grokThemeCommand.handler("system", ctx as never);
		assert.equal(setThemeCalls.at(-1), "system");
		assert.equal(activeTheme.name, "system");
		terminal.write(sampleFrame);
		assert.equal(writes.at(-1), sampleFrame);

		// /grok-theme auto also works directly as an argument.
		await grokThemeCommand.handler("night", ctx as never);
		assert.equal(activeTheme.name, "grok-ui-night");
		await grokThemeCommand.handler("auto", ctx as never);
		assert.equal(setThemeCalls.at(-1), "system");
		assert.equal(activeTheme.name, "system");

		// Invalid argument shows updated guidance.
		await grokThemeCommand.handler("bogus", ctx as never);
		assert.deepEqual(notifications.at(-1), {
			message: "Choose /grok-theme auto, night, day, system, groknight, or grokday",
			level: "warning",
		});

		// Subsequent session_start preserves configured "system" theme instead of forcing Grok Night/Day.
		const setCountBeforeRestart = setThemeCalls.length;
		await emit("session_start");
		assert.equal(setThemeCalls.length, setCountBeforeRestart);
		assert.equal(activeTheme.name, "system");
	} finally {
		await emit("session_shutdown");
	}
});
