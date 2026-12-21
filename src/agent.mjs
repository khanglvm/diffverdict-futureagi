import fs from "node:fs";
import path from "node:path";
import { parseUnifiedDiff } from "./diff-parser.mjs";
import { evaluateFindingFaithfulness } from "./evaluator.mjs";
import { EpisodicMemoryStore } from "./memory.mjs";
import { TraceAIRecorder } from "./tracer.mjs";

export function loadTeamRules(configPath = ".diffverdict.json") {
  const raw = fs.readFileSync(configPath, "utf8");
  return JSON.parse(raw);
}

function matchesPathFilters(filePath, rule) {
  if (Array.isArray(rule.includePaths) && rule.includePaths.length > 0) {
    if (!rule.includePaths.some((p) => filePath.includes(p))) return false;
  }
  if (Array.isArray(rule.excludePaths) && rule.excludePaths.length > 0) {
    if (rule.excludePaths.some((p) => filePath.includes(p))) return false;
  }
  return true;
}

/**
 * Deterministic rule scanner over parsed diff hunks.
 */
function runDeterministicRuleProposal(parsedFiles, rulesConfig) {
  const candidates = [];
  for (const rule of rulesConfig.rules) {
    if (rule.type === "require_test_file") {
      if (!rulesConfig.requireTestsForSrcChanges) continue;
      const srcFiles = parsedFiles.filter(
        (f) => f.newPath.startsWith("src/") && f.addedLines.size > 0
      );
      const hasTest = parsedFiles.some(
        (f) => f.newPath.startsWith("tests/") || /\.test\.|\.spec\./.test(f.newPath)
      );
      if (srcFiles.length > 0 && !hasTest) {
        candidates.push({
          ruleId: rule.id,
          severity: rule.severity,
          scope: "repo",
          file: srcFiles[0].newPath,
          line: null,
          quote: null,
          message: rule.description,
          confidence: 0.95,
          source: "rule-engine"
        });
      }
      continue;
    }

    const regex = new RegExp(rule.pattern, "i");
    for (const file of parsedFiles) {
      if (!matchesPathFilters(file.newPath, rule)) continue;
      for (const [lineNo, content] of file.addedLines.entries()) {
        const match = content.match(regex);
        if (match) {
          candidates.push({
            ruleId: rule.id,
            severity: rule.severity,
            scope: "line",
            file: file.newPath,
            line: lineNo,
            quote: match[0],
            message: `${rule.description} Found '${match[0].slice(0, 40)}'.`,
            confidence: 0.96,
            source: "rule-engine"
          });
        }
      }
    }
  }
  return candidates;
}

/**
 * Optional OpenAI-compatible LLM proposal step (activates only when LLM_API_KEY is provided).
 */
async function runOptionalLlmProposal(diffText, rulesConfig) {
  const apiKey = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY;
  if (!apiKey) return [];
  const baseUrl = (process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const model = process.env.LLM_MODEL || "gpt-4o-mini";
  const prompt = [
    "Review this unified git diff strictly against the team rules below.",
    "Return JSON: {\"findings\": [{\"ruleId\", \"severity\", \"scope\": \"line\", \"file\", \"line\", \"quote\", \"message\", \"confidence\"}]}.",
    "Rules:",
    JSON.stringify(rulesConfig.rules.map((r) => ({ id: r.id, severity: r.severity, description: r.description }))),
    "Diff:",
    diffText.slice(0, 8000)
  ].join("\n");

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }]
      })
    });
    if (!res.ok) return [];
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content || "{}";
    const parsed = JSON.parse(content);
    return Array.isArray(parsed.findings)
      ? parsed.findings.map((f) => ({ ...f, source: `llm:${model}` }))
      : [];
  } catch {
    return [];
  }
}

/**
 * Execute a full traced, grounded PR review & merge-gate run.
 */
export async function reviewPullRequest({
  prId = "PR-local",
  diffText,
  rulesConfig,
  memoryStore = null,
  injectedProposals = [],
  enableGroundingGate = true,
  buggyLegacyLineTracking = false,
  projectName = "diffverdict-pr-agent"
}) {
  const tracer = new TraceAIRecorder({ projectName, projectType: "OBSERVE" });
  const rootSpan = tracer.startSpan("diffverdict.review_pr", {
    kind: "AGENT",
    attributes: {
      "pr.id": prId,
      "agent.grounding_gate_enabled": enableGroundingGate,
      "agent.legacy_line_bug": buggyLegacyLineTracking
    }
  });

  // Step 1: Parse unified git diff
  const parseSpan = tracer.startSpan("tool.parse_unified_diff", {
    kind: "TOOL",
    parentSpanId: rootSpan.spanId,
    attributes: { "diff.bytes": Buffer.byteLength(diffText || "", "utf8") }
  });
  const parsedFiles = parseUnifiedDiff(diffText, { buggyLegacyLineTracking });
  const totalAddedLines = parsedFiles.reduce((acc, f) => acc + f.addedLines.size, 0);
  parseSpan.setAttribute("diff.files_changed", parsedFiles.length);
  parseSpan.setAttribute("diff.added_lines", totalAddedLines);
  parseSpan.end();

  // Step 2: Load episodic waivers from memory
  const memSpan = tracer.startSpan("tool.recall_episodic_memory", {
    kind: "TOOL",
    parentSpanId: rootSpan.spanId
  });
  const memory = memoryStore || new EpisodicMemoryStore("/Volumes/Bulk/tmp/.diffverdict-ephemeral-mem.json");
  const memSummary = memory.getSummary();
  memSpan.setAttribute("memory.active_waivers", memSummary.activeWaivers);
  memSpan.setAttribute("memory.prior_episodes", memSummary.totalEpisodes);
  memSpan.end();

  // Step 3: Propose candidate findings (deterministic rules + optional LLM + benchmark LLM candidates)
  const propSpan = tracer.startSpan("llm.propose_candidate_findings", {
    kind: "LLM",
    parentSpanId: rootSpan.spanId,
    attributes: { "rules.count": rulesConfig.rules.length }
  });
  const ruleFindings = runDeterministicRuleProposal(parsedFiles, rulesConfig);
  const llmFindings = await runOptionalLlmProposal(diffText, rulesConfig);
  const rawCandidates = [...ruleFindings, ...llmFindings, ...injectedProposals];
  propSpan.setAttribute("candidates.total", rawCandidates.length);
  propSpan.setAttribute("candidates.rule_engine", ruleFindings.length);
  propSpan.setAttribute("candidates.llm_or_external", llmFindings.length + injectedProposals.length);
  propSpan.end();

  // Step 4: Future AGI Grounding & Faithfulness Guardrail
  const guardSpan = tracer.startSpan("guardrail.verify_citations_and_faithfulness", {
    kind: "GUARDRAIL",
    parentSpanId: rootSpan.spanId,
    attributes: { "guardrail.enabled": enableGroundingGate }
  });

  // Always ground against an accurate reference parse when validating citations!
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

    const waiver = memory.findWaiver(cand.ruleId, cand.file);
    if (waiver) {
      waivedFindings.push({ ...cand, waiver });
      guardSpan.addEvent("finding_waived_by_memory", { ruleId: cand.ruleId, file: cand.file });
      continue;
    }

    const evalRes = evaluateFindingFaithfulness(cand, canonicalFiles);

    if (enableGroundingGate && !evalRes.faithful) {
      rejectedHallucinations.push({
        ...cand,
        faithfulnessScore: evalRes.score,
        rejectionReason: evalRes.reason
      });
      guardSpan.addEvent("hallucination_blocked", {
        ruleId: cand.ruleId,
        file: cand.file,
        line: cand.line ?? -1,
        reason: evalRes.reason
      });
      continue;
    }

    const enriched = {
      ...cand,
      faithfulnessScore: evalRes.score,
      evidenceHash: evalRes.evidenceHash,
      verificationNote: evalRes.reason,
      isHallucinated: !evalRes.faithful
    };

    if ((cand.confidence ?? 1.0) < (rulesConfig.humanApprovalConfidenceThreshold ?? 0.8)) {
      humanEscalations.push(enriched);
      guardSpan.addEvent("escalated_to_human", { ruleId: cand.ruleId, confidence: cand.confidence });
    } else {
      verifiedFindings.push(enriched);
    }
  }

  guardSpan.setAttribute("guardrail.verified_count", verifiedFindings.length);
  guardSpan.setAttribute("guardrail.hallucinations_blocked", rejectedHallucinations.length);
  guardSpan.setAttribute("guardrail.waived_count", waivedFindings.length);
  guardSpan.setAttribute("guardrail.human_escalations", humanEscalations.length);
  guardSpan.end();

  // Step 5: Compute merge gate verdict
  const evalSpan = tracer.startSpan("evaluator.emit_merge_verdict", {
    kind: "EVALUATOR",
    parentSpanId: rootSpan.spanId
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

  evalSpan.setAttribute("verdict.decision", verdict);
  evalSpan.setAttribute("eval.faithfulness", meanFaithfulness);
  evalSpan.end();

  // Step 6: Record episode in crash-safe memory
  if (memoryStore) {
    memoryStore.recordEpisode({
      prId,
      verdict,
      filesChanged: parsedFiles.length,
      verifiedCount: verifiedFindings.length,
      hallucinationsBlocked: rejectedHallucinations.length,
      faithfulness: meanFaithfulness,
      traceId: tracer.traceId
    });
  }

  rootSpan.setAttribute("verdict.decision", verdict);
  rootSpan.setAttribute("eval.faithfulness", meanFaithfulness);
  rootSpan.end();

  const otlpStatus = await tracer.flushToFutureAGI();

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
    trace: tracer.toJSON(),
    otlpStatus
  };
}
