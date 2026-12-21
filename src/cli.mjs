#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { getGitDiff } from "./diff-parser.mjs";
import { loadTeamRules, reviewPullRequest } from "./agent.mjs";
import { BENCHMARK_PRS, runComparisonBenchmark } from "./benchmark-suite.mjs";
import { EpisodicMemoryStore } from "./memory.mjs";

const cmd = process.argv[2] || "demo";
const rootDir = process.cwd();
const rulesPath = path.join(rootDir, ".diffverdict.json");
const rulesConfig = loadTeamRules(rulesPath);

if (cmd === "demo") {
  const memPath = path.join(rootDir, "traces", "demo-memory.json");
  if (fs.existsSync(memPath)) fs.unlinkSync(memPath);
  const memory = new EpisodicMemoryStore(memPath);

  const samplePr = BENCHMARK_PRS[0];
  const res = await reviewPullRequest({
    prId: samplePr.id,
    diffText: samplePr.diff,
    rulesConfig,
    memoryStore: memory,
    injectedProposals: samplePr.llmHallucinations,
    enableGroundingGate: true
  });

  const traceFile = path.join(rootDir, "traces", "full-run-trace.json");
  fs.mkdirSync(path.dirname(traceFile), { recursive: true });
  fs.writeFileSync(traceFile, JSON.stringify(res.trace, null, 2) + "\n", "utf8");

  console.log(`DiffVerdict Demo (${res.prId})`);
  console.log(`Verdict: ${res.verdict} | Faithfulness: ${res.faithfulness}`);
  console.log(`Verified findings: ${res.verifiedFindings.length} | Hallucinations blocked: ${res.rejectedHallucinations.length}`);
  console.log(`TraceAI OTel spans: ${res.trace.span_count} saved to ${traceFile}`);
  for (const f of res.verifiedFindings) {
    console.log(`  [VERIFIED ${f.ruleId}] ${f.file}:${f.line ?? "repo"} (${f.severity}) hash=${f.evidenceHash}`);
  }
  for (const h of res.rejectedHallucinations) {
    console.log(`  [BLOCKED HALLUCINATION ${h.ruleId}] ${h.file}:${h.line ?? "repo"} -> ${h.rejectionReason}`);
  }
} else if (cmd === "eval") {
  const report = await runComparisonBenchmark(rulesConfig);
  const outPath = path.join(rootDir, "benchmarks", "eval-results.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");

  console.log("DiffVerdict 12-PR Evaluation Benchmark");
  for (const m of report.models) {
    console.log(
      `- ${m.name}: precision=${m.precision} recall=${m.recall} f1=${m.f1} faithfulness=${m.meanFaithfulness} leaked_hallucinations=${m.leakedHallucinations} (${(m.leakedHallucinationRate * 100).toFixed(1)}%) blocked=${m.hallucinationsCaught}`
    );
  }
  console.log(`Saved benchmark report to ${outPath}`);
} else if (cmd === "review") {
  const repoIdx = process.argv.indexOf("--repo");
  const repoPath = repoIdx !== -1 ? process.argv[repoIdx + 1] : ".";
  const baseIdx = process.argv.indexOf("--base");
  const baseRef = baseIdx !== -1 ? process.argv[baseIdx + 1] : null;
  const staged = process.argv.includes("--staged");
  const diffText = getGitDiff(repoPath, { baseRef, staged });
  const res = await reviewPullRequest({
    prId: `git:${path.basename(path.resolve(repoPath))}`,
    diffText,
    rulesConfig
  });
  console.log(JSON.stringify({
    prId: res.prId,
    verdict: res.verdict,
    filesChanged: res.filesChanged,
    faithfulness: res.faithfulness,
    verifiedFindings: res.verifiedFindings,
    rejectedHallucinations: res.rejectedHallucinations,
    spanCount: res.trace.span_count
  }, null, 2));
} else {
  console.error(`Unknown command: ${cmd}. Use demo | eval | review`);
  process.exit(1);
}
