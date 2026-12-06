import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

function transcriptText(kind, { padded }, expanded = false) {
  const label = `pty-${kind}-${padded ? "padded" : "plain"}`;
  const lines = [
    `\x1b[1m${label}-start\x1b[22m`,
    "",
    `    ${label}-indent`,
    `${label}-end`,
  ];
  if (expanded && kind === "tool") lines.push(`${label}-expanded`);
  return new Text(lines.join("\n"), padded ? 2 : 0, 0);
}

export default function (pi) {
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
