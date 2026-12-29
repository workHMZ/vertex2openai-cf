# Tests

Run the repository gate before committing or deploying:

```bash
npm ci
npm run verify
```

`verify` runs `tsc --noEmit` and **335 unit tests** (64 suites) on Node's built-in test runner, enforcing **≥99% line, ≥90% branch and 100% function** coverage on Node 22.18+ (currently **100.00% lines, 96.43% branches, 100.00% functions**).

Run a single test file:

```bash
node --import ./test/support/register.mjs --test test/streaming.test.ts
```

## Live end-to-end tests

Configure `.dev.vars`, start `npm run dev`, then run in another shell:

```bash
E2E_API_KEY=your-key E2E_BASE_URL=http://localhost:8787 E2E_REQUIRE_BOTH_ROUTES=1 npm run test:e2e
```

| Environment variable | Default / purpose |
| --- | --- |
| `E2E_API_KEY` | Required adapter key |
| `E2E_BASE_URL` | `http://localhost:8787` (or a deployed Worker URL) |
| `E2E_REQUIRE_BOTH_ROUTES` | `1` requires both Express and service-account credentials |
| `E2E_MODEL` | `gemini-3.8-flash` |
| `E2E_IMAGE_MODEL` | `gemini-3.1-flash-lite-image` |
| `E2E_SKIP_IMAGES` | `1` skips billable image generation |

## Gemini 4 checks with an existing gcloud login

With Node 22.18+ and an authenticated `gcloud` CLI:

```bash
npm run test:helium:gcloud
npm run test:neon:gcloud
npm run test:hydrogen:gcloud
npm run test:carbon:gcloud
npm run test:argon:gcloud
```

Each command runs 14 live converter scenarios against `global` native `GenerateContent` and OpenAI-compatible endpoints using the active `gcloud` project (or `GCP_PROJECT_ID`; override model via `VERTEX_TEST_MODEL`).

## CPU benchmark

`npm run bench` measures median local CPU across text, 40-turn tool history, and 1K/2K image streams using synthetic 4 KB chunks. See [validation results](../docs/testing.md).
