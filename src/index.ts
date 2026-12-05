import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { TUI } from "@earendil-works/pi-tui";
import { footer, formatUsage, grokTheme, GrokEditor, sessionHeader, themeNames } from "./appearance.ts";
import { duration, resolveToolRenderer, singleLine } from "./tools.ts";

const WORK_ENTRY = "pi-grok-ui:work-duration";
const DEFAULT_THEMES = new Set([undefined, "system", "dark", "light"]);
const THEME_PATHS = themeNames.map((name) => fileURLToPath(new URL(`../themes/${name}.json`, import.meta.url)));

function syncDefaultPalette(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const host = ctx.ui.theme;
	if (!DEFAULT_THEMES.has(host.name) || pi.getSettings().theme) return;
	const preferred = host.appearance === "light" ? themeNames[1] : themeNames[0];
	ctx.ui.setTheme(ctx.ui.getTheme(preferred) ?? grokTheme(host));
}

function hasTranscript(ctx: ExtensionContext): boolean {
	return ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "user");
}

export default function grokUI(pi: ExtensionAPI): void {
	let tui: TUI | undefined;
	let hasPrompt = false;
	let contextUsage = "";
	let editorKeys: KeybindingsManager | undefined;
	let started: number | undefined;

	function shortcutHints(): string {
		const expand = editorKeys?.getKeys("app.tools.expand")[0];
		return expand ? `${expand} tools  │  /hotkeys  │  /settings` : "/hotkeys  │  /settings";
	}

	function refreshContext(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		contextUsage = formatUsage(ctx.getContextUsage());
		tui?.requestRender();
	}

	pi.registerToolRenderer(resolveToolRenderer);
	pi.on("resources_discover", (_event, ctx) => ctx.mode === "tui" ? { themePaths: THEME_PATHS } : undefined);
	pi.registerMarkdownTransformer((markdown) => {
		if (!markdown.trim()) return markdown;
		// Keep the first line at column zero when its position can affect Markdown syntax.
		return !markdown.includes("\n") && /^[\p{L}\p{N}]/u.test(markdown) ? `❯ ${markdown}` : `❯\n\n${markdown}`;
	}, { messageTypes: ["user"] });

	pi.registerEntryRenderer<{ ms: number; aborted: boolean }>(WORK_ENTRY, (entry, _options, theme) => {
		const data = entry.data;
		if (!data || !Number.isFinite(data.ms) || data.ms < 0) return new Text("", 0, 0);
		const text = `${data.aborted ? "Interrupted after" : "Worked for"} ${duration(data.ms)}`;
		return new Text(theme.fg("dim", text), 1, 0);
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		hasPrompt = hasTranscript(ctx);
		started = undefined;
		syncDefaultPalette(pi, ctx);
		ctx.ui.setWorkingIndicator({ frames: ["◐", "◓", "◑", "◒"], intervalMs: 100 });
		ctx.ui.setWorkingMessage("Working");
		ctx.ui.setHiddenThinkingLabel("Thought");
		let footerData: ReadonlyFooterDataProvider | undefined;
		ctx.ui.setHeader((instance, theme) => sessionHeader(
			instance, theme, ctx.cwd, () => footerData?.getGitBranch(), () => !hasPrompt,
		));
		ctx.ui.setEditorComponent((instance, editorTheme, keybindings) => {
			tui = instance;
			editorKeys = keybindings;
			return new GrokEditor(instance, editorTheme, keybindings, () => ctx.ui.theme, () => {
				const model = ctx.model;
				if (!model) return "No model";
				const thinking = pi.getThinkingLevel();
				const label = singleLine(`${model.provider}/${model.name || model.id}`);
				return thinking === "off" ? label : `${label} (${thinking})`;
			});
		});
		ctx.ui.setFooter((instance, theme, data) => {
			footerData = data;
			let lastName: string | undefined;
			let queued = false;
			function restorePaletteAfterHostReload() {
				if (theme.name === lastName || queued) return;
				lastName = theme.name;
				if (!DEFAULT_THEMES.has(lastName)) return;
				// /reload reapplies Pi's settings after session_start. Wait until the
				// next frame observes that application before restoring our default.
				queued = true;
				queueMicrotask(() => {
					queued = false;
					if (tui === instance) syncDefaultPalette(pi, ctx);
				});
			}
			return footer(instance, theme, data, ctx.cwd, () => contextUsage, shortcutHints, restorePaletteAfterHostReload);
		});
		refreshContext(ctx);
	});

	pi.on("agent_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		hasPrompt = true;
		started ??= performance.now();
		tui?.requestRender();
	});
	pi.on("agent_settled", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		const start = started;
		started = undefined;
		if (start !== undefined) {
			pi.appendEntry(WORK_ENTRY, { ms: Math.round(performance.now() - start), aborted: event.aborted });
		}
		refreshContext(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		hasPrompt = hasTranscript(ctx);
		refreshContext(ctx);
	});
	pi.on("session_compact", (_event, ctx) => refreshContext(ctx));
	pi.on("model_select", (_event, ctx) => refreshContext(ctx));
	pi.on("thinking_level_select", (_event, ctx) => {
		if (ctx.mode === "tui") tui?.requestRender();
	});
	pi.on("session_shutdown", () => {
		tui = undefined;
		editorKeys = undefined;
		started = undefined;
	});

	pi.registerCommand("grok-theme", {
		description: "Switch the Grok UI palette",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") return;
			const requested = args.trim() || await ctx.ui.select("Grok UI palette", ["night", "day"]);
			if (!requested) return;
			if (requested !== "day" && requested !== "night") {
				ctx.ui.notify("Choose /grok-theme night or /grok-theme day", "warning");
				return;
			}
			const name = `grok-ui-${requested}`;
			const appearance = requested === "day" ? "light" : "dark";
			const choice = ctx.ui.getTheme(name) ? name : grokTheme(ctx.ui.theme, appearance);
			const result = ctx.ui.setTheme(choice);
			if (!result.success) ctx.ui.notify(result.error ?? "Unable to switch the palette", "error");
		},
	});
}
