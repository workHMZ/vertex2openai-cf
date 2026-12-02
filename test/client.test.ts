import { test, describe, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

import {
  buildOpenAIEndpointUrl,
  buildExpressGenerateContentUrl,
  buildProjectGenerateContentUrl,
  buildHeaders,
  getCredentialSources,
  missingCredentialMessage,
  type VertexClientOptions,
} from "../src/vertex/client";
import {
  evictServiceAccountToken,
  getServiceAccountToken,
  OAUTH_TIMEOUT_MS,
} from "../src/vertex/auth";
import { parseServiceAccountJsons, getExpressKeys, getLocation } from "../src/config";
import type { Env } from "../src/types";

async function generatePkcs8Pem(): Promise<string> {
  const { privateKey } = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );
  const der = await crypto.subtle.exportKey("pkcs8", privateKey);
  const b64 = Buffer.from(der).toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`;
}

const KEY_PEM_A = await generatePkcs8Pem();
const KEY_PEM_B = await generatePkcs8Pem();

const sa: VertexClientOptions = {
  authType: "service_account",
  projectId: "my-project",
  location: "global",
  authHeader: "Bearer token",
};

describe("buildOpenAIEndpointUrl", () => {
  test("uses the global host for the global location", () => {
    assert.equal(
      buildOpenAIEndpointUrl(sa, "/chat/completions"),
      "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions"
    );
  });

  test("uses the regional host for a region", () => {
    assert.equal(
      buildOpenAIEndpointUrl({ ...sa, location: "us-central1" }, "/chat/completions"),
      "https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1/endpoints/openapi/chat/completions"
    );
  });

  test("URL-encodes projectId and location segments", () => {
    assert.equal(
      buildOpenAIEndpointUrl(
        { ...sa, projectId: "org.example:proj/1", location: "us-central1" },
        "/chat/completions"
      ),
      "https://us-central1-aiplatform.googleapis.com/v1/projects/org.example%3Aproj%2F1/locations/us-central1/endpoints/openapi/chat/completions"
    );
  });

  test("refuses Express credentials", () => {
    assert.throws(() =>
      buildOpenAIEndpointUrl(
        { authType: "express", location: "global", apiKey: "k" },
        "/chat/completions"
      )
    );
  });
});

describe("buildExpressGenerateContentUrl", () => {
  const express: VertexClientOptions = {
    authType: "express",
    location: "global",
    apiKey: "secret-key",
  };

  test("matches the documented express-mode path", () => {
    assert.equal(
      buildExpressGenerateContentUrl(express, "gemini-2.5-flash", false),
      "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent"
    );
  });

  test("adds alt=sse when streaming", () => {
    assert.equal(
      buildExpressGenerateContentUrl(express, "gemini-2.5-flash", true),
      "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
    );
  });

  test("never puts the key in the URL", () => {
    for (const stream of [true, false]) {
      const url = buildExpressGenerateContentUrl(express, "gemini-2.5-flash", stream);
      assert.ok(!url.includes("secret-key"), url);
    }
  });

  test("carries the key in x-goog-api-key instead", () => {
    assert.equal(buildHeaders(express)["x-goog-api-key"], "secret-key");
    assert.equal(buildHeaders(sa)["Authorization"], "Bearer token");
  });

  test("refuses Service Account credentials", () => {
    assert.throws(() => buildExpressGenerateContentUrl(sa, "gemini-3.8-flash", false));
  });
});

describe("missingCredentialMessage", () => {
  test("names the setting each route needs", () => {
    assert.match(missingCredentialMessage("express"), /VERTEX_EXPRESS_API_KEY/);
    assert.match(missingCredentialMessage("service_account"), /GOOGLE_CREDENTIALS_JSON/);
    const any = missingCredentialMessage();
    assert.match(any, /VERTEX_EXPRESS_API_KEY/);
    assert.match(any, /GOOGLE_CREDENTIALS_JSON/);
  });
});

describe("buildProjectGenerateContentUrl", () => {
  test("is project-scoped, unlike the Express URL", () => {
    assert.equal(
      buildProjectGenerateContentUrl(sa, "gemini-3.1-flash-image", false),
      "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/google/models/gemini-3.1-flash-image:generateContent"
    );
  });

  test("adds alt=sse when streaming", () => {
    assert.match(
      buildProjectGenerateContentUrl(sa, "gemini-3.1-flash-image", true),
      /:streamGenerateContent\?alt=sse$/
    );
  });

  test("uses the regional host and encodes special characters", () => {
    assert.equal(
      buildProjectGenerateContentUrl(
        { ...sa, projectId: "domain.example:proj", location: "us-central1" },
        "m",
        false
      ),
      "https://us-central1-aiplatform.googleapis.com/v1/projects/domain.example%3Aproj/locations/us-central1/publishers/google/models/m:generateContent"
    );
  });

  test("refuses Express credentials", () => {
    assert.throws(() =>
      buildProjectGenerateContentUrl(
        { authType: "express", location: "global", apiKey: "k" },
        "m",
        false
      )
    );
  });
});

describe("getExpressKeys and getLocation", () => {
  test("merges both env names and trims", () => {
    const env = {
      VERTEX_EXPRESS_API_KEY: " a , b ",
      VERTEX_API_KEY: "c",
    } as Env;
    assert.deepEqual(getExpressKeys(env), ["a", "b", "c"]);
  });

  test("returns nothing when unset", () => {
    assert.deepEqual(getExpressKeys({} as Env), []);
  });

  test("trims GCP_LOCATION and falls back to global when blank", () => {
    assert.equal(getLocation({} as Env), "global");
    assert.equal(getLocation({ GCP_LOCATION: "   " } as Env), "global");
    assert.equal(getLocation({ GCP_LOCATION: "  europe-west4 \n" } as Env), "europe-west4");
  });
});

describe("parseServiceAccountJsons", () => {
  const one = JSON.stringify({
    type: "service_account",
    project_id: "p1",
    private_key: "k1",
    client_email: "a@p1.iam.gserviceaccount.com",
  });
  const two = JSON.stringify({
    type: "service_account",
    project_id: "p2",
    private_key: "k2",
    client_email: "b@p2.iam.gserviceaccount.com",
  });

  test("reads several concatenated objects", () => {
    assert.equal(parseServiceAccountJsons(`${one},${two}`).length, 2);
  });

  test("skips objects missing required fields", () => {
    assert.equal(parseServiceAccountJsons('{"type":"service_account"}').length, 0);
  });

  test("handles an empty or absent value", () => {
    assert.deepEqual(parseServiceAccountJsons(undefined), []);
    assert.deepEqual(parseServiceAccountJsons(""), []);
  });

  test("skips a malformed object but keeps the good ones around it", () => {
    const parsed = parseServiceAccountJsons(`${one},{"type": broken},${two}`);
    assert.deepEqual(parsed.map((s) => s.project_id), ["p1", "p2"]);
  });

  test("tolerates the newlines a pasted multi-line key brings", () => {
    assert.equal(parseServiceAccountJsons(`\n${one}\n,\n${two}\n`).length, 2);
  });

  test("ignores braces and escaped quotes inside JSON string values", () => {
    const withBraces = JSON.stringify({
      type: "service_account",
      project_id: "p-braces",
      private_key: 'k-{not-a-block}-\\"still-string\\"}-end',
      client_email: "a@p1.iam.gserviceaccount.com",
    });
    const parsed = parseServiceAccountJsons(`${withBraces},${two}`);
    assert.deepEqual(parsed.map((s) => s.project_id), ["p-braces", "p2"]);
  });

  test("ignores stray closing braces outside objects instead of locking nesting negative", () => {
    const parsed = parseServiceAccountJsons(`}}} , ${one} , }} , ${two} }`);
    assert.deepEqual(parsed.map((s) => s.project_id), ["p1", "p2"]);
  });
});

describe("getCredentialSources", () => {
  const env = {
    API_KEY: "x",
    VERTEX_EXPRESS_API_KEY: "k1,k2,k3",
  } as Env;

  test("offers every Express key so a failure can retry", () => {
    assert.equal(getCredentialSources(env, "express").length, 3);
  });

  test("rotates the starting key between requests", async () => {
    const first = await getCredentialSources(env, "express")[0].resolve();
    const second = await getCredentialSources(env, "express")[0].resolve();
    assert.notEqual(first.apiKey, second.apiKey);
  });

  test("returns nothing for a preference that is not configured", () => {
    assert.deepEqual(getCredentialSources(env, "service_account"), []);
  });

  test("orders Express before Service Accounts when no preference is given and trims GCP_PROJECT_ID", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ access_token: "sa-tok", expires_in: 3600 }))) as typeof fetch;
    try {
      const saOne = JSON.stringify({
        type: "service_account",
        project_id: "from-sa-1",
        private_key: KEY_PEM_A,
        client_email: "sa1@p.iam.gserviceaccount.com",
      });
      const saTwo = JSON.stringify({
        type: "service_account",
        project_id: "from-sa-2",
        private_key: KEY_PEM_B,
        client_email: "sa2@p.iam.gserviceaccount.com",
      });
      const combined = getCredentialSources({
        API_KEY: "x",
        VERTEX_EXPRESS_API_KEY: "ek",
        GOOGLE_CREDENTIALS_JSON: `${saOne},${saTwo}`,
        GCP_PROJECT_ID: "  override-proj  ",
        GCP_LOCATION: " us-east5 ",
      });
      assert.equal(combined.length, 3);
      assert.equal(combined[0].authType, "express");
      assert.equal(combined[1].authType, "service_account");
      const resolved = await combined[1].resolve();
      assert.equal(resolved.projectId, "override-proj");
      assert.equal(resolved.location, "us-east5");
      assert.equal(resolved.authHeader, "Bearer sa-tok");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("Service Account token caching, singleflight, eviction and validation", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    mock.timers.reset();
  });

  test("binds cache entries to the private_key fingerprint and coalesces concurrent refreshes", async () => {
    let tokenCalls = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => (releaseFetch = r));

    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      tokenCalls++;
      const n = tokenCalls;
      const params = new URLSearchParams(String(init?.body ?? ""));
      const parts = (params.get("assertion") ?? "").split(".");
      assert.equal(parts.length, 3);
      const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
      const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      assert.equal(header.alg, "RS256");
      assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
      await gate;
      return new Response(JSON.stringify({ access_token: `tok-${n}`, expires_in: 3600 }));
    }) as typeof fetch;

    const saKeyA = {
      client_email: "rotate@p.iam.gserviceaccount.com",
      private_key: KEY_PEM_A,
      project_id: "p",
    };

    // Five concurrent callers for the same SA+key share a single OAuth request.
    const pending = Promise.all([
      getServiceAccountToken(saKeyA),
      getServiceAccountToken(saKeyA),
      getServiceAccountToken(saKeyA),
    ]);
    // Allow cacheKeyFor() microtasks to reach fetch before opening the gate.
    await new Promise((r) => setImmediate(r));
    releaseFetch();
    const tokens = await pending;
    assert.deepEqual(tokens, ["tok-1", "tok-1", "tok-1"]);
    assert.equal(tokenCalls, 1);

    // Subsequent call hits the warm cache without touching fetch.
    assert.equal(await getServiceAccountToken(saKeyA), "tok-1");
    assert.equal(tokenCalls, 1);

    // Rotating private_key under the same client_email bypasses the old cache entry.
    const saKeyB = { ...saKeyA, private_key: KEY_PEM_B };
    assert.equal(await getServiceAccountToken(saKeyB), "tok-2");
    assert.equal(tokenCalls, 2);

    // Explicit eviction forces a fresh token exchange on the next request.
    await evictServiceAccountToken(saKeyA);
    assert.equal(await getServiceAccountToken(saKeyA), "tok-3");
    assert.equal(tokenCalls, 3);
  });

  test("rejects PKCS#1 RSA private keys with an explicit PKCS#8 message", async () => {
    await assert.rejects(
      () =>
        getServiceAccountToken({
          client_email: "pkcs1@p.iam.gserviceaccount.com",
          private_key: "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAL\n-----END RSA PRIVATE KEY-----",
          project_id: "p",
        }),
      /PKCS#8/
    );
  });

  test("validates access_token and expires_in in the OAuth token response", async () => {
    const account = {
      client_email: "bad-oauth@p.iam.gserviceaccount.com",
      private_key: KEY_PEM_A,
      project_id: "p",
    };

    for (const payload of [
      { access_token: "", expires_in: 3600 },
      { access_token: "   ", expires_in: 3600 },
      { expires_in: 3600 },
      { access_token: "ok", expires_in: 0 },
      { access_token: "ok", expires_in: -5 },
      { access_token: "ok", expires_in: "3600" },
    ]) {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch;
      await assert.rejects(() => getServiceAccountToken(account), /Invalid OAuth token response/);
    }
  });

  test("aborts a hung OAuth token exchange after OAUTH_TIMEOUT_MS", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) => {
        seenSignal!.addEventListener("abort", () => reject(new Error("oauth timed out")));
      });
    }) as typeof fetch;

    const pending = getServiceAccountToken({
      client_email: "timeout@p.iam.gserviceaccount.com",
      private_key: KEY_PEM_A,
      project_id: "p",
    });
    while (!seenSignal) await new Promise((r) => setImmediate(r));
    assert.equal(seenSignal.aborted, false);
    mock.timers.tick(OAUTH_TIMEOUT_MS);
    await assert.rejects(pending, /oauth timed out/);
    assert.equal(seenSignal.aborted, true);
  });
});
