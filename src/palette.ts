import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";

/**
 * Return the theme's foreground ANSI escape sequence for `token`, stripping any
 * trailing dim (`\x1b[2m`) so callers can combine intensity explicitly.
 */
export function fgAnsiFor(theme: Theme, token: ThemeColor): string {
	const raw = theme.getFgAnsi(token);
	return raw.endsWith("\x1b[2m") ? raw.slice(0, -4) : raw;
}

/** Return true when the active theme defines a non-transparent background for `token`. */
export function hasBg(theme: Theme, token: ThemeBg): boolean {
	return theme.getBgAnsi(token) !== "\x1b[49m";
}

/**
 * Apply a theme background token across `text` while re-asserting the background
 * after any internal `\x1b[49m` resets. No-ops when the token is transparent.
 */
export function paintBgPreservingResets(theme: Theme, token: ThemeBg, text: string): string {
	const bg = theme.getBgAnsi(token);
	if (!bg || bg === "\x1b[49m") return text;
	return `${bg}${text.replaceAll("\x1b[49m", bg)}\x1b[49m`;
}
