import type { ImageContent, UserMessage } from "@earendil-works/pi-ai";
import { parseSkillBlock, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { startupFilePrompt } from "./prompt-attachments.ts";

const TEMPLATE_ENTRY = "pi-slate-ui:prompt-template";
const FILE_ENTRY = "pi-slate-ui:prompt-file";
const COMMAND_NAME = /^\/([^\s]+)/;

type Alias = { kind: "template"; text: string } | { kind: "file"; text: string; image: boolean };
type Prompt = { body: string; alias: Alias };
type PendingPrompt = Prompt & { message: UserMessage; previousLeaf: string | null };

function messageText({ content }: UserMessage): string {
	return typeof content === "string" ? content : content.map(part => part.type === "text" ? part.text : "").join("");
}

function hasImage({ content }: UserMessage): boolean {
	return typeof content !== "string" && content.some(part => part.type === "image");
}

/** Store a display alias for the actual user entry of a template or verified startup file prompt. */
export function installPromptDisplay(
	pi: Pick<ExtensionAPI, "on" | "getCommands" | "appendEntry">,
	args = process.argv.slice(2),
) {
	const saved = new Map<string, string>();
	let live = new WeakMap<UserMessage, string>();
	let sessionStarted = false;
	let matchStartupFile: ReturnType<typeof startupFilePrompt>;
	// null records an input which rules out matching this run to a single submission.
	let input: (Prompt & { images?: ImageContent[] }) | null | undefined;
	let starting: Prompt | undefined;
	let pending: PendingPrompt | undefined;

	function save(manager: ExtensionContext["sessionManager"]) {
		const prompt = pending;
		pending = undefined;
		if (!prompt || prompt.message.role !== "user" || messageText(prompt.message) !== prompt.body) return;
		const { alias, message } = prompt;
		if (alias.kind === "file" && alias.image && !hasImage(message)) return;
		// Pi appends the entry after message_end. Check the new entries by message identity.
		for (let entry = manager.getLeafEntry(); entry && entry.id !== prompt.previousLeaf;
			entry = entry.parentId === null ? undefined : manager.getEntry(entry.parentId)) {
			if (entry.type !== "message" || entry.message !== message) continue;
			const { id } = entry;
			if (!saved.has(id)) {
				if (alias.kind === "file") pi.appendEntry(FILE_ENTRY, { id, text: alias.text, image: alias.image });
				else pi.appendEntry(TEMPLATE_ENTRY, { id, command: alias.text });
				saved.set(id, alias.text);
			}
			break;
		}
	}

	function resetInput() {
		input = undefined;
		starting = undefined;
		pending = undefined;
	}

	function resetSession() {
		resetInput();
		matchStartupFile = undefined;
		saved.clear();
		live = new WeakMap();
	}

	pi.on("session_start", (event, ctx) => {
		const firstSession = !sessionStarted;
		sessionStarted = true;
		resetSession();
		if (ctx.mode !== "tui") return;
		if (firstSession && event.reason === "startup" && args.some(arg => arg.startsWith("@"))) {
			matchStartupFile = startupFilePrompt(args, ctx.cwd);
		}
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || (entry.customType !== TEMPLATE_ENTRY && entry.customType !== FILE_ENTRY)) continue;
			const data = entry.data as { id?: unknown; command?: unknown; text?: unknown; image?: unknown } | undefined;
			if (typeof data?.id !== "string") continue;
			const target = ctx.sessionManager.getEntry(data.id);
			if (target?.type !== "message" || target.message.role !== "user") continue;
			if (entry.customType === TEMPLATE_ENTRY && typeof data.command === "string" && COMMAND_NAME.test(data.command)) {
				saved.set(target.id, data.command);
			}
			if (entry.customType === FILE_ENTRY && typeof data.text === "string" &&
				(data.image === true ? hasImage(target.message) : data.image === false && data.text.startsWith("@") && data.text.length > 1)) {
				saved.set(target.id, data.text);
			}
		}
	});
	pi.on("session_shutdown", resetSession);
	pi.on("session_tree", () => {
		resetInput();
		matchStartupFile = undefined;
		live = new WeakMap();
	});

	pi.on("input", (event, ctx) => {
		const matchFile = matchStartupFile;
		matchStartupFile = undefined;
		if (ctx.mode !== "tui") return;
		// A regular or extension input can compete with the submission during Pi's async preflight.
		const sameTemplate = input?.alias.kind === "template" && input.body === event.text;
		const eligible = (input === undefined || sameTemplate) && event.source === "interactive" && !event.streamingBehavior && ctx.isIdle();
		input = null;
		if (!eligible) return;
		const { text, images } = event;
		const file = matchFile?.(text, images);
		if (file !== undefined) {
			input = { body: text, alias: { kind: "file", text: file, image: Boolean(images?.length) }, images };
			return;
		}
		const name = COMMAND_NAME.exec(text)?.[1];
		if (name && !name.startsWith("skill:") && pi.getCommands().find(command => command.name === name)?.source === "prompt") {
			input = { body: text, alias: { kind: "template", text } };
		}
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		const candidate = input;
		input = undefined;
		starting = undefined;
		if (!candidate || event.messageType !== "user") return;
		const { alias, body, images } = candidate;
		const matches = alias.kind === "file" ? event.prompt === body && event.images === images : event.prompt !== body;
		if (matches) starting = { body: event.prompt, alias };
	});
	pi.on("message_start", ({ message }, ctx) => {
		if (ctx.mode !== "tui") return;
		if (message.role === "user" && live.has(message)) return;
		save(ctx.sessionManager);
		if (message.role !== "user") return;
		const candidate = starting;
		starting = undefined;
		if (!candidate) return;
		const { alias, body } = candidate;
		const text = messageText(message);
		if (alias.kind === "file" && alias.image) {
			// After the startup source has matched, Pi may append image normalization notices.
			if (!hasImage(message) || (text !== body && !text.startsWith(`${body}\n\n`))) return;
		} else if (!text || text !== body || parseSkillBlock(text)) {
			return;
		}
		pending = { alias, body: text, message, previousLeaf: ctx.sessionManager.getLeafId() };
		live.set(message, alias.text);
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		save(ctx.sessionManager);
		resetInput();
	});

	return {
		get(messageId: string | undefined): string | undefined {
			return messageId === undefined ? undefined : saved.get(messageId);
		},
		getLive(message: UserMessage): string | undefined {
			return live.get(message);
		},
	};
}
