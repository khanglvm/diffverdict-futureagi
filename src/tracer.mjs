import fs from "node:fs";
import path from "node:path";
import { context as otelContext, trace, SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import {
  register,
  ProjectType,
  EvalTag,
  EvalTagType,
  EvalSpanKind,
  EvalName,
  ModelChoices,
  SimpleSpanProcessor,
  BatchSpanProcessor,
  createSpanExporter,
  resolveTraceEndpoint,
  redactPiiInValue
} from "@traceai/fi-core";
import { SemanticConventions, FISpanKind } from "@traceai/fi-semantic-conventions";

export { FISpanKind, SemanticConventions, ProjectType, ModelChoices };

function hrTimeToMs(hrTime) {
  return hrTime[0] * 1000 + hrTime[1] / 1_000_000;
}

function hrTimeToUnixNano(hrTime) {
  return String(BigInt(hrTime[0]) * 1_000_000_000n + BigInt(hrTime[1]));
}

function toOtlpAnyValue(val) {
  if (typeof val === "string") return { stringValue: val };
  if (typeof val === "boolean") return { boolValue: val };
  if (typeof val === "number") {
    return Number.isInteger(val) ? { intValue: String(val) } : { doubleValue: val };
  }
  return { stringValue: JSON.stringify(val) };
}

function toOtlpAttributes(attrs = {}) {
  return Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([key, val]) => ({ key, value: toOtlpAnyValue(val) }));
}

function normalizeProjectType(projectType) {
  if (projectType === ProjectType.EXPERIMENT || String(projectType).toUpperCase() === "EXPERIMENT") {
    return ProjectType.EXPERIMENT;
  }
  return ProjectType.OBSERVE;
}

/**
 * Create and validate Future AGI EvalTags using EvalTag.create().
 * Only called when Future AGI credentials are configured (or in explicit validation tests).
 * Groundedness mapping uses only the valid keys ("input" and "output").
 */
export async function createDefaultExperimentEvalTags({
  model = ModelChoices.TURING_FLASH,
  includeLlmGroundedness = true
} = {}) {
  const tags = [];
  if (includeLlmGroundedness) {
    tags.push(
      await EvalTag.create({
        type: EvalTagType.OBSERVATION_SPAN,
        value: EvalSpanKind.LLM,
        eval_name: EvalName.GROUNDEDNESS,
        custom_eval_name: "diffverdict_groundedness",
        model,
        mapping: {
          input: SemanticConventions.INPUT_VALUE,
          output: SemanticConventions.OUTPUT_VALUE
        }
      })
    );
  }
  tags.push(
    await EvalTag.create({
      type: EvalTagType.OBSERVATION_SPAN,
      value: EvalSpanKind.AGENT,
      eval_name: EvalName.FACTUAL_ACCURACY,
      custom_eval_name: "diffverdict_factual_accuracy",
      model,
      mapping: {
        input: SemanticConventions.INPUT_VALUE,
        output: SemanticConventions.OUTPUT_VALUE
      }
    })
  );
  return tags;
}

function sanitizeAttributeValue(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    try {
      return redactPiiInValue(value);
    } catch {
      return value;
    }
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.every((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean")
      ? value
      : JSON.stringify(value);
  }
  return JSON.stringify(value);
}

function sanitizeAttributes(attrs = {}) {
  const out = {};
  for (const [k, v] of Object.entries(attrs)) {
    const clean = sanitizeAttributeValue(v);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

/**
 * Official Future AGI TraceAI + OpenTelemetry recorder.
 * Uses @traceai/fi-core's register(), FITracerProvider, EvalTag.create(), BatchSpanProcessor,
 * createSpanExporter(), and @traceai/fi-semantic-conventions.
 *
 * Offline-safe by default: when FI_API_KEY and FI_SECRET_KEY are absent, runs strictly in
 * local OBSERVE mode with zero EvalTags and zero outbound calls to api.futureagi.com.
 */
export class TraceAIRecorder {
  static async create(options = {}) {
    const fiApiKey = process.env.FI_API_KEY;
    const fiSecretKey = process.env.FI_SECRET_KEY;
    const hasFiKeys = Boolean(options.enableFutureAgiExport !== false && fiApiKey && fiSecretKey);
    const requestedType = normalizeProjectType(options.projectType);

    let validatedEvalTags = [];
    if (hasFiKeys && requestedType === ProjectType.EXPERIMENT) {
      validatedEvalTags = options.evalTags
        ? options.evalTags
        : await createDefaultExperimentEvalTags({
            includeLlmGroundedness: options.includeLlmGroundedness !== false
          });
    }

    return new TraceAIRecorder({
      ...options,
      _resolvedEvalTags: validatedEvalTags,
      _hasFiKeys: hasFiKeys
    });
  }

  constructor({
    projectName = "diffverdict-pr-agent",
    projectType = ProjectType.OBSERVE,
    projectVersionName = "v2.0.0",
    evalTags = null,
    otlpEndpoint = null,
    enableFutureAgiExport = true,
    _resolvedEvalTags = null,
    _hasFiKeys = null
  } = {}) {
    const fiApiKey = process.env.FI_API_KEY;
    const fiSecretKey = process.env.FI_SECRET_KEY;
    const hasFiKeys = _hasFiKeys !== null
      ? _hasFiKeys
      : Boolean(enableFutureAgiExport && fiApiKey && fiSecretKey);

    this.projectName = projectName;
    this.requestedProjectType = normalizeProjectType(projectType);
    // Only attach ProjectType.EXPERIMENT and EvalTags when FI keys are set,
    // so offline runs never fire unauthenticated network calls to api.futureagi.com.
    this.projectType = hasFiKeys ? this.requestedProjectType : ProjectType.OBSERVE;
    this.projectVersionName = projectVersionName;
    this.startedAtIso = new Date().toISOString();
    this.inMemoryExporter = new InMemorySpanExporter();
    this.exportTargets = ["in_memory_otel"];
    this.exportErrors = [];

    const processors = [new SimpleSpanProcessor(this.inMemoryExporter)];

    this.fiEndpoint = resolveTraceEndpoint(process.env.FI_OTLP_ENDPOINT);

    if (hasFiKeys) {
      const fiExporter = createSpanExporter({
        endpoint: this.fiEndpoint,
        headers: {
          "x-api-key": fiApiKey,
          "x-secret-key": fiSecretKey
        }
      });
      processors.push(new BatchSpanProcessor(fiExporter));
      this.exportTargets.push(`future_agi_otlp:${this.fiEndpoint}`);
    }

    const customOtlp = otlpEndpoint || process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    if (customOtlp) {
      const otlpExporter = new OTLPTraceExporter({ url: customOtlp });
      processors.push(new BatchSpanProcessor(otlpExporter));
      this.exportTargets.push(`otlp_http:${customOtlp}`);
    }

    const registerOptions = {
      projectName: this.projectName,
      projectType: this.projectType,
      spanProcessors: processors,
      setGlobalTracerProvider: false,
      verbose: false
    };

    if (hasFiKeys && this.projectType === ProjectType.EXPERIMENT) {
      registerOptions.projectVersionName = this.projectVersionName;
      registerOptions.evalTags = _resolvedEvalTags ?? evalTags ?? [];
    }

    this.evalTags = registerOptions.evalTags ?? [];
    this.provider = register(registerOptions);
    this.tracer = this.provider.getTracer("@diffverdict/agent", "2.0.0");
    this._traceId = null;
    this._flushedSpans = [];
  }

  get traceId() {
    if (this._traceId) return this._traceId;
    const spans = this.getFinishedSpans();
    return spans[0]?.spanContext().traceId || null;
  }

  startSpan(name, { kind = FISpanKind.TOOL, parentContext = null, attributes = {} } = {}) {
    const baseCtx = parentContext || otelContext.active();
    const spanAttrs = sanitizeAttributes({
      [SemanticConventions.FI_SPAN_KIND]: kind,
      "fi.project.name": this.projectName,
      "fi.project.type": this.projectType,
      ...attributes
    });

    const span = this.tracer.startSpan(name, { attributes: spanAttrs }, baseCtx);
    const sc = span.spanContext();
    if (!this._traceId) this._traceId = sc.traceId;
    const childContext = trace.setSpan(baseCtx, span);

    return {
      span,
      spanId: sc.spanId,
      traceId: sc.traceId,
      context: childContext,
      setAttribute(key, value) {
        const clean = sanitizeAttributeValue(value);
        if (clean !== undefined) span.setAttribute(key, clean);
      },
      setAttributes(map) {
        const cleanMap = sanitizeAttributes(map);
        for (const [k, v] of Object.entries(cleanMap)) {
          span.setAttribute(k, v);
        }
      },
      addEvent(eventName, eventAttrs = {}) {
        span.addEvent(eventName, sanitizeAttributes(eventAttrs));
      },
      recordException(err) {
        span.recordException(err);
      },
      end(statusCode = "OK", message = "") {
        const code =
          statusCode === "ERROR" || statusCode === SpanStatusCode.ERROR
            ? SpanStatusCode.ERROR
            : SpanStatusCode.OK;
        span.setStatus({ code, message });
        span.end();
      }
    };
  }

  getFinishedSpans() {
    const live = this.inMemoryExporter.getFinishedSpans();
    const spans = live.length > 0 ? live : this._flushedSpans;
    return [...spans].sort((a, b) => hrTimeToMs(a.startTime) - hrTimeToMs(b.startTime));
  }

  async flush() {
    try {
      await this.provider.forceFlush();
      this._flushedSpans = this.inMemoryExporter.getFinishedSpans();
      return {
        exported: this.exportTargets.length > 1,
        targets: [...this.exportTargets],
        fiEndpoint: this.fiEndpoint,
        spanCount: this._flushedSpans.length,
        reason:
          this.exportTargets.length > 1
            ? "exported_via_traceai_otel_processors"
            : "local_otel_only_no_fi_keys"
      };
    } catch (err) {
      this.exportErrors.push(err.message);
      return {
        exported: false,
        targets: [...this.exportTargets],
        fiEndpoint: this.fiEndpoint,
        spanCount: this.inMemoryExporter.getFinishedSpans().length,
        reason: err.message
      };
    }
  }

  async shutdown() {
    await this.flush();
    await this.provider.shutdown();
  }

  toOTLP() {
    const spans = this.getFinishedSpans();
    const resourceAttrs = spans[0]?.resource?.attributes || {
      "service.name": this.projectName,
      project_name: this.projectName,
      project_type: this.projectType
    };

    return {
      resourceSpans: [
        {
          resource: {
            attributes: toOtlpAttributes({
              "service.name": this.projectName,
              ...resourceAttrs
            })
          },
          scopeSpans: [
            {
              scope: {
                name: "@diffverdict/agent",
                version: "2.0.0"
              },
              spans: spans.map((s) => {
                const sc = s.spanContext();
                const parentId = s.parentSpanContext?.spanId || "";
                return {
                  traceId: sc.traceId,
                  spanId: sc.spanId,
                  parentSpanId: parentId,
                  name: s.name,
                  kind: 1,
                  startTimeUnixNano: hrTimeToUnixNano(s.startTime),
                  endTimeUnixNano: hrTimeToUnixNano(s.endTime),
                  attributes: toOtlpAttributes(s.attributes),
                  events: (s.events || []).map((ev) => ({
                    name: ev.name,
                    timeUnixNano: hrTimeToUnixNano(ev.time),
                    attributes: toOtlpAttributes(ev.attributes)
                  })),
                  status: {
                    code: s.status?.code ?? SpanStatusCode.OK,
                    message: s.status?.message || ""
                  }
                };
              })
            }
          ]
        }
      ]
    };
  }

  toJSON() {
    const spans = this.getFinishedSpans();
    return {
      schema: "future-agi.traceai.otel.v2",
      sdk: "@traceai/fi-core@1.4.2",
      semantic_conventions: "@traceai/fi-semantic-conventions@1.3.0",
      project_name: this.projectName,
      project_type: this.projectType,
      project_version_name: this.projectType === ProjectType.EXPERIMENT ? this.projectVersionName : null,
      eval_tags: this.evalTags.map((t) => ({
        type: t.type,
        value: t.value,
        eval_name: t.eval_name,
        custom_eval_name: t.custom_eval_name,
        model: t.model || null,
        mapping: t.mapping || {}
      })),
      default_fi_endpoint: this.fiEndpoint,
      export_targets: [...this.exportTargets],
      trace_id: this.traceId,
      started_at: this.startedAtIso,
      span_count: spans.length,
      spans: spans.map((s) => {
        const sc = s.spanContext();
        const startMs = hrTimeToMs(s.startTime);
        const endMs = hrTimeToMs(s.endTime);
        return {
          trace_id: sc.traceId,
          span_id: sc.spanId,
          parent_span_id: s.parentSpanContext?.spanId || null,
          name: s.name,
          start_time_ms: Math.round(startMs),
          end_time_ms: Math.round(endMs),
          duration_ms: Number(Math.max(0, endMs - startMs).toFixed(3)),
          status: {
            code: s.status?.code === SpanStatusCode.ERROR ? "ERROR" : "OK",
            message: s.status?.message || ""
          },
          attributes: { ...s.attributes },
          events: (s.events || []).map((ev) => ({
            name: ev.name,
            timestamp_ms: Math.round(hrTimeToMs(ev.time)),
            attributes: { ...(ev.attributes || {}) }
          }))
        };
      })
    };
  }

  saveToFile(filePath, { format = "waterfall" } = {}) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const data = format === "otlp" ? this.toOTLP() : this.toJSON();
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
    return filePath;
  }
}
