// ============================================================
// Vertex finishReason → OpenAI finish_reason
// ============================================================

/**
 * OpenAI clients only understand these values; anything else makes strict
 * SDKs (and schema validators) reject the response. The Vertex enum is much
 * larger, so every reason has to be folded into one of them.
 *
 * Vertex enum: FINISH_REASON_UNSPECIFIED, STOP, MAX_TOKENS, SAFETY,
 * RECITATION, OTHER, BLOCKLIST, PROHIBITED_CONTENT, SPII,
 * MALFORMED_FUNCTION_CALL, MODEL_ARMOR, IMAGE_SAFETY,
 * IMAGE_PROHIBITED_CONTENT, IMAGE_RECITATION, IMAGE_OTHER,
 * UNEXPECTED_TOOL_CALL, NO_IMAGE
 */
export type OpenAIFinishReason =
  | "stop"
  | "length"
  | "content_filter"
  | "tool_calls";

const FINISH_REASON_MAP: Record<string, OpenAIFinishReason> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  // This adapter does not follow long-decode continuation tokens. Preserve
  // the partial answer without presenting it as a completed generation.
  CONTINUATION: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  BLOCKLIST: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  SPII: "content_filter",
  MODEL_ARMOR: "content_filter",
  IMAGE_SAFETY: "content_filter",
  IMAGE_PROHIBITED_CONTENT: "content_filter",
  IMAGE_RECITATION: "content_filter",
};

const ABNORMAL_TOOL_REASONS = new Set([
  "MALFORMED_FUNCTION_CALL",
  "UNEXPECTED_TOOL_CALL",
]);

/**
 * Non-enumerable marker attached to a Chat choice when upstream aborted a tool
 * call attempt (e.g. MALFORMED_FUNCTION_CALL / UNEXPECTED_TOOL_CALL) with zero
 * tool calls. Invisible to JSON.stringify on /v1/chat/completions, while
 * letting /v1/responses surface `status: "incomplete"` rather than silently
 * succeeding with empty output.
 */
const ABNORMAL_TOOL_FINISH = Symbol("abnormalToolFinish");

export function isAbnormalToolFinishReason(
  reason: string | null | undefined
): boolean {
  return (
    typeof reason === "string" && ABNORMAL_TOOL_REASONS.has(reason.toUpperCase())
  );
}

export function markAbnormalToolFinish<T extends object>(target: T): T {
  Object.defineProperty(target, ABNORMAL_TOOL_FINISH, {
    value: true,
    enumerable: false,
  });
  return target;
}

export function hasAbnormalToolFinish(target: unknown): boolean {
  return Boolean(
    target &&
      typeof target === "object" &&
      (target as Record<symbol, unknown>)[ABNORMAL_TOOL_FINISH] === true
  );
}

/**
 * Map a Vertex finishReason to a valid OpenAI finish_reason.
 * When the candidate carried tool calls, OpenAI clients expect "tool_calls"
 * even though Vertex reports STOP. Conversely, MALFORMED_FUNCTION_CALL /
 * UNEXPECTED_TOOL_CALL without any functionCall part must NOT report
 * "tool_calls" with `tool_calls: undefined`, which breaks OpenAI agent loops.
 */
export function mapFinishReason(
  reason: string | undefined,
  hasToolCalls = false
): OpenAIFinishReason {
  if (isAbnormalToolFinishReason(reason)) {
    return hasToolCalls ? "tool_calls" : "stop";
  }

  const mapped = reason ? FINISH_REASON_MAP[reason] : undefined;

  if (hasToolCalls && (mapped === "stop" || mapped === undefined)) {
    return "tool_calls";
  }
  // FINISH_REASON_UNSPECIFIED, OTHER, IMAGE_OTHER, NO_IMAGE and any value
  // added to the Vertex enum later all land here.
  return mapped ?? "stop";
}
