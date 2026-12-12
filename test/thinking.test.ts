import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, BashExecutionComponent, CustomMessageComponent } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Container, getKeybindings, KeybindingsManager, type MarkdownTheme, setKeybindings, stripTerminalSequences, Text, TUI_KEYBINDINGS, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { slateTheme } from "../src/appearance.ts";
import { ThinkingTranscript } from "../src/thinking.ts";

const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");

function makeMarkdownTheme(theme: Theme): MarkdownTheme {
	return {
		heading: (t) => theme.fg("mdHeading", t),
		link: (t) => theme.fg("mdLink", t),
		linkUrl: (t) => theme.fg("mdLinkUrl", t),
		code: (t) => theme.fg("mdCode", t),
		codeBlock: (t) => theme.fg("mdCodeBlock", t),
		codeBlockBorder: (t) => theme.fg("mdCodeBlockBorder", t),
		quote: (t) => theme.fg("mdQuote", t),
		quoteBorder: (t) => theme.fg("mdQuoteBorder", t),
		hr: (t) => theme.fg("mdHr", t),
		listBullet: (t) => theme.fg("mdListBullet", t),
		bold: (t) => `\x1b[1m${t}\x1b[22m`,
		italic: (t) => `\x1b[3m${t}\x1b[23m`,
		underline: (t) => `\x1b[4m${t}\x1b[24m`,
		strikethrough: (t) => `\x1b[9m${t}\x1b[29m`,
	};
}

function setupTranscript(activeTheme: () => Theme, mode: "fullscreen" | "regular" = "fullscreen", hideThinkingBlock = false) {
	const proxyTheme = new Proxy({}, {
		get(_t, prop) {
			const t = activeTheme();
			const v = Reflect.get(t, prop, t);
			return typeof v === "function" ? v.bind(t) : v;
		},
	}) as Theme;

	const headerContainer = new Container();
	const dummyHeader = { render: () => [], invalidate() {} };
	headerContainer.addChild(dummyHeader);
	const chat = new Container();
	const doc = new Container();
	doc.addChild(headerContainer);
	doc.addChild(new Container());
	doc.addChild(chat);
	const tui = {
		mode,
		terminal: { rows: 40, columns: 100 },
		children: [doc],
		requestRender() {},
	} as unknown as TUI;
	const pi = {
		getSettings: () => ({ outputPad: 1, hideThinkingBlock }),
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const transcript = new ThinkingTranscript(pi, tui, proxyTheme);
	return { transcript, chat, dummyHeader, proxyTheme };
}

test("styleAssistantMarkdown caches rendered line arrays by identity and refreshes on theme Proxy swap", () => {
	let current = slateTheme({ appearance: "dark", getColorMode: () => "256color" });
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => current);
	const mdText = "### Title `inline`\n\n```ts\nconst a = 1;\n```";
	const msg = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: mdText }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
	const component = new AssistantMessageComponent(msg, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
	chat.addChild(component);
	transcript.prepare(dummyHeader);

	const first = component.render(80);
	const second = component.render(80);
	assert.strictEqual(second, first, "unchanged re-render must return identical array reference");

	const hLine = first.find((line) => line.includes("Title"));
	assert.ok(hLine && hLine.includes(current.getFgAnsi("mdHeading")), "heading must use calibrated mdHeading");

	// Switching theme Proxy to truecolor light theme must refresh without manual invalidate()
	current = slateTheme({ appearance: "light", getColorMode: () => "truecolor" });
	const third = component.render(80);
	assert.notStrictEqual(third, first);
	const lightHeading = third.find((line) => line.includes("Title"));
	assert.ok(lightHeading && lightHeading.includes(current.getFgAnsi("mdHeading")));
});

test("ThinkingBlock refreshes in regular mode when hideThinkingBlock toggles or theme colorMode changes", () => {
	let current = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = current;
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => current, "regular", false);
	const msg = {
		role: "assistant" as const,
		content: [{ type: "thinking" as const, thinking: "secret reasoning step" }, { type: "text" as const, text: "done" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
	const component = new AssistantMessageComponent(msg, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
	chat.addChild(component);
	transcript.prepare(dummyHeader);
	component.setHideThinkingBlock(false);

	const expanded = component.render(80);
	assert.ok(expanded.some((l) => l.includes("secret reasoning step")));

	current = slateTheme({ appearance: "dark", getColorMode: () => "256color" });
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = current;
	const recolored = component.render(80);
	assert.notDeepEqual(recolored, expanded);

	component.setHideThinkingBlock(true);
	const collapsed = component.render(80);
	assert.ok(!collapsed.some((l) => l.includes("secret reasoning step")));
});

test("the live preview counts wrapped terminal rows and returns to three rows after unhiding", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	for (const mode of ["regular", "fullscreen"] as const) {
		const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => theme, mode);
		const component = new AssistantMessageComponent(undefined, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
		chat.addChild(component);
		transcript.prepare(dummyHeader);
		const thought = { type: "thinking" as const, thinking: "天地玄黄宇宙洪荒日月盈昃" };
		const msg: AssistantMessage = {
			role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "stop", timestamp: 1,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [thought],
		};
		// Leave 8 terminal cells (4 Chinese characters) after each mode's gutter and margins.
		const width = mode === "regular" ? 10 : 14;
		const body = () => component.render(width).map(stripTerminalSequences)
			.map(line => line.replace(/^\s*│\s*/, "").trim()).filter(line => line && !line.includes("◇"));
		transcript.updateMessage(msg, { type: "thinking_start", contentIndex: 0, partial: msg });
		component.updateContent(msg, true);
		assert.deepEqual(body(), ["天地玄黄", "宇宙洪荒", "日月盈昃"]);
		thought.thinking += "辰宿列张";
		component.updateContent(msg, true);
		assert.deepEqual(body(), ["…", "宇宙洪荒", "日月盈昃", "辰宿列张"]);
		component.setHideThinkingBlock(true);
		assert.deepEqual(body(), []);
		component.setHideThinkingBlock(false);
		assert.deepEqual(body(), ["…", "宇宙洪荒", "日月盈昃", "辰宿列张"]);
	}
});

test("expanded thinking wraps wide text and uses thinkingText ink in 256 colors", () => {
	const dark = slateTheme({ appearance: "dark", getColorMode: () => "256color" });
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => dark);
	const component = new AssistantMessageComponent(undefined, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
	chat.addChild(component);
	transcript.prepare(dummyHeader);
	component.updateContent({
		role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "stop", timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "thinking", thinking: "中文".repeat(8) }],
	});
	component.setHideThinkingBlock(false);
	const rows = component.render(18);
	const body = rows.map(stripTerminalSequences).filter(row => row.includes("中文"));
	assert.equal(body.map(row => row.slice(4).trim()).join(""), "中文".repeat(8));
	assert.ok(body.every(row => visibleWidth(row.trimEnd()) <= 16));
	assert.ok(rows.some(row => row.includes("中文") && row.includes(dark.getFgAnsi("thinkingText"))));
	assert.strictEqual(component.render(18), rows);
});

test("custom messages retain authored indentation after transcript alignment", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	for (const mode of ["fullscreen", "regular"] as const) {
		const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => theme, mode);
		for (const padding of [0, 2]) {
			const body = new Container();
			body.addChild(new Text("  first\n\n      nested\n  last", 0, 0));
			const message = new CustomMessageComponent({ role: "custom", customType: "fixture", content: "", display: true, timestamp: 1 },
				() => padding ? new Text("  first\n\n      nested\n  last", padding, 0) : body, makeMarkdownTheme(proxyTheme), 1);
			chat.addChild(message);
			transcript.prepare(dummyHeader);
			const prefix = " ".repeat(mode === "fullscreen" ? 4 : 3);
			assert.deepEqual(message.render(80).map(line => stripTerminalSequences(line).trimEnd()), [
				"", prefix + "  first", "", prefix + "      nested", prefix + "  last",
			]);
		}
		transcript.dispose();
	}
});

test("expanded direct Bash renders the tail of a long line", (t) => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const globals = globalThis as Record<symbol, unknown>;
	const previous = globals[THEME_KEY];
	globals[THEME_KEY] = theme;
	t.after(() => { globals[THEME_KEY] = previous; });
	const { transcript, chat, dummyHeader } = setupTranscript(() => theme);
	t.after(() => transcript.dispose());
	const ui = { requestRender() {}, startAnimation() {}, stopAnimation() {} } as unknown as TUI;
	const bash = new BashExecutionComponent("echo fixture", ui, false, 1);
	const width = 40;
	const output = "BEGIN" + "天地e\u0301".repeat(80) + "TAIL";
	bash.appendOutput(output.slice(0, -4));
	bash.appendOutput("TAIL\n");
	bash.setComplete(0, false);
	chat.addChild(bash);
	transcript.prepare(dummyHeader);
	bash.setExpanded(true);
	const rows = bash.render(width);
	const body = rows.filter(row => row.includes(theme.getBgAnsi("toolPendingBg")))
		.map(row => stripTerminalSequences(row).slice(4).trimEnd());
	assert.ok(rows.every(row => visibleWidth(row) <= width));
	assert.ok(body.length > 1, JSON.stringify(body));
	assert.equal(body.join(""), output);
});

test("collapsed direct Bash reflects remapping the tools expand shortcut", (t) => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const globals = globalThis as Record<symbol, unknown>;
	const previousTheme = globals[THEME_KEY];
	const previousKeys = getKeybindings();
	globals[THEME_KEY] = theme;
	const keys = new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.tools.expand": { defaultKeys: "ctrl+o", description: "Expand tools" } },
		{ "app.tools.expand": ["ctrl+e"] });
	setKeybindings(keys);
	t.after(() => {
		globals[THEME_KEY] = previousTheme;
		setKeybindings(previousKeys);
	});
	const { transcript, chat, dummyHeader } = setupTranscript(() => theme);
	t.after(() => transcript.dispose());
	const ui = { requestRender() {}, startAnimation() {}, stopAnimation() {} } as unknown as TUI;
	const bash = new BashExecutionComponent("echo fixture", ui, false, 1);
	bash.appendOutput("one\ntwo\nthree\nfour\nfive\nsix\n");
	bash.setComplete(0, false);
	chat.addChild(bash);
	transcript.prepare(dummyHeader);
	const hints = () => bash.render(80).map(row => stripTerminalSequences(row).trimEnd()).filter(row => row.includes("… more"));
	assert.deepEqual(hints(), ["  │ … more · ctrl+e"]);
	keys.setUserBindings({ "app.tools.expand": ["ctrl+y"] });
	bash.invalidate();
	assert.deepEqual(hints(), ["  │ … more · ctrl+y"]);
});

test("Editorial Markdown renders • bullets, ─── hr, non-italic quote, and decorates BashExecutionComponent", () => {
	const dark = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = dark;
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => dark);
	const msg = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "Summary line\n\n> Quoted text\n\n- item one\n\n---" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
	const component = new AssistantMessageComponent(msg, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
	chat.addChild(component);
	transcript.prepare(dummyHeader);
	const rendered = component.render(80);
	const plain = rendered.map(stripTerminalSequences);
	const quoteRow = rendered.find((l) => l.includes("Quoted text"))!;
	assert.ok(!quoteRow.includes("\x1b[3m"), "blockquote body must not be italic");
	assert.ok(plain.some((l) => l.trimStart().startsWith("• item one")), plain.join("\n"));
	assert.ok(plain.some((l) => l.trim() === "───"), plain.join("\n"));

	const bashUi = { requestRender() {}, startAnimation() {}, stopAnimation() {} } as unknown as TUI;
	const bash = new BashExecutionComponent("echo hi", bashUi, false, 1);
	bash.appendOutput("hi-out\n");
	bash.setComplete(2, false);
	chat.addChild(bash);
	transcript.prepare(dummyHeader);
	const bashLines = bash.render(80);
	const bashPlain = bashLines.map(stripTerminalSequences);
	assert.ok(bashPlain.some((l) => l.includes("┃ ✗ Ran (user) echo hi")), bashPlain.join("\n"));
	assert.ok(bashPlain.some((l) => l.includes("┃ $ echo hi")), bashPlain.join("\n"));
	const bashOutRow = bashLines.find((l) => l.includes("hi-out"))!;
	assert.ok(bashOutRow.includes(dark.getBgAnsi("toolPendingBg")) && bashOutRow.includes(dark.getFgAnsi("toolOutput")));
	assert.ok(bashOutRow.endsWith("  \x1b[49m"), `panel must end at width - 2: ${JSON.stringify(bashOutRow)}`);
	assert.ok(bashLines.find((l) => l.includes("(user)"))!.includes(dark.getFgAnsi("muted")));
	assert.ok(bashPlain.some((l) => l.includes("┃ exit code 2")), bashPlain.join("\n"));

	const noCtxBash = new BashExecutionComponent("pwd", bashUi, true, 1);
	noCtxBash.setComplete(0, false);
	chat.addChild(noCtxBash);
	transcript.prepare(dummyHeader);
	const noCtxPlain = noCtxBash.render(80).map(stripTerminalSequences);
	assert.ok(noCtxPlain.some((l) => l.includes("│ ✓ Ran (user) pwd · no context")), noCtxPlain.join("\n"));

	transcript.dispose();
	assert.notDeepEqual(bash.render(80), bashLines, "dispose must restore original BashExecutionComponent render");
});

test("live ThinkingBlock repaints animation phase across ticks while preserving layout width", (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => theme);
	const component = new AssistantMessageComponent(undefined, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
	chat.addChild(component);
	transcript.prepare(dummyHeader);
	const msg: AssistantMessage = {
		role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "stop", timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "thinking", thinking: "Step one reasoning\n\nStep two reasoning" }],
	};
	transcript.updateMessage(msg, { type: "thinking_start", contentIndex: 0, partial: msg });
	component.updateContent(msg, true);
	const frame1 = component.render(60);
	const samePhase = component.render(60);
	assert.strictEqual(samePhase, frame1, "same animation phase returns cached lines");

	now = 16 * 23;
	const frame2 = component.render(60);
	assert.notDeepEqual(frame2, frame1, "phase transition repaints diamond and rail colors");
	assert.deepEqual(frame2.map(stripTerminalSequences), frame1.map(stripTerminalSequences));
	assert.ok(frame2.every(row => visibleWidth(row) <= 60));
	transcript.dispose();
});
