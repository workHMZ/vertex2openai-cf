// ============================================================
// Credential selection, retry, and the upstream Vertex call
// ============================================================

import type { Env, OpenAIRequest, ParsedModelInfo } from "../types";
import { jsonError } from "../auth";
import {
  getCredentialSources,
  missingCredentialMessage,
  buildOpenAIEndpointUrl,
  buildExpressGenerateContentUrl,
  buildProjectGenerateContentUrl,
  buildHeaders,
  type CredentialPreference,
  type VertexClientOptions,
} from "./client";
import {
  buildOpenAICompatibleBody,
  buildVertexGenerateContentBody,
} from "../converters/request";
import {
  getModelCapabilities,
  unsupportedModelMessage,
} from "../model-capabilities";

/**
 * Upstream failures worth retrying with the next configured credential.
 * A 400 means the request itself is wrong, so another key would fail the
 * same way; 401/403/429 and 5xx are per-key or transient.
 */
const RETRYABLE_STATUSES = new Set([401, 403, 408, 429, 500, 502, 503, 504]);

/**
 * When the project is being rate limited, Vertex's OpenAI-compatible
 * endpoint can hold a streaming request with no status or headers for
 * minutes and then answer normally (measured 2026-09-24: 36 s, 143 s and
 * 184 s, all successful; a healthy stream starts in 2-4 s even at the
 * highest thinking level). Giving up early would throw away a place in that
 * queue, so this is only a last resort, well past anything observed: after
 * it, the next credential is tried, or the client gets a 504 it can retry
 * instead of waiting out its own, usually longer, timeout.
 *
 * Non-streamed requests only get headers once the whole answer exists, so
 * they are never cut off by an internal timer.
 */
export const STREAM_START_TIMEOUT_MS = 300_000;

const MAX_ERROR_BODY_BYTES = 4096;
const MAX_ERROR_CHARS = 500;
const PROJECT_PATH_RE = /projects\/[A-Za-z0-9._:-]+/g;
const SA_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.iam\.gserviceaccount\.com/gi;

export type DispatchResult =
  | { ok: true; upstream: Response; nativeVertex: boolean }
  | { ok: false; error: Response };

const clientCancelledError = (): Response =>
  jsonError(499, "Client closed request.", "invalid_request_error");

/**
 * Send an OpenAI-shaped request to Vertex AI, walking the configured
 * credentials until one succeeds. Returns the raw upstream response so the
 * caller can render it as Chat Completions or as a Response object.
 */
export async function dispatchToVertex(
  env: Env,
  body: OpenAIRequest,
  modelInfo: ParsedModelInfo,
  stream: boolean,
  clientSignal?: AbortSignal
): Promise<DispatchResult> {
  const caps = getModelCapabilities(modelInfo.baseModel);
  if (!caps.isSupported) {
    return {
      ok: false,
      error: jsonError(
        400,
        unsupportedModelMessage(modelInfo.baseModel),
        "invalid_request_error"
      ),
    };
  }

  // Omit n=1 upstream, but never silently reduce a multi-candidate request.
  if (!caps.supportsCandidateCount && body.n != null && body.n !== 1) {
    return {
      ok: false,
      error: jsonError(
        400,
        `Model '${modelInfo.baseModel}' only supports n=1.`,
        "invalid_request_error",
        "n"
      ),
    };
  }

  const preference = credentialPreference(modelInfo);
  const sources = getCredentialSources(env, preference);
  if (sources.length === 0) {
    const msg = missingCredentialMessage(preference);
    console.error(
      JSON.stringify({
        level: "error",
        event: "credential_missing",
        preference: preference ?? "any",
        message: msg,
      })
    );
    return { ok: false, error: jsonError(500, msg, "server_error") };
  }

  let lastFailure: Response | null = null;
  let cachedNativePayload: unknown;
  let cachedOpenAIPayload: unknown;

  for (const [attempt, source] of sources.entries()) {
    if (clientSignal?.aborted) {
      return { ok: false, error: clientCancelledError() };
    }

    // The OpenAI-compatible endpoint cannot express `response_modalities`, so
    // image models take the native route whichever credential is in play.
    // Build and validate the request payload before resolving Service Account
    // OAuth tokens so malformed inputs fail fast with HTTP 400.
    const nativeVertex = source.authType === "express" || caps.isImage;
    let payload: unknown;
    try {
      if (nativeVertex) {
        cachedNativePayload ??= buildVertexGenerateContentBody(body, modelInfo);
        payload = cachedNativePayload;
      } else {
        cachedOpenAIPayload ??= {
          ...buildOpenAICompatibleBody(body, modelInfo),
          stream,
        };
        payload = cachedOpenAIPayload;
      }
    } catch (e) {
      return {
        ok: false,
        error: jsonError(
          400,
          sanitizeErrorText(errorMessage(e)),
          "invalid_request_error"
        ),
      };
    }

    let creds: VertexClientOptions;
    try {
      creds = await source.resolve();
    } catch (e) {
      if (clientSignal?.aborted) {
        return { ok: false, error: clientCancelledError() };
      }
      console.error(
        JSON.stringify({
          level: "error",
          event: "credential_auth_failed",
          authType: source.authType,
          credential: source.label,
          error: errorMessage(e),
        })
      );
      lastFailure = jsonError(
        500,
        "Upstream service-account authentication failed.",
        "server_error"
      );
      continue;
    }

    const result = await callVertex(
      creds,
      nativeVertex,
      payload,
      modelInfo,
      source.label,
      stream,
      clientSignal
    );
    if (result.ok) return result;

    if (result.status === 401 && source.evict) {
      await source.evict();
    }

    lastFailure = result.error;
    if (!result.retryable || attempt === sources.length - 1) break;

    console.warn(
      JSON.stringify({
        level: "warn",
        event: "credential_retry",
        credential: source.label,
        status: result.status ?? null,
        attempt: attempt + 1,
        totalCredentials: sources.length,
      })
    );
  }

  return {
    ok: false,
    error:
      lastFailure ??
      jsonError(500, "No credential produced a response.", "server_error"),
  };
}

/**
 * `-openai` / `-openaisearch` and `[PAY]` name the OpenAI-compatible endpoint,
 * which only accepts Service Account auth. `[EXPRESS]` pins the Express path.
 * Anything else lets the configured credentials decide.
 */
function credentialPreference(
  modelInfo: ParsedModelInfo
): CredentialPreference | undefined {
  if (modelInfo.isExpress) return "express";
  if (modelInfo.isPay || modelInfo.isOpenAIDirect) return "service_account";
  return undefined;
}

type Attempt =
  | { ok: true; upstream: Response; nativeVertex: boolean }
  | { ok: false; error: Response; retryable: boolean; status?: number };

async function callVertex(
  creds: VertexClientOptions,
  nativeVertex: boolean,
  payload: unknown,
  modelInfo: ParsedModelInfo,
  label: string,
  stream: boolean,
  clientSignal?: AbortSignal
): Promise<Attempt> {
  if (clientSignal?.aborted) {
    return { ok: false, retryable: false, error: clientCancelledError() };
  }

  const url = nativeVertex
    ? creds.authType === "express"
      ? buildExpressGenerateContentUrl(creds, modelInfo.baseModel, stream)
      : buildProjectGenerateContentUrl(creds, modelInfo.baseModel, stream)
    : buildOpenAIEndpointUrl(creds, "/chat/completions");

  let resp: Response;
  let abort: AbortController | undefined;
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (stream) {
    abort = new AbortController();
    timer = setTimeout(() => {
      stalled = true;
      abort!.abort();
    }, STREAM_START_TIMEOUT_MS);
  }
  const signals: AbortSignal[] = [];
  if (clientSignal) signals.push(clientSignal);
  if (abort) signals.push(abort.signal);
  const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;

  try {
    resp = await fetch(url, {
      method: "POST",
      headers: buildHeaders(creds),
      body: JSON.stringify(payload),
      signal,
    });
  } catch (e) {
    if (clientSignal?.aborted) {
      return { ok: false, retryable: false, error: clientCancelledError() };
    }
    if (stalled) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "vertex_stream_start_timeout",
          credential: label,
          timeoutMs: STREAM_START_TIMEOUT_MS,
        })
      );
      return {
        ok: false,
        retryable: true,
        error: jsonError(
          504,
          `Vertex AI did not start responding within ${STREAM_START_TIMEOUT_MS / 1000} seconds.`,
          "server_error"
        ),
      };
    }
    // Network-level failure: another credential may reach a healthier region.
    const safeErr = sanitizeErrorText(errorMessage(e));
    console.error(
      JSON.stringify({
        level: "error",
        event: "vertex_network_error",
        credential: label,
        error: safeErr,
      })
    );
    return {
      ok: false,
      retryable: true,
      error: jsonError(
        502,
        `Error calling Vertex AI: ${safeErr}`,
        "server_error"
      ),
    };
  } finally {
    // Once the headers are in, the body streams for as long as it needs.
    if (timer !== undefined) clearTimeout(timer);
  }

  if (!resp.ok) {
    const snippet = await readErrorSnippet(resp);
    console.error(
      JSON.stringify({
        level: "error",
        event: "vertex_upstream_error",
        status: resp.status,
        credential: label,
        error: snippet,
      })
    );
    return {
      ok: false,
      status: resp.status,
      retryable: RETRYABLE_STATUSES.has(resp.status),
      error: jsonError(
        clientStatus(resp.status),
        `Vertex AI error: ${snippet}`,
        resp.status >= 500 ? "server_error" : "invalid_request_error"
      ),
    };
  }

  if (stream && !resp.body) {
    return {
      ok: false,
      retryable: true,
      error: jsonError(502, "No response body from Vertex AI.", "server_error"),
    };
  }

  return { ok: true, upstream: resp, nativeVertex };
}

/**
 * Read at most `MAX_ERROR_BODY_BYTES` from an upstream error response before
 * truncating to `MAX_ERROR_CHARS` and redacting GCP project / SA identifiers.
 */
async function readErrorSnippet(resp: Response): Promise<string> {
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = "";

  try {
    while (bytesRead < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_ERROR_BODY_BYTES - bytesRead;
      if (value.byteLength >= remaining) {
        text += decoder.decode(value.subarray(0, remaining), { stream: false });
        bytesRead += remaining;
        await reader.cancel();
        break;
      }
      bytesRead += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    if (bytesRead < MAX_ERROR_BODY_BYTES) {
      text += decoder.decode();
    }
  } catch {
    // Ignore mid-stream read errors on an already-failed response.
  }

  return sanitizeErrorText(text.slice(0, MAX_ERROR_CHARS));
}

export function sanitizeErrorText(text: string): string {
  return text
    .replace(PROJECT_PATH_RE, "projects/<redacted>")
    .replace(SA_EMAIL_RE, "<redacted-service-account>");
}

/**
 * Translate an upstream status into one the caller can act on.
 *
 * 401/403 from Vertex means *our* credentials are wrong, not the caller's —
 * passing it through would look identical to a bad adapter API_KEY and send
 * clients into a pointless token-refresh loop. Statuses outside 400-599 would
 * throw when used to build a Response.
 */
function clientStatus(status: number): number {
  if (status === 401 || status === 403) return 502;
  return status >= 400 && status <= 599 ? status : 502;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Headers every SSE response from this adapter carries. */
export const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
  "Access-Control-Allow-Origin": "*",
};

export const JSON_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
};
