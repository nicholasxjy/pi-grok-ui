import assert from "node:assert/strict";
import { test } from "node:test";
import { type Theme, UserMessageComponent, getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, Text, TuiAltScreen, VStack, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { Terminal } from "@earendil-works/pi-tui";
import { slateTheme } from "../src/appearance.ts";
import {
	type PromptSpan,
	formatStickyPromptLines,
	installStickyPrompt,
	resolveStickyPrompt,
} from "../src/sticky-prompt.ts";
import { testTheme } from "./fixtures.ts";

const USER_MARGIN_X = 2;
const OSC133_START = "\x1b]133;A\x07";
const OSC133_END = "\x1b]133;B\x07\x1b]133;C\x07";

function makeRenderedPrompt(lines: string[], width: number, theme: Theme): string[] {
	const margin = width >= 12 ? USER_MARGIN_X : 0;
	const bandWidth = Math.max(1, width - margin * 2);
	const rawBg = theme.getBgAnsi("userMessageBg");
	const bgAnsi = rawBg !== "\x1b[49m" ? rawBg : "";
	const fgAnsi = theme.getFgAnsi("userMessageText");
	const marginStr = " ".repeat(margin);
	const bandRow = (text: string) => {
		const body = `${theme.fg("accent", "▎ ")}${fgAnsi}${text}`;
		const rightPad = bgAnsi ? " ".repeat(Math.max(0, bandWidth - visibleWidth(body))) : "";
		return `${marginStr}${bgAnsi}${fgAnsi}${body}${rightPad}\x1b[0m${marginStr}`;
	};
	const all = lines.map(bandRow);
	all[0] = `${OSC133_START}${all[0]}`;
	all[all.length - 1] = `${OSC133_END}${all[all.length - 1]}`;
	return all;
}

test("formatStickyPromptLines preserves 1-2 line prompts, truncates 3+ lines, and strips OSC 133", () => {
	const width = 60;
	const one = makeRenderedPrompt(["hello world"], width, testTheme);
	const formattedOne = formatStickyPromptLines(one, width, testTheme, false);
	assert.equal(formattedOne.length, 1);
	assert.ok(!formattedOne.some((l) => l.includes("\x1b]133;")));
	assert.equal(stripTerminalSequences(formattedOne[0]).trim(), "▎ hello world");
	assert.ok(formattedOne.every((l) => visibleWidth(l) === width));

	const two = makeRenderedPrompt(["first line", "second line"], width, testTheme);
	const formattedTwo = formatStickyPromptLines(two, width, testTheme, false);
	assert.equal(formattedTwo.length, 2);
	assert.equal(stripTerminalSequences(formattedTwo[0]).trim(), "▎ first line");
	assert.equal(stripTerminalSequences(formattedTwo[1]).trim(), "▎ second line");

	const three = makeRenderedPrompt(["line 1", "line 2", "line 3"], width, testTheme);
	const formattedThree = formatStickyPromptLines(three, width, testTheme, false);
	assert.equal(formattedThree.length, 2);
	assert.equal(stripTerminalSequences(formattedThree[0]).trim(), "▎ line 1");
	assert.equal(stripTerminalSequences(formattedThree[1]).trim(), "▎ line 2 (+1 line)");
	assert.ok(formattedThree[1].includes(testTheme.getFgAnsi("muted")));
	assert.ok(formattedThree[1].includes(testTheme.getBgAnsi("userMessageBg")));

	const five = makeRenderedPrompt(["one", "two", "three", "four", "five"], width, testTheme);
	const formattedFive = formatStickyPromptLines(five, width, testTheme, false);
	assert.equal(formattedFive.length, 2);
	assert.equal(stripTerminalSequences(formattedFive[1]).trim(), "▎ two (+3 lines)");
});

test("formatStickyPromptLines handles CJK, narrow widths, compact mode, Light theme, and transparent bg", () => {
	const lightTheme = slateTheme({ appearance: "light", getColorMode: () => "truecolor" });
	const lightPrompt = makeRenderedPrompt(["你好世界測試中文寬度與超長截斷效果", "第二行內容", "第三行"], 30, lightTheme);
	const lightLines = formatStickyPromptLines(lightPrompt, 30, lightTheme, false);
	assert.equal(lightLines.length, 2);
	assert.ok(lightLines.every((l) => visibleWidth(l) <= 30));
	assert.ok(lightLines[1].includes(lightTheme.getBgAnsi("userMessageBg")));
	assert.match(stripTerminalSequences(lightLines[1]), /\(\+1 line\)/);

	for (const width of [10, 24]) {
		const narrow = makeRenderedPrompt(["界中語測試", "第二行", "第三行"], width, testTheme);
		const lines = formatStickyPromptLines(narrow, width, testTheme, false);
		assert.ok(lines.every((l) => visibleWidth(l) <= width), `width=${width}`);
	}

	const compactLines = formatStickyPromptLines(lightPrompt, 30, lightTheme, true);
	assert.equal(compactLines.length, 1);
	assert.match(stripTerminalSequences(compactLines[0]), /\(\+2 lines\)/);

	const transparent = Object.create(testTheme, { name: { value: "custom" } }) as Theme;
	transparent.getBgAnsi = () => "\x1b[49m";
	const trLines = formatStickyPromptLines(makeRenderedPrompt(["a", "b", "c"], 40, transparent), 40, transparent, false);
	assert.equal(trLines.length, 2);
	assert.equal(stripTerminalSequences(trLines[1]).trim(), "▎ b (+1 line)");
});

test("resolveStickyPrompt handles bleed-free pinning, push-off gap, handoff, and short viewports", () => {
	const width = 50;
	const p1: PromptSpan = {
		component: {} as UserMessageComponent,
		startRow: 2,
		endRow: 3, // 1-line prompt
		lines: makeRenderedPrompt(["prompt one"], width, testTheme),
	};
	const p2: PromptSpan = {
		component: {} as UserMessageComponent,
		startRow: 20, // preceded by Spacer(1) at row 19
		endRow: 22, // 2-line prompt
		lines: makeRenderedPrompt(["prompt two", "line two"], width, testTheme),
	};
	const pLong: PromptSpan = {
		component: {} as UserMessageComponent,
		startRow: 40,
		endRow: 50, // 10-line prompt, stickyHeight = 2
		lines: makeRenderedPrompt(
			Array.from({ length: 10 }, (_, idx) => `long line ${idx + 1}`),
			width,
			testTheme,
		),
	};
	const prompts = [p1, p2, pLong];

	assert.equal(resolveStickyPrompt(prompts, 0, 20, width, testTheme), undefined);
	assert.equal(resolveStickyPrompt(prompts, 2, 20, width, testTheme), undefined);

	const at3 = resolveStickyPrompt(prompts, 3, 20, width, testTheme);
	assert.ok(at3);
	assert.equal(at3.lines.length, 1);
	assert.equal(at3.targetRow, 2);

	// Push-off preserves 1-row breathing gap (boundary = 20 - 1 = 19)
	assert.equal(resolveStickyPrompt(prompts, 18, 20, width, testTheme)?.lines.length, 1);
	assert.equal(resolveStickyPrompt(prompts, 19, 20, width, testTheme), undefined);
	assert.equal(resolveStickyPrompt(prompts, 20, 20, width, testTheme), undefined);

	// Hands off to prompt 2 once scrolled past p2.startRow
	const p2Pinned = resolveStickyPrompt(prompts, 21, 20, width, testTheme);
	assert.ok(p2Pinned);
	assert.equal(p2Pinned.targetRow, 20);
	assert.equal(p2Pinned.lines.length, 2);

	// Long prompt waits until endRow - stickyHeight (50 - 2 = 48)
	assert.equal(resolveStickyPrompt(prompts, 45, 20, width, testTheme), undefined);
	const longPinned = resolveStickyPrompt(prompts, 48, 20, width, testTheme);
	assert.ok(longPinned);
	assert.equal(longPinned.lines.length, 2);
	assert.match(stripTerminalSequences(longPinned.lines[1]), /\(\+8 lines\)/);

	// Viewport height gating: 6 -> compact 1-line, 4 -> hidden
	const compact = resolveStickyPrompt(prompts, 10, 6, width, testTheme);
	assert.equal(compact?.lines.length, 1);
	assert.equal(resolveStickyPrompt(prompts, 10, 4, width, testTheme), undefined);
});

class MockTerminal implements Terminal {
	columns = 80;
	rows = 16;
	writes: string[] = [];
	kittyProtocolActive = false;
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

test("installStickyPrompt composites into TuiAltScreen, preserves scrollbar & overlays, jumps on click, and disposes", () => {
	initTheme();
	const terminal = new MockTerminal();
	const tui = new TuiAltScreen(terminal, false);
	(tui as unknown as { altScreenActive: boolean }).altScreenActive = true;
	const sendMouse = (x: number, y: number, release: boolean) =>
		(tui as unknown as { handleMouseEvent(raw: { button: number; x: number; y: number; release: boolean }): void }).handleMouseEvent({
			button: 0,
			x,
			y,
			release,
		});

	const doc = new Container();
	const chat = new Container();
	doc.addChild(new Text("header", 0, 0));
	doc.addChild(chat);

	const user1 = new UserMessageComponent("sticky prompt target", getMarkdownTheme(), 2, [
		(md) => `▎ ${md}`,
	]);
	chat.addChild(user1);
	for (let i = 1; i <= 30; i++) {
		chat.addChild(new Text(`body-line-${String(i).padStart(2, "0")}`, 2, 0));
	}

	const scrollView = new ScrollView(doc, { follow: "end", primary: true, scrollbar: "always" });
	const root = new VStack([{ component: scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 }]);
	tui.setLayoutRoot(root);

	let activeTheme = testTheme;
	const controller = installStickyPrompt(tui, () => activeTheme);

	tui.renderNow();
	let screen = tui.getScreenLines().map(stripTerminalSequences);
	assert.ok(screen[1].includes("sticky prompt target"), screen.join("\n"));
	// Scrollbar column (col 79) preserved when scrollbar is always visible
	assert.ok(screen[1][79] === "│" || screen[1][79] === "█", `scrollbar cell=${JSON.stringify(screen[1][79])}`);

	// Centered muted ▲ indicator sits immediately below sticky band (row 3 since UserMessageComponent has 1 top/bottom empty line in raw Markdown)
	const arrowRowIdx = screen.findIndex(r => r.includes("▲"));
	assert.ok(arrowRowIdx > 0, `expected centered ▲ row: ${screen.join("\n")}`);
	const styledArrowRow = tui.getScreenLines()[arrowRowIdx];
	const plainArrowRow = stripTerminalSequences(styledArrowRow);
	assert.equal(plainArrowRow[40], "▲");
	assert.ok(styledArrowRow.includes(activeTheme.fg("muted", "▲")), "▲ must use muted fg");
	assert.ok(plainArrowRow[79] === "│" || plainArrowRow[79] === "█", `scrollbar cell preserved on ▲ row`);
	const pinnedTop = tui.viewportTop;
	sendMouse(39, arrowRowIdx, false);
	sendMouse(39, arrowRowIdx, true);
	assert.equal(tui.viewportTop, pinnedTop, "only the visible arrow cell should jump");
	sendMouse(40, arrowRowIdx, false);
	sendMouse(40, arrowRowIdx, true);
	tui.renderNow();
	assert.equal(tui.viewportTop, 1);
	tui.scrollToBottom();
	tui.renderNow();

	// Overlay renders on top of sticky prompt
	const overlayHandle = tui.showOverlay(new Text("MODAL OVERLAY", 1, 0), { anchor: "top-left", width: 20 });
	tui.renderNow();
	screen = tui.getScreenLines().map(stripTerminalSequences);
	assert.ok(screen[0].includes("MODAL OVERLAY"), screen.join("\n"));
	const prevTop = tui.viewportTop;
	sendMouse(10, 1, false);
	assert.equal(tui.viewportTop, prevTop);
	overlayHandle.hide();
	tui.renderNow();

	// Left-click on sticky header jumps back to prompt startRow
	sendMouse(10, 1, false);
	sendMouse(10, 1, true);
	tui.renderNow();
	assert.equal(tui.viewportTop, 1);

	const longUser = new UserMessageComponent("line one\n\nline two\n\nline three", getMarkdownTheme(), 2, [
		(md) => `▎ ${md}`,
	]);
	chat.addChild(longUser);
	for (let i = 31; i <= 60; i++) {
		chat.addChild(new Text(`body-line-${String(i).padStart(2, "0")}`, 2, 0));
	}
	tui.scrollToBottom();
	activeTheme = slateTheme({ appearance: "light", getColorMode: () => "truecolor" });
	tui.renderNow();
	assert.ok(tui.getScreenLines()[2].includes(activeTheme.getBgAnsi("userMessageBg")));

	controller.dispose();
	tui.renderNow();
	screen = tui.getScreenLines().map(stripTerminalSequences);
	assert.ok(!screen[0].includes("sticky prompt target"));
	assert.equal(Object.hasOwn(tui, "compositeScrollToEndIndicator"), false);
	assert.equal(Object.hasOwn(tui, "handleScrollToEndIndicatorMouseEvent"), false);
});

function piTuiReference(getTui: () => TuiAltScreen): TuiAltScreen {
	return new Proxy({} as TuiAltScreen, {
		get: (_target, property) => {
			const tui = getTui();
			const value = Reflect.get(tui, property, tui);
			return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, tui, args) : value;
		},
		set: (_target, property, value) => Reflect.set(getTui(), property, value, getTui()),
		has: (_target, property) => Reflect.has(getTui(), property),
		getPrototypeOf: () => Reflect.getPrototypeOf(getTui()),
	});
}

test("installStickyPrompt pins again after reinstall through Pi's TUI reference proxy", () => {
	initTheme();
	const tui = new TuiAltScreen(new MockTerminal(), false);
	(tui as unknown as { altScreenActive: boolean }).altScreenActive = true;
	const ref = piTuiReference(() => tui);

	const doc = new Container();
	doc.addChild(new UserMessageComponent("reinstalled prompt", getMarkdownTheme(), 2, [(md) => `▎ ${md}`]));
	for (let i = 1; i <= 30; i++) doc.addChild(new Text(`body-line-${i}`, 2, 0));
	tui.setLayoutRoot(new VStack([{ component: new ScrollView(doc, { follow: "end", primary: true }), basis: 0, grow: 1, shrink: 1, minSize: 1 }]));

	installStickyPrompt(ref, () => testTheme).dispose();
	const controller = installStickyPrompt(ref, () => testTheme);
	tui.renderNow();
	const screen = tui.getScreenLines().map(stripTerminalSequences);
	assert.ok(screen[1].includes("reinstalled prompt"), screen.join("\n"));

	controller.dispose();
	tui.renderNow();
	assert.ok(!tui.getScreenLines().map(stripTerminalSequences)[1].includes("reinstalled prompt"));
});

test("formatStickyPromptLines preserves background across short SGR reset and resolveStickyPrompt invalidates on colorMode/themeColors change", () => {
	const darkTruecolor = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const dark256 = slateTheme({ appearance: "dark", getColorMode: () => "256color" });
	const bgTrue = darkTruecolor.getBgAnsi("userMessageBg");
	const sourceWithResetOnLine2 = makeRenderedPrompt(["line 1", "before\x1b[mafter", "line 3"], 60, darkTruecolor);
	const formatted2 = formatStickyPromptLines(sourceWithResetOnLine2, 60, darkTruecolor, false);
	assert.ok(formatted2[1].includes(`\x1b[m${bgTrue}`), `short SGR \\x1b[m must restore bg: ${JSON.stringify(formatted2[1])}`);

	const cache = new WeakMap();
	const spans: PromptSpan[] = [{
		component: {} as UserMessageComponent,
		startRow: 0,
		endRow: sourceWithResetOnLine2.length,
		lines: sourceWithResetOnLine2,
	}];
	const first = resolveStickyPrompt(spans, 10, 20, 60, darkTruecolor, cache);
	assert.ok(first && first.lines[1].includes(bgTrue));

	const second = resolveStickyPrompt(spans, 10, 20, 60, dark256, cache);
	assert.ok(second);
	assert.ok(second.lines[1].includes(dark256.getBgAnsi("userMessageBg")), "colorMode change must invalidate FormatCache");
	assert.notEqual(second.lines[1], first.lines[1]);
});
