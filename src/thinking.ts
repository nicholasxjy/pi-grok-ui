import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, MouseRegion, Spacer, matchesKey, mixColors, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";

const TIMING_ENTRY = "pi-grok-ui:thinking-duration";
type Durations = Record<number, number>;

function elapsed(ms: number): string {
	if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
	const seconds = Math.round(ms / 1000);
	return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

/** Preserve the background after an inline Markdown style resets its SGR attributes. */
function paint(theme: Theme, line: string, width: number): string {
	const bg = theme.getBgAnsi("customMessageBg");
	return theme.bg("customMessageBg", line.replace(/\x1b\[(?:0|49)?m/g, reset => reset + bg) + " ".repeat(Math.max(0, width - visibleWidth(line))));
}

function answerSurface(markdown: Markdown, theme: Theme, tui: TUI, pad: number): Component {
	let source: readonly string[] | undefined;
	let rows: string[] = [];
	return {
		invalidate() { source = undefined; markdown.invalidate(); },
		render(width) {
			if (tui.mode === "regular") return markdown.render(width);
			const inset = width >= 20 ? Math.max(0, 5 - pad) : 0;
			const lines = markdown.render(Math.max(1, width - 2 * inset));
			if (source !== lines) {
				source = lines;
				rows = lines.map(line => paint(theme, " ".repeat(inset) + theme.fg("toolOutput", line), width));
			}
			return rows;
		},
	};
}

// Pi groups consecutive thinking chunks into a single interactive region.
function* thinkingRuns(message: AssistantMessage, times?: Durations) {
	for (let i = 0; i < message.content.length;) {
		if (message.content[i].type !== "thinking") { i++; continue; }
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
		yield { start, end: i, hasText, ms };
	}
}

class ThinkingBlock implements Component {
	private body?: Component;
	private pad = 0;
	private expanded?: boolean;
	private cache?: { width: number; phase: number; minimal: boolean; rows: string[] };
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
		if (phase < 0) return this.theme.fg("dim", glyph);
		const colors = this.theme.colors;
		const peak = this.theme.appearance === "light" ? colors.toolOutput : colors.scrollbarThumb;
		const amount = (1 + Math.cos((phase - row) * Math.PI / 8)) / 2;
		return this.theme.style(glyph, { fg: mixColors(colors.customMessageBg, peak, amount, "srgb") });
	}

	invalidate() { this.cache = undefined; this.body?.invalidate(); }

	render(width: number): readonly string[] {
		if (width < 1) return [];
		const minimal = this.tui.mode === "regular";
		const open = this.open;
		const phase = this.active && open && !minimal ? Math.floor(performance.now() / 80) % 16 : -1;
		if (this.cache?.width === width && this.cache.phase === phase && this.cache.minimal === minimal) return this.cache.rows;
		const { theme } = this;
		const margin = !minimal && width >= 12 ? "  " : "";
		const desiredRailWidth = minimal ? 2 : 3;
		const railWidth = width > margin.length + 3 ? desiredRailWidth : 0;
		const room = width - margin.length - railWidth;
		const bright = open && !this.active;
		const label = theme.bold(theme.fg(bright ? "text" : "dim", this.active ? "Thinking…" : "Thought"));
		const detail = !this.active && this.ms !== undefined ? ` for ${elapsed(this.ms)}` : "";
		const header = this.accent("◆", phase) + " " + label + theme.fg("dim", detail);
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
		const rows = lines.map((line, index) => {
			if (minimal) {
				if (index === 0) return truncateToWidth(line, width);
				return (railWidth ? theme.fg("dim", "┃ ") : "") + theme.italic(truncateToWidth(line, room));
			}
			const rail = open ? this.accent("┃", phase, index) + "  " : "   ";
			return paint(theme, margin + (railWidth ? rail : "") + truncateToWidth(line, room), width);
		});
		this.cache = { width, phase, minimal, rows };
		return rows;
	}
}

/** Pi exposes assistant components but has no assistant renderer registration. Decorate only the
 * mounted transcript instances, leaving their Markdown, tool handling and OSC prompt zones intact. */
export class ThinkingTranscript {
	private durations = new WeakMap<AssistantMessage, Durations>();
	private current: Durations = {};
	private timer?: { index: number; start: number };
	private currentMessage?: AssistantMessage;
	private chat?: Container;
	private mounted = new Map<AssistantMessageComponent, () => void>();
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

	prepare() {
		// Both Pi renderers mount the document's header and chat under the same container.
		if (!this.chat) {
			for (const root of this.tui.children) {
				if (!(root instanceof Container)) continue;
				const chat = root.children.find(child => child instanceof Container && child.children.some(item => item instanceof AssistantMessageComponent));
				if (chat instanceof Container) { this.chat = chat; break; }
			}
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
			if (child instanceof AssistantMessageComponent && !this.mounted.has(child)) this.decorate(child);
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
		const update = component.updateContent;
		const decorateContent: typeof update = (message, streaming) => {
			update.call(component, message, streaming);
			if (!this.enabled) return;
			const regions = content.children.flatMap((child, index) => child instanceof MouseRegion ? [index] : []);
			const activeIndex = message === this.currentMessage ? this.timer?.index : undefined;
			let region = 0;
			for (const run of thinkingRuns(message, this.durations.get(message))) {
				const active = activeIndex !== undefined && activeIndex >= run.start && activeIndex < run.end;
				let slot = run.hasText ? regions[region++] : undefined;
				if (slot === undefined && active && !run.hasText && run.end === message.content.length) {
					// Pi creates the mouse region only after the first non-empty delta.
					content.addChild(new Spacer(1));
					slot = content.children.length;
				}
				if (slot === undefined) continue;
				const block = blocks.get(run.start) ?? new ThinkingBlock(this.theme, this.tui, () => hidden);
				blocks.set(run.start, block);
				block.update(content.children[slot], pad, active, run.ms);
				this.latest = block;
				content.children[slot] = new MouseRegion(block, event => {
					if (event.type !== "click" || event.button !== "left") return undefined;
					this.selected = block;
					block.setExpanded();
					return { handled: true };
				});
			}
			for (const [index, child] of content.children.entries()) {
				if (!(child instanceof Markdown)) continue;
				content.children[index] = answerSurface(child, this.theme, this.tui, pad);
			}
		};
		const setHidden = component.setHideThinkingBlock;
		const changeVisibility = (hide: boolean) => {
			hidden = hide;
			setHidden.call(component, false);
			if (this.enabled) for (const block of blocks.values()) block.setExpanded(!hide);
		};
		const setPad = component.setOutputPad;
		const changePad = (value: number) => { pad = value; setPad.call(component, value); };
		component.updateContent = decorateContent;
		component.setOutputPad = changePad;
		component.setHideThinkingBlock = changeVisibility;
		this.mounted.set(component, () => {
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
