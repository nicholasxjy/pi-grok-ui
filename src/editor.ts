import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, renderFakeCursor, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AutocompleteItem, AutocompleteProvider, EditorTheme, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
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
		const native = super.render(this.nativeWidth);
		const bottom = native.indexOf(BOTTOM_BORDER, 1);
		const topBorder = { text: native[0], nativeRow: 0 };
		const bottomBorder = { text: this.bottomBorder, nativeRow: bottom };
		const marker = this.activeTheme().fg(this.focused ? "accent" : "dim", "❯");
		const prompt = this.textColumn ? `${marker} ` : "";
		const border = this.borderColor;
		const left = this.framed ? `${FRAME_MARGIN}${border("│")} ` : "";
		const right = this.framed ? `${border("│")}${FRAME_MARGIN}` : "";
		const menu = native.slice(bottom + 1).map((text, index) => ({ text, nativeRow: bottom + 1 + index }));
		const commands = width >= MIN_FRAME_WIDTH && this.commandItems?.length && menu.length
			? this.renderCommandMenu(menu, this.commandItems, width)
			: undefined;
		const ghost = this.commandSuffix(commands?.selectedItem);
		const lines = native.slice(1, bottom).map((line, index) => ({
			text: left + (index === 0 ? prompt : " ".repeat(prompt ? 2 : 0)) + this.withCommandSuffix(line, ghost) + right,
			nativeRow: index + 1,
		}));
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
			{ ...topBorder, text: `${FRAME_MARGIN}${border("╭───")}${topBorder.text}${border("╮")}${FRAME_MARGIN}` },
			...lines,
			{ ...bottomBorder, text: `${FRAME_MARGIN}${border("╰───")}${this.renderModelBorder()}${border("╯")}${FRAME_MARGIN}` },
		];
	}

	private renderModelBorder(): string {
		if (this.hasHiddenLinesBelow) return this.bottomBorder;
		const label = truncateToWidth(this.modelStatus(), this.nativeWidth - 3, "…");
		if (!label) return this.bottomBorder;
		const fill = "─".repeat(this.nativeWidth - visibleWidth(label) - 3);
		return `${this.borderColor(fill)} ${this.activeTheme().fg("muted", label)} ${this.borderColor("─")}`;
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
		const remaining = line.length - offset - marker.length + 1;
		const ghost = truncateToWidth(suffix, remaining - this.getPaddingX(), "");
		const first = graphemes.segment(ghost).containing(0)?.segment;
		if (!first || !visibleWidth(first)) return line;
		// Keep the native cursor cell and only change the text painted inside it.
		const hint = cursorAtEnd.replace(" ", () => first) + ghost.slice(first.length);
		return line.slice(0, offset) + CURSOR_MARKER + this.activeTheme().fg("dim", hint) + " ".repeat(remaining - visibleWidth(ghost));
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
		else if (selectedIndex) firstIndex = Number(selectedIndex) - 1 - selectedRow;
		const margin = this.tui.mode === "regular" ? "" : FRAME_MARGIN;
		const indent = this.tui.mode === "regular" ? "" : "  ";
		const menuWidth = width - margin.length * 2;
		const count = `─${items.length}─`;
		const rule = (suffix = "") => ({
			text: margin + this.borderColor("─".repeat(menuWidth - suffix.length) + suffix) + margin,
		});
		const theme = this.activeTheme();
		const room = menuWidth - indent.length - 2;
		const widest = items.reduce((max, item) => Math.max(max, visibleWidth(commandLabel(singleLine(item.label || item.value)))), 0);
		const descriptionStart = Math.min(room - 10, 32, Math.max(12, widest + 2));
		const rows = [
			rule(this.framed && count.length <= menuWidth ? count : ""),
			...candidates.map((row, index) => {
				const item = firstIndex === undefined ? undefined : items[firstIndex + index];
				const name = commandLabel(singleLine(item ? item.label || item.value : nativeText[index].slice(2)));
				const description = item?.description ? singleLine(item.description) : "";
				const selected = index === selectedRow;
				const prefix = indent + (selected ? `${theme.fg("accent", "❯")} ` : "  ");
				const content = description && descriptionStart >= 12
					? truncateToWidth(truncateToWidth(name, descriptionStart - 2, "…"), descriptionStart, "", true) +
						theme.fg("muted", truncateToWidth(description, room - descriptionStart, "…"))
					: truncateToWidth(name, room, "…");
				const line = truncateToWidth(prefix + content, menuWidth, "", true);
				return { ...row, text: margin + (selected ? theme.bg("selectedBg", line) : line) + margin };
			}),
			this.framed ? rule() : {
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
