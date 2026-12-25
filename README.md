# DiffVerdict

DiffVerdict is a grounded pull-request review and merge-gate agent for engineering teams, built for Future AGI Hacks (Track 02: Engineering at enterprise scale). It parses unified git diffs with a Babel AST and Python structural analyzer, optionally runs a structured LLM review pass, verifies every finding against exact diff lines and Future AGI evaluation metrics, and exports OpenTelemetry traces through `@traceai/fi-core`.

Live Trace and Eval Inspector: https://khanglvm.github.io/diffverdict-futureagi/

## Setup and quickstart

Prerequisites: Node.js 20 or newer, Git, and npm or pnpm. Tests, the traced demo, and the 18-PR open-source benchmark run completely offline with no API keys required.

1. Clone the repository and install dependencies:

```bash
git clone https://github.com/khanglvm/diffverdict-futureagi.git
cd diffverdict-futureagi
npm install
```

2. Run the unit and integration test suite (6 tests covering multi-hunk diff parsing, AST vs. comment false positives, live local OTLP HTTP export via `@traceai/fi-core`, OpenAI/Gemini/Ollama provider adapters, crash-safe episodic waivers, and the 18-PR ablation benchmark):

```bash
npm test
```

3. Run the traced demo against real commit `OWASP/NodeGoat@c28fd67dbc` (writes `traces/full-run-trace.json` and standard OTLP/JSON `traces/full-run-otlp.json`):

```bash
npm run demo
```

4. Run the 4-variant benchmark on 18 real open-source GitHub commits (writes `benchmarks/eval-results.json`):

```bash
npm run eval
```

5. Review unstaged, staged, or branch git changes in any local repository:

```bash
node src/cli.mjs review --repo .
node src/cli.mjs review --repo /path/to/repo --staged
node src/cli.mjs review --repo /path/to/repo --base main
```

## How citation grounding and Future AGI evaluation work

Code review models often cite line numbers that do not exist in a pull request, misread deleted lines as added lines, or invent code snippets in files the diff never touched. DiffVerdict separates candidate finding generation from verdict emission with a verification guardrail (`src/evaluator.mjs`) backed by `@future-agi/ai-evaluation`:

1. Every line-scoped finding must reference a changed file in the parsed unified diff, an added line number from the hunk headers, and a verbatim substring from that line, stamped with a 16-character SHA-256 evidence hash.
2. Each finding is also scored with `@future-agi/ai-evaluation/local` (`faithfulness` and `groundedness`) against the local diff window, and LLM JSON responses are validated with `@future-agi/ai-evaluation/local`'s `jsonSchema`. When `FI_API_KEY`, `FI_SECRET_KEY`, and `--cloud-eval` are set, DiffVerdict also calls `@future-agi/ai-evaluation`'s cloud `Evaluator` (`Groundedness`).
3. Any claim that fails citation verification gets a faithfulness score of `0.0`, is pruned before verdict emission or waiver matching, and is logged as a `hallucination_blocked` event on the `GUARDRAIL` span.
4. Verified findings below `.diffverdict.json`'s `humanApprovalConfidenceThreshold` (`0.80`) escalate to `NEEDS_HUMAN` instead of auto-approving or blocking.

## Open-source benchmark results

We evaluated four system variants on 18 real public GitHub commits (`benchmarks/oss-corpus.json`) across 8 open-source repositories (`OWASP/NodeGoat`, `appsecco/dvna`, `Contrast-Security-OSS/vulnpy`, `markedjs/marked`, `honojs/hono`, `axios/axios`, `pallets/flask`, and `fastify/fastify`), spanning JavaScript, TypeScript, TSX, EJS `<script>` blocks, and Python. The corpus contains 24 ground-truth security bugs (SQL injection via variable taint, OS command injection, `eval`/`exec`, DOM `innerHTML` XSS, unsafe `node-serialize`/`pickle`/`yaml.UnsafeLoader` deserialization, XML XXE `noent: true`, and SSRF), 8 clean production PRs, and 15 injected LLM hallucinations.

| Variant | Precision | Recall | F1 | Citation faithfulness | FI local faithfulness | Leaked hallucinations | Blocked | Mean latency (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline A: legacy regex + unverified LLM | 0.3333 | 0.3333 | 0.3333 | 0.2806 | 0.1343 | 15 (62.5%) | 0 | 8.7 |
| Baseline B: legacy regex + grounding gate | 0.8889 | 0.3333 | 0.4848 | 1.0000 | 0.7778 | 0 (0.0%) | 15 | 4.1 |
| Baseline C: Babel AST + dataflow (no grounding gate) | 0.6154 | 1.0000 | 0.7619 | 0.4630 | 0.2531 | 15 (38.5%) | 0 | 11.9 |
| DiffVerdict v2: AST + dataflow + Future AGI grounding gate | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 0.6975 | 0 (0.0%) | 15 | 2.4 |

Two findings from the benchmark explain why both halves of the architecture are needed:

- Grounding alone cannot fix a regex scanner. On `OWASP/NodeGoat@c28fd67dbc`, line 25 is a real added comment (`// Insecure use of eval() to parse inputs`). Because the line exists in the diff, Baseline B passes citation verification and emits a false positive (`precision = 0.8889`), while missing variable-indirected SQL injection, OS command injection, XXE, SSRF, and Python deserialization bugs (`recall = 0.3333`).
- Lexical RAG metrics alone are not enough for source code. On dot-heavy expressions such as `var preTax = eval(req.body.preTax);`, `@future-agi/ai-evaluation/local`'s sentence-splitting `faithfulness` metric scores `0.3333` on a verified finding and `0.6975` overall across the 18 commits (nearly 3x higher than `ast_unverified` at `0.2531`, and `0.0` on hallucinated quotes). Pairing it with exact AST analysis and verbatim diff-line verification keeps both false positives and leaked hallucinations at zero.

## Future AGI SDK integration

DiffVerdict uses the official Future AGI TypeScript SDKs directly:

- `@traceai/fi-core` (`1.4.2`): initializes a `FITracerProvider` via `register()` in `OBSERVE` or `EXPERIMENT` mode, attaches `EvalTag` definitions (`EvalName.GROUNDEDNESS` on `LLM` spans and `EvalName.FACTUAL_ACCURACY` on `AGENT` spans), scrubs sensitive attributes with `redactPiiInValue`, and streams traces to `https://api.futureagi.com/tracer/v1/traces` via `createSpanExporter()` when `FI_API_KEY` and `FI_SECRET_KEY` are configured.
- `@traceai/fi-semantic-conventions` (`1.3.0`): tags every span with standard `FISpanKind` values (`AGENT`, `TOOL`, `LLM`, `GUARDRAIL`, `EVALUATOR`) and GenAI token/cost keys (`gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.total_tokens`, `gen_ai.cost.total`).
- `@future-agi/ai-evaluation` (`0.2.0`): runs offline `faithfulness`, `groundedness`, and `jsonSchema` checks from `@future-agi/ai-evaluation/local` on every review, and optionally calls cloud `Evaluator` (`Groundedness`) when Future AGI credentials are provided.
- Standard OTLP export (`@opentelemetry/exporter-trace-otlp-http` and `@opentelemetry/sdk-trace-base`): captures finished `ReadableSpan` trees locally to `traces/full-run-otlp.json` and forwards live spans to any collector specified by `OTEL_EXPORTER_OTLP_ENDPOINT`.

## Architecture

Each review creates a 7-span OpenTelemetry trace under root span `diffverdict.review_pr`:

1. `tool.parse_unified_diff` (`src/diff-parser.mjs`): parses unified git diffs into exact added-line, removed-line, and context-line maps per file without advancing new-file line numbers on deletions.
2. `tool.recall_episodic_memory` (`src/memory.mjs`): loads crash-safe atomic JSON waivers and recent review episodes from disk (defaulting to `os.tmpdir()` when no store path is passed).
3. `tool.ast_static_analysis` (`src/ast-analyzer.mjs`): balances partial diff hunk boundaries and parses JavaScript, TypeScript, JSX, TSX, and EJS `<script>` blocks with `@babel/parser`, alongside a comment- and string-aware Python structural analyzer with local SQL and request-input taint tracking.
4. `llm.propose_candidate_findings` (`src/llm-provider.mjs`): runs an optional structured LLM review pass (OpenAI-compatible, Google Gemini, or Ollama local LLM), validates JSON output against `LLM_FINDING_SCHEMA`, and records token counts, estimated cost, and latency on the `LLM` span.
5. `guardrail.verify_citations_and_faithfulness` (`src/evaluator.mjs`): checks file, line, and verbatim quote grounding before applying team waivers, blocks ungrounded claims, and escalates low-confidence findings to `NEEDS_HUMAN`.
6. `evaluator.emit_merge_verdict` (`src/agent.mjs`): emits `APPROVE`, `BLOCK`, or `NEEDS_HUMAN`, records the episode to episodic memory, and flushes all OpenTelemetry span processors.

## Optional live providers and tracing

Set any of these environment variables to enable live Future AGI streaming, a custom OTLP collector, or a live LLM review pass (store secrets locally in `.env`, never commit them):

```bash
# Future AGI live TraceAI streaming and optional cloud Groundedness eval
export FI_API_KEY=...
export FI_SECRET_KEY=...

# Any standard OpenTelemetry OTLP/HTTP collector
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318/v1/traces

# Pluggable LLM review provider (choose one: openai, gemini, or ollama)
export LLM_PROVIDER=gemini
export GEMINI_API_KEY=...
export GEMINI_MODEL=gemini-2.5-flash

# Or zero-cost local Ollama inference
export LLM_PROVIDER=ollama
export OLLAMA_HOST=http://127.0.0.1:11434
export OLLAMA_MODEL=qwen2.5-coder:7b
```

## License

MIT
