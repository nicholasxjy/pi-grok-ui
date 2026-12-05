import assert from "node:assert/strict";
import { test } from "node:test";
import { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { grokTheme } from "../src/appearance.ts";
import { resolveToolRenderer, terminalText } from "../src/tools.ts";
import night from "../themes/grok-ui-night.json" with { type: "json" };
import { context, testTheme } from "./fixtures.ts";

const toolBackgroundTheme = new Theme(night.colors, {
	...night.colors,
	toolErrorBg: "#331122",
	toolSuccessBg: "#112233",
	toolPendingBg: "#221133",
}, "truecolor");

const text = (value: string) => ({ type: "text" as const, text: value });
// Right padding follows the foreground reset. Keep whitespace from the original output.
const plain = (lines: readonly string[]) => lines.map((line) =>
	stripTerminalSequences(line.replace(/ +(?=\x1b\[49m$)/, ""))).join("\n");

function assertPanel(lines: readonly string[], width: number, background: string, label = "tool panel") {
	assert.ok(lines.length > 0, label);
	const gutter = " ".repeat(Math.min(2, Math.max(0, width - 4)));
	for (const line of lines) {
		assert.equal(visibleWidth(line), width, label);
		assert.ok(line.startsWith(gutter + background) && line.endsWith("\x1b[49m"), label);
		assert.deepEqual(line.match(/\x1b\[(?:48;[\d;]+|49|0)m/g), [background, "\x1b[49m"], label);
	}
}

function renderer(tool: string) {
	const found = resolveToolRenderer(tool, () => undefined);
	assert.ok(found?.renderCall && found.renderResult);
	return { call: found.renderCall, result: found.renderResult };
}

test("Grok call rows use the transcript background and results fill the output panel", () => {
	const cases = [
		{ name: "read", args: { path: "sample.txt" } },
		{ name: "grep", args: { pattern: "needle" } },
		{ name: "search", args: { query: "needle" } },
		{ name: "find", args: { pattern: "*.ts" } },
		{ name: "ls", args: { path: "." } },
		{ name: "write", args: { path: "sample.txt", content: "file contents" } },
		{ name: "bash", args: { command: "printf output" } },
		{ name: "powershell", args: { command: "Write-Output output" } },
		{ name: "codemode", args: { code: 'await tools.read({ path: "sample.txt" })' } },
		{ name: "web_search", args: { queries: ["needle"] } },
		{ name: "mcp__demo__lookup", args: { query: "needle" } },
	];
	const width = 64;
	for (const [appearance, background] of [["dark", "\x1b[48;2;28;28;28m"], ["light", "\x1b[48;2;228;228;228m"]] as const) {
		const theme = grokTheme({ appearance, getColorMode: () => "truecolor" });
		assert.equal(theme.getBgAnsi("toolPendingBg"), background);
		for (const { name, args } of cases) {
			const view = renderer(name);
			const ctx = context({ args, expanded: true });
			const call = view.call(args, theme, ctx).render(width);
			const result = view.result({ content: [text("output\n\nsecond line")], details: {} },
				{ expanded: true, isPartial: false }, theme, ctx).render(width);
			assertPanel(call, width, theme.getBgAnsi("customMessageBg"), `${appearance} ${name} call`);
			assertPanel(result, width, background, `${appearance} ${name} result`);
		}
	}
});

test("empty and folded results retain their call surface without adding a row", () => {
	for (const [name, content] of [["read", [text("folded file")]], ["bash", []], ["codemode", []],
		["mcp__demo__lookup", [text(" \n")]]] as const) {
		const view = renderer(name);
		const call = view.call({}, toolBackgroundTheme, context()).render(48);
		const result = view.result({ content: [...content], details: {} }, { expanded: false, isPartial: false },
			toolBackgroundTheme, context()).render(48);
		assert.equal(call.length, 1, name);
		assert.deepEqual(result, [], name);
		assertPanel(call, 48, toolBackgroundTheme.getBgAnsi("customMessageBg"), name);
	}
});

test("cached frames reuse the returned array and resize by visible cells", () => {
	const render = renderer("bash").result;
	const value = { content: [text("中文👩‍💻é".repeat(1500))], details: {} };
	const first = render(value, { expanded: false, isPartial: false }, testTheme, context());
	for (const width of [1, 2, 4, 12, 38, 100, 204]) {
		const lines = first.render(width);
		assertPanel(lines, width, testTheme.getBgAnsi("toolPendingBg"));
		assert.ok(lines.length <= 6);
		assert.strictEqual(first.render(width), lines);
	}
	const frame = first.render(204);
	const same = render(value, { expanded: false, isPartial: false }, testTheme, context({ lastComponent: first }));
	assert.strictEqual(same, first);
	assert.strictEqual(same.render(204), frame);
});

test("read is compact, retains out-of-workspace paths and expands the captured content", () => {
	const read = renderer("read");
	const inside = read.call({ path: "/workspace/src/main.ts", offset: 2, limit: 3 }, testTheme, context());
	assert.equal(plain(inside.render(100)).trim(), "◆ Read src/main.ts · lines 2–4");
	const outside = read.call({ path: "/workspace-other/src/main.ts" }, testTheme, context());
	assert.equal(plain(outside.render(100)).trim(), "◆ Read /workspace-other/src/main.ts");
	const value = { content: [text("file contents")], details: { truncation: { truncated: true } } };
	const collapsed = read.result(value, { expanded: false, isPartial: false }, testTheme, context());
	assert.equal(plain(collapsed.render(80)).trim(), "│ Output truncated by tool");
	const expanded = read.result(value, { expanded: true, isPartial: false }, testTheme, context({ expanded: true }));
	assert.match(plain(expanded.render(80)), /file contents/);
});

test("expanded reads number file lines from the Pi offset", () => {
	const read = renderer("read").result;
	const value = { content: [text("first\nsecond")], details: {} };
	const expanded = read(value, { expanded: true, isPartial: false }, testTheme,
		context({ args: { path: "sample.txt", offset: 9 }, expanded: true }));
	assert.equal(plain(expanded.render(80)), "  │  9  first\n  │ 10  second");
	const fromStart = read(value, { expanded: true, isPartial: false }, testTheme,
		context({ args: { path: "sample.txt" }, expanded: true }));
	assert.equal(plain(fromStart.render(80)), "  │ 1  first\n  │ 2  second");
});

test("expanded reads preserve file whitespace at EOF without a phantom final row", () => {
	const read = renderer("read").result;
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
		const lines = ["  │  9  first", "  │ 10  second", "  │ ", `  │ ${notice}`];
		if (truncation) lines.push("  │ Output truncated by tool");
		assert.equal(plain(expanded.render(100)), lines.join("\n"));
	}
	const zero = read({ content: [text("\n\n[9 more lines in file. Use offset=9 to continue.]")], details: {} },
		{ expanded: true, isPartial: false }, testTheme, context({ args: { offset: 9, limit: 0 }, expanded: true }));
	assert.equal(plain(zero.render(100)), "  │ [9 more lines in file. Use offset=9 to continue.]");
	const carriageReturn = read({ content: [text(`first\rreturned\r\nsecond\n\n${pageNotice}`)], details: {} },
		{ expanded: true, isPartial: false }, testTheme, context({ args: { offset: 9, limit: 2 }, expanded: true }));
	assert.equal(plain(carriageReturn.render(100)), `  │  9  first\n  │ returned\n  │ 10  second\n  │ \n  │ ${pageNotice}`);
	const file = { content: [text(`first\nsecond\n\n${pageNotice}`)], details: {} };
	const expanded = read(file, { expanded: true, isPartial: false }, testTheme,
		context({ args: { path: "sample.txt", offset: 9 }, expanded: true }));
	assert.match(plain(expanded.render(100)), /│ 12  \[7 more lines in file/);
});

test("local search quotes patterns and shows the glob and directory", () => {
	for (const name of ["grep", "search"]) {
		const search = renderer(name).call;
		const args = { pattern: 'one "two"', glob: "*.ts" };
		const scoped = search({ ...args, path: "/workspace/src" }, testTheme, context());
		assert.equal(plain(scoped.render(100)).trim(), '◆ Search "one \\"two\\"" in src (*.ts)');
		const workspace = search({ ...args, path: "." }, testTheme, context());
		assert.equal(plain(workspace.render(100)).trim(), '◆ Search "one \\"two\\"" in *.ts');
		const unfiltered = search({ pattern: "one", path: "." }, testTheme, context());
		assert.equal(plain(unfiltered.render(100)).trim(), '◆ Search "one" in .');
	}
});

test("diff additions and removals use distinct theme tokens", () => {
	const diff = " 1 before\n-2 removed\n+2 added";
	const [before, removed, added] = renderer("edit").result({ content: [text("Applied")], details: { diff } },
		{ expanded: false, isPartial: false }, toolBackgroundTheme, context()).render(70);
	const successBg = toolBackgroundTheme.getBgAnsi("toolSuccessBg");
	const errorBg = toolBackgroundTheme.getBgAnsi("toolErrorBg");
	assert.ok(removed.includes(toolBackgroundTheme.getFgAnsi("toolDiffRemoved")));
	assertPanel([removed], 70, errorBg);
	assert.ok(added.includes(toolBackgroundTheme.getFgAnsi("toolDiffAdded")));
	assertPanel([added], 70, successBg);
	assert.ok(before.includes(toolBackgroundTheme.fg("toolDiffContext", " 1 before")));
	assertPanel([before], 70, toolBackgroundTheme.getBgAnsi("toolPendingBg"));
	assert.deepEqual([stripTerminalSequences(removed).trim(), stripTerminalSequences(added).trim()], ["│ -2 removed", "│ +2 added"]);
});

test("diff additions and removals retain signs and foreground with empty background tokens", () => {
	const theme = new Theme(night.colors, { ...night.colors, toolErrorBg: "", toolSuccessBg: "" }, "truecolor");
	const diff = "-2 removed\n+2 added";
	const rendered = renderer("edit").result({ content: [text("Applied")], details: { diff } },
		{ expanded: false, isPartial: false }, theme, context()).render(70);
	assert.ok(rendered[0].includes(theme.getFgAnsi("toolDiffRemoved")));
	assert.ok(rendered[1].includes(theme.getFgAnsi("toolDiffAdded")));
	assert.doesNotMatch(rendered.join("\n"), /\x1b\[48;/);
	assert.deepEqual(rendered.map((line) => stripTerminalSequences(line).trim()), ["│ -2 removed", "│ +2 added"]);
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
	};
	const value = { content: [text("Script failed\nWall time 1.3 seconds\nOutput:\n"), text("script output")], details };
	const partial = code.result(value, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true }));
	assert.match(plain(partial.render(80)), /✓ Read ok\.txt.*4ms/);
	assert.match(plain(partial.render(80)), /… Search/);
	assert.match(plain(partial.render(80)), /⊘ Shell/);
	assert.match(plain(partial.render(80)), /× Write/);
	assert.doesNotMatch(plain(partial.render(80)), /\{"path"/);
	assert.doesNotMatch(plain(partial.render(80)), /child failed|script output/);
	assertPanel(partial.render(80), 80, testTheme.getBgAnsi("toolPendingBg"));
	const final = code.result(value, { expanded: true, isPartial: false }, testTheme, context({ expanded: true, isError: true, lastComponent: partial }));
	assertPanel(final.render(80), 80, testTheme.getBgAnsi("toolPendingBg"));
	assert.match(plain(final.render(80)), /child failed/);
	assert.match(plain(final.render(80)), /script output/);
	assert.ok(plain(final.render(80)).includes("Full output · /tmp/codemode.log"));
	assert.doesNotMatch(plain(final.render(80)), /Wall time/);
});

test("tool errors remain visible and terminal controls do not enter the transcript", () => {
	const read = renderer("read");
	const result = read.result({ content: [text("failed\r\n\u001b]52;c;example\u0007\t\u001b[31m中文\u001b[0m")], details: {} },
		{ expanded: false, isPartial: false }, testTheme, context({ isError: true }));
	const shown = plain(result.render(50));
	assertPanel(result.render(50), 50, testTheme.getBgAnsi("toolPendingBg"));
	assert.ok(result.render(50)[0].includes(testTheme.getFgAnsi("error")));
	assert.ok(shown.includes("failed") && shown.includes("中文"));
	assert.doesNotMatch(shown, /52;c|example/);
	assert.equal(terminalText("a\u009bb\u0000c"), "abc");
	const expanded = read.result({ content: [text("failed\npermission denied")], details: {} },
		{ expanded: true, isPartial: false }, testTheme, context({ expanded: true, isError: true }));
	assert.equal(plain(expanded.render(50)), "  │ failed\n  │ permission denied");
});

test("custom interactive renderers are retained and unregistered MCP calls still have UI", () => {
	const tools = renderer("read");
	const original = { renderCall: tools.call };
	assert.strictEqual(resolveToolRenderer("interactive", () => original), original);
	assert.strictEqual(resolveToolRenderer("fetch_content", () => original), original);
	assert.strictEqual(resolveToolRenderer("web_search", () => original), original);
	const mcp = renderer("mcp__demo__lookup");
	assert.equal(plain(mcp.call({ query: "example" }, testTheme, context()).render(60)).trim(), "◆ MCP · demo / lookup · example");
});

test("shell summaries keep word boundaries and previews keep the latest progress and failures", () => {
	const bash = renderer("bash");
	const call = bash.call({ command: "ls -la" }, testTheme, context());
	assert.match(plain(call.render(80)), /◆ Ran ls -la\n/);
	const command = call.render(80)[1];
	assert.ok(command.includes(testTheme.fg("success", "│")));
	assert.ok(command.includes(testTheme.fg("mdCode", "$ ls -la")));
	const failedCall = bash.call({ command: "ls -la" }, testTheme, context({ isError: true }));
	assert.equal(plain(failedCall.render(80)).split("\n")[0].trim(), "× Ran ls -la");
	const pendingCall = bash.call({ command: "ls -la" }, testTheme, context({ isPartial: true }));
	assert.equal(plain(pendingCall.render(80)).split("\n")[0].trim(), "◇ Run ls -la");
	for (const step of [call, failedCall, pendingCall]) {
		assertPanel(step.render(80), 80, testTheme.getBgAnsi("customMessageBg"));
	}
	const value = { content: [text("setup\n".repeat(1500)), text("FAILED: deadline exceeded\nCommand exited with code 1\n")], details: {} };
	const shown = bash.result(value, { expanded: false, isPartial: false }, toolBackgroundTheme, context({ isError: true }));
	assert.match(plain(shown.render(70)), /FAILED: deadline exceeded/);
	const neutral = toolBackgroundTheme.getBgAnsi("toolPendingBg");
	assert.ok(shown.render(70).every((line) => visibleWidth(line) === 70 && line.includes(neutral)
		&& line.includes(toolBackgroundTheme.fg("error", "│")) && !line.includes(toolBackgroundTheme.getBgAnsi("toolErrorBg"))));
	assert.match(plain(shown.render(70)), /Command exited with code 1/);
	const success = bash.result({ content: [text("completed")], details: {} }, { expanded: false, isPartial: false },
		toolBackgroundTheme, context()).render(70)[0];
	assert.ok(success.includes(neutral) && success.includes(toolBackgroundTheme.fg("success", "│"))
		&& !success.includes(toolBackgroundTheme.getBgAnsi("toolSuccessBg")));
	const progress = bash.result({ content: [text(`${"setup\n".repeat(1500)}Progress at 98%`)], details: {} },
		{ expanded: false, isPartial: true }, toolBackgroundTheme, context({ isPartial: true }));
	assert.match(plain(progress.render(70)), /Progress at 98%/);
	assertPanel(progress.render(70), 70, neutral);
	assert.ok(progress.render(70).some((line) => plain([line]).includes("… more · ctrl+o")));
});

test("step titles prefer an explicit intent and retain the exact command on expansion", () => {
	const cmd = "# Summary: 检查工作区状态\ngit status --short";
	for (const name of ["bash", "powershell"]) {
		const shell = renderer(name).call;
		const view = (args: object, expanded = false) => plain(shell(args, testTheme, context({ expanded })).render(80));
		assert.equal(view({ command: cmd }), "  ◆ Ran 检查工作区状态\n  │ $ git status --short");
		assert.match(view({ command: cmd, description: "Inspect local changes" }, true), /Ran Inspect local changes\n  │ \$ # Summary: 检查工作区状态\n  │ git status/);
	}
	const custom = renderer("mcp__demo__lookup").call;
	assert.match(plain(custom({ description: "检查\n配置" }, testTheme, context()).render(80)), /MCP · demo \/ lookup · 检查 配置/);
});

test("Codemode summarizes annotated scripts and nested tool arguments from saved previews", () => {
	const code = renderer("codemode");
	const script = '// @options: {"timeout_ms": 30000}\n// Summary: 核对发布文件\nawait tools.read({path: "notes.md"})';
	assert.equal(plain(code.call({ code: script }, testTheme, context()).render(80)).trim(), "◆ Code Mode · 核对发布文件");
	const args = '{"path":"notes.md","content":"truncated...';
	const details = { calls: [
		{ name: "write", args, status: "ok" },
		{ name: "grep", args: { path: "/workspace/src", pattern: "release" }, status: "running" },
		{ name: "models.classify", args: "local/demo", status: "ok" },
	] };
	const view = (expanded: boolean) => plain(code.result({ content: [], details }, { expanded, isPartial: false }, testTheme, context({ expanded })).render(80));
	assert.match(view(false), /✓ Write notes\.md\n.*… Search "release" in src\n.*✓ models\.classify · local\/demo/);
	assert.doesNotMatch(view(false), /truncated/);
	assert.match(view(true), /\{"path":"notes.md","content":"truncated\.\.\./);
});

test("image placeholder warnings survive the collapsed read view", () => {
	const read = renderer("read");
	const content = [text("[image placeholder]")];
	const result = read.result({ content, details: { imageUnsupportedByModel: "Text-only model" } },
		{ expanded: false, isPartial: false }, testTheme, context());
	assert.match(plain(result.render(70)), /Text-only model received an image placeholder/);
	assertPanel(result.render(70), 70, testTheme.getBgAnsi("toolPendingBg"));
	const expanded = read.result({ content, details: { imageUnsupportedByModel: "Text-only model" } },
		{ expanded: true, isPartial: false }, testTheme, context({ expanded: true }));
	assert.equal(plain(expanded.render(70)), "  │ [image placeholder]\n  │ Text-only model received an image placeholder");
});

test("an expanded live Codemode call is bounded and reveals earlier calls upon completion", () => {
	const code = renderer("codemode");
	const details = { calls: Array.from({ length: 300 }, (_value, index) => ({ name: `child-${index}`, status: "ok" })) };
	const result = { content: [], details };
	const live = code.result(result, { expanded: true, isPartial: true }, testTheme, context({ expanded: true, isPartial: true }));
	assert.equal(live.render(80).length, 21);
	assert.match(plain(live.render(80)), /280 earlier calls · shown on completion/);
	assert.match(plain(live.render(80)), /child-299/);
	const final = code.result(result, { expanded: true, isPartial: false }, testTheme, context({ expanded: true, lastComponent: live }));
	assert.equal(final.render(80).length, 300);
	assert.match(plain(final.render(80)), /child-0\b/);
});
