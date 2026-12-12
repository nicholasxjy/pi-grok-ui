import assert from "node:assert/strict";
import { test } from "node:test";
import type { KeybindingsManager, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { footer, slateTheme } from "../src/appearance.ts";
import { SessionHeader } from "../src/header.ts";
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
		keys: () => keys,
		model: () => "Some Model",
		canNavigate: () => view.focused,
		open: cmd => view.opened.push(cmd),
	}, true);
	return { header, terminal, view, location };
}

test("welcome layouts fit the available display cells across width and height changes", () => {
	for (const mode of ["fullscreen", "regular"] as const) {
		const { header, terminal } = setup(mode);
		for (const height of [8, 12, 14, 20, 26, 32, 40]) {
			terminal.rows = height;
			for (const width of [1, 6, 12, 16, 20, 38, 89, 90, 100, 200]) {
				const rows = header.render(width);
				assert.ok(rows.every(row => visibleWidth(row) <= width), `${mode} at ${width}×${height}`);
				if (mode === "fullscreen") {
					assert.ok(rows.length <= height - 3);
				}
			}
		}
	}
});

test("long shortcut hints leave welcome action names visible in narrow and wide layouts", () => {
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
	assert.match(stripTerminalSequences(fresh.render(9)[0]), /^Pi /);
	assert.match(stripTerminalSequences(fresh.render(60)[0]), /^Pi /);
	fresh.setWelcome(false);
	assert.match(stripTerminalSequences(fresh.render(60)[0]), /^Pi /);
});

test("fullscreen header disappears completely once welcome is dismissed", () => {
	const { header } = setup("fullscreen");
	const welcome = header.render(100).map(stripTerminalSequences).join("\n");
	assert.match(welcome, /Resume session/);
	assert.ok(!welcome.includes("⣿"), "must not draw legacy braille logo");
	header.setWelcome(false);
	assert.deepEqual(header.render(100), []);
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
	assert.ok(selected.some(row => row.includes("▸ Resume session")));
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

test("welcome card styles selection per theme, colors truncated notes, and adapts to 60x24", () => {
	for (const appearance of ["dark", "light"] as const) {
		const theme = slateTheme({ appearance, getColorMode: () => "truecolor" });
		const selBg = theme.getBgAnsi("selectedBg");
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
		assert.ok(!expanded.some(line => line.includes("╭") || line.includes("╰")), "editorial welcome uses open hairline, not boxed card");
		const headerLine = expanded.find((line) => line.includes("Changelog"));
		assert.ok(headerLine?.includes(theme.getFgAnsi("dim")), "Changelog header uses dim");
		const bulletLine = expanded.find((line) => line.includes("First very long release note"));
		assert.ok(bulletLine?.includes("· First"), "changelog note uses middle dot");
		assert.ok(!bulletLine?.includes("\x1b[39m…"), "truncated ellipsis must stay colored");

		view.screen = expanded;
		assert.equal(header.handleWelcomeInput("\x1b[B"), true);
		const selectedWide = header.render(100);
		const selRow = selectedWide.find((line) => line.includes("Resume session"))!;
		assert.ok(selRow.includes(selBg), `${appearance} welcome selection must use ${selBg}`);
		const quitPlain = stripTerminalSequences(selectedWide.find((l) => l.includes("Quit"))!);
		const quitIdx = selectedWide.findIndex((l) => l.includes("Quit"));
		assert.deepEqual(
			header.handleMouse({ type: "click", button: "left", x: quitPlain.indexOf("Quit"), y: quitIdx } as TuiMouseEvent),
			{ handled: true, render: true },
		);
		assert.deepEqual(view.opened, ["/quit"]);

		const { header: stacked, terminal: stTerm } = setup("fullscreen", theme);
		stTerm.rows = 24;
		(stacked as unknown as { notes: string[] }).notes = ["First item", "Second item", "Third item"];
		stacked.invalidate();
		const stackedRows = stacked.render(60);
		assert.ok(stackedRows.length <= 19, `60x24 rows ${stackedRows.length} must fit height - 5`);
		assert.ok(stackedRows.some((r) => r.includes("· First item")));
	}
});

test("SessionHeader and footer refresh when live theme Proxy changes colorMode and disposed header ignores late releaseNotes", async () => {
	let current = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const proxyTheme = new Proxy({}, {
		get(_t, prop) {
			const val = Reflect.get(current, prop, current);
			return typeof val === "function" ? val.bind(current) : val;
		},
	}) as Theme;

	const tui = {
		mode: "fullscreen",
		terminal: { rows: 40, columns: 100 },
		requestRender() {},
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

	current = slateTheme({ appearance: "dark", getColorMode: () => "256color" });
	const color256Rows = header.render(100);
	assert.notDeepEqual(color256Rows, truecolorRows);
	assert.ok(color256Rows.some((r) => r.includes("\x1b[38;5;")));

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

	current = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const footerData = { getExtensionStatuses: () => new Map<string, string>() } as unknown as ReadonlyFooterDataProvider;
	const f = footer(tui, proxyTheme, footerData, {
		keys: () => ({ getKeys: () => ["enter"] } as unknown as KeybindingsManager),
		welcome: () => false,
		working: () => false,
		completing: () => false,
		hasDraft: () => true,
		location: () => ({ directory: "~/work", branch: "main", diff: "" }),
		usage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
		model: () => "m · p",
		syncPalette() {},
	});
	const fTrue = f.render(100);
	current = slateTheme({ appearance: "dark", getColorMode: () => "256color" });
	const f256 = f.render(100);
	assert.notDeepEqual(f256, fTrue);
});
