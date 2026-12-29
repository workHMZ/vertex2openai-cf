import { test, describe, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";

// workerd exposes a non-standard crypto.subtle.timingSafeEqual; Node does not.
if (!(crypto.subtle as { timingSafeEqual?: unknown }).timingSafeEqual) {
  (crypto.subtle as unknown as Record<string, unknown>).timingSafeEqual = (
    a: ArrayBuffer,
    b: ArrayBuffer
  ) => nodeTimingSafeEqual(Buffer.from(a), Buffer.from(b));
}

const worker = (await import("../src/index")).default;
import { loadModelsConfig } from "../src/handlers/models";
import { MAX_REQUEST_BODY_BYTES } from "../src/validation";
import { STREAM_START_TIMEOUT_MS } from "../src/vertex/dispatch";
import type { Env } from "../src/types";

/**
 * A throwaway service account whose key is generated at test time, so the
 * Service Account path exercises real JWT signing without committing any key.
 */
async function makeServiceAccountJson(): Promise<string> {
  const { privateKey } = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const der = await crypto.subtle.exportKey("pkcs8", privateKey);
  const b64 = Buffer.from(der).toString("base64").replace(/(.{64})/g, "$1\n");
  return JSON.stringify({
    type: "service_account",
    project_id: "my-project",
    private_key: `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`,
    client_email: "sa@my-project.iam.gserviceaccount.com",
  });
}

const SA_JSON = await makeServiceAccountJson();

const ENV: Env = {
  API_KEY: "secret-key",
  VERTEX_EXPRESS_API_KEY: "express-1",
};

const call = (path: string, init: RequestInit = {}, env: Env = ENV) =>
  worker.fetch(new Request(`https://adapter.example${path}`, init), env);

const authed = (extra: HeadersInit = {}) => ({
  Authorization: "Bearer secret-key",
  "Content-Type": "application/json",
  ...(extra as Record<string, string>),
});

// ----- fetch stubbing -----

interface Upstream {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

let calls: Upstream[] = [];
let realFetch: typeof globalThis.fetch;

/** Replace global fetch with a queue of canned upstream responses. */
function stubFetch(responses: Array<() => Response>) {
  let i = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);

    // The Service Account path exchanges a JWT for a token first; that is not
    // one of the canned Vertex responses and must not consume one.
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return new Response(
        JSON.stringify({ access_token: "stub-token", expires_in: 3600 }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    calls.push({
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    return next();
  }) as typeof globalThis.fetch;
}

const jsonResponse = (body: unknown, status = 200) => () =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const OK_VERTEX = jsonResponse({
  candidates: [
    { content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP" },
  ],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 },
});

beforeEach(() => {
  calls = [];
  realFetch = globalThis.fetch;
});

describe("Gemini 4 Helium, Neon, Hydrogen, Carbon and Argon compatibility", () => {
  test("rejects unsupported candidate counts before contacting Vertex", async () => {
    stubFetch([OK_VERTEX]);
    for (const model of ["gemini-helium", "gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-argon"]) {
      for (const n of [0, 2, -1, 1.5, "1"]) {
        const res = await call("/v1/chat/completions", {
          method: "POST", headers: authed(),
          body: JSON.stringify({ model, n, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(res.status, 400);
        const body = await res.json() as { error: { param: string; message: string } };
        assert.equal(body.error.param, "n");
        assert.match(body.error.message, /only supports n=1/);
      }
    }
    assert.equal(calls.length, 0);
  });

  test("accepts n=1 and omitted n on both credential routes", async () => {
    for (const model of ["gemini-helium-nothinking", "gemini-4-neon-nothinking", "gemini-4-hydrogen-nothinking", "gemini-4-carbon-nothinking", "gemini-4-argon-nothinking"]) {
      for (const native of [true, false]) {
        for (const n of [1, undefined]) {
          stubFetch([native ? OK_VERTEX : jsonResponse({ choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] })]);
          const res = await call("/v1/chat/completions", {
            method: "POST", headers: authed(),
            body: JSON.stringify({ model, n, frequency_penalty: 0, presence_penalty: 0,
              messages: [{ role: "user", content: "hi" }] }),
          }, native ? ENV : { API_KEY: ENV.API_KEY, GOOGLE_CREDENTIALS_JSON: SA_JSON });
          assert.equal(res.status, 200);
          const payload = calls.at(-1)!.body;
          assert.equal(payload.n, undefined);
          const config = native ? payload.generationConfig as Record<string, unknown> : payload;
          assert.equal(config.candidateCount, undefined);
          assert.equal(config.frequencyPenalty, undefined);
          assert.equal(config.frequency_penalty, undefined);
        }
      }
    }
  });

  test("Responses marks native continuation incomplete, streamed or not", async () => {
    const partial = { candidates: [{ content: { role: "model", parts: [{ text: "partial" }] }, finishReason: "CONTINUATION", continuationToken: "opaque" }] };
    for (const model of ["gemini-helium", "gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-argon"]) {
      const expectedLevel = model === "gemini-helium" ? "MINIMAL" : "LOW";
      for (const stream of [false, true]) {
        stubFetch([() => new Response(stream ? `data: ${JSON.stringify(partial)}\n\n` : JSON.stringify(partial))]);
        const res = await call("/v1/responses", {
          method: "POST", headers: authed(),
          body: JSON.stringify({ model, input: "hi", reasoning: { effort: "minimal" }, stream }),
        });
        assert.equal(res.status, 200);
        assert.equal((calls.at(-1)!.body.generationConfig as { thinkingConfig: { thinkingLevel: string } }).thinkingConfig.thinkingLevel, expectedLevel, model);
        if (stream) {
          const text = await res.text();
          assert.match(text, /event: response.incomplete/);
          assert.ok(!text.includes("event: response.completed"));
          assert.match(text, /max_output_tokens/);
        } else {
          const body = await res.json() as { status: string; incomplete_details: { reason: string } };
          assert.equal(body.status, "incomplete");
          assert.equal(body.incomplete_details.reason, "max_output_tokens");
        }
      }
    }
  });
});

describe("request shape validation", () => {
  test("invalid JSON shapes return 400 before calling Vertex or OAuth", async () => {
    let oauthCalls = 0;
    const sa = JSON.parse(SA_JSON);
    sa.client_email = "unreached-validation@my-project.iam.gserviceaccount.com";
    const saEnv: Env = { API_KEY: ENV.API_KEY, GOOGLE_CREDENTIALS_JSON: JSON.stringify(sa) };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).startsWith("https://oauth2.googleapis.com/token")) oauthCalls++;
      return OK_VERTEX();
    }) as typeof globalThis.fetch;

    for (const path of ["/v1/chat/completions", "/v1/responses"]) {
      const responses = path.endsWith("responses");
      const field = responses ? "input" : "messages";
      const valid = { model: "[PAY] gemini-3.8-flash", [field]: [{ role: "user", content: "hi" }] };
      const bodies = [null, [], 1, "hello", { ...valid, stream: "false" },
        { ...valid, [field]: {} }, { ...valid, [field]: [null] },
        { ...valid, [field]: [{ role: "invalid", content: "hi" }] },
        { ...valid, [field]: [{ role: ["user"], content: "hi" }] },
        ...[1, [null], [{ type: "text", text: 1 }], [{ type: "image_url", image_url: null }], [{ type: "audio" }]].map(content => ({ ...valid, [field]: [{ role: "user", content }] })),
        { ...valid, tools: {} }, { ...valid, tools: [null] },
        ...(responses ? [
          { ...valid, instructions: [] },
          { ...valid, reasoning: "high" },
          { ...valid, reasoning: { effort: 123 } },
          { ...valid, text: "plain" },
          { ...valid, text: { format: "json_object" } },
          { ...valid, tools: [{ type: "function" }] },
          { ...valid, tools: [{ type: "function", name: "   " }] },
          { ...valid, input: [{ type: "function_call", name: "f", arguments: "{}" }] },
          { ...valid, input: [{ type: "function_call", call_id: "c1", arguments: {} }] },
          { ...valid, input: [{ type: "function_call", call_id: "c1", name: "", arguments: "{}" }] },
          { ...valid, input: [{ type: "function_call_output", output: "ok" }] },
          { ...valid, input: [{ type: "function_call_output", call_id: "  ", output: "ok" }] },
          { ...valid, input: [{ role: "assistant", content: [{ type: "refusal", refusal: 1 }] }] },
        ] : [
          { ...valid, reasoning_effort: 123 },
          { ...valid, response_format: "json_object" },
          { ...valid, stream_options: "include" },
          { ...valid, stream_options: { include_usage: "yes" } },
          { ...valid, tools: [{ type: "function" }] },
          { ...valid, tools: [{ type: "function", function: { name: "" } }] },
          { ...valid, messages: [{ role: "assistant", content: null, tool_calls: {} }] },
          { ...valid, messages: [{ role: "assistant", content: null, tool_calls: [null] }] },
          { ...valid, messages: [{ role: "assistant", content: null, tool_calls: [{ function: { name: "f", arguments: {} } }] }] },
          { ...valid, messages: [{ role: "assistant", content: null, tool_calls: [{ function: { name: "  ", arguments: "{}" } }] }] },
        ]),
      ];
      for (const body of bodies) {
        const res = await call(path, { method: "POST", headers: authed(), body: JSON.stringify(body) }, saEnv);
        assert.equal(res.status, 400, `${path}: ${JSON.stringify(body)}`);
        assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
        assert.equal((await res.json() as { error: { type: string } }).error.type, "invalid_request_error");
      }
    }
    assert.equal(oauthCalls, 0);
    assert.equal(calls.length, 0);
  });

  test("valid optional fields and null sentinels pass validation", async () => {
    stubFetch([OK_VERTEX]);
    const chatRes = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: null,
        response_format: { type: "json_object" },
        stream_options: { include_usage: true },
        tools: [{ type: "function", function: { name: "fn" } }],
      }),
    });
    assert.equal(chatRes.status, 200);

    stubFetch([OK_VERTEX]);
    const respRes = await call("/v1/responses", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        input: "hi",
        reasoning: null,
        text: { format: null },
        tools: [{ type: "web_search_preview" }],
      }),
    });
    assert.equal(respRes.status, 200);
  });

  test("valid Responses history accepts text, image, reasoning, refusal and tool items", async () => {
    stubFetch([OK_VERTEX]);
    const res = await call("/v1/responses", { method: "POST", headers: authed(), body: JSON.stringify({
      model: "gemini-3.8-flash", stream: false,
      input: [
        { type: "reasoning", id: "rs1" },
        { role: "developer", content: "rules" },
        { role: "user", content: [{ type: "input_text", text: "hi" }, { type: "input_image", image_url: "https://example.com/a.png" }] },
        { role: "assistant", content: [{ type: "refusal", refusal: "No" }] },
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "ok" },
        { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/b.png" } }] },
      ],
    }) });
    assert.equal(res.status, 200);
    assert.deepEqual(calls[0].body.systemInstruction, { parts: [{ text: "rules" }] });
  });
});

describe("Responses upstream failures", () => {
  for (const native of [true, false]) {
    test(`preserves upstream errors through the ${native ? "native" : "OpenAI"} pipeline`, async () => {
      const partial = native ? { candidates: [{ content: { parts: [{ text: "partial" }] } }] } : { choices: [{ index: 0, delta: { content: "partial" } }] };
      stubFetch([() => new Response([partial, { error: { code: 503, message: "Upstream unavailable" } }].map(data => `data: ${JSON.stringify(data)}\n\n`).join(""))]);
      const res = await call("/v1/responses", {
        method: "POST", headers: authed(), body: JSON.stringify({ model: "gemini-3.8-flash", input: "hi", stream: true }),
      }, native ? ENV : { API_KEY: ENV.API_KEY, GOOGLE_CREDENTIALS_JSON: SA_JSON });
      const raw = await res.text();
      const events = raw.split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6)));
      assert.equal(events.at(-1).type, "response.failed");
      assert.equal(events.at(-1).response.error.message, "Upstream unavailable");
      assert.equal(events.at(-1).response.output_text, "partial");
      assert.equal(events.at(-1).response.output[0].status, "incomplete");
      assert.ok(!raw.includes("response.completed"));
    });
  }
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("routing", () => {
  test("health check needs no auth", async () => {
    const res = await call("/");
    assert.equal(res.status, 200);
    assert.equal((await res.json() as { status: string }).status, "ok");
  });

  test("health check rejects POST", async () => {
    assert.equal((await call("/", { method: "POST" })).status, 405);
  });

  test("preflight is answered without auth", async () => {
    const res = await call("/v1/chat/completions", { method: "OPTIONS" });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  });

  test("preflight allows the headers the OpenAI SDK sends from a browser", async () => {
    const requested = "authorization,content-type,x-stainless-os,x-stainless-retry-count";
    const res = await call("/v1/chat/completions", {
      method: "OPTIONS",
      headers: { "Access-Control-Request-Headers": requested },
    });
    assert.equal(res.headers.get("Access-Control-Allow-Headers"), requested);
    assert.equal(res.headers.get("Vary"), "Access-Control-Request-Headers");
  });

  test("a trailing slash still routes", async () => {
    const res = await call("/v1/models/", { headers: authed() });
    assert.equal(res.status, 200);
  });

  test("unknown endpoints 404 with CORS", async () => {
    const res = await call("/v1/embeddings", { headers: authed() });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  });

  test("wrong method on a known route is 405", async () => {
    const res = await call("/v1/models", { method: "POST", headers: authed() });
    assert.equal(res.status, 405);
  });
});

describe("authentication", () => {
  test("rejects a missing header", async () => {
    assert.equal((await call("/v1/models")).status, 401);
  });

  test("rejects a non-Bearer or blank-Bearer header", async () => {
    for (const Authorization of ["secret-key", "Bearer   ", "Basic abc"]) {
      const res = await call("/v1/models", { headers: { Authorization } });
      assert.equal(res.status, 401, Authorization);
    }
  });

  test("rejects a wrong key", async () => {
    const res = await call("/v1/models", { headers: { Authorization: "Bearer nope" } });
    assert.equal(res.status, 401);
  });

  test("fails closed with 500 when API_KEY is unset or whitespace-only", async () => {
    for (const API_KEY of ["", "   \t\n  "]) {
      const res = await call(
        "/v1/models",
        { headers: { Authorization: "Bearer anything" } },
        { ...ENV, API_KEY } as Env
      );
      assert.equal(res.status, 500);
      assert.equal((await res.json() as { error: { type: string } }).error.type, "server_error");
    }
  });

  test("accepts case-insensitive Bearer schemes and trims configured API_KEY", async () => {
    for (const Authorization of ["Bearer secret-key", "bearer secret-key", "  BEARER   secret-key  "]) {
      const res = await call(
        "/v1/models",
        { headers: { Authorization } },
        { ...ENV, API_KEY: "  secret-key\n" }
      );
      assert.equal(res.status, 200, Authorization);
    }
  });
});

describe("GET /v1/models", () => {
  test("lists Gemini 4 Helium, Neon, Hydrogen, Carbon and Argon variants for both credential types", async () => {
    const res = await call("/v1/models", { headers: authed() }, { ...ENV, GOOGLE_CREDENTIALS_JSON: SA_JSON });
    const ids = (await res.json() as { data: { id: string }[] }).data.map(m => m.id);
    for (const baseModel of ["gemini-helium", "gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-argon"]) {
      for (const prefix of ["[EXPRESS] ", "[PAY] "]) {
        for (const suffix of ["", "-nothinking", "-max", "-search"]) {
          assert.ok(ids.includes(`${prefix}${baseModel}${suffix}`));
        }
      }
      assert.ok(ids.includes(`[PAY] ${baseModel}-openai`));
      assert.ok(ids.includes(`[PAY] ${baseModel}-openaisearch`));
    }
    assert.ok(!ids.some(id => id.includes("cyber-permissive")));
  });
  test("lists Express models when only an Express key is set", async () => {
    const res = await call("/v1/models", { headers: authed() });
    const ids = (await res.json() as { data: { id: string }[] }).data.map((m) => m.id);
    assert.ok(ids.includes("[EXPRESS] gemini-3.8-flash"));
    assert.ok(!ids.some((id) => id.startsWith("[PAY]")));
  });

  test("every id round-trips back to a usable model name", async () => {
    const { parseModelName } = await import("../src/converters/request");
    const res = await call("/v1/models", { headers: authed() });
    for (const { id } of (await res.json() as { data: { id: string }[] }).data) {
      const parsed = parseModelName(id);
      assert.ok(parsed.baseModel.length > 0, id);
      assert.ok(!parsed.baseModel.includes("["), id);
      assert.ok(!parsed.baseModel.startsWith(" "), `leading space in ${id}`);
    }
  });

  test("never advertises thinking or search variants for image models", async () => {
    const res = await call("/v1/models", { headers: authed() });
    const ids = (await res.json() as { data: { id: string }[] }).data.map((m) => m.id);
    for (const id of ids.filter((i) => i.includes("image"))) {
      assert.ok(!id.endsWith("-nothinking"), id);
      assert.ok(!id.endsWith("-max"), id);
      assert.ok(!id.endsWith("-search"), id);
    }
  });

  test("offers image models no OpenAI-endpoint or search variants", async () => {
    // Image models always go native, and search 400s or comes back empty on them.
    const res = await call("/v1/models", { headers: authed() }, {
      API_KEY: "secret-key",
      GOOGLE_CREDENTIALS_JSON: SA_JSON,
    });
    const ids = (await res.json() as { data: { id: string }[] }).data.map((m) => m.id);
    const image = ids.filter((i) => i.includes("image"));
    assert.ok(image.length > 0);
    for (const id of image) {
      assert.match(id, /image(-2k|-4k)?$/, id);
    }
    assert.ok(ids.includes("[PAY] gemini-3.8-flash-openaisearch"));
  });

  test("returns an empty list when nothing is configured", async () => {
    const res = await call("/v1/models", { headers: authed() }, { API_KEY: "secret-key" });
    assert.deepEqual((await res.json() as { data: unknown[] }).data, []);
  });
});

describe("loadModelsConfig", () => {
  test("falls back to the built-in list on malformed JSON", () => {
    assert.ok(loadModelsConfig("{not json").vertex_models.length > 0);
  });

  test("falls back when neither array is present", () => {
    assert.ok(loadModelsConfig('{"foo":1}').vertex_models.length > 0);
  });

  test("accepts a partial override", () => {
    const cfg = loadModelsConfig('{"vertex_express_models":["m"]}');
    assert.deepEqual(cfg.vertex_express_models, ["m"]);
    assert.deepEqual(cfg.vertex_models, []);
  });
});

describe("POST /v1/chat/completions", () => {
  test("rejects a malformed body", async () => {
    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: "{",
    });
    assert.equal(res.status, 400);
  });

  test("requires model and messages", async () => {
    for (const body of [{ messages: [{ role: "user", content: "x" }] }, { model: "m" }]) {
      const res = await call("/v1/chat/completions", {
        method: "POST",
        headers: authed(),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  test("calls the Express endpoint and returns OpenAI shape", async () => {
    stubFetch([OK_VERTEX]);
    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    assert.equal(res.status, 200);
    const body = await res.json() as {
      object: string;
      model: string;
      choices: { message: { content: string }; finish_reason: string }[];
    };
    assert.equal(body.object, "chat.completion");
    assert.equal(body.model, "gemini-3.8-flash");
    assert.equal(body.choices[0].message.content, "hello");
    assert.equal(body.choices[0].finish_reason, "stop");

    assert.equal(
      calls[0].url,
      "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.8-flash:generateContent"
    );
  });

  test("sends the Express key as a header, never in the URL", async () => {
    stubFetch([OK_VERTEX]);
    await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.ok(!calls[0].url.includes("express-1"), calls[0].url);
    assert.equal(calls[0].headers["x-goog-api-key"], "express-1");
  });

  test("adds alt=sse only when streaming", async () => {
    stubFetch([
      () =>
        new Response(
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n\n',
          { headers: { "Content-Type": "text/event-stream" } }
        ),
    ]);
    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    });

    assert.equal(res.headers.get("Content-Type"), "text/event-stream; charset=utf-8");
    assert.equal(res.headers.get("Cache-Control"), "no-cache, no-transform");
    assert.ok(calls[0].url.endsWith(":streamGenerateContent?alt=sse"), calls[0].url);
    assert.ok((await res.text()).trimEnd().endsWith("data: [DONE]"));
  });

  test("rotates to the next Express key after a 429", async () => {
    stubFetch([jsonResponse({ error: "quota" }, 429), OK_VERTEX]);
    const res = await call(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: authed(),
        body: JSON.stringify({
          model: "gemini-3.8-flash",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      { ...ENV, VERTEX_EXPRESS_API_KEY: "key-a,key-b" }
    );

    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].headers["x-goog-api-key"], calls[1].headers["x-goog-api-key"]);
  });

  test("does not retry a 400 — another key would fail the same way", async () => {
    stubFetch([jsonResponse({ error: "bad request" }, 400)]);
    const res = await call(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: authed(),
        body: JSON.stringify({
          model: "gemini-3.8-flash",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      { ...ENV, VERTEX_EXPRESS_API_KEY: "key-a,key-b" }
    );

    assert.equal(res.status, 400);
    assert.equal(calls.length, 1);
  });

  test("reports a clear error when a [PAY] model has no service account", async () => {
    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "[PAY] gemini-3.1-pro-preview",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res.status, 500);
    const body = await res.json() as { error: { message: string } };
    assert.match(body.error.message, /GOOGLE_CREDENTIALS_JSON/);
  });

  test("-openai requires a service account rather than silently using Express", async () => {
    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.1-pro-preview-openai",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res.status, 500);
    assert.match(
      (await res.json() as { error: { message: string } }).error.message,
      /GOOGLE_CREDENTIALS_JSON/
    );
  });

  test("rejects a retired Gemini 2.x model with a clear message", async () => {
    stubFetch([OK_VERTEX]);
    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res.status, 400);
    assert.match(
      (await res.json() as { error: { message: string } }).error.message,
      /end of life/
    );
    // Nothing should reach Vertex.
    assert.equal(calls.length, 0);
  });

  test("keeps an upstream 5xx as a 5xx", async () => {
    stubFetch([jsonResponse({ error: "boom" }, 503)]);
    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res.status, 503);
  });

  test("does not report an upstream credential failure as a client 401", async () => {
    stubFetch([jsonResponse({ error: "API keys are not supported" }, 401)]);
    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    // A 401 here would be indistinguishable from a bad adapter API_KEY.
    assert.equal(res.status, 502);
    assert.match(
      (await res.json() as { error: { message: string } }).error.message,
      /API keys are not supported/
    );
  });

  test("turns an unusable upstream status into 502", async () => {
    stubFetch([() => new Response("moved", { status: 302 })]);
    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res.status, 502);
  });

  test("survives a network failure without throwing", async () => {
    stubFetch([
      () => {
        throw new Error("connection reset");
      },
    ]);
    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res.status, 502);
    assert.match(
      (await res.json() as { error: { message: string } }).error.message,
      /connection reset/
    );
  });

  test("sends gemini-3.8-flash a thinkingLevel, never a thinkingBudget", async () => {
    stubFetch([OK_VERTEX]);
    await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "none",
      }),
    });

    const cfg = (calls[0].body.generationConfig as {
      thinkingConfig?: Record<string, unknown>;
    }).thinkingConfig!;
    // "none" would map to MINIMAL, which gemini-3.8-flash rejects with a 400.
    assert.equal(cfg.thinkingLevel, "LOW");
    assert.equal(cfg.thinkingBudget, undefined);
    assert.ok(
      calls[0].url.includes("gemini-3.8-flash:generateContent"),
      calls[0].url
    );
  });

  test("signs Gemini 3.8 tool history so the request is not rejected", async () => {
    stubFetch([OK_VERTEX]);
    await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [
          { role: "user", content: "weather?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "c1", type: "function", function: { name: "w", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "c1", content: "{}" },
        ],
      }),
    });

    const contents = calls[0].body.contents as {
      parts: { thoughtSignature?: string }[];
    }[];
    assert.equal(contents[1].parts[0].thoughtSignature, "skip_thought_signature_validator");
  });

  test("sends image models no thinking config and asks for the IMAGE modality", async () => {
    stubFetch([OK_VERTEX]);
    await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.1-flash-image",
        messages: [{ role: "user", content: "a cat" }],
      }),
    });

    const cfg = calls[0].body.generationConfig as Record<string, unknown>;
    assert.equal(cfg.thinkingConfig, undefined);
    assert.deepEqual(cfg.responseModalities, ["TEXT", "IMAGE"]);
  });

  test("routes image models to native generateContent, not the OpenAI endpoint", async () => {
    // The OpenAI-compatible endpoint rejects response_modalities outright, so
    // an image model must take the native route even on a service account.
    stubFetch([OK_VERTEX]);
    await call(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: authed(),
        body: JSON.stringify({
          model: "[PAY] gemini-3.1-flash-image",
          messages: [{ role: "user", content: "a cat" }],
        }),
      },
      { ...ENV, VERTEX_EXPRESS_API_KEY: undefined, GOOGLE_CREDENTIALS_JSON: SA_JSON } as Env
    );

    assert.match(calls[0].url, /publishers\/google\/models\/gemini-3\.1-flash-image:generateContent$/);
    assert.ok(!calls[0].url.includes("endpoints/openapi"), calls[0].url);
    const cfg = calls[0].body.generationConfig as Record<string, unknown>;
    assert.deepEqual(cfg.responseModalities, ["TEXT", "IMAGE"]);
    assert.equal(calls[0].body.extra_body, undefined);
  });

  test("keeps text models on the OpenAI-compatible endpoint", async () => {
    stubFetch([jsonResponse({ choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: {} })]);
    await call(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: authed(),
        body: JSON.stringify({
          model: "[PAY] gemini-3.8-flash",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      { ...ENV, VERTEX_EXPRESS_API_KEY: undefined, GOOGLE_CREDENTIALS_JSON: SA_JSON } as Env
    );
    assert.match(calls[0].url, /endpoints\/openapi\/chat\/completions$/);
  });

  test("sends only roles Vertex accepts", async () => {
    stubFetch([OK_VERTEX]);
    await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [
          { role: "system", content: "be terse" },
          { role: "user", content: "weather?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "c1", type: "function", function: { name: "w", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "c1", content: "{}" },
        ],
      }),
    });

    const contents = calls[0].body.contents as { role: string }[];
    for (const c of contents) {
      assert.ok(["user", "model"].includes(c.role), `bad role: ${c.role}`);
    }
  });
});

describe("POST /v1/responses", () => {
  test("returns a Response object, not a chat completion", async () => {
    stubFetch([OK_VERTEX]);
    const res = await call("/v1/responses", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({ model: "gemini-3.8-flash", input: "hi" }),
    });

    assert.equal(res.status, 200);
    const body = await res.json() as {
      object: string;
      status: string;
      output: Array<{ type: string }>;
      output_text: string;
      usage: Record<string, unknown>;
    };
    assert.equal(body.object, "response");
    assert.equal(body.status, "completed");
    assert.equal(body.output[0].type, "message");
    assert.equal(body.output_text, "hello");
    assert.ok("input_tokens" in body.usage);
  });

  test("routes through the same Vertex endpoint as chat", async () => {
    stubFetch([OK_VERTEX]);
    await call("/v1/responses", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({ model: "gemini-3.8-flash", input: "hi" }),
    });
    assert.equal(
      calls[0].url,
      "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.8-flash:generateContent"
    );
  });

  test("translates instructions and tools before dispatch", async () => {
    stubFetch([OK_VERTEX]);
    await call("/v1/responses", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        instructions: "be terse",
        input: "weather?",
        tools: [
          {
            type: "function",
            name: "get_weather",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    assert.deepEqual(calls[0].body.systemInstruction, {
      parts: [{ text: "be terse" }],
    });
    const tools = calls[0].body.tools as Array<{
      functionDeclarations?: Array<{ name: string }>;
    }>;
    assert.equal(tools[0].functionDeclarations?.[0].name, "get_weather");
  });

  test("maps text.format onto Gemini structured output", async () => {
    stubFetch([OK_VERTEX]);
    await call("/v1/responses", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        input: "hi",
        text: {
          format: {
            type: "json_schema",
            name: "Person",
            schema: { type: "object", additionalProperties: false },
          },
        },
      }),
    });

    const cfg = calls[0].body.generationConfig as Record<string, unknown>;
    assert.deepEqual(cfg.responseFormat, {
      text: {
        mimeType: "APPLICATION_JSON",
        schema: { type: "object", additionalProperties: false },
      },
    });
  });

  test("streams typed response.* events", async () => {
    stubFetch([
      () =>
        new Response(
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n\n',
          { headers: { "Content-Type": "text/event-stream" } }
        ),
    ]);
    const res = await call("/v1/responses", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        input: "hi",
        stream: true,
      }),
    });

    assert.equal(res.headers.get("Content-Type"), "text/event-stream; charset=utf-8");
    assert.equal(res.headers.get("Cache-Control"), "no-cache, no-transform");
    const text = await res.text();
    assert.match(text, /event: response\.created/);
    assert.match(text, /event: response\.output_text\.delta/);
    assert.match(text, /event: response\.completed/);
    // The Chat Completions sentinel must not leak into a Responses stream.
    assert.ok(!text.includes("data: [DONE]"));
  });

  test("rejects a retired model the same way chat does", async () => {
    const res = await call("/v1/responses", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({ model: "gemini-2.5-flash", input: "hi" }),
    });
    assert.equal(res.status, 400);
    assert.match(
      (await res.json() as { error: { message: string } }).error.message,
      /end of life/
    );
  });

  test("requires model and input", async () => {
    for (const body of [{ input: "hi" }, { model: "gemini-3.8-flash" }]) {
      const res = await call("/v1/responses", {
        method: "POST",
        headers: authed(),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  test("refuses server-side state instead of silently dropping history", async () => {
    stubFetch([OK_VERTEX]);
    for (const [field, value] of [
      ["previous_response_id", "resp_123"],
      ["conversation", "conv_123"],
    ] as const) {
      const res = await call("/v1/responses", {
        method: "POST",
        headers: authed(),
        body: JSON.stringify({ model: "gemini-3.8-flash", input: "and then?", [field]: value }),
      });
      assert.equal(res.status, 400, field);
      const err = (await res.json() as { error: { param: string } }).error;
      assert.equal(err.param, field);
    }
    assert.equal(calls.length, 0, "nothing should reach Vertex");
  });

  test("accepts an explicit null previous_response_id", async () => {
    stubFetch([OK_VERTEX]);
    const res = await call("/v1/responses", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({ model: "gemini-3.8-flash", input: "hi", previous_response_id: null }),
    });
    assert.equal(res.status, 200);
  });

  test("needs auth and rejects GET", async () => {
    assert.equal((await call("/v1/responses", { method: "POST" })).status, 401);
    assert.equal(
      (await call("/v1/responses", { method: "GET", headers: authed() })).status,
      405
    );
  });
});

describe("failure paths", () => {
  const chatBody = (model = "gemini-3.8-flash", extra: Record<string, unknown> = {}) =>
    JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], ...extra });
  const post = (path: string, body: string, env: Env = ENV) =>
    call(path, { method: "POST", headers: authed(), body }, env);
  const message = async (res: Response) =>
    (await res.json() as { error: { message: string } }).error.message;

  test("GET on the chat route is 405, not a crash", async () => {
    const res = await call("/v1/chat/completions", { headers: authed() });
    assert.equal(res.status, 405);
  });

  test("a non-JSON 200 from Vertex becomes a 502 on both endpoints", async () => {
    for (const path of ["/v1/chat/completions", "/v1/responses"]) {
      stubFetch([() => new Response("<html>gateway</html>", { status: 200 })]);
      const body = path === "/v1/responses"
        ? JSON.stringify({ model: "gemini-3.8-flash", input: "hi" })
        : chatBody();
      const res = await post(path, body);
      assert.equal(res.status, 502, path);
      assert.match(await message(res), /Malformed response/, path);
    }
  });

  test("the Responses endpoint rejects a malformed body", async () => {
    const res = await post("/v1/responses", "{nope");
    assert.equal(res.status, 400);
  });

  test("says which setting is missing when nothing is configured", async () => {
    const res = await post("/v1/chat/completions", chatBody(), { API_KEY: "secret-key" });
    assert.equal(res.status, 500);
    assert.match(await message(res), /VERTEX_EXPRESS_API_KEY or GOOGLE_CREDENTIALS_JSON/);
  });

  test("[EXPRESS] without an Express key names the missing key", async () => {
    const res = await post("/v1/chat/completions", chatBody("[EXPRESS] gemini-3.8-flash"), {
      API_KEY: "secret-key",
      GOOGLE_CREDENTIALS_JSON: SA_JSON,
    });
    assert.equal(res.status, 500);
    assert.match(await message(res), /VERTEX_EXPRESS_API_KEY/);
  });

  test("a failed token exchange returns a redacted 500 and logs structured details", async () => {
    // A different client_email so the token cache from other tests is not hit.
    const sa = JSON.parse(SA_JSON);
    sa.client_email = "broken@my-project.iam.gserviceaccount.com";
    const logged: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => logged.push(String(args[0]));
    try {
      globalThis.fetch = (async () =>
        new Response('{"error":"invalid_grant"}', { status: 400 })) as typeof fetch;
      const res = await post("/v1/chat/completions", chatBody("[PAY] gemini-3.8-flash"), {
        API_KEY: "secret-key",
        GOOGLE_CREDENTIALS_JSON: JSON.stringify(sa),
      });
      assert.equal(res.status, 500);
      const clientMsg = await message(res);
      assert.equal(clientMsg, "Upstream service-account authentication failed.");
      assert.ok(!clientMsg.includes("broken@my-project"));
      assert.ok(!clientMsg.includes("invalid_grant"));
      const entry = JSON.parse(logged.at(-1)!);
      assert.equal(entry.event, "credential_auth_failed");
      assert.match(entry.error, /invalid_grant/);
    } finally {
      console.error = origError;
    }
  });

  test("a streaming reply without a body tries the next key", async () => {
    stubFetch([() => new Response(null, { status: 200 }), OK_VERTEX]);
    const res = await post("/v1/chat/completions", chatBody("gemini-3.8-flash", { stream: true }), {
      API_KEY: "secret-key",
      VERTEX_EXPRESS_API_KEY: "k1,k2",
    });
    assert.equal(calls.length, 2);
    assert.equal(res.status, 200);
  });

  test("an unexpected exception becomes a redacted 500 with CORS", async () => {
    const logged: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => logged.push(String(args[0]));
    try {
      const env = new Proxy({ API_KEY: "secret-key" } as Env, {
        get(target, key) {
          if (key === "VERTEX_EXPRESS_API_KEY") throw new Error("binding exploded");
          return target[key as keyof Env];
        },
      });
      const res = await post("/v1/chat/completions", chatBody(), env);
      assert.equal(res.status, 500);
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
      const clientMsg = await message(res);
      assert.equal(clientMsg, "Internal server error");
      assert.ok(!clientMsg.includes("binding exploded"));
      const entry = JSON.parse(logged.at(-1)!);
      assert.equal(entry.event, "unhandled_error");
      assert.match(entry.error, /binding exploded/);
    } finally {
      console.error = origError;
    }
  });
});

describe("a Vertex stream that never starts", () => {
  // Under rate limiting Vertex can hold a stream for minutes before answering.
  const STREAM_OK =
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n\n';

  /** Upstream that hangs for the first `hangs` calls until the caller aborts. */
  function stubHanging(hangs: number) {
    const seen: AbortSignal[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init!.signal!);
      if (seen.length <= hangs) {
        return new Promise<Response>((_, reject) =>
          init!.signal!.addEventListener("abort", () => reject(new Error("aborted")))
        );
      }
      return new Response(STREAM_OK, { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;
    return seen;
  }

  const until = async (cond: () => boolean) => {
    while (!cond()) await new Promise((r) => setImmediate(r));
  };

  const request = (stream: boolean, env: Env = ENV) =>
    call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({ model: "gemini-3.8-flash", stream, messages: [{ role: "user", content: "hi" }] }),
    }, env);

  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  test("waits out a long queue rather than giving up early", async () => {
    // 184 s was the longest successful wait measured; the cap must clear it.
    assert.ok(STREAM_START_TIMEOUT_MS >= 240_000);
    const seen = stubHanging(1);
    const pending = request(true);
    await until(() => seen.length === 1);
    mock.timers.tick(200_000);
    assert.equal(seen[0].aborted, false);
    mock.timers.tick(STREAM_START_TIMEOUT_MS);
    await pending;
  });

  test("returns a retryable 504 once the cap passes on a single key", async () => {
    const seen = stubHanging(1);
    const pending = request(true);
    await until(() => seen.length === 1);
    mock.timers.tick(STREAM_START_TIMEOUT_MS);
    const res = await pending;
    assert.equal(res.status, 504);
    assert.equal(seen.length, 1, "the same queue is not joined again");
    assert.match((await res.json() as { error: { message: string } }).error.message, /did not start responding/);
  });

  test("moves on to the next key once the cap passes", async () => {
    const seen = stubHanging(1);
    const pending = request(true, { API_KEY: "secret-key", VERTEX_EXPRESS_API_KEY: "k1,k2" });
    await until(() => seen.length === 1);
    mock.timers.tick(STREAM_START_TIMEOUT_MS);
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(seen.length, 2);
    assert.match(await res.text(), /"content":"hi"[\s\S]*\[DONE\]/);
  });

  test("a non-streamed request is never cut off, however long it takes", async () => {
    let release!: () => void;
    let signal!: AbortSignal;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      signal = init!.signal!;
      await new Promise<void>((r) => (release = r));
      return OK_VERTEX();
    }) as typeof fetch;
    const pending = request(false);
    await until(() => signal !== undefined);
    mock.timers.tick(STREAM_START_TIMEOUT_MS * 10);
    assert.equal(signal.aborted, false);
    release();
    assert.equal((await pending).status, 200);
  });
});


describe("request body size limits, cancellation, SA 401 eviction and error redaction", () => {
  test("rejects oversized Content-Length headers with 413 on both endpoints", async () => {
    stubFetch([OK_VERTEX]);
    for (const path of ["/v1/chat/completions", "/v1/responses"]) {
      const res = await call(path, {
        method: "POST",
        headers: authed({ "Content-Length": String(MAX_REQUEST_BODY_BYTES + 1) }),
        body: "{}",
      });
      assert.equal(res.status, 413, path);
      const err = (await res.json() as { error: { type: string; code: number } }).error;
      assert.equal(err.type, "invalid_request_error");
      assert.equal(err.code, 413);
    }
    assert.equal(calls.length, 0);
  });

  test("cancels chunked streams exceeding MAX_REQUEST_BODY_BYTES and returns 413", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x20); // 1 MiB of spaces
    let emitted = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        emitted++;
        controller.enqueue(chunk);
        if (emitted >= 60) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });

    const req = new Request("https://adapter.example/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res = await worker.fetch(req, ENV);
    assert.equal(res.status, 413);
    assert.equal(cancelled, true);
    assert.ok(emitted <= 52, `stopped reading early after ${emitted} chunks`);
  });

  test("returns 400 on missing or broken request body streams", async () => {
    for (const path of ["/v1/chat/completions", "/v1/responses"]) {
      const emptyRes = await call(path, { method: "POST", headers: authed() });
      assert.equal(emptyRes.status, 400, path);

      const broken = new ReadableStream<Uint8Array>({
        start(c) {
          c.error(new Error("client socket reset"));
        },
      });
      const brokenReq = new Request(`https://adapter.example${path}`, {
        method: "POST",
        headers: authed(),
        body: broken,
        duplex: "half",
      } as RequestInit);
      const brokenRes = await worker.fetch(brokenReq, ENV);
      assert.equal(brokenRes.status, 400, path);
    }
  });

  test("client disconnect aborts upstream fetch and prevents cross-credential retries", async () => {
    const multiEnv: Env = { API_KEY: "secret-key", VERTEX_EXPRESS_API_KEY: "k1,k2" };

    // 1. Already-aborted signal never touches fetch.
    stubFetch([OK_VERTEX]);
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await worker.fetch(
      new Request("https://adapter.example/v1/chat/completions", {
        method: "POST",
        headers: authed(),
        body: JSON.stringify({ model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] }),
        signal: preAborted.signal,
      }),
      multiEnv
    );
    assert.equal(preRes.status, 499);
    assert.equal(calls.length, 0);

    // 2. Disconnect during streaming or non-streaming wait aborts fetch and skips k2.
    for (const stream of [false, true]) {
      const seenSignals: AbortSignal[] = [];
      globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        seenSignals.push(init!.signal!);
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }) as typeof fetch;

      const controller = new AbortController();
      const pending = worker.fetch(
        new Request("https://adapter.example/v1/responses", {
          method: "POST",
          headers: authed(),
          body: JSON.stringify({ model: "gemini-3.8-flash", input: "hi", stream }),
          signal: controller.signal,
        }),
        multiEnv
      );
      while (seenSignals.length === 0) await new Promise((r) => setImmediate(r));
      controller.abort();
      const res = await pending;
      assert.equal(res.status, 499);
      assert.equal(seenSignals.length, 1, "must not retry second credential after client disconnect");
      assert.equal(seenSignals[0].aborted, true);
    }

    // 3. Disconnect during SA OAuth token exchange returns 499 without logging auth failure.
    const sa = JSON.parse(SA_JSON);
    sa.client_email = "cancel-during-oauth@my-project.iam.gserviceaccount.com";
    let oauthSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      oauthSignal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) => {
        setTimeout(() => reject(new Error("aborted oauth")), 0);
      });
    }) as typeof fetch;
    const oauthController = new AbortController();
    const oauthPending = worker.fetch(
      new Request("https://adapter.example/v1/chat/completions", {
        method: "POST",
        headers: authed(),
        body: JSON.stringify({ model: "[PAY] gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] }),
        signal: oauthController.signal,
      }),
      { API_KEY: "secret-key", GOOGLE_CREDENTIALS_JSON: JSON.stringify(sa) }
    );
    while (!oauthSignal) await new Promise((r) => setImmediate(r));
    oauthController.abort();
    assert.equal((await oauthPending).status, 499);

    // 4. Disconnect while OAuth resolves cleanly still skips Vertex call.
    const sa2 = JSON.parse(SA_JSON);
    sa2.client_email = "cancel-after-oauth@my-project.iam.gserviceaccount.com";
    let releaseOauth!: () => void;
    let vertexReached = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).startsWith("https://oauth2.googleapis.com/token")) {
        await new Promise<void>((r) => (releaseOauth = r));
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }));
      }
      vertexReached = true;
      return OK_VERTEX();
    }) as typeof fetch;
    const afterOauthCtrl = new AbortController();
    const afterOauthPending = worker.fetch(
      new Request("https://adapter.example/v1/chat/completions", {
        method: "POST",
        headers: authed(),
        body: JSON.stringify({ model: "[PAY] gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] }),
        signal: afterOauthCtrl.signal,
      }),
      { API_KEY: "secret-key", GOOGLE_CREDENTIALS_JSON: JSON.stringify(sa2) }
    );
    while (!releaseOauth) await new Promise((r) => setImmediate(r));
    afterOauthCtrl.abort();
    releaseOauth();
    assert.equal((await afterOauthPending).status, 499);
    assert.equal(vertexReached, false);
  });

  test("evicts cached Service Account token on upstream 401 and falls back to next SA", async () => {
    const sa1 = JSON.parse(SA_JSON);
    sa1.client_email = "evict1@my-project.iam.gserviceaccount.com";
    const sa2 = JSON.parse(SA_JSON);
    sa2.client_email = "evict2@my-project.iam.gserviceaccount.com";

    let oauthCount = 0;
    let vertexCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("https://oauth2.googleapis.com/token")) {
        oauthCount++;
        return new Response(JSON.stringify({ access_token: `tok-${oauthCount}`, expires_in: 3600 }));
      }
      vertexCount++;
      if (vertexCount === 1) {
        return new Response('{"error":"token revoked for projects/secret-proj-123"}', { status: 401 });
      }
      return new Response(
        JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const envTwoSa: Env = {
      API_KEY: "secret-key",
      GOOGLE_CREDENTIALS_JSON: `${JSON.stringify(sa1)},${JSON.stringify(sa2)}`,
    };

    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({ model: "[PAY] gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] }),
    }, envTwoSa);
    assert.equal(res.status, 200);
    assert.equal(oauthCount, 2);

    // Calling again with only sa1 must re-fetch OAuth because its token was evicted on 401.
    const resSingle = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({ model: "[PAY] gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] }),
    }, { API_KEY: "secret-key", GOOGLE_CREDENTIALS_JSON: JSON.stringify(sa1) });
    assert.equal(resSingle.status, 200);
    assert.equal(oauthCount, 3);
  });

  test("bounds upstream error body reads to 4 KiB and redacts project IDs and SA emails", async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const prefix = "Permission denied on projects/my-real-gcp-project-999 for caller leak@my-real-gcp-project.iam.gserviceaccount.com: ";
    const bigChunk = new TextEncoder().encode(prefix + "x".repeat(3000));

    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled++;
            controller.enqueue(bigChunk);
            if (chunksPulled >= 10) controller.close();
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 403 }
      )) as typeof fetch;

    const res = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({ model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 502);
    assert.equal(cancelled, true);
    assert.ok(chunksPulled <= 3, `stopped reading early after ${chunksPulled} chunks`);
    const msg = (await res.json() as { error: { message: string } }).error.message;
    assert.match(msg, /projects\/<redacted>/);
    assert.match(msg, /<redacted-service-account>/);
    assert.ok(!msg.includes("my-real-gcp-project"));
    assert.ok(msg.length <= 530);

    // Bodyless or mid-stream-errored upstream error responses also succeed cleanly.
    for (const badResp of [
      () => new Response(null, { status: 502 }),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode("partial upstream error"));
              c.error(new Error("upstream socket reset"));
            },
          }),
          { status: 502 }
        ),
    ]) {
      globalThis.fetch = (async () => badResp()) as typeof fetch;
      const errRes = await call("/v1/chat/completions", {
        method: "POST",
        headers: authed(),
        body: JSON.stringify({ model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(errRes.status, 502);
    }
  });

  test("returns 400 without OAuth exchange or credential retries on empty messages or malformed data URLs", async () => {
    const freshSa = JSON.parse(SA_JSON);
    freshSa.client_email = "never-called-on-bad-payload@my-project.iam.gserviceaccount.com";
    const saOnlyEnv: Env = {
      API_KEY: "secret-key",
      GOOGLE_CREDENTIALS_JSON: JSON.stringify(freshSa),
    };
    stubFetch([OK_VERTEX]);

    for (const [path, payload] of [
      ["/v1/chat/completions", { model: "[PAY] gemini-3.8-flash", messages: [{ role: "user", content: "" }] }],
      [
        "/v1/chat/completions",
        {
          model: "[PAY] gemini-3.1-flash-image",
          messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,!!!" } }] }],
        },
      ],
      ["/v1/responses", { model: "[PAY] gemini-3.8-flash", input: "" }],
      ["/v1/responses", { model: "[PAY] gemini-3.8-flash", instructions: "   " }],
    ] as const) {
      const res = await call(
        path,
        { method: "POST", headers: authed(), body: JSON.stringify(payload) },
        saOnlyEnv
      );
      assert.equal(res.status, 400, `${path}: ${JSON.stringify(payload)}`);
    }
    assert.equal(calls.length, 0);
  });

  test("forwards stream_options.include_usage to the native Vertex stream transformer", async () => {
    const sseFrame =
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}\n\n';

    stubFetch([() => new Response(sseFrame, { headers: { "Content-Type": "text/event-stream" } })]);
    const omitted = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        stream_options: { include_usage: false },
      }),
    });
    assert.equal(omitted.status, 200);
    assert.ok(!(await omitted.text()).includes('"usage"'));

    stubFetch([() => new Response(sseFrame, { headers: { "Content-Type": "text/event-stream" } })]);
    const included = await call("/v1/chat/completions", {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    assert.equal(included.status, 200);
    assert.match(await included.text(), /"usage":\{"prompt_tokens":5/);
  });
});
