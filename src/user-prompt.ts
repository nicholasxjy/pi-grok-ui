import type { Theme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Markdown, type Component, type TerminalColorMode, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { PromptAttachmentPart } from "./prompt-attachments.ts";
import { fgAnsiFor, hasBg } from "./palette.ts";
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
	const normal = theme.getFgAnsi("userMessageText");
	const skillColor = fgAnsiFor(theme, "customMessageLabel");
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
	const rightPad = margin ? 1 : 0;
	const bandWidth = Math.max(1, width - 2 * margin);
	const markerWidth = bandWidth >= 6 ? 2 : 0;
	const available = Math.max(1, bandWidth - markerWidth - rightPad);
	const time = full && clock && available >= 14 ? `  ${clock}` : "";
	const room = Math.max(1, available - (time ? time.length + 1 : 0));
	const { styled, plain } = promptContent(source, options, theme, full, room);
	const wrapped = wrapTextWithAnsi(styled.replace(/\n$/, ""), room);
	if (!full) {
		const pointer = theme.fg("accent", "❯ ");
		const all = wrapped.map((line, i) => {
			const marker = markerWidth ? (i === 0 ? pointer : "  ") : "";
			return "\x1b[1m" + marker + truncateToWidth(line, room, "") + "\x1b[0m";
		});
		return { all, preview: all };
	}
	const marginText = " ".repeat(margin);
	const tinted = hasBg(theme, "userMessageBg");
	const band = (body: string) => {
		const pad = " ".repeat(Math.max(0, bandWidth - visibleWidth(body)));
		return marginText + (tinted ? theme.bg("userMessageBg", body + pad) : body) + marginText;
	};
	function row(line: string, index: number) {
		const bar = markerWidth ? theme.fg("accent", "▎ ") : "";
		const fitted = truncateToWidth(line, room, "");
		const gap = index === 0 && time ? " ".repeat(Math.max(0, available - time.length - visibleWidth(fitted))) : "";
		const tail = index === 0 && time ? gap + theme.fg("dim", time) : "";
		return band(bar + fitted + "\x1b[39m" + tail);
	}
	const all = wrapped.map(row);
	const estimatedRows = plain.replace(/\n$/, "").split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(visibleWidth(line) / 60)), 0);
	if (wrapped.length <= 3 || estimatedRows <= 3) return { all, preview: all };
	const suffix = room > 1 ? " …" : "…";
	const reduced = room - suffix.length;
	const end = reduced ? wrapTextWithAnsi(wrapped[2].trimEnd(), reduced)[0] : "";
	return { all, preview: [all[0], all[1], row(end + theme.fg("dim", suffix), 2)] };
}

function promptView(component: Component, source: PromptSource, theme: Theme, fullscreen: () => boolean, options: PromptOptions): Component {
	const clock = localTime(options.timestamp);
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
		if (child instanceof Markdown) {
			native = child;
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
