import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import { slateTheme } from "../src/appearance.ts";

export type RenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

export const testTheme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });

export function context(overrides: Partial<RenderContext> = {}): RenderContext {
	return {
		args: {}, toolCallId: "fixture", invalidate() {}, lastComponent: undefined, state: {},
		cwd: "/workspace", executionStarted: true, argsComplete: true, isPartial: false, expanded: false,
		showImages: false, isError: false, durationMs: undefined, outputPad: 2,
		keyText: () => "ctrl+o", keyHint: (_key, text) => `ctrl+o ${text}`,
		...overrides,
	};
}
