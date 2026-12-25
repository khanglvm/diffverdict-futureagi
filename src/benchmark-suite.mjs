import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { reviewPullRequest } from "./agent.mjs";
import { evaluateReviewRun } from "./evaluator.mjs";
import { ProjectType } from "./tracer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_PATH = path.resolve(__dirname, "..", "benchmarks", "oss-corpus.json");

export function loadOssBenchmarkCorpus() {
  return JSON.parse(fs.readFileSync(CORPUS_PATH, "utf8"));
}

export const BENCHMARK_PRS = loadOssBenchmarkCorpus();

/**
 * 4-variant empirical ablation on 18 real open-source GitHub commits
 * (10 historical security/bug commits + 8 clean production PRs across 8 repos).
 *
 * Compares:
 * 1. regex_unverified: Legacy regex scanner + unverified LLM proposals (no grounding gate)
 * 2. regex_grounded: Legacy regex scanner + DiffVerdict grounding gate
 * 3. ast_unverified: Babel AST + Python structural analyzer + unverified LLM proposals
 * 4. diffverdict_v2_full: DiffVerdict v2 (AST + Dataflow + Official Future AGI TraceAI & LocalEvaluator Grounding Gate)
 */
export async function runComparisonBenchmark(rulesConfig, { llmConfig = null } = {}) {
  const ossRules = { ...rulesConfig, requireTestsForSrcChanges: false };
  const corpus = loadOssBenchmarkCorpus();

  const configs = [
    {
      name: "regex_unverified",
      label: "Baseline A: Legacy Regex Scanner + Unverified LLM (No Grounding Gate)",
      analyzerMode: "legacy-regex",
      enableGroundingGate: false,
      buggyLegacyLineTracking: false
    },
    {
      name: "regex_grounded",
      label: "Baseline B: Legacy Regex Scanner + Grounding Gate",
      analyzerMode: "legacy-regex",
      enableGroundingGate: true,
      buggyLegacyLineTracking: false
    },
    {
      name: "ast_unverified",
      label: "Baseline C: Babel AST + Dataflow Analyzer (No Grounding Gate)",
      analyzerMode: "ast",
      enableGroundingGate: false,
      buggyLegacyLineTracking: false
    },
    {
      name: "diffverdict_v2_full",
      label: "DiffVerdict v2: Babel AST + Dataflow + Future AGI TraceAI & Grounding Gate",
      analyzerMode: "ast",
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
    let fiLocalFaithfulnessSum = 0;
    let totalLatencyMs = 0;
    let totalTokens = 0;
    let totalCostUsd = 0;
    const perPr = [];

    for (const pr of corpus) {
      const res = await reviewPullRequest({
        prId: `${pr.id}:${pr.repo}@${pr.sha}`,
        diffText: pr.diff,
        rulesConfig: ossRules,
        injectedProposals: pr.llmHallucinations,
        analyzerMode: cfg.analyzerMode,
        llmConfig,
        enableGroundingGate: cfg.enableGroundingGate,
        buggyLegacyLineTracking: cfg.buggyLegacyLineTracking,
        projectType: ProjectType.EXPERIMENT,
        projectVersionName: `benchmark-${cfg.name}`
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
      fiLocalFaithfulnessSum += metrics.fiLocalFaithfulness;
      totalLatencyMs += res.latencyMs;
      totalTokens += res.llmMetrics.totalTokens;
      totalCostUsd += res.llmMetrics.estimatedCostUsd;

      perPr.push({
        prId: pr.id,
        repo: pr.repo,
        sha: pr.sha,
        url: pr.url,
        language: pr.language,
        category: pr.category,
        title: pr.title,
        verdict: res.verdict,
        latencyMs: res.latencyMs,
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
      prCount: corpus.length,
      precision: Number(precision.toFixed(4)),
      recall: Number(recall.toFixed(4)),
      f1: Number(f1.toFixed(4)),
      meanFaithfulness: Number((faithfulnessSum / corpus.length).toFixed(4)),
      meanFiLocalFaithfulness: Number((fiLocalFaithfulnessSum / corpus.length).toFixed(4)),
      hallucinationsCaught: totalHallucinationsCaught,
      leakedHallucinations: totalLeakedHallucinations,
      leakedHallucinationRate: Number(leakedRate.toFixed(4)),
      meanLatencyMs: Number((totalLatencyMs / corpus.length).toFixed(3)),
      totalTokens,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      tp: totalTp,
      fp: totalFp,
      fn: totalFn,
      perPr
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    dataset: "DiffVerdict 18-PR Real Open-Source GitHub Benchmark (8 repos, JS/TS/TSX/EJS/Python)",
    sdk: {
      tracing: "@traceai/fi-core@1.4.2",
      semanticConventions: "@traceai/fi-semantic-conventions@1.3.0",
      evaluation: "@future-agi/ai-evaluation@0.2.0",
      astParser: "@babel/parser@8.1.9"
    },
    repos: [...new Set(corpus.map((c) => c.repo))],
    models: summary
  };
}
