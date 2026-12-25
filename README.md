# DiffVerdict

DiffVerdict is a grounded pull-request review and merge-gate agent built for Future AGI Hacks (Track 02: Engineering at enterprise scale). It parses unified git diffs with a Babel AST analyzer for JS/TS/JSX/TSX/EJS and a comment- and string-aware structural analyzer for Python, optionally runs a structured LLM review pass, verifies every finding against exact added diff lines, scores findings with `@future-agi/ai-evaluation`, and exports OpenTelemetry traces through `@traceai/fi-core`.

Live Trace and Eval Inspector: https://khanglvm.github.io/diffverdict-futureagi/

## Setup and quickstart

Prerequisites: Node.js 20 or newer, Git, and pnpm (`pnpm-lock.yaml` is committed). Without `FI_API_KEY` and `FI_SECRET_KEY`, tests, the traced demo, and the benchmark make zero outbound network calls.

1. Clone the repository and install dependencies:

```bash
git clone https://github.com/khanglvm/diffverdict-futureagi.git
cd diffverdict-futureagi
pnpm install
```

2. Run the unit and integration test suite:

```bash
npm test
```

3. Run the traced demo against `OWASP/NodeGoat@c28fd67dbc` (writes `traces/full-run-trace.json` and OTLP/JSON `traces/full-run-otlp.json`):

```bash
npm run demo
```

4. Run the 4-variant development benchmark (writes `benchmarks/eval-results.json`):

```bash
npm run eval
```

5. Review unstaged, staged, or branch git changes in any local repository (exits `1` on `BLOCK` for CI gating; pass `--memory <path>` to persist team waivers):

```bash
node src/cli.mjs review --repo .
node src/cli.mjs review --repo /path/to/repo --staged
node src/cli.mjs review --repo /path/to/repo --base main
```

## How citation grounding and Future AGI evaluation work

Code review models often cite line numbers that do not exist in a pull request, confuse deleted lines with added lines, or invent code in untouched files. DiffVerdict separates candidate finding generation from verdict emission with a verification guardrail (`src/evaluator.mjs`):

1. Every finding must reference a configured `ruleId` from `.diffverdict.json` and a file present in the parsed unified diff (`scope: "repo"` is permitted only for `require_test_file` rules).
2. Line-scoped findings must cite an added line number from the hunk headers and a verbatim quote of at least 6 characters matched on token boundaries, stamped with a 16-character SHA-256 evidence hash.
3. Each finding is also scored with `@future-agi/ai-evaluation/local` (`faithfulness` and `groundedness`) against the local diff window, and LLM JSON responses are validated with `@future-agi/ai-evaluation/local`'s `jsonSchema`. When `FI_API_KEY`, `FI_SECRET_KEY`, and `--cloud-eval` are set, DiffVerdict calls `@future-agi/ai-evaluation`'s cloud `Evaluator` (`groundedness`, `modelName: "turing_flash"`) and marks `executed: true` only when the API returns a non-null output.
4. Any proposal that fails citation verification gets a faithfulness score of `0.0`, is pruned before verdict emission or waiver matching, and is logged as a `hallucination_blocked` event on the `GUARDRAIL` span.
5. Verified findings below `humanApprovalConfidenceThreshold` (`0.80`) or runs whose verified citation faithfulness drops below `minFaithfulness` (`0.90`) escalate to `NEEDS_HUMAN`.

## Development benchmark results

We evaluated four variants on an 18-case development corpus (`benchmarks/oss-corpus.json`) drawn from 17 unique public GitHub commits across 8 repositories: 3 deliberately vulnerable training apps (`OWASP/NodeGoat`, `appsecco/dvna`, `Contrast-Security-OSS/vulnpy`) and 5 production open-source repositories (`markedjs/marked`, `honojs/hono`, `axios/axios`, `pallets/flask`, `fastify/fastify`). The corpus holds 24 ground-truth security bugs, 8 clean production diffs, and 15 synthetic hallucination probes (crafted to simulate ungrounded LLM outputs citing wrong files, deleted lines, or fabricated snippets; no live LLM API call is made during the offline benchmark). Both regex and AST variants receive equal-effort patterns for all six `SEC-*` categories, and variants are warmed up and rotated per case before timing.

| Variant | Precision | Recall | F1 | Citation faithfulness | FI local faithfulness | Leaked synthetic probes | Blocked | Median latency (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline A: regex + unverified proposals | 0.5429 | 0.7917 | 0.6441 | 0.3917 | 0.2228 | 15 (42.9%) | 0 | 0.9 |
| Baseline B: regex + grounding gate | 0.9500 | 0.7917 | 0.8636 | 1.0000 | 0.7592 | 0 (0.0%) | 15 | 0.7 |
| Baseline C: AST + hunk-level taint (no grounding gate) | 0.6154 | 1.0000 | 0.7619 | 0.4630 | 0.2531 | 15 (38.5%) | 0 | 7.8 |
| DiffVerdict v2: AST + hunk-level taint + grounding gate | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 0.6975 | 0 (0.0%) | 15 | 3.3 |

Two takeaways from this development set explain why both layers matter:

- Citation grounding alone cannot fix a regex scanner. On `OWASP/NodeGoat@c28fd67dbc`, line 25 is a real added comment (`// Insecure use of eval() to parse inputs`), so Baseline B passes line verification and emits a false positive (`precision = 0.9500`) while missing multi-line and variable-indirected SQL injection and SSRF patterns (`recall = 0.7917`).
- Lexical RAG metrics alone are brittle on punctuation-heavy source code. On `var preTax = eval(req.body.preTax);`, `@future-agi/ai-evaluation/local`'s sentence-splitting `faithfulness` returns `0.3333` on a verified line and `0.6975` overall across the 18 cases. Exact diff-line grounding handles precision on code lines while `@future-agi/ai-evaluation` provides supplementary semantic scoring.

Note that this benchmark is a development evaluation set built from single-file slices of public commits with deterministic static analysis and synthetic hallucination probes (`totalTokens = 0`). Real-world recall on arbitrary repositories depends on the configured sink list and optional LLM provider.

## Future AGI SDK integration

- `@traceai/fi-core`: initializes a `FITracerProvider` via `register()`, uses `BatchSpanProcessor` for remote HTTP export, scrubs sensitive fields with `redactPiiInValue`, and attaches validated `EvalTag.create()` definitions (`EvalName.GROUNDEDNESS` and `EvalName.FACTUAL_ACCURACY` with `model: "turing_flash"` and `{ input, output }` mappings) when `FI_API_KEY` and `FI_SECRET_KEY` are configured. When keys are absent, no eval tags are registered and no requests are sent to `api.futureagi.com`.
- `@traceai/fi-semantic-conventions`: tags spans with `FISpanKind` (`AGENT`, `TOOL`, `LLM`, `GUARDRAIL`, `EVALUATOR`) and records `gen_ai.*` token/cost attributes only when a real LLM provider runs.
- `@future-agi/ai-evaluation`: runs local `faithfulness`, `groundedness`, and `jsonSchema` checks offline and optional cloud `Evaluator` (`groundedness`, `turing_flash`) when credentials and `--cloud-eval` are provided.
- Standard OTLP export (`@opentelemetry/exporter-trace-otlp-http` and `@opentelemetry/sdk-trace-base`): captures finished `ReadableSpan` trees locally to `traces/full-run-otlp.json` and forwards spans to any `OTEL_EXPORTER_OTLP_ENDPOINT`.

## Architecture

Each review creates a root span `diffverdict.review_pr` plus 6 child spans:

1. `tool.parse_unified_diff` (`src/diff-parser.mjs`): tracks hunk line counts from `@@` headers so `--- ` and `+++ ` lines inside hunks cannot spoof file paths, and maps exact added, removed, and context line numbers.
2. `tool.recall_episodic_memory` (`src/memory.mjs`): uses an isolated empty in-memory waiver store by default, or loads atomic JSON waivers when `--memory <path>` is passed.
3. `tool.ast_static_analysis` (`src/ast-analyzer.mjs`): parses JS/TS/JSX/TSX/EJS hunks with `@babel/parser` plus local hunk-level taint tracking, alongside a comment- and string-masked structural rule pass for Python.
4. `llm.propose_candidate_findings` (`src/llm-provider.mjs`) or `tool.deterministic_review_pass` when offline: runs an optional OpenAI-compatible, Gemini (`x-goog-api-key` header), or local Ollama LLM review validated against `LLM_FINDING_SCHEMA`.
5. `guardrail.verify_citations_and_faithfulness` (`src/evaluator.mjs`): validates rule IDs, diff files, added line numbers, token-bounded quotes, and `minFaithfulness` before waiver matching.
6. `evaluator.emit_merge_verdict` (`src/agent.mjs`): emits `APPROVE`, `BLOCK`, or `NEEDS_HUMAN` and flushes span processors.

## Optional live providers and tracing

Store secrets locally in `.env` (never commit them):

```bash
# Future AGI live TraceAI streaming and optional cloud groundedness eval
export FI_API_KEY=...
export FI_SECRET_KEY=...

# Any standard OpenTelemetry OTLP/HTTP collector
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318/v1/traces

# Pluggable LLM review provider (choose one: openai, gemini, or ollama)
export LLM_PROVIDER=gemini
export GEMINI_API_KEY=...
export GEMINI_MODEL=gemini-2.5-flash

# Or local Ollama inference
export LLM_PROVIDER=ollama
export OLLAMA_HOST=http://127.0.0.1:11434
export OLLAMA_MODEL=qwen2.5-coder:7b
```

## License

MIT
