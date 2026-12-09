import assert from "node:assert/strict";
import { test } from "node:test";
import type { KeybindingsManager, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, stripTerminalSequences, Text, TuiAltScreen, visibleWidth, VStack } from "@earendil-works/pi-tui";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { footer, grokTheme } from "../src/appearance.ts";
import { installTopbar, SessionHeader } from "../src/header.ts";
import { testTheme } from "./fixtures.ts";

function setup(mode: TUI["mode"], theme: Theme = testTheme, getKeys: KeybindingsManager["getKeys"] = () => []) {
	const terminal = { rows: 40 };
	const location = { branch: "main", directory: "~/资料/界中語", diff: "" };
	const view = { screen: [] as string[], focused: true, opened: [] as string[] };
	const keys: Pick<KeybindingsManager, "getKeys" | "matches"> = {
		getKeys, matches: (data, binding) => data === "\x1b[B" && binding === "tui.select.down",
	};
	const tui = { mode, terminal, requestRender() {}, getScreenLines: () => view.screen } as unknown as TUI;
	const header = new SessionHeader(tui, theme, {
		location: () => location,
		usage: () => "1.3k / 200k",
		keys: () => keys, model: () => "Some Model", canNavigate: () => view.focused,
		open: cmd => view.opened.push(cmd),
	}, true);
	return { header, terminal, view, location };
}

test("welcome layouts fit the available display cells across width and height changes", () => {
	for (const mode of ["fullscreen", "regular"] as const) {
		const { header, terminal } = setup(mode);
		for (const height of [8, 14, 20, 26, 32, 40]) {
			terminal.rows = height;
			for (const width of [1, 6, 12, 16, 22, 38, 89, 90, 100, 200]) {
				const rows = header.render(width);
				assert.ok(rows.every(row => visibleWidth(row) <= width), `${mode} at ${width}×${height}`);
				if (mode === "fullscreen") {
					assert.ok(rows.length <= height - 5);
					assert.ok(visibleWidth(header.renderTopbar(width)) <= width, `topbar at ${width}×${height}`);
				}
			}
		}
	}
});

test("long shortcut hints leave welcome action names visible in stacked and wide layouts", () => {
	const remaps = new Map<string, ReturnType<KeybindingsManager["getKeys"]>[number]>([
		["app.session.resume", "ctrl+alt+shift+pageUp"],
		["app.model.select", "ctrl+alt+shift+pageDown"],
		["app.exit", "ctrl+alt+shift+backspace"],
	]);
	const { header, terminal } = setup("fullscreen", testTheme, id => {
		const key = remaps.get(id);
		return key ? [key] : [];
	});
	for (const [width, height] of [[26, 18], [90, 26]]) {
		terminal.rows = height;
		const rows = header.render(width);
		const plain = rows.map(stripTerminalSequences);
		for (const label of ["Resume session", "Select model", "Changelog", "Quit"]) {
			assert.ok(plain.some(row => row.includes(label)), `${label} missing at width ${width}:\n${plain.join("\n")}`);
		}
		assert.ok(rows.every(row => visibleWidth(row) <= width));
	}
});

test("restored draft suppresses the regular card while a previously drawn card stays in scrollback", () => {
	const { header } = setup("regular");
	header.setWelcome(false);
	assert.equal(stripTerminalSequences(header.render(60).join("\n")), "~/资料/界中語 · main");
	const { header: fresh, location } = setup("regular");
	location.directory = "~/Projects/workspace";
	assert.equal(stripTerminalSequences(fresh.render(9)[0]), "workspace");
	assert.match(fresh.render(60).join("\n"), /Grok UI/);
	fresh.setWelcome(false);
	assert.match(fresh.render(60).join("\n"), /Grok UI/);
});

test("fullscreen topbar shows only the directory and whole Git fields that fit", () => {
	const { header, location } = setup("fullscreen");
	location.directory = "~/Projects/超长的工作区名称/界中語";
	location.diff = "+2 −3";
	const row = (width: number) => stripTerminalSequences(header.renderTopbar(width)).trim();
	const welcome = header.render(100).map(stripTerminalSequences).join("\n");
	assert.match(welcome, /Resume session/);
	assert.ok(!welcome.includes(location.directory));
	assert.equal(row(100), `${location.directory} · main +2 −3`);
	header.setWelcome(false);
	assert.deepEqual(header.render(100), []);
	assert.equal(row(100), `${location.directory} · main +2 −3${" ".repeat(38)}1.3k / 200k`);
	assert.equal(row(32), "…/界中語 · main    1.3k / 200k");
	assert.equal(row(25), "…/界中語    1.3k / 200k");
	assert.equal(row(12), "…/界中語");
	assert.equal(row(7), "界中語");
	location.branch = "detached";
	assert.equal(row(37), "…/界中語 · detached     1.3k / 200k");
	assert.equal(row(44), "…/界中語 · detached +2 −3    1.3k / 200k");
	location.diff = "+9 −7";
	assert.equal(row(44), "…/界中語 · detached +9 −7    1.3k / 200k");
	location.branch = "";
	assert.equal(row(100), `${location.directory}${" ".repeat(51)}1.3k / 200k`);
});

test("fullscreen topbar uses the theme's diff colors for Git counts", () => {
	for (const appearance of ["dark", "light"] as const) {
		const theme = grokTheme({ appearance, getColorMode: () => "truecolor" });
		const { header, location } = setup("fullscreen", theme);
		location.diff = "+23 −12";
		const counts = `${theme.fg("toolDiffAdded", "+23")} ${theme.fg("toolDiffRemoved", "−12")}`;
		const path = `${location.directory} · main`;
		assert.equal(header.renderTopbar(80), `  ${theme.fg("dim", path)} ${counts}`);
		header.setWelcome(false);
		const expectedUsage = theme.fg("text", "1.3k / 200k");
		const left = `${theme.fg("accent", path)} ${counts}`;
		const gap = " ".repeat(76 - visibleWidth(left) - visibleWidth(expectedUsage));
		assert.equal(header.renderTopbar(80), `  ${left}${gap}${expectedUsage}`);
	}
});

test("topbar preserves unrestricted host output and detaches from nested layouts", () => {
	class TestRenderer extends TuiAltScreen {
		get root() { return this.getMountedRoots()[0]; }
	}
	const tui = new TestRenderer(new ProcessTerminal(), false);
	const { header } = setup("fullscreen");
	const host = new VStack([new Text("host output", 0, 0)]);
	tui.setLayoutRoot(host);
	const topbar = installTopbar(tui, header);
	const lines = () => tui.render(80).map(line => stripTerminalSequences(line).trim());
	assert.deepEqual(lines(), ["", "~/资料/界中語 · main", "", "host output"]);

	const outer = new VStack([tui.root]);
	tui.setLayoutRoot(outer);
	topbar.sync();
	assert.equal(tui.root, outer);
	assert.deepEqual(lines(), ["", "~/资料/界中語 · main", "", "host output"]);

	topbar.dispose();
	assert.equal(tui.root, outer);
	assert.deepEqual(lines(), ["host output"]);
});

test("hidden or unfocused welcome actions cannot consume keys or open commands", () => {
	const theme: Theme = Object.create(testTheme);
	theme.getBgAnsi = () => "\x1b[49m";
	const { header, view } = setup("fullscreen", theme);
	const rows = header.render(100);
	assert.equal(header.handleWelcomeInput("\x1b[B"), false);
	view.screen = [header.renderTopbar(100), ...rows];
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
	view.focused = true;
	assert.deepEqual(header.handleMouse(click), { handled: true, render: true });
	assert.deepEqual(view.opened, ["/changelog"]);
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
		assert.ok(header.renderTopbar(100).includes(dimHex));
		// Actions share lines with the right side of the Braille logo
		const resumeRow = plain.findIndex((line) => line.includes("Resume session"));
		assert.ok(resumeRow > top && resumeRow < bottom);
		assert.match(plain[resumeRow], /⣿/);
		assert.ok(welcomeRows[resumeRow].includes(`${textHex}\x1b[1mResume session`));
		assert.ok(welcomeRows[resumeRow].includes(`${accentHex}\x1b[1m/resume`));

		header.setWelcome(false);
		assert.ok(header.renderTopbar(100).includes(accentHex));
	}
});

test("welcome card styles selection per theme, colors truncated notes, expands wide changelog, and formats 60x24 stacked", () => {
	for (const [appearance, selBg, accentToolHex] of [
		["dark", "\x1b[48;2;54;54;54m", "\x1b[38;2;120;120;120m"],
		["light", "\x1b[48;2;220;220;220m", "\x1b[38;2;98;98;98m"],
	] as const) {
		const theme = grokTheme({ appearance, getColorMode: () => "truecolor" });
		const { header, terminal, view } = setup("fullscreen", theme);
		terminal.rows = 35;
		const internals = header as unknown as { notes: string[] };
		internals.notes = [
			"First very long release note entry designed to overflow seventy-one display cells cleanly",
			"Second release note entry",
			"Third release note entry",
		];
		header.invalidate();
		const expanded = header.render(100);
		const plainExpanded = expanded.map(stripTerminalSequences);
		const top = plainExpanded.findIndex((line) => line.includes("╭"));
		const bottom = plainExpanded.findIndex((line) => line.includes("╰"));
		assert.equal(bottom - top, 15, `${appearance} expanded card must be 16 rows tall`);
		const headerLine = expanded.find((line) => line.includes("Changelog") && line.includes("\x1b[2m"));
		assert.ok(headerLine?.includes(`${accentToolHex}\x1b[2mChangelog`), "Changelog header uses accentTool + dim");
		const bulletLine = expanded.find((line) => line.includes("First very long release note"));
		assert.ok(bulletLine?.includes("• First"), "wide changelog bullet uses leading space and bullet");
		assert.ok(!bulletLine?.includes("\x1b[39m…"), "truncated ellipsis must stay colored");

		// Select first item in expanded layout and verify hit + theme selection bg
		view.screen = [header.renderTopbar(100), ...expanded];
		assert.equal(header.handleWelcomeInput("\x1b[B"), true);
		const selectedWide = header.render(100);
		const selRow = selectedWide.find((line) => line.includes("Resume session"))!;
		assert.ok(selRow.includes(selBg), `${appearance} welcome selection must use ${selBg}`);
		const resumeIdx = selectedWide.indexOf(selRow);
		assert.ok(resumeIdx > top + 9 && resumeIdx < bottom, "actions sit below logo in expanded card");
		const quitPlain = stripTerminalSequences(selectedWide.find((l) => l.includes("Quit"))!);
		const quitIdx = selectedWide.findIndex((l) => l.includes("Quit"));
		assert.deepEqual(
			header.handleMouse({ type: "click", button: "left", x: quitPlain.indexOf("Quit"), y: quitIdx } as TuiMouseEvent),
			{ handled: true, render: true },
		);
		assert.deepEqual(view.opened, ["/quit"]);

		// Compact wide subtitle ellipsis stays colored inside muted span
		internals.notes = [];
		header.clearSelection();
		header.invalidate();
		const { header: longCompact } = setup("fullscreen", theme);
		(longCompact as unknown as { notes: string[] }).notes = ["A".repeat(120)];
		terminal.rows = 35;
		const longNarrowHeight = longCompact.render(100);
		assert.ok(longNarrowHeight.every((l) => !l.includes("\x1b[39m…")), "ellipsis must not reset color before drawing");

		// 60x24 stacked layout shows actions + dimmed Changelog header + accentTool bullets
		const { header: stacked, terminal: stTerm } = setup("fullscreen", theme);
		stTerm.rows = 24;
		(stacked as unknown as { notes: string[] }).notes = internals.notes = ["First item", "Second item", "Third item"];
		stacked.invalidate();
		const stackedRows = stacked.render(60);
		assert.ok(stackedRows.length <= 19, `60x24 stacked rows ${stackedRows.length} must fit height - 5`);
		const chRow = stackedRows.find((r) => r.includes("Changelog") && r.includes("\x1b[2m"))!;
		assert.ok(chRow.includes(`${accentToolHex}\x1b[2mChangelog`));
		const stBullet = stackedRows.find((r) => r.includes("• First item"))!;
		assert.ok(stBullet.includes(accentToolHex));
	}
});

test("SessionHeader and footer refresh when live theme Proxy changes colorMode and disposed header ignores late releaseNotes", async () => {
	let current = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const proxyTheme = new Proxy({}, {
		get(_t, prop) {
			const val = Reflect.get(current, prop, current);
			return typeof val === "function" ? val.bind(current) : val;
		},
	}) as Theme;

	let renders = 0;
	const tui = {
		mode: "fullscreen",
		terminal: { rows: 40, columns: 100 },
		requestRender() { renders++; },
		getScreenLines: () => [],
	} as unknown as TUI;
	const header = new SessionHeader(tui, proxyTheme, {
		location: () => ({ branch: "main", directory: "~/work", diff: "" }),
		keys: () => ({ getKeys: () => [], matches: () => false }),
		model: () => "model · provider",
		canNavigate: () => false,
		open() {},
	}, true);

	const truecolorRows = header.render(100);
	assert.ok(truecolorRows.some((r) => r.includes("\x1b[38;2;")));

	current = grokTheme({ appearance: "dark", getColorMode: () => "256color" });
	const color256Rows = header.render(100);
	assert.notDeepEqual(color256Rows, truecolorRows);
	assert.ok(color256Rows.some((r) => r.includes("\x1b[38;5;")));

	// Disposed header must not trigger requestRender() when releaseNotes resolves.
	let disposedRenders = 0;
	const disposedTui = {
		mode: "fullscreen",
		terminal: { rows: 40, columns: 100 },
		requestRender() { disposedRenders++; },
		getScreenLines: () => [],
	} as unknown as TUI;
	const disposedHeader = new SessionHeader(disposedTui, proxyTheme, {
		location: () => ({ branch: "main", directory: "~/work", diff: "" }),
		keys: () => ({ getKeys: () => [], matches: () => false }),
		model: () => "model · provider",
		canNavigate: () => false,
		open() {},
	}, true);
	disposedHeader.dispose();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(disposedRenders, 0, "disposed header must not call tui.requestRender() after async releaseNotes");

	// Footer also refreshes on colorMode change behind live theme Proxy.
	current = grokTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const footerData = { getExtensionStatuses: () => new Map<string, string>() } as unknown as ReadonlyFooterDataProvider;
	const f = footer(tui, proxyTheme, footerData, {
		keys: () => ({ getKeys: () => ["enter"] } as unknown as KeybindingsManager),
		welcome: () => false,
		working: () => false,
		completing: () => false,
		hasDraft: () => true,
		usage: () => "1k / 100k",
		model: () => "m · p",
		syncPalette() {},
	});
	const fTrue = f.render(100);
	current = grokTheme({ appearance: "dark", getColorMode: () => "256color" });
	const f256 = f.render(100);
	assert.notDeepEqual(f256, fTrue);

	let hasDraft = false;
	const dynamicFooter = footer(tui, current, footerData, {
		keys: () => ({ getKeys: (id: string) => [id === "tui.input.submit" ? "enter" : id === "tui.input.newLine" ? "shift+enter" : "ctrl+o"] } as unknown as KeybindingsManager),
		welcome: () => false,
		working: () => false,
		completing: () => false,
		hasDraft: () => hasDraft,
		usage: () => "",
		model: () => "m · p",
		syncPalette() {},
	});
	const emptyRow = stripTerminalSequences(dynamicFooter.render(100).join(" "));
	assert.ok(!emptyRow.includes("send") && !emptyRow.includes("newline") && emptyRow.includes("Ctrl+O:tools"));
	hasDraft = true;
	const draftRow = stripTerminalSequences(dynamicFooter.render(100).join(" "));
	assert.ok(draftRow.includes("Enter:send") && draftRow.includes("Shift+Enter:newline"));
});
