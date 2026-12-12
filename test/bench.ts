import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, type MarkdownTheme, type TUI } from "@earendil-works/pi-tui";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { formatStatuslineTelemetry, slateTheme } from "../src/appearance.ts";
import { ThinkingTranscript } from "../src/thinking.ts";
import { resolveToolRenderer } from "../src/tools.ts";
import { context, testTheme } from "./fixtures.ts";

const result = resolveToolRenderer("bash", () => undefined)?.renderResult;
if (!result) throw new Error("Missing bash renderer");
const chunk = "Streaming output with 中文 and 👩‍💻 ".repeat(8192);
const preview = { expanded: false, isPartial: true };
const renderContext = context({ isPartial: true });
const component = result({ content: [{ type: "text", text: chunk }], details: {} }, preview, testTheme, renderContext);
renderContext.lastComponent = component;

function measure(label: string, samples: number, run: (index: number) => unknown): void {
	for (let index = 0; index < Math.min(samples, 2000); index++) run(index);
	const start = performance.now();
	for (let index = 0; index < samples; index++) run(index);
	const elapsed = performance.now() - start;
	console.log(`${label}: ${(elapsed * 1000 / samples).toFixed(2)} µs/op over ${samples.toLocaleString("en-US")} samples`);
}

measure("Cached preview (100 cols)", 100_000, () => component.render(100));
measure("Streaming preview update (38 cols)", 2000, (index) => {
	const text = `${chunk}progress ${index}`;
	return result({ content: [{ type: "text", text }], details: {} }, preview, testTheme, renderContext).render(38);
});

const codemode = resolveToolRenderer("codemode", () => undefined)?.renderResult;
if (!codemode) throw new Error("Missing Codemode renderer");
const liveOptions = { expanded: true, isPartial: true };
const liveContext = context(liveOptions);
const calls = Array.from({ length: 2000 }, (_value, index) => ({ name: "read", args: `{"path":"file-${index}.ts"}`, status: "ok", durationMs: 2 }));
measure("Expanded live Codemode update (100 cols)", 1200, (index) => {
	const value = { content: [], details: { calls: calls.slice(0, 800 + index) } };
	const component = codemode(value, liveOptions, testTheme, liveContext);
	liveContext.lastComponent = component;
	return component.render(100);
});

const flatTexts = Array.from({ length: 2000 }, (_v, index) => {
	const s = `${chunk}progress ${index}`;
	s.charCodeAt(0);
	return s;
});
measure("Streaming preview update - flat string (38 cols)", 2000, (index) => {
	return result({ content: [{ type: "text", text: flatTexts[index] }], details: {} }, preview, testTheme, renderContext).render(38);
});

const darkTheme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
measure("Statusline telemetry shrink (60 cols)", 20_000, (index) =>
	formatStatuslineTelemetry({
		location: { directory: "~/Projects/pi-slate-ui", branch: "main", diff: `+${index % 9} −1` },
		model: "Claude Opus · anthropic (high)",
		usage: { tokens: 8000 + (index % 500), contextWindow: 16400, percent: 50 },
	}, 60, darkTheme),
);

const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");
const prevTheme = (globalThis as Record<symbol, unknown>)[THEME_KEY];
(globalThis as Record<symbol, unknown>)[THEME_KEY] = darkTheme;
try {
	const chat = new Container();
	const tui = {
		mode: "fullscreen",
		terminal: { rows: 40, columns: 100, write() {} },
		children: [chat],
		requestRender() {},
		getScreenLines: () => [],
	} as unknown as TUI;
	const transcript = new ThinkingTranscript({
		getCommands: () => [],
		getSettings: () => ({ hideThinkingBlock: false, outputPad: 1 }),
		appendEntry() {},
	} as never, tui, darkTheme);
	const mdTheme = {
		heading: (s: string) => s, link: (s: string) => s, linkUrl: (s: string) => s,
		code: (s: string) => s, codeBlock: (s: string) => s, codeBlockBorder: (s: string) => s,
		quote: (s: string) => s, quoteBorder: (s: string) => s, hr: () => "---", listBullet: (s: string) => s,
		bold: (s: string) => s, italic: (s: string) => s, strikethrough: (s: string) => s, underline: (s: string) => s,
	} as MarkdownTheme;
	const msgComp = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
	chat.addChild(msgComp);
	transcript.prepare(undefined);
	const thinkingMsg: AssistantMessage = {
		role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "stop", timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "thinking", thinking: "Line 1 reasoning\n\nLine 2 reasoning\n\nLine 3 reasoning" }],
	};
	transcript.updateMessage(thinkingMsg, { type: "thinking_start", contentIndex: 0, partial: thinkingMsg });
	msgComp.updateContent(thinkingMsg, true);
	measure("Live Thinking render (100 cols)", 20_000, () => msgComp.render(100));
	transcript.dispose();
} finally {
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = prevTheme;
}
