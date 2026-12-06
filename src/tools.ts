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
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { fgSlot, grokExtra } from "./palette.ts";
import { highlightCommand } from "./shell-highlight.ts";
import { isInlineImageRow, NativeToolBody } from "./tool-body.ts";

const PREVIEW_CHARS = 4096;
const TITLE_CHARS = 512;
const CODEMODE_HEADER = /^Script (?:completed|failed)\r?\nWall time [\d.]+ seconds\r?\nOutput:\r?\n/;
const READ_CONTINUATION = /\n\n\[(?:\d+ more lines in file|Showing lines \d+-\d+ of \d+(?: \([^\n]+\))?)\. Use offset=(\d+) to continue\.\]$/;

type Fields = Record<string, unknown>;
type Context = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type HeaderSpan = {
	text: string;
	color?: ThemeColor;
	hex?: string;
	bold?: boolean;
	shell?: "bash" | "powershell";
};
type Block = {
	text: string;
	color: ThemeColor;
	lines?: number;
	headLines?: number;
	tailLines?: number;
	rail?: ThemeColor;
	background?: ThemeBg;
	diff?: boolean;
	native?: NativeToolBody;
	numbered?: boolean;
	header?: readonly HeaderSpan[];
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

export function commonInset(lines: readonly string[]): number {
	let inset = Infinity;
	for (const line of lines) {
		const first = stripTerminalSequences(line).search(/[^ ]/);
		if (first === 0) return 0;
		if (first > 0) inset = Math.min(inset, first);
	}
	return Number.isFinite(inset) ? inset : 0;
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
	raw: string,
	color: ThemeColor,
	lines?: number,
	style: Pick<Block, "rail" | "background" | "diff" | "numbered" | "shell" | "headLines" | "tailLines"> = {},
): Block {
	const isHeadTail = style.headLines !== undefined && style.tailLines !== undefined;
	const bounded = lines !== undefined || isHeadTail;
	const maxLen = isHeadTail ? PREVIEW_CHARS * 2 + 1 : PREVIEW_CHARS;
	const clipped = bounded && raw.length > maxLen;
	const sliced = clipped
		? (isHeadTail
			? `${raw.slice(0, PREVIEW_CHARS).toWellFormed()}\n${raw.slice(-PREVIEW_CHARS).toWellFormed()}`
			: raw.slice(0, PREVIEW_CHARS).toWellFormed())
		: raw;
	const text = terminalText(sliced);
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

function paintPanelLine(rail: string, styledBody: string, bodyWidth: number, room: number, theme: Theme, background?: ThemeBg): string {
	const line = rail + styledBody;
	if (!background || theme.getBgAnsi(background) === "\x1b[49m") return line;
	const fill = " ".repeat(Math.max(0, room - bodyWidth));
	const bgAnsi = theme.getBgAnsi(background);
	const reapplied = line.replaceAll("\x1b[49m", `\x1b[49m${bgAnsi}`)
		.replaceAll("\x1b[0m", `\x1b[0m${bgAnsi}`)
		.replaceAll("\x1b[m", `\x1b[m${bgAnsi}`);
	return `${bgAnsi}${reapplied}${fill}\x1b[49m`;
}

function drawDiffRow(
	line: string,
	theme: Theme,
	room: number,
	rail: string,
	fullscreen: boolean,
): string | undefined {
	const hasAddBg = fullscreen && theme.getBgAnsi("toolSuccessBg") !== "\x1b[49m";
	const hasDelBg = fullscreen && theme.getBgAnsi("toolErrorBg") !== "\x1b[49m";
	if (!fullscreen || !hasAddBg || !hasDelBg) return undefined;

	const indent = "  ";
	const avail = Math.max(1, room - indent.length);
	if (/^\s*\.\.\.$/.test(line)) {
		return rail + indent + theme.fg("dim", "…");
	}
	const match = /^([ +-])(\s*\d+) (.*)$/.exec(line);
	if (!match) return undefined;
	const [, sign, num, code] = match;
	const numColor: ThemeColor = sign === "+" ? "toolDiffAdded" : sign === "-" ? "toolDiffRemoved" : "muted";
	const codeBg: ThemeBg | undefined = sign === "+" ? "toolSuccessBg" : sign === "-" ? "toolErrorBg" : undefined;
	const numPart = theme.fg(numColor, num) + "  ";
	const numWidth = num.length + 2;
	const codeRoom = Math.max(0, avail - numWidth);
	const fitCode = stripTerminalSequences(truncateToWidth(code, codeRoom, ""));
	const styledCode = theme.fg("toolOutput", fitCode);
	if (!codeBg) {
		return rail + indent + numPart + styledCode;
	}
	const bgAnsi = theme.getBgAnsi(codeBg);
	const fill = " ".repeat(Math.max(0, codeRoom - visibleWidth(fitCode)));
	return rail + indent + numPart + bgAnsi + styledCode + fill + "\x1b[49m";
}

function drawNumberedRow(line: string, theme: Theme, room: number, rail: string, color: ThemeColor, background?: ThemeBg): string | undefined {
	const match = /^(\s*\d+  )(.*)$/.exec(line);
	if (!match) return undefined;
	const [, numPrefix, code] = match;
	const fitPrefix = stripTerminalSequences(truncateToWidth(numPrefix, room, ""));
	const prefixWidth = visibleWidth(fitPrefix);
	const codeRoom = Math.max(0, room - prefixWidth);
	const fitCode = stripTerminalSequences(truncateToWidth(code, codeRoom));
	const styled = theme.fg("dim", fitPrefix) + theme.fg(color, fitCode);
	return paintPanelLine(rail, styled, prefixWidth + visibleWidth(fitCode), room, theme, background);
}

function drawHeadTail(
	row: Block,
	theme: Theme,
	room: number,
	rail: string,
	hint: string,
): string[] {
	const headLimit = row.headLines ?? 2;
	const tailLimit = row.tailLines ?? 3;
	const formatLine = (text: string, color: ThemeColor, background?: ThemeBg): string => {
		const fit = stripTerminalSequences(truncateToWidth(text, room));
		return paintPanelLine(rail, theme.fg(color, fit), visibleWidth(fit), room, theme, background);
	};
	const sourceLines = row.text.split("\n");
	const totalLimit = headLimit + tailLimit;
	const needsWrapBudget = Math.max(64, room * totalLimit * 4);
	// Fast path for single huge streaming lines or small multi-line outputs.
	const headVisual: string[] = [];
	let truncated = row.clipped ?? false;
	let headPhysConsumed = 0;
	for (let i = 0; i < sourceLines.length && headVisual.length <= totalLimit; i++) {
		const line = sourceLines[i];
		const bounded = row.rail !== undefined && line.length > needsWrapBudget;
		if (bounded) truncated = true;
		const sample = bounded ? line.slice(0, needsWrapBudget).toWellFormed() : line;
		const parts = row.rail ? wrapTextWithAnsi(sample, room) : [sample];
		for (const part of parts) {
			headVisual.push(part);
			if (headVisual.length > totalLimit) break;
		}
		headPhysConsumed = i + 1;
	}
	if (!truncated && headVisual.length <= totalLimit && headPhysConsumed === sourceLines.length) {
		return headVisual.map((line) => formatLine(line, row.color, row.background));
	}
	const tailVisual: string[] = [];
	for (let i = sourceLines.length - 1; i >= 0 && tailVisual.length < tailLimit; i--) {
		const line = sourceLines[i];
		const bounded = row.rail !== undefined && line.length > needsWrapBudget;
		const sample = bounded ? line.slice(-needsWrapBudget).toWellFormed() : line;
		const parts = row.rail ? wrapTextWithAnsi(sample, room) : [sample];
		for (let j = parts.length - 1; j >= 0 && tailVisual.length < tailLimit; j--) {
			tailVisual.push(parts[j]);
		}
	}
	tailVisual.reverse();
	const out: string[] = [];
	for (const line of headVisual.slice(0, headLimit)) {
		out.push(formatLine(line, row.color, row.background));
	}
	out.push(formatLine(hint, "dim"));
	for (const line of tailVisual) {
		out.push(formatLine(line, row.color, row.background));
	}
	return out;
}

function drawBlock(row: Block, theme: Theme, width: number, rail: string, hint: string, fullscreen: boolean): string[] {
	if (row.header) {
		const room = width - visibleWidth(rail);
		if (room < 1) return [];
		const rendered = row.header.map((span) => {
			if (span.shell) return highlightCommand(span.text, span.shell, theme);
			return span.hex
				? fgSlot(theme, span.hex, span.color ?? "toolTitle", span.text, { bold: span.bold })
				: theme.style(span.text, { fg: span.color ?? "toolTitle", bold: span.bold });
		}).join("");
		return [rail + truncateToWidth(rendered, room)];
	}
	const room = width - visibleWidth(rail);
	if (room < 1) return [];
	if (row.headLines !== undefined && row.tailLines !== undefined) {
		return drawHeadTail(row, theme, room, rail, hint);
	}
	const rendered: string[] = [];
	const limit = row.lines ?? Infinity;
	function formatLine(text: string, color: ThemeColor, background?: ThemeBg): string {
		// Pi's truncation ellipsis adds a reset. Strip it before styling the whole row.
		const fit = stripTerminalSequences(truncateToWidth(text, room));
		return paintPanelLine(rail, theme.fg(color, fit), visibleWidth(fit), room, theme, background);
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
		if (row.diff) {
			const diffLine = drawDiffRow(line, theme, room, rail, fullscreen);
			if (diffLine !== undefined) {
				rendered.push(diffLine);
				continue;
			}
		}
		if (row.numbered) {
			const numLine = drawNumberedRow(line, theme, room, rail, row.color, row.background);
			if (numLine !== undefined) {
				rendered.push(numLine);
				continue;
			}
		}
		const color = row.diff ? diffColor(line, row.color) : row.color;
		let background = row.background;
		if (fullscreen && row.background) {
			if (color === "toolDiffAdded") background = "toolSuccessBg";
			if (color === "toolDiffRemoved") background = "toolErrorBg";
		}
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

export function toolRowLayout(width: number, fullscreen: boolean, pad: number, frame: string) {
	const desiredPad = fullscreen ? (frame ? 2 : 5) : pad;
	const padding = " ".repeat(Math.min(desiredPad, Math.max(0, width - 4)));
	const innerWidth = width - padding.length;
	const bar = innerWidth >= 4 ? frame : "";
	const gutter = bar ? `${bar}  ` : "";
	const afterGutter = innerWidth - visibleWidth(gutter);
	const desiredRight = fullscreen ? (frame ? 2 : 4) : 0;
	const bodyWidth = afterGutter - Math.min(desiredRight, Math.max(0, afterGutter - 1));
	return { prefix: padding + gutter, separator: bar ? padding + bar : "", bodyWidth };
}

class ToolRows implements Component {
	private width?: number;
	private rendered: string[] = [];
	private theme?: Theme;
	private blocks: Block[] = [];
	private pad = 0;
	private hint = "";
	private frame?: ThemeColor;
	private fullscreen = false;
	private separateResult = false;
	nativeBody?: NativeToolBody;
	private nativeBounds?: { x: number; y: number; width: number; height: number };
	private nativeLines?: readonly string[];

	update(
		theme: Theme,
		blocks: Block[],
		pad: number,
		hint: string,
		frame: ThemeColor | undefined,
		fullscreen: boolean,
		separateResult: boolean,
		nativeBody?: NativeToolBody,
	): this {
		const sameBlocks = this.blocks.length === blocks.length && blocks.every((value, index) => {
			const old = this.blocks[index];
			return value.native === old.native && value.text === old.text && value.lines === old.lines &&
				value.headLines === old.headLines && value.tailLines === old.tailLines &&
				value.color === old.color && value.rail === old.rail &&
				value.background === old.background && value.diff === old.diff &&
				value.numbered === old.numbered && value.shell === old.shell &&
				value.clipped === old.clipped && value.keepEnd === old.keepEnd &&
				headerEqual(value.header, old.header);
		});
		if (this.theme !== theme || this.pad !== pad || this.hint !== hint || this.frame !== frame ||
			this.fullscreen !== fullscreen || this.separateResult !== separateResult || !sameBlocks) {
			this.invalidate();
		}
		this.frame = frame;
		this.fullscreen = fullscreen;
		this.separateResult = separateResult;
		this.theme = theme;
		this.blocks = blocks;
		this.pad = pad;
		this.hint = hint;
		this.nativeBody = nativeBody;
		return this;
	}

	invalidate(): void {
		this.width = undefined;
		this.nativeBounds = undefined;
		this.nativeBody?.invalidate();
	}

	handleMouse(event: TuiMouseEvent) {
		const bounds = this.nativeBounds;
		if (!bounds) return undefined;
		const x = event.x - bounds.x;
		const y = event.y - bounds.y;
		if (x < 0 || x >= bounds.width || y < 0 || y >= bounds.height) return undefined;
		return this.nativeBody?.handleMouse({ ...event, x, y, width: bounds.width, height: bounds.height });
	}

	render(width: number): string[] {
		// Native controls can redraw on input without a tool update. Reuse the panel when their lines are unchanged.
		let updatedBody: readonly string[] | undefined;
		if (width === this.width) {
			if (!this.nativeBounds) return this.rendered;
			updatedBody = this.nativeBody?.render(this.nativeBounds.width);
			if (updatedBody === this.nativeLines) return this.rendered;
		}
		const theme = this.theme;
		if (!theme || width < 1) return [];
		const rendered: string[] = [];
		const frame = this.frame ? theme.fg(this.frame, "┃") : "";
		const { prefix, separator, bodyWidth } = toolRowLayout(width, this.fullscreen, this.pad, frame);
		if (this.fullscreen && this.separateResult && this.blocks.length) {
			rendered.push(separator);
		}
		this.nativeBounds = undefined;
		for (const row of this.blocks) {
			const rail = !this.fullscreen && row.rail && bodyWidth > 2 ? `${theme.fg(row.rail, "│")} ` : "";
			if (row.native) {
				const railWidth = visibleWidth(rail);
				const room = bodyWidth - railWidth;
				const lines = updatedBody ?? row.native.render(room);
				this.nativeLines = lines;
				this.nativeBounds = { x: visibleWidth(prefix) + railWidth, y: rendered.length, width: room, height: lines.length };
				for (const line of lines) {
					if (isInlineImageRow(line)) rendered.push(prefix + rail + line);
					else rendered.push(prefix + paintPanelLine(rail, theme.fg(row.color, line), visibleWidth(line) + railWidth, bodyWidth, theme, row.background));
				}
			} else {
				for (const line of drawBlock(row, theme, bodyWidth, rail, this.hint, this.fullscreen)) rendered.push(prefix + line);
			}
		}
		if (this.nativeBounds?.height === 0 && this.separateResult && rendered.length === 1 && rendered[0] === separator) rendered.pop();
		this.width = width;
		this.rendered = rendered;
		return rendered;
	}
}

function headerEqual(a?: readonly HeaderSpan[], b?: readonly HeaderSpan[]): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((s, i) =>
		s.text === b[i].text && s.color === b[i].color && s.hex === b[i].hex && s.bold === b[i].bold && s.shell === b[i].shell,
	);
}

function rows(
	theme: Theme,
	context: Context,
	blocks: Block[],
	fullscreen: boolean,
	hasRail: boolean,
	separateResult = false,
	frameColor = statusColor(context),
	nativeBody?: NativeToolBody,
): Component {
	const component = context.lastComponent instanceof ToolRows ? context.lastComponent : new ToolRows();
	const key = context.keyText("app.tools.expand");
	const frame = fullscreen && hasRail ? frameColor : undefined;
	return component.update(theme, blocks, context.outputPad, key ? `… more · ${key}` : "… more", frame, fullscreen, separateResult, nativeBody);
}

function renderNativeBody(context: Context, render: (context: Context) => Component): NativeToolBody | undefined {
	const previous = context.lastComponent instanceof ToolRows ? context.lastComponent.nativeBody : undefined;
	try {
		const component = render({ ...context, lastComponent: previous?.component });
		return previous?.component === component ? previous : new NativeToolBody(component);
	} catch {
		// Match Pi's native renderer fallback, using the Grok layout for the raw arguments or result.
		return undefined;
	}
}

const fileActions = new Map([
	["read", "Read"], ["edit", "Edit"], ["write", "Write"], ["ls", "List"], ["glob", "Find"], ["find", "Find"],
]);
const queryActions = new Map([
	["grep", "Search"], ["search", "Search"], ["web_search", "Search web"], ["web_fetch", "Fetch"],
	["fetch_content", "Fetch"], ["tool_search", "Find tools"],
]);
const commandShells = new Map<string, "bash" | "powershell">([
	["bash", "bash"], ["powershell", "powershell"], ["bg_run", "bash"],
]);
const agentActions = new Map([
	["Agent", "Agent"], ["SubagentWorkflow", "Agent workflow"],
	["get_subagent_result", "Get agent result"], ["steer_subagent", "Steer agent"],
]);
const executionTools = new Set([...commandShells.keys(), "bg_status", "bg_kill", ...agentActions.keys()]);

function hasEmptyShellPlaceholder(content: AgentToolResult<unknown>["content"]): boolean {
	return content.length === 1 && content[0].type === "text" && content[0].text === "(no output)";
}

// Pi exposes the actual stdout/stderr here, but only passes content and details to renderResult.
export function markEmptyShellOutput(event: ToolResultEvent) {
	if (event.parentToolCallId || event.isError || (event.toolName !== "bash" && event.toolName !== "powershell")) return;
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

function headline(name: string, args: Fields, cwd: string, isPartial = false): { text: string; verb: string; path?: string } {
	const description = singleLine(string(args.description)) || singleLine(string(args.summary));
	const path = pathLabel(string(args.path) || string(args.file_path), cwd);
	const note = description ? ` · ${description}` : "";
	const agentAction = agentActions.get(name);
	if (agentAction) {
		let verb = agentAction;
		let subjects: string[];
		if (name === "Agent") {
			if (args.resume) verb = "Resume agent";
			else if (args.schedule) verb = "Schedule agent";
			const target = string(args.resume) || [string(args.subagent_type), string(args.name)].filter(Boolean).join(" / ");
			subjects = [target, description || singleLine(string(args.prompt))];
		} else if (name === "SubagentWorkflow") {
			subjects = [string(args.scriptPath) || string(args.name), string(args.resumeFromRunId)];
		} else {
			subjects = [string(args.agent_id), name === "steer_subagent" ? singleLine(string(args.message)) : ""];
		}
		return { verb, text: [verb, ...subjects].filter(Boolean).join(" · ") };
	}
	const action = fileActions.get(name);
	if (action) {
		const range = name === "read" ? number(args.offset) : undefined;
		const limit = name === "read" ? number(args.limit) : undefined;
		const pattern = string(args.pattern);
		const start = range ?? 1;
		let lines = "";
		if (limit) lines = ` · lines ${start}–${start + limit - 1}`;
		else if (range) lines = ` · from line ${start}`;
		const text = [action, pattern, path].filter(Boolean).join(" ") + lines + note;
		return { text, verb: action, path: !pattern && path ? path : undefined };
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
			return { text: [search, pattern, scope && `in ${scope}`].filter(Boolean).join(" ") + note, verb: search };
		}
		return { text: [search, query, path].filter(Boolean).join(" ") + note, verb: search };
	}
	if (commandShells.has(name)) {
		const command = string(args.command);
		const firstLine = command.slice(0, TITLE_CHARS).trimStart().split(/\r?\n/, 1)[0];
		const summary = description || scriptHeader(command, false).summary || singleLine(firstLine) || "shell command";
		if (name === "bg_run") return { text: `Start in background · ${summary}`, verb: "Start in background" };
		const verb = isPartial ? "Run" : "Ran";
		return { text: `${verb} ${summary}`, verb };
	}
	if (name === "bg_status" || name === "bg_kill") {
		const id = string(args.id);
		if (name === "bg_status" && !id) return { text: "List background jobs", verb: "List" };
		const verb = name === "bg_status" ? "Check" : "Stop";
		const lines = name === "bg_status" ? number(args.lines) : undefined;
		const tail = lines === undefined ? "" : ` · last ${lines} ${lines === 1 ? "line" : "lines"}`;
		return { text: `${verb} background job ${id}`.trimEnd() + tail, verb };
	}
	if (name === "codemode") {
		const summary = description || scriptHeader(string(args.code), true).summary || "Run JavaScript";
		return { text: `Code Mode · ${summary}`, verb: "Code Mode" };
	}
	const subject = description || path || string(args.query) || string(args.url) || string(args.name) || string(args.command);
	const label = name.startsWith("mcp__") ? `MCP · ${name.slice(5).replace(/__/g, " / ")}` : name;
	return subject ? { text: `${label} · ${subject}`, verb: label } : { text: `Call ${label}`, verb: "Call" };
}

function buildCallHeader(name: string, args: Fields, theme: Theme, context: Context): HeaderSpan[] {
	const extra = grokExtra(theme);
	const info = headline(name, args, context.cwd, context.isPartial);
	const time = context.durationMs;
	const suffix = time !== undefined && (time >= 1000 || name === "codemode") ? `  ·  ${duration(time)}` : "";

	const text = singleLine(info.text);
	const verb = info.verb;
	if (executionTools.has(name)) {
		const diamondColor = statusColor(context);
		return [
			{ text: context.isPartial ? "◇ " : "◆ ", color: diamondColor },
			{ text: verb, color: "toolTitle", bold: true },
			{ text: text.slice(verb.length) + suffix, color: "toolTitle" },
		];
	}

	const isCollapsedMuted = !context.expanded && !context.isPartial && !context.isError && (name === "read" || name === "write");
	const glyph = context.isPartial ? "◇ " : "◆ ";

	if (isCollapsedMuted) {
		return [
			{ text: glyph, color: "muted" },
			{ text: verb, color: "muted", bold: true },
			{ text: text.slice(verb.length) + suffix, color: "muted" },
		];
	}

	const diamondSpan: HeaderSpan = context.isError
		? { text: glyph, color: "error" }
		: context.isPartial
			? { text: glyph, color: "accent" }
			: { text: glyph, color: "muted", hex: extra?.accentTool };

	const verbColor: ThemeColor = context.isError ? "error" : "toolTitle";
	const rest = text.slice(verb.length);
	const spans: HeaderSpan[] = [
		diamondSpan,
		{ text: verb, color: verbColor, bold: true },
	];

	if (info.path && !context.isError && rest.startsWith(` ${info.path}`)) {
		spans.push({ text: " ", color: "toolTitle" });
		spans.push({ text: info.path, color: "toolTitle", hex: extra?.path });
		const tail = rest.slice(1 + info.path.length) + suffix;
		if (tail) spans.push({ text: tail, color: "muted" });
	} else {
		if (rest + suffix) spans.push({ text: rest + suffix, color: verbColor });
	}
	return spans;
}

function getText(content: AgentToolResult<unknown>["content"], name: string, maxChars: number, keepEnd: boolean, headTail = false) {
	if (headTail && maxChars > 0) {
		const rawAll = content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
		const totalImages = content.filter((item) => item.type === "image").length;
		if (rawAll.length > maxChars * 2) {
			const head = rawAll.slice(0, maxChars).toWellFormed();
			const tail = rawAll.slice(-maxChars).toWellFormed();
			return { text: `${head}\n${tail}`, images: totalImages, clipped: true };
		}
		return { text: rawAll, images: totalImages, clipped: false };
	}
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
	const blocks = [preview(lines.join("\n"), "toolOutput", undefined, { background, numbered: true })];
	if (footer) blocks.push(preview(footer, "toolOutput"));
	return blocks;
}

const agentStatuses = new Map<string, readonly [string, ThemeColor]>([
	["queued", ["Queued", "muted"]], ["running", ["Running", "accent"]], ["background", ["Background agent", "accent"]],
	["completed", ["Completed", "success"]], ["steered", ["Wrapped up at turn limit", "warning"]],
	["aborted", ["Aborted at turn limit", "warning"]], ["stopped", ["Stopped", "muted"]], ["error", ["Failed", "error"]],
]);

function agentStatusBlock(details: Fields, expanded: boolean): Block | undefined {
	const status = string(details.status);
	const outcome = agentStatuses.get(status);
	if (!outcome) return undefined;
	const subject = status === "error" ? details.error : status === "running" ? details.activity : details.agentId;
	const parts = [outcome[0], string(subject), string(details.modelName)];
	if (expanded) {
		if (Array.isArray(details.tags)) parts.push(...details.tags.filter(tag => typeof tag === "string"));
		const turns = number(details.turnCount);
		const limit = number(details.maxTurns);
		if (turns !== undefined) parts.push(`${turns}${limit === undefined ? "" : `/${limit}`} turns`);
	}
	return preview(parts.map(singleLine).filter(Boolean).join(" · "), outcome[1], expanded ? undefined : 2);
}

const CALL_STATUS: ReadonlyMap<string, readonly [string, ThemeColor]> = new Map([
	["running", ["…", "accent"]], ["error", ["×", "error"]],
	["cancelled", ["⊘", "dim"]], ["ok", ["✓", "toolOutput"]],
]);

type ChildHeadline = {
	verb: string;
	rest: string;
	shell?: "bash" | "powershell";
	command?: string;
};

function stripShellSummary(rawCommand: string): string {
	const stripped = scriptHeader(rawCommand.replace(/^(?:[ \t]*\r?\n)+/, ""), false).rest;
	return singleLine(stripped);
}

function childHeadline(name: string, raw: unknown, cwd: string): ChildHeadline {
	const shell = commandShells.get(name);
	const shellVerb = name === "bg_run" ? "Start in background" : "Shell";
	if (typeof raw === "string" && raw && !raw.trimStart().startsWith("{")) {
		if (shell) {
			return { verb: shellVerb, rest: "", shell, command: stripShellSummary(raw) };
		}
		return { verb: name, rest: ` · ${singleLine(raw)}` };
	}
	let parsed = raw;
	if (typeof raw === "string" && raw) {
		// Pi persists a bounded JSON preview that can end in the middle of a value.
		parsed = parseStreamingJson(raw.slice(0, PREVIEW_CHARS));
	}
	const argFields = fields(parsed);
	if (shell) {
		return { verb: shellVerb, rest: "", shell, command: stripShellSummary(string(argFields.command)) };
	}
	const info = headline(name, argFields, cwd);
	const text = singleLine(info.text);
	return { verb: info.verb, rest: text.slice(info.verb.length) };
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
		const info = childHeadline(name, call.args, cwd);
		const spans: HeaderSpan[] = [
			{ text: `${marker} `, color },
			{ text: info.verb, color, bold: true },
		];
		if (info.command) {
			spans.push({ text: " · ", color });
			spans.push(
				info.shell && color !== "dim"
					? { text: info.command, color, shell: info.shell }
					: { text: info.command, color },
			);
		} else if (info.rest) {
			spans.push({ text: info.rest, color });
		}
		if (suffix) {
			spans.push({ text: `  ${suffix}`, color });
		}
		blocks.push(block(spans.map((span) => span.text).join(""), color, { header: spans, rail: "borderMuted", lines: 1 }));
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

function renderers(name: string, fullscreen: () => boolean, native?: ToolRenderers): ToolRenderers {
	const shell = commandShells.get(name);
	const executionStyle = executionTools.has(name);
	const hasRail = executionStyle || name === "codemode";
	const agent = name === "Agent" || name === "SubagentWorkflow";
	const { renderCall: nativeCall, renderResult: nativeResult } = native ?? {};
	return {
		renderShell: "self",
		renderCall(value: unknown, theme, context: Context) {
			const args = fields(value);
			const body = nativeCall && renderNativeBody(context, ctx => nativeCall(value, theme, ctx));
			// Custom call renderers control which arguments are safe to display.
			const header = buildCallHeader(name, body ? {} : args, theme, context);
			const blocks = [block(header.map((s) => s.text).join(""), "toolTitle", { header })];
			if (body) {
				blocks.push(block("", "toolOutput", { native: body, rail: "borderMuted" }));
			} else if (shell && args.command) {
				const command = string(args.command);
				blocks.push(preview(context.expanded ? command : scriptHeader(command, false).rest, "mdCode", context.expanded ? undefined : 2, {
					rail: statusColor(context), shell,
				}));
				if (name === "bg_run" && context.expanded) {
					if (string(args.cwd)) blocks.push(preview(`Working directory · ${args.cwd}`, "muted"));
					if (string(args.wake_on)) blocks.push(preview(`Wake on · ${args.wake_on}`, "muted"));
				}
			} else if (context.expanded && agentActions.has(name)) {
				const { prompt, message, script, ...options } = args;
				const body = string(prompt) || string(message) || string(script);
				if (body) blocks.push(preview(body, script ? "mdCode" : "toolOutput"));
				if (Object.keys(options).length) blocks.push(preview(JSON.stringify(options, null, 2), "muted"));
			} else if (context.expanded) {
				const code = name === "codemode" ? string(args.code) : string(args.content);
				if ((name === "codemode" || name === "write") && code) {
					blocks.push(preview(code, "mdCode"));
				} else if (!fileActions.has(name) && Object.keys(args).length) {
					blocks.push(preview(JSON.stringify(args, null, 2), "muted"));
				}
			}
			return rows(theme, context, blocks, fullscreen(), hasRail, false, statusColor(context), body);
		},
		renderResult(result, { expanded, isPartial }, theme, context: Context) {
			const details = fields(result.details);
			const framed = fullscreen();
			const status = name === "Agent" ? string(details.status) : "";
			const failed = context.isError || status === "error";
			const color: ThemeColor = failed ? "error" : "toolOutput";
			const background = framed && !(executionStyle && failed) ? "toolPendingBg" : undefined;
			// Only the provider can draw its live workflow tree and foreground handoff hint.
			const liveAgent = !failed && (status === "running" || (name === "SubagentWorkflow" && string(details.taskId)));
			const body = nativeResult && (!agent || liveAgent) &&
				renderNativeBody(context, ctx => nativeResult(result, { expanded, isPartial }, theme, ctx));
			if (body) {
				const railColor = statusColor(context);
				const blocks = [block("", color, { native: body, rail: agent ? railColor : "borderMuted", background })];
				return rows(theme, context, blocks, framed, hasRail, true, railColor, body);
			}
			const blocks = name === "codemode" ? codemodeCalls(details, expanded, isPartial, context.cwd, background) : [];
			const callBlockCount = blocks.length;
			const summary = name === "Agent" && !context.isError ? agentStatusBlock(details, expanded) : undefined;
			if (summary) blocks.push(summary);
			const hiddenRead = name === "read" && !context.isError && !expanded;
			const emptyShell = framed && details.grokEmptyShellOutput === true && shell && hasEmptyShellPlaceholder(result.content);
			const startedId = name === "bg_run" && !expanded && !isPartial && !context.isError ? string(details.id) : "";
			const compactLaunch = status === "background" && string(details.agentId) && !expanded && !isPartial && !failed;
			const hideOutput = compactLaunch || emptyShell || hiddenRead || (name === "codemode" && isPartial);
			const useHeadTail = executionStyle && !expanded && !failed;
			const keepEnd = !expanded && !useHeadTail && (executionStyle || failed);
			let maxChars = expanded ? Infinity : PREVIEW_CHARS;
			if (hideOutput) maxChars = 0;
			const output = getText(result.content, name, maxChars, keepEnd, useHeadTail);
			const diff = name === "edit" ? string(details.diff) : "";
			if (startedId) {
				blocks.push(preview(`Started ${singleLine(startedId)}`, color, 1, { rail: statusColor(context), background }));
			} else if (diff && !context.isError) {
				blocks.push(preview(diff, "toolDiffContext", expanded ? undefined : 7, { diff: true, background }));
				if (expanded && output.text && output.text !== diff) blocks.push(preview(output.text, color, undefined, { background }));
			} else if (name === "read" && expanded && !context.isError && !output.images && output.text) {
				blocks.push(...readOutput(output.text, fields(context.args), details, background));
			} else if (output.text.trimEnd()) {
				const lines = failed ? 4 : 5;
				const style: Pick<Block, "rail" | "background" | "headLines" | "tailLines"> = { background };
				if (executionStyle) style.rail = failed ? "error" : statusColor(context);
				if (useHeadTail) {
					style.headLines = 2;
					style.tailLines = 3;
				}
				if (name === "read" && !context.isError && output.images && output.text.startsWith("Read image file [image/")) {
					style.background = undefined;
				}
				const body = preview(
					output.text.replace(/\r?\n$/, ""),
					color,
					expanded || useHeadTail ? undefined : lines,
					style,
				);
				if (body.text.trimEnd()) blocks.push({ ...body, clipped: body.clipped || output.clipped, keepEnd });
			}
			if (output.images) {
				blocks.push(block(`${output.images} ${output.images === 1 ? "image" : "images"}`, "dim"));
			}
			if (callBlockCount > 0 && blocks.length > callBlockCount) blocks.splice(callBlockCount, 0, block(""));
			const unsupported = singleLine(string(details.imageUnsupportedByModel));
			if (unsupported) blocks.push(preview(`${unsupported} received an image placeholder`, "warning"));
			const full = string(details.fullOutputPath);
			const saveError = string(details.fullOutputError);
			if (full) blocks.push(preview(`Full output · ${full}`, "warning"));
			if (saveError) blocks.push(preview(`Could not save full output · ${saveError}`, "error", expanded ? undefined : 2));
			if (fields(details.truncation).truncated) {
				blocks.push(block("Output truncated by tool", "warning", { rail: "borderMuted" }));
			}
			return rows(theme, context, blocks, framed, hasRail, true, summary?.color ?? statusColor(context));
		},
	};
}

const styledPiTools = new Set(["read", "edit", "write", "ls", "find", "grep", "codemode", ...executionTools]);

export function resolveToolRenderer(name: string, next: Parameters<ToolRendererResolver>[1], fullscreen = () => true): ToolRenderers {
	if (name === "Agent" || name === "SubagentWorkflow") return renderers(name, fullscreen, { renderResult: next()?.renderResult });
	if (styledPiTools.has(name)) return renderers(name, fullscreen);
	return renderers(name, fullscreen, next());
}
