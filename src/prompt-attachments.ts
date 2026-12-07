import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { parseArgs } from "@earendil-works/pi-coding-agent";

const FILE_OPEN = '<file name="';
const FILE_CLOSE = "</file>\n";
const IMAGE_CONVERSION = /^\[Image converted from image\/[a-z0-9.+-]+ to image\/png\.\]$/u;

function filePath(arg: string, cwd: string): string {
	// Pi strips a leading @ again when resolving a parsed file argument.
	const path = arg.startsWith("@") ? arg.slice(1) : arg;
	if (path === "~") return resolve(homedir());
	if (path.startsWith("~/") || path.startsWith(`~${sep}`)) return resolve(join(homedir(), path.slice(2)));
	return resolve(cwd, path);
}

/** Create during genuine TUI startup and call once on the original startup input, before transforms.
 * Save the returned display text as-is, including an empty string for an image-only input.
 */
export function startupFilePrompt(
	args: string[],
	cwd: string,
): ((text: string, images?: readonly ImageContent[]) => string | undefined) | undefined {
	const parsed = parseArgs(args);
	if (parsed.print || parsed.mode === "json" || parsed.mode === "rpc" || !parsed.fileArgs.length || parsed.fileArgs.includes("")) return;
	const files: { reference: string; open: string }[] = [];
	try {
		for (const arg of parsed.fileArgs) {
			const path = filePath(arg, cwd);
			const stats = statSync(path);
			if (!stats.isFile()) return;
			// Pi emits no wrapper for empty files and may skip the entire startup submission.
			if (stats.size > 0) files.push({ reference: `@${arg}`, open: `${FILE_OPEN}${path}">` });
		}
	} catch {
		return;
	}
	if (files.length === 0) return;

	const suffix = parsed.messages[0] ?? "";
	let pending = true;

	return (text, images) => {
		if (!pending) return;
		pending = false;
		if (!text.endsWith(suffix)) return;
		const prefix = text.slice(0, text.length - suffix.length);
		const references: string[] = [];
		let offset = 0;
		let imageCount = 0;

		for (const [index, file] of files.entries()) {
			if (!prefix.startsWith(file.open, offset)) return;
			const bodyStart = offset + file.open.length;
			const next = files[index + 1];
			// Earlier wrappers end at the next argv path. The exact prompt suffix bounds the last one.
			const end = next ? prefix.indexOf(FILE_CLOSE + next.open, bodyStart) : prefix.length - FILE_CLOSE.length;
			if (end < bodyStart || !prefix.startsWith(FILE_CLOSE, end)) return;
			const body = prefix.slice(bodyStart, end);
			// An opener inside a body makes the framing ambiguous, including when stdin mimics a wrapper.
			if (body.includes(FILE_OPEN)) return;
			if (body.length >= 2 && body.startsWith("\n") && body.endsWith("\n")) {
				references.push(file.reference);
			} else if (body === "" || IMAGE_CONVERSION.test(body)) {
				imageCount++;
			} else {
				return;
			}
			offset = end + FILE_CLOSE.length;
		}

		if (imageCount !== (images?.length ?? 0)) return;
		if (suffix) references.push(suffix);
		return references.join("\n");
	};
}

export type PromptAttachmentPart =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly spans: readonly { readonly text: string; readonly color: "muted" | "success" }[] };

/** Keep text literal and derive markers from Pi-AI image blocks in message order.
 * An already verified displayText replaces the first text block, including when it is empty.
 */
export function projectPromptAttachments(
	content: string | readonly (TextContent | ImageContent)[],
	displayText?: string,
): readonly PromptAttachmentPart[] {
	const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
	const parts: PromptAttachmentPart[] = [];
	let imageNumber = 0;
	for (const block of blocks) {
		if (block.type === "text") {
			const text = displayText ?? block.text;
			displayText = undefined;
			if (text) parts.push({ type: "text", text });
		} else if (block.type === "image") {
			imageNumber++;
			parts.push({
				type: "image",
				spans: [
					{ text: "[", color: "muted" },
					{ text: `Image #${imageNumber}`, color: "success" },
					{ text: "]", color: "muted" },
				],
			});
		}
	}
	return parts;
}
