import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  DATA_GO_CONTRACT_PUBLISH_IO_CHUNK_BYTES,
  DataGoContractPublishJournalError,
  prepareDataGoContractPublishJournal,
  publishDataGoContractStablePointer,
  readDataGoContractPublishJournal,
  recoverDataGoContractPublishJournal,
  type DataGoContractPublishDatabaseState,
  type DataGoContractPublishJournal,
  type DataGoContractPublishRunStatus,
} from "../scripts/inventory/data-go-api-contract-publish-journal.js";

const SOURCE_ID = "data-go-kr-api-contracts";
const EPOCH_ID = "kr-public-data-test";
const RUN_ID = "data-go-contract-run-test";

interface Fixture {
  root: string;
  reportPath: string;
  runRegistryPath: string;
  portablePath: string;
  stablePath: string;
  journalPath: string;
  previousStable: Buffer;
  expectedStable: Buffer;
  database: DatabaseSync;
  finalizeCalls: { count: number };
  location: {
    repositoryRoot: string;
    journalPath: string;
    expectedSourceId: string;
    expectedStableTargetPath: string;
  };
  readDatabaseState: (
    journal: Readonly<DataGoContractPublishJournal>,
  ) => DataGoContractPublishDatabaseState;
  finalizeDatabase: (
    journal: Readonly<DataGoContractPublishJournal>,
  ) => void;
  close: () => void;
}

function jsonBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function createFixture(initialStatus: DataGoContractPublishRunStatus = "RUNNING"): Fixture {
  const root = mkdtempSync(join(tmpdir(), "data-go-publish-journal-"));
  const reportPath = join(root, "inventory", "reports", `${RUN_ID}.json`);
  const runRegistryPath = join(
    root,
    "inventory",
    "raw",
    RUN_ID,
    "contract-registry.json",
  );
  const portablePath = join(
    root,
    "inventory",
    "raw",
    RUN_ID,
    "normalized-contract-snapshot.json",
  );
  const stablePath = join(root, "inventory", "exports", "data-go-kr-api-contracts.json");
  const journalPath = join(
    root,
    "inventory",
    "publish-journal",
    "data-go-kr-api-contracts.pending.json",
  );
  for (const path of [reportPath, runRegistryPath, portablePath, stablePath]) {
    // The fixture uses the module under test to create journal/target parents,
    // but immutable run artifact parents must exist before their files do.
    mkdirSync(dirname(path), { recursive: true });
  }
  const expectedStable = jsonBytes({
    schema_version: "data-go-kr-api-contract-registry-v1",
    run_id: RUN_ID,
    source_id: SOURCE_ID,
    status: "COMPLETE",
    observations: 12_061,
  });
  const previousStable = jsonBytes({
    schema_version: "data-go-kr-api-contract-registry-v1",
    run_id: "previous-complete-run",
    source_id: SOURCE_ID,
    status: "COMPLETE",
  });
  writeFileSync(
    reportPath,
    jsonBytes({
      run_id: RUN_ID,
      epoch_id: EPOCH_ID,
      source_id: SOURCE_ID,
      status: "COMPLETE",
      normalized_contract_snapshot: "normalized-contract-snapshot.json",
    }),
  );
  writeFileSync(runRegistryPath, expectedStable);
  writeFileSync(
    portablePath,
    jsonBytes({
      schema_version: "data-go-kr-normalized-contract-snapshot-v1",
      source_id: SOURCE_ID,
      observations: [],
    }),
  );
  writeFileSync(stablePath, previousStable);

  const database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE crawl_run (
      run_id TEXT PRIMARY KEY,
      status TEXT NOT NULL
    );
    CREATE TABLE publish_reconciliation (
      run_id TEXT PRIMARY KEY,
      finalized INTEGER NOT NULL CHECK (finalized = 1)
    );
  `);
  database
    .prepare(`INSERT INTO crawl_run (run_id, status) VALUES (?, ?)`)
    .run(RUN_ID, initialStatus);
  const finalizeCalls = { count: 0 };
  const readDatabaseState = (
    journal: Readonly<DataGoContractPublishJournal>,
  ): DataGoContractPublishDatabaseState => {
    assert.equal(journal.run_id, RUN_ID);
    const run = database
      .prepare(`SELECT status FROM crawl_run WHERE run_id = ?`)
      .get(journal.run_id) as { status: DataGoContractPublishRunStatus } | undefined;
    const reconciliation = database
      .prepare(`SELECT finalized FROM publish_reconciliation WHERE run_id = ?`)
      .get(journal.run_id) as { finalized: number } | undefined;
    return {
      runStatus: run?.status ?? "MISSING",
      reconciliationFinalized: reconciliation?.finalized === 1,
    };
  };
  const finalizeDatabase = (journal: Readonly<DataGoContractPublishJournal>): void => {
    finalizeCalls.count += 1;
    database.exec("BEGIN IMMEDIATE");
    try {
      database
        .prepare(
          `INSERT INTO publish_reconciliation (run_id, finalized)
           VALUES (?, 1)
           ON CONFLICT(run_id) DO UPDATE SET finalized = 1`,
        )
        .run(journal.run_id);
      const update = database
        .prepare(
          `UPDATE crawl_run SET status = 'COMPLETE'
           WHERE run_id = ? AND status IN ('RUNNING', 'COMPLETE')`,
        )
        .run(journal.run_id);
      assert.equal(update.changes, 1);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  };
  const location = {
    repositoryRoot: root,
    journalPath,
    expectedSourceId: SOURCE_ID,
    expectedStableTargetPath: stablePath,
  };
  return {
    root,
    reportPath,
    runRegistryPath,
    portablePath,
    stablePath,
    journalPath,
    previousStable,
    expectedStable,
    database,
    finalizeCalls,
    location,
    readDatabaseState,
    finalizeDatabase,
    close: () => {
      database.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function prepare(fixture: Fixture): DataGoContractPublishJournal {
  return prepareDataGoContractPublishJournal({
    repositoryRoot: fixture.root,
    journalPath: fixture.journalPath,
    sourceId: SOURCE_ID,
    epochId: EPOCH_ID,
    runId: RUN_ID,
    reportPath: fixture.reportPath,
    runRegistryPath: fixture.runRegistryPath,
    portableArtifacts: [
      { artifactId: "normalized-contract-snapshot", path: fixture.portablePath },
    ],
    stableTargetPath: fixture.stablePath,
    now: () => "2026-07-19T03:00:00.000Z",
  });
}

function assertJournalError(
  error: unknown,
  expectedCode: DataGoContractPublishJournalError["code"],
): boolean {
  assert.ok(error instanceof DataGoContractPublishJournalError);
  assert.equal(error.code, expectedCode);
  return true;
}

test("recovery completes a crash before the stable rename and is idempotent", async () => {
  const fixture = createFixture();
  try {
    prepare(fixture);
    assert.throws(
      () =>
        publishDataGoContractStablePointer({
          ...fixture.location,
          faultInjector: (point) => {
            if (point === "BEFORE_STABLE_RENAME") throw new Error("simulated power loss");
          },
        }),
      /simulated power loss/,
    );
    assert.deepEqual(readFileSync(fixture.stablePath), fixture.previousStable);
    assert.equal(
      readDataGoContractPublishJournal(fixture.location)?.phase,
      "PREPARED",
    );

    const recovered = await recoverDataGoContractPublishJournal({
      ...fixture.location,
      readDatabaseState: fixture.readDatabaseState,
      finalizeDatabase: fixture.finalizeDatabase,
    });
    assert.deepEqual(recovered, {
      status: "RECOVERED",
      run_id: RUN_ID,
      stable_published: true,
      database_finalized: true,
    });
    assert.deepEqual(readFileSync(fixture.stablePath), fixture.expectedStable);
    assert.equal(fixture.readDatabaseState(prepareIdentity()).runStatus, "COMPLETE");
    assert.equal(fixture.finalizeCalls.count, 1);

    assert.deepEqual(
      await recoverDataGoContractPublishJournal({
        ...fixture.location,
        readDatabaseState: fixture.readDatabaseState,
        finalizeDatabase: fixture.finalizeDatabase,
      }),
      {
        status: "NO_PENDING_JOURNAL",
        run_id: null,
        stable_published: false,
        database_finalized: false,
      },
    );
    assert.equal(fixture.finalizeCalls.count, 1);
  } finally {
    fixture.close();
  }
});

test("recovery recognizes a crash after stable rename but before journal phase update", async () => {
  const fixture = createFixture();
  try {
    prepare(fixture);
    assert.throws(
      () =>
        publishDataGoContractStablePointer({
          ...fixture.location,
          faultInjector: (point) => {
            if (point === "AFTER_STABLE_RENAME") throw new Error("simulated SIGKILL");
          },
        }),
      /simulated SIGKILL/,
    );
    assert.deepEqual(readFileSync(fixture.stablePath), fixture.expectedStable);
    assert.equal(
      readDataGoContractPublishJournal(fixture.location)?.phase,
      "PREPARED",
    );

    const recovered = await recoverDataGoContractPublishJournal({
      ...fixture.location,
      readDatabaseState: fixture.readDatabaseState,
      finalizeDatabase: fixture.finalizeDatabase,
    });
    assert.equal(recovered.status, "RECOVERED");
    assert.equal(recovered.stable_published, false);
    assert.equal(recovered.database_finalized, true);
    assert.equal(fixture.finalizeCalls.count, 1);
    assert.equal(readDataGoContractPublishJournal(fixture.location), null);
  } finally {
    fixture.close();
  }
});

test("recovery after committed DB finalization does not finalize twice", async () => {
  const fixture = createFixture();
  try {
    prepare(fixture);
    await assert.rejects(
      recoverDataGoContractPublishJournal({
        ...fixture.location,
        readDatabaseState: fixture.readDatabaseState,
        finalizeDatabase: fixture.finalizeDatabase,
        faultInjector: (point) => {
          if (point === "AFTER_DATABASE_FINALIZE") {
            throw new Error("simulated crash after COMMIT");
          }
        },
      }),
      /simulated crash after COMMIT/,
    );
    assert.equal(fixture.finalizeCalls.count, 1);
    assert.equal(fixture.readDatabaseState(prepareIdentity()).runStatus, "COMPLETE");
    assert.equal(
      readDataGoContractPublishJournal(fixture.location)?.phase,
      "STABLE_PUBLISHED",
    );

    const recovered = await recoverDataGoContractPublishJournal({
      ...fixture.location,
      readDatabaseState: fixture.readDatabaseState,
      finalizeDatabase: fixture.finalizeDatabase,
    });
    assert.equal(recovered.status, "RECOVERED");
    assert.equal(recovered.database_finalized, false);
    assert.equal(fixture.finalizeCalls.count, 1);
    assert.equal(readDataGoContractPublishJournal(fixture.location), null);
  } finally {
    fixture.close();
  }
});

test("a crash after the database-finalized journal phase only needs cleanup", async () => {
  const fixture = createFixture();
  try {
    prepare(fixture);
    await assert.rejects(
      recoverDataGoContractPublishJournal({
        ...fixture.location,
        readDatabaseState: fixture.readDatabaseState,
        finalizeDatabase: fixture.finalizeDatabase,
        faultInjector: (point) => {
          if (point === "AFTER_DATABASE_PHASE_UPDATE") {
            throw new Error("simulated crash before journal unlink");
          }
        },
      }),
      /simulated crash before journal unlink/,
    );
    assert.equal(fixture.finalizeCalls.count, 1);
    assert.equal(
      readDataGoContractPublishJournal(fixture.location)?.phase,
      "DATABASE_FINALIZED",
    );

    const recovered = await recoverDataGoContractPublishJournal({
      ...fixture.location,
      readDatabaseState: fixture.readDatabaseState,
      finalizeDatabase: fixture.finalizeDatabase,
    });
    assert.deepEqual(recovered, {
      status: "RECOVERED",
      run_id: RUN_ID,
      stable_published: false,
      database_finalized: false,
    });
    assert.equal(fixture.finalizeCalls.count, 1);
    assert.equal(readDataGoContractPublishJournal(fixture.location), null);
  } finally {
    fixture.close();
  }
});

test("the post-COMMIT receipt hook is replayed before a finalized journal can clear", async () => {
  const fixture = createFixture();
  let receiptCalls = 0;
  try {
    prepare(fixture);
    await assert.rejects(
      recoverDataGoContractPublishJournal({
        ...fixture.location,
        readDatabaseState: fixture.readDatabaseState,
        finalizeDatabase: fixture.finalizeDatabase,
        finalizeReceipt: (journal) => {
          receiptCalls += 1;
          assert.equal(journal.phase, "DATABASE_FINALIZED");
          assert.equal(fixture.readDatabaseState(journal).runStatus, "COMPLETE");
          throw new Error("simulated crash during receipt write");
        },
      }),
      /simulated crash during receipt write/,
    );
    assert.equal(receiptCalls, 1);
    assert.equal(
      readDataGoContractPublishJournal(fixture.location)?.phase,
      "DATABASE_FINALIZED",
    );

    const recovered = await recoverDataGoContractPublishJournal({
      ...fixture.location,
      readDatabaseState: fixture.readDatabaseState,
      finalizeDatabase: fixture.finalizeDatabase,
      finalizeReceipt: (journal) => {
        receiptCalls += 1;
        assert.equal(journal.phase, "DATABASE_FINALIZED");
        assert.equal(fixture.readDatabaseState(journal).reconciliationFinalized, true);
      },
    });
    assert.equal(recovered.status, "RECOVERED");
    assert.equal(receiptCalls, 2);
    assert.equal(fixture.finalizeCalls.count, 1);
    assert.equal(readDataGoContractPublishJournal(fixture.location), null);
  } finally {
    fixture.close();
  }
});

test("recovery fails closed for tampered or missing durable state", async (t) => {
  await t.test("portable artifact hash", async () => {
    const fixture = createFixture();
    try {
      prepare(fixture);
      const bytes = readFileSync(fixture.portablePath);
      bytes[0] = bytes[0] === 0x7b ? 0x5b : 0x7b;
      writeFileSync(fixture.portablePath, bytes);
      await assert.rejects(
        recoverDataGoContractPublishJournal({
          ...fixture.location,
          readDatabaseState: fixture.readDatabaseState,
          finalizeDatabase: fixture.finalizeDatabase,
        }),
        (error) => assertJournalError(error, "ARTIFACT_HASH_MISMATCH"),
      );
      assert.deepEqual(readFileSync(fixture.stablePath), fixture.previousStable);
      assert.equal(fixture.finalizeCalls.count, 0);
    } finally {
      fixture.close();
    }
  });

  await t.test("journal body checksum", async () => {
    const fixture = createFixture();
    try {
      prepare(fixture);
      const journal = JSON.parse(readFileSync(fixture.journalPath, "utf8")) as {
        updated_at: string;
      };
      journal.updated_at = "2026-07-19T03:00:01.000Z";
      writeFileSync(fixture.journalPath, jsonBytes(journal));
      await assert.rejects(
        recoverDataGoContractPublishJournal({
          ...fixture.location,
          readDatabaseState: fixture.readDatabaseState,
          finalizeDatabase: fixture.finalizeDatabase,
        }),
        (error) => assertJournalError(error, "JOURNAL_INTEGRITY_MISMATCH"),
      );
      assert.deepEqual(readFileSync(fixture.stablePath), fixture.previousStable);
      assert.equal(fixture.finalizeCalls.count, 0);
    } finally {
      fixture.close();
    }
  });

  await t.test("missing report", async () => {
    const fixture = createFixture();
    try {
      prepare(fixture);
      unlinkSync(fixture.reportPath);
      await assert.rejects(
        recoverDataGoContractPublishJournal({
          ...fixture.location,
          readDatabaseState: fixture.readDatabaseState,
          finalizeDatabase: fixture.finalizeDatabase,
        }),
        (error) => assertJournalError(error, "ARTIFACT_MISSING"),
      );
      assert.deepEqual(readFileSync(fixture.stablePath), fixture.previousStable);
      assert.equal(fixture.finalizeCalls.count, 0);
    } finally {
      fixture.close();
    }
  });

  await t.test("unexpected stable target", async () => {
    const fixture = createFixture();
    try {
      prepare(fixture);
      writeFileSync(fixture.stablePath, jsonBytes({ unexpected: true }));
      await assert.rejects(
        recoverDataGoContractPublishJournal({
          ...fixture.location,
          readDatabaseState: fixture.readDatabaseState,
          finalizeDatabase: fixture.finalizeDatabase,
        }),
        (error) => assertJournalError(error, "STABLE_TARGET_CONFLICT"),
      );
      assert.equal(fixture.finalizeCalls.count, 0);
    } finally {
      fixture.close();
    }
  });
});

test("an ordinary FAILED run is never published or resurrected", async () => {
  const fixture = createFixture("FAILED");
  try {
    prepare(fixture);
    await assert.rejects(
      recoverDataGoContractPublishJournal({
        ...fixture.location,
        readDatabaseState: fixture.readDatabaseState,
        finalizeDatabase: fixture.finalizeDatabase,
      }),
      (error) => assertJournalError(error, "RUN_NOT_PUBLISHABLE"),
    );
    assert.deepEqual(readFileSync(fixture.stablePath), fixture.previousStable);
    assert.equal(fixture.readDatabaseState(prepareIdentity()).runStatus, "FAILED");
    assert.equal(fixture.finalizeCalls.count, 0);
    assert.equal(
      readDataGoContractPublishJournal(fixture.location)?.phase,
      "PREPARED",
    );
  } finally {
    fixture.close();
  }
});

test("artifact hashing and stable publication cross fixed-size I/O boundaries", () => {
  const fixture = createFixture();
  try {
    const expectedStable = jsonBytes({
      schema_version: "data-go-kr-api-contract-registry-v1",
      run_id: RUN_ID,
      source_id: SOURCE_ID,
      status: "COMPLETE",
      padding: "r".repeat(DATA_GO_CONTRACT_PUBLISH_IO_CHUNK_BYTES * 5 + 137),
    });
    const largePortable = Buffer.alloc(
      DATA_GO_CONTRACT_PUBLISH_IO_CHUNK_BYTES * 7 + 19,
      0x70,
    );
    fixture.expectedStable = expectedStable;
    writeFileSync(fixture.runRegistryPath, expectedStable);
    writeFileSync(fixture.portablePath, largePortable);

    const prepared = prepare(fixture);
    const registryDescriptor = prepared.artifacts.find(
      (artifact) => artifact.role === "RUN_REGISTRY",
    );
    const portableDescriptor = prepared.artifacts.find(
      (artifact) => artifact.role === "PORTABLE",
    );
    assert.equal(registryDescriptor?.byte_length, expectedStable.length);
    assert.equal(portableDescriptor?.byte_length, largePortable.length);
    assert.ok(expectedStable.length > DATA_GO_CONTRACT_PUBLISH_IO_CHUNK_BYTES);
    assert.ok(largePortable.length > DATA_GO_CONTRACT_PUBLISH_IO_CHUNK_BYTES);

    const published = publishDataGoContractStablePointer(fixture.location);
    assert.equal(published.phase, "STABLE_PUBLISHED");
    assert.deepEqual(readFileSync(fixture.stablePath), expectedStable);
  } finally {
    fixture.close();
  }
});

function prepareIdentity(): Readonly<DataGoContractPublishJournal> {
  return {
    schema_version: "data-go-kr-api-contract-publish-journal-v1",
    journal_id: "0".repeat(64),
    source_id: SOURCE_ID,
    epoch_id: EPOCH_ID,
    run_id: RUN_ID,
    expected_database_status: "COMPLETE",
    phase: "PREPARED",
    created_at: "2026-07-19T03:00:00.000Z",
    updated_at: "2026-07-19T03:00:00.000Z",
    artifacts: [],
    stable_publish: {
      source_artifact_id: "run-registry",
      target_path: "inventory/exports/data-go-kr-api-contracts.json",
      byte_length: 0,
      sha256: "0".repeat(64),
      previous_target: null,
    },
    integrity: {
      algorithm: "SHA-256",
      canonical_body_sha256: "0".repeat(64),
    },
  };
}
