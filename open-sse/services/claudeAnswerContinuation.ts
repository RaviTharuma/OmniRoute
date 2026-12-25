/**
 * Claude 4.6+ answers 400 "This model does not support assistant message prefill. The
 * conversation must end with a user message." to a conversation that ends on an assistant turn.
 * Clients resend their own partial answer when a stream broke before the turn ended. The answer
 * is kept and one short user turn is appended, so the model continues instead of answering the
 * last question again, and every earlier byte (and so the prompt-cache prefix) stays the same.
 *
 * Leaf module (no imports): contextManager and the Bedrock executor both depend on it.
 */

/** Constant on purpose: a changing text would break the cached prefix of the next request. */
export const CONTINUE_ANSWER_TEXT = "Continue from where you left off.";

type Item = Record<string, unknown> | null | undefined;

export const isInstructionItem = (item: Item) =>
  item?.role === "system" || item?.role === "developer";

/**
 * True when a tool call in the content still has to run or be continued. A client `tool_use`
 * always does. A server tool call (`server_tool_use`, `mcp_tool_use`) is finished once its
 * result is there and the answer goes on in text after it; until then the turn is paused.
 */
function hasOpenToolUse(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  const blocks = content as Item[];
  const calls = blocks.filter((b) => /(^|_)tool_use$/.test(String(b?.type)));
  if (calls.length === 0) return false;
  const answered = calls.every(
    (call) => call?.type !== "tool_use" && blocks.some((b) => b?.tool_use_id === call?.id)
  );
  return !answered || blocks.at(-1)?.type !== "text";
}

/** An assistant message without an open tool call; a paused tool turn is a valid last turn. */
export function isPlainAssistantMessage(item: Item): boolean {
  if (item?.role !== "assistant" || (item.type !== undefined && item.type !== "message")) {
    return false;
  }
  if (Array.isArray(item.tool_calls) && item.tool_calls.length > 0) return false;
  return !item.function_call && !hasOpenToolUse(item.content);
}

const THINKING_PART_TYPES = new Set(["thinking", "redacted_thinking", "reasoning"]);

/** True when the turn carries answer text; a blank or thinking-only turn has nothing to keep. */
function hasAnswerText(item: Item): boolean {
  const content = item?.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return (content as unknown[]).some((part) => {
    if (typeof part === "string") return part.trim().length > 0;
    const block = part as Item;
    if (THINKING_PART_TYPES.has(String(block?.type))) return false;
    const text = block?.text ?? block?.refusal;
    return typeof text === "string" && text.trim().length > 0;
  });
}

/**
 * Ends a conversation on a user turn without losing the assistant's partial answer.
 * The tail after the last real turn may hold assistant answers, Responses reasoning items and
 * system/developer items (Claude takes those out of the turn order). Answers with text stay,
 * with the reasoning right in front of them, and instructions stay; blank answers and orphaned
 * reasoning go. One user turn built by `continueTurn` follows. With no answer text in the tail,
 * the empty answers are dropped instead; with no earlier turn left, the input is unchanged.
 * An assistant-only conversation still gets the user turn: it then starts on the assistant's
 * turn, which the prefill rule does not forbid. The result ends on a user turn, so a second
 * pass returns it unchanged.
 */
export function keepTrailingAnswer<T extends Record<string, unknown>>(
  items: T[],
  continueTurn: () => T
): T[] {
  let start = items.length;
  while (start > 0) {
    const item = items[start - 1];
    if (!isInstructionItem(item) && item?.type !== "reasoning" && !isPlainAssistantMessage(item)) {
      break;
    }
    start--;
  }
  const tail = items.slice(start);
  if (!tail.some(isPlainAssistantMessage)) return items;

  // Reasoning and instructions since the previous answer, in their order; reasoning only stays
  // when the answer after it does.
  const kept: T[] = [];
  let pending: T[] = [];
  let keptAnswer = false;
  for (const item of tail) {
    if (item?.type === "reasoning" || isInstructionItem(item)) {
      pending.push(item);
      continue;
    }
    if (hasAnswerText(item)) {
      kept.push(...pending, item);
      keptAnswer = true;
    } else {
      kept.push(...pending.filter(isInstructionItem));
    }
    pending = [];
  }
  kept.push(...pending.filter(isInstructionItem));

  if (keptAnswer) return [...items.slice(0, start), ...kept, continueTurn()];
  if (start === 0) return items;
  return [...items.slice(0, start), ...kept];
}

/** A Chat Completions / Anthropic Messages user turn. */
export const continueMessage = () => ({ role: "user", content: CONTINUE_ANSWER_TEXT });

/** A Responses `input` user message. */
export const continueInputMessage = () => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text: CONTINUE_ANSWER_TEXT }],
});
