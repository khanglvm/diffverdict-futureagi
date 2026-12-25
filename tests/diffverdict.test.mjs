import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseUnifiedDiff } from "../src/diff-parser.mjs";
import { runAstStaticAnalysis } from "../src/ast-analyzer.mjs";
import { runLegacyRegexProposal } from "../src/legacy-regex.mjs";
import { runLlmReviewPass } from "../src/llm-provider.mjs";
import { loadTeamRules, reviewPullRequest } from "../src/agent.mjs";
import { BENCHMARK_PRS, runComparisonBenchmark } from "../src/benchmark-suite.mjs";
import { EpisodicMemoryStore } from "../src/memory.mjs";
import { createDefaultExperimentEvalTags, ProjectType } from "../src/tracer.mjs";

const rulesConfig = loadTeamRules(path.resolve(".diffverdict.json"));
const ossRules = { ...rulesConfig, requireTestsForSrcChanges: false };

function startJsonServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks);
        handler(req, res, rawBody);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("parseUnifiedDiff tracks exact new-file line numbers across deleted lines", () => {
  // Real Contrast-Security-OSS/vulnpy@702598b835 diff has deletions before additions
  const pr = BENCHMARK_PRS.find((p) => p.id === "OSS-06");
  const clean = parseUnifiedDiff(pr.diff);
  const py = clean.find((f) => f.newPath === "src/vulnpy/trigger/deserialization.py");
  assert.ok(py, "deserialization.py should be parsed");
  assert.equal(
    py.addedLines.get(17)?.trim(),
    "return yaml.load(user_input, Loader=yaml.UnsafeLoader)"
  );
  assert.equal(
    py.addedLines.get(23)?.trim(),
    "result = yaml.load_all(user_input, Loader=yaml.UnsafeLoader)"
  );

  // Confirm legacy bug shifts line 17 -> line 18 due to deletion line before it
  const buggy = parseUnifiedDiff(pr.diff, { buggyLegacyLineTracking: true });
  const buggyPy = buggy.find((f) => f.newPath === "src/vulnpy/trigger/deserialization.py");
  assert.equal(buggyPy.addedLines.get(17), undefined);
  assert.ok(buggyPy.addedLines.get(18)?.includes("UnsafeLoader"));
});

test("AST analyzer avoids comment false positives while catching real sinks and local taint", () => {
  // 1. Real OWASP/NodeGoat@c28fd67dbc has '// Insecure use of eval()' on line 25 + 3 real eval() on 26..28
  const nodeGoat = BENCHMARK_PRS.find((p) => p.id === "OSS-01");
  const ngFiles = parseUnifiedDiff(nodeGoat.diff);
  const ngAst = runAstStaticAnalysis(ngFiles, ossRules);
  const ngRegex = runLegacyRegexProposal(ngFiles, ossRules);

  assert.deepEqual(
    ngAst.map((f) => f.line),
    [26, 27, 28],
    "AST must flag only executable eval() lines and ignore comment line 25"
  );
  assert.ok(
    ngRegex.some((f) => f.line === 25),
    "Legacy regex should reproduce false positive on comment line 25"
  );

  // 2. Real appsecco/dvna@bf588de3bc variable-tainted SQLi + OS command injection + mathjs.eval
  const dvna = BENCHMARK_PRS.find((p) => p.id === "OSS-02");
  const dvnaAst = runAstStaticAnalysis(parseUnifiedDiff(dvna.diff), ossRules);
  assert.deepEqual(
    dvnaAst.map((f) => `${f.ruleId}:${f.line}`),
    ["SEC-002:9", "SEC-004:37", "SEC-003:195"]
  );

  // 3. Multi-line empty catch block with comment inside (missed by single-line regex)
  const multiLineCatchDiff = [
    "diff --git a/src/worker.ts b/src/worker.ts",
    "--- a/src/worker.ts",
    "+++ b/src/worker.ts",
    "@@ -1,2 +1,7 @@",
    " export async function sync(job: () => Promise<void>) {",
    "+  try {",
    "+    await job();",
    "+  } catch (err) {",
    "+    // intentionally ignored",
    "+  }",
    " }"
  ].join("\n");
  const catchFiles = parseUnifiedDiff(multiLineCatchDiff);
  const catchAst = runAstStaticAnalysis(catchFiles, ossRules);
  const catchRegex = runLegacyRegexProposal(catchFiles, ossRules);
  assert.equal(catchAst.length, 1);
  assert.equal(catchAst[0].ruleId, "REL-002");
  assert.equal(catchAst[0].line, 4);
  assert.equal(catchRegex.length, 0, "Single-line regex misses multi-line comment-only empty catch");
});

test("official @traceai/fi-core tracer builds real OTel span tree, EvalTags, and streams OTLP/HTTP", async () => {
  const received = [];
  const { server, url } = await startJsonServer((req, res, rawBody) => {
    received.push({
      method: req.method,
      url: req.url,
      contentType: req.headers["content-type"],
      bytes: rawBody.length
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const samplePr = BENCHMARK_PRS[0];
    const res = await reviewPullRequest({
      prId: samplePr.id,
      diffText: samplePr.diff,
      rulesConfig: ossRules,
      injectedProposals: samplePr.llmHallucinations,
      enableGroundingGate: true,
      projectType: ProjectType.EXPERIMENT,
      projectVersionName: "test-otlp-v2",
      otlpEndpoint: `${url}/v1/traces`
    });

    assert.equal(res.verdict, "BLOCK");
    assert.equal(res.verifiedFindings.length, 3);
    assert.equal(res.rejectedHallucinations.length, 1);
    assert.equal(res.faithfulness, 1.0);
    assert.equal(res.trace.schema, "future-agi.traceai.otel.v2");
    assert.equal(res.trace.sdk, "@traceai/fi-core@1.4.2");
    assert.equal(res.trace.eval_tags.length, 0, "Offline runs must not attach FI cloud EvalTags");
    const validatedTags = await createDefaultExperimentEvalTags();
    assert.equal(validatedTags.length, 2, "EvalTag.create() must produce 2 validated FI EvalTags");
    assert.equal(res.trace.span_count, 7);

    // Verify real OTel parent-child hierarchy
    const root = res.trace.spans.find((s) => s.name === "diffverdict.review_pr");
    const children = res.trace.spans.filter((s) => s.parent_span_id === root.span_id);
    assert.equal(children.length, 6);

    // Verify OTLP JSON export structure
    assert.equal(res.otlpTrace.resourceSpans[0].scopeSpans[0].spans.length, 7);

    // Verify real HTTP OTLP collector received exported spans
    assert.ok(received.length >= 1, "Local OTLP HTTP collector must receive exported spans");
    assert.equal(received[0].method, "POST");
    assert.equal(received[0].url, "/v1/traces");
    assert.ok(received[0].bytes > 0);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("pluggable LLM providers (OpenAI, Gemini, Ollama) parse structured findings, track tokens, and validate schema", async () => {
  const { server, url } = await startJsonServer((req, res) => {
    const findingsPayload = JSON.stringify({
      findings: [
        {
          ruleId: "SEC-003",
          severity: "high",
          scope: "line",
          file: "app/routes/contributions.js",
          line: 26,
          quote: "var preTax = eval(req.body.preTax);",
          message: "Untrusted req.body passed to eval().",
          confidence: 0.94
        },
        {
          ruleId: "SEC-001",
          severity: "critical",
          scope: "line",
          file: "app/routes/nonexistent.js",
          line: 7,
          quote: "sk-live-fake",
          message: "Hallucinated file finding.",
          confidence: 0.9
        }
      ]
    });

    res.writeHead(200, { "content-type": "application/json" });
    if (req.url.includes("/chat/completions")) {
      res.end(
        JSON.stringify({
          choices: [{ message: { content: findingsPayload } }],
          usage: { prompt_tokens: 420, completion_tokens: 95 }
        })
      );
    } else if (req.url.includes(":generateContent")) {
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: findingsPayload }] } }],
          usageMetadata: { promptTokenCount: 380, candidatesTokenCount: 88 }
        })
      );
    } else if (req.url.includes("/api/chat")) {
      res.end(
        JSON.stringify({
          message: { content: findingsPayload },
          prompt_eval_count: 350,
          eval_count: 75
        })
      );
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });

  try {
    const sampleDiff = BENCHMARK_PRS[0].diff;

    const openaiRes = await runLlmReviewPass({
      diffText: sampleDiff,
      rulesConfig: ossRules,
      llmConfig: { provider: "openai", model: "gpt-4o-mini", apiKey: "test-key", baseUrl: url }
    });
    assert.equal(openaiRes.executed, true);
    assert.equal(openaiRes.schemaValid, true);
    assert.equal(openaiRes.findings.length, 2);
    assert.equal(openaiRes.totalTokens, 515);
    assert.ok(openaiRes.estimatedCostUsd > 0);

    const geminiRes = await runLlmReviewPass({
      diffText: sampleDiff,
      rulesConfig: ossRules,
      llmConfig: { provider: "gemini", model: "gemini-2.5-flash", apiKey: "test-key", baseUrl: url }
    });
    assert.equal(geminiRes.executed, true);
    assert.equal(geminiRes.schemaValid, true);
    assert.equal(geminiRes.totalTokens, 468);

    const ollamaRes = await runLlmReviewPass({
      diffText: sampleDiff,
      rulesConfig: ossRules,
      llmConfig: { provider: "ollama", model: "qwen2.5-coder:7b", baseUrl: url }
    });
    assert.equal(ollamaRes.executed, true);
    assert.equal(ollamaRes.schemaValid, true);
    assert.equal(ollamaRes.totalTokens, 425);
    assert.equal(ollamaRes.estimatedCostUsd, 0);

    // End-to-end: LLM hallucinated finding is blocked while grounded finding passes
    const e2e = await reviewPullRequest({
      prId: "OSS-01-llm-e2e",
      diffText: sampleDiff,
      rulesConfig: ossRules,
      llmConfig: { provider: "ollama", model: "qwen2.5-coder:7b", baseUrl: url }
    });
    assert.equal(e2e.rejectedHallucinations.length, 1);
    assert.equal(e2e.rejectedHallucinations[0].file, "app/routes/nonexistent.js");
    assert.equal(e2e.llmMetrics.totalTokens, 425);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("episodic memory applies approved team waivers across runs and escalates low-confidence findings", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "diffverdict-mem-"));
  const memFile = path.join(tmpDir, "mem.json");
  const mem1 = new EpisodicMemoryStore(memFile);
  mem1.addWaiver({
    ruleId: "SEC-006",
    filePath: "app/routes/research.js",
    reason: "Approved allowlisted proxy endpoint during migration",
    approvedBy: "staff-eng"
  });

  // Reload from disk to verify crash-safe persistence
  const mem2 = new EpisodicMemoryStore(memFile);
  const ssrfPr = BENCHMARK_PRS.find((p) => p.id === "OSS-05");
  const waivedRes = await reviewPullRequest({
    prId: ssrfPr.id,
    diffText: ssrfPr.diff,
    rulesConfig: ossRules,
    memoryStore: mem2,
    injectedProposals: ssrfPr.llmHallucinations,
    enableGroundingGate: true
  });

  assert.equal(waivedRes.verdict, "APPROVE");
  assert.equal(waivedRes.waivedFindings.length, 1);
  assert.equal(waivedRes.rejectedHallucinations.length, 1);
  assert.equal(mem2.getSummary().totalEpisodes, 1);

  // Verify low-confidence grounded finding escalates to NEEDS_HUMAN on a clean PR
  const cleanPr = BENCHMARK_PRS.find((p) => p.id === "OSS-11");
  const escRes = await reviewPullRequest({
    prId: cleanPr.id,
    diffText: cleanPr.diff,
    rulesConfig: ossRules,
    injectedProposals: [
      {
        ruleId: "REL-001",
        severity: "low",
        scope: "line",
        file: "docs/demo/demo.js",
        line: 601,
        quote: "clearTimeout(checkChangeTimeout);",
        message: "Verify timer cleanup ordering on rapid worker restarts.",
        confidence: 0.65,
        source: "llm:review"
      }
    ],
    enableGroundingGate: true
  });
  assert.equal(escRes.verdict, "NEEDS_HUMAN");
  assert.equal(escRes.humanEscalations.length, 1);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("18-case development benchmark proves DiffVerdict v2 beats equal-effort regex and unverified baselines", async () => {
  const report = await runComparisonBenchmark(rulesConfig);
  const regexUnverified = report.models.find((m) => m.name === "regex_unverified");
  const regexGrounded = report.models.find((m) => m.name === "regex_grounded");
  const astUnverified = report.models.find((m) => m.name === "ast_unverified");
  const v2 = report.models.find((m) => m.name === "diffverdict_v2_full");

  assert.equal(report.repos.length, 8);
  assert.equal(v2.prCount, 18);
  assert.equal(report.corpusMetadata.uniqueCommitCount, 17);
  assert.equal(regexUnverified.leakedHallucinations, 15, "Unverified baseline must leak all 15 synthetic probes");
  assert.ok(regexGrounded.precision < v2.precision, "Legacy regex suffers comment false positive on NodeGoat");
  assert.ok(regexGrounded.recall < v2.recall, "Legacy regex misses variable-tainted multi-line bugs");
  assert.equal(astUnverified.leakedHallucinations, 15, "AST without grounding gate still leaks ungrounded proposals");
  assert.equal(v2.leakedHallucinations, 0, "DiffVerdict v2 must leak zero ungrounded proposals");
  assert.ok(v2.f1 > regexGrounded.f1 && v2.f1 > astUnverified.f1);
  assert.equal(v2.meanFaithfulness, 1.0);
  assert.ok(v2.meanFiLocalFaithfulness > astUnverified.meanFiLocalFaithfulness);
});

test("security regressions: hunk header spoof (B5), grounding gate bypasses (B3), and cache/string non-FPs (M6)", async () => {
  // B5: valid JS `++ i;` inside a hunk must NOT reset the diff parser's current file path
  const spoofDiff = [
    "diff --git a/src/handler.js b/src/handler.js",
    "--- a/src/handler.js",
    "+++ b/src/handler.js",
    "@@ -1,2 +1,4 @@",
    " function run(req) {",
    "+  ++ i;",
    "+  return eval(req.query.code);",
    " }"
  ].join("\n");
  const spoofRes = await reviewPullRequest({
    prId: "REG-B5",
    diffText: spoofDiff,
    rulesConfig: ossRules,
    enableGroundingGate: true
  });
  assert.equal(spoofRes.verdict, "BLOCK");
  assert.ok(
    spoofRes.verifiedFindings.some((f) => f.ruleId === "SEC-003" && f.file === "src/handler.js" && f.line === 3),
    "Must detect eval() inside src/handler.js despite `+++ i;` inside hunk"
  );

  // B3: fake repo-scoped SEC-001, 1-char quote, null quote, and unknown ruleId must all be blocked
  const cleanPr = BENCHMARK_PRS.find((p) => p.id === "OSS-12");
  const bypassRes = await reviewPullRequest({
    prId: "REG-B3",
    diffText: cleanPr.diff,
    rulesConfig: ossRules,
    injectedProposals: [
      { ruleId: "SEC-001", severity: "critical", scope: "repo", file: "src/totally/fake.ts", line: null, quote: null, message: "Spoofed repo-scoped critical", confidence: 0.99 },
      { ruleId: "SEC-003", severity: "high", scope: "line", file: "src/context.ts", line: 1, quote: "a", message: "1-char quote bypass", confidence: 0.99 },
      { ruleId: "FAKE-999", severity: "critical", scope: "line", file: "src/context.ts", line: 1, quote: "import", message: "Unknown ruleId", confidence: 0.99 }
    ],
    enableGroundingGate: true
  });
  assert.equal(bypassRes.verdict, "APPROVE");
  assert.equal(bypassRes.verifiedFindings.length, 0);
  assert.equal(bypassRes.rejectedHallucinations.length, 3);

  // M6: benign cache.get(`select-${id}`) and Python string literal mentioning eval( must NOT trigger false positives
  const benignDiff = [
    "diff --git a/src/cache.js b/src/cache.js",
    "--- a/src/cache.js",
    "+++ b/src/cache.js",
    "@@ -1,1 +1,3 @@",
    " export function lookup(cache, userId) {",
    "+  return cache.get(`select-${userId}`);",
    " }",
    "diff --git a/src/notes.py b/src/notes.py",
    "--- a/src/notes.py",
    "+++ b/src/notes.py",
    "@@ -1,1 +1,3 @@",
    " def help_text():",
    '+    return "do not eval(this) in production"',
    "     pass"
  ].join("\n");
  const benignRes = await reviewPullRequest({
    prId: "REG-M6",
    diffText: benignDiff,
    rulesConfig: ossRules,
    enableGroundingGate: true
  });
  assert.equal(benignRes.verdict, "APPROVE");
  assert.equal(benignRes.verifiedFindings.length, 0);
});
