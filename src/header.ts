import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { getPackageDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TerminalColorMode, TUI, TuiMainScreenRenderState, TuiMouseEvent } from "@earendil-works/pi-tui";
import { aligned, statusInset, type StatusLocation } from "./appearance.ts";
import { hasBg, paintBgPreservingResets } from "./palette.ts";
import { singleLine } from "./tools.ts";

const ACTIONS = [
	{ label: "Resume session", command: "/resume", binding: "app.session.resume" },
	{ label: "Select model", command: "/model", binding: "app.model.select" },
	{ label: "Changelog", command: "/changelog" },
	{ label: "Quit", command: "/quit", binding: "app.exit" },
] as const;

const TIPS = [
	"Type / to browse commands and skills",
	"Type @ to reference files in your prompt",
	"Use /ui-theme to switch dark, light, or system",
];

// Some packaged Pi builds omit release notes. Keep the welcome card useful in those builds.
async function releaseNotes(): Promise<string[]> {
	try {
		const file = await open(join(getPackageDir(), "CHANGELOG.md"));
		try {
			const { buffer, bytesRead } = await file.read({ length: 16384 });
			const notes: string[] = [];
			let currentVersion = false;
			for (const line of buffer.toString("utf8", 0, bytesRead).split("\n").slice(0, -1)) {
				if (line.startsWith("## ")) currentVersion = line.startsWith(`## [${VERSION}]`) || line === `## ${VERSION}`;
				if (!currentVersion || !line.startsWith("- ")) continue;
				const title = line.slice(2).replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*|`/g, "");
				notes.push(singleLine(title));
				if (notes.length === 3) break;
			}
			return notes;
		} finally {
			await file.close();
		}
	} catch {
		return [];
	}
}

let loadedNotes: Promise<string[]> | undefined;

type Action = (typeof ACTIONS)[number];
type Hit = { x: number; y: number; width: number; action: Action };

function formatLocation({ directory, branch, diff }: StatusLocation, width: number) {
	const leaf = basename(directory) || directory;
	let git = branch ? ` · ${branch}` : "";
	if (visibleWidth(leaf + git) > width) git = "";
	const counts = git && diff && visibleWidth(`${leaf}${git} ${diff}`) <= width ? ` ${diff}` : "";
	const pathWidth = width - visibleWidth(git + counts);
	let path = directory;
	if (visibleWidth(directory) > pathWidth) {
		const shortPath = `…/${leaf}`;
		path = visibleWidth(shortPath) <= pathWidth ? shortPath : truncateToWidth(leaf, pathWidth, "…");
	}
	return { label: path + git, counts };
}

interface HeaderData {
	beforeRender?(): void;
	onInvalidate?(): void;
	dispose?(): void;
	location(): StatusLocation;
	model(): string;
	keys(): Pick<KeybindingsManager, "getKeys" | "matches"> | undefined;
	canNavigate(): boolean;
	open(command: string): void;
}

export class SessionHeader implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly data: HeaderData;
	private welcome: boolean;
	private regularCard: boolean;
	private rendered = false;
	private notes: string[] = [];
	private selected = -1;
	private hits: Hit[] = [];
	private cachedState?: {
		width: number;
		height: number;
		welcome: boolean;
		selected: number;
		mode: TUI["mode"];
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		model: string;
		dir: string;
		branch: string;
		diff: string;
		h0: string;
		h1: string;
		h2: string;
		h3: string;
	};
	private disposed = false;
	private rows: string[] = [];
	private regularLocationRow = "";

	constructor(tui: TUI, theme: Theme, data: HeaderData, welcome: boolean) {
		this.tui = tui;
		this.theme = theme;
		this.data = data;
		this.welcome = welcome;
		this.regularCard = welcome;
		if (welcome && tui.mode === "fullscreen") {
			loadedNotes ??= releaseNotes();
			void loadedNotes.then(notes => {
				if (this.disposed) return;
				this.notes = notes;
				this.invalidate();
				tui.requestRender();
			});
		}
	}

	get isWelcome() { return this.welcome; }

	get hasSelection() { return this.welcome && this.selected >= 0; }

	clearSelection() {
		if (this.selected < 0) return;
		this.selected = -1;
		this.tui.requestRender();
	}

	setWelcome(show: boolean) {
		if (this.welcome === show) return;
		if (!show && !this.rendered) this.regularCard = false;
		this.welcome = show;
		this.selected = -1;
		this.tui.requestRender();
	}

	handleWelcomeInput(data: string): boolean {
		const keys = this.data.keys();
		if (!this.welcome || !keys || !this.hits.length || !this.data.canNavigate()) return false;
		if (this.selected < 0 && (decodePrintableKey(data) !== undefined || /^[^\p{Cc}]+$/u.test(data))) return false;
		const forward = keys.matches(data, "tui.select.down");
		const backward = keys.matches(data, "tui.select.up");
		if (forward || backward || (this.selected >= 0 && keys.matches(data, "tui.select.confirm"))) {
			const visible = this.visibleActions();
			if (!visible.length) return false;
			const current = visible.indexOf(this.selected);
			if (forward) this.selected = visible[(current + 1) % visible.length];
			else if (backward) this.selected = visible[current <= 0 ? visible.length - 1 : current - 1];
			else if (current >= 0) this.open(ACTIONS[this.selected]);
			else return false;
		} else if (this.selected >= 0 && keys.matches(data, "tui.select.cancel")) this.selected = -1;
		else return false;
		this.tui.requestRender();
		return true;
	}

	private visibleActions(): number[] {
		const { tui } = this;
		if (!("getScreenLines" in tui) || typeof tui.getScreenLines !== "function") return this.hits.map(hit => ACTIONS.indexOf(hit.action));
		const plain = (s: string) => stripTerminalSequences(s).trimEnd();
		const screen = new Set((tui.getScreenLines() as string[]).map(plain));
		return this.hits.filter(hit => screen.has(plain(this.rows[hit.y]))).map(hit => ACTIONS.indexOf(hit.action));
	}

	private open(action: Action) {
		this.selected = -1;
		if (action.command === "/changelog") this.setWelcome(false);
		this.data.open(action.command);
	}

	handleMouse(event: TuiMouseEvent) {
		const hit = this.hits.find(({ x, y, width }) => event.y === y && event.x >= x && event.x < x + width);
		if (!hit || !this.data.canNavigate() || (event.type !== "move" && event.button !== "left")) return undefined;
		if (event.type === "click") this.open(hit.action);
		else if (event.type === "move" || event.type === "press") this.selected = ACTIONS.indexOf(hit.action);
		return { handled: true, render: true };
	}

	invalidate() {
		this.cachedState = undefined;
		this.data.onInvalidate?.();
	}

	dispose() {
		this.disposed = true;
		this.data.dispose?.();
	}

	canUpdateLocation(): boolean {
		const { tui } = this;
		if (tui.mode !== "regular" || !this.regularLocationRow) return true;
		if (!("captureRenderState" in tui) || typeof tui.captureRenderState !== "function") return false;
		const live = tui as unknown as Partial<TuiMainScreenRenderState>;
		const frame = Array.isArray(live.previousLines) && typeof live.previousViewportTop === "number" && typeof live.previousHeight === "number"
			? live as TuiMainScreenRenderState : tui.captureRenderState() as TuiMainScreenRenderState;
		const top = Math.max(0, frame.previousViewportTop + frame.previousHeight - tui.terminal.rows);
		return top === 0 || frame.previousLines.slice(top, top + tui.terminal.rows)
			.some(line => line.startsWith(this.regularLocationRow));
	}

	private renderRegular(width: number, location: StatusLocation, model: string) {
		const { label, counts } = formatLocation(location, width);
		const coloredCounts = counts.replace(/\+\d+|−\d+/g, count =>
			this.theme.fg(count.startsWith("+") ? "toolDiffAdded" : "toolDiffRemoved", count),
		);
		const locationText = this.theme.fg("muted", label) + coloredCounts;
		this.regularLocationRow = locationText;
		if (!this.regularCard) {
			this.rows.push(locationText);
			return;
		}
		const title = this.theme.style("Pi", { fg: "text", bold: true })
			+ this.theme.fg("muted", ` ${VERSION}`)
			+ this.theme.fg("dim", " · ")
			+ this.theme.fg("accent", truncateToWidth(model, Math.max(8, width - 14), "…"));
		this.rows.push(truncateToWidth(title, width, "…"));
		this.rows.push(truncateToWidth(locationText, width, "…"));
		this.rows.push(this.theme.fg("dim", truncateToWidth("/ui-theme · /skills · /hotkeys", width, "…")));
	}

	private menuRow(index: number, x: number, width: number, hint: string) {
		const action = ACTIONS[index];
		this.hits.push({ x, y: this.rows.length, width, action });
		const selected = this.selected === index;
		const useBg = selected && hasBg(this.theme, "selectedBg");
		const prefix = selected ? this.theme.fg("accent", "▸ ") : "  ";
		const labelText = truncateToWidth(action.label, Math.max(1, width - 2), "…");
		const label = selected
			? this.theme.style(labelText, { fg: "text", bold: true })
			: this.theme.fg("text", labelText);
		const left = prefix + label;
		const leftWidth = visibleWidth(left);
		const keyHint = hint && leftWidth + 2 + visibleWidth(hint) <= width
			? this.theme.fg(selected ? "accent" : "dim", hint)
			: "";
		const content = aligned(left, keyHint, width);
		return useBg ? paintBgPreservingResets(this.theme, "selectedBg", content) : content;
	}

	private renderEditorialWelcome(width: number, height: number, location: StatusLocation, model: string, hints: string[]) {
		const inset = statusInset(width);
		const room = Math.max(16, width - 2 * inset);
		const colWidth = Math.min(room, 64);
		const colX = Math.floor((width - colWidth) / 2);
		const pad = " ".repeat(colX);

		const notes = this.notes.length ? this.notes : TIPS;
		const showNotes = height >= 20;
		const contentRows = 4 + ACTIONS.length + (showNotes ? 2 + Math.min(3, notes.length) : 0);
		const topBlank = Math.max(0, Math.floor((height - 6 - contentRows) / 3));
		for (let i = 0; i < topBlank; i++) this.rows.push("");

		// Header title + hairline rule
		const titleLeft = this.theme.fg("accent", "▎ ") + this.theme.style("Pi", { fg: "text", bold: true }) + this.theme.fg("muted", `  ${VERSION}`);
		const titleRight = this.theme.fg("dim", truncateToWidth(model, Math.max(8, Math.floor(colWidth * 0.55)), "…"));
		this.rows.push(pad + aligned(titleLeft, titleRight, colWidth));

		const { label, counts } = formatLocation(location, Math.max(8, colWidth - 2));
		const coloredCounts = counts.replace(/\+\d+|−\d+/g, count =>
			this.theme.fg(count.startsWith("+") ? "toolDiffAdded" : "toolDiffRemoved", count),
		);
		this.rows.push(pad + "  " + this.theme.fg("muted", label) + coloredCounts);
		this.rows.push(pad + this.theme.fg("borderMuted", "─".repeat(colWidth)));
		this.rows.push("");

		for (let i = 0; i < ACTIONS.length; i++) {
			this.rows.push(pad + this.menuRow(i, colX, colWidth, hints[i]));
		}

		if (showNotes) {
			this.rows.push("");
			this.rows.push(pad + "  " + this.theme.fg("dim", this.notes.length ? "Changelog" : "Shortcuts"));
			for (const note of notes.slice(0, 3)) {
				this.rows.push(pad + "  " + this.theme.fg("muted", truncateToWidth(`· ${note}`, Math.max(1, colWidth - 2), "…")));
			}
		}
	}

	render(width: number): string[] {
		this.data.beforeRender?.();
		const height = this.tui.terminal.rows;
		const mode = this.tui.mode;
		const location = this.data.location();
		const dir = location.directory;
		const branch = location.branch;
		const diff = location.diff;
		const model = this.data.model();
		const keys = this.data.keys();
		const h0 = keys?.getKeys(ACTIONS[0].binding)[0] || ACTIONS[0].command;
		const h1 = keys?.getKeys(ACTIONS[1].binding)[0] || ACTIONS[1].command;
		const h2 = ACTIONS[2].command;
		const h3 = keys?.getKeys(ACTIONS[3].binding)[0] || ACTIONS[3].command;
		const themeName = this.theme.name;
		const colorMode = this.theme.getColorMode();
		const themeColors = this.theme.colors;
		const c = this.cachedState;
		if (
			c &&
			c.width === width &&
			c.height === height &&
			c.welcome === this.welcome &&
			c.selected === this.selected &&
			c.mode === mode &&
			c.themeName === themeName &&
			c.colorMode === colorMode &&
			c.themeColors === themeColors &&
			c.model === model &&
			c.dir === dir &&
			c.branch === branch &&
			c.diff === diff &&
			c.h0 === h0 &&
			c.h1 === h1 &&
			c.h2 === h2 &&
			c.h3 === h3
		) {
			return this.rows;
		}
		this.cachedState = {
			width, height, welcome: this.welcome, selected: this.selected, mode,
			themeName, colorMode, themeColors, model, dir, branch, diff, h0, h1, h2, h3,
		};
		this.hits = [];
		const rows: string[] = [];
		this.rows = rows;
		if (width < 1) return rows;
		this.rendered = true;
		if (mode === "regular") {
			this.renderRegular(width, location, model);
			return rows;
		}
		if (!this.welcome || height < 12 || width < 20) return rows;

		this.renderEditorialWelcome(width, height, location, model, [h0, h1, h2, h3]);
		return rows;
	}
}
