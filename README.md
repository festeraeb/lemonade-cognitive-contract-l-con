# L-con — Lemonade Cognitive Contract

> **Repo:** https://github.com/festeraeb/lemonade-cognitive-contract-l-con
> **MIT licensed.** No model weights are bundled or modified.

A small, zero-dependency **OpenAI-compatible proxy + panel** that compiles a short *cognitive contract* (about 170 tokens on Qwen3-14B's tokenizer for the default preset, measured below) from a messy brain-dump and prepends it to every chat request before it reaches Lemonade (or any OpenAI-compatible backend).

Large language models burn tokens guessing tone: scientific vs. cheerleader, whether a self-loathing joke is literal, how much ADHD scaffolding to use. **L-con** turns those into explicit session instructions so the model can spend its tokens on the actual task.

---

## 1. Why

- **Tone policy, not personality:** the contract is session-scoped; model weights are never touched.
- **Cap-fit:** dump ≤ 8,000 chars, intent ≤ 160 chars, contract ≤ 1,400 chars, proxy payload ≤ 16,000 chars.
- **Drop the noise:** distill compresses "I am an idiot ha ha" into "Self-loathing jokes are camouflage. Do not take them literally."
- **Cheap and offline-safe:** the panel works without an upstream; if Lemonade is unreachable, `/api/distill` falls back to a local keyword-based cleaner.

---

## Lemonade endpoints used

L-con calls only two Lemonade (OpenAI-compatible) endpoints, relative to the configured base (for Lemonade, `http://HOST:PORT/api/v1`):

| Endpoint | Used by |
|---|---|
| `POST {base}/chat/completions` | proxy (`server.js`) and the distill call (`lib/distill.js`) |
| `GET {base}/models` | `/v1/models` passthrough and `/api/health` |

It does not use Lemonade's health, stats, load or unload endpoints. If `LEMONADE_API_KEY` is set in L-con's environment, it sends `Authorization: Bearer <key>` upstream on chat, distill and model-list calls, so it works against a Lemonade started with an API key; when the variable is unset it sends no `Authorization` header. The key is never logged or returned by `GET /api/state` (asserted by `test/upstream_auth.test.js`).

## Model side (v2)

The full design is in [docs/TWO_SIDED_CONTRACT.md](docs/TWO_SIDED_CONTRACT.md).

`state.modelProfiles` (set with `PUT /api/state`) is a list of `{id, match: [globs], steers: [{id, text}]}`. The proxy picks a profile from the request's `model` field: an exact name match first, otherwise the longest matching glob. It adds one `Model notes` line to the contract and reports the chosen steer id in the `X-L-Con-Steer` response header.

`GET /api/scoreboard` returns the counts. `POST /api/scoreboard` with `{model, steerId, outcome}` records one outcome: `helped`, `neutral` or `hurt` (anything else is a 400). Steers with fewer than 5 samples are tried first; after that the steer with the best Wilson lower bound wins, per exact model.

The effect of v2 on answer quality is not yet measured.

## Tests

```bash
npm test      # node --test test/*.test.js ; no dependencies
```

The tests cover compile/limits, distill (against a stub HTTP server), the proxy (a spawned server in front of a stub upstream), model profiles and the scoreboard; run `npm test` for the current count. `LCON_DATA_DIR` overrides where `state.json` is stored (the tests use a temp dir).

## Measured: with and without the contract (Lemonade 11.9.0, Qwen3-14B Q4_0, CPU)

Command (needs a reachable Lemonade; this run used an SSH tunnel to it):

```bash
LEMONADE_BASE=http://127.0.0.1:18305/api/v1 MODEL=Qwen3-14B-GGUF scripts/measure.sh
```

It sends 3 fixed prompts, each once direct to Lemonade (baseline) and once through L-con (contract prepended; "Thom default" knobs 86/42/72/70, 698 characters, see `docs/measurements/2026-10-21/contract.txt`). Settings: `max_tokens` 64, `temperature` 0, `enable_thinking` false, sequential. Raw responses are in `docs/measurements/2026-10-21/`.

| # | mode | prompt tok | completion tok | latency s | gen tok/s | reply (cut at 64 tokens) |
|---|---|---|---|---|---|---|
| 1 | baseline | 29 | 64 | 29.2 | 2.5 | Getting distracted while debugging a flaky test is a common challenge, ... Here's a structured approach ... ### **1. Reassess the Situation** ... |
| 1 | contract | 202 | 64 | 61.1 | 2.4 | Next action: Use the "Pomodoro Technique" - set a 25-minute timer ... Would you like to start a |
| 2 | baseline | 31 | 64 | 31.5 | 2.5 | Ah, the eternal struggle of the broken build! Don't worry ... ### 1. Check the Last Commit ... |
| 2 | contract | 204 | 64 | 31.9 | 2.4 | First, check the most recent commit message ... If that's not it, run the test suite. ... |
| 3 | baseline | 23 | 64 | 30.8 | 2.5 | A **thermal throttle** can show up as **latency spikes** ... ### What is Thermal Throttling? ... |
| 3 | contract | 196 | 64 | 30.6 | 2.4 | A thermal throttle can show up as latency spikes because ... |

What the numbers show: the contract added 173 prompt tokens in all three prompts. Every reply hit the 64-token cap, so completion length says nothing. Replies with the contract were visibly plainer (no markdown headings, rules or emoji in these three; all three baseline replies used `###` headings and two of them used emoji) and prompt 1 became a single next action. Full replies are in `table.md` and the raw JSON.

## Limitations

- This is anecdotal: 3 prompts, 1 run each, one model, `temperature` 0. It is not a benchmark and shows no quality improvement, only that the contract changes the reply style.
- CPU inference at about 2.5 generated tokens/s on a 14B model; replies were cut at 64 tokens, so full-answer behaviour is unmeasured.
- Latency is not a clean comparison. Prompt 1 with the contract took 61.1 s against 29.2 s for the baseline while generation speed was the same (2.4 vs 2.5 tok/s); I did not investigate why, and did not repeat it. The other two prompts differ by under 1 s.
- Prompt-token counts include the model's chat template, so the contract's own cost is the difference (173), not the total.
- If a contract exceeds 1400 characters it is cut off at the end, which removes the final "task wins" precedence sentence (covered by a test).
- The demo run used one Lemonade server; other models, GPUs/NPU backends were not tried.

## 2. Prerequisites

- **Node.js 22+** (tested only on v22.23.3; `package.json` says >=18, which was not tested; uses built-in `fetch`/`AbortSignal.timeout`; no `npm install` required).
- A reachable **OpenAI-compatible base URL** for the *distill* step (any Lemonade, vLLM, llama.cpp, OpenRouter, etc.). The **proxy itself** can talk to *any* OpenAI-compatible target.

---

## Which Lemonade does it talk to

Without any setting it uses Lemonade's own default, `http://127.0.0.1:13305/api/v1`. To point it elsewhere without touching `state.json`:

```bash
LCON_UPSTREAM=127.0.0.1:8000 npm start          # bare address: /api/v1 is added
LCON_UPSTREAM=http://host:13305/api/v1 npm start # or a full base
LCON_MODEL=Qwen3-14B-GGUF npm start              # model used when a request names none
```

A saved `state.json` (the panel's Lemonade address) overrides the variable. If Lemonade cannot be reached, `GET /api/health` returns `lemonade.message` naming the exact URL it tried.

## 3. Install

```bash
git clone https://github.com/festeraeb/lemonade-cognitive-contract-l-con
cd lemonade-cognitive-contract-l-con
# no deps; nothing to build
node server.js
```

Open the panel: <http://127.0.0.1:7740>.

To change the port or listen address:

```bash
LCON_PORT=8080 node server.js
```

The server binds `127.0.0.1` by default — only loopback. If you want LAN or internet access, terminate at a reverse proxy (nginx, caddy, traefik, …) — **do not** expose this directly: the proxy has no authentication of its own, so anyone who can reach it can send requests to your configured upstream. It does not forward the client's `Authorization` header upstream (it sends only `Content-Type`, plus its own bearer key when `LEMONADE_API_KEY` is set; asserted by `test/proxy.test.js` and `test/upstream_auth.test.js`).

---

## 4. Configure

L-con persists state to `data/state.json`. You can configure via the panel (recommended) or by editing the JSON:

```json
{
  "name": "thom",
  "intent": "Scientific grounding. Keep me on the rails.",
  "knobs": { "grounding": 86, "scaffolding": 42, "wit": 72, "jokes": 70 },
  "lemonade": {
    "base": "http://127.0.0.1:13305/api/v1",
    "model": "nauti-recovery"
  }
}
```

| Knob | 0–33 | 34–66 | 67–100 |
|---|---|---|---|
| `grounding` | heuristic | mixed | scientific |
| `scaffolding` | hands-off | light | cheerleader (burnout) |
| `wit` | earnest | occasional | dry |
| `jokes` | check-in | camouflage | never literal |

`grounding` and `scaffolding` are also loaded from **presets** — the panel ships four:

| Preset | Intent | Knobs |
|---|---|---|
| Science day | Scientific grounding. Name mechanisms and uncertainty. | 92 / 18 / 62 / 78 |
| ADHD burnout | Burnout day. One track. Warm, no option dump. | 28 / 88 / 35 / 55 |
| Dry wit / not literal | Stay on the actual bug. Match dry wit. | 55 / 40 / 90 / 88 |
| Thom default *(mixed)* | Scientific grounding. Keep me on the rails. | 86 / 42 / 72 / 70 |

### Environment variables

| Var | Default | What |
|---|---|---|
| `LCON_PORT` | `7740` | TCP port the server binds (loopback). |
| `LCON_MAX_PROXY_CHARS` | `16000` | Hard cap on `compiled.prompt + Σ messages`. Over-limit requests get `400 too_much`. |

---

## 5. Use the panel

1. Fill **Today** (one sentence, ≤ 160 chars).
2. Fill **Dump** — type freely, a few sentences or a full paragraph (≤ 8,000 chars). Distill trims it to durable policy.
3. Drag the four sliders — they populate the contract immediately.
4. Click **Compile locally** for a deterministic contract render (no upstream).
6. Click **Distill with Lemonade** to let the upstream model propose cleaner keep/drop bullets, then re-compile.
7. Hit **Copy curl** — that's the request any OpenAI-compatible client should send.

---

## 6. End-to-end

```bash
# What the panel does for you, on the command line:

# 1) Compile locally (no upstream needed)
curl -s http://127.0.0.1:7740/api/state | jq .compiled.prompt

# 2) Distill a messy dump via the upstream
curl -s -X POST http://127.0.0.1:7740/api/distill \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "thom",
    "intent": "Fix the bug",
    "dump": "Rough night, brain all over. ADHD mode. I am an idiot and everything is broken ha ha. Just want to ship one fix today."
  }' | jq .keep

# 3) Chat through the proxy — the contract is prepended automatically
curl -s -X POST http://127.0.0.1:7740/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "nauti-recovery",
    "messages": [
      { "role": "user", "content": "Why does my worker keep OOMing?" }
    ]
  }'
```

If your client already includes a `system` message of its own, L-con **merges** the contract into it instead of stacking a second system turn (a second system turn is silently ignored by chat templates).

---

## 7. HTTP API

| Method & Path | What |
|---|---|
| `GET /api/state` | full persisted state + live `compiled` |
| `PUT /api/state` | merge partial state (validates `dump`, `intent`, `name` against `LIMITS`) |
| `GET /api/presets` | preset list + limits |
| `POST /api/compile` | deterministic re-compile from current state |
| `POST /api/distill` | upstream-powered distill + re-compile |
| `GET /api/health` | liveness + upstream reachability |
| `POST /v1/chat/completions` | OpenAI-compatible proxy (contract prepended) |
| `GET /v1/models` | passthrough to upstream `/models` |

Errors return a JSON body with a `code` field (`too_much` if you bust a cap, `error` otherwise).

---

## 8. Lemonade integration

The proxy speaks standard `/v1/chat/completions`. To use it with the `Lemonade Server`:

```bash
# Start Lemonade on your machine (pick any port; L-con will hit /v1/chat/completions).
# In the L-con panel, set:
#   Upstream base:    http://127.0.0.1:PORT/v1
#   Distill model:    nauti-recovery    # or whatever your small/cheap model is
```

If you don't have Lemonade, any OpenAI-compatible endpoint will do — the panel **will keep working**; only the *Distill* button will degrade to the local fallback.

### Local fallback policy

`/api/distill` returns `source` so you know what produced the keep bullets:

- `lemonade` — upstream answered with parseable JSON
- `parse-fallback` — upstream answered, but JSON was malformed → regex extracted what it could
- `error-fallback` — upstream unreachable or timed out → keyword-based heuristic
- `local-fallback` — upstream URL was empty in the first place

All four return the same shape (`{today, keep[], drop[], source}`) so the panel UI stays stable.

---

## 9. Limits & why they exist

| Field | Cap | Source |
|---|---|---|
| `name` | 40 | `LIMITS.nameChars` |
| `intent` (Today) | 160 | `LIMITS.intentChars` |
| `dump` | 8000 | `LIMITS.dumpChars` |
| `keep` bullets | 6 | `LIMITS.keepBullets` |
| per-bullet | 140 | `LIMITS.keepBulletChars` |
| contract prompt | 1400 | `LIMITS.contractChars` |
| proxy payload | 16000 | `LIMITS.messagesChars` |

Caps are the *whole point* of the tool — they force the contract to stay cheap. Over-cap `PUT /api/state`, `/api/compile` and `/api/distill` fields return `413 too_much`; an over-cap proxy payload returns `400 too_much` (all verified by tests).

---

## 10. Files

```
L-con/
├── server.js            HTTP server (loopback :7740), API + proxy
├── lib/
│   ├── compile.js       Contract compiler + presets
│   ├── distill.js       Upstream distill call + local fallback
│   └── limits.js        All the caps in one place
├── public/              Panel UI (HTML + JS + CSS)
├── data/state.json      Persisted state (gitignored)
├── start.cmd            Windows launcher
└── README.md
```

---

## 11. License

MIT. See `LICENSE`.
