import { homedir } from "node:os";
import { basename, sep } from "node:path";
import { Theme, VERSION } from "@earendil-works/pi-coding-agent";
import type { ContextUsage, KeybindingsManager, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TerminalColorMode, TUI } from "@earendil-works/pi-tui";
import dark from "../themes/slate-dark.json" with { type: "json" };
import light from "../themes/slate-light.json" with { type: "json" };
import { singleLine } from "./tools.ts";

export const themeNames = [dark.name, light.name] as const;

export type ThemeChoice = "auto" | "dark" | "light";

/** Resolve user-facing theme names/aliases for `/ui-theme`. */
export function resolveThemeAlias(input: string): ThemeChoice | undefined {
	switch (input.trim().toLowerCase()) {
		case "auto":
		case "system":
		case "slate-auto":
			return "auto";
		case "dark":
		case "night":
		case "slate-dark":
			return "dark";
		case "light":
		case "day":
		case "slate-light":
			return "light";
		default:
			return undefined;
	}
}

/** Build an in-memory Slate Theme matching the host color mode and appearance. */
export function slateTheme(
	active: Pick<Theme, "appearance" | "getColorMode">,
	appearance = active.appearance,
): Theme {
	const palette = appearance === "light" ? light : dark;
	const {
		selectedBg, userMessageBg, customMessageBg, toolPendingBg, toolSuccessBg, toolErrorBg,
		searchMatchBg, ...foreground
	} = palette.colors;
	return new Theme(foreground, {
		selectedBg, userMessageBg, customMessageBg, toolPendingBg, toolSuccessBg, toolErrorBg,
		searchMatchBg,
	}, active.getColorMode(), { name: palette.name, appearance });
}

export function aligned(left: string, right: string, width: number): string {
	if (width < 1) return "";
	const end = truncateToWidth(right, width, "");
	const leftWidth = width - visibleWidth(end);
	const start = truncateToWidth(left, Math.max(0, leftWidth - (end ? 1 : 0)), "…");
	return start + " ".repeat(Math.max(0, leftWidth - visibleWidth(start))) + end;
}

export function statusInset(width: number): number {
	if (width >= 40) return 2;
	return width >= 12 ? 1 : 0;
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

export interface ContextGauge {
	text: string;
	tone: "muted" | "warning" | "error";
}

/** Format context window usage as an `agy`-style Unicode gauge at the requested density. */
export function formatContextGauge(
	usage: ContextUsage | undefined,
	level: "full" | "compact" | "minimal",
): ContextGauge | undefined {
	if (!usage) return undefined;
	const pct = usage.percent !== null && Number.isFinite(usage.percent)
		? Math.max(0, Math.min(100, Math.round(usage.percent)))
		: (usage.tokens !== null && usage.contextWindow > 0
			? Math.max(0, Math.min(100, Math.round((usage.tokens / usage.contextWindow) * 100)))
			: null);
	const tone: ContextGauge["tone"] = pct === null ? "muted" : pct >= 90 ? "error" : pct >= 75 ? "warning" : "muted";
	const used = usage.tokens === null ? "—" : formatTokens(usage.tokens);
	const win = formatTokens(usage.contextWindow);
	const pctLabel = pct === null ? "—" : `${pct}%`;

	if (level === "minimal") return { text: pctLabel, tone };

	const barCells = level === "full" ? 6 : 3;
	const filled = pct === null ? 0 : Math.max(0, Math.min(barCells, Math.round((pct / 100) * barCells)));
	const bar = "▓".repeat(filled) + "░".repeat(barCells - filled);
	if (level === "compact") {
		return { text: pct === null ? `${used}/${win}` : `${pctLabel} ${bar}`, tone };
	}
	return { text: `${pctLabel} ${bar} ${used}/${win}`, tone };
}

export interface StatusLocation {
	directory: string;
	branch: string;
	diff: string;
}

export interface StatusTelemetryInput {
	location: StatusLocation;
	model: string;
	usage?: ContextUsage;
	statuses?: string;
	welcome?: boolean;
}

function compactModelLabel(model: string, level: 0 | 1 | 2): string {
	if (level === 0) return model;
	const effortMatch = /\s(\([^()]+\))$/.exec(model);
	const effort = effortMatch?.[1] ?? "";
	const base = effort ? model.slice(0, effortMatch!.index) : model;
	const withoutProvider = base.split(" · ")[0] ?? base;
	if (level === 1) return effort ? `${withoutProvider} ${effort}` : withoutProvider;
	return withoutProvider;
}

function styleDiffCounts(diff: string, theme: Theme): string {
	return diff.replace(/\+\d+|−\d+/g, count =>
		theme.fg(count.startsWith("+") ? "toolDiffAdded" : "toolDiffRemoved", count),
	);
}

/**
 * Render the declarative `agy`-style telemetry row with deterministic
 * priority-based shrinking (`dir` -> `git` -> `context` -> `model`).
 */
export function formatStatuslineTelemetry(
	input: StatusTelemetryInput,
	width: number,
	theme: Theme,
): string {
	if (width < 1) return "";
	const { location, model, usage, statuses, welcome } = input;
	const dirName = location.directory ? (basename(location.directory) || location.directory) : "";
	const sepPlain = " │ ";
	const sepStyled = theme.fg("borderMuted", sepPlain);

	let rightPlain = statuses ?? "";
	let rightStyled = statuses ? theme.fg("muted", statuses) : "";
	if (welcome) {
		const verPlain = `Pi ${VERSION}`;
		const verStyled = theme.style("Pi ", { fg: "text", bold: true }) + theme.fg("muted", VERSION);
		rightPlain = rightPlain ? `${rightPlain}${sepPlain}${verPlain}` : verPlain;
		rightStyled = rightStyled ? `${rightStyled}${sepStyled}${verStyled}` : verStyled;
	}

	type SegKey = "dir" | "git" | "model" | "ctx";
	const hasDir = Boolean(location.directory);
	const hasGit = Boolean(location.branch);
	const hasModel = Boolean(model);
	const hasCtx = Boolean(usage);

	const dirW0 = hasDir ? visibleWidth(location.directory) : 0;
	const dirW1 = hasDir ? (dirName === location.directory ? dirW0 : visibleWidth(dirName)) : 0;
	const git0 = hasGit ? (location.diff ? `${location.branch} ${location.diff}` : location.branch) : "";
	const git1 = hasGit ? `${location.branch}${location.diff ? "*" : ""}` : "";
	const gitW0 = hasGit ? visibleWidth(git0) : 0;
	const gitW1 = hasGit ? visibleWidth(git1) : 0;
	const model0 = hasModel ? model : "";
	const model1 = hasModel ? compactModelLabel(model, 1) : "";
	const model2 = hasModel ? compactModelLabel(model, 2) : "";
	const modelW0 = hasModel ? visibleWidth(model0) : 0;
	const modelW1 = hasModel ? (model1 === model0 ? modelW0 : visibleWidth(model1)) : 0;
	const modelW2 = hasModel ? (model2 === model1 ? modelW1 : visibleWidth(model2)) : 0;
	const ctx0 = hasCtx ? formatContextGauge(usage, "full") : undefined;
	const ctx1 = hasCtx ? formatContextGauge(usage, "compact") : undefined;
	const ctx2 = hasCtx ? formatContextGauge(usage, "minimal") : undefined;
	const ctxW0 = ctx0 ? visibleWidth(ctx0.text) : 0;
	const ctxW1 = ctx1 ? visibleWidth(ctx1.text) : 0;
	const ctxW2 = ctx2 ? visibleWidth(ctx2.text) : 0;
	const rightW = rightPlain ? visibleWidth(rightPlain) : 0;

	const levels: Record<SegKey, 0 | 1 | 2 | 3> = {
		dir: hasDir ? 0 : 3,
		git: hasGit ? 0 : 3,
		model: hasModel ? 0 : 3,
		ctx: hasCtx ? 0 : 3,
	};

	const leftWidth = (): number => {
		let sum = 0;
		let count = 0;
		if (levels.dir < 2 && hasDir) { sum += levels.dir === 0 ? dirW0 : dirW1; count++; }
		if (levels.git < 2 && hasGit) { sum += levels.git === 0 ? gitW0 : gitW1; count++; }
		if (levels.model < 3 && hasModel) { sum += levels.model === 0 ? modelW0 : levels.model === 1 ? modelW1 : modelW2; count++; }
		if (levels.ctx < 3 && hasCtx) { sum += levels.ctx === 0 ? ctxW0 : levels.ctx === 1 ? ctxW1 : ctxW2; count++; }
		return count > 1 ? sum + (count - 1) * 3 : sum;
	};

	const fits = (allowRight: boolean): boolean => {
		const lw = leftWidth();
		if (!allowRight || !rightW) return lw <= width;
		return lw + (lw > 0 ? 2 : 0) + rightW <= width;
	};

	// Shrink low-priority segments to compact form while keeping right side if room exists.
	const shrinkOrder: SegKey[] = ["dir", "git", "ctx", "model"];
	for (const key of shrinkOrder) {
		if (fits(true)) break;
		if (levels[key] === 0) levels[key] = 1;
	}
	// If still tight, hide right-side status/version before dropping left telemetry.
	const includeRight = rightPlain.length > 0 && fits(true);
	if (!includeRight) {
		// Re-try full/compact without right-hand text if it fits cleanly now.
		levels.dir = hasDir ? 0 : 3;
		levels.git = hasGit ? 0 : 3;
		levels.model = hasModel ? 0 : 3;
		levels.ctx = hasCtx ? 0 : 3;
		for (const key of shrinkOrder) {
			if (fits(false)) break;
			if (levels[key] === 0) levels[key] = 1;
		}
	}
	if (!fits(includeRight)) {
		if (levels.dir < 3) levels.dir = 3;
	}
	if (!fits(includeRight)) {
		if (levels.git < 3) levels.git = 3;
	}
	if (!fits(includeRight)) {
		if (levels.ctx < 2) levels.ctx = 2;
	}
	if (!fits(includeRight)) {
		if (levels.model < 2) levels.model = 2;
	}

	const parts: string[] = [];
	if (levels.dir < 2 && hasDir) {
		parts.push(theme.fg("muted", levels.dir === 0 ? location.directory : dirName));
	}
	if (levels.git < 2 && hasGit) {
		if (levels.git === 0) {
			const diffPart = location.diff ? ` ${styleDiffCounts(location.diff, theme)}` : "";
			parts.push(theme.fg("toolTitle", location.branch) + diffPart);
		} else {
			parts.push(theme.fg("toolTitle", git1));
		}
	}
	if (levels.model < 3 && hasModel) {
		parts.push(theme.fg("accent", levels.model === 0 ? model0 : levels.model === 1 ? model1 : model2));
	}
	if (levels.ctx < 3 && hasCtx) {
		const gauge = levels.ctx === 0 ? ctx0 : levels.ctx === 1 ? ctx1 : ctx2;
		if (gauge) parts.push(theme.fg(gauge.tone, gauge.text));
	}
	const leftStyled = parts.join(sepStyled);
	const lw = leftWidth();
	if (!includeRight) return lw <= width ? leftStyled : truncateToWidth(leftStyled, width, "…");
	if (lw + (lw > 0 ? 2 : 0) + rightW <= width) {
		return leftStyled + " ".repeat(width - lw - rightW) + rightStyled;
	}
	return aligned(leftStyled, rightStyled, width);
}

function formatKeyLabel(key: string): string {
	return key.replace(/(^|\+)([a-z])/g, (_, prefix: string, letter: string) => prefix + letter.toUpperCase());
}

function renderHintRow(
	hints: ReadonlyArray<readonly [string | undefined, string]>,
	width: number,
	theme: Theme,
): string {
	const sep = theme.fg("borderMuted", "  ·  ");
	let out = "";
	for (const [key, action] of hints) {
		if (!key) continue;
		const keyText = formatKeyLabel(key);
		const item = theme.fg("muted", keyText) + theme.fg("dim", ` ${action}`);
		const next = out ? `${out}${sep}${item}` : item;
		if (visibleWidth(next) > width) break;
		out = next;
	}
	return out;
}

interface FooterState {
	keys(): KeybindingsManager | undefined;
	welcome(): boolean;
	working(): boolean;
	completing(): boolean;
	hasDraft?(): boolean;
	location(): StatusLocation;
	usage(): ContextUsage | undefined;
	model(): string;
	syncPalette(): void;
}

export function footer(tui: TUI, theme: Theme, data: ReadonlyFooterDataProvider, state: FooterState): Component {
	let cached: {
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		width: number;
		compact: boolean;
		mode: TUI["mode"];
		welcome: boolean;
		working: boolean;
		completing: boolean;
		hasDraft: boolean;
		submit: string | undefined;
		newline: string | undefined;
		expand: string | undefined;
		thinking: string | undefined;
		interrupt: string | undefined;
		statuses: string;
		dir: string;
		branch: string;
		diff: string;
		tokens: number | null | undefined;
		contextWindow: number | undefined;
		percent: number | null | undefined;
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
			const thinking = keys?.getKeys("app.thinking.toggle")[0];
			const interrupt = keys?.getKeys("app.interrupt")[0];
			const statusMap = data.getExtensionStatuses();
			const statuses = statusMap.size === 0 ? "" : Array.from(statusMap.values(), singleLine).filter(Boolean).join("  ·  ");
			const mode = tui.mode;
			const welcome = state.welcome();
			const working = state.working();
			const completing = state.completing();
			const hasDraft = state.hasDraft?.() ?? true;
			const compact = tui.terminal.rows < 18;
			const location = state.location();
			const usage = state.usage();
			const model = state.model();

			if (mode === "regular" && completing) {
				return statuses ? [theme.fg("muted", truncateToWidth(statuses, width, "…"))] : [];
			}

			const themeName = theme.name;
			const colorMode = theme.getColorMode();
			const themeColors = theme.colors;
			if (
				cached &&
				cached.themeName === themeName &&
				cached.colorMode === colorMode &&
				cached.themeColors === themeColors &&
				cached.width === width &&
				cached.compact === compact &&
				cached.mode === mode &&
				cached.welcome === welcome &&
				cached.working === working &&
				cached.completing === completing &&
				cached.hasDraft === hasDraft &&
				cached.submit === submit &&
				cached.newline === newline &&
				cached.expand === expand &&
				cached.thinking === thinking &&
				cached.interrupt === interrupt &&
				cached.statuses === statuses &&
				cached.dir === location.directory &&
				cached.branch === location.branch &&
				cached.diff === location.diff &&
				cached.tokens === usage?.tokens &&
				cached.contextWindow === usage?.contextWindow &&
				cached.percent === usage?.percent &&
				cached.model === model
			) {
				return lines;
			}
			cached = {
				themeName, colorMode, themeColors, width, compact, mode, welcome, working, completing, hasDraft,
				submit, newline, expand, thinking, interrupt, statuses,
				dir: location.directory, branch: location.branch, diff: location.diff,
				tokens: usage?.tokens, contextWindow: usage?.contextWindow, percent: usage?.percent,
				model,
			};

			if (mode === "regular") {
				const gauge = formatContextGauge(usage, "compact");
				const details = [model, gauge?.text, expand && `${expand} tools`, statuses].filter(Boolean).join(" · ");
				lines = [theme.fg("muted", truncateToWidth(details, width, "…"))];
				return lines;
			}

			const inset = statusInset(width);
			const room = Math.max(1, width - 2 * inset);
			const pad = " ".repeat(inset);
			const row1 = pad + formatStatuslineTelemetry({ location, model, usage, statuses, welcome }, room, theme);

			if (compact || completing) {
				lines = [row1];
				return lines;
			}

			const hints: ReadonlyArray<readonly [string | undefined, string]> = working
				? [[interrupt, "cancel"], [expand, "tools"], [thinking, "think"]]
				: hasDraft
					? [[submit, "send"], [newline, "newline"], [expand, "tools"], [thinking, "think"]]
					: [[expand, "tools"], [thinking, "think"], ["/skills", "skills"], ["/ui-theme", "theme"], ["/hotkeys", "keys"]];
			const hintText = renderHintRow(hints, room, theme);
			lines = hintText ? [row1, pad + hintText] : [row1];
			return lines;
		},
	};
}
