import crypto from "node:crypto";

/**
 * Grounded evaluator aligned with Future AGI ai-evaluation (faithfulness & hallucination checks).
 * Every candidate PR review finding is verified against the parsed unified diff:
 * 1. Cited file must exist in the changed files list.
 * 2. If line-scoped, cited line number must exist in addedLines (or contextLines for context rules).
 * 3. Cited quote/snippet must appear verbatim in that exact line (or diff).
 * Any finding failing these checks is flagged as a hallucination (faithfulness = 0.0) and pruned.
 */
export function evaluateFindingFaithfulness(finding, parsedFiles) {
  const fileMap = new Map(parsedFiles.map((f) => [f.newPath, f]));

  // Repo-level structural rules (e.g., ARCH-001 missing test file) do not cite a single line.
  if (finding.scope === "repo") {
    const srcTouched = parsedFiles.some(
      (f) => f.newPath.startsWith("src/") && f.addedLines.size > 0
    );
    const testTouched = parsedFiles.some(
      (f) => f.newPath.startsWith("tests/") || /\.test\.|\.spec\./.test(f.newPath)
    );
    const valid = finding.ruleId === "ARCH-001" ? srcTouched && !testTouched : true;
    return {
      faithful: valid,
      score: valid ? 1.0 : 0.0,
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
    return {
      faithful: false,
      score: 0.0,
      reason: `Hallucinated file path: '${finding.file}' is not present in this PR diff.`,
      evidenceHash: null
    };
  }

  const lineContent = file.addedLines.get(finding.line);
  if (lineContent === undefined) {
    return {
      faithful: false,
      score: 0.0,
      reason: `Hallucinated line citation: ${finding.file}:${finding.line} is not an added line in this PR diff.`,
      evidenceHash: null
    };
  }

  if (finding.quote) {
    const normLine = lineContent.trim();
    const normQuote = String(finding.quote).trim();
    if (!normLine.includes(normQuote)) {
      return {
        faithful: false,
        score: 0.0,
        reason: `Hallucinated code quote: '${normQuote}' does not appear on ${finding.file}:${finding.line}.`,
        evidenceHash: null
      };
    }
  }

  const evidenceHash = crypto
    .createHash("sha256")
    .update(`${finding.file}:${finding.line}:${lineContent}`)
    .digest("hex")
    .slice(0, 16);

  return {
    faithful: true,
    score: 1.0,
    reason: `Verified verbatim on ${finding.file}:${finding.line}.`,
    evidenceHash
  };
}

/**
 * Score a full review output against the PR diff + ground-truth expected rule violations.
 */
export function evaluateReviewRun({ rawCandidates, verifiedFindings, rejectedHallucinations, expectedViolations }) {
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

  const precision = predictedKeys.size === 0 ? (expectedKeys.size === 0 ? 1.0 : 0.0) : tp / predictedKeys.size;
  const recall = expectedKeys.size === 0 ? 1.0 : tp / expectedKeys.size;

  // Faithfulness of emitted findings (after grounding gate)
  const emittedFaithfulness =
    verifiedFindings.length === 0
      ? 1.0
      : verifiedFindings.reduce((acc, f) => acc + (f.faithfulnessScore ?? 1.0), 0) /
        verifiedFindings.length;

  // Hallucination rate among emitted findings (ungrounded findings that leaked through)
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
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    tp,
    fp,
    fn
  };
}
