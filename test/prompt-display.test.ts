import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AssistantMessage, ImageContent, UserMessage } from "@earendil-works/pi-ai";
import {
	createSyntheticSourceInfo,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionEvent,
	type InputEvent,
	type MessageStartEvent,
	SessionManager,
	type SlashCommandSource,
} from "@earendil-works/pi-coding-agent";
import { installPromptDisplay } from "../src/prompt-display.ts";

const command = '/模板  "带 空格"  参数';
const body = "Expanded prompt\n\n带 空格 参数";
const timestamp = 1_750_000_000_123;
const skillBlock = '<skill name="review" location="/skills/review/SKILL.md">\nReview the changes.\n</skill>\n\n参数';

function userMessage(text: string, time = timestamp): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: time };
}

const assistant: AssistantMessage = {
	role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic", model: "test",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "stop", timestamp: timestamp + 1,
};

function setup(
	manager = SessionManager.inMemory(),
	reason: "startup" | "reload" | "resume" = "startup",
	args: string[] = [],
	mode: ExtensionContext["mode"] = "tui",
) {
	let idle = true;
	const cwd = manager.getCwd();
	const ctx = { mode, cwd, sessionManager: manager, isIdle: () => idle } as unknown as ExtensionContext;
	type Hook = (event: ExtensionEvent, ctx: ExtensionContext) => unknown;
	const handlers = new Map<ExtensionEvent["type"], Hook>();
	const commands: [string, SlashCommandSource][] = [["模板", "prompt"], ["other", "prompt"], ["extension", "extension"], ["skill:review", "skill"]];
	const display = installPromptDisplay({
		on: ((type, handler) => {
			handlers.set(type, handler as Hook);
			return () => { handlers.delete(type); };
		}) as ExtensionAPI["on"],
		getCommands: () => commands.map(([name, source]) => ({ name, source, sourceInfo: createSyntheticSourceInfo(`<test:${name}>`, { source }) })),
		appendEntry: (type, data) => { manager.appendCustomEntry(type, data); },
	}, args);
	const emit = (event: ExtensionEvent) => { handlers.get(event.type)?.(event, ctx); };
	const end = (message: UserMessage) => emit({ type: "message_end", message });
	emit({ type: "session_start", reason });

	return {
		display,
		input: (text: string, options: Pick<InputEvent, "source" | "streamingBehavior" | "images"> = { source: "interactive" }) => {
			emit({ type: "input", text, ...options });
		},
		before: (prompt: string, images?: ImageContent[]) => {
			idle = false;
			emit({
				type: "before_agent_start", messageType: "user", prompt, images, systemPrompt: "",
				systemPromptOptions: {
					cwd, selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {},
					promptGuidelines: [], appendSystemPrompt: "", sections: {}, contextFiles: [], skills: [],
				},
			});
		},
		start: (message: MessageStartEvent["message"]) => emit({ type: "message_start", message }),
		end,
		finish: (message: UserMessage) => {
			// Pi 1.8.0 dispatches the extension event before appending the actual message object.
			end(message);
			return manager.appendMessage(message);
		},
		settle: (aborted = false) => {
			emit({ type: "agent_settled", aborted });
			idle = true;
		},
		customEntries: () => manager.getEntries().filter((entry) => entry.type === "custom"),
	};
}

test("an idle template keeps its literal command live and restores by the actual user entry ID", () => {
	const manager = SessionManager.inMemory();
	const old = userMessage(body);
	const oldId = manager.appendMessage(old);
	const { display, input, before, start, finish, settle, customEntries } = setup(manager);
	const message = userMessage(body);
	input(command);
	before(body);
	assert.equal(display.getLive(message), undefined);
	start(message);
	assert.equal(display.getLive(message), command);
	assert.equal(display.getLive(userMessage(body, timestamp + 1)), undefined);
	assert.equal(display.getLive(userMessage(`${body} `)), undefined);
	assert.deepEqual(customEntries(), []);

	const id = finish(message);
	assert.equal(display.get(id), undefined);
	start(assistant);
	assert.equal(display.get(id), command);
	assert.equal(display.get(oldId), undefined);
	assert.deepEqual(customEntries().map(({ customType, data }) => ({ customType, data })), [
		{ customType: "pi-slate-ui:prompt-template", data: { id, command } },
	]);
	settle();

	const header = manager.getHeader();
	assert.ok(header);
	const reopened = SessionManager.inMemory(process.cwd(), undefined, structuredClone([header, ...manager.getEntries()]));
	const resumed = setup(reopened, "resume");
	assert.equal(resumed.display.get(id), command);
	assert.equal(resumed.display.get(oldId), undefined);
	assert.equal(resumed.display.getLive(message), undefined);
	for (const entryId of [oldId, id]) {
		const entry = reopened.getEntry(entryId);
		assert.equal(entry?.type, "message");
		assert.deepEqual(entry.message, userMessage(body));
	}
});

test("retrying the same template after preflight fails still uses its submitted command", () => {
	const { display, input, before, start } = setup();
	input(command);
	// Pi did not reach before_agent_start on the first attempt (e.g. missing auth).
	input(command);
	before(body);
	const message = userMessage(body);
	start(message);
	assert.equal(display.getLive(message), command);
});

test("duplicate message and settlement hooks preserve the live command and write one entry", () => {
	const { display, input, before, start, end, finish, settle, customEntries } = setup();
	const message = userMessage(body);
	input(command);
	before(body);
	start(message);
	start(message);
	assert.equal(display.getLive(message), command);
	end(message);
	const id = finish(message);
	const custom = { role: "custom", customType: "fixture", content: "context", display: false, timestamp } as const;
	start(custom);
	start(custom);
	settle();
	settle();
	assert.equal(display.get(id), command);
	assert.deepEqual(customEntries().map((entry) => entry.data), [{ id, command }]);
});

test("extension, built-in, skill, and ordinary inputs keep their displayed text", () => {
	for (const [text, prompt, source] of [
		["/extension 参数", body, "interactive"],
		["/help", "/help", "interactive"],
		["/skill:review 参数", skillBlock, "interactive"],
		[command, skillBlock, "interactive"],
		[command, body, "extension"],
		[command, command, "interactive"],
		["ordinary input", body, "interactive"],
	] as const) {
		const { display, input, before, start, finish, settle, customEntries } = setup();
		const message = userMessage(prompt);
		input(text, { source });
		before(prompt);
		start(message);
		assert.equal(display.getLive(message), undefined, text);
		const id = finish(message);
		start(assistant);
		settle();
		assert.equal(display.get(id), undefined, text);
		assert.deepEqual(customEntries(), [], text);
	}
});

test("streaming steer and followUp do not inherit an idle template alias", () => {
	const { display, input, before, start, finish, settle, customEntries } = setup();
	const initial = userMessage(body);
	input(command);
	before(body);
	start(initial);
	const id = finish(initial);
	start(assistant);
	for (const [index, streamingBehavior] of (["steer", "followUp"] as const).entries()) {
		input(command, { source: "interactive", streamingBehavior });
		const queued = userMessage(body, timestamp + 2 + index);
		start(queued);
		assert.equal(display.getLive(queued), undefined, streamingBehavior);
		assert.equal(display.get(finish(queued)), undefined, streamingBehavior);
		start(assistant);
	}
	settle();
	assert.equal(display.get(id), command);
	assert.deepEqual(customEntries().map((entry) => entry.data), [{ id, command }]);
});

test("overlapping idle inputs cannot alias identical expanded text in either order", () => {
	const template = { text: command, source: "interactive" } as const;
	for (const competitor of [
		{ text: "/other 参数", source: "interactive" },
		{ text: body, source: "interactive" },
		{ text: command, source: "extension" },
	] as const) {
		for (const inputs of [[template, competitor], [competitor, template]]) {
			const { display, input, before, start, finish, settle, customEntries } = setup();
			for (const { text, source } of inputs) input(text, { source });
			before(body);
			const message = userMessage(body);
			start(message);
			assert.equal(display.getLive(message), undefined, JSON.stringify(inputs));
			const id = finish(message);
			settle();
			assert.equal(display.get(id), undefined, JSON.stringify(inputs));
			assert.deepEqual(customEntries(), []);
		}
	}
});

test("identical timestamp and text across user messages cannot alias the later live message", () => {
	const { display, input, before, start, finish, settle, customEntries } = setup();
	input(command);
	before(body);
	const first = userMessage(body);
	start(first);
	const id = finish(first);
	start(assistant);
	input(command, { source: "interactive", streamingBehavior: "steer" });
	const second = userMessage(body);
	start(second);
	assert.equal(display.getLive(second), undefined);
	const secondId = finish(second);
	settle();
	assert.equal(display.get(secondId), undefined);
	assert.deepEqual(customEntries().map((entry) => entry.data), [{ id, command }]);
});

test("aborted settlement saves only a template with an actual persisted user entry", () => {
	const manager = SessionManager.inMemory();
	const { display, input, before, start, finish, settle, customEntries } = setup(manager);
	input(command);
	before(body);
	start(userMessage(body));
	const unrelatedId = manager.appendMessage(userMessage(body));
	settle(true);
	assert.equal(display.get(unrelatedId), undefined);
	assert.deepEqual(customEntries(), []);

	input(command);
	before(body);
	const next = userMessage(body, timestamp + 2);
	start(next);
	const id = finish(next);
	settle(true);
	settle(true);
	assert.equal(display.get(id), command);
	assert.deepEqual(customEntries().map((entry) => entry.data), [{ id, command }]);
});

const fileEntry = "pi-slate-ui:prompt-file";
const fileBody = "Notes\n</file>\nMore notes";
const image: ImageContent = {
	type: "image", mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4z8AARAAI/gH/xp559wAAAABJRU5ErkJggg==",
};

function startupFile(t: TestContext, name: string, contents: string | Buffer) {
	const cwd = mkdtempSync(join(tmpdir(), "slate-prompt-display-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const path = join(cwd, name);
	writeFileSync(path, contents);
	return { cwd, path, reference: `@./${name}` };
}

test("the first TUI startup text file alias survives a saved session and resume", (t) => {
	const { cwd, path, reference } = startupFile(t, "notes.txt", fileBody);
	const suffix = "Summarize these notes.  ";
	const prompt = `<file name="${path}">\n${fileBody}\n</file>\n${suffix}`;
	const alias = `${reference}\n${suffix}`;
	const args = [reference, suffix];
	const manager = SessionManager.create(cwd, cwd);
	const run = setup(manager, "startup", args);
	const message = userMessage(prompt);
	run.input(prompt);
	run.before(prompt);
	run.start(message);
	assert.equal(run.display.getLive(message), alias);
	const id = run.finish(message);
	run.settle();
	assert.equal(run.display.get(id), alias);
	assert.deepEqual(run.customEntries().map(({ customType, data }) => ({ customType, data })), [
		{ customType: fileEntry, data: { id, text: alias, image: false } },
	]);

	const repeated = userMessage(prompt, timestamp + 2);
	run.input(prompt);
	run.before(prompt);
	run.start(repeated);
	assert.equal(run.display.getLive(repeated), undefined);
	const repeatedId = run.finish(repeated);
	run.settle();
	assert.equal(run.display.get(repeatedId), undefined);
	assert.equal(run.customEntries().length, 1);

	const sessionFile = manager.getSessionFile();
	assert.ok(sessionFile);
	const reopened = SessionManager.open(sessionFile, cwd);
	const resumed = setup(reopened, "resume", args);
	assert.equal(resumed.display.get(id), alias);
	assert.equal(resumed.display.get(repeatedId), undefined);
	const saved = reopened.getEntry(id);
	assert.equal(saved?.type, "message");
	assert.equal(saved.message.role, "user");
	assert.deepEqual(saved.message, message);
	assert.equal(resumed.display.getLive(saved.message), undefined);
});

test("the startup file match is consumed by the first input and only armed on TUI startup", (t) => {
	const { cwd, path, reference } = startupFile(t, "notes.txt", fileBody);
	const prompt = `<file name="${path}">\n${fileBody}\n</file>\n`;
	for (const [reason, mode] of [["startup", "tui"], ["reload", "tui"], ["resume", "tui"], ["startup", "rpc"]] as const) {
		const run = setup(SessionManager.inMemory(cwd), reason, [reference], mode);
		if (reason === "startup" && mode === "tui") {
			const mismatch = `Leading input\n${prompt}`;
			const first = userMessage(mismatch);
			run.input(mismatch);
			run.before(mismatch);
			run.start(first);
			assert.equal(run.display.getLive(first), undefined);
			run.finish(first);
			run.settle();
		}
		const message = userMessage(prompt, timestamp + 2);
		run.input(prompt);
		run.before(prompt);
		run.start(message);
		const label = `${reason} in ${mode}`;
		assert.equal(run.display.getLive(message), undefined, label);
		const id = run.finish(message);
		run.settle();
		assert.equal(run.display.get(id), undefined, label);
		assert.deepEqual(run.customEntries(), [], label);
	}
});

test("a single startup image retains its empty alias through normalization only with an image block", (t) => {
	const { cwd, path, reference } = startupFile(t, "screen.png", Buffer.from(image.data, "base64"));
	const prompt = `<file name="${path}"></file>\n`;
	const initialImages = [image];
	const normalizedImage: ImageContent = {
		type: "image", mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	};
	for (const keepsImage of [true, false]) {
		const manager = SessionManager.inMemory(cwd);
		const run = setup(manager, "startup", [reference]);
		const hint = keepsImage
			? "[Image: original 2x1, displayed at 1x1. Multiply coordinates by 2.00 to map to original image.]"
			: "[Image omitted: could not be resized below the inline image size limit.]";
		const normalizedPrompt = `${prompt}\n\n${hint}`;
		const message = userMessage(normalizedPrompt);
		if (keepsImage) message.content = [{ type: "text", text: normalizedPrompt }, normalizedImage];
		run.input(prompt, { source: "interactive", images: initialImages });
		run.before(prompt, initialImages);
		run.start(message);
		const alias = keepsImage ? "" : undefined;
		assert.equal(run.display.getLive(message), alias);
		const id = run.finish(message);
		run.settle();
		assert.equal(run.display.get(id), alias);
		assert.deepEqual(run.customEntries().map(({ customType, data }) => ({ customType, data })), keepsImage ? [
			{ customType: fileEntry, data: { id, text: "", image: true } },
		] : []);
		assert.equal(setup(manager, "resume").display.get(id), alias);
	}
});

test("resume rejects malformed startup file metadata and entries without the required image", () => {
	const manager = SessionManager.inMemory();
	const cases = [
		{ text: "@notes.txt", image: "false" },
		{ text: 1, image: false },
		{ text: "ordinary", image: false },
		{ text: "", image: false },
		{ text: "", image: true },
		{ text: "Describe this.", image: true },
	];
	const ids = cases.map((data) => {
		const id = manager.appendMessage(userMessage("[Image #1]"));
		manager.appendCustomEntry(fileEntry, { id, ...data });
		return id;
	});
	const assistantId = manager.appendMessage(assistant);
	manager.appendCustomEntry(fileEntry, { id: assistantId, text: "@notes.txt", image: false });
	const missingId = "missing";
	manager.appendCustomEntry(fileEntry, { id: missingId, text: "@notes.txt", image: false });

	const { display } = setup(manager, "resume");
	for (const id of [...ids, assistantId, missingId]) assert.equal(display.get(id), undefined);
});
