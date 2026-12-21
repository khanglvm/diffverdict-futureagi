# DiffVerdict

DiffVerdict is a grounded pull-request review and merge-gate agent built for Future AGI Hacks (Track 02: Engineering at enterprise scale). It inspects real unified git diffs against a repository's own `.diffverdict.json` rules, traces every agent step in Future AGI `traceAI` OpenTelemetry format, and blocks ungrounded or hallucinated review comments before they reach developers.

Live Trace and Eval Inspector: https://khanglvm.github.io/diffverdict-futureagi/

## How the agent avoids hallucinating

LLM code reviewers often cite line numbers that do not exist in a diff, invent code snippets, or complain about files the pull request never touched. DiffVerdict separates finding generation from finding emission with a strict citation-and-faithfulness guardrail (`src/evaluator.mjs`). Every candidate finding must match an actual changed file in the diff, an added line number parsed from the unified hunk headers, and a verbatim substring from that exact line, stamped with a SHA-256 evidence hash. Any claim that fails verification is assigned a faithfulness score of `0.0`, pruned from the verdict, and logged as a `hallucination_blocked` event on the guardrail span. Verified findings below the team's confidence threshold (`0.80`) escalate to `NEEDS_HUMAN` instead of bluffing an approval or false rejection.

## Future AGI tracing and evaluation results

DiffVerdict records every run as a 6-span OpenTelemetry trace (`traces/full-run-trace.json`) using `fi.span.kind` values (`AGENT`, `TOOL`, `LLM`, `GUARDRAIL`, `EVALUATOR`) and ships OTLP/HTTP traces to Future AGI automatically when `FI_API_KEY` and `FI_SECRET_KEY` are set in the environment.

Evaluated on a 12-PR benchmark (`benchmarks/eval-results.json`) mixing real team-rule violations (hardcoded secrets, SQL string interpolation, dynamic `eval`/`innerHTML`, silent empty `catch` blocks, missing unit tests) with 9 injected LLM reviewer hallucinations:

| Variant | Precision | Recall | F1 | Mean faithfulness | Leaked hallucinations | Hallucinations blocked |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline: unverified reviewer (no grounding gate) | 0.5000 | 1.0000 | 0.6667 | 0.5556 | 9 (50.0%) | 0 |
| v1: grounded reviewer before trace-caught line-drift fix | 1.0000 | 0.6667 | 0.8000 | 1.0000 | 0 (0.0%) | 12 |
| v2: DiffVerdict (fixed multi-hunk parser + grounding gate) | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 0 (0.0%) | 9 |

### One bug caught and fixed from trace and eval inspection

When we ran the first evaluation pass (`v1`), recall dropped to `0.6667` even though the rules matched the code. Inspecting the `guardrail.verify_citations_and_faithfulness` events on `PR-102`, `PR-103`, and `PR-108` showed that three genuine violations were being rejected as hallucinated line numbers whenever a hunk contained deleted (`-`) lines before the added (`+`) line. The v1 unified diff parser was incrementing `newLine` on deletions. Fixing `src/diff-parser.mjs` so only added and context lines increment `newLine` raised recall from `0.6667` to `1.0000` and F1 from `0.8000` to `1.0000` while keeping leaked hallucinations at `0.0%`.

## Agent architecture

1. `tool.parse_unified_diff` (`src/diff-parser.mjs`): parses unified git diffs into exact added-line maps per file.
2. `tool.recall_episodic_memory` (`src/memory.mjs`): loads crash-safe episodic waivers and prior run history from disk (modeled after `future-agi/omega` `FileMemoryStore`) so human-approved rule exceptions persist across runs.
3. `llm.propose_candidate_findings` (`src/agent.mjs`): runs deterministic `.diffverdict.json` rules plus an optional OpenAI-compatible LLM pass when `LLM_API_KEY` or `OPENAI_API_KEY` is configured.
4. `guardrail.verify_citations_and_faithfulness` (`src/evaluator.mjs`): checks file existence, exact added line number, and verbatim quote match, pruning ungrounded claims and escalating low-confidence findings to `NEEDS_HUMAN`.
5. `evaluator.emit_merge_verdict` (`src/agent.mjs`): emits `APPROVE`, `BLOCK`, or `NEEDS_HUMAN`, records the episode to memory, and exports the `traceAI` OpenTelemetry span tree (`src/tracer.mjs`).

## Setup and quickstart

Prerequisites: Node.js 20 or newer and Git. No external npm packages or API keys are required to run tests, the traced demo, or the 12-PR evaluation suite.

1. Clone the repository:

```bash
git clone https://github.com/khanglvm/diffverdict-futureagi.git
cd diffverdict-futureagi
```

2. Run the unit and regression test suite (5 tests covering multi-hunk line tracking, hallucination blocking, crash-safe memory waivers, human escalation, and benchmark assertions):

```bash
npm test
```

3. Run the traced single-PR demo (writes `traces/full-run-trace.json`):

```bash
npm run demo
```

4. Run the 12-PR comparison benchmark (writes `benchmarks/eval-results.json`):

```bash
npm run eval
```

5. Review live unstaged or staged git changes in any local repository:

```bash
node src/cli.mjs review --repo .
node src/cli.mjs review --repo /path/to/repo --staged
```

Optional environment variables for hosted Future AGI tracing and live LLM candidate proposals (keep keys in `.env`, never commit them):

```bash
export FI_API_KEY=...
export FI_SECRET_KEY=...
export LLM_API_KEY=...
```

## License

MIT
