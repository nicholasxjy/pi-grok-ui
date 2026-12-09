import assert from "node:assert/strict";
import { test } from "node:test";
import { type Theme, UserMessageComponent, getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, Text, TuiAltScreen, VStack, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { Terminal } from "@earendil-works/pi-tui";
import { grokTheme } from "../src/appearance.ts";
import {
	type PromptSpan,
	formatStickyPromptLines,
	installStickyPrompt,
	resolveStickyPrompt,
} from "../src/sticky-prompt.ts";
import { testTheme } from "./fixtures.ts";

const USER_MARGIN_X = 2;
const USER_PAD_X = 3;
const OSC133_START = "\x1b]133;A\x07";
const OSC133_END = "\x1b]133;B\x07\x1b]133;C\x07";

function makeRenderedPrompt(lines: string[], width: number, theme: Theme): string[] {
	const margin = width >= 12 ? USER_MARGIN_X : 0;
	const padX = width >= 12 ? USER_PAD_X : 1;
	const bandWidth = Math.max(1, width - margin * 2);
	const rawBg = theme.getBgAnsi("userMessageBg");
	const bgAnsi = rawBg !== "\x1b[49m" ? rawBg : "";
	const fgAnsi = theme.getFgAnsi("userMessageText");
	const marginStr = " ".repeat(margin);
	const bandRow = (text: string) => {
		const content = text.replace("❯", `${theme.fg("accent", "❯")}${fgAnsi}`);
		const rightPad = Math.max(0, bandWidth - padX - visibleWidth(content));
		return `${marginStr}${bgAnsi}${fgAnsi}${" ".repeat(padX)}${content}${" ".repeat(rightPad)}\x1b[0m${marginStr}`;
	};
	const all = [bandRow(""), ...lines.map(bandRow), bandRow("")];
	all[0] = `${OSC133_START}${all[0]}`;
	all[all.length - 1] = `${OSC133_END}${all[all.length - 1]}`;
	return all;
}

test("formatStickyPromptLines preserves 1-2 line prompts, truncates 3+ lines, and strips OSC 133", () => {
	const width = 60;
	const one = makeRenderedPrompt(["❯ hello world"], width, testTheme);
	const formattedOne = formatStickyPromptLines(one, width, testTheme, false);
	assert.equal(formattedOne.length, 3);
	assert.ok(!formattedOne.some((l) => l.includes("\x1b]133;")));
	assert.equal(stripTerminalSequences(formattedOne[1]).trim(), "❯ hello world");
	assert.ok(formattedOne.every((l) => visibleWidth(l) === width));

	const two = makeRenderedPrompt(["❯ first line", "second line"], width, testTheme);
	const formattedTwo = formatStickyPromptLines(two, width, testTheme, false);
	assert.equal(formattedTwo.length, 4);
	assert.equal(stripTerminalSequences(formattedTwo[1]).trim(), "❯ first line");
	assert.equal(stripTerminalSequences(formattedTwo[2]).trim(), "second line");

	const three = makeRenderedPrompt(["❯ line 1", "line 2", "line 3"], width, testTheme);
	const formattedThree = formatStickyPromptLines(three, width, testTheme, false);
	assert.equal(formattedThree.length, 4);
	assert.equal(stripTerminalSequences(formattedThree[1]).trim(), "❯ line 1");
	assert.equal(stripTerminalSequences(formattedThree[2]).trim(), "line 2 (+1 line)");
	assert.ok(formattedThree[2].includes(testTheme.getFgAnsi("muted")));
	assert.ok(formattedThree[2].includes(testTheme.getBgAnsi("userMessageBg")));

	const five = makeRenderedPrompt(["❯ one", "two", "three", "four", "five"], width, testTheme);
	const formattedFive = formatStickyPromptLines(five, width, testTheme, false);
	assert.equal(formattedFive.length, 4);
	assert.equal(stripTerminalSequences(formattedFive[2]).trim(), "two (+3 lines)");
});

test("formatStickyPromptLines collapses multi-line markdown transformer chevron onto line 1", () => {
	const width = 60;
	const multi = makeRenderedPrompt(["❯", "", "first line", "second line", "third line", "fourth line"], width, testTheme);
	const formatted = formatStickyPromptLines(multi, width, testTheme, false);
	assert.equal(formatted.length, 4);
	assert.equal(stripTerminalSequences(formatted[1]).trim(), "❯ first line");
	assert.equal(stripTerminalSequences(formatted[2]).trim(), "second line (+2 lines)");
	assert.ok(formatted[1].includes(testTheme.fg("accent", "❯")));

	const twoPara = makeRenderedPrompt(["❯", "", "para 1", "", "para 2"], width, testTheme);
	const formattedPara = formatStickyPromptLines(twoPara, width, testTheme, false);
	assert.equal(formattedPara.length, 4);
	assert.equal(stripTerminalSequences(formattedPara[1]).trim(), "❯ para 1");
	assert.equal(stripTerminalSequences(formattedPara[2]).trim(), "… (+1 line)");
});

test("formatStickyPromptLines handles CJK, narrow widths, compact mode, Day theme, and transparent bg", () => {
	const dayTheme = grokTheme({ appearance: "light", getColorMode: () => "truecolor" });
	const dayPrompt = makeRenderedPrompt(["❯ 你好世界測試中文寬度與超長截斷效果", "第二行內容", "第三行"], 30, dayTheme);
	const dayLines = formatStickyPromptLines(dayPrompt, 30, dayTheme, false);
	assert.equal(dayLines.length, 4);
	assert.ok(dayLines.every((l) => visibleWidth(l) <= 30));
	assert.ok(dayLines[2].includes(dayTheme.getBgAnsi("userMessageBg")));
	assert.match(stripTerminalSequences(dayLines[2]), /\(\+1 line\)/);

	for (const width of [10, 24]) {
		const narrow = makeRenderedPrompt(["❯ 界中語測試", "第二行", "第三行"], width, testTheme);
		const lines = formatStickyPromptLines(narrow, width, testTheme, false);
		assert.ok(lines.every((l) => visibleWidth(l) <= width), `width=${width}`);
	}

	const compactLines = formatStickyPromptLines(dayPrompt, 30, dayTheme, true);
	assert.equal(compactLines.length, 1);
	assert.match(stripTerminalSequences(compactLines[0]), /\(\+2 lines\)/);

	const transparent = Object.create(testTheme, { name: { value: "custom" } }) as Theme;
	transparent.getBgAnsi = () => "\x1b[49m";
	const trLines = formatStickyPromptLines(makeRenderedPrompt(["❯ a", "b", "c"], 40, transparent), 40, transparent, false);
	assert.equal(trLines.length, 4);
	assert.equal(stripTerminalSequences(trLines[2]).trim(), "b (+1 line)");
});

test("resolveStickyPrompt handles bleed-free pinning, push-off gap, handoff, and short viewports", () => {
	const width = 50;
	const p1: PromptSpan = {
		component: {} as UserMessageComponent,
		startRow: 2,
		endRow: 5, // 1-line prompt (top pad + content + bottom pad = 3 rows)
		lines: makeRenderedPrompt(["❯ prompt one"], width, testTheme),
	};
	const p2: PromptSpan = {
		component: {} as UserMessageComponent,
		startRow: 20, // preceded by Spacer(1) at row 19
		endRow: 24, // 2-line prompt (4 rows)
		lines: makeRenderedPrompt(["❯ prompt two", "line two"], width, testTheme),
	};
	const pLong: PromptSpan = {
		component: {} as UserMessageComponent,
		startRow: 40,
		endRow: 52, // 10-line prompt (12 rows), stickyHeight = 4
		lines: makeRenderedPrompt(
			Array.from({ length: 10 }, (_, idx) => (idx === 0 ? "❯ long line 1" : `long line ${idx + 1}`)),
			width,
			testTheme,
		),
	};
	const prompts = [p1, p2, pLong];

	assert.equal(resolveStickyPrompt(prompts, 0, 20, width, testTheme), undefined);
	assert.equal(resolveStickyPrompt(prompts, 2, 20, width, testTheme), undefined);

	// Pins immediately when scrolled past startRow of 1-line prompt
	const at3 = resolveStickyPrompt(prompts, 3, 20, width, testTheme);
	assert.ok(at3);
	assert.equal(at3.lines.length, 3);
	assert.equal(at3.targetRow, 2);

	// Push-off preserves 1-row breathing gap (boundary = 20 - 1 = 19)
	assert.equal(resolveStickyPrompt(prompts, 16, 20, width, testTheme)?.lines.length, 3);
	const push2 = resolveStickyPrompt(prompts, 17, 20, width, testTheme);
	assert.equal(push2?.lines.length, 2);
	assert.equal(stripTerminalSequences(push2!.lines[0]).trim(), "❯ prompt one");
	const push1 = resolveStickyPrompt(prompts, 18, 20, width, testTheme);
	assert.equal(push1?.lines.length, 1);
	assert.equal(stripTerminalSequences(push1!.lines[0]).trim(), "");
	assert.equal(resolveStickyPrompt(prompts, 19, 20, width, testTheme), undefined);
	assert.equal(resolveStickyPrompt(prompts, 20, 20, width, testTheme), undefined);

	// Hands off to prompt 2 once scrolled past p2.startRow
	const p2Pinned = resolveStickyPrompt(prompts, 21, 20, width, testTheme);
	assert.ok(p2Pinned);
	assert.equal(p2Pinned.targetRow, 20);
	assert.equal(p2Pinned.lines.length, 4);

	// Long prompt waits until endRow - stickyHeight (52 - 4 = 48) so it doesn't bleed under itself
	assert.equal(resolveStickyPrompt(prompts, 45, 20, width, testTheme), undefined);
	const longPinned = resolveStickyPrompt(prompts, 48, 20, width, testTheme);
	assert.ok(longPinned);
	assert.equal(longPinned.lines.length, 4);
	assert.match(stripTerminalSequences(longPinned.lines[2]), /\(\+8 lines\)/);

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
	// Make doRender runnable in unit test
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

	const user1 = new UserMessageComponent("sticky prompt target", getMarkdownTheme(), 3, [
		(md) => `❯ ${md}`,
	]);
	chat.addChild(user1);
	for (let i = 1; i <= 30; i++) {
		chat.addChild(new Text(`body-line-${String(i).padStart(2, "0")}`, 2, 0));
	}

	const scrollView = new ScrollView(doc, { follow: "end", primary: true, scrollbar: "always" });
	const root = new VStack([{ component: scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 }]);
	tui.setLayoutRoot(root);

	const customTheme = Object.create(testTheme, { name: { value: "custom" } }) as Theme;
	let activeTheme = customTheme;
	const controller = installStickyPrompt(tui, () => activeTheme);

	// Initial frame scrolls to end (body-line-30); sticky prompt should be pinned at top
	tui.renderNow();
	let screen = tui.getScreenLines().map(stripTerminalSequences);
	assert.ok(screen[1].includes("❯ sticky prompt target"), screen.join("\n"));
	assert.ok(!screen[3].includes("▲"), "non-Grok theme must not draw sticky ▲ indicator");
	// Scrollbar column (col 79) preserved when scrollbar is always visible
	assert.ok(screen[1][79] === "│" || screen[1][79] === "█", `scrollbar cell=${JSON.stringify(screen[1][79])}`);

	// Grok theme draws centered muted ▲ indicator immediately below sticky band while preserving scrollbar
	activeTheme = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	tui.renderNow();
	const styledArrowRow = tui.getScreenLines()[3];
	const plainArrowRow = stripTerminalSequences(styledArrowRow);
	assert.equal(plainArrowRow[40], "▲", `expected centered ▲ at col 40: ${JSON.stringify(plainArrowRow)}`);
	assert.ok(styledArrowRow.includes(activeTheme.fg("muted", "▲")), "▲ must use muted fg");
	assert.ok(plainArrowRow[79] === "│" || plainArrowRow[79] === "█", `scrollbar cell preserved on ▲ row: ${JSON.stringify(plainArrowRow[79])}`);
	const pinnedTop = tui.viewportTop;
	sendMouse(39, 3, false);
	sendMouse(39, 3, true);
	assert.equal(tui.viewportTop, pinnedTop, "only the visible arrow cell should jump");
	sendMouse(40, 3, false);
	sendMouse(40, 3, true);
	tui.renderNow();
	assert.equal(tui.viewportTop, 1);
	tui.scrollToBottom();
	activeTheme = testTheme;
	tui.renderNow();

	// Overlay renders on top of sticky prompt
	const overlayHandle = tui.showOverlay(new Text("MODAL OVERLAY", 1, 0), { anchor: "top-left", width: 20 });
	tui.renderNow();
	screen = tui.getScreenLines().map(stripTerminalSequences);
	assert.ok(screen[0].includes("MODAL OVERLAY"), screen.join("\n"));
	// Click inside sticky region while overlay is open must NOT jump scroll
	const prevTop = tui.viewportTop;
	sendMouse(10, 1, false);
	assert.equal(tui.viewportTop, prevTop);
	overlayHandle.hide();
	tui.renderNow();

	// Left-click on sticky header jumps back to prompt startRow (row 1, right after "header")
	sendMouse(10, 1, false);
	sendMouse(10, 1, true);
	tui.renderNow();
	assert.equal(tui.viewportTop, 1);
	screen = tui.getScreenLines().map(stripTerminalSequences);
	assert.ok(screen[1].includes("❯ sticky prompt target"));
	assert.ok(!screen[4].includes("❯ sticky prompt target"));

	// Scroll down again, switch theme on a 3-line prompt so sticky rebuilds its band with activeTheme, then dispose
	const longUser = new UserMessageComponent("line one\nline two\nline three", getMarkdownTheme(), 3, [
		(md) => `❯\n\n${md}`,
	]);
	chat.addChild(longUser);
	for (let i = 31; i <= 60; i++) {
		chat.addChild(new Text(`body-line-${String(i).padStart(2, "0")}`, 2, 0));
	}
	tui.scrollToBottom();
	activeTheme = grokTheme({ appearance: "light", getColorMode: () => "truecolor" });
	tui.renderNow();
	assert.ok(tui.getScreenLines()[1].includes(activeTheme.getBgAnsi("userMessageBg")));
	assert.ok(tui.getScreenLines()[2].includes(activeTheme.getBgAnsi("userMessageBg")));

	controller.dispose();
	tui.renderNow();
	screen = tui.getScreenLines().map(stripTerminalSequences);
	assert.ok(!screen[1].includes("❯ sticky prompt target"));
	assert.equal(Object.hasOwn(tui, "compositeScrollToEndIndicator"), false);
	assert.equal(Object.hasOwn(tui, "handleScrollToEndIndicatorMouseEvent"), false);
});

// Mirrors Pi's createInteractiveTuiReference(): extension factories receive this Proxy, which forwards
// get/set/has/getPrototypeOf to the live TUI but has no deleteProperty or ownKeys trap.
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
	doc.addChild(new UserMessageComponent("reinstalled prompt", getMarkdownTheme(), 3, [(md) => `❯ ${md}`]));
	for (let i = 1; i <= 30; i++) doc.addChild(new Text(`body-line-${i}`, 2, 0));
	tui.setLayoutRoot(new VStack([{ component: new ScrollView(doc, { follow: "end", primary: true }), basis: 0, grow: 1, shrink: 1, minSize: 1 }]));

	// Another extension wrapping the editor factory makes Pi call ours again before the first frame.
	installStickyPrompt(ref, () => testTheme).dispose();
	const controller = installStickyPrompt(ref, () => testTheme);
	tui.renderNow();
	const screen = tui.getScreenLines().map(stripTerminalSequences);
	assert.ok(screen[1].includes("❯ reinstalled prompt"), screen.join("\n"));

	controller.dispose();
	tui.renderNow();
	assert.ok(!tui.getScreenLines().map(stripTerminalSequences)[1].includes("❯ reinstalled prompt"));
});

test("formatStickyPromptLines preserves background across short SGR reset and resolveStickyPrompt invalidates on colorMode/themeColors change", () => {
	const nightTruecolor = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const night256 = grokTheme({ appearance: "dark", getColorMode: () => "256color" });
	const bgTrue = nightTruecolor.getBgAnsi("userMessageBg");
	const source = makeRenderedPrompt(["❯ line 1\x1b[mrest", "line 2", "line 3"], 60, nightTruecolor);
	const formatted = formatStickyPromptLines(source, 60, nightTruecolor, false);
	// Line 2 of formatted prompt (index 1 is top pad, index 1+1=2 is line 2, wait: index 1 is line 1!)
	// Wait: the 3-line prompt keeps lines 1..2 with (+1 line) on line 2, or let's put \x1b[m on line 2 which goes through rebuildBandLine!
	const sourceWithResetOnLine2 = makeRenderedPrompt(["❯ line 1", "before\x1b[mafter", "line 3"], 60, nightTruecolor);
	const formatted2 = formatStickyPromptLines(sourceWithResetOnLine2, 60, nightTruecolor, false);
	assert.ok(formatted2[2].includes(`\x1b[m${bgTrue}`), `short SGR \\x1b[m must restore bg: ${JSON.stringify(formatted2[2])}`);
	void formatted;

	const cache = new WeakMap();
	const spans: PromptSpan[] = [{
		component: {} as UserMessageComponent,
		startRow: 0,
		endRow: sourceWithResetOnLine2.length,
		lines: sourceWithResetOnLine2,
	}];
	const first = resolveStickyPrompt(spans, 10, 20, 60, nightTruecolor, cache);
	assert.ok(first && first.lines[2].includes(bgTrue));

	const second = resolveStickyPrompt(spans, 10, 20, 60, night256, cache);
	assert.ok(second);
	assert.ok(second.lines[2].includes(night256.getBgAnsi("userMessageBg")), "colorMode change must invalidate FormatCache");
	assert.notEqual(second.lines[2], first.lines[2]);
});
