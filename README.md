# Vertex2OpenAI on Cloudflare Workers

**v2.1.8** — OpenAI Chat Completions and Responses adapter for Vertex AI Gemini 3 and 4 on Cloudflare Workers. Zero runtime dependencies.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/workHMZ/vertex2openai-cf)

https://github.com/user-attachments/assets/a593be8b-0c9c-46d9-9b3c-a5d5cfbb45a0

## Models

16 default models in [`src/models.json`](src/models.json) (87 service-account variants, 61 Express variants):

| Group | Model IDs |
| --- | --- |
| Gemini 4 text | `gemini-helium`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon`, `gemini-4-argon` (plus allowlisted `gemini-helium-cyber-permissive`, `gemini-4-{neon,carbon,argon}-cyber-permissive`) |
| Gemini 3 text | `gemini-3.8-flash` (plus allowlisted `gemini-3.8-flash-cyber`), `gemini-3.7-flash`, `gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3.1-pro-preview`, `gemini-3-flash-preview` |
| Gemini 3 image | `gemini-3-pro-image`, `gemini-3.1-flash-image`, `gemini-3.1-flash-lite-image` |

| Prefix / suffix | Effect |
| --- | --- |
| `[PAY] ` / `[EXPRESS] ` | Force service-account or Express credentials |
| `-openai`, `-openaisearch` | Use Vertex's OpenAI-compatible endpoint (with optional Google Search) |
| `-search` | Enable Google Search grounding |
| `-nothinking`, `-max` | Force lowest or highest supported thinking level |
| `-2k`, `-4k` | Set image generation resolution |

Optional `google/` or `publishers/google/models/` prefixes, `-001` snapshot suffixes, mixed case, and combined suffixes (`-search-max`, `-openai-nothinking`) are accepted.

## Deploy

Requires Node.js `22.24.0+`, `24.24.0+`, or `26.15.0+` (`.nvmrc` pins `24.24.0`). Enable Vertex AI and billing on your GCP project when using service accounts.

```bash
git clone https://github.com/workHMZ/vertex2openai-cf.git
cd vertex2openai-cf
npm ci
npm run verify
npx wrangler secret put API_KEY
npx wrangler secret put GOOGLE_CREDENTIALS_JSON
npx wrangler deploy --keep-vars
```

Or run `npm run deploy` for interactive setup (`VERTEX_EXPRESS_API_KEY` for Express mode).

| Setting | Purpose |
| --- | --- |
| `API_KEY` | Client bearer key for this Worker |
| `GOOGLE_CREDENTIALS_JSON` / `VERTEX_EXPRESS_API_KEY` | One or more service-account JSON objects or comma-separated Express keys |
| `GCP_PROJECT_ID`, `GCP_LOCATION`, `MODELS_CONFIG` | Optional project, region (`global`) and [model-list](src/models.json) overrides (`keep_vars = true` preserves Dashboard variables) |

## Connect

Base URL: `https://<your-worker>.<subdomain>.workers.dev/v1` · Model list: `GET /v1/models`

```bash
curl https://your-worker.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium",
    "reasoning_effort": "medium",
    "messages": [{"role": "user", "content": "Hi"}]
  }'
```

Responses API (`POST /v1/responses`): `{"model":"gemini-helium","input":"Hi","reasoning":{"effort":"medium"}}`

## Thinking

Set `reasoning_effort` (Chat Completions) or `reasoning.effort` (Responses):

| Client value | Gemini Helium | Other Gemini 4 / 3.8 & 3.7 Flash / 3.1 Pro Preview | Other Gemini 3 text models |
| --- | --- | --- | --- |
| `none`, `minimal` | `MINIMAL` | `LOW` | `MINIMAL` |
| `low` | `LOW` | `LOW` | `LOW` |
| `medium` | `MEDIUM` | `MEDIUM` | `MEDIUM` |
| `high` | `HIGH` | `HIGH` | `HIGH` |
| `xhigh`, `max` | `XHIGH` | `XHIGH` (Neon & Hydrogen) / `HIGH` (others) | `HIGH` |
| *(omitted)* | `HIGH` | `HIGH` (Neon, Hydrogen, 3.1 Pro) / `MEDIUM` (Carbon, Argon, 3.8 & 3.7 Flash) | Model default |

## Notes

- `max_tokens` (Chat) and `max_output_tokens` (Responses) cover both thinking tokens and visible output.
- `-nothinking` and `-max` override `reasoning_effort` / `reasoning.effort`.
- Keep `thought_signature` on tool-call turns; send full conversation history in Responses `input` (`previous_response_id` is not stored).
- Unsupported fields are stripped automatically: sampling controls, penalties and `n=1` on Gemini 4 (including Helium; `n != 1` returns HTTP 400), and penalties on Gemini 3.8 / 3.7 / 3.6 Flash and 3.5 Flash-Lite.
- Request bodies are capped at 50 MiB (HTTP 413).
- Workers Free allows **10 ms CPU per request**; use Workers Paid for image generation ([Cloudflare limits](https://developers.cloudflare.com/workers/platform/limits/)). Set a [GCP budget / spend cap](https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps).

## Development

```bash
npm run dev       # Local Worker (.dev.vars)
npm run verify    # Typecheck, unit tests and coverage
npm run bench     # Local CPU benchmark
```

[Tests](test/README.md) · [Validation results](docs/testing.md) · Inspired by [gzzhongqi/vertex2openai](https://github.com/gzzhongqi/vertex2openai) · [MIT License](LICENSE)
