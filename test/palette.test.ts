import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Theme } from "@earendil-works/pi-coding-agent";
import { resolveThemeAlias } from "../src/appearance.ts";
import { canvasBgAnsi, grokExtra, paintFrameBackground } from "../src/palette.ts";
import day from "../themes/grok-ui-day.json" with { type: "json" };
import night from "../themes/grok-ui-night.json" with { type: "json" };

test("theme JSON files satisfy Pi theme schema and match exact Grok 1.0.104 colors", () => {
	const schemaPath = new URL("../node_modules/@earendil-works/pi-coding-agent/schemas/theme.schema.json", import.meta.url);
	const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
		properties: { colors: { required: string[]; properties: Record<string, unknown>; additionalProperties: boolean } };
	};
	const allowedKeys = new Set(Object.keys(schema.properties.colors.properties));
	for (const theme of [night, day]) {
		assert.ok(["dark", "light"].includes(theme.appearance));
		assert.match(theme.name, /^[^/]+$/);
		for (const required of schema.properties.colors.required) {
			assert.ok(required in theme.colors, `${theme.name} missing ${required}`);
		}
		for (const [key, value] of Object.entries(theme.colors)) {
			assert.ok(allowedKeys.has(key), `${theme.name} unexpected key ${key}`);
			assert.match(value, /^$|#[0-9A-Fa-f]{6}$/, `${theme.name}.${key}=${value}`);
		}
	}

	assert.equal(night.colors.muted, "#6C6C6C");
	assert.equal(night.colors.dim, "#585858");
	assert.equal(night.colors.scrollbarTrack, "#1C1C1C");
	assert.equal(night.colors.toolOutput, "#B2B2B2");
	assert.equal(night.colors.mdCodeBlock, "#B2B2B2");
	assert.equal(night.colors.syntaxComment, "#51597D");

	assert.equal(day.colors.muted, "#767676");
	assert.equal(day.colors.dim, "#A5A5A5");
	assert.equal(day.colors.scrollbarTrack, "#E4E4E4");
	assert.equal(day.colors.toolOutput, "#444444");
	assert.equal(day.colors.syntaxComment, "#909090");
});

test("resolveThemeAlias supports groknight, grokday, and legacy aliases", () => {
	for (const alias of ["night", "groknight", "GROK-NIGHT", "dark", "grok-ui-night"]) {
		assert.equal(resolveThemeAlias(alias), "night", alias);
	}
	for (const alias of ["day", "grokday", "Grok-Day", "light", "grok-ui-day"]) {
		assert.equal(resolveThemeAlias(alias), "day", alias);
	}
	assert.equal(resolveThemeAlias("tokyonight"), undefined);
	assert.equal(resolveThemeAlias(""), undefined);
});

test("grokExtra and canvasBgAnsi stay strictly scoped to Grok themes", () => {
	const nightTheme = new Theme(night.colors, night.colors, "truecolor", { name: "grok-ui-night", appearance: "dark" });
	const dayTheme = new Theme(day.colors, day.colors, "truecolor", { name: "grok-ui-day", appearance: "light" });
	const thirdParty = new Theme(night.colors, night.colors, "truecolor", { name: "dark", appearance: "dark" });
	const unnamed = new Theme(night.colors, night.colors, "truecolor");

	assert.equal(grokExtra(nightTheme)?.bgBase, "#141414");
	assert.equal(grokExtra(dayTheme)?.bgBase, "#EEEEEE");
	assert.equal(canvasBgAnsi(nightTheme), "\x1b[48;2;20;20;20m");
	assert.equal(canvasBgAnsi(dayTheme), "\x1b[48;2;238;238;238m");

	assert.equal(grokExtra(thirdParty), undefined);
	assert.equal(grokExtra(unnamed), undefined);
	assert.equal(canvasBgAnsi(thirdParty), "");
	assert.equal(canvasBgAnsi(unnamed), "");
});

test("paintFrameBackground paints canvas cells without corrupting RGB parameters or OSC/APC payloads", () => {
	const bg = "\x1b[48;2;20;20;20m";
	assert.equal(paintFrameBackground("plain write", bg), "plain write");
	assert.equal(paintFrameBackground("\x1b[?2026hhello\x1b[?2026l", ""), "\x1b[?2026hhello\x1b[?2026l");

	const frame = [
		"\x1b[?2026h",
		"\x1b[2J",
		"\x1b[1;1H\x1b[2K",
		"\x1b[38;2;0;128;0mgreen\x1b[39m",
		"\x1b[38;5;0mblack\x1b[39m",
		"\x1b[0;48;2;36;36;36mband\x1b[49m",
		"\x1b[48;2;28;28;28mpanel\x1b[22;39;49m",
		"\x1b[mreset",
		"\x1b]8;;https://example.com\x07link\x1b]8;;\x07",
		"\x1b_Ga=T,f=100;0m49m\x1b\\",
		"\x1b[?2026l",
	].join("");

	const painted = paintFrameBackground(frame, bg);
	assert.ok(painted.startsWith(`\x1b[?2026h${bg}`));
	assert.ok(painted.includes(`${bg}\x1b[2J`));
	assert.ok(painted.includes(`\x1b[1;1H${bg}\x1b[2K`));
	// Must NOT insert bg after RGB/indexed fg parameters ending in `0m`
	assert.ok(painted.includes("\x1b[38;2;0;128;0mgreen"));
	assert.ok(painted.includes("\x1b[38;5;0mblack"));
	// Combined reset + explicit bg keeps the explicit bg, and trailing 49m restores canvas bg
	assert.ok(painted.includes(`\x1b[0;48;2;36;36;36mband\x1b[49m${bg}`));
	assert.ok(painted.includes(`\x1b[48;2;28;28;28mpanel\x1b[22;39;49m${bg}`));
	assert.ok(painted.includes(`\x1b[m${bg}reset`));
	// OSC / APC preserved verbatim
	assert.ok(painted.includes("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"));
	assert.ok(painted.includes("\x1b_Ga=T,f=100;0m49m\x1b\\"));
	// Clean reset right before end of synchronized frame
	assert.ok(painted.endsWith("\x1b[0m\x1b[?2026l"));
});
