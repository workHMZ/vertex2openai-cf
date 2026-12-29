import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  parseModelName,
  buildGenerationConfig,
  convertMessagesToVertex,
  buildVertexGenerateContentBody,
  buildOpenAICompatibleBody,
} from "../src/converters/request";
import {
  convertResponseFormat,
  signToolCallsForOpenAIEndpoint,
  guessImageMimeType,
} from "../src/converters/request";
import { convertToolsToVertex, convertToolChoiceToVertex } from "../src/converters/tools";
import { SIGNATURE_PLACEHOLDER } from "../src/converters/thought-signature";
import type { OpenAIMessage, OpenAIRequest } from "../src/types";

const req = (over: Partial<OpenAIRequest> = {}): OpenAIRequest => ({
  model: "gemini-3.8-flash",
  messages: [{ role: "user", content: "hi" }],
  ...over,
});

describe("Gemini 4 Helium, Neon, Hydrogen, Carbon and Argon requests", () => {
  test("filters unsupported and ignored parameters on both upstream routes", () => {
    for (const model of [
      "gemini-helium",
      "gemini-helium-cyber-permissive",
      "gemini-4-neon",
      "gemini-4-neon-cyber-permissive",
      "gemini-4-hydrogen",
      "gemini-4-carbon",
      "gemini-4-carbon-cyber-permissive",
      "gemini-4-argon",
      "gemini-4-argon-cyber-permissive",
    ]) {
      const floor = model.startsWith("gemini-helium") ? "MINIMAL" : "LOW";
      const request = req({ model, n: 1, frequency_penalty: 0,
        presence_penalty: 0.5, temperature: 0.2, top_p: 0.9, top_k: 20,
        max_tokens: 8192, reasoning_effort: "none" });
      const original = structuredClone(request);
      const info = parseModelName(request.model);
      const native = buildVertexGenerateContentBody(request, info).generationConfig!;
      for (const field of ["candidateCount", "frequencyPenalty", "presencePenalty", "temperature", "topP", "topK"]) {
        assert.ok(!(field in native), `${model}:${field}`);
      }
      assert.equal(native.maxOutputTokens, 8192);
      assert.deepEqual(native.thinkingConfig, { includeThoughts: true, thinkingLevel: floor });
      const openai = buildOpenAICompatibleBody(request, info);
      for (const field of ["n", "frequency_penalty", "presence_penalty", "temperature", "top_p", "top_k"]) {
        assert.ok(!(field in openai), `${model}:${field}`);
      }
      assert.equal(openai.model, `google/${model}`);
      assert.equal(openai.max_tokens, 8192);
      assert.deepEqual((openai.extra_body as { google: { thinking_config: unknown } }).google.thinking_config,
        { include_thoughts: true, thinking_level: floor.toLowerCase() });
      assert.deepEqual(request, original);
    }
  });

  test("keeps the upstream default and maps both thinking suffixes", () => {
    for (const baseModel of [
      "gemini-helium",
      "gemini-helium-cyber-permissive",
      "gemini-4-neon",
      "gemini-4-neon-cyber-permissive",
      "gemini-4-hydrogen",
      "gemini-4-carbon",
      "gemini-4-carbon-cyber-permissive",
      "gemini-4-argon",
    ]) {
      const floor = baseModel.startsWith("gemini-helium") ? "MINIMAL" : "LOW";
      const top = /^gemini-(helium|4-(neon|hydrogen))/.test(baseModel) ? "XHIGH" : "HIGH";
      for (const [suffix, level] of [["", undefined], ["-nothinking", floor], ["-max", top]] as const) {
        const request = req({ model: `${baseModel}${suffix}` });
        const info = parseModelName(request.model);
        assert.equal(buildGenerationConfig(request, info).thinkingConfig?.thinkingLevel, level, `${baseModel}${suffix}`);
        const google = (buildOpenAICompatibleBody(request, info).extra_body as {
          google: { thinking_config: { thinking_level?: string } };
        }).google;
        assert.equal(google.thinking_config.thinking_level, level?.toLowerCase(), `${baseModel}${suffix}`);
      }
    }
  });

  test("only Helium, Neon and Hydrogen receive XHIGH for xhigh and max effort", () => {
    for (const [model, top] of [
      ["gemini-helium", "XHIGH"],
      ["gemini-helium-cyber-permissive", "XHIGH"],
      ["gemini-4-neon", "XHIGH"],
      ["gemini-4-neon-cyber-permissive", "XHIGH"],
      ["gemini-4-hydrogen", "XHIGH"],
      ["gemini-4-carbon", "HIGH"],
      ["gemini-3.8-flash", "HIGH"],
    ] as const) {
      for (const [effort, level] of [["high", "HIGH"], ["xhigh", top], ["max", top]] as const) {
        const request = req({ model, reasoning_effort: effort });
        const info = parseModelName(request.model);
        assert.equal(buildGenerationConfig(request, info).thinkingConfig?.thinkingLevel, level, `${model}/${effort}`);
        const google = (buildOpenAICompatibleBody(request, info).extra_body as {
          google: { thinking_config: { thinking_level?: string } };
        }).google;
        assert.equal(google.thinking_config.thinking_level, level.toLowerCase(), `${model}/${effort}`);
      }
    }
  });
});

test("developer instructions remain system instructions on both Vertex routes", () => {
  const request = req({ messages: [
    { role: "system", content: "System rules" },
    { role: "developer", content: [{ type: "text", text: "Application rules" }] },
    { role: "user", content: "Hello" },
  ] });
  const info = parseModelName(request.model);
  const native = buildVertexGenerateContentBody(request, info);
  assert.deepEqual(native.systemInstruction, { parts: [{ text: "System rules" }, { text: "Application rules" }] });
  assert.deepEqual(native.contents, [{ role: "user", parts: [{ text: "Hello" }] }]);
  const openai = buildOpenAICompatibleBody(request, info);
  assert.deepEqual((openai.messages as OpenAIMessage[]).map(m => m.role), ["system", "system", "user"]);
  assert.equal(request.messages[1].role, "developer", "conversion must not mutate the input");
});

describe("parseModelName", () => {
  test("strips the [EXPRESS] prefix", () => {
    const m = parseModelName("[EXPRESS] gemini-3.1-pro-preview");
    assert.equal(m.baseModel, "gemini-3.1-pro-preview");
    assert.equal(m.isExpress, true);
    assert.equal(m.isPay, false);
  });

  test("strips the [PAY] prefix with or without a space", () => {
    for (const name of ["[PAY]gemini-3.8-flash", "[PAY] gemini-3.8-flash"]) {
      const m = parseModelName(name);
      assert.equal(m.baseModel, "gemini-3.8-flash", name);
      assert.equal(m.isPay, true, name);
    }
  });

  test("-openaisearch wins over the -openai prefix match", () => {
    const m = parseModelName("gemini-3.1-pro-preview-openaisearch");
    assert.equal(m.baseModel, "gemini-3.1-pro-preview");
    assert.equal(m.isOpenAISearch, true);
    assert.equal(m.isOpenAIDirect, true);
  });

  test("flags image models", () => {
    assert.equal(parseModelName("gemini-3.1-flash-image").isImage, true);
    assert.equal(parseModelName("gemini-3-pro-image-preview-4k").isImage, true);
    assert.equal(parseModelName("gemini-3.8-flash").isImage, false);
  });

  test("normalizes case, Google prefixes, whitespace, and stacked suffixes", () => {
    const stacked = parseModelName("  [pay]  Google/Gemini-4-Neon-Search-Max  ");
    assert.equal(stacked.isPay, true);
    assert.equal(stacked.isSearch, true);
    assert.equal(stacked.isMaxThinking, true);
    assert.equal(stacked.baseModel, "gemini-4-neon");
    assert.equal(
      buildGenerationConfig(req({ frequency_penalty: 0.5 }), stacked).thinkingConfig?.thinkingLevel,
      "XHIGH"
    );
    assert.equal(
      buildGenerationConfig(req({ frequency_penalty: 0.5 }), stacked).frequencyPenalty,
      undefined
    );

    const heliumStacked = parseModelName("  [pay]  Google/Gemini-Helium-Search-NoThinking  ");
    assert.equal(heliumStacked.isPay, true);
    assert.equal(heliumStacked.isSearch, true);
    assert.equal(heliumStacked.isNoThinking, true);
    assert.equal(heliumStacked.baseModel, "gemini-helium");
    assert.equal(
      buildGenerationConfig(req({ frequency_penalty: 0.5 }), heliumStacked).thinkingConfig?.thinkingLevel,
      "MINIMAL"
    );
    assert.equal(
      buildGenerationConfig(req({ frequency_penalty: 0.5 }), heliumStacked).frequencyPenalty,
      undefined
    );

    const publisher = parseModelName("[EXPRESS] publishers/google/models/Gemini-4-Neon-Cyber-Permissive-NoThinking");
    assert.equal(publisher.isExpress, true);
    assert.equal(publisher.isNoThinking, true);
    assert.equal(publisher.baseModel, "gemini-4-neon-cyber-permissive");

    const combo = parseModelName("gemini-4-neon-openai-nothinking");
    assert.equal(combo.isOpenAIDirect, true);
    assert.equal(combo.isNoThinking, true);
    assert.equal(combo.baseModel, "gemini-4-neon");

    const img = parseModelName("publishers/google/models/GEMINI-3.1-FLASH-IMAGE-2K");
    assert.equal(img.isImage, true);
    assert.equal(img.is2kImage, true);
    assert.equal(img.baseModel, "gemini-3.1-flash-image");
  });
});

describe("buildGenerationConfig", () => {
  test("wraps a bare stop string in an array", () => {
    const cfg = buildGenerationConfig(
      req({ stop: "\n\n" }),
      parseModelName("gemini-3.8-flash")
    );
    assert.deepEqual(cfg.stopSequences, ["\n\n"]);
  });

  test("passes a stop array through", () => {
    const cfg = buildGenerationConfig(
      req({ stop: ["a", "b"] }),
      parseModelName("gemini-3.8-flash")
    );
    assert.deepEqual(cfg.stopSequences, ["a", "b"]);
  });

  test("never sends thinkingConfig to an image model", () => {
    for (const model of [
      "gemini-3.1-flash-image",
      "gemini-3-pro-image-preview",
      "gemini-3.1-flash-image-preview-4k",
    ]) {
      const cfg = buildGenerationConfig(req(), parseModelName(model));
      assert.equal(cfg.thinkingConfig, undefined, model);
    }
  });

  test("asks image models for the IMAGE modality even without a size suffix", () => {
    const cfg = buildGenerationConfig(
      req(),
      parseModelName("gemini-3.1-flash-image")
    );
    assert.deepEqual(cfg.responseModalities, ["TEXT", "IMAGE"]);
    assert.equal(cfg.imageConfig, undefined);
  });

  test("maps the size suffixes to imageConfig", () => {
    assert.deepEqual(
      buildGenerationConfig(req(), parseModelName("gemini-3.1-flash-image-2k"))
        .imageConfig,
      { imageSize: "2K" }
    );
    assert.deepEqual(
      buildGenerationConfig(req(), parseModelName("gemini-3.1-flash-image-4k"))
        .imageConfig,
      { imageSize: "4K" }
    );
  });

  test("maps reasoning_effort to a Gemini 3 thinking level", () => {
    const cfg = buildGenerationConfig(
      req({ reasoning_effort: "high" }),
      parseModelName("gemini-3-pro-preview")
    );
    assert.equal(cfg.thinkingConfig?.thinkingLevel, "HIGH");
  });

  test("uses thinkingLevel — never a budget — across the Gemini 3 series", () => {
    for (const model of [
      "gemini-3-flash-preview",
      "gemini-3.1-pro-preview",
      "gemini-3.5-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.6-flash",
      "gemini-3.7-flash",
      "gemini-3.8-flash",
    ]) {
      const cfg = buildGenerationConfig(
        req({ reasoning_effort: "high" }),
        parseModelName(model)
      );
      assert.equal(cfg.thinkingConfig?.thinkingLevel, "HIGH", model);
      assert.equal(cfg.thinkingConfig?.thinkingBudget, undefined, model);
    }
  });

  test("gemini-3.8-flash never receives thinkingLevel MINIMAL", () => {
    for (const effort of ["none", "minimal"]) {
      const cfg = buildGenerationConfig(
        req({ reasoning_effort: effort }),
        parseModelName("gemini-3.8-flash")
      );
      assert.equal(cfg.thinkingConfig?.thinkingLevel, "LOW", effort);
    }
  });

  test("Flash models that support MINIMAL retain it", () => {
    const cfg = buildGenerationConfig(
      req({ reasoning_effort: "none" }),
      parseModelName("gemini-3.5-flash-lite")
    );
    assert.equal(cfg.thinkingConfig?.thinkingLevel, "MINIMAL");
  });

  test("3.1 Pro clamps minimum effort and suffix overrides on both upstream routes", () => {
    const cases: Array<[string, string | undefined, string | undefined]> = [
      ["", "none", "LOW"],
      ["", "minimal", "LOW"],
      ["", "low", "LOW"],
      ["", "medium", "MEDIUM"],
      ["", "high", "HIGH"],
      ["-nothinking", "high", "LOW"],
      ["-max", "none", "HIGH"],
      ["", undefined, undefined],
    ];
    for (const [suffix, effort, expected] of cases) {
      const request = req({ model: `gemini-3.1-pro-preview${suffix}`, reasoning_effort: effort });
      const info = parseModelName(request.model);
      const native = buildVertexGenerateContentBody(request, info);
      assert.equal(native.generationConfig?.thinkingConfig?.thinkingLevel, expected, `${suffix}/${effort}`);
      const google = (buildOpenAICompatibleBody(request, info).extra_body as {
        google: { thinking_config: { thinking_level?: string } };
      }).google;
      assert.equal(google.thinking_config.thinking_level, expected?.toLowerCase(), `${suffix}/${effort}`);
    }
  });

  test("3.x flash-lite keeps thinkingLevel rather than the 2.5 lite behaviour", () => {
    const cfg = buildGenerationConfig(
      req(),
      parseModelName("gemini-3.5-flash-lite")
    );
    assert.equal(cfg.thinkingConfig?.includeThoughts, true);
    assert.equal(cfg.thinkingConfig?.thinkingBudget, undefined);
  });

  test("the -nothinking and -max suffixes set levels, not budgets", () => {
    const low = buildGenerationConfig(req(), parseModelName("gemini-3.5-flash-nothinking"));
    assert.equal(low.thinkingConfig?.thinkingLevel, "MINIMAL");
    assert.equal(low.thinkingConfig?.thinkingBudget, undefined);

    const high = buildGenerationConfig(req(), parseModelName("gemini-3.5-flash-max"));
    assert.equal(high.thinkingConfig?.thinkingLevel, "HIGH");
    assert.equal(high.thinkingConfig?.thinkingBudget, undefined);
  });

  test("-nothinking is clamped on a model that rejects MINIMAL", () => {
    const cfg = buildGenerationConfig(req(), parseModelName("gemini-3.8-flash-nothinking"));
    assert.equal(cfg.thinkingConfig?.thinkingLevel, "LOW");
  });

  test("retired Gemini 2.x gets no thinking config", () => {
    for (const model of ["gemini-2.5-pro", "gemini-2.0-flash-001"]) {
      assert.equal(
        buildGenerationConfig(req(), parseModelName(model)).thinkingConfig,
        undefined,
        model
      );
    }
  });
});

describe("convertMessagesToVertex", () => {
  const toolExchange: OpenAIMessage[] = [
    { role: "user", content: "weather?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: '{"temp":21}' },
  ];

  test("uses role 'user' for function responses (Vertex rejects 'function')", () => {
    const contents = convertMessagesToVertex(toolExchange);
    const roles = contents.map((c) => c.role);
    assert.deepEqual(roles, ["user", "model", "user"]);
    for (const c of contents) {
      assert.ok(c.role === "user" || c.role === "model", `bad role: ${c.role}`);
    }
    assert.equal(
      contents[2].parts[0].functionResponse?.name,
      "get_weather"
    );
  });

  test("restores a thought signature the client echoed back", () => {
    const contents = convertMessagesToVertex([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "f", arguments: "{}" },
            thought_signature: "REAL_SIG",
          },
        ],
      } as OpenAIMessage,
    ]);
    assert.equal(contents[0].parts[0].thoughtSignature, "REAL_SIG");
  });

  test("accepts a signature nested under extra_content", () => {
    const contents = convertMessagesToVertex([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "f", arguments: "{}" },
            extra_content: { google: { thought_signature: "NESTED" } },
          },
        ],
      } as unknown as OpenAIMessage,
    ]);
    assert.equal(contents[0].parts[0].thoughtSignature, "NESTED");
  });

  test("falls back to the skip placeholder on the first call only", () => {
    const contents = convertMessagesToVertex(
      [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "a", type: "function", function: { name: "f", arguments: "{}" } },
            { id: "b", type: "function", function: { name: "g", arguments: "{}" } },
          ],
        } as OpenAIMessage,
      ],
      { signPlaceholder: true }
    );
    assert.equal(contents[0].parts[0].thoughtSignature, SIGNATURE_PLACEHOLDER);
    assert.equal(contents[0].parts[1].thoughtSignature, undefined);
  });

  test("adds no placeholder when not requested", () => {
    const contents = convertMessagesToVertex([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "a", type: "function", function: { name: "f", arguments: "{}" } },
        ],
      } as OpenAIMessage,
    ]);
    assert.equal(contents[0].parts[0].thoughtSignature, undefined);
  });

  test("converts data: image URLs to inlineData, including MIME params and folded base64", () => {
    const contents = convertMessagesToVertex([
      {
        role: "user",
        content: [
          { type: "text", text: "what is this" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAAA" },
          },
          {
            type: "image_url",
            image_url: { url: "data:image/png;charset=utf-8;BASE64,AA\r\nBB\n  CC==" },
          },
        ],
      },
    ]);
    assert.deepEqual(contents[0].parts[1].inlineData, {
      mimeType: "image/png",
      data: "AAAA",
    });
    assert.deepEqual(contents[0].parts[2].inlineData, {
      mimeType: "image/png",
      data: "AABBCC==",
    });

    // OpenAI-compatible route also canonicalises folded data URLs without mutating input.
    const rawMsg: OpenAIMessage = {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/gif;charset=binary;base64,R0lG\r\nODlh" } },
        { type: "image_url", image_url: { url: "https://x.test/pic.gif" } },
      ],
    };
    const snapshot = structuredClone(rawMsg);
    const oaBody = buildOpenAICompatibleBody(req({ messages: [rawMsg] }), parseModelName("[PAY] gemini-3.8-flash"));
    const outParts = (oaBody.messages as OpenAIMessage[])[0].content as Array<{ type: string; image_url?: { url: string } }>;
    assert.equal(outParts[1].image_url?.url, "data:image/gif;base64,R0lGODlh");
    assert.deepEqual(rawMsg, snapshot);
  });

  test("rejects malformed data: image URLs instead of silently dropping them", () => {
    for (const bad of [
      "data:image/png;base64",
      "data:image/png,rawbytes",
      "data:;base64,AAAA",
      "data:notamime;base64,AAAA",
      "data:image/png;base64,   ",
      "data:image/png;base64,not*valid*base64!",
    ]) {
      const messages: OpenAIMessage[] = [
        { role: "user", content: [{ type: "image_url", image_url: { url: bad } }] },
      ];
      assert.throws(() => convertMessagesToVertex(messages), /Invalid data URL/, bad);
      assert.throws(
        () => buildOpenAICompatibleBody(req({ messages }), parseModelName("[PAY] gemini-3.8-flash")),
        /Invalid data URL/,
        bad
      );
    }
  });

  test("gives http image URLs the MIME type Vertex requires", () => {
    // Live Vertex: "empty mimeType parameter in fileData" without one.
    const contents = convertMessagesToVertex([
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "https://x.test/a/cat.PNG?w=1" } },
          { type: "image_url", image_url: { url: "https://x.test/a/anim.gif" } },
          { type: "image_url", image_url: { url: "https://x.test/img/12345" } },
        ],
      },
    ]);
    assert.deepEqual(contents[0].parts[0].fileData, {
      mimeType: "image/png",
      fileUri: "https://x.test/a/cat.PNG?w=1",
    });
    assert.equal(contents[0].parts[1].fileData?.mimeType, "image/gif");
    assert.equal(contents[0].parts[2].fileData?.mimeType, "image/jpeg");
  });

  test("rejects empty message lists rather than fabricating a 'Hello' prompt", () => {
    for (const empty of [
      [],
      [{ role: "user", content: "" }],
      [{ role: "user", content: [{ type: "text", text: "" }] }],
    ] as OpenAIMessage[][]) {
      assert.throws(() => convertMessagesToVertex(empty), /at least one non-empty message/);
      assert.throws(
        () => buildOpenAICompatibleBody(req({ messages: empty }), parseModelName("[PAY] gemini-3.8-flash")),
        /at least one non-empty message/
      );
    }
    assert.throws(
      () =>
        buildOpenAICompatibleBody(
          req({ messages: [{ role: "system", content: "only system" }] }),
          parseModelName("[PAY] gemini-3.8-flash")
        ),
      /at least one non-empty message/
    );
  });
});

describe("convertToolsToVertex", () => {
  test("sends the client's JSON Schema unchanged as parametersJsonSchema", () => {
    // Both of these 400 in the OpenAPI-subset `parameters` field.
    const parameters = {
      type: "object",
      properties: {
        party: { $ref: "#/$defs/Party" },
        note: { type: ["string", "null"] },
      },
      $defs: { Party: { type: "object", properties: { size: { type: "integer" } } } },
    };
    const [decl] = convertToolsToVertex([
      { type: "function", function: { name: "book", description: "d", parameters } },
    ]);
    assert.deepEqual(decl, { name: "book", description: "d", parametersJsonSchema: parameters });
  });

  test("omits the schema for a tool without parameters", () => {
    const [decl] = convertToolsToVertex([{ type: "function", function: { name: "ping" } }]);
    assert.deepEqual(decl, { name: "ping" });
  });
});

describe("tool results on the native path", () => {
  const withToolResult = (content: OpenAIMessage["content"]) =>
    convertMessagesToVertex([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "f", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content },
    ])[2].parts[0].functionResponse?.response;

  test("passes a JSON object through as the response", () => {
    assert.deepEqual(withToolResult('{"temp":21}'), { temp: 21 });
  });

  test("wraps a JSON array, which Vertex rejects as a Struct", () => {
    // Live Vertex: "Proto field is not repeating, cannot start list".
    assert.deepEqual(withToolResult('["Tokyo","Osaka"]'), {
      result: ["Tokyo", "Osaka"],
    });
  });

  test("reads text out of a content-part array", () => {
    assert.deepEqual(
      withToolResult([
        { type: "text", text: "sunny, " },
        { type: "text", text: "21C" },
      ]),
      { result: "sunny, 21C" }
    );
  });

  test("keeps plain text and malformed JSON as text", () => {
    assert.deepEqual(withToolResult("sunny"), { result: "sunny" });
    assert.deepEqual(withToolResult("{oops"), { result: "{oops" });
  });
});

describe("buildVertexGenerateContentBody", () => {
  test("lifts system messages into systemInstruction", () => {
    const body = buildVertexGenerateContentBody(
      req({
        messages: [
          { role: "system", content: "be terse" },
          { role: "user", content: "hi" },
        ],
      }),
      parseModelName("gemini-3.8-flash")
    );
    assert.deepEqual(body.systemInstruction, { parts: [{ text: "be terse" }] });
    assert.equal(body.contents.length, 1);
    assert.equal(body.contents[0].role, "user");
  });

  test("signs tool history for every supported Gemini 3 and 4 model", () => {
    const messages: OpenAIMessage[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "a", type: "function", function: { name: "f", arguments: "{}" } },
        ],
      },
    ];
    for (const model of ["gemini-3-flash-preview", "gemini-3.8-flash", "gemini-helium"]) {
      const body = buildVertexGenerateContentBody(
        req({ messages }),
        parseModelName(model)
      );
      assert.equal(
        body.contents[0].parts[0].thoughtSignature,
        SIGNATURE_PLACEHOLDER,
        model
      );
    }
  });

  test("adds the googleSearch tool for -search models", () => {
    const body = buildVertexGenerateContentBody(
      req(),
      parseModelName("gemini-3.5-flash-search")
    );
    assert.ok(body.tools?.some((t) => "googleSearch" in t));
  });
});

describe("buildOpenAICompatibleBody", () => {
  test("prefixes the model with google/", () => {
    const body = buildOpenAICompatibleBody(
      req(),
      parseModelName("[PAY] gemini-3.1-pro-preview")
    );
    assert.equal(body.model, "google/gemini-3.1-pro-preview");
  });

  test("forwards stream_options so usage is reported", () => {
    const body = buildOpenAICompatibleBody(
      req({ stream: true, stream_options: { include_usage: true } }),
      parseModelName("gemini-3.8-flash")
    );
    assert.deepEqual(body.stream_options, { include_usage: true });
  });

  test("expresses reasoning_effort as thinking_level on Gemini 3", () => {
    const body = buildOpenAICompatibleBody(
      req({ reasoning_effort: "minimal" }),
      parseModelName("gemini-3.5-flash-lite")
    );
    const google = (body.extra_body as { google: Record<string, unknown> }).google;
    assert.deepEqual(google.thinking_config, {
      include_thoughts: true,
      thinking_level: "minimal",
    });
    // thinking_level is authoritative; a stale reasoning_effort would fight it.
    assert.equal(body.reasoning_effort, undefined);
  });

  test("downgrades minimal to low on gemini-3.8-flash", () => {
    const body = buildOpenAICompatibleBody(
      req({ reasoning_effort: "minimal" }),
      parseModelName("gemini-3.8-flash")
    );
    const google = (body.extra_body as { google: Record<string, unknown> }).google;
    assert.deepEqual(google.thinking_config, {
      include_thoughts: true,
      thinking_level: "low",
    });
  });

  test("drops an unknown reasoning_effort", () => {
    const body = buildOpenAICompatibleBody(
      req({ reasoning_effort: "extreme" }),
      parseModelName("gemini-3-pro-preview")
    );
    assert.equal(body.reasoning_effort, undefined);
  });

  test("sends no thinking config for image models", () => {
    const body = buildOpenAICompatibleBody(
      req(),
      parseModelName("gemini-3-pro-image-preview")
    );
    const google = (body.extra_body as { google: Record<string, unknown> }).google;
    assert.equal(google.thinking_config, undefined);
    // The endpoint rejects it; image models are routed natively instead.
    assert.equal(google.response_modalities, undefined);
  });

  test("never forwards reasoning_effort, only thinking_level", () => {
    const body = buildOpenAICompatibleBody(
      req({ reasoning_effort: "high" }),
      parseModelName("gemini-3.8-flash")
    );
    assert.equal(body.reasoning_effort, undefined);
    const google = (body.extra_body as { google: Record<string, unknown> }).google;
    assert.deepEqual(google.thinking_config, { include_thoughts: true, thinking_level: "high" });
  });
});

describe("convertResponseFormat", () => {
  test("maps json_object to a JSON mime type", () => {
    assert.deepEqual(convertResponseFormat({ type: "json_object" }), {
      responseMimeType: "application/json",
    });
  });

  // Pydantic-style: $defs/$ref, additionalProperties, $schema. The old
  // responseSchema field 400s on "$ref"; responseFormat takes it as-is.
  const pydanticSchema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: { city: { type: "string" }, party: { $ref: "#/$defs/Party" } },
    required: ["city", "party"],
    additionalProperties: false,
    $defs: {
      Party: {
        type: "object",
        properties: { size: { type: "integer" } },
        additionalProperties: false,
      },
    },
  };

  test("passes a json_schema through responseFormat untouched", () => {
    assert.deepEqual(
      convertResponseFormat({
        type: "json_schema",
        json_schema: { name: "Booking", schema: pydanticSchema },
      }),
      {
        responseFormat: {
          text: { mimeType: "APPLICATION_JSON", schema: pydanticSchema },
        },
      }
    );
  });

  test("falls back to a JSON mime type for json_schema without a schema", () => {
    assert.deepEqual(
      convertResponseFormat({ type: "json_schema", json_schema: { name: "x" } }),
      { responseMimeType: "application/json" }
    );
  });

  test("ignores plain text", () => {
    assert.equal(convertResponseFormat({ type: "text" }), undefined);
    assert.equal(convertResponseFormat(undefined), undefined);
  });
});

describe("penalties and structured output on the native path", () => {
  test("forwards penalties to models that accept them", () => {
    const cfg = buildGenerationConfig(
      req({ frequency_penalty: 0.5, presence_penalty: -0.2 }),
      parseModelName("gemini-3.1-pro-preview")
    );
    assert.equal(cfg.frequencyPenalty, 0.5);
    assert.equal(cfg.presencePenalty, -0.2);
  });

  test("drops penalties on gemini-3.8-flash, which rejects them", () => {
    // Live API: 400 "Penalty is not enabled for this model".
    const cfg = buildGenerationConfig(
      req({ frequency_penalty: 0.5, presence_penalty: -0.2 }),
      parseModelName("gemini-3.8-flash")
    );
    assert.equal(cfg.frequencyPenalty, undefined);
    assert.equal(cfg.presencePenalty, undefined);
  });

  test("applies response_format to generationConfig", () => {
    const cfg = buildGenerationConfig(
      req({ response_format: { type: "json_object" } }),
      parseModelName("gemini-3.8-flash")
    );
    assert.equal(cfg.responseMimeType, "application/json");
  });
});

describe("signToolCallsForOpenAIEndpoint", () => {
  const assistant = (toolCalls: unknown[]): OpenAIMessage =>
    ({ role: "assistant", content: null, tool_calls: toolCalls } as OpenAIMessage);
  const sigOf = (msg: OpenAIMessage, i = 0) =>
    (msg.tool_calls![i] as unknown as {
      extra_content?: { google?: { thought_signature?: string } };
    }).extra_content?.google?.thought_signature;

  test("adds the placeholder when the client stripped the signature", () => {
    const out = signToolCallsForOpenAIEndpoint([
      assistant([{ id: "a", type: "function", function: { name: "f", arguments: "{}" } }]),
    ]);
    assert.equal(sigOf(out[0]), SIGNATURE_PLACEHOLDER);
  });

  test("keeps a real signature the client echoed back bare", () => {
    const out = signToolCallsForOpenAIEndpoint([
      assistant([
        {
          id: "a",
          type: "function",
          function: { name: "f", arguments: "{}" },
          thought_signature: "REAL",
        },
      ]),
    ]);
    assert.equal(sigOf(out[0]), "REAL");
  });

  test("keeps a signature already nested under extra_content", () => {
    const out = signToolCallsForOpenAIEndpoint([
      assistant([
        {
          id: "a",
          type: "function",
          function: { name: "f", arguments: "{}" },
          extra_content: { google: { thought_signature: "NESTED" } },
        },
      ]),
    ]);
    assert.equal(sigOf(out[0]), "NESTED");
  });

  test("signs only the first call of a step", () => {
    const out = signToolCallsForOpenAIEndpoint([
      assistant([
        { id: "a", type: "function", function: { name: "f", arguments: "{}" } },
        { id: "b", type: "function", function: { name: "g", arguments: "{}" } },
      ]),
    ]);
    assert.equal(sigOf(out[0], 0), SIGNATURE_PLACEHOLDER);
    assert.equal(sigOf(out[0], 1), undefined);
  });

  test("leaves messages without tool calls untouched", () => {
    const messages: OpenAIMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ];
    assert.deepEqual(signToolCallsForOpenAIEndpoint(messages), messages);
  });

  test("strips camelCase and function-nested signature fields before forwarding", () => {
    const out = signToolCallsForOpenAIEndpoint([
      assistant([
        {
          id: "a",
          type: "function",
          thoughtSignature: "CAMEL_SIG",
          function: {
            name: "f",
            arguments: "{}",
            thought_signature: "FN_SNAKE",
            thoughtSignature: "FN_CAMEL",
          },
        },
        {
          id: "b",
          type: "function",
          thoughtSignature: "",
          function: {
            name: "g",
            arguments: "{}",
            thoughtSignature: "",
          },
        },
      ]),
    ]);
    const first = out[0].tool_calls![0] as unknown as Record<string, unknown>;
    const second = out[0].tool_calls![1] as unknown as Record<string, unknown>;
    assert.equal(sigOf(out[0], 0), "CAMEL_SIG");
    assert.ok(!("thought_signature" in first));
    assert.ok(!("thoughtSignature" in first));
    assert.ok(!("thought_signature" in (first.function as Record<string, unknown>)));
    assert.ok(!("thoughtSignature" in (first.function as Record<string, unknown>)));
    assert.ok(!("thoughtSignature" in second));
    assert.ok(!("thoughtSignature" in (second.function as Record<string, unknown>)));
  });

  test("the OpenAI-compatible body carries the signature through", () => {
    const body = buildOpenAICompatibleBody(
      req({
        messages: [
          { role: "user", content: "weather?" },
          assistant([
            { id: "a", type: "function", function: { name: "f", arguments: "{}" } },
          ]),
          { role: "tool", tool_call_id: "a", content: "{}" },
        ],
      }),
      parseModelName("[PAY] gemini-3.8-flash")
    );
    const messages = body.messages as OpenAIMessage[];
    assert.equal(sigOf(messages[1]), SIGNATURE_PLACEHOLDER);
  });
});

describe("multi-turn conversations on the native path", () => {
  test("maps a plain chat history onto alternating user/model turns", () => {
    const body = buildVertexGenerateContentBody(
      req({
        messages: [
          { role: "system", content: [{ type: "text", text: "be brief" }] },
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello!" },
          { role: "user", content: "and again" },
        ],
      }),
      parseModelName("gemini-3.8-flash")
    );
    assert.deepEqual(body.systemInstruction, { parts: [{ text: "be brief" }] });
    assert.deepEqual(
      body.contents.map((c) => [c.role, c.parts[0].text]),
      [["user", "hi"], ["model", "hello!"], ["user", "and again"]]
    );
  });

  test("skips messages with no content at all", () => {
    const contents = convertMessagesToVertex([
      { role: "user", content: null },
      { role: "user", content: "real" },
    ]);
    assert.deepEqual(contents, [{ role: "user", parts: [{ text: "real" }] }]);
  });

  test("keeps the text an assistant sent alongside its tool calls ahead of functionCall", () => {
    const contents = convertMessagesToVertex(
      [
        {
          role: "assistant",
          content: [{ type: "text", text: "Let me check." }],
          tool_calls: [
            { id: "a", type: "function", function: { name: "f", arguments: "not json" } },
          ],
        },
      ],
      { signPlaceholder: true }
    );
    assert.deepEqual(contents[0].parts[0], { text: "Let me check." });
    assert.deepEqual(contents[0].parts[1].functionCall?.args, {});
    assert.equal(contents[0].parts[1].thoughtSignature, SIGNATURE_PLACEHOLDER);
  });

  test("wraps non-object JSON tool call arguments into Struct-valid objects", () => {
    const contents = convertMessagesToVertex([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "f", arguments: "null" } },
          { id: "c2", type: "function", function: { name: "g", arguments: "[1,2]" } },
          { id: "c3", type: "function", function: { name: "h", arguments: "42" } },
        ],
      },
    ]);
    assert.deepEqual(contents[0].parts[0].functionCall?.args, {});
    assert.deepEqual(contents[0].parts[1].functionCall?.args, { value: [1, 2] });
    assert.deepEqual(contents[0].parts[2].functionCall?.args, { value: 42 });
  });

  test("reorders parallel tool responses to match assistant tool_calls and merges adjacent same-role turns", () => {
    const contents = convertMessagesToVertex([
      { role: "user", content: "first" },
      { role: "user", content: "second" },
      { role: "assistant", content: "preamble " },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_a", type: "function", function: { name: "fa", arguments: "{}" } },
          { id: "call_b", type: "function", function: { name: "fb", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_b", content: '{"b":2}' },
      { role: "tool", tool_call_id: "extra_1", name: "fx", content: '{"x":9}' },
      { role: "tool", tool_call_id: "call_a", content: '{"a":1}' },
      { role: "user", content: "follow-up" },
    ]);
    assert.deepEqual(contents.map((c) => c.role), ["user", "model", "user"]);
    assert.deepEqual(contents[0].parts, [{ text: "first" }, { text: "second" }]);
    assert.equal(contents[1].parts[0].text, "preamble ");
    assert.equal(contents[1].parts[1].functionCall?.name, "fa");
    assert.deepEqual(
      contents[2].parts.map((p) => p.functionResponse?.id ?? p.text),
      ["call_a", "call_b", "extra_1", "follow-up"]
    );
  });
});

describe("guessImageMimeType", () => {
  test("reads the extension, ignoring query strings and case", () => {
    assert.equal(guessImageMimeType("https://x.test/a.WEBP?v=2"), "image/webp");
    assert.equal(guessImageMimeType("gs://bucket/scan.pdf"), "application/pdf");
    assert.equal(guessImageMimeType("gs://bucket/notes.TXT#top"), "text/plain");
    assert.equal(
      guessImageMimeType("gs://bucket/report.docx?alt=media"),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    assert.equal(
      guessImageMimeType("gs://bucket/slides.pptx"),
      "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    );
    assert.equal(
      guessImageMimeType("gs://bucket/sheet.xlsx"),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    assert.equal(
      guessImageMimeType("gs://bucket/memo.odt"),
      "application/vnd.oasis.opendocument.text"
    );
  });

  test("falls back to JPEG for anything it cannot place", () => {
    assert.equal(guessImageMimeType("https://x.test/photo"), "image/jpeg");
    assert.equal(guessImageMimeType("not a url.heic"), "image/heic");
  });
});

describe("convertToolChoiceToVertex", () => {
  const mode = (c: Parameters<typeof convertToolChoiceToVertex>[0]) =>
    convertToolChoiceToVertex(c)?.functionCallingConfig;

  test("maps every OpenAI string choice", () => {
    assert.deepEqual(mode("none"), { mode: "NONE" });
    assert.deepEqual(mode("auto"), { mode: "AUTO" });
    assert.deepEqual(mode("required"), { mode: "ANY" });
    assert.deepEqual(mode("validated"), { mode: "VALIDATED" });
    assert.equal(mode("bogus"), undefined);
    assert.equal(mode(undefined), undefined);
  });

  test("pins a named function with ANY + allowedFunctionNames", () => {
    assert.deepEqual(mode({ type: "function", function: { name: "get_weather" } }), {
      mode: "ANY",
      allowedFunctionNames: ["get_weather"],
    });
    assert.equal(mode({ type: "allowed_tools" }), undefined);
  });

  test("reaches the native request body", () => {
    const body = buildVertexGenerateContentBody(
      req({ tool_choice: "required", tools: [{ type: "function", function: { name: "f" } }] }),
      parseModelName("gemini-3.8-flash")
    );
    assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: "ANY" } });
  });
});

describe("buildOpenAICompatibleBody passthrough", () => {
  test("forwards the OpenAI parameters the endpoint understands", () => {
    const body = buildOpenAICompatibleBody(
      req({
        max_completion_tokens: 50,
        parallel_tool_calls: false,
        stop: ["END"],
        seed: 7,
        n: 1,
        top_p: 0.5,
        temperature: 0.2,
        response_format: { type: "json_object" },
        tool_choice: "none",
      }),
      parseModelName("gemini-3.1-pro-preview")
    );
    assert.equal(body.max_completion_tokens, 50);
    assert.equal(body.parallel_tool_calls, false);
    assert.deepEqual(body.stop, ["END"]);
    assert.equal(body.seed, 7);
    assert.equal(body.top_p, 0.5);
    assert.equal(body.temperature, 0.2);
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.equal(body.tool_choice, "none");
  });

  test("-openaisearch turns on web search", () => {
    const body = buildOpenAICompatibleBody(req(), parseModelName("gemini-3.8-flash-openaisearch"));
    assert.deepEqual(body.web_search_options, {});
    assert.equal(body.model, "google/gemini-3.8-flash");
  });
});

test("convertMessagesToVertex maps a stray system message to user", () => {
  // buildVertexGenerateContentBody lifts system messages out first; called
  // directly, the converter must still only emit roles Vertex accepts.
  const contents = convertMessagesToVertex([{ role: "system", content: "rules" }]);
  assert.equal(contents[0].role, "user");
});
