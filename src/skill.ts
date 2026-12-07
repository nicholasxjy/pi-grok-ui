import { SkillInvocationMessageComponent, UserMessageComponent, type MarkdownTransformer, type ParsedSkillBlock, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, type MarkdownTheme, MouseRegion, Spacer, stripTerminalSequences, type Component, type TerminalColorMode, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { terminalText, toolRowLayout } from "./tools.ts";
import { decorateUserPrompt, getPromptLines, setPromptExpanded, setPromptLines, type PromptOptions } from "./user-prompt.ts";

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

export function skillArgumentRows(children: readonly Component[], index: number) {
	const component = children[index];
	const spacer = children[index + 1];
	const user = children[index + 2];
	if (!(component instanceof SkillInvocationMessageComponent) || !(spacer instanceof Spacer) || !(user instanceof UserMessageComponent)) return;
	const skill = component as unknown as SkillDisplay;
	if (!skill.skillBlock.userMessage || (spacer as unknown as { lines: number }).lines !== 1) return;
	// Pi appends this exact pair synchronously. Live rows have no IDs, while restored
	// rows share the saved message ID and timestamp with the skill component.
	const { text, messageId, timestamp } = user as unknown as { text: string; messageId?: string; timestamp?: string };
	if (text === skill.skillBlock.userMessage && messageId === skill.messageId && timestamp === skill.timestamp) return [spacer, user] as const;
}

export function decorateSkill(
	component: SkillInvocationMessageComponent,
	theme: Theme,
	fullscreen: () => boolean,
	options: PromptOptions,
	chat: Container,
	index: number,
): () => void {
	// SAFETY: the mounted Pi 1.8 SkillInvocationMessageComponent initializes these fields
	// in its constructor and inherits paddingX from Box. Their declarations are private.
	const host = component as unknown as SkillDisplay;
	const { name, content, location, userMessage } = host.skillBlock;
	const invocation = `/skill:${name}`;
	const text = userMessage ? `${invocation} ${userMessage}` : invocation;
	const prompt = new UserMessageComponent(text, host.markdownTheme, host.paddingX, host.markdownTransformers, host.messageId, host.timestamp);
	const attachments = options.attachments && [
		{ type: "text" as const, text }, ...options.attachments.filter(part => part.type === "image"),
	];
	const restorePrompt = decorateUserPrompt(prompt, theme, fullscreen, { ...options, invocation, attachments });
	const argumentsRows = skillArgumentRows(chat.children, index);
	const restoreArguments = argumentsRows?.map(row => {
		const original = row.render;
		const hidden: readonly string[] = [];
		const suppressed = (width: number) => {
			const children = chat.children;
			if (children[index] !== component) index = children.indexOf(component);
			return index >= 0 && children[index + 1] === argumentsRows[0] && children[index + 2] === argumentsRows[1]
				? hidden
				: original.call(row, width);
		};
		row.render = suppressed;
		return () => { if (row.render === suppressed) row.render = original; };
	});
	let promptPad = host.paddingX;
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
		full: boolean;
		pad: number;
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		promptLines: readonly string[];
		lines: string[];
	} | undefined;
	const view = new Container();
	view.addChild(new MouseRegion({
		invalidate() { cache = undefined; body.invalidate(); prompt.invalidate(); },
		render(width) {
			const { expanded: open, paddingX: pad } = host;
			if (promptPad !== pad) {
				promptPad = pad;
				prompt.setOutputPad(pad);
			}
			let promptLines = prompt.render(width);
			if (promptLines.length && setPromptExpanded(prompt, open)) promptLines = prompt.render(width);
			setPromptLines(component, promptLines.length ? getPromptLines(prompt) ?? promptLines : undefined);
			if (!open || width < 1) return promptLines;
			const full = fullscreen();
			const themeName = theme.name;
			const colorMode = theme.getColorMode();
			const themeColors = theme.colors;
			if (cache && (cache.themeName !== themeName || cache.colorMode !== colorMode || cache.themeColors !== themeColors)) {
				body.invalidate();
			}
			if (
				cache &&
				cache.width === width &&
				cache.full === full &&
				cache.pad === pad &&
				cache.themeName === themeName &&
				cache.colorMode === colorMode &&
				cache.themeColors === themeColors &&
				cache.promptLines === promptLines
			) {
				return cache.lines;
			}
			const frame = full ? theme.fg("muted", "┃") : "";
			const { prefix, separator, bodyWidth } = toolRowLayout(width, full, pad, frame);
			const rail = !full && bodyWidth > 2 ? theme.fg("muted", "│ ") : "";
			const room = bodyWidth - visibleWidth(rail);
			const lines = [...promptLines];
			const sourcePath = terminalText(location).replace(/\n/g, " ");
			for (const line of wrapTextWithAnsi(sourcePath, room)) {
				lines.push(prefix + rail + theme.fg("muted", truncateToWidth(line, room)));
			}
			const markdown = body.render(room);
			if (full && markdown.length) lines.push(separator);
			for (const line of markdown) lines.push(prefix + rail + truncateToWidth(line, room));
			cache = { width, full, pad, themeName, colorMode, themeColors, promptLines, lines };
			return lines;
		},
	}, event => {
		if (event.type !== "click" || event.button !== "left") return undefined;
		component.setExpanded(!host.expanded);
		return { handled: true };
	}));

	const { render, handleMouse, invalidate } = component;
	const renderSkill: Component["render"] = width => view.render(width);
	const handleSkillMouse: typeof component.handleMouse = event => view.handleMouse(event);
	const invalidateSkill = () => { invalidate.call(component); view.invalidate(); };
	component.render = renderSkill;
	component.handleMouse = handleSkillMouse;
	component.invalidate = invalidateSkill;
	return () => {
		if (component.render === renderSkill) component.render = render;
		if (component.handleMouse === handleSkillMouse) component.handleMouse = handleMouse;
		if (component.invalidate === invalidateSkill) component.invalidate = invalidate;
		restoreArguments?.forEach(restore => restore());
		restorePrompt();
		setPromptLines(component, undefined);
	};
}
