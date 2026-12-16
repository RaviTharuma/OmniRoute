/**
 * Dropping commentary-phase items from a Responses passthrough stream must leave the
 * client with one consistent numbering: every forwarded `output_index` has to point at
 * the same item in the terminal `response.output` snapshot. Clients that resolve items
 * by position otherwise pick the wrong tool call, or none at all.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-commentary-index-"));
process.env.DATA_DIR = TEST_DATA_DIR;
const core = await import("../../src/lib/db/core.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type Item = { id: string; type: string; [key: string]: unknown };
type Event = {
  type: string;
  output_index?: number;
  item_id?: string;
  item?: Item;
  response?: { output: Item[] };
};

const message = (id: string, phase: string): Item => ({
  id,
  type: "message",
  role: "assistant",
  phase,
  content: [{ type: "output_text", text: `text of ${id}` }],
});
const call = (n: number): Item => ({
  id: `fc_${n}`,
  type: "function_call",
  call_id: `call_${n}`,
  name: "lookup",
  arguments: `{"n":${n}}`,
});

// Commentary before, between and after the items the client is allowed to see.
const ITEMS: Item[] = [
  { id: "rs_1", type: "reasoning", summary: [] },
  message("msg_commentary_1", "commentary"),
  call(1),
  call(2),
  message("msg_commentary_2", "commentary"),
  call(3),
  message("msg_final", "final_answer"),
];

async function run(terminalType: string, snapshot: Item[], drop: boolean): Promise<Event[]> {
  const events: object[] = [
    { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
  ];
  // Announce every item first and finish them afterwards, as parallel calls do.
  ITEMS.forEach((item, output_index) => {
    const pending = item.type === "function_call" ? { arguments: "" } : { content: [] };
    events.push({
      type: "response.output_item.added",
      output_index,
      item: { ...item, ...pending },
    });
  });
  ITEMS.forEach((item, output_index) => {
    if (item.type === "function_call") {
      events.push({
        type: "response.function_call_arguments.delta",
        output_index,
        item_id: item.id,
        delta: item.arguments,
      });
    }
    events.push({ type: "response.output_item.done", output_index, item });
  });
  events.push({ type: terminalType, response: { id: "resp_1", output: snapshot } });

  const source = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
  const text = await new Response(
    source.pipeThrough(
      createSSEStream({
        mode: "passthrough",
        provider: "openai",
        clientResponseFormat: "openai-responses",
        dropResponsesCommentary: drop,
      })
    )
  ).text();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)) as Event);
}

function assertIndexesMatchSnapshot(events: Event[], terminalType: string, expectedIds: string[]) {
  const output = events.find((event) => event.type === terminalType)?.response?.output ?? [];
  assert.deepEqual(
    output.map((item) => item.id),
    expectedIds
  );
  const indexed = events.filter((event) => typeof event.output_index === "number");
  assert.ok(indexed.length >= expectedIds.length * 2);
  for (const event of indexed) {
    const streamedId = event.item?.id ?? event.item_id;
    assert.equal(
      output[event.output_index as number]?.id,
      streamedId,
      `${event.type} for ${streamedId} points at output[${event.output_index}]`
    );
  }
}

const VISIBLE_IDS = ["rs_1", "fc_1", "fc_2", "fc_3", "msg_final"];

for (const terminalType of ["response.completed", "response.incomplete"]) {
  test(`dropped commentary leaves output_index aligned with ${terminalType}`, async () => {
    const events = await run(terminalType, ITEMS, true);
    assertIndexesMatchSnapshot(events, terminalType, VISIBLE_IDS);
    assert.ok(!JSON.stringify(events).includes("msg_commentary"));
  });
}

test("dropped commentary leaves output_index aligned with a backfilled snapshot", async () => {
  const events = await run("response.completed", [], true);
  assertIndexesMatchSnapshot(events, "response.completed", VISIBLE_IDS);
});

test("output_index is untouched when commentary is forwarded", async () => {
  const events = await run("response.completed", ITEMS, false);
  assertIndexesMatchSnapshot(
    events,
    "response.completed",
    ITEMS.map((item) => item.id)
  );
});
