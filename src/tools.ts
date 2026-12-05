import { parseStreamingJson } from "@earendil-works/pi-ai";
import { isAbsolute, relative, sep } from "node:path";
import type {
	AgentToolResult,
	Theme,
	ThemeBg,
	ThemeColor,
	ToolResultEvent,
	ToolRendererResolver,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { highlightCommand } from "./shell-highlight.ts";

const PREVIEW_CHARS = 4096;
const TITLE_CHARS = 512;
const CODEMODE_HEADER = /^Script (?:completed|failed)\r?\nWall time [\d.]+ seconds\r?\nOutput:\r?\n/;
const READ_CONTINUATION = /\n\n\[(?:\d+ more lines in file|Showing lines \d+-\d+ of \d+(?: \([^\n]+\))?)\. Use offset=(\d+) to continue\.\]$/;

type Fields = Record<string, unknown>;
type Context = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type Block = {
	text: string;
	color: ThemeColor;
	lines?: number;
	rail?: ThemeColor;
	background?: ThemeBg;
	diff?: boolean;
	marker?: string;
	shell?: "bash" | "powershell";
	clipped?: boolean;
	keepEnd?: boolean;
};

function fields(value: unknown): Fields {
	return value && typeof value === "object" ? (value as Fields) : {};
}

function string(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function terminalText(text: string): string {
	return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/\t/g, "    ")
		.replace(/\p{Cc}/gu, (character) => character === "\n" ? character : "");
}

export function singleLine(text: string): string {
	return terminalText(text.slice(0, TITLE_CHARS)).replace(/\n+/g, " ").trim();
}

export function duration(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function pathLabel(path: string, cwd: string): string {
	if (!isAbsolute(path)) return path;
	const local = relative(cwd, path);
	if (local === ".." || local.startsWith(`..${sep}`)) return path;
	return local || ".";
}

function block(text: string, color: ThemeColor = "toolOutput", options: Omit<Block, "text" | "color"> = {}): Block {
	return { text, color, ...options };
}

function preview(
	raw: string, color: ThemeColor, lines?: number, style: Pick<Block, "rail" | "background" | "diff" | "shell"> = {},
): Block {
	const clipped = lines !== undefined && raw.length > PREVIEW_CHARS;
	const text = terminalText(clipped ? raw.slice(0, PREVIEW_CHARS).toWellFormed() : raw);
	return block(text, color, { rail: "borderMuted", lines, clipped, ...style });
}

function diffColor(line: string, fallback: ThemeColor): ThemeColor {
	const first = line[0];
	if (first === "+" && !line.startsWith("+++")) return "toolDiffAdded";
	if (first === "-" && !line.startsWith("---")) return "toolDiffRemoved";
	return fallback;
}

function drawCommand(source: string, shell: "bash" | "powershell", theme: Theme, room: number): string[] {
	const command = theme.fg("dim", "$") + " " + highlightCommand(source, shell, theme);
	return wrapTextWithAnsi(command, room);
}

function drawBlock(row: Block, theme: Theme, width: number, rail: string, hint: string): string[] {
	if (row.marker) {
		const action = row.text.startsWith("Code Mode ·") ? "Code Mode" : row.text.split(" ", 1)[0];
		const title = row.marker + " " + theme.style(action, { fg: row.color, bold: true }) + theme.fg(row.color, row.text.slice(action.length));
		return [truncateToWidth(title, width)];
	}
	const rendered: string[] = [];
	const room = width - visibleWidth(rail);
	const limit = row.lines ?? Infinity;
	function formatLine(text: string, color: ThemeColor, background?: ThemeBg): string {
		// Pi's truncation ellipsis adds a reset. Strip it before styling the whole row.
		const fit = stripTerminalSequences(truncateToWidth(text, room));
		const styled = rail + theme.fg(color, fit);
		if (!background) return styled;
		const fill = " ".repeat(room - visibleWidth(fit));
		return theme.bg(background, styled + fill);
	}
	if (row.shell) {
		const wrapped = drawCommand(row.text, row.shell, theme, room);
		for (const line of wrapped.slice(0, limit)) rendered.push(rail + truncateToWidth(line, room) + "\x1b[39m");
		if (row.clipped || wrapped.length > limit) rendered.push(formatLine(hint, "dim"));
		return rendered;
	}
	let hidden = row.clipped ?? false;
	const sourceLines = row.text.split("\n");
	if (row.keepEnd) sourceLines.reverse();
	for (const line of sourceLines) {
		if (rendered.length === limit) {
			hidden = true;
			break;
		}
		const color = row.diff ? diffColor(line, row.color) : row.color;
		let background = row.background;
		if (color === "toolDiffAdded") background = "toolSuccessBg";
		if (color === "toolDiffRemoved") background = "toolErrorBg";
		// Oversample enough for wide graphemes and wrapping at word boundaries.
		const budget = Math.max(64, room * (limit - rendered.length) * 4);
		const bounded = row.rail !== undefined && line.length > budget;
		hidden ||= bounded;
		let source = line;
		if (bounded) source = (row.keepEnd ? line.slice(-budget) : line.slice(0, budget)).toWellFormed();
		const parts = row.rail ? wrapTextWithAnsi(source, room) : [source];
		if (row.keepEnd) parts.reverse();
		for (const part of parts) {
			if (rendered.length === limit) {
				hidden = true;
				break;
			}
			// A wide grapheme cannot fit a one-column viewport.
			rendered.push(formatLine(part, color, background));
		}
	}
	if (hidden) rendered.push(formatLine(hint, "dim"));
	if (row.keepEnd) rendered.reverse();
	return rendered;
}

class ToolRows implements Component {
	private width?: number;
	private rendered: string[] = [];
	private theme?: Theme;
	private blocks: Block[] = [];
	private pad = 0;
	private hint = "";
	private frame?: ThemeColor;
	private separateResult = false;

	update(theme: Theme, blocks: Block[], pad: number, hint: string, frame: ThemeColor | undefined, separateResult: boolean): this {
		const sameBlocks = this.blocks.length === blocks.length && blocks.every((value, index) => {
			const old = this.blocks[index];
			return value.text === old.text && value.lines === old.lines && value.color === old.color &&
				value.rail === old.rail && value.background === old.background && value.diff === old.diff &&
				value.marker === old.marker && value.shell === old.shell && value.clipped === old.clipped && value.keepEnd === old.keepEnd;
		});
		if (this.theme !== theme || this.pad !== pad || this.hint !== hint || this.frame !== frame ||
			this.separateResult !== separateResult || !sameBlocks) this.invalidate();
		this.frame = frame;
		this.separateResult = separateResult;
		this.theme = theme;
		this.blocks = blocks;
		this.pad = pad;
		this.hint = hint;
		return this;
	}

	invalidate(): void {
		this.width = undefined;
	}

	render(width: number): string[] {
		if (width === this.width) return this.rendered;
		const theme = this.theme;
		if (!theme || width < 1) return [];
		const rendered: string[] = [];
		const padding = " ".repeat(Math.min(this.pad, Math.max(0, width - 4)));
		const innerWidth = width - padding.length;
		const bar = this.frame && innerWidth >= 4 ? theme.fg(this.frame, "┃") : "";
		const gutter = bar ? `${bar}  ` : "";
		const afterGutter = innerWidth - visibleWidth(gutter);
		const rightMargin = this.frame ? Math.min(2, afterGutter - 1) : 0;
		const bodyWidth = afterGutter - rightMargin;
		const prefix = padding + gutter;
		if (this.frame && this.separateResult && this.blocks.length) rendered.push(padding + bar);
		for (const row of this.blocks) {
			const rail = !this.frame && row.rail && bodyWidth > 2 ? `${theme.fg(row.rail, "│")} ` : "";
			for (const line of drawBlock(row, theme, bodyWidth, rail, this.hint)) rendered.push(prefix + line);
		}
		this.width = width;
		this.rendered = rendered;
		return rendered;
	}
}

function rows(theme: Theme, context: Context, blocks: Block[], fullscreen: boolean, separateResult = false): Component {
	const component = context.lastComponent instanceof ToolRows ? context.lastComponent : new ToolRows();
	const key = context.keyText("app.tools.expand");
	const frame = fullscreen ? statusColor(context) : undefined;
	return component.update(theme, blocks, context.outputPad, key ? `… more · ${key}` : "… more", frame, separateResult);
}

const fileActions = new Map([
	["read", "Read"], ["edit", "Edit"], ["write", "Write"], ["ls", "List"], ["glob", "Find"], ["find", "Find"],
]);
const queryActions = new Map([
	["grep", "Search"], ["search", "Search"], ["web_search", "Search web"], ["web_fetch", "Fetch"],
	["fetch_content", "Fetch"], ["tool_search", "Find tools"],
]);
const shellTools = new Set(["bash", "powershell"]);

function hasEmptyShellPlaceholder(content: AgentToolResult<unknown>["content"]): boolean {
	return content.length === 1 && content[0].type === "text" && content[0].text === "(no output)";
}

// Pi exposes the actual stdout/stderr here, but only passes content and details to renderResult.
export function markEmptyShellOutput(event: ToolResultEvent) {
	if (event.parentToolCallId || event.isError || !shellTools.has(event.toolName)) return;
	if (fields(event.structuredContent).output === "" && hasEmptyShellPlaceholder(event.content)) {
		return { details: { ...fields(event.details), grokEmptyShellOutput: true } };
	}
}

function statusColor({ isError, isPartial }: Context): ThemeColor {
	return isError ? "error" : isPartial ? "accent" : "success";
}

// Shell and Codemode accept native comments without adding fields to their tool schemas.
// Codemode's @options directive, when present, must stay on the first line.
function scriptHeader(source: string, javascript: boolean): { summary: string; rest: string } {
	const start = source.slice(0, PREVIEW_CHARS);
	const match = javascript
		? /^(?:\/\/ @options:[^\n]*\n)?[ \t]*\/\/[ \t]*Summary:[ \t]*([^\r\n]+)(?:\r?\n|$)/i.exec(start)
		: /^[ \t]*#[ \t]*Summary:[ \t]*([^\r\n]+)(?:\r?\n|$)/i.exec(start);
	if (!match || (start.length < source.length && !match[0].endsWith("\n"))) return { summary: "", rest: source };
	return { summary: singleLine(match[1]), rest: source.slice(match[0].length) };
}

function headline(name: string, args: Fields, cwd: string): string {
	const description = singleLine(string(args.description)) || singleLine(string(args.summary));
	const path = pathLabel(string(args.path) || string(args.file_path), cwd);
	const note = description ? ` · ${description}` : "";
	const action = fileActions.get(name);
	if (action) {
		const range = name === "read" ? number(args.offset) : undefined;
		const limit = name === "read" ? number(args.limit) : undefined;
		const pattern = string(args.pattern);
		const start = range ?? 1;
		let lines = "";
		if (limit) lines = ` · lines ${start}–${start + limit - 1}`;
		else if (range) lines = ` · from line ${start}`;
		return [action, pattern, path].filter(Boolean).join(" ") + lines + note;
	}
	const search = queryActions.get(name);
	if (search) {
		const values = args.queries ?? args.urls;
		const query = string(args.pattern) || string(args.query) || string(args.url) ||
			(Array.isArray(values) ? values.slice(0, 8).map(string).join(", ") : "");
		if (search === "Search") {
			const pattern = typeof args.pattern === "string" || query ? JSON.stringify(singleLine(query)) : "";
			const glob = string(args.glob);
			const scope = path && (path !== "." || !glob) ? `${path}${glob ? ` (${glob})` : ""}` : glob;
			return [search, pattern, scope && `in ${scope}`].filter(Boolean).join(" ") + note;
		}
		return [search, query, path].filter(Boolean).join(" ") + note;
	}
	if (shellTools.has(name)) {
		const command = string(args.command);
		const firstLine = command.slice(0, TITLE_CHARS).trimStart().split(/\r?\n/, 1)[0];
		return description || scriptHeader(command, false).summary || singleLine(firstLine) || "shell command";
	}
	if (name === "codemode") {
		const summary = description || scriptHeader(string(args.code), true).summary || "Run JavaScript";
		return `Code Mode · ${summary}`;
	}
	const subject = description || path || string(args.query) || string(args.url) || string(args.name) || string(args.command);
	const label = name.startsWith("mcp__") ? `MCP · ${name.slice(5).replace(/__/g, " / ")}` : name;
	return subject ? `${label} · ${subject}` : `Call ${label}`;
}

function getText(content: AgentToolResult<unknown>["content"], name: string, maxChars: number, keepEnd: boolean) {
	const chunks: string[] = [];
	let characters = 0;
	let images = 0;
	let clipped = false;
	for (let i = 0; i < content.length; i++) {
		const index = keepEnd ? content.length - 1 - i : i;
		const item = content[index];
		if (item.type === "image") {
			images++;
			continue;
		}
		if (item.type !== "text" || clipped) continue;
		const value = index === 0 && name === "codemode" ? item.text.replace(CODEMODE_HEADER, "") : item.text;
		if (!value) continue;
		const separator = chunks.length ? 1 : 0;
		const remaining = maxChars - characters - separator;
		clipped = value.length > remaining;
		if (remaining <= 0) continue;
		let chunk = value;
		if (clipped) chunk = (keepEnd ? value.slice(-remaining) : value.slice(0, remaining)).toWellFormed();
		chunks.push(chunk);
		characters += chunk.length + separator;
	}
	if (keepEnd) chunks.reverse();
	return { text: chunks.join("\n"), images, clipped };
}

function readOutput(raw: string, args: Fields, details: Fields, background?: ThemeBg): Block[] {
	// Pi numbers physical lines by LF. Normalize CRLF before numbering and sanitize display controls afterward.
	const text = raw.replace(/\r\n/g, "\n");
	const truncation = fields(details.truncation);
	const start = Math.max(1, Math.trunc(number(args.offset) ?? 1));
	if (details.imageUnsupportedByModel || truncation.firstLineExceedsLimit || text.startsWith("Read image file [image/")) {
		return [preview(text, "toolOutput")];
	}
	if (!Number.isSafeInteger(start)) return [preview(text, "toolOutput", undefined, { background })];
	const count = number(truncation.outputLines) ?? number(args.limit);
	const notice = count === undefined ? null : READ_CONTINUATION.exec(text);
	const lines = text.split("\n");
	let footer = "";
	// Pi appends this notice to paginated reads. Keep it outside the file's line numbering.
	if (count !== undefined && notice && Number(notice[1]) === start + count) {
		if (lines.length === count + 2) {
			lines.length -= 2;
			// Rendering the footer as a separate block supplies the first newline.
			footer = notice[0].slice(1);
		} else if (count === 0 && notice.index === 0) {
			return [preview(text.slice(2), "toolOutput")];
		}
	}
	// A final newline terminates the last physical line. Any earlier blank lines are file contents.
	if (!footer && lines.at(-1) === "") lines.pop();
	const digits = String(start + lines.length - 1).length;
	for (let i = 0; i < lines.length; i++) {
		lines[i] = `${String(start + i).padStart(digits)}  ${lines[i]}`;
	}
	const blocks = [preview(lines.join("\n"), "toolOutput", undefined, { background })];
	if (footer) blocks.push(preview(footer, "toolOutput"));
	return blocks;
}

const CALL_STATUS: ReadonlyMap<string, readonly [string, ThemeColor]> = new Map([
	["running", ["…", "accent"]], ["error", ["×", "error"]],
	["cancelled", ["⊘", "dim"]], ["ok", ["✓", "toolOutput"]],
]);

function childHeadline(name: string, raw: unknown, cwd: string): string {
	let args = raw;
	if (typeof raw === "string" && raw) {
		// Pi persists a bounded JSON preview that can end in the middle of a value.
		if (!raw.trimStart().startsWith("{")) return `${name} · ${singleLine(raw)}`;
		args = parseStreamingJson(raw.slice(0, PREVIEW_CHARS));
	}
	const summary = headline(name, fields(args), cwd);
	return shellTools.has(name) ? `Shell · ${summary}` : summary;
}

function codemodeCalls(details: Fields, expanded: boolean, isPartial: boolean, cwd: string, background?: ThemeBg): Block[] {
	if (!Array.isArray(details.calls)) return [];
	const calls: unknown[] = details.calls;
	// A live script can add hundreds of calls. Lay out a rolling window until it settles.
	let window = 6;
	if (expanded) window = isPartial ? 20 : calls.length;
	const first = Math.max(0, calls.length - window);
	const blocks: Block[] = [];
	if (first) {
		const suffix = expanded ? " · shown on completion" : "";
		blocks.push(block(`… ${first} earlier ${first === 1 ? "call" : "calls"}${suffix}`, "dim", { rail: "borderMuted" }));
	}
	for (let index = first; index < calls.length; index++) {
		const call = fields(calls[index]);
		const name = singleLine(string(call.name));
		if (!name) continue;
		const [marker, color] = CALL_STATUS.get(string(call.status)) ?? ["·", "toolOutput"];
		const time = number(call.durationMs);
		const cost = number(call.cost);
		const suffix = [time === undefined ? "" : duration(time), cost ? `$${cost.toPrecision(2)}` : ""].filter(Boolean).join(" · ");
		const summary = singleLine(childHeadline(name, call.args, cwd));
		blocks.push(block([`${marker} ${summary}`, suffix].filter(Boolean).join("  "), color, { rail: "borderMuted", lines: 1 }));
		if (expanded && call.args) {
			const args = typeof call.args === "string" ? call.args : JSON.stringify(call.args);
			blocks.push(preview(args, "muted"));
		}
		const error = string(call.error);
		if (expanded && error) {
			const body = preview(error, "error", undefined, { background });
			if (body.text.trim()) blocks.push(body);
		}
	}
	return blocks;
}

function renderers(name: string, fullscreen: () => boolean): ToolRenderers {
	return {
		renderShell: "self",
		renderCall(value: unknown, theme, context: Context) {
			const args = fields(value);
			let color: ThemeColor = "toolTitle";
			let symbol = "◆";
			if (context.isError) {
				color = "error";
				symbol = "×";
			} else if (context.isPartial) {
				color = "accent";
				symbol = "◇";
			}
			const time = context.durationMs;
			const suffix = time !== undefined && (time >= 1000 || name === "codemode") ? `  ·  ${duration(time)}` : "";
			const summary = headline(name, args, context.cwd);
			const title = singleLine(shellTools.has(name) ? `${context.isPartial ? "Run" : "Ran"} ${summary}` : summary);
			const blocks = [block(`${title}${suffix}`, color, { marker: theme.fg(statusColor(context), symbol) })];
			if (shellTools.has(name) && args.command) {
				const command = string(args.command);
				blocks.push(preview(context.expanded ? command : scriptHeader(command, false).rest, "mdCode", context.expanded ? undefined : 2, {
					rail: statusColor(context), shell: name === "powershell" ? "powershell" : "bash",
				}));
			} else if (context.expanded) {
				const code = name === "codemode" ? string(args.code) : string(args.content);
				if ((name === "codemode" || name === "write") && code) {
					blocks.push(preview(code, "mdCode"));
				} else if (!fileActions.has(name) && Object.keys(args).length) {
					blocks.push(preview(JSON.stringify(args, null, 2), "muted"));
				}
			}
			return rows(theme, context, blocks, fullscreen());
		},
		renderResult(result, { expanded, isPartial }, theme, context: Context) {
			const details = fields(result.details);
			const framed = fullscreen();
			const color = context.isError ? "error" : framed ? "text" : "toolOutput";
			const background = framed ? "toolPendingBg" : undefined;
			const blocks = name === "codemode" ? codemodeCalls(details, expanded, isPartial, context.cwd, background) : [];
			const hiddenRead = name === "read" && !context.isError && !expanded;
			const emptyShell = framed && details.grokEmptyShellOutput === true && shellTools.has(name) && hasEmptyShellPlaceholder(result.content);
			const hideOutput = emptyShell || hiddenRead || (name === "codemode" && isPartial);
			const keepEnd = !expanded && (shellTools.has(name) || context.isError);
			let maxChars = expanded ? Infinity : PREVIEW_CHARS;
			if (hideOutput) maxChars = 0;
			const output = getText(result.content, name, maxChars, keepEnd);
			const diff = name === "edit" ? string(details.diff) : "";
			if (diff && !context.isError) {
				blocks.push(preview(diff, "toolDiffContext", expanded ? undefined : 7, { diff: true, background }));
				if (expanded && output.text && output.text !== diff) blocks.push(preview(output.text, color, undefined, { background }));
			} else if (name === "read" && expanded && !context.isError && !output.images && output.text) {
				blocks.push(...readOutput(output.text, fields(context.args), details, background));
			} else if (output.text.trimEnd()) {
				const lines = context.isError ? 4 : 5;
				const style: Pick<Block, "rail" | "background"> = { background };
				if (shellTools.has(name)) style.rail = statusColor(context);
				if (name === "read" && !context.isError && output.images && output.text.startsWith("Read image file [image/")) {
					style.background = undefined;
				}
				const body = preview(output.text.replace(/\r?\n$/, ""), color, expanded ? undefined : lines, style);
				if (body.text.trimEnd()) blocks.push({ ...body, clipped: body.clipped || output.clipped, keepEnd });
			}
			if (output.images) {
				blocks.push(block(`${output.images} ${output.images === 1 ? "image" : "images"}`, "dim"));
			}
			const unsupported = singleLine(string(details.imageUnsupportedByModel));
			if (unsupported) blocks.push(preview(`${unsupported} received an image placeholder`, "warning"));
			const full = string(details.fullOutputPath);
			const saveError = string(details.fullOutputError);
			if (full) blocks.push(preview(`Full output · ${full}`, "warning"));
			if (saveError) blocks.push(preview(`Could not save full output · ${saveError}`, "error", expanded ? undefined : 2));
			if (fields(details.truncation).truncated) {
				blocks.push(block("Output truncated by tool", "warning", { rail: "borderMuted" }));
			}
			return rows(theme, context, blocks, framed, true);
		},
	};
}

const styledPiTools = new Set(["read", "edit", "write", "ls", "find", "grep", "bash", "powershell", "codemode"]);

export function resolveToolRenderer(name: string, next: Parameters<ToolRendererResolver>[1], fullscreen = () => true): ToolRenderers | undefined {
	if (styledPiTools.has(name)) return renderers(name, fullscreen);
	const existing = next();
	// A third-party renderer can have its own interactive controls, beyond drawing text.
	return existing?.renderCall || existing?.renderResult ? existing : renderers(name, fullscreen);
}
