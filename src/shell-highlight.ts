import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

const BASH_SEPARATOR = /[ \t\r\n]+|&>>?|<<<|<<-|<<|<>|<&|>>|>\||>&|;;&|;;|;&|&&|\|\||\|&|[|&;()<>]/y;
const POWERSHELL_SEPARATOR = /[ \t\r\n]+|&&|\|\||>>|>&|[|&;(){}<>,]/y;
const BASH_FLAG = /^(--|-)([a-z_?][a-z0-9_?-]*)/i;
const POWERSHELL_FLAG = /^(--|[-\u2013-\u2015])([a-z_?][a-z0-9_?-]*)/i;
const BASH_WORD_OPERATOR = /^(?:!|\{|\}|\[\[|\]\])$/;
const POWERSHELL_WORD_OPERATOR = /^(?:=|\?\?=?|[-\u2013-\u2015](?:and|or|xor|not|b(?:and|or|xor|not)|sh[lr]|is|isnot|as|join|f|[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split)))$/i;
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

const FLAG_WS = 1;
const FLAG_BASH_BOUNDARY = 2;
const FLAG_PWSH_BOUNDARY = 4;
const FLAG_CMD_BREAK = 8;

const CHAR_FLAGS = new Uint8Array(128);
for (const ch of " \t\r\n") CHAR_FLAGS[ch.charCodeAt(0)] |= FLAG_WS | FLAG_BASH_BOUNDARY | FLAG_PWSH_BOUNDARY;
for (const ch of "|&;()<>") CHAR_FLAGS[ch.charCodeAt(0)] |= FLAG_BASH_BOUNDARY;
for (const ch of "|&;(){},") CHAR_FLAGS[ch.charCodeAt(0)] |= FLAG_PWSH_BOUNDARY;
for (const ch of "|&;()\n\r{}") CHAR_FLAGS[ch.charCodeAt(0)] |= FLAG_CMD_BREAK;

function isBashBoundaryCode(code: number): boolean {
	return code < 128 && (CHAR_FLAGS[code] & FLAG_BASH_BOUNDARY) !== 0;
}

const BASH_BUILTINS = new Set([
	":", ".", "[", "alias", "bg", "bind", "break", "builtin", "caller", "cd", "command",
	"compgen", "complete", "compopt", "continue", "declare", "dirs", "disown", "echo",
	"enable", "eval", "exec", "exit", "export", "false", "fc", "fg", "getopts", "hash",
	"help", "history", "jobs", "kill", "let", "local", "logout", "mapfile", "popd",
	"printf", "pushd", "pwd", "read", "readarray", "readonly", "return", "set", "shift",
	"shopt", "source", "suspend", "test", "times", "trap", "true", "type", "typeset",
	"ulimit", "umask", "unalias", "unset", "wait",
]);

function lineEnd(source: string, index: number): number {
	while (index < source.length && source[index] !== "\r" && source[index] !== "\n") index++;
	return index;
}

function quoteLength(source: string, index: number, powershell: boolean, atWordStart = false): number {
	const character = source[index];
	if (character === "'" || character === '"' || (!powershell && character === "`")) return 1;
	const next = source[index + 1];
	const prefix = powershell ? atWordStart && character === "@" : character === "$";
	return prefix && (next === "'" || next === '"') ? 2 : 0;
}

function bashQuoteEnd(source: string, start: number, opener: number): number {
	const frames = [source.slice(start, start + opener)];
	let end = start + opener;
	let atWordStart = false;
	while (end < source.length && frames.length) {
		const frame = frames[frames.length - 1];
		const character = source[end++];
		if (character === "\\" && frame !== "'") {
			if (end < source.length) end++;
			atWordStart = false;
		} else if (character === frame.at(-1)) {
			frames.pop();
			atWordStart = false;
		} else if (frame === ")" && character === "#" && atWordStart) {
			end = lineEnd(source, end);
		} else if ((frame === '"' || frame === '$"' || frame === ")") && character === "$" && source[end] === "(") {
			frames.push(")");
			end++;
			atWordStart = true;
		} else if (frame === ")") {
			const nestedQuote = quoteLength(source, end - 1, false);
			if (nestedQuote) {
				frames.push(source.slice(end - 1, end - 1 + nestedQuote));
				end += nestedQuote - 1;
			} else if (character === "(") {
				frames.push(")");
			}
			atWordStart = isBashBoundaryCode(character.charCodeAt(0));
		}
	}
	return end;
}

function powershellQuoteEnd(source: string, start: number, opener: number): number {
	let end = start + opener;
	const quote = source[end - 1];
	if (opener === 2) {
		while (source[end] === " " || source[end] === "\t") end++;
		if (source[end] !== "\n" && source[end] !== "\r") return lineEnd(source, end);
		const closer = `\n${quote}@`;
		const closing = source.indexOf(closer, end);
		return closing < 0 ? source.length : closing + closer.length;
	}
	while (end < source.length) {
		const character = source[end++];
		if (quote === '"' && character === "`" && end < source.length) {
			end++;
		} else if (character === quote) {
			if (source[end] !== quote) break;
			end++;
		}
	}
	return end;
}

let cachedThemeColors: unknown;
let cachedThemeMode = "";
let cachedFgMap: Record<string, string> = Object.create(null);

function resolveThemeFgMap(theme: Theme): Record<string, string> {
	const colors = theme.colors;
	const mode = theme.getColorMode();
	if (colors !== cachedThemeColors || mode !== cachedThemeMode) {
		cachedThemeColors = colors;
		cachedThemeMode = mode;
		cachedFgMap = Object.create(null);
	}
	return cachedFgMap;
}

function fgForColor(fgMap: Record<string, string>, theme: Theme, color: ThemeColor): string {
	let fg = fgMap[color];
	if (fg === undefined) {
		const raw = theme.getFgAnsi(color);
		fg = raw.endsWith("\x1b[2m") ? raw.slice(0, -4) : raw;
		fgMap[color] = fg;
	}
	return fg;
}

function flushRun(out: string, source: string, runStart: number, end: number, runColor: ThemeColor | undefined, fgMap: Record<string, string>, theme: Theme): string {
	if (end <= runStart) return out;
	const t = source.slice(runStart, end);
	return runColor ? out + fgForColor(fgMap, theme, runColor) + t + "\x1b[39m" : out + t;
}

/** Highlight sanitized shell text by coloring its original spans. */
export function highlightCommand(source: string, shell: "bash" | "powershell", theme: Theme): string {
	const powershell = shell === "powershell";
	const separator = powershell ? POWERSHELL_SEPARATOR : BASH_SEPARATOR;
	const boundaryMask = powershell ? FLAG_PWSH_BOUNDARY : FLAG_BASH_BOUNDARY;
	const wordOperator = powershell ? POWERSHELL_WORD_OPERATOR : BASH_WORD_OPERATOR;
	const flagPattern = powershell ? POWERSHELL_FLAG : BASH_FLAG;
	const escapeCode = powershell ? 96 /* ` */ : 92 /* \ */;
	const fgMap = resolveThemeFgMap(theme);
	let out = "";
	let index = 0;
	let inWord = false;
	let atCommand = true;
	let afterFdDup = false;
	let runStart = 0;
	let runColor: ThemeColor | undefined;
	const len = source.length;

	while (index < len) {
		const start = index;
		const chCode = source.charCodeAt(start);
		let spanEnd = start;
		let color: ThemeColor | undefined;
		const prevFdDup = afterFdDup;
		afterFdDup = false;

		if (chCode < 128 && (CHAR_FLAGS[chCode] & FLAG_WS) !== 0) {
			spanEnd = start + 1;
			let hasBreak = chCode === 10 || chCode === 13;
			while (spanEnd < len) {
				const c = source.charCodeAt(spanEnd);
				if (c >= 128 || (CHAR_FLAGS[c] & FLAG_WS) === 0) break;
				if (c === 10 || c === 13) hasBreak = true;
				spanEnd++;
			}
			if (hasBreak) atCommand = true;
			inWord = false;
		} else if (!inWord && chCode === 35 /* # */) {
			spanEnd = lineEnd(source, start);
			color = "syntaxComment";
			inWord = false;
		} else if (powershell && !inWord && chCode === 60 && source.charCodeAt(start + 1) === 35 /* <# */) {
			const closing = source.indexOf("#>", start + 2);
			spanEnd = closing < 0 ? len : closing + 2;
			color = "syntaxComment";
			inWord = false;
		} else if (powershell && !inWord && ((chCode >= 49 && chCode <= 54) || chCode === 42) && source.charCodeAt(start + 1) === 62) {
			spanEnd = start + 1;
			color = "syntaxNumber";
			inWord = false;
		} else if (
			chCode < 128 &&
			((CHAR_FLAGS[chCode] & boundaryMask) !== 0 || (powershell && !inWord && (chCode === 60 || chCode === 62))) &&
			((separator.lastIndex = start), separator.test(source))
		) {
			spanEnd = separator.lastIndex;
			const sep = source.slice(start, spanEnd);
			if (!powershell && (sep.includes(">") || sep.includes("<"))) {
				color = "syntaxOperator";
				if (sep === ">&" || sep === "<&") afterFdDup = true;
			} else {
				color = "syntaxKeyword";
			}
			for (let k = start; k < spanEnd; k++) {
				const c = source.charCodeAt(k);
				if (c < 128 && (CHAR_FLAGS[c] & FLAG_CMD_BREAK) !== 0) {
					atCommand = true;
					break;
				}
			}
			inWord = false;
		} else if (chCode === escapeCode && (source.charCodeAt(start + 1) === 10 || source.charCodeAt(start + 1) === 13)) {
			spanEnd = start + (source.startsWith("\r\n", start + 1) ? 3 : 2);
			color = "syntaxFunction";
		} else {
			const opener = (chCode === 39 || chCode === 34 || chCode === 96 || chCode === 36 || chCode === 64)
				? quoteLength(source, start, powershell, !inWord)
				: 0;
			if (opener) {
				const end = powershell ? powershellQuoteEnd(source, start, opener) : bashQuoteEnd(source, start, opener);
				const quoteChar = source[start + opener - 1];
				const closed = end > start + opener && source[end - 1] === quoteChar;
				if (runColor !== "syntaxOperator") {
					out = flushRun(out, source, runStart, start, runColor, fgMap, theme);
					runStart = start;
					runColor = "syntaxOperator";
				}
				const contentEnd = closed ? end - 1 : end;
				if (contentEnd > start + opener) {
					out += fgForColor(fgMap, theme, "syntaxOperator") + source.slice(runStart, start + opener) + "\x1b[39m";
					if (closed) {
						out += fgForColor(fgMap, theme, "syntaxString") + source.slice(start + opener, contentEnd) + "\x1b[39m";
						runStart = contentEnd;
						runColor = "syntaxOperator";
					} else {
						runStart = start + opener;
						runColor = "syntaxString";
					}
				}
				index = end;
				atCommand = false;
				inWord = true;
				continue;
			}
			let wordEnd = start;
			while (wordEnd < len) {
				const wc = source.charCodeAt(wordEnd);
				if (wc < 128 && (CHAR_FLAGS[wc] & boundaryMask) !== 0) break;
				if ((wc === 39 || wc === 34 || wc === 96 || wc === 36 || wc === 64) && quoteLength(source, wordEnd, powershell)) break;
				if (wc === escapeCode && wordEnd + 1 < len) {
					wordEnd += source.startsWith("\r\n", wordEnd + 1) ? 3 : 2;
				} else {
					wordEnd++;
				}
			}
			spanEnd = wordEnd;
			const text = source.slice(start, wordEnd);
			const nextCode = source.charCodeAt(wordEnd);
			const nextQuote = (nextCode === 39 || nextCode === 34 || nextCode === 96 || nextCode === 36 || nextCode === 64)
				? quoteLength(source, wordEnd, powershell)
				: 0;
			const wholeWord = !inWord && !nextQuote;
			const maybeFlag = wholeWord && (chCode === 45 || (powershell && chCode >= 0x2013 && chCode <= 0x2015));
			const flagMatch = maybeFlag ? flagPattern.exec(text) : null;
			if (flagMatch) {
				const dashEnd = start + flagMatch[1].length;
				if (runColor !== "syntaxOperator") {
					out = flushRun(out, source, runStart, start, runColor, fgMap, theme);
					runStart = start;
					runColor = "syntaxOperator";
				}
				if (dashEnd > runStart) {
					out += fgForColor(fgMap, theme, "syntaxOperator") + source.slice(runStart, dashEnd) + "\x1b[39m";
				}
				runStart = dashEnd;
				runColor = "warning";
				index = wordEnd;
				atCommand = false;
				inWord = true;
				continue;
			}
			if (
				!powershell &&
				wholeWord &&
				((prevFdDup && /^(?:\d+|-)$/.test(text)) || ((nextCode === 60 || nextCode === 62) && /^\d+$/.test(text)))
			) {
				color = "syntaxNumber";
				atCommand = false;
			} else if (wholeWord && (chCode === 33 || chCode === 123 || chCode === 125 || chCode === 91 || chCode === 93 || powershell) && wordOperator.test(text)) {
				color = "syntaxKeyword";
				atCommand = true;
			} else if (!inWord && atCommand) {
				if (!powershell && text.includes("=") && ENV_ASSIGN.test(text)) {
					color = "syntaxVariable";
				} else {
					color = !powershell && BASH_BUILTINS.has(text) ? "syntaxType" : "syntaxFunction";
					atCommand = false;
				}
			} else {
				color = "syntaxFunction";
				atCommand = false;
			}
			inWord = true;
		}

		if (color !== runColor) {
			out = flushRun(out, source, runStart, start, runColor, fgMap, theme);
			runStart = start;
			runColor = color;
		}
		index = spanEnd;
	}

	return flushRun(out, source, runStart, index, runColor, fgMap, theme);
}
