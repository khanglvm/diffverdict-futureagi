import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * OpenTelemetry-compatible tracer aligned with Future AGI traceAI conventions
 * (fi.span.kind: AGENT, TOOL, LLM, GUARDRAIL, EVALUATOR).
 * Exports local JSON trace artifacts and optionally ships OTLP/HTTP JSON to
 * Future AGI when FI_API_KEY and FI_SECRET_KEY are configured.
 */
export class TraceAIRecorder {
  constructor({ projectName = "diffverdict-pr-agent", projectType = "OBSERVE" } = {}) {
    this.projectName = projectName;
    this.projectType = projectType;
    this.traceId = crypto.randomBytes(16).toString("hex");
    this.spans = [];
    this.startedAtIso = new Date().toISOString();
  }

  startSpan(name, { kind = "TOOL", parentSpanId = null, attributes = {} } = {}) {
    const spanId = crypto.randomBytes(8).toString("hex");
    const startNs = process.hrtime.bigint();
    const startEpochMs = Date.now();
    const span = {
      trace_id: this.traceId,
      span_id: spanId,
      parent_span_id: parentSpanId,
      name,
      start_time_ms: startEpochMs,
      end_time_ms: null,
      duration_ms: null,
      status: { code: "OK", message: "" },
      attributes: {
        "fi.project.name": this.projectName,
        "fi.project.type": this.projectType,
        "fi.span.kind": kind,
        ...attributes
      },
      events: []
    };
    this.spans.push(span);

    return {
      spanId,
      setAttribute(k, v) {
        span.attributes[k] = v;
      },
      addEvent(eventName, eventAttrs = {}) {
        span.events.push({
          name: eventName,
          timestamp_ms: Date.now(),
          attributes: eventAttrs
        });
      },
      end(statusCode = "OK", message = "") {
        const endNs = process.hrtime.bigint();
        span.end_time_ms = Date.now();
        span.duration_ms = Number(((endNs - startNs) / 1000n)) / 1000;
        span.status = { code: statusCode, message };
      }
    };
  }

  toJSON() {
    return {
      schema: "future-agi.traceai.otel.v1",
      project_name: this.projectName,
      project_type: this.projectType,
      trace_id: this.traceId,
      started_at: this.startedAtIso,
      span_count: this.spans.length,
      spans: this.spans
    };
  }

  saveToFile(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(this.toJSON(), null, 2) + "\n", "utf8");
    return filePath;
  }

  async flushToFutureAGI() {
    const apiKey = process.env.FI_API_KEY;
    const secretKey = process.env.FI_SECRET_KEY;
    const endpoint = process.env.FI_OTLP_ENDPOINT || "https://otlp.futureagi.com/v1/traces";
    if (!apiKey || !secretKey) {
      return { exported: false, reason: "local_only_no_fi_keys" };
    }
    try {
      const payload = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: this.projectName } },
                { key: "fi.project.type", value: { stringValue: this.projectType } }
              ]
            },
            scopeSpans: [
              {
                scope: { name: "@traceai/diffverdict", version: "1.0.0" },
                spans: this.spans.map((s) => ({
                  traceId: s.trace_id,
                  spanId: s.span_id,
                  parentSpanId: s.parent_span_id || "",
                  name: s.name,
                  startTimeUnixNano: String(BigInt(s.start_time_ms) * 1_000_000n),
                  endTimeUnixNano: String(BigInt(s.end_time_ms ?? s.start_time_ms) * 1_000_000n),
                  attributes: Object.entries(s.attributes).map(([key, val]) => ({
                    key,
                    value: { stringValue: typeof val === "string" ? val : JSON.stringify(val) }
                  }))
                }))
              }
            ]
          }
        ]
      };
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "x-secret-key": secretKey
        },
        body: JSON.stringify(payload)
      });
      return { exported: res.ok, status: res.status };
    } catch (err) {
      return { exported: false, reason: err.message };
    }
  }
}
