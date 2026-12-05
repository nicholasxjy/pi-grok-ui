import { homedir } from "node:os";
import { basename, sep } from "node:path";
import { CustomEditor, Theme } from "@earendil-works/pi-coding-agent";
import type { ContextUsage, KeybindingsManager, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, EditorTheme, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import day from "../themes/grok-ui-day.json" with { type: "json" };
import night from "../themes/grok-ui-night.json" with { type: "json" };
import { singleLine } from "./tools.ts";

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

function rightAligned(left: string, right: string, width: number): string {
	if (width < 1) return "";
	if (!right) return truncateToWidth(left, width);
	if (width < 9 || !left) return truncateToWidth(right, width);
	const end = truncateToWidth(right, Math.max(1, width - 5));
	const available = width - visibleWidth(end);
	const start = truncateToWidth(left, available - 1);
	return start + " ".repeat(available - visibleWidth(start)) + end;
}

const COMPOSER_CHROME = 6;
const START_OF_TEXT = 4;
const MIN_FRAME_WIDTH = 14;

export class GrokEditor extends CustomEditor {
	private framed = false;
	private bottomBorder = "";
	private nativeMenuStart = 0;
	private menuRows = 0;
	private renderedRows: string[] = [];
	private cursorLine = -1;
	private readonly activeTheme: () => Theme;
	private readonly modelStatus: () => string;

	constructor(
		tui: TUI, editorTheme: EditorTheme, keybindings: KeybindingsManager,
		activeTheme: () => Theme, modelStatus: () => string,
	) {
		super(tui, editorTheme, keybindings, { embedWorkingStatus: true });
		this.activeTheme = activeTheme;
		this.modelStatus = modelStatus;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		const line = super.renderTopBorder(width, hiddenLineCount);
		return this.framed ? ` ${this.borderColor("╭─")}${line}${this.borderColor("─╮")} ` : line;
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		let line = super.renderBottomBorder(width, hiddenLineCount);
		if (this.framed && hiddenLineCount === 0) {
			const label = truncateToWidth(this.modelStatus(), width - 2);
			if (label) {
				const fill = "─".repeat(width - visibleWidth(label) - 2);
				line = `${this.borderColor(fill)} ${this.activeTheme().fg("muted", label)} `;
			}
		}
		this.bottomBorder = this.framed ? ` ${this.borderColor("╰─")}${line}${this.borderColor("─╯")} ` : line;
		return this.bottomBorder;
	}

	override render(width: number): string[] {
		// Do not put Pi's grapheme layout in a smaller space than it can wrap.
		const padding = this.getPaddingX();
		const minEditorWidth = 4 + (padding ? 2 * padding : 1);
		this.framed = width >= Math.max(MIN_FRAME_WIDTH, COMPOSER_CHROME + minEditorWidth);
		this.menuRows = 0;
		let rendered: string[] = [];
		if (width >= minEditorWidth) {
			rendered = this.framed ? this.renderFrame(width) : super.render(width);
		} else if (width > 0) {
			// Preserve the draft even when the host's editor could not lay it out.
			const hint = this.focused ? `${CURSOR_MARKER}❯` : "❯";
			rendered = [truncateToWidth(hint, width)];
		}
		this.renderedRows = rendered;
		this.cursorLine = rendered.findIndex((line) => line.includes(CURSOR_MARKER));
		return rendered;
	}

	private renderFrame(width: number): string[] {
		const lines = super.render(width - COMPOSER_CHROME);
		const bottom = lines.indexOf(this.bottomBorder, 1);
		this.nativeMenuStart = bottom + 1;
		const menu = lines.slice(this.nativeMenuStart).map((line) => " ".repeat(START_OF_TEXT) + line);
		this.menuRows = menu.length;
		const marker = this.activeTheme().fg(this.focused ? "accent" : "dim", "❯");
		const left = ` ${this.borderColor("│")}`;
		const right = `${this.borderColor("│")} `;
		return [
			...menu,
			lines[0],
			...lines.slice(1, bottom).map((line, index) => `${left}${index === 0 ? `${marker} ` : "  "}${line}${right}`),
			lines[bottom],
		];
	}

	override handleMouse(event: TuiMouseEvent) {
		if (this.renderedRows.length < 2) return undefined;
		const y = this.resolveMouseRow(event);
		if (!this.framed) return super.handleMouse({ ...event, y });
		return super.handleMouse({
			...event,
			x: event.x - START_OF_TEXT,
			y: y < this.menuRows ? this.nativeMenuStart + y : y - this.menuRows,
			width: event.width - COMPOSER_CHROME,
		});
	}

	private resolveMouseRow(event: TuiMouseEvent): number {
		const clipped = this.renderedRows.length > event.height ? Math.max(0, this.cursorLine - event.height + 1) : 0;
		const y = event.y + clipped;
		// Fullscreen may crop the surrounding editor container to keep its cursor
		// visible. The container forwards its own uncropped child coordinates.
		const usesRow = event.type === "press" || event.type === "click" || event.type === "wheel";
		if (!this.menuRows || !usesRow || !("getScreenLines" in this.tui) || typeof this.tui.getScreenLines !== "function") {
			return y;
		}
		const screenRows: readonly string[] = this.tui.getScreenLines();
		const actual = stripTerminalSequences(screenRows[event.screenY] ?? "").trimEnd();
		if (!actual) return y;
		const matching = this.renderedRows.findIndex((line) => stripTerminalSequences(line).trimEnd() === actual);
		return matching < 0 ? y : matching;
	}
}

function welcome(theme: Theme, visible: () => boolean): Component {
	let lastWidth: number | undefined;
	let lines: string[] = [];
	return {
		invalidate() { lastWidth = undefined; },
		render(width) {
			if (!visible() || width < 1) return [];
			if (width === lastWidth) return lines;
			lastWidth = width;
			const title = theme.style("Pi · Grok UI", { fg: "text", bold: true });
			if (width < 30) {
				lines = [truncateToWidth(title, width)];
				return lines;
			}
			const inside = Math.min(width - 6, 62);
			const border = (line: string) => theme.fg("borderMuted", line);
			const row = (line: string) => `  ${border("│")} ${truncateToWidth(line, inside - 2, "…", true)} ${border("│")}`;
			lines = [
				`  ${border(`╭${"─".repeat(inside)}╮`)}`,
				row(`${theme.fg("accent", "◆")}  ${title}`),
				row(theme.fg("muted", "/resume  ·  /model  ·  /settings")),
				`  ${border(`╰${"─".repeat(inside)}╯`)}`,
			];
			return lines;
		},
	};
}

function workspacePath(cwd: string): string {
	const home = homedir();
	return cwd === home || cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd;
}

export function sessionHeader(
	tui: TUI, theme: Theme, cwd: string, getBranch: () => string | undefined | null, showWelcome: () => boolean,
): Component {
	const card = welcome(theme, showWelcome);
	const directory = singleLine(workspacePath(cwd));
	const folder = singleLine(basename(cwd));
	return {
		invalidate() { card.invalidate(); },
		render(width) {
			const rows = card.render(width);
			if (tui.mode !== "fullscreen" || width < 1) return rows;
			const branch = singleLine(getBranch() ?? "");
			const prefix = branch ? `${branch} · ` : "";
			const pad = width >= 20 ? " " : "";
			const room = width - pad.length * 2;
			const location = prefix + directory;
			const label = visibleWidth(location) <= room ? location : prefix + (folder || directory);
			return [pad + theme.fg("muted", truncateToWidth(label, room)), ...rows];
		},
	};
}

function formatTokens(tokens: number): string {
	return tokens < 1000 ? String(tokens) : `${Number((tokens / 1000).toFixed(1))}k`;
}

export function formatUsage(usage: ContextUsage | undefined): string {
	if (!usage) return "";
	const used = usage.tokens === null ? "—" : formatTokens(usage.tokens);
	return `${used} / ${formatTokens(usage.contextWindow)}`;
}

export function footer(
	tui: TUI, theme: Theme, data: ReadonlyFooterDataProvider, cwd: string,
	usage: () => string, hints: () => string, syncPalette: () => void,
): Component & { dispose(): void } {
	const directory = workspacePath(cwd);
	const dispose = data.onBranchChange(() => tui.requestRender());
	let lastKey = "";
	let lines: string[] = [];
	return {
		dispose,
		invalidate() { lastKey = ""; },
		render(width) {
			syncPalette();
			if (width < 1) return [];
			const branch = data.getGitBranch();
			const context = usage();
			const keys = hints();
			const statuses = Array.from(data.getExtensionStatuses().values(), singleLine).filter(Boolean).join("  ·  ");
			const mode = tui.mode;
			const key = `${mode}\0${width}\0${branch}\0${context}\0${keys}\0${statuses}`;
			if (key === lastKey) return lines;
			lastKey = key;
			const pad = width >= 20 ? " " : "";
			const room = width - pad.length * 2;
			const shortcuts = theme.fg("dim", width >= 32 ? keys : "");
			if (mode === "fullscreen") {
				const details = [context, statuses].filter(Boolean).join("  ·  ");
				lines = [pad + rightAligned(shortcuts, theme.fg("muted", details), room)];
				return lines;
			}
			const location = singleLine(branch ? `${directory} · ${branch}` : directory);
			lines = [pad + rightAligned(theme.fg("muted", location), theme.fg("muted", context), room)];
			if (width >= 32 || statuses) {
				lines.push(pad + rightAligned(shortcuts, theme.fg("muted", statuses), room));
			}
			return lines;
		},
	};
}
