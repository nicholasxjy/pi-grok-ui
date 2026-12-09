import { isAbsolute, relative, sep } from "node:path";
import type { ExtensionAPI, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	matchesKey,
	replaceControlCharacters,
	stripTerminalSequences,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { bgSlot, fgSlot, grokExtra } from "./palette.ts";

const scopes = { project: "Project", user: "User", temporary: "Temporary" } as const;
const filters = ["All", "Enabled", "Disabled"] as const;
type Scope = keyof typeof scopes;
type Command = ReturnType<ExtensionAPI["getCommands"]>[number];

export interface SkillBrowserCommands {
	enabled(name: string): boolean;
	toggle(name: string): void;
}

interface Skill {
	name: string;
	description: string;
	path: string;
	source: string;
	scope: Scope;
}

type Row = { scope: Scope; count: number } | { skill: Skill };

function cleanText(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text));
}

function projectPath(path: string, cwd: string): string {
	if (!path) return path;
	if (!isAbsolute(path)) {
		const normalized = path.split(sep).join("/");
		return normalized.startsWith("./") ? normalized : `./${normalized}`;
	}
	const local = relative(cwd, path);
	if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) return path;
	return `./${local.split(sep).join("/")}`;
}

function loadSkills(commands: Command[], cwd: string): Skill[] {
	return commands.filter(command => command.source === "skill").map(({ name, description, sourceInfo }) => ({
		name: name.replace(/^skill:/, ""),
		description: cleanText(description ?? ""),
		path: cleanText(sourceInfo.scope === "project" ? projectPath(sourceInfo.path, cwd) : sourceInfo.path),
		source: sourceInfo.origin === "package" ? cleanText(sourceInfo.source) : sourceInfo.scope === "project" ? "local" : sourceInfo.scope,
		scope: sourceInfo.scope,
	})).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

class SkillBrowser implements Component, Focusable {
	focused = false;
	readonly capturesViewportInput = true;
	private readonly input = new Input({ prompt: "" });
	private readonly expandedGroups = new Set<Scope>();
	private readonly expandedSkills = new Set<Skill>();
	private rows: Row[] = [];
	private filter: typeof filters[number] = "All";
	private selected = 0;
	private searching = false;
	private scrollLine = 0;
	private detailOffset = 0;
	private pageSize = 1;
	private selectedHeight = 1;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keys: KeybindingsManager;
	private readonly skills: Skill[];
	private readonly commands: SkillBrowserCommands | undefined;
	private readonly close: () => void;

	constructor(tui: TUI, theme: Theme, keys: KeybindingsManager, skills: Skill[], query: string, close: () => void, commands?: SkillBrowserCommands) {
		this.tui = tui;
		this.theme = theme;
		this.keys = keys;
		this.skills = skills;
		this.commands = commands;
		this.close = close;
		this.input.setValue(query);
		this.updateRows();
	}

	private updateRows() {
		const query = this.input.getValue().toLowerCase();
		this.rows = [];
		for (const scope of Object.keys(scopes) as Scope[]) {
			const nameMatches: Skill[] = [];
			const descriptionMatches: Skill[] = [];
			for (const skill of this.skills) {
				if (skill.scope !== scope) continue;
				if (this.filter !== "All" && this.commands?.enabled(skill.name) !== (this.filter === "Enabled")) continue;
				if (skill.name.toLowerCase().includes(query)) nameMatches.push(skill);
				else if (skill.description.toLowerCase().includes(query)) descriptionMatches.push(skill);
			}
			const count = nameMatches.length + descriptionMatches.length;
			if (!count) continue;
			this.rows.push({ scope, count });
			if (query || this.expandedGroups.has(scope)) {
				this.rows.push(...[...nameMatches, ...descriptionMatches].map(skill => ({ skill })));
			}
		}
	}

	private search(data: string) {
		const previous = this.input.getValue();
		// Pi emits bracketed paste as a single event. Keep pasted control sequences out of the input component.
		const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
		this.input.handleInput(paste ? `\x1b[200~${cleanText(paste[1])}\x1b[201~` : data);
		if (this.input.getValue() === previous) return;
		this.selected = this.scrollLine = this.detailOffset = 0;
		this.updateRows();
	}

	private move(delta: number) {
		this.selected = Math.max(0, Math.min(this.selected + delta, this.rows.length - 1));
		this.detailOffset = 0;
	}

	private page(direction: -1 | 1) {
		const lastDetailPage = Math.max(0, this.selectedHeight - this.pageSize);
		if ((direction > 0 && this.detailOffset < lastDetailPage) || (direction < 0 && this.detailOffset > 0)) {
			this.detailOffset = Math.max(0, Math.min(this.detailOffset + direction * this.pageSize, lastDetailPage));
		} else {
			this.move(direction * this.pageSize);
		}
	}

	private expand(open?: boolean) {
		const row = this.rows[this.selected];
		if (!row || this.input.getValue()) return;
		if ("skill" in row) {
			if (open ?? !this.expandedSkills.has(row.skill)) this.expandedSkills.add(row.skill);
			else this.expandedSkills.delete(row.skill);
		} else {
			if (open ?? !this.expandedGroups.has(row.scope)) this.expandedGroups.add(row.scope);
			else this.expandedGroups.delete(row.scope);
			this.updateRows();
		}
		this.detailOffset = 0;
	}

	private refreshSelection() {
		const previous = this.rows[this.selected];
		this.updateRows();
		const index = previous && this.rows.findIndex(row => "skill" in previous
			? "skill" in row && row.skill === previous.skill
			: "scope" in row && row.scope === previous.scope);
		if (index !== undefined && index >= 0) this.selected = index;
		else this.move(0);
	}

	private toggle() {
		const row = this.rows[this.selected];
		if (!row) return;
		if ("scope" in row) this.expand();
		else if (this.commands) {
			this.commands.toggle(row.skill.name);
			this.refreshSelection();
		}
	}

	handleInput(data: string) {
		const cancel = this.keys.matches(data, "tui.select.cancel");
		const confirm = this.keys.matches(data, "tui.select.confirm");
		const up = this.keys.matches(data, "tui.select.up");
		const down = this.keys.matches(data, "tui.select.down");
		const pageUp = this.keys.matches(data, "tui.select.pageUp");
		const pageDown = this.keys.matches(data, "tui.select.pageDown");
		if (this.searching) {
			if (cancel || confirm || up || down || pageUp || pageDown) this.searching = false;
			else this.search(data);
		} else if (cancel) {
			this.close();
			return;
		} else if (up || matchesKey(data, "k")) {
			this.move(-1);
		} else if (down || matchesKey(data, "j")) {
			this.move(1);
		} else if (pageUp || pageDown) {
			this.page(pageUp ? -1 : 1);
		} else if (matchesKey(data, "space")) {
			this.toggle();
		} else if (this.commands && matchesKey(data, "f")) {
			this.filter = filters[(filters.indexOf(this.filter) + 1) % filters.length];
			this.refreshSelection();
		} else if (confirm) {
			this.expand();
		} else if (matchesKey(data, "right") || matchesKey(data, "e")) {
			this.expand(true);
		} else if (matchesKey(data, "left") || matchesKey(data, "shift+e")) {
			this.expand(false);
		} else if (matchesKey(data, "/") || matchesKey(data, "i")) {
			this.searching = true;
		}
		this.tui.requestRender();
	}

	invalidate() {
		this.input.invalidate();
	}

	private renderRow(row: Row, width: number, selected: boolean): string[] {
		const { theme } = this;
		const extra = grokExtra(theme);
		const query = this.input.getValue();
		let prefix = "";
		let expanded: boolean;
		let label: string;
		let source = "";
		let disabled = false;
		const details: { value: string; path?: boolean }[] = [];
		if ("skill" in row) {
			const { skill } = row;
			prefix = "  ";
			expanded = Boolean(query) || this.expandedSkills.has(skill);
			label = cleanText(skill.name);
			source = `(${skill.source})`;
			disabled = this.commands?.enabled(skill.name) === false;
			if (expanded) {
				if (skill.description) details.push({ value: skill.description });
				if (skill.path) details.push({ value: skill.path, path: true });
			}
		} else {
			expanded = Boolean(query) || this.expandedGroups.has(row.scope);
			label = `${scopes[row.scope]} (${row.count} ${row.count === 1 ? "skill" : "skills"})`;
		}
		const badge = disabled ? " [disabled]" : "";
		const badgeWidth = visibleWidth(badge);
		const showBadge = badgeWidth + 8 <= width;
		const sourceWidth = visibleWidth(source);
		const showSource = sourceWidth > 0 && sourceWidth + (showBadge ? badgeWidth : 0) + 12 <= width;
		const labelWidth = width - (showSource ? sourceWidth + 1 : 0) - (showBadge ? badgeWidth : 0);
		const marker = theme.fg("dim", prefix + (expanded ? "⌄ " : "› "));
		const title = marker + theme.style(label, { fg: disabled ? "muted" : "text", bold: selected });
		const heading = truncateToWidth(title, labelWidth, "…", true)
			+ (showBadge ? theme.fg("muted", badge) : "")
			+ (showSource ? theme.fg("muted", ` ${source}`) : "");
		const indent = Math.min(4, Math.max(0, width - 2));
		const lines = details.flatMap(({ value, path }) => {
			const room = width - indent;
			const field = path && room >= 20 ? "path         " : path && room >= 7 ? "path " : "";
			const content = path && !field ? `path ${value}` : value;
			return wrapTextWithAnsi(content, room - field.length).map((line, index) => {
				const lead = " ".repeat(indent) + (index === 0 ? field : " ".repeat(field.length));
				const clipped = truncateToWidth(line, room - field.length, "");
				return theme.fg("muted", lead) + (path ? fgSlot(theme, extra?.accentTool, "toolOutput", clipped) : theme.fg("muted", clipped));
			});
		});
		if (!selected) return [heading, ...lines];
		return [heading, ...lines].map(line => bgSlot(theme, extra?.bgHighlight, "selectedBg", truncateToWidth(line, width, "", true)));
	}

	private renderList(width: number, height: number) {
		this.pageSize = Math.max(1, height);
		let selectedStart = 0;
		this.selectedHeight = 1;
		const lines: string[] = [];
		for (const [index, row] of this.rows.entries()) {
			const rowLines = this.renderRow(row, width, index === this.selected && !this.searching);
			if (index === this.selected) {
				selectedStart = lines.length;
				this.selectedHeight = rowLines.length;
			}
			lines.push(...rowLines);
		}
		if (!lines.length) {
			const message = this.skills.length || this.input.getValue() ? "No matches" : "No skills loaded";
			lines.push(this.theme.fg("muted", truncateToWidth(message, width, "…")));
		}
		this.detailOffset = Math.min(this.detailOffset, Math.max(0, this.selectedHeight - height));
		const visibleStart = selectedStart + this.detailOffset;
		const visibleEnd = selectedStart + this.selectedHeight;
		const maxScroll = Math.max(0, lines.length - height);
		this.scrollLine = Math.min(maxScroll, visibleStart, Math.max(this.scrollLine, Math.min(visibleStart, visibleEnd - height)));
		const thumb = maxScroll ? Math.round(this.scrollLine * (height - 1) / maxScroll) : -1;
		return { lines: lines.slice(this.scrollLine, this.scrollLine + height), thumb };
	}

	private renderFooter(width: number, separate: boolean): string[] {
		if (this.searching) return [""];
		const { theme } = this;
		const hint = (key: string, label: string) => theme.bold(theme.fg("accent", key)) + theme.fg("muted", ` ${label}`);
		const actions: string[] = [];
		const row = this.rows[this.selected];
		if (row) {
			if ("scope" in row && !this.input.getValue()) {
				actions.push(hint("Space", this.expandedGroups.has(row.scope) ? "collapse" : "expand"));
			} else if ("skill" in row && this.commands) {
				actions.push(hint("Space", `${this.commands.enabled(row.skill.name) ? "disable" : "enable"} (session)`));
			}
		}
		if (this.commands) actions.push(hint("f", "filter"));
		const cancel = this.keys.getKeys("tui.select.cancel")[0]?.replace(/^escape$/, "Esc");
		const close = cancel ? hint(cancel, "close") : "";
		const divider = theme.fg("dim", "  |  ");
		const inline = [...actions, close].filter(Boolean).join(divider);
		const rows = [inline];
		if (close && visibleWidth(inline) > width) {
			rows[0] = close;
			if (separate && actions.length) {
				const actionLine = actions.join(divider);
				if (actions.length > 1 && visibleWidth(actionLine) > width) {
					rows[0] = actions[0];
					rows.push(actions[1] + divider + close);
				} else {
					rows.unshift(actionLine);
				}
			}
		}
		return rows.map(row => {
			const line = truncateToWidth(row, width, "…");
			return " ".repeat(Math.floor((width - visibleWidth(line)) / 2)) + line;
		});
	}

	render(width: number): string[] {
		if (width < 1) return [];
		const terminalRows = this.tui.terminal.rows;
		const height = Math.max(1, terminalRows >= 18 ? terminalRows - 9 : terminalRows);
		const border = width >= 6 && height >= 8;
		const padding = width >= 16 ? 2 : 0;
		const innerWidth = width - (border ? 2 + 2 * padding : 0);
		const { theme } = this;
		const base = grokExtra(theme)?.bgBase;
		const frame = (text: string) => theme.fg("dim", text);
		const fill = (text: string) => bgSlot(theme, base, "customMessageBg", text);
		const text = (value: string) => truncateToWidth(value, innerWidth, "…", true);
		const side = (value: string, thumb = false) => {
			const line = text(value);
			if (!border) return fill(line);
			const pad = " ".repeat(padding);
			return fill(frame("│") + pad + line + pad + (thumb ? theme.fg("scrollbarThumb", "┃") : frame("│")));
		};
		const title = theme.bold(theme.fg("accent", "Skills"));
		const query = this.input.getValue();
		const filter = this.commands ? theme.bold(theme.fg("dim", "f")) + theme.fg("dim", ` filter: ${this.filter}`) : "";
		const filterWidth = visibleWidth(filter);
		const filterInSearch = filterWidth > 0 && filterWidth + Math.max(13, 12 + visibleWidth(query)) <= innerWidth;
		const titleLine = filterWidth > 0 && !filterInSearch && filterWidth + 8 <= innerWidth
			? truncateToWidth(title, innerWidth - filterWidth, "", true) + filter
			: title;
		const searchWidth = innerWidth - (filterInSearch ? filterWidth + 2 : 0);
		const searchLabel = (query || this.searching) && searchWidth >= 10 ? " search: " : "";
		this.input.focused = this.focused && this.searching;
		const search = theme.fg("dim", searchLabel) + (this.searching
			? this.input.render(searchWidth - searchLabel.length)[0]
			: query || theme.fg("dim", " / to search"));
		const searchLine = filterInSearch ? truncateToWidth(search, searchWidth, "…", true) + "  " + filter : search;
		const footer = this.renderFooter(innerWidth, border && height >= 9);
		if (height === 1) return [side(this.searching ? searchLine : titleLine)];
		if (height === 2) return [side(searchLine), side(footer[0])];
		const listHeight = height - (border ? 6 : 2) - footer.length;
		const list = this.renderList(innerWidth, listHeight);
		const body = Array.from({ length: listHeight }, (_, index) => side(list.lines[index] ?? "", index === list.thumb));
		const footerLines = footer.map(line => side(line));
		if (!border) return [side(titleLine), side(searchLine), ...body, ...footerLines];
		const horizontal = "─".repeat(width - 2);
		const top = fill(frame(`┌${horizontal}┐`));
		const separator = fill(frame(`│${horizontal}│`));
		const bottom = fill(frame(`└${horizontal}┘`));
		return [top, side(titleLine), separator, side(searchLine), separator, ...body, ...footerLines, bottom];
	}
}

export function installSkillBrowser(pi: ExtensionAPI, skillCommands?: SkillBrowserCommands): void {
	// Pi resolves duplicate registrations and exposes each extension under its own invocation name.
	pi.registerCommand("skills", {
		description: "Browse loaded skills",
		async handler(args, ctx) {
			if (ctx.mode !== "tui") return;
			const skills = loadSkills(pi.getCommands(), ctx.cwd);
			const query = cleanText(args).trim();
			const controls = skillCommands && pi.getSettings().enableSkillCommands !== false ? skillCommands : undefined;
			await ctx.ui.custom<void>((tui, theme, keys, done) => new SkillBrowser(tui, theme, keys, skills, query, done, controls), {
				overlay: true,
				overlayOptions: { width: "65%", minWidth: 40, anchor: "top-center", row: 3, margin: { left: 1, right: 1 } },
			});
		},
	});
}
