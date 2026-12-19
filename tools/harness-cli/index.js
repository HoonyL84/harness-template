#!/usr/bin/env node

const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const os = require("os");
const { spawn, spawnSync } = require("child_process");
const {
  dispatchCommand,
  getCommandMetadata,
  isRuntimeManagedEnv,
  shouldBypassConfig
} = require("./cli-entrypoint");

const ROOT = path.resolve(__dirname, "..", "..");
process.chdir(ROOT);

const VALID_TYPES = new Set(["feat", "fix", "refactor", "docs", "chore", "test", "experiment"]);
const VALID_ROLES = new Set([
  "orchestrator", "planner", "architect", "implementer", "reviewer",
  "verifier", "recorder", "memory", "release"
]);
const AUTO_FIX_ALLOWED_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".cs", ".css", ".go", ".h", ".hpp", ".html",
  ".java", ".js", ".jsx", ".kt", ".php", ".py", ".rb", ".rs", ".scss",
  ".svelte", ".ts", ".tsx", ".vue",
]);
const AUTONOMY_STATE_REL = "observability/autonomy/state.json";
let providerRequestCount = 0;

function log(message = "") {
  process.stdout.write(`${message}\n`);
}

function fail(message, code = 1) {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function ensureDir(dir) {
  fs.mkdirSync(path.join(ROOT, dir), { recursive: true });
}

function exists(relPath) {
  return fs.existsSync(path.join(ROOT, relPath));
}

function readText(relPath, fallback = "") {
  const file = path.join(ROOT, relPath);
  if (!fs.existsSync(file)) return fallback;
  return fs.readFileSync(file, "utf8");
}

function renderPrompt(relPath, variables = {}) {
  const template = readText(relPath);
  if (!template) fail(`Prompt template is missing or empty: ${relPath}`);
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) => {
    if (!(key in variables)) fail(`Prompt template variable is missing: ${key} in ${relPath}`);
    return String(variables[key]);
  });
}

function writeText(relPath, content) {
  const file = path.join(ROOT, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content.endsWith("\n") ? content : `${content}\n`, "utf8");
}

function removeIfExists(relPath) {
  const target = path.join(ROOT, relPath);
  if (fs.existsSync(target)) fs.rmSync(target, { force: true });
}

function moveFile(fromRel, toRel) {
  const from = path.join(ROOT, fromRel);
  const to = path.join(ROOT, toRel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
}

function normalizeRepoPath(filePath) {
  return filePath.replace(/\\/g, "/").replace(/^[ab]\//, "");
}

function extractUnifiedDiff(text) {
  const fenced = text.match(/```(?:diff|patch)[ \t]*\r?\n([\s\S]*?)```/i)
    || text.match(/```[ \t]*\r?\n([\s\S]*?)```/);
  const candidate = (fenced ? fenced[1] : text).trim();
  const diffIndex = candidate.indexOf("diff --git ");
  if (diffIndex === -1) {
    fail("Auto-fix response did not contain a unified diff.");
  }
  return `${candidate.slice(diffIndex).trim()}\n`;
}

function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*\n([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) fail("Agent response did not contain a JSON object.");
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch (err) {
    fail(`Agent JSON response could not be parsed: ${err.message}`);
  }
}

function listTaskNames(folder) {
  const dir = path.join(ROOT, ".harness", "tasks", folder);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith(".md") && name !== ".gitkeep")
    .sort()
    .map((name) => name.replace(/\.md$/, "").normalize("NFC"));
}

function resolveTaskId({ strict = false } = {}) {
  const configured = String(process.env.TASK_ID || "").trim();
  if (configured && configured !== "local") return configured;
  const active = listTaskNames("active");
  if (active.length === 1) return active[0];
  if (strict && active.length > 1) {
    fail(`Multiple active tickets require an explicit task. Use --task <ticket> or set TASK_ID. Active: ${active.join(", ")}`);
  }
  const branchTask = getGitBranch().split("/").pop();
  if (branchTask && !["main", "master", "unknown", "HEAD"].includes(branchTask)) return branchTask;
  return configured || "local";
}

function applyExplicitTaskOption(options) {
  if (!options.task) return;
  const { isValidLocalTaskName, normalizeTaskName } = require("./task-format");
  const task = normalizeTaskName(options.task);
  if (!isValidLocalTaskName(task)) fail("--task must use safe ticket name characters (Korean/letters/numbers with hyphens)");
  const active = listTaskNames("active");
  if (active.length > 0 && !active.includes(task)) {
    fail(`Explicit task is not active: ${task}`);
  }
  process.env.TASK_ID = task;
}

function applyGitPatch(patchRel, reverse = false) {
  const checkArgs = ["apply", "--check"];
  if (reverse) checkArgs.push("-R");
  checkArgs.push(patchRel);
  const checked = run("git", checkArgs, { capture: true });
  if (checked.status !== 0) {
    fail(`Auto-fix patch ${reverse ? "rollback" : "validation"} failed: ${checked.stderr || checked.stdout}`);
  }

  const applyArgs = ["apply"];
  if (reverse) applyArgs.push("-R");
  applyArgs.push(patchRel);
  const applied = run("git", applyArgs, { capture: true });
  if (applied.status !== 0) {
    fail(`Auto-fix patch ${reverse ? "rollback" : "application"} failed: ${applied.stderr || applied.stdout}`);
  }
}

function run(command, args, options = {}) {
  const needsWindowsCommandShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
  const result = spawnSync(command, args, {
    cwd: options.cwd || ROOT,
    stdio: options.capture ? "pipe" : "inherit",
    encoding: "utf8",
    shell: needsWindowsCommandShell,
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });

  if (options.capture) {
    return {
      status: result.status ?? 1,
      stdout: result.stdout || "",
      stderr: result.stderr || "",
      error: result.error,
    };
  }

  return { status: result.status ?? 1, error: result.error };
}

function runAsync(command, args, options = {}) {
  return new Promise((resolve) => {
    const needsWindowsCommandShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio: options.capture ? "pipe" : "inherit",
      shell: needsWindowsCommandShell,
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    let stdout = "";
    let stderr = "";
    if (options.capture) {
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
    }
    child.on("error", (error) => resolve({ status: 1, stdout, stderr, error }));
    child.on("close", (status) => resolve({ status: status ?? 1, stdout, stderr }));
  });
}

function commandExists(command) {
  const pathExt = process.platform === "win32"
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  const paths = (process.env.PATH || "").split(path.delimiter);
  const names = path.extname(command) ? [command] : pathExt.map((ext) => `${command}${ext.toLowerCase()}`).concat(pathExt.map((ext) => `${command}${ext}`));

  return paths.some((dir) => names.some((name) => fs.existsSync(path.join(dir, name))));
}

function parseEnvFile(relPath = ".env.local") {
  const envPath = path.join(ROOT, relPath);
  if (!fs.existsSync(envPath)) return {};

  const parsed = {};
  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index === -1) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    value = value.replace(/^["']|["']$/g, "");
    parsed[key] = value;
    if (!process.env[key]) process.env[key] = value;
  }
  return parsed;
}

const cache = {};
const lazy = (key, factory) => () => (cache[key] ||= factory());

const getConfigModule = lazy("configMod", () => require("./config"));
const getConfigLoader = lazy("loadConfig", () => getConfigModule().createConfigLoader({ root: ROOT, fail }));
const loadConfig = () => getConfigLoader()();

const sendNotification = async (status, message) => require("./notification-utils").sendNotification({
  status,
  message,
  taskId: resolveTaskId(),
  env: process.env,
  fetchImpl: globalThis.fetch,
  log
});

function runExternalGit(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
  return {
    status: result.status ?? 1,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    error: result.error
  };
}

const reviewFingerprint = (worktree) => require("./content-fingerprint").repositoryContentFingerprint(worktree, runExternalGit);
const repositoryContentFingerprint = () => reviewFingerprint(ROOT);

function ensureEnvLocal() {
  const localPath = path.join(ROOT, ".env.local");
  const templatePath = path.join(ROOT, ".env.template");

  if (fs.existsSync(localPath)) {
    return { created: false, exists: true };
  }

  if (!fs.existsSync(templatePath)) {
    return { created: false, exists: false };
  }

  fs.copyFileSync(templatePath, localPath);
  return { created: true, exists: true };
}

function isPlaceholder(value) {
  return !value || value.startsWith("your_") || value === "sk-..." || value === "sk-ant-..." || value === "AIza...";
}

const getProviderUsage = lazy("providerUsage", () => require("./provider-usage").createProviderUsageService({ root: ROOT, env: process.env, isPlaceholder }));

function parseArgs(argv) {
  const positional = [];
  const options = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }

    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      options[key] = true;
    } else {
      options[key] = next;
      i += 1;
    }
  }

  return { positional, options };
}

function currentTimestamp() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function fileTimestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

function getGitBranch() {
  const headPath = path.join(ROOT, ".git", "HEAD");
  if (fs.existsSync(headPath)) {
    const head = fs.readFileSync(headPath, "utf8").trim();
    const match = head.match(/^ref: refs\/heads\/(.+)$/);
    if (match) return match[1];
  }

  const result = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { capture: true });
  return result.status === 0 ? result.stdout.trim() : "unknown";
}

function hasGitRemoteOrigin() {
  const configPath = path.join(ROOT, ".git", "config");
  if (fs.existsSync(configPath)) {
    return fs.readFileSync(configPath, "utf8").includes('[remote "origin"]');
  }

  return run("git", ["remote", "get-url", "origin"], { capture: true }).status === 0;
}

function gitPublishAction() {
  return hasGitRemoteOrigin() ? "commit and push" : "commit";
}

function reportMemoryFormat(output = log) {
  const { validateMemoryDirectory } = require("./memory-governance");
  output("[Memory] Format/path lint only; factual accuracy and freshness are not verified.");
  try {
    const result = validateMemoryDirectory(ROOT);
    for (const item of result.files.filter(item => !item.ok)) output(`[Memory] ${item.file}: ${item.errors.join("; ")}`);
    output(`[Memory] ${result.ok ? "PASS" : "FAIL"}: ${result.checked} checked. Guide: docs/design-docs/memory-governance.md`);
    return result.ok;
  } catch (error) {
    output(`[Memory] FAIL: ${error.message}. Guide: docs/design-docs/memory-governance.md`);
    return false;
  }
}

const getAgentApi = lazy("agentApi", () => {
  const { buildAgentContext, resolveAgentTaskScope } = require("./agent-context");
  const { selectModelRoute } = require("./model-router");
  const { requestAgent } = require("./provider-request");
  const { observedUsage } = require("./model-eval-oracle");
  const { checkProviders } = require("./provider-connection");
  const { createAccountUsage } = require("./provider-account-usage");
  return require("./agent-api-command").createAgentApiCommands({
    ROOT, VALID_ROLES, parseEnvFile, parseArgs, applyExplicitTaskOption, resolveTaskId, fail, log, exists, readText, writeText, ensureDir,
    fileTimestamp, currentTimestamp, loadConfig, buildAgentContext, resolveAgentTaskScope, selectModelRoute, renderPrompt, requestAgent,
    observedUsage, providerUsage: getProviderUsage(), checkProviders, createAccountUsage, isPlaceholder,
    getProviderRequestCount: () => providerRequestCount,
    setProviderRequestCount: value => { providerRequestCount = value; }
  });
});

const getEnvCheckCleanup = lazy("envCheckCleanup", () => {
  const { createCleanupManifest, findGeneratedPaths, isCleanupManifestValid } = require("./cleanup-utils");
  return require("./env-check-cleanup-command").createEnvCheckCleanupCommands({
    ROOT, fs, path, crypto, log, fail, exists, readText, writeText, removeIfExists, ensureDir, run, commandExists, parseEnvFile, parseArgs,
    currentTimestamp, getGitBranch, hasGitRemoteOrigin, ensureEnvLocal, isPlaceholder, providerUsage: getProviderUsage(), loadConfig,
    reportMemoryFormat, resolveTaskId, normalizeRepoPath, findGeneratedPaths, createCleanupManifest, isCleanupManifestValid,
    isPlainObject: getConfigModule().isPlainObject,
    isRuntimeManagedEnv
  });
});

const getVerify = lazy("verify", () => {
  const verifyUtils = require("./verify-utils");
  const { REPAIR_CONTRACT, validateRepairResponse } = require("./repair-evidence");
  const { blockActiveTask } = require("./task-blocker");
  return require("./verify-command").createVerifyCommands({
    ROOT, fs, os, crypto, path, parseEnvFile, parseArgs, applyExplicitTaskOption, resolveTaskId, fail, log, loadConfig, ensureDir,
    fileTimestamp, currentTimestamp, exists, readText, writeText, run, runAsync, reportMemoryFormat, repositoryContentFingerprint,
    sendNotification, extractUnifiedDiff, validateRepairResponse, REPAIR_CONTRACT,
    validateAutoFixPatch: patch => getAutonomyRecover().validateAutoFixPatch(patch),
    applyGitPatch,
    commandRunAgent: (...args) => getAgentApi().commandRunAgent(...args),
    recordCleanupCandidates: (...args) => getEnvCheckCleanup().recordCleanupCandidates(...args),
    tokenizeCommand: verifyUtils.tokenizeCommand,
    detectVerificationProfiles: verifyUtils.detectVerificationProfiles,
    inferQuickMappings: verifyUtils.inferQuickMappings,
    selectQuickCommands: verifyUtils.selectQuickCommands,
    createQuickCacheKey: verifyUtils.createQuickCacheKey,
    createQuickProfileStep: verifyUtils.createQuickProfileStep,
    createProfileVerificationSteps: verifyUtils.createProfileVerificationSteps,
    shouldBlockVerificationFailure: verifyUtils.shouldBlockVerificationFailure,
    blockActiveTask,
    isPlainObject: getConfigModule().isPlainObject
  });
});

const getSingleRepoTask = lazy("singleRepoTask", () => require("./single-repo-task-command").createSingleRepoTaskCommands({
  ROOT, VALID_TYPES, parseArgs, fail, log, exists, readText, writeText, moveFile, removeIfExists, listTaskNames, gitPublishAction,
  hasGitRemoteOrigin, run, currentTimestamp,
  requireTaskOrchestrationReady: (...args) => require("./orchestration-command").requireTaskOrchestrationReady(...args),
  getFullVerifyRecord: (...args) => getVerify().getFullVerifyRecord(...args),
  requireCurrentVerifiedContent: (...args) => getVerify().requireCurrentVerifiedContent(...args),
  appendHistory: (...args) => require("./work-history").appendHistory(...args)
}));

const getAutonomyRecover = lazy("autonomyRecover", () => require("./autonomy-recover-command").createAutonomyRecoverCommands({
  ROOT, path, AUTONOMY_STATE_REL, AUTO_FIX_ALLOWED_EXTENSIONS, parseEnvFile, parseArgs, fail, log, exists, readText, writeText,
  listTaskNames, loadConfig, normalizeRepoPath, extractUnifiedDiff, extractJson, applyGitPatch, run, currentTimestamp, fileTimestamp,
  gitPublishAction,
  ensureCurrentTicket: (...args) => getSingleRepoTask().ensureCurrentTicket(...args),
  createPlannedTickets: (...args) => getSingleRepoTask().createPlannedTickets(...args),
  verifyCurrentTicket: (...args) => getVerify().verifyCurrentTicket(...args),
  verifyCurrentTicketInProcess: (...args) => getVerify().verifyCurrentTicketInProcess(...args),
  dirtyPaths: (...args) => getVerify().dirtyPaths(...args),
  getFullVerifyRecord: (...args) => getVerify().getFullVerifyRecord(...args),
  repositoryContentFingerprint,
  commandRunAgent: (...args) => getAgentApi().commandRunAgent(...args),
  renderPrompt
}));

const getProject = lazy("project", () => require("./project-command").createProjectCommand({ root: ROOT, parseArgs, runGit: runExternalGit, log }));
const getBootstrap = lazy("bootstrap", () => require("./project-bootstrap").createProjectBootstrapCommand({ root: ROOT, parseArgs, runGit: runExternalGit, log }));
const getExecution = lazy("execution", () => require("./execution-command").createExecutionCommand({
  root: ROOT, parseArgs, reviewFingerprint, runCommand: run, runGit: runExternalGit,
  tokenizeCommand: require("./verify-utils").tokenizeCommand, log
}));
const getRequest = lazy("request", () => require("./request-command").createRequestCommand({
  root: ROOT, parseArgs, log,
  invokeAgent: (...args) => getAgentApi().invokeBoundedAgent(...args),
  prepareExecution: (...args) => getExecution()(...args)
}));
const getAtlassian = lazy("atlassian", () => require("./atlassian-command").createAtlassianCommand({ root: ROOT, parseArgs, log, reviewFingerprint }));
const getQuietAtlassian = lazy("quietAtlassian", () => require("./atlassian-command").createAtlassianCommand({ root: ROOT, parseArgs, log: () => {}, reviewFingerprint }));
const getOperations = lazy("operations", () => require("./operations-followup").createFollowupCommand({ root: ROOT, parseArgs, log, atlassian: getAtlassian(), reviewFingerprint }));
const getPublicationHook = lazy("publicationHook", () => require("./operations-publish").createPublicationHook({
  parseArgs, log,
  flush: require("./operations-followup").createFollowupCommand({ root: ROOT, parseArgs, log: () => {}, atlassian: getQuietAtlassian(), reviewFingerprint })
}));
const getControlPlane = lazy("controlPlane", () => require("./control-plane-command").createControlPlaneCommands({
  root: ROOT, parseArgs,
  notify: (status, message, taskId, projectIds, deliveryState) => require("./notification-utils").sendNotification({ status, message, taskId, projectIds, deliveryState, env: process.env, fetchImpl: globalThis.fetch, log }),
  reviewFingerprint, runGit: runExternalGit,
  checkAtlassian: () => getAtlassian()(["check"]),
  log
}));
const getRunner = lazy("runner", () => require("./agent-runner").createAgentRunnerCommand({
  onProgress: id => getPublicationHook()("runner", ["run", id]),
  root: ROOT, parseArgs,
  invokeAgent: (prompt, ticket) => getAgentApi().commandRunAgent(
    [...require("./model-router").taskAgentOptions(ticket), prompt],
    {
      title: ticket.title, goal: ticket.goal, project_id: ticket.project_id, request_id: ticket.request_id, ticket_id: ticket.ticket_id,
      priority: ticket.priority, risk: ticket.risk, risk_source: ticket.risk_source, ticket_kind: ticket.ticket_kind,
      scope: ticket.scope, attempt: ticket.attempt, full_context: ticket.full_context, repair_required: ticket.repair_required
    }
  ),
  notify: (status, message, taskId, projectIds, deliveryState) => require("./notification-utils").sendNotification({ status, message, taskId, projectIds, deliveryState, env: process.env, fetchImpl: globalThis.fetch, log }),
  reviewFingerprint, runCommand: run, runGit: runExternalGit,
  tokenizeCommand: require("./verify-utils").tokenizeCommand, log
}));
const getDeployment = lazy("deployment", () => require("./deployment-ledger").createDeploymentCommand({ root: ROOT, parseArgs, runGit: runExternalGit, log }));
const getBackup = lazy("backup", () => require("./backup-command").createBackupCommand({ root: ROOT, parseArgs, log }));
const getModelEval = lazy("modelEval", () => require("./model-eval-command").createModelEvalCommand({ root: ROOT, parseArgs, log, invokeAgent: (...args) => getAgentApi().invokeBoundedAgent(...args) }));
const getHistory = lazy("history", () => require("./work-history").createHistoryCommand({ root: ROOT, parseArgs, log, reviewFingerprint }));
const getTransitionNotifier = lazy("transitionNotifier", () => require("./transition-notifier").createStateTransitionNotifier({
  root: ROOT, parseArgs,
  notify: (status, message, taskId, projectIds, deliveryState) => require("./notification-utils").sendNotification({ status, message, taskId, projectIds, deliveryState, env: process.env, fetchImpl: globalThis.fetch, log: message => process.stderr.write(`${message}\n`) }),
  log: message => process.stderr.write(`${message}\n`)
}));
const getDiagnostics = lazy("diagnostics", () => require("./diagnostic-commands").createDiagnosticCommands({
  ROOT, parseArgs, fail, log,
  validateAutoFixPatch: (...args) => getAutonomyRecover().validateAutoFixPatch(...args),
  validateL5Patch: (...args) => getAutonomyRecover().validateL5Patch(...args),
  renderPrompt, readText, VALID_ROLES,
  postJson: (...args) => getAgentApi().postJson(...args),
  assessRecovery: (...args) => getAutonomyRecover().assessRecovery(...args),
  getProviderRequestCount: () => providerRequestCount,
  setProviderRequestCount: value => { providerRequestCount = value; }
}));

function usage(args) { return require("./cli-help").printHelp(log, args); }

function checkGitPreflight() {
  if (!commandExists("git")) {
    fail("Git CLI is not installed or not available in the system PATH.");
  }
  const version = run("git", ["--version"], { capture: true });
  if (version.status !== 0 || version.error) {
    fail(`Git CLI could not be executed: ${version.error?.message || version.stderr || "unknown error"}`);
  }
  const isRepo = run("git", ["rev-parse", "--is-inside-work-tree"], { capture: true });
  if (isRepo.status !== 0 || isRepo.error) {
    fail("The current directory is not a Git repository. Please initialize git first.");
  }
}

async function commandOrchestrateFromCli(args) {
  const orchestrationArgs = parseArgs(args);
  if (!orchestrationArgs.options.capabilities) checkGitPreflight();
  const config = loadConfig();
  await require("./orchestration-command").commandOrchestrate({
    root: ROOT,
    args,
    config: {
      ...config.multiAgent,
      maxApiCalls: config.limits.maxApiCalls,
      maxRuntimeMinutes: config.limits.maxRuntimeMinutes,
      maxProviderRequests: config.api.maxProviderRequests,
      isFullVerifyCurrent: (task) => {
        const verifyRel = `observability/metrics/${task}.verify.json`;
        if (!exists(verifyRel)) return false;
        const verify = JSON.parse(readText(verifyRel));
        const full = getVerify().getFullVerifyRecord(verify);
        if (full.result !== "pass") return false;
        try {
          getVerify().requireCurrentVerifiedContent(task, full);
          return true;
        } catch {
          return false;
        }
      }
    },
    env: process.env,
    log,
    invokeAgent: async (role, prompt) => {
      const response = await getAgentApi().commandRunAgent([
        "--execution-mode", "orchestrate",
        "--type", role === "architect" ? "architect" : "default",
        "--role", role,
        "--task", resolveTaskId({ strict: true }),
        prompt
      ]);
      return extractJson(response);
    }
  });
}

async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    usage(args);
    return;
  }
  if (command === "version" || command === "--version" || command === "-v") {
    const pkg = JSON.parse(readText("package.json"));
    log(pkg.version || "unknown");
    return;
  }
  const meta = getCommandMetadata(command);
  if (!shouldBypassConfig(command)) {
    parseEnvFile();
    loadConfig();
  }
  if (meta.requiresGit) {
    checkGitPreflight();
  }
  const handlers = {
    memory: args => {
      if (args.length !== 1 || args[0] !== "check") fail("Usage: memory check");
      if (!reportMemoryFormat()) fail("Memory format validation failed");
    },
    notifications: async args => {
      const { positional, options } = parseArgs(args);
      const [action, id] = positional;
      if (Object.keys(options).length || (action === "list" ? positional.length !== 1 : action !== "retry" || positional.length !== 2)) {
        throw new Error("Usage: notifications list | notifications retry <event-id>");
      }
      const result = action === "list" ? getTransitionNotifier().list() : await getTransitionNotifier().retry(id);
      log(JSON.stringify(result, null, 2));
      return result;
    },
    cleanup: (...a) => getEnvCheckCleanup().commandCleanup(...a),
    check: (...a) => getEnvCheckCleanup().commandCheck(...a),
    "check-environment": (...a) => getEnvCheckCleanup().commandCheck(...a),
    "create-ticket": (...a) => getSingleRepoTask().commandCreateTicket(...a),
    bootstrap: (...a) => getBootstrap()(...a),
    project: (...a) => getProject()(...a),
    request: (...a) => getRequest()(...a),
    execution: (...a) => getExecution()(...a),
    runner: (...a) => getRunner()(...a),
    release: (...a) => getControlPlane().release(...a),
    evidence: (...a) => getControlPlane().evidence(...a),
    deployment: (...a) => getDeployment()(...a),
    dashboard: (...a) => getControlPlane().dashboard(...a),
    history: (...a) => getHistory()(...a),
    atlassian: (...a) => getAtlassian()(...a),
    operations: (...a) => getOperations()(...a),
    backup: (...a) => getBackup()(...a),
    eval: args => args[0] === "planning"
      ? require("./planning-eval").createPlanningEvalCommand({ root: ROOT, parseArgs, log, invokeAgent: (...a) => getAgentApi().invokeBoundedAgent(...a) })(args.slice(1))
      : getModelEval()(args),
    "start-ticket": (...a) => getSingleRepoTask().commandStartTicket(...a),
    "complete-task": (...a) => getSingleRepoTask().commandCompleteTask(...a),
    verify: (...a) => getVerify().commandVerify(...a),
    "run-agent": (...a) => getAgentApi().commandRunAgent(...a),
    context: (...a) => getAgentApi().commandContext(...a),
    provider: (...a) => getAgentApi().commandProvider(...a),
    "scan-drift": (...a) => getEnvCheckCleanup().commandScanDrift(...a),
    recover: (...a) => getAutonomyRecover().commandRecover(...a),
    autonomy: (...a) => getAutonomyRecover().commandAutonomy(...a),
    orchestrate: commandOrchestrateFromCli,
    "validate-auto-fix": (...a) => getDiagnostics().commandValidateAutoFix(...a),
    "validate-l5-patch": (...a) => getDiagnostics().commandValidateL5Patch(...a),
    "validate-prompts": (...a) => getDiagnostics().commandValidatePrompts(...a),
    "validate-api-retry": (...a) => getDiagnostics().commandValidateApiRetry(...a),
    "validate-recovery": (...a) => getDiagnostics().commandValidateRecovery(...a),
    "validate-l5-soak": (...a) => getDiagnostics().commandValidateL5Soak(...a),
    help: usage,
    version: () => {
      const pkg = JSON.parse(readText("package.json"));
      log(pkg.version || "unknown");
    }
  };
  const historyWrapped = new Set(["request", "execution", "runner", "release", "deployment", "start-ticket", "complete-task", "verify"]);
  if (historyWrapped.has(command)) {
    handlers[command] = require("./work-history").withHistory(ROOT, command, handlers[command]);
  }
  const shouldNotify = new Set(["request", "execution", "runner", "release", "deployment"]).has(command);
  const notifier = shouldNotify ? getTransitionNotifier() : null;
  let handled;
  try { handled = await dispatchCommand(command, args, handlers, notifier); }
  finally {
    if (["request", "execution", "runner", "history"].includes(command) && (handled || ["runner", "execution"].includes(command))) {
      await getPublicationHook()(command, args);
    }
  }
  if (!handled) {
    usage();
    fail(`Unknown command: ${command}`);
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[FAIL] ${error.message}\n`);
    const { inspectionAdvice, adviceText } = require("./safe-next-action");
    const advice = inspectionAdvice(process.argv[2] === "release" && process.argv[3] === "request" ? "request" : process.argv[2], process.argv[4]);
    if (advice) process.stderr.write(`${adviceText(advice)}\n`);
    process.exit(Number.isInteger(error.code) ? error.code : 1);
  });
}

module.exports = { main };
