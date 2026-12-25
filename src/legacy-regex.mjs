/**
 * Legacy line-by-line regex scanner retained solely for empirical ablation
 * benchmarking against the AST & dataflow analyzer (src/ast-analyzer.mjs).
 */
function matchesPathFilters(filePath, rule) {
  if (Array.isArray(rule.includePaths) && rule.includePaths.length > 0) {
    if (!rule.includePaths.some((p) => filePath.includes(p))) return false;
  }
  if (Array.isArray(rule.excludePaths) && rule.excludePaths.length > 0) {
    if (rule.excludePaths.some((p) => filePath.includes(p))) return false;
  }
  return true;
}

export function runLegacyRegexProposal(parsedFiles, rulesConfig) {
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
          source: "legacy-regex"
        });
      }
      continue;
    }

    if (!rule.pattern) continue;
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
            quote: content.trim().slice(0, 120),
            message: `${rule.description} Found '${match[0].slice(0, 40)}'.`,
            confidence: 0.96,
            source: "legacy-regex"
          });
        }
      }
    }
  }
  return candidates;
}
