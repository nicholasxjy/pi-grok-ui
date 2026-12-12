import type { AssistantMessage, AssistantMessageEvent, UserMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, BashExecutionComponent, keyText, SkillInvocationMessageComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, type DefaultTextStyle, type MarkdownTheme, MouseRegion, Spacer, Text, matchesKey, sliceByColumn, stripTerminalSequences, type TerminalColorMode, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { activityPalette, activityPhase, activityRailTokens, toolActivityColor, ToolRailAnimation } from "./activity-rail.ts";
import { hasBg } from "./palette.ts";
import { PromptSources } from "./prompt-source.ts";
import { decorateUserPrompt, type PromptOptions, setPromptExpanded } from "./user-prompt.ts";
import type { installSkillCommands } from "./skill-commands.ts";
import { decorateSkill, skillArgumentRows } from "./skill.ts";
import { alignNotice, alignPluginRecord, isPluginRecord } from "./plugin-output.ts";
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

const TIMING_ENTRY = "pi-slate-ui:thinking-duration";
const ASSISTANT_PAD_X = 2;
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
	private layoutCache?: {
		width: number;
		open: boolean;
		selected: boolean;
		minimal: boolean;
		active: boolean;
		expanded: boolean;
		ms: number | undefined;
		pad: number;
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		bodyLines: readonly string[] | undefined;
		margin: string;
		railWidth: number;
		headerRest: string;
		bodyContent: string[];
		selectedHeaderSuffix: string;
		selectedBodySuffixes: string[];
		selectedTop?: string;
		selectedBottom?: string;
		staticRows?: string[];
	};
	private animCache?: {
		phase: number;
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
		this.layoutCache = undefined;
		this.animCache = undefined;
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
		this.layoutCache = undefined;
		this.animCache = undefined;
		this.tui.requestRender();
	}

	showSelection(width: number) {
		return width >= 12 && this.tui.mode === "fullscreen" && this.isSelected();
	}

	invalidate() { this.layoutCache = undefined; this.animCache = undefined; this.body?.invalidate(); }

	render(width: number): readonly string[] {
		if (width < 1) return [];
		const minimal = this.tui.mode === "regular";
		const open = this.open;
		const selected = this.showSelection(width);
		const phase = this.active && open && !minimal ? activityPhase() : -1;
		const themeName = this.theme.name;
		const colorMode = this.theme.getColorMode();
		const themeColors = this.theme.colors;
		const margin = !minimal && width >= 12 ? "  " : "";
		const desiredRailWidth = 2;
		const railWidth = width > margin.length + 3 ? desiredRailWidth : 0;
		const rightMargin = margin ? 2 : 0;
		const room = Math.max(1, width - margin.length - (open ? railWidth : 0) - rightMargin);
		if (this.layoutCache && (this.layoutCache.themeName !== themeName || this.layoutCache.colorMode !== colorMode || this.layoutCache.themeColors !== themeColors)) {
			this.body?.invalidate();
		}
		const bodyLines = open ? this.body?.render(room + 2 * this.pad) : undefined;
		let layout = this.layoutCache;
		if (
			!layout ||
			layout.width !== width ||
			layout.open !== open ||
			layout.selected !== selected ||
			layout.minimal !== minimal ||
			layout.active !== this.active ||
			layout.expanded !== this.expanded ||
			layout.ms !== this.ms ||
			layout.pad !== this.pad ||
			layout.themeName !== themeName ||
			layout.colorMode !== colorMode ||
			layout.themeColors !== themeColors ||
			layout.bodyLines !== bodyLines
		) {
			const { theme } = this;
			const labelText = this.active ? "Thinking…" : "Thought";
			const label = minimal
				? theme.style(labelText, { bold: true, dim: true })
				: theme.fg(selected ? "text" : open ? "thinkingText" : "muted", labelText);
			const detail = !this.active && this.ms !== undefined ? ` · ${(this.ms / 1000).toFixed(1)}s` : "";
			const styledDetail = minimal ? theme.style(detail, { dim: true }) : theme.fg("dim", detail);
			const rawHeaderTail = " " + label + styledDetail;
			const contentLines: string[] = [];
			if (bodyLines?.length) {
				let body = bodyLines;
				if (this.active && !this.expanded && body.length > THINKING_PREVIEW_LINES) {
					contentLines.push(theme.fg("dim", "…"));
					body = body.slice(-THINKING_PREVIEW_LINES);
				}
				for (let i = 0; i < body.length; i++) {
					contentLines.push(sliceByColumn(body[i], this.pad, room, true));
				}
			}

			if (minimal || !this.active || !open) {
				const diamond = theme.fg("dim", "◇");
				const allLines = [diamond + rawHeaderTail, ...contentLines];
				const settledRail = theme.fg("borderMuted", "│");
				const side = selected ? theme.fg("border", "│") : "";
				const rows = allLines.map((line, index) => {
					if (minimal) {
						if (index === 0) return truncateToWidth(line, width);
						const body = truncateToWidth(line, room).replace(/\x1b\[(0?|22|23)m/g, "$&\x1b[2;3m");
						return (railWidth ? `${theme.fg("dim", "│")} ` : "") + theme.style(body, { dim: true, italic: true });
					}
					const rail = open && railWidth ? `${settledRail} ` : "";
					const content = rail + truncateToWidth(line, room);
					if (!selected) return margin + content;
					return ` ${side}${content}${" ".repeat(Math.max(0, width - 4 - visibleWidth(content)))}${side}`;
				});
				if (selected) {
					const gap = " ".repeat(Math.max(0, width - 4));
					rows.unshift(" " + theme.fg("border", `┌${gap}┐`));
					rows.push(" " + theme.fg("border", `└${gap}┘`));
				}
				layout = {
					width, open, selected, minimal, active: this.active, expanded: this.expanded, ms: this.ms,
					pad: this.pad, themeName, colorMode, themeColors, bodyLines, margin, railWidth,
					headerRest: "", bodyContent: [], selectedHeaderSuffix: "", selectedBodySuffixes: [],
					staticRows: rows,
				};
			} else {
				const headerRest = room > 1 ? truncateToWidth(rawHeaderTail, room - 1) : "";
				const bodyContent = contentLines.map(line => truncateToWidth(line, room));
				const side = selected ? theme.fg("border", "│") : "";
				const railW = open && railWidth ? 2 : 0;
				const selectedHeaderSuffix = selected
					? `${" ".repeat(Math.max(0, width - 4 - railW - 1 - visibleWidth(headerRest)))}${side}`
					: "";
				const selectedBodySuffixes = selected
					? bodyContent.map(line => `${" ".repeat(Math.max(0, width - 4 - railW - visibleWidth(line)))}${side}`)
					: [];
				const gap = selected ? " ".repeat(Math.max(0, width - 4)) : "";
				layout = {
					width, open, selected, minimal, active: this.active, expanded: this.expanded, ms: this.ms,
					pad: this.pad, themeName, colorMode, themeColors, bodyLines, margin, railWidth,
					headerRest, bodyContent, selectedHeaderSuffix, selectedBodySuffixes,
					selectedTop: selected ? " " + theme.fg("border", `┌${gap}┐`) : undefined,
					selectedBottom: selected ? " " + theme.fg("border", `└${gap}┘`) : undefined,
				};
			}
			this.layoutCache = layout;
			this.animCache = undefined;
		}
		if (layout.staticRows) return layout.staticRows;
		if (this.animCache && this.animCache.phase === phase) return this.animCache.rows;

		const fg = activityPalette(this.theme, "thinking");
		const railTokens = activityRailTokens(this.theme, "thinking");
		const hasRail = layout.open && layout.railWidth > 0;
		const lead = layout.selected ? ` ${this.theme.fg("border", "│")}` : layout.margin;
		const total = 1 + layout.bodyContent.length;
		const rows: string[] = new Array(total + (layout.selected ? 2 : 0));
		let outIdx = 0;
		if (layout.selectedTop !== undefined) rows[outIdx++] = layout.selectedTop;
		const hdrRail = hasRail ? `${railTokens[phase & 31]} ` : "";
		rows[outIdx++] = `${lead}${hdrRail}${fg[phase & 31]}◇\x1b[39m${layout.headerRest}${layout.selectedHeaderSuffix}`;
		for (let i = 0; i < layout.bodyContent.length; i++) {
			const rowIdx = i + 1;
			const rail = hasRail ? `${railTokens[(phase + 2 * rowIdx) & 31]} ` : "";
			rows[outIdx++] = `${lead}${rail}${layout.bodyContent[i]}${layout.selected ? layout.selectedBodySuffixes[i] : ""}`;
		}
		if (layout.selectedBottom !== undefined) rows[outIdx] = layout.selectedBottom;
		this.animCache = { phase, rows };
		return rows;
	}
}

function createAssistantMarkdownTheme(base: MarkdownTheme, theme: Theme, minimalThinking?: () => boolean): MarkdownTheme {
	return {
		...base,
		heading(text) {
			const clean = text.replace(/\x1b\[(?:4|24)m/g, "");
			return theme.style(clean, { fg: minimalThinking ? "thinkingText" : "mdHeading", bold: true });
		},
		link(text) {
			return theme.style(text, { fg: "mdLink", underline: true });
		},
		linkUrl(text) {
			return theme.fg("mdLinkUrl", text);
		},
		code(text) {
			return theme.style(text, { fg: "mdCode" });
		},
		codeBlock(text) {
			return theme.fg("mdCodeBlock", text);
		},
		codeBlockBorder(text) {
			return theme.fg("mdCodeBlockBorder", text);
		},
		quote(text) {
			return theme.fg("mdQuote", text.replace(/\x1b\[(?:3|23)m/g, ""));
		},
		quoteBorder(text) {
			return theme.fg("mdQuoteBorder", text);
		},
		hr() {
			return theme.fg("mdHr", "───");
		},
		listBullet(text) {
			return theme.fg("mdListBullet", text.replace(/^[-+*](?=\s)/, "•"));
		},
	};
}

function styleAssistantMarkdown(
	mdComponent: Markdown,
	theme: Theme,
	mdTheme: MarkdownTheme,
	padX: number,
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
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		lines: readonly string[];
	} | undefined;
	let lastMinimal = minimalThinking?.();
	md.theme = mdTheme;
	md.defaultTextStyle = {
		color: (text: string) => theme.fg(minimalThinking ? "thinkingText" : "text", text),
	};
	md.paddingX = padX;
	originalInvalidate();
	md.invalidate = () => {
		cached = undefined;
		originalInvalidate();
	};
	md.render = (width: number): readonly string[] => {
		const themeName = theme.name;
		const colorMode = theme.getColorMode();
		const themeColors = theme.colors;
		const minimal = minimalThinking?.();
		const nextPad = width >= 16 ? padX : Math.min(padX, originalPadX, 1);
		if (
			lastMinimal !== minimal || md.paddingX !== nextPad ||
			(cached && (cached.themeName !== themeName || cached.colorMode !== colorMode || cached.themeColors !== themeColors))
		) {
			lastMinimal = minimal;
			md.paddingX = nextPad;
			cached = undefined;
			originalInvalidate();
		}
		const lines = originalRender(width);
		if (
			cached &&
			cached.source === lines &&
			cached.width === width &&
			cached.themeName === themeName &&
			cached.colorMode === colorMode &&
			cached.themeColors === themeColors
		) {
			return cached.lines;
		}
		cached = { source: lines, width, themeName, colorMode, themeColors, lines };
		return lines;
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
					markdownRestores.set(inner, styleAssistantMarkdown(inner, this.theme, getThinkingTheme(), 0, minimalThinking));
				}
				const block: ThinkingBlock = blocks.get(run.start) ?? new ThinkingBlock(this.theme, this.tui, hidden, () => this.selected === block);
				blocks.set(run.start, block);
				block.update(body, inner instanceof Markdown ? 0 : pad, run.active, run.ms);
				if (!body) {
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
				for (const child of content.children) {
					if (child instanceof Markdown && !markdownRestores.has(child)) {
						markdownRestores.set(child, styleAssistantMarkdown(child, this.theme, getAssistantTheme(), ASSISTANT_PAD_X));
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

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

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
		const failed = host.status === "error";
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
		const statusColor = failed
			? "error"
			: host.status === "cancelled"
				? "warning"
				: running
					? "accent"
					: "borderMuted";
		const frame = running ? "│" : full ? theme.fg(statusColor, failed ? "┃" : "│") : "";
		let layout = toolRowLayout(width, full, host.outputPad, frame);
		if (layout.bodyWidth < 2 && width >= 2) layout = toolRowLayout(width, false, 0, "");
		railColumn = layout.railColumn;
		const prefix = layout.prefix;
		const prefixWidth = visibleWidth(prefix);
		const room = layout.bodyWidth;
		const glyphChar = running ? "▸ " : failed ? "✗ " : "✓ ";
		const glyph = running && railColumn >= 0 ? glyphChar : theme.fg(running ? toolActivityColor(theme) : failed ? "error" : "dim", glyphChar);
		const verb = running ? "Running" : "Ran";
		const cmdText = terminalText(host.command);
		const noCtx = host.colorKey === "dim" ? " · no context" : "";
		const title = `${glyph}${theme.style(`${verb} `, { fg: failed ? "error" : "toolTitle", bold: true })}${theme.fg("muted", "(user) ")}${theme.fg("toolTitle", singleLine(cmdText))}${noCtx ? theme.fg("muted", noCtx) : ""}`;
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
			const hasPanelBg = (full || running) && hasBg(theme, "toolPendingBg");
			const panelBg = hasPanelBg ? theme.getBgAnsi("toolPendingBg") : "\x1b[49m";
			const paintLine = (text: string) => {
				const cells = visibleWidth(text);
				const gutter = cells + prefixWidth <= width ? prefix : "";
				const ink = theme.fg("toolOutput", cells <= width ? text : truncateToWidth(text, width));
				if (!hasPanelBg) return gutter + ink;
				const fill = " ".repeat(Math.max(0, room - cells));
				return `${gutter}${panelBg}${ink}${fill}\x1b[49m`;
			};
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
		if (failed && host.exitCode !== undefined) {
			rows.push(prefix + theme.fg("error", truncateToWidth(`exit code ${host.exitCode}`, room)));
		} else if (host.status === "cancelled") {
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
