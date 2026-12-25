#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const rules = JSON.parse(fs.readFileSync(path.join(rootDir, ".diffverdict.json"), "utf8"));
const evals = JSON.parse(fs.readFileSync(path.join(rootDir, "benchmarks", "eval-results.json"), "utf8"));
const trace = JSON.parse(fs.readFileSync(path.join(rootDir, "traces", "full-run-trace.json"), "utf8"));

const docsData = {
  generatedAt: new Date().toISOString(),
  rules,
  evals,
  trace
};

const outPath = path.join(rootDir, "docs", "data.json");
fs.writeFileSync(outPath, JSON.stringify(docsData, null, 2) + "\n", "utf8");
console.log(`Synced ${outPath} (${evals.models.length} variants, ${trace.span_count} spans)`);
