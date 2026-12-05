import { homedir } from "node:os";
import { sep } from "node:path";
import { Theme, VERSION } from "@earendil-works/pi-coding-agent";
import type { ContextUsage, KeybindingsManager, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import day from "../themes/grok-ui-day.json" with { type: "json" };
import night from "../themes/grok-ui-night.json" with { type: "json" };
import { singleLine } from "./tools.ts";
import { aligned } from "./header.ts";

export const themeNames = [night.name, day.name];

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

export function footer(tui: TUI, theme: Theme, data: ReadonlyFooterDataProvider, state: FooterState): Component & { dispose(): void } {
	const dispose = data.onBranchChange(() => tui.requestRender());
	let lastKey = "";
	let lines: string[] = [];
	return {
		dispose,
		invalidate() { lastKey = ""; },
		render(width) {
			state.syncPalette();
			if (width < 1) return [];
			const keys = state.keys();
			const shortcut = (id: Parameters<KeybindingsManager["getKeys"]>[0]) => keys?.getKeys(id)[0];
			const submit = shortcut("tui.input.submit");
			const newline = shortcut("tui.input.newLine");
			const expand = shortcut("app.tools.expand");
			const interrupt = shortcut("app.interrupt");
			const statuses = Array.from(data.getExtensionStatuses().values(), singleLine).filter(Boolean).join("  ·  ");
			const welcome = state.welcome();
			const working = state.working();
			const compact = tui.terminal.rows < 14;
			const context = state.usage();
			const model = state.model();
			if (tui.mode === "regular" && state.completing()) return statuses ? [theme.fg("muted", truncateToWidth(statuses, width))] : [];
			const dockedUsage = state.showUsage() ? context : "";
			const key = JSON.stringify([width, tui.mode, welcome, working, compact, submit, newline, expand, interrupt, statuses, context, dockedUsage, model]);
			if (lastKey === key) return lines;
			lastKey = key;
			if (tui.mode === "regular") {
				const details = [model, context, expand && `${expand} tools`, statuses].filter(Boolean).join(" · ");
				lines = [theme.fg("muted", truncateToWidth(details, width))];
				return lines;
			}
			const inset = width >= 40 ? 2 : width >= 12 ? 1 : 0;
			const room = width - 2 * inset;
			const details = welcome ? [statuses, `Pi  ${VERSION}`] : [statuses, dockedUsage];
			const right = theme.fg("muted", details.filter(Boolean).join("  │  "));
			const hints = working ? [[interrupt, "cancel"], [expand, "tools"]] : [[submit, "send"], [newline, "newline"], [expand, "tools"], ["/hotkeys", "shortcuts"]];
			let left = "";
			if (!welcome) {
				for (const [key, action] of hints) {
					if (!key) continue;
					const text = key.replace(/(^|\+)([a-z])/g, (_, prefix: string, letter: string) => prefix + letter.toUpperCase());
					const next = left + (left ? theme.fg("dim", "  │  ") : "") + theme.bold(text) + theme.fg("muted", `:${action}`);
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
