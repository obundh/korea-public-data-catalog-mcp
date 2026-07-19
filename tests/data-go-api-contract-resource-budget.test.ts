import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  assertDataGoDatabaseGrowthBudget,
  assertDataGoDiskBudget,
  assertDataGoInFlightResponseBudget,
  dataGoEmergencyFailureReportAllowanceBytes,
  dataGoDatabaseGrowthEvidence,
  dataGoSqliteCommitAllowance,
  DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES,
  DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES,
  DATA_GO_MIN_IN_FLIGHT_MEMORY_MULTIPLIER,
  DATA_GO_RESOURCE_BUDGET_DEFAULTS,
  DataGoFreeDiskGuard,
  DataGoPublicationCapacityCoordinator,
  DataGoResourceBudgetExceededError,
  DataGoRunByteBudget,
  MEBIBYTE,
  readDataGoDatabaseStorageSnapshot,
} from "../scripts/inventory/data-go-api-contract-resource-budget.js";
import {
  DATA_GO_API_RECONCILIATION_METRIC_NAMES,
  runDataGoApiContractStorageTransaction,
  type DataGoApiContractStorageGuardPhase,
} from "../scripts/inventory/data-go-api-contracts-store.js";
import {
  boundedDataGoFailureDiagnostic,
  commitDataGoFailedRunBeforeBestEffortReport,
  findDataGoPendingPartialReceiptRunId,
  transitionDataGoApiContractRunToFailed,
  writeDataGoBudgetedJson,
  writeDataGoEmergencyFailureReport,
} from "../scripts/inventory/crawl-data-go-kr-api-contracts.js";

function seedRunningCrawlRun(runId = "run-1"): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE crawl_run (
      run_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      finished_at TEXT,
      fatal_error_count INTEGER NOT NULL DEFAULT 0,
      fetched_count INTEGER,
      unique_count INTEGER,
      new_count INTEGER,
      changed_count INTEGER,
      missing_count INTEGER,
      notes TEXT
    );
  `);
  database
    .prepare(`INSERT INTO crawl_run (run_id, status, notes) VALUES (?, 'RUNNING', ?)`)
    .run(runId, JSON.stringify({ state: "started" }));
  return database;
}

function failedTransition(runId = "run-1") {
  return {
    runId,
    finishedAt: "2026-07-19T00:00:00.000Z",
    fetchedCount: 7,
    uniqueCount: 6,
    newCount: 5,
    changedCount: 4,
    missingCount: 3,
    notesJson: JSON.stringify({ error: "injected" }),
  };
}

test("run byte budget is exact and never overbooks its limit", () => {
  const budget = new DataGoRunByteBudget(10, "responses");
  budget.consume(4);
  budget.consume(6);
  assert.deepEqual(budget.snapshot(), {
    label: "responses",
    limit_bytes: 10,
    consumed_bytes: 10,
    remaining_bytes: 0,
  });
  assert.throws(() => budget.consume(1), /10\+1>10/u);
  assert.equal(budget.snapshot().consumed_bytes, 10);
  assert.throws(() => budget.consume(-1), /non-negative safe integer/u);
});

test("shared disk guard accounts writes between free-space refreshes", () => {
  let available = 100n;
  let reads = 0;
  const guard = new DataGoFreeDiskGuard(
    20,
    () => {
      reads += 1;
      return available;
    },
    2,
  );
  guard.reserveWrite(30);
  guard.reserveWrite(40);
  available = 30n;
  assert.throws(() => guard.reserveWrite(11), /free disk reserve would be crossed/u);
  assert.equal(reads, 3);
  available = 200n;
  guard.assertCapacity(100);
  assert.equal(reads, 4);
});

test("capacity holds survive refreshes and release exactly once", () => {
  let available = 100n;
  const guard = new DataGoFreeDiskGuard(20, () => available, 1);
  const hold = guard.reserveCapacityHold(30);
  guard.assertCapacity(50);
  assert.throws(() => guard.assertCapacity(51), /capacity hold|reserve would be crossed/u);
  available = 90n;
  guard.reserveWrite(40);
  available = 50n;
  assert.throws(() => guard.reserveWrite(1), /free disk reserve would be crossed/u);
  hold.release();
  hold.release();
  available = 90n;
  guard.assertCapacity(70);
});

test("startup and current publication reservations charge stable copies cumulatively", () => {
  const disk = new DataGoFreeDiskGuard(20, () => 1_000n, 1);
  const derived = new DataGoRunByteBudget(100, "publication copies");
  const coordinator = new DataGoPublicationCapacityCoordinator(
    40,
    disk,
    derived,
  );
  const startup = coordinator.reserve(10);
  disk.assertCapacity(930);
  startup.release();
  const current = coordinator.reserve(20);
  assert.deepEqual(coordinator.snapshot(), {
    control_allowance_bytes: 40,
    active_reservations: 1,
    reservation_count: 2,
    stable_copy_charged_bytes: 30,
  });
  assert.equal(derived.snapshot().consumed_bytes, 30);
  current.release();
  current.release();
  assert.equal(coordinator.snapshot().active_reservations, 0);
});

test("failed publication budget acquisition releases its persistent disk hold", () => {
  const disk = new DataGoFreeDiskGuard(20, () => 100n);
  const derived = new DataGoRunByteBudget(5, "publication copies");
  const coordinator = new DataGoPublicationCapacityCoordinator(
    30,
    disk,
    derived,
  );
  assert.throws(() => coordinator.reserve(6), /byte budget exceeded/u);
  assert.deepEqual(coordinator.snapshot(), {
    control_allowance_bytes: 30,
    active_reservations: 0,
    reservation_count: 0,
    stable_copy_charged_bytes: 0,
  });
  disk.assertCapacity(80);
});

test("in-flight admission charges chunks, body, UTF-16, and parse working copies", () => {
  assert.equal(
    DATA_GO_RESOURCE_BUDGET_DEFAULTS.maxInFlightResponseBytes,
    8 *
      32 *
      MEBIBYTE *
      DATA_GO_RESOURCE_BUDGET_DEFAULTS.inFlightMemoryMultiplier,
  );
  assert.equal(
    assertDataGoInFlightResponseBudget({
      concurrency: 8,
      maxResponseBytes: 32 * MEBIBYTE,
      memoryMultiplier: 4,
      maxInFlightResponseBytes: 1024 * MEBIBYTE,
    }),
    1024 * MEBIBYTE,
  );
  assert.throws(
    () =>
      assertDataGoInFlightResponseBudget({
        concurrency: 8,
        maxResponseBytes: 32 * MEBIBYTE,
        memoryMultiplier: 4,
        maxInFlightResponseBytes: 1024 * MEBIBYTE - 1,
      }),
    /in-flight response budget exceeded/u,
  );
  assert.throws(
    () =>
      assertDataGoInFlightResponseBudget({
        concurrency: 1,
        maxResponseBytes: 1,
        memoryMultiplier: DATA_GO_MIN_IN_FLIGHT_MEMORY_MULTIPLIER - 1,
        maxInFlightResponseBytes: 1024,
      }),
    /memoryMultiplier must be at least 4/u,
  );
});

test("disk preflight keeps database and control allowances separate from derived artifacts", () => {
  const raw = 100 * MEBIBYTE;
  const derived = 20 * MEBIBYTE;
  const database = 40 * MEBIBYTE;
  const databaseWorking = 10 * MEBIBYTE;
  const control = 2 * MEBIBYTE;
  const emergency =
    DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES + 2 * MEBIBYTE;
  const reserve = 30 * MEBIBYTE;
  const rawAllowance = BigInt(raw + MEBIBYTE + MEBIBYTE);
  const required =
    rawAllowance +
    BigInt(
      derived + database + databaseWorking + control + emergency + reserve,
    );
  const plan = assertDataGoDiskBudget({
    availableBytes: required,
    maxRawEvidenceBytes: raw,
    maxDerivedArtifactBytes: derived,
    maxDatabaseGrowthBytes: database,
    databaseCommitWorkingAllowanceBytes: databaseWorking,
    publicationControlAllowanceBytes: control,
    emergencyFailureAllowanceBytes: emergency,
    minimumFreeDiskBytes: reserve,
  });
  assert.equal(plan.required_bytes, required.toString());
  assert.equal(plan.derived_artifact_allowance_bytes, derived.toString());
  assert.equal(plan.database_growth_allowance_bytes, database.toString());
  assert.equal(
    plan.database_commit_working_allowance_bytes,
    databaseWorking.toString(),
  );
  assert.equal(plan.publication_control_allowance_bytes, control.toString());
  assert.equal(plan.emergency_failure_allowance_bytes, emergency.toString());
  assert.equal(plan.projected_free_bytes, reserve.toString());
  assert.throws(
    () =>
      assertDataGoDiskBudget({
        availableBytes: required - 1n,
        maxRawEvidenceBytes: raw,
        maxDerivedArtifactBytes: derived,
        maxDatabaseGrowthBytes: database,
        databaseCommitWorkingAllowanceBytes: databaseWorking,
        publicationControlAllowanceBytes: control,
        emergencyFailureAllowanceBytes: emergency,
        minimumFreeDiskBytes: reserve,
      }),
    /insufficient free disk/u,
  );
});

test("SQLite COMMIT allowance includes FULL-sync padding, checkpoint, and SHM boundaries", () => {
  const onePage = dataGoSqliteCommitAllowance({
    pageCount: 1,
    pageSizeBytes: 4096,
    currentDatabaseBytes: 0,
    filesystemBlockBytes: 4096,
  });
  assert.deepEqual(onePage, {
    page_count: 1,
    page_size_bytes: 4096,
    logical_database_bytes: 4096,
    wal_append_upper_bytes: 73_728,
    checkpoint_database_extension_upper_bytes: 4096,
    shm_growth_upper_bytes: 32_768,
    total_upper_bytes: 110_592,
  });
  const firstShmRegion = dataGoSqliteCommitAllowance({
    pageCount: 4046,
    pageSizeBytes: 4096,
    currentDatabaseBytes: 4046 * 4096,
    filesystemBlockBytes: 4096,
  });
  const secondShmRegion = dataGoSqliteCommitAllowance({
    pageCount: 4047,
    pageSizeBytes: 4096,
    currentDatabaseBytes: 4047 * 4096,
    filesystemBlockBytes: 4096,
  });
  assert.equal(firstShmRegion.shm_growth_upper_bytes, 32_768);
  assert.equal(secondShmRegion.shm_growth_upper_bytes, 65_536);
});

test("file-backed 32 MiB WAL COMMIT stays below the conservative upper", (t) => {
  const root = mkdtempSync(join(tmpdir(), "data-go-sqlite-commit-"));
  const path = join(root, "commit.sqlite3");
  const database = new DatabaseSync(path);
  t.after(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA wal_autocheckpoint = 0;
    PRAGMA cache_size = 32;
    CREATE TABLE payload (id INTEGER PRIMARY KEY, body BLOB NOT NULL);
    PRAGMA wal_checkpoint(TRUNCATE);
    BEGIN IMMEDIATE;
  `);
  database.prepare(`INSERT INTO payload (body) VALUES (zeroblob(?))`).run(32 * MEBIBYTE);
  const pageCount = Number(
    (database.prepare("PRAGMA page_count").get() as { page_count: number })
      .page_count,
  );
  const pageSize = Number(
    (database.prepare("PRAGMA page_size").get() as { page_size: number })
      .page_size,
  );
  const databaseBytesBefore = statSync(path).size;
  const beforeCommit = readDataGoDatabaseStorageSnapshot(path);
  const allowance = dataGoSqliteCommitAllowance({
    pageCount,
    pageSizeBytes: pageSize,
    currentDatabaseBytes: databaseBytesBefore,
    filesystemBlockBytes: 4096,
  });
  database.exec("COMMIT");
  const afterCommit = readDataGoDatabaseStorageSnapshot(path);
  const walAppend =
    BigInt(afterCommit.wal_bytes) - BigInt(beforeCommit.wal_bytes);
  assert.ok(walAppend >= 0n);
  assert.ok(walAppend <= BigInt(allowance.wal_append_upper_bytes));
  database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const databaseExtension = statSync(path).size - databaseBytesBefore;
  assert.ok(databaseExtension >= 0);
  assert.ok(
    databaseExtension <= allowance.checkpoint_database_extension_upper_bytes,
  );
});

test("every guarded write phase rolls back a pre-COMMIT refusal", (t) => {
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec(`CREATE TABLE writes (phase TEXT NOT NULL)`);
  const phases: DataGoApiContractStorageGuardPhase[] = [
    "UPSERT_SOURCE",
    "INITIALIZE_RUN",
    "PERSIST_API_RESULT",
    "PERSIST_RAW_ARTIFACTS",
    "UPSERT_RECONCILIATION",
    "FINALIZE_RUN",
    "FAIL_RUN",
  ];
  for (const phase of phases) {
    let rollbackCalls = 0;
    assert.throws(
      () =>
        runDataGoApiContractStorageTransaction(
          database,
          { phase, runId: `run-${phase}` },
          () => database.prepare(`INSERT INTO writes VALUES (?)`).run(phase),
          {
            preCommitStorageGuard: () => {
              throw new DataGoResourceBudgetExceededError(`refuse ${phase}`);
            },
            rollbackStorageGuard: () => {
              rollbackCalls += 1;
            },
          },
        ),
      DataGoResourceBudgetExceededError,
    );
    assert.equal(database.isTransaction, false);
    assert.equal(rollbackCalls, 1);
  }
  assert.equal(
    Number(database.prepare(`SELECT COUNT(*) AS count FROM writes`).get()?.count),
    0,
  );
});

test("a post-COMMIT guard fault preserves the durable write without ROLLBACK", (t) => {
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec(`CREATE TABLE writes (value TEXT NOT NULL)`);
  assert.throws(
    () =>
      runDataGoApiContractStorageTransaction(
        database,
        { phase: "PERSIST_RAW_ARTIFACTS", runId: "run-1" },
        () => database.prepare(`INSERT INTO writes VALUES ('durable')`).run(),
        {
          postCommitStorageGuard: () => {
            throw new Error("checkpoint fault after commit");
          },
        },
      ),
    /checkpoint fault after commit/u,
  );
  assert.equal(database.isTransaction, false);
  assert.equal(
    database.prepare(`SELECT value FROM writes`).get()?.value,
    "durable",
  );
});

test("a COMMIT error after SQLite closes the transaction never triggers ROLLBACK", () => {
  const statements: string[] = [];
  let transactionOpen = false;
  const database = {
    get isTransaction(): boolean {
      return transactionOpen;
    },
    exec(sql: string): void {
      statements.push(sql);
      if (sql === "BEGIN IMMEDIATE") transactionOpen = true;
      if (sql === "COMMIT") {
        transactionOpen = false;
        throw new Error("commit returned an error after durability");
      }
      if (sql === "ROLLBACK") transactionOpen = false;
    },
  } as unknown as DatabaseSync;
  assert.throws(
    () =>
      runDataGoApiContractStorageTransaction(
        database,
        { phase: "INITIALIZE_RUN", runId: "run-1" },
        () => undefined,
      ),
    /commit returned an error after durability/u,
  );
  assert.deepEqual(statements, ["BEGIN IMMEDIATE", "COMMIT"]);
});

test("PARTIAL receipt recovery selects only the current exact reconciliation owner", (t) => {
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec(`
    CREATE TABLE crawl_run (
      run_id TEXT PRIMARY KEY,
      epoch_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE count_reconciliation (
      epoch_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      metric_name TEXT NOT NULL,
      last_run_id TEXT NOT NULL,
      PRIMARY KEY (epoch_id, source_id, metric_name)
    );
    INSERT INTO crawl_run VALUES (
      'run-partial', 'epoch-1', 'data-go-kr-api-contracts', 'PARTIAL'
    );
  `);
  const insert = database.prepare(
    `INSERT INTO count_reconciliation VALUES (?, ?, ?, ?)`,
  );
  for (const metric of DATA_GO_API_RECONCILIATION_METRIC_NAMES) {
    insert.run("epoch-1", "data-go-kr-api-contracts", metric, "run-partial");
  }
  assert.equal(
    findDataGoPendingPartialReceiptRunId(database, "epoch-1"),
    "run-partial",
  );
  database
    .prepare(
      `UPDATE count_reconciliation SET last_run_id = 'later-run'
       WHERE metric_name = ?`,
    )
    .run(DATA_GO_API_RECONCILIATION_METRIC_NAMES[0]);
  assert.equal(findDataGoPendingPartialReceiptRunId(database, "epoch-1"), null);
  database
    .prepare(`UPDATE count_reconciliation SET last_run_id = 'run-partial'`)
    .run();
  database
    .prepare(
      `UPDATE crawl_run SET status = 'COMPLETE' WHERE run_id = 'run-partial'`,
    )
    .run();
  assert.equal(findDataGoPendingPartialReceiptRunId(database, "epoch-1"), null);
});

test("emergency carve always leaves both the FAILED transaction and minimal report reserves", () => {
  const minimumTotal =
    DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES +
    DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES;
  assert.equal(
    dataGoEmergencyFailureReportAllowanceBytes(minimumTotal),
    DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES,
  );
  assert.throws(
    () => dataGoEmergencyFailureReportAllowanceBytes(minimumTotal - 1),
    /must reserve at least/u,
  );
});

test("FAILED transition rolls back atomically when a pre-commit fault is injected", (t) => {
  const database = seedRunningCrawlRun();
  t.after(() => database.close());
  assert.throws(
    () =>
      transitionDataGoApiContractRunToFailed(
        database,
        failedTransition(),
        (point) => {
          if (point === "AFTER_FAILED_UPDATE_BEFORE_COMMIT") {
            throw new Error("injected pre-commit failure");
          }
        },
      ),
    /injected pre-commit failure/u,
  );
  assert.deepEqual(
    {
      ...(database
        .prepare(
          `SELECT status, finished_at, fatal_error_count, notes
           FROM crawl_run WHERE run_id = 'run-1'`,
        )
        .get() as Record<string, unknown>),
    },
    {
      status: "RUNNING",
      finished_at: null,
      fatal_error_count: 0,
      notes: JSON.stringify({ state: "started" }),
    },
  );

  transitionDataGoApiContractRunToFailed(database, failedTransition());
  assert.deepEqual(
    {
      ...(database
        .prepare(
          `SELECT status, finished_at, fatal_error_count, fetched_count,
                  unique_count, new_count, changed_count, missing_count, notes
           FROM crawl_run WHERE run_id = 'run-1'`,
        )
        .get() as Record<string, unknown>),
    },
    {
      status: "FAILED",
      finished_at: "2026-07-19T00:00:00.000Z",
      fatal_error_count: 1,
      fetched_count: 7,
      unique_count: 6,
      new_count: 5,
      changed_count: 4,
      missing_count: 3,
      notes: JSON.stringify({ error: "injected" }),
    },
  );
});

test("a post-commit report fault cannot put a FAILED run back into RUNNING", async (t) => {
  const database = seedRunningCrawlRun();
  t.after(() => database.close());
  let reportCalled = false;
  const result = await commitDataGoFailedRunBeforeBestEffortReport({
    database,
    transition: failedTransition(),
    writeFailureReport: () => {
      reportCalled = true;
    },
    faultInjector: (point) => {
      if (point === "AFTER_FAILED_COMMIT_BEFORE_REPORT") {
        throw new Error("injected crash before report");
      }
    },
  });
  assert.equal(result.database_status, "FAILED");
  assert.equal(result.report_written, false);
  assert.match(result.report_error ?? "", /injected crash before report/u);
  assert.equal(reportCalled, false);
  assert.equal(
    (
      database
        .prepare(`SELECT status FROM crawl_run WHERE run_id = 'run-1'`)
        .get() as { status: string }
    ).status,
    "FAILED",
  );
});

test("exhausting either normal derived or disk budget still leaves the crawl FAILED", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "data-go-failed-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const failureMode of ["DERIVED", "DISK"] as const) {
    const database = seedRunningCrawlRun();
    t.after(() => database.close());
    const normalBudget = new DataGoRunByteBudget(
      failureMode === "DERIVED" ? 1 : MEBIBYTE,
      "normal derived artifacts",
    );
    if (failureMode === "DERIVED") normalBudget.consume(1);
    const normalDisk = new DataGoFreeDiskGuard(
      100,
      () => (failureMode === "DISK" ? 100n : BigInt(2 * MEBIBYTE)),
    );
    const reportPath = join(root, `failed-${failureMode.toLowerCase()}.json`);

    const result = await commitDataGoFailedRunBeforeBestEffortReport({
      database,
      transition: failedTransition(),
      writeFailureReport: () => {
        writeDataGoBudgetedJson(
          reportPath,
          { status: "FAILED" },
          normalBudget,
          normalDisk,
        );
      },
    });
    assert.equal(result.database_status, "FAILED");
    assert.equal(result.report_written, false);
    assert.match(
      result.report_error ?? "",
      failureMode === "DERIVED"
        ? /byte budget exceeded/u
        : /free disk reserve would be crossed/u,
    );
    assert.equal(existsSync(reportPath), false);
    assert.equal(
      (
        database
          .prepare(`SELECT status FROM crawl_run WHERE run_id = 'run-1'`)
          .get() as { status: string }
      ).status,
      "FAILED",
    );
  }
});

test("separate emergency allowance emits a bounded minimal report after FAILED commit", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "data-go-emergency-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const database = seedRunningCrawlRun();
  t.after(() => database.close());
  const emergencyTotal =
    DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES +
    DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES +
    1024;
  const reportAllowance =
    dataGoEmergencyFailureReportAllowanceBytes(emergencyTotal);
  const emergencyBudget = new DataGoRunByteBudget(
    reportAllowance,
    "emergency failure report",
  );
  const emergencyDisk = new DataGoFreeDiskGuard(
    100,
    () => BigInt(100 + reportAllowance),
  );
  const reportPath = join(root, "failed.json");
  let emergencyMode: "FULL" | "MINIMAL" | null = null;

  const result = await commitDataGoFailedRunBeforeBestEffortReport({
    database,
    transition: failedTransition(),
    writeFailureReport: () => {
      emergencyMode = writeDataGoEmergencyFailureReport({
        path: reportPath,
        fullReport: {
          status: "FAILED",
          oversized: "x".repeat(16 * 1024),
        },
        minimalReport: (fullReportError) => ({
          run_id: "run-1",
          status: "FAILED",
          emergency_report: {
            mode: "MINIMAL",
            full_report_error: boundedDataGoFailureDiagnostic(
              fullReportError,
              1024,
            ),
          },
        }),
        outputByteBudget: emergencyBudget,
        diskGuard: emergencyDisk,
      }).mode;
    },
  });
  assert.equal(result.database_status, "FAILED");
  assert.equal(result.report_written, true);
  assert.equal(emergencyMode, "MINIMAL");
  const bytes = readFileSync(reportPath);
  const report = JSON.parse(bytes.toString("utf8")) as {
    status: string;
    emergency_report: { mode: string; full_report_error: { truncated: boolean } };
  };
  assert.equal(report.status, "FAILED");
  assert.equal(report.emergency_report.mode, "MINIMAL");
  assert.ok(bytes.byteLength <= DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES);
  assert.equal(emergencyBudget.snapshot().consumed_bytes, bytes.byteLength);
  assert.equal(
    (
      database
        .prepare(`SELECT status FROM crawl_run WHERE run_id = 'run-1'`)
        .get() as { status: string }
    ).status,
    "FAILED",
  );
});

test("emergency report refreshes free space immediately before each write", (t) => {
  const root = mkdtempSync(join(tmpdir(), "data-go-emergency-refresh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let available = 1_000_000n;
  const disk = new DataGoFreeDiskGuard(100, () => available, 1000);
  const budget = new DataGoRunByteBudget(
    2 * DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES,
    "emergency refresh",
  );
  available = 100n;
  const path = join(root, "failed.json");
  assert.throws(
    () =>
      writeDataGoEmergencyFailureReport({
        path,
        fullReport: { status: "FAILED", detail: "full" },
        minimalReport: () => ({ status: "FAILED", mode: "MINIMAL" }),
        outputByteBudget: budget,
        diskGuard: disk,
      }),
    /free disk reserve would be crossed/u,
  );
  assert.equal(existsSync(path), false);
  assert.equal(budget.snapshot().consumed_bytes, 0);
});

test("database telemetry measures main/WAL growth and fails closed at its own limit", (t) => {
  const root = mkdtempSync(join(tmpdir(), "data-go-db-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = join(root, "inventory.sqlite3");
  writeFileSync(databasePath, Buffer.alloc(10));
  writeFileSync(`${databasePath}-wal`, Buffer.alloc(5));
  const start = readDataGoDatabaseStorageSnapshot(databasePath);
  assert.deepEqual(start, {
    database_bytes: "10",
    wal_bytes: "5",
    total_bytes: "15",
  });

  writeFileSync(databasePath, Buffer.alloc(14));
  writeFileSync(`${databasePath}-wal`, Buffer.alloc(9));
  const end = readDataGoDatabaseStorageSnapshot(databasePath);
  const evidence = dataGoDatabaseGrowthEvidence({
    start,
    end,
    maxDatabaseGrowthBytes: 8,
  });
  assert.equal(evidence.database_growth_bytes, "4");
  assert.equal(evidence.wal_growth_bytes, "4");
  assert.equal(evidence.total_growth_bytes, "8");
  assert.equal(evidence.remaining_allowance_bytes, "0");
  assert.equal(evidence.within_allowance, true);
  assert.throws(
    () =>
      assertDataGoDatabaseGrowthBudget({
        start,
        end,
        maxDatabaseGrowthBytes: 7,
      }),
    DataGoResourceBudgetExceededError,
  );
});

test("budgeted JSON charges exact bytes before atomic writes and leaves no temp on refusal", (t) => {
  const root = mkdtempSync(join(tmpdir(), "data-go-json-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "report.json");
  const value = { status: "RUNNING", 한글: "증거" };
  const expected = Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`);
  const budget = new DataGoRunByteBudget(expected, "derived artifacts");
  const diskGuard = new DataGoFreeDiskGuard(1, () => 1_000_000n);
  assert.equal(
    writeDataGoBudgetedJson(path, value, budget, diskGuard),
    expected,
  );
  assert.equal(budget.snapshot().consumed_bytes, expected);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), value);

  const rejectedPath = join(root, "rejected.json");
  const rejectedBudget = new DataGoRunByteBudget(1, "derived artifacts");
  assert.throws(
    () =>
      writeDataGoBudgetedJson(
        rejectedPath,
        value,
        rejectedBudget,
        diskGuard,
      ),
    DataGoResourceBudgetExceededError,
  );
  assert.equal(existsSync(rejectedPath), false);
  assert.equal(
    readdirSync(root).some((name) => name.includes("rejected.json") && name.endsWith(".tmp")),
    false,
  );
  assert.equal(rejectedBudget.snapshot().consumed_bytes, 0);

  const directoryTarget = join(root, "directory-target.json");
  mkdirSync(directoryTarget);
  const writtenThenRejectedBudget = new DataGoRunByteBudget(
    expected,
    "derived artifacts",
  );
  assert.throws(() =>
    writeDataGoBudgetedJson(
      directoryTarget,
      value,
      writtenThenRejectedBudget,
      diskGuard,
    ),
  );
  assert.equal(writtenThenRejectedBudget.snapshot().consumed_bytes, expected);
  assert.equal(
    readdirSync(root).some(
      (name) =>
        name.includes("directory-target.json") && name.endsWith(".tmp"),
    ),
    false,
  );
});
