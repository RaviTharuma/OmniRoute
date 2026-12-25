/**
 * Claude 4.6+ answers 400 "This model does not support assistant message prefill" to a
 * conversation that ends on an assistant turn. Clients such as Codex resend their own partial
 * answer after a broken stream, so the proxy keeps that answer and ends the conversation on one
 * short user turn instead of throwing the answer away.
 *
 * Run: node --import tsx/esm --test tests/unit/claude-prefill-keep-answer.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  stripTrailingAssistantForProvider,
  stripTrailingAssistantInputForProvider,
} from "../../open-sse/services/contextManager.ts";
import { openAIToBedrockConverse } from "../../open-sse/executors/bedrock.ts";

type Item = Record<string, unknown>;

const NODE = "openai-compatible-custom-node";
const MODEL = "claude-opus-5-6";

const question = { role: "user", content: "Name a colour." };
const answer = { role: "assistant", content: "The colour is blue" };

function textOf(item: Item | undefined): string {
  const content = item?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => String((part as Item)?.text ?? "")).join("");
}

function assertEndsOnUserAfterAnswer(items: Item[], answerText: string) {
  const last = items.at(-1);
  assert.equal(last?.role, "user", `last turn must be the user's: ${JSON.stringify(items)}`);
  assert.ok(textOf(last).trim().length > 0, "the added user turn carries text");
  assert.ok(
    items.slice(0, -1).some((item) => item.role === "assistant" && textOf(item) === answerText),
    `the partial answer must reach the upstream: ${JSON.stringify(items)}`
  );
}

for (const provider of [NODE, "claude", "anthropic", "vertex", "bedrock", "github", "openrouter"]) {
  test(`${provider}: Claude 4.6+ keeps the partial answer and ends on a user turn`, () => {
    for (const model of [MODEL, "claude-sonnet-4-6", "claude-fable-5-2", "cpa/claude-haiku-5-5"]) {
      const messages = [question, answer];
      const out = stripTrailingAssistantForProvider(messages, provider, model);
      assert.equal(out.length, 3, `${provider}/${model}`);
      assertEndsOnUserAfterAnswer(out, "The colour is blue");
      assert.deepEqual(out.slice(0, 2), messages, "the earlier turns are sent byte for byte");
    }
  });
}

test("Anthropic content blocks: the answer with its thinking stays, one user turn follows", () => {
  const thinkingAnswer = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "hidden", signature: "sig" },
      { type: "text", text: "The colour is blue" },
    ],
  };
  const out = stripTrailingAssistantForProvider([question, thinkingAnswer], NODE, MODEL);
  assert.deepEqual(out.slice(0, 2), [question, thinkingAnswer]);
  assert.equal(out.length, 3);
  assert.equal(out[2].role, "user");
});

test("a tail without answer text is dropped, as there is nothing to keep", () => {
  const thinkingOnly = {
    role: "assistant",
    content: [{ type: "thinking", thinking: "hidden", signature: "sig" }],
  };
  const blank = { role: "assistant", content: "  \n" };
  for (const tail of [thinkingOnly, blank]) {
    assert.deepEqual(stripTrailingAssistantForProvider([question, tail], NODE, MODEL), [question]);
  }
});

test("several trailing answers stay, blank ones go, and one user turn follows", () => {
  const second = { role: "assistant", content: "and green" };
  const blank = { role: "assistant", content: "" };
  const out = stripTrailingAssistantForProvider([question, answer, blank, second], NODE, MODEL);
  assert.deepEqual(out.slice(0, 3), [question, answer, second]);
  assert.equal(out.length, 4);
  assert.equal(out[3].role, "user");
});

test("a system turn after the answer stays and the user turn goes last", () => {
  const system = { role: "system", content: "Be brief." };
  const out = stripTrailingAssistantForProvider([question, answer, system], NODE, MODEL);
  assert.deepEqual(out.slice(0, 3), [question, answer, system]);
  assert.equal(out.length, 4);
  assert.equal(out[3].role, "user");
});

test("an assistant-only conversation also ends on a user turn", () => {
  const out = stripTrailingAssistantForProvider([answer], NODE, MODEL);
  assert.deepEqual(out[0], answer);
  assert.equal(out.length, 2);
  assert.equal(out[1].role, "user");
});

test("tool calls and paused server tools are left as they are", () => {
  const withToolCalls = [
    question,
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "ls", arguments: "{}" } }],
    },
  ];
  const paused = [
    question,
    { role: "assistant", content: [{ type: "server_tool_use", id: "srv_1", name: "web_search" }] },
  ];
  for (const messages of [withToolCalls, paused]) {
    assert.equal(stripTrailingAssistantForProvider(messages, NODE, MODEL), messages);
  }
});

test("Claude 4.5 and older, non-Claude models and requests without a model are unchanged", () => {
  const messages = [question, answer];
  for (const model of ["claude-opus-4-5", "claude-3-7-sonnet-20250219", "gpt-5", "gemini-3-pro"]) {
    assert.equal(stripTrailingAssistantForProvider(messages, NODE, model), messages, model);
  }
  assert.equal(stripTrailingAssistantForProvider(messages, NODE), messages);
});

test("a conversation that already ends on a user turn is unchanged", () => {
  const messages = [question, answer, { role: "user", content: "Another?" }];
  assert.equal(stripTrailingAssistantForProvider(messages, NODE, MODEL), messages);
});

// ── Responses `input` ──────────────────────────────────────────────────────

const userItem = {
  type: "message",
  role: "user",
  content: [{ type: "input_text", text: "Name a colour." }],
};
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc" };
const answerItem = {
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: "The colour is blue" }],
};

test("Responses: the answer and its reasoning stay, one user message follows", () => {
  const input = [userItem, reasoning, answerItem];
  const out = stripTrailingAssistantInputForProvider(input, NODE, MODEL) as Item[];
  assert.deepEqual(out.slice(0, 3), input);
  assert.equal(out.length, 4);
  assertEndsOnUserAfterAnswer(out, "The colour is blue");
  assert.equal(out[3].type, "message");
  assert.equal(((out[3].content as Item[])[0] as Item).type, "input_text");
});

test("Responses: a developer reminder after the answer stays before the user message", () => {
  const developer = { type: "message", role: "developer", content: "Keep going." };
  const out = stripTrailingAssistantInputForProvider(
    [userItem, reasoning, answerItem, developer],
    NODE,
    MODEL
  ) as Item[];
  assert.deepEqual(out.slice(0, 4), [userItem, reasoning, answerItem, developer]);
  assert.equal(out[4].role, "user");
});

test("Responses: reasoning without an answer after it is dropped with the blank tail", () => {
  const blankAnswer = { type: "message", role: "assistant", content: [] };
  assert.deepEqual(
    stripTrailingAssistantInputForProvider([userItem, reasoning, blankAnswer], NODE, MODEL),
    [userItem]
  );
  const out = stripTrailingAssistantInputForProvider(
    [userItem, answerItem, reasoning],
    NODE,
    MODEL
  ) as Item[];
  assert.deepEqual(out.slice(0, 2), [userItem, answerItem]);
  assert.equal(out.length, 3);
  assert.equal(out[2].role, "user");
});

test("Responses: a pending function call and other models are unchanged", () => {
  const call = { type: "function_call", call_id: "c1", name: "ls", arguments: "{}" };
  const pending = [userItem, reasoning, call];
  assert.equal(stripTrailingAssistantInputForProvider(pending, NODE, MODEL), pending);
  const input = [userItem, reasoning, answerItem];
  for (const model of ["claude-opus-4-5", "gpt-5"]) {
    assert.equal(stripTrailingAssistantInputForProvider(input, NODE, model), input, model);
  }
});

// ── Bedrock Converse ───────────────────────────────────────────────────────

test("bedrock: Claude 4.6+ Converse keeps the answer and ends on a user turn", () => {
  const payload = openAIToBedrockConverse("anthropic.claude-opus-4-8", {
    messages: [question, answer],
  });
  const roles = payload.messages.map((m) => m.role);
  assert.deepEqual(roles, ["user", "assistant", "user"]);
  assert.equal((payload.messages[1].content?.[0] as Item).text, "The colour is blue");
});

test("bedrock: Claude 4.5 keeps its prefill as the last turn", () => {
  const payload = openAIToBedrockConverse("anthropic.claude-sonnet-4-5-20250929-v1:0", {
    messages: [question, answer],
  });
  assert.deepEqual(
    payload.messages.map((m) => m.role),
    ["user", "assistant"]
  );
});

test("Responses: reasoning before a developer item stays with its answer, in order", () => {
  const developer = { type: "message", role: "developer", content: "Keep going." };
  const input = [userItem, reasoning, developer, answerItem];
  const out = stripTrailingAssistantInputForProvider(input, NODE, MODEL) as Item[];
  assert.deepEqual(out.slice(0, 4), input);
  assert.equal(out[4].role, "user");
});

test("an answer in an untyped or input_text part is still kept", () => {
  for (const content of [
    [{ text: "The colour is blue" }],
    [{ type: "input_text", text: "The colour is blue" }],
  ]) {
    const tail = { role: "assistant", content };
    const out = stripTrailingAssistantForProvider([question, tail], NODE, MODEL);
    assert.deepEqual(out.slice(0, 2), [question, tail]);
    assert.equal(out[2].role, "user");
  }
});

test("a second pass leaves the result unchanged", () => {
  const once = stripTrailingAssistantForProvider([question, answer], NODE, MODEL);
  assert.equal(stripTrailingAssistantForProvider(once, NODE, MODEL), once);
  const input = stripTrailingAssistantInputForProvider(
    [userItem, reasoning, answerItem],
    NODE,
    MODEL
  );
  assert.equal(stripTrailingAssistantInputForProvider(input, NODE, MODEL), input);
});

test("bedrock: a blank Claude 4.6+ tail is dropped instead of kept", () => {
  for (const content of ["", "   ", [{ type: "thinking", thinking: "hidden", signature: "sig" }]]) {
    const payload = openAIToBedrockConverse("anthropic.claude-opus-4-8", {
      messages: [question, { role: "assistant", content }],
    });
    assert.deepEqual(
      payload.messages.map((m) => m.role),
      ["user"],
      JSON.stringify(content)
    );
  }
});

test("bedrock: a history ending on a tool result is not given a user turn", () => {
  const payload = openAIToBedrockConverse("anthropic.claude-opus-4-8", {
    messages: [
      question,
      {
        role: "assistant",
        content: "Looking.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "ls", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "a.txt" },
    ],
  });
  assert.equal(payload.messages.at(-1)?.role, "user");
  assert.equal(
    payload.messages.filter((m) =>
      m.content?.some((b) => (b as Item).text === "Continue from where you left off.")
    ).length,
    0
  );
});

const serverCall = { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} };
const serverResult = { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] };
const afterSearch = { type: "text", text: "The colour is blue" };

test("an answer written after a finished server tool is kept and followed by a user turn", () => {
  const tail = { role: "assistant", content: [serverCall, serverResult, afterSearch] };
  for (const provider of [NODE, "claude"]) {
    const out = stripTrailingAssistantForProvider([question, tail], provider, MODEL);
    assert.deepEqual(out.slice(0, 2), [question, tail], provider);
    assert.equal(out.length, 3, provider);
    assert.equal(out[2].role, "user", provider);
  }
});

test("a server tool turn without a result or without text after it stays paused", () => {
  for (const content of [
    [afterSearch, serverCall],
    [serverCall, serverResult],
    [serverCall, afterSearch],
    [{ ...serverCall, type: "mcp_tool_use" }, afterSearch],
  ]) {
    const messages = [question, { role: "assistant", content }];
    for (const provider of [NODE, "claude"]) {
      assert.equal(
        stripTrailingAssistantForProvider(messages, provider, MODEL),
        messages,
        `${provider} ${JSON.stringify(content)}`
      );
    }
  }
});

test("a legacy function_call turn is a tool call and stays as it is", () => {
  const messages = [
    question,
    { role: "assistant", content: "Looking.", function_call: { name: "ls", arguments: "{}" } },
  ];
  assert.equal(stripTrailingAssistantForProvider(messages, NODE, MODEL), messages);
});
