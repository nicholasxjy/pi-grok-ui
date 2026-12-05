import assert from "node:assert/strict";
import { test } from "node:test";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { grokTheme } from "../src/appearance.ts";
import { SessionHeader } from "../src/header.ts";
import { testTheme } from "./fixtures.ts";

function setup(mode: TUI["mode"], theme: Theme = testTheme) {
	const terminal = { rows: 40 };
	const view = { screen: [] as string[], focused: true, opened: [] as string[] };
	const keys: Pick<KeybindingsManager, "getKeys" | "matches"> = {
		getKeys: () => [], matches: (data, binding) => data === "\x1b[B" && binding === "tui.select.down",
	};
	const tui = { mode, terminal, requestRender() {}, getScreenLines: () => view.screen } as unknown as TUI;
	const header = new SessionHeader(tui, theme, {
		location: () => ({ branch: "main", directory: "~/资料/界中語" }), usage: () => "123 / 16k",
		keys: () => keys, model: () => "Some Model", canNavigate: () => view.focused,
		open: cmd => view.opened.push(cmd),
	}, true);
	return { header, terminal, view };
}

test("welcome layouts fit the available display cells across width and height changes", () => {
	for (const mode of ["fullscreen", "regular"] as const) {
		const { header, terminal } = setup(mode);
		for (const height of [8, 14, 20, 26, 32, 40]) {
			terminal.rows = height;
			for (const width of [1, 6, 12, 16, 22, 38, 89, 90, 100, 200]) {
				const rows = header.render(width);
				assert.ok(rows.every(row => visibleWidth(row) <= width), `${mode} at ${width}×${height}`);
				if (mode === "fullscreen") assert.ok(rows.length <= height - 5);
			}
		}
	}
});

test("restored draft suppresses the regular card while a previously drawn card stays in scrollback", () => {
	const { header } = setup("regular");
	header.setWelcome(false);
	assert.match(stripTerminalSequences(header.render(60).join("\n")), /^main ~\/资料\/界中語$/);
	const fresh = setup("regular").header;
	assert.match(fresh.render(60).join("\n"), /Grok UI/);
	fresh.setWelcome(false);
	assert.match(fresh.render(60).join("\n"), /Grok UI/);
});

test("hidden or unfocused welcome actions cannot consume keys or open commands", () => {
	const theme: Theme = Object.create(testTheme);
	theme.getBgAnsi = () => "\x1b[49m";
	const { header, view } = setup("fullscreen", theme);
	const rows = header.render(100);
	assert.equal(header.handleWelcomeInput("\x1b[B"), false);
	view.screen = rows;
	assert.equal(header.handleWelcomeInput("\x1b[B"), true);
	const selected = header.render(100).map(stripTerminalSequences);
	assert.ok(selected.some(row => row.includes("❯ Resume session")));
	const y = selected.findIndex(row => row.includes("Changelog") && row.includes("/changelog"));
	const x = selected[y].indexOf("Changelog");
	view.focused = false;
	const click = { type: "click", button: "left", x, y } as TuiMouseEvent;
	assert.equal(header.handleMouse(click), undefined);
	assert.deepEqual(view.opened, []);
	assert.ok(header.isWelcome);
});

test("wide welcome card matches Grok 1.0.104 side-by-side layout and header/menu colors", () => {
	for (const [appearance, borderHex, dimHex, accentHex, textHex] of [
		["dark", "\x1b[38;2;51;51;51m", "\x1b[38;2;88;88;88m", "\x1b[38;2;200;200;200m", "\x1b[38;2;225;225;225m"],
		["light", "\x1b[38;2;205;205;205m", "\x1b[38;2;165;165;165m", "\x1b[38;2;68;68;68m", "\x1b[38;2;38;38;38m"],
	] as const) {
		const theme = grokTheme({ appearance, getColorMode: () => "truecolor" });
		const { header } = setup("fullscreen", theme);
		const welcomeRows = header.render(100);
		const plain = welcomeRows.map(stripTerminalSequences);
		const top = plain.findIndex((line) => line.includes("╭"));
		const bottom = plain.findIndex((line) => line.includes("╰"));
		assert.equal(bottom - top, 10);
		assert.ok(welcomeRows[top].includes(borderHex));
		// Welcome top bar path is dim
		assert.ok(welcomeRows[1].includes(dimHex));
		// Actions share lines with the right side of the Braille logo
		const resumeRow = plain.findIndex((line) => line.includes("Resume session"));
		assert.ok(resumeRow > top && resumeRow < bottom);
		assert.match(plain[resumeRow], /⣿/);
		assert.ok(welcomeRows[resumeRow].includes(`${textHex}\x1b[1mResume session`));
		assert.ok(welcomeRows[resumeRow].includes(`${accentHex}\x1b[1m/resume`));

		// Active session top bar path is accent and usage is text
		header.setWelcome(false);
		const sessionRows = header.render(100);
		assert.ok(sessionRows[1].includes(accentHex));
		assert.ok(sessionRows[1].includes(`${textHex}123 / 16k`));
	}
});
