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
	readonly welcomeBorder: string;
	readonly statusDivider: string;
	readonly grayBright: string;
	readonly grayBrightUnfocused: string;
	readonly unfocusedChevron: string;
	readonly accentTool: string;
	readonly path: string;
	readonly command: string;
	readonly mdText: string;
	readonly mdH1: string;
	readonly mdH2: string;
	readonly mdH3: string;
	readonly thinkingCode: string;
	readonly dimSuccess: string;
	readonly dimError: string;
}

const NIGHT_EXTRA: GrokExtraPalette = {
	bgBase: "#141414",
	bgDark: "#1C1C1C",
	bgLight: "#242424",
	bgHighlight: "#363636",
	welcomeBorder: "#333333",
	statusDivider: "#414141",
	grayBright: "#808080",
	grayBrightUnfocused: "#5C5C5C",
	unfocusedChevron: "#414141",
	accentTool: "#787878",
	path: "#FF9E64",
	command: "#7AA2F7",
	mdText: "#C8C8C8",
	mdH1: "#1ABC9C",
	mdH2: "#7AA2F7",
	mdH3: "#9D7CD8",
	thinkingCode: "#2F6E7E",
	dimSuccess: "#59713F",
	dimError: "#864551",
};

const DAY_EXTRA: GrokExtraPalette = {
	bgBase: "#EEEEEE",
	bgDark: "#E4E4E4",
	bgLight: "#DEDEDE",
	bgHighlight: "#C6C6C6",
	welcomeBorder: "#CDCDCD",
	statusDivider: "#BEBEBE",
	grayBright: "#888888",
	grayBrightUnfocused: "#AAAAAA",
	unfocusedChevron: "#BEBEBE",
	accentTool: "#626262",
	path: "#C3691E",
	command: "#2F64D2",
	mdText: "#444444",
	mdH1: "#0A8E70",
	mdH2: "#2F64D2",
	mdH3: "#6C3EB2",
	thinkingCode: "#52A6B9",
	dimSuccess: "#93BE89",
	dimError: "#DE8F9B",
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

export function fgAnsiFor(theme: Theme, hex: string | undefined, fallback: ThemeColor): string {
	if (hex) return cachedFgAnsi(hex, theme.getColorMode());
	return theme.getFgAnsi(fallback).replace(/\x1b\[2m$/, "");
}

export function bgAnsiFor(theme: Theme, hex: string | undefined): string {
	if (!hex) return "";
	return cachedBgAnsi(hex, theme.getColorMode());
}

export function canvasBgAnsi(theme: Theme): string {
	const extra = grokExtra(theme);
	return extra ? bgAnsiFor(theme, extra.bgBase) : "";
}

function sgrResetsBackground(params: string): boolean {
	if (!params) return true;
	const parts = params.split(";");
	let resets = false;
	for (let i = 0; i < parts.length; i++) {
		const raw = parts[i];
		const code = raw === "" ? 0 : Number(raw);
		if (!Number.isFinite(code)) continue;
		if (code === 0 || code === 49) {
			resets = true;
		} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
			resets = false;
		} else if (code === 38 || code === 48) {
			const kind = Number(parts[i + 1]);
			if (kind === 2) {
				if (code === 48) resets = false;
				i += 4;
			} else if (kind === 5) {
				if (code === 48) resets = false;
				i += 2;
			}
		}
	}
	return resets;
}

function findStringTerminator(data: string, start: number): number {
	for (let i = start; i < data.length; i++) {
		if (data[i] === "\x07") return i + 1;
		if (data[i] === "\x1b" && data[i + 1] === "\\") return i + 2;
	}
	return data.length;
}

/**
 * Paint fullscreen canvas background across a synchronized TUI frame without
 * touching OSC/APC/DCS payloads or explicit non-default background colors.
 */
export function paintFrameBackground(frame: string, bgAnsi: string): string {
	if (!bgAnsi || !frame.startsWith("\x1b[?2026h")) return frame;
	const out: string[] = [];
	let plainStart = 0;
	let i = 0;
	while (i < frame.length) {
		if (frame[i] !== "\x1b") {
			i++;
			continue;
		}
		if (i > plainStart) out.push(frame.slice(plainStart, i));
		const next = frame[i + 1];
		if (next === "[" ) {
			let j = i + 2;
			while (j < frame.length) {
				const code = frame.charCodeAt(j);
				if (code >= 0x40 && code <= 0x7e) break;
				j++;
			}
			if (j >= frame.length) {
				out.push(frame.slice(i));
				plainStart = frame.length;
				break;
			}
			const final = frame[j];
			const params = frame.slice(i + 2, j);
			const seq = frame.slice(i, j + 1);
			if (seq === "\x1b[?2026h") {
				out.push(seq, bgAnsi);
			} else if (seq === "\x1b[?2026l") {
				out.push("\x1b[0m", seq);
			} else if (final === "J" && (params === "2" || params === "3" || params === "" || params === "0")) {
				out.push(bgAnsi, seq);
			} else if (final === "K" && (params === "2" || params === "" || params === "0")) {
				out.push(bgAnsi, seq);
			} else if (final === "m") {
				out.push(seq);
				if (sgrResetsBackground(params)) out.push(bgAnsi);
			} else {
				out.push(seq);
			}
			i = j + 1;
			plainStart = i;
		} else if (next === "]" || next === "_" || next === "P") {
			const end = findStringTerminator(frame, i + 2);
			out.push(frame.slice(i, end));
			i = end;
			plainStart = i;
		} else {
			const end = Math.min(frame.length, i + 2);
			out.push(frame.slice(i, end));
			i = end;
			plainStart = i;
		}
	}
	if (plainStart < frame.length) out.push(frame.slice(plainStart));
	return out.join("");
}

export interface CanvasBackgroundController {
	sync(): void;
	dispose(): void;
}

export function installCanvasBackground(tui: TUI, getBgAnsi: () => string): CanvasBackgroundController {
	if (tui.mode !== "fullscreen") {
		return { sync() {}, dispose() {} };
	}
	const terminal = tui.terminal;
	const originalWrite = terminal.write.bind(terminal);
	let lastBgAnsi = "";
	let active = true;

	terminal.write = (data: string) => {
		const bgAnsi = getBgAnsi();
		lastBgAnsi = bgAnsi;
		originalWrite(bgAnsi ? paintFrameBackground(data, bgAnsi) : data);
	};

	const controller: CanvasBackgroundController = {
		sync() {
			if (!active) return;
			const next = getBgAnsi();
			if (next === lastBgAnsi) return;
			lastBgAnsi = next;
			tui.requestRender(true);
		},
		dispose() {
			if (!active) return;
			active = false;
			terminal.write = originalWrite;
		},
	};
	controller.sync();
	return controller;
}
