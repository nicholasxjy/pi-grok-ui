import type { Theme } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, mixColors } from "@earendil-works/pi-tui";

const palettes = new WeakMap<object, Map<string, readonly string[]>>();

// One cycle takes about 0.74s, with a full wave spanning 16 terminal rows.
export function activityPhase(): number {
	return Math.floor(performance.now() / 23) % 32;
}

export function toolActivityColor(_theme: Theme) {
	return "accent" as const;
}

export function activityPalette(theme: Theme, kind: "thinking" | "tool"): readonly string[] {
	const colors = theme.colors;
	const mode = theme.getColorMode();
	const key = `${theme.name ?? ""}:${mode}:${kind}`;
	let byMode = palettes.get(colors);
	const cached = byMode?.get(key);
	if (cached) return cached;
	const base = colors.borderMuted;
	const peak = kind === "thinking" ? colors.thinkingText : colors[toolActivityColor(theme)];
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
// On animation ticks replace only their bare left rail and the header indicator glyph.
export class ToolRailAnimation {
	private source?: string[];
	private phase?: number;
	private rows: string[] = [];

	render(source: string[], theme: Theme, phase: number, col: number, headerRow?: number): string[] {
		if (!source.length) return source;
		if (source === this.source && phase === this.phase) return this.rows;
		const palette = activityPalette(theme, "tool");
		const pendingBg = theme.getBgAnsi("toolPendingBg");
		this.rows = source.map((line, index) => {
			const rail = line[col];
			if (rail !== "┃" && rail !== "│") return line;
			const step = (phase + 2 * (index - (headerRow ?? 0)) + 32) % 32;
			let end = col + 1;
			if (index === headerRow) {
				let glyph = col + 2;
				if (line[glyph] === " ") glyph += 1;
				if (line.startsWith(pendingBg, glyph)) glyph += pendingBg.length;
				const ch = line[glyph];
				if (ch === "▸" || ch === "◆" || ch === "◇") end = glyph + 1;
			}
			return line.slice(0, col) + palette[step] + line.slice(col, end) + "\x1b[39m" + line.slice(end);
		});
		this.source = source;
		this.phase = phase;
		return this.rows;
	}
}
