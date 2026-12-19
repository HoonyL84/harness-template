"use strict";

const path = require("node:path");
const { matchesPattern } = require("./verify-utils");
const { normalizePath } = require("./orchestration-utils");

const FORBIDDEN_SEGMENTS = new Set([".git", ".harness", "node_modules"]);
const COMMIT_SHA_PATTERN = /^[a-f0-9]{7,40}$/i;

function unquoteGitPath(value) {
  const raw = String(value || "").replace(/\r$/, "");
  if (raw.startsWith("\"") && raw.endsWith("\"") && raw.length >= 2) {
    return raw.slice(1, -1);
  }
  return raw;
}

function parsePorcelainStatus(stdout) {
  if (!stdout) return [];
  const collected = [];
  if (stdout.includes("\0")) {
    const tokens = stdout.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const target = entry.slice(3);
      if (target) collected.push(normalizePath(unquoteGitPath(target)));
      if (/[RC]/.test(xy) && tokens[i + 1]) {
        i += 1;
        collected.push(normalizePath(unquoteGitPath(tokens[i])));
      }
    }
    return collected;
  }
  for (const line of stdout.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const xy = line.slice(0, 2);
    const body = line.slice(3);
    if (/[RC]/.test(xy) && body.includes(" -> ")) {
      const [fromPath, toPath] = body.split(" -> ");
      if (fromPath) collected.push(normalizePath(unquoteGitPath(fromPath)));
      if (toPath) collected.push(normalizePath(unquoteGitPath(toPath)));
    } else if (body.trim()) {
      collected.push(normalizePath(unquoteGitPath(body)));
    }
  }
  return collected;
}

function parseNameList(stdout) {
  if (!stdout) return [];
  const separator = stdout.includes("\0") ? "\0" : /\r?\n/;
  return stdout.split(separator).map((entry) => normalizePath(unquoteGitPath(entry))).filter(Boolean);
}

/** Collect actual changed paths from git status and optional base..HEAD diff. Returns null if unmeasured. */
function collectChangedPaths(worktree, baseCommit, runGit) {
  if (!worktree || typeof runGit !== "function") return null;
  let statusResult;
  try {
    statusResult = runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], worktree);
  } catch {
    return null;
  }
  if (!statusResult || statusResult.error || statusResult.status !== 0 || typeof statusResult.stdout !== "string") {
    return null;
  }
  const paths = new Set(parsePorcelainStatus(statusResult.stdout));
  if (typeof baseCommit === "string" && COMMIT_SHA_PATTERN.test(baseCommit.trim())) {
    try {
      const diffResult = runGit(["diff", "--name-only", "-z", `${baseCommit.trim()}..HEAD`], worktree);
      if (!diffResult || diffResult.error || diffResult.status !== 0 || typeof diffResult.stdout !== "string") {
        return null;
      }
      for (const filePath of parseNameList(diffResult.stdout)) paths.add(filePath);
    } catch {
      return null;
    }
  }
  return [...paths].filter(Boolean).sort();
}

function findDisallowedPaths(changedPaths, l5Policy = {}) {
  if (!Array.isArray(changedPaths)) return [];
  const protectedSegments = l5Policy?.protectedSegments instanceof Set ? l5Policy.protectedSegments : new Set(l5Policy?.protectedSegments || []);
  const highRiskSegments = l5Policy?.highRiskSegments instanceof Set ? l5Policy.highRiskSegments : new Set(l5Policy?.highRiskSegments || []);
  const highRiskFiles = l5Policy?.highRiskFiles instanceof Set ? l5Policy.highRiskFiles : new Set(l5Policy?.highRiskFiles || []);
  const disallowed = [];
  for (const rawPath of changedPaths) {
    const normalized = String(rawPath || "").replace(/\\/g, "/");
    const lowerSegments = normalized.toLowerCase().split("/").filter(Boolean);
    const fileName = lowerSegments.at(-1) || "";
    const escapes = !normalized
      || path.posix.isAbsolute(normalized)
      || normalized.includes(":")
      || lowerSegments.includes("..")
      || /["\t]/.test(normalized)
      || lowerSegments.some((segment) => /[. ]$/.test(segment));
    const protectedHit = lowerSegments.some((segment) => FORBIDDEN_SEGMENTS.has(segment) || protectedSegments.has(segment))
      || fileName.startsWith(".env");
    const highRiskHit = lowerSegments.some((segment) => highRiskSegments.has(segment))
      || highRiskFiles.has(fileName);
    if (escapes || protectedHit || highRiskHit) disallowed.push(normalized);
  }
  return disallowed;
}

function evaluateOwnedPaths(changedPaths, ownedPaths) {
  if (!Array.isArray(changedPaths)) return { status: "UNKNOWN", outOfScope: [] };
  if (!Array.isArray(ownedPaths) || ownedPaths.length === 0) return { status: "UNCONFIGURED", outOfScope: [] };
  const normalizedOwned = ownedPaths.map((pattern) => normalizePath(pattern));
  const outOfScope = changedPaths.filter((filePath) => {
    const normalized = normalizePath(filePath);
    return !normalizedOwned.some((pattern) => matchesPattern(normalized, pattern));
  });
  return { status: outOfScope.length === 0 ? "PASS" : "FAIL", outOfScope };
}

function validReviewFingerprints(ticket, extraFingerprints = []) {
  return new Set([
    ticket?.verification?.content_fingerprint,
    ticket?.committed_sha ? ticket.verification?.reviewed_content_fingerprint : null,
    ...extraFingerprints
  ].filter(Boolean));
}

/** Single source of truth for evaluating human review acceptance state across execution, followup and release. */
function assessTicketReview(ticket, latestReview, extraFingerprints = []) {
  const validFingerprints = validReviewFingerprints(ticket, extraFingerprints);
  const matchedReview = latestReview && validFingerprints.has(latestReview.fingerprint) ? latestReview : null;
  const accepted = Boolean(matchedReview && matchedReview.status === "accepted");
  const rejected = Boolean(matchedReview && matchedReview.status !== "accepted");
  const unresolvedRejection = Boolean(latestReview && latestReview.status !== "accepted");
  const staleReview = Boolean(latestReview && !matchedReview);
  return { validFingerprints, latestReview: latestReview || null, matchedReview, accepted, rejected, unresolvedRejection, staleReview };
}

module.exports = {
  assessTicketReview,
  collectChangedPaths,
  evaluateOwnedPaths,
  findDisallowedPaths,
  validReviewFingerprints
};
