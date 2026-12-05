import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { resolveToolRenderer, terminalText } from "../src/tools.ts";
import { context, testTheme } from "./fixtures.ts";

const text = (value: string) => ({ type: "text" as const, text: value });
const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");

function renderer(tool: string) {
	const found = resolveToolRenderer(tool, () => undefined);
	assert.ok(found?.renderCall && found.renderResult);
	return { call: found.renderCall, result: found.renderResult };
}

test("cached frames reuse the returned array and resize by visible cells", () => {
	const render = renderer("bash").result;
	const value = { content: [text("中文👩‍💻é".repeat(1500))], details: {} };
	const first = render(value, { expanded: false, isPartial: false }, testTheme, context());
	for (const width of [1, 2, 4, 12, 38, 100, 204]) {
		const lines = first.render(width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width), `width ${width}`);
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

test("diff additions and removals use distinct theme tokens", () => {
	const diff = " 1 before\n-2 removed\n+2 added";
	const changed = renderer("edit").result({ content: [text("Applied")], details: { diff } },
		{ expanded: false, isPartial: false }, testTheme, context()).render(70);
	assert.ok(changed.some((line) => line.includes(testTheme.fg("toolDiffRemoved", "-2 removed"))));
	assert.ok(changed.some((line) => line.includes(testTheme.fg("toolDiffAdded", "+2 added"))));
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
	assert.match(plain(partial.render(80)), /✓ read.*4ms/);
	assert.match(plain(partial.render(80)), /… grep/);
	assert.match(plain(partial.render(80)), /⊘ bash/);
	assert.match(plain(partial.render(80)), /× write/);
	assert.doesNotMatch(plain(partial.render(80)), /child failed|script output/);
	const final = code.result(value, { expanded: true, isPartial: false }, testTheme, context({ expanded: true, isError: true }));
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
	assert.ok(shown.includes("failed") && shown.includes("中文"));
	assert.doesNotMatch(shown, /52;c|example/);
	assert.equal(terminalText("a\u009bb\u0000c"), "abc");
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
	assert.match(plain(call.render(80)), /◆ Ran ls\n/);
	const command = call.render(80)[1];
	assert.ok(command.includes(testTheme.fg("success", "│")));
	assert.ok(command.includes(testTheme.fg("mdCode", "$ ls -la")));
	const value = { content: [text("setup\n".repeat(1500)), text("FAILED: deadline exceeded\nCommand exited with code 1\n")], details: {} };
	const shown = bash.result(value, { expanded: false, isPartial: false }, testTheme, context({ isError: true }));
	assert.match(plain(shown.render(70)), /FAILED: deadline exceeded/);
	assert.ok(shown.render(70).every((line) => visibleWidth(line) === 70
		&& line.includes(testTheme.getBgAnsi("toolErrorBg"))));
	assert.match(plain(shown.render(70)), /Command exited with code 1/);
	const progress = bash.result({ content: [text(`${"setup\n".repeat(1500)}Progress at 98%`)], details: {} },
		{ expanded: false, isPartial: true }, testTheme, context({ isPartial: true }));
	assert.match(plain(progress.render(70)), /Progress at 98%/);
	assert.ok(progress.render(70).every((line) => line.includes(testTheme.getBgAnsi("toolPendingBg"))));
});

test("image placeholder warnings survive the collapsed read view", () => {
	const read = renderer("read");
	const content = [text("[image placeholder]")];
	const result = read.result({ content, details: { imageUnsupportedByModel: "Text-only model" } },
		{ expanded: false, isPartial: false }, testTheme, context());
	assert.match(plain(result.render(70)), /Text-only model received an image placeholder/);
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
