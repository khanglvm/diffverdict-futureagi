import crypto from "node:crypto";
import { Evaluator as FiCloudEvaluator } from "@future-agi/ai-evaluation";
import { faithfulness as fiLocalFaithfulness, groundedness as fiLocalGroundedness } from "@future-agi/ai-evaluation/local";

const MIN_QUOTE_LENGTH = 6;
const WORD_CHAR_RE = /[A-Za-z0-9_$]/;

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

/**
 * Verify that normQuote appears verbatim inside normLine on token boundaries,
 * preventing 1-character or mid-identifier substring spoofing.
 */
export function matchesQuoteOnTokenBoundary(normLine, normQuote) {
  if (!normQuote || normQuote.length < MIN_QUOTE_LENGTH) return false;
  const startsWithWord = WORD_CHAR_RE.test(normQuote[0]);
  const endsWithWord = WORD_CHAR_RE.test(normQuote[normQuote.length - 1]);

  let searchFrom = 0;
  while (searchFrom <= normLine.length - normQuote.length) {
    const idx = normLine.indexOf(normQuote, searchFrom);
    if (idx === -1) return false;
    const beforeOk = !startsWithWord || idx === 0 || !WORD_CHAR_RE.test(normLine[idx - 1]);
    const endIdx = idx + normQuote.length;
    const afterOk = !endsWithWord || endIdx === normLine.length || !WORD_CHAR_RE.test(normLine[endIdx]);
    if (beforeOk && afterOk) return true;
    searchFrom = idx + 1;
  }
  return false;
}

function runFutureAgiLocalEval(finding, contextChunks) {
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
 * Uses lowercase "groundedness", { input, output }, and { modelName: "turing_flash" }.
 */
export async function runFutureAgiCloudGroundedness({
  input,
  output,
  modelName = "turing_flash",
  evaluatorFactory = null
}) {
  const apiKey = process.env.FI_API_KEY;
  const secretKey = process.env.FI_SECRET_KEY;
  if (!evaluatorFactory && (!apiKey || !secretKey)) {
    return { executed: false, score: null, reason: "no_fi_keys", raw: null };
  }
  try {
    const evaluator = evaluatorFactory
      ? evaluatorFactory({ fiApiKey: apiKey, fiSecretKey: secretKey })
      : new FiCloudEvaluator({
          fiApiKey: apiKey,
          fiSecretKey: secretKey
        });
    const res = await evaluator.evaluate(
      "groundedness",
      {
        input: String(input || ""),
        output: String(output || "")
      },
      { modelName }
    );
    const first = res?.eval_results?.[0] || null;
    const executed = Boolean(first && first.output != null);
    return {
      executed,
      score: executed ? first.output : null,
      reason: first?.reason || (executed ? null : "cloud_eval_empty_output"),
      raw: first
    };
  } catch (err) {
    return { executed: false, score: null, reason: err.message, raw: null };
  }
}

/**
 * Grounded evaluator combining strict diff-citation verification with official
 * Future AGI @future-agi/ai-evaluation/local lexical faithfulness and groundedness metrics.
 *
 * Every candidate PR review finding is verified against configured rules and the parsed diff:
 * 1. ruleId must exist in configured .diffverdict.json rules.
 * 2. scope="repo" is allowed ONLY for rules with type="require_test_file".
 * 3. Cited file must exist in the changed files list.
 * 4. For line-scoped findings, cited line must exist in addedLines.
 * 5. For line-scoped findings, quote must be non-null, >= 6 chars, and match verbatim
 *    on token boundaries on that exact added line.
 */
export function evaluateFindingFaithfulness(finding, parsedFiles, rulesConfig = null) {
  const fileMap = new Map(parsedFiles.map((f) => [f.newPath, f]));
  const configuredRules = Array.isArray(rulesConfig?.rules) ? rulesConfig.rules : null;
  const matchedRule = configuredRules
    ? configuredRules.find((r) => r.id === finding.ruleId) || null
    : null;

  if (configuredRules && !matchedRule) {
    const fiLocal = runFutureAgiLocalEval(finding, buildAllDiffContext(parsedFiles));
    return {
      faithful: false,
      score: 0.0,
      fiLocalFaithfulness: fiLocal.fiLocalFaithfulness,
      fiLocalGroundedness: fiLocal.fiLocalGroundedness,
      fiLocalReason: fiLocal.fiLocalReason,
      fiEvalMode: "local",
      reason: `Unknown ruleId '${finding.ruleId}' is not defined in .diffverdict.json.`,
      evidenceHash: null
    };
  }

  // Repo-level checks are allowed ONLY for explicit require_test_file rules.
  if (finding.scope === "repo") {
    const isRequireTestRule = matchedRule
      ? matchedRule.type === "require_test_file"
      : finding.ruleId === "ARCH-001";
    const manifestCtx = [`Changed files: ${parsedFiles.map((f) => f.newPath).join(", ")}`];
    const fiLocal = runFutureAgiLocalEval(finding, manifestCtx);

    if (!isRequireTestRule) {
      return {
        faithful: false,
        score: 0.0,
        fiLocalFaithfulness: fiLocal.fiLocalFaithfulness,
        fiLocalGroundedness: fiLocal.fiLocalGroundedness,
        fiLocalReason: fiLocal.fiLocalReason,
        fiEvalMode: "local",
        reason: `Rejected scope="repo" on rule '${finding.ruleId}': repo scope is restricted to require_test_file rules.`,
        evidenceHash: null
      };
    }

    const srcTouched = parsedFiles.some(
      (f) => f.newPath.startsWith("src/") && f.addedLines.size > 0
    );
    const testTouched = parsedFiles.some(
      (f) =>
        /(?:^|\/)(?:tests?|__tests__|spec)\//.test(f.newPath) ||
        /\.(?:test|spec)\.[^/]+$/.test(f.newPath)
    );
    const fileOk = !finding.file || fileMap.has(finding.file);
    const valid = srcTouched && !testTouched && fileOk;
    return {
      faithful: valid,
      score: valid ? 1.0 : 0.0,
      fiLocalFaithfulness: fiLocal.fiLocalFaithfulness,
      fiLocalGroundedness: fiLocal.fiLocalGroundedness,
      fiLocalReason: fiLocal.fiLocalReason,
      fiEvalMode: "local",
      reason: valid
        ? "Verified require_test_file rule against changed file manifest."
        : "Hallucinated repo-level finding: changed file list does not support claim.",
      evidenceHash: valid
        ? crypto
            .createHash("sha256")
            .update(JSON.stringify(parsedFiles.map((f) => f.newPath)))
            .digest("hex")
            .slice(0, 16)
        : null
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
  const normLine = lineContent.trim();
  const normQuote = finding.quote == null ? "" : String(finding.quote).trim();

  if (normQuote.length < MIN_QUOTE_LENGTH) {
    const fiLocal = runFutureAgiLocalEval(finding, windowCtx);
    return {
      faithful: false,
      score: 0.0,
      fiLocalFaithfulness: fiLocal.fiLocalFaithfulness,
      fiLocalGroundedness: fiLocal.fiLocalGroundedness,
      fiLocalReason: fiLocal.fiLocalReason,
      fiEvalMode: "local",
      reason: `Insufficient quote citation: quote must be at least ${MIN_QUOTE_LENGTH} characters (got ${normQuote.length}).`,
      evidenceHash: null
    };
  }

  if (!matchesQuoteOnTokenBoundary(normLine, normQuote)) {
    const fiLocal = runFutureAgiLocalEval(finding, windowCtx);
    return {
      faithful: false,
      score: 0.0,
      fiLocalFaithfulness: fiLocal.fiLocalFaithfulness,
      fiLocalGroundedness: fiLocal.fiLocalGroundedness,
      fiLocalReason: fiLocal.fiLocalReason,
      fiEvalMode: "local",
      reason: `Hallucinated code quote: '${normQuote}' does not appear on token boundaries on ${finding.file}:${finding.line}.`,
      evidenceHash: null
    };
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
