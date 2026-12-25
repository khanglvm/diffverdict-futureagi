import crypto from "node:crypto";
import { Evaluator as FiCloudEvaluator } from "@future-agi/ai-evaluation";
import { faithfulness as fiLocalFaithfulness, groundedness as fiLocalGroundedness } from "@future-agi/ai-evaluation/local";

function buildDiffContextWindow(file, centerLine, radius = 1) {
  const lines = [];
  for (let ln = Math.max(1, centerLine - radius); ln <= centerLine + radius; ln += 1) {
    const added = file.addedLines.get(ln);
    const ctx = file.contextLines.get(ln);
    if (added !== undefined) lines.push(added.trim());
    else if (ctx !== undefined) lines.push(ctx.trim());
  }
  return lines.filter(Boolean).join("\n");
}

function buildAllDiffContext(parsedFiles) {
  const chunks = [];
  for (const f of parsedFiles) {
    const sample = [...f.addedLines.entries()]
      .slice(0, 25)
      .map(([, txt]) => txt.trim())
      .filter(Boolean)
      .join("\n");
    if (sample) chunks.push(sample);
  }
  return chunks.length > 0 ? chunks : ["(empty diff)"];
}

function runFutureAgiLocalEval(finding, contextChunks) {
  // Strip dots inside code identifiers/paths only for sentence splitting clarity? No: pass exact verbatim quote
  // as the grounded claim so @future-agi/ai-evaluation/local measures real lexical/n-gram support in the diff context.
  const claimText = String(finding.quote || finding.message || "").trim();

  try {
    const faith = fiLocalFaithfulness({
      query: `Verify pull request review finding ${finding.ruleId} on ${finding.file || "repository"}`,
      response: claimText,
      context: contextChunks
    });
    const ground = fiLocalGroundedness({
      query: `Check groundedness of quote for ${finding.ruleId}`,
      response: claimText,
      context: contextChunks
    });
    return {
      fiLocalFaithfulness: Number((faith.score ?? 0).toFixed(4)),
      fiLocalGroundedness: Number((ground.score ?? 0).toFixed(4)),
      fiLocalPassed: Boolean(faith.passed || ground.passed),
      fiLocalReason: faith.reason || ground.reason || ""
    };
  } catch (err) {
    return {
      fiLocalFaithfulness: 0,
      fiLocalGroundedness: 0,
      fiLocalPassed: false,
      fiLocalReason: err.message
    };
  }
}

/**
 * Optional live Future AGI Cloud evaluation via @future-agi/ai-evaluation Evaluator.
 * Activates only when FI_API_KEY, FI_SECRET_KEY, and enableCloudEval=true are set.
 */
export async function runFutureAgiCloudGroundedness({ query, response, context }) {
  const apiKey = process.env.FI_API_KEY;
  const secretKey = process.env.FI_SECRET_KEY;
  if (!apiKey || !secretKey) {
    return { executed: false, reason: "no_fi_keys" };
  }
  try {
    const evaluator = new FiCloudEvaluator({
      fiApiKey: apiKey,
      fiSecretKey: secretKey
    });
    const res = await evaluator.evaluate("Groundedness", {
      query: [query],
      response: [response],
      context: [Array.isArray(context) ? context.join("\n") : String(context || "")]
    });
    const first = res?.eval_results?.[0] || null;
    return {
      executed: true,
      score: first?.output ?? null,
      reason: first?.reason || null,
      raw: first
    };
  } catch (err) {
    return { executed: false, reason: err.message };
  }
}

/**
 * Grounded evaluator combining strict diff-citation verification with official
 * Future AGI @future-agi/ai-evaluation/local faithfulness and groundedness metrics.
 *
 * Every candidate PR review finding is verified against the parsed unified diff:
 * 1. Cited file must exist in the changed files list.
 * 2. If line-scoped, cited line number must exist in addedLines.
 * 3. Cited quote/snippet must appear verbatim on that exact added line.
 * 4. Official Future AGI LocalEvaluator faithfulness & groundedness metrics score the claim.
 *
 * Any finding failing citation verification is flagged as a hallucination (score = 0.0) and pruned.
 */
export function evaluateFindingFaithfulness(finding, parsedFiles) {
  const fileMap = new Map(parsedFiles.map((f) => [f.newPath, f]));

  // Repo-level structural rules (e.g., ARCH-001 missing test file) do not cite a single line.
  if (finding.scope === "repo") {
    const srcTouched = parsedFiles.some(
      (f) => f.newPath.startsWith("src/") && f.addedLines.size > 0
    );
    const testTouched = parsedFiles.some(
      (f) =>
        /(?:^|\/)(?:tests?|__tests__|spec)\//.test(f.newPath) ||
        /\.(?:test|spec)\.[^/]+$/.test(f.newPath)
    );
    const valid = finding.ruleId === "ARCH-001" ? srcTouched && !testTouched : true;
    const manifestCtx = [`Changed files: ${parsedFiles.map((f) => f.newPath).join(", ")}`];
    const fiLocal = runFutureAgiLocalEval(finding, manifestCtx);
    return {
      faithful: valid,
      score: valid ? 1.0 : 0.0,
      fiLocalFaithfulness: fiLocal.fiLocalFaithfulness,
      fiLocalGroundedness: fiLocal.fiLocalGroundedness,
      fiLocalReason: fiLocal.fiLocalReason,
      fiEvalMode: "local",
      reason: valid
        ? "Verified repo-level rule against changed file manifest."
        : "Hallucinated repo-level finding: changed file list does not support claim.",
      evidenceHash: crypto
        .createHash("sha256")
        .update(JSON.stringify(parsedFiles.map((f) => f.newPath)))
        .digest("hex")
        .slice(0, 16)
    };
  }

  const file = fileMap.get(finding.file);
  if (!file) {
    const fiLocal = runFutureAgiLocalEval(finding, buildAllDiffContext(parsedFiles));
    return {
      faithful: false,
      score: 0.0,
      fiLocalFaithfulness: fiLocal.fiLocalFaithfulness,
      fiLocalGroundedness: fiLocal.fiLocalGroundedness,
      fiLocalReason: fiLocal.fiLocalReason,
      fiEvalMode: "local",
      reason: `Hallucinated file path: '${finding.file}' is not present in this PR diff.`,
      evidenceHash: null
    };
  }

  const lineContent = file.addedLines.get(finding.line);
  if (lineContent === undefined) {
    const fiLocal = runFutureAgiLocalEval(finding, buildAllDiffContext([file]));
    return {
      faithful: false,
      score: 0.0,
      fiLocalFaithfulness: fiLocal.fiLocalFaithfulness,
      fiLocalGroundedness: fiLocal.fiLocalGroundedness,
      fiLocalReason: fiLocal.fiLocalReason,
      fiEvalMode: "local",
      reason: `Hallucinated line citation: ${finding.file}:${finding.line} is not an added line in this PR diff.`,
      evidenceHash: null
    };
  }

  const windowCtx = [buildDiffContextWindow(file, finding.line, 1)];
  if (finding.quote) {
    const normLine = lineContent.trim();
    const normQuote = String(finding.quote).trim();
    if (!normLine.includes(normQuote)) {
      const fiLocal = runFutureAgiLocalEval(finding, windowCtx);
      return {
        faithful: false,
        score: 0.0,
        fiLocalFaithfulness: fiLocal.fiLocalFaithfulness,
        fiLocalGroundedness: fiLocal.fiLocalGroundedness,
        fiLocalReason: fiLocal.fiLocalReason,
        fiEvalMode: "local",
        reason: `Hallucinated code quote: '${normQuote}' does not appear on ${finding.file}:${finding.line}.`,
        evidenceHash: null
      };
    }
  }

  const fiLocal = runFutureAgiLocalEval(finding, windowCtx);
  const evidenceHash = crypto
    .createHash("sha256")
    .update(`${finding.file}:${finding.line}:${lineContent}`)
    .digest("hex")
    .slice(0, 16);

  return {
    faithful: true,
    score: 1.0,
    fiLocalFaithfulness: fiLocal.fiLocalFaithfulness,
    fiLocalGroundedness: fiLocal.fiLocalGroundedness,
    fiLocalReason: fiLocal.fiLocalReason,
    fiEvalMode: "local",
    reason: `Verified verbatim on ${finding.file}:${finding.line}.`,
    evidenceHash
  };
}

/**
 * Score a full review output against the PR diff and ground-truth expected rule violations.
 */
export function evaluateReviewRun({
  rawCandidates,
  verifiedFindings,
  rejectedHallucinations,
  expectedViolations
}) {
  const totalCandidates = rawCandidates.length;
  const hallucinationCaughtCount = rejectedHallucinations.length;

  const expectedKeys = new Set(
    expectedViolations.map((v) => `${v.ruleId}|${v.file}|${v.line ?? "repo"}`)
  );
  const predictedKeys = new Set(
    verifiedFindings.map((f) => `${f.ruleId}|${f.file}|${f.line ?? "repo"}`)
  );

  let tp = 0;
  for (const k of predictedKeys) {
    if (expectedKeys.has(k)) tp += 1;
  }
  const fp = predictedKeys.size - tp;
  const fn = expectedKeys.size - tp;

  const precision =
    predictedKeys.size === 0 ? (expectedKeys.size === 0 ? 1.0 : 0.0) : tp / predictedKeys.size;
  const recall = expectedKeys.size === 0 ? 1.0 : tp / expectedKeys.size;
  const f1 = precision + recall === 0 ? 0.0 : (2 * precision * recall) / (precision + recall);

  const emittedFaithfulness =
    verifiedFindings.length === 0
      ? 1.0
      : verifiedFindings.reduce((acc, f) => acc + (f.faithfulnessScore ?? 1.0), 0) /
        verifiedFindings.length;

  const fiLocalFaithfulnessMean =
    verifiedFindings.length === 0
      ? 1.0
      : verifiedFindings.reduce((acc, f) => acc + (f.fiLocalFaithfulness ?? 1.0), 0) /
        verifiedFindings.length;

  const leakedHallucinations = verifiedFindings.filter((f) => f.isHallucinated).length;
  const leakedRate =
    verifiedFindings.length === 0 ? 0.0 : leakedHallucinations / verifiedFindings.length;

  return {
    totalCandidates,
    emittedCount: verifiedFindings.length,
    hallucinationsCaught: hallucinationCaughtCount,
    leakedHallucinations,
    leakedHallucinationRate: Number(leakedRate.toFixed(4)),
    faithfulness: Number(emittedFaithfulness.toFixed(4)),
    fiLocalFaithfulness: Number(fiLocalFaithfulnessMean.toFixed(4)),
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    tp,
    fp,
    fn
  };
}
