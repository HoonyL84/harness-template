"use strict";
const assert = require("node:assert/strict"); const crypto = require("node:crypto"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path"); const test = require("node:test");
const { createControlPlaneCommands } = require("../../tools/harness-cli/control-plane-command");
const { buildExecutionState } = require("../../tools/harness-cli/project-execution");
const { createHistoryCommand } = require("../../tools/harness-cli/work-history");
const { approveRequestPlan, createRequestPlan } = require("../../tools/harness-cli/request-plan");
function parseArgs(args) { const positional = []; const options = {}; for (let i = 0; i < args.length; i += 1) { if (!args[i].startsWith("--")) positional.push(args[i]); else { const key = args[i].slice(2); options[key] = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : true; } } return { positional, options }; }
function reviewReadyFixture(root, requestId, ticketInputs, fingerprint) {
  const local = path.join(root, ".harness", "local");
  const profiles = Object.fromEntries(ticketInputs.map((ticket) => [ticket.project_id, { status: "APPROVED", content_fingerprint: `${ticket.project_id}-profile`, verify_commands: ["npm test"] }]));
  const plan = approveRequestPlan(createRequestPlan({ requestId, goal: "Approved work", tickets: ticketInputs, profiles }));
  const state = buildExecutionState(plan, root);
  for (const ticket of state.tickets) {
    fs.mkdirSync(ticket.worktree, { recursive: true });
    fs.writeFileSync(path.join(ticket.worktree, "source.txt"), ticket.project_id === "demo" ? "approved" : ticket.project_id);
    ticket.base_commit = "abc";
    ticket.status = "REVIEW_READY";
    ticket.verification = { summary: "tests passed", content_fingerprint: fingerprint(ticket.worktree) };
  }
  state.status = "REVIEW_READY";
  fs.mkdirSync(path.join(local, "requests"), { recursive: true });
  fs.mkdirSync(path.join(local, "executions"), { recursive: true });
  fs.writeFileSync(path.join(local, "requests", `${requestId}.json`), JSON.stringify(plan));
  fs.writeFileSync(path.join(local, "executions", `${requestId}.json`), JSON.stringify(state));
  return state.tickets;
}
test("two-project control plane gates release, deduplicates alerts, and exports verified evidence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-control-e2e-")); const local = path.join(root, ".harness", "local"); const executions = path.join(local, "executions"); fs.mkdirSync(executions, { recursive: true });
  const fingerprint = (worktree) => crypto.createHash("sha256").update(fs.readFileSync(path.join(worktree, "source.txt"))).digest("hex");
  const tickets = reviewReadyFixture(root, "multi-work", ["ads", "payments"].map((project) => ({ ticket_id: `${project}-ticket`, project_id: project, goal: `${project} work`, verification: ["npm test"] })), fingerprint);
  fs.writeFileSync(path.join(local, "projects.json"), JSON.stringify({ schema_version: "1.0", projects: { ads: { id: "ads", path: tickets[0].worktree }, payments: { id: "payments", path: tickets[1].worktree } } }));
  const notices = []; const logs = []; const commands = createControlPlaneCommands({ root, parseArgs, reviewFingerprint: fingerprint, runGit: () => ({ status: 0, stdout: "", stderr: "" }), notify: async (...values) => { notices.push(values); return { configured: ["test"], sent: 1 }; }, log: (value) => logs.push(value) });
  const pending = commands.release(["request", "multi-work", "--summary", "all checks passed"]); assert.equal(pending.tickets.length, 2);
  assert.throws(() => commands.release(["consume", "multi-work", "--fingerprint", pending.fingerprint]), /unconsumed/);
  commands.release(["approve", "multi-work", "--fingerprint", pending.fingerprint]);
  fs.writeFileSync(path.join(tickets[0].worktree, "source.txt"), "changed after approval");
  assert.throws(() => commands.release(["consume", "multi-work", "--fingerprint", pending.fingerprint]), /changed after release approval/);
  fs.writeFileSync(path.join(tickets[0].worktree, "source.txt"), "ads");
  commands.release(["consume", "multi-work", "--fingerprint", pending.fingerprint]); assert.throws(() => commands.release(["consume", "multi-work", "--fingerprint", pending.fingerprint]), /unconsumed/);
  const evidenceFile = path.join(root, "evidence.json"); fs.writeFileSync(evidenceFile, JSON.stringify({ project_id: "ads", ticket_id: "ads-ticket", title: "Ad cache", status: "VERIFIED", visibility: "public", commit: "abc1234", technologies: ["Redis"] })); commands.evidence(["add", "--file", evidenceFile]); assert.match(commands.evidence(["export"]), /abc1234/);
  await commands.dashboard(["--notify"]); await commands.dashboard(["--notify"]); assert.equal(notices.length, 1);
  assert.deepEqual(notices[0][3], ["ads", "payments"]);
});

test("failed notifications remain retryable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-control-notify-"));
  let attempts = 0;
  const commands = createControlPlaneCommands({ root, parseArgs, reviewFingerprint: () => "unused", runGit: () => ({ status: 0 }), notify: async () => { attempts += 1; return { configured: ["test"], sent: 0 }; }, log: () => {} });
  await commands.dashboard(["--notify"]);
  await commands.dashboard(["--notify"]);
  assert.equal(attempts, 2);
});

test("managed release executes only the fingerprint-bound one-time Git operation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-managed-release-"));
  const local = path.join(root, ".harness", "local");
  let currentFingerprint = "approved-content";
  let currentHead = "abcdef123456";
  const fingerprint = () => currentFingerprint;
  reviewReadyFixture(root, "managed", [{ ticket_id: "safe-change", project_id: "demo", goal: "Safe change", verification: ["npm test"] }], fingerprint);
  fs.writeFileSync(path.join(local, "projects.json"), JSON.stringify({ schema_version: "1.0", projects: { demo: { id: "demo", path: path.join(root, "demo"), stacks: ["node"] } } }));
  const mutations = [];
  const runGit = (args) => {
    if (["add", "commit", "push", "merge"].includes(args[0])) mutations.push(args);
    if (args[0] === "branch") return { status: 0, stdout: "codex/managed/safe-change\n", stderr: "" };
    if (args[0] === "status") return { status: 0, stdout: mutations.some((item) => item[0] === "commit") ? "" : " M source.txt\n", stderr: "" };
    if (args[0] === "rev-parse") return { status: 0, stdout: `${currentHead}\n`, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const commands = createControlPlaneCommands({ root, parseArgs, reviewFingerprint: fingerprint, runGit, notify: async () => ({ sent: 0 }), log: () => {} });
  const history = createHistoryCommand({ root, parseArgs, reviewFingerprint: fingerprint, log: () => {} });
  const review = (result, reason) => history(["review", "--project", "demo", "--request", "managed", "--ticket", "safe-change", "--fingerprint", "approved-content", "--result", result, "--reason", reason]);
  assert.throws(() => commands.release(["request", "managed", "--approval", "no-review", "--summary", "ready", "--operation", "commit", "--message", "feat: safe change"]), /accepted user review/);
  review("changes-requested", "First review found a defect");
  assert.throws(() => commands.release(["request", "managed", "--approval", "rejected", "--summary", "ready", "--operation", "commit", "--message", "feat: safe change"]), /accepted user review/);
  review("accepted", "Defect addressed and checked");
  const pending = commands.release(["request", "managed", "--approval", "managed-commit", "--summary", "reviewed", "--operation", "commit", "--message", "feat: safe change"]);
  assert.equal(pending.approval_id, "managed-commit");
  assert.throws(() => commands.release(["apply", "managed-commit", "--fingerprint", pending.fingerprint]), /unconsumed release approval/);
  assert.deepEqual(mutations, []);
  commands.release(["approve", "managed-commit", "--fingerprint", pending.fingerprint]);
  review("changes-requested", "Withdraw approval after a second look");
  assert.throws(() => commands.release(["approve", "managed-commit", "--fingerprint", pending.fingerprint]), /accepted user review/);
  assert.throws(() => commands.release(["apply", "managed-commit", "--fingerprint", pending.fingerprint]), /accepted user review/);
  assert.deepEqual(mutations, []);
  review("accepted", "Final implementation accepted");
  const renewed = commands.release(["request", "managed", "--approval", "renewed-commit", "--summary", "reviewed again", "--operation", "commit", "--message", "feat: safe change"]);
  commands.release(["approve", "renewed-commit", "--fingerprint", renewed.fingerprint]);
  const applied = commands.release(["apply", "renewed-commit", "--fingerprint", renewed.fingerprint]);
  assert.equal(applied.status, "APPLIED");
  assert.equal(applied.result[0].commit, "abcdef123456");
  const execution = JSON.parse(fs.readFileSync(path.join(local, "executions", "managed.json")));
  assert.equal(execution.tickets[0].committed_sha, "abcdef123456");
  assert.equal(execution.tickets[0].release_history[0].approval_id, "renewed-commit");
  const evidence = JSON.parse(fs.readFileSync(path.join(local, "career", "ledger.json")));
  assert.equal(evidence[0].status, "DRAFT");
  assert.equal(evidence[0].commit, "abcdef123456");
  assert.deepEqual(mutations, [["add", "--all"], ["commit", "-m", "feat: safe change"]]);
  const pushed = commands.release(["request", "managed", "--approval", "managed-push", "--summary", "publish reviewed commit", "--operation", "push"]);
  commands.release(["approve", "managed-push", "--fingerprint", pushed.fingerprint]);
  commands.release(["apply", "managed-push", "--fingerprint", pushed.fingerprint]);
  assert.deepEqual(mutations.at(-1), ["push", "-u", "origin", "codex/managed/safe-change"]);
  const moved = commands.release(["request", "managed", "--approval", "moved-push", "--summary", "publish reviewed commit", "--operation", "push"]);
  commands.release(["approve", "moved-push", "--fingerprint", moved.fingerprint]);
  currentHead = "changed123456";
  assert.throws(() => commands.release(["apply", "moved-push", "--fingerprint", moved.fingerprint]), /no longer the branch HEAD/);
  currentHead = "abcdef123456";
  assert.throws(() => commands.release(["apply", "renewed-commit", "--fingerprint", renewed.fingerprint]), /unconsumed release approval/);
  assert.equal(mutations.length, 3);
  const changed = JSON.parse(fs.readFileSync(path.join(local, "executions", "managed.json")));
  changed.tickets[0].verification.content_fingerprint = "new-verified-content";
  changed.tickets[0].verification.reviewed_content_fingerprint = "approved-content";
  fs.writeFileSync(path.join(local, "executions", "managed.json"), JSON.stringify(changed));
  currentFingerprint = "new-verified-content";
  assert.throws(() => commands.release(["request", "managed", "--approval", "unreviewed-commit", "--summary", "new change", "--operation", "commit", "--message", "feat: more"]), /accepted user review/);
});

test("managed release allows fast-track commit only when profile has fast_track_allowed=true and ticket is low-risk", () => {
  const { approveOnboardingProfile, createOnboardingProfile, writeOnboardingProfile } = require("../../tools/harness-cli/project-onboarding");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-fast-track-release-"));
  const local = path.join(root, ".harness", "local");
  const fingerprint = () => "verified-fast-track";
  reviewReadyFixture(root, "ft-work", [{ ticket_id: "low-ticket", project_id: "demo", goal: "Low risk unit test", risk: "low", verification: ["npm test"] }], fingerprint);
  fs.writeFileSync(path.join(local, "projects.json"), JSON.stringify({ schema_version: "1.0", projects: { demo: { id: "demo", path: path.join(root, "demo"), stacks: ["node"] } } }));
  const diagnosis = { path: path.join(root, "demo"), head: "abc", branch: "main", dirty: false, changed_paths: 0, worktree_fingerprint: "clean", remotes: {}, stacks: ["node"], verify_commands: ["npm test"] };
  const draftDisallowed = createOnboardingProfile({ id: "demo" }, diagnosis, [], []);
  writeOnboardingProfile(path.join(local, "profiles", "demo.json"), approveOnboardingProfile(draftDisallowed, draftDisallowed));
  const logs = [];
  const commands = createControlPlaneCommands({
    root,
    parseArgs,
    reviewFingerprint: fingerprint,
    runGit: (args) => ({ status: 0, stdout: args[0] === "branch" ? "codex/ft-work/low-ticket\n" : args[0] === "status" ? " M src/test.js\n" : "sha123\n", stderr: "" }),
    notify: async () => ({ sent: 0 }),
    log: (line) => logs.push(line)
  });
  // Fail-closed when fast_track_allowed is not enabled on the profile
  assert.throws(() => commands.release(["request", "ft-work", "--approval", "ft-blocked", "--summary", "try fast track", "--operation", "commit", "--message", "test: add unit test"]), /accepted user review/);

  // Enable fast_track_allowed on onboarding profile and update plan/execution profile_fingerprint
  const draftAllowed = createOnboardingProfile({ id: "demo" }, diagnosis, [], [], "2026-01-01T00:00:00Z", { fastTrackAllowed: true });
  // Defect 2 guard: unapproved DRAFT profile with fast_track_allowed=true must NOT bypass review
  writeOnboardingProfile(path.join(local, "profiles", "demo.json"), draftAllowed);
  assert.throws(() => commands.release(["request", "ft-work", "--approval", "ft-draft-blocked", "--summary", "draft profile must fail", "--operation", "commit", "--message", "test: draft"]), /accepted user review/);

  const approvedAllowed = approveOnboardingProfile(draftAllowed, draftAllowed, "2026-01-01T00:01:00Z", { fastTrackAllowed: true });
  writeOnboardingProfile(path.join(local, "profiles", "demo.json"), approvedAllowed);
  // Defect 2 guard: approved profile whose fingerprint does not match the ticket's bound profile_fingerprint must NOT bypass review
  assert.throws(() => commands.release(["request", "ft-work", "--approval", "ft-unbound-blocked", "--summary", "unbound profile must fail", "--operation", "commit", "--message", "test: unbound"]), /accepted user review/);

  const plan = approveRequestPlan(createRequestPlan({
    requestId: "ft-work",
    goal: "Approved work",
    tickets: [{ ticket_id: "low-ticket", project_id: "demo", goal: "Low risk unit test", risk: "low", fast_track: true, owned_paths: ["src/**"], verification: ["npm test"] }],
    profiles: { demo: approvedAllowed }
  }));
  const state = JSON.parse(fs.readFileSync(path.join(local, "executions", "ft-work.json"), "utf8"));
  state.request_fingerprint = plan.content_fingerprint;
  state.tickets[0].profile_fingerprint = approvedAllowed.content_fingerprint;
  state.tickets[0].risk = "low";
  state.tickets[0].risk_source = "explicit";
  state.tickets[0].fast_track = true;
  state.tickets[0].owned_paths = ["src/**"];
  state.tickets[0].verification.changed_paths = ["src/test.js"];
  state.tickets[0].verification.results = [{ command: "npm test", status: 0 }];
  fs.writeFileSync(path.join(local, "requests", "ft-work.json"), JSON.stringify(plan));
  fs.writeFileSync(path.join(local, "executions", "ft-work.json"), JSON.stringify(state));

  // Defect 1 guard: explicit changes-requested review must block Fast-Track both at request and approve/apply time
  const history = createHistoryCommand({ root, parseArgs, reviewFingerprint: fingerprint, log: () => {} });
  const review = (result, reason) => history(["review", "--project", "demo", "--request", "ft-work", "--ticket", "low-ticket", "--fingerprint", "verified-fast-track", "--result", result, "--reason", reason]);
  review("changes-requested", "Rejected by human reviewer");
  assert.throws(() => commands.release(["request", "ft-work", "--approval", "ft-rejected-req", "--summary", "must reject", "--operation", "commit", "--message", "test: add unit test"]), /accepted user review/);

  // Clear review history to simulate unreviewed Fast-Track request, then reject before approve/apply
  fs.rmSync(path.join(local, "history", "ledger.json"), { force: true });
  const pendingBeforeReject = commands.release(["request", "ft-work", "--approval", "ft-rejected-later", "--summary", "fast track requested", "--operation", "commit", "--message", "test: add unit test"]);
  assert.equal(pendingBeforeReject.tickets[0].review_event_id, "FAST_TRACK_AUTO_PASS");
  review("changes-requested", "Reviewer found issue before release approval");
  assert.throws(() => commands.release(["approve", "ft-rejected-later", "--fingerprint", pendingBeforeReject.fingerprint]), /accepted user review/);
  fs.rmSync(path.join(local, "history", "ledger.json"), { force: true });
  commands.release(["approve", "ft-rejected-later", "--fingerprint", pendingBeforeReject.fingerprint]);
  writeOnboardingProfile(path.join(local, "profiles", "demo.json"), draftAllowed);
  assert.throws(() => commands.release(["apply", "ft-rejected-later", "--fingerprint", pendingBeforeReject.fingerprint]), /approved, fingerprint-bound/);
  writeOnboardingProfile(path.join(local, "profiles", "demo.json"), approvedAllowed);

  const pending = commands.release(["request", "ft-work", "--approval", "ft-commit", "--summary", "fast track ready", "--operation", "commit", "--message", "test: add unit test"]);
  assert.equal(pending.tickets[0].review_event_id, "FAST_TRACK_AUTO_PASS");
  assert.ok(logs.some((line) => line.includes("[RELEASE_SUMMARY] demo:low-ticket | changed_files=1 | owned_paths=PASS") && line.includes("mode=fast-track")));
  commands.release(["approve", "ft-commit", "--fingerprint", pending.fingerprint]);
  const applied = commands.release(["apply", "ft-commit", "--fingerprint", pending.fingerprint]);
  assert.equal(applied.status, "APPLIED");
});

test("fast-track blocks implicit risk, missing opt-in, reduced verification, high-risk/out-of-scope paths and unknown diffs", () => {
  const { approveOnboardingProfile, createOnboardingProfile, writeOnboardingProfile } = require("../../tools/harness-cli/project-onboarding");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-fast-track-guards-"));
  const local = path.join(root, ".harness", "local");
  const fingerprint = () => "verified-guards";
  fs.mkdirSync(path.join(root, "demo"), { recursive: true });
  fs.mkdirSync(path.join(local, "profiles"), { recursive: true });
  fs.mkdirSync(path.join(local, "requests"), { recursive: true });
  fs.mkdirSync(path.join(local, "executions"), { recursive: true });
  fs.writeFileSync(path.join(local, "projects.json"), JSON.stringify({ schema_version: "1.0", projects: { demo: { id: "demo", path: path.join(root, "demo"), stacks: ["node"] } } }));
  const diagnosis = { path: path.join(root, "demo"), head: "abc", branch: "main", dirty: false, changed_paths: 0, worktree_fingerprint: "clean", remotes: {}, stacks: ["node"], verify_commands: ["npm test", "npm run lint"] };
  const draft = createOnboardingProfile({ id: "demo" }, diagnosis, [], [], "2026-01-01T00:00:00Z", { fastTrackAllowed: true });
  const profile = approveOnboardingProfile(draft, draft, "2026-01-01T00:01:00Z", { fastTrackAllowed: true });
  writeOnboardingProfile(path.join(local, "profiles", "demo.json"), profile);

  const setup = (requestId, ticketInput, verificationOverride, gitStatusResult = { status: 0, stdout: "" }) => {
    const plan = approveRequestPlan(createRequestPlan({ requestId, goal: "Guard test", tickets: [{ ticket_id: "t1", project_id: "demo", goal: "Change file", ...ticketInput }], profiles: { demo: profile } }));
    const worktree = path.join(root, ".worktrees", "projects", "demo", requestId, "t1");
    fs.mkdirSync(worktree, { recursive: true });
    const t = plan.tickets[0];
    const state = {
      schema_version: "1.0",
      execution_id: `exec-${requestId}`,
      request_id: requestId,
      request_fingerprint: plan.content_fingerprint,
      status: "REVIEW_READY",
      tickets: [{
        ...t,
        verification_commands: [...t.verification],
        branch: `codex/${requestId}/t1`,
        worktree,
        base_commit: null,
        status: "REVIEW_READY",
        error: null,
        verification: { mode: "commands", summary: "ok", content_fingerprint: "verified-guards", ...verificationOverride }
      }]
    };
    fs.writeFileSync(path.join(local, "requests", `${requestId}.json`), JSON.stringify(plan));
    fs.writeFileSync(path.join(local, "executions", `${requestId}.json`), JSON.stringify(state));
    const logs = [];
    const commands = createControlPlaneCommands({
      root, parseArgs, reviewFingerprint: fingerprint, notify: async () => ({ sent: 0 }), log: (line) => logs.push(line),
      runGit: (args) => (args[0] === "status" ? gitStatusResult : { status: 0, stdout: "sha123\n" })
    });
    return { commands, logs };
  };

  // 1. Implicit risk (legacy-default)
  const implicit = setup("ft-implicit", { fast_track: true, verification: ["npm test", "npm run lint"] }, {
    changed_paths: ["src/a.js"], results: [{ command: "npm test", status: 0 }, { command: "npm run lint", status: 0 }]
  });
  assert.throws(() => implicit.commands.release(["request", "ft-implicit", "--approval", "a1", "--summary", "s", "--operation", "commit", "--message", "fix: a"]), /accepted user review/);

  // 2. Missing ticket fast_track opt-in
  const noOptIn = setup("ft-no-optin", { risk: "low", verification: ["npm test", "npm run lint"] }, {
    changed_paths: ["src/a.js"], results: [{ command: "npm test", status: 0 }, { command: "npm run lint", status: 0 }]
  });
  assert.throws(() => noOptIn.commands.release(["request", "ft-no-optin", "--approval", "a2", "--summary", "s", "--operation", "commit", "--message", "fix: a"]), /accepted user review/);

  // 3. Reduced verification command set
  const reduced = setup("ft-reduced", { risk: "low", fast_track: true, verification: ["node --version"] }, {
    changed_paths: ["src/a.js"], results: [{ command: "node --version", status: 0 }]
  });
  assert.throws(() => reduced.commands.release(["request", "ft-reduced", "--approval", "a3", "--summary", "s", "--operation", "commit", "--message", "fix: a"]), /accepted user review/);

  // 4. High-risk file change
  for (const [idx, riskyPath] of ["package.json", ".github/workflows/ci.yml", "migrations/001.sql"].entries()) {
    const risky = setup(`ft-risky-${idx}`, { risk: "low", fast_track: true, verification: ["npm test", "npm run lint"] }, {
      changed_paths: [riskyPath], results: [{ command: "npm test", status: 0 }, { command: "npm run lint", status: 0 }]
    });
    assert.throws(() => risky.commands.release(["request", `ft-risky-${idx}`, "--approval", `ar${idx}`, "--summary", "s", "--operation", "commit", "--message", "fix: a"]), /accepted user review/);
  }

  // 5. Out-of-scope owned_paths shows FAIL(1) and blocks Fast-Track
  const outOfScope = setup("ft-scope", { risk: "low", fast_track: true, owned_paths: ["src/**"], verification: ["npm test", "npm run lint"] }, {
    changed_paths: ["docs/readme.md"], results: [{ command: "npm test", status: 0 }, { command: "npm run lint", status: 0 }]
  });
  assert.throws(() => outOfScope.commands.release(["request", "ft-scope", "--approval", "as1", "--summary", "s", "--operation", "commit", "--message", "fix: a"]), /accepted user review/);
  const history = createHistoryCommand({ root, parseArgs, reviewFingerprint: fingerprint, log: () => {} });
  history(["review", "--project", "demo", "--request", "ft-scope", "--ticket", "t1", "--fingerprint", "verified-guards", "--result", "accepted", "--reason", "checked"]);
  outOfScope.commands.release(["request", "ft-scope", "--approval", "as2", "--summary", "s", "--operation", "commit", "--message", "fix: a"]);
  assert.ok(outOfScope.logs.some((line) => line.includes("changed_files=1 | owned_paths=FAIL(1)") && line.includes("mode=human-reviewed")));

  // 6. Unmeasured changed_paths blocks Fast-Track and reports UNKNOWN/UNKNOWN honestly after human review
  const unmeasured = setup("ft-unknown", { risk: "low", fast_track: true, owned_paths: ["src/**"], verification: ["npm test", "npm run lint"] }, {
    results: [{ command: "npm test", status: 0 }, { command: "npm run lint", status: 0 }]
  }, { status: 1, stdout: "", stderr: "git unavailable" });
  assert.throws(() => unmeasured.commands.release(["request", "ft-unknown", "--approval", "au1", "--summary", "s", "--operation", "commit", "--message", "fix: a"]), /accepted user review/);
  history(["review", "--project", "demo", "--request", "ft-unknown", "--ticket", "t1", "--fingerprint", "verified-guards", "--result", "accepted", "--reason", "checked"]);
  unmeasured.commands.release(["request", "ft-unknown", "--approval", "au2", "--summary", "s", "--operation", "commit", "--message", "fix: a"]);
  assert.ok(unmeasured.logs.some((line) => line.includes("changed_files=UNKNOWN | owned_paths=UNKNOWN")));

  // 7. Missing owned_paths reports UNCONFIGURED honestly
  const unconfigured = setup("ft-unconfig", { risk: "low", fast_track: true, verification: ["npm test", "npm run lint"] }, {
    changed_paths: ["src/a.js"], results: [{ command: "npm test", status: 0 }, { command: "npm run lint", status: 0 }]
  });
  unconfigured.commands.release(["request", "ft-unconfig", "--approval", "ac1", "--summary", "s", "--operation", "commit", "--message", "fix: a"]);
  assert.ok(unconfigured.logs.some((line) => line.includes("changed_files=1 | owned_paths=UNCONFIGURED") && line.includes("mode=fast-track")));
});

test("buildExecutionState propagates profile_fingerprint and release unions live git changes while failing closed on diff error", () => {
  const { approveOnboardingProfile, createOnboardingProfile, writeOnboardingProfile } = require("../../tools/harness-cli/project-onboarding");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-ft-live-diff-"));
  const local = path.join(root, ".harness", "local");
  const fingerprint = () => "fp-live-diff";
  fs.mkdirSync(path.join(root, "demo"), { recursive: true });
  fs.mkdirSync(path.join(local, "profiles"), { recursive: true });
  fs.mkdirSync(path.join(local, "requests"), { recursive: true });
  fs.mkdirSync(path.join(local, "executions"), { recursive: true });
  fs.writeFileSync(path.join(local, "projects.json"), JSON.stringify({ schema_version: "1.0", projects: { demo: { id: "demo", path: path.join(root, "demo"), stacks: ["node"] } } }));
  const diagnosis = { path: path.join(root, "demo"), head: "abc", branch: "main", dirty: false, changed_paths: 0, worktree_fingerprint: "clean", remotes: {}, stacks: ["node"], verify_commands: ["npm test"] };
  const draft = createOnboardingProfile({ id: "demo" }, diagnosis, [], [], "2026-01-01T00:00:00Z", { fastTrackAllowed: true });
  const profile = approveOnboardingProfile(draft, draft, "2026-01-01T00:01:00Z", { fastTrackAllowed: true });
  writeOnboardingProfile(path.join(local, "profiles", "demo.json"), profile);

  const createRealState = (requestId, baseCommit = null) => {
    const plan = approveRequestPlan(createRequestPlan({
      requestId, goal: "Live diff test",
      tickets: [{ ticket_id: "t1", project_id: "demo", goal: "Edit src", risk: "low", fast_track: true, owned_paths: ["src/**"], verification: ["npm test"] }],
      profiles: { demo: profile }
    }));
    const state = buildExecutionState(plan, root);
    assert.equal(state.tickets[0].profile_fingerprint, profile.content_fingerprint);
    fs.mkdirSync(state.tickets[0].worktree, { recursive: true });
    state.status = "REVIEW_READY";
    state.tickets[0].status = "REVIEW_READY";
    state.tickets[0].base_commit = baseCommit;
    state.tickets[0].verification = {
      mode: "commands", summary: "ok", content_fingerprint: "fp-live-diff",
      changed_paths: ["src/a.js"], results: [{ command: "npm test", status: 0 }]
    };
    fs.writeFileSync(path.join(local, "requests", `${requestId}.json`), JSON.stringify(plan));
    fs.writeFileSync(path.join(local, "executions", `${requestId}.json`), JSON.stringify(state));
  };

  // 1. Real buildExecutionState passes fast-track without manually patching profile_fingerprint
  createRealState("ft-real-fp");
  const okLogs = [];
  const okControl = createControlPlaneCommands({
    root, parseArgs, reviewFingerprint: fingerprint, notify: async () => ({ sent: 0 }), log: (line) => okLogs.push(line),
    runGit: (args) => (args[0] === "status" ? { status: 0, stdout: " M src/a.js\0" } : { status: 0, stdout: "sha123\n" })
  });
  const okPending = okControl.release(["request", "ft-real-fp", "--approval", "ap-ok", "--summary", "ok", "--operation", "commit", "--message", "fix: ok"]);
  assert.equal(okPending.tickets[0].review_event_id, "FAST_TRACK_AUTO_PASS");
  assert.ok(okLogs.some((line) => line.includes("changed_files=1 | owned_paths=PASS") && line.includes("mode=fast-track")));

  // 2. Existing dirty file outside owned_paths + agent patch = 2 changed files, FAIL(1), fast-track blocked
  createRealState("ft-dirty-union");
  const unionLogs = [];
  const unionControl = createControlPlaneCommands({
    root, parseArgs, reviewFingerprint: fingerprint, notify: async () => ({ sent: 0 }), log: (line) => unionLogs.push(line),
    runGit: (args) => (args[0] === "status" ? { status: 0, stdout: " M src/a.js\0?? outside/extra.txt\0" } : { status: 0, stdout: "sha123\n" })
  });
  assert.throws(() => unionControl.release(["request", "ft-dirty-union", "--approval", "ap-dirty-1", "--summary", "s", "--operation", "commit", "--message", "fix: a"]), /accepted user review/);
  const history = createHistoryCommand({ root, parseArgs, reviewFingerprint: fingerprint, log: () => {} });
  history(["review", "--project", "demo", "--request", "ft-dirty-union", "--ticket", "t1", "--fingerprint", "fp-live-diff", "--result", "accepted", "--reason", "checked"]);
  unionControl.release(["request", "ft-dirty-union", "--approval", "ap-dirty-2", "--summary", "s", "--operation", "commit", "--message", "fix: a"]);
  assert.ok(unionLogs.some((line) => line.includes("changed_files=2 | owned_paths=FAIL(1)") && line.includes("mode=human-reviewed")));

  // 3. git diff failure fails closed (null -> UNKNOWN, blocks fast-track)
  createRealState("ft-diff-fail", "abcdef1234567");
  const diffFailLogs = [];
  const diffFailControl = createControlPlaneCommands({
    root, parseArgs, reviewFingerprint: fingerprint, notify: async () => ({ sent: 0 }), log: (line) => diffFailLogs.push(line),
    runGit: (args) => {
      if (args[0] === "status") return { status: 0, stdout: "" };
      if (args[0] === "diff") return { status: 1, stdout: "", stderr: "diff failed" };
      return { status: 0, stdout: "sha123\n" };
    }
  });
  assert.throws(() => diffFailControl.release(["request", "ft-diff-fail", "--approval", "ap-df-1", "--summary", "s", "--operation", "commit", "--message", "fix: a"]), /accepted user review/);
  history(["review", "--project", "demo", "--request", "ft-diff-fail", "--ticket", "t1", "--fingerprint", "fp-live-diff", "--result", "accepted", "--reason", "checked"]);
  diffFailControl.release(["request", "ft-diff-fail", "--approval", "ap-df-2", "--summary", "s", "--operation", "commit", "--message", "fix: a"]);
  assert.ok(diffFailLogs.some((line) => line.includes("changed_files=UNKNOWN | owned_paths=UNKNOWN")));
});
