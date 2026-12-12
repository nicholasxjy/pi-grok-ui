import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { TUI } from "@earendil-works/pi-tui";
import { footer, resolveThemeAlias, slateTheme, themeNames, workspacePath } from "./appearance.ts";
import { SlateEditor } from "./editor.ts";
import { watchGitDiff } from "./git-diff.ts";
import { SessionHeader } from "./header.ts";
import { projectPromptAttachments } from "./prompt-attachments.ts";
import { installPromptDisplay } from "./prompt-display.ts";
import { installSkillBrowser } from "./skill-browser.ts";
import { installSkillCommands } from "./skill-commands.ts";
import { installStickyPrompt, type StickyPromptController } from "./sticky-prompt.ts";
import { ThinkingTranscript } from "./thinking.ts";
import { duration, markEmptyShellOutput, resolveToolRenderer, singleLine } from "./tools.ts";

const WORK_ENTRY = "pi-slate-ui:work-duration";
const DEFAULT_THEMES = new Set([undefined, "system", "dark", "light"]);
const THEME_PATHS = themeNames.map((name) => fileURLToPath(new URL(`../themes/${name}.json`, import.meta.url)));

function syncDefaultPalette(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const host = ctx.ui.theme;
	if (!DEFAULT_THEMES.has(host.name) || pi.getSettings().theme) return;
	const preferred = host.appearance === "light" ? themeNames[1] : themeNames[0];
	ctx.ui.setTheme(ctx.ui.getTheme(preferred) ?? slateTheme(host));
}

function hasTranscript(ctx: ExtensionContext): boolean {
	return ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "user");
}

export default function slateUI(pi: ExtensionAPI): void {
	const promptDisplay = installPromptDisplay(pi);
	const skillCommands = installSkillCommands(pi);
	installSkillBrowser(pi, skillCommands);
	let tui: TUI | undefined;
	let toolFrame: ReturnType<typeof setTimeout> | undefined;
	function requestToolFrame() {
		if (toolFrame || !tui) return;
		toolFrame = setTimeout(() => {
			toolFrame = undefined;
			tui?.requestRender();
		}, 66);
		toolFrame.unref();
	}
	function cancelToolFrame() {
		clearTimeout(toolFrame);
		toolFrame = undefined;
	}
	let header: SessionHeader | undefined;
	let editor: SlateEditor | undefined;
	let stickyPrompt: StickyPromptController | undefined;
	let editorKeys: KeybindingsManager | undefined;
	let started: number | undefined;
	const activeTools = new Map<string, string>();
	let transcript: ThinkingTranscript | undefined;
	let gitDiff: ReturnType<typeof watchGitDiff> | undefined;
	let branchUnsubscribe: (() => void) | undefined;

	function toolPhaseLabel(name: string): string {
		switch (name) {
			case "read": return "Reading";
			case "edit": return "Editing";
			case "write": return "Writing";
			case "grep":
			case "search":
			case "find":
			case "glob":
			case "ls": return "Searching";
			case "bash":
			case "powershell":
			case "bg_run": return "Running shell";
			case "codemode": return "Running Code Mode";
			default: return `Running ${singleLine(name)}`;
		}
	}

	function syncLiveActivity(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		const thinkingSince = transcript?.thinkingSince;
		if (thinkingSince !== undefined) {
			ctx.ui.setWorkingMessage("Thinking…");
			editor?.setThinkingSince(thinkingSince);
			editor?.setActivity(undefined);
			return;
		}
		editor?.setThinkingSince();
		if (started === undefined && activeTools.size === 0) {
			ctx.ui.setWorkingMessage("Working");
			editor?.setActivity(undefined);
			return;
		}
		let label = "Working";
		if (activeTools.size === 1) {
			label = activeTools.values().next().value ?? "Working";
		} else if (activeTools.size > 1) {
			label = `Running ${activeTools.size} tools`;
		}
		ctx.ui.setWorkingMessage(label);
		editor?.setActivity(label, started ?? performance.now());
	}

	function disposeGitWatchers() {
		branchUnsubscribe?.();
		branchUnsubscribe = undefined;
		gitDiff?.dispose();
		gitDiff = undefined;
	}

	function modelStatus(ctx: ExtensionContext): string {
		const model = ctx.model;
		if (!model) return "No model";
		const thinking = pi.getThinkingLevel();
		const suffix = thinking === "off" ? "" : ` (${thinking})`;
		return singleLine(`${model.name || model.id} · ${model.provider}${suffix}`);
	}

	function refreshContext(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		tui?.requestRender();
	}

	pi.registerToolRenderer((name, next) => resolveToolRenderer(name, next, () => tui?.mode !== "regular", requestToolFrame));
	pi.on("tool_result", (event, ctx) => ctx.mode === "tui" ? markEmptyShellOutput(event) : undefined);
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		event.systemPromptOptions.promptGuidelines.push(
			"For shell and codemode steps, describe the action briefly in the user's language. Use the tool's description field if available. For a shell command you author, a leading '# Summary: ...' comment supplies its UI title. For codemode use '// Summary: ...', after the optional first-line @options directive. Preserve supplied verbatim commands and required shell directives.",
		);
	});
	pi.on("resources_discover", (_event, ctx) => ctx.mode === "tui" ? { themePaths: THEME_PATHS } : undefined);

	pi.registerEntryRenderer<{ ms: number; aborted: boolean }>(WORK_ENTRY, (entry, _options, theme) => {
		const data = entry.data;
		if (!data || !Number.isFinite(data.ms) || data.ms < 0) return new Text("", 0, 0);
		const pad = tui?.mode === "regular" ? 0 : 2;
		const styled = data.aborted
			? theme.fg("warning", "⊘ ") + theme.fg("dim", `Interrupted after ${duration(data.ms)}`)
			: theme.fg("dim", `· Worked for ${duration(data.ms)}`);
		return new Text(styled, pad, 0);
	});

	pi.on("session_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		disposeGitWatchers();
		const populated = hasTranscript(ctx);
		const welcome = (event.reason === "startup" || event.reason === "new") && !populated;
		started = undefined;
		activeTools.clear();
		editor?.setActivity(undefined);
		syncDefaultPalette(pi, ctx);
		ctx.ui.setWorkingIndicator({ frames: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], intervalMs: 80 });
		ctx.ui.setWorkingMessage("Working");
		ctx.ui.setHiddenThinkingLabel("Thought");
		const location = { directory: workspacePath(ctx.cwd), branch: "", diff: "" };
		const model = () => modelStatus(ctx);
		let branch = "";
		function showLocation(diff: string) {
			if (location.branch === branch && location.diff === diff) return;
			if (tui?.mode === "regular" && header && !header.canUpdateLocation()) return;
			location.branch = branch;
			location.diff = diff;
			header?.invalidate();
			tui?.requestRender();
		}
		const watcher = watchGitDiff(ctx.cwd, () => branch, showLocation, {
			isVisible: () => tui?.mode !== "regular" || (header?.canUpdateLocation() ?? true),
		});
		gitDiff = watcher;

		ctx.ui.setHeader((instance, theme) => {
			transcript?.dispose();
			transcript = new ThinkingTranscript(pi, instance, theme, (message, id) => {
				const displayText = id ? promptDisplay.get(id) : promptDisplay.getLive(message);
				const attachments = Array.isArray(message.content) && message.content.some(part => part.type === "image")
					? projectPromptAttachments(message.content, displayText) : undefined;
				return { displayText, attachments, invocation: displayText?.match(/^\/\S+/u)?.[0] };
			}, requestToolFrame, skillCommands);
			transcript.restore(ctx.sessionManager);
			const sessionHeader = new SessionHeader(instance, theme, {
				dispose: () => {
					if (header === sessionHeader) header = undefined;
				},
				beforeRender: () => {
					stickyPrompt?.sync();
					transcript?.prepare(header);
				},
				location: () => location,
				keys: () => editorKeys,
				model,
				canNavigate: () => !!editor?.focused && !editor.getText() && !editor.isShowingAutocomplete(),
				open: command => editor?.onSubmit?.(command),
			}, welcome);
			header = sessionHeader;
			return sessionHeader;
		});

		ctx.ui.setEditorComponent((instance, editorTheme, keybindings) => {
			stickyPrompt?.dispose();
			stickyPrompt = installStickyPrompt(instance, () => ctx.ui.theme);
			cancelToolFrame();
			tui = instance;
			editorKeys = keybindings;
			editor = new SlateEditor(instance, editorTheme, keybindings, () => ctx.ui.theme,
				data => (header?.handleWelcomeInput(data) ?? false) ||
					(!editor?.getText() && (transcript?.handleKey(data, keybindings) ?? false)),
				current => { if (header?.isWelcome && current.getText()) header.setWelcome(false); },
				() => header?.hasSelection ?? false,
				() => header?.clearSelection(),
				skillCommands.tokens, skillCommands.hint,
			);
			return editor;
		});

		ctx.ui.setFooter((instance, theme, data) => {
			branchUnsubscribe?.();
			function updateBranch() {
				const next = singleLine(data.getGitBranch() ?? "");
				if (next === branch) return;
				branch = next;
				showLocation("");
				watcher.refresh();
			}
			branchUnsubscribe = data.onBranchChange(updateBranch);
			updateBranch();

			let lastName: string | undefined;
			let queued = false;
			function restorePaletteAfterHostReload() {
				stickyPrompt?.sync();
				if (theme.name === lastName || queued) return;
				lastName = theme.name;
				if (!DEFAULT_THEMES.has(lastName)) return;
				queued = true;
				queueMicrotask(() => {
					queued = false;
					if (tui === instance) {
						syncDefaultPalette(pi, ctx);
					}
				});
			}
			const component = footer(instance, theme, data, {
				keys: () => editorKeys,
				welcome: () => header?.isWelcome ?? false,
				working: () => started !== undefined,
				completing: () => editor?.isShowingCommandMenu() ?? false,
				hasDraft: () => {
					const text = editor?.getText() ?? "";
					const trimmed = text.trim();
					return Boolean(text && trimmed !== "!" && trimmed !== "!!");
				},
				location: () => location,
				usage: () => ctx.getContextUsage(),
				model,
				syncPalette: restorePaletteAfterHostReload,
			});
			return {
				...component,
				dispose: () => {
					branchUnsubscribe?.();
					branchUnsubscribe = undefined;
					watcher.dispose();
					if (gitDiff === watcher) gitDiff = undefined;
				},
			};
		});
		refreshContext(ctx);
	});

	pi.on("message_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (event.message.role === "user") transcript?.startUserMessage(event.message, header);
		if (event.message.role === "assistant") transcript?.startMessage();
	});
	pi.on("message_update", (event, ctx) => {
		if (ctx.mode !== "tui" || event.message.role !== "assistant" || !transcript) return;
		const previousStart = transcript.thinkingSince;
		transcript.updateMessage(event.message, event.assistantMessageEvent);
		if (transcript.thinkingSince !== previousStart) {
			syncLiveActivity(ctx);
		}
	});
	pi.on("message_end", (event, ctx) => {
		if (ctx.mode !== "tui" || event.message.role !== "assistant" || !transcript) return;
		const wasThinking = transcript.thinkingSince !== undefined;
		transcript.updateMessage(event.message, "message_end");
		if (wasThinking) syncLiveActivity(ctx);
	});
	pi.on("tool_execution_start", (event, ctx) => {
		if (ctx.mode !== "tui" || event.parentToolCallId) return;
		activeTools.set(event.toolCallId, toolPhaseLabel(event.toolName));
		syncLiveActivity(ctx);
	});
	pi.on("tool_execution_end", (event, ctx) => {
		if (ctx.mode !== "tui" || event.parentToolCallId) return;
		if (activeTools.delete(event.toolCallId)) syncLiveActivity(ctx);
	});
	pi.on("turn_end", (event, ctx) => {
		if (ctx.mode === "tui" && event.message.role === "assistant") transcript?.save(event.message, event.messageEntryId);
	});

	pi.on("agent_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		header?.setWelcome(false);
		started ??= performance.now();
		syncLiveActivity(ctx);
		tui?.requestRender();
	});
	pi.on("agent_settled", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		gitDiff?.refresh();
		const start = started;
		started = undefined;
		activeTools.clear();
		syncLiveActivity(ctx);
		if (start !== undefined) {
			pi.appendEntry(WORK_ENTRY, { ms: Math.round(performance.now() - start), aborted: event.aborted });
		}
		refreshContext(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		header?.setWelcome(!hasTranscript(ctx) && !editor?.getText());
		refreshContext(ctx);
	});
	pi.on("session_compact", (_event, ctx) => refreshContext(ctx));
	pi.on("model_select", (_event, ctx) => refreshContext(ctx));
	pi.on("thinking_level_select", (_event, ctx) => {
		if (ctx.mode === "tui") tui?.requestRender();
	});
	pi.on("session_shutdown", () => {
		cancelToolFrame();
		disposeGitWatchers();
		header?.dispose();
		header = undefined;
		stickyPrompt?.dispose();
		stickyPrompt = undefined;
		transcript?.dispose();
		transcript = undefined;
		tui = undefined;
		editor?.setActivity(undefined);
		editor = undefined;
		editorKeys = undefined;
		started = undefined;
		activeTools.clear();
	});

	pi.registerCommand("ui-theme", {
		description: "Switch the Slate UI palette",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") return;
			const raw = args.trim() || await ctx.ui.select("Slate UI palette", ["auto", "dark", "light"]);
			if (!raw) return;
			const requested = resolveThemeAlias(raw);
			if (!requested) {
				ctx.ui.notify("Choose /ui-theme auto, dark, light, or system", "warning");
				return;
			}
			let choice: string | ReturnType<typeof slateTheme>;
			if (requested === "auto") {
				choice = "system";
			} else {
				const name = `slate-${requested}`;
				choice = ctx.ui.getTheme(name) ? name : slateTheme(ctx.ui.theme, requested);
			}
			const result = ctx.ui.setTheme(choice);
			stickyPrompt?.sync();
			if (!result.success) ctx.ui.notify(result.error ?? "Unable to switch the palette", "error");
		},
	});
}
