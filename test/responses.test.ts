import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  responsesRequestToChat,
  chatToResponse,
  convertResponsesTools,
  convertResponsesToolChoice,
  convertTextFormat,
  buildOutputItems,
} from "../src/converters/responses";
import {
  createResponsesStreamTransformer,
  createResponsesStreamSink,
} from "../src/converters/responses-streaming";
import {
  parseModelName,
  buildGenerationConfig,
  convertMessagesToVertex,
  buildOpenAICompatibleBody,
} from "../src/converters/request";
import { processVertexResponse, processOpenAIResponse } from "../src/converters/response";
import { createVertexStreamTransformer } from "../src/converters/streaming";
import type { OpenAIResponse, ResponsesRequest } from "../src/types";

const base: ResponsesRequest = { model: "gemini-3.8-flash" };

describe("responsesRequestToChat", () => {
  test("turns a string input into a user message", () => {
    const chat = responsesRequestToChat({ ...base, input: "hello" });
    assert.deepEqual(chat.messages, [{ role: "user", content: "hello" }]);
  });

  test("lifts instructions into a leading system message", () => {
    const chat = responsesRequestToChat({
      ...base,
      instructions: "be terse",
      input: "hi",
    });
    assert.deepEqual(chat.messages[0], { role: "system", content: "be terse" });
    assert.equal(chat.messages[1].role, "user");
  });

  test("maps developer role onto system", () => {
    const chat = responsesRequestToChat({
      ...base,
      input: [{ type: "message", role: "developer", content: "rules" }],
    });
    assert.equal(chat.messages[0].role, "system");
  });

  test("converts input_text and input_image parts", () => {
    const chat = responsesRequestToChat({
      ...base,
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "what is this" },
            { type: "input_image", image_url: "data:image/png;base64,AAA" },
          ],
        },
      ],
    });
    assert.deepEqual(chat.messages[0].content, [
      { type: "text", text: "what is this" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
    ]);
  });

  test("rebuilds the assistant/tool pair from flat call items", () => {
    const chat = responsesRequestToChat({
      ...base,
      input: [
        { role: "user", content: "weather?" },
        {
          type: "function_call",
          call_id: "call_1",
          name: "get_weather",
          arguments: '{"city":"Tokyo"}',
        },
        { type: "function_call_output", call_id: "call_1", output: '{"temp":21}' },
      ],
    });

    assert.equal(chat.messages[1].role, "assistant");
    assert.deepEqual(chat.messages[1].tool_calls, [
      {
        id: "call_1",
        type: "function",
        function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
      },
    ]);
    assert.equal(chat.messages[2].role, "tool");
    assert.equal(chat.messages[2].tool_call_id, "call_1");
  });

  test("groups parallel calls into one assistant message", () => {
    const chat = responsesRequestToChat({
      ...base,
      input: [
        { type: "function_call", call_id: "a", name: "f", arguments: "{}" },
        { type: "function_call", call_id: "b", name: "g", arguments: "{}" },
      ],
    });
    assert.equal(chat.messages.length, 1);
    assert.equal(chat.messages[0].tool_calls?.length, 2);
  });

  test("keeps a thought signature attached to a call item", () => {
    const chat = responsesRequestToChat({
      ...base,
      input: [
        {
          type: "function_call",
          call_id: "a",
          name: "f",
          arguments: "{}",
          thought_signature: "SIG",
        },
      ],
    });
    assert.equal(chat.messages[0].tool_calls?.[0].thought_signature, "SIG");
  });

  test("serialises a non-string function_call_output and unwraps content-part arrays", () => {
    const chat = responsesRequestToChat({
      ...base,
      input: [
        { type: "function_call_output", call_id: "a", output: { temp: 21 } },
        {
          type: "function_call_output",
          call_id: "b",
          output: [
            { type: "input_text", text: "sunny, " },
            { type: "text", text: "21C" },
          ],
        },
        { type: "function_call_output", call_id: "c", output: ["Tokyo", "Osaka"] },
      ],
    });
    assert.equal(chat.messages[0].content, '{"temp":21}');
    assert.equal(chat.messages[1].content, "sunny, 21C");
    assert.equal(chat.messages[2].content, '["Tokyo","Osaka"]');
  });

  test("merges an assistant message preamble and following function_call into one turn", () => {
    const chat = responsesRequestToChat({
      ...base,
      input: [
        { role: "user", content: "weather?" },
        { type: "reasoning", id: "rs_1" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking Tokyo." }] },
        { type: "function_call", call_id: "c1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
        { type: "function_call_output", call_id: "c1", output: '{"temp":21}' },
      ],
    });
    assert.equal(chat.messages.length, 3);
    assert.equal(chat.messages[1].role, "assistant");
    assert.deepEqual(chat.messages[1].content, [{ type: "text", text: "Checking Tokyo." }]);
    assert.equal(chat.messages[1].tool_calls?.length, 1);

    const contents = convertMessagesToVertex(chat.messages, { signPlaceholder: true });
    assert.deepEqual(contents.map((c) => c.role), ["user", "model", "user"]);
    assert.deepEqual(contents[1].parts[0], { text: "Checking Tokyo." });
    assert.equal(contents[1].parts[1].functionCall?.name, "get_weather");
  });

  test("supports instructions-only requests on both Vertex routes when input is omitted", () => {
    const chat = responsesRequestToChat({ ...base, instructions: "Say hi." });
    assert.deepEqual(chat.messages, [{ role: "user", content: "Say hi." }]);
    assert.deepEqual(convertMessagesToVertex(chat.messages), [
      { role: "user", parts: [{ text: "Say hi." }] },
    ]);
    const oaBody = buildOpenAICompatibleBody(chat, parseModelName("[PAY] gemini-3.8-flash"));
    assert.deepEqual(oaBody.messages, [{ role: "user", content: "Say hi." }]);
  });

  test("ignores reasoning items, which Chat Completions cannot carry", () => {
    const chat = responsesRequestToChat({
      ...base,
      input: [
        { type: "reasoning", id: "rs_1" },
        { role: "user", content: "hi" },
      ],
    });
    assert.equal(chat.messages.length, 1);
    assert.equal(chat.messages[0].role, "user");
  });

  test("renames max_output_tokens and reasoning.effort", () => {
    const chat = responsesRequestToChat({
      ...base,
      input: "hi",
      max_output_tokens: 256,
      reasoning: { effort: "high" },
    });
    assert.equal(chat.max_tokens, 256);
    assert.equal(chat.reasoning_effort, "high");
  });

  test("3.1 Pro and non-Helium Gemini 4 Responses minimum effort reach Vertex as LOW", () => {
    for (const model of [
      "gemini-3.1-pro-preview",
      "gemini-4-neon",
      "gemini-4-neon-cyber-permissive",
      "gemini-4-hydrogen",
      "gemini-4-carbon",
      "gemini-4-argon",
    ]) {
      for (const effort of ["none", "minimal"]) {
        const chat = responsesRequestToChat({
          model, input: "hi", reasoning: { effort },
        });
        const config = buildGenerationConfig(chat, parseModelName(chat.model));
        assert.equal(config.thinkingConfig?.thinkingLevel, "LOW", `${model}/${effort}`);
      }
    }
  });

  test("Gemini Helium Responses minimum effort reaches Vertex as MINIMAL", () => {
    for (const model of ["gemini-helium", "gemini-helium-cyber-permissive"]) {
      for (const effort of ["none", "minimal"]) {
        const chat = responsesRequestToChat({
          model, input: "hi", reasoning: { effort },
        });
        const config = buildGenerationConfig(chat, parseModelName(chat.model));
        assert.equal(config.thinkingConfig?.thinkingLevel, "MINIMAL", `${model}/${effort}`);
      }
    }
  });

  test("Responses xhigh effort reaches Helium, Neon and Hydrogen as XHIGH and Carbon as HIGH", () => {
    for (const [model, level] of [
      ["gemini-helium", "XHIGH"],
      ["gemini-helium-cyber-permissive", "XHIGH"],
      ["gemini-4-neon", "XHIGH"],
      ["gemini-4-neon-cyber-permissive", "XHIGH"],
      ["gemini-4-hydrogen", "XHIGH"],
      ["gemini-4-carbon", "HIGH"],
    ] as const) {
      const chat = responsesRequestToChat({ model, input: "hi", reasoning: { effort: "xhigh" } });
      const config = buildGenerationConfig(chat, parseModelName(chat.model));
      assert.equal(config.thinkingConfig?.thinkingLevel, level, model);
    }
  });

  test("never produces an empty messages array", () => {
    assert.equal(responsesRequestToChat({ ...base, input: [] }).messages.length, 1);
  });
});

describe("convertResponsesTools", () => {
  test("nests the flat function shape", () => {
    assert.deepEqual(
      convertResponsesTools([
        {
          type: "function",
          name: "get_weather",
          description: "Look up weather",
          parameters: { type: "object", properties: {} },
        },
      ]),
      [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Look up weather",
            parameters: { type: "object", properties: {} },
          },
        },
      ]
    );
  });

  test("skips non-function tools", () => {
    assert.deepEqual(
      convertResponsesTools([{ type: "web_search" } as never]),
      []
    );
  });
});

describe("convertResponsesToolChoice", () => {
  test("passes the string forms through", () => {
    assert.equal(convertResponsesToolChoice("required"), "required");
    assert.equal(convertResponsesToolChoice("none"), "none");
  });

  test("nests the named-function form", () => {
    assert.deepEqual(convertResponsesToolChoice({ type: "function", name: "f" }), {
      type: "function",
      function: { name: "f" },
    });
  });
});

describe("convertTextFormat", () => {
  test("maps json_schema onto response_format", () => {
    const rf = convertTextFormat({
      format: {
        type: "json_schema",
        name: "Person",
        strict: true,
        schema: { type: "object" },
      },
    });
    assert.deepEqual(rf, {
      type: "json_schema",
      json_schema: { name: "Person", strict: true, schema: { type: "object" } },
    });
  });

  test("maps json_object", () => {
    assert.deepEqual(convertTextFormat({ format: { type: "json_object" } }), {
      type: "json_object",
    });
  });

  test("treats plain text as no constraint", () => {
    assert.equal(convertTextFormat({ format: { type: "text" } }), undefined);
    assert.equal(convertTextFormat(undefined), undefined);
  });
});

describe("chatToResponse", () => {
  const completion = (over: Partial<OpenAIResponse> = {}): OpenAIResponse => ({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1700000000,
    model: "gemini-3.8-flash",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "hello", refusal: null },
        logprobs: null,
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    ...over,
  });

  test("emits a message item and the output_text shortcut", () => {
    const res = chatToResponse(completion(), { ...base, input: "hi" });
    assert.equal(res.object, "response");
    assert.equal(res.status, "completed");
    assert.equal(res.output_text, "hello");
    assert.equal(res.output[0].type, "message");
    assert.deepEqual((res.output[0] as { content: unknown }).content, [
      { type: "output_text", text: "hello", annotations: [] },
    ]);
  });

  test("renames usage to the Responses vocabulary", () => {
    const res = chatToResponse(
      completion({
        usage: {
          prompt_tokens: 10,
          completion_tokens: 25,
          total_tokens: 35,
          completion_tokens_details: { reasoning_tokens: 20 },
          prompt_tokens_details: { cached_tokens: 4 },
        },
      }),
      { ...base, input: "hi" }
    );
    assert.deepEqual(res.usage, {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens: 25,
      output_tokens_details: { reasoning_tokens: 20 },
      total_tokens: 35,
    });
  });

  test("emits a reasoning item before the message", () => {
    const res = chatToResponse(
      completion({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "answer",
              refusal: null,
              reasoning_content: "thinking",
            },
            logprobs: null,
            finish_reason: "stop",
          },
        ],
      }),
      { ...base, input: "hi" }
    );
    assert.deepEqual(res.output.map((i) => i.type), ["reasoning", "message"]);
    assert.deepEqual((res.output[0] as { summary: unknown }).summary, [
      { type: "summary_text", text: "thinking" },
    ]);
  });

  test("finds a signature nested under extra_content", () => {
    const res = chatToResponse(
      completion({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              refusal: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "f", arguments: "{}" },
                  // Shape returned by Vertex's OpenAI-compatible endpoint.
                  extra_content: { google: { thought_signature: "NESTED" } },
                } as never,
              ],
            },
            logprobs: null,
            finish_reason: "tool_calls",
          },
        ],
      }),
      { ...base, input: "hi" }
    );
    assert.equal(
      (res.output[0] as Record<string, unknown>).thought_signature,
      "NESTED"
    );
  });

  test("emits function_call items with call_id", () => {
    const res = chatToResponse(
      completion({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              refusal: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "f", arguments: '{"a":1}' },
                  thought_signature: "SIG",
                },
              ],
            },
            logprobs: null,
            finish_reason: "tool_calls",
          },
        ],
      }),
      { ...base, input: "hi" }
    );
    const item = res.output[0] as Record<string, unknown>;
    assert.equal(item.type, "function_call");
    assert.equal(item.call_id, "call_1");
    assert.equal(item.arguments, '{"a":1}');
    assert.equal(item.thought_signature, "SIG");
    assert.equal(res.status, "completed");
  });

  test("reports truncation and empty abnormal tool finishes as incomplete", () => {
    const res = chatToResponse(
      completion({
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "part", refusal: null },
            logprobs: null,
            finish_reason: "length",
          },
        ],
      }),
      { ...base, input: "hi" }
    );
    assert.equal(res.status, "incomplete");
    // The spec only allows max_output_tokens / content_filter here.
    assert.deepEqual(res.incomplete_details, { reason: "max_output_tokens" });

    const vertexMalformed = chatToResponse(
      processVertexResponse(
        { candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] },
        "gemini-3.8-flash"
      ),
      { ...base, input: "hi" }
    );
    assert.equal(vertexMalformed.status, "incomplete");
    assert.equal(vertexMalformed.incomplete_details, null);

    const oaUnexpected = chatToResponse(
      processOpenAIResponse(
        { choices: [{ index: 0, message: { role: "assistant", content: null }, finish_reason: "UNEXPECTED_TOOL_CALL" }] },
        "gemini-3.8-flash"
      ),
      { ...base, input: "hi" }
    );
    assert.equal(oaUnexpected.status, "incomplete");
    assert.equal(oaUnexpected.incomplete_details, null);
  });

  test("echoes the request settings the spec requires on the object", () => {
    const res = chatToResponse(completion(), {
      ...base,
      input: "hi",
      instructions: "be terse",
      max_output_tokens: 99,
      temperature: 0.5,
    });
    assert.equal(res.instructions, "be terse");
    assert.equal(res.max_output_tokens, 99);
    assert.equal(res.temperature, 0.5);
    assert.equal(res.error, null);
    assert.equal(res.previous_response_id, null);
  });
});

describe("buildOutputItems", () => {
  test("orders reasoning, message, then calls", () => {
    const items = buildOutputItems("resp_x", {
      reasoning: "r",
      text: "t",
      toolCalls: [
        { id: "c1", type: "function", function: { name: "f", arguments: "{}" } },
      ],
    });
    assert.deepEqual(items.map((i) => i.type), ["reasoning", "message", "function_call"]);
  });

  test("gives every item a distinct id", () => {
    const items = buildOutputItems("resp_x", {
      toolCalls: [
        { id: "c1", type: "function", function: { name: "f", arguments: "{}" } },
        { id: "c2", type: "function", function: { name: "f", arguments: "{}" } },
      ],
    });
    assert.equal(new Set(items.map((i) => i.id)).size, 2);
  });
});

// ----- streaming -----

async function pumpEvents(frames: string[]): Promise<Array<Record<string, unknown>>> {
  const encoder = new TextEncoder();
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      for (const f of frames) c.enqueue(encoder.encode(f));
      c.close();
    },
  });
  const reader = source
    .pipeThrough(createResponsesStreamTransformer(base, "gemini-3.8-flash"))
    .getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value as Uint8Array, { stream: true });
  }
  return out
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      const line = block.split("\n").find((l) => l.startsWith("data: "))!;
      return JSON.parse(line.slice(6));
    });
}

const chatChunk = (delta: unknown, finish: string | null = null, usage?: unknown) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "gemini-3.8-flash",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;

describe("createResponsesStreamTransformer", () => {
  test("keeps repeated text and reasoning segments distinct around tool calls", async () => {
    const events = await pumpEvents([
      chatChunk({ reasoning_content: "first thought" }),
      chatChunk({ content: "before " }),
      chatChunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "f", arguments: "{}" } }] }),
      chatChunk({ reasoning_content: "second thought" }),
      chatChunk({ content: "after" }),
      chatChunk({ reasoning_content: "last thought" }),
      chatChunk({}, "tool_calls"),
    ]);
    const output = (events.at(-1)!.response as { output: Array<{ id: string; type: string; content?: Array<{ text: string }>; summary?: Array<{ text: string }> }>; output_text: string });
    assert.equal(new Set(output.output.map(item => item.id)).size, output.output.length);
    assert.deepEqual(output.output.filter(item => item.type === "message").map(item => item.content![0].text), ["before ", "after"]);
    assert.deepEqual(output.output.filter(item => item.type === "reasoning").map(item => item.summary![0].text), ["first thought", "second thought", "last thought"]);
    assert.equal(output.output_text, "before after");
    for (const event of events.filter(event => event.type === "response.output_item.done")) {
      assert.deepEqual(output.output[event.output_index as number], event.item);
    }
  });

  test("responses created in the same millisecond have distinct ids", async (t) => {
    t.mock.method(Date, "now", () => 1234567890);
    const first = await pumpEvents([chatChunk({ content: "a" }, "stop")]);
    const second = await pumpEvents([chatChunk({ content: "b" }, "stop")]);
    const id = (events: Array<Record<string, unknown>>) => (events.at(-1)!.response as { id: string }).id;
    assert.notEqual(id(first), id(second));
  });

  test("truncated reasoning and calls have matching item and response statuses", async () => {
    for (const delta of [
      { reasoning_content: "unfinished thought" },
      { tool_calls: [{ index: 0, id: "c1", function: { name: "f", arguments: '{"city":' } }] },
    ]) {
      const events = await pumpEvents([chatChunk(delta), chatChunk({}, "length")]);
      const item = events.find(e => e.type === "response.output_item.done")!.item;
      const final = events.at(-1)!.response as { output: unknown[] };
      assert.equal((item as { status: string }).status, "incomplete");
      assert.deepEqual(final.output[0], item);
      assert.equal(events.at(-1)!.type, "response.incomplete");
    }
  });

  test("preserves final item identities and statuses after text then tools", async () => {
    const events = await pumpEvents([
      chatChunk({ reasoning_content: "think" }), chatChunk({ content: "checking" }),
      chatChunk({ tool_calls: [{ index: 4, id: "c4", function: { name: "f", arguments: "{}" } }] }),
      chatChunk({}, "tool_calls"),
    ]);
    const items = events.filter(e => e.type === "response.output_item.done").map(e => e.item);
    assert.deepEqual((events.at(-1)!.response as { output: unknown[] }).output, items);
  });

  test("errors and missing finish reasons never report completion", async () => {
    for (const tail of ["", "data: [DONE]\n\n", 'data: {"error":{"message":"quota exhausted"}}\n\n', 'data: {"error":"failure"}\n\n']) {
      const events = await pumpEvents([chatChunk({ content: "partial" }), tail]);
      assert.equal(events.at(-1)!.type, "response.failed");
      assert.ok(!events.some(e => e.type === "response.completed"));
      assert.equal((events.at(-1)!.response as { output_text: string }).output_text, "partial");
    }
  });

  test("handles final unterminated frames, compact data fields, and duplicate done", async () => {
    const events = await pumpEvents([": keepalive\n\ndata:\n\n", chatChunk({ content: "ok" }, "stop").trimEnd().replace("data: ", "data:")]);
    assert.equal(events.at(-1)!.type, "response.completed");
    const duplicated = await pumpEvents([chatChunk({}, "stop"), "data: [DONE]\n\ndata: [DONE]\n\n"]);
    assert.equal(duplicated.filter(e => e.type === "response.completed").length, 1);
    for (const invalid of ["null", "[]"]) {
      const failed = await pumpEvents([`data: ${invalid}\n\n`]);
      assert.equal(failed.at(-1)!.type, "response.failed");
    }
  });

  test("brackets a text response with the documented event sequence", async () => {
    const events = await pumpEvents([
      chatChunk({ role: "assistant" }),
      chatChunk({ content: "Hel" }),
      chatChunk({ content: "lo" }),
      chatChunk({}, "stop"),
      "data: [DONE]\n\n",
    ]);

    assert.deepEqual(events.map((e) => e.type), [
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
  });

  test("numbers every event sequentially from zero", async () => {
    const events = await pumpEvents([
      chatChunk({ content: "hi" }),
      chatChunk({}, "stop"),
    ]);
    assert.deepEqual(
      events.map((e) => e.sequence_number),
      events.map((_, i) => i)
    );
  });

  test("names the event on the SSE event: line too", async () => {
    const encoder = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(chatChunk({ content: "hi" })));
        c.close();
      },
    });
    const reader = source
      .pipeThrough(createResponsesStreamTransformer(base, "gemini-3.8-flash"))
      .getReader();
    const { value } = await reader.read();
    assert.match(new TextDecoder().decode(value as Uint8Array), /^event: response\.created\n/);
  });

  test("accumulates the full text on the done and completed events", async () => {
    const events = await pumpEvents([
      chatChunk({ content: "Hel" }),
      chatChunk({ content: "lo" }),
      chatChunk({}, "stop"),
    ]);
    const done = events.find((e) => e.type === "response.output_text.done")!;
    assert.equal(done.text, "Hello");
    const completed = events.find((e) => e.type === "response.completed")!;
    assert.equal((completed.response as { output_text: string }).output_text, "Hello");
  });

  test("emits reasoning with paired reasoning_text.done and matches non-streaming ReasoningItem shape", async () => {
    const events = await pumpEvents([
      chatChunk({ reasoning_content: "think" }),
      chatChunk({ content: "answer" }),
      chatChunk({}, "stop"),
    ]);
    const types = events.map((e) => e.type);
    assert.ok(types.includes("response.reasoning_text.delta"));
    assert.ok(types.includes("response.reasoning_text.done"));
    assert.ok(
      types.indexOf("response.reasoning_text.done") < types.indexOf("response.output_item.done")
    );
    // The reasoning item closes before the message item opens.
    assert.ok(
      types.indexOf("response.output_item.done") < types.lastIndexOf("response.output_item.added")
    );

    const streamedReasoning = (events.at(-1)!.response as { output: unknown[] }).output[0] as Record<string, unknown>;
    const nonStreamedReasoning = buildOutputItems("resp_1", { reasoning: "think", text: "answer" })[0] as unknown as Record<string, unknown>;
    assert.deepEqual(streamedReasoning.summary, nonStreamedReasoning.summary);
    assert.deepEqual(streamedReasoning.content, nonStreamedReasoning.content);
    assert.equal(streamedReasoning.status, nonStreamedReasoning.status);
  });

  test("marks native and SSE MALFORMED_FUNCTION_CALL without tool calls as response.incomplete", async () => {
    const sseEvents = await pumpEvents([chatChunk({}, "MALFORMED_FUNCTION_CALL")]);
    assert.equal(sseEvents.at(-1)!.type, "response.incomplete");

    const encoder = new TextEncoder();
    const sink = createResponsesStreamSink({ ...base, input: "hi" }, "gemini-3.8-flash");
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: {"candidates":[{"finishReason":"MALFORMED_FUNCTION_CALL"}]}\n\n'));
        c.close();
      },
    });
    const raw = await new Response(
      source.pipeThrough(createVertexStreamTransformer("gemini-3.8-flash", sink))
    ).text();
    assert.match(raw, /event: response\.incomplete/);
    assert.ok(!raw.includes("event: response.completed"));
  });

  test("streams large multi-kilobyte and multi-chunk payloads accurately without corrupting JSON", async () => {
    const bigSingle = `data:image/png;base64,${"A".repeat(8192)}"quote"\\slash\nline`;
    const singleEvents = await pumpEvents([chatChunk({ content: bigSingle }, "stop")]);
    const singleFinal = singleEvents.at(-1)!.response as {
      output_text: string;
      output: Array<{ content: Array<{ text: string }> }>;
    };
    assert.equal(singleFinal.output_text, bigSingle);
    assert.equal(singleFinal.output[0].content[0].text, bigSingle);
    assert.equal(
      singleEvents.find((e) => e.type === "response.output_text.done")!.text,
      bigSingle
    );

    const partA = "X".repeat(3000);
    const partB = "Y".repeat(3000);
    const multiEvents = await pumpEvents([
      chatChunk({ content: partA }),
      chatChunk({ content: partB }, "stop"),
    ]);
    assert.equal(
      (multiEvents.at(-1)!.response as { output_text: string }).output_text,
      partA + partB
    );
  });

  test("streams function call arguments", async () => {
    const events = await pumpEvents([
      chatChunk({
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
          },
        ],
      }),
      chatChunk({}, "tool_calls"),
    ]);

    const added = events.find((e) => e.type === "response.output_item.added")!;
    assert.equal((added.item as { type: string }).type, "function_call");
    assert.equal((added.item as { call_id: string }).call_id, "call_1");

    const argsDone = events.find(
      (e) => e.type === "response.function_call_arguments.done"
    )!;
    assert.equal(argsDone.arguments, '{"city":"Tokyo"}');

    const completed = events.at(-1)!;
    assert.equal(completed.type, "response.completed");
    const output = (completed.response as { output: Array<{ type: string }> }).output;
    assert.equal(output[0].type, "function_call");
  });

  test("gives parallel calls distinct output indexes", async () => {
    const events = await pumpEvents([
      chatChunk({
        tool_calls: [
          { index: 0, id: "a", type: "function", function: { name: "f", arguments: "{}" } },
        ],
      }),
      chatChunk({
        tool_calls: [
          { index: 1, id: "b", type: "function", function: { name: "g", arguments: "{}" } },
        ],
      }),
      chatChunk({}, "tool_calls"),
    ]);
    const indexes = events
      .filter((e) => e.type === "response.output_item.added")
      .map((e) => e.output_index);
    assert.deepEqual(indexes, [0, 1]);
  });

  test("carries usage onto the completed event", async () => {
    const events = await pumpEvents([
      chatChunk({ content: "hi" }),
      chatChunk({}, "stop", {
        prompt_tokens: 3,
        completion_tokens: 10,
        total_tokens: 13,
        completion_tokens_details: { reasoning_tokens: 6 },
      }),
    ]);
    const completed = events.at(-1)!;
    assert.deepEqual((completed.response as { usage: unknown }).usage, {
      input_tokens: 3,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 10,
      output_tokens_details: { reasoning_tokens: 6 },
      total_tokens: 13,
    });
  });

  test("ends a truncated stream with response.incomplete", async () => {
    const events = await pumpEvents([
      chatChunk({ content: "part" }),
      chatChunk({}, "length"),
    ]);
    const last = events.at(-1)!;
    assert.equal(last.type, "response.incomplete");
    const response = last.response as {
      status: string;
      incomplete_details: unknown;
    };
    assert.equal(response.status, "incomplete");
    assert.deepEqual(response.incomplete_details, { reason: "max_output_tokens" });
  });

  test("keeps a signature nested under extra_content on streamed calls", async () => {
    // Live shape from the OpenAI-compatible endpoint.
    const events = await pumpEvents([
      chatChunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "f", arguments: "{}" },
            extra_content: { google: { thought_signature: "NESTED" } },
          },
        ],
      }),
      chatChunk({}, "tool_calls"),
    ]);
    const done = events.find((e) => e.type === "response.output_item.done")!;
    assert.equal((done.item as { thought_signature?: string }).thought_signature, "NESTED");
    const output = (events.at(-1)!.response as {
      output: Array<{ thought_signature?: string }>;
    }).output;
    assert.equal(output[0].thought_signature, "NESTED");
  });

  test("an empty upstream stream fails instead of reporting success", async () => {
    const events = await pumpEvents([]);
    assert.deepEqual(events.map((e) => e.type), [
      "response.created",
      "response.in_progress",
      "response.failed",
    ]);
  });

  test("fails on malformed frames", async () => {
    const events = await pumpEvents([
      "data: {not json}\n\n",
      chatChunk({ content: "ok" }),
      chatChunk({}, "stop"),
    ]);
    const completed = events.at(-1)!;
    assert.equal(completed.type, "response.failed");
    assert.equal((completed.response as { output_text: string }).output_text, "");
  });
});

describe("responsesRequestToChat edge cases", () => {
  test("replays an assistant refusal as text and keeps parallel_tool_calls", () => {
    const chat = responsesRequestToChat({
      ...base,
      parallel_tool_calls: false,
      input: [
        { role: "user", content: "do the thing" },
        { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I can't." }] },
        { role: "user", content: [{ type: "input_text", text: "ok" }] },
      ],
    });
    assert.equal(chat.parallel_tool_calls, false);
    assert.deepEqual(chat.messages[1].content, [{ type: "text", text: "I can't." }]);
  });

  test("drops tool_choice shapes Chat Completions has no equivalent for", () => {
    assert.equal(convertResponsesToolChoice({ type: "allowed_tools" }), undefined);
    assert.equal(convertResponsesToolChoice({ type: "function" }), undefined);
    assert.equal(convertResponsesToolChoice(undefined), undefined);
  });

  test("handles optional defaults across tools, text.format, and sparse input items", () => {
    assert.deepEqual(convertResponsesTools(undefined), []);
    assert.deepEqual(convertResponsesTools([{ type: "function", name: "ping" }]), [
      { type: "function", function: { name: "ping" } },
    ]);
    assert.deepEqual(
      convertTextFormat({ format: { type: "json_schema", description: "desc" } }),
      { type: "json_schema", json_schema: { name: "response", description: "desc" } }
    );

    const chat = responsesRequestToChat({
      ...base,
      top_p: 0.8,
      input: [
        { role: "unknown" },
        {
          role: "user",
          content: [
            { type: "input_text" },
            { type: "image_url", image_url: {} },
            { type: "refusal" },
            { type: "other" },
          ],
        },
        { type: "function_call", id: "fallback_id" },
        { type: "function_call_output" },
      ],
    });
    assert.equal(chat.top_p, 0.8);
    assert.equal(chat.messages[1].tool_calls?.[0].id, "fallback_id");
    assert.equal(chat.messages[2].content, '""');
  });
});
