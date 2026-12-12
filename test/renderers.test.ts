import assert from "node:assert/strict";
import { test } from "node:test";
import { Theme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, Container, getCapabilities, Image, setCapabilities, stripTerminalSequences, type TUI, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { slateTheme } from "../src/appearance.ts";
import { isFastWidth1Symbol, resolveToolRenderer, terminalText } from "../src/tools.ts";
import dark from "../themes/slate-dark.json" with { type: "json" };
import { context, testTheme } from "./fixtures.ts";

const toolBackgroundTheme = new Theme(dark.colors, {
	...dark.colors,
	toolErrorBg: "#331122",
	toolSuccessBg: "#112233",
	toolPendingBg: "#221133",
}, "truecolor");

const text = (value: string) => ({ type: "text" as const, text: value });
// Right padding follows the foreground reset. Keep whitespace from the original output.
const plain = (lines: readonly string[]) => lines.map((line) =>
	stripTerminalSequences(line.replace(/ +(?=\x1b\[49m$)/, ""))).join("\n");

const gutter = "  │ ";
const errGutter = "  ┃ ";
const gap = "  │";
const errGap = "  ┃";
const indent = "  │ ";
const visible = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());

function styledRuns(line: string) {
	const runs: { text: string; fg: string; bg: string; bold: boolean }[] = [];
	const parts = line.split(/\x1b\[([\d;]*)m/);
	let fg = "";
	let bg = "";
	let bold = false;
	for (let index = 0; index < parts.length; index += 2) {
		if (parts[index]) runs.push({ text: parts[index], fg, bg, bold });
		for (const code of (parts[index + 1] ?? "0").match(/(?:38|48);(?:2;\d+;\d+;\d+|5;\d+)|\d+/g) ?? ["0"]) {
			if (code === "0" || code === "39") fg = "";
			if (code === "0" || code === "49") bg = "";
			if (code === "0" || code === "22") bold = false;
			if (code === "1") bold = true;
			if (/^(?:38;|3[0-7]$|9[0-7]$)/.test(code)) fg = `\x1b[${code}m`;
			if (/^(?:48;|4[0-7]$|10[0-7]$)/.test(code)) bg = `\x1b[${code}m`;
		}
	}
	return runs;
}

function stylesAt(line: string, marker: string) {
	const cells = styledRuns(line).flatMap((run) => Array.from({ length: run.text.length }, () => run));
	const index = stripTerminalSequences(line).indexOf(marker);
	assert.ok(index >= 0, `${marker} in ${JSON.stringify(line)}`);
	return cells.slice(index, index + marker.length);
}

function assertStyle(line: string, marker: string, style: { fg?: string; bold?: boolean; bg?: string }) {
	for (const cell of stylesAt(line, marker)) {
		for (const [key, value] of Object.entries(style)) {
			assert.equal(cell[key as keyof typeof style], value, `${marker} ${key} in ${JSON.stringify(line)}`);
		}
	}
}

function assertDefaultBackground(lines: readonly string[], label = "transcript rows") {
	assert.ok(lines.length > 0, label);
	for (const line of lines) assert.ok(styledRuns(line).every(({ bg }) => !bg), label);
}

function assertPanel(
	lines: readonly string[],
	width: number,
	background: string,
	label = "tool panel",
	fullscreen = true,
	hasRail = true,
	railChar: "│" | "┃" = "│",
) {
	assert.ok(lines.length > 0, label);
	const desiredPad = 2;
	const outer = Math.min(desiredPad, Math.max(0, width - 4));
	const innerWidth = width - outer;
	const prefixWidth = fullscreen && hasRail && innerWidth >= 4 ? 2 : 0;
	const afterGutter = innerWidth - prefixWidth;
	const desiredRight = fullscreen ? 2 : 0;
	const endMargin = fullscreen ? Math.min(desiredRight, Math.max(0, afterGutter - 1)) : 0;
	const start = outer + (fullscreen ? prefixWidth : 0);
	const end = width - (fullscreen ? endMargin : 0);
	for (const line of lines) {
		let column = 0;
		for (const run of styledRuns(line)) {
			const next = column + visibleWidth(run.text);
			if (run.bg === background) assert.ok(column >= start && next <= end, `${label} col ${column}..${next} outside ${start}..${end}`);
			else assert.ok(!run.bg && (next <= start || column >= end), `${label} unexpected bg ${run.bg} at ${column}..${next}`);
			column = next;
		}
		assert.ok(column >= end && column <= width, label);
		if (fullscreen && prefixWidth) assert.ok(stripTerminalSequences(line).startsWith(" ".repeat(outer) + `${railChar} `), label);
	}
}

function renderer(tool: string, fullscreen?: () => boolean) {
	const found = resolveToolRenderer(tool, () => undefined, fullscreen);
	assert.ok(found?.renderCall && found.renderResult);
	return { call: found.renderCall, result: found.renderResult };
}

test("only tool output rows fill a panel in both Slate themes", () => {
	const cases = [
		{ name: "read", args: { path: "sample.txt" } },
		{ name: "grep", args: { pattern: "needle" } },
		{ name: "search", args: { query: "needle" } },
		{ name: "find", args: { pattern: "*.ts" } },
		{ name: "ls", args: { path: "." } },
		{ name: "write", args: { path: "sample.txt", content: "file contents" } },
		{ name: "bash", args: { command: "printf output" } },
		{ name: "Agent", args: { subagent_type: "tester", description: "Verify output" } },
		{ name: "SubagentWorkflow", args: { name: "verify" } },
		{ name: "get_subagent_result", args: { agent_id: "tester" } },
		{ name: "steer_subagent", args: { agent_id: "tester", message: "Check the logs" } },
		{ name: "bg_run", args: { command: "npm test" } },
		{ name: "bg_status", args: { id: "bg1", lines: 3 } },
		{ name: "bg_kill", args: { id: "bg1" } },
		{ name: "powershell", args: { command: "Write-Output output" } },
		{ name: "codemode", args: { code: 'await tools.read({ path: "sample.txt" })' } },
		{ name: "web_search", args: { queries: ["needle"] } },
		{ name: "mcp__demo__lookup", args: { query: "needle" } },
	];
	const width = 64;
	for (const appearance of ["dark", "light"] as const) {
		const theme = slateTheme({ appearance, getColorMode: () => "truecolor" });
		const background = theme.getBgAnsi("toolPendingBg");
		for (const { name, args } of cases) {
			const view = renderer(name);
			const ctx = context({ args, expanded: true });
			const call = view.call(args, theme, ctx).render(width);
			const result = view.result({ content: [text("output\n\nsecond line")], details: {} },
				{ expanded: true, isPartial: false }, theme, ctx).render(width);
			assertDefaultBackground(call, `${appearance} ${name} call`);
			assert.ok(visible(call).every((line) => line.startsWith(gutter)), `${appearance} ${name} call prefix`);
			assert.equal(visible(result)[0], gap, `${appearance} ${name} result gap`);
			assertDefaultBackground(result.slice(0, 1));
			assertPanel(result.slice(1), width, background, `${appearance} ${name} result`, true, true, "│");
		}
		const readError = renderer("read").result({ content: [text("Permission denied")], details: {} },
			{ expanded: false, isPartial: false }, theme, context({ isError: true })).render(width);
		assert.equal(visible(readError)[0], errGap);
		assertPanel(readError.slice(1), width, background, `${appearance} read error`, true, true, "┃");
	}
});

test("tool loading follows the rendered rows across call and result, then stops on completion", (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const bash = renderer("bash");
	const args = { command: "echo ready" };
	const ctx = context({ args, isPartial: true });
	const waiting = bash.call(args, testTheme, { ...ctx, executionStarted: false });
	assert.match(plain(waiting.render(80)), /◇ Run echo ready/);
	const call = bash.call(args, testTheme, { ...ctx, lastComponent: waiting });
	const output = { content: [text("one\ntwo")], details: {} };
	const result = bash.result(output, ctx, testTheme, ctx);
	const live = [...call.render(80), ...result.render(80)];
	assert.deepEqual(visible(live), [gutter + "▸ Running echo ready", gutter + "$ echo ready", gap, gutter + "one", gutter + "two"]);
	assertStyle(live[0], "▸", { fg: testTheme.getFgAnsi("accent") });
	assertStyle(live[0], "│", { fg: testTheme.getFgAnsi("accent"), bg: "" });
	for (const row of live) assert.equal(stylesAt(row, "│")[0].bg, "");
	// At the next row's peak the entire pattern has moved up one row.
	now = 2 * 23;
	const next = [...call.render(80), ...result.render(80)];
	for (let i = 0; i < live.length - 1; i++) assertStyle(next[i], "│", { fg: stylesAt(live[i + 1], "│")[0].fg });
	assert.deepEqual(visible(next), visible(live));
	for (const width of [1, 3, 4, 11, 40]) {
		assert.ok([...call.render(width), ...result.render(width)].every(row => visibleWidth(row) <= width));
	}
	const settledCollapsed = bash.result(output, { expanded: false, isPartial: false }, testTheme,
		{ ...ctx, lastComponent: result, isPartial: false });
	assert.deepEqual(settledCollapsed.render(80), []);
	const settledExpanded = bash.result(output, { expanded: true, isPartial: false }, testTheme,
		{ ...ctx, lastComponent: result, expanded: true, isPartial: false });
	const rows = settledExpanded.render(80);
	now += 16 * 23;
	assert.strictEqual(settledExpanded.render(80), rows);
	assertStyle(rows[1], "│", { fg: testTheme.getFgAnsi("borderMuted") });
});

test("pending and executing file calls show a loading rail and panel in both modes", (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	for (const fullscreen of [true, false]) {
		const args = { path: "sample.txt" };
		const view = renderer("read", () => fullscreen);
		const rail = "│";
		const prefix = fullscreen ? gutter : "    │ ";
		const ctx = context({ isPartial: true, outputPad: 4 });
		for (const executionStarted of [false, true]) {
			const component = view.call(args, testTheme, { ...ctx, executionStarted });
			const glyph = executionStarted ? "▸" : "◇";
			now = 0;
			const first = component.render(60)[0];
			now = 16 * 23;
			const second = component.render(60)[0];
			assert.equal(visible([first])[0], `${prefix}${glyph} Read sample.txt`);
			assert.deepEqual(visible([first]), visible([second]));
			assertStyle(first, glyph, { fg: testTheme.getFgAnsi("accent"), bg: testTheme.getBgAnsi("toolPendingBg") });
			assertStyle(second, "Read", { bg: testTheme.getBgAnsi("toolPendingBg") });
			assert.equal(stylesAt(first, rail)[0].bg, "");
			assert.equal(stylesAt(second, rail)[0].bg, "");
			assert.notEqual(stylesAt(first, rail)[0].fg, stylesAt(second, rail)[0].fg);
			const settled = view.call(args, testTheme, { ...ctx, isPartial: false, lastComponent: component });
			assertDefaultBackground(settled.render(60));
			if (!fullscreen) assert.ok(!plain(settled.render(60)).includes(rail));
		}
	}
});

test("empty and folded results retain their call without adding a row", () => {
	for (const [name, content] of [["read", [text("folded file")]], ["bash", []], ["codemode", []],
		["mcp__demo__lookup", [text(" \n")]]] as const) {
		const view = renderer(name);
		const call = view.call({}, toolBackgroundTheme, context()).render(48);
		const result = view.result({ content: [...content], details: {} }, { expanded: false, isPartial: false },
			toolBackgroundTheme, context()).render(48);
		assert.equal(call.length, 1, name);
		assert.deepEqual(result, [], name);
		assertDefaultBackground(call, name);
		if (content.length === 0) {
			const expanded = view.result({ content: [], details: {} }, { expanded: true, isPartial: false },
				toolBackgroundTheme, context({ expanded: true })).render(48);
			assert.deepEqual(expanded, [], name);
		}
	}
});

test("fullscreen suppresses only the tagged native Bash empty-result placeholder", () => {
	for (const fullscreen of [true, false]) {
		const bash = renderer("bash", () => fullscreen);
		for (const state of [{ expanded: true, isPartial: false }, { expanded: false, isPartial: true }] as const) {
			const ctx = context(state);
			for (const [value, tagged] of [["(no output)", false], ["(no output)", true], ["(no output)\nactual output", true]] as const) {
				const rendered = bash.result({ content: [text(value)], details: { slateEmptyShellOutput: tagged } },
					state, testTheme, ctx).render(80);
				if (fullscreen && tagged && value === "(no output)") {
					assert.deepEqual(rendered, []);
					continue;
				}
				const prefix = fullscreen ? gutter : "  │ ";
				assert.deepEqual(visible(rendered), [
					...(fullscreen ? [gap] : []), ...value.split("\n").map((line) => prefix + line),
				]);
			}
		}
		assert.deepEqual(
			bash.result({ content: [text("(no output)")], details: { slateEmptyShellOutput: false } },
				{ expanded: false, isPartial: false }, testTheme, context()).render(80),
			[],
		);
	}
});

test("cached frames reuse rows and refresh for width, fullscreen mode, theme and output changes", (t) => {
	t.mock.method(performance, "now", () => 0);
	let fullscreen = true;
	const render = renderer("bash", () => fullscreen).result;
	const options = { expanded: false, isPartial: true };
	const value = { content: [text("中文👩‍💻é".repeat(1500))], details: {} };
	const state = {};
	const first = render(value, options, testTheme, context({ isPartial: true, state }));
	for (const width of [1, 2, 3, 4, 5, 6, 7, 12, 38, 100, 204]) {
		const lines = first.render(width);
		if (width >= 6) {
			assert.equal(lines.length, 7, `width=${width}`);
			const [spacing, head1, head2, hint, tail1, tail2, tail3] = lines;
			assertDefaultBackground([spacing, hint]);
			assert.equal(visible([spacing])[0], `${" ".repeat(Math.min(2, width - 4))}│`);
			assert.ok(visibleWidth(hint) <= width);
			assertPanel([head1, head2, tail1, tail2, tail3], width, testTheme.getBgAnsi("toolPendingBg"), `width=${width}`);
		}
		assert.strictEqual(first.render(width), lines);
	}
	const width = 204;
	const frame = first.render(width);
	const ctx = context({ isPartial: true, state, lastComponent: first });
	const same = render(value, options, testTheme, ctx);
	assert.strictEqual(same, first);
	assert.strictEqual(same.render(width), frame);

	fullscreen = false;
	const regular = render(value, options, testTheme, ctx).render(width);
	assert.ok(regular[0].includes(testTheme.getBgAnsi("toolPendingBg")));
	assert.ok(visible(regular).every((line) => line.startsWith("  │ ")));
	assert.ok(visible(frame).slice(1).every((line) => line.startsWith(gutter)));
	assert.strictEqual(render(value, options, testTheme, ctx).render(width), regular);
	assertDefaultBackground(render(value, { expanded: true, isPartial: false }, testTheme,
		{ ...ctx, expanded: true, isPartial: false }).render(width));

	fullscreen = true;
	const wideRows = render(value, options, testTheme, ctx).render(width);
	assertPanel([wideRows[1], wideRows[2], wideRows[4], wideRows[5], wideRows[6]], width, testTheme.getBgAnsi("toolPendingBg"));
	const rethemed = render(value, options, toolBackgroundTheme, ctx).render(width);
	assertPanel([rethemed[1], rethemed[2], rethemed[4], rethemed[5], rethemed[6]], width, toolBackgroundTheme.getBgAnsi("toolPendingBg"));
	const updated = render({ ...value, content: [text("updated output")] }, options, toolBackgroundTheme, ctx).render(width);
	assert.deepEqual(visible(updated), [gap, `${gutter}updated output`]);
	assertPanel(updated.slice(1), width, toolBackgroundTheme.getBgAnsi("toolPendingBg"));
	const folded = render(value, { expanded: false, isPartial: false }, toolBackgroundTheme,
		{ ...ctx, isPartial: false }).render(width);
	assert.deepEqual(folded, []);
});

test("read is compact, muted when collapsed, highlights path when expanded and numbers lines", () => {
	const read = renderer("read");
	const collapsedCall = read.call({ path: "/workspace/src/main.ts", offset: 2, limit: 3 }, testTheme, context()).render(100);
	assert.deepEqual(visible(collapsedCall), [`${indent}✓ Read src/main.ts · lines 2–4`]);
	assertStyle(collapsedCall[0], "Read src/main.ts", { fg: testTheme.getFgAnsi("muted") });

	const expandedCall = read.call({ path: "/workspace/src/main.ts" }, testTheme, context({ expanded: true })).render(100);
	assertStyle(expandedCall[0], "✓", { fg: testTheme.getFgAnsi("accent") });
	assertStyle(expandedCall[0], "Read", { fg: testTheme.getFgAnsi("toolTitle"), bold: true });
	assertStyle(expandedCall[0], "src/main.ts", { fg: testTheme.getFgAnsi("mdCode") });

	const outside = read.call({ path: "/workspace-other/src/main.ts" }, testTheme, context());
	assert.deepEqual(visible(outside.render(100)), [`${indent}✓ Read /workspace-other/src/main.ts`]);
	const value = { content: [text("file contents")], details: { truncation: { truncated: true } } };
	const collapsed = read.result(value, { expanded: false, isPartial: false }, testTheme, context());
	assert.deepEqual(visible(collapsed.render(80)), [gap, `${indent}Output truncated by tool`]);
	assertDefaultBackground(collapsed.render(80));
	const expanded = read.result(value, { expanded: true, isPartial: false }, testTheme, context({ expanded: true }));
	const [spacing, outputLine, truncation] = expanded.render(80);
	assert.deepEqual(visible([spacing, outputLine, truncation]), [gap, `${indent}1  file contents`, `${indent}Output truncated by tool`]);
	assertStyle(outputLine, "1  ", { fg: testTheme.getFgAnsi("dim"), bg: testTheme.getBgAnsi("toolPendingBg") });
	assertStyle(outputLine, "file contents", { fg: testTheme.getFgAnsi("toolOutput"), bg: testTheme.getBgAnsi("toolPendingBg") });
	assertPanel([outputLine], 80, testTheme.getBgAnsi("toolPendingBg"), "read expanded", true, true);
	assertDefaultBackground([spacing, truncation]);
});

test("reading a skill definition identifies the skill in tool and Codemode records", () => {
	const args = { path: "/workspace/.agents/skills/review/SKILL.md" };
	const read = renderer("read");
	assert.deepEqual(visible(read.call(args, testTheme, context()).render(80)), [indent + "✓ Skill review"]);
	const expanded = read.call(args, testTheme, context({ expanded: true })).render(80)[0];
	assertStyle(expanded, "review", { fg: testTheme.getFgAnsi("mdCode") });
	for (const path of ["SKILL.md", "review/notes.md", "review/skill.md"]) {
		assert.deepEqual(visible(read.call({ path }, testTheme, context()).render(80)), [indent + `✓ Read ${path}`]);
	}
	const result = { content: [], details: { calls: [{ name: "read", args, status: "ok" }] } };
	const nested = renderer("codemode").result(result, { expanded: true, isPartial: false }, testTheme, context({ expanded: true }));
	assert.match(plain(nested.render(80)), /✓ Skill review/);
});

test("expanded reads number file lines from the Pi offset", () => {
	const read = renderer("read", () => false).result;
	const value = { content: [text("first\nsecond")], details: {} };
	const expanded = read(value, { expanded: true, isPartial: false }, testTheme,
		context({ args: { path: "sample.txt", offset: 9 }, expanded: true }));
	assert.equal(plain(expanded.render(80)), "  │  9  first\n  │ 10  second");
	const fromStart = read(value, { expanded: true, isPartial: false }, testTheme,
		context({ args: { path: "sample.txt" }, expanded: true }));
	assert.equal(plain(fromStart.render(80)), "  │ 1  first\n  │ 2  second");
});

test("expanded reads preserve file whitespace at EOF without a phantom final row", () => {
	const read = renderer("read", () => false).result;
	for (const { contents, lines } of [
		{ contents: "first  \n\nsecond \n\n", lines: ["1  first  ", "2  ", "3  second ", "4  "] },
		{ contents: "  \n\n", lines: ["1    ", "2  "] },
		{ contents: "last  ", lines: ["1  last  "] },
	]) {
		const expanded = read({ content: [text(contents)], details: {} }, { expanded: true, isPartial: false },
			testTheme, context({ args: { path: "sample.txt" }, expanded: true }));
		assert.equal(plain(expanded.render(80)), lines.map((line) => `  │ ${line}`).join("\n"));
	}
});

test("expanded reads leave Pi pagination and truncation notices unnumbered", () => {
	const read = renderer("read").result;
	const pageNotice = "[7 more lines in file. Use offset=11 to continue.]";
	const byteNotice = "[Showing lines 9-10 of 17 (50.0KB limit). Use offset=11 to continue.]";
	const lineNotice = "[Showing lines 9-10 of 17. Use offset=11 to continue.]";
	for (const { notice, limit, truncation } of [
		{ notice: pageNotice, limit: 2 },
		{ notice: byteNotice, limit: 5, truncation: { truncated: true, outputLines: 2, truncatedBy: "bytes" } },
		{ notice: lineNotice, truncation: { truncated: true, outputLines: 2, truncatedBy: "lines" } },
	]) {
		const value = { content: [text(`first\nsecond\n\n${notice}`)], details: { truncation } };
		const expanded = read(value, { expanded: true, isPartial: false }, testTheme,
			context({ args: { path: "sample.txt", offset: 9, limit }, expanded: true }));
		const lines = [gap, `${indent} 9  first`, `${indent}10  second`, gap, `${indent}${notice}`];
		if (truncation) lines.push(`${indent}Output truncated by tool`);
		const rows = expanded.render(100);
		assert.deepEqual(visible(rows), lines);
		assertPanel(rows.slice(1, 3), 100, testTheme.getBgAnsi("toolPendingBg"), "read page", true, true);
		assertDefaultBackground([rows[0], ...rows.slice(3)]);
	}
	const zero = read({ content: [text("\n\n[9 more lines in file. Use offset=9 to continue.]")], details: {} },
		{ expanded: true, isPartial: false }, testTheme, context({ args: { offset: 9, limit: 0 }, expanded: true }));
	assert.deepEqual(visible(zero.render(100)), [gap, `${indent}[9 more lines in file. Use offset=9 to continue.]`]);
	assertDefaultBackground(zero.render(100));
	const carriageReturn = read({ content: [text(`first\rreturned\r\nsecond\n\n${pageNotice}`)], details: {} },
		{ expanded: true, isPartial: false }, testTheme, context({ args: { offset: 9, limit: 2 }, expanded: true }));
	assert.deepEqual(visible(carriageReturn.render(100)), [gap, `${indent} 9  first`, `${indent}returned`, `${indent}10  second`, gap, `${indent}${pageNotice}`]);
	const file = { content: [text(`first\nsecond\n\n${pageNotice}`)], details: {} };
	const expanded = read(file, { expanded: true, isPartial: false }, testTheme,
		context({ args: { path: "sample.txt", offset: 9 }, expanded: true }));
	assert.match(visible(expanded.render(100)).join("\n"), /│ 12  \[7 more lines in file/);
	assertPanel(expanded.render(100).slice(1), 100, testTheme.getBgAnsi("toolPendingBg"), "read unpaginated", true, true);
});

test("local search quotes patterns and shows the glob and directory", () => {
	for (const name of ["grep", "search"]) {
		const search = renderer(name).call;
		const args = { pattern: 'one "two"', glob: "*.ts" };
		const scoped = search({ ...args, path: "/workspace/src" }, testTheme, context());
		assert.deepEqual(visible(scoped.render(100)), [`${indent}✓ Search "one \\"two\\"" in src (*.ts)`]);
		assertStyle(scoped.render(100)[0], 'Search "one \\"two\\""', { fg: testTheme.getFgAnsi("muted") });
		const workspace = search({ ...args, path: "." }, testTheme, context());
		assert.deepEqual(visible(workspace.render(100)), [`${indent}✓ Search "one \\"two\\"" in *.ts`]);
		const unfiltered = search({ pattern: "one", path: "." }, testTheme, context({ expanded: true }));
		const [searchLine] = unfiltered.render(100);
		assert.deepEqual(visible([searchLine]), [`${indent}✓ Search "one" in .`]);
		assertStyle(searchLine, '"one"', { fg: testTheme.getFgAnsi("success") });
		assertStyle(searchLine, "in .", { fg: testTheme.getFgAnsi("toolTitle") });
	}
	const writeCollapsed = renderer("write").call({ path: "created.txt", content: "one\ntwo\n" }, testTheme, context()).render(100);
	assert.deepEqual(visible(writeCollapsed), [`${indent}✓ Write created.txt +2`]);
	assertStyle(writeCollapsed[0], "Write created.txt", { fg: testTheme.getFgAnsi("muted") });
	assertStyle(writeCollapsed[0], "+2", { fg: testTheme.getFgAnsi("toolDiffAdded") });
});

test("diff additions and removals preserve line numbers, code colors, and backgrounds on unified left rail", () => {
	const diff = " 1 before\n-2 removed\n+2 added";
	for (const appearance of ["dark", "light"] as const) {
		const theme = slateTheme({ appearance, getColorMode: () => "truecolor" });
		assert.deepEqual(
			renderer("edit", () => true).result(
				{ content: [text("Applied")], details: { diff } }, { expanded: false, isPartial: false }, theme, context(),
			).render(70),
			[],
		);
		const rowsFull = renderer("edit", () => true).result(
			{ content: [text("Applied")], details: { diff } }, { expanded: true, isPartial: false }, theme, context({ expanded: true }),
		).render(70);
		assert.equal(visible(rowsFull)[0], gap);
		const [, before, removed, added] = rowsFull;
		assertDefaultBackground([before]);
		assert.ok(stripTerminalSequences(before).startsWith("  │ "));
		assertStyle(before, "1", { fg: theme.getFgAnsi("muted"), bg: "" });
		assertStyle(before, "before", { fg: theme.getFgAnsi("toolOutput"), bg: "" });
		assertStyle(removed, "2", { fg: theme.getFgAnsi("toolDiffRemoved"), bg: "" });
		assertStyle(removed, "removed", { fg: theme.getFgAnsi("toolOutput"), bg: theme.getBgAnsi("toolErrorBg") });
		assertStyle(added, "2", { fg: theme.getFgAnsi("toolDiffAdded"), bg: "" });
		assertStyle(added, "added", { fg: theme.getFgAnsi("toolOutput"), bg: theme.getBgAnsi("toolSuccessBg") });
		assert.equal(visibleWidth(stripTerminalSequences(added).replace(/ +$/, "")), 14);
		// Diff background ends at width - 2 (column 68 on width 70)
		assert.equal(visibleWidth(added), 68);
		assert.deepEqual(visible([before, removed, added]), [
			"  │   1  before",
			"  │   2  removed",
			"  │   2  added",
		]);

		const rowsReg = renderer("edit", () => false).result(
			{ content: [text("Applied")], details: { diff } }, { expanded: true, isPartial: false }, theme, context({ expanded: true }),
		).render(70);
		const [rBefore, rRemoved, rAdded] = rowsReg;
		assertDefaultBackground(rowsReg);
		assertStyle(rRemoved, "-2 removed", { fg: theme.getFgAnsi("toolDiffRemoved") });
		assertStyle(rAdded, "+2 added", { fg: theme.getFgAnsi("toolDiffAdded") });
		assertStyle(rBefore, " 1 before", { fg: theme.getFgAnsi("toolDiffContext") });
	}
});

test("diff additions and removals retain signs and foreground with empty background tokens", () => {
	const theme = new Theme(dark.colors, { ...dark.colors, toolErrorBg: "", toolSuccessBg: "" }, "truecolor");
	const diff = "-2 removed\n+2 added";
	for (const fullscreen of [true, false]) {
		const rendered = renderer("edit", () => fullscreen).result({ content: [], details: { diff } },
			{ expanded: true, isPartial: false }, theme, context({ expanded: true })).render(70);
		const [removed, added] = fullscreen ? rendered.slice(1) : rendered;
		assertStyle(removed, "-2 removed", { fg: theme.getFgAnsi("toolDiffRemoved") });
		assertStyle(added, "+2 added", { fg: theme.getFgAnsi("toolDiffAdded") });
		assertDefaultBackground(rendered);
		const prefix = fullscreen ? indent : "  │ ";
		assert.deepEqual(visible([removed, added]), [`${prefix}-2 removed`, `${prefix}+2 added`]);
	}
});

test("Codemode folds settled output when collapsed, streams live calls, and separates tool list from output on expansion", () => {
	const calls = [{ name: "read", status: "ok" }];
	for (const fullscreen of [true, false]) {
		const code = renderer("codemode", () => fullscreen);
		const collapsedSettled = code.result(
			{ content: [text("result")], details: { calls } }, { expanded: false, isPartial: false }, testTheme, context(),
		).render(80);
		assert.deepEqual(collapsedSettled, []);

		for (const [expanded, isPartial] of [[false, true], [true, false], [true, true]] as const) {
			const render = (children: typeof calls, output: string) => visible(code.result(
				{ content: [text(output)], details: { calls: children } }, { expanded, isPartial }, testTheme,
				context({ expanded, isPartial }),
			).render(80));
			const prefix = fullscreen ? gutter : "  │ ";
			const leading = fullscreen ? [gap] : [];
			const list = [...leading, prefix + "✓ Read"];
			if (isPartial) {
				assert.deepEqual(render(calls, "result"), list);
			} else {
				assert.deepEqual(render(calls, "result"), [...list, fullscreen ? gap : "", prefix + "result"]);
				assert.deepEqual(render(calls, "Script completed\nWall time 1.0 seconds\nOutput:\n"), list);
				assert.deepEqual(render([], "result"), [...leading, prefix + "result"]);
			}
		}
	}
});

test("Codemode surfaces live child states and keeps error details and script output on expansion", () => {
	const code = renderer("codemode");
	const details = {
		calls: [
			{ name: "read", status: "ok", args: '{"path":"ok.txt"}', durationMs: 4 },
			{ name: "grep", status: "running" },
			{ name: "bash", status: "cancelled" },
			{ name: "write", status: "error", error: "child failed" },
		],
		fullOutputPath: "/tmp/codemode.log",
		fullOutputError: "disk full",
	};
	const value = { content: [text("Script failed\nWall time 1.3 seconds\nOutput:\n"), text("script output")], details };
	const partial = code.result(value, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true }));
	const partialRows = partial.render(80);
	assert.match(plain(partialRows), /✓ Read ok\.txt.*4ms/);
	assert.match(plain(partialRows), /… Search/);
	assert.match(plain(partialRows), /⊘ Shell/);
	assert.doesNotMatch(plain(partialRows), /shell command/);
	assert.match(plain(partialRows), /× Write/);
	const [, readRow, searchRow, bashRow, writeRow] = partialRows;
	assertStyle(readRow, "✓", { fg: testTheme.getFgAnsi("toolOutput"), bold: false });
	assertStyle(readRow, "Read", { fg: testTheme.getFgAnsi("toolOutput"), bold: true });
	assertStyle(readRow, "ok.txt", { fg: testTheme.getFgAnsi("toolOutput"), bold: false });
	assertStyle(readRow, "4ms", { fg: testTheme.getFgAnsi("toolOutput"), bold: false });
	assertStyle(searchRow, "…", { fg: testTheme.getFgAnsi("accent"), bold: false });
	assertStyle(searchRow, "Search", { fg: testTheme.getFgAnsi("accent"), bold: true });
	assertStyle(bashRow, "⊘", { fg: testTheme.getFgAnsi("dim"), bold: false });
	assertStyle(bashRow, "Shell", { fg: testTheme.getFgAnsi("dim"), bold: true });
	assertStyle(writeRow, "×", { fg: testTheme.getFgAnsi("error"), bold: false });
	assertStyle(writeRow, "Write", { fg: testTheme.getFgAnsi("error"), bold: true });
	assert.doesNotMatch(plain(partialRows), /\{"path"/);
	assert.doesNotMatch(plain(partialRows), /child failed|script output/);
	assertDefaultBackground(partialRows);
	const final = code.result(value, { expanded: true, isPartial: false }, testTheme, context({ expanded: true, isError: true, lastComponent: partial }));
	const output = final.render(80).filter((line) => /child failed|script output/.test(plain([line])));
	assert.deepEqual(visible(output), [`${errGutter}child failed`, `${errGutter}script output`]);
	assert.equal(visible(final.render(80))[0], errGap);
	assertPanel(output, 80, testTheme.getBgAnsi("toolPendingBg"), "codemode err", true, true, "┃");
	assertDefaultBackground(final.render(80).filter((line) => !output.includes(line)));
	assert.match(plain(final.render(80)), /Full output · \/tmp\/codemode\.log/);
	assert.match(plain(final.render(80)), /Could not save full output · disk full/);
	assert.doesNotMatch(plain(final.render(80)), /Wall time/);
});

test("tool errors remain visible and terminal controls do not enter the transcript", () => {
	const read = renderer("read");
	const result = read.result({ content: [text("failed\r\n\u001b]52;c;example\u0007\t\u001b[31m中文\u001b[0m")], details: {} },
		{ expanded: false, isPartial: false }, testTheme, context({ isError: true }));
	const shown = plain(result.render(50));
	const [spacing, ...output] = result.render(50);
	assertPanel(output, 50, testTheme.getBgAnsi("toolPendingBg"), "read error panel", true, true, "┃");
	assert.equal(visible([spacing])[0], errGap);
	assert.ok(shown.includes("failed") && shown.includes("中文"));
	assert.doesNotMatch(shown, /52;c|example/);
	// CSI b (repeat preceding character) is a complete control in either encoding.
	assert.equal(terminalText("a\u009bb\u0000c"), "ac");
	assert.equal(terminalText("a\x1b[b\u0000c"), "ac");
	assert.equal(terminalText("a\u009b\u0000bc"), "abc");
	const expanded = read.result({ content: [text("failed\npermission denied")], details: {} },
		{ expanded: true, isPartial: false }, testTheme, context({ expanded: true, isError: true }));
	assert.deepEqual(visible(expanded.render(50)), [errGap, `${errGutter}failed`, `${errGutter}permission denied`]);
});

test("custom tool hooks share the Slate shell and unregistered MCP calls still have UI", () => {
	const customCall = { render: () => ["plugin call detail"], invalidate() {} };
	const customResult = { render: () => ["\x1b[1mcustom body\x1b[0m plain tail"], invalidate() {} };
	for (const fullscreen of [true, false]) {
		const native: ToolRenderers = {
			renderCall: () => customCall,
			renderResult(_result, _options, _theme, ctx) {
				assert.equal(ctx.lastComponent, ctx.isPartial ? undefined : customResult);
				return customResult;
			},
		};
		const resolved = resolveToolRenderer("new_plugin_tool", () => native, () => fullscreen);
		assert.equal(resolved.renderShell, "self");
		const call = resolved.renderCall!;
		const renderResult = resolved.renderResult!;
		const args = { query: "redacted-query", token: "redacted-token" };
		const collapsed = call(args, testTheme, context({ isPartial: true }));
		assert.deepEqual(visible(collapsed.render(60)), [
			`${fullscreen ? gutter : "  │ "}▸ Call new_plugin_tool`,
			`${fullscreen ? gutter : "  │ "}plugin call detail`,
		]);
		const expanded = call(args, testTheme, context({ expanded: true, lastComponent: collapsed }));
		assert.match(plain(expanded.render(60)), /plugin call detail/);
		assert.doesNotMatch(plain(expanded.render(60)), /redacted-(?:query|token)/);
		const payload = { content: [text("raw result")], details: {} };
		const partial = renderResult(payload, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true }));
		const settled = renderResult(payload, { expanded: false, isPartial: false }, testTheme, context({ lastComponent: partial }));
		assert.strictEqual(settled, partial);
		const body = settled.render(60).find(line => line.includes("custom body"))!;
		const bg = fullscreen ? testTheme.getBgAnsi("toolPendingBg") : "";
		assertStyle(body, "custom body", { bg, bold: true });
		assertStyle(body, "plain tail", { bg, bold: false });
		assert.ok(settled.render(5).every(line => visibleWidth(line) <= 5));
	}
	const mcp = renderer("mcp__demo__lookup");
	const args = { query: "example" };
	assert.equal(visible(mcp.call(args, testTheme, context()).render(60))[0], `${indent}✓ MCP · demo / lookup · example`);
	const expanded = mcp.call(args, testTheme, context({ expanded: true })).render(60);
	assert.match(plain(expanded), /"query": "example"/);
	assertDefaultBackground(expanded);
});

test("a plugin control's own horizontal layout is preserved", () => {
	const bordered = {
		paddingX: 1,
		invalidate() {},
		render: (width: number) => [`[${"x".repeat(width - 2)}]`],
	};
	const resolved = resolveToolRenderer("bordered_tool", () => ({ renderResult: () => bordered }));
	const result = resolved.renderResult!({ content: [], details: {} }, { expanded: false, isPartial: false }, testTheme, context());
	assert.match(plain(result.render(24)), /\[x+\]/);
});

test("native iTerm2 image rows keep their cursor-up prefix while ordinary cursor controls are stripped", (t) => {
	const capabilities = getCapabilities();
	setCapabilities({ ...capabilities, images: "iterm2" });
	t.after(() => setCapabilities(capabilities));
	const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
	const image = new Image(pixel, "image/png", { fallbackColor: (s) => s },
		{ maxWidthCells: 8, maxHeightCells: 4 }, { widthPx: 1, heightPx: 1 });
	const imageRow = image.render(40).at(-1)!;
	assert.match(imageRow, /^\x1b\[3A\x1b\]1337;File=/);
	const styledBox = new Box(1, 0, line => `\x1b[48;5;238m${line}\x1b[49m`);
	for (const component of [new Container(), new Box(1, 0), styledBox]) {
		component.addChild(image);
		const nativeRows = component.render(40);
		const nativeImage = nativeRows.at(-1)!;
		const padding = component instanceof Box ? " ".repeat(40) : "";
		assert.deepEqual(nativeRows.slice(0, -1).map(stripTerminalSequences), [padding, padding, padding]);
		assert.ok(nativeImage.includes(imageRow), JSON.stringify(nativeImage));
		component.addChild({ render: () => [
			"plain\x1b[3A text\x1b[?25l",
			"", "", "break in reserved rows", "", imageRow,
			"", "", "", imageRow.slice(0, -1),
		], invalidate() {} });
		for (const fullscreen of [true, false]) {
			const view = resolveToolRenderer("image_tool", () => ({ renderResult: () => component }), () => fullscreen);
			const rows = view.renderResult!({ content: [], details: {} }, { expanded: true, isPartial: false },
				testTheme, context({ expanded: true })).render(80);
			const ordinary = rows.find(row => row.includes("plain text"));
			assert.ok(ordinary, JSON.stringify(rows));
			assert.doesNotMatch(ordinary, /\x1b\[(?:3A|\?25l)/);
			const placements = rows.filter(row => row.includes("\x1b[3A"));
			assert.equal(placements.length, 1, JSON.stringify(rows));
			assert.ok(placements[0].endsWith(nativeImage), JSON.stringify(placements[0]));
			const prefix = fullscreen ? indent : "  │ ";
			assert.equal(stripTerminalSequences(placements[0].slice(0, -nativeImage.length)), prefix);
			const placementIndex = rows.indexOf(placements[0]);
			assert.deepEqual(rows.slice(placementIndex - 3, placementIndex)
				.map(row => stripTerminalSequences(row).slice(prefix.length).trim()), ["", "", ""]);
		}
	}
});

test("a failing plugin renderer falls back to Slate arguments and raw results", () => {
	const broken = () => { throw new Error("broken plugin renderer"); };
	const resolved = resolveToolRenderer("plugin_failure", () => ({ renderCall: broken, renderResult: broken }));
	const args = { name: "name from caller" };
	const ctx = context({ expanded: true, args });
	const call = resolved.renderCall!(args, testTheme, ctx).render(60);
	assert.match(plain(call), /✓ plugin_failure · name from caller/);
	assert.match(plain(call), /"name": "name from caller"/);
	const result = resolved.renderResult!({ content: [text("raw result")], details: {} }, { expanded: true, isPartial: false }, testTheme, ctx);
	assert.match(plain(result.render(60)), /raw result/);
});

test("agent calls identify the task and target, and expand the original multiline input", () => {
	const prompt = "Inspect the change.\nVerify under both themes.";
	const args = { subagent_type: "tester", name: "qa", description: "验证显示", prompt };
	const cases = [
		["Agent", args, "Agent · tester / qa · 验证显示"],
		["Agent", { ...args, resume: "a1" }, "Resume agent · a1 · 验证显示"],
		["Agent", { ...args, schedule: "+10m" }, "Schedule agent · tester / qa · 验证显示"],
		["get_subagent_result", { agent_id: "qa", verbose: true }, "Get agent result · qa"],
		["steer_subagent", { agent_id: "qa", message: "Check narrow widths" }, "Steer agent · qa · Check narrow widths"],
		["SubagentWorkflow", { name: "audit" }, "Agent workflow · audit"],
		["SubagentWorkflow", { scriptPath: "flows/test.js", resumeFromRunId: "wf_123456" }, "Agent workflow · flows/test.js · wf_123456"],
	] as const;
	for (const fullscreen of [true, false]) {
		for (const [name, input, title] of cases) {
			const { call } = renderer(name, () => fullscreen);
			const row = call(input, testTheme, context({ isPartial: true })).render(100);
			assert.deepEqual(visible(row), [`${fullscreen ? gutter : "  │ "}▸ ${title}`]);
			assertStyle(row[0], "▸", { fg: stylesAt(row[0], "│")[0].fg });
		}
		const expanded = renderer("Agent", () => fullscreen).call(args, testTheme, context({ expanded: true })).render(80);
		const bodyPrefix = fullscreen ? gutter : "  │ ";
		assert.ok(visible(expanded).includes(bodyPrefix + "Verify under both themes."));
		assert.ok(plain(expanded).includes('"name": "qa"'));
	}
	const code = renderer("codemode").result({ content: [], details: {
		calls: [{ name: "Agent", args: JSON.stringify(args), status: "running" }],
	} }, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true })).render(90);
	assert.match(plain(code), /… Agent · tester \/ qa · 验证显示/);
});

test("stored agent results fold completion, show failure, and reveal raw text on expansion", () => {
	const view = renderer("Agent");
	const render = (details: Record<string, unknown>, content: string, expanded = false, isError = false) =>
		view.result({ details, content: [text(content)] }, { expanded, isPartial: false }, testTheme, context({ expanded, isError })).render(100);
	const details = { status: "background", agentId: "a1", modelName: "local" };
	assert.deepEqual(render(details, "Diagnostics path /tmp/log"), []);
	assert.match(plain(render(details, "Diagnostics path /tmp/log", true)), /Diagnostics path \/tmp\/log/);
	assert.deepEqual(render({ status: "completed" }, "Final answer"), []);
	assert.match(plain(render({ status: "completed" }, "Final answer", true)), /Completed\n.*Final answer/);
	assert.deepEqual(render({ status: "aborted" }, "Partial answer"), []);
	assert.match(plain(render({ status: "aborted" }, "Partial answer", true)), /Aborted at turn limit\n.*Partial answer/);
	const error = render({ status: "error", error: "Timeout" }, "Partial answer");
	assert.match(plain(error), /Failed · Timeout\n.*Partial answer/);
	assertStyle(error[1], "┃", { fg: testTheme.getFgAnsi("error") });
	assert.deepEqual(visible(render({}, "Validation failed", false, true)), [errGap, `${errGutter}Validation failed`]);
	assert.deepEqual(render({ status: "future" }, "Saved result"), []);
	assert.deepEqual(visible(render({ status: "future" }, "Saved result", true)), [gap, `${gutter}Saved result`]);
});

test("live Agent drops complete OSC 52 requests and keeps the surrounding ANSI styling", () => {
	const options = { expanded: false, isPartial: true };
	const ctx = context(options);
	let request = "";
	const agent = resolveToolRenderer("Agent", () => ({
		renderResult: () => ({ render: () => [`\x1b[31m\x1b[1mBefore${request}After\x1b[0m`], invalidate() {} }),
	}));
	for (const introducer of ["\x1b]", "\u009d"]) {
		for (const terminator of ["\x07", "\x1b\\", "\u009c"]) {
			for (const payload of ["fixture-clipboard", "?"]) {
				request = `${introducer}52;c;${payload}${terminator}`;
				const result = agent.renderResult!({ content: [], details: { status: "running" } }, options, testTheme, ctx);
				const row = result.render(80)[1];
				assert.equal(visible([row])[0], gutter + "BeforeAfter", JSON.stringify(request));
				assert.ok(!row.includes("52;c;"));
				assertStyle(row, "BeforeAfter", { fg: "\x1b[31m", bold: true });
			}
		}
	}
});

test("live agent and workflow components preserve styling and receive component-local mouse events", () => {
	for (const [name, details] of [["Agent", { status: "running" }], ["SubagentWorkflow", { taskId: "wf_123456" }]] as const) {
		for (const fullscreen of [true, false]) {
			let activity = "准备中";
			const link = "\x1b]8;;https://example.test\x1b\\";
			const unlink = "\x1b]8;;\x1b\\";
			let previous: unknown;
			let invalidations = 0;
			let bodyWidth = 0;
			let hit: TuiMouseEvent | undefined;
			const native = {
				invalidate() {},
				render(width: number) {
					bodyWidth = width;
					return [`  \x1b[31m\x1b[1m${activity}\x1b[0m\x1b]52;c;hidden\x07`, `    ${link}└─ child${unlink}\x1b[10G`];
				},
				handleMouse(event: TuiMouseEvent) {
					hit = event;
					return { focus: true, capture: true };
				},
			};
			const resolved = resolveToolRenderer(name, () => ({ renderResult: (_result, _options, _theme, ctx) => {
				assert.equal(ctx.lastComponent, previous);
				previous = native;
				ctx.invalidate();
				return native;
			} }), () => fullscreen);
			assert.equal(resolved.renderShell, "self");
			const render = resolved.renderResult!;
			const result = { content: [text("Launch message")], details };
			const options = { expanded: false, isPartial: name === "Agent" };
			const ctx = context({ ...options, invalidate() { invalidations++; } });
			const first = render(result, options, testTheme, ctx);
			const firstRow = fullscreen ? 1 : 0;
			const prefix = fullscreen ? gutter : "  │ ";
			const lines = first.render(60);
			assert.deepEqual(visible(lines), [...(fullscreen ? [gap] : []), prefix + "  " + activity, prefix + "    └─ child"]);
			assertStyle(lines[firstRow], activity, { fg: "\x1b[31m", bold: true });
			assert.ok(lines[firstRow + 1].includes(link));
			assert.ok(!lines.join("").includes("hidden"));
			assert.ok(!lines[firstRow + 1].includes("\x1b[10G"));

			activity = "└─ updated";
			const next = render(result, options, testTheme, { ...ctx, lastComponent: first });
			for (const width of [44, 31]) {
				assert.match(plain(next.render(width)), /└─ updated/);
				const event: TuiMouseEvent = {
					type: "press", button: "left", x: prefix.length + 4, y: firstRow + 1,
					screenX: 17, screenY: 9, width, height: firstRow + 2, shift: false, alt: false, ctrl: false,
				};
				const dispatch = next.handleMouse?.(event);
				assert.equal(dispatch?.focus, true);
				assert.equal(dispatch?.capture, true);
				assert.deepEqual(hit, { ...event, x: 4, y: 1, width: bodyWidth, height: 2 });
			}
			assert.ok(next.render(5).every(line => visibleWidth(line) <= 5));
			assert.equal(invalidations, 2);
		}
	}
});

test("background launches use the shell layout and distinguish starting a job from its output", () => {
	const args = { command: "# Summary: 后台测试\nnpm test --silent", cwd: "/workspace/test", wake_on: "ready" };
	const message = "Started bg1; log: /tmp/bg1.log. You will be notified when it exits.";
	const result = { content: [text(message)], details: { id: "bg1", log: "/tmp/bg1.log" } };
	for (const fullscreen of [true, false]) {
		const view = renderer("bg_run", () => fullscreen);
		const ctx = context({ args, isPartial: true });
		const prefix = fullscreen ? gutter : "  │ ";
		const call = view.call(args, testTheme, ctx).render(100);
		assert.deepEqual(visible(call), [
			`${prefix}▸ Start in background · 后台测试`, `${prefix}$ npm test --silent`,
		]);
		assertStyle(call[0], "▸", { fg: stylesAt(call[0], "│")[0].fg });
		assertStyle(call[1], "npm", { fg: testTheme.getFgAnsi("syntaxFunction") });
		const expanded = context({ args, expanded: true });
		const expandedCall = plain(view.call(args, testTheme, expanded).render(100));
		for (const detail of ["# Summary: 后台测试", "Working directory · /workspace/test", "Wake on · ready"]) {
			assert.ok(expandedCall.includes(detail));
		}
		const render = (value: Parameters<typeof view.result>[0], expanded: boolean, isError = false, isPartial = false) =>
			visible(view.result(value, { expanded, isPartial }, testTheme, context({ args, expanded, isError, isPartial })).render(100));
		const gapRows = fullscreen ? [gap] : [];
		assert.deepEqual(render(result, false), []);
		assert.deepEqual(render(result, false, false, true), [...gapRows, prefix + message]);
		assert.deepEqual(render(result, true), [...gapRows, prefix + message]);
		assert.deepEqual(render({ content: [text(message)], details: undefined }, false, false, true), [...gapRows, prefix + message]);
		assert.deepEqual(render({ ...result, content: [text("Could not start job")] }, false, true), [...(fullscreen ? [errGap] : []), `${fullscreen ? errGutter : "  │ "}Could not start job`]);
	}
});

test("background status folds when settled, keeps latest log lines while running/expanded, and stop names its target", () => {
	const view = renderer("bg_status");
	assert.deepEqual(visible(view.call({}, testTheme, context()).render(80)), [`${indent}✓ List background jobs`]);
	const args = { id: "bg7", lines: 9 };
	assert.deepEqual(visible(view.call(args, testTheme, context()).render(80)), [`${indent}✓ Check background job bg7 · last 9 lines`]);
	const output = ["bg7 running", ...Array.from({ length: 9 }, (_, index) => `log ${index + 1}`)];
	const result = { content: [text(output.join("\n"))], details: {} };
	assert.deepEqual(view.result(result, { expanded: false, isPartial: false }, testTheme, context({ args })).render(50), []);
	const live = view.result(result, { expanded: false, isPartial: true }, testTheme, context({ args, isPartial: true }));
	assert.deepEqual(visible(live.render(50)), [gap, ...["bg7 running", "log 1", "… more · ctrl+o", ...output.slice(-3)].map(line => gutter + line)]);
	const expanded = view.result(result, { expanded: true, isPartial: false }, testTheme, context({ args, expanded: true }));
	assert.deepEqual(visible(expanded.render(50)), [gap, ...output.map(line => gutter + line)]);
	const stop = renderer("bg_kill").call({ id: "bg7" }, testTheme, context({ isError: true })).render(50);
	assert.deepEqual(visible(stop), [`${errGutter}✗ Stop background job bg7`]);
	assertStyle(stop[0], "✗", { fg: testTheme.getFgAnsi("error") });
});

test("the three background tools override the extension's text-only renderers", () => {
	const original = { renderCall: renderer("read").call };
	for (const name of ["bg_run", "bg_status", "bg_kill"]) {
		const resolved = resolveToolRenderer(name, () => original);
		assert.notEqual(resolved?.renderCall, original.renderCall);
		assert.equal(resolved?.renderShell, "self");
	}
});

test("shell commands retain their text and syntax styles in Bash and PowerShell", () => {
	for (const { name, command, tokens } of [
		{ name: "bash", command: "rg --context 2 'needle.*other' sample.txt | head",
			tokens: [
				["rg", "syntaxFunction"],
				["--", "syntaxOperator"],
				["context", "warning"],
				["2", "syntaxFunction"],
				["'", "syntaxOperator"],
				["needle.*other", "syntaxString"],
				["|", "syntaxKeyword"],
			] as const },
		{ name: "powershell", command: 'Select-String -Context 2 -Pattern "needle.*other" sample.txt | Select-Object',
			tokens: [
				["Select-String", "syntaxFunction"],
				["Context", "warning"],
				["2", "syntaxFunction"],
				['"', "syntaxOperator"],
				["needle.*other", "syntaxString"],
				["|", "syntaxKeyword"],
			] as const },
	]) {
		const description = "检查示例文件";
		const unsafe = "\x1b]52;c;hidden-command\x07\x1b[31m";
		for (const fullscreen of [true, false]) {
			const shell = renderer(name, () => fullscreen);
			const args = { command: `${command}${unsafe}`, description };
			const foldedCall = shell.call(args, testTheme, context()).render(120);
			assert.deepEqual(visible(foldedCall), [`${fullscreen ? indent : "  "}✓ Ran ${description}`]);
			assertStyle(foldedCall[0], `Ran ${description}`, { fg: testTheme.getFgAnsi("muted") });
			assertDefaultBackground(foldedCall);

			for (const [state, glyph, action, color] of [
				[{ expanded: true }, "✓", "Ran", "borderMuted"],
				[{ isError: true }, "✗", "Ran", "error"],
				[{ isPartial: true }, "▸", "Running", "accent"],
			] as const) {
				const call = shell.call(args, testTheme, context(state)).render(120);
				const [title, invocation] = call;
				const animated = action === "Running";
				const railChar = color === "error" ? "┃" : "│";
				const commandPrefix = fullscreen ? (color === "error" ? errGutter : gutter) : "  │ ";
				assert.deepEqual(visible(call), [
					`${fullscreen || animated ? commandPrefix : "  "}${glyph} ${action} ${description}`,
					`${commandPrefix}$ ${command}`,
				]);
				if (animated) {
					assertStyle(title, action, { bg: testTheme.getBgAnsi("toolPendingBg") });
					assertStyle(invocation, "$", { bg: testTheme.getBgAnsi("toolPendingBg") });
				} else assertDefaultBackground(call);
				assert.doesNotMatch(invocation, /hidden-command|\x1b\[31m|\x1b\]/);
				assertStyle(title, glyph, { fg: animated ? stylesAt(title, "│")[0].fg : testTheme.getFgAnsi(color === "borderMuted" ? "accent" : color) });
				assertStyle(title, action, { bold: true });
				assertStyle(title, description, { bold: false });
				if (fullscreen && !animated) assertStyle(title, railChar, { fg: testTheme.getFgAnsi(color) });
				if (action !== "Running") assertStyle(invocation, fullscreen ? railChar : "│", { fg: testTheme.getFgAnsi(color) });
				for (const [token, styleToken] of tokens) {
					assertStyle(invocation, token, { fg: testTheme.getFgAnsi(styleToken) });
				}
			}
			const result = shell.result({ content: [text("  rg --context 2\r\n\r\n\x1b[31m  'needle|other'\x1b[0m")], details: {} },
				{ expanded: true, isPartial: false }, testTheme, context({ expanded: true })).render(120);
			const prefix = fullscreen ? gutter : "  │ ";
			assert.deepEqual(visible(result), [
				...(fullscreen ? [gap] : []), `${prefix}  rg --context 2`, prefix.trimEnd(), `${prefix}  'needle|other'`,
			]);
			assert.doesNotMatch(result.join("\n"), /\x1b\[31m/);
			const [first, , last] = fullscreen ? result.slice(1) : result;
			const color = testTheme.getFgAnsi("text");
			for (const [line, marker] of [[first, "rg --context 2"], [last, "'needle|other'"]]) {
				assertStyle(line, marker, { fg: color });
			}
			if (fullscreen) assertPanel(result.slice(1), 120, testTheme.getBgAnsi("toolPendingBg"));
			else assertDefaultBackground(result);
		}
	}
	const builtinCall = renderer("bash").call({ command: "printf 'ready\\n'" }, testTheme, context({ expanded: true })).render(80);
	assertStyle(builtinCall[1], "printf", { fg: testTheme.getFgAnsi("syntaxType") });
	assertStyle(builtinCall[1], "ready\\n", { fg: testTheme.getFgAnsi("syntaxString") });

	const redirectCall = renderer("bash").call({ command: "echo bash-oops >&2; 2>out.log" }, testTheme, context({ expanded: true })).render(100);
	assertStyle(redirectCall[1], ">&", { fg: testTheme.getFgAnsi("syntaxOperator") });
	assertStyle(redirectCall[1], "2", { fg: testTheme.getFgAnsi("syntaxNumber") });
	assertStyle(redirectCall[1], ";", { fg: testTheme.getFgAnsi("syntaxKeyword") });
	assertStyle(redirectCall[1], ">", { fg: testTheme.getFgAnsi("syntaxOperator") });
});

test("shell previews keep head-2/tail-3 lines while running, fold on success, and render failures with output panel plus red exit code", () => {
	const bash = renderer("bash");
	const value = { content: [text("setup\n".repeat(1500)), text("FAILED: deadline exceeded\nCommand exited with code 1\n")], details: {} };
	const shown = bash.result(value, { expanded: false, isPartial: false }, toolBackgroundTheme, context({ isError: true }));
	assert.match(plain(shown.render(70)), /FAILED: deadline exceeded/);
	const rowsErr = shown.render(70);
	const neutral = toolBackgroundTheme.getBgAnsi("toolPendingBg");
	const [errorGap, errorHint] = rowsErr;
	const errorOuts = rowsErr.slice(2, -2);
	const [sepGap, exitLine] = rowsErr.slice(-2);
	assert.equal(visible([errorGap])[0], errGap);
	assert.match(plain([errorHint]), /… more · ctrl\+o/);
	assertPanel(errorOuts, 70, neutral, "err panel", true, true, "┃");
	assertDefaultBackground([errorGap, errorHint, exitLine]);
	assert.equal(visible([sepGap])[0], errGap);
	for (const line of rowsErr) assertStyle(line, "┃", { fg: toolBackgroundTheme.getFgAnsi("error"), bg: "" });
	assertStyle(exitLine, "Command exited with code 1", { fg: toolBackgroundTheme.getFgAnsi("error"), bg: "" });

	const pureError = bash.result({ content: [text("Could not spawn shell")], details: {} },
		{ expanded: false, isPartial: false }, toolBackgroundTheme, context({ isError: true })).render(70);
	assertDefaultBackground(pureError);

	const foldedSuccess = bash.result({ content: [text("completed")], details: {} }, { expanded: false, isPartial: false },
		toolBackgroundTheme, context()).render(70);
	assert.deepEqual(foldedSuccess, []);

	const expandedSuccess = bash.result({ content: [text("completed")], details: {} }, { expanded: true, isPartial: false },
		toolBackgroundTheme, context({ expanded: true })).render(70);
	assertPanel(expandedSuccess.slice(1), 70, neutral);
	for (const line of expandedSuccess) assertStyle(line, "│", { fg: toolBackgroundTheme.getFgAnsi("borderMuted"), bg: "" });

	const progress = bash.result({ content: [text(`${"setup\n".repeat(1500)}Progress at 98%`)], details: {} },
		{ expanded: false, isPartial: true }, toolBackgroundTheme, context({ isPartial: true }));
	assert.match(plain(progress.render(70)), /Progress at 98%/);
	const [runningGap, head1, head2, hint, tail1, tail2, tail3] = progress.render(70);
	assert.equal(visible([runningGap])[0], gap);
	assertPanel([head1, head2, tail1, tail2, tail3], 70, neutral);
	assert.match(plain([hint]), /… more · ctrl\+o/);
	assertDefaultBackground([runningGap, hint]);
	assert.ok(new Set(progress.render(70).map(line => stylesAt(line, "│")[0].fg)).size > 1, "adjacent rows sample different phases");
});

test("step titles prefer an explicit intent and retain the exact command on expansion", () => {
	const cmd = "# Summary: 检查工作区状态\ngit status --short";
	for (const name of ["bash", "powershell"]) {
		const shell = renderer(name).call;
		const view = (args: object, overrides: Partial<Parameters<typeof context>[0]> = {}) =>
			visible(shell(args, testTheme, context(overrides)).render(80));
		assert.deepEqual(view({ command: cmd }), [`${indent}✓ Ran 检查工作区状态`]);
		assert.deepEqual(view({ command: cmd }, { isPartial: true }), [`${gutter}▸ Running 检查工作区状态`, `${gutter}$ git status --short`]);
		assert.deepEqual(view({ command: cmd, description: "Inspect local changes" }, { expanded: true }), [
			`${gutter}✓ Ran Inspect local changes`, `${gutter}$ # Summary: 检查工作区状态`, `${gutter}git status --short`,
		]);
	}
	const custom = renderer("mcp__demo__lookup").call;
	assert.match(plain(custom({ description: "检查\n配置" }, testTheme, context()).render(80)), /MCP · demo \/ lookup · 检查 配置/);
});

test("Codemode summarizes annotated scripts and nested tool arguments from saved previews", () => {
	const code = renderer("codemode");
	const script = '// @options: {"timeout_ms": 30000}\n// Summary: 核对发布文件\nawait tools.read({path: "notes.md"})';
	assert.equal(visible(code.call({ code: script }, testTheme, context()).render(80))[0], `${indent}✓ Code Mode · 核对发布文件`);
	const expandedCall = code.call({ code: script }, testTheme, context({ expanded: true })).render(80);
	assert.match(plain(expandedCall), /await tools\.read/);
	assertDefaultBackground(expandedCall);
	const args = '{"path":"notes.md","content":"truncated...';
	const details = { calls: [
		{ name: "write", args, status: "ok" },
		{ name: "grep", args: { path: "/workspace/src", pattern: "release" }, status: "running" },
		{ name: "models.classify", args: "local/demo", status: "ok" },
	] };
	const view = (expanded: boolean, isPartial: boolean) => {
		const lines = code.result({ content: [], details }, { expanded, isPartial }, testTheme, context({ expanded, isPartial })).render(80);
		assertDefaultBackground(lines);
		return { lines, text: plain(lines) };
	};
	assert.deepEqual(code.result({ content: [], details }, { expanded: false, isPartial: false }, testTheme, context()).render(80), []);
	const live = view(false, true);
	assert.match(live.text, /✓ Write notes\.md\n.*… Search "release" in src\n.*✓ models\.classify · local\/demo/);
	assert.doesNotMatch(live.text, /truncated/);
	const [, writeLine, searchLine, customLine] = live.lines;
	assertStyle(writeLine, "Write", { fg: testTheme.getFgAnsi("toolOutput"), bold: true });
	assertStyle(writeLine, "notes.md", { fg: testTheme.getFgAnsi("toolOutput"), bold: false });
	assertStyle(searchLine, "Search", { fg: testTheme.getFgAnsi("accent"), bold: true });
	assertStyle(customLine, "models.classify", { fg: testTheme.getFgAnsi("toolOutput"), bold: true });
	assertStyle(customLine, "· local/demo", { fg: testTheme.getFgAnsi("toolOutput"), bold: false });
	assert.match(view(true, false).text, /\{"path":"notes\.md","content":"truncated\.\.\./);
});

test("Codemode shell child calls display highlighted commands without summaries", () => {
	const unsafe = "\x1b]52;c;hidden-command\x07\x1b[31m";
	const details = {
		calls: [
			{
				name: "bash",
				status: "ok",
				args: {
					description: "隐蔽摘要",
					summary: "legacy summary",
					command: `\n# Summary: 头部摘要\nrg --context 2 'needle' sample.txt${unsafe}`,
				},
				durationMs: 12,
			},
			{
				name: "powershell",
				status: "running",
				args: {
					description: "pwsh summary",
					command: 'Select-String -Context 2 "needle" sample.txt',
				},
			},
			{
				name: "bash",
				status: "ok",
				args: {
					description: "只有摘要",
					command: "# Summary: only summary",
				},
			},
			{
				name: "bash",
				status: "ok",
				args: '{"command":"# Summary: streaming\\ngit status --short',
			},
			{ name: "bg_run", status: "ok", args: { command: "# Summary: background summary\nnpm test" } },
			{
				name: "bash",
				status: "cancelled",
				args: {
					description: "cancelled summary",
					command: "git status --short",
				},
			},
		],
	};

	for (const fullscreen of [true, false]) {
		const code = renderer("codemode", () => fullscreen);
		const rows = code.result({ content: [], details }, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true })).render(120);
		assertDefaultBackground(rows);
		assert.doesNotMatch(rows.join("\n"), /hidden-command|\x1b\[31m|\x1b\]|隐蔽摘要|legacy summary|头部摘要|pwsh summary|只有摘要|only summary|streaming|cancelled summary/);
		const prefix = fullscreen ? gutter : "  │ ";
		const body = fullscreen ? rows.slice(1) : rows;
		assert.deepEqual(visible(body), [
			`${prefix}✓ Shell · rg --context 2 'needle' sample.txt  12ms`,
			`${prefix}… Shell · Select-String -Context 2 "needle" sample.txt`,
			`${prefix}✓ Shell`,
			`${prefix}✓ Shell · git status --short`,
			`${prefix}✓ Start in background · npm test`,
			`${prefix}⊘ Shell · git status --short`,
		]);
		const [bashRow, pwshRow, summaryOnlyRow, , backgroundRow, cancelledRow] = body;
		assertStyle(backgroundRow, "npm", { fg: testTheme.getFgAnsi("syntaxFunction") });
		assertStyle(bashRow, "Shell", { fg: testTheme.getFgAnsi("toolOutput"), bold: true });
		assertStyle(bashRow, "rg", { fg: testTheme.getFgAnsi("syntaxFunction"), bold: false });
		assertStyle(bashRow, "--", { fg: testTheme.getFgAnsi("syntaxOperator") });
		assertStyle(bashRow, "context", { fg: testTheme.getFgAnsi("warning") });
		assertStyle(bashRow, "needle", { fg: testTheme.getFgAnsi("syntaxString") });
		assertStyle(bashRow, "12ms", { fg: testTheme.getFgAnsi("toolOutput"), bold: false });

		assertStyle(pwshRow, "Shell", { fg: testTheme.getFgAnsi("accent"), bold: true });
		assertStyle(pwshRow, "Select-String", { fg: testTheme.getFgAnsi("syntaxFunction") });
		assertStyle(pwshRow, "Context", { fg: testTheme.getFgAnsi("warning") });
		assertStyle(pwshRow, "needle", { fg: testTheme.getFgAnsi("syntaxString") });

		assertStyle(summaryOnlyRow, "Shell", { fg: testTheme.getFgAnsi("toolOutput"), bold: true });

		assertStyle(cancelledRow, "Shell", { fg: testTheme.getFgAnsi("dim"), bold: true });
		assertStyle(cancelledRow, "git status --short", { fg: testTheme.getFgAnsi("dim"), bold: false });

		const narrow = code.result({ content: [], details }, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true })).render(30);
		assertDefaultBackground(narrow);
		for (const line of narrow) {
			assert.ok(visibleWidth(line) <= 30, `narrow line exceeds width: ${JSON.stringify(line)}`);
		}
	}
});

test("image placeholder warnings survive the collapsed read view", () => {
	const read = renderer("read");
	const content = [text("[image placeholder]")];
	const result = read.result({ content, details: { imageUnsupportedByModel: "Text-only model" } },
		{ expanded: false, isPartial: false }, testTheme, context());
	assert.match(plain(result.render(70)), /Text-only model received an image placeholder/);
	assertDefaultBackground(result.render(70));
	const expanded = read.result({ content, details: { imageUnsupportedByModel: "Text-only model" } },
		{ expanded: true, isPartial: false }, testTheme, context({ expanded: true }));
	const [spacing, placeholder, warning] = expanded.render(70);
	assert.deepEqual(visible([spacing, placeholder, warning]), [gap, `${indent}[image placeholder]`, `${indent}Text-only model received an image placeholder`]);
	assertDefaultBackground([spacing, placeholder, warning]);
	const image = read.result({ content: [{ type: "image", data: "", mimeType: "image/png" }], details: {} },
		{ expanded: false, isPartial: false }, testTheme, context()).render(70);
	assert.match(plain(image), /1 image/);
	assertDefaultBackground(image);
});

test("an expanded live Codemode call is bounded and reveals earlier calls upon completion", () => {
	const code = renderer("codemode");
	const details = { calls: Array.from({ length: 300 }, (_value, index) => ({ name: `child-${index}`, status: "ok" })) };
	const result = { content: [], details };
	const live = code.result(result, { expanded: true, isPartial: true }, testTheme, context({ expanded: true, isPartial: true }));
	assert.equal(live.render(80).length, 22);
	assert.equal(visible(live.render(80))[0], gap);
	assertDefaultBackground(live.render(80));
	assert.match(plain(live.render(80)), /280 earlier calls · shown on completion/);
	assert.match(plain(live.render(80)), /child-299/);
	const final = code.result(result, { expanded: true, isPartial: false }, testTheme, context({ expanded: true, lastComponent: live }));
	assert.equal(final.render(80).length, 301);
	assert.match(plain(final.render(80)), /child-0\b/);
});

test("live theme Proxy switches theme name and colorMode without explicit invalidate()", () => {
	let active = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const proxyTheme = new Proxy({}, {
		get(_t, prop) {
			const val = Reflect.get(active, prop, active);
			return typeof val === "function" ? val.bind(active) : val;
		},
	}) as Theme;

	const bash = renderer("bash");
	const value = { content: [text("line1\nline2")], details: {} };
	const ctx = context({ expanded: true });
	const comp = bash.result(value, { expanded: true, isPartial: false }, proxyTheme, ctx);
	const darkLines = comp.render(80);
	assert.ok(darkLines[1].includes(active.getBgAnsi("toolPendingBg")));

	// Switch the underlying theme behind the singleton Proxy (light theme has different bg + fg)
	active = slateTheme({ appearance: "light", getColorMode: () => "256color" });
	ctx.lastComponent = comp;
	const comp2 = bash.result(value, { expanded: true, isPartial: false }, proxyTheme, ctx);
	const lightLines = comp2.render(80);
	assert.notEqual(lightLines[1], darkLines[1]);
	assert.ok(lightLines[1].includes(active.getBgAnsi("toolPendingBg")));
});

test("multi-chunk head-tail clipping preserves surrogate pairs and fits all widths", () => {
	const bash = renderer("bash");
	const bigHead = `${"A".repeat(4095)}👩‍💻${"B".repeat(5000)}`;
	const bigTail = `${"C".repeat(5000)}🚀${"D".repeat(4095)}`;
	const chunks = [text(bigHead), text("middle\n".repeat(100)), text(bigTail)];
	const comp = bash.result({ content: chunks, details: {} }, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true }));
	for (const w of [1, 2, 5, 12, 38, 80, 120]) {
		const out = comp.render(w);
		for (const line of out) {
			assert.ok(visibleWidth(line) <= w, `width=${w} exceeded by ${JSON.stringify(line)}`);
			assert.ok(!line.includes("\uFFFD"), `replacement char at width=${w}`);
		}
	}
	const fullOut = plain(comp.render(100));
	assert.match(fullOut, /AAAA/);
	assert.match(fullOut, /DDDD/);
	assert.doesNotMatch(fullOut, /middle/);
});

test("collapsed bash strips OSC 8 hyperlinks whose opening sequence crosses the 4096-char cut", () => {
	const bash = renderer("bash");
	const url = `https://example.com/${"a".repeat(8200)}`;
	const output = `\x1b]8;;${url}\x07label\x1b]8;;\x07`;
	const lines = bash.result({ content: [text(output)], details: {} }, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true })).render(80);
	const rendered = plain(lines);
	assert.doesNotMatch(rendered, /\]8;;/);
	assert.doesNotMatch(rendered, /https:\/\/example\.com/);
	assert.match(rendered, /label/);
});

test("tool wrapping keeps Japanese NFD decomposed kana together at narrow and line-end widths", () => {
	const lsRegular = renderer("ls", () => false);
	const nfd = "\u304b\u3099\u304b\u3099";
	const narrow = lsRegular.result({ content: [text(nfd)], details: {} }, { expanded: false, isPartial: true }, testTheme, context({ outputPad: 0, isPartial: true })).render(4);
	assert.deepEqual(visible(narrow), ["│ \u304b\u3099", "│ \u304b\u3099"]);

	const boundary = lsRegular.result(
		{ content: [text(`abcd${nfd}\nabcde\u304b\u3099`)], details: {} },
		{ expanded: false, isPartial: true },
		testTheme,
		context({ outputPad: 0, isPartial: true }),
	).render(8);
	assert.deepEqual(visible(boundary), [
		"│ abcd\u304b\u3099",
		"│ \u304b\u3099",
		"│ abcde",
		"│ \u304b\u3099",
	]);
});

test("Codemode reuses blocks across cloned live snapshots and bounds retained cache after collapse", () => {
	const code = renderer("codemode");
	const baseCalls = Array.from({ length: 20 }, (_, i) => ({
		name: "read",
		args: `{"path":"f${i}.ts"}`,
		status: "ok",
		durationMs: 2,
	}));
	const ctx = context({ expanded: true, isPartial: true });
	const first = code.result({ content: [], details: { calls: baseCalls.slice(0, 10).map((c) => ({ ...c })) } }, { expanded: true, isPartial: true }, testTheme, ctx);
	const lines1 = first.render(100);

	ctx.lastComponent = first;
	const second = code.result({ content: [], details: { calls: baseCalls.slice(0, 11).map((c) => ({ ...c })) } }, { expanded: true, isPartial: true }, testTheme, ctx);
	const lines2 = second.render(100);
	assert.strictEqual(second, first);
	// Unchanged cloned calls in the rolling window reuse their exact rendered row strings
	for (let i = 1; i < lines1.length; i++) {
		assert.strictEqual(lines2[i], lines1[i], `row ${i} should be reused across cloned call snapshot`);
	}

	// Collapsing while live shrinks the per-component codemode cache to the collapsed window
	const collapsedLive = code.result({ content: [], details: { calls: baseCalls } }, { expanded: false, isPartial: true }, testTheme, ctx);
	collapsedLive.render(100);
	const internal = collapsedLive as unknown as { codemodeCache?: { byKey: Map<string, unknown> }; blockCache: Map<unknown, unknown> };
	assert.equal(internal.codemodeCache?.byKey.size, 6);
	assert.equal(internal.blockCache.size, 7);

	// Settling while collapsed clears the retained codemode and block caches
	const settled = code.result({ content: [], details: { calls: baseCalls } }, { expanded: false, isPartial: false }, testTheme, { ...ctx, isPartial: false });
	assert.deepEqual(settled.render(100), []);
	assert.equal(internal.codemodeCache, undefined);
	assert.equal(internal.blockCache.size, 0);
});

test("same-name theme hot-reload with invalidate() updates Codemode child colors", () => {
	let active = new Theme(dark.colors, dark.colors, "truecolor", { name: "custom", appearance: "dark" });
	const proxyTheme = new Proxy({}, {
		get(_t, prop) {
			const val = Reflect.get(active, prop, active);
			return typeof val === "function" ? val.bind(active) : val;
		},
	}) as Theme;
	const code = renderer("codemode");
	const val = { content: [], details: { calls: [{ name: "read", args: "{\"path\":\"a.ts\"}", status: "ok", durationMs: 1 }] } };
	const ctx = context({ isPartial: true });
	const comp = code.result(val, { expanded: false, isPartial: true }, proxyTheme, ctx);
	const before = comp.render(80);
	assert.ok(!before.some((l) => l.includes("17;255;34")));

	const hotReloaded = { ...dark.colors, toolOutput: "#11FF22" };
	active = new Theme(hotReloaded, hotReloaded, "truecolor", { name: "custom", appearance: "dark" });
	comp.invalidate();
	ctx.lastComponent = comp;
	const comp2 = code.result(val, { expanded: false, isPartial: true }, proxyTheme, ctx);
	const after = comp2.render(80);
	assert.ok(after.some((l) => l.includes("17;255;34")), "hot-reloaded toolOutput color must apply to existing Codemode child");
});

test("PowerShell highlights >, >>, and 2>&1 redirections while keeping mid-word > as plain argument", () => {
	const pwsh = renderer("powershell");
	const renderCmd = (command: string) =>
		pwsh.call({ command }, testTheme, context({ expanded: true })).render(80)[1]!;

	const dup = renderCmd("Get-Item missing 2>&1");
	assertStyle(dup, "2", { fg: testTheme.getFgAnsi("syntaxNumber") });
	assertStyle(dup, ">&", { fg: testTheme.getFgAnsi("syntaxKeyword") });
	assertStyle(dup, "1", { fg: testTheme.getFgAnsi("syntaxFunction") });

	const append = renderCmd("echo hi >> out.txt");
	assertStyle(append, ">>", { fg: testTheme.getFgAnsi("syntaxKeyword") });

	const outFile = renderCmd("echo hi >out.txt");
	assertStyle(outFile, ">", { fg: testTheme.getFgAnsi("syntaxKeyword") });
	assertStyle(outFile, "out.txt", { fg: testTheme.getFgAnsi("syntaxFunction") });

	const midWord = renderCmd("echo foo>bar");
	assertStyle(midWord, "foo>bar", { fg: testTheme.getFgAnsi("syntaxFunction") });
});

test("Bash strips CSI cursor visibility in full and clipped output without dropping neighboring text", () => {
	const bash = renderer("bash");
	const filler = Array.from({ length: 1450 }, (_, i) => `filler-${i}${i % 2 ? "\u009b" : "\x1b["}?25l`);
	for (const middle of [[], filler]) {
		const output = ["RE\x1b[?25lADY", "KEEP", ...middle, "EN\u009b?25lD"];
		for (const [expanded, isPartial] of [[false, true], [true, false]] as const) {
			const rows = bash.result({ content: [text(output.join("\n"))], details: {} },
				{ expanded, isPartial }, testTheme, context({ expanded, isPartial })).render(80);
			assert.doesNotMatch(rows.join("\n"), /\x1b\[\?25l|\?25l/);
			const body = visible(rows);
			if (middle.length && !expanded) {
				assert.deepEqual(body, [gap, gutter + "READY", gutter + "KEEP", gutter + "… more · ctrl+o",
					gutter + "filler-1448", gutter + "filler-1449", gutter + "END"]);
			} else {
				assert.deepEqual(body, [gap, gutter + "READY", gutter + "KEEP",
					...middle.map((_, i) => gutter + `filler-${i}`), gutter + "END"]);
			}
		}
	}
});

test("collapsed Bash hints use the remapped tools expand action", () => {
	const bash = renderer("bash");
	const result = { content: [text("one\ntwo\nthree\nfour\nfive\nsix")], details: {} };
	const rows = bash.result(result, { expanded: false, isPartial: true }, testTheme, context({
		isPartial: true,
		keyText: action => action === "app.tools.expand" ? "ctrl+e" : "",
	})).render(80);
	assert.deepEqual(visible(rows).filter(row => row.includes("… more")), [gutter + "… more · ctrl+e"]);
});

test("collapsed long Bash output strips OSC 8 hyperlinks across head and tail truncation boundaries", () => {
	const bash = renderer("bash", () => true);

	// Forward: OSC 8 terminator falls inside discarded middle
	const forward = `\x1b]8;;https://example.org?token=${"x".repeat(4100)}\x07label\x1b]8;;\x07${"\nOK".repeat(1500)}`;
	const fCollapsed = visible(bash.result({ content: [text(forward)], details: {} }, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true })).render(80));
	const fExpanded = visible(bash.result({ content: [text(forward)], details: {} }, { expanded: true, isPartial: false }, testTheme, context({ expanded: true })).render(80));
	assert.equal(fCollapsed[1], `${gutter}label`);
	assert.equal(fCollapsed[1], fExpanded[1]);
	assert.ok(!fCollapsed.join("\n").includes("]8;;"));
	assert.ok(!fCollapsed.join("\n").includes("example.org"));

	// Reverse: OSC 8 opener falls inside discarded middle and tail window starts inside URL
	const reverse = `${"line\n".repeat(1200)}\x1b]8;;https://example.org?secret=${"y".repeat(4150)}\x07tailLabel\x1b]8;;\x07`;
	const rCollapsed = visible(bash.result({ content: [text(reverse)], details: {} }, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true })).render(80));
	const rText = rCollapsed.join("\n");
	assert.ok(!rText.includes("]8;;"));
	assert.ok(!rText.includes("example.org"));
	assert.ok(!rText.includes("yyyy"));
	assert.ok(rText.includes("tailLabel"));
});

test("expanded read handles 50 KB Unicode single-line output accurately", () => {
	const read = renderer("read", () => true);
	const longLine = "中文𠀀🙂abc".repeat(2950);
	const comp = read.result({ content: [text(longLine)], details: {} }, { expanded: true, isPartial: false }, testTheme, context({ expanded: true }));
	const rendered = visible(comp.render(100));
	assert.equal(rendered.length, 2);
	assert.ok(visibleWidth(rendered[1]) <= 98 && visibleWidth(rendered[1]) >= 96);
	assert.ok(rendered[1].endsWith("…"));
});

test("collapsed fullscreen Bash output keeps full ZWJ emoji rows without mid-cluster slicing", () => {
	const bash = renderer("bash", () => true);
	const emoji = "👩🏾‍❤️‍💋‍👨🏻";
	const output = `${emoji.repeat(600)}\nt1\nt2\nt3`;
	const collapsed = visible(bash.result({ content: [text(output)], details: {} }, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true })).render(80));
	const expanded = visible(bash.result({ content: [text(output)], details: {} }, { expanded: true, isPartial: false }, testTheme, context({ expanded: true })).render(80));
	assert.equal(collapsed[1], expanded[1]);
	assert.equal(collapsed[2], expanded[2]);
	assert.equal(visibleWidth(collapsed[2].slice(4)), 74);
});

test("regular-mode wrapping matches pi-tui for CJK punctuation, halfwidth katakana, and standalone NFKD marks", () => {
	const lsRegular = renderer("ls", () => false);
	const ctx = context({ outputPad: 0, isPartial: true });

	// #6: CJK ideographic full stop splits words cleanly instead of forcing 1-char breaks that push END past 5 lines
	const cjkPunct = "[OK] Disk。CPU。RAM\n[OK] Disk。CPU。RAM\nEND";
	const cjkRows = visible(lsRegular.result({ content: [text(cjkPunct)], details: {} }, { expanded: false, isPartial: true }, testTheme, ctx).render(12));
	assert.deepEqual(cjkRows, [
		"│ [OK] Disk",
		"│ 。CPU。RAM",
		"│ [OK] Disk",
		"│ 。CPU。RAM",
		"│ END",
	]);

	// #6: halfwidth katakana with dakuten matches wrapTextWithAnsi
	const hwk = "aaaaｶﾞｷﾞｸﾞ";
	const hwkRows = visible(lsRegular.result({ content: [text(hwk)], details: {} }, { expanded: false, isPartial: true }, testTheme, ctx).render(8));
	assert.deepEqual(hwkRows, wrapTextWithAnsi(hwk, 6).map((l) => `│ ${l}`));

	// #8: space + combining voiced/semi-voiced sound mark stays one grapheme cluster
	for (const mark of ["\u3099", "\u309A"]) {
		const nfkd = `A B C ${mark}ABC`;
		const rows = visible(lsRegular.result({ content: [text(nfkd)], details: {} }, { expanded: false, isPartial: true }, testTheme, ctx).render(8));
		assert.deepEqual(rows, [`│ A B C ${mark}`, "│ ABC"]);
	}
});

test("collapsed regular-mode Bash tail wrapping matches expanded tail rows", () => {
	const bashRegular = renderer("bash", () => false);
	const cases = [
		{ output: `${"0123456789".repeat(8)}Z`, width: 7, expected: ["│ 01234", "│ 56789", "│ Z"] },
		{ output: `${"0123456789".repeat(10)}Z`, width: 7, expected: ["│ 01234", "│ 56789", "│ Z"] },
		{ output: `${"0123456789".repeat(50)}Z`, width: 9, expected: ["│ 3456789", "│ 0123456", "│ 789Z"] },
		{ output: `${"0123456789".repeat(1000)}Z`, width: 9, expected: ["│ 2345678", "│ 9012345", "│ 6789Z"] },
		{ output: `${"0123456789".repeat(1000)} Z`, width: 9, expected: ["│ 2345678", "│ 9012345", "│ 6789 Z"] },
		{ output: `${"a b c d ".repeat(1100)}END`, width: 17, expected: ["│ a b c d a b c d", "│ a b c d a b c d", "│ END"] },
		{ output: `${"a b c d ".repeat(1100)}END\nOK`, width: 17, expected: ["│ a b c d a b c d", "│ END", "│ OK"] },
		{ output: `${"alpha beta gamma ".repeat(15)}END`, width: 11 },
	];
	for (const { output, width, expected } of cases) {
		const collapsed = visible(bashRegular.result({ content: [text(output)], details: {} }, { expanded: false, isPartial: true }, testTheme, context({ outputPad: 0, isPartial: true })).render(width));
		const expanded = visible(bashRegular.result({ content: [text(output)], details: {} }, { expanded: true, isPartial: false }, testTheme, context({ expanded: true, outputPad: 0 })).render(width));
		assert.deepEqual(collapsed.slice(-3), expanded.slice(-3), `len=${output.length} width=${width}`);
		if (expected) assert.deepEqual(collapsed.slice(-3), expected, `len=${output.length} width=${width}`);
	}
});

test("narrow streaming Bash previews match settled expansion across long Unicode lines", async (t) => {
	const bash = renderer("bash", () => false);
	const cases = [
		{ label: "decomposed kana, ZWJ emoji, and supplementary CJK", room: 7, token: "か\u3099👩🏾‍💻𠀀x" },
		{ label: "halfwidth kana, ideographic punctuation, and combining accents", room: 9, token: "ｶﾞ CPU。e\u0301 " },
		{ label: "combining mark on space and a flag", room: 6, token: "   \u3099a 🇳🇿 " },
	];
	for (const { room, token, label } of cases) {
		await t.test(label, () => {
			const ctx = context({ outputPad: 0, isPartial: true });
			const width = room + 2;
			const finalText = `${token.repeat(1200)}END\nOK`;
			for (const output of [token.repeat(600), finalText]) {
				const content = [text(output)];
				const partial = bash.result({ content, details: {} }, { expanded: false, isPartial: true }, testTheme, ctx);
				ctx.lastComponent = partial;
				const streaming = partial.render(width);
				const settled = bash.result({ content, details: {} }, { expanded: true, isPartial: false }, testTheme,
					{ ...ctx, expanded: true, isPartial: false, lastComponent: undefined }).render(width);
				assert.ok([...streaming, ...settled].every(row => visibleWidth(row) <= width), `width=${width}`);
				const preview = visible(streaming).map(row => row.slice(2));
				const expanded = visible(settled).map(row => row.slice(2));
				const reference = wrapTextWithAnsi(output, room).map(row => row.trimEnd());
				const size = `length=${output.length} width=${width}`;
				assert.deepEqual(expanded.slice(0, 2), reference.slice(0, 2), size);
				assert.deepEqual(expanded.slice(-3), reference.slice(-3), size);
				assert.deepEqual(preview.slice(0, 2), reference.slice(0, 2), size);
				assert.deepEqual(preview.slice(-3), reference.slice(-3), size);
			}
		});
	}
});

test("clipped Bash reproduces expanded wrapping for sanitized Unicode tail lines", () => {
	const bash = renderer("bash", () => false);
	const wide = "界".repeat(8303);
	const cases = [
		{ output: `\x1b[32m${wide}END`, expected: ["│ 界界界", "│ 界界", "│ END"] },
		{ output: `\x1b[32m${wide}END\x1b[39m`, expected: ["│ 界界界", "│ 界界", "│ END"] },
		{ output: `BEFORE\r\x1b[32m\t${wide}END\rAFTER`, expected: ["│ 界界界", "│ 界END", "│ AFTER"] },
	];
	for (const { output, expected } of cases) {
		const value = { content: [text(output)], details: {} };
		for (const [expanded, isPartial] of [[true, false], [false, true]] as const) {
			const result = bash.result(value, { expanded, isPartial }, testTheme, context({ expanded, isPartial, outputPad: 0 }));
			assert.deepEqual(visible(result.render(8)).slice(-3), expected, `expanded=${expanded} length=${output.length}`);
		}
	}
});

test("ToolExecutionComponent.updateResult refreshes mutated object call.args in expanded Codemode", () => {
	const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const prevTheme = (globalThis as Record<symbol, unknown>)[themeKey];
	(globalThis as Record<symbol, unknown>)[themeKey] = testTheme;
	try {
		const code = resolveToolRenderer("codemode", () => undefined);
		const def = {
			name: "codemode",
			renderShell: code.renderShell,
			renderCall: code.renderCall,
			renderResult: code.renderResult,
		} as unknown as ToolDefinition;
		const tui = { requestRender() {} } as unknown as TUI;
		const objArgs = { path: "old.txt", limit: 10 };
		const callRecord = { name: "read", args: objArgs, status: "running" };
		const comp = new ToolExecutionComponent("codemode", "call-1", {}, { outputPad: 1 }, def, tui, "/repo");
		comp.setExpanded(true);
		comp.updateResult({ content: [], details: { calls: [callRecord] }, isError: false }, true);
		const first = visible(comp.render(100)).join("\n");
		assert.match(first, /old\.txt/);

		objArgs.path = "new.txt";
		comp.updateResult({ content: [], details: { calls: [callRecord] }, isError: false }, true);
		const second = visible(comp.render(100)).join("\n");
		assert.match(second, /new\.txt/);
		assert.doesNotMatch(second, /old\.txt/);
	} finally {
		(globalThis as Record<symbol, unknown>)[themeKey] = prevTheme;
	}
});

test("ToolExecutionComponent folds settled tools to a single summary row and expands on demand", () => {
	const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const prevTheme = (globalThis as Record<symbol, unknown>)[themeKey];
	(globalThis as Record<symbol, unknown>)[themeKey] = testTheme;
	try {
		const tui = { requestRender() {} } as unknown as TUI;
		const makeDef = (name: string) => {
			const resolved = resolveToolRenderer(name, () => undefined, () => true);
			return {
				name,
				renderShell: resolved.renderShell,
				renderCall: resolved.renderCall,
				renderResult: resolved.renderResult,
			} as unknown as ToolDefinition;
		};

		// 1. Edit shows +N -M, +N only, -M only, or omits when 0/0 when folded; expands to orange path + diff
		for (const { diff, badge, colors } of [
			{ diff: "--- a\n+++ b\n 1 ctx\n-2 old\n+2 new1\n+3 new2", badge: "+2 -1", colors: [["+2", "toolDiffAdded"], ["-1", "toolDiffRemoved"]] },
			{ diff: "+1 added", badge: "+1", colors: [["+1", "toolDiffAdded"]] },
			{ diff: "-1 removed", badge: "-1", colors: [["-1", "toolDiffRemoved"]] },
			{ diff: " 1 unchanged", badge: "", colors: [] },
		] as const) {
			const edit = new ToolExecutionComponent("edit", "edit-1", { path: "src/app.ts" }, { outputPad: 2 }, makeDef("edit"), tui, "/workspace");
			edit.updateResult({ content: [text("Applied")], details: { diff }, isError: false }, false);
			const folded = edit.render(100);
			assert.equal(folded.length, 2); // leading Spacer(1) + header
			const header = folded[1];
			assert.equal(visible([header])[0], `${indent}✓ Edit src/app.ts${badge ? ` ${badge}` : ""}`);
			assertStyle(header, "Edit src/app.ts", { fg: testTheme.getFgAnsi("muted") });
			for (const [token, styleKey] of colors) {
				assertStyle(header, token, { fg: testTheme.getFgAnsi(styleKey) });
			}
			assertDefaultBackground([header]);

			edit.setExpanded(true);
			const expanded = edit.render(100);
			assert.ok(expanded.length > 2);
			assertStyle(expanded[1], "src/app.ts", { fg: testTheme.getFgAnsi("mdCode") });
			assert.match(plain(expanded), /Applied|added|removed|unchanged|new1|old/);

			edit.setExpanded(false);
			assert.deepEqual(edit.render(100), folded);
		}

		// 2. Codemode streams live calls, folds on completion with call count + failed count + duration, expands, and shows errors
		const code = new ToolExecutionComponent("codemode", "code-1", {
			code: "// Summary: 核对状态\nawait tools.read({ path: 'a.ts' })",
		}, { outputPad: 2 }, makeDef("codemode"), tui, "/workspace");
		code.markExecutionStarted();
		code.updateResult({
			content: [text("partial")],
			details: { calls: [{ name: "read", args: { path: "a.ts" }, status: "running" }] },
			isError: false,
		}, true);
		const liveRows = visible(code.render(100));
		assert.ok(liveRows.some(r => r.includes("▸ Code Mode · 核对状态")));
		assert.ok(liveRows.some(r => r.includes("… Read a.ts")));

		code.updateResult({
			content: [text("Script completed\nWall time 1.2 seconds\nOutput:\nfinal-output")],
			details: {
				calls: [
					{ name: "read", args: { path: "a.ts" }, status: "ok", durationMs: 3 },
					{ name: "bash", args: { command: "false" }, status: "error", error: "boom" },
				],
			},
			isError: false,
			durationMs: 1200,
		}, false);
		const foldedCode = code.render(100);
		assert.equal(foldedCode.length, 2);
		assert.equal(visible([foldedCode[1]])[0], `${indent}✓ Code Mode · 核对状态 · 2 calls · 1 failed · 1.2s`);
		assertStyle(foldedCode[1], "2 calls", { fg: testTheme.getFgAnsi("dim") });
		assertStyle(foldedCode[1], "1 failed", { fg: testTheme.getFgAnsi("warning") });
		assertDefaultBackground([foldedCode[1]]);

		code.setExpanded(true);
		const expandedCode = visible(code.render(100)).join("\n");
		assert.match(expandedCode, /│ ✓ Code Mode · 核对状态 · 2 calls · 1 failed · 1\.2s/);
		assert.match(expandedCode, /await tools\.read/);
		assert.match(expandedCode, /✓ Read a\.ts/);
		assert.match(expandedCode, /× Shell · false/);
		assert.match(expandedCode, /final-output/);

		// Singular call count and resumed settled-first rendering
		const singleCode = new ToolExecutionComponent("codemode", "code-2", { code: "// Summary: 单次\n1" }, { outputPad: 2 }, makeDef("codemode"), tui, "/workspace");
		singleCode.updateResult({
			content: [text("ok")],
			details: { calls: [{ name: "read", status: "ok" }] },
			isError: false,
			durationMs: 400,
		}, false);
		assert.deepEqual(visible(singleCode.render(100)), ["", `${indent}✓ Code Mode · 单次 · 1 call · 400ms`]);

		// Codemode error keeps rail, child calls, and error output visible while collapsed
		const errCode = new ToolExecutionComponent("codemode", "code-3", { code: "// Summary: 失败\n1" }, { outputPad: 2 }, makeDef("codemode"), tui, "/workspace");
		errCode.updateResult({
			content: [text("Script failed\nWall time 0.5 seconds\nOutput:\nthrew error")],
			details: { calls: [{ name: "read", status: "error", error: "missing" }] },
			isError: true,
			durationMs: 500,
		}, false);
		const errCodeText = visible(errCode.render(100)).join("\n");
		assert.match(errCodeText, /┃ ✗ Code Mode · 失败 · 1 call · 500ms/);
		assert.match(errCodeText, /× Read/);
		assert.match(errCodeText, /threw error/);

		// 3. Bash: live -> folded -> expanded, and error stays visible
		const bash = new ToolExecutionComponent("bash", "bash-1", { command: "# Summary: 检查\necho hi" }, { outputPad: 2 }, makeDef("bash"), tui, "/workspace");
		bash.markExecutionStarted();
		bash.updateResult({ content: [text("hi\nthere")], details: {}, isError: false }, true);
		assert.ok(visible(bash.render(100)).some(r => r.includes("$ echo hi")));
		assert.ok(visible(bash.render(100)).some(r => r.includes("hi")));
		bash.updateResult({ content: [text("hi\nthere")], details: {}, isError: false, durationMs: 1500 }, false);
		assert.deepEqual(visible(bash.render(100)), ["", `${indent}✓ Ran 检查 · 1.5s`]);
		bash.setExpanded(true);
		const expandedBash = visible(bash.render(100)).join("\n");
		assert.match(expandedBash, /│ ✓ Ran 检查 · 1\.5s/);
		assert.match(expandedBash, /\$ # Summary: 检查/);
		assert.match(expandedBash, /hi\n.*there/);

		// 4. bg_run & Agent badges when folded, and Agent status: "error" stays expanded
		const bg = new ToolExecutionComponent("bg_run", "bg-1", { command: "npm test" }, { outputPad: 2 }, makeDef("bg_run"), tui, "/workspace");
		bg.updateResult({ content: [text("Started bg9")], details: { id: "bg9" }, isError: false }, false);
		assert.deepEqual(visible(bg.render(100)), ["", `${indent}✓ Start in background · npm test · bg9`]);

		const agentOk = new ToolExecutionComponent("Agent", "ag-1", { subagent_type: "research", description: "Survey" }, { outputPad: 2 }, makeDef("Agent"), tui, "/workspace");
		agentOk.updateResult({ content: [text("Done")], details: { status: "completed" }, isError: false }, false);
		assert.deepEqual(visible(agentOk.render(100)), ["", `${indent}✓ Agent · research · Survey`]);

		const agentBg = new ToolExecutionComponent("Agent", "ag-2", { subagent_type: "research", description: "Survey" }, { outputPad: 2 }, makeDef("Agent"), tui, "/workspace");
		agentBg.updateResult({ content: [text("log")], details: { status: "background", agentId: "a2", modelName: "sonnet" }, isError: false }, false);
		assert.deepEqual(visible(agentBg.render(100)), ["", `${indent}✓ Agent · research · Survey · Background agent · a2 · sonnet`]);

		const agentWarn = new ToolExecutionComponent("Agent", "ag-3", { subagent_type: "research", description: "Survey" }, { outputPad: 2 }, makeDef("Agent"), tui, "/workspace");
		agentWarn.updateResult({ content: [text("partial")], details: { status: "aborted", agentId: "a3" }, isError: false }, false);
		const warnRow = agentWarn.render(100)[1];
		assert.equal(visible([warnRow])[0], `${indent}✓ Agent · research · Survey · Aborted at turn limit · a3`);
		assertStyle(warnRow, "Aborted at turn limit · a3", { fg: testTheme.getFgAnsi("warning") });

		const agentErr = new ToolExecutionComponent("Agent", "ag-4", { subagent_type: "research", description: "Survey" }, { outputPad: 2 }, makeDef("Agent"), tui, "/workspace");
		agentErr.updateResult({ content: [text("partial")], details: { status: "error", error: "Boom" }, isError: false }, false);
		const errAgentLines = agentErr.render(100);
		assert.match(visible(errAgentLines).join("\n"), /  ┃ ✗ Agent · research · Survey\n  ┃\n  ┃ Failed · Boom\n  ┃ partial/);
		assertStyle(errAgentLines[1], "✗", { fg: testTheme.getFgAnsi("error") });

		// 5. Custom plugin native components stay visible when collapsed
		const pluginDef = resolveToolRenderer("custom_widget", () => ({
			renderCall: () => ({ render: () => ["widget call"], invalidate() {} }),
			renderResult: () => ({ render: () => ["widget result"], invalidate() {} }),
		}), () => true);
		const plugin = new ToolExecutionComponent("custom_widget", "p-1", {}, { outputPad: 2 }, {
			name: "custom_widget",
			renderShell: pluginDef.renderShell,
			renderCall: pluginDef.renderCall,
			renderResult: pluginDef.renderResult,
		} as unknown as ToolDefinition, tui, "/workspace");
		plugin.updateResult({ content: [text("raw")], details: {}, isError: false }, false);
		assert.deepEqual(visible(plugin.render(100)), ["", `${indent}✓ Call custom_widget`, `${indent}widget call`, gap, `${indent}widget result`]);
	} finally {
		(globalThis as Record<symbol, unknown>)[themeKey] = prevTheme;
	}
});

test("isFastWidth1Symbol matches pi-tui visibleWidth === 1 for every fast-path glyph", () => {
	const glyphs = ["·", "×", "–", "—", "•", "…", "−", "⊘", "─", "│", "┃", "▎", "▸", "◆", "◇", "✓", "✗"];
	for (const glyph of glyphs) {
		const code = glyph.codePointAt(0)!;
		assert.equal(isFastWidth1Symbol(code), true, `expected fast-width-1 for ${glyph}`);
		assert.equal(visibleWidth(glyph), 1, `visibleWidth(${glyph}) must equal 1`);
	}
	assert.equal(isFastWidth1Symbol("中".codePointAt(0)!), false);
	assert.equal(isFastWidth1Symbol(0x0301), false);
});
