// ============================================================
// POST /v1/responses handler (OpenAI Responses API)
// ============================================================

import type { Env, ResponsesRequest } from "../types";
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
import { responsesRequestToChat, chatToResponse } from "../converters/responses";
import { createResponsesStreamSink } from "../converters/responses-streaming";

/**
 * Handle POST /v1/responses.
 *
 * The request is translated into the Chat Completions shape, sent through the
 * same Vertex dispatch path, and the result is rendered back as a Response
 * object — so both wire formats share one conversion pipeline.
 */
export async function handleResponses(
  request: Request,
  env: Env
): Promise<Response> {
  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.status, parsedBody.message, "invalid_request_error");
  }
  const body = parsedBody.value as ResponsesRequest;

  const shapeError = validateRequestShape(body, true);
  if (shapeError) {
    return jsonError(400, shapeError.message, "invalid_request_error", shapeError.param);
  }

  if (!body.model || typeof body.model !== "string") {
    return jsonError(400, "Missing required field: model.", "invalid_request_error");
  }
  if (body.input == null && !body.instructions) {
    return jsonError(400, "Missing required field: input.", "invalid_request_error");
  }

  // Both ask the server to prepend stored history. This adapter keeps no
  // state, so ignoring them would silently drop the conversation so far.
  for (const field of ["previous_response_id", "conversation"] as const) {
    if (body[field] != null) {
      return jsonError(
        400,
        `'${field}' is not supported: this adapter does not store responses. Send the full conversation in 'input' instead.`,
        "invalid_request_error",
        field
      );
    }
  }

  const chatRequest = responsesRequestToChat(body);
  const modelInfo = parseModelName(body.model);
  const stream = Boolean(body.stream);
  console.log(
    JSON.stringify({
      level: "info",
      event: "responses_request",
      model: body.model,
      baseModel: modelInfo.baseModel,
      stream,
    })
  );

  const dispatched = await dispatchToVertex(
    env,
    chatRequest,
    modelInfo,
    stream,
    request.signal
  );
  if (!dispatched.ok) return dispatched.error;

  const { upstream, nativeVertex } = dispatched;

  if (stream) {
    const sink = createResponsesStreamSink(body, body.model);
    const transformer = nativeVertex
      ? createVertexStreamTransformer(body.model, sink)
      : createStreamTransformer(body.model, sink);
    const events = upstream.body!.pipeThrough(transformer);

    return new Response(events, { headers: SSE_HEADERS });
  }

  let data: Record<string, unknown>;
  try {
    data = (await upstream.json()) as Record<string, unknown>;
  } catch (e) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "vertex_malformed_json",
        endpoint: "/v1/responses",
        error: errorMessage(e),
      })
    );
    return jsonError(
      502,
      "Malformed response from Vertex AI.",
      "server_error"
    );
  }

  const completion = nativeVertex
    ? processVertexResponse(data, body.model)
    : processOpenAIResponse(data, body.model);

  return new Response(JSON.stringify(chatToResponse(completion, body)), {
    headers: JSON_HEADERS,
  });
}
