import { appendFileSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const prompt = "PTY exercise 界中語";
const skillInvocation = /^<skill name="pty-skill" location="[^"\n]+\/pty-skill\/SKILL\.md">\n.*\bskill-source-marker\b.*\bskill-code-tail\b.*\n<\/skill>(?:\n\n(PTY skill request(?: native)?))?$/s;
const inlineSkillPrompt = "please use /pty-skill with (/pty-skill) and /pty-skill, here";
const slashProsePrompt = "Use (/pty-skill) and /pty-skill, and /unknown-skill here";
const skillRead = {
  type: "toolCall",
  id: "pty-skill-read",
  name: "read",
  arguments: { path: resolve("../agent/skills/pty-skill/SKILL.md") },
};

function textContent(message) {
  return typeof message?.content === "string"
    ? message.content
    : message?.content.filter((block) => block.type === "text").map((block) => block.text).join("");
}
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
    id: "pty-silent-bash",
    name: "bash",
    arguments: { command: "# Summary: Run a silent command\ntrue" },
  },
  {
    type: "toolCall",
    id: "pty-literal-bash",
    name: "bash",
    arguments: { command: "# Summary: Print a literal placeholder\nprintf '%s\\n' '(no output)'" },
  },
  {
    type: "toolCall",
    id: "pty-bash",
    name: "bash",
    arguments: { command: "# Summary: Print the fixture output\nprintf '%s%s\\n' 'pty-bash-' 'output'" },
  },
  { type: "toolCall", id: "pty-code", name: "codemode", arguments: { code: script } },
];

const transcriptPrompt = "PTY exercise plugin transcript";
const errorTurnPrompt = "PTY exercise edit and error";
const shellWaveFixtures = [0, 7].map((exitCode) => {
  const outcome = exitCode === 0 ? "ok" : "error";
  const id = `model-${outcome}`;
  return [`PTY shell wave ${outcome}`, [{
    type: "toolCall",
    id: `pty-wave-${id}`,
    name: "bash",
    arguments: { command: `sh pty-shell-wave.sh ${id} ${exitCode}`, timeout: 15 },
  }]];
});
const errorTurnCalls = [
  {
    type: "toolCall",
    id: "pty-err-edit",
    name: "edit",
    arguments: { path: "sample.txt", oldText: "beta", newText: "beta-edited\ndelta" },
  },
  {
    type: "toolCall",
    id: "pty-err-bash",
    name: "bash",
    arguments: { command: "# Summary: Fail fixture command\necho oops >&2; exit 2" },
  },
];
const errorTurnMarkdown = [
  "# Heading One",
  "",
  "## Heading Two",
  "",
  "### Heading Three",
  "",
  "> Quote text",
  "",
  "- Bullet item",
  "",
  "---",
  "",
  "```ts",
  "const x = 1;",
  "```",
].join("\n");
const transcriptCalls = [
  {
    type: "toolCall",
    id: "pty-transcript-reference",
    name: "bash",
    arguments: { command: "# Summary: Print the transcript reference\nprintf '%s%s\\n' 'pty-transcript-' 'reference'" },
  },
  ...[true, false].map((padded) => ({
    type: "toolCall",
    id: `pty-transcript-${padded ? "padded" : "plain"}`,
    name: "pty_transcript",
    arguments: { padded },
  })),
];

const dialPrompt = "PTY exercise render hooks";
const dialFailurePrompt = "PTY exercise render failure";
const dialSuccessCalls = [
  { type: "toolCall", id: "pty-dial-success", name: "spindle_dial", arguments: { fail: false } },
];
const dialFailureCalls = [
  { type: "toolCall", id: "pty-dial-failure", name: "spindle_dial", arguments: { fail: true } },
  { type: "toolCall", id: "pty-stamp", name: "spindle_stamp", arguments: {} },
  { type: "toolCall", id: "pty-plain", name: "spindle_plain", arguments: {} },
];

const reasoningPrompt = "PTY exercise reasoning";
const reasoningCall = {
  type: "toolCall",
  id: "pty-reasoning-bash",
  name: "bash",
  arguments: { command: "# Summary: Print reasoning fixture output\nprintf '%s%s\\n' 'reasoning-tool-' 'output'" },
};
const reasoningStart = "fixture-source-marker";
const reasoningMarkdown = [
  "Thought prose **strong-word** *emphasis-word* `inline-code` [link-word](https://example.org) plain-after.",
  "",
  "## Thought heading",
  "",
  "- Thought item",
  "",
  // At 100 columns, the last character wraps after the five-column prefix and four-column margin.
  "w".repeat(91) + "x",
].join("\n");
const reasoningMiddle = [
  ...Array.from({ length: 24 }, (_, index) => `reasoning-${String(index + 1).padStart(2, "0")}`),
  "reasoning-mid",
].join(" ");
const reasoningTail = [
  ...Array.from({ length: 24 }, (_, index) => `reasoning-${index + 25}`),
  "reasoning-tail",
].join(" ");

async function waitForGate(path, signal) {
  while (true) {
    signal.throwIfAborted();
    try {
      await stat(path);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(20, undefined, { signal });
    }
  }
}

async function streamReasoning(stream, message, last, userText, signal) {
  const first = last?.role === "user" && userText === reasoningPrompt;
  const second = last?.role === "toolResult" && last.toolCallId === reasoningCall.id && !last.isError;
  const silent = last?.role === "user" && userText === "PTY silent reasoning";
  const cancelled = last?.role === "user" && userText === "PTY cancel reasoning";

  function push(type, contentIndex, fields = {}) {
    stream.push({ type, contentIndex, ...fields, partial: message });
  }

  try {
    if (!first && !second && !cancelled && !silent) throw new Error(`Unexpected fixture input: ${userText}`);
    stream.push({ type: "start", partial: message });
    const thinking = { type: "thinking", thinking: "" };
    message.content.push(thinking);
    push("thinking_start", 0);
    function appendThinking(delta) {
      thinking.thinking += delta;
      push("thinking_delta", 0, { delta });
    }

    const answer = { type: "text", text: "" };
    function startAnswer() {
      message.content.push(answer);
      push("text_start", 1);
    }
    if (first) {
      await waitForGate("start-preview", signal);
      appendThinking(reasoningStart);
      await waitForGate("continue-preview", signal);
      appendThinking(`\n\n${reasoningMarkdown}\n\n${reasoningMiddle}`);
      // A provider may open another output item before closing the reasoning item.
      startAnswer();
      await waitForGate("finish-preview", signal);
      appendThinking(` ${reasoningTail}`);
      await waitForGate("finish-thinking", signal);
    } else if (silent) {
      await waitForGate("finish-silent-thinking", signal);
    } else {
      appendThinking(second ? "reasoning-second" : "reasoning-cancelled");
      if (cancelled) await waitForGate("finish-cancelled-thinking", signal);
    }
    push("thinking_end", 0, { content: thinking.thinking });
    if (first) await waitForGate("start-answer", signal);
    else startAnswer();
    answer.text = first ? "reasoning-answer-start" : "reasoning-answer-finished";
    push("text_delta", 1, { delta: answer.text });
    if (first) {
      await waitForGate("finish-answer", signal);
      const delta = " **bold** reasoning-answer-tail";
      answer.text += delta;
      push("text_delta", 1, { delta });
    }
    push("text_end", 1, { content: answer.text });
    if (first) {
      message.stopReason = "toolUse";
      message.content.push({ ...reasoningCall, arguments: {} });
      push("toolcall_start", 2);
      message.content[2] = reasoningCall;
      push("toolcall_end", 2, { toolCall: reasoningCall });
    }
    stream.push({ type: "done", reason: message.stopReason, message });
  } catch (error) {
    message.stopReason = signal.aborted ? "aborted" : "error";
    message.errorMessage = error.message;
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } finally {
    stream.end();
  }
}

const stickyStreamPrompt = "PTY sticky topbar";

async function streamStickyReply(stream, message, text, signal) {
  const block = { type: "text", text: "" };
  message.content.push(block);
  stream.push({ type: "text_start", contentIndex: 0, partial: message });
  const split = text.indexOf("\n\nsticky-topbar-line-46");
  function append(delta) {
    block.text += delta;
    stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
  }
  try {
    append(text.slice(0, split));
    await waitForGate("finish-topbar-stream", signal);
    append(text.slice(split));
    stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: message });
    stream.push({ type: "done", reason: message.stopReason, message });
  } catch (error) {
    message.stopReason = signal.aborted ? "aborted" : "error";
    message.errorMessage = error.message;
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } finally {
    stream.end();
  }
}

export default function (pi) {
  pi.registerCommand("pty-image", {
    description: "Send a fixture image as a user message",
    handler(args) {
      const image = { type: "image", mimeType: "image/png", data: readFileSync("prompt.png").toString("base64") };
      pi.sendUserMessage(args === "mixed"
        ? [{ type: "text", text: "pty-prompt-image-mixed" }, image, image]
        : [image]);
    },
  });
  pi.registerMarkdownTransformer((text, { messageType }) => messageType === "custom"
    ? text.replace("skill-source-marker", "**skill-transformed**")
    : text.replace("fixture-source-marker", "reasoning-begin"), { messageTypes: ["custom", "assistant-thinking"] });
  pi.registerProvider("pty-fixture", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "fixture",
    api: "pty-fixture-api",
    models: [
      { id: "pty-model", name: "PTY Model", reasoning: false },
      { id: "pty-reasoning", name: "PTY Reasoning", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    ].map((model) => ({
      ...model,
      input: model.id === "pty-model" ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16384,
      maxTokens: 1024,
    })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const messages = context.messages.filter((message) => message.role !== "system");
      const last = messages.at(-1);
      const userText = textContent(last);
      const skill = last?.role === "user" ? skillInvocation.exec(userText) : null;
      const turn = last?.role === "user" ? messages.slice(messages.findLastIndex((message) => message.role === "assistant") + 1) : [];
      const inlineUsers = turn.filter((message) => message.role === "user").map(textContent);
      const inlineSkill = userText === inlineSkillPrompt && inlineUsers.length === 1;
      const skillResult = last?.role === "toolResult" && last.toolCallId === skillRead.id
        && !last.isError && userText.includes("skill-code-tail");
      if (skill) appendFileSync("skill-input.jsonl", JSON.stringify([userText]) + "\n");
      if (inlineUsers.includes(inlineSkillPrompt)) appendFileSync("skill-input.jsonl", JSON.stringify(inlineUsers) + "\n");
      const fixtureCalls = [
        [transcriptPrompt, transcriptCalls],
        [errorTurnPrompt, errorTurnCalls],
        ...shellWaveFixtures,
        [dialPrompt, dialSuccessCalls],
        [dialFailurePrompt, dialFailureCalls],
        [prompt, calls],
      ];
      const [fixturePrompt, activeCalls] = fixtureCalls.find(([input, toolCalls]) => (
        input === userText || toolCalls.some(({ id }) => id === last?.toolCallId)
      )) ?? [prompt, calls];
      const index = activeCalls.findIndex((call) => call.id === last?.toolCallId);
      const expectedError = ["pty-dial-failure", "pty-err-bash", "pty-wave-model-error"].includes(activeCalls[index]?.id);
      const validResult = last?.role === "toolResult" && index !== -1 && Boolean(last.isError) === expectedError;
      const call = inlineSkill ? skillRead : last?.role === "user" && userText === fixturePrompt
        ? activeCalls[0]
        : validResult ? activeCalls[index + 1] : undefined;
      const finished = validResult && index === activeCalls.length - 1;
      const stickyMatch = last?.role === "user" && userText.startsWith("PTY sticky ")
        ? userText.split("\n")[0].slice("PTY sticky ".length).trim()
        : undefined;
      const slashProse = last?.role === "user" && userText === slashProsePrompt;
      const skillReply = slashProse ? "PTY slash prose finished" : skillResult ? "PTY inline skill finished" : skill && (
        skill[1] === "PTY skill request" ? "PTY skill finished"
          : skill[1] ? "PTY skill finished native" : "PTY skill finished without arguments"
      );
      const regression = last?.role === "user" && (
        userText.match(/\bpty-prompt-(\S+)/)?.[1] ??
        (Array.isArray(last.content) && last.content.some((block) => block.type === "image") ? "image-only" : undefined)
      );
      if (regression) appendFileSync("prompt-input.jsonl", JSON.stringify(last.content) + "\n");
      const text = regression
        ? `PTY prompt received ${regression}`
        : stickyMatch
          ? Array.from({ length: 55 }, (_, i) => `sticky-${stickyMatch}-line-${String(i + 1).padStart(2, "0")}`).join("\n\n")
          : skillReply
            ? skillReply
            : finished && activeCalls === errorTurnCalls
              ? errorTurnMarkdown
              : finished
                ? "PTY fixture finished"
                : `Unexpected fixture input: ${userText}`;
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
      if (model.id === "pty-reasoning") {
        void streamReasoning(stream, message, last, userText, options.signal);
        return stream;
      }
      stream.push({ type: "start", partial: message });
      if (last?.role === "user" && userText === stickyStreamPrompt) {
        void streamStickyReply(stream, message, text, options.signal);
        return stream;
      }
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
