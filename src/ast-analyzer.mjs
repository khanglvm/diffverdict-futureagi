import { parse as babelParse } from "@babel/parser";

const JS_TS_EXTS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx"]);
const TEMPLATE_SCRIPT_EXTS = new Set([".ejs", ".html", ".htm", ".vue", ".svelte"]);
const PYTHON_EXTS = new Set([".py"]);

const SQL_VERB_RE = /\b(?:SELECT\b[\s\S]*\bFROM\b|INSERT\s+INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b)/i;
const SECRET_LITERAL_RE =
  /(?:sk-(?:live|proj|test)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/;
const SECRET_KEY_NAME_RE = /^(?:api[_-]?key|secret[_-]?key|access[_-]?key[_-]?id|private[_-]?key|auth[_-]?token|jwt[_-]?secret)$/i;

const SQL_SINK_METHODS = new Set(["query", "execute", "raw", "exec", "prepare", "all", "get", "run"]);
const NON_SQL_RECEIVERS = new Set(["cache", "map", "store", "redis", "headers", "params", "cookies", "session", "searchparams", "urlsearchparams", "localstorage", "sessionstorage"]);
const CMD_SINK_NAMES = new Set(["exec", "execSync"]);
const HTTP_CLIENT_NAMES = new Set(["fetch", "axios", "got", "needle", "request", "superagent", "http", "https", "undici"]);
const HTTP_CLIENT_METHODS = new Set(["get", "post", "put", "delete", "patch", "head", "request", "fetch"]);

function getExt(filePath) {
  const idx = filePath.lastIndexOf(".");
  return idx === -1 ? "" : filePath.slice(idx).toLowerCase();
}

function isTestPath(filePath) {
  return (
    /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?|spec)\//.test(filePath) ||
    /\.(?:test|spec)\.[^/]+$/.test(filePath)
  );
}

function getRule(rulesConfig, id) {
  return rulesConfig?.rules?.find((r) => r.id === id) || null;
}

function matchesRulePath(filePath, rule) {
  if (!rule) return !isTestPath(filePath);
  if (Array.isArray(rule.includePaths) && rule.includePaths.length > 0) {
    if (!rule.includePaths.some((p) => filePath.includes(p))) return false;
  }
  if (Array.isArray(rule.excludePaths) && rule.excludePaths.length > 0) {
    if (rule.excludePaths.some((p) => filePath.includes(p))) return false;
  }
  return true;
}

/**
 * Reconstruct a line-accurate source view from parsed diff hunks so AST node
 * loc.start.line maps directly to the new-file line number in file.addedLines.
 */
function buildLineAccurateBuffer(file) {
  const maxLine = Math.max(
    0,
    ...file.addedLines.keys(),
    ...file.contextLines.keys()
  );
  if (maxLine === 0) return "";
  const lines = new Array(maxLine).fill("");
  for (const [ln, text] of file.contextLines.entries()) {
    lines[ln - 1] = text;
  }
  for (const [ln, text] of file.addedLines.entries()) {
    lines[ln - 1] = text;
  }
  return lines.join("\n");
}

/**
 * For EJS/HTML templates, blank out non-script lines while keeping <script> bodies
 * at their exact original line numbers so @babel/parser gets true line citations.
 */
function extractScriptLinesPreservingNumbers(buffer) {
  const rawLines = buffer.split("\n");
  let inScript = false;
  return rawLines
    .map((line) => {
      const openMatch = line.match(/<script\b[^>]*>/i);
      const closeMatch = line.match(/<\/script>/i);
      if (openMatch && closeMatch) {
        const inner = line.replace(/^.*<script\b[^>]*>/i, "").replace(/<\/script>.*$/i, "");
        return inner.replace(/<%[\s\S]*?%>/g, "null");
      }
      if (openMatch) {
        inScript = true;
        return line.replace(/^.*<script\b[^>]*>/i, "").replace(/<%[\s\S]*?%>/g, "null");
      }
      if (closeMatch) {
        inScript = false;
        return line.replace(/<\/script>.*$/i, "").replace(/<%[\s\S]*?%>/g, "null");
      }
      if (!inScript) return "";
      return line.replace(/<%[\s\S]*?%>/g, "null");
    })
    .join("\n");
}

function countTokenDelta(line) {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (!inSingle && !inDouble && !inTemplate && ch === "/" && next === "/") break;
    if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
      escaped = true;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && ch === "`") { inTemplate = !inTemplate; continue; }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
    else if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
  }
  return { brace, paren, bracket };
}

/**
 * Balance a diff hunk's leading/trailing context lines and close any unclosed
 * trailing delimiters while keeping every added line at its exact 1-based line number.
 */
function buildBalancedHunkSource(hunk, isTemplate = false) {
  const activeLines = hunk.lines.filter((l) => l.kind !== "del" && l.newLine != null);
  if (activeLines.length === 0) return null;

  const firstLine = activeLines[0].newLine;
  const entries = activeLines.map((l) => ({
    kind: l.kind,
    lineNo: l.newLine,
    content: l.content
  }));

  if (isTemplate) {
    const joined = extractScriptLinesPreservingNumbers(entries.map((e) => e.content).join("\n")).split("\n");
    for (let i = 0; i < entries.length; i += 1) {
      entries[i].content = joined[i] || "";
    }
  }

  // Blank leading context lines that only close an outer scope outside the hunk
  let leadingDepth = 0;
  for (const e of entries) {
    if (e.kind !== "ctx") break;
    const d = countTokenDelta(e.content);
    if (leadingDepth + d.brace < 0 || leadingDepth + d.paren < 0) {
      e.content = "";
    } else {
      leadingDepth += d.brace;
    }
  }

  // Compute remaining delimiter stack across the hunk so we can cleanly close unclosed scopes at EOF
  const stack = [];
  for (const e of entries) {
    let inSingle = false, inDouble = false, inTemplate = false, escaped = false;
    const s = e.content;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i], next = s[i + 1];
      if (escaped) { escaped = false; continue; }
      if (!inSingle && !inDouble && !inTemplate && ch === "/" && next === "/") break;
      if (ch === "\\" && (inSingle || inDouble || inTemplate)) { escaped = true; continue; }
      if (!inDouble && !inTemplate && ch === "'") { inSingle = !inSingle; continue; }
      if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
      if (!inSingle && !inDouble && ch === "`") { inTemplate = !inTemplate; continue; }
      if (inSingle || inDouble || inTemplate) continue;
      if (ch === "{") stack.push("}");
      else if (ch === "(") stack.push(")");
      else if (ch === "[") stack.push("]");
      else if (ch === "}" || ch === ")" || ch === "]") {
        if (stack.length > 0 && stack[stack.length - 1] === ch) stack.pop();
      }
    }
  }

  const maxLine = entries[entries.length - 1].lineNo;
  const lineArray = new Array(maxLine).fill("");
  for (const e of entries) {
    lineArray[e.lineNo - 1] = e.content;
  }
  const closingTail = stack.length > 0 ? "\n" + stack.reverse().join("") : "";
  return {
    source: lineArray.join("\n") + closingTail,
    firstLine
  };
}

function parseJsTsWithRecovery(source, filePath) {
  const ext = getExt(filePath);
  const plugins = [
    "decorators-legacy",
    "classProperties",
    "classPrivateProperties",
    "classPrivateMethods",
    "dynamicImport",
    "topLevelAwait",
    "importAttributes"
  ];
  if (ext === ".ts" || ext === ".tsx") plugins.push("typescript");
  if (ext === ".jsx" || ext === ".tsx" || ext === ".js" || ext === ".mjs") plugins.push("jsx");

  const opts = {
    sourceType: "unambiguous",
    errorRecovery: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowSuperOutsideMethod: true,
    allowNewTargetOutsideFunction: true,
    plugins
  };

  try {
    const ast = babelParse(source, opts);
    if (ast.program.body.length > 0) return { ast, lineOffset: 0 };
  } catch {
    // Fall through to wrapped hunk parse
  }

  // Wrap partial function/method body fragments while preserving exact line offset (1 wrapper line)
  const wrapped = `async function __diffverdict_hunk__() {\n${source}\n}\n`;
  try {
    const ast = babelParse(wrapped, opts);
    return { ast, lineOffset: 1 };
  } catch {
    return { ast: null, lineOffset: 0 };
  }
}

function walkAst(node, visitors, parent = null) {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string" && visitors[node.type]) {
    visitors[node.type](node, parent);
  }
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "start" || key === "end" || key === "leadingComments" || key === "trailingComments" || key === "innerComments") {
      continue;
    }
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item.type === "string") walkAst(item, visitors, node);
      }
    } else if (child && typeof child.type === "string") {
      walkAst(child, visitors, node);
    }
  }
}

function getCalleeName(callee) {
  if (!callee) return { full: "", prop: "" };
  if (callee.type === "Identifier") return { full: callee.name, prop: callee.name };
  if (callee.type === "MemberExpression" && !callee.computed && callee.property?.type === "Identifier") {
    const obj = getCalleeName(callee.object);
    return {
      full: obj.full ? `${obj.full}.${callee.property.name}` : callee.property.name,
      prop: callee.property.name
    };
  }
  return { full: "", prop: "" };
}

function extractStringFragments(node) {
  if (!node) return [];
  if (node.type === "StringLiteral") return [node.value];
  if (node.type === "TemplateLiteral") {
    return node.quasis.map((q) => q.value.raw || "");
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return [...extractStringFragments(node.left), ...extractStringFragments(node.right)];
  }
  return [];
}

function isDynamicExpression(node) {
  if (!node) return false;
  if (node.type === "StringLiteral" || node.type === "NumericLiteral" || node.type === "BooleanLiteral" || node.type === "NullLiteral") {
    return false;
  }
  if (node.type === "TemplateLiteral") {
    return node.expressions.length > 0;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return isDynamicExpression(node.left) || isDynamicExpression(node.right);
  }
  return true;
}

function isRequestInputExpr(node) {
  const { full } = getCalleeName(node);
  if (/(?:^|\.)(?:req|request)\.(?:query|body|params|headers|cookies)\b/.test(full)) {
    return true;
  }
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    return isRequestInputExpr(node.left) || isRequestInputExpr(node.right);
  }
  if (node?.type === "TemplateLiteral") {
    return node.expressions.some((e) => isRequestInputExpr(e));
  }
  return false;
}

function isDynamicSqlExpr(node, taintedSqlVars) {
  if (!node) return false;
  if (node.type === "Identifier" && taintedSqlVars.has(node.name)) return true;
  if (node.type === "TemplateLiteral" && node.expressions.length > 0) {
    const joined = node.quasis.map((q) => q.value.raw).join(" ");
    return SQL_VERB_RE.test(joined);
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const frags = extractStringFragments(node).join(" ");
    return SQL_VERB_RE.test(frags) && isDynamicExpression(node);
  }
  return false;
}

function makeFinding({ ruleId, severity, file, line, lineText, message, confidence = 0.96, analyzer = "ast-js-ts" }) {
  const trimmed = String(lineText || "").trim();
  const quote = trimmed.slice(0, 120);
  return {
    ruleId,
    severity,
    scope: "line",
    file,
    line,
    quote,
    message,
    confidence,
    source: analyzer
  };
}

function analyzeJsTsAst(ast, lineOffset, file, rulesConfig, findings) {
  // Pass 1: Collect local variable taint (SQL strings & request-derived URLs/commands)
  const taintedSqlVars = new Set();
  const taintedReqVars = new Set();

  walkAst(ast, {
    VariableDeclarator(node) {
      if (node.id?.type !== "Identifier" || !node.init) return;
      if (isDynamicSqlExpr(node.init, taintedSqlVars)) {
        taintedSqlVars.add(node.id.name);
      }
      if (isRequestInputExpr(node.init)) {
        taintedReqVars.add(node.id.name);
      }
    },
    AssignmentExpression(node) {
      if (node.left?.type !== "Identifier") return;
      if (isDynamicSqlExpr(node.right, taintedSqlVars)) {
        taintedSqlVars.add(node.left.name);
      }
      if (isRequestInputExpr(node.right)) {
        taintedReqVars.add(node.left.name);
      }
    }
  });

  const emitIfAdded = (node, spec) => {
    const rawLine = node?.loc?.start?.line;
    if (!rawLine) return;
    const lineNo = rawLine - lineOffset;
    const lineText = file.addedLines.get(lineNo);
    if (lineText === undefined) return;
    const rule = getRule(rulesConfig, spec.ruleId);
    if (rule && !matchesRulePath(file.newPath, rule)) return;
    if (!rule && isTestPath(file.newPath)) return;
    findings.push(
      makeFinding({
        ruleId: spec.ruleId,
        severity: rule?.severity || spec.defaultSeverity,
        file: file.newPath,
        line: lineNo,
        lineText,
        message: spec.message,
        confidence: spec.confidence ?? 0.96,
        analyzer: "ast-babel",
        quoteHint: spec.quoteHint
      })
    );
  };

  // Pass 2: Structural security & reliability checks on real AST nodes (comments ignored!)
  walkAst(ast, {
    StringLiteral(node, parent) {
      const val = node.value || "";
      if (SECRET_LITERAL_RE.test(val)) {
        emitIfAdded(node, {
          ruleId: "SEC-001",
          defaultSeverity: "critical",
          message: "Hardcoded secret or credential literal committed in source.",
          quoteHint: val.slice(0, 32)
        });
        return;
      }
      if (val.length >= 16 && /^[A-Za-z0-9_\-+/=]{16,}$/.test(val)) {
        const keyName =
          parent?.type === "ObjectProperty" && parent.key?.type === "Identifier"
            ? parent.key.name
            : parent?.type === "VariableDeclarator" && parent.id?.type === "Identifier"
            ? parent.id.name
            : "";
        if (SECRET_KEY_NAME_RE.test(keyName)) {
          emitIfAdded(node, {
            ruleId: "SEC-001",
            defaultSeverity: "critical",
            message: `Hardcoded credential assigned to '${keyName}'.`,
            quoteHint: val.slice(0, 28)
          });
        }
      }
    },

    CallExpression(node) {
      const { full, prop } = getCalleeName(node.callee);

      // SEC-002: SQL Injection (direct template/concat OR variable taint, ignoring cache/map receivers)
      const receiverRoot = full.includes(".") ? full.split(".")[0].toLowerCase() : "";
      if (SQL_SINK_METHODS.has(prop) && !NON_SQL_RECEIVERS.has(receiverRoot) && node.arguments.length > 0) {
        const firstArg = node.arguments[0];
        if (isDynamicSqlExpr(firstArg, taintedSqlVars)) {
          emitIfAdded(node, {
            ruleId: "SEC-002",
            defaultSeverity: "critical",
            message: `SQL query built via string interpolation/concatenation passed into ${full}(); use parameterized bindings.`,
            quoteHint: `${prop}(`
          });
        }
      }

      // SEC-003: Dynamic code or expression evaluation (eval, vm.runIn*, math/expr evaluators)
      if (
        full === "eval" ||
        full === "globalThis.eval" ||
        full === "window.eval" ||
        prop === "eval" ||
        (prop === "evaluate" && /(?:math|expr|parser|formula)/i.test(receiverRoot) && node.arguments.length > 0 && isDynamicExpression(node.arguments[0])) ||
        full === "vm.runInContext" ||
        full === "vm.runInNewContext" ||
        full === "vm.runInThisContext"
      ) {
        emitIfAdded(node, {
          ruleId: "SEC-003",
          defaultSeverity: "high",
          message: `Dynamic code execution via ${full}() allows arbitrary code injection.`,
          quoteHint: `${full}(`
        });
      }

      // SEC-004: OS Command injection (exec / execSync / spawn shell:true, including aliased imports)
      if (
        (CMD_SINK_NAMES.has(prop) && (full === prop || /(?:child_process|childprocess|proc|cmd|^cp)$/i.test(receiverRoot))) ||
        (full === prop && /(?:^exec|execsync)$/i.test(prop) && prop !== "execFile" && prop !== "execFileSync")
      ) {
        const cmdArg = node.arguments[0];
        if (isDynamicExpression(cmdArg)) {
          emitIfAdded(node, {
            ruleId: "SEC-004",
            defaultSeverity: "critical",
            message: `Dynamic command string passed to ${full}(); use execFile() with an argument array.`,
            quoteHint: `${prop}(`
          });
        }
      }
      if ((prop === "spawn" || prop === "spawnSync") && node.arguments[2]?.type === "ObjectExpression") {
        const shellTrue = node.arguments[2].properties.some(
          (p) => p.type === "ObjectProperty" && p.key?.name === "shell" && p.value?.type === "BooleanLiteral" && p.value.value === true
        );
        if (shellTrue) {
          emitIfAdded(node, {
            ruleId: "SEC-004",
            defaultSeverity: "critical",
            message: `${full}() invoked with shell: true, enabling command injection.`,
            quoteHint: "shell"
          });
        }
      }

      // SEC-005: Unsafe deserialization & XXE
      if (prop === "unserialize" || (prop === "deserialize" && /serialize/i.test(receiverRoot))) {
        emitIfAdded(node, {
          ruleId: "SEC-005",
          defaultSeverity: "critical",
          message: `Unsafe deserialization via ${full}() can execute arbitrary code.`,
          quoteHint: `${prop}(`
        });
      }
      if (/xml/i.test(prop) && node.arguments.length >= 2) {
        const optsArg = node.arguments[1];
        const hasExternalEntities =
          optsArg?.type === "ObjectExpression" &&
          optsArg.properties.some(
            (p) =>
              p.type === "ObjectProperty" &&
              ["noent", "resolveExternals", "loadExternalDtd"].includes(p.key?.name || p.key?.value) &&
              p.value?.type === "BooleanLiteral" &&
              p.value.value === true
          );
        if (hasExternalEntities) {
          emitIfAdded(node, {
            ruleId: "SEC-005",
            defaultSeverity: "critical",
            message: `XML parser called with external entity expansion enabled (${full}).`,
            quoteHint: "noent"
          });
        }
      }

      // SEC-006: SSRF via unvalidated request-derived URL across common HTTP clients
      const isDirectHttpClient = HTTP_CLIENT_NAMES.has(full.toLowerCase());
      const isHttpClientMethod = HTTP_CLIENT_METHODS.has(prop) && HTTP_CLIENT_NAMES.has(receiverRoot);
      if ((isDirectHttpClient || isHttpClientMethod) && node.arguments.length > 0) {
        const urlArg = node.arguments[0];
        const isTaintedUrl =
          isRequestInputExpr(urlArg) ||
          (urlArg?.type === "Identifier" && taintedReqVars.has(urlArg.name));
        if (isTaintedUrl) {
          emitIfAdded(node, {
            ruleId: "SEC-006",
            defaultSeverity: "high",
            message: `Unvalidated user-controlled URL passed to ${full}() creates an SSRF risk.`,
            quoteHint: `${full}(`
          });
        }
      }

      // REL-001: Debug console.log in src/
      if (full === "console.log") {
        emitIfAdded(node, {
          ruleId: "REL-001",
          defaultSeverity: "medium",
          message: "Unstructured debug console.log() call in production source.",
          quoteHint: "console.log("
        });
      }
    },

    NewExpression(node) {
      const { full } = getCalleeName(node.callee);
      if (full === "Function") {
        emitIfAdded(node, {
          ruleId: "SEC-003",
          defaultSeverity: "high",
          message: "Dynamic new Function() constructor allows arbitrary code execution.",
          quoteHint: "new Function("
        });
      }
    },

    AssignmentExpression(node) {
      if (
        node.left?.type === "MemberExpression" &&
        !node.left.computed &&
        (node.left.property?.name === "innerHTML" || node.left.property?.name === "outerHTML") &&
        isDynamicExpression(node.right)
      ) {
        emitIfAdded(node, {
          ruleId: "SEC-003",
          defaultSeverity: "high",
          message: `Unsanitized dynamic assignment to .${node.left.property.name} enables DOM XSS.`,
          quoteHint: `.${node.left.property.name}`
        });
      }
    },

    JSXAttribute(node) {
      if (node.name?.name === "dangerouslySetInnerHTML") {
        emitIfAdded(node, {
          ruleId: "SEC-003",
          defaultSeverity: "high",
          message: "dangerouslySetInnerHTML bypasses React XSS escaping.",
          quoteHint: "dangerouslySetInnerHTML"
        });
      }
    },

    ObjectProperty(node) {
      const key = node.key?.name || node.key?.value;
      if (key === "rejectUnauthorized" && node.value?.type === "BooleanLiteral" && node.value.value === false) {
        emitIfAdded(node, {
          ruleId: "SEC-006",
          defaultSeverity: "high",
          message: "TLS certificate verification disabled via rejectUnauthorized: false.",
          quoteHint: "rejectUnauthorized"
        });
      }
    },

    CatchClause(node) {
      if (node.body?.type === "BlockStatement" && node.body.body.length === 0) {
        emitIfAdded(node, {
          ruleId: "REL-002",
          defaultSeverity: "high",
          message: "Empty catch block silently swallows runtime errors.",
          quoteHint: "catch"
        });
      }
    }
  });
}

function analyzeJsTsFile(file, rulesConfig, isTemplate = false) {
  const findings = [];
  const parseTargetPath = isTemplate ? "template.js" : file.newPath;

  // Parse each diff hunk independently with balanced context boundaries so an
  // unclosed brace in one hunk never prevents AST analysis of another hunk.
  for (const hunk of file.hunks || []) {
    const built = buildBalancedHunkSource(hunk, isTemplate);
    if (!built || !built.source.trim()) continue;
    const { ast, lineOffset } = parseJsTsWithRecovery(built.source, parseTargetPath);
    if (ast) {
      analyzeJsTsAst(ast, lineOffset, file, rulesConfig, findings);
    }
  }

  // Dedupe findings by ruleId + file + line
  const deduped = [];
  const seen = new Set();
  for (const f of findings) {
    const key = `${f.ruleId}|${f.file}|${f.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(f);
  }
  return deduped;
}

/**
 * Strip Python comments outside of string literals so structural analysis never
 * triggers false positives on comments or docstrings.
 */
function stripPythonComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === "#") return line.slice(0, i);
  }
  return line;
}

/**
 * Replace contents of single- and double-quoted Python string literals with spaces
 * so call-sink checks (eval, exec, os.system, subprocess) never match text inside strings.
 */
function maskPythonStrings(code) {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (escaped) {
      out += " ";
      escaped = false;
      continue;
    }
    if ((inSingle || inDouble) && ch === "\\") {
      out += " ";
      escaped = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    out += inSingle || inDouble ? " " : ch;
  }
  return out;
}

function analyzePythonFile(file, rulesConfig) {
  const findings = [];
  if (isTestPath(file.newPath)) return findings;

  const bufferLines = buildLineAccurateBuffer(file).split("\n");
  const sqlTemplateVars = new Set();
  const taintedSqlVars = new Set();

  // Pass 1: Track Python SQL format strings & variable-indirected SQL taint
  let inTripleQuote = null;
  const codeLines = new Map();

  for (let idx = 0; idx < bufferLines.length; idx += 1) {
    const lineNo = idx + 1;
    const raw = bufferLines[idx];
    const trimmed = raw.trim();

    if (inTripleQuote) {
      if (trimmed.includes(inTripleQuote)) inTripleQuote = null;
      codeLines.set(lineNo, "");
      continue;
    }
    if (/^(?:[rRuUfFbB]{0,2})(?:"""|''')/.test(trimmed)) {
      const marker = trimmed.includes('"""') ? '"""' : "'''";
      const count = trimmed.split(marker).length - 1;
      if (count === 1) inTripleQuote = marker;
      codeLines.set(lineNo, "");
      continue;
    }

    const code = stripPythonComment(raw);
    codeLines.set(lineNo, code);

    const assignMatch = code.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
    if (assignMatch) {
      const [, varName, rhs] = assignMatch;
      if (SQL_VERB_RE.test(rhs) && (rhs.includes("{}") || rhs.includes("%s") || rhs.includes("%("))) {
        sqlTemplateVars.add(varName);
      }
      const isFormattedSql =
        (SQL_VERB_RE.test(rhs) && (/f["']/.test(rhs) || /\.format\s*\(/.test(rhs) || /\s%\s/.test(rhs) || /\+/.test(rhs))) ||
        ([...sqlTemplateVars].some((tv) => rhs.includes(`${tv}.format(`) || rhs.includes(`${tv} %`)));
      if (isFormattedSql) {
        taintedSqlVars.add(varName);
      }
    }
  }

  const emitPy = (lineNo, spec) => {
    const lineText = file.addedLines.get(lineNo);
    if (lineText === undefined) return;
    const rule = getRule(rulesConfig, spec.ruleId);
    if (rule && !matchesRulePath(file.newPath, rule)) return;
    findings.push(
      makeFinding({
        ruleId: spec.ruleId,
        severity: rule?.severity || spec.defaultSeverity,
        file: file.newPath,
        line: lineNo,
        lineText,
        message: spec.message,
        confidence: spec.confidence ?? 0.96,
        analyzer: "structural-python",
        quoteHint: spec.quoteHint
      })
    );
  };

  for (const [lineNo, lineText] of file.addedLines.entries()) {
    const code = codeLines.get(lineNo) ?? stripPythonComment(lineText);
    if (!code.trim()) continue;

    // SEC-001: Hardcoded secrets
    if (SECRET_LITERAL_RE.test(code)) {
      emitPy(lineNo, {
        ruleId: "SEC-001",
        defaultSeverity: "critical",
        message: "Hardcoded secret or private key material in Python source."
      });
    }

    // SEC-002: Python SQL injection (direct f-string / .format / % OR tainted variable)
    const execMatch = code.match(/\.\s*(?:execute|executemany|executescript)\s*\((.+)\)/);
    if (execMatch) {
      const arg = execMatch[1].trim();
      const firstArg = arg.split(",")[0].trim();
      const directBad =
        SQL_VERB_RE.test(firstArg) &&
        (/^f["']/.test(firstArg) || /\.format\s*\(/.test(firstArg) || /\s%\s/.test(firstArg) || /\+/.test(firstArg));
      const varBad = taintedSqlVars.has(firstArg);
      if (directBad || varBad) {
        emitPy(lineNo, {
          ruleId: "SEC-002",
          defaultSeverity: "critical",
          message: "SQL query constructed via string formatting passed to cursor.execute(); use bound parameters.",
          quoteHint: "execute("
        });
      }
    }

    const codeNoStrings = maskPythonStrings(code);

    // SEC-003: Python eval() / exec() (outside strings and comments)
    const pyExecMatch = codeNoStrings.match(/(?:^|[^.\w])(eval|exec)\s*\(/);
    if (pyExecMatch) {
      emitPy(lineNo, {
        ruleId: "SEC-003",
        defaultSeverity: "high",
        message: `Dynamic Python ${pyExecMatch[1]}() call executes arbitrary code.`,
        quoteHint: `${pyExecMatch[1]}(`
      });
    }

    // SEC-004: OS command injection (os.system, os.popen, subprocess.* with shell=True)
    if (/\bos\.(?:system|popen)\s*\(/.test(codeNoStrings)) {
      emitPy(lineNo, {
        ruleId: "SEC-004",
        defaultSeverity: "critical",
        message: "Shell command execution via os.system()/os.popen(); use subprocess.run with argument list and shell=False.",
        quoteHint: "os.system("
      });
    } else if (/\bsubprocess\.(?:run|Popen|call|check_output|check_call)\s*\(/.test(codeNoStrings) && /shell\s*=\s*True/.test(codeNoStrings)) {
      emitPy(lineNo, {
        ruleId: "SEC-004",
        defaultSeverity: "critical",
        message: "subprocess invoked with shell=True enables OS command injection.",
        quoteHint: "shell=True"
      });
    }

    // SEC-005: Unsafe deserialization (pickle.load/loads, yaml.load/load_all without SafeLoader)
    const pickleMatch = code.match(/\bpickle\.(loads?)\s*\(/);
    if (pickleMatch) {
      emitPy(lineNo, {
        ruleId: "SEC-005",
        defaultSeverity: "critical",
        message: `Untrusted deserialization via pickle.${pickleMatch[1]}() enables arbitrary code execution.`,
        quoteHint: `pickle.${pickleMatch[1]}(`
      });
    }
    const yamlMatch = code.match(/\byaml\.(load_all|load)\s*\(([^)]*)\)/);
    if (yamlMatch) {
      const fn = yamlMatch[1];
      const args = yamlMatch[2];
      const hasSafeLoader = /Loader\s*=\s*(?:yaml\.)?(?:SafeLoader|CSafeLoader|BaseLoader)/.test(args);
      if (!hasSafeLoader) {
        emitPy(lineNo, {
          ruleId: "SEC-005",
          defaultSeverity: "critical",
          message: `Unsafe yaml.${fn}() without SafeLoader (or with UnsafeLoader) enables arbitrary object instantiation.`,
          quoteHint: `yaml.${fn}(`
        });
      }
    }

    // SEC-006: Disabled TLS verification
    if (/\brequests\.\w+\s*\(/.test(code) && /verify\s*=\s*False/.test(code)) {
      emitPy(lineNo, {
        ruleId: "SEC-006",
        defaultSeverity: "high",
        message: "TLS certificate verification disabled via verify=False.",
        quoteHint: "verify=False"
      });
    }
  }

  return findings;
}

/**
 * Compiler-backed AST & structural analyzer for unified git diffs.
 * Supports JS/JSX/TS/TSX (via @babel/parser), EJS/HTML <script> blocks, and Python.
 */
export function runAstStaticAnalysis(parsedFiles, rulesConfig) {
  const candidates = [];

  for (const file of parsedFiles) {
    const ext = getExt(file.newPath);
    if (JS_TS_EXTS.has(ext)) {
      candidates.push(...analyzeJsTsFile(file, rulesConfig, false));
    } else if (TEMPLATE_SCRIPT_EXTS.has(ext)) {
      candidates.push(...analyzeJsTsFile(file, rulesConfig, true));
    } else if (PYTHON_EXTS.has(ext)) {
      candidates.push(...analyzePythonFile(file, rulesConfig));
    }
  }

  // Repo-level ARCH-001 test coverage requirement when enabled
  const archRule = getRule(rulesConfig, "ARCH-001");
  if (archRule && rulesConfig?.requireTestsForSrcChanges) {
    const srcFiles = parsedFiles.filter(
      (f) => f.newPath.startsWith("src/") && f.addedLines.size > 0 && !isTestPath(f.newPath)
    );
    const hasTest = parsedFiles.some((f) => isTestPath(f.newPath));
    if (srcFiles.length > 0 && !hasTest) {
      candidates.push({
        ruleId: "ARCH-001",
        severity: archRule.severity || "high",
        scope: "repo",
        file: srcFiles[0].newPath,
        line: null,
        quote: null,
        message: archRule.description,
        confidence: 0.95,
        source: "ast-repo-check"
      });
    }
  }

  return candidates;
}
