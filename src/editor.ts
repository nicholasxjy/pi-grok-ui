import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, Container, CURSOR_MARKER, renderFakeCursor, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AutocompleteItem, AutocompleteProvider, Component, EditorTheme, SelectList, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { fgAnsiFor, hasBg } from "./palette.ts";
import { inlineSkillPrefix } from "./skill-commands.ts";
import { singleLine } from "./tools.ts";

const FRAME_MARGIN = "  ";
const FRAME_TEXT_COLUMN = 4;
const FRAME_CHROME = FRAME_TEXT_COLUMN + FRAME_MARGIN.length;
const MIN_FRAME_WIDTH = 14;
const MIN_EDITOR_CONTENT_WIDTH = 4;
const COMMAND_MENU_LIMIT = 8;
const ACTIVITY_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const cursorAtEnd = renderFakeCursor(" ");
const [fakeCursorStart, fakeCursorEnd] = cursorAtEnd.split(" ");
const focusedFakeCursorStart = CURSOR_MARKER + fakeCursorStart;
// Locate Pi's bottom border in the temporary render before moving its menu.
const BOTTOM_BORDER = "\x1b_pi-slate:bottom\x07";

type Row = { text: string; nativeRow?: number };
type ChildLines = { width: number; children: readonly Component[]; lines: readonly string[] };
type DraftHighlight = { start: number; end: number; fg: string };
type VisualLine = { logicalLine: number; startCol: number; length: number };
type NativeEditorState = {
	readonly lastWidth: number;
	readonly scrollOffset: number;
	readonly autocompleteList?: Pick<SelectList, "getSelectedItem">;
	buildVisualLineMap?(width: number): readonly VisualLine[];
	tryTriggerAutocomplete?(): void;
};

type PopupKind = "command" | "file" | "arg";
type PopupState = { items: readonly AutocompleteItem[]; kind: PopupKind; query: string };

function cachedContainerHeight(component: Component, width: number): number | undefined {
	if (!(component instanceof Container)) return undefined;
	const cached = (component as unknown as { childLines?: ChildLines }).childLines;
	if (cached?.width !== width || cached.children.length !== component.children.length) return undefined;
	if (component.children.some((child, index) => child !== cached.children[index])) return undefined;
	return cached.lines.length;
}

function sgrResetsForegroundSpan(line: string, start: number, end: number): boolean {
	if (start === end) return true;
	let resets = false;
	let i = start;
	while (i <= end) {
		let num = 0;
		let hasDigit = false;
		let colon = false;
		while (i < end) {
			const c = line.charCodeAt(i);
			if (c === 59 /* ; */) break;
			if (c === 58 /* : */) {
				colon = true;
				break;
			}
			if (c >= 48 && c <= 57) {
				num = num * 10 + (c - 48);
				hasDigit = true;
			} else {
				num = -1;
			}
			i++;
		}
		const code = !hasDigit && !colon ? 0 : num;
		if (colon) {
			if (code === 38) resets = false;
			while (i < end && line.charCodeAt(i) !== 59) i++;
		} else if (code === 0 || code === 39) {
			resets = true;
		} else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
			resets = false;
		} else if (code === 38 || code === 48) {
			if (i < end && line.charCodeAt(i) === 59) {
				let j = i + 1;
				let kind = 0;
				let hasKind = false;
				while (j < end) {
					const c = line.charCodeAt(j);
					if (c === 59) break;
					if (c >= 48 && c <= 57) {
						kind = kind * 10 + (c - 48);
						hasKind = true;
					} else {
						kind = -1;
					}
					j++;
				}
				if (hasKind && (kind === 2 || kind === 5)) {
					if (code === 38) resets = false;
					let skip = kind === 2 ? 3 : 1;
					i = j;
					while (skip > 0 && i < end) {
						if (line.charCodeAt(i) === 59) {
							i++;
							while (i < end && line.charCodeAt(i) !== 59) i++;
							skip--;
						} else {
							break;
						}
					}
				}
			}
		}
		if (i >= end) break;
		i++;
	}
	return resets;
}

function paintDefaultFg(line: string, fgAnsi: string): string {
	if (!fgAnsi || fgAnsi === "\x1b[39m" || !line) return line;
	const len = line.length;
	let out = fgAnsi;
	let flushStart = 0;
	let i = 0;
	while (i < len) {
		const esc = line.indexOf("\x1b", i);
		if (esc < 0) break;
		const next = line.charCodeAt(esc + 1);
		if (next === 91 /* [ */) {
			let j = esc + 2;
			while (j < len && !(line.charCodeAt(j) >= 0x40 && line.charCodeAt(j) <= 0x7e)) j++;
			if (j >= len) break;
			if (line.charCodeAt(j) === 109 /* m */ && sgrResetsForegroundSpan(line, esc + 2, j)) {
				out += line.slice(flushStart, j + 1);
				if (j + 1 < len) out += fgAnsi;
				flushStart = j + 1;
			}
			i = j + 1;
		} else if (next === 93 /* ] */ || next === 95 /* _ */ || next === 80 /* P */) {
			const bel = line.indexOf("\x07", esc + 2);
			const st = line.indexOf("\x1b\\", esc + 2);
			if (bel !== -1 && (st === -1 || bel < st)) i = bel + 1;
			else if (st !== -1) i = st + 2;
			else break;
		} else {
			i = esc + 2;
		}
	}
	out += line.slice(flushStart);
	return `${out}\x1b[39m`;
}

// Pi renders the original UTF-16 slice with left padding and cursor markers.
// Keep the hardware marker and fake cursor start adjacent for TUI cursor resolution.
function paintDraftHighlights(line: string, row: VisualLine, padding: number, highlights: readonly DraftHighlight[]): string {
	const cursorStart = line.indexOf(focusedFakeCursorStart);
	const cursorEnd = cursorStart < 0 ? -1 : line.indexOf(fakeCursorEnd, cursorStart + focusedFakeCursorStart.length);
	const renderIndex = (col: number) => {
		const offset = padding + col - row.startCol;
		if (cursorEnd < 0 || offset <= cursorStart) return offset;
		const shifted = offset + focusedFakeCursorStart.length;
		return shifted + (shifted >= cursorEnd ? fakeCursorEnd.length : 0);
	};
	let text = "";
	let previous = 0;
	for (const highlight of highlights) {
		const start = Math.max(row.startCol, highlight.start);
		const end = Math.min(row.startCol + row.length, highlight.end);
		if (start >= end) continue;
		const from = renderIndex(start);
		const to = renderIndex(end);
		text += line.slice(previous, from) + highlight.fg + line.slice(from, to) + "\x1b[39m";
		previous = to;
	}
	return text + line.slice(previous);
}

function wrapPlainLines(text: string, maxWidth: number, maxLines: number): string[] {
	const clean = singleLine(text).trim();
	if (!clean || maxWidth < 1 || maxLines < 1) return [];
	const words = clean.split(/\s+/);
	const lines: string[] = [];
	let current = "";
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		if (!current) {
			if (visibleWidth(word) <= maxWidth) {
				current = word;
			} else {
				if (lines.length + 1 >= maxLines) {
					lines.push(truncateToWidth(words.slice(i).join(" "), maxWidth, "…"));
					return lines;
				}
				const head = truncateToWidth(word, maxWidth, "");
				if (!head) {
					lines.push(truncateToWidth(words.slice(i).join(" "), maxWidth, "…"));
					return lines;
				}
				lines.push(head);
				words.splice(i + 1, 0, word.slice(head.length));
			}
			continue;
		}
		const next = `${current} ${word}`;
		if (visibleWidth(next) <= maxWidth) {
			current = next;
		} else if (lines.length + 1 < maxLines) {
			lines.push(current);
			current = "";
			i--;
		} else {
			lines.push(truncateToWidth(`${current} ${words.slice(i).join(" ")}`, maxWidth, "…"));
			return lines;
		}
	}
	if (current) lines.push(truncateToWidth(current, maxWidth, "…"));
	return lines;
}

function commandLabel(label: string): string {
	return label.startsWith("/") ? label : `/${label}`;
}

function slashTokenAtEnd(text: string): string | undefined {
	return /(?:^|\s)(\/[^/\s]*)$/u.exec(text)?.[1];
}

function findMatchedRanges(label: string, query: string, minStart: number): Array<[number, number]> | undefined {
	if (!query || minStart >= label.length) return undefined;
	const hay = label.slice(minStart).toLowerCase();
	const needle = query.toLowerCase();
	const subIdx = hay.indexOf(needle);
	if (subIdx >= 0) return [[minStart + subIdx, minStart + subIdx + needle.length]];
	const ranges: Array<[number, number]> = [];
	let pos = 0;
	for (let i = 0; i < needle.length; i++) {
		const idx = hay.indexOf(needle[i], pos);
		if (idx < 0) return undefined;
		const abs = minStart + idx;
		const last = ranges.at(-1);
		if (last && last[1] === abs) last[1] = abs + 1;
		else ranges.push([abs, abs + 1]);
		pos = idx + 1;
	}
	return ranges.length ? ranges : undefined;
}

function styleMatchedLabel(
	prefix: string,
	label: string,
	query: string,
	minStart: number,
	theme: Theme,
	matchFg: string,
	rowBg: "selectedBg" | "userMessageBg" | undefined,
	selected: boolean,
	splitArgPlaceholder = false,
): string {
	const argAt = splitArgPlaceholder ? label.indexOf(" <") : -1;
	const head = argAt > 0 ? label.slice(0, argAt) : label;
	const arg = argAt > 0 ? label.slice(argAt) : "";
	const prefixStyled = theme.style(prefix, { fg: selected ? "accent" : "text", bg: rowBg, bold: selected });
	const ranges = findMatchedRanges(head, query, minStart);
	let headStyled: string;
	if (!ranges) {
		headStyled = theme.style(head, { fg: "text", bg: rowBg, bold: selected });
	} else {
		const bgAnsi = rowBg ? theme.getBgAnsi(rowBg) : "";
		const baseFg = theme.getFgAnsi("text");
		const boldOn = selected ? "\x1b[1m" : "";
		const boldOff = selected ? "\x1b[22m" : "";
		const bgOff = bgAnsi ? "\x1b[49m" : "";
		let out = "";
		let cursor = 0;
		for (const [start, end] of ranges) {
			if (start > cursor) out += `${bgAnsi}${baseFg}${boldOn}${head.slice(cursor, start)}`;
			out += `${bgAnsi}${matchFg}${boldOn}${head.slice(start, end)}`;
			cursor = end;
		}
		if (cursor < head.length) out += `${bgAnsi}${baseFg}${boldOn}${head.slice(cursor)}`;
		headStyled = `${out}${boldOff}\x1b[39m${bgOff}`;
	}
	const argStyled = arg ? theme.style(arg, { fg: "muted", bg: rowBg }) : "";
	return prefixStyled + headStyled + argStyled;
}

function commandMenuHint(keys: KeybindingsManager, width: number): string {
	const up = keys.getKeys("tui.select.up")[0];
	const down = keys.getKeys("tui.select.down")[0];
	const confirm = keys.getKeys("tui.select.confirm")[0];
	const cancel = keys.getKeys("tui.select.cancel")[0];
	const separator = " · ";
	const hints: string[] = [];
	for (const hint of [confirm && `${confirm} confirm`, cancel && `${cancel === "escape" ? "esc" : cancel} cancel`]) {
		if (hint && visibleWidth([...hints, hint].join(separator)) <= width) hints.push(hint);
	}
	if (up && down) {
		const navigate = `${up === "up" ? "↑" : up}/${down === "down" ? "↓" : down} navigate`;
		if (visibleWidth([navigate, ...hints].join(separator)) <= width) hints.unshift(navigate);
	}
	return hints.join(separator);
}

/**
 * Open-sides hairline editorial editor aligned to the 2-column transcript grid.
 * Preserves Pi's cursor markers, IME composition, autocomplete popup, and keybindings.
 */
export class SlateEditor extends CustomEditor {
	private readonly activeTheme: () => Theme;
	private readonly handleWelcomeInput?: (data: string) => boolean;
	private readonly onDraftInput?: (editor: SlateEditor) => void;
	private readonly isWelcomeSelected?: () => boolean;
	private readonly clearWelcomeSelection?: () => void;
	private readonly getSkillTokens?: () => ReadonlySet<string>;
	private readonly getSkillHint?: (token: string) => string | undefined;
	private readonly hostKeys: KeybindingsManager;
	private thinkingSince?: number;
	private activityLabel?: string;
	private activitySince?: number;
	private indicator?: Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];
	private readonly nativeScroll: { text?: string };
	private configuredPaddingX = super.getPaddingX();
	private readonly defaultAutocompleteLimit = this.getAutocompleteMaxVisible();
	private nativeAutocompleteLimit = this.defaultAutocompleteLimit;
	private popupState: PopupState | undefined;
	private fileTotal?: number;
	private bottomBorder = "";
	private hasHiddenLinesBelow = false;
	private rows: Row[] = [];
	private framed = false;
	private bashPrompt = false;
	private textColumn = 0;
	private nativeWidth = 0;
	private frameTopRow = 0;
	private measuredDockHeight?: number;

	constructor(
		tui: TUI, editorTheme: EditorTheme, keybindings: KeybindingsManager,
		activeTheme: () => Theme,
		handleWelcomeInput?: (data: string) => boolean, onDraftInput?: (editor: SlateEditor) => void,
		isWelcomeSelected?: () => boolean, clearWelcomeSelection?: () => void,
		getSkillTokens?: () => ReadonlySet<string>,
		getSkillHint?: (token: string) => string | undefined,
	) {
		const nativeScroll: { text?: string } = {};
		super(tui, {
			...editorTheme,
			selectList: {
				...editorTheme.selectList,
				scrollInfo: (text) => {
					nativeScroll.text = text;
					return editorTheme.selectList.scrollInfo(text);
				},
			},
		}, keybindings, { embedWorkingStatus: true });
		this.activeTheme = activeTheme;
		this.handleWelcomeInput = handleWelcomeInput;
		this.onDraftInput = onDraftInput;
		this.isWelcomeSelected = isWelcomeSelected;
		this.clearWelcomeSelection = clearWelcomeSelection;
		this.getSkillTokens = getSkillTokens;
		this.getSkillHint = getSkillHint;
		this.hostKeys = keybindings;
		this.nativeScroll = nativeScroll;
	}

	override setWorkingStatusIndicator(indicator: Parameters<CustomEditor["setWorkingStatusIndicator"]>[0]): void {
		this.indicator = indicator;
		super.setWorkingStatusIndicator(this.thinkingSince !== undefined && indicator?.kind === "working" ? undefined : indicator);
	}

	setThinkingSince(start?: number): void {
		this.thinkingSince = start;
		this.setWorkingStatusIndicator(this.indicator);
	}

	setActivity(label?: string, since?: number): void {
		const nextSince = label ? since : undefined;
		if (this.activityLabel === label && this.activitySince === nextSince) return;
		this.activityLabel = label;
		this.activitySince = nextSince;
		this.tui.requestRender();
	}

	override handleInput(data: string): void {
		if (!this.isShowingAutocomplete() && this.handleWelcomeInput?.(data)) return;
		if (this.isWelcomeSelected?.()) this.clearWelcomeSelection?.();
		const previous = !this.isShowingAutocomplete() && this.getSkillTokens?.().size ? this.getCursor() : undefined;
		super.handleInput(data);
		if (previous && !this.isShowingAutocomplete()) {
			const { line, col } = this.getCursor();
			// Pi triggers slash completion on the first command. Ask its provider about inline tokens too.
			if ((line !== previous.line || col !== previous.col) && inlineSkillPrefix(this.getLines(), line, col) &&
				!this.getText().trimStart().startsWith("!")) {
				(this as unknown as NativeEditorState).tryTriggerAutocomplete?.();
			}
		}
		this.onDraftInput?.(this);
	}

	protected override confirmAutocomplete(): "none" | "applied" | "submit" {
		const native = this as unknown as NativeEditorState;
		const selected = this.popupState?.kind === "command" && native.autocompleteList?.getSelectedItem();
		const token = selected ? commandLabel(selected.value) : undefined;
		let partialSkill = false;
		if (token && this.getSkillTokens?.().has(token)) {
			const { line, col } = this.getCursor();
			const lines = this.getLines();
			const before = (lines[line] ?? "").slice(0, col);
			partialSkill = slashTokenAtEnd(before) !== token;
			if (!partialSkill && inlineSkillPrefix(lines, line, col)) {
				return "submit"; // Leave exact inline mentions as typed.
			}
		}
		const result = super.confirmAutocomplete();
		if (result === "submit" && partialSkill) {
			this.onChange?.(this.getText());
			return "applied";
		}
		return result;
	}

	override setText(text: string): void {
		super.setText(text);
		if (text) this.onDraftInput?.(this);
	}

	override insertTextAtCursor(text: string): void {
		super.insertTextAtCursor(text);
		if (text) this.onDraftInput?.(this);
	}

	override getPaddingX(): number {
		return this.configuredPaddingX;
	}

	override setPaddingX(padding: number): void {
		const configured = Number.isFinite(padding) ? Math.max(0, Math.floor(padding)) : 0;
		if (configured === this.configuredPaddingX) return;
		this.configuredPaddingX = configured;
		this.tui.requestRender();
	}

	override setAutocompleteMaxVisible(maxVisible: number): void {
		super.setAutocompleteMaxVisible(maxVisible);
		this.nativeAutocompleteLimit = this.getAutocompleteMaxVisible();
	}

	override setAutocompleteProvider(provider: AutocompleteProvider): void {
		this.popupState = undefined;
		this.fileTotal = undefined;
		super.setAutocompleteProvider({
			triggerCharacters: provider.triggerCharacters,
			shouldTriggerFileCompletion: (...args) => provider.shouldTriggerFileCompletion?.(...args) ?? true,
			applyCompletion: (...args) => provider.applyCompletion(...args),
			getSuggestions: async (lines, line, col, options) => {
				const draft = lines.join("\n");
				const draftLine = lines[line] ?? "";
				const beforeCursor = draftLine.slice(0, col).trimStart();
				const suggestions = await provider.getSuggestions(lines, line, col, options);
				const cursor = this.getCursor();
				if (options.signal.aborted || cursor.line !== line || cursor.col !== col || draft !== this.getText()) {
					return suggestions;
				}
				if (suggestions?.items?.length) {
					const isLeadingCommand = !options.force && line === 0 &&
						slashTokenAtEnd(beforeCursor) === beforeCursor && suggestions.prefix === beforeCursor;
					const skillTokens = this.getSkillTokens?.();
					const isInlineSkill = inlineSkillPrefix(lines, line, col) === suggestions.prefix &&
						suggestions.items.every(item => !item.value.startsWith("/") && skillTokens?.has(`/${item.value}`));
					const kind: PopupKind = isLeadingCommand || isInlineSkill ? "command" : suggestions.prefix.startsWith("@") ? "file" : "arg";
					const query = kind === "command" || kind === "file" ? suggestions.prefix.slice(1) : suggestions.prefix;
					if (kind === "file") {
						if (query === "") this.fileTotal = suggestions.items.length;
					} else {
						this.fileTotal = undefined;
					}
					this.popupState = { items: suggestions.items, kind, query };
					const commandLimit = this.nativeAutocompleteLimit === this.defaultAutocompleteLimit
						? COMMAND_MENU_LIMIT : Math.min(this.nativeAutocompleteLimit, COMMAND_MENU_LIMIT);
					super.setAutocompleteMaxVisible(commandLimit);
				} else {
					this.popupState = undefined;
					this.fileTotal = undefined;
					super.setAutocompleteMaxVisible(this.nativeAutocompleteLimit);
				}
				return suggestions;
			},
		});
	}

	isShowingCommandMenu(): boolean {
		return this.isShowingAutocomplete() && Boolean(this.popupState?.items.length);
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		this.hasHiddenLinesBelow = hiddenLineCount > 0;
		this.bottomBorder = super.renderBottomBorder(width, hiddenLineCount);
		return BOTTOM_BORDER;
	}

	override render(width: number): string[] {
		const padding = this.configuredPaddingX;
		const minEditorWidth = MIN_EDITOR_CONTENT_WIDTH + (padding ? 2 * padding : 1);
		this.framed = this.tui.mode === "fullscreen" && width >= Math.max(MIN_FRAME_WIDTH, FRAME_CHROME + minEditorWidth);
		const trimmed = this.getText().trimStart();
		this.bashPrompt = this.framed && trimmed.startsWith("!");
		const regularInset = width >= minEditorWidth + 2 ? 2 : 0;
		this.textColumn = this.framed ? FRAME_TEXT_COLUMN : regularInset;
		this.nativeWidth = width - (this.framed ? this.textColumn + FRAME_MARGIN.length : this.textColumn);
		this.frameTopRow = 0;
		const composerFocused = this.focused && !this.isWelcomeSelected?.();
		const { thinkingSince, indicator } = this;
		const showThinkingStatus = thinkingSince !== undefined && indicator?.kind === "working" && width >= 12;
		const statusRows = showThinkingStatus && !this.framed ? 1 : 0;
		if (this.nativeWidth > MIN_EDITOR_CONTENT_WIDTH) {
			const effectivePadding = Math.min(padding, Math.floor((this.nativeWidth - MIN_EDITOR_CONTENT_WIDTH) / 2));
			super.setPaddingX(effectivePadding);
			this.rows = this.renderEditor(width, composerFocused, statusRows, showThinkingStatus);
		} else {
			this.rows = width > 0 ? [{ text: `${composerFocused ? CURSOR_MARKER : ""}❯` }] : [];
		}
		if (showThinkingStatus && !this.framed) {
			const seconds = (performance.now() - thinkingSince!) / 1000;
			const elapsed = seconds < 10 ? seconds.toFixed(1) : Math.floor(seconds);
			const label = indicator!.renderInBorder(width - 4) + this.activeTheme().fg("dim", ` ${elapsed}s`);
			const status = { text: truncateToWidth(label, width) };
			this.rows.unshift(status);
			this.frameTopRow += 1;
		}
		return this.rows.map((row) => row.text);
	}

	private fullscreenEditorHeight(width: number): number {
		const height = this.tui.terminal.rows;
		const sameHeight = height === this.measuredDockHeight;
		this.measuredDockHeight = height;
		const dock = this.tui.children?.slice(1);
		const editor = dock?.find(component => component instanceof Container && component.children.includes(this));
		let otherRows = 2;
		if (editor && dock) {
			otherRows = 0;
			for (const component of dock) {
				if (component === editor) continue;
				const cachedRows = sameHeight ? cachedContainerHeight(component, width) : undefined;
				otherRows += cachedRows ?? component.render(width).length;
			}
		}
		// Topbar was eliminated; leave at least one transcript row above the dock.
		return Math.max(3, height - 1 - otherRows);
	}

	private renderTopHairline(
		ruleWidth: number,
		frameBorder: (text: string) => string,
		theme: Theme,
		showThinkingStatus: boolean,
	): string {
		if (showThinkingStatus && this.thinkingSince !== undefined && this.indicator) {
			const seconds = (performance.now() - this.thinkingSince) / 1000;
			const elapsed = seconds < 10 ? seconds.toFixed(1) : Math.floor(seconds);
			const rawLabel = this.indicator.renderInBorder(Math.max(4, ruleWidth - 10)) + theme.fg("dim", ` ${elapsed}s`);
			const badge = ` ${rawLabel} `;
			const badgeWidth = visibleWidth(badge);
			if (badgeWidth + 6 <= ruleWidth) {
				const fill = ruleWidth - badgeWidth - 2;
				return `${FRAME_MARGIN}${frameBorder("─".repeat(fill))}${badge}${frameBorder("──")}${FRAME_MARGIN}`;
			}
		} else if (this.activitySince !== undefined && this.activityLabel) {
			const now = performance.now();
			const spinner = ACTIVITY_FRAMES[Math.floor(now / 80) % ACTIVITY_FRAMES.length];
			const seconds = Math.max(0, (now - this.activitySince) / 1000);
			const elapsed = seconds < 10 ? seconds.toFixed(1) : Math.floor(seconds);
			const rawLabel = `${theme.fg("accent", spinner)} ${theme.fg("muted", this.activityLabel)}${theme.fg("dim", ` · ${elapsed}s`)}`;
			const badge = ` ${rawLabel} `;
			const badgeWidth = visibleWidth(badge);
			if (badgeWidth + 8 <= ruleWidth) {
				const fill = ruleWidth - badgeWidth - 2;
				return `${FRAME_MARGIN}${frameBorder("─".repeat(fill))}${badge}${frameBorder("──")}${FRAME_MARGIN}`;
			}
		}
		return `${FRAME_MARGIN}${frameBorder("─".repeat(ruleWidth))}${FRAME_MARGIN}`;
	}

	private renderBottomHairline(
		ruleWidth: number,
		frameBorder: (text: string) => string,
		theme: Theme,
		isBash: boolean,
		isNoContextBash: boolean,
	): string {
		if (this.hasHiddenLinesBelow) {
			return `${FRAME_MARGIN}${frameBorder("──")}${this.bottomBorder}${FRAME_MARGIN}`;
		}
		if (!isBash) {
			return `${FRAME_MARGIN}${frameBorder("─".repeat(ruleWidth))}${FRAME_MARGIN}`;
		}
		const label = isNoContextBash ? "shell · no context" : "shell";
		const labelWidth = visibleWidth(label);
		if (labelWidth + 5 > ruleWidth) {
			return `${FRAME_MARGIN}${frameBorder("─".repeat(ruleWidth))}${FRAME_MARGIN}`;
		}
		const styled = theme.fg(isNoContextBash ? "dim" : "bashMode", label);
		const fill = ruleWidth - labelWidth - 4;
		return `${FRAME_MARGIN}${frameBorder(`${"─".repeat(fill)} `)}${styled}${frameBorder(" ──")}${FRAME_MARGIN}`;
	}

	private renderEditor(width: number, composerFocused: boolean, statusRows: number, showThinkingStatus: boolean): Row[] {
		this.nativeScroll.text = undefined;
		const theme = this.activeTheme();
		const trimmedDraft = this.getText().trimStart();
		const shellDraft = trimmedDraft.startsWith("!");
		const isBash = this.bashPrompt && shellDraft;
		const isNoContextBash = isBash && trimmedDraft.startsWith("!!");
		const savedBorder = this.borderColor;
		const frameBorder = this.framed
			? (isBash
				? (s: string) => theme.fg(isNoContextBash ? "dim" : "bashMode", s)
				: (s: string) => theme.fg(composerFocused ? "borderAccent" : "borderMuted", s))
			: savedBorder;
		let native: string[];
		this.borderColor = frameBorder;
		try {
			native = super.render(this.nativeWidth);
		} finally {
			this.borderColor = savedBorder;
		}
		const bottom = native.indexOf(BOTTOM_BORDER, 1);
		const topBorder = { text: native[0], nativeRow: 0 };
		const bottomBorder = { text: this.bottomBorder, nativeRow: bottom };
		const prompt = this.textColumn
			? (isBash
				? theme.fg(isNoContextBash ? "dim" : "bashMode", "▎ ")
				: (composerFocused ? theme.fg("accent", "❯ ") : theme.fg("dim", "❯ ")))
			: "";
		const contPrefix = this.textColumn
			? (isBash ? theme.fg(isNoContextBash ? "dim" : "bashMode", "▎ ") : "  ")
			: "";
		const left = this.framed ? FRAME_MARGIN : "";
		const right = this.framed ? FRAME_MARGIN : "";
		const menu = native.slice(bottom + 1).map((text, index) => ({ text, nativeRow: bottom + 1 + index }));
		if (!this.isShowingAutocomplete()) this.fileTotal = undefined;
		const popup = this.isShowingAutocomplete() ? this.popupState : undefined;
		const editorHeight = this.framed && popup?.items.length && menu.length ? this.fullscreenEditorHeight(width) : Infinity;
		let visibleBody = native.slice(1, bottom);
		let firstBodyRow = 0;
		const bodyLimit = Math.max(1, editorHeight - 3);
		if (visibleBody.length > bodyLimit) {
			const cursorRow = visibleBody.findIndex(line => line.includes(CURSOR_MARKER));
			firstBodyRow = Math.max(0, cursorRow - bodyLimit + 1);
			visibleBody = visibleBody.slice(firstBodyRow, firstBodyRow + bodyLimit);
		}
		const menuHeight = Math.max(1, editorHeight - visibleBody.length - 2 - statusRows);
		const commands = width >= MIN_FRAME_WIDTH && popup?.items.length && menu.length
			? this.renderCommandMenu(menu, popup.items, width, popup.kind, popup.query, menuHeight)
			: undefined;
		const ghost = shellDraft ? "" : this.commandGhost(popup?.kind === "command" ? commands?.selectedItem : undefined, composerFocused);
		const highlights = this.draftHighlights(theme, shellDraft, isNoContextBash);
		const layout = this as unknown as NativeEditorState;
		const visualLines = highlights.size ? layout.buildVisualLineMap?.(layout.lastWidth) : undefined;
		const padding = super.getPaddingX();
		const textFg = theme.getFgAnsi("text");
		const showPlaceholder = this.framed && !composerFocused && !this.getText();
		const lines = visibleBody.map((line, row) => {
			const index = firstBodyRow + row;
			const gutter = row === 0 ? prompt : contPrefix;
			if (index === 0 && showPlaceholder) {
				const room = Math.max(0, this.nativeWidth - padding);
				const ph = truncateToWidth("Ask anything…", room, "…");
				const styledPh = theme.fg("dim", ph);
				const body = " ".repeat(padding) + styledPh + " ".repeat(Math.max(0, room - visibleWidth(ph)));
				return { text: left + gutter + body + right, nativeRow: index + 1 };
			}
			const display = composerFocused ? line
				: line.replaceAll(CURSOR_MARKER, "").replaceAll(fakeCursorStart, "").replaceAll(fakeCursorEnd, "");
			const visualLine = visualLines?.[layout.scrollOffset + index];
			const rowHighlights = visualLine && highlights.get(visualLine.logicalLine);
			const styled = rowHighlights && visualLine ? paintDraftHighlights(display, visualLine, padding, rowHighlights) : display;
			const body = paintDefaultFg(this.withCommandSuffix(styled, ghost), textFg);
			return {
				text: left + gutter + body + right,
				nativeRow: index + 1,
			};
		});
		if (!this.framed) {
			return [
				...(stripTerminalSequences(topBorder.text) === "─".repeat(this.nativeWidth) ? [] : [topBorder]),
				...lines,
				...(this.hasHiddenLinesBelow ? [bottomBorder] : []),
				...(commands?.rows ?? menu),
			];
		}

		const displayedMenu = commands?.rows ?? menu.map((row) => ({
			...row, text: " ".repeat(this.textColumn) + row.text + FRAME_MARGIN,
		}));
		this.frameTopRow = displayedMenu.length;
		const ruleWidth = width - FRAME_MARGIN.length * 2;
		return [
			...displayedMenu,
			{ ...topBorder, text: this.renderTopHairline(ruleWidth, frameBorder, theme, showThinkingStatus) },
			...lines,
			{ ...bottomBorder, text: this.renderBottomHairline(ruleWidth, frameBorder, theme, isBash, isNoContextBash) },
		];
	}

	private draftHighlights(theme: Theme, shellDraft: boolean, noContext: boolean): Map<number, DraftHighlight[]> {
		const skills = shellDraft ? undefined : this.getSkillTokens?.();
		const highlights = new Map<number, DraftHighlight[]>();
		if (!this.framed && !skills?.size) return highlights;

		const draft = this.getLines();
		const commandFg = fgAnsiFor(theme, "customMessageLabel");
		if (this.framed) {
			const leading = (shellDraft ? /^(\s*)(!+)/ : /^(\s*)(\/\S*)/).exec(draft[0] ?? "");
			if (leading) {
				const start = leading[1].length;
				const fg = shellDraft ? theme.getFgAnsi(noContext ? "dim" : "bashMode") : commandFg;
				highlights.set(0, [{ start, end: start + leading[2].length, fg }]);
			}
		}
		if (!skills?.size) return highlights;

		for (const [lineNumber, line] of draft.entries()) {
			const ranges = highlights.get(lineNumber) ?? [];
			for (const { 0: token, index: start } of line.matchAll(/(?:^|(?<=\s))\/\S*/g)) {
				if (skills.has(token) && start !== ranges[0]?.start) {
					ranges.push({ start, end: start + token.length, fg: commandFg });
				}
			}
			if (ranges.length) highlights.set(lineNumber, ranges);
		}
		return highlights;
	}

	private commandGhost(item: AutocompleteItem | undefined, composerFocused: boolean): string {
		if (!composerFocused || (!item && (this.isShowingAutocomplete() || !this.getSkillHint))) return "";
		const cursor = this.getCursor();
		const draft = this.getLines()[cursor.line];
		if (!draft || cursor.col !== draft.length) return "";
		const prefix = slashTokenAtEnd(item ? draft : draft.trimEnd());
		if (!prefix) return "";
		if (item) {
			const value = singleLine(item.value);
			const name = commandLabel(value);
			return value === item.value && prefix.length > 1 && name.startsWith(prefix) ? name.slice(prefix.length) : "";
		}
		if (!this.getSkillTokens?.().has(prefix)) return "";
		const hint = singleLine(this.getSkillHint?.(prefix) ?? "");
		return hint ? (/\s$/u.test(draft) ? hint : ` ${hint}`) : "";
	}

	private withCommandSuffix(line: string, suffix: string): string {
		if (!suffix) return line;
		const marker = CURSOR_MARKER + cursorAtEnd;
		const offset = line.indexOf(marker);
		if (offset < 0) return line;
		const after = line.slice(offset + marker.length);
		const remaining = (after.includes("\x1b") ? visibleWidth(after) : after.length) + 1;
		const ghost = truncateToWidth(suffix, Math.max(0, remaining - super.getPaddingX()), "");
		const first = graphemes.segment(ghost).containing(0)?.segment;
		if (!first || !visibleWidth(first)) return line;
		const hint = cursorAtEnd.replace(" ", () => first) + ghost.slice(first.length);
		return line.slice(0, offset) + this.activeTheme().fg("muted", CURSOR_MARKER + hint) + " ".repeat(Math.max(0, remaining - visibleWidth(ghost)));
	}

	private renderCommandMenu(
		menu: Row[], items: readonly AutocompleteItem[], width: number, kind: PopupKind = "command", query = "", maxHeight = Infinity,
	): {
		rows: Row[];
		selectedItem?: AutocompleteItem;
	} {
		const scroll = this.nativeScroll.text;
		const candidates = scroll === undefined ? menu : menu.slice(0, -1);
		const padding = super.getPaddingX();
		const nativeText = candidates.map((row) => stripTerminalSequences(row.text).slice(padding));
		const selectedRow = nativeText.findIndex((line) => line.startsWith("→ "));
		const selectedIndex = /^\s*\((\d+)\//u.exec(scroll ?? "")?.[1];
		let firstIndex: number | undefined;
		if (scroll === undefined) firstIndex = 0;
		else if (selectedIndex && selectedRow >= 0) firstIndex = Math.max(0, Number(selectedIndex) - 1 - selectedRow);
		const margin = this.tui.mode === "regular" ? "" : FRAME_MARGIN;
		const menuWidth = width - margin.length * 2;
		const theme = this.activeTheme();
		const panelBg = this.framed && hasBg(theme, "userMessageBg") ? "userMessageBg" : undefined;
		const selBg = hasBg(theme, "selectedBg") ? "selectedBg" : panelBg;
		const formatLabel = (raw: string) => (kind === "command" ? commandLabel(singleLine(raw)) : singleLine(raw));
		let widest = 0;
		for (let i = 0; i < items.length; i++) {
			const raw = items[i].label || items[i].value;
			let ascii = raw.length > 0 && raw.length <= 512 && raw.charCodeAt(0) !== 32 && raw.charCodeAt(raw.length - 1) !== 32;
			if (ascii) {
				for (let k = 0; k < raw.length; k++) {
					const c = raw.charCodeAt(k);
					if (c < 0x20 || c > 0x7e) { ascii = false; break; }
				}
			}
			const w = ascii ? raw.length + (kind === "command" && raw.charCodeAt(0) !== 47 ? 1 : 0) : visibleWidth(formatLabel(raw));
			if (w > widest) widest = w;
		}
		const count = kind === "file"
			? `${items.length}/${Math.max(items.length, this.fileTotal ?? items.length)}`
			: String(items.length);
		const ruleColor = (s: string) => theme.fg("borderMuted", s);
		const topRule = () => {
			if (!this.framed || count.length + 2 > menuWidth) return { text: margin + ruleColor("─".repeat(menuWidth)) + margin };
			const lead = "─".repeat(menuWidth - count.length - 1);
			return { text: margin + ruleColor(lead) + theme.fg("dim", count) + ruleColor("─") + margin };
		};
		const bottomRule = () => ({ text: margin + ruleColor("─".repeat(menuWidth)) + margin });
		const showRules = maxHeight >= 4;
		const rowLimit = Math.min(COMMAND_MENU_LIMIT, maxHeight - (this.framed && showRules ? 2 : 0));
		const descriptionLimit = showRules ? Math.min(3, rowLimit) : 1;

		const buildLayout = (hasScrollbar: boolean) => {
			const rowWidth = menuWidth - (hasScrollbar ? 1 : 0);
			const outerIndent = this.framed ? 2 : 0;
			const innerPadRight = this.framed && hasScrollbar ? 1 : 0;
			const innerWidth = Math.max(1, rowWidth - outerIndent - innerPadRight);
			const room = Math.max(1, innerWidth - 2);
			const descriptionStart = Math.min(room - 10, 32, Math.max(12, widest + 2));
			const prepared = candidates.map((row, index) => {
				const item = firstIndex === undefined ? undefined : items[firstIndex + index];
				const name = formatLabel(item ? item.label || item.value : nativeText[index].slice(2));
				const rawDesc = item?.description ? singleLine(item.description) : "";
				const description = kind === "file" && (rawDesc === name || rawDesc === singleLine(item?.value ?? "")) ? "" : rawDesc;
				let cmdText: string;
				let descLines: string[] = [];
				if (description && descriptionStart >= 12) {
					cmdText = truncateToWidth(name, descriptionStart - 2, "…");
					const descWidth = room - descriptionStart;
					descLines = descWidth >= 12
						? wrapPlainLines(description, descWidth, descriptionLimit)
						: [truncateToWidth(description, descWidth, "…")];
				} else {
					cmdText = truncateToWidth(name, room, "…");
				}
				return { row, index, cmdText, descLines };
			});
			let winStart = 0;
			let totalRows = 0;
			const targetEnd = selectedRow >= 0 ? selectedRow : prepared.length - 1;
			for (let i = 0; i <= targetEnd && i < prepared.length; i++) {
				totalRows += Math.max(1, prepared[i].descLines.length);
				if (selectedRow >= 0) {
					while (totalRows > rowLimit && winStart < i) {
						totalRows -= Math.max(1, prepared[winStart].descLines.length);
						winStart++;
					}
				} else if (totalRows > rowLimit && i > 0) {
					break;
				}
			}
			let winEnd = winStart;
			let usedRows = 0;
			for (let i = winStart; i < prepared.length; i++) {
				const h = Math.max(1, prepared[i].descLines.length);
				if (i > winStart && usedRows + h > rowLimit) break;
				usedRows += h;
				winEnd = i + 1;
			}
			return {
				hasScrollbar,
				outerIndent,
				innerPadRight,
				innerWidth,
				descriptionStart,
				visible: prepared.slice(winStart, winEnd),
				winStart,
				winEnd,
			};
		};

		let layout = buildLayout(this.framed && items.length > candidates.length && menuWidth > 6);
		if (!layout.hasScrollbar && this.framed && items.length > layout.visible.length && menuWidth > 6) {
			layout = buildLayout(true);
		}
		const { hasScrollbar, outerIndent, innerPadRight, innerWidth, descriptionStart, visible, winStart } = layout;
		const visualCount = visible.reduce((sum, item) => sum + Math.max(1, item.descLines.length), 0);
		let thumbStart = 0;
		let thumbEnd = 0;
		if (hasScrollbar) {
			const visibleItems = Math.max(1, visible.length);
			const firstVisible = (firstIndex ?? 0) + winStart;
			const thumbHeight = Math.max(1, Math.round((visibleItems / items.length) * visualCount));
			const maxScroll = Math.max(1, items.length - visibleItems);
			const ratio = Math.min(1, Math.max(0, firstVisible / maxScroll));
			thumbStart = Math.round(ratio * (visualCount - thumbHeight));
			thumbEnd = thumbStart + thumbHeight;
		}
		const hasTrackBg = hasBg(theme, "toolPendingBg");
		const thumbColor = theme.colors.scrollbarThumb;
		const thumbAnsi = thumbColor ? `${backgroundAnsi(thumbColor, theme.getColorMode())} \x1b[49m` : theme.style(" ", { fg: "scrollbarThumb", inverse: true });
		const matchFg = fgAnsiFor(theme, "accent");
		const lead = outerIndent ? theme.style(" ".repeat(outerIndent), { bg: panelBg }) : "";
		const trail = innerPadRight ? theme.style(" ".repeat(innerPadRight), { bg: panelBg }) : "";
		const scrollCell = (visualRow: number) => {
			if (!hasScrollbar) return "";
			if (visualRow >= thumbStart && visualRow < thumbEnd) return thumbAnsi;
			return hasTrackBg ? theme.bg("toolPendingBg", " ") : " ";
		};

		const candidateRows: Row[] = [];
		let visualRow = 0;
		for (const { row, index, cmdText, descLines } of visible) {
			const selected = index === selectedRow;
			const rowBg = selected ? selBg : panelBg;
			const prefix = selected ? "▸ " : "  ";
			const firstDesc = descLines[0] ?? "";
			const styledCmd = styleMatchedLabel(
				prefix,
				cmdText,
				query,
				kind === "command" && cmdText.startsWith("/") ? 1 : 0,
				theme,
				matchFg,
				rowBg,
				selected,
				kind === "command",
			);
			const gapWidth = firstDesc ? Math.max(0, descriptionStart - visibleWidth(cmdText)) : 0;
			const styledGap = gapWidth ? theme.style(" ".repeat(gapWidth), { bg: rowBg }) : "";
			const styledDesc = firstDesc ? theme.style(firstDesc, { fg: "muted", bg: rowBg }) : "";
			const usedWidth = visibleWidth(prefix + cmdText) + gapWidth + visibleWidth(firstDesc);
			const tail = " ".repeat(Math.max(0, innerWidth - usedWidth));
			const styledTail = tail ? theme.style(tail, { bg: rowBg }) : "";
			const inner = styledCmd + styledGap + styledDesc + styledTail;
			candidateRows.push({ ...row, text: margin + lead + inner + trail + scrollCell(visualRow++) + margin });

			for (let lineIdx = 1; lineIdx < descLines.length; lineIdx++) {
				const contDesc = descLines[lineIdx];
				const emptyCmd = theme.style(" ".repeat(2 + descriptionStart), { bg: rowBg });
				const styledContDesc = theme.style(contDesc, { fg: "muted", bg: rowBg });
				const contTailLen = Math.max(0, innerWidth - (2 + descriptionStart + visibleWidth(contDesc)));
				const contTail = contTailLen ? theme.style(" ".repeat(contTailLen), { bg: rowBg }) : "";
				candidateRows.push({
					...row,
					text: margin + lead + emptyCmd + styledContDesc + contTail + trail + scrollCell(visualRow++) + margin,
				});
			}
		}

		const rows = showRules ? [topRule(), ...candidateRows] : candidateRows;
		if (this.framed) {
			if (showRules) rows.push(bottomRule());
		} else {
			const hint = commandMenuHint(this.hostKeys, menuWidth);
			if (hint) rows.push({ text: margin + theme.fg("muted", hint) });
		}
		return { rows, selectedItem: firstIndex === undefined || selectedRow < 0 ? undefined : items[firstIndex + selectedRow] };
	}

	override handleMouse(event: TuiMouseEvent) {
		const nativeRow = this.rows[this.resolveMouseRow(event)]?.nativeRow;
		if (nativeRow === undefined) return undefined;
		const result = super.handleMouse({ ...event, x: event.x - this.textColumn, y: nativeRow, width: this.nativeWidth });
		if (event.type === "click" && result?.handled) {
			this.clearWelcomeSelection?.();
			this.onDraftInput?.(this);
		}
		return result;
	}

	private resolveMouseRow(event: TuiMouseEvent): number {
		if (event.type !== "press" && event.type !== "click" && event.type !== "wheel") return event.y;
		const cursorRow = this.rows.findIndex((row) => row.text.includes(CURSOR_MARKER));
		const clipped = this.rows.length > event.height ? Math.max(0, cursorRow - event.height + 1) : 0;
		const y = event.y + clipped;
		if (!this.frameTopRow || !("getScreenLines" in this.tui) || typeof this.tui.getScreenLines !== "function") return y;
		const top = stripTerminalSequences(this.rows[this.frameTopRow].text).trimEnd();
		const screen: readonly string[] = this.tui.getScreenLines();
		const expectedTop = event.screenY - y + this.frameTopRow;
		const earliestTop = event.screenY + this.frameTopRow - this.rows.length + 1;
		for (let row = Math.min(expectedTop, screen.length - 1); row >= Math.max(0, earliestTop); row--) {
			if (stripTerminalSequences(screen[row]).trimEnd() === top) return event.screenY - row + this.frameTopRow;
		}
		const actual = stripTerminalSequences(screen[event.screenY] ?? "").trimEnd();
		if (!actual || (this.rows[y] && stripTerminalSequences(this.rows[y].text).trimEnd() === actual)) return y;
		const matching = this.rows.findIndex((row) => stripTerminalSequences(row.text).trimEnd() === actual);
		return matching < 0 ? y : matching;
	}
}
