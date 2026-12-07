import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { after, before, test } from "node:test";
import type { ImageContent } from "@earendil-works/pi-ai";
import { projectPromptAttachments, startupFilePrompt } from "../src/prompt-attachments.ts";

let cwd: string;
const fileArg = "@./notes.txt";
const imageArg = "@./screen.png";
const emptyArg = "@./empty.txt";
const image: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDr8AAAAASUVORK5CYII=",
};

before(() => {
	cwd = mkdtempSync(join(tmpdir(), "pi-prompt-attachments-"));
	writeFileSync(join(cwd, "notes.txt"), "fixture contents");
	writeFileSync(join(cwd, "screen.png"), Buffer.from(image.data, "base64"));
	writeFileSync(join(cwd, "empty.txt"), "");
});

after(() => {
	if (cwd) rmSync(cwd, { recursive: true, force: true });
});

const text = (value: string) => ({ type: "text" as const, text: value });
const header = (path: string) => `<file name="${path}">`;
const textWrapper = (body: string, path = join(cwd, "notes.txt")) => `${header(path)}\n${body}\n</file>\n`;
const imageWrapper = (body = "") => `${header(join(cwd, "screen.png"))}${body}</file>\n`;

function matcher(...args: string[]) {
	const match = startupFilePrompt(args, cwd);
	assert.ok(match);
	return match;
}

function imageMarker(number: number) {
	return {
		type: "image",
		spans: [
			{ text: "[", color: "muted" },
			{ text: `Image #${number}`, color: "success" },
			{ text: "]", color: "muted" },
		],
	};
}

test("preserves text and styled image markers in order and restarts numbering for each message", () => {
	const ordinary = "  请总结这段内容。\n";
	const literal = `${textWrapper("manual XML")}[Image #1]  `;
	assert.deepEqual(projectPromptAttachments(ordinary), [text(ordinary)]);
	assert.deepEqual(projectPromptAttachments(literal), [text(literal)]);
	assert.deepEqual(projectPromptAttachments([text(literal), text("")]), [text(literal)]);
	assert.deepEqual(projectPromptAttachments([text(literal), image, text("[Image #2]"), image]), [
		text(literal), imageMarker(1), text("[Image #2]"), imageMarker(2),
	]);
	assert.deepEqual(projectPromptAttachments([image]), [imageMarker(1)]);
});

test("uses the verified override for string content or the first text block", () => {
	const original = textWrapper("file body");
	const displayText = fileArg;
	const literalSuffix = "  [Image #1]  ";
	const blocks = [image, text(original), text(literalSuffix), image] as const;
	assert.deepEqual(projectPromptAttachments(original, displayText), [text(displayText)]);
	assert.deepEqual(projectPromptAttachments(original, ""), []);
	assert.deepEqual(projectPromptAttachments(blocks, displayText), [
		imageMarker(1), text(displayText), text(literalSuffix), imageMarker(2),
	]);
	assert.deepEqual(projectPromptAttachments(blocks, ""), [imageMarker(1), text(literalSuffix), imageMarker(2)]);
});

test("folds a CLI text wrapper and preserves the exact first positional prompt", () => {
	const suffix = `  请总结。\n${textWrapper("manual XML in the prompt")}[Image #1]  `;
	const wrapped = textWrapper("first line\nsecond line");
	assert.equal(matcher("--system-prompt", "@option-value", fileArg, suffix, "second prompt")(wrapped + suffix),
		`${fileArg}\n${suffix}`);
	assert.equal(matcher(fileArg)(wrapped), fileArg);
});

test("folds mixed CLI attachments in argv order, including paths after -- and duplicate paths", () => {
	const suffix = "-literal prompt";
	const wrapped = textWrapper("first body") + imageWrapper() + textWrapper("repeated body");
	const match = matcher(fileArg, "--", imageArg, fileArg, suffix);
	assert.equal(match(wrapped + suffix, [image] as const), `${fileArg}\n${fileArg}\n${suffix}`);
});

test("resolves a tilde path to an existing temporary file", (t) => {
	const homeRelativePath = relative(homedir(), join(cwd, "notes.txt"));
	if (isAbsolute(homeRelativePath)) {
		t.skip("Home and the temporary directory are on different drives");
		return;
	}
	const homeArg = `@~/${homeRelativePath}`;
	assert.equal(matcher(homeArg)(textWrapper("home file body")), homeArg);
});

test("folds CLI image wrappers with matching structured images", () => {
	const conversion = imageWrapper("[Image converted from image/bmp to image/png.]");
	const suffix = "Describe this image. [Image #1]";
	assert.equal(matcher(imageArg)(imageWrapper(), [image]), "");
	assert.equal(matcher(imageArg, suffix)(conversion + suffix, [image]), suffix);
	assert.equal(matcher(imageArg)(imageWrapper()), undefined);
	assert.equal(matcher(imageArg)(imageWrapper(), [image, image]), undefined);
	assert.equal(matcher(fileArg)(textWrapper("file body"), [image]), undefined);
	const omitted = imageWrapper("[Image omitted: could not be converted to a supported inline image format.]");
	assert.equal(matcher(fileArg, imageArg)(textWrapper("file body") + omitted), undefined);
});

test("requires every wrapper in argv order with exact boundaries and suffix", () => {
	const suffix = " summarize  ";
	const wrapped = textWrapper("file body");
	const screen = imageWrapper();
	assert.equal(startupFilePrompt([suffix], cwd), undefined);
	for (const [label, candidate] of [
		["skipped attachment", screen + suffix],
		["different path", textWrapper("file body", join(cwd, "other.txt")) + screen + suffix],
		["reordered paths", screen + wrapped + suffix],
		["gap between wrappers", wrapped + "extra input\n" + screen + suffix],
		["missing closing newline", wrapped.slice(0, -1) + screen + suffix],
		["different suffix", wrapped + screen + suffix.trimEnd()],
	]) {
		assert.equal(matcher(fileArg, imageArg, suffix)(candidate, [image]), undefined, label);
	}
});

test("skips empty files when a startup wrapper is emitted for another file", () => {
	const suffix = "Summarize this.";
	const wrapped = textWrapper("file body");
	assert.equal(matcher(emptyArg, fileArg, emptyArg, suffix)(wrapped + suffix), `${fileArg}\n${suffix}`);
	const unexpectedEmptyWrapper = textWrapper("", join(cwd, "empty.txt"));
	assert.equal(matcher(emptyArg, fileArg, suffix)(unexpectedEmptyWrapper + wrapped + suffix), undefined);
});

test("falls back when all files are empty or a path is missing or nonregular", () => {
	assert.equal(startupFilePrompt([emptyArg], cwd), undefined);
	assert.equal(startupFilePrompt([emptyArg, emptyArg, "Summarize this."], cwd), undefined);
	assert.equal(startupFilePrompt([fileArg, "@./missing.txt"], cwd), undefined);
	assert.equal(startupFilePrompt([fileArg, "@."], cwd), undefined);
});

test("rejects plain and stdin-like input even when it contains the expected wrapper", () => {
	const suffix = "Summarize this.";
	const wrapped = textWrapper("file body");
	for (const [label, candidate] of [
		["plain prompt", suffix],
		["stdin prefix", `stdin\n${wrapped}${suffix}`],
		["fake same-path outer wrapper", textWrapper(`stdin\n${wrapped}`) + suffix],
		["unmatched nested header", `${header(join(cwd, "notes.txt"))}\nstdin\n${wrapped}${suffix}`],
	]) {
		assert.equal(matcher(fileArg, suffix)(candidate), undefined, label);
	}
});

test("uses only the first match attempt, even when it fails", () => {
	const wrapped = textWrapper("file body");
	const matched = matcher(fileArg);
	assert.equal(matched(wrapped), fileArg);
	assert.equal(matched(wrapped), undefined);

	const missed = matcher(fileArg);
	assert.equal(missed("plain text"), undefined);
	assert.equal(missed(wrapped), undefined);
});
