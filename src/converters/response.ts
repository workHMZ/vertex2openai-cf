// ============================================================
// Vertex AI → OpenAI response conversion (non-streaming)
// ============================================================

import type {
  OpenAIResponse,
  OpenAIChoice,
  OpenAIResponseMessage,
  OpenAIUsage,
  VertexPart,
  VertexResponse,
  VertexUsageMetadata,
} from "../types";
import { convertFunctionCallsToOpenAI } from "./tools";
import {
  mapFinishReason,
  isAbnormalToolFinishReason,
  markAbnormalToolFinish,
} from "./finish-reason";
import { readToolCallSignature } from "./thought-signature";

const THINKING_TAG = "vertex_think_tag";
const OPEN_THINK_TAG = `<${THINKING_TAG}>`;

/**
 * Extract reasoning content from thinking tags.
 * Handles both closed `<vertex_think_tag>...</vertex_think_tag>` pairs and a
 * trailing unclosed `<vertex_think_tag>` when `max_tokens` truncates mid-thought.
 * Strips only the line breaks immediately following a closing tag so leading
 * indentation on the first code line (and untagged content) is preserved.
 */
export function extractReasoningByTags(text: string): [string, string] {
  if (!text) return ["", ""];
  const closedRe = new RegExp(
    `<${THINKING_TAG}>([\\s\\S]*?)</${THINKING_TAG}>(?:\\r?\\n)*`,
    "g"
  );
  const parts: string[] = [];
  let sawTag = false;
  let remaining = text.replace(closedRe, (_full, inner: string) => {
    sawTag = true;
    parts.push(inner);
    return "";
  });

  const openIdx = remaining.indexOf(OPEN_THINK_TAG);
  if (openIdx !== -1) {
    sawTag = true;
    parts.push(remaining.slice(openIdx + OPEN_THINK_TAG.length));
    remaining = remaining.slice(0, openIdx);
  }

  if (!sawTag) return ["", text];
  return [parts.join("").trim(), remaining];
}

function isBlockedEmptyResponse(data: Record<string, unknown>): boolean {
  const pf = (data.promptFeedback ?? data.prompt_feedback) as
    | Record<string, unknown>
    | undefined;
  if (pf?.blockReason || pf?.block_reason) return true;
  return (
    Array.isArray(data.prompt_filter_results) &&
    data.prompt_filter_results.length > 0
  );
}

/**
 * Process an OpenAI-compatible JSON response from Vertex,
 * extracting reasoning tags and normalizing the format.
 */
export function processOpenAIResponse(
  data: Record<string, unknown>,
  requestModel: string
): OpenAIResponse {
  const choices = (data.choices as Record<string, unknown>[]) || [];
  const processed: OpenAIChoice[] = [];

  for (const c of choices) {
    const msg = (c.message as Record<string, unknown>) || {};
    const raw = msg.content as string | null;
    const out: OpenAIResponseMessage = {
      role: "assistant",
      content: raw ?? null,
      refusal: (msg.refusal as string | null) ?? null,
    };

    if (typeof raw === "string" && raw.length > 0) {
      const [reasoning, content] = extractReasoningByTags(raw);
      out.content = content;
      if (reasoning) out.reasoning_content = reasoning;
    }

    const toolCalls = msg.tool_calls as OpenAIResponseMessage["tool_calls"];
    const hasTools = Boolean(toolCalls && toolCalls.length > 0);
    if (toolCalls && hasTools) {
      out.tool_calls = toolCalls.map((tc) => {
        const sig = readToolCallSignature(tc);
        return sig && !tc.thought_signature
          ? { ...tc, thought_signature: sig }
          : tc;
      });
      // Gemini can emit a preamble alongside a tool call; keep it rather than
      // dropping it, but normalise "" to null the way OpenAI does.
      out.content = out.content || null;
    }

    const rawFinish =
      typeof c.finish_reason === "string" ? c.finish_reason : undefined;
    let finishReason: string;
    if (hasTools) {
      finishReason =
        rawFinish === "length" || rawFinish === "content_filter"
          ? rawFinish
          : "tool_calls";
    } else if (
      rawFinish === "stop" ||
      rawFinish === "length" ||
      rawFinish === "content_filter"
    ) {
      finishReason = rawFinish;
    } else {
      finishReason = mapFinishReason(rawFinish?.toUpperCase(), false);
    }

    const choice: OpenAIChoice = {
      index: (c.index as number) ?? 0,
      message: out,
      logprobs: null,
      finish_reason: finishReason,
    };
    if (
      !hasTools &&
      (isAbnormalToolFinishReason(rawFinish) || rawFinish === "tool_calls")
    ) {
      markAbnormalToolFinish(choice);
    }
    processed.push(choice);
  }

  if (processed.length === 0) {
    processed.push({
      index: 0,
      message: { role: "assistant", content: null, refusal: null },
      logprobs: null,
      finish_reason: isBlockedEmptyResponse(data) ? "content_filter" : "stop",
    });
  }

  const usage = normalizeUsage(
    data.usage as Record<string, unknown> | undefined
  );

  return {
    id: (data.id as string) ?? `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: (data.created as number) ?? Math.floor(Date.now() / 1000),
    model: requestModel,
    choices: processed,
    usage,
  };
}

function extractParts(parts: VertexPart[]): {
  content: string;
  reasoning: string;
} {
  const content: string[] = [];
  const reasoning: string[] = [];

  for (const part of parts) {
    if (part.text) {
      if (part.thought) {
        reasoning.push(part.text);
      } else {
        content.push(part.text);
      }
    } else if (part.inlineData?.data) {
      const mimeType = part.inlineData.mimeType || "application/octet-stream";
      content.push(`data:${mimeType};base64,${part.inlineData.data}`);
    }
  }

  return {
    content: content.join(""),
    reasoning: reasoning.join(""),
  };
}

/**
 * Process a native Vertex generateContent response into OpenAI format.
 */
export function processVertexResponse(
  data: VertexResponse,
  requestModel: string
): OpenAIResponse {
  const responseId = `chatcmpl-${Date.now()}`;
  const choices: OpenAIChoice[] = [];

  for (const [index, candidate] of (data.candidates || []).entries()) {
    const parts = candidate.content?.parts || [];
    const { content, reasoning } = extractParts(parts);
    const message: OpenAIResponseMessage = {
      role: "assistant",
      content: content || null,
      refusal: null,
    };

    if (reasoning) message.reasoning_content = reasoning;

    const toolCalls = convertFunctionCallsToOpenAI(parts, responseId, index);
    if (toolCalls.length > 0) {
      message.tool_calls = toolCalls;
      message.content = content || null;
    }

    const choice: OpenAIChoice = {
      index,
      message,
      logprobs: null,
      finish_reason: mapFinishReason(
        candidate.finishReason,
        toolCalls.length > 0
      ),
    };
    if (
      toolCalls.length === 0 &&
      isAbnormalToolFinishReason(candidate.finishReason)
    ) {
      markAbnormalToolFinish(choice);
    }
    choices.push(choice);
  }

  if (choices.length === 0) {
    // No candidates plus promptFeedback means the prompt itself was blocked.
    choices.push({
      index: 0,
      message: { role: "assistant", content: null, refusal: null },
      logprobs: null,
      finish_reason: data.promptFeedback?.blockReason ? "content_filter" : "stop",
    });
  }

  const usage = buildUsage(data.usageMetadata);

  return {
    id: responseId,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: requestModel,
    choices,
    usage,
  };
}

/**
 * Vertex reports thinking tokens and server-side tool-use prompt tokens (e.g.
 * Google Search grounding) separately: candidatesTokenCount excludes thoughts,
 * and promptTokenCount excludes toolUsePromptTokenCount, so both must be folded
 * in for prompt_tokens + completion_tokens to equal total_tokens.
 */
export function buildUsage(meta: VertexUsageMetadata | undefined): OpenAIUsage {
  const reasoning = meta?.thoughtsTokenCount ?? 0;
  const cached = meta?.cachedContentTokenCount ?? 0;
  const toolPrompt = meta?.toolUsePromptTokenCount ?? 0;
  const prompt = (meta?.promptTokenCount ?? 0) + toolPrompt;
  const completion = (meta?.candidatesTokenCount ?? 0) + reasoning;
  const rawTotal = meta?.totalTokenCount;
  const total =
    rawTotal != null && rawTotal >= prompt + completion
      ? rawTotal
      : prompt + completion;

  const usage: OpenAIUsage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
  };
  if (reasoning > 0) {
    usage.completion_tokens_details = { reasoning_tokens: reasoning };
  }
  if (cached > 0) {
    usage.prompt_tokens_details = { cached_tokens: cached };
  }
  return usage;
}

/**
 * Vertex's OpenAI-compatible endpoint reports reasoning tokens *outside*
 * completion_tokens, so prompt + completion does not reach total (and with
 * Search Grounding `toolUsePromptTokenCount`, prompt + completion_raw +
 * reasoning < total). OpenAI treats completion_tokens_details.reasoning_tokens
 * as a subset of completion_tokens, so fold them in whenever the arithmetic
 * shows reasoning has not yet been included (`prompt + completion + reasoning <= total`).
 */
export function normalizeUsage(
  raw: Record<string, unknown> | undefined
): OpenAIUsage {
  const prompt = numberAt(raw, "prompt_tokens");
  const total = numberAt(raw, "total_tokens");
  let completion = numberAt(raw, "completion_tokens");

  const details = raw?.completion_tokens_details as
    | Record<string, unknown>
    | undefined;
  const reasoning = numberAt(details, "reasoning_tokens");

  if (reasoning > 0 && prompt + completion + reasoning <= total) {
    completion += reasoning;
  }

  const usage: OpenAIUsage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
  };
  if (reasoning > 0) {
    usage.completion_tokens_details = { reasoning_tokens: reasoning };
  }

  const promptDetails = raw?.prompt_tokens_details as
    | Record<string, unknown>
    | undefined;
  const cached = numberAt(promptDetails, "cached_tokens");
  if (cached > 0) {
    usage.prompt_tokens_details = { cached_tokens: cached };
  }

  return usage;
}

function numberAt(obj: Record<string, unknown> | undefined, key: string): number {
  const value = obj?.[key];
  return typeof value === "number" ? value : 0;
}
