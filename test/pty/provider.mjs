import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const prompt = "PTY exercise 界中語";
const script = [
  "// Summary: Read the nested fixture",
  "// pty-script-detail",
  'await tools.read({ path: "nested.txt" });',
  'return "pty-code-output";',
].join("\n");
const calls = [
  { type: "toolCall", id: "pty-read", name: "read", arguments: { path: "sample.txt" } },
  {
    type: "toolCall",
    id: "pty-bash",
    name: "bash",
    arguments: { command: "# Summary: Print the fixture output\nprintf '%s%s\\n' 'pty-bash-' 'output'" },
  },
  { type: "toolCall", id: "pty-code", name: "codemode", arguments: { code: script } },
];

export default function (pi) {
  pi.registerProvider("pty-fixture", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "fixture",
    api: "pty-fixture-api",
    models: [
      {
        id: "pty-model",
        name: "PTY Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 16384,
        maxTokens: 1024,
      },
    ],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const last = context.messages.findLast((message) => message.role !== "system");
      const userText = typeof last?.content === "string"
        ? last.content
        : last?.content.filter((block) => block.type === "text").map((block) => block.text).join("");
      const index = calls.findIndex((call) => call.id === last?.toolCallId);
      const call = last?.role === "user" && userText === prompt
        ? calls[0]
        : last?.role === "toolResult" && !last.isError && index !== -1
          ? calls[index + 1]
          : undefined;
      const finished = index === calls.length - 1 && !last.isError;
      const text = finished ? "PTY fixture finished" : `Unexpected fixture input: ${userText}`;
      const message = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { ...model.cost, total: 0 },
        },
        timestamp: Date.now(),
        stopReason: call ? "toolUse" : "stop",
      };
      stream.push({ type: "start", partial: message });
      if (call) {
        message.content.push({ ...call, arguments: {} });
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
        message.content[0] = call;
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
      } else {
        const block = { type: "text", text: "" };
        message.content.push(block);
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        block.text = text;
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
      }
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
