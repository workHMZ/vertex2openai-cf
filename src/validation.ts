/** Validate JSON request size and shapes before converters dereference user-controlled fields. */
export const MAX_REQUEST_BODY_BYTES = 50 * 1024 * 1024;

export type BodyReadResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413; message: string };

const payloadTooLarge = (): BodyReadResult => ({
  ok: false,
  status: 413,
  message: `Request body exceeds maximum size of ${MAX_REQUEST_BODY_BYTES} bytes.`,
});

export async function readJsonBody(request: Request): Promise<BodyReadResult> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > MAX_REQUEST_BODY_BYTES) {
    return payloadTooLarge();
  }

  if (!request.body) {
    return { ok: false, status: 400, message: "Invalid JSON in request body." };
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_REQUEST_BODY_BYTES) {
        await reader.cancel();
        return payloadTooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    return { ok: false, status: 400, message: "Invalid JSON in request body." };
  }

  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, message: "Invalid JSON in request body." };
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

type ValidationError = { message: string; param: string };
const invalid = (param: string, expected: string): ValidationError => ({
  message: `Invalid '${param}': expected ${expected}.`,
  param,
});

function contentError(
  content: unknown,
  param: string,
  responses: boolean
): ValidationError | null {
  if (content == null || typeof content === "string") return null;
  if (!Array.isArray(content)) {
    return invalid(param, "a string or an array of content parts");
  }
  for (const [i, part] of content.entries()) {
    const path = `${param}[${i}]`;
    if (!isObject(part)) return invalid(path, "a content object");
    if (
      part.type === "text" ||
      (responses && (part.type === "input_text" || part.type === "output_text"))
    ) {
      if (typeof part.text !== "string") return invalid(`${path}.text`, "a string");
    } else if (part.type === "image_url" || (responses && part.type === "input_image")) {
      const image = part.image_url;
      if (
        !(responses && typeof image === "string") &&
        !(isObject(image) && typeof image.url === "string")
      ) {
        return invalid(`${path}.image_url`, "an image URL");
      }
    } else if (responses && part.type === "refusal") {
      if (typeof part.refusal !== "string") return invalid(`${path}.refusal`, "a string");
    } else {
      return invalid(`${path}.type`, "a supported text or image content type");
    }
  }
  return null;
}

export function validateRequestShape(
  body: unknown,
  responses: boolean
): ValidationError | null {
  if (!isObject(body)) return invalid("body", "a JSON object");
  if (body.stream != null && typeof body.stream !== "boolean") {
    return invalid("stream", "a boolean");
  }

  if (responses) {
    if (body.instructions != null && typeof body.instructions !== "string") {
      return invalid("instructions", "a string");
    }
    if (body.reasoning != null) {
      if (!isObject(body.reasoning)) return invalid("reasoning", "an object");
      if (body.reasoning.effort != null && typeof body.reasoning.effort !== "string") {
        return invalid("reasoning.effort", "a string");
      }
    }
    if (body.text != null) {
      if (!isObject(body.text)) return invalid("text", "an object");
      if (body.text.format != null && !isObject(body.text.format)) {
        return invalid("text.format", "an object");
      }
    }
  } else {
    if (body.reasoning_effort != null && typeof body.reasoning_effort !== "string") {
      return invalid("reasoning_effort", "a string");
    }
    if (body.response_format != null && !isObject(body.response_format)) {
      return invalid("response_format", "an object");
    }
    if (body.stream_options != null) {
      if (!isObject(body.stream_options)) {
        return invalid("stream_options", "an object");
      }
      if (
        body.stream_options.include_usage != null &&
        typeof body.stream_options.include_usage !== "boolean"
      ) {
        return invalid("stream_options.include_usage", "a boolean");
      }
    }
  }

  const field = responses ? "input" : "messages";
  const items = body[field];
  if (items != null && !(responses && typeof items === "string")) {
    if (!Array.isArray(items)) {
      return invalid(field, responses ? "a string or an array" : "an array");
    }
    for (const [i, item] of items.entries()) {
      const path = `${field}[${i}]`;
      if (!isObject(item)) return invalid(path, "an object");
      if (responses && item.type === "reasoning") continue;
      if (responses && item.type === "function_call_output") {
        if (!isNonEmptyString(item.call_id)) {
          return invalid(`${path}.call_id`, "a non-empty string");
        }
        continue;
      }
      if (responses && item.type === "function_call") {
        if (!isNonEmptyString(item.call_id)) {
          return invalid(`${path}.call_id`, "a non-empty string");
        }
        if (!isNonEmptyString(item.name) || typeof item.arguments !== "string") {
          return invalid(
            path,
            "a function call with non-empty string name and string arguments"
          );
        }
        continue;
      }
      if (
        typeof item.role !== "string" ||
        !["system", "developer", "user", "assistant", ...(responses ? [] : ["tool"])].includes(
          item.role
        )
      ) {
        return invalid(`${path}.role`, "a supported message role");
      }
      const error = contentError(item.content, `${path}.content`, responses);
      if (error) return error;
      if (item.tool_calls != null) {
        if (!Array.isArray(item.tool_calls)) return invalid(`${path}.tool_calls`, "an array");
        for (const call of item.tool_calls) {
          if (
            !isObject(call) ||
            !isObject(call.function) ||
            !isNonEmptyString(call.function.name) ||
            typeof call.function.arguments !== "string"
          ) {
            return invalid(
              `${path}.tool_calls`,
              "function calls with non-empty string name and string arguments"
            );
          }
        }
      }
    }
  }

  if (body.tools != null) {
    if (!Array.isArray(body.tools)) return invalid("tools", "an array of tool objects");
    for (const [i, tool] of body.tools.entries()) {
      const path = `tools[${i}]`;
      if (!isObject(tool)) return invalid(path, "a tool object");
      if (tool.type === "function") {
        if (responses) {
          if (!isNonEmptyString(tool.name)) {
            return invalid(`${path}.name`, "a non-empty string");
          }
        } else if (!isObject(tool.function) || !isNonEmptyString(tool.function.name)) {
          return invalid(`${path}.function.name`, "a non-empty string");
        }
      }
    }
  }

  return null;
}
