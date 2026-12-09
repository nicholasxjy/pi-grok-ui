import { stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Text, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";

function transcriptText(kind, { padded }, expanded = false) {
  const label = `pty-${kind}-${padded ? "padded" : "plain"}`;
  const lines = [
    `\x1b[1m${label}-start\x1b[22m`,
    "",
    `    ${label}-indent`,
    `${kind === "tool" ? "\x1b[2A" : ""}${label}-end`,
  ];
  if (expanded && kind === "tool") lines.push(`${label}-expanded`);
  return new Text(lines.join("\n"), padded ? 2 : 0, 0);
}

class DialResult {
  focused = false;
  presses = 0;
  mouse = "none";

  render(width) {
    return [
      `\x1b[1mpty-dial-${this.phase}\x1b[22m`,
      ...(this.expanded ? [
        `pty-dial-target paint=${width}`,
        `pty-dial-state mouse=${this.mouse} focus=${Number(this.focused)} keys=${this.presses}`,
      ] : []),
    ];
  }

  handleMouse(event) {
    if (event.type !== "click" || event.button !== "left") return;
    this.mouse = `${event.x},${event.y},${event.width}`;
    return { focus: true };
  }

  handleInput(data) {
    if (!matchesKey(data, "x")) return;
    this.presses++;
    this.requestRender();
  }

  invalidate() {}
}

function result(text) {
  return { content: [{ type: "text", text }] };
}

async function waitForDialGate(path, signal) {
  while (true) {
    signal?.throwIfAborted();
    try {
      await stat(path);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(20, undefined, { signal });
    }
  }
}

export default function (pi) {
  pi.registerTool({
    name: "spindle_dial",
    label: "Spindle dial",
    description: "Show an interactive dial with a local gated update",
    parameters: Type.Object({ fail: Type.Boolean() }),
    async execute(_id, { fail }, signal, onUpdate, { cwd }) {
      if (fail) throw new Error("pty-raw-dial-error");
      onUpdate?.(result("pty-raw-dial-partial"));
      await waitForDialGate(`${cwd}/finish-dial`, signal);
      return result([
        "pty-raw-dial-success",
        ...Array.from({ length: 6 }, (_, index) => `pty-raw-dial-line-${index + 1}`),
        "pty-raw-dial-tail",
      ].join("\n"));
    },
    renderResult(_result, { expanded, isPartial }, _theme, context) {
      const dial = context.lastComponent instanceof DialResult ? context.lastComponent : new DialResult();
      dial.phase = isPartial ? "partial" : context.isError ? "failure" : "success";
      dial.expanded = expanded;
      dial.requestRender = context.invalidate;
      return dial;
    },
  });
  pi.registerTool({
    name: "spindle_stamp",
    label: "Spindle stamp",
    description: "Show a custom call surface with a native result",
    parameters: Type.Object({}),
    async execute() {
      return result("pty-raw-stamp");
    },
    renderCall() {
      return new Text("pty-stamp-custom", 0, 0);
    },
  });
  pi.registerTool({
    name: "spindle_plain",
    label: "Spindle plain",
    description: "Show a native call and result",
    parameters: Type.Object({}),
    async execute() {
      return result("pty-raw-plain");
    },
  });
  pi.registerTool({
    name: "pty_transcript",
    label: "PTY transcript",
    description: "Emit local third-party tool transcript output",
    parameters: Type.Object({ padded: Type.Boolean() }),
    async execute(_id, args) {
      return { content: [{ type: "text", text: "Local transcript result" }], details: args };
    },
    renderCall(args) {
      return new Text(`PTY transcript ${args.padded ? "padded" : "plain"}`, 0, 0);
    },
    renderResult(result, { expanded }) {
      return transcriptText("tool", result.details, expanded);
    },
  });
  pi.registerMessageRenderer("pty-transcript-message", (message) => transcriptText("message", message.details));
  pi.registerEntryRenderer("pty-transcript-entry", (entry) => transcriptText("entry", entry.data));
  pi.registerCommand("pty-transcript", {
    description: "Show local custom-message and entry output",
    async handler(_args, ctx) {
      ctx.ui.notify("pty-plugin-info");
      ctx.ui.notify("pty-plugin-warning", "warning");
      ctx.ui.notify("pty-plugin-error", "error");
      for (const padded of [true, false]) {
        pi.sendMessage({
          customType: "pty-transcript-message",
          content: "Local custom message",
          display: true,
          details: { padded },
        });
        pi.appendEntry("pty-transcript-entry", { padded });
      }
    },
  });
}
