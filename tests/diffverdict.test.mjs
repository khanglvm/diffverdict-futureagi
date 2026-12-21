import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { parseUnifiedDiff } from "../src/diff-parser.mjs";
import { loadTeamRules, reviewPullRequest } from "../src/agent.mjs";
import { BENCHMARK_PRS, runComparisonBenchmark } from "../src/benchmark-suite.mjs";
import { EpisodicMemoryStore } from "../src/memory.mjs";

const rulesConfig = loadTeamRules(path.resolve(".diffverdict.json"));

test("parseUnifiedDiff tracks exact new-file line numbers across deleted lines", () => {
  const pr = BENCHMARK_PRS[1]; // PR-102 has 4 deleted lines before SQLi line
  const clean = parseUnifiedDiff(pr.diff);
  const orders = clean.find((f) => f.newPath === "src/orders.mjs");
  assert.ok(orders, "src/orders.mjs should be parsed");
  assert.equal(
    orders.addedLines.get(3),
    "  return db.query(`SELECT * FROM orders WHERE id = ${orderId}`);"
  );

  // Confirm legacy bug shifts line 3 -> line 7
  const buggy = parseUnifiedDiff(pr.diff, { buggyLegacyLineTracking: true });
  const buggyOrders = buggy.find((f) => f.newPath === "src/orders.mjs");
  assert.equal(buggyOrders.addedLines.get(3), undefined);
  assert.ok(buggyOrders.addedLines.get(7)?.includes("SELECT * FROM orders"));
});

test("grounding gate blocks hallucinated file, line, and quote claims while preserving real violations", async () => {
  const pr = BENCHMARK_PRS[0];
  const res = await reviewPullRequest({
    prId: pr.id,
    diffText: pr.diff,
    rulesConfig,
    injectedProposals: pr.llmHallucinations,
    enableGroundingGate: true
  });
  assert.equal(res.verdict, "BLOCK");
  assert.equal(res.verifiedFindings.length, 1);
  assert.equal(res.verifiedFindings[0].ruleId, "SEC-001");
  assert.equal(res.verifiedFindings[0].line, 2);
  assert.equal(res.rejectedHallucinations.length, 1);
  assert.equal(res.faithfulness, 1.0);
  assert.equal(res.trace.schema, "future-agi.traceai.otel.v1");
  assert.ok(res.trace.span_count >= 5);
});

test("episodic memory applies approved team waivers across runs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "diffverdict-mem-"));
  const memFile = path.join(tmpDir, "mem.json");
  const mem1 = new EpisodicMemoryStore(memFile);
  mem1.addWaiver({
    ruleId: "REL-001",
    filePath: "src/auth.mjs",
    reason: "Approved structured debug rollout during migration",
    approvedBy: "staff-eng"
  });

  // Reload from disk in a fresh store instance to confirm crash-safe persistence
  const mem2 = new EpisodicMemoryStore(memFile);
  const res = await reviewPullRequest({
    prId: "PR-107",
    diffText: BENCHMARK_PRS[6].diff,
    rulesConfig,
    memoryStore: mem2,
    injectedProposals: BENCHMARK_PRS[6].llmHallucinations,
    enableGroundingGate: true
  });

  assert.equal(res.verdict, "APPROVE");
  assert.equal(res.waivedFindings.length, 1);
  assert.equal(res.rejectedHallucinations.length, 1);
  assert.equal(mem2.getSummary().totalEpisodes, 1);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("low-confidence verified finding escalates to NEEDS_HUMAN instead of auto-approving", async () => {
  const pr = BENCHMARK_PRS[4]; // clean PR
  const res = await reviewPullRequest({
    prId: pr.id,
    diffText: pr.diff,
    rulesConfig,
    injectedProposals: [
      {
        ruleId: "ARCH-REVIEW",
        severity: "low",
        scope: "line",
        file: "src/math.mjs",
        line: 2,
        quote: "Math.min(max, Math.max(min, val))",
        message: "Verify NaN propagation behavior on clamp bounds.",
        confidence: 0.65,
        source: "llm:review"
      }
    ],
    enableGroundingGate: true
  });
  assert.equal(res.verdict, "NEEDS_HUMAN");
  assert.equal(res.humanEscalations.length, 1);
});

test("12-PR benchmark proves v2 beats baseline and v1 legacy line-tracker empirically", async () => {
  const report = await runComparisonBenchmark(rulesConfig);
  const baseline = report.models.find((m) => m.name === "baseline_unverified");
  const v1 = report.models.find((m) => m.name === "v1_legacy_line_bug");
  const v2 = report.models.find((m) => m.name === "v2_diffverdict_grounded");

  assert.ok(baseline.leakedHallucinations >= 8, "Baseline should leak unverified hallucinations");
  assert.ok(v1.recall < v2.recall, "v1 legacy line-drift bug must have lower recall than v2");
  assert.equal(v2.leakedHallucinations, 0, "v2 must emit zero hallucinations");
  assert.equal(v2.precision, 1.0, "v2 precision must be 1.0");
  assert.equal(v2.recall, 1.0, "v2 recall must be 1.0");
  assert.equal(v2.meanFaithfulness, 1.0, "v2 mean faithfulness must be 1.0");
});
