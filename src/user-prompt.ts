import type { Theme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Markdown, type Component, type TerminalColorMode, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { PromptAttachmentPart } from "./prompt-attachments.ts";
import { fgAnsiFor, grokExtra } from "./palette.ts";
import { terminalText } from "./tools.ts";

// Pi 1.8 builds each user message from one Markdown child. Reuse its source and
// composed transform (including the message ID), before Markdown consumes literal syntax.
interface PromptSource {
	text: string;
	paddingX: number;
	options?: { transform?(text: string, width: number): string };
}

export interface PromptOptions {
	timestamp?: string | number;
	displayText?: string;
	attachments?: readonly PromptAttachmentPart[];
	skills?: ReadonlySet<string>;
	templates?: ReadonlySet<string>;
	invocation?: string;
	requestRender?(): void;
	onSelect?(setExpanded: (open: boolean) => boolean): void;
}

const slashToken = /(?<!\S)\/[^\s/]+(?=\s|$)/gu;
const promptLines = new WeakMap<Component, readonly string[]>();
const expanders = new WeakMap<Component, (open: boolean) => boolean>();
export const getPromptLines = (component: Component) => promptLines.get(component);
function setPromptLines(component: Component, lines: readonly string[] | undefined) {
	if (lines) promptLines.set(component, lines);
	else promptLines.delete(component);
}
export function setPromptExpanded(component: Component, open: boolean): boolean {
	return expanders.get(component)?.(open) ?? false;
}

export function localTime(timestamp: PromptOptions["timestamp"]): string {
	if (timestamp === undefined) return "";
	const date = new Date(timestamp);
	if (!Number.isFinite(date.getTime())) return "";
	const hours = date.getHours();
	return `${hours % 12 || 12}:${String(date.getMinutes()).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}

function promptContent(source: PromptSource, options: PromptOptions, theme: Theme, full: boolean, room: number) {
	const normal = full || !grokExtra(theme) ? theme.getFgAnsi("userMessageText") : "\x1b[39m";
	const skillColor = fgAnsiFor(theme, grokExtra(theme)?.command, "customMessageLabel");
	const textPart = (value: string) => {
		const plain = terminalText(source.options?.transform?.(value, room) ?? value);
		const styled = plain.replace(slashToken, (token, offset: number) =>
			(options.invocation === token && offset === 0) || options.skills?.has(token) || options.templates?.has(token) ? skillColor + token + normal : token);
		return { plain, styled: normal + styled };
	};
	if (!options.attachments) return textPart(options.displayText ?? source.text);
	let plain = "";
	let styled = "";
	let previousImage = false;
	for (const part of options.attachments) {
		const image = part.type === "image";
		const next = image ? {
			plain: part.spans.map(s => s.text).join(""),
			styled: part.spans.map(s => theme.fg(s.color, s.text)).join("") + normal,
		} : textPart(part.text);
		const gap = (image || previousImage) && /\S$/.test(plain) && /^\S/.test(next.plain) ? " " : "";
		plain += gap + next.plain;
		styled += gap + next.styled;
		previousImage = image;
	}
	return { plain, styled };
}

function renderPrompt(source: PromptSource, options: PromptOptions, theme: Theme, width: number, full: boolean, clock: string) {
	const margin = full && width >= 12 ? 2 : 0;
	const pad = margin ? 3 : Math.min(full ? source.paddingX : 0, Math.max(0, Math.floor((width - 2) / 2)));
	const right = margin ? 2 : pad;
	const bandWidth = width - 2 * margin;
	const markerWidth = bandWidth - pad - right >= 4 ? 2 : 0;
	const available = bandWidth - pad - right - markerWidth;
	const time = full && clock && available >= 12 ? `  ${clock}` : "";
	const room = available - (time ? 10 : 0);
	const { styled, plain } = promptContent(source, options, theme, full, room);
	const wrapped = wrapTextWithAnsi(styled.replace(/\n$/, ""), room);
	if (!full) {
		const pointer = grokExtra(theme) ? "\x1b[36m❯ " : theme.fg("accent", "❯ ");
		const all = wrapped.map((line, i) => {
			const marker = markerWidth ? (i === 0 ? pointer : "  ") : "";
			return "\x1b[1m" + marker + truncateToWidth(line, room, "") + "\x1b[0m";
		});
		return { all, preview: all };
	}
	const marginText = " ".repeat(margin);
	const band = (body: string) => marginText + theme.bg("userMessageBg", body + " ".repeat(bandWidth - visibleWidth(body))) + marginText;
	const blank = band("");
	const left = " ".repeat(pad);
	function row(line: string, index: number) {
		const marker = markerWidth ? theme.fg("accent", index === 0 ? "❯ " : "  ") : "";
		const fitted = truncateToWidth(line, room, "");
		const tail = index === 0 && time ? " ".repeat(available - time.length - visibleWidth(fitted)) + theme.fg("muted", time) : "";
		return band(left + marker + fitted + "\x1b[39m" + tail);
	}
	const all = [blank, ...wrapped.map(row), blank];
	// Grok estimates the default disclosure state at 60 cells, even in a narrow window.
	const estimatedRows = plain.replace(/\n$/, "").split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(visibleWidth(line) / 60)), 0);
	if (wrapped.length <= 3 || estimatedRows <= 3) return { all, preview: all };
	const suffix = room > 1 ? " …" : "…";
	const reduced = room - suffix.length;
	const end = reduced ? wrapTextWithAnsi(wrapped[2].trimEnd(), reduced)[0] : "";
	return { all, preview: [blank, all[1], all[2], row(end + theme.fg("userMessageText", suffix), 2), blank] };
}

function promptView(component: Component, source: PromptSource, theme: Theme, fullscreen: () => boolean, options: PromptOptions): Component {
	const clock = localTime(options.timestamp);
	// Keep the token colors of this submitted message when the active skills change.
	const aliases = options.skills;
	const skills = new Set(aliases?.size
		? (options.displayText ?? source.text).match(slashToken)?.filter(token => aliases.has(token)) : undefined);
	const display = { ...options, skills };
	let expanded = false;
	let cache: { width: number; full: boolean; themeName?: string; colors: unknown; mode: TerminalColorMode; all: string[]; preview: string[] } | undefined;
	function setExpanded(open: boolean) {
		if (!cache || cache.preview === cache.all || expanded === open) return false;
		expanded = open;
		options.requestRender?.();
		return true;
	}
	expanders.set(component, setExpanded);
	return {
		invalidate() { cache = undefined; },
		handleMouse(event) {
			if (event.type !== "click" || event.button !== "left" || !setExpanded(!expanded)) return;
			options.onSelect?.(setExpanded);
			return { handled: true };
		},
		render(width) {
			if (width < 1) return [];
			const full = skills.size > 0 || fullscreen();
			const mode = theme.getColorMode();
			if (!cache || cache.width !== width || cache.full !== full || cache.colors !== theme.colors || cache.themeName !== theme.name || cache.mode !== mode) {
				const lines = renderPrompt(source, display, theme, width, full, clock);
				setPromptLines(component, lines.all);
				cache = { width, full, themeName: theme.name, colors: theme.colors, mode, ...lines };
			}
			return expanded ? cache.all : cache.preview;
		},
	};
}

export function decorateUserPrompt(component: UserMessageComponent, theme: Theme, fullscreen: () => boolean, options: PromptOptions = {}, owner: Component = component): () => void {
	const original = component.render;
	let native: Markdown | undefined;
	let view: Component | undefined;
	function render(width: number) {
		const child = component.children[0];
		// setOutputPad rebuilds this child. Let Pi keep its own prompt zones and container cache.
		if (child instanceof Markdown) {
			native = child;
			// SAFETY: Pi 1.8 initializes these private Markdown fields in its constructor.
			view = promptView(owner, child as unknown as PromptSource, theme, fullscreen, options);
			component.children[0] = view;
		}
		return original.call(component, width);
	}
	component.render = render;
	return () => {
		if (component.render === render) component.render = original;
		if (native && component.children[0] === view) component.children[0] = native;
		setPromptLines(owner, undefined);
		expanders.delete(owner);
	};
}
