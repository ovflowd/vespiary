import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { getProvider } from "../../src/providers/index.js";
import { createUsageAccumulator, usageSince } from "../../src/providers/usage.js";

/**
 * Feeds a stream through a provider's parser like the exec wrapper does.
 * @param {string} provider
 * @param {unknown[]} events
 */
function run(provider, events) {
  const adapter = getProvider(provider);
  const usage = createUsageAccumulator();
  /** @type {import('../../src/providers/types.js').ProviderEvent[]} */
  const out = [];
  for (const event of events) {
    const parsed = adapter.parseOutputLine(typeof event === "string" ? event : JSON.stringify(event));
    if (!parsed) continue;
    usage.add(parsed.usage);
    out.push(parsed);
  }
  return { events: out, usage: usage.result() };
}

const assistant = (/** @type {string} */ id, /** @type {any[]} */ content) => ({
  type: "assistant",
  message: {
    id,
    model: "claude-sonnet-5",
    content,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
  },
});

describe("claude stream-json", () => {
  it("reads session, text, tools and the result", () => {
    const { events } = run("claude", [
      { type: "system", subtype: "init", session_id: "s-1", model: "claude-sonnet-5" },
      assistant("m1", [{ type: "text", text: "Looking." }]),
      assistant("m1", [{ type: "tool_use", name: "Bash", input: { command: "ls" } }]),
      { type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s-1" },
    ]);
    assert.deepEqual(
      events.map((event) => event.type),
      ["session", "text", "tool", "result"],
    );
    assert.equal(events[0]?.sessionId, "s-1");
    assert.equal(events[2]?.name, "Bash");
    assert.equal(events[3]?.text, "Done.");
    assert.equal(events[3]?.isError, false);
  });

  it("counts a message's usage once even when it is repeated per content block", () => {
    const { usage } = run("claude", [
      assistant("m1", [{ type: "text", text: "a" }]),
      assistant("m1", [{ type: "tool_use", name: "Read", input: {} }]),
      assistant("m2", [{ type: "text", text: "b" }]),
    ]);
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.model, "claude-sonnet-5");
    assert.equal(usage[0]?.inputTokens, 20);
    assert.equal(usage[0]?.outputTokens, 10);
    assert.equal(usage[0]?.cacheReadTokens, 200);
    assert.equal(usage[0]?.cacheWriteTokens, 40);
  });

  it("lets the result's per-model totals replace the partials", () => {
    const { usage } = run("claude", [
      assistant("m1", [{ type: "text", text: "a" }]),
      {
        type: "result",
        subtype: "success",
        result: "ok",
        total_cost_usd: 0.5,
        modelUsage: {
          "claude-sonnet-5": {
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadInputTokens: 50,
            cacheCreationInputTokens: 5,
            costUSD: 0.4,
          },
          "claude-haiku-5": { inputTokens: 300, outputTokens: 30, costUSD: 0.1 },
        },
      },
    ]);
    assert.deepEqual(
      usage.map((entry) => [entry.model, entry.inputTokens, entry.outputTokens, entry.costUsd]),
      [
        ["claude-sonnet-5", 1000, 200, 0.4],
        ["claude-haiku-5", 300, 30, 0.1],
      ],
    );
  });

  it("marks error results", () => {
    const { events } = run("claude", [{ type: "result", subtype: "error_max_turns", is_error: true, result: "" }]);
    assert.equal(events[0]?.isError, true);
  });

  it("ignores lines that are not JSON", () => {
    assert.equal(getProvider("claude").parseOutputLine("not json"), null);
    assert.equal(getProvider("claude").parseOutputLine(""), null);
  });
});

describe("codex exec --json", () => {
  it("reads the thread, messages, commands and per-turn usage with cached input split out", () => {
    const { events, usage } = run("codex", [
      { type: "thread.started", thread_id: "t-1" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "i0", type: "command_execution", command: "ls", exit_code: 0 } },
      { type: "item.completed", item: { id: "i1", type: "agent_message", text: "All done." } },
      {
        type: "turn.completed",
        usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 20 },
      },
      {
        type: "turn.completed",
        usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 },
      },
    ]);
    assert.equal(events[0]?.sessionId, "t-1");
    assert.equal(events.find((event) => event.type === "tool")?.name, "shell");
    assert.equal(events.find((event) => event.type === "text")?.text, "All done.");
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.inputTokens, 900);
    assert.equal(usage[0]?.cacheReadTokens, 600);
    assert.equal(usage[0]?.outputTokens, 60);
    assert.equal(usage[0]?.reasoningTokens, 20);
  });

  it("reports failed turns as errors", () => {
    const { events } = run("codex", [{ type: "turn.failed", error: { message: "usage limit reached" } }]);
    assert.deepEqual(events[0], { type: "error", message: "usage limit reached" });
  });

  it("keeps warnings, reroutes and stream retries as notices: the turn goes on", () => {
    const { events } = run("codex", [
      { type: "item.completed", item: { type: "error", message: "`features.x` is deprecated", severity: "warning" } },
      { type: "item.completed", item: { type: "error", message: "model rerouted: gpt-5.5 -> gpt-5.5-mini" } },
      { type: "error", message: "Reconnecting... 1/5" },
    ]);
    assert.deepEqual(
      events.map((event) => event.type),
      ["notice", "notice", "notice"],
    );
    assert.equal(events[2]?.message, "Reconnecting... 1/5");
  });
});

const finish = (/** @type {string} */ id, /** @type {number} */ input) => ({
  type: "step_finish",
  sessionID: "ses_1",
  part: {
    id: `p-${id}`,
    messageID: id,
    reason: "stop",
    cost: 0.01,
    tokens: { input, output: 7, reasoning: 3, cache: { read: 40, write: 4 } },
  },
});

describe("opencode run --format json", () => {
  it("reads text, tools and step usage", () => {
    const { events, usage } = run("opencode", [
      { type: "step_start", sessionID: "ses_1", part: { type: "step-start" } },
      { type: "tool_use", sessionID: "ses_1", part: { tool: "bash", state: { input: { command: "ls" } } } },
      { type: "text", sessionID: "ses_1", part: { text: "Finished." } },
      finish("msg_1", 100),
      finish("msg_2", 50),
    ]);
    assert.equal(events[0]?.sessionId, "ses_1");
    assert.equal(events[1]?.name, "bash");
    assert.equal(events[2]?.text, "Finished.");
    assert.equal(usage[0]?.inputTokens, 150);
    assert.equal(usage[0]?.cacheReadTokens, 80);
    assert.equal(usage[0]?.reasoningTokens, 6);
    assert.equal(usage[0]?.outputTokens, 20, "output includes reasoning, as for the other providers");
    assert.equal(usage[0]?.costUsd, 0.02);
  });

  it("reads errors", () => {
    const { events } = run("opencode", [{ type: "error", error: { name: "APIError", data: { message: "429" } } }]);
    assert.equal(events[0]?.message, "429");
  });

  it("is also the perplexity parser", () => {
    const { usage } = run("perplexity", [finish("msg_1", 10)]);
    assert.equal(usage[0]?.inputTokens, 10);
  });
});

describe("grok streaming-json", () => {
  it("reads Grok Build's text, tools, usage and end events", () => {
    const { events, usage } = run("grok", [
      { type: "text", data: "Checking." },
      { type: "tool_call", toolName: "run_terminal_cmd", rawInput: { command: "ls" } },
      {
        type: "usage",
        messageId: "m1",
        usage: { input_tokens: 80, output_tokens: 12, cache_read_input_tokens: 400, reasoning_tokens: 9 },
      },
      {
        type: "end",
        stopReason: "end_turn",
        sessionId: "g-1",
        total_cost_usd: 0.03,
        modelUsage: { "grok-4.7": { inputTokens: 80, outputTokens: 12, cacheReadInputTokens: 400, costUSD: 0.03 } },
      },
    ]);
    assert.deepEqual(
      events.map((event) => event.type),
      ["text", "tool", "usage", "result"],
    );
    assert.equal(events[3]?.sessionId, "g-1");
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.model, "grok-4.7");
    assert.equal(usage[0]?.costUsd, 0.03);
  });

  it("also parses OpenCode events when grok runs through OpenCode", () => {
    const { events } = run("grok", [{ type: "text", sessionID: "s", part: { text: "via opencode" } }]);
    assert.equal(events[0]?.text, "via opencode");
  });
});

describe("usage accumulator", () => {
  it("keeps cost null when no report had one", () => {
    const usage = createUsageAccumulator();
    usage.add({
      scope: "partial",
      entries: [
        {
          model: "m",
          inputTokens: 1,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsd: null,
        },
      ],
    });
    assert.equal(usage.result()[0]?.costUsd, null);
    assert.equal(usage.empty, false);
  });
});

/**
 * @param {Partial<import('../../src/providers/types.js').UsageEntry>} fields
 * @returns {import('../../src/providers/types.js').UsageEntry}
 */
const entry = (fields) => ({
  model: "claude-sonnet-5",
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  costUsd: null,
  ...fields,
});

describe("usage of a resumed session", () => {
  it("counts only what the run added to the session's running total", () => {
    const first = [entry({ inputTokens: 10, outputTokens: 4, costUsd: 0.5 })];
    const second = [entry({ inputTokens: 25, outputTokens: 9, costUsd: 1.25 })];
    assert.deepEqual(usageSince([], first), first);
    assert.deepEqual(usageSince(first, second), [entry({ inputTokens: 15, outputTokens: 5, costUsd: 0.75 })]);
  });

  it("counts a model in full when its totals restarted, and skips a model with nothing new", () => {
    const before = [entry({ inputTokens: 40 }), entry({ model: "claude-haiku-5", inputTokens: 3 })];
    const after = [entry({ inputTokens: 6 }), entry({ model: "claude-haiku-5", inputTokens: 3 })];
    assert.deepEqual(usageSince(before, after), [entry({ inputTokens: 6 })]);
  });

  it("is flagged on the adapter whose results carry the session's earlier spend", () => {
    assert.equal(getProvider("claude").sessionUsage, true);
    assert.equal(getProvider("codex").sessionUsage, undefined);
  });
});
