import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseUnifiedDiff } from "./diff-parser.mjs";
import { runAstStaticAnalysis } from "./ast-analyzer.mjs";
import { runLegacyRegexProposal } from "./legacy-regex.mjs";
import { runLlmReviewPass } from "./llm-provider.mjs";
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

  const tracer = new TraceAIRecorder({
    projectName,
    projectType,
    projectVersionName,
    otlpEndpoint
  });

  const rootSpan = tracer.startSpan("diffverdict.review_pr", {
    kind: FISpanKind.AGENT,
    attributes: {
      "pr.id": prId,
      [SemanticConventions.INPUT_VALUE]: `${prId} (${Buffer.byteLength(diffText || "", "utf8")} bytes)`,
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

  // Step 2: Load episodic waivers from crash-safe memory
  const memSpan = tracer.startSpan("tool.recall_episodic_memory", {
    kind: FISpanKind.TOOL,
    parentContext: rootSpan.context
  });
  const ephemeralMemPath = path.join(os.tmpdir(), "diffverdict-ephemeral-mem.json");
  const memory = memoryStore || new EpisodicMemoryStore(ephemeralMemPath);
  const memSummary = memory.getSummary();
  memSpan.setAttributes({
    "memory.active_waivers": memSummary.activeWaivers,
    "memory.prior_episodes": memSummary.totalEpisodes
  });
  memSpan.end();

  // Step 3: Compiler-backed AST & structural static analysis (or legacy regex for ablation)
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

  // Step 4: Pluggable LLM review pass (OpenAI-compatible / Gemini / Ollama / deterministic fallback)
  const llmSpan = tracer.startSpan("llm.propose_candidate_findings", {
    kind: FISpanKind.LLM,
    parentContext: rootSpan.context,
    attributes: {
      "diff.context": String(diffText || "").slice(0, 2000),
      [SemanticConventions.INPUT_VALUE]: `Review ${prId} (${parsedFiles.length} files, +${totalAddedLines} lines)`
    }
  });
  const llmResult = await runLlmReviewPass({ diffText, rulesConfig, llmConfig });
  const rawCandidates = [...staticFindings, ...llmResult.findings, ...injectedProposals];
  llmSpan.setAttributes({
    [SemanticConventions.GEN_AI_PROVIDER_NAME]: llmResult.provider,
    [SemanticConventions.GEN_AI_REQUEST_MODEL]: llmResult.model,
    [SemanticConventions.GEN_AI_USAGE_INPUT_TOKENS]: llmResult.inputTokens,
    [SemanticConventions.GEN_AI_USAGE_OUTPUT_TOKENS]: llmResult.outputTokens,
    [SemanticConventions.GEN_AI_USAGE_TOTAL_TOKENS]: llmResult.totalTokens,
    [SemanticConventions.GEN_AI_COST_TOTAL]: llmResult.estimatedCostUsd,
    [SemanticConventions.OUTPUT_VALUE]: JSON.stringify({
      staticCandidates: staticFindings.length,
      llmCandidates: llmResult.findings.length,
      injectedCandidates: injectedProposals.length
    }),
    "llm.executed": llmResult.executed,
    "llm.latency_ms": llmResult.latencyMs,
    "llm.schema_valid": llmResult.schemaValid,
    "candidates.total": rawCandidates.length
  });
  if (llmResult.error) {
    llmSpan.addEvent("llm_provider_fallback", { error: llmResult.error, provider: llmResult.provider });
  }
  llmSpan.end();

  // Step 5: Future AGI Grounding & Faithfulness Guardrail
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

    const evalRes = evaluateFindingFaithfulness(cand, canonicalFiles);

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

  // Step 6: Compute merge gate verdict + optional live Future AGI Cloud Groundedness check
  const evalSpan = tracer.startSpan("evaluator.emit_merge_verdict", {
    kind: FISpanKind.EVALUATOR,
    parentContext: rootSpan.context
  });

  const hasBlocking = verifiedFindings.some((f) =>
    ["critical", "high"].includes(String(f.severity || "").toLowerCase())
  );
  let verdict = "APPROVE";
  if (hasBlocking) {
    verdict = "BLOCK";
  } else if (humanEscalations.length > 0 || verifiedFindings.length > 0) {
    verdict = "NEEDS_HUMAN";
  }

  const meanFaithfulness =
    verifiedFindings.length === 0
      ? 1.0
      : Number(
          (
            verifiedFindings.reduce((s, f) => s + f.faithfulnessScore, 0) /
            verifiedFindings.length
          ).toFixed(4)
        );

  let cloudEvalStatus = { executed: false, reason: "disabled_or_no_fi_keys" };
  if (enableCloudEval && verifiedFindings.length > 0) {
    cloudEvalStatus = await runFutureAgiCloudGroundedness({
      query: `Audit merge verdict ${verdict} for ${prId}`,
      response: verifiedFindings.map((f) => `${f.ruleId} ${f.file}:${f.line} ${f.quote} - ${f.message}`).join("\n"),
      context: String(diffText || "").slice(0, 4000)
    });
  }

  const totalLatencyMs = Number((performance.now() - runStartMs).toFixed(3));

  evalSpan.setAttributes({
    "verdict.decision": verdict,
    "eval.faithfulness": meanFaithfulness,
    "eval.fi_local_faithfulness": meanFiLocalFaithfulness,
    "eval.cloud_executed": Boolean(cloudEvalStatus.executed),
    "eval.total_latency_ms": totalLatencyMs
  });
  evalSpan.end();

  // Step 7: Record episode in crash-safe memory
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
      verifiedFindings: verifiedFindings.length,
      hallucinationsBlocked: rejectedHallucinations.length
    }),
    "verdict.decision": verdict,
    "eval.faithfulness": meanFaithfulness,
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
