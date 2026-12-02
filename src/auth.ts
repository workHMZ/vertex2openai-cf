// ============================================================
// API Key authentication for incoming requests to this adapter
// ============================================================

import type { Env } from "./types";

/**
 * Validate the incoming request's Authorization header against env.API_KEY.
 * Returns null on success, or a Response with 401 on failure.
 */
export async function authenticateRequest(
  request: Request,
  env: Env
): Promise<Response | null> {
  const authHeader = request.headers.get("Authorization");

  if (!authHeader) {
    return jsonError(
      401,
      "Missing API key. Include 'Authorization: Bearer YOUR_API_KEY' header."
    );
  }

  const match = /^\s*Bearer\s+(.+?)\s*$/i.exec(authHeader);
  const token = match?.[1].trim();
  if (!token) {
    return jsonError(
      401,
      "Invalid API key format. Use 'Authorization: Bearer YOUR_API_KEY'."
    );
  }

  const configuredKey = env.API_KEY?.trim();
  if (!configuredKey) {
    // Fail closed: an unset or whitespace-only secret must never mean "allow everyone".
    console.error(
      JSON.stringify({
        level: "error",
        event: "auth_config_error",
        message: "API_KEY is not configured; rejecting request.",
      })
    );
    return jsonError(500, "Server API_KEY is not configured.", "server_error");
  }

  if (!(await secureCompare(token, configuredKey))) {
    return jsonError(401, "Invalid API key.");
  }

  return null; // Auth OK
}

/**
 * Compare two secrets without leaking their contents through timing.
 * Digesting first makes the comparison independent of the input lengths,
 * which a raw timingSafeEqual would otherwise reveal.
 */
async function secureCompare(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(digestA, digestB);
}

/** Return an OpenAI-style error JSON response. */
export function jsonError(
  status: number,
  message: string,
  type = "authentication_error",
  param: string | null = null
): Response {
  return new Response(
    JSON.stringify({
      error: { message, type, code: status, param },
    }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    }
  );
}
