import { jsonSchema } from "@future-agi/ai-evaluation/local";

export const LLM_FINDING_SCHEMA = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          ruleId: { type: "string" },
          severity: { type: "string" },
          scope: { type: "string" },
          file: { type: "string" },
          line: { type: "number" },
          quote: { type: "string" },
          message: { type: "string" },
          confidence: { type: "number" }
        },
        required: ["ruleId", "severity", "file", "message"]
      }
    }
  },
  required: ["findings"]
};

const MODEL_PRICING_PER_1M = {
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "gemini-2.5-flash": { input: 0.15, output: 0.6 },
  "gemini-2.0-flash": { input: 0.1, output: 0.4 }
};

function estimateCostUsd(model, inputTokens, outputTokens, provider) {
  if (provider === "ollama" || provider === "none") return 0;
  const price = MODEL_PRICING_PER_1M[model] || { input: 0.15, output: 0.6 };
  return Number(
    (((inputTokens / 1_000_000) * price.input) + ((outputTokens / 1_000_000) * price.output)).toFixed(6)
  );
}

function buildReviewPrompt(diffText, rulesConfig) {
  const rulesSummary = (rulesConfig?.rules || []).map((r) => ({
    id: r.id,
    severity: r.severity,
    description: r.description
  }));
  return [
    "You are a senior security and reliability PR reviewer.",
    "Inspect the unified git diff strictly against the repository rules below.",
    "Every finding MUST cite an exact changed file path, exact added line number (+ line), and verbatim code quote from that line.",
    'Return ONLY JSON matching: {"findings":[{"ruleId":"SEC-002","severity":"critical","scope":"line","file":"src/a.js","line":12,"quote":"exact snippet","message":"concise explanation","confidence":0.92}]}',
    "If no violations exist, return {\"findings\":[]}.",
    "Rules:",
    JSON.stringify(rulesSummary),
    "Unified Diff:",
    String(diffText || "").slice(0, 12000)
  ].join("\n");
}

function extractJsonObject(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return "{}";
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) return fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) return text.slice(start, end + 1);
  return text;
}

async function fetchWithTimeout(url, options, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function resolveLlmConfig(explicitConfig = null) {
  if (explicitConfig) {
    return {
      provider: explicitConfig.provider || "none",
      model: explicitConfig.model || null,
      apiKey: explicitConfig.apiKey || null,
      baseUrl: explicitConfig.baseUrl || null,
      timeoutMs: explicitConfig.timeoutMs ?? 15000
    };
  }

  const envProvider = (process.env.LLM_PROVIDER || "").toLowerCase();
  if (envProvider === "none" || envProvider === "off") {
    return { provider: "none", model: null, apiKey: null, baseUrl: null, timeoutMs: 15000 };
  }

  if (envProvider === "ollama" || (!envProvider && process.env.OLLAMA_MODEL)) {
    return {
      provider: "ollama",
      model: process.env.OLLAMA_MODEL || process.env.LLM_MODEL || "qwen2.5-coder:7b",
      apiKey: null,
      baseUrl: (process.env.OLLAMA_HOST || "http://127.0.0.1:11434").replace(/\/$/, ""),
      timeoutMs: Number(process.env.LLM_TIMEOUT_MS || 20000)
    };
  }

  if (envProvider === "gemini" || (!envProvider && process.env.GEMINI_API_KEY)) {
    return {
      provider: "gemini",
      model: process.env.GEMINI_MODEL || process.env.LLM_MODEL || "gemini-2.5-flash",
      apiKey: process.env.GEMINI_API_KEY || process.env.LLM_API_KEY || null,
      baseUrl: (process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, ""),
      timeoutMs: Number(process.env.LLM_TIMEOUT_MS || 15000)
    };
  }

  const openaiKey = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY;
  if (envProvider === "openai" || openaiKey) {
    return {
      provider: "openai",
      model: process.env.LLM_MODEL || "gpt-4o-mini",
      apiKey: openaiKey || null,
      baseUrl: (process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, ""),
      timeoutMs: Number(process.env.LLM_TIMEOUT_MS || 15000)
    };
  }

  return { provider: "none", model: null, apiKey: null, baseUrl: null, timeoutMs: 15000 };
}

/**
 * Pluggable LLM PR review provider supporting:
 * - OpenAI-compatible APIs (OpenAI, OpenRouter, Together, Groq, vLLM)
 * - Google Gemini REST API (free-tier compatible)
 * - Ollama local LLM (zero-cost local inference)
 * - Clean deterministic AST-only offline fallback when no LLM provider is configured
 *
 * Validates structured JSON responses with @future-agi/ai-evaluation/local jsonSchema().
 */
export async function runLlmReviewPass({ diffText, rulesConfig, llmConfig = null }) {
  const cfg = resolveLlmConfig(llmConfig);
  const t0 = performance.now();

  if (cfg.provider === "none" || ((cfg.provider === "openai" || cfg.provider === "gemini") && !cfg.apiKey)) {
    return {
      executed: false,
      provider: "none",
      model: "ast-deterministic-only",
      findings: [],
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      latencyMs: Number((performance.now() - t0).toFixed(3)),
      schemaValid: true,
      error: null
    };
  }

  const prompt = buildReviewPrompt(diffText, rulesConfig);
  let rawContent = "";
  let inputTokens = 0;
  let outputTokens = 0;

  try {
    if (cfg.provider === "openai") {
      const res = await fetchWithTimeout(
        `${cfg.baseUrl}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${cfg.apiKey}`
          },
          body: JSON.stringify({
            model: cfg.model,
            temperature: 0,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: "Return strictly grounded JSON code review findings." },
              { role: "user", content: prompt }
            ]
          })
        },
        cfg.timeoutMs
      );
      if (!res.ok) {
        throw new Error(`OpenAI-compatible endpoint returned HTTP ${res.status}`);
      }
      const data = await res.json();
      rawContent = data?.choices?.[0]?.message?.content || "{}";
      inputTokens = Number(data?.usage?.prompt_tokens || 0);
      outputTokens = Number(data?.usage?.completion_tokens || 0);
    } else if (cfg.provider === "gemini") {
      const url = `${cfg.baseUrl}/models/${encodeURIComponent(cfg.model)}:generateContent`;
      const res = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": cfg.apiKey
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0,
              responseMimeType: "application/json"
            }
          })
        },
        cfg.timeoutMs
      );
      if (!res.ok) {
        throw new Error(`Gemini endpoint returned HTTP ${res.status}`);
      }
      const data = await res.json();
      rawContent = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
      inputTokens = Number(data?.usageMetadata?.promptTokenCount || 0);
      outputTokens = Number(data?.usageMetadata?.candidatesTokenCount || 0);
    } else if (cfg.provider === "ollama") {
      const res = await fetchWithTimeout(
        `${cfg.baseUrl}/api/chat`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: cfg.model,
            stream: false,
            format: "json",
            options: { temperature: 0 },
            messages: [{ role: "user", content: prompt }]
          })
        },
        cfg.timeoutMs
      );
      if (!res.ok) {
        throw new Error(`Ollama endpoint returned HTTP ${res.status}`);
      }
      const data = await res.json();
      rawContent = data?.message?.content || "{}";
      inputTokens = Number(data?.prompt_eval_count || 0);
      outputTokens = Number(data?.eval_count || 0);
    } else {
      throw new Error(`Unsupported LLM provider: ${cfg.provider}`);
    }

    const jsonText = extractJsonObject(rawContent);
    const schemaCheck = jsonSchema(jsonText, { schema: LLM_FINDING_SCHEMA });
    let findings = [];
    if (schemaCheck.passed) {
      const parsed = JSON.parse(jsonText);
      findings = (parsed.findings || []).map((f) => ({
        ruleId: String(f.ruleId || "LLM-001"),
        severity: String(f.severity || "medium").toLowerCase(),
        scope: f.scope === "repo" ? "repo" : "line",
        file: String(f.file || ""),
        line: typeof f.line === "number" ? f.line : null,
        quote: f.quote != null ? String(f.quote) : null,
        message: String(f.message || ""),
        confidence: typeof f.confidence === "number" ? f.confidence : 0.85,
        source: `llm:${cfg.provider}:${cfg.model}`
      }));
    }

    const totalTokens = inputTokens + outputTokens;
    return {
      executed: true,
      provider: cfg.provider,
      model: cfg.model,
      findings,
      inputTokens,
      outputTokens,
      totalTokens,
      estimatedCostUsd: estimateCostUsd(cfg.model, inputTokens, outputTokens, cfg.provider),
      latencyMs: Number((performance.now() - t0).toFixed(3)),
      schemaValid: Boolean(schemaCheck.passed),
      schemaReason: schemaCheck.reason || null,
      error: null
    };
  } catch (err) {
    return {
      executed: true,
      provider: cfg.provider,
      model: cfg.model,
      findings: [],
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      estimatedCostUsd: estimateCostUsd(cfg.model, inputTokens, outputTokens, cfg.provider),
      latencyMs: Number((performance.now() - t0).toFixed(3)),
      schemaValid: false,
      error: err.message
    };
  }
}
