import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, isFocusable, matchesKey, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { KeyId } from "@earendil-works/pi-tui";
import { installSkillBrowser, type SkillBrowserCommands } from "../src/skill-browser.ts";
import { testTheme } from "./fixtures.ts";

type Command = ReturnType<ExtensionAPI["getCommands"]>[number];
type Handler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
type Context = Parameters<Handler>[1];
type Custom = Context["ui"]["custom"];
type Factory = Parameters<Custom>[0];

const cwd = "/project";

const keys = {
	escape: "\x1b", enter: "\r", left: "\x1b[D", right: "\x1b[C", up: "\x1b[A", down: "\x1b[B",
	pageUp: "\x1b[5~", pageDown: "\x1b[6~",
};
const bindings = new Map<string, KeyId>([
	["tui.select.cancel", "escape"], ["tui.select.confirm", "enter"],
	["tui.select.up", "up"], ["tui.select.down", "down"],
	["tui.select.pageUp", "pageUp"], ["tui.select.pageDown", "pageDown"],
]);

function skill(name: string, scope: Command["sourceInfo"]["scope"], path: string, description?: string): Command {
	return { name: `skill:${name}`, description, source: "skill", sourceInfo: { scope, path, source: "local", origin: "top-level" } };
}

function harness(initialCommands: Command[], skillCommands?: SkillBrowserCommands, enableSkillCommands = true) {
	const events: string[] = [];
	const registrations: Array<{ name: string; handler: Handler }> = [];
	const terminal = { rows: 30, columns: 72 };
	let commands = initialCommands;
	let component: Awaited<ReturnType<Factory>> | undefined;
	let mounted: ReturnType<typeof Promise.withResolvers<void>> | undefined;
	let closed = false;
	let options: Parameters<Custom>[1];
	const custom: Custom = (factory, settings) => new Promise((resolve, reject) => {
		events.push("custom");
		closed = false;
		options = settings;
		Promise.resolve(factory({ terminal, requestRender() {} } as Parameters<Factory>[0], testTheme, {
			getKeys(id: string) {
				const key = bindings.get(id);
				return key ? [key] : [];
			},
			matches(data: string, id: string) {
				const key = bindings.get(id);
				return key !== undefined && matchesKey(data, key);
			},
		} as Parameters<Factory>[2], value => {
			closed = true;
			resolve(value);
		})).then(picker => {
			component = picker;
			if (isFocusable(picker)) picker.focused = true;
			mounted?.resolve();
		}, reject);
	});
	const pi: Pick<ExtensionAPI, "registerCommand" | "getCommands" | "getSettings" | "sendUserMessage"> = {
		registerCommand(name, { handler }) { registrations.push({ name, handler }); },
		getCommands() { events.push("getCommands"); return commands; },
		getSettings() {
			assert.ok(skillCommands, "the picker only needs the setting when alias controls are installed");
			return { enableSkillCommands };
		},
		sendUserMessage() { assert.fail("the skill picker must browse without invoking a command"); },
	};
	installSkillBrowser(pi as ExtensionAPI, skillCommands);
	function invoke(mode: Context["mode"], args = "") {
		const ui: Pick<Context["ui"], "custom" | "getEditorText" | "setEditorText" | "pasteToEditor"> = {
			custom,
			getEditorText: () => "existing draft 👩‍💻",
			setEditorText() { assert.fail("the skill picker must not replace the editor draft"); },
			pasteToEditor() { assert.fail("the skill picker must not paste into the editor"); },
		};
		return registrations[0].handler(args, { mode, cwd, ui } as Context);
	}
	return {
		events, registrations, terminal, invoke,
		get closed() { return closed; },
		get options() { return options; },
		setCommands(next: Command[]) { commands = next; },
		async open(args = "") {
			component = undefined;
			mounted = Promise.withResolvers<void>();
			const completion = invoke("tui", args);
			await Promise.race([mounted.promise, completion]);
			assert.ok(component, "the registered handler must create the skill picker");
			return { completion };
		},
		press(...inputs: string[]) {
			assert.ok(component?.handleInput);
			for (const input of inputs) component.handleInput(input);
		},
		render(width = terminal.columns) {
			assert.ok(component);
			return component.render(width);
		},
	};
}

function text(lines: readonly string[]): string {
	return lines.map(stripTerminalSequences).join("\n");
}

function projectRow(lines: readonly string[]): string {
	const row = lines.find(line => stripTerminalSequences(line).includes("⌄ Project (1 skill)"));
	assert.ok(row, "the expanded Project group must be visible");
	return row;
}

test("registers /skills directly and refreshes loaded skills on every TUI open", async () => {
	const duplicate: Command = { ...skill("duplicate", "user", "/duplicate.ts"), name: "skills", source: "extension" };
	const ordinary: Command = { ...duplicate, name: "skill:extension-only" };
	const prompt: Command = { ...duplicate, name: "skill:prompt-only", source: "prompt" };
	const picker = harness([duplicate, ordinary, prompt, skill("first", "project", "/project/first/SKILL.md")]);
	assert.deepEqual(picker.registrations.map(({ name }) => name), ["skills"]);
	assert.deepEqual(picker.events, []);
	await picker.invoke("rpc");
	await picker.invoke("print");
	assert.deepEqual(picker.events, []);

	const first = await picker.open();
	assert.equal(picker.options?.overlay, true);
	picker.press(keys.right);
	assert.match(text(picker.render()), /Project \(1 skill\)[\s\S]*\bfirst\b/);
	assert.doesNotMatch(text(picker.render()), /User|extension-only|prompt-only|Settings|Tabs/);
	picker.press(keys.escape);
	await first.completion;

	picker.setCommands([skill("second", "user", "/user/second/SKILL.md")]);
	const second = await picker.open();
	picker.press(keys.right);
	assert.match(text(picker.render()), /User \(1 skill\)[\s\S]*\bsecond\b/);
	assert.doesNotMatch(text(picker.render()), /Project|\bfirst\b/);
	picker.press(keys.escape);
	await second.completion;

	picker.setCommands([prompt]);
	const empty = await picker.open();
	assert.match(text(picker.render()), /No skills loaded/);
	picker.press(keys.escape);
	await empty.completion;
	assert.deepEqual(picker.events, ["getCommands", "custom", "getCommands", "custom", "getCommands", "custom"]);
});

test("browses details without a skill command hook and keeps paths relative to the project scope and cwd", async () => {
	const local = skill("local-probe", "project", "/project/.grok/skills/local-probe/SKILL.md", "Local fixture description for picker measurement.");
	const external = skill("review", "project", "/project-other/installed/review/README.md", "Review pending changes");
	external.sourceInfo = { ...external.sourceInfo, origin: "package", source: "npm:review-tools" };
	const picker = harness([
		skill("temporary-notes", "temporary", "/tmp/notes/SKILL.md"),
		skill("user-notes", "user", "/project/user/SKILL.md"),
		external,
		local,
	]);
	const { completion } = await picker.open();
	assert.match(text(picker.render()), /› Project \(2 skills\)[\s\S]*› User \(1 skill\)[\s\S]*› Temporary \(1 skill\)/);
	assert.doesNotMatch(text(picker.render()), /user-notes|temporary-notes|review|f filter/);

	picker.press(" ");
	assert.match(text(picker.render()), /⌄ Project \(2 skills\)[\s\S]*› local-probe[\s\S]*› review/);
	picker.press(" ");
	assert.doesNotMatch(text(picker.render()), /local-probe|review/);
	picker.press(keys.right, keys.down, " ");
	assert.match(text(picker.render()), /› local-probe/);
	assert.doesNotMatch(text(picker.render()), /Local fixture|Space (?:enable|disable)/);

	picker.press(keys.enter);
	let rendered = text(picker.render());
	assert.match(rendered, /⌄ local-probe[^\n]*\(local\)/);
	assert.match(rendered, /Local fixture description for picker measurement\./);
	assert.match(rendered, /path {9}\.\/\.grok\/skills\/local-probe\/SKILL\.md/);
	assert.doesNotMatch(rendered, /\/skill:local-probe/);

	picker.press(keys.left);
	rendered = text(picker.render());
	assert.match(rendered, /› local-probe/);
	assert.doesNotMatch(rendered, /Local fixture|SKILL\.md/);
	picker.press(keys.down, keys.right);
	rendered = text(picker.render());
	assert.match(rendered, /⌄ review[^\n]*\(npm:review-tools\)/);
	assert.match(rendered, /path {2,}\/project-other\/installed\/review\/README\.md/);
	assert.doesNotMatch(rendered, /\/skill:review/);

	picker.press("k", "k", keys.left, "j", " ", keys.down, keys.enter);
	rendered = text(picker.render());
	assert.match(rendered, /⌄ User \(1 skill\)[\s\S]*⌄ user-notes[\s\S]*path {2,}\/project\/user\/SKILL\.md/);
	assert.doesNotMatch(rendered, /local-probe|review|\/skill:user-notes/);
	picker.press(keys.up, " ", keys.down, keys.right);
	assert.match(text(picker.render()), /⌄ Temporary \(1 skill\)[\s\S]*temporary-notes/);
	picker.press(keys.escape);
	await completion;
});

test("prefills /skills arguments and opens matching groups and details without focusing the search", async () => {
	const picker = harness([
		skill("LOCAL-PROBE", "project", "/project/.grok/skills/local-probe/SKILL.md", "Local fixture description for picker measurement."),
		skill("notes", "user", "/user/notes/SKILL.md", "Keep a Local-Probe diary"),
		skill("archive", "temporary", "/tmp/archive/SKILL.md"),
	]);
	const { completion } = await picker.open("lOcAl-PrObE");
	const lines = picker.render();
	assert.ok(lines.every(line => !line.includes(CURSOR_MARKER)));
	const rendered = text(lines);
	assert.match(rendered, /│ {3}search: lOcAl-PrObE/);
	assert.match(rendered, /⌄ Project \(1 skill\)[\s\S]*⌄ LOCAL-PROBE[\s\S]*Local fixture description for picker measurement\./);
	assert.match(rendered, /path {2,}\.\/\.grok\/skills\/local-probe\/SKILL\.md/);
	assert.match(rendered, /⌄ User \(1 skill\)[\s\S]*notes/);
	assert.doesNotMatch(rendered, /Temporary|archive|\/skill:LOCAL-PROBE/);

	const initialGroup = projectRow(lines);
	picker.press(keys.up);
	assert.equal(projectRow(picker.render()), initialGroup);
	picker.press(keys.down);
	assert.notEqual(projectRow(picker.render()), initialGroup);
	picker.press(keys.escape);
	await completion;
});

test("slash focuses search, filters across open groups, and returns to the unchanged editor", async () => {
	const picker = harness([
		skill("JOURNAL", "project", "/project/journal/SKILL.md"),
		skill("notes", "user", "/user/notes/SKILL.md", "Write a journal entry"),
		skill("archive", "temporary", "/tmp/archive/SKILL.md"),
	]);
	const { completion } = await picker.open();
	assert.ok(picker.render().every(line => !line.includes(CURSOR_MARKER)));
	picker.press(keys.right, keys.down, "/", ..."jOuRnAl");
	let lines = picker.render();
	assert.equal(lines.join("").split(CURSOR_MARKER).length - 1, 1);
	assert.match(text(lines), /search: jOuRnAl/);
	assert.match(text(lines), /⌄ Project \(1 skill\)[\s\S]*JOURNAL[\s\S]*⌄ User \(1 skill\)[\s\S]*notes/);
	assert.doesNotMatch(text(lines), /Temporary|archive/);

	picker.press(keys.escape);
	assert.equal(picker.closed, false);
	lines = picker.render();
	assert.ok(lines.every(line => !line.includes(CURSOR_MARKER)));
	assert.match(text(lines), /search: jOuRnAl[\s\S]*JOURNAL[\s\S]*notes/);
	const selectedGroup = projectRow(lines);
	picker.press(keys.up);
	assert.equal(projectRow(picker.render()), selectedGroup);
	picker.press(keys.down);
	assert.notEqual(projectRow(picker.render()), selectedGroup);
	assert.match(text(picker.render()), /path {2,}\.\/journal\/SKILL\.md/);
	picker.press("/", ..."xyz");
	assert.match(text(picker.render()), /No matches/);
	picker.press(keys.enter);
	assert.equal(picker.closed, false);
	assert.match(text(picker.render()), /search: jOuRnAlxyz[\s\S]*No matches/);
	picker.press(keys.escape);
	await completion;
	assert.equal(picker.closed, true);
});

test("pages through skills and fits CJK and emoji into narrow terminal bounds", async () => {
	const picker = harness(Array.from({ length: 9 }, (_, index) => skill(
		`${index + 1}-技能👩‍💻`, "project", `/skills/${index + 1}.md`, `詳細 👩‍💻 ${index + 1}`,
	)));
	picker.terminal.rows = 10;
	const { completion } = await picker.open();
	picker.press(keys.right);
	assert.match(text(picker.render(36)), /1-技能👩‍💻[\s\S]*2-技能👩‍💻/);
	picker.press(keys.pageDown, keys.right);
	assert.match(text(picker.render(36)), /⌄ 3-技能👩‍💻[\s\S]*詳細 👩‍💻 3/);
	picker.press(keys.left, keys.pageUp);
	assert.match(text(picker.render(36)), /Project \(9 skills\)[\s\S]*1-技能👩‍💻/);
	picker.press(keys.down, keys.right, "/", "\x1b[200~技能👩‍💻\x1b[201~");
	assert.match(text(picker.render(36)), /search: 技能👩‍💻/);
	for (const rows of [1, 2, 3, 7, 10, 12]) {
		picker.terminal.rows = rows;
		for (const width of [1, 3, 6, 15, 16, 36]) {
			const lines = picker.render(width);
			assert.ok(lines.length <= rows, `${width}×${rows} rendered ${lines.length} lines`);
			assert.ok(lines.every(line => visibleWidth(line) <= width), `${width}×${rows} overflowed`);
			assert.equal(lines.join("").split(CURSOR_MARKER).length - 1, 1, `${width}×${rows} cursor`);
		}
	}
	picker.press(keys.escape, keys.escape);
	await completion;
});

test("scoped filters and Space reflect shared session skill state across browser opens", async () => {
	const disabled = new Set(["notes"]);
	const toggled: string[] = [];
	const picker = harness([
		skill("notes", "project", "/project/notes/SKILL.md"),
		skill("review", "project", "/project/review/SKILL.md", "Review pending changes"),
	], {
		enabled(name) {
			assert.ok(name === "review" || name === "notes", `unexpected skill name ${name}`);
			return !disabled.has(name);
		},
		toggle(name) {
			toggled.push(name);
			if (!disabled.delete(name)) disabled.add(name);
		},
	});
	function assertFilter(filter: string): number {
		const status = picker.render().map(stripTerminalSequences).find(line => line.includes("f filter:"));
		assert.ok(status);
		const label = `f filter: ${filter}`;
		const start = status.indexOf(label);
		assert.ok(start > 0, status);
		const suffix = status.slice(start + label.length);
		assert.match(suffix, /^ {0,4}[│┃]? *$/u);
		return visibleWidth(status.slice(0, start) + label);
	}

	const first = await picker.open();
	const statusEnd = assertFilter("All");
	assert.doesNotMatch(text(picker.render()), /Space (?:enable|disable)/);
	picker.press(" ");
	let rendered = text(picker.render());
	assert.match(rendered, /› notes[^\n]*\[disabled\]/);
	assert.match(rendered, /› review/);
	assert.deepEqual(toggled, []);

	picker.press("f");
	assert.equal(assertFilter("Enabled"), statusEnd);
	rendered = text(picker.render());
	assert.match(rendered, /Project \(1 skill\)[\s\S]*› review/);
	assert.doesNotMatch(rendered, /\bnotes\b/);
	picker.press("f");
	assert.equal(assertFilter("Disabled"), statusEnd);
	rendered = text(picker.render());
	assert.match(rendered, /Project \(1 skill\)[\s\S]*› notes[^\n]*\[disabled\]/);
	assert.doesNotMatch(rendered, /\breview\b/);
	picker.press("f", keys.down, keys.down, keys.enter);
	assert.equal(assertFilter("All"), statusEnd);
	rendered = text(picker.render());
	assert.match(rendered, /⌄ review[\s\S]*Review pending changes/);
	assert.match(rendered, /Space disable \(session\)/);
	assert.doesNotMatch(rendered, /\/skill:review/);
	assert.deepEqual(toggled, []);

	picker.press(" ");
	rendered = text(picker.render());
	assert.match(rendered, /⌄ review[^\n]*\[disabled\]/);
	assert.match(rendered, /Space enable \(session\)/);
	assert.deepEqual(toggled, ["review"]);
	picker.press(keys.escape);
	await first.completion;

	const second = await picker.open("review");
	rendered = text(picker.render());
	assert.match(rendered, /⌄ review[^\n]*\[disabled\]/);
	picker.press(keys.down, " ");
	rendered = text(picker.render());
	assert.match(rendered, /Space disable \(session\)/);
	assert.doesNotMatch(rendered, /\[disabled\]|\/skill:review/);
	assert.deepEqual(toggled, ["review", "review"]);
	picker.press(keys.escape);
	await second.completion;
});

test("skill discovery disabled in Pi still allows browsing loaded skills", async () => {
	const picker = harness([skill("review", "project", "/project/review/SKILL.md", "Review changes")], {
		enabled() { return assert.fail("disabled slash discovery has no alias status"); },
		toggle() { assert.fail("disabled slash discovery has no alias toggle"); },
	}, false);
	const { completion } = await picker.open();
	picker.press(" ", keys.down, keys.enter, " ", "f");
	const rendered = text(picker.render());
	assert.match(rendered, /⌄ review[\s\S]*Review changes[\s\S]*\.\/review\/SKILL\.md/);
	assert.doesNotMatch(rendered, /filter:|\[disabled\]|Space (?:enable|disable)|\/skill:/);
	picker.press(keys.escape);
	await completion;
});
