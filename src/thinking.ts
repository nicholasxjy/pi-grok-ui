import type { AssistantMessage, AssistantMessageEvent, UserMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, BashExecutionComponent, keyText, SkillInvocationMessageComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Container, type Color, type DefaultTextStyle, foregroundAnsi, Markdown, type MarkdownTheme, MouseRegion, Spacer, Text, matchesKey, mixColors, parseColor, sliceByColumn, stripTerminalSequences, type TerminalColorMode, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { activityPalette, activityPhase, THINKING_RAIL, toolActivityColor, ToolRailAnimation } from "./activity-rail.ts";
import { PromptSources } from "./prompt-source.ts";
import { decorateUserPrompt, localTime, type PromptOptions, setPromptExpanded } from "./user-prompt.ts";
import type { installSkillCommands } from "./skill-commands.ts";
import { decorateSkill, skillArgumentRows } from "./skill.ts";
import { alignNotice, alignPluginRecord, isPluginRecord } from "./plugin-output.ts";
import { fgAnsiFor, fgSlot, grokExtra } from "./palette.ts";
import { highlightCommand } from "./shell-highlight.ts";
import { paintPendingToolLine, singleLine, terminalText, toolRowLayout } from "./tools.ts";

interface MarkdownInternals {
	theme: MarkdownTheme;
	defaultTextStyle?: DefaultTextStyle;
	paddingX: number;
	render(width: number): readonly string[];
	invalidate(): void;
}

function mdInternals(md: Markdown): MarkdownInternals {
	return md as unknown as MarkdownInternals;
}

function mouseRegionChild(region: MouseRegion): Component | undefined {
	return (region as unknown as { child?: Component }).child;
}

const TIMING_ENTRY = "pi-grok-ui:thinking-duration";
const ASSISTANT_PAD_X = 5;
const THINKING_PREVIEW_LINES = 3;
type Durations = Record<number, number>;

// Pi groups consecutive thinking chunks into a single interactive region.
function* thinkingRuns(message: AssistantMessage, times?: Durations, starts?: ReadonlyMap<number, number>) {
	let visibleBlocks = 0;
	for (let i = 0; i < message.content.length;) {
		const content = message.content[i];
		if (content.type !== "thinking") {
			if (content.type === "text" && content.text.trim()) visibleBlocks++;
			i++;
			continue;
		}
		const start = i;
		let ms: number | undefined;
		let hasText = false;
		let active = false;
		for (; i < message.content.length; i++) {
			const part = message.content[i];
			if (part.type !== "thinking") break;
			hasText ||= Boolean(part.thinking.trim());
			active ||= starts?.has(i) === true;
			const time = times?.[i];
			if (typeof time === "number" && Number.isFinite(time) && time >= 0) ms = (ms ?? 0) + time;
		}
		yield { active, hasText, ms, start, visibleBlocks };
		if (hasText) visibleBlocks++;
	}
}

class ThinkingBlock implements Component {
	private body?: Component;
	private pad = 0;
	private expanded = false;
	private cache?: {
		width: number;
		phase: number;
		open: boolean;
		selected: boolean;
		minimal: boolean;
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		bodyLines: readonly string[] | undefined;
		rows: string[];
	};
	private active = false;
	private ms?: number;

	private readonly theme: Theme;
	private readonly tui: TUI;
	private hidden: boolean;
	private readonly isSelected: () => boolean;

	constructor(theme: Theme, tui: TUI, hidden: boolean, isSelected: () => boolean) {
		this.theme = theme;
		this.tui = tui;
		this.hidden = hidden;
		this.isSelected = isSelected;
	}

	update(body: Component | undefined, pad: number, active: boolean, ms: number | undefined) {
		if (this.body === body && this.pad === pad && this.active === active && this.ms === ms) return;
		if (this.active && !active) this.expanded = false;
		this.body = body;
		this.pad = pad;
		this.active = active;
		this.ms = ms;
		this.cache = undefined;
	}

	private get open() {
		return this.expanded || (this.active && !this.hidden);
	}

	setHidden(hidden: boolean) {
		this.hidden = hidden;
		this.setExpanded(!hidden && !this.active);
	}

	setExpanded(expanded = !this.expanded) {
		this.expanded = expanded;
		this.cache = undefined;
		this.tui.requestRender();
	}

	showSelection(width: number) {
		return width >= 12 && this.tui.mode === "fullscreen" && this.isSelected();
	}

	private accent(glyph: string, phase: number, row = 0): string {
		const extra = grokExtra(this.theme);
		if (phase < 0) {
			return this.open ? fgSlot(this.theme, extra?.accentTool, "muted", glyph) : this.theme.fg("muted", glyph);
		}
		const palette = activityPalette(this.theme, "thinking");
		const step = (phase + 2 * row) % 32;
		return `${palette[step]}${glyph}\x1b[39m`;
	}

	invalidate() { this.cache = undefined; this.body?.invalidate(); }

	render(width: number): readonly string[] {
		if (width < 1) return [];
		const minimal = this.tui.mode === "regular";
		const open = this.open;
		const selected = this.showSelection(width);
		const phase = this.active && open && !minimal ? activityPhase() : -1;
		const themeName = this.theme.name;
		const colorMode = this.theme.getColorMode();
		const themeColors = this.theme.colors;
		const extra = grokExtra(this.theme);
		const margin = !minimal && width >= 12 ? "  " : "";
		const desiredRailWidth = minimal ? 2 : 3;
		const railWidth = width > margin.length + 3 ? desiredRailWidth : 0;
		const room = width - margin.length - railWidth - (margin ? 4 : 0);
		if (this.cache && (this.cache.themeName !== themeName || this.cache.colorMode !== colorMode || this.cache.themeColors !== themeColors)) {
			this.body?.invalidate();
		}
		const bodyLines = open ? this.body?.render(room + 2 * this.pad) : undefined;
		if (
			this.cache &&
			this.cache.width === width &&
			this.cache.phase === phase &&
			this.cache.open === open &&
			this.cache.selected === selected &&
			this.cache.minimal === minimal &&
			this.cache.themeName === themeName &&
			this.cache.colorMode === colorMode &&
			this.cache.themeColors === themeColors &&
			this.cache.bodyLines === bodyLines
		) {
			return this.cache.rows;
		}
		const { theme } = this;
		const labelText = this.active ? "Thinking…" : "Thought";
		const label = minimal
			? theme.style(labelText, { bold: true, dim: true })
			: theme.style(labelText, { fg: selected ? "text" : "muted", bold: true });
		const detail = !this.active && this.ms !== undefined ? ` for ${(this.ms / 1000).toFixed(1)}s` : "";
		const diamond = minimal
			? (this.active ? fgSlot(theme, extra && THINKING_RAIL, "dim", "◆") : "◆")
			: this.accent("◆", phase);
		const header = diamond + " " + label + (minimal ? theme.style(detail, { dim: true }) : theme.fg("muted", detail));
		let lines = [header];
		if (bodyLines?.length) {
			let body = bodyLines;
			if (!minimal) lines.push("");
			if (this.active && !this.expanded && body.length > THINKING_PREVIEW_LINES) {
				lines.push(theme.fg("muted", "…"));
				body = body.slice(-THINKING_PREVIEW_LINES);
			}
			lines = lines.concat(body.map(line => sliceByColumn(line, this.pad, room, true)));
		}
		const settledRail = fgSlot(theme, extra && THINKING_RAIL, "dim", "┃", { dim: minimal });
		const rows = lines.map((line, index) => {
			if (minimal) {
				if (index === 0) return truncateToWidth(line, width);
				// Bold and inline emphasis close SGR 2 and 3 inside nested Markdown spans.
				const body = truncateToWidth(line, room).replace(/\x1b\[(0?|22|23)m/g, "$&\x1b[2;3m");
				return (railWidth ? `${settledRail} ` : "") + theme.style(body, { dim: true, italic: true });
			}
			const rail = open ? (phase < 0 ? settledRail : this.accent("┃", phase, index)) + "  " : "   ";
			const content = (railWidth ? rail : "") + truncateToWidth(line, room);
			if (!selected) return margin + content;
			const side = theme.fg("border", "│");
			return ` ${side}${content}${" ".repeat(width - 4 - visibleWidth(content))}${side}`;
		});
		if (selected) {
			const gap = " ".repeat(width - 4);
			rows.unshift(" " + theme.fg("border", `┌${gap}┐`));
			rows.push(" " + theme.fg("border", `└${gap}┘`));
		}
		this.cache = { width, phase, open, selected, minimal, themeName, colorMode, themeColors, bodyLines, rows };
		return rows;
	}
}

// ANSI application commands survive Pi's Markdown wrapping without occupying cells.
// Only codeBlockBorder emits these markers. Strip them before returning any rows to the TUI.
const codeBorderStart = /\x1b_pi-grok-ui:code-border;([A-Za-z0-9+/=]*)\x1b\\/;
const codeBorderEnd = "\x1b_pi-grok-ui:code-border-end\x1b\\";

function createAssistantMarkdownTheme(base: MarkdownTheme, theme: Theme, minimalThinking?: () => boolean): MarkdownTheme {
	return {
		...base,
		get codeBlockIndent() {
			return grokExtra(theme) ? "" : (base.codeBlockIndent ?? "  ");
		},
		codeBlockBorder(text) {
			const styled = base.codeBlockBorder(text);
			if (!grokExtra(theme)) return styled;
			const label = Buffer.from(text.slice(3).trim()).toString("base64");
			return `\x1b_pi-grok-ui:code-border;${label}\x1b\\${styled}${codeBorderEnd}`;
		},
		heading(text) {
			const extra = grokExtra(theme);
			if (!extra) return base.heading(text);
			const isH1 = text.includes("\x1b[4m");
			const clean = text.replace(/\x1b\[(?:4|24)m/g, "");
			return fgSlot(theme, isH1 ? extra.mdH1 : extra.mdH2, "mdHeading", clean, { bold: true });
		},
		link(text) {
			const extra = grokExtra(theme);
			if (!extra) return theme.style(text, { fg: "mdLink", underline: true });
			const mdTextAnsi = fgAnsiFor(theme, extra.mdText, "text");
			if (minimalThinking?.()) return `\x1b[34m${text.replaceAll(mdTextAnsi, "\x1b[34m")}\x1b[39m`;
			const linkAnsi = theme.getFgAnsi("mdLink");
			const recolored = mdTextAnsi && mdTextAnsi !== linkAnsi ? text.replaceAll(mdTextAnsi, linkAnsi) : text;
			return theme.style(recolored, { fg: "mdLink", underline: true });
		},
		code(text) {
			if (minimalThinking && !grokExtra(theme)) return base.code(text);
			if (minimalThinking?.()) return theme.bold(`\x1b[36m${text}\x1b[39m`);
			return theme.style(text, { fg: "mdCode", bold: true });
		},
		quote(text) {
			if (!grokExtra(theme)) return base.quote(text);
			const clean = text.replace(/\x1b\[(?:3|23)m/g, "");
			return theme.fg("mdQuote", clean);
		},
		quoteBorder: (text) => theme.style(text, { fg: "mdQuoteBorder", dim: true }),
		hr: (text) => (grokExtra(theme) ? theme.fg("mdHr", "───") : base.hr(text)),
		listBullet(text) {
			if (!grokExtra(theme)) return base.listBullet(text);
			return theme.fg("mdListBullet", text.replace(/^[-+*](?=\s)/, "•"));
		},
	};
}

// Grok renders the same Markdown in thoughts, with its foreground colors blended
// 70% toward the Markdown ink from the canvas. Blend before terminal quantization.
function thinkingInks(theme: Theme, minimal: boolean) {
	const extra = grokExtra(theme)!;
	const canvas = parseColor(extra.bgBase);
	const mode = theme.getColorMode();
	const replacements = new Map<string, string>();
	const add = (color: Color) => {
		const source = foregroundAnsi(color, mode);
		const target = minimal ? "\x1b[39m" : foregroundAnsi(mixColors(canvas, color, 0.7, "srgb"), mode);
		replacements.set(fgSgrPayload(source), fgSgrPayload(target));
	};
	for (const color of Object.values(theme.colors)) add(color);
	for (const hex of [extra.mdH1, extra.mdH2, extra.mdH3, extra.mdText]) add(parseColor(hex));
	// Section footers retain the UI's dim color. Minimal mode uses the terminal canvas.
	if (minimal) replacements.set(fgSgrPayload(theme.getBgAnsi("toolPendingBg")), "49");
	else replacements.delete(fgSgrPayload(theme.getFgAnsi("dim")));
	return (line: string) => line.replace(/\x1b\[[\d;]*m/g, sgr =>
		sgr.replace(/\b(?:38|48);(?:2;\d+;\d+;\d+|5;\d+)(?=[;m])/g, color => replacements.get(color) ?? color));
}

function fgSgrPayload(ansi: string): string {
	const match = /^\x1b\[([\d;]*)m$/.exec(ansi);
	return match ? match[1] : "";
}

function isRealH3HeadingStart(line: string, h2Sgr: string): boolean {
	if (!h2Sgr) return false;
	let fg = "";
	let bold = false;
	let i = 0;
	const len = line.length;
	while (i < len) {
		if (line.charCodeAt(i) === 0x1b) {
			const next = line.charCodeAt(i + 1);
			if (next === 93 /* ] */ || next === 95 /* _ */) {
				const bel = line.indexOf("\x07", i + 2);
				const st = line.indexOf("\x1b\\", i + 2);
				i = bel !== -1 && (st === -1 || bel < st) ? bel + 1 : st !== -1 ? st + 2 : len;
				continue;
			}
			if (next === 91 /* [ */) {
				let j = i + 2;
				while (j < len && !(line.charCodeAt(j) >= 0x40 && line.charCodeAt(j) <= 0x7e)) j++;
				if (j < len && line.charCodeAt(j) === 109 /* m */) {
					const params = line.slice(i + 2, j);
					if (params === "" || params === "0") {
						fg = "";
						bold = false;
					} else {
						const parts = params.split(";");
						for (let p = 0; p < parts.length;) {
							const code = Number.parseInt(parts[p], 10);
							if (code === 38) {
								if (parts[p + 1] === "5" && parts[p + 2] !== undefined) {
									fg = `38;5;${parts[p + 2]}`;
									p += 3;
									continue;
								}
								if (parts[p + 1] === "2" && parts[p + 4] !== undefined) {
									fg = `38;2;${parts[p + 2]};${parts[p + 3]};${parts[p + 4]}`;
									p += 5;
									continue;
								}
							} else if (code === 48) {
								if (parts[p + 1] === "5" && parts[p + 2] !== undefined) {
									p += 3;
									continue;
								}
								if (parts[p + 1] === "2" && parts[p + 4] !== undefined) {
									p += 5;
									continue;
								}
							}
							if (code === 0) {
								fg = "";
								bold = false;
							} else if (code === 1) {
								bold = true;
							} else if (code === 21 || code === 22) {
								bold = false;
							} else if (code === 39) {
								fg = "";
							} else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
								fg = String(code);
							}
							p++;
						}
					}
				}
				i = Math.min(len, j + 1);
				continue;
			}
			i = Math.min(len, i + 2);
			continue;
		}
		if (line.charCodeAt(i) === 32) {
			i++;
			continue;
		}
		return line.startsWith("###", i) && bold && fg === h2Sgr;
	}
	return false;
}

function recolorH3Heading(line: string, h2Sgr: string, h3Sgr: string): string {
	let out = "";
	let flushStart = 0;
	let i = 0;
	let inOsc8 = false;
	let inUnderline = false;
	let nextBel = -2;
	let nextSt = -2;
	const len = line.length;
	while (i < len) {
		const esc = line.indexOf("\x1b", i);
		if (esc < 0) break;
		const next = line.charCodeAt(esc + 1);
		if (next === 93 /* ] */ || next === 95 /* _ */) {
			if (nextBel !== -1 && nextBel < esc + 2) nextBel = line.indexOf("\x07", esc + 2);
			if (nextSt !== -1 && nextSt < esc + 2) nextSt = line.indexOf("\x1b\\", esc + 2);
			const belValid = nextBel !== -1;
			const stValid = nextSt !== -1;
			const useBel = belValid && (!stValid || nextBel < nextSt);
			const end = useBel ? nextBel + 1 : stValid ? nextSt + 2 : len;
			const termLen = useBel ? 1 : stValid ? 2 : 0;
			if (next === 93 && line.startsWith("]8;", esc + 1)) {
				const semi = line.indexOf(";", esc + 4);
				if (semi !== -1 && semi < end) {
					inOsc8 = end - termLen > semi + 1;
				}
			}
			i = end;
			continue;
		}
		if (next === 91 /* [ */) {
			let j = esc + 2;
			while (j < len && !(line.charCodeAt(j) >= 0x40 && line.charCodeAt(j) <= 0x7e)) j++;
			if (j < len && line.charCodeAt(j) === 109 /* m */) {
				const params = line.slice(esc + 2, j);
				if (params === "" || params === "0") {
					inUnderline = false;
				} else {
					const parts = params.split(";");
					const tokens: string[] = [];
					let matchedH2 = false;
					for (let p = 0; p < parts.length;) {
						const code = Number.parseInt(parts[p], 10);
						if (code === 38) {
							if (parts[p + 1] === "5" && parts[p + 2] !== undefined) {
								const tok = `38;5;${parts[p + 2]}`;
								if (tok === h2Sgr) matchedH2 = true;
								tokens.push(tok);
								p += 3;
								continue;
							}
							if (parts[p + 1] === "2" && parts[p + 4] !== undefined) {
								const tok = `38;2;${parts[p + 2]};${parts[p + 3]};${parts[p + 4]}`;
								if (tok === h2Sgr) matchedH2 = true;
								tokens.push(tok);
								p += 5;
								continue;
							}
						} else if (code === 48) {
							if (parts[p + 1] === "5" && parts[p + 2] !== undefined) {
								tokens.push(`48;5;${parts[p + 2]}`);
								p += 3;
								continue;
							}
							if (parts[p + 1] === "2" && parts[p + 4] !== undefined) {
								tokens.push(`48;2;${parts[p + 2]};${parts[p + 3]};${parts[p + 4]}`);
								p += 5;
								continue;
							}
						}
						if (code === 0 || Number.isNaN(code) && parts[p] === "") inUnderline = false;
						else if (code === 4) inUnderline = true;
						else if (code === 24) inUnderline = false;
						if (parts[p] === h2Sgr) matchedH2 = true;
						tokens.push(parts[p]);
						p++;
					}
					if (matchedH2 && !inOsc8 && !inUnderline && !line.startsWith("\x1b[4m", j + 1)) {
						const rebuilt = tokens.map((tok) => (tok === h2Sgr ? h3Sgr : tok)).join(";");
						out += line.slice(flushStart, esc) + `\x1b[${rebuilt}m`;
						flushStart = j + 1;
					}
				}
			}
			i = Math.min(len, j + 1);
			continue;
		}
		i = Math.min(len, esc + 2);
	}
	if (flushStart === 0) return line;
	return flushStart < len ? out + line.slice(flushStart) : out;
}

function stripH3Prefix(line: string): string {
	let i = 0;
	const len = line.length;
	while (i < len) {
		if (line.charCodeAt(i) === 0x1b) {
			const next = line.charCodeAt(i + 1);
			if (next === 93 || next === 95) {
				const bel = line.indexOf("\x07", i + 2);
				const st = line.indexOf("\x1b\\", i + 2);
				i = bel !== -1 && (st === -1 || bel < st) ? bel + 1 : st !== -1 ? st + 2 : len;
				continue;
			}
			if (next === 91) {
				let j = i + 2;
				while (j < len && !(line.charCodeAt(j) >= 0x40 && line.charCodeAt(j) <= 0x7e)) j++;
				i = Math.min(len, j + 1);
				continue;
			}
			i = Math.min(len, i + 2);
			continue;
		}
		if (line.charCodeAt(i) === 32) {
			i++;
			continue;
		}
		if (line.startsWith("###", i)) {
			let end = i + 3;
			while (end < len && line.charCodeAt(end) === 35 /* # */) end++;
			if (end < len && line.charCodeAt(end) === 32) end++;
			return line.slice(0, i) + line.slice(end);
		}
		break;
	}
	return line;
}

function appendFirstLineClock(line: string, clock: string, width: number, rightPad: number, theme: Theme): string {
	const rightEdge = width - rightPad;
	if (!clock || rightEdge < 10) return line;
	const stripped = line.includes("\x1b") ? stripTerminalSequences(line) : line;
	const trimmedText = stripped.trimEnd();
	if (!trimmedText || trimmedText.trimStart().startsWith("┌")) return line;
	const contentWidth = visibleWidth(trimmedText);
	if (contentWidth + 2 + clock.length > rightEdge) return line;
	const trimmedLine = trimmedText.length === stripped.length ? line : sliceByColumn(line, 0, contentWidth, true);
	const gap = " ".repeat(rightEdge - contentWidth - clock.length);
	return `${trimmedLine}\x1b[22;23;24;39m${gap}${theme.fg("muted", clock)}`;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function collectBorderColumns(stripped: string): Set<number> {
	const cols = new Set<number>();
	let col = 0;
	for (const { segment } of graphemes.segment(stripped)) {
		if (segment === "┌" || segment === "┬" || segment === "┐") cols.add(col);
		col += visibleWidth(segment);
	}
	return cols;
}

function styleTableCellBorders(line: string, borderCols: ReadonlySet<number>, styledBar: string): string {
	const len = line.length;
	let out = "";
	let flushStart = 0;
	let col = 0;
	let i = 0;
	let segments: Intl.Segments | undefined;
	while (i < len) {
		if (line.charCodeAt(i) === 0x1b) {
			const next = line.charCodeAt(i + 1);
			if (next === 91 /* [ */) {
				let j = i + 2;
				while (j < len && !(line.charCodeAt(j) >= 0x40 && line.charCodeAt(j) <= 0x7e)) j++;
				i = Math.min(len, j + 1);
				continue;
			}
			if (next === 93 /* ] */ || next === 95 /* _ */ || next === 80 /* P */) {
				const bel = line.indexOf("\x07", i + 2);
				const st = line.indexOf("\x1b\\", i + 2);
				i = bel !== -1 && (st === -1 || bel < st) ? bel + 1 : st !== -1 ? st + 2 : len;
				continue;
			}
			i = Math.min(len, i + 2);
			continue;
		}
		const code = line.charCodeAt(i);
		if (code === 0x2502 /* │ */ && borderCols.has(col)) {
			out += line.slice(flushStart, i) + styledBar;
			i += 1;
			flushStart = i;
			col += 1;
			continue;
		}
		if (code >= 0x20 && code <= 0x7e) {
			const next = i + 1 < len ? line.charCodeAt(i + 1) : 0x20;
			if ((next >= 0x20 && next <= 0x7e) || next === 0x1b) {
				col += 1;
				i += 1;
				continue;
			}
		}
		segments ??= graphemes.segment(line);
		const seg = segments.containing(i);
		const g = seg?.segment ?? line[i];
		const gEnd = seg ? seg.index + g.length : i + g.length;
		col += visibleWidth(g);
		i = gEnd;
	}
	if (flushStart === 0) return line;
	return flushStart < len ? out + line.slice(flushStart) : out;
}

function paintCodeLine(line: string, leftPad: number, width: number, bgAnsi: string, textFg = "", codeBlockFg = "", fitContent = false): string {
	const rightPad = !fitContent && width >= leftPad + 12 ? 4 : 0;
	const boxEnd = fitContent ? visibleWidth(stripTerminalSequences(line).trimEnd()) : width - rightPad;
	if (boxEnd <= leftPad) return line;
	const plainLen = visibleWidth(line);
	if (plainLen <= leftPad) return line;
	const prefix = sliceByColumn(line, 0, leftPad, true);
	const body = sliceByColumn(line, leftPad, Math.max(0, boxEnd - leftPad), true);
	const bodyWidth = visibleWidth(body);
	const fill = " ".repeat(Math.max(0, boxEnd - leftPad - bodyWidth));
	let paintedBody = body;
	if (paintedBody.includes("\x1b")) {
		if (textFg && codeBlockFg && textFg !== codeBlockFg && paintedBody.includes(textFg)) {
			paintedBody = paintedBody.replaceAll(textFg, codeBlockFg);
		}
		if (paintedBody.includes("\x1b[49m")) paintedBody = paintedBody.replaceAll("\x1b[49m", `\x1b[49m${bgAnsi}`);
		if (paintedBody.includes("\x1b[0m")) paintedBody = paintedBody.replaceAll("\x1b[0m", `\x1b[0m${bgAnsi}`);
		if (paintedBody.includes("\x1b[m")) paintedBody = paintedBody.replaceAll("\x1b[m", `\x1b[m${bgAnsi}`);
	}
	return `${prefix}${bgAnsi}${paintedBody}${fill}\x1b[49m${" ".repeat(rightPad)}`;
}

function styleAssistantMarkdown(
	mdComponent: Markdown,
	theme: Theme,
	grokMdTheme: MarkdownTheme,
	padX: number,
	getClock?: () => string,
	minimalThinking?: () => boolean,
): () => void {
	const md = mdInternals(mdComponent);
	const originalTheme = md.theme;
	const originalDefaultStyle = md.defaultTextStyle;
	const originalPadX = md.paddingX;
	const originalRender = md.render.bind(mdComponent);
	const originalInvalidate = md.invalidate.bind(mdComponent);
	let cached: {
		source: readonly string[];
		width: number;
		clock: string;
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		lines: readonly string[];
	} | undefined;
	let recolor: ReturnType<typeof thinkingInks> | undefined;
	let lastMinimal = minimalThinking?.();
	md.theme = grokMdTheme;
	md.defaultTextStyle = {
		color: (text: string) => fgSlot(theme, grokExtra(theme)?.mdText, minimalThinking ? "thinkingText" : "text", text),
	};
	md.paddingX = padX;
	originalInvalidate();
	md.invalidate = () => {
		cached = undefined;
		recolor = undefined;
		originalInvalidate();
	};
	md.render = (width: number): readonly string[] => {
		const extra = grokExtra(theme);
		const themeName = theme.name;
		const colorMode = theme.getColorMode();
		const themeColors = theme.colors;
		const clock = getClock?.() ?? "";
		const minimal = minimalThinking?.();
		const nextPad = width >= 16 ? padX : Math.min(padX, originalPadX, 1);
		if (
			lastMinimal !== minimal || md.paddingX !== nextPad ||
			(cached && (cached.themeName !== themeName || cached.colorMode !== colorMode || cached.themeColors !== themeColors))
		) {
			lastMinimal = minimal;
			md.paddingX = nextPad;
			recolor = undefined;
			cached = undefined;
			originalInvalidate();
		}
		const lines = originalRender(width);
		if (
			cached &&
			cached.source === lines &&
			cached.width === width &&
			cached.clock === clock &&
			cached.themeName === themeName &&
			cached.colorMode === colorMode &&
			cached.themeColors === themeColors
		) {
			return cached.lines;
		}
		if (!extra) {
			cached = { source: lines, width, clock, themeName, colorMode, themeColors, lines };
			return lines;
		}
		const h2Ansi = fgAnsiFor(theme, extra.mdH2, "mdHeading");
		const h3Ansi = fgAnsiFor(theme, extra.mdH3, "mdHeading");
		const h2Sgr = fgSgrPayload(h2Ansi);
		const h3Sgr = fgSgrPayload(h3Ansi);
		const codeBgAnsi = theme.getBgAnsi("toolPendingBg");
		const hasCodeBg = codeBgAnsi !== "\x1b[49m";
		const textFg = theme.getFgAnsi("text");
		const codeBlockFg = theme.getFgAnsi("mdCodeBlock");
		const styledQuoteGlyph = theme.style("│", { fg: "mdQuoteBorder", dim: true });
		const quoteBorderPrefix = styledQuoteGlyph.slice(0, styledQuoteGlyph.indexOf("│") + 1);
		const tableBorderStyle = (s: string, horizontal = false) => theme.style(s, { fg: minimalThinking && horizontal ? "text" : "muted", dim: true });
		const styledTableBar = tableBorderStyle("│");
		let inNativeCode = false;
		let skippingBorder = false;
		let inCode = false;
		let codeLang = "";
		let firstLineIsCode = false;
		let inH3 = false;
		let inQuote = false;
		let tableCols: Set<number> | undefined;
		let changed = false;
		const out: string[] = [];
		for (let i = 0; i < lines.length; i++) {
			let line = lines[i];
			const border = codeBorderStart.exec(line);
			const borderEnds = line.includes(codeBorderEnd);
			const closing = inNativeCode;
			if (borderEnds) inNativeCode = !inNativeCode;
			if (border && !closing && !stripTerminalSequences(line.slice(0, border.index)).trim()) {
				if (inQuote) {
					inQuote = false;
					out.push(" ".repeat(md.paddingX) + theme.fg("dim", "◇ quote"));
				}
				tableCols = undefined;
				inCode = true;
				codeLang = singleLine(terminalText(Buffer.from(border[1], "base64").toString()));
				if (i === 0) firstLineIsCode = true;
				inH3 = false;
			}
			if (border && inCode) skippingBorder = true;
			if (skippingBorder) {
				changed = true;
				if (borderEnds) {
					skippingBorder = false;
					if (closing) {
						inCode = false;
						const label = truncateToWidth(`◇ ${codeLang || "code"}`, width - md.paddingX);
						out.push(" ".repeat(md.paddingX) + theme.fg("dim", label));
					}
				}
				continue;
			}
			// Quoted and list-prefixed fences keep Pi's layout, including their visible borders.
			if (border || borderEnds) {
				changed = true;
				line = line.replace(codeBorderStart, "").replaceAll(codeBorderEnd, "");
			}
			const raw = line.includes("\x1b") ? stripTerminalSequences(line) : line;
			const trimmed = raw.trim();
			if (inCode) {
				if (hasCodeBg) {
					changed = true;
					out.push(paintCodeLine(line, md.paddingX, width, codeBgAnsi, textFg, codeBlockFg, !!minimalThinking));
				} else {
					out.push(line);
				}
				continue;
			}
			const isQuoteLine = !tableCols && (trimmed === "│" || trimmed.startsWith("│ ")) && line.includes(quoteBorderPrefix);
			if (inQuote && !isQuoteLine) {
				inQuote = false;
				changed = true;
				out.push(" ".repeat(md.paddingX) + theme.fg("dim", "◇ quote"));
			}
			if (isQuoteLine) {
				inQuote = true;
				inH3 = false;
				out.push(line);
				continue;
			}
			if (!tableCols && /^┌─[─┬]*─┐$/.test(trimmed)) {
				inH3 = false;
				tableCols = collectBorderColumns(raw);
				changed = true;
				out.push(" ".repeat(md.paddingX) + tableBorderStyle(trimmed, true));
				continue;
			}
			if (tableCols) {
				if (/^├─[─┼]*─┤$/.test(trimmed)) {
					changed = true;
					out.push(" ".repeat(md.paddingX) + tableBorderStyle(trimmed, true));
					continue;
				}
				if (/^└─[─┴]*─┘$/.test(trimmed)) {
					changed = true;
					out.push(
						" ".repeat(md.paddingX) + tableBorderStyle(trimmed, true),
						" ".repeat(md.paddingX) + theme.fg("dim", "◇ table"),
					);
					tableCols = undefined;
					continue;
				}
				if (trimmed.startsWith("│") && trimmed.endsWith("│")) {
					changed = true;
					out.push(styleTableCellBorders(line, tableCols, styledTableBar));
					continue;
				}
				tableCols = undefined;
			}
			if (trimmed === "") {
				inH3 = false;
				out.push(line);
			} else if (h2Sgr && h2Sgr !== h3Sgr && /^###+\s/.test(trimmed) && isRealH3HeadingStart(line, h2Sgr)) {
				inH3 = true;
				const next = stripH3Prefix(recolorH3Heading(line, h2Sgr, h3Sgr));
				if (next !== line) changed = true;
				out.push(next);
			} else if (inH3 && h2Sgr && h2Sgr !== h3Sgr) {
				const next = recolorH3Heading(line, h2Sgr, h3Sgr);
				if (next !== line) changed = true;
				out.push(next);
			} else {
				inH3 = false;
				out.push(line);
			}
		}
		if (inQuote) {
			changed = true;
			out.push(" ".repeat(md.paddingX) + theme.fg("dim", "◇ quote"));
		}
		if (clock && out.length > 0 && !firstLineIsCode) {
			const stamped = appendFirstLineClock(out[0], clock, width, 4, theme);
			if (stamped !== out[0]) {
				out[0] = stamped;
				changed = true;
			}
		}
		let result = changed ? out : lines;
		if (minimal !== undefined) {
			const tint = recolor ??= thinkingInks(theme, minimal);
			result = result.map(tint);
		}
		cached = { source: lines, width, clock, themeName, colorMode, themeColors, lines: result };
		return result;
	};
	return () => {
		md.theme = originalTheme;
		md.defaultTextStyle = originalDefaultStyle;
		md.paddingX = originalPadX;
		md.render = originalRender;
		md.invalidate = originalInvalidate;
		originalInvalidate();
	};
}

/** Pi exposes assistant components but has no assistant renderer registration. Decorate only the
 * mounted transcript instances, leaving their Markdown, tool handling and OSC prompt zones intact. */
export class ThinkingTranscript {
	private durations = new WeakMap<AssistantMessage, Durations>();
	private current: Durations = {};
	private readonly thinkingStarts = new Map<number, number>();
	private currentMessage?: AssistantMessage;
	private chat?: Container;
	private mounted = new Map<Component, () => void>();
	private count = 0;
	private last?: Component;
	private selected?: ThinkingBlock;
	private latest?: ThinkingBlock;
	private latestPrompt?: Component;
	private selectedPrompt?: (open: boolean) => boolean;
	private readonly promptSource = new PromptSources();
	private templates?: Set<string>;
	private manager?: ExtensionContext["sessionManager"];
	private enabled = true;

	private readonly pi: ExtensionAPI;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly displayUser?: (message: UserMessage, id?: string) => PromptOptions | undefined;

	private readonly requestToolFrame?: () => void;
	private readonly skillCommands?: Pick<ReturnType<typeof installSkillCommands>, "tokens" | "invocation">;
	constructor(pi: ExtensionAPI, tui: TUI, theme: Theme, displayUser?: (message: UserMessage, id?: string) => PromptOptions | undefined,
		requestToolFrame?: () => void, skillCommands?: ThinkingTranscript["skillCommands"]) {
		this.skillCommands = skillCommands;
		this.requestToolFrame = requestToolFrame;
		this.pi = pi;
		this.tui = tui;
		this.theme = theme;
		this.displayUser = displayUser;
	}

	startMessage() { this.current = {}; this.currentMessage = undefined; this.thinkingStarts.clear(); }

	startUserMessage(message: UserMessage, header?: Component) {
		this.selected = undefined;
		this.prepare(header);
		this.promptSource.start(message, this.chat, this.pi.getSettings().outputPad ?? 1);
	}

	private promptOptions(component: Component): PromptOptions {
		// SAFETY: Pi sets these fields on restored user and skill components. Live rows have no ID.
		const { messageId, timestamp } = component as { messageId?: string; timestamp?: string };
		const entry = messageId ? this.manager?.getEntry(messageId) : undefined;
		const message = this.promptSource.get(component, messageId) ?? (entry?.type === "message" && entry.message.role === "user" ? entry.message : undefined);
		this.templates ??= new Set(this.pi.getCommands().filter(cmd => cmd.source === "prompt").map(cmd => `/${cmd.name}`));
		this.latestPrompt = component;
		return {
			timestamp: message?.timestamp ?? timestamp,
			...(message && this.displayUser?.(message, messageId)),
			skills: this.skillCommands?.tokens(),
			templates: this.templates,
			requestRender: () => this.tui.requestRender(),
			onSelect: expand => { this.selectedPrompt = expand; this.selected = undefined; },
		};
	}

	private finishThinking(index: number) {
		const start = this.thinkingStarts.get(index);
		if (start === undefined) return;
		this.current[index] = Math.round(performance.now() - start);
		this.thinkingStarts.delete(index);
	}

	updateMessage(message: AssistantMessage, event: AssistantMessageEvent | "message_end") {
		this.currentMessage = message;
		this.durations.set(message, this.current);
		if (event === "message_end") {
			// An interrupted stream may never emit the matching thinking_end.
			for (const index of this.thinkingStarts.keys()) this.finishThinking(index);
		} else if (event.type === "thinking_end") {
			this.finishThinking(event.contentIndex);
		} else if (event.type === "thinking_start" || event.type === "thinking_delta") {
			if (!this.thinkingStarts.has(event.contentIndex)) this.thinkingStarts.set(event.contentIndex, performance.now());
		}
	}

	get thinkingSince() { return this.thinkingStarts.values().next().value; }

	save(message: AssistantMessage, id: string) {
		const ms = this.durations.get(message);
		if (ms && Object.keys(ms).length) this.pi.appendEntry(TIMING_ENTRY, { id, ms });
	}

	restore(manager: ExtensionContext["sessionManager"]) {
		this.manager = manager;
		for (const entry of manager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== TIMING_ENTRY) continue;
			const data = entry.data as { id?: string; ms?: Durations } | undefined;
			const target = data?.id && manager.getEntry(data.id);
			if (target && target.type === "message" && target.message.role === "assistant" && data.ms && typeof data.ms === "object") {
				this.durations.set(target.message, data.ms);
			}
		}
	}

	dispose() {
		this.enabled = false;
		for (const restore of this.mounted.values()) restore();
		this.mounted.clear();
		this.promptSource.dispose(this.chat);
		this.selected = this.latest = undefined;
	}

	handleKey(data: string, keys: KeybindingsManager): boolean {
		if (matchesKey(data, "ctrl+e")) {
			const bound = Object.values(keys.getUserBindings()).some(binding =>
				Array.isArray(binding) ? binding.includes("ctrl+e") : binding === "ctrl+e");
			if (bound) return false;
			const block = this.selected ?? this.latest;
			if (!block) return false;
			block.setExpanded();
			return true;
		}
		if (!this.selected) {
			const open = matchesKey(data, "right");
			if (!open && !matchesKey(data, "left")) return false;
			if (this.selectedPrompt) return this.selectedPrompt(open);
			return this.latestPrompt ? setPromptExpanded(this.latestPrompt, open) : false;
		}
		if (matchesKey(data, "right")) this.selected.setExpanded(true);
		else if (matchesKey(data, "left")) this.selected.setExpanded(false);
		else { this.selected = undefined; return false; }
		return true;
	}

	prepare(header: Component | undefined) {
		// In both modes Pi's document contains the header, loaded resources, then the chat.
		// Locate it by our mounted header even when the very first chat row is a plugin notice.
		if (!this.chat && header) {
			const document = this.tui.children.find(root => root instanceof Container &&
				root.children[0] instanceof Container && root.children[0].children.includes(header));
			const chat = document instanceof Container ? document.children[2] : undefined;
			if (chat instanceof Container) {
				this.chat = chat;
				if (this.manager) this.promptSource.restoreImages(chat, this.manager, this.pi.getSettings().outputPad ?? 1);
			}
		}
		if (!this.chat) return;
		const children = this.chat.children;
		if (children[this.count - 1] !== this.last) {
			if (this.manager) this.promptSource.restoreImages(this.chat, this.manager, this.pi.getSettings().outputPad ?? 1);
			const present = new Set(children);
			for (const [component, restore] of this.mounted) {
				if (!present.has(component)) { restore(); this.mounted.delete(component); }
			}
			this.count = 0;
			this.selectedPrompt = undefined;
			this.latestPrompt = undefined;
			this.selected = this.latest = undefined;
		}
		for (; this.count < children.length; this.count++) {
			const child = children[this.count];
			if (this.mounted.has(child)) continue;
			if (child instanceof AssistantMessageComponent) this.decorate(child);
			else if (child instanceof UserMessageComponent) {
				if (skillArgumentRows(children, this.count - 2)) continue;
				this.mounted.set(child, decorateUserPrompt(child, this.theme, () => this.tui.mode === "fullscreen", this.promptOptions(child)));
			} else if (child instanceof SkillInvocationMessageComponent) {
				this.mounted.set(child, decorateSkill(child, this.theme, this.promptOptions(child), this.chat, this.count, this.skillCommands?.invocation));
			} else if (child instanceof BashExecutionComponent) {
				this.mounted.set(child, decorateBashExecution(child, this.theme, () => this.tui.mode === "fullscreen", this.requestToolFrame));
			} else if (child instanceof Text) {
				this.mounted.set(child, alignNotice(child, () => this.tui.mode === "fullscreen", () => this.pi.getSettings().outputPad ?? 1));
			} else if (isPluginRecord(child)) {
				const restore = alignPluginRecord(child, () => this.tui.mode === "fullscreen");
				if (restore) this.mounted.set(child, restore);
			}
		}
		this.last = children.at(-1);
	}


	private decorate(component: AssistantMessageComponent) {
		const content = component.children[0];
		if (!(content instanceof Container)) return;
		const initial = this.pi.getSettings();
		let pad: number = initial.outputPad ?? 1;
		let hidden = Boolean(initial.hideThinkingBlock);
		const blocks = new Map<number, ThinkingBlock>();
		const regions = new Map<ThinkingBlock, MouseRegion>();
		const markdownRestores = new Map<Markdown, () => void>();
		const update = component.updateContent;
		const setHidden = component.setHideThinkingBlock;
		const setPad = component.setOutputPad;
		let baseTheme: MarkdownTheme | undefined;
		let assistantTheme: MarkdownTheme | undefined;
		let thinkingTheme: MarkdownTheme | undefined;
		const getAssistantTheme = (): MarkdownTheme => {
			baseTheme ??= getBaseMarkdownTheme(component);
			return (assistantTheme ??= createAssistantMarkdownTheme(baseTheme, this.theme));
		};
		const minimalThinking = () => this.tui.mode === "regular";
		const getThinkingTheme = (): MarkdownTheme => {
			baseTheme ??= getBaseMarkdownTheme(component);
			return (thinkingTheme ??= createAssistantMarkdownTheme(baseTheme, this.theme, minimalThinking));
		};

		const decorateContent: typeof update = (message, streaming) => {
			update.call(component, message, streaming);
			if (!this.enabled) return;
			const fullscreen = this.tui.mode === "fullscreen";
			const slots = content.children.flatMap((child, index) => child instanceof MouseRegion || child instanceof Markdown ? [index] : []);
			const framed = new Map<Component, ThinkingBlock>();
			const starts = message === this.currentMessage ? this.thinkingStarts : undefined;
			let inserted = 0;
			for (const run of thinkingRuns(message, this.durations.get(message), starts)) {
				if (!run.hasText && !run.active && run.ms === undefined) continue;
				const nativeSlot = slots[run.visibleBlocks];
				if (run.hasText && nativeSlot === undefined) continue;
				const body = run.hasText ? content.children[nativeSlot + inserted] : undefined;
				const inner = body instanceof MouseRegion ? mouseRegionChild(body) : undefined;
				if (inner instanceof Markdown && !markdownRestores.has(inner)) {
					markdownRestores.set(inner, styleAssistantMarkdown(inner, this.theme, getThinkingTheme(), 0, undefined, minimalThinking));
				}
				const block: ThinkingBlock = blocks.get(run.start) ?? new ThinkingBlock(this.theme, this.tui, hidden, () => this.selected === block);
				blocks.set(run.start, block);
				block.update(body, inner instanceof Markdown ? 0 : pad, run.active, run.ms);
				if (!body) {
					// Pi omits empty thinking runs. Keep their measured duration in transcript order.
					const afterPrevious = (slots[run.visibleBlocks - 1] ?? -1) + 1 + inserted;
					const next = content.children[afterPrevious];
					const rows = [new Spacer(1), block];
					if (next && !(next instanceof Spacer)) rows.push(new Spacer(1));
					content.children.splice(afterPrevious, 0, ...rows);
					inserted += rows.length;
					continue;
				}
				this.latest = block;
				let region = regions.get(block);
				if (!region) {
					region = new MouseRegion(block, event => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						this.selected = block;
						block.setExpanded();
						return { handled: true };
					});
					regions.set(block, region);
				}
				framed.set(region, block);
				content.children[nativeSlot + inserted] = region;
			}
			if (fullscreen && framed.size) {
				// The selection corners occupy the host's existing blank separator rows.
				for (const [i, child] of content.children.entries()) {
					if (!(child instanceof Spacer)) continue;
					const above = framed.get(content.children[i - 1]);
					const below = framed.get(content.children[i + 1]);
					if (above || below) content.children[i] = {
						render: width => above?.showSelection(width) || below?.showSelection(width) ? [] : child.render(width),
						invalidate() {},
					};
				}
			}
			if (fullscreen) {
				let firstText = true;
				for (const child of content.children) {
					if (child instanceof Markdown) {
						const clockFn = firstText
							? () => {
								const ts = (component as unknown as { lastMessage?: AssistantMessage; timestamp?: string }).lastMessage?.timestamp
									?? (component as unknown as { timestamp?: string }).timestamp;
								return localTime(ts);
							}
							: undefined;
						firstText = false;
						if (!markdownRestores.has(child)) {
							markdownRestores.set(child, styleAssistantMarkdown(child, this.theme, getAssistantTheme(), ASSISTANT_PAD_X, clockFn));
						}
					}
				}
			}
		};
		const changeVisibility = (hide: boolean) => {
			hidden = hide;
			setHidden.call(component, false);
			if (this.enabled) for (const block of blocks.values()) block.setHidden(hide);
		};
		const changePad = (value: number) => { pad = value; setPad.call(component, value); };
		component.updateContent = decorateContent;
		component.setOutputPad = changePad;
		component.setHideThinkingBlock = changeVisibility;
		this.mounted.set(component, () => {
			for (const restore of markdownRestores.values()) restore();
			markdownRestores.clear();
			if (component.updateContent === decorateContent) component.updateContent = update;
			if (component.setOutputPad === changePad) component.setOutputPad = setPad;
			if (component.setHideThinkingBlock === changeVisibility) {
				component.setHideThinkingBlock = setHidden;
				setHidden.call(component, hidden);
			}
		});
		// Keep Pi's full Markdown component available. The Grok row controls when it is rendered.
		setHidden.call(component, false);
	}
}

function getBaseMarkdownTheme(component: AssistantMessageComponent): MarkdownTheme {
	return (component as unknown as { markdownTheme: MarkdownTheme }).markdownTheme;
}

interface BashExecutionInternals {
	command: string;
	outputLines: string[];
	status: "running" | "complete" | "cancelled" | "error";
	exitCode: number | undefined;
	expanded: boolean;
	colorKey: "dim" | "bashMode";
	outputPad: number;
	truncationResult?: { truncated?: boolean };
	fullOutputPath?: string;
}

// Hard-wrap shell output while preserving whitespace and grapheme boundaries.
function* wrapShellOutput(text: string, width: number): Iterable<string> {
	if (visibleWidth(text) <= width) {
		yield text;
		return;
	}
	if (/^[\x20-\x7e]+$/.test(text)) {
		for (let offset = 0; offset < text.length; offset += width) yield text.slice(offset, offset + width);
		return;
	}
	let start = 0;
	let columns = 0;
	for (const { segment, index } of graphemes.segment(text)) {
		const cells = visibleWidth(segment);
		if (columns + cells > width && index > start) {
			yield text.slice(start, index);
			start = index;
			columns = 0;
		}
		columns += cells;
	}
	if (start < text.length) yield text.slice(start);
}

function decorateBashExecution(
	component: BashExecutionComponent,
	theme: Theme,
	fullscreen: () => boolean,
	requestFrame?: () => void,
): () => void {
	const originalRender = component.render;
	const originalInvalidate = component.invalidate;
	let cache: {
		width: number;
		full: boolean;
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		status: string;
		exitCode: number | undefined;
		expanded: boolean;
		expandKey: string;
		pad: number;
		lineCount: number;
		lastLine: string | undefined;
		rows: string[];
	} | undefined;

	let animation: ToolRailAnimation | undefined;
	let railColumn = -1;
	const layoutBash = (width: number): string[] => {
		if (width < 1) return [];
		const host = component as unknown as BashExecutionInternals;
		const full = fullscreen();
		const running = host.status === "running";
		const themeName = theme.name;
		const colorMode = theme.getColorMode();
		const themeColors = theme.colors;
		const lineCount = host.outputLines.length;
		const lastLine = lineCount > 0 ? host.outputLines[lineCount - 1] : undefined;
		const expandKey = host.expanded ? "" : keyText("app.tools.expand");
		if (
			cache &&
			cache.width === width &&
			cache.full === full &&
			cache.themeName === themeName &&
			cache.colorMode === colorMode &&
			cache.themeColors === themeColors &&
			cache.status === host.status &&
			cache.exitCode === host.exitCode &&
			cache.expanded === host.expanded &&
			cache.expandKey === expandKey &&
			cache.pad === host.outputPad &&
			cache.lineCount === lineCount &&
			cache.lastLine === lastLine
		) {
			return cache.rows;
		}
		animation = running ? (animation ?? new ToolRailAnimation()) : undefined;
		const statusColor = host.status === "error"
			? "error"
			: host.status === "cancelled"
				? "warning"
				: host.status === "running"
					? "accent"
					: "success";
		const frame = running ? (full ? "┃" : "│") : full ? theme.fg(statusColor, "┃") : "";
		let layout = toolRowLayout(width, full, host.outputPad, frame);
		if (layout.bodyWidth < 2 && width >= 2) layout = toolRowLayout(width, false, 0, "");
		railColumn = layout.railColumn;
		const prefix = layout.prefix;
		const prefixWidth = visibleWidth(prefix);
		const room = layout.bodyWidth;
		const glyph = running && railColumn >= 0 ? "◆ " : theme.fg(running ? toolActivityColor(theme) : statusColor, "◆ ");
		const verb = host.status === "running" ? "Running" : "Ran";
		const cmdText = terminalText(host.command);
		const noCtx = host.colorKey === "dim" ? " · no context" : "";
		const title = `${glyph}${theme.style(`${verb} `, { fg: "toolTitle", bold: true })}${theme.fg("muted", "(user) ")}${theme.fg("toolTitle", singleLine(cmdText))}${noCtx ? theme.fg("muted", noCtx) : ""}`;
		const callLine = (line: string) => {
			const fitted = truncateToWidth(line, room);
			return prefix + (running ? paintPendingToolLine(fitted, room, theme) : fitted);
		};
		const rows: string[] = [
			"",
			callLine(title),
			callLine(`${theme.fg("dim", "$ ")}${highlightCommand(cmdText, "bash", theme)}`),
		];
		const outputCount = lastLine === "" ? lineCount - 1 : lineCount;
		if (outputCount > 0) {
			const panelBg = full || running ? theme.getBgAnsi("toolPendingBg") : "\x1b[49m";
			const hasPanelBg = panelBg !== "\x1b[49m";
			const paintLine = (text: string) => {
				const cells = visibleWidth(text);
				// Give a grapheme the whole row if it needs the space reserved for margins.
				const gutter = cells + prefixWidth <= width ? prefix : "";
				const ink = theme.fg("text", cells <= width ? text : truncateToWidth(text, width));
				if (!hasPanelBg) return gutter + ink;
				const fill = " ".repeat(Math.max(0, room - cells));
				return `${gutter}${panelBg}${ink}${fill}\x1b[49m`;
			};
			if (full) rows.push(layout.separator);
			if (host.expanded) {
				for (let i = 0; i < outputCount; i++) {
					for (const line of wrapShellOutput(terminalText(host.outputLines[i]), room)) rows.push(paintLine(line));
				}
			} else {
				let clipped = false;
				const pushPreview = (index: number) => {
					const line = terminalText(host.outputLines[index]);
					const preview = truncateToWidth(line, room);
					clipped ||= line !== preview;
					rows.push(paintLine(preview));
				};
				const pushHint = () => {
					const fullHint = expandKey ? `… more · ${expandKey}` : "… more";
					if (!expandKey || visibleWidth(fullHint) <= room) {
						rows.push(prefix + theme.fg("dim", truncateToWidth(fullHint, room)));
						return;
					}
					const shortHint = `… ${expandKey}`;
					const available = width - prefixWidth;
					if (visibleWidth(shortHint) <= available) rows.push(prefix + theme.fg("dim", shortHint));
					else if (visibleWidth(expandKey) <= available) rows.push(prefix + theme.fg("dim", expandKey));
					else if (visibleWidth(expandKey) <= width) rows.push(theme.fg("dim", expandKey));
					else rows.push(prefix + theme.fg("dim", truncateToWidth("… more", room)));
				};
				if (outputCount <= 5) {
					for (let i = 0; i < outputCount; i++) pushPreview(i);
					if (clipped) pushHint();
				} else {
					pushPreview(0);
					pushPreview(1);
					pushHint();
					for (let i = outputCount - 3; i < outputCount; i++) pushPreview(i);
				}
			}
		}
		if (host.status === "error" && host.exitCode !== undefined) {
			if (full) rows.push(layout.separator);
			rows.push(prefix + theme.fg("error", truncateToWidth(`exit code ${host.exitCode}`, room)));
		} else if (host.status === "cancelled") {
			if (full) rows.push(layout.separator);
			rows.push(prefix + theme.fg("warning", truncateToWidth("Cancelled", room)));
		}
		if (host.truncationResult?.truncated && host.fullOutputPath) {
			rows.push(prefix + theme.fg("warning", truncateToWidth(`Full output · ${host.fullOutputPath}`, room)));
		}
		cache = {
			width, full, themeName, colorMode, themeColors,
			status: host.status, exitCode: host.exitCode, expanded: host.expanded, expandKey, pad: host.outputPad,
			lineCount, lastLine, rows,
		};
		return rows;
	};
	const renderBash: Component["render"] = width => {
		const rows = layoutBash(width);
		if (!animation || railColumn < 0 || !rows.length) return rows;
		requestFrame?.();
		// BashExecutionComponent reserves the first row for a spacer.
		return animation.render(rows, theme, activityPhase(), railColumn, 1);
	};
	const invalidateBash = () => {
		cache = undefined;
		originalInvalidate.call(component);
	};
	component.render = renderBash;
	component.invalidate = invalidateBash;
	return () => {
		if (component.render === renderBash) component.render = originalRender;
		if (component.invalidate === invalidateBash) component.invalidate = originalInvalidate;
	};
}
