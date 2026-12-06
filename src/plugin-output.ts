import { CustomMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, MouseRegion, Spacer, Text, sliceByColumn, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { componentPaddingX, isInlineImageRow } from "./tool-body.ts";
import { commonInset, toolRowLayout } from "./tools.ts";

// Pi 1.8 mounts custom entries as Containers but does not export their class.
export function isPluginRecord(component: Component): component is Container {
	return component instanceof CustomMessageComponent ||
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

	constructor(component: Component, fullscreen: () => boolean, pad: () => number, content = regionContent(component)) {
		super();
		this.fullscreen = fullscreen;
		this.pad = pad;
		this.addChild(component);
		this.content = content;
	}

	override render(width: number): readonly string[] {
		if (width < 1) return [];
		const full = this.fullscreen();
		const layout = toolRowLayout(width, full, this.pad(), full ? "┃" : "");
		const regularRail = !full && layout.bodyWidth > 2 ? 2 : 0;
		const left = layout.prefix.length + regularRail;
		const bodyWidth = layout.bodyWidth - regularRail;
		const inset = componentPaddingX(this.content);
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
			if (isInlineImageRow(line)) return prefix + line;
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
	const view = new PluginOutput({ render: width => render.call(text, width), invalidate() {} }, fullscreen, pad, text);
	text.render = width => view.render(width);
	return () => { text.render = render; };
}

/** Project current custom message and entry children, which Pi can replace between frames. */
export function alignPluginRecord(record: Container, fullscreen: () => boolean): () => void {
	const view = new Container();
	const wrappers = new WeakMap<Component, PluginOutput>();
	// SAFETY: Pi sets outputPad on both record types identified by isPluginRecord.
	const pad = () => (record as unknown as { outputPad: number }).outputPad;
	const { render, handleMouse } = record;
	record.render = width => {
		view.children = record.children.map(child => {
			if (child instanceof Spacer) return child;
			let wrapper = wrappers.get(child);
			if (!wrapper) {
				wrapper = new PluginOutput(child, fullscreen, pad);
				wrappers.set(child, wrapper);
			}
			return wrapper;
		});
		return view.render(width);
	};
	record.handleMouse = event => view.handleMouse(event);
	return () => { record.render = render; record.handleMouse = handleMouse; };
}
