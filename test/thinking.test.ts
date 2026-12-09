import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, BashExecutionComponent, CustomMessageComponent, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Container, getCapabilities, getKeybindings, KeybindingsManager, type MarkdownTheme, resetCapabilitiesCache, setCapabilities, setKeybindings, stripTerminalSequences, Text, TUI_KEYBINDINGS, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { grokTheme } from "../src/appearance.ts";
import { fgAnsiFor, grokExtra } from "../src/palette.ts";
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

test("styleAssistantMarkdown caches rendered line arrays by identity, recolors H3 in 256color, and preserves code bg across SGR resets", () => {
	let current = grokTheme({ appearance: "dark", getColorMode: () => "256color" });
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => current);
	const mdText = "### Title `inline`\n\n```ts\nconst a\x1b[0mb\x1b[mc = 1;\n```";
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

	const extra = grokExtra(current)!;
	const h3Ansi256 = fgAnsiFor(current, extra.mdH3, "mdHeading");
	const h3Line = first.find((line) => line.includes("Title"));
	assert.ok(h3Line && h3Line.includes(h3Ansi256), `H3 must use 256color ANSI ${JSON.stringify(h3Ansi256)}: ${JSON.stringify(h3Line)}`);
	assert.ok(!stripTerminalSequences(h3Line).includes("### "), "H3 must strip ### prefix");
	assert.ok(!first.some((l) => stripTerminalSequences(l).includes("```")), "code fences must be replaced");
	assert.ok(first.some((l) => stripTerminalSequences(l).trim() === "◇ ts"), "code footer must show ◇ ts");

	const codeBg = current.getBgAnsi("toolPendingBg");
	const codeLine = first.find((line) => line.includes("const a"));
	assert.ok(codeLine, "code line must exist");
	assert.ok(codeLine.includes(`\x1b[0m${codeBg}`), "SGR 0 must restore code background");
	assert.ok(codeLine.includes(`\x1b[m${codeBg}`), "short SGR m must restore code background");

	// Switching theme Proxy to truecolor day theme must refresh without manual invalidate()
	current = grokTheme({ appearance: "light", getColorMode: () => "truecolor" });
	const third = component.render(80);
	assert.notStrictEqual(third, first);
	const dayCodeBg = current.getBgAnsi("toolPendingBg");
	const dayCodeLine = third.find((line) => line.includes("const a"));
	assert.ok(dayCodeLine && dayCodeLine.includes(dayCodeBg));
});

test("ThinkingBlock refreshes in regular mode when hideThinkingBlock toggles or theme colorMode changes", () => {
	let current = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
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

	// Simulate theme colorMode switch with the same theme name
	current = grokTheme({ appearance: "dark", getColorMode: () => "256color" });
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = current;
	const recolored = component.render(80);
	assert.notDeepEqual(recolored, expanded);

	// Toggle hideThinkingBlock in regular mode (phase === -1)
	component.setHideThinkingBlock(true);
	const collapsed = component.render(80);
	assert.ok(!collapsed.some((l) => l.includes("secret reasoning step")));
});

test("the live preview counts wrapped terminal rows and returns to three rows after unhiding", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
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
		const width = mode === "regular" ? 10 : 17;
		const body = () => component.render(width).map(stripTerminalSequences)
			.map(line => line.replace(/^\s*┃\s*/, "").trim()).filter(line => line && !line.includes("◆"));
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

test("expanded thinking wraps wide text and retains Grok section footers in 256 colors", () => {
	const night = grokTheme({ appearance: "dark", getColorMode: () => "256color" });
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => night);
	const component = new AssistantMessageComponent(undefined, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
	chat.addChild(component);
	transcript.prepare(dummyHeader);
	component.updateContent({
		role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "stop", timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "thinking", thinking: "中文".repeat(8) + "\n\n> quote\n\n```ts\n123\n```" }],
	});
	component.setHideThinkingBlock(false);
	const rows = component.render(21);
	const body = rows.map(stripTerminalSequences).filter(row => row.includes("中文"));
	assert.equal(body.map(row => row.slice(5).trim()).join(""), "中文".repeat(8));
	assert.ok(body.every(row => visibleWidth(row.trimEnd()) <= 17));
	for (const footer of ["◇ quote", "◇ ts"]) {
		const row = rows.find(line => line.includes(footer));
		assert.ok(row?.includes(night.fg("dim", footer)));
	}
	assert.ok(rows.some(row => row.includes("中文") && row.includes(night.getFgAnsi("thinkingText"))));
	assert.strictEqual(component.render(21), rows);
});

function assertH3LinkColors(h3Line: string, dayTheme: Theme, hyperlinksEnabled: boolean): void {
	const extra = grokExtra(dayTheme)!;
	const h3Ansi = fgAnsiFor(dayTheme, extra.mdH3, "mdHeading");
	const linkAnsi = dayTheme.getFgAnsi("mdLink");
	assert.notEqual(h3Ansi, linkAnsi);

	if (!hyperlinksEnabled) {
		assert.ok(!h3Line.includes("\x1b]8;;"), "disabled hyperlinks must not emit OSC 8 sequences");
		assert.ok(stripTerminalSequences(h3Line).includes("Link (https://example.com)"), "disabled hyperlinks must expand link URL");
		const ulStart = h3Line.indexOf("\x1b[4m");
		const urlStart = h3Line.indexOf(" (https://example.com)", ulStart);
		assert.ok(ulStart > 0 && urlStart > ulStart, `underlined Link span must exist: ${JSON.stringify(h3Line)}`);
		assert.ok(h3Line.slice(0, ulStart).includes(h3Ansi), "title before link must use mdH3");
		const ulEnd = h3Line.indexOf("\x1b[24m", ulStart);
		assert.ok(ulEnd > ulStart && ulEnd < urlStart, `underline close must precede URL: ${JSON.stringify(h3Line)}`);
		const linkSpan = h3Line.slice(ulStart, ulEnd);
		assert.ok(linkSpan.includes(linkAnsi), `Link must keep mdLink ${JSON.stringify(linkAnsi)}: ${JSON.stringify(linkSpan)}`);
		assert.ok(!linkSpan.includes(h3Ansi), `Link must not be recolored to mdH3: ${JSON.stringify(linkSpan)}`);
		const urlClose = h3Line.indexOf(")", urlStart) + 1;
		const urlSpan = h3Line.slice(ulEnd, urlClose);
		const urlAnsi = dayTheme.getFgAnsi("mdLinkUrl");
		assert.ok(urlSpan.includes(urlAnsi), `expanded URL must keep mdLinkUrl ${JSON.stringify(urlAnsi)}: ${JSON.stringify(urlSpan)}`);
		assert.ok(!urlSpan.includes(h3Ansi), "expanded URL must not be recolored to mdH3");
		const tailIdx = h3Line.lastIndexOf("tail");
		assert.ok(h3Line.slice(urlClose, tailIdx).includes(h3Ansi), "tail after link must restore mdH3");
		return;
	}

	// Title and tail must have H3 purple, while Link inside OSC 8 / underline keeps mdLink blue
	const oscStart = "\x1b]8;;https://example.com\x1b\\";
	const oscEnd = "\x1b]8;;\x1b\\";
	const linkStart = h3Line.indexOf(oscStart);
	const linkEnd = h3Line.indexOf(oscEnd, linkStart);
	assert.ok(linkStart >= 0 && linkEnd > linkStart, `OSC 8 link span must exist: ${JSON.stringify(h3Line)}`);
	assert.ok(h3Line.slice(0, linkStart).includes(h3Ansi), "title before link must use mdH3");
	const linkSpan = h3Line.slice(linkStart, linkEnd);
	assert.ok(linkSpan.includes(linkAnsi), `Link must keep mdLink ${JSON.stringify(linkAnsi)}: ${JSON.stringify(linkSpan)}`);
	assert.ok(!linkSpan.includes(h3Ansi), `Link must not be recolored to mdH3 ${JSON.stringify(h3Ansi)}: ${JSON.stringify(linkSpan)}`);
	assert.ok(h3Line.slice(linkEnd).includes(h3Ansi), "tail after link must restore mdH3");
}

test("Day theme H3 headings preserve embedded link color even when mdLink shares mdH2 color", () => {
	const msg = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "### Title [Link](https://example.com) tail" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
	const renderHeading = (colorMode: "truecolor" | "256color") => {
		const dayTheme = grokTheme({ appearance: "light", getColorMode: () => colorMode });
		const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => dayTheme);
		const component = new AssistantMessageComponent(msg, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
		chat.addChild(component);
		transcript.prepare(dummyHeader);
		const h3Line = component.render(100).find((l) => l.includes("Title") && l.includes("Link"));
		assert.ok(h3Line, "H3 heading line must exist");
		return { dayTheme, h3Line };
	};

	const detected = getCapabilities();
	for (const colorMode of ["truecolor", "256color"] as const) {
		const { dayTheme, h3Line } = renderHeading(colorMode);
		assertH3LinkColors(h3Line, dayTheme, detected.hyperlinks);
	}

	try {
		for (const hyperlinks of [true, false]) {
			setCapabilities({ ...detected, hyperlinks });
			for (const colorMode of ["truecolor", "256color"] as const) {
				const { dayTheme, h3Line } = renderHeading(colorMode);
				assertH3LinkColors(h3Line, dayTheme, hyperlinks);
			}
		}
	} finally {
		resetCapabilitiesCache();
	}
});

test("Day 256color wrapped H3 heading preserves H3 color on continuation lines", () => {
	const day256 = grokTheme({ appearance: "light", getColorMode: () => "256color" });
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => day256);
	const msg = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "### alpha beta gamma delta epsilon" }],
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

	const rendered = component.render(24);
	const extra = grokExtra(day256)!;
	const h2Ansi = fgAnsiFor(day256, extra.mdH2, "mdHeading");
	const h3Ansi = fgAnsiFor(day256, extra.mdH3, "mdHeading");
	const gammaLine = rendered.find((l) => l.includes("gamma"));
	const epsilonLine = rendered.find((l) => l.includes("epsilon"));
	assert.ok(gammaLine && epsilonLine, "H3 heading must wrap at width 24");
	for (const line of [gammaLine, epsilonLine]) {
		assert.ok(line.includes("38;5;61") && h3Ansi.includes("38;5;61"), `continuation line must keep H3 38;5;61: ${JSON.stringify(line)}`);
		assert.ok(!line.includes("38;5;26") && h2Ansi.includes("38;5;26"), `continuation line must not revert to H2 38;5;26: ${JSON.stringify(line)}`);
	}
});

test("Day truecolor escaped \\### paragraph preserves inline code and body text colors", () => {
	const dayTc = grokTheme({ appearance: "light", getColorMode: () => "truecolor" });
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => dayTc);
	const msg = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "\\### Literal `CODE` tail" }],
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

	const rendered = component.render(100);
	const line = rendered.find((l) => l.includes("Literal"))!;
	assert.ok(line);
	const extra = grokExtra(dayTc)!;
	const h3Ansi = fgAnsiFor(dayTc, extra.mdH3, "mdHeading");
	const codeAnsi = dayTc.getFgAnsi("mdCode");
	const textAnsi = fgAnsiFor(dayTc, extra.mdText, "text");
	assert.ok(!line.includes(h3Ansi), `escaped ### paragraph must not use H3 purple: ${JSON.stringify(line)}`);
	assert.ok(line.includes(codeAnsi), `inline code must keep mdCode: ${JSON.stringify(line)}`);
	assert.ok(line.includes(textAnsi), `body text must keep mdText: ${JSON.stringify(line)}`);
});

test("Day H3 heading with autolink inside Markdown link restores H3 purple on trailing text", () => {
	for (const colorMode of ["truecolor", "256color"] as const) {
		const dayTheme = grokTheme({ appearance: "light", getColorMode: () => colorMode });
		(globalThis as Record<symbol, unknown>)[THEME_KEY] = dayTheme;
		const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => dayTheme);
		const msg = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "### Lead [ref <https://a.test>](https://b.test) Tail" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop" as const,
			timestamp: Date.now(),
		};
		const mdTheme = makeMarkdownTheme(proxyTheme);
		// Test with real SDK underline toggle pattern (\x1b[24m\x1b[4m) as produced by chalk.underline
		const realSdkTheme = getMarkdownTheme();
		for (const activeMd of [mdTheme, ...(realSdkTheme.bold("x").includes("\x1b[1m") ? [realSdkTheme] : [])]) {
			const component = new AssistantMessageComponent(msg, false, activeMd, "Thought", 1, []);
			chat.addChild(component);
			transcript.prepare(dummyHeader);
			const h3Line = component.render(120).find((l) => l.includes("Lead") && l.includes("Tail"))!;
			assert.ok(h3Line);
			const h3Ansi = fgAnsiFor(dayTheme, grokExtra(dayTheme)!.mdH3, "mdHeading");
			const tailIdx = h3Line.lastIndexOf("Tail");
			assert.ok(h3Line.slice(0, h3Line.indexOf("Lead")).includes(h3Ansi), "Lead must use H3 color");
			const beforeTail = h3Line.slice(h3Line.indexOf("b.test"), tailIdx);
			assert.ok(beforeTail.includes(h3Ansi), `Tail must restore H3 color instead of link color: ${JSON.stringify(h3Line)}`);
			chat.removeChild(component);
		}
	}
});

test("H3 heading with many ST-terminated OSC 8 links scales linearly and keeps link colors", () => {
	const dayTheme = grokTheme({ appearance: "light", getColorMode: () => "truecolor" });
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => dayTheme);
	const longUrl = `https://example.org/${"a".repeat(980)}`;
	const mdLinks = Array.from({ length: 64 }, () => `[x](${longUrl})`).join("");
	const msg = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: `### H ${mdLinks} E` }],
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
	const rendered = component.render(200);
	const firstLine = rendered.find((l) => l.includes("H "))!;
	const endLine = rendered.findLast((l) => l.includes(" E"))!;
	assert.ok(firstLine && endLine);
	const h3Ansi = fgAnsiFor(dayTheme, grokExtra(dayTheme)!.mdH3, "mdHeading");
	assert.ok(firstLine.slice(0, firstLine.indexOf("H ")).includes(h3Ansi));
	const beforeEStart = Math.max(endLine.lastIndexOf("x"), endLine.lastIndexOf(")"));
	assert.ok(endLine.slice(beforeEStart, endLine.lastIndexOf(" E")).includes(h3Ansi));
});

test("ThinkingTranscript skips fullscreen markdown themes in regular mode and applies them on fullscreen switch and theme swap", () => {
	let current = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = current;
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => current, "regular", false);
	const tui = (transcript as unknown as { tui: { mode: string } }).tui;
	const msg = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "### RegularThenFullscreen" }],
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

	const regLines = component.render(80);
	const darkH3 = fgAnsiFor(current, grokExtra(current)!.mdH3, "mdHeading");
	const darkH2 = current.getFgAnsi("mdHeading");
	const regHeading = regLines.find((l) => l.includes("RegularThenFullscreen"))!;
	assert.ok(regHeading.includes(darkH2) && !regHeading.includes(darkH3), "regular mode keeps native heading style");

	// Switching into fullscreen + updating content must lazily create fullscreen themes and apply H3 recoloring
	tui.mode = "fullscreen";
	component.updateContent(msg, false);
	const fullLines = component.render(80);
	const fullHeading = fullLines.find((l) => l.includes("RegularThenFullscreen"))!;
	assert.ok(fullHeading.includes(darkH3), "fullscreen switch must apply fullscreen H3 color");

	// Theme swap after fullscreen switch must also update H3 color
	current = grokTheme({ appearance: "light", getColorMode: () => "truecolor" });
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = current;
	const dayH3 = fgAnsiFor(current, grokExtra(current)!.mdH3, "mdHeading");
	const dayLines = component.render(80);
	const dayHeading = dayLines.find((l) => l.includes("RegularThenFullscreen"))!;
	assert.ok(dayHeading.includes(dayH3), "theme swap after fullscreen switch must update H3 color");
});

test("custom messages retain authored indentation after transcript alignment", () => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	for (const mode of ["fullscreen", "regular"] as const) {
		const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => theme, mode);
		for (const padding of [0, 2]) {
			const body = new Container();
			body.addChild(new Text("  first\n\n      nested\n  last", 0, 0));
			const message = new CustomMessageComponent({ role: "custom", customType: "fixture", content: "", display: true, timestamp: 1 },
				() => padding ? new Text("  first\n\n      nested\n  last", padding, 0) : body, makeMarkdownTheme(proxyTheme), 1);
			chat.addChild(message);
			transcript.prepare(dummyHeader);
			const prefix = " ".repeat(mode === "fullscreen" ? 5 : 3);
			assert.deepEqual(message.render(80).map(line => stripTerminalSequences(line).trimEnd()), [
				"", prefix + "  first", "", prefix + "      nested", prefix + "  last",
			]);
		}
		transcript.dispose();
	}
});

test("a fenced Markdown example preserves inner triple backticks and leaves following prose unpainted", () => {
	let theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => theme);
	const example = ["```ts", "const demo = true;", "```", "## Literal heading"];
	const msg: AssistantMessage = {
		role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "stop", timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "text", text: ["Prose before.", "", "````markdown", ...example, "````", "", "Prose after."].join("\n") }],
	};
	const component = new AssistantMessageComponent(msg, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
	chat.addChild(component);
	transcript.prepare(dummyHeader);
	for (const appearance of ["dark", "light"] as const) {
		theme = grokTheme({ appearance, getColorMode: () => "truecolor" });
		const rows = component.render(80);
		const body = rows.map(row => stripTerminalSequences(row).trim());
		const start = body.indexOf(example[0]);
		assert.ok(start > 0, body.join("\n"));
		assert.deepEqual(body.slice(start, start + example.length + 1), [...example, "◇ markdown"]);
		assert.deepEqual(body.filter(row => row.startsWith("◇ ")), ["◇ markdown"]);
		const bg = theme.getBgAnsi("toolPendingBg");
		assert.ok(rows.slice(start, start + example.length).every(row => row.includes(bg)), appearance);
		for (const prose of ["Prose before.", "Prose after."]) {
			const row = rows.find(row => row.includes(prose));
			assert.ok(row, prose);
			assert.ok(!row.includes(bg), `${appearance} ${JSON.stringify(row)}`);
		}
	}
	transcript.dispose();
});

test("expanded direct Bash renders the tail of a long line", (t) => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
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
		.map(row => stripTerminalSequences(row).slice(5).trimEnd());
	assert.ok(rows.every(row => visibleWidth(row) <= width));
	assert.ok(body.length > 1, JSON.stringify(body));
	assert.equal(body.join(""), output);
});

test("collapsed direct Bash reflects remapping the tools expand shortcut", (t) => {
	const theme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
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
	assert.deepEqual(hints(), ["  ┃  … more · ctrl+e"]);
	keys.setUserBindings({ "app.tools.expand": ["ctrl+y"] });
	bash.invalidate();
	assert.deepEqual(hints(), ["  ┃  … more · ctrl+y"]);
});

test("Grok Markdown renders • bullets, ─── hr, non-italic quote, first-line timestamp, and decorates BashExecutionComponent", () => {
	const night = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = night;
	const { transcript, chat, dummyHeader, proxyTheme } = setupTranscript(() => night);
	const ts = new Date(2026, 0, 1, 10, 47, 0).getTime();
	const msg = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "Summary line\n\n> Quoted text\n\n- item one\n\n---" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop" as const,
		timestamp: ts,
	};
	const component = new AssistantMessageComponent(msg, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
	chat.addChild(component);
	transcript.prepare(dummyHeader);
	const rendered = component.render(80);
	const plain = rendered.map(stripTerminalSequences);
	assert.ok(plain.some((l) => l.includes("Summary line") && l.trimEnd().endsWith("10:47 AM")), plain.join("\n"));
	const quoteRow = rendered.find((l) => l.includes("Quoted text"))!;
	assert.ok(!quoteRow.includes("\x1b[3m"), "blockquote body must not be italic");
	assert.ok(rendered.some((l) => stripTerminalSequences(l).trim() === "◇ quote" && l.includes(night.getFgAnsi("dim"))), "blockquote emits ◇ quote footer in dim");
	assert.ok(plain.some((l) => l.trimStart().startsWith("• item one")), plain.join("\n"));
	assert.ok(plain.some((l) => l.trim() === "───"), plain.join("\n"));

	// Heading clock resets bold, paragraph link keeps mdLink fg, tables style borders & emit ◇ table, code blocks use mdCodeBlock & uniform dim ◇ ts
	const richMsg = {
		role: "assistant" as const,
		content: [{
			type: "text" as const,
			text: [
				"# Bold Heading",
				"",
				"Paragraph with [Example Link](https://example.com) here.",
				"",
				"| A | B |",
				"| --- | --- |",
				"| x │ y | z |",
				"",
				"```ts",
				`const s = ${night.fg("text", "val")};`,
				"```",
			].join("\n"),
		}],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop" as const,
		timestamp: ts,
	};
	const richComp = new AssistantMessageComponent(richMsg, false, makeMarkdownTheme(proxyTheme), "Thought", 1, []);
	chat.addChild(richComp);
	transcript.prepare(dummyHeader);
	const richLines = richComp.render(90);
	const h1Row = richLines.find((l) => l.includes("Bold Heading"))!;
	assert.ok(h1Row.includes("\x1b[22;23;24;39m") && h1Row.includes("10:47 AM"), "H1 timestamp resets bold before rendering time");
	const linkRow = richLines.find((l) => l.includes("Example Link"))!;
	assert.ok(linkRow.includes(night.getFgAnsi("mdLink")), "paragraph link must use mdLink fg");
	assert.ok(!linkRow.slice(linkRow.indexOf("Example Link") - 30, linkRow.indexOf("Example Link") + 12).includes(fgAnsiFor(night, grokExtra(night)!.mdText, "text")));
	const tblTop = richLines.find((l) => l.includes("┌"))!;
	assert.ok(tblTop.includes(night.style("┌", { fg: "muted", dim: true }).slice(0, 10)), "table top border uses muted+dim");
	const tblCellRow = richLines.find((l) => l.includes("x │ y"))!;
	assert.ok(tblCellRow.includes("x │ y") && !tblCellRow.includes(`x ${night.style("│", { fg: "muted", dim: true })} y`), "literal │ inside table cell must not be recolored as border");
	assert.ok(richLines.some((l) => stripTerminalSequences(l).trim() === "◇ table" && l.includes(night.getFgAnsi("dim"))), "table emits ◇ table in dim");
	const tsFooter = richLines.find((l) => stripTerminalSequences(l).trim() === "◇ ts")!;
	assert.ok(
		tsFooter.includes(night.fg("dim", "◇ ts")) && !tsFooter.includes(night.getFgAnsi("muted")),
		`code block footer ◇ ts uses uniform dim: ${JSON.stringify(tsFooter)}`,
	);

	const bashUi = { requestRender() {}, startAnimation() {}, stopAnimation() {} } as unknown as TUI;
	const bash = new BashExecutionComponent("echo hi", bashUi, false, 1);
	bash.appendOutput("hi-out\n");
	bash.setComplete(2, false);
	chat.addChild(bash);
	transcript.prepare(dummyHeader);
	const bashLines = bash.render(80);
	const bashPlain = bashLines.map(stripTerminalSequences);
	assert.ok(bashPlain.some((l) => l.includes("┃  ◆ Ran (user) echo hi")), bashPlain.join("\n"));
	assert.ok(bashPlain.some((l) => l.includes("┃  $ echo hi")), bashPlain.join("\n"));
	const bashOutRow = bashLines.find((l) => l.includes("hi-out"))!;
	assert.ok(bashOutRow.includes(night.getBgAnsi("toolPendingBg")) && bashOutRow.includes(night.getFgAnsi("text")), "bash output must use text fg on bg_dark panel");
	assert.ok(bashOutRow.endsWith("    \x1b[49m"), `panel must end at width - 4: ${JSON.stringify(bashOutRow)}`);
	assert.ok(bashOutRow.includes(night.getFgAnsi("muted")) === false);
	assert.ok(bashLines.find((l) => l.includes("(user)"))!.includes(night.getFgAnsi("muted")), "(user) label must use muted fg");
	assert.ok(bashPlain.some((l) => l.includes("┃  exit code 2")), bashPlain.join("\n"));

	const noCtxBash = new BashExecutionComponent("pwd", bashUi, true, 1);
	noCtxBash.setComplete(0, false);
	chat.addChild(noCtxBash);
	transcript.prepare(dummyHeader);
	const noCtxPlain = noCtxBash.render(80).map(stripTerminalSequences);
	assert.ok(noCtxPlain.some((l) => l.includes("┃  ◆ Ran (user) pwd · no context")), noCtxPlain.join("\n"));

	transcript.dispose();
	assert.notDeepEqual(bash.render(80), bashLines, "dispose must restore original BashExecutionComponent render");
});
