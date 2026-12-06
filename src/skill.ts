import type { MarkdownTransformer, ParsedSkillBlock, SkillInvocationMessageComponent, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, type MarkdownTheme, MouseRegion, stripTerminalSequences, type TerminalColorMode, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { fgSlot, grokExtra } from "./palette.ts";
import { singleLine, terminalText, toolRowLayout } from "./tools.ts";

/** Pi exposes the skill component but no renderer hook. Read its parsed invocation and
 * Markdown context so live and restored messages use the same source and transformers. */
interface SkillDisplay {
	skillBlock: ParsedSkillBlock;
	expanded: boolean;
	paddingX: number;
	markdownTheme: MarkdownTheme;
	markdownTransformers: readonly MarkdownTransformer[];
	messageId?: string;
	timestamp?: string;
}

export function decorateSkill(component: SkillInvocationMessageComponent, theme: Theme, fullscreen: () => boolean): () => void {
	// SAFETY: the mounted Pi 1.8 SkillInvocationMessageComponent initializes these fields
	// in its constructor and inherits paddingX from Box. Their declarations are private.
	const host = component as unknown as SkillDisplay;
	const { name, content, location } = host.skillBlock;
	const body = new Markdown(stripTerminalSequences(content), 0, 0, host.markdownTheme, { color: text => theme.fg("toolOutput", text) }, {
		transform(source, availableWidth) {
			const context = { messageType: "custom" as const, isStreaming: false, availableWidth, messageId: host.messageId, timestamp: host.timestamp };
			for (const transform of host.markdownTransformers) {
				try {
					const next = transform(source, context);
					if (typeof next === "string") source = next;
				} catch { /* Pi continues with the current Markdown if a transformer fails. */ }
			}
			return source;
		},
	});
	let cache: {
		width: number;
		open: boolean;
		full: boolean;
		pad: number;
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		lines: string[];
	} | undefined;
	const view = new Container();
	view.addChild(new MouseRegion({
		invalidate() { cache = undefined; body.invalidate(); },
		render(width) {
			if (width < 1) return [];
			const full = fullscreen();
			const { expanded: open, paddingX: pad } = host;
			const themeName = theme.name;
			const colorMode = theme.getColorMode();
			const themeColors = theme.colors;
			if (
				cache &&
				cache.width === width &&
				cache.open === open &&
				cache.full === full &&
				cache.pad === pad &&
				cache.themeName === themeName &&
				cache.colorMode === colorMode &&
				cache.themeColors === themeColors
			) {
				return cache.lines;
			}
			const frame = full ? theme.fg("muted", "┃") : "";
			const { prefix, separator, bodyWidth } = toolRowLayout(width, full, pad, frame);
			const marker = fgSlot(theme, grokExtra(theme)?.accentTool, "muted", "◆ ");
			const title = marker + theme.style("Skill", { fg: "toolTitle", bold: true }) + theme.fg("toolTitle", ` · ${singleLine(name)}`);
			const lines = [prefix + truncateToWidth(title, bodyWidth)];
			if (open) {
				const rail = !full && bodyWidth > 2 ? theme.fg("muted", "│ ") : "";
				const room = bodyWidth - visibleWidth(rail);
				const sourcePath = terminalText(location).replace(/\n/g, " ");
				for (const line of wrapTextWithAnsi(sourcePath, room)) {
					lines.push(prefix + rail + theme.fg("muted", truncateToWidth(line, room)));
				}
				const markdown = body.render(room);
				if (full && markdown.length) lines.push(separator);
				for (const line of markdown) lines.push(prefix + rail + truncateToWidth(line, room));
			}
			cache = { width, open, full, pad, themeName, colorMode, themeColors, lines };
			return lines;
		},
	}, event => {
		if (event.type !== "click" || event.button !== "left") return undefined;
		component.setExpanded(!host.expanded);
		return { handled: true };
	}));

	const { render, handleMouse, invalidate } = component;
	component.render = width => view.render(width);
	component.handleMouse = event => view.handleMouse(event);
	component.invalidate = () => { invalidate.call(component); view.invalidate(); };
	return () => {
		component.render = render;
		component.handleMouse = handleMouse;
		component.invalidate = invalidate;
	};
}
