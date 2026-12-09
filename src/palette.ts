import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	backgroundAnsi,
	type Color,
	foregroundAnsi,
	parseColor,
	styleTextWithAnsi,
	type TerminalColorMode,
	type TextAttributes,
	type TUI,
} from "@earendil-works/pi-tui";

export interface GrokExtraPalette {
	readonly bgBase: string;
	readonly bgDark: string;
	readonly bgLight: string;
	readonly bgHighlight: string;
	readonly welcomeSelectedBg: string;
	readonly welcomeBorder: string;
	readonly grayBright: string;
	readonly grayBrightUnfocused: string;
	readonly unfocusedChevron: string;
	readonly unfocusedPlaceholder: string;
	readonly accentTool: string;
	readonly path: string;
	readonly command: string;
	readonly mdText: string;
	readonly mdH1: string;
	readonly mdH2: string;
	readonly mdH3: string;
	readonly thinkingCode: string;
}

const NIGHT_EXTRA: GrokExtraPalette = {
	bgBase: "#141414",
	bgDark: "#1C1C1C",
	bgLight: "#242424",
	bgHighlight: "#363636",
	welcomeSelectedBg: "#363636",
	welcomeBorder: "#333333",
	grayBright: "#808080",
	grayBrightUnfocused: "#5C5C5C",
	unfocusedChevron: "#414141",
	unfocusedPlaceholder: "#4E4E4E",
	accentTool: "#787878",
	path: "#FF9E64",
	command: "#7AA2F7",
	mdText: "#C8C8C8",
	mdH1: "#1ABC9C",
	mdH2: "#7AA2F7",
	mdH3: "#9D7CD8",
	thinkingCode: "#2F6E7E",
};

const DAY_EXTRA: GrokExtraPalette = {
	bgBase: "#EEEEEE",
	bgDark: "#E4E4E4",
	bgLight: "#DEDEDE",
	bgHighlight: "#C6C6C6",
	welcomeSelectedBg: "#DCDCDC",
	welcomeBorder: "#CDCDCD",
	grayBright: "#888888",
	grayBrightUnfocused: "#AAAAAA",
	unfocusedChevron: "#BEBEBE",
	unfocusedPlaceholder: "#9F9F9F",
	accentTool: "#626262",
	path: "#C3691E",
	command: "#2F64D2",
	mdText: "#444444",
	mdH1: "#0A8E70",
	mdH2: "#2F64D2",
	mdH3: "#6C3EB2",
	thinkingCode: "#52A6B9",
};

const parsedColors = new Map<string, Color>();
const fgAnsiCache = new Map<string, string>();
const bgAnsiCache = new Map<string, string>();

function cachedColor(hex: string): Color {
	let color = parsedColors.get(hex);
	if (!color) {
		color = parseColor(hex);
		parsedColors.set(hex, color);
	}
	return color;
}

function cachedFgAnsi(hex: string, mode: TerminalColorMode): string {
	const key = `${mode}:${hex}`;
	let ansi = fgAnsiCache.get(key);
	if (!ansi) {
		ansi = foregroundAnsi(cachedColor(hex), mode);
		fgAnsiCache.set(key, ansi);
	}
	return ansi;
}

function cachedBgAnsi(hex: string, mode: TerminalColorMode): string {
	const key = `${mode}:${hex}`;
	let ansi = bgAnsiCache.get(key);
	if (!ansi) {
		ansi = backgroundAnsi(cachedColor(hex), mode);
		bgAnsiCache.set(key, ansi);
	}
	return ansi;
}

export function grokExtra(theme: Pick<Theme, "name">): GrokExtraPalette | undefined {
	if (theme.name === "grok-ui-night") return NIGHT_EXTRA;
	if (theme.name === "grok-ui-day") return DAY_EXTRA;
	return undefined;
}

export function fgSlot(
	theme: Theme,
	hex: string | undefined,
	fallback: ThemeColor,
	text: string,
	options: TextAttributes = {},
): string {
	if (hex) {
		return styleTextWithAnsi(text, cachedFgAnsi(hex, theme.getColorMode()), undefined, options);
	}
	return theme.style(text, { fg: fallback, ...options });
}

export function bgSlot(
	theme: Theme,
	hex: string | undefined,
	fallback: Parameters<Theme["bg"]>[0],
	text: string,
): string {
	if (hex) {
		const bg = cachedBgAnsi(hex, theme.getColorMode());
		return `${bg}${text.replaceAll("\x1b[49m", bg)}\x1b[49m`;
	}
	return theme.bg(fallback, text);
}

export function fgAnsiFor(theme: Theme, hex: string | undefined, fallback: ThemeColor): string {
	if (hex) return cachedFgAnsi(hex, theme.getColorMode());
	const raw = theme.getFgAnsi(fallback);
	return raw.endsWith("\x1b[2m") ? raw.slice(0, -4) : raw;
}

export function bgAnsiFor(theme: Theme, hex: string | undefined): string {
	if (!hex) return "";
	return cachedBgAnsi(hex, theme.getColorMode());
}

export function canvasBgAnsi(theme: Theme): string {
	const extra = grokExtra(theme);
	return extra ? bgAnsiFor(theme, extra.bgBase) : "";
}

function sgrResetsBackgroundSpan(frame: string, start: number, end: number): boolean {
	if (start === end) return true;
	let resets = false;
	let i = start;
	while (i <= end) {
		let num = 0;
		let hasDigit = false;
		let colon = false;
		while (i < end) {
			const c = frame.charCodeAt(i);
			if (c === 59 /* ; */) break;
			if (c === 58 /* : */) {
				colon = true;
				break;
			}
			if (c >= 48 && c <= 57) {
				num = num * 10 + (c - 48);
				hasDigit = true;
			} else {
				num = -1;
			}
			i++;
		}
		const code = !hasDigit && !colon ? 0 : num;
		if (colon) {
			// Colon subparameters (e.g. 48:2::r:g:b or 48:5:n) keep sub-values inside one SGR item.
			if (code === 48) resets = false;
			while (i < end && frame.charCodeAt(i) !== 59) i++;
		} else if (code === 0 || code === 49) {
			resets = true;
		} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
			resets = false;
		} else if (code === 38 || code === 48) {
			if (i < end && frame.charCodeAt(i) === 59) {
				let j = i + 1;
				let kind = 0;
				let hasKind = false;
				while (j < end) {
					const c = frame.charCodeAt(j);
					if (c === 59) break;
					if (c >= 48 && c <= 57) {
						kind = kind * 10 + (c - 48);
						hasKind = true;
					} else {
						kind = -1;
					}
					j++;
				}
				if (hasKind && (kind === 2 || kind === 5)) {
					if (code === 48) resets = false;
					let skip = kind === 2 ? 3 : 1;
					i = j;
					while (skip > 0 && i < end) {
						if (frame.charCodeAt(i) === 59) {
							i++;
							while (i < end && frame.charCodeAt(i) !== 59) i++;
							skip--;
						} else {
							break;
						}
					}
				}
			}
		}
		if (i >= end) break;
		i++;
	}
	return resets;
}

/**
 * Paint fullscreen canvas background across a synchronized TUI frame without
 * touching OSC/APC/DCS payloads or explicit non-default background colors.
 */
export function paintFrameBackground(frame: string, bgAnsi: string): string {
	if (!bgAnsi || !frame.startsWith("\x1b[?2026h") || frame.startsWith("\x1b[?2026h\x1b[?1049l")) {
		return frame;
	}
	const len = frame.length;
	let out = "";
	let flushStart = 0;
	let i = 0;
	// Lazy frame-wide BEL cursor avoids O(chunks * frameLength) scanning on ST-terminated Kitty images.
	let nextBel = -2;
	while (i < len) {
		const esc = frame.indexOf("\x1b", i);
		if (esc < 0) break;
		const next = frame.charCodeAt(esc + 1);
		if (next === 91 /* [ */) {
			let j = esc + 2;
			while (j < len) {
				const code = frame.charCodeAt(j);
				if (code >= 0x40 && code <= 0x7e) break;
				j++;
			}
			if (j >= len) break;
			const final = frame.charCodeAt(j);
			const paramLen = j - (esc + 2);
			if (final === 109 /* m */) {
				if (sgrResetsBackgroundSpan(frame, esc + 2, j)) {
					out += frame.slice(flushStart, j + 1) + bgAnsi;
					flushStart = j + 1;
				}
			} else if (final === 75 /* K */) {
				const p0 = frame.charCodeAt(esc + 2);
				if (paramLen === 0 || (paramLen === 1 && (p0 === 50 || p0 === 48))) {
					out += frame.slice(flushStart, esc) + bgAnsi;
					flushStart = esc;
				}
			} else if (final === 74 /* J */) {
				const p0 = frame.charCodeAt(esc + 2);
				if (paramLen === 0 || (paramLen === 1 && (p0 === 50 || p0 === 51 || p0 === 48))) {
					out += frame.slice(flushStart, esc) + bgAnsi;
					flushStart = esc;
				}
			} else if (final === 104 /* h */ && paramLen === 5 && frame.startsWith("?2026", esc + 2)) {
				out += frame.slice(flushStart, j + 1) + bgAnsi;
				flushStart = j + 1;
			} else if (final === 108 /* l */ && paramLen === 5 && frame.startsWith("?2026", esc + 2)) {
				out += frame.slice(flushStart, esc) + "\x1b[0m";
				flushStart = esc;
			}
			i = j + 1;
		} else if (next === 93 /* ] */ || next === 95 /* _ */ || next === 80 /* P */) {
			let cur = esc + 2;
			while (cur < len) {
				if (nextBel === -2 || (nextBel !== -1 && nextBel < cur)) {
					nextBel = frame.indexOf("\x07", cur);
				}
				const nextEsc = frame.indexOf("\x1b", cur);
				if (nextBel !== -1 && (nextEsc === -1 || nextBel < nextEsc)) {
					cur = nextBel + 1;
					break;
				}
				if (nextEsc === -1) {
					cur = len;
					break;
				}
				if (frame.charCodeAt(nextEsc + 1) === 92 /* \\ */) {
					cur = nextEsc + 2;
					break;
				}
				cur = nextEsc + 1;
			}
			i = cur;
		} else {
			i = esc + 2;
		}
	}
	if (flushStart === 0) return frame;
	return flushStart < len ? out + frame.slice(flushStart) : out;
}

export interface CanvasBackgroundController {
	sync(): void;
	dispose(): void;
}

export function installCanvasBackground(tui: TUI, getBgAnsi: () => string): CanvasBackgroundController {
	const wrapped = new Map<TUI["terminal"], { original: TUI["terminal"]["write"]; wrapper: TUI["terminal"]["write"] }>();
	let lastBgAnsi = "";
	let active = true;

	function ensureWrapped(): void {
		if (!active || tui.mode !== "fullscreen") return;
		const terminal = tui.terminal;
		if (wrapped.has(terminal)) return;
		const original = terminal.write;
		const wrapper = (data: string) => {
			const bgAnsi = active && tui.mode === "fullscreen" ? getBgAnsi() : "";
			lastBgAnsi = bgAnsi;
			original.call(terminal, bgAnsi ? paintFrameBackground(data, bgAnsi) : data);
		};
		wrapped.set(terminal, { original, wrapper });
		terminal.write = wrapper;
	}

	const controller: CanvasBackgroundController = {
		sync() {
			if (!active) return;
			if (tui.mode === "fullscreen") ensureWrapped();
			const next = tui.mode === "fullscreen" ? getBgAnsi() : "";
			if (next === lastBgAnsi) return;
			lastBgAnsi = next;
			if (tui.mode === "fullscreen") tui.requestRender(true);
		},
		dispose() {
			if (!active) return;
			active = false;
			for (const [terminal, { original, wrapper }] of wrapped) {
				if (terminal.write === wrapper) terminal.write = original;
			}
			wrapped.clear();
		},
	};
	controller.sync();
	return controller;
}
