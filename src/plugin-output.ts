import { CustomMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, MouseRegion, Spacer, Text, sliceByColumn, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { commonInset, ToolRows, toolRowLayout } from "./tools.ts";

// Pi 1.8 mounts custom entries as Containers but does not export their class.
export function isPluginRecord(component: Component): component is Container {
	return component instanceof CustomMessageComponent || component instanceof ToolExecutionComponent ||
		(component instanceof Container && "entry" in component && "hasContent" in component);
}

function regionContent(component: Component): Component {
	// SAFETY: Pi's MouseRegion constructor stores the component passed to it in child.
	return component instanceof MouseRegion ? (component as unknown as { child: Component }).child : component;
}

/** Give a native plugin component the transcript's body column while keeping its own mouse target. */
class PluginOutput extends Container {
	private source?: readonly string[];
	private lines: string[] = [];
	private left = 0;
	private innerWidth = 0;
	private shift = 0;
	private bodyWidth = 0;
	private readonly content: Component;

	private readonly fullscreen: () => boolean;
	private readonly pad: () => number;
	private readonly call: boolean;

	constructor(component: Component, fullscreen: () => boolean, pad: () => number, call: boolean, content = regionContent(component)) {
		super();
		this.fullscreen = fullscreen;
		this.pad = pad;
		this.call = call;
		this.addChild(component);
		this.content = content;
	}

	override render(width: number): readonly string[] {
		if (width < 1) return [];
		const full = this.fullscreen();
		const layout = toolRowLayout(width, full, this.pad(), full ? "┃" : "");
		const regularRail = !full && !this.call && layout.bodyWidth > 2 ? 2 : 0;
		const left = layout.prefix.length + regularRail;
		const bodyWidth = layout.bodyWidth - regularRail;
		// A Text (including code), Markdown or Box has an explicit outer inset. Reading it
		// separately from its rendered text preserves even uniformly indented source lines.
		const content = this.content;
		// SAFETY: all three Pi components store the constructor's horizontal padding in paddingX.
		const inset = content instanceof Text || content instanceof Markdown || content instanceof Box
			? (content as unknown as { paddingX: number }).paddingX : undefined;
		this.innerWidth = bodyWidth + 2 * (inset ?? 0);
		const source = super.render(this.innerWidth);
		if (source === this.source && left === this.left && bodyWidth === this.bodyWidth) return this.lines;
		this.source = source;
		this.left = left;
		this.bodyWidth = bodyWidth;
		const cut = inset ?? commonInset(source);
		this.shift = left - cut;
		const prefix = " ".repeat(left);
		this.lines = source.map(line => {
			if (line.includes("\x1b_G") || line.includes("\x1b]1337;File=")) return prefix + line;
			const body = cut ? sliceByColumn(line, cut, Infinity) : line;
			return prefix + truncateToWidth(body, bodyWidth, "");
		});
		return this.lines;
	}

	override handleMouse(event: TuiMouseEvent) {
		if (event.x < this.left || event.x >= this.left + this.bodyWidth) return undefined;
		return super.handleMouse({ ...event, x: event.x - this.shift, width: this.innerWidth });
	}
}

/** Pi emits ui.notify as a direct Text child of the chat and may update that same instance. */
export function alignNotice(text: Text, fullscreen: () => boolean, pad: () => number): () => void {
	const { render } = text;
	const view = new PluginOutput({ render: width => render.call(text, width), invalidate() {} }, fullscreen, pad, false, text);
	text.render = width => view.render(width);
	return () => { text.render = render; };
}

/** Project the current children at render time. Pi replaces them on expansion, streaming updates
 * and theme changes, and keeps their original identities for lastComponent and focus handling. */
export function alignPluginRecord(record: Container, fullscreen: () => boolean): (() => void) | undefined {
	const tool = record instanceof ToolExecutionComponent;
	const shell = tool ? record.children[1] : record;
	if (!(shell instanceof Container || shell instanceof Box)) return;
	if (shell.children[0] && regionContent(shell.children[0]) instanceof ToolRows) return;
	// SAFETY: Pi's Box keeps its live background callback and vertical padding in these fields.
	const box = shell instanceof Box ? shell as unknown as { paddingY: number; bgFn?: (s: string) => string } : undefined;
	const view = box ? new Box(0, box.paddingY) : new Container();
	const wrappers = new WeakMap<Component, PluginOutput>();
	// SAFETY: Pi sets outputPad on each of the three record types identified by isPluginRecord.
	const pad = () => (record as unknown as { outputPad: number }).outputPad;
	const { render, handleMouse } = shell;
	shell.render = width => {
		if (view instanceof Box) view.setBgFn(box?.bgFn);
		view.children = shell.children.map((child, index) => {
			if (child instanceof Spacer) return child;
			let wrapper = wrappers.get(child);
			if (!wrapper) {
				wrapper = new PluginOutput(child, fullscreen, pad, tool && index === 0);
				wrappers.set(child, wrapper);
			}
			return wrapper;
		});
		return view.render(width);
	};
	shell.handleMouse = event => view.handleMouse(event);
	return () => { shell.render = render; shell.handleMouse = handleMouse; };
}
