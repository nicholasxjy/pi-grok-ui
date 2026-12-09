import type { Theme } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, mixColors, parseColor } from "@earendil-works/pi-tui";
import { grokExtra } from "./palette.ts";

export const THINKING_RAIL = "#585858";
const palettes = new WeakMap<object, Map<string, readonly string[]>>();

// One cycle takes about 0.74s, with a full wave spanning 16 terminal rows.
export function activityPhase(): number {
	return Math.floor(performance.now() / 23) % 32;
}

export function toolActivityColor(theme: Theme) {
	return grokExtra(theme) ? "syntaxKeyword" : "accent";
}

export function activityPalette(theme: Theme, kind: "thinking" | "tool"): readonly string[] {
	const colors = theme.colors;
	const mode = theme.getColorMode();
	const key = `${theme.name ?? ""}:${mode}:${kind}`;
	let byMode = palettes.get(colors);
	const cached = byMode?.get(key);
	if (cached) return cached;
	const extra = grokExtra(theme);
	const base = extra ? parseColor(extra.bgBase) : colors.customMessageBg;
	const peak = kind === "thinking" ? (extra ? parseColor(THINKING_RAIL) : colors.dim)
		: colors[toolActivityColor(theme)];
	const palette = Array.from({ length: 32 }, (_, step) => {
		const amount = (1 + Math.cos(step * Math.PI / 16)) / 2;
		return foregroundAnsi(mixColors(base, peak, amount, "srgb"), mode);
	});
	if (!byMode) {
		byMode = new Map();
		palettes.set(colors, byMode);
	}
	byMode.set(key, palette);
	return palette;
}

// The source rows already contain the laid-out command, panel or plugin body.
// On animation ticks replace only their bare left rail and the header diamond.
export class ToolRailAnimation {
	private source?: string[];
	private phase?: number;
	private rows: string[] = [];

	render(source: string[], theme: Theme, width: number, phase: number, hasRail: boolean, headerRow?: number): string[] {
		if (!source.length) return source;
		if (source === this.source && phase === this.phase) return this.rows;
		const palette = activityPalette(theme, "tool");
		const col = Math.min(hasRail ? 2 : 5, Math.max(0, width - 4));
		this.rows = source.map((line, index) => {
			const rail = hasRail && line[col] === "┃";
			const diamondCol = rail ? col + 3 : col;
			const diamond = index === headerRow && line[diamondCol] === "◆";
			if (!rail && !diamond) return line;
			const end = diamond ? diamondCol + 1 : col + 1;
			const ink = palette[(phase + 2 * (index - (headerRow ?? 0))) % 32];
			return line.slice(0, col) + ink + line.slice(col, end) + "\x1b[39m" + line.slice(end);
		});
		this.source = source;
		this.phase = phase;
		return this.rows;
	}
}
