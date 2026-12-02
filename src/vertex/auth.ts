// ============================================================
// Service Account JWT authentication via Web Crypto API
// ============================================================

export interface ServiceAccountInfo {
  client_email: string;
  private_key: string;
  project_id: string;
}

export const OAUTH_TIMEOUT_MS = 15_000;

/** Cached tokens: `${client_email}:${sha256(private_key)}` → { token, expiresAt } */
const tokenCache = new Map<
  string,
  { token: string; expiresAt: number }
>();

/** Singleflight refreshes keyed identically to `tokenCache`. */
const inflight = new Map<string, Promise<string>>();

async function cacheKeyFor(
  sa: Pick<ServiceAccountInfo, "client_email" | "private_key">
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(sa.private_key)
  );
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return `${sa.client_email}:${hex}`;
}

/**
 * Evict a cached Service Account access token (e.g. after an upstream 401).
 */
export async function evictServiceAccountToken(
  sa: Pick<ServiceAccountInfo, "client_email" | "private_key">
): Promise<void> {
  const key = await cacheKeyFor(sa);
  tokenCache.delete(key);
}

/**
 * Get an OAuth2 access token for a Service Account using JWT assertion.
 * Uses Web Crypto API for RSA-SHA256 signing (compatible with CF Workers).
 */
export async function getServiceAccountToken(
  sa: ServiceAccountInfo
): Promise<string> {
  const key = await cacheKeyFor(sa);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.token;
  }

  const existing = inflight.get(key);
  if (existing) return existing;

  const pending = refreshServiceAccountToken(sa, key).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, pending);
  return pending;
}

async function refreshServiceAccountToken(
  sa: ServiceAccountInfo,
  cacheKey: string
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: sa.client_email,
    sub: sa.client_email,
    aud: "https://oauth2.googleapis.com/token",
    scope: "https://www.googleapis.com/auth/cloud-platform",
    iat: now,
    exp: now + 3600,
  };

  // Base64url encode header and claims
  const headerB64 = base64urlEncode(JSON.stringify(header));
  const claimsB64 = base64urlEncode(JSON.stringify(claims));
  const signingInput = `${headerB64}.${claimsB64}`;

  // Import the private key and sign
  const privateKey = await importPrivateKey(sa.private_key);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(signingInput)
  );
  const signatureB64 = base64urlEncodeBuffer(signature);
  const jwt = `${signingInput}.${signatureB64}`;

  // Exchange JWT for access token with a bounded timeout
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), OAUTH_TIMEOUT_MS);
  let tokenResp: Response;
  try {
    tokenResp = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
      signal: abort.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!tokenResp.ok) {
    const errText = (await tokenResp.text()).slice(0, 500);
    throw new Error(
      `Failed to get SA token for ${sa.client_email}: ${tokenResp.status} ${errText}`
    );
  }

  const tokenData = (await tokenResp.json()) as {
    access_token?: unknown;
    expires_in?: unknown;
  };

  if (
    typeof tokenData.access_token !== "string" ||
    tokenData.access_token.trim() === ""
  ) {
    throw new Error("Invalid OAuth token response: missing non-empty access_token.");
  }

  if (
    typeof tokenData.expires_in !== "number" ||
    !Number.isFinite(tokenData.expires_in) ||
    tokenData.expires_in <= 0
  ) {
    throw new Error("Invalid OAuth token response: expires_in must be a positive number.");
  }

  tokenCache.set(cacheKey, {
    token: tokenData.access_token,
    expiresAt: Date.now() + tokenData.expires_in * 1000,
  });

  return tokenData.access_token;
}

/**
 * Import a PEM-encoded PKCS#8 RSA private key for use with Web Crypto API.
 */
async function importPrivateKey(pem: string): Promise<CryptoKey> {
  if (/-----BEGIN RSA PRIVATE KEY-----/.test(pem)) {
    throw new Error(
      "PKCS#1 private keys ('BEGIN RSA PRIVATE KEY') are not supported; provide a PKCS#8 key ('BEGIN PRIVATE KEY')."
    );
  }

  const pemBody = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");

  const binaryDer = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0));

  return crypto.subtle.importKey(
    "pkcs8",
    binaryDer.buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

function base64urlEncode(str: string): string {
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlEncodeBuffer(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
