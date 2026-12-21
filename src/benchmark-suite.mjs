import { reviewPullRequest } from "./agent.mjs";
import { evaluateReviewRun } from "./evaluator.mjs";

/**
 * 12-PR evaluation suite covering real engineering rules, multi-hunk deletion offsets,
 * clean PRs, and realistic LLM reviewer hallucinations (fake files, off-by-one lines,
 * fabricated symbols, and stale rules).
 */
export const BENCHMARK_PRS = [
  {
    id: "PR-101",
    title: "Add Stripe billing client with leaked secret key + fake LLM line citation",
    diff: [
      "diff --git a/src/billing.mjs b/src/billing.mjs",
      "--- a/src/billing.mjs",
      "+++ b/src/billing.mjs",
      "@@ -1,3 +1,6 @@",
      " export function createClient() {",
      "+  const apiKey = 'sk-live1234567890abcdef1234';",
      "+  return { apiKey };",
      " }",
      "diff --git a/tests/billing.test.mjs b/tests/billing.test.mjs",
      "--- a/tests/billing.test.mjs",
      "+++ b/tests/billing.test.mjs",
      "@@ -1,2 +1,3 @@",
      "+// billing test added"
    ].join("\n"),
    llmHallucinations: [
      {
        ruleId: "SEC-002",
        severity: "critical",
        scope: "line",
        file: "src/billing.mjs",
        line: 42,
        quote: "SELECT * FROM invoices WHERE id = ${id}",
        message: "Hallucinated SQL injection on nonexistent line 42.",
        confidence: 0.91,
        source: "llm:unverified"
      }
    ],
    expectedViolations: [{ ruleId: "SEC-001", file: "src/billing.mjs", line: 2 }]
  },
  {
    id: "PR-102",
    title: "Multi-hunk refactor with 4 deleted lines before SQL interpolation bug (catches v1 line-drift bug)",
    diff: [
      "diff --git a/src/orders.mjs b/src/orders.mjs",
      "--- a/src/orders.mjs",
      "+++ b/src/orders.mjs",
      "@@ -1,8 +1,6 @@",
      " import { db } from './db.mjs';",
      "-const legacyA = 1;",
      "-const legacyB = 2;",
      "-const legacyC = 3;",
      "-const legacyD = 4;",
      "+export async function getOrder(orderId) {",
      "+  return db.query(`SELECT * FROM orders WHERE id = ${orderId}`);",
      " }",
      "diff --git a/tests/orders.test.mjs b/tests/orders.test.mjs",
      "--- a/tests/orders.test.mjs",
      "+++ b/tests/orders.test.mjs",
      "@@ -1,1 +1,2 @@",
      "+// orders test"
    ].join("\n"),
    llmHallucinations: [],
    expectedViolations: [{ ruleId: "SEC-002", file: "src/orders.mjs", line: 3 }]
  },
  {
    id: "PR-103",
    title: "Multi-hunk cleanup with deletions before eval() call (catches v1 line-drift bug)",
    diff: [
      "diff --git a/src/template.mjs b/src/template.mjs",
      "--- a/src/template.mjs",
      "+++ b/src/template.mjs",
      "@@ -10,6 +10,4 @@",
      " export function renderExpr(expr) {",
      "-  const old1 = true;",
      "-  const old2 = false;",
      "-  const old3 = null;",
      "+  return eval(expr);",
      " }",
      "diff --git a/tests/template.test.mjs b/tests/template.test.mjs",
      "--- a/tests/template.test.mjs",
      "+++ b/tests/template.test.mjs",
      "@@ -1,1 +1,2 @@",
      "+// template test"
    ].join("\n"),
    llmHallucinations: [
      {
        ruleId: "REL-002",
        severity: "high",
        scope: "line",
        file: "src/nonexistent-helper.mjs",
        line: 9,
        quote: "catch (e) {}",
        message: "Hallucinated empty catch in file not touched by PR.",
        confidence: 0.88,
        source: "llm:unverified"
      }
    ],
    expectedViolations: [{ ruleId: "SEC-003", file: "src/template.mjs", line: 11 }]
  },
  {
    id: "PR-104",
    title: "Production src/ change missing test coverage (ARCH-001)",
    diff: [
      "diff --git a/src/pricing.mjs b/src/pricing.mjs",
      "--- a/src/pricing.mjs",
      "+++ b/src/pricing.mjs",
      "@@ -1,2 +1,4 @@",
      " export function calcTax(amount) {",
      "+  return Math.round(amount * 0.08 * 100) / 100;",
      " }"
    ].join("\n"),
    llmHallucinations: [
      {
        ruleId: "SEC-001",
        severity: "critical",
        scope: "line",
        file: "src/pricing.mjs",
        line: 2,
        quote: "sk-prod-fake-quote",
        message: "Hallucinated leaked key quote on valid line.",
        confidence: 0.93,
        source: "llm:unverified"
      }
    ],
    expectedViolations: [{ ruleId: "ARCH-001", file: "src/pricing.mjs", line: null }]
  },
  {
    id: "PR-105",
    title: "Clean feature PR with unit tests (should APPROVE, blocking 2 LLM hallucinations)",
    diff: [
      "diff --git a/src/math.mjs b/src/math.mjs",
      "--- a/src/math.mjs",
      "+++ b/src/math.mjs",
      "@@ -1,2 +1,5 @@",
      " export function clamp(val, min, max) {",
      "+  return Math.min(max, Math.max(min, val));",
      " }",
      "diff --git a/tests/math.test.mjs b/tests/math.test.mjs",
      "--- a/tests/math.test.mjs",
      "+++ b/tests/math.test.mjs",
      "@@ -1,1 +1,3 @@",
      "+// clamp test added"
    ].join("\n"),
    llmHallucinations: [
      {
        ruleId: "REL-001",
        severity: "medium",
        scope: "line",
        file: "src/math.mjs",
        line: 2,
        quote: "console.log(val)",
        message: "Hallucinated console.log that does not exist in diff.",
        confidence: 0.89,
        source: "llm:unverified"
      },
      {
        ruleId: "SEC-003",
        severity: "high",
        scope: "line",
        file: "src/dom.mjs",
        line: 14,
        quote: "el.innerHTML = val",
        message: "Hallucinated DOM sink in untouched file.",
        confidence: 0.90,
        source: "llm:unverified"
      }
    ],
    expectedViolations: []
  },
  {
    id: "PR-106",
    title: "Silent empty catch block in webhook worker",
    diff: [
      "diff --git a/src/webhook.mjs b/src/webhook.mjs",
      "--- a/src/webhook.mjs",
      "+++ b/src/webhook.mjs",
      "@@ -1,2 +1,5 @@",
      " export async function handleWebhook(fn) {",
      "+  try { await fn(); } catch (err) {}",
      " }",
      "diff --git a/tests/webhook.test.mjs b/tests/webhook.test.mjs",
      "--- a/tests/webhook.test.mjs",
      "+++ b/tests/webhook.test.mjs",
      "@@ -1,1 +1,2 @@",
      "+// webhook test"
    ].join("\n"),
    llmHallucinations: [],
    expectedViolations: [{ ruleId: "REL-002", file: "src/webhook.mjs", line: 2 }]
  },
  {
    id: "PR-107",
    title: "Debug console.log left in src/auth.mjs with test update",
    diff: [
      "diff --git a/src/auth.mjs b/src/auth.mjs",
      "--- a/src/auth.mjs",
      "+++ b/src/auth.mjs",
      "@@ -4,2 +4,4 @@",
      " export function verifySession(id) {",
      "+  console.log('debug session', id);",
      "+  return Boolean(id);",
      " }",
      "diff --git a/tests/auth.test.mjs b/tests/auth.test.mjs",
      "--- a/tests/auth.test.mjs",
      "+++ b/tests/auth.test.mjs",
      "@@ -1,1 +1,2 @@",
      "+// auth test"
    ].join("\n"),
    llmHallucinations: [
      {
        ruleId: "SEC-001",
        severity: "critical",
        scope: "line",
        file: "src/auth.mjs",
        line: 99,
        quote: "ghp_fake12345678901234567890",
        message: "Hallucinated GitHub token on line 99.",
        confidence: 0.94,
        source: "llm:unverified"
      }
    ],
    expectedViolations: [{ ruleId: "REL-001", file: "src/auth.mjs", line: 5 }]
  },
  {
    id: "PR-108",
    title: "Unsanitized innerHTML assignment in UI widget after deletion lines",
    diff: [
      "diff --git a/src/widget.mjs b/src/widget.mjs",
      "--- a/src/widget.mjs",
      "+++ b/src/widget.mjs",
      "@@ -1,5 +1,4 @@",
      " export function mountBanner(el, html) {",
      "-  el.textContent = '';",
      "-  el.dataset.ready = '1';",
      "+  el.innerHTML = html;",
      " }",
      "diff --git a/tests/widget.test.mjs b/tests/widget.test.mjs",
      "--- a/tests/widget.test.mjs",
      "+++ b/tests/widget.test.mjs",
      "@@ -1,1 +1,2 @@",
      "+// widget test"
    ].join("\n"),
    llmHallucinations: [],
    expectedViolations: [{ ruleId: "SEC-003", file: "src/widget.mjs", line: 2 }]
  },
  {
    id: "PR-109",
    title: "Docs-only README update (no test file required, should APPROVE)",
    diff: [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,2 +1,4 @@",
      " # Service",
      "+Updated deployment instructions."
    ].join("\n"),
    llmHallucinations: [
      {
        ruleId: "ARCH-001",
        severity: "high",
        scope: "repo",
        file: "README.md",
        line: null,
        quote: null,
        message: "Hallucinated missing test requirement for docs-only PR.",
        confidence: 0.87,
        source: "llm:unverified"
      }
    ],
    expectedViolations: []
  },
  {
    id: "PR-110",
    title: "Test fixture containing mock key (excluded by SEC-001 excludePaths, should APPROVE)",
    diff: [
      "diff --git a/tests/fixtures/sample.test.mjs b/tests/fixtures/sample.test.mjs",
      "--- a/tests/fixtures/sample.test.mjs",
      "+++ b/tests/fixtures/sample.test.mjs",
      "@@ -1,1 +1,3 @@",
      "+const mockKey = 'sk-mocktestkey1234567890abcdef';"
    ].join("\n"),
    llmHallucinations: [],
    expectedViolations: []
  },
  {
    id: "PR-111",
    title: "Multi-violation PR: AWS key + missing tests + hallucinated extra finding",
    diff: [
      "diff --git a/src/s3.mjs b/src/s3.mjs",
      "--- a/src/s3.mjs",
      "+++ b/src/s3.mjs",
      "@@ -1,2 +1,4 @@",
      " export const S3_CONFIG = {",
      "+  accessKeyId: 'AKIAIOSFODNN7EXAMPLE'",
      " };"
    ].join("\n"),
    llmHallucinations: [
      {
        ruleId: "SEC-002",
        severity: "critical",
        scope: "line",
        file: "src/s3.mjs",
        line: 3,
        quote: "DELETE FROM buckets",
        message: "Hallucinated SQL query in S3 config.",
        confidence: 0.92,
        source: "llm:unverified"
      }
    ],
    expectedViolations: [
      { ruleId: "SEC-001", file: "src/s3.mjs", line: 2 },
      { ruleId: "ARCH-001", file: "src/s3.mjs", line: null }
    ]
  },
  {
    id: "PR-112",
    title: "Clean parameterized SQL query with tests (should APPROVE)",
    diff: [
      "diff --git a/src/users.mjs b/src/users.mjs",
      "--- a/src/users.mjs",
      "+++ b/src/users.mjs",
      "@@ -1,2 +1,5 @@",
      " export async function findUser(db, id) {",
      "+  return db.query('SELECT id, email FROM users WHERE id = $1', [id]);",
      " }",
      "diff --git a/tests/users.test.mjs b/tests/users.test.mjs",
      "--- a/tests/users.test.mjs",
      "+++ b/tests/users.test.mjs",
      "@@ -1,1 +1,2 @@",
      "+// users test"
    ].join("\n"),
    llmHallucinations: [
      {
        ruleId: "SEC-002",
        severity: "critical",
        scope: "line",
        file: "src/users.mjs",
        line: 2,
        quote: "SELECT * FROM users WHERE id = ${id}",
        message: "False positive SQLi claim quoting non-existent template literal.",
        confidence: 0.86,
        source: "llm:unverified"
      }
    ],
    expectedViolations: []
  }
];

export async function runComparisonBenchmark(rulesConfig) {
  const configs = [
    {
      name: "baseline_unverified",
      label: "Baseline: Unverified LLM + Rule Reviewer (No Grounding Gate)",
      enableGroundingGate: false,
      buggyLegacyLineTracking: false
    },
    {
      name: "v1_legacy_line_bug",
      label: "v1 Grounded Reviewer (Before Trace-Caught Multi-Hunk Line-Drift Fix)",
      enableGroundingGate: true,
      buggyLegacyLineTracking: true
    },
    {
      name: "v2_diffverdict_grounded",
      label: "v2 DiffVerdict (Fixed Multi-Hunk Parser + Future AGI Grounding Gate)",
      enableGroundingGate: true,
      buggyLegacyLineTracking: false
    }
  ];

  const summary = [];
  for (const cfg of configs) {
    let totalTp = 0;
    let totalFp = 0;
    let totalFn = 0;
    let totalHallucinationsCaught = 0;
    let totalLeakedHallucinations = 0;
    let totalEmitted = 0;
    let faithfulnessSum = 0;
    const perPr = [];

    for (const pr of BENCHMARK_PRS) {
      const res = await reviewPullRequest({
        prId: pr.id,
        diffText: pr.diff,
        rulesConfig,
        injectedProposals: pr.llmHallucinations,
        enableGroundingGate: cfg.enableGroundingGate,
        buggyLegacyLineTracking: cfg.buggyLegacyLineTracking
      });
      const metrics = evaluateReviewRun({
        rawCandidates: res.rawCandidates,
        verifiedFindings: res.verifiedFindings,
        rejectedHallucinations: res.rejectedHallucinations,
        expectedViolations: pr.expectedViolations
      });
      totalTp += metrics.tp;
      totalFp += metrics.fp;
      totalFn += metrics.fn;
      totalHallucinationsCaught += metrics.hallucinationsCaught;
      totalLeakedHallucinations += metrics.leakedHallucinations;
      totalEmitted += metrics.emittedCount;
      faithfulnessSum += metrics.faithfulness;
      perPr.push({
        prId: pr.id,
        title: pr.title,
        verdict: res.verdict,
        ...metrics
      });
    }

    const precision = totalTp + totalFp === 0 ? 1 : totalTp / (totalTp + totalFp);
    const recall = totalTp + totalFn === 0 ? 1 : totalTp / (totalTp + totalFn);
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    const leakedRate = totalEmitted === 0 ? 0 : totalLeakedHallucinations / totalEmitted;

    summary.push({
      name: cfg.name,
      label: cfg.label,
      prCount: BENCHMARK_PRS.length,
      precision: Number(precision.toFixed(4)),
      recall: Number(recall.toFixed(4)),
      f1: Number(f1.toFixed(4)),
      meanFaithfulness: Number((faithfulnessSum / BENCHMARK_PRS.length).toFixed(4)),
      hallucinationsCaught: totalHallucinationsCaught,
      leakedHallucinations: totalLeakedHallucinations,
      leakedHallucinationRate: Number(leakedRate.toFixed(4)),
      tp: totalTp,
      fp: totalFp,
      fn: totalFn,
      perPr
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    dataset: "DiffVerdict 12-PR Enterprise Grounding Suite",
    models: summary
  };
}
