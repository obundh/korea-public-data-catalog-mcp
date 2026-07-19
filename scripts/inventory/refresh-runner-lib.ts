import {
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export type InventoryRefreshMode = "FULL" | "INCREMENTAL";

export interface InventoryRefreshTask {
  task_id: string;
  source_id: string;
  script_path: string;
  modes: InventoryRefreshMode[];
  timeout_ms: number;
  maximum_attempts: number;
}

export interface RefreshAttemptResult {
  attempt: number;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  timed_out: boolean;
  termination_escalated: boolean;
  spawn_error: string | null;
  stdout_tail: string;
  stderr_tail: string;
}

export interface RefreshTaskResult {
  task_id: string;
  source_id: string;
  status: "SUCCEEDED" | "FAILED" | "TIMED_OUT";
  maximum_attempts: number;
  retry_exhausted: boolean;
  attempts: RefreshAttemptResult[];
}

export interface RefreshPlan {
  mode: InventoryRefreshMode;
  tasks: InventoryRefreshTask[];
  manual_review_source_ids: string[];
}

export interface ProcessExecutionOptions {
  cwd: string;
  environment?: NodeJS.ProcessEnv;
  outputTailBytes?: number;
  redactedValues?: string[];
  executable?: string;
  now?: () => Date;
  terminationGraceMs?: number;
}

export interface RefreshLedgerRun {
  source_id: string;
  run_id: string;
  status: "RUNNING" | "COMPLETE" | "FAILED" | "PARTIAL";
  new_count: number;
  changed_count: number;
  missing_count: number;
  fatal_error_count: number;
  started_at: string;
  finished_at: string | null;
  notes: string;
}

export type RefreshPublicationState =
  | "DRY_RUN"
  | "SKIPPED_COLLECTION_FAILURE"
  | "SKIPPED_PARTIAL_OR_MISSING_RUN"
  | "UNCHANGED_LAST_KNOWN_GOOD"
  | "PUBLISHED"
  | "HELD_OR_FAILED";

export interface RefreshBlocker {
  blocker_id: string;
  code:
    | "COLLECTION_RESULT_MISSING"
    | "COLLECTION_RESULT_UNEXPECTED"
    | "COLLECTION_FAILED"
    | "COLLECTION_TIMED_OUT"
    | "LEDGER_RUN_MISSING"
    | "LEDGER_RUN_DUPLICATE"
    | "LEDGER_RUN_UNEXPECTED"
    | "LEDGER_RUN_INCOMPLETE"
    | "LEDGER_FATAL_ERRORS"
    | "LEDGER_COUNTS_INVALID"
    | "POST_STAGE_FAILED"
    | "LAST_KNOWN_GOOD_UNAVAILABLE"
    | "LAST_KNOWN_GOOD_INVALID"
    | "REFRESH_INTERNAL_ERROR"
    | "SOURCE_WITHOUT_COLLECTOR";
  scope: "SOURCE" | "POST_STAGE" | "SNAPSHOT" | "REFRESH_RUN";
  source_id: string | null;
  task_id: string | null;
  message: string;
  retry_state: "EXHAUSTED" | "NOT_APPLICABLE" | "MANUAL_REQUIRED";
  manual_review_required: boolean;
}

export interface RefreshGateDecision {
  action: "HOLD" | "VERIFY_LAST_KNOWN_GOOD" | "BUILD_AND_PUBLISH";
  publication_state: RefreshPublicationState;
  change_count: number | null;
  blockers: RefreshBlocker[];
}

export interface ExclusiveFileLock {
  path: string;
  token: string;
  release: () => void;
}

export interface Utf8FileCheckpoint {
  exists: boolean;
  sha256: string | null;
  contents: string | null;
}

const TASK_ID = /^[a-z][a-z0-9-]*$/u;
const SOURCE_ID = /^[a-z][a-z0-9_-]*$/u;
const SCRIPT_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/u;
const SENSITIVE_ENVIRONMENT_NAME =
  /(?:api[_-]?key|auth|bearer|cookie|credential|password|passwd|secret|service[_-]?key|token)/iu;

export function resolveInventoryRefreshMode(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv,
): InventoryRefreshMode {
  const argumentIndex = argv.indexOf("--mode");
  if (
    argumentIndex >= 0 &&
    (argv[argumentIndex + 1] === undefined || argv[argumentIndex + 1]!.startsWith("--"))
  ) {
    throw new Error("--mode requires FULL or INCREMENTAL");
  }
  const raw = argumentIndex >= 0
    ? argv[argumentIndex + 1]
    : environment.INVENTORY_REFRESH_MODE;
  const value = (raw ?? "INCREMENTAL").toUpperCase();
  if (value !== "FULL" && value !== "INCREMENTAL") {
    throw new Error("refresh mode must be FULL or INCREMENTAL");
  }
  return value;
}

export function parseSelectedSourceIds(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const values = raw.split(",").map((value) => value.trim()).filter(Boolean);
  return values.length === 0 ? undefined : values;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validateTask(task: InventoryRefreshTask): void {
  if (!TASK_ID.test(task.task_id)) throw new Error(`invalid task_id ${task.task_id}`);
  if (!SOURCE_ID.test(task.source_id)) {
    throw new Error(`invalid task source_id ${task.source_id}`);
  }
  const scriptSegments = task.script_path.split("/");
  if (
    scriptSegments.length < 3 ||
    scriptSegments[0] !== "scripts" ||
    scriptSegments[1] !== "inventory" ||
    !task.script_path.endsWith(".ts") ||
    scriptSegments.slice(2).some((segment) => !SCRIPT_SEGMENT.test(segment))
  ) {
    throw new Error(`unsafe inventory script path ${task.script_path}`);
  }
  if (
    task.modes.length === 0 ||
    new Set(task.modes).size !== task.modes.length ||
    task.modes.some((mode) => mode !== "FULL" && mode !== "INCREMENTAL")
  ) {
    throw new Error(`invalid refresh modes for ${task.task_id}`);
  }
  if (!Number.isSafeInteger(task.timeout_ms) || task.timeout_ms < 1_000) {
    throw new Error(`invalid timeout for ${task.task_id}`);
  }
  if (
    !Number.isSafeInteger(task.maximum_attempts) ||
    task.maximum_attempts < 1 ||
    task.maximum_attempts > 5
  ) {
    throw new Error(`invalid attempt count for ${task.task_id}`);
  }
}

export function buildRefreshPlan(options: {
  mode: InventoryRefreshMode;
  registrySourceIds: readonly string[];
  tasks: readonly InventoryRefreshTask[];
  selectedSourceIds?: readonly string[];
}): RefreshPlan {
  const registry = new Set(options.registrySourceIds);
  if (registry.size !== options.registrySourceIds.length) {
    throw new Error("registrySourceIds contains duplicates");
  }
  const selected = options.selectedSourceIds
    ? new Set(options.selectedSourceIds)
    : null;
  if (selected && selected.size !== options.selectedSourceIds!.length) {
    throw new Error("selectedSourceIds contains duplicates");
  }
  if (selected) {
    for (const sourceId of selected) {
      if (!registry.has(sourceId)) throw new Error(`selected source is not registered: ${sourceId}`);
    }
  }
  const taskIds = new Set<string>();
  const taskSources = new Set<string>();
  const tasks = options.tasks
    .filter((task) => task.modes.includes(options.mode))
    .filter((task) => selected === null || selected.has(task.source_id))
    .map((task) => {
      validateTask(task);
      if (!registry.has(task.source_id)) {
        throw new Error(`refresh task source is not registered: ${task.source_id}`);
      }
      if (taskIds.has(task.task_id)) throw new Error(`duplicate refresh task id ${task.task_id}`);
      if (taskSources.has(task.source_id)) {
        throw new Error(`more than one refresh task targets ${task.source_id}`);
      }
      taskIds.add(task.task_id);
      taskSources.add(task.source_id);
      return { ...task, modes: [...task.modes] };
    })
    .sort((left, right) => compareText(left.task_id, right.task_id));
  const consideredSources = selected ?? registry;
  const manualReviewSourceIds = [...consideredSources]
    .filter((sourceId) => !taskSources.has(sourceId))
    .sort(compareText);
  return { mode: options.mode, tasks, manual_review_source_ids: manualReviewSourceIds };
}

function appendTail(
  current: Buffer<ArrayBufferLike>,
  chunk: Buffer<ArrayBufferLike>,
  maximumBytes: number,
): Buffer<ArrayBufferLike> {
  if (chunk.length >= maximumBytes) return chunk.subarray(chunk.length - maximumBytes);
  const combined = Buffer.concat([current, chunk]);
  return combined.length <= maximumBytes
    ? combined
    : combined.subarray(combined.length - maximumBytes);
}

export function collectRedactedValues(
  environment: NodeJS.ProcessEnv,
  additionalSensitiveNames: readonly string[] = [],
): string[] {
  const additionalNames = new Set(additionalSensitiveNames.map((name) => name.toUpperCase()));
  const values = new Set<string>();
  for (const [name, value] of Object.entries(environment)) {
    if (
      typeof value === "string" &&
      value.length > 0 &&
      (additionalNames.has(name.toUpperCase()) || SENSITIVE_ENVIRONMENT_NAME.test(name))
    ) {
      values.add(value);
    }
  }
  return [...values].sort((left, right) => right.length - left.length || compareText(left, right));
}

export function redactSensitiveText(
  value: string,
  redactedValues: readonly string[],
): string {
  let result = value;
  const secrets = [...new Set(redactedValues.filter((secret) => secret.length > 0))]
    .sort((left, right) => right.length - left.length || compareText(left, right));
  for (const secret of secrets) {
    result = result.replaceAll(secret, "<redacted>");
  }
  result = result.replace(
    /([?&](?:api[_-]?key|access[_-]?token|auth|password|secret|service[_-]?key|token)=)[^&#\s]*/giu,
    "$1<redacted>",
  );
  result = result.replace(
    /((?:"|')?(?:authorization|proxy-authorization|cookie|set-cookie)(?:"|')?\s*:\s*)[^\r\n]*/giu,
    "$1<redacted>",
  );
  result = result.replace(
    /((?:"|')?(?:api[_-]?key|access[_-]?token|credential|password|passwd|secret|service[_-]?key|token)(?:"|')?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
    "$1<redacted>",
  );
  result = result.replace(/\b(Bearer|Basic)\s+[^\s,;]+/giu, "$1 <redacted>");
  return result;
}

function capUtf8Tail(value: string, maximumBytes: number): string {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.length <= maximumBytes) return value;
  let start = encoded.length - maximumBytes;
  while (start < encoded.length && (encoded[start]! & 0xc0) === 0x80) start += 1;
  return encoded.subarray(start).toString("utf8");
}

export function atomicWriteUtf8(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(temporaryPath, content, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

export function captureUtf8FileCheckpoint(path: string): Utf8FileCheckpoint {
  try {
    const contents = readFileSync(path);
    return {
      exists: true,
      sha256: createHash("sha256").update(contents).digest("hex"),
      contents: contents.toString("utf8"),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, sha256: null, contents: null };
    }
    throw error;
  }
}

export function utf8FileMatchesCheckpoint(
  path: string,
  checkpoint: Utf8FileCheckpoint,
): boolean {
  const current = captureUtf8FileCheckpoint(path);
  return current.exists === checkpoint.exists && current.sha256 === checkpoint.sha256;
}

export function restoreUtf8FileCheckpoint(
  path: string,
  checkpoint: Utf8FileCheckpoint,
): boolean {
  if (utf8FileMatchesCheckpoint(path, checkpoint)) return false;
  if (checkpoint.exists) {
    if (checkpoint.contents === null) {
      throw new Error("checkpoint contents are unavailable for rollback");
    }
    atomicWriteUtf8(path, checkpoint.contents);
  } else {
    rmSync(path, { force: true });
  }
  if (!utf8FileMatchesCheckpoint(path, checkpoint)) {
    throw new Error(`file rollback did not verify: ${path}`);
  }
  return true;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function acquireExclusiveFileLock(
  path: string,
  options: {
    owner?: Record<string, unknown>;
    isProcessAlive?: (pid: number) => boolean;
  } = {},
): ExclusiveFileLock {
  mkdirSync(dirname(path), { recursive: true });
  const isAlive = options.isProcessAlive ?? processIsAlive;
  const token = randomUUID();
  const payload = `${JSON.stringify({
    ...options.owner,
    lock_version: "inventory-refresh-lock-v1",
    token,
    pid: process.pid,
    acquired_at: new Date().toISOString(),
  }, null, 2)}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let descriptor: number | null = null;
    let created = false;
    try {
      descriptor = openSync(path, "wx", 0o600);
      created = true;
      writeFileSync(descriptor, payload, "utf8");
      closeSync(descriptor);
      descriptor = null;
      let released = false;
      return {
        path,
        token,
        release: () => {
          if (released) return;
          try {
            const current = JSON.parse(readFileSync(path, "utf8")) as { token?: unknown };
            if (current.token === token) rmSync(path, { force: true });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          released = true;
        },
      };
    } catch (error) {
      if (descriptor !== null) closeSync(descriptor);
      const code = (error as NodeJS.ErrnoException).code;
      if (created) rmSync(path, { force: true });
      if (code !== "EEXIST") throw error;
      let ownerPid: number | null = null;
      try {
        const existing = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
        ownerPid = typeof existing.pid === "number" && Number.isSafeInteger(existing.pid)
          ? existing.pid
          : null;
      } catch {
        throw new Error(`refresh lock exists and cannot be validated: ${path}`);
      }
      if (ownerPid === null || isAlive(ownerPid)) {
        throw new Error(
          `another inventory refresh holds ${path}${ownerPid === null ? "" : ` (pid ${ownerPid})`}`,
        );
      }
      rmSync(path, { force: true });
    }
  }
  throw new Error(`could not acquire inventory refresh lock: ${path}`);
}

function terminateProcessTree(
  child: ChildProcess,
  signal: "SIGTERM" | "SIGKILL",
): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    const killed = spawnSync(
      "taskkill",
      ["/pid", String(child.pid), "/T", "/F"],
      { stdio: "ignore", windowsHide: true },
    );
    if (killed.error !== undefined || killed.status !== 0) child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

function blockerId(code: RefreshBlocker["code"], identity: string): string {
  return `${code.toLowerCase().replaceAll("_", "-")}:${identity}`;
}

export function evaluateRefreshGate(options: {
  plan: RefreshPlan;
  taskResults: readonly RefreshTaskResult[];
  ledgerRuns: readonly RefreshLedgerRun[];
  lastKnownGoodAvailable: boolean;
}): RefreshGateDecision {
  const blockers: RefreshBlocker[] = [];
  const expectedTasks = new Map(
    options.plan.tasks.map((task) => [task.task_id, task] as const),
  );
  const resultsByTask = new Map<string, RefreshTaskResult[]>();
  for (const result of options.taskResults) {
    const matches = resultsByTask.get(result.task_id) ?? [];
    matches.push(result);
    resultsByTask.set(result.task_id, matches);
    if (!expectedTasks.has(result.task_id)) {
      blockers.push({
        blocker_id: blockerId("COLLECTION_RESULT_UNEXPECTED", result.task_id),
        code: "COLLECTION_RESULT_UNEXPECTED",
        scope: "REFRESH_RUN",
        source_id: result.source_id,
        task_id: result.task_id,
        message: `unexpected collection result for ${result.task_id}`,
        retry_state: "MANUAL_REQUIRED",
        manual_review_required: true,
      });
    }
  }
  for (const task of options.plan.tasks) {
    const results = resultsByTask.get(task.task_id) ?? [];
    if (results.length !== 1) {
      blockers.push({
        blocker_id: blockerId("COLLECTION_RESULT_MISSING", task.task_id),
        code: "COLLECTION_RESULT_MISSING",
        scope: "SOURCE",
        source_id: task.source_id,
        task_id: task.task_id,
        message: results.length === 0
          ? `collector ${task.task_id} produced no result`
          : `collector ${task.task_id} produced ${results.length} results`,
        retry_state: "MANUAL_REQUIRED",
        manual_review_required: true,
      });
      continue;
    }
    const result = results[0]!;
    if (result.source_id !== task.source_id || result.status !== "SUCCEEDED") {
      const timedOut = result.status === "TIMED_OUT";
      blockers.push({
        blocker_id: blockerId(
          timedOut ? "COLLECTION_TIMED_OUT" : "COLLECTION_FAILED",
          task.task_id,
        ),
        code: timedOut ? "COLLECTION_TIMED_OUT" : "COLLECTION_FAILED",
        scope: "SOURCE",
        source_id: task.source_id,
        task_id: task.task_id,
        message: result.source_id !== task.source_id
          ? `collector ${task.task_id} returned source ${result.source_id}`
          : `collector ${task.task_id} ended with ${result.status} after ${result.attempts.length} attempt(s)`,
        retry_state: result.retry_exhausted ? "EXHAUSTED" : "MANUAL_REQUIRED",
        manual_review_required: true,
      });
    }
  }
  if (blockers.length > 0) {
    return {
      action: "HOLD",
      publication_state: "SKIPPED_COLLECTION_FAILURE",
      change_count: null,
      blockers,
    };
  }

  const expectedSources = new Set(options.plan.tasks.map((task) => task.source_id));
  const runsBySource = new Map<string, RefreshLedgerRun[]>();
  for (const run of options.ledgerRuns) {
    const matches = runsBySource.get(run.source_id) ?? [];
    matches.push(run);
    runsBySource.set(run.source_id, matches);
    if (!expectedSources.has(run.source_id)) {
      blockers.push({
        blocker_id: blockerId("LEDGER_RUN_UNEXPECTED", run.source_id),
        code: "LEDGER_RUN_UNEXPECTED",
        scope: "REFRESH_RUN",
        source_id: run.source_id,
        task_id: null,
        message: `unexpected ledger run for ${run.source_id}`,
        retry_state: "MANUAL_REQUIRED",
        manual_review_required: true,
      });
    }
  }
  for (const task of options.plan.tasks) {
    const runs = runsBySource.get(task.source_id) ?? [];
    if (runs.length === 0) {
      blockers.push({
        blocker_id: blockerId("LEDGER_RUN_MISSING", task.source_id),
        code: "LEDGER_RUN_MISSING",
        scope: "SOURCE",
        source_id: task.source_id,
        task_id: task.task_id,
        message: `collector ${task.task_id} exited successfully without a new ledger run`,
        retry_state: "MANUAL_REQUIRED",
        manual_review_required: true,
      });
      continue;
    }
    if (runs.length !== 1) {
      blockers.push({
        blocker_id: blockerId("LEDGER_RUN_DUPLICATE", task.source_id),
        code: "LEDGER_RUN_DUPLICATE",
        scope: "SOURCE",
        source_id: task.source_id,
        task_id: task.task_id,
        message: `expected one latest ledger run for ${task.source_id}, found ${runs.length}`,
        retry_state: "MANUAL_REQUIRED",
        manual_review_required: true,
      });
      continue;
    }
    const run = runs[0]!;
    if (run.status !== "COMPLETE" || run.finished_at === null) {
      blockers.push({
        blocker_id: blockerId("LEDGER_RUN_INCOMPLETE", task.source_id),
        code: "LEDGER_RUN_INCOMPLETE",
        scope: "SOURCE",
        source_id: task.source_id,
        task_id: task.task_id,
        message: `ledger run ${run.run_id} ended as ${run.status}${run.notes.trim() === "" ? "" : `: ${run.notes}`}`,
        retry_state: "MANUAL_REQUIRED",
        manual_review_required: true,
      });
    }
    if (run.fatal_error_count > 0) {
      blockers.push({
        blocker_id: blockerId("LEDGER_FATAL_ERRORS", task.source_id),
        code: "LEDGER_FATAL_ERRORS",
        scope: "SOURCE",
        source_id: task.source_id,
        task_id: task.task_id,
        message: `ledger run ${run.run_id} recorded ${run.fatal_error_count} fatal error(s)${run.notes.trim() === "" ? "" : `: ${run.notes}`}`,
        retry_state: "MANUAL_REQUIRED",
        manual_review_required: true,
      });
    }
    if (
      [run.new_count, run.changed_count, run.missing_count, run.fatal_error_count]
        .some((count) => !Number.isSafeInteger(count) || count < 0)
    ) {
      blockers.push({
        blocker_id: blockerId("LEDGER_COUNTS_INVALID", task.source_id),
        code: "LEDGER_COUNTS_INVALID",
        scope: "SOURCE",
        source_id: task.source_id,
        task_id: task.task_id,
        message: `ledger run ${run.run_id} contains invalid counters`,
        retry_state: "MANUAL_REQUIRED",
        manual_review_required: true,
      });
    }
  }
  if (blockers.length > 0) {
    return {
      action: "HOLD",
      publication_state: "SKIPPED_PARTIAL_OR_MISSING_RUN",
      change_count: null,
      blockers,
    };
  }

  const changeCount = options.ledgerRuns.reduce(
    (sum, run) => sum + run.new_count + run.changed_count + run.missing_count,
    0,
  );
  if (changeCount === 0 && options.lastKnownGoodAvailable) {
    return {
      action: "VERIFY_LAST_KNOWN_GOOD",
      publication_state: "UNCHANGED_LAST_KNOWN_GOOD",
      change_count: 0,
      blockers: [],
    };
  }
  return {
    action: "BUILD_AND_PUBLISH",
    publication_state: "PUBLISHED",
    change_count: changeCount,
    blockers: [],
  };
}

export async function executeRefreshTask(
  task: InventoryRefreshTask,
  options: ProcessExecutionOptions,
): Promise<RefreshTaskResult> {
  validateTask(task);
  const attempts: RefreshAttemptResult[] = [];
  const now = options.now ?? (() => new Date());
  const maximumBytes = options.outputTailBytes ?? 64 * 1024;
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1_024) {
    throw new Error("outputTailBytes must be at least 1024");
  }
  const executable = options.executable ?? process.execPath;
  const redactedValues = options.redactedValues ?? [];
  const redactionOverlapBytes = redactedValues.reduce(
    (maximum, secret) => Math.max(maximum, Buffer.byteLength(secret, "utf8")),
    4_096,
  );
  const captureBytes = maximumBytes + redactionOverlapBytes;
  if (!Number.isSafeInteger(captureBytes)) {
    throw new Error("combined output and redaction buffer is too large");
  }
  const terminationGraceMs = options.terminationGraceMs ?? 5_000;
  if (!Number.isSafeInteger(terminationGraceMs) || terminationGraceMs < 100) {
    throw new Error("terminationGraceMs must be at least 100");
  }

  for (let attempt = 1; attempt <= task.maximum_attempts; attempt += 1) {
    const started = now();
    let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const outcome = await new Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      terminationEscalated: boolean;
      spawnError: string | null;
    }>((resolveOutcome) => {
      let child: ChildProcess;
      try {
        child = spawn(
          executable,
          ["--disable-warning=ExperimentalWarning", "--import", "tsx", task.script_path],
          {
            cwd: options.cwd,
            env: { ...process.env, ...options.environment },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            detached: process.platform !== "win32",
          },
        );
      } catch (error) {
        resolveOutcome({
          exitCode: null,
          signal: null,
          timedOut: false,
          terminationEscalated: false,
          spawnError: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      let timedOut = false;
      let terminationEscalated = false;
      let settled = false;
      let escalationTimer: NodeJS.Timeout | null = null;
      const settle = (result: {
        exitCode: number | null;
        signal: NodeJS.Signals | null;
        spawnError: string | null;
      }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (escalationTimer !== null) clearTimeout(escalationTimer);
        resolveOutcome({
          ...result,
          timedOut,
          terminationEscalated,
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === "win32") {
          terminationEscalated = true;
          terminateProcessTree(child, "SIGKILL");
        } else {
          terminateProcessTree(child, "SIGTERM");
          escalationTimer = setTimeout(() => {
            terminationEscalated = true;
            terminateProcessTree(child, "SIGKILL");
          }, terminationGraceMs);
        }
      }, task.timeout_ms);
      child.stdout!.on("data", (chunk: Buffer) => {
        stdout = appendTail(stdout, chunk, captureBytes);
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        stderr = appendTail(stderr, chunk, captureBytes);
      });
      child.once("error", (error) => {
        settle({ exitCode: null, signal: null, spawnError: error.message });
      });
      child.once("close", (exitCode, signal) => {
        settle({ exitCode, signal, spawnError: null });
      });
    });
    const finished = now();
    attempts.push({
      attempt,
      started_at: started.toISOString(),
      finished_at: finished.toISOString(),
      duration_ms: Math.max(0, finished.getTime() - started.getTime()),
      exit_code: outcome.exitCode,
      signal: outcome.signal,
      timed_out: outcome.timedOut,
      termination_escalated: outcome.terminationEscalated,
      spawn_error: outcome.spawnError === null
        ? null
        : redactSensitiveText(outcome.spawnError, redactedValues),
      stdout_tail: capUtf8Tail(
        redactSensitiveText(stdout.toString("utf8"), redactedValues),
        maximumBytes,
      ),
      stderr_tail: capUtf8Tail(
        redactSensitiveText(stderr.toString("utf8"), redactedValues),
        maximumBytes,
      ),
    });
    if (!outcome.timedOut && outcome.spawnError === null && outcome.exitCode === 0) {
      return {
        task_id: task.task_id,
        source_id: task.source_id,
        status: "SUCCEEDED",
        maximum_attempts: task.maximum_attempts,
        retry_exhausted: false,
        attempts,
      };
    }
  }
  return {
    task_id: task.task_id,
    source_id: task.source_id,
    status: attempts.at(-1)?.timed_out
      ? "TIMED_OUT"
      : "FAILED",
    maximum_attempts: task.maximum_attempts,
    retry_exhausted: attempts.length >= task.maximum_attempts,
    attempts,
  };
}

export async function executeRefreshPlan(
  plan: RefreshPlan,
  options: ProcessExecutionOptions,
): Promise<RefreshTaskResult[]> {
  const results: RefreshTaskResult[] = [];
  // Inventory collectors share one SQLite ledger. Sequential execution avoids
  // long-lived writer contention and keeps per-source failure attribution exact.
  for (const task of plan.tasks) {
    results.push(await executeRefreshTask(task, options));
  }
  return results;
}
