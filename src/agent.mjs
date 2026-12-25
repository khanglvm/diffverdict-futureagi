import fs from "node:fs";
import { parseUnifiedDiff } from "./diff-parser.mjs";
import { runAstStaticAnalysis } from "./ast-analyzer.mjs";
import { runLegacyRegexProposal } from "./legacy-regex.mjs";
import { resolveLlmConfig, runLlmReviewPass } from "./llm-provider.mjs";
import { evaluateFindingFaithfulness, runFutureAgiCloudGroundedness } from "./evaluator.mjs";
import { EpisodicMemoryStore } from "./memory.mjs";
import { TraceAIRecorder, FISpanKind, SemanticConventions, ProjectType } from "./tracer.mjs";

export function loadTeamRules(configPath = ".diffverdict.json") {
  const raw = fs.readFileSync(configPath, "utf8");
  return JSON.parse(raw);
}

/**
 * Execute a full traced, grounded PR review and merge-gate run.
 */
export async function reviewPullRequest({
  prId = "PR-local",
  diffText,
  rulesConfig,
  memoryStore = null,
  injectedProposals = [],
  analyzerMode = "ast",
  llmConfig = null,
  enableGroundingGate = true,
  enableCloudEval = false,
  buggyLegacyLineTracking = false,
  projectName = "diffverdict-pr-agent",
  projectType = ProjectType.OBSERVE,
  projectVersionName = "v2.0.0",
  otlpEndpoint = null
}) {
  const runStartMs = performance.now();
  const resolvedLlm = resolveLlmConfig(llmConfig);
  const willRunRealLlm =
    resolvedLlm.provider !== "none" &&
    !((resolvedLlm.provider === "openai" || resolvedLlm.provider === "gemini") && !resolvedLlm.apiKey);

  const tracer = await TraceAIRecorder.create({
    projectName,
    projectType,
    projectVersionName,
    otlpEndpoint,
    includeLlmGroundedness: willRunRealLlm
  });

  const diffSnippet = String(diffText || "").slice(0, 4000);

  const rootSpan = tracer.startSpan("diffverdict.review_pr", {
    kind: FISpanKind.AGENT,
    attributes: {
      "pr.id": prId,
      [SemanticConventions.INPUT_VALUE]: diffSnippet,
      "agent.analyzer_mode": analyzerMode,
      "agent.grounding_gate_enabled": enableGroundingGate,
      "agent.legacy_line_bug": buggyLegacyLineTracking
    }
  });

  // Step 1: Parse unified git diff
  const parseSpan = tracer.startSpan("tool.parse_unified_diff", {
    kind: FISpanKind.TOOL,
    parentContext: rootSpan.context,
    attributes: { "diff.bytes": Buffer.byteLength(diffText || "", "utf8") }
  });
  const parsedFiles = parseUnifiedDiff(diffText, { buggyLegacyLineTracking });
  const totalAddedLines = parsedFiles.reduce((acc, f) => acc + f.addedLines.size, 0);
  parseSpan.setAttributes({
    "diff.files_changed": parsedFiles.length,
    "diff.added_lines": totalAddedLines
  });
  parseSpan.end();

  // Step 2: Load episodic waivers (isolated empty in-memory store unless memoryStore is passed)
  const memSpan = tracer.startSpan("tool.recall_episodic_memory", {
    kind: FISpanKind.TOOL,
    parentContext: rootSpan.context
  });
  const memory = memoryStore || new EpisodicMemoryStore(null);
  const memSummary = memory.getSummary();
  memSpan.setAttributes({
    "memory.active_waivers": memSummary.activeWaivers,
    "memory.prior_episodes": memSummary.totalEpisodes,
    "memory.persistent": Boolean(memoryStore && memoryStore.filePath)
  });
  memSpan.end();

  // Step 3: Static analysis (Babel AST + Python structural rules, or legacy regex for ablation)
  const staticSpan = tracer.startSpan("tool.ast_static_analysis", {
    kind: FISpanKind.TOOL,
    parentContext: rootSpan.context,
    attributes: {
      "analyzer.mode": analyzerMode,
      "rules.count": rulesConfig.rules.length
    }
  });
  const staticFindings =
    analyzerMode === "legacy-regex"
      ? runLegacyRegexProposal(parsedFiles, rulesConfig)
      : runAstStaticAnalysis(parsedFiles, rulesConfig);
  staticSpan.setAttribute("candidates.static_count", staticFindings.length);
  staticSpan.end();

  // Step 4: Candidate proposal pass
  // Only emit an LLM span with gen_ai.* attributes when a real LLM provider runs.
  // In deterministic-only mode, emit a TOOL span with no fake gen_ai.* attributes.
  let llmResult;
  if (willRunRealLlm) {
    const llmSpan = tracer.startSpan("llm.propose_candidate_findings", {
      kind: FISpanKind.LLM,
      parentContext: rootSpan.context,
      attributes: {
        [SemanticConventions.INPUT_VALUE]: diffSnippet
      }
    });
    llmResult = await runLlmReviewPass({ diffText, rulesConfig, llmConfig });
    const totalCandidatesCount = staticFindings.length + llmResult.findings.length + injectedProposals.length;
    llmSpan.setAttributes({
      [SemanticConventions.GEN_AI_PROVIDER_NAME]: llmResult.provider,
      [SemanticConventions.GEN_AI_REQUEST_MODEL]: llmResult.model,
      [SemanticConventions.GEN_AI_USAGE_INPUT_TOKENS]: llmResult.inputTokens,
      [SemanticConventions.GEN_AI_USAGE_OUTPUT_TOKENS]: llmResult.outputTokens,
      [SemanticConventions.GEN_AI_USAGE_TOTAL_TOKENS]: llmResult.totalTokens,
      [SemanticConventions.GEN_AI_COST_TOTAL]: llmResult.estimatedCostUsd,
      [SemanticConventions.OUTPUT_VALUE]: JSON.stringify({
        findings: llmResult.findings,
        staticCandidates: staticFindings.length,
        injectedCandidates: injectedProposals.length
      }),
      "llm.executed": llmResult.executed,
      "llm.latency_ms": llmResult.latencyMs,
      "llm.schema_valid": llmResult.schemaValid,
      "candidates.total": totalCandidatesCount
    });
    if (llmResult.error) {
      llmSpan.addEvent("llm_provider_fallback", { error: llmResult.error, provider: llmResult.provider });
    }
    llmSpan.end();
  } else {
    const detSpan = tracer.startSpan("tool.deterministic_review_pass", {
      kind: FISpanKind.TOOL,
      parentContext: rootSpan.context,
      attributes: {
        "review.mode": "deterministic-only"
      }
    });
    llmResult = await runLlmReviewPass({ diffText, rulesConfig, llmConfig });
    const totalCandidatesCount = staticFindings.length + injectedProposals.length;
    detSpan.setAttributes({
      "candidates.static_count": staticFindings.length,
      "candidates.injected_count": injectedProposals.length,
      "candidates.total": totalCandidatesCount
    });
    detSpan.end();
  }

  const rawCandidates = [...staticFindings, ...llmResult.findings, ...injectedProposals];

  // Step 5: Diff-Citation Grounding & Future AGI Local Evaluation Guardrail
  const guardSpan = tracer.startSpan("guardrail.verify_citations_and_faithfulness", {
    kind: FISpanKind.GUARDRAIL,
    parentContext: rootSpan.context,
    attributes: { "guardrail.enabled": enableGroundingGate }
  });

  const canonicalFiles = buggyLegacyLineTracking
    ? parseUnifiedDiff(diffText, { buggyLegacyLineTracking: false })
    : parsedFiles;

  const verifiedFindings = [];
  const rejectedHallucinations = [];
  const waivedFindings = [];
  const humanEscalations = [];
  const seenKeys = new Set();

  for (const cand of rawCandidates) {
    const dedupeKey = `${cand.ruleId}|${cand.file}|${cand.line ?? "repo"}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const evalRes = evaluateFindingFaithfulness(cand, canonicalFiles, rulesConfig);

    if (enableGroundingGate && !evalRes.faithful) {
      rejectedHallucinations.push({
        ...cand,
        faithfulnessScore: evalRes.score,
        fiLocalFaithfulness: evalRes.fiLocalFaithfulness,
        fiLocalGroundedness: evalRes.fiLocalGroundedness,
        rejectionReason: evalRes.reason
      });
      guardSpan.addEvent("hallucination_blocked", {
        ruleId: cand.ruleId,
        file: cand.file,
        line: cand.line ?? -1,
        fiLocalFaithfulness: evalRes.fiLocalFaithfulness,
        reason: evalRes.reason
      });
      continue;
    }

    const waiver = memory.findWaiver(cand.ruleId, cand.file);
    if (waiver) {
      waivedFindings.push({ ...cand, waiver });
      guardSpan.addEvent("finding_waived_by_memory", { ruleId: cand.ruleId, file: cand.file });
      continue;
    }

    const enriched = {
      ...cand,
      faithfulnessScore: evalRes.score,
      fiLocalFaithfulness: evalRes.fiLocalFaithfulness,
      fiLocalGroundedness: evalRes.fiLocalGroundedness,
      fiEvalMode: evalRes.fiEvalMode,
      evidenceHash: evalRes.evidenceHash,
      verificationNote: evalRes.reason,
      isHallucinated: !evalRes.faithful
    };

    if ((cand.confidence ?? 1.0) < (rulesConfig.humanApprovalConfidenceThreshold ?? 0.8)) {
      humanEscalations.push(enriched);
      guardSpan.addEvent("escalated_to_human", {
        ruleId: cand.ruleId,
        confidence: cand.confidence
      });
    } else {
      verifiedFindings.push(enriched);
    }
  }

  const meanFiLocalFaithfulness =
    verifiedFindings.length === 0
      ? 1.0
      : Number(
          (
            verifiedFindings.reduce((s, f) => s + (f.fiLocalFaithfulness ?? 1.0), 0) /
            verifiedFindings.length
          ).toFixed(4)
        );

  guardSpan.setAttributes({
    "guardrail.verified_count": verifiedFindings.length,
    "guardrail.hallucinations_blocked": rejectedHallucinations.length,
    "guardrail.waived_count": waivedFindings.length,
    "guardrail.human_escalations": humanEscalations.length,
    "guardrail.fi_local_faithfulness": meanFiLocalFaithfulness
  });
  guardSpan.end();

  // Step 6: Compute merge gate verdict + enforce minFaithfulness + optional Future AGI Cloud Groundedness check
  const evalSpan = tracer.startSpan("evaluator.emit_merge_verdict", {
    kind: FISpanKind.EVALUATOR,
    parentContext: rootSpan.context
  });

  const meanFaithfulness =
    verifiedFindings.length === 0
      ? 1.0
      : Number(
          (
            verifiedFindings.reduce((s, f) => s + f.faithfulnessScore, 0) /
            verifiedFindings.length
          ).toFixed(4)
        );

  const minFaithfulness = typeof rulesConfig?.minFaithfulness === "number"
    ? rulesConfig.minFaithfulness
    : 0.9;
  const faithfulnessGatePassed = meanFaithfulness >= minFaithfulness;

  const hasBlocking = verifiedFindings.some((f) =>
    ["critical", "high"].includes(String(f.severity || "").toLowerCase())
  );
  let verdict = "APPROVE";
  if (hasBlocking) {
    verdict = "BLOCK";
  } else if (!faithfulnessGatePassed || humanEscalations.length > 0 || verifiedFindings.length > 0) {
    verdict = "NEEDS_HUMAN";
  }

  const verifiedFindingsSummary = verifiedFindings.map((f) => ({
    ruleId: f.ruleId,
    severity: f.severity,
    file: f.file,
    line: f.line,
    quote: f.quote,
    message: f.message
  }));

  let cloudEvalStatus = { executed: false, score: null, reason: "disabled_or_no_fi_keys", raw: null };
  if (enableCloudEval && verifiedFindings.length > 0) {
    cloudEvalStatus = await runFutureAgiCloudGroundedness({
      input: diffSnippet,
      output: verifiedFindings
        .map((f) => `${f.ruleId} ${f.file}:${f.line ?? "repo"} ${f.quote || ""} - ${f.message}`)
        .join("\n")
    });
  }

  const totalLatencyMs = Number((performance.now() - runStartMs).toFixed(3));

  evalSpan.setAttributes({
    "verdict.decision": verdict,
    "eval.faithfulness": meanFaithfulness,
    "eval.min_faithfulness": minFaithfulness,
    "eval.faithfulness_gate_passed": faithfulnessGatePassed,
    "eval.fi_local_faithfulness": meanFiLocalFaithfulness,
    "eval.cloud_executed": Boolean(cloudEvalStatus.executed),
    "eval.total_latency_ms": totalLatencyMs
  });
  evalSpan.end();

  // Step 7: Record episode in crash-safe memory when a persistent store was supplied
  if (memoryStore) {
    memoryStore.recordEpisode({
      prId,
      verdict,
      filesChanged: parsedFiles.length,
      verifiedCount: verifiedFindings.length,
      hallucinationsBlocked: rejectedHallucinations.length,
      faithfulness: meanFaithfulness,
      fiLocalFaithfulness: meanFiLocalFaithfulness,
      traceId: tracer.traceId
    });
  }

  rootSpan.setAttributes({
    [SemanticConventions.OUTPUT_VALUE]: JSON.stringify({
      verdict,
      faithfulnessGatePassed,
      verifiedFindings: verifiedFindingsSummary,
      hallucinationsBlocked: rejectedHallucinations.length
    }),
    "verdict.decision": verdict,
    "eval.faithfulness": meanFaithfulness,
    "eval.min_faithfulness": minFaithfulness,
    "eval.faithfulness_gate_passed": faithfulnessGatePassed,
    "eval.fi_local_faithfulness": meanFiLocalFaithfulness,
    "eval.total_latency_ms": totalLatencyMs
  });
  rootSpan.end();

  const otlpStatus = await tracer.flush();
  const traceJson = tracer.toJSON();
  const otlpTrace = tracer.toOTLP();
  await tracer.shutdown();

  return {
    prId,
    verdict,
    filesChanged: parsedFiles.map((f) => f.newPath),
    rawCandidates,
    verifiedFindings,
    rejectedHallucinations,
    waivedFindings,
    humanEscalations,
    faithfulness: meanFaithfulness,
    minFaithfulness,
    faithfulnessGatePassed,
    fiLocalFaithfulness: meanFiLocalFaithfulness,
    cloudEvalStatus,
    llmMetrics: {
      provider: llmResult.provider,
      model: llmResult.model,
      executed: llmResult.executed,
      inputTokens: llmResult.inputTokens,
      outputTokens: llmResult.outputTokens,
      totalTokens: llmResult.totalTokens,
      estimatedCostUsd: llmResult.estimatedCostUsd,
      latencyMs: llmResult.latencyMs,
      schemaValid: llmResult.schemaValid,
      error: llmResult.error
    },
    latencyMs: totalLatencyMs,
    trace: traceJson,
    otlpTrace,
    otlpStatus
  };
}
