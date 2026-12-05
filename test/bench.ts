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
