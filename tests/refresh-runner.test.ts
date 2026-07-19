import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  acquireExclusiveFileLock,
  atomicWriteUtf8,
  buildRefreshPlan,
  captureUtf8FileCheckpoint,
  collectRedactedValues,
  evaluateRefreshGate,
  executeRefreshTask,
  parseSelectedSourceIds,
  redactSensitiveText,
  restoreUtf8FileCheckpoint,
  resolveInventoryRefreshMode,
  type InventoryRefreshTask,
  type RefreshLedgerRun,
  type RefreshPlan,
  type RefreshTaskResult,
} from "../scripts/inventory/refresh-runner-lib.js";
import {
  inventoryPublishedVerificationStage,
  inventoryRefreshPostStages,
  inventoryRefreshTasks,
} from "../scripts/inventory/refresh-plan.js";

const repositoryRoot = process.cwd();

function task(
  id: string,
  sourceId: string,
  scriptPath: string,
  overrides: Partial<InventoryRefreshTask> = {},
): InventoryRefreshTask {
  return {
    task_id: id,
    source_id: sourceId,
    script_path: scriptPath,
    modes: ["FULL", "INCREMENTAL"],
    timeout_ms: 5_000,
    maximum_attempts: 1,
    ...overrides,
  };
}

function result(
  taskValue: InventoryRefreshTask,
  status: RefreshTaskResult["status"] = "SUCCEEDED",
): RefreshTaskResult {
  return {
    task_id: taskValue.task_id,
    source_id: taskValue.source_id,
    status,
    maximum_attempts: taskValue.maximum_attempts,
    retry_exhausted: status !== "SUCCEEDED",
    attempts: [],
  };
}

function ledgerRun(
  sourceId: string,
  overrides: Partial<RefreshLedgerRun> = {},
): RefreshLedgerRun {
  return {
    source_id: sourceId,
    run_id: `${sourceId}-fixture-run`,
    status: "COMPLETE",
    new_count: 0,
    changed_count: 0,
    missing_count: 0,
    fatal_error_count: 0,
    started_at: "2026-07-19T00:00:00.000Z",
    finished_at: "2026-07-19T00:01:00.000Z",
    notes: "",
    ...overrides,
  };
}

function fixturePlan(): RefreshPlan {
  return buildRefreshPlan({
    mode: "INCREMENTAL",
    registrySourceIds: ["alpha"],
    tasks: [
      task(
        "alpha-refresh",
        "alpha",
        "scripts/inventory/fixtures/refresh-success.ts",
      ),
    ],
  });
}

test("refresh plan exposes every source without a collector as manual review", () => {
  const plan = buildRefreshPlan({
    mode: "INCREMENTAL",
    registrySourceIds: ["alpha", "beta", "gamma"],
    tasks: [
      task(
        "alpha-refresh",
        "alpha",
        "scripts/inventory/fixtures/refresh-success.ts",
      ),
      {
        ...task(
          "beta-full-only",
          "beta",
          "scripts/inventory/fixtures/refresh-success.ts",
        ),
        modes: ["FULL"],
      },
    ],
  });
  assert.deepEqual(plan.tasks.map((item) => item.source_id), ["alpha"]);
  assert.deepEqual(plan.manual_review_source_ids, ["beta", "gamma"]);
});

test("refresh mode parsing rejects missing or invalid CLI values", () => {
  assert.equal(resolveInventoryRefreshMode([], {}), "INCREMENTAL");
  assert.equal(resolveInventoryRefreshMode([], { INVENTORY_REFRESH_MODE: "full" }), "FULL");
  assert.equal(resolveInventoryRefreshMode(["--mode", "INCREMENTAL"], {}), "INCREMENTAL");
  assert.throws(() => resolveInventoryRefreshMode(["--mode"], {}), /requires/u);
  assert.throws(
    () => resolveInventoryRefreshMode(["--mode", "--another-option"], {}),
    /requires/u,
  );
  assert.throws(() => resolveInventoryRefreshMode(["--mode", "wrong"], {}), /FULL/u);
});

test("an empty source selector means all sources while malformed duplicates are rejected", () => {
  assert.equal(parseSelectedSourceIds(undefined), undefined);
  assert.equal(parseSelectedSourceIds("  ,  "), undefined);
  assert.deepEqual(parseSelectedSourceIds("alpha, beta"), ["alpha", "beta"]);
  assert.throws(
    () => buildRefreshPlan({
      mode: "FULL",
      registrySourceIds: ["alpha"],
      tasks: [],
      selectedSourceIds: parseSelectedSourceIds("alpha, alpha"),
    }),
    /duplicates/u,
  );
});

test("successful task captures bounded output and redacts credential values", async () => {
  const secret = "fixture-secret-value";
  const result = await executeRefreshTask(
    task(
      "fixture-success",
      "fixture-source",
      "scripts/inventory/fixtures/refresh-success.ts",
    ),
    {
      cwd: repositoryRoot,
      environment: { REFRESH_FIXTURE_SECRET: secret },
      redactedValues: [secret],
    },
  );
  assert.equal(result.status, "SUCCEEDED");
  assert.equal(result.retry_exhausted, false);
  assert.equal(result.attempts.length, 1);
  assert.match(result.attempts[0]!.stdout_tail, /<redacted>/u);
  assert.doesNotMatch(result.attempts[0]!.stdout_tail, /fixture-secret-value/u);
});

test("collector output retained in the report is capped to the configured tail", async () => {
  const execution = await executeRefreshTask(
    task(
      "fixture-large-output",
      "fixture-source",
      "scripts/inventory/fixtures/refresh-large-output.ts",
    ),
    {
      cwd: repositoryRoot,
      outputTailBytes: 1_024,
      // A one-byte secret expands during replacement; the post-redaction cap
      // must still keep the persisted report bounded.
      redactedValues: ["x"],
    },
  );
  assert.equal(execution.status, "SUCCEEDED");
  assert.ok(Buffer.byteLength(execution.attempts[0]!.stdout_tail, "utf8") <= 1_024);
  assert.match(execution.attempts[0]!.stdout_tail, /TAIL-MARKER\n$/u);
});

test("a secret crossing the final tail boundary is still fully redacted", async () => {
  const secret = `SECRET-BEGIN-${"Q".repeat(1_500)}-SECRET-END`;
  const execution = await executeRefreshTask(
    task(
      "fixture-boundary-secret",
      "fixture-source",
      "scripts/inventory/fixtures/refresh-boundary-secret.ts",
    ),
    {
      cwd: repositoryRoot,
      outputTailBytes: 1_024,
      environment: { REFRESH_FIXTURE_SECRET: secret },
      redactedValues: [secret],
    },
  );
  assert.equal(execution.status, "SUCCEEDED");
  assert.match(execution.attempts[0]!.stdout_tail, /<redacted>\n$/u);
  assert.doesNotMatch(execution.attempts[0]!.stdout_tail, /Q{10}|SECRET-(?:BEGIN|END)/u);
  assert.ok(Buffer.byteLength(execution.attempts[0]!.stdout_tail, "utf8") <= 1_024);
});

test("failed task retries exactly to its configured bound", async () => {
  const result = await executeRefreshTask(
    task(
      "fixture-failure",
      "fixture-source",
      "scripts/inventory/fixtures/refresh-failure.ts",
      { maximum_attempts: 2 },
    ),
    { cwd: repositoryRoot },
  );
  assert.equal(result.status, "FAILED");
  assert.equal(result.retry_exhausted, true);
  assert.equal(result.maximum_attempts, 2);
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(
    result.attempts.map((attempt) => attempt.exit_code),
    [5, 5],
  );
});

test("timeout is terminal and recorded without hanging the scheduler", async () => {
  const result = await executeRefreshTask(
    task(
      "fixture-timeout",
      "fixture-source",
      "scripts/inventory/fixtures/refresh-timeout.ts",
      { timeout_ms: 1_000 },
    ),
    { cwd: repositoryRoot },
  );
  assert.equal(result.status, "TIMED_OUT");
  assert.equal(result.attempts[0]!.timed_out, true);
});

test("spawn failures are recorded and retried instead of escaping without a report", async () => {
  const taskValue = task(
    "fixture-spawn-failure",
    "fixture-source",
    "scripts/inventory/fixtures/refresh-success.ts",
    { maximum_attempts: 2 },
  );
  const execution = await executeRefreshTask(taskValue, {
    cwd: repositoryRoot,
    executable: join(repositoryRoot, "definitely-missing-node-executable"),
  });
  assert.equal(execution.status, "FAILED");
  assert.equal(execution.retry_exhausted, true);
  assert.equal(execution.attempts.length, 2);
  assert.ok(execution.attempts.every((attempt) => attempt.spawn_error !== null));
});

test("synchronous spawn argument errors also become bounded retry results", async () => {
  const execution = await executeRefreshTask(
    task(
      "fixture-sync-spawn-failure",
      "fixture-source",
      "scripts/inventory/fixtures/refresh-success.ts",
      { maximum_attempts: 2 },
    ),
    { cwd: repositoryRoot, executable: "invalid\0executable" },
  );
  assert.equal(execution.status, "FAILED");
  assert.equal(execution.attempts.length, 2);
  assert.ok(execution.attempts.every((attempt) => attempt.spawn_error !== null));
});

test("timeout terminates collector descendants before a retry or publication can begin", async () => {
  const directory = mkdtempSync(join(tmpdir(), "refresh-descendant-"));
  const markerPath = join(directory, "descendant-survived.txt");
  try {
    const execution = await executeRefreshTask(
      task(
        "fixture-descendant-timeout",
        "fixture-source",
        "scripts/inventory/fixtures/refresh-descendant-timeout.ts",
        { timeout_ms: 1_000 },
      ),
      {
        cwd: repositoryRoot,
        environment: { REFRESH_DESCENDANT_MARKER: markerPath },
        terminationGraceMs: 250,
      },
    );
    assert.equal(execution.status, "TIMED_OUT");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
    assert.equal(existsSync(markerPath), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("structured credentials and every explicitly supplied secret are redacted", () => {
  const text = [
    "Authorization: Bearer header-secret",
    "https://example.test/data?serviceKey=query-secret&rows=10",
    "password=short",
    '{"token":"json-secret"}',
    "explicit=xyz",
  ].join("\n");
  const redacted = redactSensitiveText(text, ["xyz"]);
  assert.doesNotMatch(redacted, /header-secret|query-secret|short|json-secret|xyz/u);
  assert.match(redacted, /Authorization: <redacted>/u);
  assert.match(redacted, /serviceKey=<redacted>/u);
  assert.match(redacted, /password=<redacted>/u);

  const values = collectRedactedValues(
    {
      PATH: "not-sensitive",
      SERVICE_API_KEY: "api-secret",
      odd_name: "custom-secret",
    },
    ["ODD_NAME"],
  );
  assert.deepEqual(values, ["custom-secret", "api-secret"]);
});

test("collector failure blocks publication after retries and preserves the LKG path", () => {
  const plan = fixturePlan();
  const decision = evaluateRefreshGate({
    plan,
    taskResults: [result(plan.tasks[0]!, "FAILED")],
    ledgerRuns: [],
    lastKnownGoodAvailable: true,
  });
  assert.equal(decision.action, "HOLD");
  assert.equal(decision.publication_state, "SKIPPED_COLLECTION_FAILURE");
  assert.equal(decision.change_count, null);
  assert.deepEqual(decision.blockers.map((blocker) => blocker.code), ["COLLECTION_FAILED"]);
  assert.equal(decision.blockers[0]!.retry_state, "EXHAUSTED");
});

test("PARTIAL, missing, fatal, and unfinished ledger runs block publication", () => {
  const cases: Array<[string, RefreshLedgerRun, string]> = [
    ["partial", ledgerRun("alpha", { status: "PARTIAL" }), "LEDGER_RUN_INCOMPLETE"],
    ["unfinished", ledgerRun("alpha", { finished_at: null }), "LEDGER_RUN_INCOMPLETE"],
    ["fatal", ledgerRun("alpha", { fatal_error_count: 1 }), "LEDGER_FATAL_ERRORS"],
    ["invalid counts", ledgerRun("alpha", { missing_count: -1 }), "LEDGER_COUNTS_INVALID"],
  ];
  for (const [name, run, expectedCode] of cases) {
    const plan = fixturePlan();
    const decision = evaluateRefreshGate({
      plan,
      taskResults: [result(plan.tasks[0]!)],
      ledgerRuns: [run],
      lastKnownGoodAvailable: true,
    });
    assert.equal(decision.action, "HOLD", name);
    assert.equal(decision.publication_state, "SKIPPED_PARTIAL_OR_MISSING_RUN", name);
    assert.ok(decision.blockers.some((blocker) => blocker.code === expectedCode), name);
  }

  const plan = fixturePlan();
  const missing = evaluateRefreshGate({
    plan,
    taskResults: [result(plan.tasks[0]!)],
    ledgerRuns: [],
    lastKnownGoodAvailable: true,
  });
  assert.equal(missing.action, "HOLD");
  assert.deepEqual(missing.blockers.map((blocker) => blocker.code), ["LEDGER_RUN_MISSING"]);
});

test("unchanged runs verify the LKG while changes trigger the fixed publication pipeline", () => {
  const plan = fixturePlan();
  const successful = [result(plan.tasks[0]!)];
  const unchanged = evaluateRefreshGate({
    plan,
    taskResults: successful,
    ledgerRuns: [ledgerRun("alpha")],
    lastKnownGoodAvailable: true,
  });
  assert.equal(unchanged.action, "VERIFY_LAST_KNOWN_GOOD");
  assert.equal(unchanged.publication_state, "UNCHANGED_LAST_KNOWN_GOOD");

  const changed = evaluateRefreshGate({
    plan,
    taskResults: successful,
    ledgerRuns: [ledgerRun("alpha", { new_count: 2, changed_count: 3, missing_count: 1 })],
    lastKnownGoodAvailable: true,
  });
  assert.equal(changed.action, "BUILD_AND_PUBLISH");
  assert.equal(changed.change_count, 6);
  assert.deepEqual(
    inventoryRefreshPostStages.map((stage) => stage.task_id),
    [
      "export-canonical-snapshot",
      "verify-canonical-snapshot",
      "build-search-index",
      "publish-canonical-snapshot",
    ],
  );
  assert.equal(
    inventoryRefreshPostStages[1]!.environment?.INVENTORY_VERIFY_PUBLISHED,
    "0",
  );
  assert.equal(
    inventoryPublishedVerificationStage.environment?.INVENTORY_VERIFY_PUBLISHED,
    "1",
  );
  assert.equal(
    inventoryPublishedVerificationStage.task_id,
    "verify-published-snapshot-after-publish",
  );

  const bootstrap = evaluateRefreshGate({
    plan,
    taskResults: successful,
    ledgerRuns: [ledgerRun("alpha")],
    lastKnownGoodAvailable: false,
  });
  assert.equal(bootstrap.action, "BUILD_AND_PUBLISH");
});

test("FULL and INCREMENTAL package commands are scheduler-ready single commands", () => {
  const packageJson = JSON.parse(
    readFileSync(join(repositoryRoot, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  assert.match(packageJson.scripts["inventory:refresh:incremental"]!, /--mode INCREMENTAL$/u);
  assert.match(packageJson.scripts["inventory:refresh:full"]!, /--mode FULL$/u);
  assert.equal(
    packageJson.scripts["inventory:refresh:weekly"],
    "npm run inventory:refresh:incremental",
  );
  assert.equal(
    packageJson.scripts["inventory:refresh:monthly"],
    "npm run inventory:refresh:full",
  );
  assert.ok(inventoryRefreshTasks.length > 0);
  assert.ok(
    inventoryRefreshTasks.every(
      (taskValue) =>
        taskValue.modes.includes("FULL") &&
        taskValue.modes.includes("INCREMENTAL") &&
        taskValue.maximum_attempts >= 2 &&
        taskValue.timeout_ms >= 1_000,
    ),
  );
});

test("refresh reports use atomic replacement without leaving temporary files", () => {
  const directory = mkdtempSync(join(tmpdir(), "refresh-report-"));
  try {
    const path = join(directory, "latest.json");
    atomicWriteUtf8(path, "first\n");
    atomicWriteUtf8(path, "second\n");
    assert.equal(readFileSync(path, "utf8"), "second\n");
    assert.deepEqual(readdirSync(directory), ["latest.json"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed publication can restore either an existing or absent pointer checkpoint", () => {
  const directory = mkdtempSync(join(tmpdir(), "refresh-rollback-"));
  try {
    const existingPath = join(directory, "existing-current.json");
    atomicWriteUtf8(existingPath, "old-pointer\n");
    const existingCheckpoint = captureUtf8FileCheckpoint(existingPath);
    atomicWriteUtf8(existingPath, "bad-new-pointer\n");
    assert.equal(restoreUtf8FileCheckpoint(existingPath, existingCheckpoint), true);
    assert.equal(readFileSync(existingPath, "utf8"), "old-pointer\n");
    assert.equal(restoreUtf8FileCheckpoint(existingPath, existingCheckpoint), false);

    const absentPath = join(directory, "absent-current.json");
    const absentCheckpoint = captureUtf8FileCheckpoint(absentPath);
    atomicWriteUtf8(absentPath, "unverified-bootstrap-pointer\n");
    assert.equal(restoreUtf8FileCheckpoint(absentPath, absentCheckpoint), true);
    assert.equal(existsSync(absentPath), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("exclusive refresh locks reject overlap and release only their own token", () => {
  const directory = mkdtempSync(join(tmpdir(), "refresh-lock-"));
  const path = join(directory, "refresh.lock");
  try {
    const first = acquireExclusiveFileLock(path, { owner: { mode: "FULL" } });
    assert.throws(
      () => acquireExclusiveFileLock(path, { owner: { mode: "INCREMENTAL" } }),
      /another inventory refresh holds/u,
    );
    atomicWriteUtf8(path, `${JSON.stringify({ token: "replacement", pid: process.pid })}\n`);
    first.release();
    assert.equal(existsSync(path), true);
    rmSync(path, { force: true });
    const second = acquireExclusiveFileLock(path);
    second.release();
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
