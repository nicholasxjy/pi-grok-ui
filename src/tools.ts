import { parseStreamingJson } from "@earendil-works/pi-ai";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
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
import type { Component, TerminalColorMode, TuiMouseEvent } from "@earendil-works/pi-tui";
import { activityPhase, toolActivityColor, ToolRailAnimation } from "./activity-rail.ts";
import { highlightCommand } from "./shell-highlight.ts";
import { isInlineImageRow, NativeToolBody } from "./tool-body.ts";

const PREVIEW_CHARS = 4096;
const TITLE_CHARS = 512;
const CODEMODE_HEADER = /^Script (?:completed|failed)\r?\nWall time [\d.]+ seconds\r?\nOutput:\r?\n/;
const READ_CONTINUATION = /\n\n\[(?:\d+ more lines in file|Showing lines \d+-\d+ of \d+(?: \([^\n]+\))?)\. Use offset=(\d+) to continue\.\]$/;
const NEEDS_SANITIZE = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;
const NEEDS_CONTROL_STRIP = /[\x00-\x09\x0b-\x0c\x0e-\x1f\x7f-\x9f]/;
const HAS_ESC = /[\x1b\x9b\x9d]/;
const ESCAPE_START = /[\x1b\x9b\x9d]/g;
const STRING_SEQ_END = /\x07|\x1b\\|\x9c/g;
const HAS_ESC_OR_TERM = /[\x07\x1b\x9b-\x9d]/;

function sliceHeadWellFormed(text: string, maxLen: number): string {
	if (maxLen <= 0) return "";
	if (text.length <= maxLen) return text;
	const last = text.charCodeAt(maxLen - 1);
	return last >= 0xd800 && last <= 0xdbff ? text.slice(0, maxLen - 1) : text.slice(0, maxLen);
}

function sliceTailWellFormed(text: string, maxLen: number): string {
	if (maxLen <= 0) return "";
	if (text.length <= maxLen) return text;
	let start = text.length - maxLen;
	const first = text.charCodeAt(start);
	if (first >= 0xdc00 && first <= 0xdfff) start++;
	return text.slice(start);
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const CJK_BREAK_RE = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;

function isFastWidth1Symbol(code: number): boolean {
	return code === 0x00b7 || // ·
		code === 0x00d7 || // ×
		code === 0x2013 || // –
		code === 0x2014 || // —
		code === 0x2022 || // •
		code === 0x2026 || // …
		code === 0x2212 || // −
		code === 0x2298 || // ⊘
		code === 0x2500 || // ─
		code === 0x2502 || // │
		code === 0x2503 || // ┃
		code === 0x258e || // ▎
		code === 0x25b8 || // ▸
		code === 0x25c6 || // ◆
		code === 0x25c7 || // ◇
		code === 0x2713 || // ✓
		code === 0x2717;   // ✗
}

export { isFastWidth1Symbol };

function isAsciiPrefix(text: string, checkLen: number): boolean {
	for (let i = 0; i < checkLen; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
}

function isPlainAsciiRange(text: string, start: number, end: number): boolean {
	for (let i = start; i < end; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
}

function isPlainAscii(text: string): boolean {
	return isPlainAsciiRange(text, 0, text.length);
}

function fitPlainLine(text: string, room: number, ellipsis = "…"): { text: string; width: number } {
	if (room <= 0) return { text: "", width: 0 };
	if (isAsciiPrefix(text, Math.min(text.length, room + 1))) {
		if (text.length <= room) return { text, width: text.length };
		if (!ellipsis) return { text: text.slice(0, room), width: room };
		const eLen = ellipsis.length;
		if (room <= eLen) return { text: ellipsis.slice(0, room), width: room };
		return { text: text.slice(0, room - eLen) + ellipsis, width: room };
	}
	// Fast fixed-width path for strings composed solely of ASCII, width-1 UI glyphs, and standalone width-2 CJK.
	const len = text.length;
	let totalW = 0;
	let fitLen = -1;
	let fitW = 0;
	const eLen = ellipsis.length;
	const limitWithEllipsis = ellipsis ? Math.max(0, room - eLen) : room;
	let fast = true;
	for (let i = 0; i < len; i++) {
		const c = text.charCodeAt(i);
		let w: number;
		if ((c >= 0x20 && c <= 0x7e) || isFastWidth1Symbol(c)) w = 1;
		else if (isStandaloneWidth2Cjk(c)) w = 2;
		else { fast = false; break; }
		if (fitLen < 0 && totalW + w > limitWithEllipsis) {
			fitLen = i;
			fitW = totalW;
		}
		totalW += w;
		if (totalW > room && fitLen >= 0) break;
	}
	if (fast) {
		if (totalW <= room) return { text, width: totalW };
		if (!ellipsis) {
			// Scan cleanly up to room when ellipsis is empty.
			let w = 0;
			let end = 0;
			while (end < len) {
				const c = text.charCodeAt(end);
				const cw = (c >= 0x20 && c <= 0x7e) || isFastWidth1Symbol(c) ? 1 : 2;
				if (w + cw > room) break;
				w += cw;
				end++;
			}
			return { text: text.slice(0, end), width: w };
		}
		if (room <= eLen) return { text: ellipsis.slice(0, room), width: room };
		const cut = fitLen < 0 ? len : fitLen;
		return { text: text.slice(0, cut) + ellipsis, width: fitW + eLen };
	}
	if (text.length <= room * 4) {
		const w = visibleWidth(text);
		if (w <= room) return { text, width: w };
	} else {
		const ellipsisW = ellipsis === "…" ? 1 : ellipsis === "" ? 0 : visibleWidth(ellipsis);
		if (ellipsisW >= room) {
			let w = 0;
			for (const { segment } of graphemeSegmenter.segment(text)) {
				w += visibleWidth(segment);
				if (w > room) break;
			}
			if (w <= room) return { text, width: w };
			const fit = stripTerminalSequences(truncateToWidth(ellipsis, room, ""));
			return { text: fit, width: visibleWidth(fit) };
		}
	}
	const rawFit = truncateToWidth(text, room, ellipsis);
	if (rawFit === text) return { text, width: visibleWidth(text) };
	const fit = stripTerminalSequences(rawFit);
	return { text: fit, width: visibleWidth(fit) };
}

function colorizeFg(theme: Theme, color: ThemeColor, text: string): string {
	return theme.fg(color, text);
}

function isStandaloneWidth2Cjk(code: number): boolean {
	return (code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0x3041 && code <= 0x3096) ||
		(code >= 0x30a1 && code <= 0x30f6) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0x3400 && code <= 0x4dbf) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xff01 && code <= 0xff60);
}

function isSimpleNonCombining(code: number): boolean {
	return (code >= 0x20 && code <= 0x7e) || isStandaloneWidth2Cjk(code);
}

function fastPlainWidth(text: string): number {
	let w = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if ((c >= 0x20 && c <= 0x7e) || isFastWidth1Symbol(c)) w += 1;
		else if (isStandaloneWidth2Cjk(c)) w += 2;
		else return visibleWidth(text);
	}
	return w;
}

const tokenWidthCache = new Map<string, number>();

function cachedNonCjkTokenWidth(tok: string): number {
	const cached = tokenWidthCache.get(tok);
	if (cached !== undefined) return cached;
	const width = CJK_BREAK_RE.test(tok) ? -1 : fastPlainWidth(tok);
	if (tokenWidthCache.size >= 256) {
		const oldest = tokenWidthCache.keys().next().value;
		if (oldest !== undefined) tokenWidthCache.delete(oldest);
	}
	tokenWidthCache.set(tok, width);
	return width;
}

function wrapPlainTextLimited(
	line: string,
	width: number,
	maxLines?: number,
): { lines: string[]; truncated: boolean } {
	if (!line) return { lines: [""], truncated: false };
	if (width <= 0) return { lines: [line], truncated: false };
	if (line.includes("\x1b") || line.includes("\x9d")) {
		const all = wrapTextWithAnsi(line, width);
		if (maxLines !== undefined && all.length > maxLines) {
			return { lines: all.slice(0, maxLines), truncated: true };
		}
		return { lines: all, truncated: false };
	}
	const limit = maxLines ?? Infinity;
	if (isPlainAscii(line)) {
		if (line.length <= width) return { lines: [line], truncated: false };
		const wrapped: string[] = [];
		let cur = "";
		let curW = 0;
		let i = 0;
		const n = line.length;
		while (i < n) {
			const ch = line.charCodeAt(i);
			let j = i + 1;
			let isWs = false;
			if (ch === 32) {
				isWs = true;
				while (j < n && line.charCodeAt(j) === 32) j++;
			} else {
				while (j < n && line.charCodeAt(j) !== 32) j++;
			}
			const tokW = j - i;
			if (tokW > width && !isWs) {
				if (cur) {
					wrapped.push(cur.trimEnd());
					cur = "";
					curW = 0;
					if (wrapped.length >= limit) return { lines: wrapped, truncated: true };
				}
				let pos = i;
				while (j - pos > width) {
					wrapped.push(line.slice(pos, pos + width));
					pos += width;
					if (wrapped.length >= limit) return { lines: wrapped, truncated: true };
				}
				cur = line.slice(pos, j);
				curW = j - pos;
			} else if (curW + tokW > width && curW > 0) {
				if (!isWs && wrapped.length >= limit - 1) {
					wrapped.push(cur.trimEnd());
					return { lines: wrapped, truncated: true };
				}
				wrapped.push(cur.trimEnd());
				if (isWs) {
					cur = "";
					curW = 0;
				} else {
					cur = line.slice(i, j);
					curW = tokW;
				}
			} else {
				cur += line.slice(i, j);
				curW += tokW;
			}
			i = j;
		}
		if (cur) {
			if (wrapped.length >= limit) return { lines: wrapped, truncated: true };
			wrapped.push(cur.trimEnd());
		} else if (wrapped.length === 0) {
			wrapped.push("");
		}
		return { lines: wrapped, truncated: false };
	}
	let asciiCells = 0;
	if (limit === Infinity && line.length > width * 4) {
		// Count only ASCII cells with ASCII neighbors, which can't join a Unicode grapheme.
		let asciiRun = 0;
		for (let i = 0; i < width * 4; i++) {
			const code = line.charCodeAt(i);
			if (code < 0x20 || code > 0x7e) {
				asciiRun = 0;
			} else if (++asciiRun >= 3 && ++asciiCells > width) {
				break;
			}
		}
	}
	if (asciiCells <= width && (limit === Infinity || line.length <= width * limit * 4) && fastPlainWidth(line) <= width) {
		return { lines: [line], truncated: false };
	}
	const wrapped: string[] = [];
	let cur = "";
	let curW = 0;
	let i = 0;
	const n = line.length;
	const pushLine = (text: string): void => {
		wrapped.push(text);
	};
	while (i < n) {
		const ch = line.charCodeAt(i);
		// Keep a space before combining characters (e.g. U+3099) so the space + mark cluster stays intact.
		if (ch === 32) {
			let j = i + 1;
			while (j < n && line.charCodeAt(j) === 32) j++;
			if (j < n) {
				const nextCh = line.charCodeAt(j);
				if (!isSimpleNonCombining(nextCh) && !(nextCh >= 0xd83c && nextCh <= 0xd83f)) j--;
			}
			if (j > i) {
				const tokW = j - i;
				if (curW + tokW > width && curW > 0) {
					pushLine(cur.trimEnd());
					cur = "";
					curW = 0;
				} else {
					cur += line.slice(i, j);
					curW += tokW;
				}
				i = j;
				continue;
			}
		}
		// Fast standalone width-2 CJK char not followed by a combining mark.
		if (isStandaloneWidth2Cjk(ch) && (i + 1 >= n || isSimpleNonCombining(line.charCodeAt(i + 1)))) {
			if (curW + 2 > width && curW > 0) {
				if (wrapped.length >= limit - 1) {
					pushLine(cur.trimEnd());
					return { lines: wrapped, truncated: true };
				}
				pushLine(cur.trimEnd());
				cur = line[i];
				curW = 2;
			} else {
				cur += line[i];
				curW += 2;
			}
			i++;
			continue;
		}
		// Fast ASCII word run up to space (followed by non-combining char) or standalone CJK char.
		if (ch >= 0x21 && ch <= 0x7e) {
			let j = i + 1;
			while (j < n) {
				const nc = line.charCodeAt(j);
				if (nc < 0x21 || nc > 0x7e) break;
				j++;
			}
			const nextCh = j < n ? line.charCodeAt(j) : 0;
			const nextSafe = j === n ||
				(nextCh === 32 && (j + 1 >= n || isSimpleNonCombining(line.charCodeAt(j + 1)) || (line.charCodeAt(j + 1) >= 0xd83c && line.charCodeAt(j + 1) <= 0xd83f))) ||
				(isStandaloneWidth2Cjk(nextCh) && (j + 1 >= n || isSimpleNonCombining(line.charCodeAt(j + 1))));
			if (nextSafe) {
				const tok = line.slice(i, j);
				const tokW = j - i;
				if (tokW > width) {
					if (cur) {
						pushLine(cur.trimEnd());
						cur = "";
						curW = 0;
						if (wrapped.length >= limit) return { lines: wrapped, truncated: true };
					}
					let pos = i;
					while (j - pos > width) {
						pushLine(line.slice(pos, pos + width));
						pos += width;
						if (wrapped.length >= limit) return { lines: wrapped, truncated: true };
					}
					cur = line.slice(pos, j);
					curW = j - pos;
				} else if (curW + tokW > width && curW > 0) {
					if (wrapped.length >= limit - 1) {
						pushLine(cur.trimEnd());
						return { lines: wrapped, truncated: true };
					}
					pushLine(cur.trimEnd());
					cur = tok;
					curW = tokW;
				} else {
					cur += tok;
					curW += tokW;
				}
				i = j;
				continue;
			}
		} else {
			// Bounded fast path for non-CJK multi-unit tokens (e.g. emoji) so repeated emoji hit visibleWidth's cache.
			const cap = Math.min(n, i + Math.max(width * 6, 128));
			let j = i + 1;
			while (j < cap) {
				const nc = line.charCodeAt(j);
				if (nc === 32 || isStandaloneWidth2Cjk(nc)) break;
				j++;
			}
			if (j < cap || j === n) {
				const tok = line.slice(i, j);
				const tokW = cachedNonCjkTokenWidth(tok);
				if (tokW >= 0 && tokW <= width) {
					if (curW + tokW > width && curW > 0) {
						if (wrapped.length >= limit - 1) {
							pushLine(cur.trimEnd());
							return { lines: wrapped, truncated: true };
						}
						pushLine(cur.trimEnd());
						cur = tok;
						curW = tokW;
					} else {
						cur += tok;
						curW += tokW;
					}
					i = j;
					continue;
				}
			}
		}
		// Non-fast run: advance until next simple non-combining boundary so segmentation stays local,
		// and stream word tokens directly so maxLines stops without scanning trailing graphemes.
		let word = "";
		let wordW = 0;
		let streamedLong = false;
		let segBuf = "";
		let segW = 0;
		let hitBreak = false;
		const appendBreaking = (segText: string, w: number): boolean => {
			if (segW + w > width && segBuf) {
				pushLine(segBuf);
				if (wrapped.length >= limit) return true;
				segBuf = segText;
				segW = w;
			} else {
				segBuf += segText;
				segW += w;
			}
			return false;
		};
		const startLongWord = (): boolean => {
			streamedLong = true;
			if (cur) {
				pushLine(cur.trimEnd());
				cur = "";
				curW = 0;
				if (wrapped.length >= limit) return true;
			}
			if (isPlainAscii(word)) {
				for (const char of word) {
					if (appendBreaking(char, 1)) return true;
				}
				return false;
			}
			for (const { segment } of graphemeSegmenter.segment(word)) {
				const sw = segment.length === 1 && segment.charCodeAt(0) >= 0x20 && segment.charCodeAt(0) <= 0x7e
					? 1
					: visibleWidth(segment);
				if (appendBreaking(segment, sw)) return true;
			}
			return false;
		};
		const handleGrapheme = (g: string): "ok" | "stop" | "truncated" => {
			if (g === " ") {
				if (word || streamedLong) {
					hitBreak = true;
					return "stop";
				}
				if (curW + 1 > width && curW > 0) {
					pushLine(cur.trimEnd());
					cur = "";
					curW = 0;
				} else {
					cur += " ";
					curW += 1;
				}
				return "ok";
			}
			if (CJK_BREAK_RE.test(g)) {
				if (word || streamedLong) {
					hitBreak = true;
					return "stop";
				}
				const gw = visibleWidth(g);
				if (curW + gw > width && curW > 0) {
					if (wrapped.length >= limit - 1) {
						pushLine(cur.trimEnd());
						return "truncated";
					}
					pushLine(cur.trimEnd());
					cur = g;
					curW = gw;
				} else {
					cur += g;
					curW += gw;
				}
				return "ok";
			}
			const gw = g.length === 1 && g.charCodeAt(0) >= 0x20 && g.charCodeAt(0) <= 0x7e ? 1 : visibleWidth(g);
			if (streamedLong) {
				if (appendBreaking(g, gw)) return "truncated";
			} else {
				word += g;
				wordW += gw;
				if (wordW > width && startLongWord()) return "truncated";
			}
			return "ok";
		};
		let k = i;
		while (k < n) {
			const kc = line.charCodeAt(k);
			if (kc === 32 && (k + 1 >= n || isSimpleNonCombining(line.charCodeAt(k + 1)))) {
				if (word || streamedLong) break;
				const st = handleGrapheme(" ");
				k++;
				if (st === "truncated") return { lines: wrapped, truncated: true };
				break;
			}
			if (isStandaloneWidth2Cjk(kc) && (k + 1 >= n || isSimpleNonCombining(line.charCodeAt(k + 1)))) {
				if (word || streamedLong) break;
				const st = handleGrapheme(line[k]);
				k++;
				if (st === "truncated") return { lines: wrapped, truncated: true };
				break;
			}
			if (kc >= 0x21 && kc <= 0x7e) {
				let ascEnd = k + 1;
				while (ascEnd < n) {
					const ac = line.charCodeAt(ascEnd);
					if (ac < 0x21 || ac > 0x7e) break;
					ascEnd++;
				}
				const nextAc = ascEnd < n ? line.charCodeAt(ascEnd) : 0;
				const nextSafe = ascEnd === n ||
					(nextAc === 32 && (ascEnd + 1 >= n || isSimpleNonCombining(line.charCodeAt(ascEnd + 1)))) ||
					(isStandaloneWidth2Cjk(nextAc) && (ascEnd + 1 >= n || isSimpleNonCombining(line.charCodeAt(ascEnd + 1))));
				// Leave the last ASCII unit for segmentation when Unicode can join it.
				if (!nextSafe) ascEnd--;
				if (ascEnd > k) {
					const asc = line.slice(k, ascEnd);
					if (streamedLong) {
						for (let idx = 0; idx < asc.length; idx++) {
							if (appendBreaking(asc[idx], 1)) return { lines: wrapped, truncated: true };
						}
					} else {
						word += asc;
						wordW += asc.length;
						if (wordW > width && startLongWord()) return { lines: wrapped, truncated: true };
					}
					k = ascEnd;
					continue;
				}
			}
			let sliceEnd = k + 1;
			while (sliceEnd < n) {
				const sc = line.charCodeAt(sliceEnd);
				if (isSimpleNonCombining(sc) && (sliceEnd + 1 >= n || isSimpleNonCombining(line.charCodeAt(sliceEnd + 1)))) {
					if (sc === 32 || isStandaloneWidth2Cjk(sc)) break;
					sliceEnd++;
					break;
				}
				sliceEnd++;
			}
			const chunk = line.slice(k, sliceEnd);
			let consumed = 0;
			for (const { segment } of graphemeSegmenter.segment(chunk)) {
				const st = handleGrapheme(segment);
				if (st === "truncated") return { lines: wrapped, truncated: true };
				if (st === "stop") break;
				consumed += segment.length;
			}
			k += consumed;
			if (hitBreak) break;
		}
		if (streamedLong) {
			cur = segBuf;
			curW = segW;
		} else if (word) {
			if (curW + wordW > width && curW > 0) {
				if (wrapped.length >= limit - 1) {
					pushLine(cur.trimEnd());
					return { lines: wrapped, truncated: true };
				}
				pushLine(cur.trimEnd());
				cur = word;
				curW = wordW;
			} else {
				cur += word;
				curW += wordW;
			}
		}
		i = k;
	}
	if (cur) {
		if (wrapped.length >= limit) return { lines: wrapped, truncated: true };
		wrapped.push(cur.trimEnd());
	} else if (wrapped.length === 0) {
		wrapped.push("");
	}
	return { lines: wrapped, truncated: false };
}

function wrapPlainText(line: string, width: number): string[] {
	return wrapPlainTextLimited(line, width).lines;
}

function wrapPlainTail(
	line: string,
	width: number,
	tailLimit: number,
): Array<{ text: string; width: number }> {
	if (tailLimit <= 0) return [];
	if (!line) return [{ text: "", width: 0 }];
	if (width <= 0) return [{ text: line, width: fastPlainWidth(line) }];
	if (isPlainAscii(line)) {
		const res = wrapAsciiTail(line, width, tailLimit);
		return res.lines.map(text => ({ text, width: text.length }));
	}
	const ringStarts = new Int32Array(tailLimit);
	const ringEnds = new Int32Array(tailLimit);
	const ringWidths = new Int32Array(tailLimit);
	let totalEmitted = 0;
	const pushLine = (start: number, end: number, w: number): void => {
		const slot = totalEmitted % tailLimit;
		ringStarts[slot] = start;
		ringEnds[slot] = end;
		ringWidths[slot] = w;
		totalEmitted++;
	};
	const pushTrimmed = (start: number, end: number, w: number): void => {
		let trimmedW = w;
		while (end > start && line.charCodeAt(end - 1) === 32) {
			end--;
			trimmedW--;
		}
		pushLine(start, end, trimmedW > 0 ? trimmedW : 0);
	};
	let curStart = 0;
	let curEnd = 0;
	let curW = 0;
	let i = 0;
	const n = line.length;
	while (i < n) {
		const ch = line.charCodeAt(i);
		if (ch === 32) {
			let j = i + 1;
			while (j < n && line.charCodeAt(j) === 32) j++;
			if (j < n) {
				const nextCh = line.charCodeAt(j);
				if (!isSimpleNonCombining(nextCh) && !(nextCh >= 0xd83c && nextCh <= 0xd83f)) j--;
			}
			if (j > i) {
				const tokW = j - i;
				if (curW + tokW > width && curW > 0) {
					pushTrimmed(curStart, curEnd, curW);
					curStart = j;
					curEnd = j;
					curW = 0;
				} else {
					if (curEnd === curStart) curStart = i;
					curEnd = j;
					curW += tokW;
				}
				i = j;
				continue;
			}
		}
		if (isStandaloneWidth2Cjk(ch) && (i + 1 >= n || isSimpleNonCombining(line.charCodeAt(i + 1)))) {
			if (curW + 2 > width && curW > 0) {
				pushTrimmed(curStart, curEnd, curW);
				curStart = i;
				curEnd = i + 1;
				curW = 2;
			} else {
				if (curEnd === curStart) curStart = i;
				curEnd = i + 1;
				curW += 2;
			}
			i++;
			continue;
		}
		if (ch >= 0x21 && ch <= 0x7e) {
			let j = i + 1;
			while (j < n) {
				const nc = line.charCodeAt(j);
				if (nc < 0x21 || nc > 0x7e) break;
				j++;
			}
			const nextCh = j < n ? line.charCodeAt(j) : 0;
			const nextSafe = j === n ||
				(nextCh === 32 && (j + 1 >= n || isSimpleNonCombining(line.charCodeAt(j + 1)) || (line.charCodeAt(j + 1) >= 0xd83c && line.charCodeAt(j + 1) <= 0xd83f))) ||
				(isStandaloneWidth2Cjk(nextCh) && (j + 1 >= n || isSimpleNonCombining(line.charCodeAt(j + 1))));
			if (nextSafe) {
				const tokW = j - i;
				if (tokW > width) {
					if (curEnd > curStart) {
						pushTrimmed(curStart, curEnd, curW);
						curStart = i;
						curEnd = i;
						curW = 0;
					}
					let pos = i;
					while (j - pos > width) {
						pushLine(pos, pos + width, width);
						pos += width;
					}
					curStart = pos;
					curEnd = j;
					curW = j - pos;
				} else if (curW + tokW > width && curW > 0) {
					pushTrimmed(curStart, curEnd, curW);
					curStart = i;
					curEnd = j;
					curW = tokW;
				} else {
					if (curEnd === curStart) curStart = i;
					curEnd = j;
					curW += tokW;
				}
				i = j;
				continue;
			}
		} else {
			const cap = Math.min(n, i + Math.max(width * 6, 128));
			let j = i + 1;
			while (j < cap) {
				const nc = line.charCodeAt(j);
				if (nc === 32 || isStandaloneWidth2Cjk(nc)) break;
				j++;
			}
			if (j < cap || j === n) {
				const tok = line.slice(i, j);
				const tokW = cachedNonCjkTokenWidth(tok);
				if (tokW >= 0 && tokW <= width) {
					if (curW + tokW > width && curW > 0) {
						pushTrimmed(curStart, curEnd, curW);
						curStart = i;
						curEnd = j;
						curW = tokW;
					} else {
						if (curEnd === curStart) curStart = i;
						curEnd = j;
						curW += tokW;
					}
					i = j;
					continue;
				}
			}
		}
		// Fallback to full limited wrapper for arbitrary complex grapheme runs.
		const all = wrapPlainTextLimited(line, width).lines;
		const tail = all.slice(-tailLimit);
		return tail.map(text => ({ text, width: fastPlainWidth(text) }));
	}
	if (curEnd > curStart || totalEmitted === 0) pushTrimmed(curStart, curEnd, curW);
	const count = Math.min(tailLimit, totalEmitted);
	const firstSlot = totalEmitted - count;
	const out = new Array<{ text: string; width: number }>(count);
	for (let idx = 0; idx < count; idx++) {
		const slot = (firstSlot + idx) % tailLimit;
		out[idx] = { text: line.slice(ringStarts[slot], ringEnds[slot]), width: ringWidths[slot] };
	}
	return out;
}

function wrapAsciiTail(
	line: string,
	width: number,
	tailLimit: number,
): { lines: string[]; truncated: boolean } {
	if (tailLimit <= 0) return { lines: [], truncated: line.length > 0 };
	if (!line) return { lines: [""], truncated: false };
	if (width <= 0) return { lines: [line], truncated: false };
	const n = line.length;
	const ringStarts = new Int32Array(tailLimit);
	const ringEnds = new Int32Array(tailLimit);
	let totalEmitted = 0;
	const pushRange = (start: number, end: number): void => {
		while (end > start && line.charCodeAt(end - 1) === 32) end--;
		const slot = totalEmitted % tailLimit;
		ringStarts[slot] = start;
		ringEnds[slot] = end;
		totalEmitted++;
	};
	let i = 0;
	let curStart = 0;
	let curEnd = 0;
	let curW = 0;
	while (i < n) {
		const ch = line.charCodeAt(i);
		let j = i + 1;
		let isWs = false;
		if (ch === 32) {
			isWs = true;
			while (j < n && line.charCodeAt(j) === 32) j++;
		} else {
			while (j < n && j - i < 32 && line.charCodeAt(j) !== 32) j++;
			if (j < n && line.charCodeAt(j) !== 32) {
				const sp = line.indexOf(" ", j);
				j = sp === -1 ? n : sp;
			}
		}
		const tokW = j - i;
		if (tokW > width && !isWs) {
			if (curEnd > curStart) {
				pushRange(curStart, curEnd);
				curStart = i;
				curEnd = i;
				curW = 0;
			}
			const fullChunks = Math.floor((tokW - 1) / width);
			const skip = Math.max(0, fullChunks - tailLimit);
			totalEmitted += skip;
			let pos = i + skip * width;
			while (j - pos > width) {
				pushRange(pos, pos + width);
				pos += width;
			}
			curStart = pos;
			curEnd = j;
			curW = j - pos;
		} else if (curW + tokW > width && curW > 0) {
			pushRange(curStart, curEnd);
			if (isWs) {
				curStart = j;
				curEnd = j;
				curW = 0;
			} else {
				curStart = i;
				curEnd = j;
				curW = tokW;
			}
		} else {
			if (curEnd === curStart) curStart = i;
			curEnd = j;
			curW += tokW;
		}
		i = j;
	}
	if (curEnd > curStart || totalEmitted === 0) {
		pushRange(curStart, curEnd);
	}
	const count = Math.min(tailLimit, totalEmitted);
	const firstSlot = totalEmitted - count;
	const lines = new Array<string>(count);
	for (let idx = 0; idx < count; idx++) {
		const slot = (firstSlot + idx) % tailLimit;
		lines[idx] = line.slice(ringStarts[slot], ringEnds[slot]);
	}
	return { lines, truncated: totalEmitted > tailLimit };
}

const headWrapCache = new Map<string, { readonly lines: readonly string[]; readonly widths: readonly number[]; readonly truncated: boolean }>();
let lastWrapHeadSample = "";
let lastWrapHeadRoom = -1;
let lastWrapHeadMax = -1;
let lastWrapHeadResult: { readonly lines: readonly string[]; readonly widths: readonly number[]; readonly truncated: boolean } | undefined;

function wrapCachedHead(
	sample: string,
	room: number,
	maxLines: number,
	hasRail: boolean,
): { readonly lines: readonly string[]; readonly widths: readonly number[]; readonly truncated: boolean } {
	if (!hasRail) return { lines: [sample], widths: [fastPlainWidth(sample)], truncated: false };
	if (sample === lastWrapHeadSample && room === lastWrapHeadRoom && maxLines === lastWrapHeadMax && lastWrapHeadResult) {
		return lastWrapHeadResult;
	}
	const key = `${room}:${maxLines}:${sample}`;
	let entry = headWrapCache.get(key);
	if (!entry) {
		const wrapped = wrapPlainTextLimited(sample, room, maxLines);
		const widths = new Array<number>(wrapped.lines.length);
		for (let i = 0; i < wrapped.lines.length; i++) widths[i] = fastPlainWidth(wrapped.lines[i]);
		entry = { lines: wrapped.lines, widths, truncated: wrapped.truncated };
		if (headWrapCache.size >= 32) {
			const oldest = headWrapCache.keys().next().value;
			if (oldest !== undefined) headWrapCache.delete(oldest);
		}
		headWrapCache.set(key, entry);
	}
	lastWrapHeadSample = sample;
	lastWrapHeadRoom = room;
	lastWrapHeadMax = maxLines;
	lastWrapHeadResult = entry;
	return entry;
}

type Fields = Record<string, unknown>;
type Context = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type HeaderSpan = {
	text: string;
	color?: ThemeColor;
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
	tailCutLine?: string;
	tailCutOffsetFromEnd?: number;
	headText?: string;
	tailText?: string;
	tailSanitized?: boolean;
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
	if (!NEEDS_SANITIZE.test(text)) return text;
	let clean = stripEscapeSeqs(text);
	if (clean.includes("\r")) clean = clean.replace(/\r\n?/g, "\n");
	if (clean.includes("\t")) clean = clean.replace(/\t/g, "    ");
	if (NEEDS_CONTROL_STRIP.test(clean)) {
		clean = clean.replace(/\p{Cc}/gu, (character) => (character === "\n" ? character : ""));
	}
	return clean;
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

let lastHeadRaw = "";
let lastHeadClean = "";

// Callers must guarantee !rawHead.endsWith("\r") && !hasEscCode(rawHead).
function sanitizeHead(rawHead: string): string {
	if (rawHead === lastHeadRaw) return lastHeadClean;
	const clean = terminalText(rawHead);
	lastHeadRaw = rawHead;
	lastHeadClean = clean;
	return clean;
}

function findStringSeqEnd(str: string, contentStart: number): number {
	STRING_SEQ_END.lastIndex = contentStart;
	return STRING_SEQ_END.test(str) ? STRING_SEQ_END.lastIndex : -1;
}

function csiEnd(str: string, end: number): number {
	// CSI is ordered as parameter bytes, intermediate bytes, and one final byte.
	let byte = str.charCodeAt(end);
	while (byte >= 0x30 && byte <= 0x3f) byte = str.charCodeAt(++end);
	while (byte >= 0x20 && byte <= 0x2f) byte = str.charCodeAt(++end);
	return byte >= 0x40 && byte <= 0x7e ? end + 1 : -1;
}

function skipEscapeSeq(str: string, pos: number): number {
	const code = str.charCodeAt(pos);
	if (code === 0x9b) return csiEnd(str, pos + 1);
	if (code === 0x9d) return findStringSeqEnd(str, pos + 1);
	if (code !== 0x1b || pos + 1 >= str.length) return -1;
	const next = str.charCodeAt(pos + 1);
	if (next === 0x5b) return csiEnd(str, pos + 2);
	if (next === 93 /* ] */ || next === 95 /* _ */ || next === 80 /* P */) {
		return findStringSeqEnd(str, pos + 2);
	}
	return -1;
}

function hasEscCode(text: string): boolean {
	return text.indexOf("\x1b") !== -1 || text.indexOf("\x9b") !== -1 || text.indexOf("\x9d") !== -1;
}

function hasEscOrTermCode(text: string): boolean {
	return HAS_ESC_OR_TERM.test(text);
}

function stripEscapeSeqs(raw: string, maxChars = Infinity): string {
	if (maxChars <= 0) return "";
	const candidate = sliceHeadWellFormed(raw, maxChars);
	if (!hasEscCode(candidate)) return candidate;
	let out = "";
	let i = 0;
	while (i < raw.length && out.length < maxChars) {
		ESCAPE_START.lastIndex = i;
		const next = ESCAPE_START.test(raw) ? ESCAPE_START.lastIndex - 1 : raw.length;
		const need = maxChars - out.length;
		if (next - i > need) return out + sliceHeadWellFormed(raw.slice(i, i + need + 1), need);
		out += raw.slice(i, next);
		if (next === raw.length) break;
		const end = skipEscapeSeq(raw, next);
		// Keep printable fragments of malformed sequences and discard their control introducers.
		i = end > next ? end : next + 1;
	}
	return out;
}

function findSpanningCsiStart(raw: string, boundary: number): number {
	// Only adjacent parameter/intermediate bytes can connect the cut to a CSI.
	let pos = boundary - 1;
	let byte = raw.charCodeAt(pos);
	while (byte >= 0x20 && byte <= 0x3f) byte = raw.charCodeAt(--pos);
	if (byte === 0x5b && raw.charCodeAt(pos - 1) === 0x1b) pos--;
	else if (byte !== 0x9b && !(byte === 0x1b && raw[pos + 1] === "[")) return -1;
	return skipEscapeSeq(raw, pos) > boundary ? pos : -1;
}

function findEnclosingEscapeStart(raw: string, boundary: number): number {
	if (boundary <= 0) return -1;
	let opener = Math.max(
		raw.lastIndexOf("\x1b]", boundary - 1),
		raw.lastIndexOf("\x1b_", boundary - 1),
		raw.lastIndexOf("\x1bP", boundary - 1),
		raw.lastIndexOf("\x9d", boundary - 1),
	);
	while (opener >= 0) {
		const end = skipEscapeSeq(raw, opener);
		if (end > boundary) return opener;
		if (end === -1 || opener === 0) break;
		opener = Math.max(
			raw.lastIndexOf("\x1b]", opener - 1),
			raw.lastIndexOf("\x1b_", opener - 1),
			raw.lastIndexOf("\x1bP", opener - 1),
			raw.lastIndexOf("\x9d", opener - 1),
		);
	}
	return findSpanningCsiStart(raw, boundary);
}

function extractCleanTail(raw: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (raw.length <= maxChars) return stripEscapeSeqs(raw);
	let fastStart = raw.length - maxChars;
	const firstCode = raw.charCodeAt(fastStart);
	if (firstCode >= 0xdc00 && firstCode <= 0xdfff) fastStart++;
	const candidate = raw.slice(fastStart);
	if (
		!hasEscOrTermCode(candidate) &&
		!(raw.charCodeAt(fastStart - 1) === 0x1b && candidate.charCodeAt(0) === 0x5c) &&
		findSpanningCsiStart(raw, fastStart) === -1
	) {
		return candidate;
	}
	const parts: string[] = [];
	let remaining = maxChars;
	let cursor = raw.length;
	while (remaining > 0 && cursor > 0) {
		let winStart = Math.max(0, cursor - remaining);
		if (winStart > 0) {
			const c = raw.charCodeAt(winStart);
			if (c >= 0xdc00 && c <= 0xdfff) winStart++;
		}
		// A single remaining code unit cannot accommodate the preceding surrogate pair.
		if (winStart === cursor) break;
		const enclosing = findEnclosingEscapeStart(raw, winStart);
		if (enclosing >= 0) winStart = enclosing;
		const clean = stripEscapeSeqs(raw.slice(winStart, cursor));
		if (clean.length >= remaining) {
			parts.push(clean.length > remaining ? sliceTailWellFormed(clean, remaining) : clean);
			remaining = 0;
			break;
		}
		if (clean) {
			parts.push(clean);
			remaining -= clean.length;
		}
		cursor = winStart;
	}
	parts.reverse();
	return parts.join("");
}

function preview(
	raw: string,
	color: ThemeColor,
	lines?: number,
	style: Pick<Block, "rail" | "background" | "diff" | "numbered" | "shell" | "headLines" | "tailLines" | "headText" | "tailText" | "tailSanitized"> = {},
): Block {
	if (style.headText !== undefined && style.tailText !== undefined) {
		return block("", color, { rail: "borderMuted", lines, clipped: true, ...style });
	}
	const isHeadTail = style.headLines !== undefined && style.tailLines !== undefined;
	const bounded = lines !== undefined || isHeadTail;
	const maxLen = isHeadTail ? PREVIEW_CHARS * 2 + 1 : PREVIEW_CHARS;
	const clipped = bounded && raw.length > maxLen;
	let text: string;
	if ((clipped && isHeadTail) || (isHeadTail && raw.length === PREVIEW_CHARS * 2 + 1 && raw.charCodeAt(PREVIEW_CHARS) === 10)) {
		const rawHead = raw.length === PREVIEW_CHARS * 2 + 1 && raw.charCodeAt(PREVIEW_CHARS) === 10
			? raw.slice(0, PREVIEW_CHARS)
			: stripEscapeSeqs(raw, PREVIEW_CHARS);
		const rawTail = raw.length === PREVIEW_CHARS * 2 + 1 && raw.charCodeAt(PREVIEW_CHARS) === 10
			? raw.slice(PREVIEW_CHARS + 1)
			: extractCleanTail(raw, PREVIEW_CHARS);
		// Only cache/sanitize head & tail separately when head has no escape sequence or trailing CR that could span the cut.
		if (rawHead !== "" && rawHead === lastHeadRaw) {
			text = `${lastHeadClean}\n${terminalText(rawTail)}`;
		} else if (!rawHead.endsWith("\r") && !hasEscCode(rawHead)) {
			text = `${sanitizeHead(rawHead)}\n${terminalText(rawTail)}`;
		} else {
			text = terminalText(`${rawHead}\n${rawTail}`);
		}
	} else {
		const sliced = clipped ? sliceHeadWellFormed(raw, PREVIEW_CHARS) : raw;
		text = terminalText(sliced);
	}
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

function paintPanelLine(
	rail: string,
	styledBody: string,
	bodyWidth: number,
	room: number,
	theme: Theme,
	background?: ThemeBg,
	bgAnsi = background ? theme.getBgAnsi(background) : "\x1b[49m",
	plainBody = false,
): string {
	const line = rail + styledBody;
	if (!background || bgAnsi === "\x1b[49m") return line;
	const fill = " ".repeat(Math.max(0, room - bodyWidth));
	let reapplied = line;
	if (!plainBody || rail.includes("\x1b")) {
		if (reapplied.includes("\x1b[49m")) reapplied = reapplied.replaceAll("\x1b[49m", `\x1b[49m${bgAnsi}`);
		if (reapplied.includes("\x1b[0m")) reapplied = reapplied.replaceAll("\x1b[0m", `\x1b[0m${bgAnsi}`);
		if (reapplied.includes("\x1b[m")) reapplied = reapplied.replaceAll("\x1b[m", `\x1b[m${bgAnsi}`);
	}
	return `${bgAnsi}${reapplied}${fill}\x1b[49m`;
}

export function paintPendingToolLine(line: string, width: number, theme: Theme): string {
	return paintPanelLine("", line, visibleWidth(line), width, theme, "toolPendingBg");
}

function drawDiffRow(
	line: string,
	theme: Theme,
	room: number,
	rail: string,
	fullscreen: boolean,
	addBg: string,
	delBg: string,
): string | undefined {
	if (!fullscreen || addBg === "\x1b[49m" || delBg === "\x1b[49m") return undefined;

	const indent = "  ";
	const avail = Math.max(1, room - indent.length);
	if (/^\s*\.\.\.$/.test(line)) {
		return rail + indent + theme.fg("dim", "…");
	}
	const match = /^([ +-])(\s*\d+) (.*)$/.exec(line);
	if (!match) return undefined;
	const [, sign, num, code] = match;
	const numColor: ThemeColor = sign === "+" ? "toolDiffAdded" : sign === "-" ? "toolDiffRemoved" : "muted";
	const codeBg = sign === "+" ? addBg : sign === "-" ? delBg : undefined;
	const numPart = theme.fg(numColor, num) + "  ";
	const numWidth = num.length + 2;
	const codeRoom = Math.max(0, avail - numWidth);
	const fit = fitPlainLine(code, codeRoom, "");
	const styledCode = theme.fg("toolOutput", fit.text);
	if (!codeBg) {
		return rail + indent + numPart + styledCode;
	}
	const fill = " ".repeat(Math.max(0, codeRoom - fit.width));
	return rail + indent + numPart + codeBg + styledCode + fill + "\x1b[49m";
}

function drawNumberedRow(
	line: string,
	theme: Theme,
	room: number,
	rail: string,
	color: ThemeColor,
	background?: ThemeBg,
	bgAnsi?: string,
): string | undefined {
	const match = /^(\s*\d+  )(.*)$/.exec(line);
	if (!match) return undefined;
	const [, numPrefix, code] = match;
	const fitPrefix = fitPlainLine(numPrefix, room, "");
	const codeRoom = Math.max(0, room - fitPrefix.width);
	const fitCode = fitPlainLine(code, codeRoom);
	const styled = theme.fg("dim", fitPrefix.text) + theme.fg(color, fitCode.text);
	return paintPanelLine(rail, styled, fitPrefix.width + fitCode.width, room, theme, background, bgAnsi, true);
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
	const bgAnsi = row.background ? theme.getBgAnsi(row.background) : "\x1b[49m";
	const formatLine = (text: string, color: ThemeColor, background?: ThemeBg, lineBgAnsi = "\x1b[49m"): string => {
		const fit = fitPlainLine(text, room);
		return paintPanelLine(rail, colorizeFg(theme, color, fit.text), fit.width, room, theme, background, lineBgAnsi, true);
	};
	const preSplit = row.headText !== undefined && row.tailText !== undefined;
	const sourceLines = preSplit
		? (row.headText!.includes("\n") ? row.headText!.split("\n") : [row.headText!])
		: (row.text.includes("\n") ? row.text.split("\n") : [row.text]);
	const totalLimit = headLimit + tailLimit;
	const hasRail = row.rail !== undefined;
	const tailBudget = room >= 16 ? Math.max(128, room * (tailLimit + 2) * 2) : Math.max(64, room * totalLimit * 4);
	const headVisual: string[] = [];
	const headWidths: number[] = [];
	let truncated = row.clipped ?? false;
	let headPhysConsumed = 0;
	const maxHeadVisual = row.clipped ? headLimit : totalLimit;
	for (let i = 0; i < sourceLines.length && headVisual.length <= totalLimit; i++) {
		const line = sourceLines[i];
		const need = (row.clipped ? headLimit : totalLimit) - headVisual.length;
		const wrapped = hasRail && row.clipped
			? wrapCachedHead(line, room, Math.max(1, need), true)
			: (hasRail ? { ...wrapPlainTextLimited(line, room, Math.max(1, need)), widths: undefined } : { lines: [line], widths: undefined, truncated: false });
		if (wrapped.truncated) truncated = true;
		for (let k = 0; k < wrapped.lines.length; k++) {
			headVisual.push(wrapped.lines[k]);
			headWidths.push(wrapped.widths ? wrapped.widths[k] : -1);
			if (row.clipped ? headVisual.length >= headLimit : headVisual.length > totalLimit) break;
		}
		headPhysConsumed = i + 1;
		if (headVisual.length >= maxHeadVisual && (row.clipped || truncated || i + 1 < sourceLines.length)) {
			if (i + 1 < sourceLines.length) truncated = true;
			break;
		}
	}
	if (!preSplit && !truncated && headVisual.length <= totalLimit && headPhysConsumed === sourceLines.length) {
		const out: string[] = new Array(headVisual.length);
		for (let i = 0; i < headVisual.length; i++) {
			const w = headWidths[i];
			out[i] = w >= 0 && w <= room
				? paintPanelLine(rail, colorizeFg(theme, row.color, headVisual[i]), w, room, theme, row.background, bgAnsi, true)
				: formatLine(headVisual[i], row.color, row.background, bgAnsi);
		}
		return out;
	}
	const tailSourceLines = preSplit
		? (row.tailText!.includes("\n") ? row.tailText!.split("\n") : [row.tailText!])
		: sourceLines;
	const tailVisual: Array<{ text: string; width: number }> = [];
	const cutIndex = row.tailCutOffsetFromEnd !== undefined
		? tailSourceLines.length - 1 - row.tailCutOffsetFromEnd
		: -1;
	for (let i = tailSourceLines.length - 1; i >= 0 && tailVisual.length < tailLimit; i--) {
		const line = tailSourceLines[i];
		const need = tailLimit - tailVisual.length;
		let parts: Array<{ text: string; width: number }>;
		const cutLine = i === cutIndex ? row.tailCutLine : undefined;
		if (!hasRail) {
			const fit = fitPlainLine(line, room);
			parts = [fit];
		} else if (cutLine !== undefined) {
			parts = wrapPlainTail(cutLine, room, need);
		} else if (isPlainAscii(line)) {
			parts = wrapPlainTail(line, room, need);
		} else if (!row.clipped || (cutIndex >= 0 && i > cutIndex)) {
			parts = wrapPlainTail(line, room, need);
		} else {
			const bounded = line.length > tailBudget;
			const rawSample = bounded ? sliceTailWellFormed(line, tailBudget) : line;
			const sample = row.tailSanitized === false ? terminalText(rawSample) : rawSample;
			parts = wrapPlainTail(sample, room, need);
		}
		for (let j = parts.length - 1; j >= 0 && tailVisual.length < tailLimit; j--) {
			tailVisual.push(parts[j]);
		}
	}
	tailVisual.reverse();
	const out: string[] = [];
	const headCount = Math.min(headLimit, headVisual.length);
	for (let i = 0; i < headCount; i++) {
		const w = headWidths[i];
		out.push(w >= 0 && w <= room
			? paintPanelLine(rail, colorizeFg(theme, row.color, headVisual[i]), w, room, theme, row.background, bgAnsi, true)
			: formatLine(headVisual[i], row.color, row.background, bgAnsi));
	}
	out.push(formatLine(hint, "dim"));
	for (let i = 0; i < tailVisual.length; i++) {
		const item = tailVisual[i];
		out.push(item.width <= room
			? paintPanelLine(rail, colorizeFg(theme, row.color, item.text), item.width, room, theme, row.background, bgAnsi, true)
			: formatLine(item.text, row.color, row.background, bgAnsi));
	}
	return out;
}

function drawBlock(row: Block, theme: Theme, width: number, rail: string, hint: string, fullscreen: boolean, animateDiamond = false): string[] {
	if (row.header) {
		const room = width - (rail ? fastPlainWidth(stripTerminalSequences(rail)) : 0);
		if (room < 1) return [];
		let plainW = 0;
		let canSkipTruncate = true;
		let rendered = "";
		let activeFg = "";
		let activeBold = false;
		const closeOpen = () => {
			if (activeBold) { rendered += "\x1b[22m"; activeBold = false; }
			if (activeFg) { rendered += "\x1b[39m"; activeFg = ""; }
		};
		for (let i = 0; i < row.header.length; i++) {
			const span = row.header[i];
			if (span.shell) {
				closeOpen();
				canSkipTruncate = false;
				rendered += highlightCommand(span.text, span.shell, theme);
				continue;
			}
			if (canSkipTruncate) {
				if (hasEscCode(span.text)) {
					canSkipTruncate = false;
				} else {
					plainW += fastPlainWidth(span.text);
					if (plainW > room) canSkipTruncate = false;
				}
			}
			if (i === 0 && animateDiamond) {
				closeOpen();
				rendered += span.text;
				continue;
			}
			const fg = theme.getFgAnsi(span.color ?? "toolTitle");
			const bold = Boolean(span.bold);
			if (fg !== activeFg) {
				if (activeBold) { rendered += "\x1b[22m"; activeBold = false; }
				if (activeFg) rendered += "\x1b[39m";
				if (fg) rendered += fg;
				activeFg = fg;
			}
			if (bold !== activeBold) {
				rendered += bold ? "\x1b[1m" : "\x1b[22m";
				activeBold = bold;
			}
			rendered += span.text;
		}
		closeOpen();
		return [rail + (canSkipTruncate ? rendered : truncateToWidth(rendered, room))];
	}
	const room = width - visibleWidth(rail);
	if (room < 1) return [];
	if (row.headLines !== undefined && row.tailLines !== undefined) {
		return drawHeadTail(row, theme, room, rail, hint);
	}
	const rendered: string[] = [];
	const limit = row.lines ?? Infinity;
	const rowBgAnsi = row.background ? theme.getBgAnsi(row.background) : "\x1b[49m";
	const addBgAnsi = row.diff && fullscreen ? theme.getBgAnsi("toolSuccessBg") : "\x1b[49m";
	const delBgAnsi = row.diff && fullscreen ? theme.getBgAnsi("toolErrorBg") : "\x1b[49m";
	function formatLine(text: string, color: ThemeColor, background?: ThemeBg, lineBgAnsi = "\x1b[49m"): string {
		const fit = fitPlainLine(text, room);
		return paintPanelLine(rail, theme.fg(color, fit.text), fit.width, room, theme, background, lineBgAnsi, true);
	}
	if (row.shell) {
		const wrapped = drawCommand(row.text, row.shell, theme, room);
		for (const line of wrapped.slice(0, limit)) rendered.push(rail + truncateToWidth(line, room) + "\x1b[39m");
		if (row.clipped || wrapped.length > limit) rendered.push(formatLine(hint, "dim"));
		return rendered;
	}
	let hidden = row.clipped ?? false;
	const sourceLines = row.text.includes("\n") ? row.text.split("\n") : [row.text];
	if (row.keepEnd) sourceLines.reverse();
	for (const line of sourceLines) {
		if (rendered.length === limit) {
			hidden = true;
			break;
		}
		if (row.diff) {
			const diffLine = drawDiffRow(line, theme, room, rail, fullscreen, addBgAnsi, delBgAnsi);
			if (diffLine !== undefined) {
				rendered.push(diffLine);
				continue;
			}
		}
		if (row.numbered) {
			const numLine = drawNumberedRow(line, theme, room, rail, row.color, row.background, rowBgAnsi);
			if (numLine !== undefined) {
				rendered.push(numLine);
				continue;
			}
		}
		const color = row.diff ? diffColor(line, row.color) : row.color;
		let background = row.background;
		let lineBgAnsi = rowBgAnsi;
		if (fullscreen && row.background) {
			if (color === "toolDiffAdded") { background = "toolSuccessBg"; lineBgAnsi = addBgAnsi; }
			else if (color === "toolDiffRemoved") { background = "toolErrorBg"; lineBgAnsi = delBgAnsi; }
		}
		// Oversample enough for wide graphemes and wrapping at word boundaries.
		const budget = Math.max(64, room * (limit - rendered.length) * 4);
		const bounded = row.rail !== undefined && line.length > budget;
		let parts: readonly string[];
		if (row.keepEnd && row.rail && isPlainAscii(line) && bounded) {
			const tailRes = wrapAsciiTail(line, room, limit - rendered.length);
			parts = tailRes.lines;
			hidden ||= tailRes.truncated;
		} else {
			hidden ||= bounded;
			let source = line;
			if (bounded) source = row.keepEnd ? sliceTailWellFormed(line, budget) : sliceHeadWellFormed(line, budget);
			parts = row.rail ? wrapPlainText(source, room) : [source];
		}
		if (row.keepEnd) {
			for (let j = parts.length - 1; j >= 0; j--) {
				if (rendered.length === limit) {
					hidden = true;
					break;
				}
				rendered.push(formatLine(parts[j], color, background, lineBgAnsi));
			}
		} else {
			for (const part of parts) {
				if (rendered.length === limit) {
					hidden = true;
					break;
				}
				// A wide grapheme cannot fit a one-column viewport.
				rendered.push(formatLine(part, color, background, lineBgAnsi));
			}
		}
	}
	if (hidden) rendered.push(formatLine(hint, "dim"));
	if (row.keepEnd) rendered.reverse();
	return rendered;
}

export function toolRowLayout(width: number, fullscreen: boolean, pad: number, frame: string) {
	const desiredPad = fullscreen ? 2 : pad;
	const padding = " ".repeat(Math.min(desiredPad, Math.max(0, width - 4)));
	const innerWidth = width - padding.length;
	const bar = innerWidth >= 4 ? frame : "";
	const gutter = bar ? `${bar} ` : "";
	const afterGutter = innerWidth - visibleWidth(gutter);
	const desiredRight = fullscreen ? 2 : 0;
	const bodyWidth = afterGutter - Math.min(desiredRight, Math.max(0, afterGutter - 1));
	return { prefix: padding + gutter, separator: bar ? padding + bar : "", bodyWidth, railColumn: bar ? padding.length : -1 };
}

// Pi renders the call and result separately, with a shared state object per execution.
interface ToolActivity {
	callHeight: number;
	callPhase?: number;
	requestFrame?: () => void;
}
interface ToolSummary {
	editDiff?: { added: number; removed: number };
	codemodeCalls?: number;
	codemodeErrors?: number;
	startedId?: string;
	agentFailed?: boolean;
	agentBadge?: { text: string; color: ThemeColor };
}
interface ToolExecutionMeta {
	summary?: ToolSummary;
	applySummary?: (summary: ToolSummary) => void;
}
const toolActivities = new WeakMap<object, ToolActivity>();
const toolMeta = new WeakMap<object, ToolExecutionMeta>();

function summaryEqual(a?: ToolSummary, b?: ToolSummary): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.editDiff?.added === b.editDiff?.added &&
		a.editDiff?.removed === b.editDiff?.removed &&
		a.codemodeCalls === b.codemodeCalls &&
		a.codemodeErrors === b.codemodeErrors &&
		a.startedId === b.startedId &&
		a.agentFailed === b.agentFailed &&
		a.agentBadge?.text === b.agentBadge?.text &&
		a.agentBadge?.color === b.agentBadge?.color;
}

class ToolRows implements Component {
	private activity?: ToolActivity;
	private animation?: ToolRailAnimation;
	private railColumn = -1;
	private width?: number;
	private rendered: string[] = [];
	private theme?: Theme;
	private themeColors?: unknown;
	private themeName?: string;
	private colorMode?: TerminalColorMode;
	private blocks: Block[] = [];
	private blockCache = new Map<Block, string[]>();
	private cacheWidth = -1;
	private cacheColorMode?: TerminalColorMode;
	private cachePad = -1;
	private cacheHint = "";
	private cacheFrame?: ThemeColor;
	private cacheFullscreen = false;
	private cacheThemeColors?: unknown;
	private layoutPrefix = "";
	private layoutSeparator = "";
	private layoutBodyWidth = 0;
	private layoutRailColumn = -1;
	codemodeCache?: CodemodeWindowCache;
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
		activity?: ToolActivity,
	): this {
		const themeColors = theme.colors;
		const themeName = theme.name;
		const colorMode = theme.getColorMode();
		let sameBlocks = this.blocks.length === blocks.length;
		if (sameBlocks) {
			for (let i = 0; i < blocks.length; i++) {
				const value = blocks[i];
				const old = this.blocks[i];
				if (value === old) continue;
				if (
					value.native !== old.native || value.text !== old.text ||
					value.headText !== old.headText || value.tailText !== old.tailText ||
					value.tailSanitized !== old.tailSanitized ||
					value.lines !== old.lines ||
					value.headLines !== old.headLines || value.tailLines !== old.tailLines ||
					value.color !== old.color || value.rail !== old.rail ||
					value.background !== old.background || value.diff !== old.diff ||
					value.numbered !== old.numbered || value.shell !== old.shell ||
					value.clipped !== old.clipped || value.keepEnd !== old.keepEnd ||
					value.tailCutLine !== old.tailCutLine || value.tailCutOffsetFromEnd !== old.tailCutOffsetFromEnd ||
					!headerEqual(value.header, old.header)
				) {
					sameBlocks = false;
					break;
				}
			}
		}
		const layoutChanged = this.theme !== theme || this.themeColors !== themeColors || this.themeName !== themeName ||
			this.colorMode !== colorMode || this.pad !== pad || this.hint !== hint || this.frame !== frame ||
			this.fullscreen !== fullscreen || this.activity !== activity;
		if (layoutChanged) {
			this.invalidate();
		} else if (this.separateResult !== separateResult || !sameBlocks) {
			this.width = undefined;
			this.nativeBounds = undefined;
			this.nativeBody?.invalidate();
			if (blocks.length <= 2) {
				this.blockCache.clear();
			} else if (blocks.length < this.blocks.length) {
				const active = new Set(blocks);
				for (const key of this.blockCache.keys()) {
					if (!active.has(key)) this.blockCache.delete(key);
				}
			}
		}
		this.frame = frame;
		this.activity = activity;
		this.animation = activity ? (this.animation ?? new ToolRailAnimation()) : undefined;
		this.fullscreen = fullscreen;
		this.separateResult = separateResult;
		this.theme = theme;
		this.themeColors = themeColors;
		this.themeName = themeName;
		this.colorMode = colorMode;
		this.blocks = blocks;
		this.pad = pad;
		this.hint = hint;
		this.nativeBody = nativeBody;
		return this;
	}

	invalidate(): void {
		this.width = undefined;
		this.nativeBounds = undefined;
		this.blockCache.clear();
		this.cacheWidth = -1;
		this.cacheThemeColors = undefined;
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
		const theme = this.theme;
		const lines = width === this.width && !this.nativeBounds && theme &&
			theme.colors === this.themeColors && theme.name === this.themeName &&
			theme.getColorMode() === this.colorMode
			? this.rendered
			: this.renderLayout(width);
		if (!this.activity || !this.animation || !theme || !lines.length || this.railColumn < 0) return lines;
		this.activity.requestFrame?.();
		if (!this.separateResult) {
			this.activity.callHeight = lines.length;
			this.activity.callPhase = activityPhase();
			return this.animation.render(lines, theme, this.activity.callPhase, this.railColumn, 0);
		}
		const phase = ((this.activity.callPhase ?? activityPhase()) + 2 * this.activity.callHeight) % 32;
		return this.animation.render(lines, theme, phase, this.railColumn);
	}

	private renderLayout(width: number): string[] {
		const theme = this.theme;
		if (!theme || width < 1) return [];
		const themeColors = theme.colors;
		const themeName = theme.name;
		const colorMode = theme.getColorMode();
		const themeChanged = themeColors !== this.themeColors || themeName !== this.themeName || colorMode !== this.colorMode;
		if (themeChanged) {
			this.themeColors = themeColors;
			this.themeName = themeName;
			this.colorMode = colorMode;
			this.width = undefined;
			this.nativeBounds = undefined;
			this.blockCache.clear();
			this.cacheWidth = -1;
			this.cacheThemeColors = undefined;
			this.nativeBody?.invalidate();
		}
		// Native controls can redraw on input without a tool update. Reuse the panel when their lines are unchanged.
		let updatedBody: readonly string[] | undefined;
		if (width === this.width) {
			if (!this.nativeBounds) return this.rendered;
			updatedBody = this.nativeBody?.render(this.nativeBounds.width);
			if (updatedBody === this.nativeLines) return this.rendered;
		}
		const layoutMatches = !themeChanged &&
			this.cacheThemeColors === themeColors &&
			this.cacheWidth === width &&
			this.cacheColorMode === colorMode &&
			this.cachePad === this.pad &&
			this.cacheHint === this.hint &&
			this.cacheFrame === this.frame &&
			this.cacheFullscreen === this.fullscreen;
		let prefix: string;
		let separator: string;
		let bodyWidth: number;
		let railColumn: number;
		if (layoutMatches) {
			prefix = this.layoutPrefix;
			separator = this.layoutSeparator;
			bodyWidth = this.layoutBodyWidth;
			railColumn = this.layoutRailColumn;
		} else {
			const frame = this.animation ? "│" : this.frame ? theme.fg(this.frame, this.frame === "error" ? "┃" : "│") : "";
			const layout = toolRowLayout(width, this.fullscreen, this.pad, frame);
			prefix = this.layoutPrefix = layout.prefix;
			separator = this.layoutSeparator = layout.separator;
			bodyWidth = this.layoutBodyWidth = layout.bodyWidth;
			railColumn = this.layoutRailColumn = layout.railColumn;
			this.blockCache.clear();
			this.cacheWidth = width;
			this.cacheColorMode = colorMode;
			this.cachePad = this.pad;
			this.cacheHint = this.hint;
			this.cacheFrame = this.frame;
			this.cacheFullscreen = this.fullscreen;
			this.cacheThemeColors = themeColors;
		}
		this.railColumn = railColumn;
		const rendered: string[] = [];
		if (this.fullscreen && this.separateResult && this.blocks.length) {
			rendered.push(separator);
		}
		this.nativeBounds = undefined;
		const blocks = this.blocks;
		const cache = this.blockCache;
		const pendingTool = Boolean(this.activity && !this.separateResult);
		for (let b = 0; b < blocks.length; b++) {
			const row = blocks[b];
			const rail = !this.fullscreen && !this.activity && row.rail && bodyWidth > 2 ? `${theme.fg(row.rail, "│")} ` : "";
			if (row.native) {
				const railWidth = visibleWidth(rail);
				const room = bodyWidth - railWidth;
				const lines = updatedBody ?? row.native.render(room);
				this.nativeLines = lines;
				this.nativeBounds = { x: visibleWidth(prefix) + railWidth, y: rendered.length, width: room, height: lines.length };
				for (const line of lines) {
					if (isInlineImageRow(line)) rendered.push(prefix + rail + line);
					else rendered.push(prefix + paintPanelLine(rail, theme.fg(row.color, line), visibleWidth(line) + railWidth, bodyWidth, theme, pendingTool ? "toolPendingBg" : row.background));
				}
			} else {
				let blockLines = cache.get(row);
				if (!blockLines) {
					if (!row.header && row.text === "" && row.headText === undefined && !row.background && !row.rail) {
						blockLines = [separator];
					} else {
						const animateDiamond = railColumn >= 0 && !!this.animation && !this.separateResult && b === 0;
						const rawLines = drawBlock(row, theme, bodyWidth, rail, this.hint, this.fullscreen, animateDiamond);
						if (pendingTool) {
							blockLines = rawLines.map(line => prefix + paintPendingToolLine(line, bodyWidth, theme));
						} else if (prefix) {
							if (rawLines.length === 1) {
								blockLines = [prefix + rawLines[0]];
							} else {
								blockLines = new Array<string>(rawLines.length);
								for (let k = 0; k < rawLines.length; k++) blockLines[k] = prefix + rawLines[k];
							}
						} else {
							blockLines = rawLines;
						}
					}
					cache.set(row, blockLines);
				}
				for (let i = 0; i < blockLines.length; i++) rendered.push(blockLines[i]);
			}
		}
		if (cache.size > blocks.length * 2 + 16) {
			const active = new Set(blocks);
			for (const key of cache.keys()) {
				if (!active.has(key)) cache.delete(key);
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
		s.text === b[i].text && s.color === b[i].color && s.bold === b[i].bold && s.shell === b[i].shell,
	);
}

function rows(
	theme: Theme,
	context: Context,
	blocks: Block[],
	fullscreen: boolean,
	hasRail: boolean,
	{ separateResult = false, frameColor = statusColor(context), nativeBody, codemodeCache, requestFrame }: {
		separateResult?: boolean;
		frameColor?: ThemeColor;
		nativeBody?: NativeToolBody;
		codemodeCache?: CodemodeWindowCache;
		requestFrame?: () => void;
	},
): Component {
	const component = context.lastComponent instanceof ToolRows ? context.lastComponent : new ToolRows();
	component.codemodeCache = codemodeCache;
	const key = context.keyText("app.tools.expand");
	const frame = fullscreen && hasRail ? frameColor : undefined;
	let activity: ToolActivity | undefined;
	if (context.isPartial && !context.isError) {
		activity = toolActivities.get(context.state);
		if (!activity) {
			activity = { callHeight: 0, requestFrame };
			toolActivities.set(context.state, activity);
		}
	}
	return component.update(theme, blocks, context.outputPad, key ? `… more · ${key}` : "… more", frame, fullscreen, separateResult, nativeBody, activity);
}

function renderNativeBody(context: Context, render: (context: Context) => Component): NativeToolBody | undefined {
	const previous = context.lastComponent instanceof ToolRows ? context.lastComponent.nativeBody : undefined;
	try {
		const component = render({ ...context, lastComponent: previous?.component });
		return previous?.component === component ? previous : new NativeToolBody(component);
	} catch {
		// Match Pi's native renderer fallback, using the Slate layout for the raw arguments or result.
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
		return { details: { ...fields(event.details), slateEmptyShellOutput: true } };
	}
}

function toolRunning(context: Context): boolean {
	return context.executionStarted && context.isPartial && !context.isError;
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

function headline(name: string, args: Fields, cwd: string, runVerb = "Ran"): { text: string; verb: string; path?: string } {
	const description = singleLine(string(args.description)) || singleLine(string(args.summary));
	const file = string(args.path) || string(args.file_path);
	const path = pathLabel(file, cwd);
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
	if (name === "read" && basename(file) === "SKILL.md") {
		const skill = basename(dirname(file));
		if (skill && skill !== "." && skill !== "..") return { text: `Skill ${skill}`, verb: "Skill", path: skill };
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
		return { text: `${runVerb} ${summary}`, verb: runVerb };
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

function countDiffChanges(diff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diff.split(/\r?\n/)) {
		const first = line[0];
		if (first === "+" && !line.startsWith("+++")) added++;
		else if (first === "-" && !line.startsWith("---")) removed++;
	}
	return { added, removed };
}

function summarizeCodemodeCalls(calls: unknown): { total: number; errors: number } | undefined {
	if (!Array.isArray(calls)) return undefined;
	let total = 0;
	let errors = 0;
	for (const rawCall of calls) {
		if (!rawCall || typeof rawCall !== "object") continue;
		const call = rawCall as Fields;
		if (!singleLine(string(call.name))) continue;
		total++;
		if (string(call.status) === "error") errors++;
	}
	return { total, errors };
}

function countImages(content: AgentToolResult<unknown>["content"]): number {
	let images = 0;
	for (const item of content) {
		if (item.type === "image") images++;
	}
	return images;
}

function buildCallHeader(
	name: string,
	args: Fields,
	theme: Theme,
	context: Context,
	folded = false,
	summary?: ToolSummary,
): HeaderSpan[] {
	const running = toolRunning(context);
	const info = headline(name, args, context.cwd, running ? "Running" : context.isPartial ? "Run" : "Ran");
	const time = context.durationMs;
	const suffix = time !== undefined && (time >= 1000 || name === "codemode") ? ` · ${duration(time)}` : "";
	const effectiveError = context.isError || summary?.agentFailed === true;
	const glyph = effectiveError ? "✗ " : running ? "▸ " : context.isPartial ? "◇ " : "✓ ";

	const text = singleLine(info.text);
	const verb = info.verb;
	const rest = text.slice(verb.length);

	if (folded) {
		const checkColor: ThemeColor = name === "edit" || name === "write" ? "success" : "dim";
		const spans: HeaderSpan[] = [
			{ text: glyph, color: checkColor },
			{ text: verb, color: "muted" },
		];
		if (rest) spans.push({ text: rest, color: "muted" });
		if (name === "write") {
			const content = string(args.content);
			if (content) {
				const count = content.replace(/\r?\n$/, "").split(/\r?\n/).length;
				spans.push({ text: ` +${count}`, color: "toolDiffAdded" });
			}
		} else if (name === "edit" && summary?.editDiff) {
			const { added, removed } = summary.editDiff;
			if (added > 0) spans.push({ text: ` +${added}`, color: "toolDiffAdded" });
			if (removed > 0) spans.push({ text: ` -${removed}`, color: "toolDiffRemoved" });
		} else if (name === "bg_run" && summary?.startedId) {
			spans.push({ text: ` · ${summary.startedId}`, color: "dim" });
		} else if (name === "codemode" && summary?.codemodeCalls) {
			const calls = summary.codemodeCalls;
			spans.push({ text: ` · ${calls} ${calls === 1 ? "call" : "calls"}`, color: "dim" });
			if (summary.codemodeErrors) {
				spans.push({ text: " · ", color: "dim" });
				spans.push({ text: `${summary.codemodeErrors} failed`, color: "warning" });
			}
		} else if (name === "Agent" && summary?.agentBadge) {
			spans.push({ text: " · ", color: "dim" });
			spans.push({ text: summary.agentBadge.text, color: summary.agentBadge.color });
		}
		if (suffix) spans.push({ text: suffix, color: "dim" });
		return spans;
	}

	if (executionTools.has(name)) {
		const indicatorColor: ThemeColor = effectiveError ? "error" : running ? toolActivityColor(theme) : "accent";
		return [
			{ text: glyph, color: indicatorColor },
			{ text: verb, color: effectiveError ? "error" : "toolTitle", bold: true },
			{ text: rest + suffix, color: "toolTitle" },
		];
	}

	const indicatorSpan: HeaderSpan = effectiveError
		? { text: glyph, color: "error" }
		: context.isPartial
			? { text: glyph, color: running ? toolActivityColor(theme) : "accent" }
			: { text: glyph, color: "accent" };

	const verbColor: ThemeColor = effectiveError ? "error" : "toolTitle";
	const spans: HeaderSpan[] = [
		indicatorSpan,
		{ text: verb, color: verbColor, bold: true },
	];

	if (info.path && !effectiveError && rest.startsWith(` ${info.path}`)) {
		spans.push({ text: " ", color: "toolTitle" });
		spans.push({ text: info.path, color: "mdCode" });
		const tail = rest.slice(1 + info.path.length) + suffix;
		if (tail) spans.push({ text: tail, color: "muted" });
	} else if ((name === "grep" || name === "search") && !effectiveError) {
		const match = /^ ("(?:[^"\\]|\\.)*")(.*)$/.exec(rest);
		if (match) {
			spans.push({ text: " ", color: "toolTitle" });
			spans.push({ text: match[1], color: "success" });
			const tail = match[2] + suffix;
			if (tail) spans.push({ text: tail, color: "toolTitle" });
		} else if (rest + suffix) {
			spans.push({ text: rest + suffix, color: verbColor });
		}
	} else if (name === "codemode" && !context.isPartial && summary?.codemodeCalls) {
		const calls = summary.codemodeCalls;
		const callLabel = ` · ${calls} ${calls === 1 ? "call" : "calls"}`;
		const failLabel = summary.codemodeErrors && !effectiveError ? ` · ${summary.codemodeErrors} failed` : "";
		spans.push({ text: rest + callLabel + failLabel + suffix, color: verbColor });
	} else {
		if (rest + suffix) spans.push({ text: rest + suffix, color: verbColor });
	}
	return spans;
}

function findTailCutLine(
	raw: string,
	tail: string,
	maxTailLines = 3,
): { line?: string; offsetFromEnd: number } | undefined {
	// Locate the cut in the same sanitized text that expanded output wraps. Keep
	// the original bounded suffix path for mixed output above Pi's default limit.
	const recoverUnicode = raw.length <= DEFAULT_MAX_BYTES;
	if (!recoverUnicode) {
		const trailingBreak = tail.endsWith("\n") ? (tail.endsWith("\r\n") ? 2 : 1) : 0;
		const effectiveTailEnd = tail.length - trailingBreak;
		if (effectiveTailEnd <= 0 || raw.length <= tail.length) return undefined;
		let nlCount = 0;
		let firstNl = effectiveTailEnd;
		let searchFrom = 0;
		while (searchFrom < effectiveTailEnd) {
			const nl = tail.indexOf("\n", searchFrom);
			if (nl === -1 || nl >= effectiveTailEnd) break;
			if (nlCount === 0) firstNl = nl;
			nlCount++;
			if (nlCount >= maxTailLines) return { offsetFromEnd: nlCount };
			searchFrom = nl + 1;
		}
		let cutInTailEnd = firstNl;
		if (cutInTailEnd > 0 && tail.charCodeAt(cutInTailEnd - 1) === 13) cutInTailEnd--;
		// Fast exit before touching `raw` if the tail cut segment already contains non-ASCII.
		if (!isPlainAsciiRange(tail, 0, cutInTailEnd)) return { offsetFromEnd: nlCount };
		if (!raw.endsWith(tail)) return undefined;
		const tailStart = raw.length - tail.length;
		if (tailStart <= 0) return undefined;
		let cutLineStart = tailStart;
		while (cutLineStart > 0) {
			const c = raw.charCodeAt(cutLineStart - 1);
			if (c === 10) break;
			if (c < 0x20 || c > 0x7e) return { offsetFromEnd: nlCount };
			cutLineStart--;
		}
		if (cutLineStart >= tailStart) return { offsetFromEnd: nlCount + 1 };
		return { line: raw.slice(cutLineStart, tailStart + cutInTailEnd), offsetFromEnd: nlCount };
	}
	const fullText = terminalText(raw);
	const suffix = terminalText(tail);
	const tailStart = fullText.length - suffix.length;
	if (tailStart <= 0 || !fullText.endsWith(suffix)) return undefined;
	const trailingBreak = tail.endsWith("\n") ? (suffix.endsWith("\r\n") ? 2 : 1) : 0;
	const effectiveEnd = fullText.length - trailingBreak;
	if (effectiveEnd <= tailStart) return undefined;
	let nlCount = 0;
	let firstNl = effectiveEnd;
	let searchFrom = tailStart;
	while (searchFrom < effectiveEnd) {
		const nl = fullText.indexOf("\n", searchFrom);
		if (nl === -1 || nl >= effectiveEnd) break;
		if (nlCount === 0) firstNl = nl;
		nlCount++;
		if (nlCount >= maxTailLines) return { offsetFromEnd: nlCount };
		searchFrom = nl + 1;
	}
	let cutLineEnd = firstNl;
	if (cutLineEnd > tailStart && fullText.charCodeAt(cutLineEnd - 1) === 13) cutLineEnd--;
	const cutLineStart = fullText.lastIndexOf("\n", tailStart - 1) + 1;
	if (cutLineStart >= tailStart) return { offsetFromEnd: nlCount + 1 };
	return { line: fullText.slice(cutLineStart, cutLineEnd), offsetFromEnd: nlCount };
}

function getText(content: AgentToolResult<unknown>["content"], name: string, maxChars: number, keepEnd: boolean, headTail = false): {
	text: string;
	images: number;
	clipped: boolean;
	tailCutLine?: string;
	tailCutOffsetFromEnd?: number;
	headText?: string;
	tailText?: string;
	tailSanitized?: boolean;
} {
	if (headTail && maxChars > 0) {
		if (content.length === 1) {
			const only = content[0];
			if (only.type === "text") {
				const raw = only.text;
				if (raw.length > maxChars * 2) {
					// Avoid holding SlicedStrings into >32KB parents across frames.
					const detach = (s: string) => raw.length > 32768 ? Buffer.from(s, "utf16le").toString("utf16le") : s;
					const rawHeadSlice = sliceHeadWellFormed(raw, maxChars);
					const headCleanMatch = rawHeadSlice !== "" && rawHeadSlice === lastHeadRaw;
					const head = headCleanMatch ? rawHeadSlice : stripEscapeSeqs(raw, maxChars);
					const tail = extractCleanTail(raw, maxChars);
					const cut = findTailCutLine(raw, tail);
					if (headCleanMatch || (!head.endsWith("\r") && !hasEscCode(head))) {
						const headText = headCleanMatch ? lastHeadClean : sanitizeHead(detach(head));
						const deferTailSanitize = raw.length > DEFAULT_MAX_BYTES && tail.indexOf("\n") === -1;
						const tailText = deferTailSanitize ? detach(sliceTailWellFormed(tail, 2048)) : terminalText(detach(tail));
						return {
							text: "",
							headText,
							tailText,
							tailSanitized: !deferTailSanitize,
							images: 0,
							clipped: true,
							tailCutLine: cut?.line,
							tailCutOffsetFromEnd: cut?.offsetFromEnd,
						};
					}
					return {
						text: `${head}\n${tail}`,
						images: 0,
						clipped: true,
						tailCutLine: cut?.line,
						tailCutOffsetFromEnd: cut?.offsetFromEnd,
					};
				}
				return { text: raw, images: 0, clipped: false };
			}
			return { text: "", images: only.type === "image" ? 1 : 0, clipped: false };
		}
		let totalLen = 0;
		let textCount = 0;
		let totalImages = 0;
		let hasEscape = false;
		for (let i = 0; i < content.length; i++) {
			const item = content[i];
			if (item.type === "image") totalImages++;
			else if (item.type === "text") {
				if (textCount > 0) totalLen++;
				totalLen += item.text.length;
				textCount++;
				if (!hasEscape && HAS_ESC_OR_TERM.test(item.text)) {
					hasEscape = true;
				}
			}
		}
		if (textCount === 0) return { text: "", images: totalImages, clipped: false };
		if (totalLen <= DEFAULT_MAX_BYTES || hasEscape) {
			const parts: string[] = [];
			for (let i = 0; i < content.length; i++) {
				const item = content[i];
				if (item.type === "text") parts.push(item.text);
			}
			const joined = parts.length === 1 ? parts[0] : parts.join("\n");
			if (totalLen <= maxChars * 2) {
				return { text: joined, images: totalImages, clipped: false };
			}
			const head = stripEscapeSeqs(joined, maxChars);
			const tail = extractCleanTail(joined, maxChars);
			const cut = findTailCutLine(joined, tail);
			return {
				text: `${head}\n${tail}`,
				images: totalImages,
				clipped: true,
				tailCutLine: cut?.line,
				tailCutOffsetFromEnd: cut?.offsetFromEnd,
			};
		}
		let headRemain = maxChars;
		const headParts: string[] = [];
		for (let i = 0; i < content.length && headRemain > 0; i++) {
			const item = content[i];
			if (item.type !== "text") continue;
			if (headParts.length > 0) {
				headParts.push("\n");
				headRemain--;
				if (headRemain <= 0) break;
			}
			const t = item.text;
			if (t.length <= headRemain) {
				headParts.push(t);
				headRemain -= t.length;
			} else {
				headParts.push(sliceHeadWellFormed(t, headRemain));
				headRemain = 0;
			}
		}
		let tailRemain = maxChars;
		const tailParts: string[] = [];
		let cutItemText: string | undefined;
		for (let i = content.length - 1; i >= 0 && tailRemain > 0; i--) {
			const item = content[i];
			if (item.type !== "text") continue;
			if (tailParts.length > 0) {
				tailParts.push("\n");
				tailRemain--;
				if (tailRemain <= 0) break;
			}
			const t = item.text;
			if (t.length <= tailRemain) {
				tailParts.push(t);
				tailRemain -= t.length;
			} else {
				tailParts.push(sliceTailWellFormed(t, tailRemain));
				cutItemText = t;
				tailRemain = 0;
			}
		}
		tailParts.reverse();
		const tailJoined = tailParts.join("");
		const cut = cutItemText !== undefined ? findTailCutLine(cutItemText, tailJoined) : undefined;
		return {
			text: `${headParts.join("")}\n${tailJoined}`,
			images: totalImages,
			clipped: true,
			tailCutLine: cut?.line,
			tailCutOffsetFromEnd: cut?.offsetFromEnd,
		};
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
		if (clipped) chunk = keepEnd ? sliceTailWellFormed(value, remaining) : sliceHeadWellFormed(value, remaining);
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

function agentCollapsedBadge(details: Fields): { text: string; color: ThemeColor } | undefined {
	const status = string(details.status);
	const outcome = agentStatuses.get(status);
	if (!outcome || status === "completed" || status === "running" || status === "error") return undefined;
	const parts = status === "background"
		? [outcome[0], string(details.agentId), string(details.modelName)]
		: [outcome[0], string(details.agentId)];
	const text = parts.map(singleLine).filter(Boolean).join(" · ");
	return text ? { text, color: status === "steered" || status === "aborted" ? "warning" : "muted" } : undefined;
}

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

interface CodemodeObjCacheEntry {
	name: unknown;
	status: unknown;
	durationMs: unknown;
	cost: unknown;
	error: unknown;
	args: unknown;
	blocks: Block[];
}

interface CodemodeWindowCache {
	expanded: boolean;
	cwd: string;
	background: ThemeBg | undefined;
	byKey: Map<string, Block[]>;
	byObj: Map<object, CodemodeObjCacheEntry>;
}

function buildCodemodeCallBlocks(
	call: Fields,
	expanded: boolean,
	cwd: string,
	background?: ThemeBg,
): Block[] {
	const name = singleLine(string(call.name));
	if (!name) return [];
	const out: Block[] = [];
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
	out.push(block("", color, { header: spans, rail: "borderMuted", lines: 1 }));
	if (expanded && call.args) {
		const args = typeof call.args === "string" ? call.args : JSON.stringify(call.args);
		out.push(preview(args, "muted"));
	}
	const error = string(call.error);
	if (expanded && error) {
		const body = preview(error, "error", undefined, { background });
		if (body.text.trim()) out.push(body);
	}
	return out;
}

function codemodeCalls(
	details: Fields,
	expanded: boolean,
	isPartial: boolean,
	cwd: string,
	background: ThemeBg | undefined,
	prevCache?: CodemodeWindowCache,
): { blocks: Block[]; cache?: CodemodeWindowCache } {
	if (!Array.isArray(details.calls)) return { blocks: [] };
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
	const sameContext = prevCache !== undefined && prevCache.expanded === expanded && prevCache.cwd === cwd && prevCache.background === background;
	const byKey = sameContext ? prevCache.byKey : new Map<string, Block[]>();
	const byObj = sameContext ? prevCache.byObj : new Map<object, CodemodeObjCacheEntry>();
	for (let index = first; index < calls.length; index++) {
		const rawCall = calls[index];
		if (!rawCall || typeof rawCall !== "object") continue;
		const call = rawCall as Fields;
		const args = call.args;
		if (args === undefined || args === null || typeof args !== "object") {
			const cachedObj = sameContext ? byObj.get(rawCall) : undefined;
			let built: Block[] | undefined;
			if (
				cachedObj &&
				cachedObj.name === call.name &&
				cachedObj.status === call.status &&
				cachedObj.durationMs === call.durationMs &&
				cachedObj.cost === call.cost &&
				cachedObj.error === call.error &&
				cachedObj.args === args
			) {
				built = cachedObj.blocks;
			} else {
				const key = `${String(call.name ?? "")}\0${String(call.status ?? "")}\0${String(call.durationMs ?? "")}\0${String(call.cost ?? "")}\0${String(call.error ?? "")}\0${typeof args === "string" ? args : ""}`;
				built = sameContext ? byKey.get(key) : undefined;
				if (!built) {
					built = buildCodemodeCallBlocks(call, expanded, cwd, background);
					byKey.set(key, built);
				}
				byObj.set(rawCall, {
					name: call.name,
					status: call.status,
					durationMs: call.durationMs,
					cost: call.cost,
					error: call.error,
					args,
					blocks: built,
				});
			}
			for (let k = 0; k < built.length; k++) blocks.push(built[k]);
		} else {
			// Mutable object args can be updated in place; rebuild directly rather than caching by identity.
			const built = buildCodemodeCallBlocks(call, expanded, cwd, background);
			for (let k = 0; k < built.length; k++) blocks.push(built[k]);
		}
	}
	if (byObj.size > Math.max(64, window * 4)) byObj.clear();
	if (byKey.size > Math.max(64, window * 4)) byKey.clear();
	return { blocks, cache: { expanded, cwd, background, byKey, byObj } };
}

const SHELL_ERROR_STATUS = /^(?:Command exited with code \d+|exit code \d+|Command aborted[^\r\n]*|Command timed out[^\r\n]*)$/;

function splitShellErrorStatus(text: string): { body: string; status?: string } {
	const clean = text.replace(/\r?\n$/, "");
	const nl = clean.lastIndexOf("\n");
	const lastLine = (nl < 0 ? clean : clean.slice(nl + 1)).trimEnd();
	if (!SHELL_ERROR_STATUS.test(lastLine)) return { body: text };
	const before = nl < 0 ? "" : clean.slice(0, nl).replace(/\r?\n$/, "");
	return { body: before, status: lastLine };
}

function renderers(name: string, fullscreen: () => boolean, requestFrame?: () => void, native?: ToolRenderers): ToolRenderers {
	const shell = commandShells.get(name);
	const executionStyle = executionTools.has(name);
	const agent = name === "Agent" || name === "SubagentWorkflow";
	const { renderCall: nativeCall, renderResult: nativeResult } = native ?? {};
	return {
		renderShell: "self",
		renderCall(value: unknown, theme, context: Context) {
			const args = fields(value);
			const body = nativeCall && renderNativeBody(context, ctx => nativeCall(value, theme, ctx));
			const hasNativeUi = Boolean(body || (nativeResult && !agent));
			const full = fullscreen();
			let meta = toolMeta.get(context.state);
			if (!meta) {
				meta = {};
				toolMeta.set(context.state, meta);
			}
			const buildCall = (summary: ToolSummary | undefined, reuse?: Component) => {
				const effectiveFailed = context.isError || summary?.agentFailed === true;
				const folded = !context.expanded && !context.isPartial && !effectiveFailed && !hasNativeUi;
				// Custom call renderers control which arguments are safe to display.
				const header = buildCallHeader(name, body ? {} : args, theme, context, folded, summary);
				const blocks = [block(header.map((s) => s.text).join(""), "toolTitle", { header })];
				if (body) {
					blocks.push(block("", "toolOutput", { native: body, rail: "borderMuted" }));
				} else if (shell && args.command && !folded) {
					const command = string(args.command);
					blocks.push(preview(context.expanded ? command : scriptHeader(command, false).rest, "mdCode", context.expanded ? undefined : 2, {
						rail: context.isError ? "error" : context.isPartial ? "accent" : "borderMuted", shell,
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
				const frameColor: ThemeColor = effectiveFailed ? "error" : context.isPartial ? "accent" : "borderMuted";
				return rows(theme, reuse ? { ...context, lastComponent: reuse } : context, blocks, full, true, {
					frameColor, nativeBody: body, requestFrame,
				});
			};
			const component = buildCall(meta.summary);
			meta.applySummary = (nextSummary) => {
				if (summaryEqual(meta.summary, nextSummary)) return;
				meta.summary = nextSummary;
				buildCall(nextSummary, component);
			};
			return component;
		},
		renderResult(result, { expanded, isPartial }, theme, context: Context) {
			const details = fields(result.details);
			const framed = fullscreen();
			const status = name === "Agent" ? string(details.status) : "";
			const failed = context.isError || status === "error";
			const diff = name === "edit" ? string(details.diff) : "";
			const nextSummary: ToolSummary = {};
			if (name === "edit" && !context.isError && diff) {
				nextSummary.editDiff = countDiffChanges(diff);
			}
			if (name === "codemode" && !isPartial) {
				const counts = summarizeCodemodeCalls(details.calls);
				if (counts && counts.total > 0) {
					nextSummary.codemodeCalls = counts.total;
					if (counts.errors > 0) nextSummary.codemodeErrors = counts.errors;
				}
			}
			if (name === "bg_run" && !isPartial && !context.isError) {
				nextSummary.startedId = singleLine(string(details.id)) || undefined;
			}
			if (name === "Agent") {
				if (status === "error") nextSummary.agentFailed = true;
				else if (!isPartial) nextSummary.agentBadge = agentCollapsedBadge(details);
			}
			const hasSummary = Boolean(
				nextSummary.editDiff ||
				nextSummary.codemodeCalls ||
				nextSummary.startedId ||
				nextSummary.agentFailed ||
				nextSummary.agentBadge,
			);
			let meta = toolMeta.get(context.state);
			if (!meta) {
				meta = { summary: hasSummary ? nextSummary : undefined };
				toolMeta.set(context.state, meta);
			} else if (hasSummary || meta.summary) {
				if (meta.applySummary) meta.applySummary(nextSummary);
				else meta.summary = nextSummary;
			}
			const color: ThemeColor = failed ? "error" : shell ? "text" : "toolOutput";
			const background = (framed || isPartial) && !(executionStyle && failed) ? "toolPendingBg" : undefined;
			// Only the provider can draw its live workflow tree and foreground handoff hint.
			const liveAgent = !failed && (status === "running" || (name === "SubagentWorkflow" && string(details.taskId)));
			const body = nativeResult && (!agent || liveAgent) &&
				renderNativeBody(context, ctx => nativeResult(result, { expanded, isPartial }, theme, ctx));
			if (body) {
				const railColor: ThemeColor = failed ? "error" : isPartial ? "accent" : "borderMuted";
				const blocks = [block("", color, { native: body, rail: agent ? railColor : "borderMuted", background })];
				return rows(theme, context, blocks, framed, true, { separateResult: true, frameColor: railColor, nativeBody: body, requestFrame });
			}
			const folded = !expanded && !isPartial && !failed;
			if (folded) {
				const blocks: Block[] = [];
				const images = countImages(result.content);
				if (images) blocks.push(block(`${images} ${images === 1 ? "image" : "images"}`, "dim"));
				const unsupported = singleLine(string(details.imageUnsupportedByModel));
				if (unsupported) blocks.push(preview(`${unsupported} received an image placeholder`, "warning"));
				const full = string(details.fullOutputPath);
				const saveError = string(details.fullOutputError);
				if (full) blocks.push(preview(`Full output · ${full}`, "warning"));
				if (saveError) blocks.push(preview(`Could not save full output · ${saveError}`, "error", 2));
				if (fields(details.truncation).truncated) {
					blocks.push(block("Output truncated by tool", "warning", { rail: "borderMuted" }));
				}
				return rows(theme, context, blocks, framed, true, {
					separateResult: true, frameColor: "borderMuted", codemodeCache: undefined, requestFrame,
				});
			}
			const prevCodemode = context.lastComponent instanceof ToolRows ? context.lastComponent.codemodeCache : undefined;
			const codemode = name === "codemode" ? codemodeCalls(details, expanded, isPartial, context.cwd, background, prevCodemode) : undefined;
			const blocks = codemode?.blocks ?? [];
			const callBlockCount = blocks.length;
			const summary = name === "Agent" && !context.isError ? agentStatusBlock(details, expanded) : undefined;
			if (summary) blocks.push(summary);
			const hiddenRead = name === "read" && !context.isError && !expanded;
			const emptyShell = framed && details.slateEmptyShellOutput === true && shell && hasEmptyShellPlaceholder(result.content);
			const hideOutput = emptyShell || hiddenRead || (name === "codemode" && isPartial);
			const useHeadTail = executionStyle && !expanded && !failed;
			const keepEnd = !expanded && !useHeadTail && (executionStyle || failed);
			let maxChars = expanded ? Infinity : PREVIEW_CHARS;
			if (hideOutput) maxChars = 0;
			const output = hideOutput
				? { text: "", images: 0, clipped: false }
				: getText(result.content, name, maxChars, keepEnd, useHeadTail);
			if (diff && !context.isError) {
				blocks.push(preview(diff, "toolDiffContext", expanded ? undefined : 7, { diff: true, background }));
				if (expanded && output.text && output.text !== diff) blocks.push(preview(output.text, color, undefined, { background }));
			} else if (name === "read" && expanded && !context.isError && !output.images && output.text) {
				blocks.push(...readOutput(output.text, fields(context.args), details, background));
			} else if (output.headText !== undefined && output.tailText !== undefined) {
				const tailClean = output.tailText.endsWith("\n")
					? (output.tailText.endsWith("\r\n") ? output.tailText.slice(0, -2) : output.tailText.slice(0, -1))
					: output.tailText;
				if (output.headText.trimEnd() || tailClean.trimEnd()) {
					blocks.push({
						...preview("", color, undefined, {
							background,
							rail: executionStyle ? (failed ? "error" : isPartial ? "accent" : "borderMuted") : undefined,
							headLines: 2,
							tailLines: 3,
							headText: output.headText,
							tailText: tailClean,
							tailSanitized: output.tailSanitized,
						}),
						keepEnd,
						tailCutLine: output.tailCutLine,
						tailCutOffsetFromEnd: output.tailCutOffsetFromEnd,
					});
				}
			} else if (output.text.trimEnd()) {
				const lines = failed ? 4 : 5;
				const style: Pick<Block, "rail" | "background" | "headLines" | "tailLines"> = { background };
				if (executionStyle) style.rail = failed ? "error" : isPartial ? "accent" : "borderMuted";
				if (useHeadTail) {
					style.headLines = 2;
					style.tailLines = 3;
				}
				if (name === "read" && !context.isError && output.images && output.text.startsWith("Read image file [image/")) {
					style.background = undefined;
				}
				const shellSplit = shell && failed ? splitShellErrorStatus(output.text) : undefined;
				if (shellSplit?.status && shellSplit.body.trimEnd()) {
					const body = preview(
						shellSplit.body.replace(/\r?\n$/, ""),
						"text",
						expanded ? undefined : lines,
						{
							rail: "error",
							background: framed ? "toolPendingBg" : undefined,
						},
					);
					if (body.text.trimEnd()) {
						blocks.push({
							...body,
							clipped: body.clipped || output.clipped,
							keepEnd,
							tailCutLine: output.tailCutLine,
							tailCutOffsetFromEnd: output.tailCutOffsetFromEnd,
						});
						if (framed) blocks.push(block(""));
					}
					blocks.push(preview(shellSplit.status, "error", undefined, { rail: "error", background: undefined }));
				} else {
					const body = preview(
						output.text.replace(/\r?\n$/, ""),
						color,
						expanded || useHeadTail ? undefined : lines,
						style,
					);
					if (body.text.trimEnd()) {
						blocks.push({
							...body,
							clipped: body.clipped || output.clipped,
							keepEnd,
							tailCutLine: output.tailCutLine,
							tailCutOffsetFromEnd: output.tailCutOffsetFromEnd,
						});
					}
				}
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
			return rows(theme, context, blocks, framed, true, {
				separateResult: true,
				frameColor: summary?.color ?? (failed ? "error" : isPartial ? "accent" : "borderMuted"),
				codemodeCache: codemode?.cache,
				requestFrame,
			});
		},
	};
}

const styledPiTools = new Set(["read", "edit", "write", "ls", "find", "grep", "codemode", ...executionTools]);

export function resolveToolRenderer(name: string, next: Parameters<ToolRendererResolver>[1], fullscreen = () => true, requestFrame?: () => void): ToolRenderers {
	if (name === "Agent" || name === "SubagentWorkflow") return renderers(name, fullscreen, requestFrame, { renderResult: next()?.renderResult });
	return renderers(name, fullscreen, requestFrame, styledPiTools.has(name) ? undefined : next());
}
