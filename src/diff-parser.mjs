import { execFileSync } from "node:child_process";

/**
 * Parse a unified git diff into per-file hunks with exact new-file line numbers.
 * Tracks remaining old/new hunk line counts from @@ headers so added/removed lines
 * starting with '+++ ' or '--- ' inside an active hunk are never mistaken for file headers.
 * Passing buggyLegacyLineTracking=true reproduces the v1 multi-hunk line drift bug
 * for regression testing.
 */
export function parseUnifiedDiff(diffText, { buggyLegacyLineTracking = false } = {}) {
  const files = [];
  let currentFile = null;
  let currentHunk = null;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  const lines = String(diffText || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const inActiveHunk = currentHunk !== null && (oldRemaining > 0 || newRemaining > 0);

    // Inside an active hunk, '+'/'-'/' '/'\\' lines are strictly hunk body lines,
    // preventing '+++ ' or '--- ' code additions/deletions from spoofing file headers.
    if (inActiveHunk && currentFile) {
      if (rawLine.startsWith("\\ No newline at end of file")) {
        continue;
      }
      if (rawLine.startsWith("+")) {
        const content = rawLine.slice(1);
        currentFile.addedLines.set(newLine, content);
        currentHunk.lines.push({ kind: "add", oldLine: null, newLine, content });
        newLine += 1;
        if (newRemaining > 0) newRemaining -= 1;
        continue;
      }
      if (rawLine.startsWith("-")) {
        const content = rawLine.slice(1);
        currentFile.removedLines.set(oldLine, content);
        currentHunk.lines.push({ kind: "del", oldLine, newLine: null, content });
        oldLine += 1;
        if (oldRemaining > 0) oldRemaining -= 1;
        if (buggyLegacyLineTracking) {
          // Intentional v1 defect reproduced for regression tests: advancing newLine on deletions.
          newLine += 1;
        }
        continue;
      }
      if (rawLine.startsWith(" ")) {
        const content = rawLine.slice(1);
        currentFile.contextLines.set(newLine, content);
        currentHunk.lines.push({ kind: "ctx", oldLine, newLine, content });
        oldLine += 1;
        newLine += 1;
        if (oldRemaining > 0) oldRemaining -= 1;
        if (newRemaining > 0) newRemaining -= 1;
        continue;
      }
      // Fall through only for non-hunk-body markers (e.g., truncated hunk followed by diff --git or @@)
    }

    if (rawLine.startsWith("diff --git ")) {
      if (currentFile) files.push(currentFile);
      currentFile = {
        oldPath: null,
        newPath: null,
        addedLines: new Map(),
        removedLines: new Map(),
        contextLines: new Map(),
        hunks: []
      };
      currentHunk = null;
      oldRemaining = 0;
      newRemaining = 0;
      continue;
    }

    if (rawLine.startsWith("--- ")) {
      if (!currentFile || currentHunk !== null) {
        if (currentFile) files.push(currentFile);
        currentFile = {
          oldPath: null,
          newPath: null,
          addedLines: new Map(),
          removedLines: new Map(),
          contextLines: new Map(),
          hunks: []
        };
        currentHunk = null;
        oldRemaining = 0;
        newRemaining = 0;
      }
      currentFile.oldPath = rawLine.slice(4).replace(/^a\//, "").trim();
      continue;
    }

    if (rawLine.startsWith("+++ ")) {
      if (!currentFile) continue;
      currentFile.newPath = rawLine.slice(4).replace(/^b\//, "").trim();
      continue;
    }

    const hunkMatch = rawLine.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (hunkMatch && currentFile) {
      oldLine = Number(hunkMatch[1]);
      oldRemaining = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      newLine = Number(hunkMatch[3]);
      newRemaining = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      currentHunk = {
        oldStart: oldLine,
        oldCount: oldRemaining,
        newStart: newLine,
        newCount: newRemaining,
        header: hunkMatch[5]?.trim() || "",
        lines: []
      };
      currentFile.hunks.push(currentHunk);
      continue;
    }
  }

  if (currentFile) files.push(currentFile);
  return files.filter((f) => f.newPath && f.newPath !== "/dev/null");
}

export function getGitDiff(repoPath = ".", { baseRef = null, staged = false } = {}) {
  const args = ["-C", repoPath, "diff", "--unified=3"];
  if (staged) {
    args.push("--cached");
  } else if (baseRef) {
    args.push(`${baseRef}...HEAD`);
  }
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
}
