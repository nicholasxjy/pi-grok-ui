import { getPromptLines } from "./user-prompt.ts";
import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	Container,
	compositeTuiLine,
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { Component, ScrollView, TerminalColorMode, TUI } from "@earendil-works/pi-tui";
import { grokExtra } from "./palette.ts";

const MAX_STICKY_CONTENT_LINES = 2;
const MIN_VIEWPORT_HEIGHT = 5;
const FULL_STICKY_MIN_VIEWPORT_HEIGHT = 8;
const USER_MARGIN_X = 2;
const USER_PAD_X = 3;
const OSC133_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const KITTY_IMAGE_PREFIX = "\x1b_G";
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File=";
const STICKY_HOOK = Symbol("pi-grok-ui:sticky-prompt");

function isImageLine(line: string): boolean {
	return line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX);
}

export interface PromptSpan {
	component: Component;
	startRow: number;
	endRow: number;
	lines: readonly string[];
}

export interface StickyOverlay {
	lines: readonly string[];
	targetRow: number;
	showArrow?: boolean;
}

export interface StickyPromptController {
	sync(): void;
	dispose(): void;
}

interface ChildLinesLayout {
	width: number;
	children: readonly Component[];
	parts: readonly (readonly string[])[];
	lines: readonly string[];
}

interface LayoutBox {
	component: Component;
	rect: { x: number; y: number; width: number; height: number };
	clip: { x: number; y: number; width: number; height: number };
	children: readonly LayoutBox[];
	scrollView?: ScrollView;
}

interface LayoutFrame {
	root: LayoutBox;
	primaryScrollView?: ScrollView;
}

interface AltScreenMouseRaw {
	button: number;
	x: number;
	y: number;
	release: boolean;
}

interface AltScreenInternals {
	implicitScrollView?: ScrollView;
	hasOverlay?(): boolean;
	requestViewRender?(): void;
	compositeScrollToEndIndicator?(screen: string[], layout: LayoutFrame, width: number): string[];
	handleScrollToEndIndicatorMouseEvent?(event: AltScreenMouseRaw): boolean;
	[STICKY_HOOK]?: object;
}

export interface FormatCacheEntry {
	source: readonly string[];
	width: number;
	themeName: string | undefined;
	colorMode: TerminalColorMode;
	themeColors: unknown;
	compact: boolean;
	lines: string[];
}

export type FormatCache = WeakMap<readonly string[], FormatCacheEntry>;

function getChildLines(container: Container): ChildLinesLayout | undefined {
	return (container as unknown as { childLines?: ChildLinesLayout }).childLines;
}

export function collectUserPrompts(
	documentRoot: Component,
	width: number,
): { prompts: PromptSpan[]; cacheRefs: ChildLinesLayout[] } | undefined {
	if (!(documentRoot instanceof Container)) return undefined;
	const rootLayout = getChildLines(documentRoot);
	if (!rootLayout || rootLayout.width !== width) return undefined;

	const prompts: PromptSpan[] = [];
	const cacheRefs: ChildLinesLayout[] = [rootLayout];
	function collect(component: Component, part: readonly string[], startRow: number) {
		if (!part.length) return;
		const lines = getPromptLines(component);
		if (component instanceof UserMessageComponent) {
			prompts.push({ component, startRow, endRow: startRow + part.length, lines: lines ?? part });
		} else if (lines) {
			// A skill may show its expandable details below the user prompt zone.
			const end = part.findIndex(line => line.startsWith("\x1b]133;B"));
			prompts.push({ component, startRow, endRow: startRow + (end < 0 ? part.length : end + 1), lines });
		}
	}
	let row = 0;

	for (let i = 0; i < rootLayout.children.length; i++) {
		const child = rootLayout.children[i];
		const part = rootLayout.parts[i];
		if (!part) continue;

		collect(child, part, row);
		if (child instanceof Container && !(child instanceof UserMessageComponent) && !getPromptLines(child)) {
			const nestedLayout = getChildLines(child);
			if (nestedLayout && nestedLayout.width === width) {
				cacheRefs.push(nestedLayout);
				let nestedRow = row;
				for (let j = 0; j < nestedLayout.children.length; j++) {
					const nestedChild = nestedLayout.children[j];
					const nestedPart = nestedLayout.parts[j];
					if (!nestedPart) continue;
					collect(nestedChild, nestedPart, nestedRow);
					nestedRow += nestedPart.length;
				}
			}
		}

		row += part.length;
	}

	return { prompts, cacheRefs };
}

function clampWidth(line: string, width: number): string {
	return visibleWidth(line) > width ? sliceByColumn(line, 0, width, true) : line;
}

export function formatStickyPromptLines(
	sourceLines: readonly string[],
	width: number,
	theme: Theme,
	compact: boolean,
): string[] {
	if (width < 1 || sourceLines.length === 0) return [];
	const clean = sourceLines.map((line) => (line.includes("\x1b]133;") ? line.replace(OSC133_PREFIX, "") : line));
	const hasTopPad = clean.length >= 2 && stripTerminalSequences(clean[0]).trim() === "";
	const hasBottomPad = clean.length >= 3 && stripTerminalSequences(clean[clean.length - 1]).trim() === "";
	const contentLines = clean.slice(hasTopPad ? 1 : 0, hasBottomPad ? clean.length - 1 : clean.length);
	if (contentLines.length === 0) return [];

	const margin = width >= 12 ? USER_MARGIN_X : 0;
	const padX = width >= 12 ? USER_PAD_X : 1;
	const bandWidth = Math.max(1, width - margin * 2);
	const textWidth = Math.max(1, bandWidth - padX * 2);
	const rawBg = theme.getBgAnsi("userMessageBg");
	const bgAnsi = rawBg !== "\x1b[49m" ? rawBg : "";
	const fgAnsi = theme.getFgAnsi("userMessageText");
	const marginStr = " ".repeat(margin);
	const leftPadStr = " ".repeat(padX);

	function extractBandContent(line: string): string {
		const slice = sliceByColumn(line, margin + padX, textWidth, true);
		const stripped = slice.includes("\x1b") ? stripTerminalSequences(slice) : slice;
		const trimmed = stripped.trimEnd();
		if (!trimmed) return "";
		return trimmed.length === stripped.length ? slice : sliceByColumn(slice, 0, visibleWidth(trimmed), true);
	}

	function rebuildBandLine(content: string, suffix = ""): string {
		let fitted = content;
		let appliedSuffix = suffix;
		if (appliedSuffix) {
			let suffixWidth = visibleWidth(appliedSuffix);
			if (suffixWidth > textWidth) {
				appliedSuffix = truncateToWidth(appliedSuffix, textWidth, "");
				suffixWidth = visibleWidth(appliedSuffix);
			}
			const maxContent = Math.max(0, textWidth - suffixWidth);
			if (visibleWidth(fitted) > maxContent) {
				fitted = truncateToWidth(fitted, maxContent, "…");
			} else if (!fitted && maxContent >= 1) {
				fitted = theme.fg("muted", "…");
			} else if (!fitted) {
				const stripped = stripTerminalSequences(appliedSuffix);
				if (stripped.startsWith(" ")) {
					appliedSuffix = appliedSuffix.replace(" ", "");
				}
			}
		} else if (visibleWidth(fitted) > textWidth) {
			fitted = truncateToWidth(fitted, textWidth, "…");
		}

		const rawBody = `${fitted}${appliedSuffix}`;
		let body = rawBody;
		if (bgAnsi && rawBody.includes("\x1b")) {
			if (body.includes("\x1b[49m")) body = body.replaceAll("\x1b[49m", `\x1b[49m${bgAnsi}`);
			if (body.includes("\x1b[0m")) body = body.replaceAll("\x1b[0m", `\x1b[0m${bgAnsi}${fgAnsi}`);
			if (body.includes("\x1b[m")) body = body.replaceAll("\x1b[m", `\x1b[m${bgAnsi}${fgAnsi}`);
		}
		const usedWidth = visibleWidth(body);
		const rightPad = Math.max(0, bandWidth - padX - usedWidth);
		const band = `${bgAnsi}${fgAnsi}${leftPadStr}${body}${" ".repeat(rightPad)}\x1b[0m`;
		const full = `${marginStr}${band}${marginStr}`;
		return usedWidth <= textWidth ? full : clampWidth(full, width);
	}

	let effectiveContent: string[];
	let collapsed = false;
	if (
		contentLines.length >= 3 &&
		stripTerminalSequences(contentLines[0]).trim() === "❯" &&
		stripTerminalSequences(contentLines[1]).trim() === ""
	) {
		collapsed = true;
		const bodyLines = contentLines.slice(2);
		const chevron = `${theme.fg("accent", "❯")}${fgAnsi} `;
		const firstBody = extractBandContent(bodyLines[0]);
		const avail = Math.max(0, textWidth - 2);
		const trimmedFirst = visibleWidth(firstBody) > avail ? truncateToWidth(firstBody, avail, "…") : firstBody;
		const mergedFirst = rebuildBandLine(`${chevron}${trimmedFirst}`);
		effectiveContent = [mergedFirst, ...bodyLines.slice(1)];
	} else {
		effectiveContent = contentLines;
	}

	const maxContentLines = compact ? 1 : MAX_STICKY_CONTENT_LINES;
	if (effectiveContent.length <= maxContentLines) {
		if (compact) return [clampWidth(effectiveContent[0], width)];
		if (!collapsed) return clean.map((line) => clampWidth(line, width));
		return [
			...(hasTopPad ? [clampWidth(clean[0], width)] : []),
			...effectiveContent.map((line) => clampWidth(line, width)),
			...(hasBottomPad ? [clampWidth(clean[clean.length - 1], width)] : []),
		];
	}

	const hidden = effectiveContent.length - maxContentLines;
	const suffixRaw = hidden === 1 ? " (+1 line)" : ` (+${hidden} lines)`;
	const suffixStyled = theme.fg("muted", suffixRaw);
	const kept = effectiveContent.slice(0, maxContentLines).map((line) => clampWidth(line, width));
	kept[kept.length - 1] = rebuildBandLine(extractBandContent(kept[kept.length - 1]), suffixStyled);

	if (compact) return kept;
	return [
		...(hasTopPad ? [clampWidth(clean[0], width)] : []),
		...kept,
		...(hasBottomPad ? [clampWidth(clean[clean.length - 1], width)] : []),
	];
}

export function resolveStickyPrompt(
	prompts: readonly PromptSpan[],
	scrollTop: number,
	viewportHeight: number,
	width: number,
	theme: Theme,
	formatCache?: FormatCache,
): StickyOverlay | undefined {
	if (viewportHeight < MIN_VIEWPORT_HEIGHT || scrollTop <= 0 || prompts.length === 0) return undefined;

	let low = 0;
	let high = prompts.length - 1;
	let activeIndex = -1;
	while (low <= high) {
		const mid = low + Math.floor((high - low) / 2);
		if (prompts[mid].startRow < scrollTop) {
			activeIndex = mid;
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	if (activeIndex < 0) return undefined;

	const active = prompts[activeIndex];
	const next = prompts[activeIndex + 1];
	const compact = viewportHeight < FULL_STICKY_MIN_VIEWPORT_HEIGHT;
	const themeName = theme.name;
	const colorMode = theme.getColorMode();
	const themeColors = theme.colors;

	let stickyLines: string[];
	const cached = formatCache?.get(active.lines);
	if (
		cached &&
		cached.source === active.lines &&
		cached.width === width &&
		cached.themeName === themeName &&
		cached.colorMode === colorMode &&
		cached.themeColors === themeColors &&
		cached.compact === compact
	) {
		stickyLines = cached.lines;
	} else {
		stickyLines = formatStickyPromptLines(active.lines, width, theme, compact);
		formatCache?.set(active.lines, { source: active.lines, width, themeName, colorMode, themeColors, compact, lines: stickyLines });
	}

	const stickyHeight = stickyLines.length;
	if (stickyHeight === 0 || stickyHeight >= viewportHeight) return undefined;

	// Only pin once the remaining visible portion of the prompt is no taller than the sticky header,
	// so multi-line prompts never duplicate/bleed underneath themselves while scrolling through them.
	if (scrollTop < active.endRow - stickyHeight) return undefined;

	let visibleLines: readonly string[] = stickyLines;
	if (next) {
		const boundary = next.startRow > active.endRow ? next.startRow - 1 : next.startRow;
		const available = boundary - scrollTop;
		if (available <= 0) return undefined;
		if (available < stickyHeight) {
			visibleLines = stickyLines.slice(stickyHeight - available);
		}
	}

	const showArrow = !compact && visibleLines.length === stickyHeight && viewportHeight >= FULL_STICKY_MIN_VIEWPORT_HEIGHT + 2;
	return { lines: visibleLines, targetRow: active.startRow, showArrow };
}

function findScrollViewBox(box: LayoutBox, scrollView: ScrollView): LayoutBox | undefined {
	if (box.scrollView === scrollView) return box;
	for (const child of box.children) {
		const found = findScrollViewBox(child, scrollView);
		if (found) return found;
	}
	return undefined;
}

function cacheRefsMatch(refs: readonly ChildLinesLayout[], documentRoot: Component, width: number): boolean {
	if (!(documentRoot instanceof Container)) return false;
	const rootLayout = getChildLines(documentRoot);
	if (!rootLayout || rootLayout !== refs[0] || rootLayout.width !== width) return false;
	let idx = 1;
	for (const child of rootLayout.children) {
		if (child instanceof Container && !(child instanceof UserMessageComponent) && !getPromptLines(child)) {
			const nested = getChildLines(child);
			if (nested && nested.width === width) {
				if (refs[idx] !== nested) return false;
				idx++;
			}
		}
	}
	return idx === refs.length;
}

export function installStickyPrompt(tui: TUI, getTheme: () => Theme): StickyPromptController {
	let active = true;
	// Pi hands extension factories a Proxy over the live TUI, so identify our hook by owner rather than presence.
	const owner = {};
	const hookedInstances = new Set<AltScreenInternals>();
	const formatCache: FormatCache = new WeakMap();
	let promptCache: { width: number; refs: ChildLinesLayout[]; prompts: PromptSpan[] } | undefined;
	let stickyHitRect:
		| { x: number; y: number; width: number; height: number; arrowX?: number; targetRow: number; scrollView: ScrollView }
		| undefined;

	const getPrompts = (documentRoot: Component, contentWidth: number): PromptSpan[] => {
		if (promptCache && promptCache.width === contentWidth && cacheRefsMatch(promptCache.refs, documentRoot, contentWidth)) {
			return promptCache.prompts;
		}
		const collected = collectUserPrompts(documentRoot, contentWidth);
		if (!collected) {
			promptCache = undefined;
			return [];
		}
		promptCache = { width: contentWidth, refs: collected.cacheRefs, prompts: collected.prompts };
		return collected.prompts;
	};

	const sync = () => {
		if (!active || tui.mode !== "fullscreen") return;
		const alt = tui as unknown as AltScreenInternals;
		if (alt[STICKY_HOOK] === owner) return;

		const proto = Object.getPrototypeOf(tui) as AltScreenInternals | null;
		const originalComposite = proto?.compositeScrollToEndIndicator;
		const originalMouse = proto?.handleScrollToEndIndicatorMouseEvent;
		if (typeof originalComposite !== "function" || typeof originalMouse !== "function") return;

		alt[STICKY_HOOK] = owner;

		alt.compositeScrollToEndIndicator = function (
			this: AltScreenInternals,
			screen: string[],
			layout: LayoutFrame,
			width: number,
		): string[] {
			hookedInstances.add(this);
			stickyHitRect = undefined;
			const base = originalComposite.call(this, screen, layout, width);
			if (!active) return base;

			const scrollView = layout.primaryScrollView ?? this.implicitScrollView;
			if (!scrollView) return base;
			const box = findScrollViewBox(layout.root, scrollView);
			const documentRoot = box?.children[0]?.component;
			if (!box || !documentRoot || box.clip.width <= 0 || box.clip.height <= 0) return base;

			const theme = getTheme();
			const contentWidth = scrollView.getContentWidth(box.rect.width);
			const prompts = getPrompts(documentRoot, contentWidth);
			const sticky = resolveStickyPrompt(prompts, scrollView.scrollTop, box.clip.height, contentWidth, theme, formatCache);
			if (!sticky) return base;

			const scrollbarCol = scrollView.isScrollbarVisible ? box.rect.x + box.rect.width - 1 : undefined;
			const startCol = Math.max(box.rect.x, box.clip.x);
			const endCol = Math.min(
				width,
				box.rect.x + box.rect.width,
				box.clip.x + box.clip.width,
				scrollbarCol ?? Number.POSITIVE_INFINITY,
			);
			const compositeWidth = endCol - startCol;
			const topRow = Math.max(0, box.rect.y, box.clip.y);
			const maxRow = Math.min(base.length, box.rect.y + box.rect.height, box.clip.y + box.clip.height);
			if (compositeWidth <= 0 || topRow >= maxRow) return base;

			const out = base === screen ? [...base] : base;
			let paintedRows = 0;
			for (let i = 0; i < sticky.lines.length; i++) {
				const row = topRow + i;
				if (row >= maxRow) break;
				paintedRows++;
				if (isImageLine(out[row] ?? "")) continue;
				const line = sticky.lines[i];
				if (startCol === 0 && compositeWidth >= width) {
					out[row] = line;
				} else {
					out[row] = compositeTuiLine(out[row] ?? "", line, startCol, compositeWidth, width);
				}
			}

			let arrowX: number | undefined;
			if (sticky.showArrow && grokExtra(theme)) {
				const arrowRow = topRow + sticky.lines.length;
				if (arrowRow < maxRow - 1 && !isImageLine(out[arrowRow] ?? "")) {
					const arrowCol = Math.min(compositeWidth - 1, Math.max(0, Math.floor(width / 2) - startCol));
					arrowX = startCol + arrowCol;
					const arrowLine = " ".repeat(arrowCol) + theme.fg("muted", "▲") + " ".repeat(Math.max(0, compositeWidth - arrowCol - 1));
					if (startCol === 0 && compositeWidth >= width) {
						out[arrowRow] = arrowLine;
					} else {
						out[arrowRow] = compositeTuiLine(out[arrowRow] ?? "", arrowLine, startCol, compositeWidth, width);
					}
				}
			}

			if (paintedRows > 0) {
				stickyHitRect = {
					x: startCol,
					y: topRow,
					width: compositeWidth,
					height: paintedRows,
					arrowX,
					targetRow: sticky.targetRow,
					scrollView,
				};
			}
			return out;
		};

		alt.handleScrollToEndIndicatorMouseEvent = function (
			this: AltScreenInternals,
			raw: AltScreenMouseRaw,
		): boolean {
			hookedInstances.add(this);
			if (originalMouse.call(this, raw)) return true;
			if (!active || !stickyHitRect || this.hasOverlay?.()) return false;
			if (raw.release || (raw.button & 32) !== 0 || (raw.button & 3) !== 0) return false;
			const { x, y, width, height, arrowX } = stickyHitRect;
			const onPrompt = raw.x >= x && raw.x < x + width && raw.y >= y && raw.y < y + height;
			const onArrow = raw.x === arrowX && raw.y === y + height;
			if (!onPrompt && !onArrow) return false;
			stickyHitRect.scrollView.scrollTo(stickyHitRect.targetRow);
			this.requestViewRender?.();
			return true;
		};
	};

	const dispose = () => {
		if (!active) return;
		active = false;
		stickyHitRect = undefined;
		promptCache = undefined;
		const targets = new Set<AltScreenInternals>(hookedInstances);
		if (tui.mode === "fullscreen") targets.add(tui as unknown as AltScreenInternals);
		for (const instance of targets) {
			if (instance[STICKY_HOOK] !== owner) continue;
			delete instance.compositeScrollToEndIndicator;
			delete instance.handleScrollToEndIndicatorMouseEvent;
			delete instance[STICKY_HOOK];
			if (instance[STICKY_HOOK] !== owner) continue;
			// Pi's TUI Proxy has no deleteProperty trap; restore the prototype methods through its set trap.
			const proto = Object.getPrototypeOf(instance) as AltScreenInternals | null;
			instance.compositeScrollToEndIndicator = proto?.compositeScrollToEndIndicator;
			instance.handleScrollToEndIndicatorMouseEvent = proto?.handleScrollToEndIndicatorMouseEvent;
			instance[STICKY_HOOK] = undefined;
		}
		hookedInstances.clear();
		if (tui.mode === "fullscreen") tui.requestRender();
	};

	sync();
	return { sync, dispose };
}
