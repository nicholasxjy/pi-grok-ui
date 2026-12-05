import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

const BASH_SEPARATOR = /[ \t\r\n]+|&>>?|<<<|<<-|<<|<>|<&|>>|>\||>&|;;&|;;|;&|&&|\|\||\|&|[|&;()<>]/y;
const POWERSHELL_SEPARATOR = /[ \t\r\n]+|&&|\|\||>>|>&|[|&;(){}<>,]/y;
const BASH_BOUNDARY = /[ \t\r\n|&;()<>]/;
const POWERSHELL_BOUNDARY = /[ \t\r\n|&;(){},]/;
const WHITESPACE = /[ \t\r\n]/;
const NUMBER = /^[+-]?(?:0x[\da-f]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i;
const BASH_FLAG = /^(?:--|-[a-z_?])/i;
const POWERSHELL_FLAG = /^(?:--|[-\u2013-\u2015][a-z_?])/i;
const BASH_WORD_OPERATOR = /^(?:!|\{|\}|\[\[|\]\])$/;
const POWERSHELL_WORD_OPERATOR = /^(?:=|\?\?=?|[-\u2013-\u2015](?:and|or|xor|not|b(?:and|or|xor|not)|sh[lr]|is|isnot|as|join|f|[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split)))$/i;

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
	const flag = powershell ? POWERSHELL_FLAG : BASH_FLAG;
	const escape = powershell ? "`" : "\\";
	const parts: string[] = [];
	let index = 0;
	let inWord = false;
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

	while (index < source.length) {
		const start = index;
		const character = source[start];
		let color: ThemeColor | undefined;
		let continuesWord = false;
		separator.lastIndex = start;
		// PowerShell recognizes angle-bracket metacharacters at the start of an argument.
		const allowsSeparator = !powershell || !inWord || (character !== "<" && character !== ">");
		if (!inWord && character === "#") {
			index = lineEnd(source, start);
			color = "syntaxComment";
		} else if (powershell && !inWord && source.startsWith("<#", start)) {
			const closing = source.indexOf("#>", start + 2);
			index = closing < 0 ? source.length : closing + 2;
			color = "syntaxComment";
		} else if (powershell && !inWord && /[1-6*]/.test(character) && source[start + 1] === ">") {
			index++;
			color = "syntaxNumber";
		} else if (allowsSeparator && separator.test(source)) {
			index = separator.lastIndex;
			if (!WHITESPACE.test(character)) color = "syntaxKeyword";
		} else if (character === escape && (source[start + 1] === "\n" || source[start + 1] === "\r")) {
			index += source.startsWith("\r\n", start + 1) ? 3 : 2;
			color = "syntaxFunction";
			continuesWord = inWord;
		} else {
			continuesWord = true;
			const opener = quoteLength(source, start, powershell, !inWord);
			if (opener) {
				index = powershell ? powershellQuoteEnd(source, start, opener) : bashQuoteEnd(source, start, opener);
				color = "syntaxString";
			} else {
				while (index < source.length && !boundary.test(source[index]) && !quoteLength(source, index, powershell)) {
					if (source[index] === escape && index + 1 < source.length) {
						index += source.startsWith("\r\n", index + 1) ? 3 : 2;
					} else {
						index++;
					}
				}
				const text = source.slice(start, index);
				color = "syntaxFunction";
				if (!inWord) {
					const wholeWord = !quoteLength(source, index, powershell);
					if (wholeWord && NUMBER.test(text)) {
						color = "syntaxNumber";
					} else if (wholeWord && wordOperator.test(text)) {
						color = "syntaxKeyword";
					} else if (flag.test(text)) {
						color = "warning";
					}
				}
			}
		}
		if (color !== runColor) {
			flush(start);
			runColor = color;
		}
		inWord = continuesWord;
	}
	flush(index);
	return parts.join("");
}
