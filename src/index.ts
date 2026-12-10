import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { TUI } from "@earendil-works/pi-tui";
import { footer, formatUsage, grokTheme, resolveThemeAlias, themeNames, workspacePath } from "./appearance.ts";
import { GrokEditor } from "./editor.ts";
import { watchGitDiff } from "./git-diff.ts";
import { installTopbar, SessionHeader } from "./header.ts";
import { type CanvasBackgroundController, canvasBgAnsi, installCanvasBackground } from "./palette.ts";
import { projectPromptAttachments } from "./prompt-attachments.ts";
import { installPromptDisplay } from "./prompt-display.ts";
import { installSkillBrowser } from "./skill-browser.ts";
import { installSkillCommands } from "./skill-commands.ts";
import { installStickyPrompt, type StickyPromptController } from "./sticky-prompt.ts";
import { ThinkingTranscript } from "./thinking.ts";
import { duration, markEmptyShellOutput, resolveToolRenderer, singleLine } from "./tools.ts";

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
    }, 1000 / 30);
    toolFrame.unref();
  }
  function cancelToolFrame() {
    clearTimeout(toolFrame);
    toolFrame = undefined;
  }
  let header: SessionHeader | undefined;
  let editor: GrokEditor | undefined;
  let canvas: CanvasBackgroundController | undefined;
  let stickyPrompt: StickyPromptController | undefined;
  let contextUsage = "";
  let editorKeys: KeybindingsManager | undefined;
  let started: number | undefined;
  let transcript: ThinkingTranscript | undefined;
  let gitDiff: ReturnType<typeof watchGitDiff> | undefined;

  function modelStatus(ctx: ExtensionContext): string {
    const model = ctx.model;
    if (!model) return "No model";
    const thinking = pi.getThinkingLevel();
    const suffix = thinking === "off" ? "" : ` (${thinking})`;
    return singleLine(`${model.name || model.id} · ${model.provider}${suffix}`);
  }

  function refreshContext(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;
    contextUsage = formatUsage(ctx.getContextUsage());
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
    const text = `${data.aborted ? "Interrupted after" : "Worked for"} ${duration(data.ms)}`;
    const pad = tui?.mode === "regular" ? 2 : 5;
    return new Text(theme.fg("muted", text), pad, 0);
  });

  pi.on("session_start", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    const populated = hasTranscript(ctx);
    const welcome = (event.reason === "startup" || event.reason === "new") && !populated;
    started = undefined;
    syncDefaultPalette(pi, ctx);
    ctx.ui.setWorkingIndicator({ frames: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], intervalMs: 80 });
    ctx.ui.setWorkingMessage("Working");
    ctx.ui.setHiddenThinkingLabel("Thought");
    const location = { directory: workspacePath(ctx.cwd), branch: "", diff: "" };
    const model = () => modelStatus(ctx);
    let bindGit: ((data: ReadonlyFooterDataProvider) => void) | undefined;
    ctx.ui.setHeader((instance, theme) => {
      transcript?.dispose();
      transcript = new ThinkingTranscript(pi, instance, theme, (message, id) => {
        const displayText = id ? promptDisplay.get(id) : promptDisplay.getLive(message);
        const attachments = Array.isArray(message.content) && message.content.some(part => part.type === "image")
          ? projectPromptAttachments(message.content, displayText) : undefined;
        return { displayText, attachments, invocation: displayText?.match(/^\/\S+/u)?.[0] };
      }, requestToolFrame, skillCommands);
      transcript.restore(ctx.sessionManager);
      let branch = "";
      let unsubscribe: (() => void) | undefined;
      function showLocation(diff: string) {
        if (location.branch === branch && location.diff === diff) return;
        if (!sessionHeader.canUpdateLocation()) return;
        location.branch = branch;
        location.diff = diff;
        instance.requestRender();
      }
      const watcher = watchGitDiff(ctx.cwd, () => branch, showLocation, { isVisible: () => sessionHeader.canUpdateLocation() });
      const sessionHeader = new SessionHeader(instance, theme, {
        dispose: () => {
          topbar.dispose();
          unsubscribe?.();
          watcher.dispose();
          if (header === sessionHeader) header = undefined;
          if (gitDiff === watcher) gitDiff = undefined;
          bindGit = undefined;
        },
        beforeRender: () => {
          topbar.sync();
          canvas?.sync();
          stickyPrompt?.sync();
          transcript?.prepare(header);
        },
        // Pi invalidates the remounted layout before starting a replacement renderer.
        onInvalidate: () => topbar.sync(),
        location: () => location,
        usage: () => contextUsage,
        keys: () => editorKeys,
        model,
        canNavigate: () => !!editor?.focused && !editor.getText() && !editor.isShowingAutocomplete(),
        open: command => editor?.onSubmit?.(command),
      }, welcome);
      const topbar = installTopbar(instance, sessionHeader);
      header = sessionHeader;
      gitDiff = watcher;
      bindGit = data => {
        unsubscribe?.();
        function updateBranch() {
          const next = singleLine(data.getGitBranch() ?? "");
          if (next === branch) return;
          branch = next;
          showLocation("");
          watcher.refresh();
        }
        unsubscribe = data.onBranchChange(updateBranch);
        updateBranch();
      };
      return sessionHeader;
    });
    ctx.ui.setEditorComponent((instance, editorTheme, keybindings) => {
      canvas?.dispose();
      canvas = installCanvasBackground(instance, () => canvasBgAnsi(ctx.ui.theme));
      stickyPrompt?.dispose();
      stickyPrompt = installStickyPrompt(instance, () => ctx.ui.theme);
      cancelToolFrame();
      tui = instance;
      editorKeys = keybindings;
      editor = new GrokEditor(instance, editorTheme, keybindings, () => ctx.ui.theme, model,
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
      bindGit?.(data);
      let lastName: string | undefined;
      let queued = false;
      function restorePaletteAfterHostReload() {
        canvas?.sync();
        stickyPrompt?.sync();
        if (theme.name === lastName || queued) return;
        lastName = theme.name;
        if (!DEFAULT_THEMES.has(lastName)) return;
        // /reload reapplies Pi's settings after session_start. Wait until the
        // next frame observes that application before restoring our default.
        queued = true;
        queueMicrotask(() => {
          queued = false;
          if (tui === instance) {
            syncDefaultPalette(pi, ctx);
            canvas?.sync();
          }
        });
      }
      return footer(instance, theme, data, {
        keys: () => editorKeys, welcome: () => header?.isWelcome ?? false,
        working: () => started !== undefined, completing: () => editor?.isShowingCommandMenu() ?? false,
        hasDraft: () => {
          const text = editor?.getText() ?? "";
          const trimmed = text.trim();
          return Boolean(text && trimmed !== "!" && trimmed !== "!!");
        },
        usage: () => contextUsage, model,
        syncPalette: restorePaletteAfterHostReload,
      });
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
    const start = transcript.thinkingSince;
    if (start !== previousStart) {
      ctx.ui.setWorkingMessage(start === undefined ? "Working" : "Thinking…");
      editor?.setThinkingSince(start);
    }
  });
  pi.on("message_end", (event, ctx) => {
    if (ctx.mode !== "tui" || event.message.role !== "assistant" || !transcript) return;
    if (transcript.thinkingSince !== undefined) {
      ctx.ui.setWorkingMessage("Working");
      editor?.setThinkingSince();
    }
    transcript.updateMessage(event.message, "message_end");
  });
  pi.on("turn_end", (event, ctx) => {
    if (ctx.mode === "tui" && event.message.role === "assistant") transcript?.save(event.message, event.messageEntryId);
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    header?.setWelcome(false);
    started ??= performance.now();
    tui?.requestRender();
  });
  pi.on("agent_settled", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    gitDiff?.refresh();
    const start = started;
    started = undefined;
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
    header?.dispose();
    canvas?.dispose();
    canvas = undefined;
    stickyPrompt?.dispose();
    stickyPrompt = undefined;
    transcript?.dispose();
    transcript = undefined;
    tui = undefined;
    editor = undefined;
    editorKeys = undefined;
    started = undefined;
  });

  pi.registerCommand("grok-theme", {
    description: "Switch the Grok UI palette",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") return;
      const raw = args.trim() || await ctx.ui.select("Grok UI palette", ["auto", "night", "day"]);
      if (!raw) return;
      const requested = resolveThemeAlias(raw);
      if (!requested) {
        ctx.ui.notify("Choose /grok-theme auto, night, day, system, groknight, or grokday", "warning");
        return;
      }
      let choice: string | ReturnType<typeof grokTheme>;
      if (requested === "auto") {
        choice = "system";
      } else {
        const name = `grok-ui-${requested}`;
        const appearance = requested === "day" ? "light" : "dark";
        choice = ctx.ui.getTheme(name) ? name : grokTheme(ctx.ui.theme, appearance);
      }
      const result = ctx.ui.setTheme(choice);
      canvas?.sync();
      stickyPrompt?.sync();
      if (!result.success) ctx.ui.notify(result.error ?? "Unable to switch the palette", "error");
    },
  });
}
