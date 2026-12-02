// ============================================================
// POST /v1/chat/completions handler
// ============================================================

import type { Env, OpenAIRequest } from "../types";
import { jsonError } from "../auth";
import { readJsonBody, validateRequestShape } from "../validation";
import {
  dispatchToVertex,
  errorMessage,
  JSON_HEADERS,
  SSE_HEADERS,
} from "../vertex/dispatch";
import { parseModelName } from "../converters/request";
import { processOpenAIResponse, processVertexResponse } from "../converters/response";
import {
  createStreamTransformer,
  createVertexStreamTransformer,
} from "../converters/streaming";

/**
 * Handle POST /v1/chat/completions.
 */
export async function handleChatCompletions(
  request: Request,
  env: Env
): Promise<Response> {
  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.message, "invalid_request_error");
  }
  const body = parsedBody.value as OpenAIRequest;

  const shapeError = validateRequestShape(body, false);
  if (shapeError) {
    return jsonError(400, shapeError.message, "invalid_request_error", shapeError.param);
  }

  if (!body.model || typeof body.model !== "string") {
    return jsonError(400, "Missing required field: model.", "invalid_request_error");
  }
  if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
    return jsonError(400, "Missing required field: messages.", "invalid_request_error");
  }

  const modelInfo = parseModelName(body.model);
  const stream = Boolean(body.stream);
  console.log(
    JSON.stringify({
      level: "info",
      event: "chat_request",
      model: body.model,
      baseModel: modelInfo.baseModel,
      stream,
    })
  );

  const dispatched = await dispatchToVertex(
    env,
    body,
    modelInfo,
    stream,
    request.signal
  );
  if (!dispatched.ok) return dispatched.error;

  const { upstream, nativeVertex } = dispatched;

  if (stream) {
    const transformer = nativeVertex
      ? createVertexStreamTransformer(body.model, {
          includeUsage: body.stream_options?.include_usage,
        })
      : createStreamTransformer(body.model);
    return new Response(upstream.body!.pipeThrough(transformer), {
      headers: SSE_HEADERS,
    });
  }

  let data: Record<string, unknown>;
  try {
    data = (await upstream.json()) as Record<string, unknown>;
  } catch (e) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "vertex_malformed_json",
        endpoint: "/v1/chat/completions",
        error: errorMessage(e),
      })
    );
    return jsonError(
      502,
      "Malformed response from Vertex AI.",
      "server_error"
    );
  }

  const result = nativeVertex
    ? processVertexResponse(data, body.model)
    : processOpenAIResponse(data, body.model);

  return new Response(JSON.stringify(result), { headers: JSON_HEADERS });
}
