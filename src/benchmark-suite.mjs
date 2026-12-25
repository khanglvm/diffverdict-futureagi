import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { reviewPullRequest } from "./agent.mjs";
import { evaluateReviewRun } from "./evaluator.mjs";
import { ProjectType } from "./tracer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_PATH = path.resolve(__dirname, "..", "benchmarks", "oss-corpus.json");

const VULNERABLE_TESTBED_REPOS = new Set([
  "OWASP/NodeGoat",
  "appsecco/dvna",
  "Contrast-Security-OSS/vulnpy"
]);

export function loadOssBenchmarkCorpus() {
  return JSON.parse(fs.readFileSync(CORPUS_PATH, "utf8"));
}

export const BENCHMARK_PRS = loadOssBenchmarkCorpus();

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 4-variant empirical ablation on 18 diff cases from 17 unique public GitHub commits
 * across 8 repositories (3 intentionally vulnerable security testbed repos + 5 production
 * OSS repos), paired with 15 synthetic hallucination probes.
 *
 * Runs a warm-up pass and rotates variant execution order per PR so latency measurements
 * are not skewed by V8 cold-start order.
 */
export async function runComparisonBenchmark(rulesConfig, { llmConfig = null } = {}) {
  const ossRules = { ...rulesConfig, requireTestsForSrcChanges: false };
  const corpus = loadOssBenchmarkCorpus();

  const configs = [
    {
      name: "regex_unverified",
      label: "Baseline A: Equal-Effort Regex + Unverified Synthetic Probes",
      analyzerMode: "legacy-regex",
      enableGroundingGate: false,
      buggyLegacyLineTracking: false
    },
    {
      name: "regex_grounded",
      label: "Baseline B: Equal-Effort Regex + Citation Grounding Gate",
      analyzerMode: "legacy-regex",
      enableGroundingGate: true,
      buggyLegacyLineTracking: false
    },
    {
      name: "ast_unverified",
      label: "Baseline C: Babel AST + Python Structural Rules (No Grounding Gate)",
      analyzerMode: "ast",
      enableGroundingGate: false,
      buggyLegacyLineTracking: false
    },
    {
      name: "diffverdict_v2_full",
      label: "DiffVerdict v2: Babel AST + Python Structural Rules + Citation Grounding Gate",
      analyzerMode: "ast",
      enableGroundingGate: true,
      buggyLegacyLineTracking: false
    }
  ];

  // Warm-up pass across all variants on the first JS and Python cases so V8 JIT and parser caches
  // are initialized before timed benchmark execution begins.
  const warmupCases = [corpus[0], corpus.find((c) => c.language === "python")].filter(Boolean);
  for (const cfg of configs) {
    for (const pr of warmupCases) {
      await reviewPullRequest({
        prId: `warmup:${pr.id}`,
        diffText: pr.diff,
        rulesConfig: ossRules,
        injectedProposals: pr.llmHallucinations,
        analyzerMode: cfg.analyzerMode,
        llmConfig,
        enableGroundingGate: cfg.enableGroundingGate,
        buggyLegacyLineTracking: cfg.buggyLegacyLineTracking,
        projectType: ProjectType.OBSERVE
      });
    }
  }

  const accByVariant = new Map(
    configs.map((cfg) => [
      cfg.name,
      {
        cfg,
        totalTp: 0,
        totalFp: 0,
        totalFn: 0,
        totalHallucinationsCaught: 0,
        totalLeakedHallucinations: 0,
        totalEmitted: 0,
        faithfulnessSum: 0,
        fiLocalFaithfulnessSum: 0,
        latencies: [],
        totalTokens: 0,
        totalCostUsd: 0,
        perPr: []
      }
    ])
  );

  // Rotate variant order per PR to eliminate ordering bias on latency
  for (let prIdx = 0; prIdx < corpus.length; prIdx += 1) {
    const pr = corpus[prIdx];
    const rotated = configs.map((_, i) => configs[(i + prIdx) % configs.length]);

    for (const cfg of rotated) {
      const bucket = accByVariant.get(cfg.name);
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

      bucket.totalTp += metrics.tp;
      bucket.totalFp += metrics.fp;
      bucket.totalFn += metrics.fn;
      bucket.totalHallucinationsCaught += metrics.hallucinationsCaught;
      bucket.totalLeakedHallucinations += metrics.leakedHallucinations;
      bucket.totalEmitted += metrics.emittedCount;
      bucket.faithfulnessSum += metrics.faithfulness;
      bucket.fiLocalFaithfulnessSum += metrics.fiLocalFaithfulness;
      bucket.latencies.push(res.latencyMs);
      bucket.totalTokens += res.llmMetrics.totalTokens;
      bucket.totalCostUsd += res.llmMetrics.estimatedCostUsd;

      bucket.perPr.push({
        prId: pr.id,
        repo: pr.repo,
        sha: pr.sha,
        url: pr.url,
        language: pr.language,
        category: pr.category,
        sourceType: pr.sourceType || (VULNERABLE_TESTBED_REPOS.has(pr.repo) ? "vulnerable-testbed" : "production-oss"),
        title: pr.title,
        verdict: res.verdict,
        latencyMs: res.latencyMs,
        ...metrics
      });
    }
  }

  const summary = configs.map((cfg) => {
    const b = accByVariant.get(cfg.name);
    const precision = b.totalTp + b.totalFp === 0 ? 1 : b.totalTp / (b.totalTp + b.totalFp);
    const recall = b.totalTp + b.totalFn === 0 ? 1 : b.totalTp / (b.totalTp + b.totalFn);
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    const leakedRate = b.totalEmitted === 0 ? 0 : b.totalLeakedHallucinations / b.totalEmitted;
    const totalLatency = b.latencies.reduce((s, v) => s + v, 0);

    return {
      name: cfg.name,
      label: cfg.label,
      prCount: corpus.length,
      precision: Number(precision.toFixed(4)),
      recall: Number(recall.toFixed(4)),
      f1: Number(f1.toFixed(4)),
      meanFaithfulness: Number((b.faithfulnessSum / corpus.length).toFixed(4)),
      meanFiLocalFaithfulness: Number((b.fiLocalFaithfulnessSum / corpus.length).toFixed(4)),
      hallucinationsCaught: b.totalHallucinationsCaught,
      leakedHallucinations: b.totalLeakedHallucinations,
      leakedHallucinationRate: Number(leakedRate.toFixed(4)),
      meanLatencyMs: Number((totalLatency / corpus.length).toFixed(3)),
      medianLatencyMs: Number(median(b.latencies).toFixed(3)),
      totalTokens: b.totalTokens,
      totalCostUsd: Number(b.totalCostUsd.toFixed(6)),
      tp: b.totalTp,
      fp: b.totalFp,
      fn: b.totalFn,
      perPr: b.perPr
    };
  });

  const uniqueCommits = [...new Set(corpus.map((c) => `${c.repo}@${c.sha}`))];
  const allRepos = [...new Set(corpus.map((c) => c.repo))];
  const vulnerableTestbeds = allRepos.filter((r) => VULNERABLE_TESTBED_REPOS.has(r));
  const productionOss = allRepos.filter((r) => !VULNERABLE_TESTBED_REPOS.has(r));
  const syntheticProbeCount = corpus.reduce((acc, c) => acc + (c.llmHallucinations?.length || 0), 0);

  return {
    generatedAt: new Date().toISOString(),
    dataset: `DiffVerdict Benchmark: ${corpus.length} diff cases from ${uniqueCommits.length} unique public GitHub commits across ${allRepos.length} repos (${vulnerableTestbeds.length} vulnerable testbeds, ${productionOss.length} production OSS repos) + ${syntheticProbeCount} synthetic hallucination probes`,
    corpusMetadata: {
      caseCount: corpus.length,
      uniqueCommitCount: uniqueCommits.length,
      repoCount: allRepos.length,
      vulnerableTestbeds,
      productionOss,
      syntheticHallucinationProbes: syntheticProbeCount,
      latencyMethodology: "Warm-up pass followed by per-PR rotated variant order"
    },
    sdk: {
      tracing: "@traceai/fi-core@1.4.2",
      semanticConventions: "@traceai/fi-semantic-conventions@1.3.0",
      evaluation: "@future-agi/ai-evaluation@0.2.0",
      astParser: "@babel/parser@8.1.9"
    },
    repos: allRepos,
    models: summary
  };
}
