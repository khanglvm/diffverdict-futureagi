#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { getGitDiff } from "./diff-parser.mjs";
import { loadTeamRules, reviewPullRequest } from "./agent.mjs";
import { BENCHMARK_PRS, runComparisonBenchmark } from "./benchmark-suite.mjs";
import { EpisodicMemoryStore } from "./memory.mjs";
import { ProjectType } from "./tracer.mjs";

const cmd = process.argv[2] || "demo";
const rootDir = process.cwd();
const rulesPath = path.join(rootDir, ".diffverdict.json");
const rulesConfig = loadTeamRules(rulesPath);

if (cmd === "demo") {
  const memPath = path.join(rootDir, "traces", "demo-memory.json");
  if (fs.existsSync(memPath)) fs.unlinkSync(memPath);
  const memory = new EpisodicMemoryStore(memPath);

  // Run demo on real OWASP/NodeGoat commit c28fd67dbc (includes comment false-positive trap + 3 real eval() sinks + 1 hallucination)
  const samplePr = BENCHMARK_PRS[0];
  const res = await reviewPullRequest({
    prId: `${samplePr.id}:${samplePr.repo}@${samplePr.sha}`,
    diffText: samplePr.diff,
    rulesConfig: { ...rulesConfig, requireTestsForSrcChanges: false },
    memoryStore: memory,
    injectedProposals: samplePr.llmHallucinations,
    enableGroundingGate: true,
    projectType: ProjectType.EXPERIMENT,
    projectVersionName: "v2.0.0-demo"
  });

  const traceFile = path.join(rootDir, "traces", "full-run-trace.json");
  const otlpFile = path.join(rootDir, "traces", "full-run-otlp.json");
  fs.mkdirSync(path.dirname(traceFile), { recursive: true });
  fs.writeFileSync(traceFile, JSON.stringify(res.trace, null, 2) + "\n", "utf8");
  fs.writeFileSync(otlpFile, JSON.stringify(res.otlpTrace, null, 2) + "\n", "utf8");

  console.log(`DiffVerdict v2 Demo (${res.prId})`);
  console.log(`Source commit: ${samplePr.url}`);
  console.log(`Verdict: ${res.verdict} | Citation Faithfulness: ${res.faithfulness} | FI Local Faithfulness: ${res.fiLocalFaithfulness} | Latency: ${res.latencyMs} ms`);
  console.log(`Verified findings: ${res.verifiedFindings.length} | Hallucinations blocked: ${res.rejectedHallucinations.length}`);
  console.log(`TraceAI OTel spans (${res.trace.sdk}): ${res.trace.span_count} saved to ${traceFile} and ${otlpFile}`);
  for (const f of res.verifiedFindings) {
    console.log(`  [VERIFIED ${f.ruleId}] ${f.file}:${f.line ?? "repo"} (${f.severity}) fi_local=${f.fiLocalFaithfulness} hash=${f.evidenceHash}`);
  }
  for (const h of res.rejectedHallucinations) {
    console.log(`  [BLOCKED HALLUCINATION ${h.ruleId}] ${h.file}:${h.line ?? "repo"} fi_local=${h.fiLocalFaithfulness} -> ${h.rejectionReason}`);
  }
} else if (cmd === "eval") {
  const report = await runComparisonBenchmark(rulesConfig);
  const outPath = path.join(rootDir, "benchmarks", "eval-results.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");

  console.log(`DiffVerdict v2 Benchmark: ${report.dataset}`);
  for (const m of report.models) {
    console.log(
      `- ${m.name}: precision=${m.precision} recall=${m.recall} f1=${m.f1} faith=${m.meanFaithfulness} fi_local=${m.meanFiLocalFaithfulness} leaked=${m.leakedHallucinations} (${(m.leakedHallucinationRate * 100).toFixed(1)}%) blocked=${m.hallucinationsCaught} mean_ms=${m.meanLatencyMs}`
    );
  }
  console.log(`Saved benchmark report to ${outPath}`);
} else if (cmd === "review") {
  const repoIdx = process.argv.indexOf("--repo");
  const repoPath = repoIdx !== -1 ? process.argv[repoIdx + 1] : ".";
  const baseIdx = process.argv.indexOf("--base");
  const baseRef = baseIdx !== -1 ? process.argv[baseIdx + 1] : null;
  const staged = process.argv.includes("--staged");
  const cloudEval = process.argv.includes("--cloud-eval");
  const diffText = getGitDiff(repoPath, { baseRef, staged });
  const res = await reviewPullRequest({
    prId: `git:${path.basename(path.resolve(repoPath))}`,
    diffText,
    rulesConfig,
    enableCloudEval: cloudEval
  });
  console.log(
    JSON.stringify(
      {
        prId: res.prId,
        verdict: res.verdict,
        filesChanged: res.filesChanged,
        faithfulness: res.faithfulness,
        fiLocalFaithfulness: res.fiLocalFaithfulness,
        latencyMs: res.latencyMs,
        llmMetrics: res.llmMetrics,
        verifiedFindings: res.verifiedFindings,
        rejectedHallucinations: res.rejectedHallucinations,
        spanCount: res.trace.span_count,
        otlpStatus: res.otlpStatus
      },
      null,
      2
    )
  );
} else {
  console.error(`Unknown command: ${cmd}. Use demo | eval | review`);
  process.exit(1);
}
