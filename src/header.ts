import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { getPackageDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Container, decodePrintableKey, isViewportTUI, stripTerminalSequences, truncateToWidth, visibleWidth, VStack } from "@earendil-works/pi-tui";
import type { Component, TerminalColorMode, TUI, TuiMainScreenRenderState, TuiMouseEvent, ViewportTUI } from "@earendil-works/pi-tui";
import { bgSlot, fgSlot, grokExtra } from "./palette.ts";
import { singleLine } from "./tools.ts";

// Braille silhouettes as displayed by the full and compact Grok welcome screens.
const LOGO = [
	"⠀⠀⠀⠀⠀⠀⣀⣀⡀⠀⠀⠀⢀⠄", "⠀⠀⠀⣠⣾⠿⠛⠛⠛⠛⢀⡴⠁⠀", "⠀⠀⣼⡟⠁⠀⠀⠀⢀⡴⠻⣿⡀⠀", "⠀⠀⣿⡇⠀⠀⠀⠔⠁⠀⠀⣿⡇⠀",
	"⠀⠀⢹⣷⠀⠀⠀⠀⠀⢀⣴⡿⠀⠀", "⠀⢀⠞⠁⠠⢶⣶⣶⣶⠿⠋⠀⠀⠀", "⠐⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀",
];
const SMALL_LOGO = ["⠀⠀⠀⣀⣤⣤⣀⠀⠀⡠", "⠀⢀⡾⠋⠁⠀⢁⢴⡎⠀", "⠀⢸⡇⠀⠀⠐⠁⢀⣿⠀", "⠀⢈⠗⢀⣀⣀⣠⡾⠃⠀", "⠐⠁⠀⠈⠉⠉⠉⠀⠀⠀"];
const ACTIONS = [
	{ label: "Resume session", command: "/resume", binding: "app.session.resume" },
	{ label: "Select model", command: "/model", binding: "app.model.select" },
	{ label: "Changelog", command: "/changelog" },
	{ label: "Quit", command: "/quit", binding: "app.exit" },
] as const;

const TIPS = ["Type / to browse commands", "Type @ to find a file", "Use /hotkeys to see all shortcuts"];

// Some packaged Pi builds omit release notes. Keep the card useful in those builds.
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
		} finally { await file.close(); }
	} catch { return []; }
}

let loadedNotes: Promise<string[]> | undefined;

type Action = (typeof ACTIONS)[number];
type Hit = { x: number; y: number; width: number; action: Action };

export function aligned(left: string, right: string, width: number): string {
	if (width < 1) return "";
	const end = truncateToWidth(right, width);
	const leftWidth = width - visibleWidth(end);
	const start = truncateToWidth(left, Math.max(0, leftWidth - (end ? 1 : 0)));
	return start + " ".repeat(leftWidth - visibleWidth(start)) + end;
}

export function statusInset(width: number): number {
	if (width >= 40) return 2;
	return width >= 12 ? 1 : 0;
}

interface HeaderLocation {
	directory: string;
	branch: string;
	diff: string;
}

function formatLocation({ directory, branch, diff }: HeaderLocation, width: number) {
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
	location(): HeaderLocation;
	usage?(): string;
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
		// Pi 1.8 exposes the last frame on the regular renderer. Its snapshot API copies
		// the entire scrollback, so use it only if the live frame is unavailable.
		const live = tui as unknown as Partial<TuiMainScreenRenderState>;
		const frame = Array.isArray(live.previousLines) && typeof live.previousViewportTop === "number" && typeof live.previousHeight === "number"
			? live as TuiMainScreenRenderState : tui.captureRenderState() as TuiMainScreenRenderState;
		const top = Math.max(0, frame.previousViewportTop + frame.previousHeight - tui.terminal.rows);
		// Rewriting a row above the viewport makes Pi clear the terminal's scrollback.
		return top === 0 || frame.previousLines.slice(top, top + tui.terminal.rows)
			.some(line => line.startsWith(this.regularLocationRow));
	}

	private get title(): string {
		return this.theme.style("Pi · Grok UI", { fg: "text", bold: true }) + this.theme.fg("muted", `  ${VERSION}`);
	}

	private renderRegular(width: number, location: HeaderLocation, model: string) {
		const boxed = this.regularCard && width >= 12;
		const { label, counts } = formatLocation(location, boxed ? width - 3 : width);
		const text = this.theme.fg("muted", label + counts);
		if (!boxed) {
			this.regularLocationRow = text;
			this.rows.push(text);
			return;
		}
		const inside = width - 2;
		const edge = this.theme.fg("borderMuted", "│");
		const row = (s: string) => edge + truncateToWidth(s, inside, "…", true) + edge;
		this.regularLocationRow = row(` ${text}`);
		this.rows.push(this.theme.fg("borderMuted", `╭${"─".repeat(inside)}╮`), row(""));
		for (const logo of SMALL_LOGO) {
			const offset = Math.floor((inside - visibleWidth(logo)) / 2);
			this.rows.push(row(" ".repeat(Math.max(0, offset)) + this.theme.fg("muted", logo)));
		}
		this.rows.push(row(""), row(` ${this.title}`), this.regularLocationRow,
			row(` Model · ${model}`), row(" /hotkeys for shortcuts"), row(""),
			this.theme.fg("borderMuted", `╰${"─".repeat(inside)}╯`));
	}

	private menuRow(index: number, x: number, width: number, hint: string) {
		const action = ACTIONS[index];
		this.hits.push({ x, y: this.rows.length, width, action });
		const selected = this.selected === index;
		const useMarker = selected && this.theme.getBgAnsi("selectedBg") === "\x1b[49m";
		const markerFits = useMarker && visibleWidth(action.label) + 2 <= width;
		const text = markerFits ? `❯ ${action.label}` : action.label;
		const label = this.theme.style(text, { fg: "text", bold: true, inverse: useMarker && !markerFits });
		const keyHint = hint && visibleWidth(text) + 1 + visibleWidth(hint) <= width
			? this.theme.style(hint, { fg: "accent", bold: true }) : "";
		const content = aligned(label, keyHint, width);
		return selected && !useMarker
			? bgSlot(this.theme, grokExtra(this.theme)?.welcomeSelectedBg, "selectedBg", content)
			: content;
	}

	private renderWide(width: number, height: number, hints: string[]) {
		const extra = grokExtra(this.theme);
		const boxWidth = Math.min(width - 6, 120);
		const boxX = Math.floor((width - boxWidth) / 2);
		const labelInset = 2 + visibleWidth(LOGO[0]) + 3;
		const menuX = boxX + 1 + labelInset;
		const menuWidth = boxWidth - labelInset - 4;
		const margin = " ".repeat(boxX);
		const edge = fgSlot(this.theme, extra?.welcomeBorder, "borderMuted", "│");
		const row = (s: string) => margin + edge + truncateToWidth(s, boxWidth - 2, "…", true) + edge;
		const border = (left: string, right: string) => margin + fgSlot(this.theme, extra?.welcomeBorder, "borderMuted", left + "─".repeat(boxWidth - 2) + right);
		if (this.notes.length > 0 && height >= 26) {
			for (let i = 0; i < Math.max(0, Math.floor((height - 24) / 3) - 1); i++) this.rows.push("");
			this.rows.push(border("╭", "╮"), row(""));
			const rightPane = [
				this.title,
				"",
				fgSlot(this.theme, extra?.accentTool, "muted", "Changelog", { dim: true }),
				"",
				...this.notes.slice(0, 3).map((note) =>
					fgSlot(this.theme, extra?.accentTool, "muted", truncateToWidth(` • ${note}`, menuWidth, "…")),
				),
			];
			for (let i = 0; i < LOGO.length; i++) {
				const logo = `  ${this.theme.fg("muted", LOGO[i])}   `;
				this.rows.push(row(logo + truncateToWidth(rightPane[i] ?? "", menuWidth, "…")));
			}
			this.rows.push(row(""));
			for (let i = 0; i < ACTIONS.length; i++) {
				this.rows.push(row(" ".repeat(labelInset) + this.menuRow(i, menuX, menuWidth, hints[i])));
			}
			this.rows.push(row(""), border("╰", "╯"));
			return;
		}
		for (let i = 0; i < Math.max(0, Math.floor((height - 19) / 3) - 1); i++) this.rows.push("");
		this.rows.push(border("╭", "╮"), row(""));
		const subtitle = this.theme.fg("muted", truncateToWidth(this.notes[0] ?? TIPS[0], menuWidth, "…"));
		const rightPane = [this.title, subtitle, ""];
		for (let i = 0; i < LOGO.length; i++) {
			const logo = `  ${this.theme.fg("muted", LOGO[i])}   `;
			if (i < rightPane.length) {
				this.rows.push(row(logo + truncateToWidth(rightPane[i], menuWidth, "…")));
			} else {
				const actionIndex = i - rightPane.length;
				this.rows.push(row(logo + this.menuRow(actionIndex, menuX, menuWidth, hints[actionIndex])));
			}
		}
		this.rows.push(row(""), border("╰", "╯"));
	}

	private renderStacked(width: number, height: number, room: number, hints: string[], info: { text: string; header?: boolean }[]) {
		const extra = grokExtra(this.theme);
		const menuWidth = Math.min(room, 50);
		const menuX = Math.floor((width - menuWidth) / 2);
		const pad = " ".repeat(menuX);
		let logo: readonly string[] = height >= 26 ? SMALL_LOGO : [];
		if (height >= 32) logo = LOGO;
		const showInfo = height >= 20;
		const spare = height - 10 - logo.length - ACTIONS.length - (showInfo ? info.length + 1 : 0);
		for (let i = 0; i < Math.max(0, Math.floor(spare / 3) - 1); i++) this.rows.push("");
		for (const line of logo) this.rows.push(" ".repeat(Math.floor((width - visibleWidth(line)) / 2)) + this.theme.fg("muted", line));
		this.rows.push("");
		for (const [i, hint] of hints.entries()) this.rows.push(pad + this.menuRow(i, menuX, menuWidth, hint));
		if (showInfo) {
			this.rows.push("");
			for (const item of info) {
				if (!item.text) {
					this.rows.push("");
					continue;
				}
				const clipped = truncateToWidth(item.text, menuWidth, "…");
				const styled = item.header
					? fgSlot(this.theme, extra?.accentTool, "muted", clipped, { dim: true })
					: fgSlot(this.theme, extra?.accentTool, "muted", clipped);
				this.rows.push(pad + styled);
			}
		}
	}

	renderTopbar(width: number): string {
		if (width < 1) return "";
		const inset = statusInset(width);
		const room = width - 2 * inset;
		const usage = !this.welcome ? (this.data.usage?.() ?? "") : "";
		let right = "";
		if (usage && room - visibleWidth(usage) >= 10) {
			right = this.theme.fg("text", usage);
		}
		const leftRoom = right ? room - visibleWidth(right) - 2 : room;
		const { label, counts } = formatLocation(this.data.location(), leftRoom);
		const coloredCounts = counts.replace(/\+\d+|−\d+/g, count =>
			this.theme.fg(count.startsWith("+") ? "toolDiffAdded" : "toolDiffRemoved", count),
		);
		const left = this.theme.fg(this.welcome ? "dim" : "accent", label) + coloredCounts;
		return right ? " ".repeat(inset) + aligned(left, right, room) : " ".repeat(inset) + left;
	}

	render(width: number): string[] {
		this.data.beforeRender?.();
		const height = this.tui.terminal.rows;
		const mode = this.tui.mode;
		const location = mode === "regular" ? this.data.location() : undefined;
		const dir = location?.directory ?? "";
		const branch = location?.branch ?? "";
		const diff = location?.diff ?? "";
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
		const theme = this.theme;
		if (location) {
			this.renderRegular(width, location, model);
			return rows;
		}
		if (!this.welcome || height < 14 || width < 16) return rows;

		const hints = [h0, h1, h2, h3];
		const items = this.notes.length ? this.notes : TIPS;
		const info = [
			{ text: this.notes.length ? "Changelog" : "Shortcuts", header: true },
			{ text: "" },
			...items.map(item => ({ text: `• ${item}` })),
		];
		if (width >= 90 && height >= 26) this.renderWide(width, height, hints);
		else this.renderStacked(width, height, width - 2 * statusInset(width), hints, info);
		return rows;
	}
}

function mountedRoot(tui: ViewportTUI): Component | undefined {
	// Pi exposes a layout setter. The fullscreen renderer's mounted roots identify the host layout.
	const roots = (tui as ViewportTUI & { getMountedRoots?(): readonly Component[] }).getMountedRoots?.();
	return roots?.length === 1 ? roots[0] : undefined;
}

function containsLayout(root: Component, layout: VStack): boolean {
	return root === layout || (root instanceof Container && root.children.some(child => containsLayout(child, layout)));
}

class TopbarLayout extends VStack {
	// Pi also renders without a viewport height for debug output and terminal handoff.
	override render(width: number): string[] {
		return this.children.flatMap(child => child.render(width));
	}
}

export function installTopbar(tui: TUI, header: SessionHeader) {
	const row: Component = {
		render: width => (tui.terminal.rows >= 14 ? ["", header.renderTopbar(width), ""] : [header.renderTopbar(width)]),
		invalidate() {},
	};
	let layout: { host: Component; fixed: VStack } | undefined;
	let disposed = false;

	function sync() {
		if (disposed || !isViewportTUI(tui)) return;
		const host = mountedRoot(tui);
		if (!host || (layout && containsLayout(host, layout.fixed))) return;
		if (host !== layout?.host) {
			layout?.fixed.removeChild(row);
			const fixed = new TopbarLayout([
				{ component: row, basis: "auto", shrink: 0 },
				{ component: host, basis: 0, grow: 1 },
			]);
			layout = { host, fixed };
		}
		tui.setLayoutRoot(layout.fixed);
	}

	function dispose() {
		disposed = true;
		if (!layout) return;
		const { host, fixed } = layout;
		layout = undefined;
		fixed.removeChild(row);
		if (!isViewportTUI(tui)) return;
		if (mountedRoot(tui) === fixed) tui.setLayoutRoot(host);
		else tui.requestRender();
	}

	sync();
	return { sync, dispose };
}
