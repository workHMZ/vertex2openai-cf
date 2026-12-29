# Validation results

Latest (`v2.1.8`) and previous (`v2.1.7`, `v2.1.6`) verification records.

## v2.1.8 — 2026-12-29

- **Gate (`npm run verify`, Node `22.23.5`)**: **335/335 unit tests** (64 suites), **100.00% line**, **96.43% branch**, **100.00% function** coverage (`src/model-capabilities.ts`: 100% / 100% / 100%); `tsc --noEmit` 0 errors.
- **Dependencies**: TypeScript `7.1.2`, Wrangler `4.177.0` (`workerd` `1.20261217.1`, `miniflare` `5.20261217.1`, `undici` `8.13.1`, `compatibility_date = "2026-11-17"`), `@cloudflare/workers-types` `5.20261225.1`, Node baseline `.nvmrc` `24.24.0` / `engines.node` `^22.24.0 || ^24.24.0 || ^26.15.0` (`npm audit`: 0 vulnerabilities).
- **Bundle (`wrangler deploy --dry-run`)**: **109.39 KiB** (**24.87 KiB gzipped**).
- **Local `workerd` runtime checks (`wrangler dev`, `workerd` `1.20261217.1`)**: `GET /` HTTP 200; `GET /v1/models` HTTP 200 with 148 variants (`87` `[PAY]` including 6 `gemini-helium*`, `61` `[EXPRESS]` including 4 `gemini-helium*`); `POST /v1/chat/completions` (`gemini-helium`, `n=2`) HTTP 400 (`Model 'gemini-helium' only supports n=1.`).
- **Not run in this release environment**: live Vertex AI `npm run test:helium:gcloud` and deployed Cloudflare Worker end-to-end checks.

## v2.1.7 — 2026-12-02

- **Gate (`npm run verify`, Node `24.22.3`)**: **334/334 unit tests** (64 suites, `280 ms`), **100.00% line**, **96.43% branch**, **100.00% function** coverage; `tsc --noEmit` 0 errors.
- **Dependencies**: TypeScript `7.0.2`, Wrangler `4.170.0` (`workerd` `1.20261129.1`, `compatibility_date = "2026-11-17"`), `@cloudflare/workers-types` `5.20261201.1`, `undici` `8.14.0`, `ws` `8.23.1` (`npm audit`: 0 vulnerabilities).
- **Bundle (`wrangler deploy --dry-run`)**: **108.92 KiB** (**24.81 KiB gzipped**).

### Local CPU benchmark (`npm run bench`, Node `24.22.3`)

| Case | Before (`v2.1.6`) | `v2.1.7` | ×7 CF projection |
| --- | ---: | ---: | ---: |
| Text, native, non-streaming | 0.28 ms | 0.36 ms | 2.5 ms |
| Text, native, streaming | 0.25 ms | 0.26 ms | 1.8 ms |
| Text, OpenAI endpoint, non-streaming | 0.12 ms | 0.14 ms | 1.0 ms |
| Text, OpenAI endpoint, streaming | 0.31 ms | 0.29 ms | 2.1 ms |
| Responses API, streaming | 0.33 ms | 0.35 ms | 2.5 ms |
| 40-turn tool history (request side) | 0.30 ms | 0.27 ms | 1.9 ms |
| Image 1K (~2.9 MB base64), non-streaming | 4.32 ms | 3.66 ms | 25.6 ms (Paid) |
| Image 1K, Chat streaming | 5.14 ms | 4.50 ms | 31.5 ms (Paid) |
| Image 1K, Responses streaming | **18.34 ms** | **8.83 ms** | **61.8 ms (−51.9%, Paid)** |
| Image 2K (~11.6 MB base64), non-streaming | 18.05 ms | 18.05 ms | 126.3 ms (Paid) |

### Local `workerd` runtime checks (`wrangler dev`, Linux Node `24.22.3`)

| Check | Result | Time |
| --- | --- | ---: |
| Startup (`compatibility_date = "2026-11-17"`) | Zero errors | 4.29 s |
| `GET /` | HTTP 200 · `status: "ok"` | 22.7 ms |
| `GET /v1/models` (unauthenticated) | HTTP 401 | 10.6 ms |
| `GET /v1/models` (`bearer` lowercase auth) | HTTP 200 · 81 variants (6 `[PAY] gemini-4-neon*`) | 36.3 ms |
| `POST /v1/chat/completions` (`reasoning_effort: 123`) | HTTP 400 before SA OAuth | 125.0 ms |
| `POST /v1/chat/completions` (malformed `data:` URL) | HTTP 400 before SA OAuth | 134.7 ms |
| `POST /v1/chat/completions` (>50 MiB body) | HTTP 413 | 1.16 s |
| Client `AbortController.abort()` | Clean abort; zero uncaught errors; subsequent `GET /` HTTP 200 | 32.5 ms |

### Live Vertex AI Gemini 3 parameter probes (`global`, 2026-12-02)

| Model | `thinkingLevel: "MINIMAL"` | `frequencyPenalty: 0` | `frequencyPenalty: 0.1` | `candidateCount: 2` | `temperature: 0.5` |
| --- | --- | --- | --- | --- | --- |
| `gemini-3.8-flash` | HTTP 400 | HTTP 200 | HTTP 400 | HTTP 200 | HTTP 200 |
| `gemini-3.7-flash` | HTTP 400 | HTTP 200 | HTTP 400 | HTTP 200 | HTTP 200 |
| `gemini-3.6-flash` | HTTP 404 (inactive project; documented `MINIMAL`–`HIGH`) | HTTP 404 | HTTP 404 (documented no penalties) | HTTP 404 | HTTP 404 |
| `gemini-3.5-flash` | HTTP 200 | HTTP 200 | HTTP 200 | HTTP 200 | HTTP 200 |
| `gemini-3.5-flash-lite` | HTTP 200 | HTTP 200 | HTTP 400 | HTTP 200 | HTTP 200 |
| `gemini-3.1-flash-lite` | HTTP 200 | HTTP 200 | HTTP 200 | HTTP 200 | HTTP 200 |
| `gemini-3.1-pro-preview` | HTTP 400 | HTTP 200 | HTTP 200 | HTTP 200 | HTTP 200 |
| `gemini-3-flash-preview` | HTTP 200 | HTTP 200 | HTTP 200 | HTTP 200 | HTTP 200 |

### Live Vertex AI end-to-end checks (`global`, Linux Node `24.22.3`)

- **`npm run test:neon:gcloud` (`gemini-4-neon`)**: **14/14 passed, 0 failed** (16 HTTP requests, 0 retries, `121.12 s`: 7 native `GenerateContent` in `2.44–35.95 s`, 7 OpenAI-compatible in `1.69–22.33 s`).

| Targeted upstream check | Result | Time |
| --- | --- | ---: |
| `gemini-3.7-flash-nothinking` (`none`) + `frequency_penalty: 0` / `0.2` (native & OpenAI) | HTTP 200 · `FLASH37_OK` (4/4 requests) | 11.56 s |
| `[PAY] gemini-4-neon` truncated thought (`max_tokens: 32`, `high`) | HTTP 200 · `finish_reason: "length"` · `content` empty (no tag leak) · 7,493 chars in `reasoning_content` · Responses `incomplete` | 9.02 s |
| Search grounding usage (`gemini-3.8-flash-openaisearch` & `gemini-4-neon-search`) | HTTP 200 · OpenAI `152 >= 135` (`41 in, 193 total`) · Native `235 >= 212` (`230 in, 465 total`) | 8.84 s |
| Folded RFC 2045 base64 `data:image/png;charset=utf-8;BASE64,...` (native & OpenAI) | HTTP 200 · `RED` on both routes | 5.72 s |
| `[PAY]` top-level `thought_signature` + Responses tool replay with assistant preamble (native & OpenAI) | HTTP 200 · `PREAMBLE_REPLAY_OK` on both routes | 6.38 s |

## v2.1.6 (Gemini 4 Neon compatibility) — 2026-12-02

- **Gate (`npm run verify`)**: **296/296 unit tests**, **99.84% line**, **93.63% branch**, **100.00% function** coverage. Bundle: **84.29 KiB** (**19.74 KiB gzipped**).
- **Upstream `npm run test:neon:gcloud` (`gemini-4-neon`, `global`)**: **14/14 passed** (7 native `6.40–28.92 s`, 7 OpenAI-compatible `2.11–6.90 s`; 16 HTTP requests, 0 retries, `1 min 57 s`).

### Direct `gemini-4-neon` upstream probes (`global`)

| Probe | Result |
| --- | --- |
| No `thinkingConfig` | HTTP 200 · `NEON_OK` (default `HIGH`) |
| `thinkingLevel: "LOW"` / `"MEDIUM"` / `"HIGH"` / `"XHIGH"` | HTTP 200 · `NEON_OK` |
| `thinkingLevel: "MINIMAL"` | HTTP 400 (`THINKING_LEVEL_MINIMAL` unsupported) |
| `thinkingBudget` | HTTP 400 (`Thinking budget is not supported`) |
| `frequencyPenalty` / `presencePenalty` | HTTP 400 (`Penalty is not enabled`) |
| `temperature` / `topP` / `topK` | HTTP 200 (ignored) |
| `gemini-4-neon-cyber-permissive` | HTTP 404 outside allowlist; kept unadvertised |

### Deployed Cloudflare Worker checks (`v2.1.6`, service account, `global`)

| Check | Result | Time |
| --- | --- | ---: |
| `GET /` and `GET /v1/models` | HTTP 200 · 81 model variants (6 `[PAY] gemini-4-neon*`) | 0.14 s / 0.06 s |
| Chat `n=2` validation | HTTP 400 (`only supports n=1`) | 0.03 s |
| Chat (`[PAY] gemini-4-neon`, `reasoning_effort: "none"`, filtered penalties/sampling) | HTTP 200 · `NEON_CF_OK` · stop (44 in, 39 out, 32 reasoning) | 3.35 s |
| Chat (`[PAY] gemini-4-neon`, effort omitted) | HTTP 200 · `NEON_CF_OK` · stop (35 reasoning) | 3.05 s |
| Chat streaming (`[PAY] gemini-4-neon`, `reasoning_effort: "xhigh"`) | HTTP 200 · `NEON_CF_OK` · `[DONE]` (54 reasoning) | 1.79 s |
| Chat streaming (`[PAY] gemini-4-neon-nothinking` overriding `high`) | HTTP 200 · `NEON_CF_OK` · `[DONE]` (32 reasoning) | 2.46 s |
| Chat (`[PAY] gemini-4-neon-max` overriding `low`) | HTTP 200 · `NEON_CF_OK` · stop (35 reasoning) | 2.60 s |
| Chat (`[PAY] gemini-4-neon-openai`, `reasoning_effort: "xhigh"`) | HTTP 200 · `NEON_CF_OK` · stop (33 reasoning) | 3.71 s |
| Responses (`[PAY] gemini-4-neon`, `reasoning.effort: "minimal"`) | HTTP 200 · completed · `NEON_CF_OK` (44 in, 33 out) | 2.18 s |
| Responses streaming (`[PAY] gemini-4-neon`, `reasoning.effort: "xhigh"`) | HTTP 200 · `NEON_CF_OK` · completed (44 in, 48 out) | 2.19 s |
| Chat (`[PAY] gemini-4-neon-search`) | HTTP 200 · grounded answer · stop | 15.17 s |
