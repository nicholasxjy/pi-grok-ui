import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, CURSOR_MARKER, renderFakeCursor, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AutocompleteItem, AutocompleteProvider, EditorTheme, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { fgAnsiFor, fgSlot, grokExtra } from "./palette.ts";
import { singleLine } from "./tools.ts";

const FRAME_MARGIN = "  ";
const FRAME_TEXT_COLUMN = 6;
const FRAME_CHROME = FRAME_TEXT_COLUMN + 1 + FRAME_MARGIN.length;
const MIN_FRAME_WIDTH = 14;
const COMMAND_MENU_LIMIT = 8;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const cursorAtEnd = renderFakeCursor(" ");
// Locate Pi's bottom border in the temporary render before moving its menu.
const BOTTOM_BORDER = "\x1b_pi-grok:bottom\x07";

type Row = { text: string; nativeRow?: number };

function commandLabel(label: string): string {
	return label.startsWith("/") ? label : `/${label}`;
}

function commandMenuHint(keys: KeybindingsManager): string {
	const up = keys.getKeys("tui.select.up")[0];
	const down = keys.getKeys("tui.select.down")[0];
	const confirm = keys.getKeys("tui.select.confirm")[0];
	const cancel = keys.getKeys("tui.select.cancel")[0];
	return [
		up && down && `${up === "up" ? "↑" : up}/${down === "down" ? "↓" : down} navigate`,
		confirm && `${confirm} confirm`,
		cancel && `${cancel === "escape" ? "esc" : cancel} cancel`,
	].filter(Boolean).join(" · ");
}

export class GrokEditor extends CustomEditor {
	private readonly activeTheme: () => Theme;
	private readonly modelStatus: () => string;
	private readonly handleWelcomeInput?: (data: string) => boolean;
	private readonly onDraftInput?: (editor: GrokEditor) => void;
	private readonly hostKeys: KeybindingsManager;
	private thinkingSince?: number;
	private indicator?: Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];
	private readonly nativeScroll: { text?: string };
	private readonly defaultAutocompleteLimit = this.getAutocompleteMaxVisible();
	private nativeAutocompleteLimit = this.defaultAutocompleteLimit;
	private commandItems: readonly AutocompleteItem[] | undefined;
	private bottomBorder = "";
	private hasHiddenLinesBelow = false;
	private rows: Row[] = [];
	private framed = false;
	private textColumn = 0;
	private nativeWidth = 0;
	private frameTopRow = 0;

	constructor(
		tui: TUI, editorTheme: EditorTheme, keybindings: KeybindingsManager,
		activeTheme: () => Theme, modelStatus: () => string,
		handleWelcomeInput?: (data: string) => boolean, onDraftInput?: (editor: GrokEditor) => void,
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
		this.modelStatus = modelStatus;
		this.handleWelcomeInput = handleWelcomeInput;
		this.onDraftInput = onDraftInput;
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

	override handleInput(data: string): void {
		if (!this.isShowingAutocomplete() && this.handleWelcomeInput?.(data)) return;
		super.handleInput(data);
		this.onDraftInput?.(this);
	}

	override setText(text: string): void {
		super.setText(text);
		if (text) this.onDraftInput?.(this);
	}

	override insertTextAtCursor(text: string): void {
		super.insertTextAtCursor(text);
		if (text) this.onDraftInput?.(this);
	}

	override setAutocompleteMaxVisible(maxVisible: number): void {
		super.setAutocompleteMaxVisible(maxVisible);
		this.nativeAutocompleteLimit = this.getAutocompleteMaxVisible();
	}

	override setAutocompleteProvider(provider: AutocompleteProvider): void {
		this.commandItems = undefined;
		super.setAutocompleteProvider({
			triggerCharacters: provider.triggerCharacters,
			shouldTriggerFileCompletion: (...args) => provider.shouldTriggerFileCompletion?.(...args) ?? true,
			applyCompletion: (...args) => provider.applyCompletion(...args),
			getSuggestions: async (lines, line, col, options) => {
				const draft = lines.join("\n");
				const beforeCursor = (lines[line] ?? "").slice(0, col).trimStart();
				const suggestions = await provider.getSuggestions(lines, line, col, options);
				const cursor = this.getCursor();
				if (options.signal.aborted || cursor.line !== line || cursor.col !== col || draft !== this.getText()) {
					return suggestions;
				}
				const commandMenu = !options.force && line === 0 &&
					beforeCursor.startsWith("/") && !beforeCursor.includes(" ") && suggestions?.prefix === beforeCursor;
				this.commandItems = commandMenu ? suggestions.items : undefined;
				const commandLimit = this.nativeAutocompleteLimit === this.defaultAutocompleteLimit
					? COMMAND_MENU_LIMIT : Math.min(this.nativeAutocompleteLimit, COMMAND_MENU_LIMIT);
				super.setAutocompleteMaxVisible(commandMenu ? commandLimit : this.nativeAutocompleteLimit);
				return suggestions;
			},
		});
	}

	isShowingCommandMenu(): boolean {
		return this.isShowingAutocomplete() && Boolean(this.commandItems?.length);
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		this.hasHiddenLinesBelow = hiddenLineCount > 0;
		this.bottomBorder = super.renderBottomBorder(width, hiddenLineCount);
		return BOTTOM_BORDER;
	}

	override render(width: number): string[] {
		// Leave enough space for Pi to wrap wide graphemes after applying its padding.
		const padding = this.getPaddingX();
		const minEditorWidth = 4 + (padding ? 2 * padding : 1);
		this.framed = this.tui.mode === "fullscreen" && width >= Math.max(MIN_FRAME_WIDTH, FRAME_CHROME + minEditorWidth);
		const regularInset = width >= minEditorWidth + 2 ? 2 : 0;
		this.textColumn = this.framed ? FRAME_TEXT_COLUMN : regularInset;
		this.nativeWidth = width - (this.framed ? FRAME_CHROME : this.textColumn);
		this.frameTopRow = 0;
		if (this.nativeWidth >= minEditorWidth) {
			this.rows = this.renderEditor(width);
		} else {
			this.rows = width > 0 ? [{ text: `${this.focused ? CURSOR_MARKER : ""}❯` }] : [];
		}
		if (this.thinkingSince !== undefined && this.indicator?.kind === "working" && width >= 12) {
			const seconds = (performance.now() - this.thinkingSince) / 1000;
			const elapsed = seconds < 10 ? seconds.toFixed(1) : Math.floor(seconds);
			const label = this.indicator.renderInBorder(width - 4) + this.activeTheme().fg("dim", ` ${elapsed}s`);
			const status = { text: truncateToWidth((this.framed ? "    " : "") + label, width) };
			const above = this.framed ? [status, { text: "" }] : [status];
			this.rows.unshift(...above);
			this.frameTopRow += above.length;
		}
		return this.rows.map((row) => row.text);
	}

	private renderEditor(width: number): Row[] {
		this.nativeScroll.text = undefined;
		const theme = this.activeTheme();
		const extra = grokExtra(theme);
		const savedBorder = this.borderColor;
		const frameBorder = this.framed && !this.focused ? (s: string) => theme.fg("borderMuted", s) : savedBorder;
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
		const chevron = this.focused
			? theme.fg("accent", "❯")
			: fgSlot(theme, extra?.unfocusedChevron, "dim", "❯");
		const prompt = this.textColumn ? `${chevron} ` : "";
		const left = this.framed ? `${FRAME_MARGIN}${frameBorder("│")} ` : "";
		const right = this.framed ? `${frameBorder("│")}${FRAME_MARGIN}` : "";
		const menu = native.slice(bottom + 1).map((text, index) => ({ text, nativeRow: bottom + 1 + index }));
		const commands = width >= MIN_FRAME_WIDTH && this.commandItems?.length && menu.length
			? this.renderCommandMenu(menu, this.commandItems, width)
			: undefined;
		const ghost = this.commandSuffix(commands?.selectedItem);
		const slashColor = this.framed ? fgAnsiFor(theme, extra?.command, "customMessageLabel") : "";
		const lines = native.slice(1, bottom).map((line, index) => {
			let body = this.withCommandSuffix(line, ghost);
			if (index === 0 && slashColor) body = this.highlightSlashCommand(body, slashColor);
			return {
				text: left + (index === 0 ? prompt : " ".repeat(prompt ? 2 : 0)) + body + right,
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
			...row, text: " ".repeat(FRAME_TEXT_COLUMN) + row.text + " ".repeat(1 + FRAME_MARGIN.length),
		}));
		this.frameTopRow = displayedMenu.length;
		return [
			...displayedMenu,
			{ ...topBorder, text: `${FRAME_MARGIN}${frameBorder("╭───")}${topBorder.text}${frameBorder("╮")}${FRAME_MARGIN}` },
			...lines,
			{ ...bottomBorder, text: `${FRAME_MARGIN}${frameBorder("╰───")}${this.renderModelBorder(frameBorder)}${frameBorder("╯")}${FRAME_MARGIN}` },
		];
	}

	private renderModelBorder(frameBorder: (text: string) => string): string {
		if (this.hasHiddenLinesBelow) return this.bottomBorder;
		const label = truncateToWidth(this.modelStatus(), this.nativeWidth - 3, "…");
		if (!label) return this.bottomBorder;
		const theme = this.activeTheme();
		const extra = grokExtra(theme);
		const fill = "─".repeat(this.nativeWidth - visibleWidth(label) - 3);
		const colorize = this.focused
			? (s: string) => fgSlot(theme, extra?.grayBright, "muted", s)
			: (s: string) => fgSlot(theme, extra?.grayBrightUnfocused, "dim", s);
		const sep = " · ";
		const sepAt = label.indexOf(sep);
		const styledLabel = sepAt < 0
			? colorize(label)
			: colorize(label.slice(0, sepAt)) + theme.fg("dim", sep) + colorize(label.slice(sepAt + sep.length));
		return `${frameBorder(fill)} ${styledLabel} ${frameBorder("─")}`;
	}

	private highlightSlashCommand(line: string, fgAnsi: string): string {
		const draft = this.getLines()[0] ?? "";
		const match = /^(\s*)(\/\S*)/.exec(draft);
		if (!match) return line;
		const leadSpaces = visibleWidth(match[1]);
		const tokenWidth = visibleWidth(match[2]);
		if (tokenWidth <= 0) return line;
		const padding = this.getPaddingX();
		const startCol = padding + leadSpaces;
		const endCol = startCol + tokenWidth;
		// Walk string skipping CURSOR_MARKER and ANSI/OSC/APC/DCS escapes; stop before cursorAtEnd.
		let col = 0;
		let startIdx = -1;
		let endIdx = -1;
		let i = 0;
		let segments: Intl.Segments | undefined;
		const len = line.length;
		while (i < len) {
			if (line.charCodeAt(i) === 0x1b) {
				if (line.startsWith(CURSOR_MARKER, i)) {
					i += CURSOR_MARKER.length;
					continue;
				}
				if (line.startsWith(cursorAtEnd, i)) {
					if (col >= startCol && endIdx < 0) endIdx = i;
					break;
				}
				const next = line.charCodeAt(i + 1);
				if (next === 91 /* [ */) {
					let j = i + 2;
					while (j < len && !(line.charCodeAt(j) >= 0x40 && line.charCodeAt(j) <= 0x7e)) j++;
					if (j < len) {
						i = j + 1;
						continue;
					}
				} else if (next === 93 /* ] */ || next === 95 /* _ */) {
					const bel = line.indexOf("\x07", i + 2);
					const st = line.indexOf("\x1b\\", i + 2);
					if (bel !== -1 && (st === -1 || bel < st)) {
						i = bel + 1;
						continue;
					}
					if (st !== -1) {
						i = st + 2;
						continue;
					}
				}
			}
			const code = line.charCodeAt(i);
			if (code >= 0x20 && code <= 0x7e) {
				const next = i + 1 < len ? line.charCodeAt(i + 1) : 0x20;
				if ((next >= 0x20 && next <= 0x7e) || next === 0x1b) {
					if (col === startCol && startIdx < 0) startIdx = i;
					col += 1;
					if (col >= endCol) {
						endIdx = i + 1;
						break;
					}
					i += 1;
					continue;
				}
			}
			segments ??= graphemes.segment(line);
			const seg = segments.containing(i);
			const g = seg?.segment ?? line[i];
			const gEnd = seg ? seg.index + g.length : i + g.length;
			const w = visibleWidth(g);
			if (w > 0) {
				if (col === startCol && startIdx < 0) startIdx = i;
				col += w;
				if (col >= endCol) {
					endIdx = gEnd;
					break;
				}
			}
			i = gEnd;
		}
		if (startIdx < 0 || endIdx <= startIdx) return line;
		return line.slice(0, startIdx) + fgAnsi + line.slice(startIdx, endIdx) + "\x1b[39m" + line.slice(endIdx);
	}

	private commandSuffix(item: AutocompleteItem | undefined): string {
		if (!item || !this.focused) return "";
		const [draft, nextLine] = this.getLines();
		const cursor = this.getCursor();
		if (!draft || nextLine !== undefined || cursor.col !== draft.length) return "";
		const prefix = draft.trimStart();
		const value = singleLine(item.value);
		const name = commandLabel(value);
		return value === item.value && prefix.length > 1 && name.startsWith(prefix) ? name.slice(prefix.length) : "";
	}

	private withCommandSuffix(line: string, suffix: string): string {
		if (!suffix) return line;
		const marker = CURSOR_MARKER + cursorAtEnd;
		const offset = line.indexOf(marker);
		if (offset < 0) return line;
		const after = line.slice(offset + marker.length);
		const remaining = (after.includes("\x1b") ? visibleWidth(after) : after.length) + 1;
		const ghost = truncateToWidth(suffix, Math.max(0, remaining - this.getPaddingX()), "");
		const first = graphemes.segment(ghost).containing(0)?.segment;
		if (!first || !visibleWidth(first)) return line;
		// Keep the native cursor cell and only change the text painted inside it.
		const hint = cursorAtEnd.replace(" ", () => first) + ghost.slice(first.length);
		return line.slice(0, offset) + CURSOR_MARKER + this.activeTheme().fg("dim", hint) + " ".repeat(Math.max(0, remaining - visibleWidth(ghost)));
	}

	private renderCommandMenu(menu: Row[], items: readonly AutocompleteItem[], width: number): {
		rows: Row[];
		selectedItem?: AutocompleteItem;
	} {
		const scroll = this.nativeScroll.text;
		const candidates = scroll === undefined ? menu : menu.slice(0, -1);
		const padding = this.getPaddingX();
		const nativeText = candidates.map((row) => stripTerminalSequences(row.text).slice(padding));
		const selectedRow = nativeText.findIndex((line) => line.startsWith("→ "));
		// SelectList exposes its absolute selection in the scroll text. A very narrow
		// native list can truncate it, so keep its already-clipped labels in that case.
		const selectedIndex = /^\s*\((\d+)\//u.exec(scroll ?? "")?.[1];
		let firstIndex: number | undefined;
		if (scroll === undefined) firstIndex = 0;
		else if (selectedIndex && selectedRow >= 0) firstIndex = Math.max(0, Number(selectedIndex) - 1 - selectedRow);
		const margin = this.tui.mode === "regular" ? "" : FRAME_MARGIN;
		const menuWidth = width - margin.length * 2;
		const theme = this.activeTheme();
		const extra = grokExtra(theme);
		const panelBg = this.framed && theme.getBgAnsi("userMessageBg") !== "\x1b[49m" ? "userMessageBg" : undefined;
		const selBg = theme.getBgAnsi("selectedBg") !== "\x1b[49m" ? "selectedBg" : panelBg;
		const hasScrollbar = this.framed && items.length > candidates.length && menuWidth > 6;
		const rowWidth = menuWidth - (hasScrollbar ? 1 : 0);
		const count = String(items.length);
		const ruleColor = (s: string) => (this.framed && extra?.bgLight ? fgSlot(theme, extra.bgLight, "borderMuted", s) : this.borderColor(s));
		const topRule = () => {
			if (!this.framed || count.length + 2 > menuWidth) return { text: margin + ruleColor("─".repeat(menuWidth)) + margin };
			const lead = "─".repeat(menuWidth - count.length - 1);
			return { text: margin + ruleColor(lead) + theme.fg("muted", count) + ruleColor("─") + margin };
		};
		const bottomRule = () => ({ text: margin + ruleColor("─".repeat(menuWidth)) + margin });
		const outerIndent = this.framed ? 2 : 0;
		const innerPadRight = this.framed ? 1 : 0;
		const innerWidth = Math.max(1, rowWidth - outerIndent - innerPadRight);
		const room = Math.max(1, innerWidth - 2);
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
			const w = ascii ? raw.length + (raw.charCodeAt(0) === 47 ? 0 : 1) : visibleWidth(commandLabel(singleLine(raw)));
			if (w > widest) widest = w;
		}
		const descriptionStart = Math.min(room - 10, 32, Math.max(12, widest + 2));

		let thumbStart = 0;
		let thumbEnd = 0;
		if (hasScrollbar) {
			const thumbHeight = Math.max(1, Math.round((candidates.length / items.length) * candidates.length));
			const maxScroll = Math.max(1, items.length - candidates.length);
			const ratio = Math.min(1, Math.max(0, (firstIndex ?? 0) / maxScroll));
			thumbStart = Math.round(ratio * (candidates.length - thumbHeight));
			thumbEnd = thumbStart + thumbHeight;
		}
		const hasTrackBg = theme.getBgAnsi("toolPendingBg") !== "\x1b[49m";
		const thumbColor = theme.colors.scrollbarThumb;
		const thumbAnsi = thumbColor ? `${backgroundAnsi(thumbColor, theme.getColorMode())} \x1b[49m` : theme.style(" ", { fg: "scrollbarThumb", inverse: true });

		const rows = [
			topRule(),
			...candidates.map((row, index) => {
				const item = firstIndex === undefined ? undefined : items[firstIndex + index];
				const name = commandLabel(singleLine(item ? item.label || item.value : nativeText[index].slice(2)));
				const description = item?.description ? singleLine(item.description) : "";
				const selected = index === selectedRow;
				const rowBg = selected ? selBg : panelBg;
				const prefix = selected ? "❯ " : "  ";
				let cmdPart: string;
				let descPart = "";
				if (description && descriptionStart >= 12) {
					cmdPart = truncateToWidth(truncateToWidth(name, descriptionStart - 2, "…"), descriptionStart, "", true);
					descPart = truncateToWidth(description, room - descriptionStart, "…");
				} else {
					cmdPart = truncateToWidth(name, room, "…");
				}
				const styledCmd = theme.style(prefix + cmdPart, { fg: "text", bg: rowBg, bold: selected });
				const styledDesc = descPart ? theme.style(descPart, { fg: "muted", bg: rowBg }) : "";
				const usedWidth = visibleWidth(prefix + cmdPart + descPart);
				const tail = " ".repeat(Math.max(0, innerWidth - usedWidth));
				const styledTail = tail ? theme.style(tail, { bg: rowBg }) : "";
				const inner = styledCmd + styledDesc + styledTail;
				const lead = outerIndent ? theme.style(" ".repeat(outerIndent), { bg: panelBg }) : "";
				const trail = innerPadRight ? theme.style(" ".repeat(innerPadRight), { bg: panelBg }) : "";
				let scrollbar = "";
				if (hasScrollbar) {
					const isThumb = index >= thumbStart && index < thumbEnd;
					if (isThumb) {
						scrollbar = thumbAnsi;
					} else {
						scrollbar = hasTrackBg ? theme.bg("toolPendingBg", " ") : " ";
					}
				}
				return { ...row, text: margin + lead + inner + trail + scrollbar + margin };
			}),
			this.framed ? bottomRule() : {
				text: margin + theme.fg("muted", truncateToWidth(commandMenuHint(this.hostKeys), menuWidth, "…")),
			},
		];
		return { rows, selectedItem: firstIndex === undefined || selectedRow < 0 ? undefined : items[firstIndex + selectedRow] };
	}

	override handleMouse(event: TuiMouseEvent) {
		const nativeRow = this.rows[this.resolveMouseRow(event)]?.nativeRow;
		if (nativeRow === undefined) return undefined;
		const result = super.handleMouse({ ...event, x: event.x - this.textColumn, y: nativeRow, width: this.nativeWidth });
		if (event.type === "click" && result?.handled) this.onDraftInput?.(this);
		return result;
	}

	private resolveMouseRow(event: TuiMouseEvent): number {
		if (event.type !== "press" && event.type !== "click" && event.type !== "wheel") return event.y;
		const cursorRow = this.rows.findIndex((row) => row.text.includes(CURSOR_MARKER));
		const clipped = this.rows.length > event.height ? Math.max(0, cursorRow - event.height + 1) : 0;
		const y = event.y + clipped;
		if (!this.frameTopRow || !("getScreenLines" in this.tui) || typeof this.tui.getScreenLines !== "function") return y;
		// Fullscreen can crop the editor's parent container while forwarding the
		// child's uncropped bounds. Anchor the visible menu to its composer frame.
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
