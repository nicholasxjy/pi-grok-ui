import { Container, sliceByColumn, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";

// OSC can also start with C1 OSC (0x9D) and end with C1 ST (0x9C).
const terminalControl = new RegExp(
	String.raw`(?:\x1b[\]PX^_]|\x9d)(?:[^\x1b\x07\x9c]|\x1b(?!\\))*(?:\x07|\x1b\\|\x9c|$)|\x1b(?:\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])|\p{Cc}`,
	"gu",
);
const displayControl = new RegExp(
	String.raw`^(?:\x1b\[[\d:;]*m|\x1b(?:\]8;|\]1337;File=|_G)[^\p{Cc}]*(?:\x07|\x1b\\)|\x1b_pi:(?:c|/?fc)\x07)$`,
	"u",
);

function componentLine(line: string): string {
	// Keep display sequences without allowing a component row to move the terminal cursor
	// or change terminal state, which would invalidate the layout used for mouse dispatch.
	return line.replace(terminalControl, control => {
		if (displayControl.test(control)) return control;
		if (control === "\t") return "   "; // Pi measures tabs as three cells.
		if (control === "\n") return " ";
		return "";
	});
}

export function componentPaddingX(component: Component): number | undefined {
	// Extensions can load their own copy of pi-tui. These component classes store
	// their outer padding in paddingX, independently of the content they render.
	const kind = component.constructor?.name;
	if (kind !== "Text" && kind !== "Markdown" && kind !== "Box") return undefined;
	if ("paddingX" in component && typeof component.paddingX === "number" &&
		Number.isSafeInteger(component.paddingX) && component.paddingX >= 0) return component.paddingX;
	return undefined;
}

export function isInlineImageRow(line: string): boolean {
	return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}

/** Hosts a native renderer inside the tool body and preserves Pi's child mouse dispatch. */
export class NativeToolBody extends Container {
	readonly component: Component;
	private inset = 0;
	private source?: readonly string[];
	private lines: readonly string[] = [];
	private width = 0;

	constructor(component: Component) {
		super();
		this.component = component;
		this.addChild(component);
	}

	override render(width: number): readonly string[] {
		const inset = componentPaddingX(this.component) ?? 0;
		const source = super.render(width + 2 * inset);
		if (source === this.source && width === this.width && inset === this.inset) return this.lines;
		this.source = source;
		this.width = width;
		this.inset = inset;
		this.lines = source.map(raw => {
			const line = componentLine(raw);
			if (isInlineImageRow(line)) return line;
			const content = inset ? sliceByColumn(line, inset, width) : line;
			return truncateToWidth(content, width, "");
		});
		return this.lines;
	}

	override handleMouse(event: TuiMouseEvent) {
		return super.handleMouse({ ...event, x: event.x + this.inset, width: event.width + 2 * this.inset });
	}
}
