import assert from "node:assert/strict";
import { test } from "node:test";
import { getMarkdownTheme, initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { decorateUserPrompt, setPromptExpanded } from "../src/user-prompt.ts";
import { testTheme } from "./fixtures.ts";

initTheme();
const timestamp = new Date(2020, 0, 1, 6, 30).getTime();

test("Slate wraps a fullscreen editorial prompt with ▎ bar, clock, and 3-row disclosure", () => {
	const user = new UserMessageComponent("1".repeat(200), getMarkdownTheme());
	const original = user.render;
	const restore = decorateUserPrompt(user, testTheme, () => true, { timestamp });
	const lines = user.render(80);
	assert.equal(user.render(80), lines);
	// width 80: margin 2 + bandWidth 76 (bar 2 + room/avail) -> room = 73 - 10 = 63
	assert.deepEqual(lines.map(line => stripTerminalSequences(line).trimEnd()), [
		`  ▎ ${"1".repeat(63)}   6:30 AM`,
		`  ▎ ${"1".repeat(63)}`,
		`  ▎ ${"1".repeat(61)} …`,
	]);
	assert.ok(lines[0].startsWith("\x1b]133;A"));
	assert.ok(lines.at(-1)?.startsWith("\x1b]133;B"));
	assert.equal(setPromptExpanded(user, true), true);
	assert.equal(user.render(80).length, 4);
	assert.equal(stripTerminalSequences(user.render(80)[3]).trim(), `▎ ${"1".repeat(11)}`);
	restore();
	assert.equal(user.render, original);
	assert.equal(setPromptExpanded(user, false), false);
});

test("narrow wraps alone do not collapse a short prompt and literal whitespace and Markdown survive", () => {
	const text = "  **字** @folder/a.md  `code`\n" + "xyz".repeat(25);
	const user = new UserMessageComponent(text, getMarkdownTheme(), 1, [source => source.replace("xyz", "XYZ")]);
	decorateUserPrompt(user, testTheme, () => true, { timestamp });
	const lines = user.render(42);
	const visible = lines.map(stripTerminalSequences);
	assert.ok(visible[0].startsWith("  ▎   **字**"));
	assert.ok(visible.some(line => line.startsWith("  ▎ XYZ")));
	assert.ok(visible.length > 3 && visible.every(line => !line.includes("…")));
	const wide = new UserMessageComponent("你好");
	decorateUserPrompt(wide, testTheme, () => true, { timestamp });
	for (const width of [2, 3, 12, 22]) {
		const visibleWide = wide.render(width).map(stripTerminalSequences).join("");
		assert.ok(visibleWide.includes("你") && visibleWide.includes("好"), `lost a wide glyph at ${width} cells`);
	}
	for (const width of [0, 1, 2, 3, 9, 12, 14, 18, 24, 42, 80]) {
		assert.ok(user.render(width).every(line => visibleWidth(line) <= width), `overflow at ${width} cells`);
	}
});

test("only whole recognized slash tokens use the skill color, with plain files and literal markers", () => {
	const text = "@README.md /one /unknown /one/path [Image #1]";
	const user = new UserMessageComponent(text);
	decorateUserPrompt(user, testTheme, () => true, { skills: new Set(["/one"]) });
	const line = user.render(100)[0];
	const skill = testTheme.getFgAnsi("customMessageLabel");
	assert.equal(line.split(skill).length - 1, 1);
	assert.ok(line.includes(`${skill}/one${testTheme.getFgAnsi("userMessageText")} /unknown`));
	assert.ok(stripTerminalSequences(line).includes(`▎ ${text}`));
});

test("regular mode echoes standalone skill mentions with the timestamp and preserves their submitted color", () => {
	const skills = new Set(["/review", "/user:release"]);
	const user = new UserMessageComponent("Use /review and /user:release here");
	decorateUserPrompt(user, testTheme, () => false, { skills, timestamp });
	const color = testTheme.getFgAnsi("customMessageLabel");
	const check = (width: number) => {
		const line = user.render(width)[0];
		assert.ok(line.includes(`${color}/review`));
		assert.ok(line.includes(`${color}/user:release`));
		assert.match(stripTerminalSequences(line).trimEnd(), /▎ Use \/review and \/user:release here\s+6:30 AM$/);
	};
	check(90);
	skills.clear();
	check(80);
	const other = new UserMessageComponent("Use /review, or /review/path");
	decorateUserPrompt(other, testTheme, () => false, { skills: new Set(["/review"]), timestamp });
	const lines = other.render(90);
	assert.equal(lines.length, 1);
	assert.ok(!lines[0].includes(color));
});
