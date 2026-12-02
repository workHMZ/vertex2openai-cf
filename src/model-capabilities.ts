// ============================================================
// What a given Gemini model actually supports
// ============================================================

/**
 * Parse the family version for baseline support, then apply documented
 * model-specific restrictions. A newer version does not imply that every
 * parameter supported by an older model is still accepted.
 */
export interface ModelVersion {
  major: number;
  minor: number;
}

export interface ModelCapabilities {
  /** null for non-Gemini or unparseable ids. */
  version: ModelVersion | null;
  /** This adapter targets Gemini 3 and newer only. */
  isSupported: boolean;
  /** Generates images; thinkingConfig is omitted so upstream keeps its default minimal thinking without emitting thought draft images. */
  isImage: boolean;
  isLite: boolean;
  isPro: boolean;
  supportsThinking: boolean;
  /** Some models reject thinkingLevel: MINIMAL with a 400. */
  supportsMinimalThinkingLevel: boolean;
  /** Only some models accept thinkingLevel: XHIGH; others top out at HIGH. */
  supportsXHighThinkingLevel: boolean;
  /** Some models reject frequencyPenalty / presencePenalty. */
  supportsPenalties: boolean;
  /** False when sampling controls are ignored by the model. */
  supportsSampling: boolean;
  /** False when even an explicit candidateCount of one is unsupported. */
  supportsCandidateCount: boolean;
}

/** Gemini 2.x reached end of life in October 2026 and is not supported. */
export const MINIMUM_SUPPORTED_MAJOR = 3;

/**
 * Gemini 3 models that reject `thinkingLevel: "MINIMAL"` with HTTP 400
 * (verified against the live Vertex API, 2026-12-02; `gemini-3.8-flash-cyber`
 * per Google's allowlist model guide). These models accept LOW as their
 * minimum level, so requests for MINIMAL fall back to LOW.
 */
const NO_MINIMAL_THINKING_LEVEL = new Set([
  "gemini-3.1-pro-preview",
  "gemini-3.7-flash",
  "gemini-3.8-flash",
  "gemini-3.8-flash-cyber",
]);

/**
 * Gemini 4 Neon, Hydrogen, Carbon and Argon API restrictions documented by
 * Google Cloud: thinkingLevel rejects MINIMAL, custom sampling is ignored,
 * penalties 400, and candidateCount is fixed at 1.
 */
const GEMINI_4_RESTRICTED_MODELS = new Set([
  "gemini-4-neon",
  "gemini-4-neon-cyber-permissive",
  "gemini-4-hydrogen",
  "gemini-4-carbon",
  "gemini-4-carbon-cyber-permissive",
  "gemini-4-argon",
  "gemini-4-argon-cyber-permissive",
]);

/**
 * Models that accept `thinkingLevel: "XHIGH"` (Hydrogen verified against the
 * live API 2026-11-16, Neon 2026-12-02; the allowlisted Neon cyber-permissive
 * variant per Google's Neon guide). Everywhere else XHIGH folds down to HIGH.
 */
const XHIGH_THINKING_LEVEL = new Set([
  "gemini-4-neon",
  "gemini-4-neon-cyber-permissive",
  "gemini-4-hydrogen",
]);

/**
 * Gemini 3 models that reject non-zero `frequencyPenalty` / `presencePenalty`
 * with HTTP 400 "Penalty is not enabled for this model" (verified against the
 * live Vertex API, 2026-12-02; `gemini-3.6-flash` and `gemini-3.8-flash-cyber`
 * per Google Cloud parameter documentation). Penalty fields are dropped rather
 * than failing the request.
 *
 * Active Gemini 3 text models accept `candidateCount: 2` and `temperature` with
 * HTTP 200 on both Vertex endpoints (verified 2026-12-02), so candidateCount
 * and sampling restrictions apply only to `GEMINI_4_RESTRICTED_MODELS`.
 */
const NO_PENALTIES = new Set([
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.7-flash",
  "gemini-3.8-flash",
  "gemini-3.8-flash-cyber",
]);

const VERSION_RE = /^gemini-(\d+)(?:\.(\d+))?(?:-|$)/;
const SNAPSHOT_SUFFIX_RE = /-00\d+$/;
const segment = (id: string, word: string) =>
  new RegExp(`(^|-)${word}(-|$)`).test(id);

function normalizeModelId(baseModel: string): string {
  return baseModel.trim().toLowerCase();
}

export function parseModelVersion(baseModel: string): ModelVersion | null {
  const m = VERSION_RE.exec(normalizeModelId(baseModel));
  if (!m) return null;
  return { major: Number(m[1]), minor: m[2] ? Number(m[2]) : 0 };
}

/** True when `version` is at least major.minor. */
export function atLeast(
  version: ModelVersion | null,
  major: number,
  minor = 0
): boolean {
  if (!version) return false;
  return (
    version.major > major || (version.major === major && version.minor >= minor)
  );
}

export function getModelCapabilities(baseModel: string): ModelCapabilities {
  const normalized = normalizeModelId(baseModel);
  const lookupId = normalized.replace(SNAPSHOT_SUFFIX_RE, "");
  const version = parseModelVersion(normalized);
  const isSupported = atLeast(version, MINIMUM_SUPPORTED_MAJOR);
  const isImage = segment(lookupId, "image");
  const isGemini4Restricted = GEMINI_4_RESTRICTED_MODELS.has(lookupId);

  return {
    version,
    isSupported,
    isImage,
    isLite: segment(lookupId, "lite"),
    isPro: segment(lookupId, "pro"),
    // Text Gemini 3+ models use thinkingConfig; image models omit it to keep
    // upstream's default minimal thinking and avoid thought draft images.
    supportsThinking: isSupported && !isImage,
    supportsMinimalThinkingLevel:
      !isGemini4Restricted && !NO_MINIMAL_THINKING_LEVEL.has(lookupId),
    supportsXHighThinkingLevel: XHIGH_THINKING_LEVEL.has(lookupId),
    supportsPenalties: !isGemini4Restricted && !NO_PENALTIES.has(lookupId),
    supportsSampling: !isGemini4Restricted,
    supportsCandidateCount: !isGemini4Restricted,
  };
}

export type ThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";

/**
 * OpenAI's reasoning_effort vocabulary, including the `xhigh`/`max` values
 * added alongside the Responses API. Most Gemini models top out at HIGH;
 * XHIGH is clamped down where it is not accepted.
 */
const EFFORT_TO_LEVEL: Record<string, ThinkingLevel> = {
  none: "MINIMAL",
  minimal: "MINIMAL",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  xhigh: "XHIGH",
  max: "XHIGH",
};

/**
 * Map reasoning_effort onto a thinkingLevel the model will accept.
 * Returns undefined when the caller asked for nothing recognisable.
 */
export function resolveThinkingLevel(
  effort: string | undefined,
  caps: ModelCapabilities
): ThinkingLevel | undefined {
  if (typeof effort !== "string" || !effort) return undefined;
  const level = EFFORT_TO_LEVEL[effort.toLowerCase()];
  if (!level) return undefined;
  return clampThinkingLevel(level, caps);
}

/**
 * Downgrade MINIMAL to LOW and XHIGH to HIGH on models that reject them,
 * rather than 400ing.
 */
export function clampThinkingLevel(
  level: ThinkingLevel,
  caps: ModelCapabilities
): ThinkingLevel {
  if (level === "MINIMAL" && !caps.supportsMinimalThinkingLevel) return "LOW";
  if (level === "XHIGH" && !caps.supportsXHighThinkingLevel) return "HIGH";
  return level;
}

/** Message shown when a caller asks for a model this adapter no longer serves. */
export function unsupportedModelMessage(baseModel: string): string {
  const version = parseModelVersion(baseModel);
  if (version && version.major < MINIMUM_SUPPORTED_MAJOR) {
    return `Model '${baseModel}' is from the Gemini ${version.major}.x family, which reached end of life and is no longer supported. Use Gemini 3 and 4 models — see GET /v1/models.`;
  }
  return `Unrecognised model '${baseModel}'. This adapter serves Gemini 3 and 4 models — see GET /v1/models.`;
}
