"use strict";

const path = require("node:path");
const { matchesPattern } = require("./verify-utils");
const { normalizePath } = require("./orchestration-utils");
const { isArtifactTicket } = require("./ticket-artifacts");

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

function hasRequiredVerification(ticket, profile) {
  if (isArtifactTicket(ticket)) return false;
  const results = ticket.verification?.results;
  if (!Array.isArray(results) || results.length === 0) return false;
  if (!results.every((item) => item && item.status === 0)) return false;
  const requiredCommands = Array.isArray(profile?.verify_commands)
    ? profile.verify_commands.map((cmd) => String(cmd).trim()).filter(Boolean)
    : [];
  const configuredCommands = new Set((ticket.verification_commands || []).map((cmd) => String(cmd).trim()).filter(Boolean));
  const passedCommands = new Set(results.filter((item) => item.status === 0).map((item) => String(item.command || "").trim()).filter(Boolean));
  return requiredCommands.every((cmd) => configuredCommands.has(cmd) && passedCommands.has(cmd));
}

function evaluateFastTrackEligibility({
  ticket,
  profile,
  latestReview,
  changedPaths,
  l5Policy,
  allowAcceptedReview = false,
  acceptedFingerprints = []
}) {
  const reasons = [];
  if (allowAcceptedReview) {
    if (latestReview && (latestReview.status !== "accepted" || !acceptedFingerprints.includes(latestReview.fingerprint))) {
      reasons.push("review-rejected-or-stale");
    }
  } else if (latestReview) {
    reasons.push("review-exists");
  }
  if (profile?.status !== "APPROVED" || profile.content_fingerprint !== ticket.profile_fingerprint || profile.execution_policy?.fast_track_allowed !== true) {
    reasons.push("profile-not-eligible");
  }
  if (ticket.fast_track !== true) {
    reasons.push("ticket-fast-track-not-enabled");
  }
  if (ticket.risk !== "low" || ticket.risk_source !== "explicit") {
    reasons.push("risk-not-explicit-low");
  }
  if (!hasRequiredVerification(ticket, profile)) {
    reasons.push("verification-incomplete");
  }
  if (!Array.isArray(changedPaths)) {
    reasons.push("changed-paths-unknown");
  } else {
    if (findDisallowedPaths(changedPaths, l5Policy).length > 0) {
      reasons.push("disallowed-paths");
    }
    if (evaluateOwnedPaths(changedPaths, ticket.owned_paths).status === "FAIL") {
      reasons.push("owned-paths-violation");
    }
  }
  return { eligible: reasons.length === 0, reasons };
}

module.exports = {
  collectChangedPaths,
  evaluateFastTrackEligibility,
  evaluateOwnedPaths,
  findDisallowedPaths,
  hasRequiredVerification
};
