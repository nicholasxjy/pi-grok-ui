import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AssistantMessage, ImageContent, UserMessage } from "@earendil-works/pi-ai";
import {
	convertToLlm, createSyntheticSourceInfo, loadSkillsFromDir, type AutocompleteProviderFactory,
	type BeforeAgentStartEvent, type ContextEventResult, type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext,
	type ExtensionEvent, type InputEvent, type InputEventResult, type SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, type AutocompleteProvider, type SlashCommand } from "@earendil-works/pi-tui";
import { installSkillCommands } from "../src/skill-commands.ts";

const image: ImageContent = { type: "image", mimeType: "image/png", data: "AQ==" };
const reviewBody = "Inspect the diff.\n\nReport concrete findings.";
const modelBody = "Check the model configuration.";

async function setup(t: TestContext, enableSkillCommands = true, packageSource?: string) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-skill-commands-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const reviewFile = join(cwd, "project", "review", "SKILL.md");
	const modelFile = join(cwd, "project", "model", "SKILL.md");
	for (const [file, name, description, body, metadata] of [
		[reviewFile, "review", "Review changes", reviewBody, 'argument-hint: "[target]"\n'],
		[modelFile, "model", "Check models", modelBody, ""],
		[join(cwd, "project", "private", "SKILL.md"), "private", "Internal instructions", "Internal only.", "user-invocable: false\n"],
		[join(cwd, "user", "deploy", "SKILL.md"), "deploy", "Check deploys", "Review deployment.", ""],
		[join(cwd, "user", "helper", "SKILL.md"), "helper", "Check helpers", "Review helpers.", ""],
	]) {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n${metadata}---\n\n${body}\n`);
	}
	writeFileSync(join(cwd, "notes.txt"), "Fixture notes\n");
	const skills = ["project", "user"].flatMap(scope => loadSkillsFromDir({ dir: join(cwd, scope), source: scope }).skills);
	assert.equal(skills.length, 5);

	const template: SlashCommandInfo = {
		name: "deploy", source: "prompt", description: "Deploy template",
		sourceInfo: createSyntheticSourceInfo(join(cwd, "deploy.md"), { source: "local", scope: "project" }),
	};
	const plugin: SlashCommandInfo = {
		name: "helper", source: "extension", description: "Plugin helper",
		sourceInfo: createSyntheticSourceInfo(join(cwd, "helper.ts"), { source: "local", scope: "project" }),
	};
	const skillCommands: SlashCommandInfo[] = skills.map(({ name, description, sourceInfo }) => ({
		name: `skill:${name}`, source: "skill", description,
		sourceInfo: packageSource && name === "model"
			? { ...sourceInfo, origin: "package", source: packageSource, baseDir: join(cwd, "packages", "skill-fixture") }
			: sourceInfo,
	}));
	const hostCommands: SlashCommand[] = [
		{ name: "model", description: "Select a model" },
		{ name: template.name, description: `[project] ${template.description}` },
		{
			name: plugin.name, description: `[project] ${plugin.description}`,
			getArgumentCompletions: prefix => {
				if ("status".startsWith(prefix)) return [{ value: "status", label: "Show status" }];
				if (prefix === "/rev") return [{ value: "review", label: "review" }];
				return [];
			},
		},
	];
	const nativeSkills = skillCommands.map(({ name, description, sourceInfo }) => ({
		name, description: `[${sourceInfo.scope}] ${description}`,
	}));
	const baseWithoutSkills = new CombinedAutocompleteProvider(hostCommands, cwd);
	const baseWithSkills = new CombinedAutocompleteProvider([...hostCommands, ...nativeSkills], cwd);
	let base = enableSkillCommands ? baseWithSkills : baseWithoutSkills;

	type Hook = (event: ExtensionEvent, ctx: ExtensionContext) => unknown;
	const handlers = new Map<ExtensionEvent["type"], Hook>();
	const commands = installSkillCommands({
		on: ((type, handler) => {
			handlers.set(type, handler as Hook);
			return () => { handlers.delete(type); };
		}) as ExtensionAPI["on"],
		getCommands: () => [plugin, template, ...skillCommands],
	});
	let provider: AutocompleteProvider | undefined;
	let factory: AutocompleteProviderFactory | undefined;
	const ctx = {
		mode: "tui", cwd,
		ui: { addAutocompleteProvider(wrapper: AutocompleteProviderFactory) { factory = wrapper; provider = wrapper(base); } },
	} as ExtensionContext;
	function emit(event: ExtensionEvent) {
		const handler = handlers.get(event.type);
		assert.ok(handler, `Expected a registered ${event.type} handler`);
		return handler(event, ctx);
	}
	await emit({ type: "session_start", reason: "startup" });
	assert.ok(provider);

	return {
		base, provider, commands, reviewFile,
		rebuildAutocomplete: (enabled: boolean) => {
			assert.ok(factory);
			base = enabled ? baseWithSkills : baseWithoutSkills;
			return factory(base);
		},
		restartSession: async () => {
			await emit({ type: "session_shutdown", reason: "new" });
			await emit({ type: "session_start", reason: "new" });
			assert.ok(provider);
			return provider;
		},
		modelSkills: async () => {
			const event: BeforeAgentStartEvent = {
				type: "before_agent_start", messageType: "user", prompt: "Check changes", systemPrompt: "System prompt",
				systemPromptOptions: {
					cwd, selectedTools: ["read"], hiddenTools: [], toolSnippets: {}, toolGuidelines: {}, promptGuidelines: [],
					appendSystemPrompt: "", sections: {}, contextFiles: [], skills: [...skills],
				},
			};
			await emit(event);
			return event.systemPromptOptions.skills.map(skill => skill.name).sort();
		},
		input: (text: string, options?: Partial<Pick<InputEvent, "source" | "images" | "streamingBehavior">>) =>
			emit({ type: "input", text, source: "interactive", ...options }) as InputEventResult | undefined,
		context: (messages: ContextWithSystemEvent["messages"]) =>
			emit({ type: "context_with_system", messages }) as ContextEventResult | undefined,
	};
}

function suggestAt(provider: AutocompleteProvider, lines: string[], line: number, col: number, force = false) {
	return provider.getSuggestions(lines, line, col, { signal: new AbortController().signal, force });
}

function suggest(provider: AutocompleteProvider, text: string, force = false) {
	return suggestAt(provider, [text], 0, text.length, force);
}

function user(content: UserMessage["content"], timestamp = 1): UserMessage {
	return { role: "user", content, timestamp };
}

function reply(stopReason: AssistantMessage["stopReason"], timestamp: number): AssistantMessage {
	return {
		role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "test", content: [], stopReason, timestamp,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
}

test("the root menu shows each visible skill once with an untagged description", async t => {
	const { provider, commands } = await setup(t);
	const root = await suggest(provider, "/");
	assert.equal(root?.prefix, "/");
	assert.deepEqual(root?.items.toSorted((a, b) => a.value.localeCompare(b.value)), [
		{ value: "deploy", label: "deploy", description: "[project] Deploy template" },
		{ value: "helper", label: "helper", description: "[project] Plugin helper" },
		{ value: "local:model", label: "local:model", description: "Check models" },
		{ value: "model", label: "model", description: "Select a model" },
		{ value: "review", label: "review", description: "[target] Review changes" },
		{ value: "user:deploy", label: "user:deploy", description: "Check deploys" },
		{ value: "user:helper", label: "user:helper", description: "Check helpers" },
	]);
	assert.deepEqual([...commands.tokens()].sort(), ["/local:model", "/review", "/user:deploy", "/user:helper"]);
	for (const [name, invocation] of [
		["review", "/review"], ["model", "/local:model"], ["deploy", "/user:deploy"],
		["helper", "/user:helper"], ["private", "/skill:private"],
	]) assert.equal(commands.invocation(name), invocation);
	assert.equal(commands.hint("/review"), "[target]");
	assert.equal(commands.hint("/local:model"), undefined);
});

test("a packaged skill collision uses the npm package title or the installed directory basename", async t => {
	for (const [source, scope] of [
		["npm:@example/model-tools", "model-tools"],
		["git:https://example.test/model-tools.git", "skill-fixture"],
	]) {
		const { commands, provider, input } = await setup(t, true, source);
		const alias = `/${scope}:model`;
		assert.equal(commands.invocation("model"), alias);
		assert.ok(commands.tokens().has(alias));
		assert.deepEqual((await suggest(provider, `/${scope}:mo`))?.items.map(item => item.value), [alias.slice(1)]);
		assert.deepEqual(input(`${alias} test`), { action: "transform", text: "/skill:model test", images: undefined });
	}
});

test("the hidden native prefix does not surface fuzzy aliases and native input passes through", async t => {
	const { provider, input } = await setup(t);
	for (const prefix of ["/skill:", "/skill:rev", "/skill:mo", "/skill:pri"]) {
		assert.equal(await suggest(provider, prefix), null, prefix);
	}
	for (const token of ["/skill:review", "/skill:model", "/skill:private"]) {
		assert.equal(await suggest(provider, token), null, token);
		assert.equal(input(token, { images: [image] }), undefined, token);
	}
	assert.equal(input("/skill:review src/a.ts", { images: [image] }), undefined);
});

test("bare and scoped searches use Pi's completion insertion", async t => {
	const { base, provider } = await setup(t);
	for (const [prefix, name] of [["/rev", "review"], ["/local:mo", "local:model"], ["/user:hel", "user:helper"]]) {
		const suggestions = await suggest(provider, `  ${prefix}`);
		assert.equal(suggestions?.prefix, prefix);
		assert.deepEqual(suggestions?.items.map(item => item.value), [name]);
		const lines = ["first line", `  ${prefix}existing args`, "last line"];
		const col = 2 + prefix.length;
		const completed = provider.applyCompletion(lines, 1, col, suggestions.items[0], prefix);
		assert.deepEqual(completed, base.applyCompletion(lines, 1, col, suggestions.items[0], prefix));
		assert.deepEqual(completed, { lines: [lines[0], `  /${name} existing args`, lines[2]], cursorLine: 1, cursorCol: name.length + 4 });
	}
});

const midTextReview = {
	prefix: "/rev",
	items: [{ value: "review", label: "review", description: "[target] Review changes" }],
};

test("mid-text skill completion replaces only the token and leaves the caret immediately after it", async t => {
	const { provider } = await setup(t);
	for (const [leading, linePrefix, suffix, following] of [
		[[], "Please use ", "", []],
		[[], "Please use\t", "  then continue  ", []],
		[[], "Please use ", "\tthen continue", []],
		[["First line", ""], "  ", "   ", ["Last line"]],
	] as const) {
		const lines = [...leading, `${linePrefix}/rev${suffix}`, ...following];
		const line = leading.length;
		const col = linePrefix.length + "/rev".length;
		const suggestions = await suggestAt(provider, lines, line, col);
		assert.deepEqual(suggestions, midTextReview);
		assert.deepEqual(provider.applyCompletion(lines, line, col, suggestions.items[0], suggestions.prefix), {
			lines: [...leading, `${linePrefix}/review${suffix}`, ...following],
			cursorLine: line,
			cursorCol: linePrefix.length + "/review".length,
		});
	}
});

test("mid-text skill suggestions respect the alias toggle", async t => {
	const { commands, provider } = await setup(t);
	const text = "Use /rev";
	assert.deepEqual(await suggest(provider, text), midTextReview);
	commands.toggle("review");
	assert.equal(await suggest(provider, text), null);
	commands.toggle("review");
	assert.deepEqual(await suggest(provider, text), midTextReview);
});

test("mid-text aliases require whitespace boundaries on both sides of the token", async t => {
	const { base, provider } = await setup(t);
	for (const [before, after] of [
		["Use (/rev", ""], ["Use /rev,", ""], ["Use /rev", ", please"],
		["Open src/rev", ""], ["Open ./rev", ""], ["Open /rev", "/file"],
		["Open /rev", ".txt"], ["Use foo/rev", ""], ["Use /rev", "iew then continue"],
	]) {
		const lines = [before + after];
		assert.deepEqual(await suggestAt(provider, lines, 0, before.length), await suggestAt(base, lines, 0, before.length), lines[0]);
	}
	const suggestions = await suggest(provider, "Use /rev");
	assert.ok(suggestions);
	const lines = ["Use /review then continue"];
	assert.deepEqual(provider.applyCompletion(lines, 0, 8, suggestions.items[0], suggestions.prefix), { lines, cursorLine: 0, cursorCol: 8 });
});

test("argument and file suggestions are delegated to Pi", async t => {
	const { base, provider } = await setup(t);
	assert.deepEqual(await suggest(provider, "/helper sta"), {
		prefix: "sta", items: [{ value: "status", label: "Show status" }],
	});
	const pluginArg = "/helper /rev";
	const pluginSuggestions = await suggest(provider, pluginArg);
	assert.deepEqual(pluginSuggestions, { prefix: "/rev", items: [{ value: "review", label: "review" }] });
	assert.deepEqual(pluginSuggestions, await suggest(base, pluginArg));
	const pluginLines = [pluginArg];
	assert.deepEqual(
		provider.applyCompletion(pluginLines, 0, pluginArg.length, pluginSuggestions.items[0], pluginSuggestions.prefix),
		base.applyCompletion(pluginLines, 0, pluginArg.length, pluginSuggestions.items[0], pluginSuggestions.prefix),
	);
	for (const [text, force] of [["Open ./not", false], ["./not", true]] as const) {
		const suggestions = await suggest(provider, text, force);
		assert.ok(suggestions?.items.some(item => item.label === "notes.txt"), text);
		assert.deepEqual(suggestions, await suggest(base, text, force));
		assert.equal(provider.shouldTriggerFileCompletion?.([text], 0, text.length), true);
	}
	assert.equal(provider.shouldTriggerFileCompletion?.(["/rev"], 0, 4), false);
});

test("disabled skill commands leave the menu, input and context alone", async t => {
	const { base, provider, commands, input, context } = await setup(t, false);
	assert.deepEqual(await suggest(provider, "/"), await suggest(base, "/"));
	assert.equal(await suggest(provider, "/review"), null);
	assert.equal(await suggest(provider, "/user:deploy"), null);
	assert.deepEqual(await suggest(provider, "Use /rev"), await suggest(base, "Use /rev"));
	assert.equal(commands.tokens().size, 0);
	assert.equal(commands.invocation("review"), "/skill:review");
	assert.equal(commands.hint("/review"), undefined);
	assert.equal(input("/review changes"), undefined);
	assert.equal(context([user("Use /review please")]), undefined);
});

test("session toggles update aliases and survive settings rebuilds until the session resets", async t => {
	const { commands, input, provider, rebuildAutocomplete, restartSession } = await setup(t);
	const tokens = commands.tokens();
	const leading = { action: "transform", text: "/skill:review changes", images: undefined };
	const menuValues = async (provider: AutocompleteProvider) => (await suggest(provider, "/"))?.items.map(item => item.value).sort();
	const active = ["deploy", "helper", "local:model", "model", "review", "user:deploy", "user:helper"];
	const withoutReview = active.filter(value => value !== "review");

	assert.equal(commands.enabled("review"), true);
	assert.ok(tokens.has("/review"));
	assert.deepEqual(await menuValues(provider), active);
	assert.deepEqual(input("/review changes"), leading);

	commands.toggle("review");
	assert.equal(commands.enabled("review"), false);
	assert.equal(commands.enabled("model"), true);
	assert.equal(tokens.has("/review"), false);
	assert.equal(commands.hint("/review"), undefined);
	assert.deepEqual(await menuValues(provider), withoutReview);
	assert.equal(await suggest(provider, "/rev"), null);
	assert.equal(input("/review changes"), undefined);
	assert.equal(input("/skill:review changes"), undefined);

	assert.deepEqual(await menuValues(rebuildAutocomplete(false)), ["deploy", "helper", "model"]);
	assert.equal(tokens.size, 0);
	assert.equal(commands.invocation("review"), "/skill:review");
	assert.equal(input("/review changes"), undefined);

	const rebuilt = rebuildAutocomplete(true);
	assert.deepEqual(await menuValues(rebuilt), withoutReview);
	assert.equal(commands.enabled("review"), false);
	assert.deepEqual([...tokens].sort(), ["/local:model", "/user:deploy", "/user:helper"]);
	assert.equal(input("/review changes"), undefined);

	commands.toggle("review");
	assert.equal(commands.enabled("review"), true);
	assert.ok(tokens.has("/review"));
	assert.equal(commands.hint("/review"), "[target]");
	assert.deepEqual(await menuValues(rebuilt), active);
	assert.deepEqual(input("/review changes"), leading);

	commands.toggle("review");
	const restarted = await restartSession();
	assert.equal(commands.enabled("review"), true);
	assert.ok(tokens.has("/review"));
	assert.deepEqual(await menuValues(restarted), active);
	assert.deepEqual(input("/review changes"), leading);
});

test("a session toggle filters system prompt skills while preserving model-only skills", async t => {
	const { commands, modelSkills, restartSession } = await setup(t);
	const all = ["deploy", "helper", "model", "private", "review"];
	assert.equal(commands.tokens().has("/private"), false);
	assert.deepEqual(await modelSkills(), all);
	commands.toggle("review");
	assert.deepEqual(await modelSkills(), ["deploy", "helper", "model", "private"]);
	commands.toggle("review");
	assert.deepEqual(await modelSkills(), all);
	commands.toggle("review");
	await restartSession();
	assert.deepEqual(await modelSkills(), all);
});

test("leading aliases normalize to native input with attachments during streaming", async t => {
	const { input } = await setup(t);
	const images = [image];
	assert.deepEqual(input("/review"), { action: "transform", text: "/skill:review", images: undefined });
	for (const streamingBehavior of ["steer", "followUp"] as const) {
		const args = '"src/a b.ts"  keep\nsecond line';
		const result = input(`  /local:model\t${args}`, { images, streamingBehavior });
		assert.ok(result?.action === "transform");
		assert.deepEqual(result, { action: "transform", text: `/skill:model ${args}`, images });
		assert.equal(result.images, images);
	}
	for (const literal of [
		"/model x", "/deploy x", "/helper x", "/review/file", "/review.md", "/reviewer", "/private", "Please use /review", "!echo /review",
	]) assert.equal(input(literal, { images }), undefined, literal);
	assert.equal(input("/review", { source: "extension", images }), undefined);
});

test("ordinary prompts with repeated and mixed skill mentions leave input and model context unchanged", async t => {
	const { context, input } = await setup(t);
	const text = "  Please use /review\tthen /review  ";
	const otherText = "Also /local:model\n/model belongs to Pi.\n";
	const message = user([{ type: "text", text }, image, { type: "text", text: otherText }]);
	const system = { role: "system", content: "System prompt", toolsAdded: [], timestamp: 0 } as const satisfies ContextWithSystemEvent["messages"][number];
	const update = { role: "system", content: "Tool update", toolsRemoved: [{ name: "bash" }], timestamp: 2 } as const satisfies ContextWithSystemEvent["messages"][number];
	const messages = [system, message, update];
	const original = structuredClone(messages);
	assert.equal(input(`${text}\n${otherText}`, { images: [image] }), undefined);
	assert.equal(context(messages), undefined);
	assert.deepEqual(messages, original);
});

test("native skill arguments are substituted literally in the model request while preserving the saved prompt", async t => {
	const { context, reviewFile } = await setup(t);
	const opening = `<skill name="review" location="${reviewFile}">\nReferences are relative to ${dirname(reviewFile)}.\n\n`;
	const body = [
		"Full: <$ARGUMENTS> <${ARGUMENTS}>",
		"Indexed: <$ARGUMENTS[0]> <${ARGUMENTS[1]}> <$2> <$ARGUMENTS[9]>",
	].join("\n");
	const literal = "$0+$&+$$+$`+$'+$ARGUMENTS";
	for (const [args, indexed] of [
		["", "<> <> <> <>"],
		[`alpha  ${literal}\tbeta`, `<alpha> <${literal}> <beta> <>`],
	]) {
		const suffix = `\n</skill>${args ? `\n\n${args}` : ""}`;
		const saved = user([{ type: "text", text: opening + body + suffix }, image]);
		const transcript = [saved];
		const original = structuredClone(transcript);
		const request = context(transcript)?.messages;
		assert.ok(request);
		assert.deepEqual(transcript, original);
		assert.notDeepEqual(request, original);
		assert.deepEqual(convertToLlm(request), [user([
			{ type: "text", text: `${opening}Full: <${args}> <${args}>\nIndexed: ${indexed}${suffix}` }, image,
		])]);
	}
});

test("queued prompts with skill mentions leave model context unchanged during a tool continuation", async t => {
	const { context, input } = await setup(t);
	const queuedText = "Follow up with /local:model";
	const messages = [
		user("Earlier /review", 1), reply("stop", 2), user("Steer with /review", 3),
		reply("toolUse", 4), user(queuedText, 5),
	];
	const original = structuredClone(messages);
	assert.equal(input(queuedText, { streamingBehavior: "followUp" }), undefined);
	assert.equal(context(messages), undefined);
	assert.deepEqual(messages, original);
});
