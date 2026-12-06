import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, SkillInvocationMessageComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Container, type DefaultTextStyle, Markdown, type MarkdownTheme, MouseRegion, Spacer, Text, matchesKey, mixColors, parseColor, sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { decorateSkill } from "./skill.ts";
import { alignNotice, alignPluginRecord, isPluginRecord } from "./plugin-output.ts";
import { fgAnsiFor, fgSlot, grokExtra } from "./palette.ts";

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
const USER_MARGIN_X = 2;
const USER_PAD_X = 3;
const OSC133_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
type Durations = Record<number, number>;

// Pi groups consecutive thinking chunks into a single interactive region.
function* thinkingRuns(message: AssistantMessage, times?: Durations) {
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
		for (; i < message.content.length; i++) {
			const part = message.content[i];
			if (part.type !== "thinking") break;
			hasText ||= Boolean(part.thinking.trim());
			const time = times?.[i];
			if (typeof time === "number" && Number.isFinite(time) && time >= 0) ms = (ms ?? 0) + time;
		}
		yield { start, end: i, hasText, ms, visibleBlocks };
		if (hasText) visibleBlocks++;
	}
}

class ThinkingBlock implements Component {
	private body?: Component;
	private pad = 0;
	private expanded?: boolean;
	private cache?: { width: number; phase: number; minimal: boolean; themeName: string | undefined; rows: string[] };
	private active = false;
	private ms?: number;

	private readonly theme: Theme;
	private readonly tui: TUI;
	private readonly hidden: () => boolean;

	constructor(theme: Theme, tui: TUI, hidden: () => boolean) {
		this.theme = theme;
		this.tui = tui;
		this.hidden = hidden;
	}

	update(body: Component | undefined, pad: number, active: boolean, ms: number | undefined) {
		if (this.body === body && this.pad === pad && this.active === active && this.ms === ms) return;
		if (this.active && !active) this.expanded = undefined;
		this.body = body;
		this.pad = pad;
		this.active = active;
		this.ms = ms;
		this.cache = undefined;
	}

	private get open() { return this.expanded ?? ((this.active || this.tui.mode === "regular") && !this.hidden()); }

	setExpanded(expanded?: boolean) {
		this.expanded = expanded ?? !this.open;
		this.cache = undefined;
		this.tui.requestRender();
	}

	private accent(glyph: string, phase: number, row = 0): string {
		const extra = grokExtra(this.theme);
		if (phase < 0) {
			return this.open ? fgSlot(this.theme, extra?.accentTool, "muted", glyph) : this.theme.fg("muted", glyph);
		}
		const colors = this.theme.colors;
		const base = extra ? parseColor(extra.bgBase) : colors.customMessageBg;
		const peak = colors.dim;
		const amount = (1 + Math.cos((phase - row) * Math.PI / 16)) / 2;
		return this.theme.style(glyph, { fg: mixColors(base, peak, amount, "srgb") });
	}

	invalidate() { this.cache = undefined; this.body?.invalidate(); }

	render(width: number): readonly string[] {
		if (width < 1) return [];
		const minimal = this.tui.mode === "regular";
		const open = this.open;
		const phase = this.active && open && !minimal ? Math.floor(performance.now() / 66) % 32 : -1;
		const themeName = this.theme.name;
		if (this.cache?.width === width && this.cache.phase === phase && this.cache.minimal === minimal && this.cache.themeName === themeName) {
			return this.cache.rows;
		}
		const { theme } = this;
		const margin = !minimal && width >= 12 ? "  " : "";
		const desiredRailWidth = minimal ? 2 : 3;
		const railWidth = width > margin.length + 3 ? desiredRailWidth : 0;
		const room = width - margin.length - railWidth;
		const labelText = this.active ? "Thinking…" : "Thought";
		const label = minimal
			? theme.bold(theme.fg(open && !this.active ? "text" : "dim", labelText))
			: theme.style(labelText, { fg: "muted", bold: true });
		const detail = !this.active && this.ms !== undefined ? ` for ${(this.ms / 1000).toFixed(1)}s` : "";
		const header = this.accent("◆", phase) + " " + label + theme.fg(minimal ? "dim" : "muted", detail);
		let lines = [header];
		if (open) {
			let body = this.body?.render(room + 2 * this.pad) ?? [];
			if (!minimal) lines.push("");
			if (!minimal && this.active && this.expanded !== true && body.length > 3) {
				lines.push(theme.fg("dim", "…"));
				body = body.slice(-3);
			}
			// Reuse Pi's transformed, wrapped Markdown. Minimal mode keeps Pi's default thinking italics.
			lines = lines.concat(body.map(line => {
				const inner = sliceByColumn(line, this.pad, room, true);
				return minimal ? inner : inner.replaceAll("\x1b[3m", "");
			}));
		}
		const settledRail = theme.fg("dim", "┃");
		const rows = lines.map((line, index) => {
			if (minimal) {
				if (index === 0) return truncateToWidth(line, width);
				return (railWidth ? theme.fg("dim", "┃ ") : "") + theme.italic(truncateToWidth(line, room));
			}
			const rail = open ? (phase < 0 ? settledRail : this.accent("┃", phase, index)) + "  " : "   ";
			return margin + (railWidth ? rail : "") + truncateToWidth(line, room);
		});
		this.cache = { width, phase, minimal, themeName, rows };
		return rows;
	}
}

function createAssistantMarkdownTheme(base: MarkdownTheme, theme: Theme): MarkdownTheme {
	return {
		...base,
		heading(text) {
			const extra = grokExtra(theme);
			if (!extra) return base.heading(text);
			const isH1 = text.includes("\x1b[4m");
			const clean = text.replace(/\x1b\[(?:4|24)m/g, "");
			return fgSlot(theme, isH1 ? extra.mdH1 : extra.mdH2, "mdHeading", clean, { bold: true });
		},
		link: (text) => theme.style(text, { fg: "mdLink", underline: true }),
		code: (text) => theme.style(text, { fg: "mdCode", bold: true }),
		quoteBorder: (text) => theme.style(text, { fg: "mdQuoteBorder", dim: true }),
	};
}

function createThinkingMarkdownTheme(base: MarkdownTheme, theme: Theme): MarkdownTheme {
	return {
		...base,
		code(text) {
			const extra = grokExtra(theme);
			if (!extra) return base.code(text);
			return fgSlot(theme, extra.thinkingCode, "thinkingText", text, { bold: true });
		},
	};
}

function paintCodeLine(line: string, leftPad: number, width: number, bgAnsi: string): string {
	const rightPad = width >= leftPad + 12 ? 4 : 0;
	const boxEnd = width - rightPad;
	const plainLen = visibleWidth(line);
	if (plainLen <= leftPad) return line;
	const prefix = sliceByColumn(line, 0, leftPad, true);
	const body = sliceByColumn(line, leftPad, Math.max(0, boxEnd - leftPad), true);
	const bodyWidth = visibleWidth(body);
	const fill = " ".repeat(Math.max(0, boxEnd - leftPad - bodyWidth));
	const paintedBody = body.replaceAll("\x1b[49m", `\x1b[49m${bgAnsi}`);
	return `${prefix}${bgAnsi}${paintedBody}${fill}\x1b[49m${" ".repeat(rightPad)}`;
}

function styleAssistantMarkdown(
	mdComponent: Markdown,
	theme: Theme,
	grokMdTheme: MarkdownTheme,
	padX: number,
): () => void {
	const md = mdInternals(mdComponent);
	const originalTheme = md.theme;
	const originalDefaultStyle = md.defaultTextStyle;
	const originalPadX = md.paddingX;
	const originalRender = md.render.bind(mdComponent);
	md.theme = grokMdTheme;
	md.defaultTextStyle = {
		color: (text: string) => fgSlot(theme, grokExtra(theme)?.mdText, "text", text),
	};
	md.paddingX = padX;
	md.invalidate();
	md.render = (width: number): readonly string[] => {
		const extra = grokExtra(theme);
		md.paddingX = width >= 16 ? padX : Math.min(originalPadX, 1);
		const lines = originalRender(width);
		if (!extra) return lines;
		const h3Ansi = fgAnsiFor(theme, extra.mdH3, "mdHeading");
		const codeBgAnsi = theme.getBgAnsi("toolPendingBg");
		const hasCodeBg = codeBgAnsi !== "\x1b[49m";
		let inCode = false;
		let changed = false;
		const out = lines.map((line) => {
			const trimmed = stripTerminalSequences(line).trim();
			if (trimmed.startsWith("```")) {
				inCode = !inCode;
				return line;
			}
			if (inCode && hasCodeBg) {
				changed = true;
				return paintCodeLine(line, md.paddingX, width, codeBgAnsi);
			}
			if (/^###+\s/.test(trimmed)) {
				changed = true;
				return line.replace(/\x1b\[38;2;\d+;\d+;\d+m/, h3Ansi);
			}
			return line;
		});
		return changed ? out : lines;
	};
	return () => {
		md.theme = originalTheme;
		md.defaultTextStyle = originalDefaultStyle;
		md.paddingX = originalPadX;
		md.render = originalRender;
		md.invalidate();
	};
}

/** Pi exposes assistant components but has no assistant renderer registration. Decorate only the
 * mounted transcript instances, leaving their Markdown, tool handling and OSC prompt zones intact. */
export class ThinkingTranscript {
	private durations = new WeakMap<AssistantMessage, Durations>();
	private current: Durations = {};
	private timer?: { index: number; start: number };
	private currentMessage?: AssistantMessage;
	private chat?: Container;
	private mounted = new Map<Component, () => void>();
	private count = 0;
	private last?: Component;
	private selected?: ThinkingBlock;
	private latest?: ThinkingBlock;
	private enabled = true;

	private readonly pi: ExtensionAPI;
	private readonly tui: TUI;
	private readonly theme: Theme;

	constructor(pi: ExtensionAPI, tui: TUI, theme: Theme) {
		this.pi = pi;
		this.tui = tui;
		this.theme = theme;
	}

	startMessage() { this.current = {}; this.currentMessage = undefined; this.timer = undefined; }

	updateMessage(message: AssistantMessage, index?: number, end = false) {
		this.currentMessage = message;
		this.durations.set(message, this.current);
		if (this.timer && (index !== this.timer.index || end)) {
			this.current[this.timer.index] = Math.round(performance.now() - this.timer.start);
			this.timer = undefined;
		}
		if (!end && index !== undefined && !this.timer) this.timer = { index, start: performance.now() };
	}

	get thinkingSince() { return this.timer?.start; }
	get thinking() { return this.timer !== undefined; }

	save(message: AssistantMessage, id: string) {
		const ms = this.durations.get(message);
		if (ms && Object.keys(ms).length) this.pi.appendEntry(TIMING_ENTRY, { id, ms });
	}

	restore(manager: ExtensionContext["sessionManager"]) {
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
		if (!this.selected) return false;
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
			if (chat instanceof Container) this.chat = chat;
		}
		if (!this.chat) return;
		const children = this.chat.children;
		if (children[this.count - 1] !== this.last) {
			const present = new Set(children);
			for (const [component, restore] of this.mounted) {
				if (!present.has(component)) { restore(); this.mounted.delete(component); }
			}
			this.count = 0;
			this.selected = this.latest = undefined;
		}
		for (; this.count < children.length; this.count++) {
			const child = children[this.count];
			if (this.mounted.has(child)) continue;
			if (child instanceof AssistantMessageComponent) this.decorate(child);
			else if (child instanceof UserMessageComponent) this.decorateUser(child);
			else if (child instanceof SkillInvocationMessageComponent) {
				this.mounted.set(child, decorateSkill(child, this.theme, () => this.tui.mode === "fullscreen"));
			} else if (child instanceof Text) {
				this.mounted.set(child, alignNotice(child, () => this.tui.mode === "fullscreen", () => this.pi.getSettings().outputPad ?? 1));
			} else if (isPluginRecord(child)) {
				const restore = alignPluginRecord(child, () => this.tui.mode === "fullscreen");
				if (restore) this.mounted.set(child, restore);
			}
		}
		this.last = children.at(-1);
	}

	private decorateUser(component: UserMessageComponent) {
		const originalRender = component.render.bind(component);
		let cached: { source: readonly string[]; width: number; themeName: string | undefined; lines: string[] } | undefined;
		const getInner = () => component.children[0];
		const applyPad = (width: number) => {
			const inner = getInner();
			if (inner instanceof Markdown) {
				const md = mdInternals(inner);
				const targetPad = this.tui.mode === "fullscreen" && width >= 12 ? USER_PAD_X : 1;
				if (md.paddingX !== targetPad) {
					md.paddingX = targetPad;
					md.invalidate();
				}
			}
		};
		const decoratedRender = (width: number): readonly string[] => {
			if (!this.enabled || this.tui.mode !== "fullscreen" || width < 12) {
				applyPad(width);
				return originalRender(width);
			}
			applyPad(width);
			const innerLines = originalRender(width - USER_MARGIN_X * 2);
			if (innerLines.length === 0) return innerLines;
			const themeName = this.theme.name;
			if (cached?.source === innerLines && cached.width === width && cached.themeName === themeName) {
				return cached.lines;
			}
			const chevronAnsi = this.theme.fg("accent", "❯") + this.theme.getFgAnsi("userMessageText");
			const margin = " ".repeat(USER_MARGIN_X);
			let coloredChevron = false;
			const lines = innerLines.map((line) => {
				const osc = OSC133_PREFIX.exec(line)?.[0] ?? "";
				let body = osc ? line.slice(osc.length) : line;
				if (!coloredChevron && body.includes("❯")) {
					body = body.replace("❯", chevronAnsi);
					coloredChevron = true;
				}
				return `${osc}${margin}${body}${margin}`;
			});
			cached = { source: innerLines, width, themeName, lines };
			return lines;
		};
		component.render = decoratedRender;
		this.mounted.set(component, () => {
			if (component.render === decoratedRender) component.render = originalRender;
			const inner = getInner();
			if (inner instanceof Markdown) {
				mdInternals(inner).paddingX = this.pi.getSettings().outputPad ?? 1;
				inner.invalidate();
			}
		});
	}

	private decorate(component: AssistantMessageComponent) {
		const content = component.children[0];
		if (!(content instanceof Container)) return;
		const initial = this.pi.getSettings();
		let pad: number = initial.outputPad ?? 1;
		let hidden = Boolean(initial.hideThinkingBlock);
		const blocks = new Map<number, ThinkingBlock>();
		const markdownRestores = new Map<Markdown, () => void>();
		const update = component.updateContent;
		const setHidden = component.setHideThinkingBlock;
		const setPad = component.setOutputPad;

		const decorateContent: typeof update = (message, streaming) => {
			update.call(component, message, streaming);
			if (!this.enabled) return;
			const fullscreen = this.tui.mode === "fullscreen";
			const assistantTheme = fullscreen ? createAssistantMarkdownTheme(getBaseMarkdownTheme(component), this.theme) : undefined;
			const thinkingTheme = fullscreen ? createThinkingMarkdownTheme(getBaseMarkdownTheme(component), this.theme) : undefined;
			const slots = content.children.flatMap((child, index) => child instanceof MouseRegion || child instanceof Markdown ? [index] : []);
			const thinkingObjects = new Set<Component>();
			const activeIndex = message === this.currentMessage ? this.timer?.index : undefined;
			let inserted = 0;
			for (const run of thinkingRuns(message, this.durations.get(message))) {
				const active = activeIndex !== undefined && activeIndex >= run.start && activeIndex < run.end;
				if (!run.hasText && !active && run.ms === undefined) continue;
				const nativeSlot = slots[run.visibleBlocks];
				if (run.hasText && nativeSlot === undefined) continue;
				const body = run.hasText ? content.children[nativeSlot + inserted] : undefined;
				if (body) thinkingObjects.add(body);
				if (body instanceof MouseRegion && thinkingTheme) {
					const inner = mouseRegionChild(body);
					if (inner instanceof Markdown && !markdownRestores.has(inner)) {
						const md = mdInternals(inner);
						const originalTheme = md.theme;
						md.theme = thinkingTheme;
						md.invalidate();
						markdownRestores.set(inner, () => { md.theme = originalTheme; md.invalidate(); });
					}
				}
				const block = blocks.get(run.start) ?? new ThinkingBlock(this.theme, this.tui, () => hidden);
				blocks.set(run.start, block);
				block.update(body, pad, active, run.ms);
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
				const region = new MouseRegion(block, event => {
					if (event.type !== "click" || event.button !== "left") return undefined;
					this.selected = block;
					block.setExpanded();
					return { handled: true };
				});
				thinkingObjects.add(region);
				content.children[nativeSlot + inserted] = region;
			}
			if (fullscreen && assistantTheme) {
				for (const child of content.children) {
					if (thinkingObjects.has(child)) continue;
					if (child instanceof Markdown && !markdownRestores.has(child)) {
						markdownRestores.set(child, styleAssistantMarkdown(child, this.theme, assistantTheme, ASSISTANT_PAD_X));
					}
				}
			}
		};
		const changeVisibility = (hide: boolean) => {
			hidden = hide;
			setHidden.call(component, false);
			if (this.enabled) for (const block of blocks.values()) block.setExpanded(!hide);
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
