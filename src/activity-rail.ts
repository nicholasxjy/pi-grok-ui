import type { Theme } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, mixColors } from "@earendil-works/pi-tui";

interface ActivityPaletteEntry {
	fg: readonly string[];
	rail: readonly string[];
	boldRail: readonly string[];
}

const palettes = new WeakMap<object, Map<string, ActivityPaletteEntry>>();

// One cycle takes about 0.74s, with a full wave spanning 16 terminal rows.
export function activityPhase(): number {
	return Math.floor(performance.now() / 23) % 32;
}

export function toolActivityColor(_theme: Theme) {
	return "accent" as const;
}

function getPaletteEntry(theme: Theme, kind: "thinking" | "tool"): ActivityPaletteEntry {
	const colors = theme.colors;
	const mode = theme.getColorMode();
	const key = `${theme.name ?? ""}:${mode}:${kind}`;
	let byMode = palettes.get(colors);
	const cached = byMode?.get(key);
	if (cached) return cached;
	const base = colors.borderMuted;
	const peak = kind === "thinking" ? colors.thinkingText : colors[toolActivityColor(theme)];
	const fg = new Array<string>(32);
	const rail = new Array<string>(32);
	const boldRail = new Array<string>(32);
	for (let step = 0; step < 32; step++) {
		const amount = (1 + Math.cos(step * Math.PI / 16)) / 2;
		const ansi = foregroundAnsi(mixColors(base, peak, amount, "srgb"), mode);
		fg[step] = ansi;
		rail[step] = `${ansi}│\x1b[39m`;
		boldRail[step] = `${ansi}┃\x1b[39m`;
	}
	const entry = { fg, rail, boldRail };
	if (!byMode) {
		byMode = new Map();
		palettes.set(colors, byMode);
	}
	byMode.set(key, entry);
	return entry;
}

export function activityPalette(theme: Theme, kind: "thinking" | "tool"): readonly string[] {
	return getPaletteEntry(theme, kind).fg;
}

export function activityRailTokens(theme: Theme, kind: "thinking" | "tool"): readonly string[] {
	return getPaletteEntry(theme, kind).rail;
}

// The source rows already contain the laid-out command, panel or plugin body.
// On animation ticks replace only their bare left rail and the header indicator glyph.
export class ToolRailAnimation {
	private source?: string[];
	private phase?: number;
	private col = -1;
	private prefix = "";
	private prefixedColors?: object;
	private prefixedMode?: string;
	private prefixedRail: string[] = [];
	private prefixedBoldRail: string[] = [];
	private rows: string[] = [];

	render(source: string[], theme: Theme, phase: number, col: number, headerRow?: number): string[] {
		const len = source.length;
		if (!len) return source;
		const colors = theme.colors;
		const mode = theme.getColorMode();
		if (source === this.source && phase === this.phase && col === this.col && colors === this.prefixedColors && mode === this.prefixedMode) return this.rows;
		const entry = getPaletteEntry(theme, "tool");
		const { fg, rail: railTokens, boldRail } = entry;
		if (col !== this.col || colors !== this.prefixedColors || mode !== this.prefixedMode) {
			this.prefix = col > 0 ? " ".repeat(col) : "";
			this.prefixedColors = colors;
			this.prefixedMode = mode;
			this.prefixedRail = new Array<string>(32);
			this.prefixedBoldRail = new Array<string>(32);
			for (let s = 0; s < 32; s++) {
				this.prefixedRail[s] = this.prefix + railTokens[s];
				this.prefixedBoldRail[s] = this.prefix + boldRail[s];
			}
		}
		const hasHeader = headerRow !== undefined;
		const pendingBg = hasHeader ? theme.getBgAnsi("toolPendingBg") : "";
		const prefix = this.prefix;
		const pRail = this.prefixedRail;
		const pBold = this.prefixedBoldRail;
		const next = new Array<string>(len);
		const baseOffset = phase - 2 * (headerRow ?? 0) + 32;
		for (let index = 0; index < len; index++) {
			const line = source[index];
			const ch = line.charCodeAt(col);
			if (ch !== 0x2502 /* │ */ && ch !== 0x2503 /* ┃ */) {
				next[index] = line;
				continue;
			}
			const step = (baseOffset + 2 * index) & 31;
			if (!hasHeader || index !== headerRow) {
				next[index] = (ch === 0x2503 ? pBold[step] : pRail[step]) + line.slice(col + 1);
				continue;
			}
			let end = col + 1;
			let glyph = col + 2;
			if (line.charCodeAt(glyph) === 32) glyph += 1;
			if (pendingBg && line.startsWith(pendingBg, glyph)) glyph += pendingBg.length;
			const gch = line.charCodeAt(glyph);
			if (gch === 0x25b8 /* ▸ */ || gch === 0x25c6 /* ◆ */ || gch === 0x25c7 /* ◇ */) end = glyph + 1;
			next[index] = prefix + fg[step] + line.slice(col, end) + "\x1b[39m" + line.slice(end);
		}
		this.source = source;
		this.phase = phase;
		this.col = col;
		this.rows = next;
		return next;
	}
}
