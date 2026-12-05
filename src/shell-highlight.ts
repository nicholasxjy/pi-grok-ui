import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

const BASH_SEPARATOR = /[ \t\r\n]+|&>>?|<<<|<<-|<<|<>|<&|>>|>\||>&|;;&|;;|;&|&&|\|\||\|&|[|&;()<>]/y;
const POWERSHELL_SEPARATOR = /[ \t\r\n]+|&&|\|\||>>|>&|[|&;(){}<>,]/y;
const BASH_BOUNDARY = /[ \t\r\n|&;()<>]/;
const POWERSHELL_BOUNDARY = /[ \t\r\n|&;(){},]/;
const WHITESPACE = /[ \t\r\n]/;
const BASH_FLAG = /^(--|-)([a-z_?][a-z0-9_?-]*)/i;
const POWERSHELL_FLAG = /^(--|[-\u2013-\u2015])([a-z_?][a-z0-9_?-]*)/i;
const BASH_WORD_OPERATOR = /^(?:!|\{|\}|\[\[|\]\])$/;
const POWERSHELL_WORD_OPERATOR = /^(?:=|\?\?=?|[-\u2013-\u2015](?:and|or|xor|not|b(?:and|or|xor|not)|sh[lr]|is|isnot|as|join|f|[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split)))$/i;
const COMMAND_BREAK_OP = /[|&;()\n\r{}]/;
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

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
			atWordStart = BASH_BOUNDARY.test(character);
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

/** Highlight sanitized shell text by coloring its original spans. */
export function highlightCommand(source: string, shell: "bash" | "powershell", theme: Theme): string {
	const powershell = shell === "powershell";
	const separator = powershell ? POWERSHELL_SEPARATOR : BASH_SEPARATOR;
	const boundary = powershell ? POWERSHELL_BOUNDARY : BASH_BOUNDARY;
	const wordOperator = powershell ? POWERSHELL_WORD_OPERATOR : BASH_WORD_OPERATOR;
	const flagPattern = powershell ? POWERSHELL_FLAG : BASH_FLAG;
	const escape = powershell ? "`" : "\\";
	const parts: string[] = [];
	let index = 0;
	let inWord = false;
	let atCommand = true;
	let runStart = 0;
	let runColor: ThemeColor | undefined;

	function flush(end: number): void {
		if (end === runStart) return;
		const text = source.slice(runStart, end);
		if (runColor) {
			// Some Pi themes append SGR 2 to foreground tokens.
			const foreground = theme.getFgAnsi(runColor).replace(/\x1b\[2m$/, "");
			parts.push(foreground, text, "\x1b[39m");
		} else {
			parts.push(text);
		}
		runStart = end;
	}

	function emitSpan(start: number, end: number, color: ThemeColor | undefined): void {
		if (color !== runColor) {
			flush(start);
			runColor = color;
		}
		index = end;
	}

	while (index < source.length) {
		const start = index;
		const character = source[start];
		separator.lastIndex = start;
		// PowerShell recognizes angle-bracket metacharacters at the start of an argument.
		const allowsSeparator = !powershell || !inWord || (character !== "<" && character !== ">");
		if (!inWord && character === "#") {
			emitSpan(start, lineEnd(source, start), "syntaxComment");
			inWord = false;
		} else if (powershell && !inWord && source.startsWith("<#", start)) {
			const closing = source.indexOf("#>", start + 2);
			emitSpan(start, closing < 0 ? source.length : closing + 2, "syntaxComment");
			inWord = false;
		} else if (powershell && !inWord && /[1-6*]/.test(character) && source[start + 1] === ">") {
			emitSpan(start, start + 1, "syntaxNumber");
			inWord = false;
		} else if (allowsSeparator && separator.test(source)) {
			const end = separator.lastIndex;
			const token = source.slice(start, end);
			const isWs = WHITESPACE.test(character);
			emitSpan(start, end, isWs ? undefined : "syntaxKeyword");
			if (COMMAND_BREAK_OP.test(token)) atCommand = true;
			inWord = false;
		} else if (character === escape && (source[start + 1] === "\n" || source[start + 1] === "\r")) {
			emitSpan(start, start + (source.startsWith("\r\n", start + 1) ? 3 : 2), "syntaxFunction");
			inWord = inWord;
		} else {
			const opener = quoteLength(source, start, powershell, !inWord);
			if (opener) {
				const end = powershell ? powershellQuoteEnd(source, start, opener) : bashQuoteEnd(source, start, opener);
				const quoteChar = source[start + opener - 1];
				const closed = end > start + opener && source[end - 1] === quoteChar;
				if (closed) {
					emitSpan(start, start + opener, "syntaxOperator");
					if (end - 1 > start + opener) emitSpan(start + opener, end - 1, "syntaxString");
					emitSpan(end - 1, end, "syntaxOperator");
				} else {
					emitSpan(start, start + opener, "syntaxOperator");
					if (end > start + opener) emitSpan(start + opener, end, "syntaxString");
				}
				atCommand = false;
				inWord = true;
			} else {
				let wordEnd = start;
				while (wordEnd < source.length && !boundary.test(source[wordEnd]) && !quoteLength(source, wordEnd, powershell)) {
					if (source[wordEnd] === escape && wordEnd + 1 < source.length) {
						wordEnd += source.startsWith("\r\n", wordEnd + 1) ? 3 : 2;
					} else {
						wordEnd++;
					}
				}
				const text = source.slice(start, wordEnd);
				const wholeWord = !inWord && !quoteLength(source, wordEnd, powershell);
				const flagMatch = wholeWord ? flagPattern.exec(text) : null;
				if (flagMatch) {
					const dashEnd = start + flagMatch[1].length;
					emitSpan(start, dashEnd, "syntaxOperator");
					emitSpan(dashEnd, wordEnd, "warning");
					atCommand = false;
				} else if (wholeWord && wordOperator.test(text)) {
					emitSpan(start, wordEnd, "syntaxKeyword");
					atCommand = true;
				} else if (!inWord && atCommand) {
					if (!powershell && ENV_ASSIGN.test(text)) {
						emitSpan(start, wordEnd, "syntaxVariable");
					} else {
						emitSpan(start, wordEnd, !powershell && BASH_BUILTINS.has(text) ? "syntaxType" : "syntaxFunction");
						atCommand = false;
					}
				} else {
					emitSpan(start, wordEnd, "syntaxFunction");
					atCommand = false;
				}
				inWord = true;
			}
		}
	}
	flush(index);
	return parts.join("");
}
