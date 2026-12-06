import { homedir } from "node:os";
import { sep } from "node:path";
import { Theme, VERSION } from "@earendil-works/pi-coding-agent";
import type { ContextUsage, KeybindingsManager, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TerminalColorMode, TUI } from "@earendil-works/pi-tui";
import day from "../themes/grok-ui-day.json" with { type: "json" };
import night from "../themes/grok-ui-night.json" with { type: "json" };
import { fgSlot, grokExtra } from "./palette.ts";
import { singleLine } from "./tools.ts";
import { aligned, statusInset } from "./header.ts";

export const themeNames = [night.name, day.name];

export function resolveThemeAlias(input: string): "night" | "day" | undefined {
	switch (input.trim().toLowerCase()) {
		case "night":
		case "groknight":
		case "grok-night":
		case "dark":
		case "grok-ui-night":
			return "night";
		case "day":
		case "grokday":
		case "grok-day":
		case "light":
		case "grok-ui-day":
			return "day";
		default:
			return undefined;
	}
}

export function grokTheme(
	active: Pick<Theme, "appearance" | "getColorMode">, appearance = active.appearance,
): Theme {
	const palette = appearance === "light" ? day : night;
	const {
		selectedBg, userMessageBg, customMessageBg, toolPendingBg, toolSuccessBg, toolErrorBg,
		searchMatchBg, ...foreground
	} = palette.colors;
	return new Theme(foreground, {
		selectedBg, userMessageBg, customMessageBg, toolPendingBg, toolSuccessBg, toolErrorBg,
		searchMatchBg,
	}, active.getColorMode(), { name: palette.name, appearance });
}

export function workspacePath(cwd: string): string {
	const home = homedir();
	const path = cwd === home || cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd;
	const segments = path.split(sep);
	return singleLine(segments.map((part, i) => {
		if (i >= segments.length - 2 || !part || part === "~" || part.endsWith(":")) return part;
		return [...part][0];
	}).join(sep));
}

function formatTokens(tokens: number): string {
	return tokens < 1000 ? String(tokens) : `${Number((tokens / 1000).toFixed(1))}k`;
}

export function formatUsage(usage: ContextUsage | undefined): string {
	if (!usage) return "";
	const used = usage.tokens === null ? "—" : formatTokens(usage.tokens);
	return `${used} / ${formatTokens(usage.contextWindow)}`;
}

interface FooterState {
	keys(): KeybindingsManager | undefined;
	welcome(): boolean;
	working(): boolean;
	completing(): boolean;
	usage(): string;
	showUsage(): boolean;
	model(): string;
	syncPalette(): void;
}

export function footer(tui: TUI, theme: Theme, data: ReadonlyFooterDataProvider, state: FooterState): Component {
	let cached: {
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		width: number;
		mode: TUI["mode"];
		welcome: boolean;
		working: boolean;
		compact: boolean;
		submit: string | undefined;
		newline: string | undefined;
		expand: string | undefined;
		interrupt: string | undefined;
		statuses: string;
		context: string;
		dockedUsage: string;
		model: string;
	} | undefined;
	let lines: string[] = [];
	return {
		invalidate() { cached = undefined; },
		render(width) {
			state.syncPalette();
			if (width < 1) return [];
			const keys = state.keys();
			const submit = keys?.getKeys("tui.input.submit")[0];
			const newline = keys?.getKeys("tui.input.newLine")[0];
			const expand = keys?.getKeys("app.tools.expand")[0];
			const interrupt = keys?.getKeys("app.interrupt")[0];
			const statusMap = data.getExtensionStatuses();
			const statuses = statusMap.size === 0 ? "" : Array.from(statusMap.values(), singleLine).filter(Boolean).join("  ·  ");
			const mode = tui.mode;
			const welcome = state.welcome();
			const working = state.working();
			const compact = tui.terminal.rows < 14;
			const context = state.usage();
			const model = state.model();
			if (mode === "regular" && state.completing()) return statuses ? [theme.fg("muted", truncateToWidth(statuses, width))] : [];
			const dockedUsage = state.showUsage() ? context : "";
			const themeName = theme.name;
			const colorMode = theme.getColorMode();
			const themeColors = theme.colors;
			if (
				cached &&
				cached.themeName === themeName &&
				cached.colorMode === colorMode &&
				cached.themeColors === themeColors &&
				cached.width === width &&
				cached.mode === mode &&
				cached.welcome === welcome &&
				cached.working === working &&
				cached.compact === compact &&
				cached.submit === submit &&
				cached.newline === newline &&
				cached.expand === expand &&
				cached.interrupt === interrupt &&
				cached.statuses === statuses &&
				cached.context === context &&
				cached.dockedUsage === dockedUsage &&
				cached.model === model
			) {
				return lines;
			}
			cached = {
				themeName, colorMode, themeColors, width, mode, welcome, working, compact,
				submit, newline, expand, interrupt, statuses, context, dockedUsage, model,
			};
			if (mode === "regular") {
				const details = [model, context, expand && `${expand} tools`, statuses].filter(Boolean).join(" · ");
				lines = [theme.fg("muted", truncateToWidth(details, width))];
				return lines;
			}
			const inset = statusInset(width);
			const room = width - 2 * inset;
			const extra = grokExtra(theme);
			let right = "";
			if (welcome) {
				const version = theme.style("Pi  ", { fg: "text", bold: true }) + theme.fg("muted", VERSION);
				right = statuses
					? theme.fg("muted", statuses) + theme.style("  │  ", { fg: "muted", dim: true }) + version
					: version;
			} else {
				const divider = fgSlot(theme, extra?.statusDivider, "dim", "  │  ");
				const parts = [statuses && theme.fg("muted", statuses), dockedUsage && theme.fg("muted", dockedUsage)].filter(Boolean);
				right = parts.join(divider);
			}
			const hints = working ? [[interrupt, "cancel"], [expand, "tools"]] : [[submit, "send"], [newline, "newline"], [expand, "tools"], ["/hotkeys", "shortcuts"]];
			let left = "";
			if (!welcome) {
				const sepBar = theme.style("  │  ", { fg: "muted", dim: true });
				for (const [key, action] of hints) {
					if (!key) continue;
					const text = key.replace(/(^|\+)([a-z])/g, (_, prefix: string, letter: string) => prefix + letter.toUpperCase());
					const next = left + (left ? sepBar : "") + theme.style(text, { fg: "accent", bold: true }) + theme.fg("muted", `:${action}`);
					if (visibleWidth(next) + visibleWidth(right) + (right ? 1 : 0) > room) break;
					left = next;
				}
			}
			const row = " ".repeat(inset) + aligned(left, right, room);
			lines = compact ? [row] : ["", row, ""];
			return lines;
		},
	};
}
