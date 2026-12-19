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

test("legacy fast-track settings and records still require explicit human review before release", () => {
  const { fingerprintProfile, readOnboardingProfile, writeOnboardingProfile } = require("../../tools/harness-cli/project-onboarding");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-no-fast-track-"));
  const local = path.join(root, ".harness", "local");
  const fingerprint = () => "verified-legacy-ft";
  reviewReadyFixture(root, "ft-work", [{ ticket_id: "low-ticket", project_id: "demo", goal: "Low risk unit test", risk: "low", fast_track: true, owned_paths: ["src/**"], verification: ["npm test"] }], fingerprint);
  fs.writeFileSync(path.join(local, "projects.json"), JSON.stringify({ schema_version: "1.0", projects: { demo: { id: "demo", path: path.join(root, "demo"), stacks: ["node"] } } }));

  // Persist a legacy APPROVED profile carrying fast_track_allowed=true (must still load cleanly and NOT bypass review)
  const legacyProfile = {
    schema_version: "1.0",
    project_id: "demo",
    project_path: path.join(root, "demo"),
    status: "APPROVED",
    generated_at: "2026-01-01T00:00:00Z",
    approved_at: "2026-01-01T00:01:00Z",
    git: { head: "abc", branch: "main", dirty: false, changed_paths: 0, worktree_fingerprint: "clean", remotes: {} },
    stacks: ["node"],
    verify_commands: ["npm test"],
    context: { files: [], warnings: [] },
    execution_policy: {
      source: "registered-git-project",
      workspace: "isolated-worktree",
      require_clean_execution_tree: true,
      preserve_original_worktree: true,
      require_plan_approval: true,
      require_commit_approval: true,
      fast_track_allowed: true
    }
  };
  legacyProfile.content_fingerprint = fingerprintProfile(legacyProfile);
  writeOnboardingProfile(path.join(local, "profiles", "demo.json"), legacyProfile);
  assert.equal(readOnboardingProfile(path.join(local, "profiles", "demo.json")).execution_policy.fast_track_allowed, true);

  const plan = approveRequestPlan(createRequestPlan({
    requestId: "ft-work",
    goal: "Approved work",
    tickets: [{ ticket_id: "low-ticket", project_id: "demo", goal: "Low risk unit test", risk: "low", fast_track: true, owned_paths: ["src/**"], verification: ["npm test"] }],
    profiles: { demo: legacyProfile }
  }));
  const state = buildExecutionState(plan, root);
  assert.equal(state.tickets[0].profile_fingerprint, legacyProfile.content_fingerprint);
  fs.mkdirSync(state.tickets[0].worktree, { recursive: true });
  state.status = "REVIEW_READY";
  state.tickets[0].status = "REVIEW_READY";
  state.tickets[0].verification = {
    mode: "commands", summary: "1 verification command(s) passed", content_fingerprint: "verified-legacy-ft",
    changed_paths: ["src/test.js"], results: [{ command: "npm test", status: 0 }]
  };
  fs.writeFileSync(path.join(local, "requests", "ft-work.json"), JSON.stringify(plan));
  fs.writeFileSync(path.join(local, "executions", "ft-work.json"), JSON.stringify(state));

  const logs = [];
  let gitStatusCalls = 0;
  const commands = createControlPlaneCommands({
    root, parseArgs, reviewFingerprint: fingerprint, notify: async () => ({ sent: 0 }), log: (line) => logs.push(line),
    runGit: (args) => {
      if (args[0] === "status") gitStatusCalls += 1;
      return { status: 0, stdout: args[0] === "branch" ? "codex/ft-work/low-ticket\n" : args[0] === "status" ? " M src/test.js\n" : "sha123\n", stderr: "" };
    }
  });

  // Legacy fast_track_allowed + fast_track must NOT bypass human review
  assert.throws(() => commands.release(["request", "ft-work", "--approval", "ft-blocked", "--summary", "try fast track", "--operation", "commit", "--message", "test: add unit test"]), /accepted user review/);

  // Legacy pre-existing FAST_TRACK_AUTO_PASS approval record must be blocked at approve/apply
  const staleApproval = {
    schema_version: "1.0",
    approval_id: "ft-legacy-approval",
    request_id: "ft-work",
    status: "PENDING",
    summary: "legacy",
    release: { operation: "commit", message: "test: legacy" },
    tickets: [{ ticket_id: "low-ticket", project_id: "demo", branch: state.tickets[0].branch, worktree: state.tickets[0].worktree, review_fingerprint: "verified-legacy-ft", review_event_id: "FAST_TRACK_AUTO_PASS" }],
    fingerprint: "legacy-fp"
  };
  fs.mkdirSync(path.join(local, "releases"), { recursive: true });
  fs.writeFileSync(path.join(local, "releases", "ft-legacy-approval.json"), JSON.stringify(staleApproval));
  assert.throws(() => commands.release(["approve", "ft-legacy-approval", "--fingerprint", "legacy-fp"]), /Current accepted user review is required/);

  // Explicit human acceptance allows release and executes git status once per ticket
  const history = createHistoryCommand({ root, parseArgs, reviewFingerprint: fingerprint, log: () => {} });
  history(["review", "--project", "demo", "--request", "ft-work", "--ticket", "low-ticket", "--fingerprint", "verified-legacy-ft", "--result", "accepted", "--reason", "Reviewed"]);
  gitStatusCalls = 0;
  const pending = commands.release(["request", "ft-work", "--approval", "ft-commit", "--summary", "human reviewed", "--operation", "commit", "--message", "test: add unit test"]);
  assert.equal(gitStatusCalls, 1);
  assert.ok(logs.some((line) => line.includes("[RELEASE_SUMMARY] demo:low-ticket | changed_files=1 | owned_paths=PASS") && line.includes("mode=human-reviewed")));
  commands.release(["approve", "ft-commit", "--fingerprint", pending.fingerprint]);
  const applied = commands.release(["apply", "ft-commit", "--fingerprint", pending.fingerprint]);
  assert.equal(applied.status, "APPLIED");
});

test("release summary reports accurate changed_files union and owned_paths states including diff failure", () => {
  const { approveOnboardingProfile, createOnboardingProfile, writeOnboardingProfile } = require("../../tools/harness-cli/project-onboarding");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-release-summary-"));
  const local = path.join(root, ".harness", "local");
  const fingerprint = () => "fp-summary";
  fs.mkdirSync(path.join(root, "demo"), { recursive: true });
  fs.mkdirSync(path.join(local, "profiles"), { recursive: true });
  fs.mkdirSync(path.join(local, "requests"), { recursive: true });
  fs.mkdirSync(path.join(local, "executions"), { recursive: true });
  fs.writeFileSync(path.join(local, "projects.json"), JSON.stringify({ schema_version: "1.0", projects: { demo: { id: "demo", path: path.join(root, "demo"), stacks: ["node"] } } }));
  const diagnosis = { path: path.join(root, "demo"), head: "abc", branch: "main", dirty: false, changed_paths: 0, worktree_fingerprint: "clean", remotes: {}, stacks: ["node"], verify_commands: ["npm test"] };
  const draft = createOnboardingProfile({ id: "demo" }, diagnosis, [], [], "2026-01-01T00:00:00Z");
  const profile = approveOnboardingProfile(draft, draft, "2026-01-01T00:01:00Z");
  writeOnboardingProfile(path.join(local, "profiles", "demo.json"), profile);
  const history = createHistoryCommand({ root, parseArgs, reviewFingerprint: fingerprint, log: () => {} });

  const createReviewedState = (requestId, ownedPaths, baseCommit = null) => {
    const ticketInput = { ticket_id: "t1", project_id: "demo", goal: "Edit src", risk: "low", verification: ["npm test"], ...(ownedPaths ? { owned_paths: ownedPaths } : {}) };
    const plan = approveRequestPlan(createRequestPlan({ requestId, goal: "Summary test", tickets: [ticketInput], profiles: { demo: profile } }));
    const state = buildExecutionState(plan, root);
    fs.mkdirSync(state.tickets[0].worktree, { recursive: true });
    state.status = "REVIEW_READY";
    state.tickets[0].status = "REVIEW_READY";
    state.tickets[0].base_commit = baseCommit;
    state.tickets[0].verification = {
      mode: "commands", summary: "ok", content_fingerprint: "fp-summary",
      changed_paths: ["src/a.js"], results: [{ command: "npm test", status: 0 }]
    };
    fs.writeFileSync(path.join(local, "requests", `${requestId}.json`), JSON.stringify(plan));
    fs.writeFileSync(path.join(local, "executions", `${requestId}.json`), JSON.stringify(state));
    history(["review", "--project", "demo", "--request", requestId, "--ticket", "t1", "--fingerprint", "fp-summary", "--result", "accepted", "--reason", "checked"]);
  };

  // 1. Existing dirty file outside owned_paths + recorded patch = 2 files, FAIL(1)
  createReviewedState("sum-dirty", ["src/**"]);
  const unionLogs = [];
  const unionControl = createControlPlaneCommands({
    root, parseArgs, reviewFingerprint: fingerprint, notify: async () => ({ sent: 0 }), log: (line) => unionLogs.push(line),
    runGit: (args) => (args[0] === "status" ? { status: 0, stdout: " M src/a.js\0?? outside/extra.txt\0" } : { status: 0, stdout: "sha123\n" })
  });
  unionControl.release(["request", "sum-dirty", "--approval", "ap-dirty", "--summary", "s", "--operation", "commit", "--message", "fix: a"]);
  assert.ok(unionLogs.some((line) => line.includes("changed_files=2 | owned_paths=FAIL(1)") && line.includes("mode=human-reviewed")));

  // 2. git diff failure fails closed -> UNKNOWN / UNKNOWN
  createReviewedState("sum-diff-fail", ["src/**"], "abcdef1234567");
  const diffFailLogs = [];
  const diffFailControl = createControlPlaneCommands({
    root, parseArgs, reviewFingerprint: fingerprint, notify: async () => ({ sent: 0 }), log: (line) => diffFailLogs.push(line),
    runGit: (args) => {
      if (args[0] === "status") return { status: 0, stdout: "" };
      if (args[0] === "diff") return { status: 1, stdout: "", stderr: "diff failed" };
      return { status: 0, stdout: "sha123\n" };
    }
  });
  diffFailControl.release(["request", "sum-diff-fail", "--approval", "ap-df", "--summary", "s", "--operation", "commit", "--message", "fix: a"]);
  assert.ok(diffFailLogs.some((line) => line.includes("changed_files=UNKNOWN | owned_paths=UNKNOWN")));

  // 3. Missing owned_paths reports UNCONFIGURED honestly
  createReviewedState("sum-unconfig", null);
  const unconfigLogs = [];
  const unconfigControl = createControlPlaneCommands({
    root, parseArgs, reviewFingerprint: fingerprint, notify: async () => ({ sent: 0 }), log: (line) => unconfigLogs.push(line),
    runGit: (args) => (args[0] === "status" ? { status: 0, stdout: " M src/a.js\0" } : { status: 0, stdout: "sha123\n" })
  });
  unconfigControl.release(["request", "sum-unconfig", "--approval", "ap-uc", "--summary", "s", "--operation", "commit", "--message", "fix: a"]);
  assert.ok(unconfigLogs.some((line) => line.includes("changed_files=1 | owned_paths=UNCONFIGURED") && line.includes("mode=human-reviewed")));
});
