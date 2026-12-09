import { SkillInvocationMessageComponent, UserMessageComponent, type MarkdownTransformer, type ParsedSkillBlock, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Container, type MarkdownTheme, Spacer } from "@earendil-works/pi-tui";
import { decorateUserPrompt, type PromptOptions } from "./user-prompt.ts";

// Pi's skill component stores its parsed invocation and Markdown context on the instance.
interface SkillDisplay {
	skillBlock: ParsedSkillBlock;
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
	options: PromptOptions,
	chat: Container,
	index: number,
	skillInvocation?: (name: string) => string,
): () => void {
	const host = component as unknown as SkillDisplay;
	const { name, userMessage } = host.skillBlock;
	const invocation = skillInvocation?.(name) ?? `/${name}`;
	const text = userMessage ? `${invocation} ${userMessage}` : invocation;
	const prompt = new UserMessageComponent(text, host.markdownTheme, host.paddingX, host.markdownTransformers, host.messageId, host.timestamp);
	const attachments = options.attachments && [
		{ type: "text" as const, text }, ...options.attachments.filter(part => part.type === "image"),
	];
	// Grok echoes slash invocations on a timestamped user band in both terminal modes.
	const restorePrompt = decorateUserPrompt(prompt, theme, () => true, { ...options, invocation, attachments }, component);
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
	const { render, handleMouse, invalidate } = component;
	let pad = host.paddingX;
	const renderSkill: Component["render"] = width => {
		if (pad !== host.paddingX) { pad = host.paddingX; prompt.setOutputPad(pad); }
		return prompt.render(width);
	};
	const handleSkillMouse = prompt.handleMouse.bind(prompt);
	const invalidateSkill = () => { invalidate.call(component); prompt.invalidate(); };
	component.render = renderSkill;
	component.handleMouse = handleSkillMouse;
	component.invalidate = invalidateSkill;
	return () => {
		if (component.render === renderSkill) component.render = render;
		if (component.handleMouse === handleSkillMouse) component.handleMouse = handleMouse;
		if (component.invalidate === invalidateSkill) component.invalidate = invalidate;
		restoreArguments?.forEach(restore => restore());
		restorePrompt();
	};
}
