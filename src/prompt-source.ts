import type { UserMessage } from "@earendil-works/pi-ai";
import { parseSkillBlock, SkillInvocationMessageComponent, type ExtensionContext, type ParsedSkillBlock, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { type Component, type Container, Spacer } from "@earendil-works/pi-tui";

function imageOnly(message: UserMessage): boolean {
	return Array.isArray(message.content) && message.content.some(part => part.type === "image") &&
		!message.content.some(part => part.type === "text" && part.text.length);
}

// Pi's live user components have no entry ID. Match them to actual user events in
// mount order. Persisted components already carry the ID of their source message.
export class PromptSources {
	private pending: { text: string; skill: ParsedSkillBlock | null; message: UserMessage }[] = [];
	private readonly added = new WeakSet<Component>();
	private readonly images = new WeakMap<Component, UserMessage>();

	start(message: UserMessage, chat: Container | undefined, pad: number) {
		const text = typeof message.content === "string" ? message.content : message.content.map(part => part.type === "text" ? part.text : "").join("");
		if (text) this.pending.push({ text, skill: parseSkillBlock(text), message });
		else if (imageOnly(message) && chat) this.addImageRow(chat, chat.children.length, message, pad);
	}

	get(component: Component, id?: string) {
		const image = this.images.get(component);
		if (image || id || !this.pending.length) return image;
		// SAFETY: Pi 1.8 stores text on UserMessageComponent and its parsed block on SkillInvocationMessageComponent.
		const host = component as { text?: string; skillBlock?: ParsedSkillBlock };
		const index = component instanceof SkillInvocationMessageComponent
			? this.pending.findIndex(({ skill }) => skill && skill.name === host.skillBlock?.name && skill.userMessage === host.skillBlock.userMessage)
			: this.pending.findIndex(({ text }) => text === host.text);
		return index < 0 ? undefined : this.pending.splice(index, 1)[0].message;
	}

	private addImageRow(chat: Container, index: number, user: UserMessage, pad: number, id?: string, timestamp?: string) {
		const row = new UserMessageComponent("", undefined, pad, [], id, timestamp);
		const rows = index > 0 ? [new Spacer(1), row] : [row];
		chat.children.splice(index, 0, ...rows);
		for (const child of rows) this.added.add(child);
		this.images.set(row, user);
	}

	restoreImages(chat: Container, manager: ExtensionContext["sessionManager"], pad: number) {
		// Pi omits image-only messages entirely. Insert them at their actual position in the
		// same compaction-aware projection that Pi uses when rebuilding the transcript.
		const entries = manager.buildContextEntries();
		if (!entries.some(entry => entry.type === "message" && entry.message.role === "user" && imageOnly(entry.message))) return;
		const positions = new Map<string, number>();
		const present = new Set<UserMessage>();
		chat.children.forEach((child, index) => {
			const host = child as { messageId?: string; entry?: { id?: string } };
			const id = host.messageId ?? host.entry?.id;
			if (id && !positions.has(id)) positions.set(id, index);
			const image = this.images.get(child);
			if (image) present.add(image);
		});
		let insert = chat.children.length;
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			const position = positions.get(entry.id);
			if (position !== undefined) {
				insert = position > 0 && chat.children[position - 1] instanceof Spacer ? position - 1 : position;
			} else if (entry.type === "message" && entry.message.role === "user" && imageOnly(entry.message) && !present.has(entry.message)) {
				this.addImageRow(chat, insert, entry.message, pad, entry.id, entry.timestamp);
			}
		}
	}

	dispose(chat?: Container) {
		this.pending = [];
		if (chat) for (const child of [...chat.children]) {
			if (this.added.has(child)) chat.removeChild(child);
		}
	}
}
