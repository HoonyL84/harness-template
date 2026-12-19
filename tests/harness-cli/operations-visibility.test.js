"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createControlPlaneCommands } = require("../../tools/harness-cli/control-plane-command");
const { createProviderUsageService } = require("../../tools/harness-cli/provider-usage");
const { auditTasks } = require("../../tools/harness-cli/operations-report");
const { recoveryAdvice } = require("../../tools/harness-cli/publication-recovery");
const { inspectionAdvice, executionAdvice, adviceText } = require("../../tools/harness-cli/safe-next-action");
const { collectHistory } = require("../../tools/harness-cli/work-history");
const now = () => new Date("2026-10-03T00:00:00Z");
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-visibility-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const save = (file, value) => { const target = path.join(root, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value)); };
  return { root, save };
}
function parseArgs(args) { return { positional: [], options: Object.fromEntries(args.map(arg => [arg.slice(2), true])) }; }
function pricing(f, entry = {}) {
  f.save(".harness/local/pricing.json", { schema_version: "1.0", month: "2026-10", models: { openai: { mock: { source: "https://openai.com/api/pricing/", as_of: "2026-10-03", input_per_million: 1, output_per_million: 2, cached_input_per_million: 0.1, ...entry } } } });
}
test("dashboard is local and read-only by default, separates dirty/unknown and config from health", async t => {
  const f = fixture(t); f.save(".harness/local/projects.json", { schema_version: "1.0", projects: { a: { path: f.root }, b: { path: f.root + "/missing" } } });
  let notified = 0, fetched = 0;
  const c = createControlPlaneCommands({ root: f.root, parseArgs, reviewFingerprint: () => "x", runGit: () => ({ status: 0, stdout: " M x\0" }), notify: async () => { notified++; }, fetchImpl: async () => { fetched++; }, env: { TELEGRAM_BOT_TOKEN: "private", TELEGRAM_CHAT_ID: "1" }, log: () => {} });
  const r = await c.dashboard([]);
  assert.equal(notified, 0); assert.equal(fetched, 0);
  assert.equal(r.overview.projects[0].git_state, "dirty"); assert.equal(r.overview.projects[1].git_state, "unknown");
  assert.equal(r.overview.connections.telegram.status, "not-checked");
  assert.equal(JSON.stringify(r).includes("private"), false);
  assert.equal(fs.existsSync(path.join(f.root, ".harness/local/notifications")), false);
});
test("optional connection diagnosis uses GET only, redacts failures and leaves offline untested", async t => {
  const f = fixture(t); const calls = [];
  const base = { root: f.root, parseArgs, reviewFingerprint: () => "x", runGit: () => ({ status: 1 }), notify: async () => { throw Error("no notification"); }, log: () => {}, env: { TELEGRAM_BOT_TOKEN: "private", TELEGRAM_CHAT_ID: "1", SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/secret" }, fetchImpl: async (url, opts) => { calls.push(opts.method); throw Error(url); } };
  const r = await createControlPlaneCommands(base).dashboard(["--check-connections", "--json"]);
  assert.deepEqual(calls, ["GET"]); assert.equal(r.overview.connections.telegram.status, "unreachable");
  assert.equal(r.overview.connections.slack.status, "not-supported-read-only"); assert.equal(JSON.stringify(r).includes("private"), false);
  await createControlPlaneCommands({ ...base, env: { ...base.env, HARNESS_OFFLINE: "true" } }).dashboard(["--check-connections"]);
  assert.equal(calls.length, 1);
});
test("review waiting tickets retain unmet conditions and remain searchable, never auto archive", t => {
  const f = fixture(t); f.save(".harness/tasks/review/old.md", "## Acceptance Criteria\n- [x] code tested\n## Operational Review\n- [ ] user acceptance\n");
  const r = auditTasks(f.root).tasks[0]; assert.equal(r.state, "review"); assert.deepEqual(r.remaining_conditions, ["user acceptance"]); assert.match(r.disposition, /operational-review/);
  assert.ok(collectHistory(f.root).some(e => e.ticket_id === "old" && e.status === "REVIEW"));
  assert.equal(fs.existsSync(path.join(f.root, ".harness/tasks/archive/old.md")), false);
});
test("recovery advice never retries uncertain writes or grants publishing approval", () => {
  const pending = recoveryAdvice({ id: "safe-id", status: "PENDING" }); assert.match(pending.commands[0], /preview/);
  const rejected = recoveryAdvice({ id: "safe-id", status: "REJECTED" }); assert.match(rejected.commands[0], /retry-rejected safe-id --approve safe-id/);
  for (const status of ["SENDING", "NEEDS_RECONCILIATION"]) {
    const r = recoveryAdvice({ id: "safe-id", status });
    assert.match(r.commands[0], /atlassian status$/); assert.match(r.next_action, /atlassian status$/);
    assert.equal(r.commands.some(c => /reconcile|retry-rejected|sync --approve/.test(c)), false);
    assert.match(r.after_inspection.condition, /verified/); assert.match(r.after_inspection.command, /reconcile/);
  }
  assert.equal(recoveryAdvice({ id: "x; rm", status: "REJECTED" }).commands.length, 0);
});

test("safe next actions inspect uncertain executions and never interpolate unsafe identifiers", () => {
  for (const status of ["RUNNING", "VERIFYING", "BLOCKED", "REVIEW_READY", "WAITING_DEPENDENCY", "PREPARED"]) {
    const advice = executionAdvice({ request_id: "work", tickets: [{ status }] });
    assert.equal(advice.next_action, "node tools/harness-cli/index.js runner status work");
    assert.equal(advice.automatic_action, false); assert.match(adviceText(advice), /^Why: .+\nSafe Next Action:/);
  }
  assert.match(executionAdvice({ request_id: "work", tickets: [{ status: "BLOCKED", runner: { lease_id: "owner" } }] }).why, /may still own/);
  for (const cmd of ["bootstrap", "runner", "execution", "request", "release", "atlassian", "operations"]) assert.ok(inspectionAdvice(cmd, "work"));
  for (const id of ["x; touch pwned", "../outside", "--approve", true, undefined]) assert.equal(inspectionAdvice("runner", id), null);
  assert.equal(inspectionAdvice("unknown", "work"), null); assert.equal(adviceText(null), "");
  assert.equal(inspectionAdvice("toString", "work"), null);
  assert.match(recoveryAdvice({ id: "safe-id", status: "toString" }).why, /unknown/);
  assert.equal(executionAdvice({ request_id: "unsafe;" }), null);
});

test("dashboard shares inspection guidance without reconciling leases or uncertain outbox entries", async t => {
  const f = fixture(t);
  f.save(".harness/local/executions/work.json", { request_id: "work", status: "IN_PROGRESS", tickets: [{ status: "RUNNING", runner: { lease_id: "active-owner" } }] });
  f.save(".harness/local/atlassian/outbox.json", { entries: [{ id: "lost", status: "NEEDS_RECONCILIATION", payload: "private" }] });
  f.save(".harness/local/releases/different-approval.json", { request_id: "work", approval_id: "different-approval", status: "APPROVED" });
  const paths = [".harness/local/executions/work.json", ".harness/local/atlassian/outbox.json"];
  const before = paths.map(p => fs.readFileSync(path.join(f.root, p), "utf8"));
  let text;
  const commands = createControlPlaneCommands({ root: f.root, parseArgs, env: {}, runGit: () => ({ status: 0, stdout: "" }),
    reviewFingerprint: () => { throw Error("dashboard must not fingerprint worktrees"); },
    log: s => { text = s; }, notify: () => { throw Error("no notice"); }, fetchImpl: () => { throw Error("no request"); } });
  const report = await commands.dashboard([]);
  assert.deepEqual(report.recovery.executions[0], { request_id: "work", ...executionAdvice(report.executions[0]) });
  assert.match(text, /Safe Next Action: node tools\/harness-cli\/index.js runner status work/);
  assert.match(text, /Safe Next Action: node tools\/harness-cli\/index.js atlassian status/);
  assert.match(text, /Safe Next Action: node tools\/harness-cli\/index.js release status different-approval/);
  assert.equal(text.includes("private"), false); assert.equal(JSON.stringify(report.recovery).includes("private"), false);
  assert.deepEqual(paths.map(p => fs.readFileSync(path.join(f.root, p), "utf8")), before);
});
test("cost is opt-in and never substitutes account balance; cached input is not double charged", t => {
  const f = fixture(t); pricing(f); const s = createProviderUsageService({ root: f.root, now });
  s.record("openai", "mock", { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 20 } } });
  assert.equal(s.status().providers[0].estimated_cost, undefined);
  const cost = s.status({ cost: true }).providers[0].estimated_cost;
  assert.equal(cost.status, "estimated"); assert.equal(cost.usd, 0.000102); assert.equal(cost.models[0].source, "https://openai.com/api/pricing/");
  assert.equal(s.status({ cost: true }).providers[0].remote_account_remaining.status, "unknown");
});
test("missing prices, incomplete usage, legacy usage, stale/future rates and partial model coverage stay unknown", t => {
  const f = fixture(t); const s = createProviderUsageService({ root: f.root, now });
  s.record("openai", "mock", {}); assert.equal(s.status({ cost: true }).providers[0].estimated_cost.status, "unknown");
  pricing(f); assert.equal(s.status({ cost: true }).providers[0].estimated_cost.status, "unknown");
  const fresh = fixture(t), valid = createProviderUsageService({ root: fresh.root, now }); valid.record("openai", "mock", { usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } });
  for (const date of ["2020-01-01", "2026-10-04"]) { pricing(fresh, { as_of: date }); assert.equal(valid.status({ cost: true }).providers[0].estimated_cost.status, "unknown"); }
  pricing(fresh); valid.record("openai", "other", { usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }); assert.equal(valid.status({ cost: true }).providers[0].estimated_cost.usd, null);
  const legacy = fixture(t); legacy.save("observability/provider-usage/usage.json", { months: { "2026-10": { providers: { openai: { requests: 1, total_tokens: 3, models: { mock: 3 } } } } } }); pricing(legacy);
  assert.equal(createProviderUsageService({ root: legacy.root, now }).status({ cost: true }).providers[0].estimated_cost.status, "unknown");
});
test("malformed rates fail visibly; unsupported Anthropic cache writes and inconsistent totals stay unknown", t => {
  const f = fixture(t); const s = createProviderUsageService({ root: f.root, now }); pricing(f, { input_per_million: -1 }); assert.throws(() => s.status({ cost: true }), /pricing/);
  pricing(f); s.record("openai", "mock", { usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 99 } }); assert.equal(s.status({ cost: true }).providers[0].estimated_cost.status, "unknown");
  s.record("anthropic", "mock", { usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 0 } }); assert.equal(s.status({ cost: true }).providers[1].estimated_cost.status, "unknown");
});


test("Atlassian recovery command is read-only, redacts payload and rejects missing entries", async t => {
  const f = fixture(t), outbox = ".harness/local/atlassian/outbox.json";
  f.save(outbox, { entries: [{ id: "test-id", status: "REJECTED", payload: { secret: "private-content" } }] });
  const before = fs.readFileSync(path.join(f.root, outbox), "utf8"); let calls = 0;
  const { createAtlassianCommand } = require("../../tools/harness-cli/atlassian-command");
  const command = createAtlassianCommand({ root: f.root, parseArgs: args => ({ positional: args, options: {} }), log: () => {}, env: {}, fetchImpl: async () => { calls++; throw Error("no remote"); } });
  const report = await command(["recovery", "test-id"]);
  assert.equal(JSON.stringify(report).includes("private-content"), false);
  assert.match(JSON.stringify(report), /retry-rejected/);
  await assert.rejects(command(["recovery", "missing"]), /Unknown/);
  assert.equal(calls, 0); assert.equal(fs.readFileSync(path.join(f.root, outbox), "utf8"), before);
  for (const status of ["SYNCED", "SUPERSEDED", "unrecognized"]) assert.equal(recoveryAdvice({ id: "test-id", status }).automatic_action, false);
});

test("connection diagnostics report partial access honestly and never expose exception secrets", async t => {
  const f = fixture(t); f.save(".harness/local/atlassian.json", { site: "https://example.atlassian.net" });
  const { dashboardOverview, overviewLines } = require("../../tools/harness-cli/dashboard-status");
  const base = { root: f.root, env: { TELEGRAM_BOT_TOKEN: "private", TELEGRAM_CHAT_ID: "1" }, runGit: () => ({ status: 0, stdout: "" }), options: { "check-connections": true }, fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true }) }), checkAtlassian: async () => ({ jira: { status: "readable" }, confluence: { status: "permission-denied" }, site: "secret-site" }) };
  const partial = await dashboardOverview(base); assert.equal(partial.connections.atlassian.status, "partial-or-unavailable");
  assert.equal(partial.connections.telegram.status, "authenticated-bot-only"); assert.match(overviewLines(partial).join("\n"), /partial-or-unavailable/);
  assert.equal(JSON.stringify(partial).includes("secret-site"), false);
  const success = await dashboardOverview({ ...base, checkAtlassian: async () => ({ jira: { status: "readable" }, confluence: { status: "readable" } }) }); assert.equal(success.connections.atlassian.status, "readable");
  const failure = await dashboardOverview({ ...base, checkAtlassian: async () => { throw Error("private-token"); }, fetchImpl: async () => ({ ok: false, json: async () => ({ ok: false }) }) });
  assert.equal(failure.connections.atlassian.status, "unreachable-or-unauthorized"); assert.equal(failure.connections.telegram.status, "unauthorized-or-api-error"); assert.equal(JSON.stringify(failure).includes("private-token"), false);
  f.save(".harness/local/atlassian.json", "not-json"); assert.equal((await dashboardOverview(base)).connections.atlassian.status, "invalid-config");
});

test("Gemini thinking and Anthropic cached reads have distinct token accounting", () => {
  const { costMeter, estimateCost } = require("../../tools/harness-cli/observed-cost");
  const rate = { source: "https://ai.google.dev/pricing", as_of: "2026-10-03", input_per_million: 1, output_per_million: 2, cached_input_per_million: 0.1 };
  const gemini = costMeter("gemini", { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 5, cachedContentTokenCount: 20, totalTokenCount: 115 } });
  assert.equal(gemini.complete, true); assert.equal(gemini.output_tokens, 15);
  const estimate = (provider, meter) => estimateCost(provider, { models: { mock: 1 }, cost_meters: { mock: meter } }, { month: "2026-10", models: { [provider]: { mock: rate } } }, "2026-10", now());
  assert.equal(estimate("gemini", gemini).usd, 0.000112);
  const anthropic = costMeter("anthropic", { usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20 } });
  assert.equal(estimate("anthropic", anthropic).usd, 0.000122);
  assert.equal(costMeter("openai", { usage: { prompt_tokens: 1, completion_tokens: 1, prompt_tokens_details: { cache_write_tokens: 1 } } }).complete, false);
  assert.equal(costMeter("openai", { usage: { prompt_tokens: "1", completion_tokens: 1 } }).complete, false);
  assert.equal(costMeter("gemini", { usageMetadata: { promptTokenCount: 1, candidatesTokenCount: Number.MAX_SAFE_INTEGER, thoughtsTokenCount: 1 } }).complete, false);
});

test("pricing rejects invalid month/source/date/schema and token aggregation overflow is unknown", t => {
  const f = fixture(t); const { loadPricing } = require("../../tools/harness-cli/observed-cost");
  for (const entry of [{ source: "http://openai.com/pricing" }, { source: "https://evil.test/pricing" }, { source: "https://openai.com/pricing?token=secret" }, { as_of: "2026-02-30" }]) { pricing(f, entry); assert.throws(() => loadPricing(f.root), /pricing/); }
  for (const data of ["bad-json", { schema_version: "1.0", month: "2026-99", models: {} }, { schema_version: "1.0", month: "2026-10", models: { unsupported: {} } }, { schema_version: "1.0", month: "2026-10", models: [] }]) { f.save(".harness/local/pricing.json", data); assert.throws(() => loadPricing(f.root), /pricing/); }
  pricing(f); const service = createProviderUsageService({ root: f.root, now });
  service.record("openai", "mock", { usage: { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 0 } });
  service.record("openai", "mock", { usage: { prompt_tokens: 1, completion_tokens: 0 } });
  assert.equal(service.status({ cost: true }).providers[0].estimated_cost.status, "unknown");
});

test("aggregate USD overflow never reports an infinite estimate", () => {
  const { estimateCost } = require("../../tools/harness-cli/observed-cost");
  const meter = { input_tokens: 1, output_tokens: 0, cached_tokens: 0, complete: true }, rate = { input_per_million: Number.MAX_VALUE, output_per_million: 0, cached_input_per_million: 0, as_of: "2026-10-03", source: "https://openai.com/pricing" };
  // Individual arithmetic can overflow before division; keep unrepresentable prices unknown.
  meter.input_tokens = 2;
  const result = estimateCost("openai", { models: { mock: 2 }, cost_meters: { mock: meter } }, { month: "2026-10", models: { openai: { mock: rate } } }, "2026-10", now());
  assert.equal(result.status, "unknown"); assert.equal(result.usd, null); assert.equal(Number.isFinite(result.known_subtotal_usd), true);
});

test("review ticket resumes through CLI without fabricating completion and cannot be duplicated", { skip: Boolean(process.env.NODE_V8_COVERAGE) }, t => {
  const f = fixture(t), { spawnSync } = require("node:child_process");
  fs.cpSync(path.resolve(__dirname, "../../tools/harness-cli"), path.join(f.root, "tools/harness-cli"), { recursive: true });
  const git = spawnSync("git", ["init", "-b", "codex/review-test"], { cwd: f.root, encoding: "utf8" }); assert.equal(git.status, 0, git.stderr);
  f.save(".harness/tasks/review/old.md", "# TICKET: old\n## Operational Review\n- [ ] user acceptance\n");
  const env = { ...process.env, HARNESS_OFFLINE: "true" }; delete env.NODE_V8_COVERAGE;
  const run = args => spawnSync(process.execPath, [path.join(f.root, "tools/harness-cli/index.js"), ...args], { cwd: f.root, encoding: "utf8", env });
  const duplicate = run(["create-ticket", "old", "feat", "--goal", "duplicate"]); assert.notEqual(duplicate.status, 0); assert.match(duplicate.stderr + duplicate.stdout, /Review ticket already exists/);
  const resumed = run(["start-ticket", "old", "--from-review"]); assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
  assert.equal(fs.existsSync(path.join(f.root, ".harness/tasks/review/old.md")), false);
  assert.match(fs.readFileSync(path.join(f.root, ".harness/tasks/active/old.md"), "utf8"), /user acceptance/);
  assert.equal(fs.existsSync(path.join(f.root, ".harness/tasks/archive/old.md")), false);
});

test("Korean local ticket names and plain sections work across CLI, audit, history, context and blocker", { skip: Boolean(process.env.NODE_V8_COVERAGE) }, t => {
  const f = fixture(t), { spawnSync } = require("node:child_process");
  const { appendHistory, collectHistory } = require("../../tools/harness-cli/work-history");
  const { buildAgentContext } = require("../../tools/harness-cli/agent-context");
  const { blockActiveTask } = require("../../tools/harness-cli/task-blocker");
  const { isValidLocalTaskName } = require("../../tools/harness-cli/task-format");
  assert.equal(isValidLocalTaskName("대시보드-업무표시-개선"), true);
  assert.equal(isValidLocalTaskName("PR머지-실행마감"), true);
  assert.equal(isValidLocalTaskName("../secret"), false);
  assert.equal(isValidLocalTaskName("티켓 이름"), false);
  assert.equal(isValidLocalTaskName("CON"), false);

  fs.cpSync(path.resolve(__dirname, "../../tools/harness-cli"), path.join(f.root, "tools/harness-cli"), { recursive: true });
  fs.mkdirSync(path.join(f.root, "docs/project"), { recursive: true });
  fs.mkdirSync(path.join(f.root, "docs/design-docs"), { recursive: true });
  fs.writeFileSync(path.join(f.root, "AGENTS.md"), "# Rules\n");
  fs.writeFileSync(path.join(f.root, "docs/project/PLANS.md"), "# Plans\n");
  fs.writeFileSync(path.join(f.root, "docs/design-docs/core-beliefs.md"), "# Beliefs\n");
  fs.writeFileSync(path.join(f.root, "docs/design-docs/safety-contract.md"), "# Safety\n");
  fs.writeFileSync(path.join(f.root, "docs/design-docs/tech-stack.md"), "# Stack\n");
  fs.mkdirSync(path.join(f.root, "skills/feature"), { recursive: true });
  fs.writeFileSync(path.join(f.root, "skills/feature/SKILL.md"), "# Feature\n");
  const git = spawnSync("git", ["init", "-b", "codex/korean-ticket"], { cwd: f.root, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  const env = { ...process.env, HARNESS_OFFLINE: "true" }; delete env.NODE_V8_COVERAGE;
  const run = args => spawnSync(process.execPath, [path.join(f.root, "tools/harness-cli/index.js"), ...args], { cwd: f.root, encoding: "utf8", env });

  const created = run(["create-ticket", "대시보드-업무표시", "feat", "--title", "대시보드에서 업무 내용 바로 보기", "--goal", "대시보드 요약 보강", "--why", "ID만 봐서는 무슨 일인지 모름", "--scope", "dashboard 출력 수정", "--acceptance", "대시보드에 제목이 보인다"]);
  assert.equal(created.status, 0, created.stderr + created.stdout);
  const started = run(["start-ticket", "대시보드-업무표시"]);
  assert.equal(started.status, 0, started.stderr + started.stdout);

  const activeContent = fs.readFileSync(path.join(f.root, ".harness/tasks/active/대시보드-업무표시.md"), "utf8");
  assert.match(activeContent, /# 티켓: 대시보드에서 업무 내용 바로 보기/);
  assert.match(activeContent, /## 원인 \/ 배경 \(왜 하는가\)/);
  assert.match(activeContent, /ID만 봐서는 무슨 일인지 모름/);

  const audited = auditTasks(f.root).tasks.find(item => item.ticket_id === "대시보드-업무표시");
  assert.equal(audited.title, "대시보드에서 업무 내용 바로 보기");
  assert.equal(audited.pending, 1);

  const hist = collectHistory(f.root, { includeSaved: false }).find(item => item.ticket_id === "대시보드-업무표시");
  assert.equal(hist.title, "대시보드에서 업무 내용 바로 보기");

  appendHistory(f.root, { project_id: "harness", ticket_id: "대시보드-업무표시", kind: "COMPLETION_EVIDENCE", status: "completed", timestamp: "2026-11-13T12:00:00Z" });
  const archived = collectHistory(f.root, { includeSaved: true }).filter(item => item.ticket_id === "대시보드-업무표시");
  assert.equal(archived.some(item => item.kind === "COMPLETION_EVIDENCE"), true);
  assert.throws(() => appendHistory(f.root, { project_id: "ad-server", ticket_id: "대시보드-업무표시", kind: "COMPLETION_EVIDENCE" }), /kebab-case/);

  const bundle = buildAgentContext(f.root, { taskName: "대시보드-업무표시" });
  assert.ok(bundle.files.includes("skills/feature/SKILL.md"));
  assert.ok(bundle.files.includes(".harness/tasks/active/대시보드-업무표시.md"));

  const blocked = blockActiveTask({ root: f.root, taskId: "대시보드-업무표시", failedStep: { command: "npm", stepArgs: ["test"], label: "test", stderr: "boom" }, reason: "failed" });
  assert.equal(blocked.moved, true);
  assert.equal(fs.existsSync(path.join(f.root, ".harness/tasks/blocked/대시보드-업무표시.md")), true);
});

test("dashboard displays local ticket titles, request goals/progress, and calm advice for COMPLETED executions", async t => {
  const f = fixture(t);
  f.save(".harness/tasks/active/한글-티켓.md", "# 티켓: 대시보드 읽기 쉽게 고치기\n\n## Acceptance Criteria\n- [ ] 테스트 통과\n");
  f.save(".harness/tasks/review/old-review.md", "# TICKET: old-review\n## Goal\n오래된 리뷰 티켓 확인\n");
  f.save(".harness/tasks/archive/done-task.md", "# 티켓: 이미 끝난 일\n");
  f.save(".harness/local/requests/plan-only.json", {
    request_id: "plan-only",
    status: "APPROVED",
    goal: "실시간 로그 조회 추가",
    tickets: [{ ticket_id: "t1", title: "로그 API 추가", goal: "로그 엔드포인트 구현" }]
  });
  f.save(".harness/local/requests/done-work.json", {
    request_id: "done-work",
    status: "APPROVED",
    goal: "이전 로드맵 기능 마감",
    tickets: [{ ticket_id: "t-done", title: "옵셔널 기능 연결", goal: "엔드포인트 연결" }]
  });
  f.save(".harness/local/executions/done-work.json", {
    request_id: "done-work",
    status: "COMPLETED",
    tickets: [{ ticket_id: "t-done", status: "COMPLETED" }]
  });
  f.save(".harness/local/executions/stuck-work.json", {
    request_id: "stuck-work",
    status: "BLOCKED",
    goal: "배포 가드 확인",
    tickets: [{ ticket_id: "t-block", status: "BLOCKED", error: "smoke failed" }]
  });

  const completedAdvice = executionAdvice({ request_id: "done-work", status: "COMPLETED", tickets: [{ ticket_id: "t-done", status: "COMPLETED" }] });
  assert.equal(completedAdvice.why, "All execution tickets are completed and recorded");
  assert.equal(completedAdvice.next_action, "node tools/harness-cli/index.js execution status done-work");

  let text = "";
  const commands = createControlPlaneCommands({
    root: f.root,
    parseArgs,
    reviewFingerprint: () => "x",
    runGit: () => ({ status: 0, stdout: "" }),
    log: s => { text = s; },
    notify: () => {},
    fetchImpl: () => { throw Error("no network"); },
    env: {}
  });
  await commands.dashboard([]);

  assert.match(text, /Local tickets: active=1 review=1 blocked=0 backlog=0/);
  assert.match(text, /\[active\] 한글-티켓 — 대시보드 읽기 쉽게 고치기/);
  assert.match(text, /\[review\] old-review/);
  assert.equal(text.includes("done-task"), false);
  assert.match(text, /plan-only: PLAN_APPROVED\nGoal: 실시간 로그 조회 추가\nTickets \(1\):\n  - t1 — 로그 API 추가/);
  assert.match(text, /done-work: COMPLETED\nGoal: 이전 로드맵 기능 마감\nProgress: 1\/1 completed\n  - \[COMPLETED\] t-done — 옵셔널 기능 연결\nWhy: All execution tickets are completed and recorded\nSafe Next Action: node tools\/harness-cli\/index\.js execution status done-work/);
  assert.ok(text.indexOf("stuck-work: BLOCKED") < text.indexOf("done-work: COMPLETED"));
});

test("dashboard ticket summary lines prefix project_id once when present", async t => {
  const f = fixture(t);
  f.save(".harness/local/requests/multi.json", {
    request_id: "multi",
    status: "APPROVED",
    goal: "멀티 프로젝트 알림",
    tickets: [
      { ticket_id: "ad-alert", project_id: "ad-server", title: "정산 지연 알림" },
      { ticket_id: "pay-retry", project_id: "payments-server", title: "[payments-server] 웹훅 재시도" }
    ]
  });
  let text = "";
  const commands = createControlPlaneCommands({
    root: f.root, parseArgs, reviewFingerprint: () => "x", runGit: () => ({ status: 0, stdout: "" }),
    log: s => { text = s; }, notify: () => {}, fetchImpl: () => { throw Error("no network"); }, env: {}
  });
  await commands.dashboard([]);
  assert.match(text, /  - ad-alert — \[ad-server\] 정산 지연 알림/);
  assert.match(text, /  - pay-retry — \[payments-server\] 웹훅 재시도/);
  assert.equal(text.includes("[payments-server] [payments-server]"), false);
});

test("dashboard shows pending Atlassian ticket target and summary without exposing payload bodies", async t => {
  const f = fixture(t);
  f.save(".harness/local/atlassian/outbox.json", {
    entries: [
      {
        id: "abc123pending",
        project_id: "ad-server",
        ticket_id: "ad-settlement-alert",
        service: "jira",
        operation: "create",
        status: "PENDING",
        payload: {
          fields: {
            project: { key: "ADS" },
            summary: "[ad-server] 정산 지연 슬랙 알림 추가",
            description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "secret-description-body" }] }] }
          }
        }
      },
      {
        id: "lost",
        status: "NEEDS_RECONCILIATION",
        payload: "private"
      }
    ]
  });
  let text = "";
  const commands = createControlPlaneCommands({
    root: f.root, parseArgs, reviewFingerprint: () => "x", runGit: () => ({ status: 0, stdout: "" }),
    log: s => { text = s; }, notify: () => {}, fetchImpl: () => { throw Error("no network"); }, env: {}
  });
  const report = await commands.dashboard([]);
  assert.match(text, /abc123pending: PENDING\nTarget: \[ad-server\] ad-settlement-alert \(jira create -> ADS\)\nSummary: \[ad-server\] 정산 지연 슬랙 알림 추가\nWhy:/);
  assert.equal(text.includes("secret-description-body"), false);
  assert.equal(text.includes("private"), false);
  assert.equal(JSON.stringify(report.recovery).includes("private"), false);
});

test("dashboard --project filters overview, requests, executions, releases and outbox entries", async t => {
  const f = fixture(t);
  f.save(".harness/local/projects.json", {
    schema_version: "1.0",
    projects: { alpha: { path: f.root }, beta: { path: f.root } }
  });
  f.save(".harness/local/bootstraps/b-alpha.json", { bootstrap_id: "b-alpha", project_id: "alpha", status: "PENDING", fingerprint: "fp-a" });
  f.save(".harness/local/bootstraps/b-beta.json", { bootstrap_id: "b-beta", project_id: "beta", status: "PENDING", fingerprint: "fp-b" });
  f.save(".harness/local/requests/req-alpha.json", { request_id: "req-alpha", status: "APPROVED", goal: "Alpha plan", tickets: [{ ticket_id: "t-a", project_id: "alpha", title: "알파 작업" }] });
  f.save(".harness/local/requests/req-beta.json", { request_id: "req-beta", status: "APPROVED", goal: "Beta plan", tickets: [{ ticket_id: "t-b", project_id: "beta", title: "베타 작업" }] });
  f.save(".harness/local/executions/exec-alpha.json", { request_id: "exec-alpha", status: "REVIEW_READY", goal: "Alpha exec", tickets: [{ ticket_id: "ea", project_id: "alpha", status: "REVIEW_READY", title: "알파 실행" }] });
  f.save(".harness/local/executions/exec-beta.json", { request_id: "exec-beta", status: "REVIEW_READY", goal: "Beta exec", tickets: [{ ticket_id: "eb", project_id: "beta", status: "REVIEW_READY", title: "베타 실행" }] });
  f.save(".harness/local/releases/rel-alpha.json", { approval_id: "rel-alpha", request_id: "exec-alpha", status: "PENDING", fingerprint: "ra", tickets: [{ ticket_id: "ea", project_id: "alpha" }] });
  f.save(".harness/local/releases/rel-beta.json", { approval_id: "rel-beta", request_id: "exec-beta", status: "PENDING", fingerprint: "rb", tickets: [{ ticket_id: "eb", project_id: "beta" }] });
  f.save(".harness/local/atlassian/outbox.json", {
    entries: [
      { id: "out-alpha", project_id: "alpha", ticket_id: "ea", service: "jira", operation: "create", status: "PENDING", payload: { fields: { project: { key: "ALP" }, summary: "[alpha] 알파" } } },
      { id: "out-beta", project_id: "beta", ticket_id: "eb", service: "jira", operation: "create", status: "PENDING", payload: { fields: { project: { key: "BET" }, summary: "[beta] 베타" } } }
    ]
  });
  const valueParseArgs = args => {
    const positional = [], options = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i].startsWith("--")) {
        const key = args[i].slice(2);
        options[key] = i + 1 < args.length && !args[i + 1].startsWith("--") ? args[++i] : true;
      } else positional.push(args[i]);
    }
    return { positional, options };
  };
  let text = "";
  const gitCalls = [];
  const commands = createControlPlaneCommands({
    root: f.root, parseArgs: valueParseArgs, reviewFingerprint: () => "x",
    runGit: (_args, cwd) => { gitCalls.push(cwd); return { status: 0, stdout: "" }; },
    log: s => { text = s; }, notify: () => {}, fetchImpl: () => { throw Error("no network"); }, env: {}
  });
  const filtered = await commands.dashboard(["--project", "alpha"]);
  assert.equal(filtered.project_filter, "alpha");
  assert.deepEqual(filtered.overview.projects.map(p => p.project_id), ["alpha"]);
  assert.equal(gitCalls.length, 1);
  assert.deepEqual(filtered.bootstraps.map(b => b.bootstrap_id), ["b-alpha"]);
  assert.deepEqual(filtered.requests.map(r => r.request_id), ["req-alpha"]);
  assert.deepEqual(filtered.executions.map(e => e.request_id), ["exec-alpha"]);
  assert.deepEqual(filtered.releases.map(r => r.approval_id), ["rel-alpha"]);
  assert.deepEqual(filtered.recovery.publications.map(p => p.id), ["out-alpha"]);
  assert.match(text, /Projects: alpha=clean/);
  assert.equal(text.includes("beta"), false);

  const unfiltered = await commands.dashboard([]);
  assert.equal("project_filter" in unfiltered, false);
  assert.deepEqual(unfiltered.overview.projects.map(p => p.project_id), ["alpha", "beta"]);
  await assert.rejects(commands.dashboard(["--project"]), /Usage: dashboard/);
  await assert.rejects(commands.dashboard(["--project", "../bad"]), /kebab-case/);
});

test("dashboard --project isolates tickets, recomputes execution status and scopes notifications in multi-project records", async t => {
  const f = fixture(t);
  f.save(".harness/local/projects.json", {
    schema_version: "1.0",
    projects: { "ad-server": { path: f.root }, "payments-server": { path: f.root } }
  });
  f.save(".harness/local/requests/req-multi.json", {
    request_id: "req-multi",
    status: "APPROVED",
    goal: "Multi project plan",
    tickets: [
      { ticket_id: "ad-serving-opt", project_id: "ad-server", title: "광고 서빙 개선" },
      { ticket_id: "pay-ledger-fix", project_id: "payments-server", title: "결제 원장 점검" }
    ]
  });
  f.save(".harness/local/executions/exec-multi.json", {
    request_id: "exec-multi",
    status: "BLOCKED",
    goal: "Multi project exec",
    updated_at: "2026-12-19T00:00:00.000Z",
    tickets: [
      { ticket_id: "ad-serving-opt", project_id: "ad-server", status: "REVIEW_READY", title: "광고 서빙 개선" },
      { ticket_id: "pay-ledger-fix", project_id: "payments-server", status: "BLOCKED", error: "pg timeout", title: "결제 원장 점검" }
    ]
  });
  f.save(".harness/local/executions/exec-pending.json", {
    request_id: "exec-pending",
    status: "BLOCKED",
    goal: "Pending edge case",
    updated_at: "2026-12-19T00:00:00.000Z",
    tickets: [
      { ticket_id: "ad-pending", project_id: "ad-server", status: "PENDING", title: "광고 대기 작업" },
      { ticket_id: "pay-blocked", project_id: "payments-server", status: "BLOCKED", error: "pg timeout", title: "결제 차단 작업" }
    ]
  });
  f.save(".harness/local/releases/rel-multi.json", {
    approval_id: "rel-multi",
    request_id: "exec-multi",
    status: "PENDING",
    fingerprint: "rm",
    tickets: [
      { ticket_id: "ad-serving-opt", project_id: "ad-server" },
      { ticket_id: "pay-ledger-fix", project_id: "payments-server" }
    ]
  });
  const valueParseArgs = args => {
    const positional = [], options = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i].startsWith("--")) {
        const key = args[i].slice(2);
        options[key] = i + 1 < args.length && !args[i + 1].startsWith("--") ? args[++i] : true;
      } else positional.push(args[i]);
    }
    return { positional, options };
  };
  let text = "";
  const notifications = [];
  const commands = createControlPlaneCommands({
    root: f.root, parseArgs: valueParseArgs, reviewFingerprint: () => "x",
    runGit: () => ({ status: 0, stdout: "" }),
    log: s => { text = s; },
    notify: async (level, summary, event, projectIds) => {
      notifications.push({ level, summary, event, projectIds });
      return { sent: 1 };
    },
    fetchImpl: () => { throw Error("no network"); }, env: {}
  });

  const ad = await commands.dashboard(["--project", "ad-server", "--notify"]);
  assert.deepEqual(ad.requests[0].tickets.map(ticket => ticket.ticket_id), ["ad-serving-opt"]);
  assert.deepEqual(ad.executions.find(exec => exec.request_id === "exec-multi").tickets.map(ticket => ticket.ticket_id), ["ad-serving-opt"]);
  assert.equal(ad.executions.find(exec => exec.request_id === "exec-multi").status, "REVIEW_READY");
  assert.equal(ad.executions.find(exec => exec.request_id === "exec-pending").status, "PENDING");
  assert.deepEqual(ad.releases[0].tickets.map(ticket => ticket.ticket_id), ["ad-serving-opt"]);
  assert.equal(/blocked/i.test(ad.recovery.executions.find(exec => exec.request_id === "exec-multi").why), false);
  assert.equal(text.includes("ad-serving-opt"), true);
  assert.equal(text.includes("payments-server"), false);
  assert.equal(text.includes("pay-ledger-fix"), false);
  assert.equal(text.includes("BLOCKED"), false);
  assert.equal(text.includes("pg timeout"), false);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "success");
  assert.deepEqual(notifications[0].projectIds, ["ad-server"]);

  const pay = await commands.dashboard(["--project", "payments-server", "--notify"]);
  assert.deepEqual(pay.requests[0].tickets.map(ticket => ticket.ticket_id), ["pay-ledger-fix"]);
  assert.deepEqual(pay.executions.find(exec => exec.request_id === "exec-multi").tickets.map(ticket => ticket.ticket_id), ["pay-ledger-fix"]);
  assert.equal(pay.executions.find(exec => exec.request_id === "exec-multi").status, "BLOCKED");
  assert.deepEqual(pay.releases[0].tickets.map(ticket => ticket.ticket_id), ["pay-ledger-fix"]);
  assert.equal(text.includes("pg timeout"), true);
  assert.equal(text.includes("ad-server"), false);
  assert.equal(text.includes("ad-serving-opt"), false);
  assert.equal(notifications.length, 2);
  assert.equal(notifications[1].level, "fail");
  assert.deepEqual(notifications[1].projectIds, ["payments-server"]);

  const unfiltered = await commands.dashboard([]);
  const multiExec = unfiltered.executions.find(exec => exec.request_id === "exec-multi");
  assert.equal(multiExec.status, "BLOCKED");
  assert.deepEqual(multiExec.tickets.map(ticket => ticket.ticket_id), ["ad-serving-opt", "pay-ledger-fix"]);
});

test("dashboard --notify retries only failed channels after partial delivery", async t => {
  const { sendNotification } = require("../../tools/harness-cli/notification-utils");
  const f = fixture(t);
  f.save(".harness/local/projects.json", {
    schema_version: "1.0",
    projects: { alpha: { path: f.root } }
  });
  const calls = [];
  let failSlack = true;
  const env = { TELEGRAM_BOT_TOKEN: "tg-token", TELEGRAM_CHAT_ID: "12345", SLACK_WEBHOOK_URL: "https://hooks.slack.test/services/a/b/c" };
  const commands = createControlPlaneCommands({
    root: f.root,
    parseArgs: args => ({ positional: [], options: Object.fromEntries(args.filter(a => a.startsWith("--")).map(a => [a.slice(2), true])) }),
    reviewFingerprint: () => "x",
    runGit: () => ({ status: 0, stdout: "" }),
    log: () => {},
    env,
    fetchImpl: () => { throw Error("no network"); },
    notify: (status, message, taskId, projectIds, deliveryState) => sendNotification({
      status, message, taskId, projectIds, deliveryState, env,
      fetchImpl: async (url) => {
        const channel = url.includes("telegram") ? "Telegram" : "Slack";
        calls.push(channel);
        if (channel === "Slack" && failSlack) return { ok: false, status: 500 };
        return { ok: true, status: 200 };
      }
    })
  });

  const first = await commands.dashboard(["--notify"]);
  assert.equal(first.duplicate, false);
  assert.deepEqual(calls, ["Telegram", "Slack"]);
  const storedAfterFirst = JSON.parse(fs.readFileSync(path.join(f.root, ".harness/local/notifications/sent.json"), "utf8"));
  assert.equal(storedAfterFirst[0].status, "PENDING");
  assert.deepEqual(storedAfterFirst[0].delivery.channels, { Telegram: "SENT", Slack: "PENDING" });

  calls.length = 0;
  failSlack = false;
  const second = await commands.dashboard(["--notify"]);
  assert.equal(second.duplicate, false);
  assert.deepEqual(calls, ["Slack"]);
  const storedAfterSecond = JSON.parse(fs.readFileSync(path.join(f.root, ".harness/local/notifications/sent.json"), "utf8"));
  assert.equal(storedAfterSecond[0].status, "SENT");
  assert.deepEqual(storedAfterSecond[0].delivery.channels, { Telegram: "SENT", Slack: "SENT" });

  calls.length = 0;
  const third = await commands.dashboard(["--notify"]);
  assert.equal(third.duplicate, true);
  assert.deepEqual(calls, []);
});
