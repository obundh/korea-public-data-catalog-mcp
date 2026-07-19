import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";

import {
  auditRedtableStaticMetadataFromArtifacts,
  redtableSha256,
  type RedtableCollectionCapture,
  type RedtableFetchedArtifact,
} from "../scripts/inventory/redtable-collector-lib.js";
import { openInventoryDatabase } from "../scripts/inventory/db.js";
import { executeRedtableLedgerCommand } from "../scripts/inventory/redtable-ledger-command-lib.js";
import {
  createRedtableLedgerPlan,
  materializeRedtableLedgerArtifacts,
  persistRedtableLedgerPlan,
  REDTABLE_DATASET_RECORD_TYPE,
  REDTABLE_EXPECTED_TOTAL_DATASETS,
  REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS,
  REDTABLE_OPERATION_RECORD_TYPE,
} from "../scripts/inventory/redtable-ledger-lib.js";
import type {
  RedtablePortalContract,
  RedtableSourceId,
} from "../scripts/inventory/redtable-static-contracts.js";
import {
  frozenRedtableFixtureUniverse,
} from "./fixtures/redtable-official-landings.js";

const EPOCH_ID = "redtable-test-epoch";
const FIXED_ISO = "2026-07-19T00:00:00.000Z";
const fixedNow = () => new Date(FIXED_ISO);

interface FixtureCapture {
  contracts: RedtablePortalContract[];
  capture: RedtableCollectionCapture;
}

function fetchedArtifact(
  kind: "LANDING_HTML" | "DOCUMENTATION_PDF",
  url: string,
  body: Uint8Array,
): RedtableFetchedArtifact {
  return {
    requested_url: url,
    final_url: url,
    kind,
    content_type:
      kind === "LANDING_HTML"
        ? "text/html; charset=UTF-8"
        : "application/pdf",
    body,
    sha256: redtableSha256(body),
  };
}

function buildFixtureCapture(
  mutate?: (
    artifacts: ReturnType<typeof frozenRedtableFixtureUniverse>["artifacts"],
  ) => void,
): FixtureCapture {
  const fixture = frozenRedtableFixtureUniverse();
  mutate?.(fixture.artifacts);
  const report = auditRedtableStaticMetadataFromArtifacts(fixture.artifacts, {
    contracts: fixture.contracts,
    now: fixedNow,
  });
  const captured: RedtableCollectionCapture["artifacts_by_source"] = {};
  for (const contract of fixture.contracts) {
    const artifacts = fixture.artifacts[contract.source_id];
    const landingBody = new TextEncoder().encode(artifacts.landing_html);
    captured[contract.source_id] = {
      landing: fetchedArtifact(
        "LANDING_HTML",
        contract.landing_url,
        landingBody,
      ),
      documentation: fetchedArtifact(
        "DOCUMENTATION_PDF",
        contract.documentation_url,
        artifacts.documentation_pdf,
      ),
    };
  }
  return {
    contracts: fixture.contracts,
    capture: { report, artifacts_by_source: captured },
  };
}

function operationalPartialCapture(input: FixtureCapture): FixtureCapture {
  assert.equal(input.capture.report.status, "COMPLETE");
  return {
    contracts: input.contracts,
    capture: {
      ...input.capture,
      report: {
        ...input.capture.report,
        status: "PARTIAL",
        publishable: false,
        published_operation_count: 0,
        portals: [],
        operations: [],
        payload_sha256: null,
        failures: [
          {
            source_id: "redtable-seoul",
            error: "operator interrupted after complete validation but before publication",
          },
        ],
      },
    },
  };
}

function temporaryDatabase(
  context: TestContext,
  contracts: readonly RedtablePortalContract[],
): { root: string; database: DatabaseSync } {
  const root = mkdtempSync(join(tmpdir(), "redtable-ledger-"));
  const database = openInventoryDatabase(join(root, "census.sqlite3"));
  context.after(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  database
    .prepare(
      `INSERT INTO census_epoch (
        epoch_id, cutoff_at, scope_policy_version, state, created_at
      ) VALUES (?, ?, 'test-v1', 'OPEN', ?)`,
    )
    .run(EPOCH_ID, FIXED_ISO, FIXED_ISO);
  const insertSource = database.prepare(
    `INSERT INTO source_registry (
      source_id, name, official_owner, base_url, authority_level,
      collector_type, enumeration_url, auth_env_var, review_state, enabled,
      discovered_from, notes, last_checked_at
    ) VALUES (?, ?, ?, ?, 'OWNER', 'MANUAL_REVIEW', ?, NULL,
              'OFFICIAL_URL_VERIFIED', 1, 'redtable-ledger-test', '', NULL)`,
  );
  for (const contract of contracts) {
    insertSource.run(
      contract.source_id,
      contract.service_title,
      contract.provider,
      contract.landing_url,
      contract.landing_url,
    );
  }
  return { root, database };
}

function scalar(database: DatabaseSync, sql: string, ...values: unknown[]): number {
  const row = database.prepare(sql).get(...values) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) throw new Error(`scalar query returned no row: ${sql}`);
  return Number(Object.values(row)[0]);
}

function planFor(
  fixture: FixtureCapture,
  runGroupId: string,
  disposition?: "CONTRACT_DRIFT_FAILED_CLOSED" | "OPERATIONAL_PARTIAL",
) {
  return createRedtableLedgerPlan({
    capture: fixture.capture,
    contracts: fixture.contracts,
    epoch_id: EPOCH_ID,
    run_group_id: runGroupId,
    fetched_at: FIXED_ISO,
    unpublishable_disposition: disposition,
  });
}

test("complete ledger batch writes 113 operations plus 8 supporting datasets with explicit hierarchy", (context) => {
  const fixture = buildFixtureCapture();
  const { root, database } = temporaryDatabase(context, fixture.contracts);
  const plan = planFor(fixture, "redtable-complete-001");
  assert.equal(plan.all_sources_complete, true);
  assert.equal(plan.runs.length, 8);
  assert.equal(
    plan.runs.reduce((sum, run) => sum + run.observations.length, 0),
    REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS,
  );
  assert.equal(
    plan.runs.reduce(
      (sum, run) =>
        sum +
        run.observations.filter(
          (observation) =>
            observation.record_type === REDTABLE_OPERATION_RECORD_TYPE,
        ).length,
      0,
    ),
    113,
  );
  assert.equal(
    plan.runs.reduce(
      (sum, run) =>
        sum +
        run.observations.filter(
          (observation) =>
            observation.record_type === REDTABLE_DATASET_RECORD_TYPE,
        ).length,
      0,
    ),
    REDTABLE_EXPECTED_TOTAL_DATASETS,
  );
  const materialized = materializeRedtableLedgerArtifacts(
    root,
    plan,
    fixture.capture,
  );
  assert.equal(materialized.created_paths.length, 16);
  assert.equal(materialized.existing_paths.length, 0);
  const materializedAgain = materializeRedtableLedgerArtifacts(
    root,
    plan,
    fixture.capture,
  );
  assert.equal(materializedAgain.created_paths.length, 0);
  assert.equal(materializedAgain.existing_paths.length, 16);

  const result = persistRedtableLedgerPlan(database, plan, {
    contracts: fixture.contracts,
  });
  assert.equal(result.runs.length, 8);
  assert.equal(result.runs.reduce((sum, run) => sum + run.new_count, 0), 113);
  assert.equal(
    result.runs.reduce(
      (sum, run) => sum + run.supporting_dataset_new_count,
      0,
    ),
    REDTABLE_EXPECTED_TOTAL_DATASETS,
  );
  assert.equal(
    result.runs.reduce(
      (sum, run) => sum + run.official_operation_observation_count,
      0,
    ),
    113,
  );
  assert.equal(
    result.runs.reduce(
      (sum, run) => sum + run.supporting_dataset_observation_count,
      0,
    ),
    REDTABLE_EXPECTED_TOTAL_DATASETS,
  );
  assert.equal(result.runs.reduce((sum, run) => sum + run.changed_count, 0), 0);
  assert.equal(result.runs.reduce((sum, run) => sum + run.missing_count, 0), 0);
  assert.equal(scalar(database, "SELECT COUNT(*) FROM crawl_run"), 8);
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM crawl_run WHERE status = 'COMPLETE'"),
    8,
  );
  assert.equal(scalar(database, "SELECT COUNT(*) FROM raw_artifact"), 16);
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM raw_artifact_occurrence"),
    16,
  );
  assert.equal(
    scalar(
      database,
      `SELECT COUNT(*) FROM raw_artifact_occurrence occurrence
       LEFT JOIN raw_artifact artifact
         ON artifact.source_id = occurrence.source_id
        AND artifact.sha256 = occurrence.artifact_sha256
       WHERE artifact.artifact_id IS NULL`,
    ),
    0,
  );
  assert.equal(
    scalar(
      database,
      "SELECT COUNT(*) FROM source_observation WHERE record_type = ?",
      REDTABLE_OPERATION_RECORD_TYPE,
    ),
    113,
  );
  assert.equal(
    scalar(
      database,
      "SELECT COUNT(*) FROM source_observation WHERE record_type = ?",
      REDTABLE_DATASET_RECORD_TYPE,
    ),
    REDTABLE_EXPECTED_TOTAL_DATASETS,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(DISTINCT record_type) FROM source_observation"),
    2,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM source_snapshot_member"),
    REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM mcp_checklist WHERE status = 'BLOCKED_AUTH'"),
    REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM count_reconciliation WHERE status = 'RESOLVED'"),
    8,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM source_registry WHERE last_checked_at IS NOT NULL"),
    0,
  );
  const datasetRows = database
    .prepare(
      `SELECT observation_id, source_id, title, description, provider_name,
              landing_url, payload_json
       FROM source_observation
       WHERE record_type = ?
       ORDER BY source_id`,
    )
    .all(REDTABLE_DATASET_RECORD_TYPE) as Array<{
    observation_id: string;
    source_id: RedtableSourceId;
    title: string;
    description: string;
    provider_name: string;
    landing_url: string;
    payload_json: string;
  }>;
  const datasetsBySource = new Map(
    datasetRows.map((row) => [row.source_id, row] as const),
  );
  for (const contract of fixture.contracts) {
    const row = datasetsBySource.get(contract.source_id);
    assert.ok(row);
    assert.equal(row.title, contract.service_title);
    assert.equal(row.description, contract.service_description);
    assert.equal(row.provider_name, contract.provider);
    assert.equal(row.landing_url, contract.landing_url);
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    assert.equal(payload.record_role, "DATASET");
    assert.equal(payload.hierarchy_level, "DATASET");
    assert.equal(payload.count_scope, "SUPPORTING_DATASET");
    assert.equal(payload.non_data, false);
    assert.equal(payload.service_title, contract.service_title);
    assert.equal(payload.service_description, contract.service_description);
    assert.equal(payload.provider, contract.provider);
    assert.equal(payload.landing_url, contract.landing_url);
    assert.equal(payload.documentation_url, contract.documentation_url);
    assert.equal(
      (payload.operation_relationships as unknown[]).length,
      contract.expected_operation_count,
    );
  }
  const operationRows = database
    .prepare(
      `SELECT source_id, payload_json
       FROM source_observation
       WHERE record_type = ?`,
    )
    .all(REDTABLE_OPERATION_RECORD_TYPE) as Array<{
    source_id: RedtableSourceId;
    payload_json: string;
  }>;
  for (const row of operationRows) {
    const dataset = datasetsBySource.get(row.source_id);
    assert.ok(dataset);
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    assert.equal(payload.record_role, "DATA_OPERATION");
    assert.equal(payload.hierarchy_level, "OPENAPI_OPERATION");
    assert.equal(payload.count_scope, "OFFICIAL_OPERATION");
    assert.equal(payload.non_data, false);
    assert.equal(payload.parent_dataset_record_type, REDTABLE_DATASET_RECORD_TYPE);
    assert.equal(payload.parent_dataset_observation_id, dataset.observation_id);
    assert.equal(payload.relationship_to_parent, "OPERATION_OF_DATASET");
    const evidence = payload.relationship_evidence as Record<string, unknown>;
    assert.equal(evidence.landing_url, dataset.landing_url);
    assert.equal(typeof evidence.documentation_sha256, "string");
    assert.equal(typeof evidence.operation_id, "string");
  }
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM pragma_foreign_key_check"),
    0,
  );
  assert.throws(
    () =>
      database.exec(
        "DELETE FROM raw_artifact WHERE artifact_id = (SELECT artifact_id FROM raw_artifact LIMIT 1)",
      ),
    /FOREIGN KEY constraint failed/u,
  );
});

test("second complete pass is zero-delta while artifacts retain run-local occurrences", (context) => {
  const fixture = buildFixtureCapture();
  const { database } = temporaryDatabase(context, fixture.contracts);
  const first = persistRedtableLedgerPlan(
    database,
    planFor(fixture, "redtable-repeat-001"),
    { contracts: fixture.contracts },
  );
  const second = persistRedtableLedgerPlan(
    database,
    planFor(fixture, "redtable-repeat-002"),
    { contracts: fixture.contracts },
  );
  assert.equal(first.runs.reduce((sum, run) => sum + run.new_count, 0), 113);
  assert.equal(
    first.runs.reduce(
      (sum, run) => sum + run.supporting_dataset_new_count,
      0,
    ),
    REDTABLE_EXPECTED_TOTAL_DATASETS,
  );
  assert.ok(
    second.runs.every(
      (run) =>
        run.new_count === 0 &&
        run.changed_count === 0 &&
        run.missing_count === 0 &&
        run.supporting_dataset_new_count === 0 &&
        run.supporting_dataset_changed_count === 0 &&
        run.supporting_dataset_missing_count === 0,
    ),
  );
  assert.equal(scalar(database, "SELECT COUNT(*) FROM crawl_run"), 16);
  assert.equal(scalar(database, "SELECT COUNT(*) FROM raw_artifact"), 16);
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM raw_artifact_occurrence"),
    32,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM source_observation"),
    REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM source_snapshot_member"),
    REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS * 2,
  );
  assert.equal(
    scalar(
      database,
      "SELECT COUNT(*) FROM count_reconciliation WHERE consecutive_identical_full_runs = 2",
    ),
    8,
  );
  assert.equal(
    scalar(database, "SELECT SUM(reported_value) FROM count_reconciliation"),
    113,
  );
  assert.equal(
    scalar(database, "SELECT SUM(observed_value) FROM count_reconciliation"),
    113,
  );
  assert.equal(
    scalar(database, "SELECT SUM(new_count) FROM crawl_run"),
    113,
  );
});

test("supporting dataset changed/missing deltas stay separate from official operation counts", (context) => {
  const fixture = buildFixtureCapture();
  const { database } = temporaryDatabase(context, fixture.contracts);
  const sourceId = fixture.contracts[0]!.source_id;
  const firstRunGroup = "redtable-dataset-delta-001";
  const firstRunId = `${firstRunGroup}--${sourceId}`;
  persistRedtableLedgerPlan(database, planFor(fixture, firstRunGroup), {
    contracts: fixture.contracts,
  });
  database
    .prepare(
      `UPDATE source_observation
       SET payload_sha256 = ?
       WHERE source_id = ? AND record_type = ?`,
    )
    .run("f".repeat(64), sourceId, REDTABLE_DATASET_RECORD_TYPE);
  database
    .prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name, landing_url,
        source_modified_at, payload_json, payload_sha256, active_in_source,
        first_seen_at, last_seen_at, first_run_id, last_run_id
      ) VALUES (?, ?, ?, ?, ?, '', ?, '', ?, ?, NULL, '{}', ?, 1, ?, ?, ?, ?)`,
    )
    .run(
      "legacy-stale-redtable-dataset-observation",
      sourceId,
      "dataset:legacy-stale",
      REDTABLE_DATASET_RECORD_TYPE,
      "legacy stale dataset",
      "TOURISM_OPEN_API_DATASET",
      fixture.contracts[0]!.provider,
      fixture.contracts[0]!.landing_url,
      "0".repeat(64),
      FIXED_ISO,
      FIXED_ISO,
      firstRunId,
      firstRunId,
    );

  const result = persistRedtableLedgerPlan(
    database,
    planFor(fixture, "redtable-dataset-delta-002"),
    { contracts: fixture.contracts },
  );
  assert.ok(
    result.runs.every(
      (run) =>
        run.new_count === 0 &&
        run.changed_count === 0 &&
        run.missing_count === 0,
    ),
  );
  assert.equal(
    result.runs.reduce(
      (sum, run) => sum + run.supporting_dataset_new_count,
      0,
    ),
    0,
  );
  assert.equal(
    result.runs.reduce(
      (sum, run) => sum + run.supporting_dataset_changed_count,
      0,
    ),
    1,
  );
  assert.equal(
    result.runs.reduce(
      (sum, run) => sum + run.supporting_dataset_missing_count,
      0,
    ),
    1,
  );
  assert.equal(
    scalar(database, "SELECT SUM(changed_count + missing_count) FROM crawl_run"),
    0,
  );
  assert.equal(
    scalar(
      database,
      `SELECT COUNT(*) FROM source_observation
       WHERE record_type = ? AND active_in_source = 0`,
      REDTABLE_DATASET_RECORD_TYPE,
    ),
    1,
  );
  assert.equal(
    scalar(
      database,
      `SELECT COUNT(*) FROM source_observation
       WHERE record_type = ? AND active_in_source = 1`,
      REDTABLE_DATASET_RECORD_TYPE,
    ),
    REDTABLE_EXPECTED_TOTAL_DATASETS,
  );
});

test("injected mid-batch failure rolls back every one of the 8 runs and child rows", (context) => {
  const fixture = buildFixtureCapture();
  const { database } = temporaryDatabase(context, fixture.contracts);
  database.exec(
    `CREATE TRIGGER inject_redtable_failure
     BEFORE INSERT ON crawl_run
     WHEN NEW.source_id = 'redtable-gwangju'
     BEGIN
       SELECT RAISE(ABORT, 'injected Redtable transaction failure');
     END`,
  );
  assert.throws(
    () =>
      persistRedtableLedgerPlan(
        database,
        planFor(fixture, "redtable-rollback-001"),
        { contracts: fixture.contracts },
      ),
    /injected Redtable transaction failure/u,
  );
  for (const table of [
    "crawl_run",
    "raw_artifact",
    "raw_artifact_occurrence",
    "source_observation",
    "source_snapshot_member",
    "mcp_checklist",
    "count_reconciliation",
  ]) {
    assert.equal(scalar(database, `SELECT COUNT(*) FROM ${table}`), 0, table);
  }
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM pragma_foreign_key_check"),
    0,
  );
});

test("one contract drift marks all 8 runs FAILED and never deactivates prior observations", (context) => {
  const complete = buildFixtureCapture();
  const { database } = temporaryDatabase(context, complete.contracts);
  persistRedtableLedgerPlan(
    database,
    planFor(complete, "redtable-before-drift"),
    { contracts: complete.contracts },
  );
  const beforeLastRuns = database
    .prepare(
      "SELECT observation_id, last_run_id FROM source_observation ORDER BY observation_id",
    )
    .all() as Array<{ observation_id: string; last_run_id: string }>;
  const drift = buildFixtureCapture((artifacts) => {
    const id: RedtableSourceId = "redtable-seoul";
    artifacts[id].landing_html = artifacts[id].landing_html.replace(
      /<tr><td>13<\/td>[\s\S]*?<\/tr>/u,
      "",
    );
  });
  assert.equal(drift.capture.report.status, "PARTIAL");
  const failedPlan = planFor(drift, "redtable-contract-drift");
  assert.equal(failedPlan.all_sources_complete, false);
  assert.ok(failedPlan.runs.every((run) => run.status === "FAILED"));
  assert.ok(failedPlan.runs.every((run) => run.observations.length === 0));
  const result = persistRedtableLedgerPlan(database, failedPlan, {
    contracts: drift.contracts,
  });
  assert.ok(
    result.runs.every(
      (run) =>
        run.status === "FAILED" &&
        run.new_count === 0 &&
        run.changed_count === 0 &&
        run.missing_count === 0 &&
        run.supporting_dataset_new_count === 0 &&
        run.supporting_dataset_changed_count === 0 &&
        run.supporting_dataset_missing_count === 0,
    ),
  );
  assert.equal(
    scalar(
      database,
      "SELECT COUNT(*) FROM crawl_run WHERE run_id LIKE 'redtable-contract-drift%' AND status = 'FAILED' AND fatal_error_count = 1",
    ),
    8,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM source_observation WHERE active_in_source = 1"),
    REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM source_snapshot_member"),
    REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS,
  );
  assert.deepEqual(
    database
      .prepare(
        "SELECT observation_id, last_run_id FROM source_observation ORDER BY observation_id",
      )
      .all(),
    beforeLastRuns,
  );
  assert.equal(
    scalar(
      database,
      "SELECT COUNT(*) FROM count_reconciliation WHERE consecutive_identical_full_runs = 1",
    ),
    8,
  );
});

test("operational PARTIAL runs retain evidence without snapshots, reconciliation, or deactivation", (context) => {
  const complete = buildFixtureCapture();
  const { database } = temporaryDatabase(context, complete.contracts);
  persistRedtableLedgerPlan(
    database,
    planFor(complete, "redtable-before-partial"),
    { contracts: complete.contracts },
  );
  const partial = operationalPartialCapture(complete);
  const partialPlan = planFor(
    partial,
    "redtable-operational-partial",
    "OPERATIONAL_PARTIAL",
  );
  assert.ok(partialPlan.runs.every((run) => run.status === "PARTIAL"));
  persistRedtableLedgerPlan(database, partialPlan, {
    contracts: partial.contracts,
  });
  assert.equal(
    scalar(
      database,
      "SELECT COUNT(*) FROM crawl_run WHERE run_id LIKE 'redtable-operational-partial%' AND status = 'PARTIAL' AND fatal_error_count = 0",
    ),
    8,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM source_observation WHERE active_in_source = 1"),
    REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS,
  );
  assert.equal(
    scalar(database, "SELECT COUNT(*) FROM source_snapshot_member"),
    REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS,
  );
  assert.equal(scalar(database, "SELECT COUNT(*) FROM count_reconciliation"), 8);
});

test("dry-run command never opens a database or materializes artifacts", async () => {
  const fixture = buildFixtureCapture();
  let openCalls = 0;
  let materializeCalls = 0;
  const result = await executeRedtableLedgerCommand(
    {
      mode: "DRY_RUN",
      epoch_id: EPOCH_ID,
      run_group_id: "redtable-dry-run",
    },
    {
      collect: async () => fixture.capture,
      contracts: fixture.contracts,
      openDatabase: () => {
        openCalls += 1;
        throw new Error("dry-run opened a database");
      },
      materialize: (..._arguments) => {
        materializeCalls += 1;
        throw new Error("dry-run materialized artifacts");
      },
    },
  );
  assert.equal(result.mode, "DRY_RUN");
  assert.equal(result.persisted, null);
  assert.equal(result.plan.all_sources_complete, true);
  assert.equal(
    result.plan.runs.reduce(
      (sum, run) =>
        sum +
        run.observations.filter(
          (observation) =>
            observation.count_scope === "OFFICIAL_OPERATION",
        ).length,
      0,
    ),
    113,
  );
  assert.equal(
    result.plan.runs.reduce(
      (sum, run) =>
        sum +
        run.observations.filter(
          (observation) =>
            observation.count_scope === "SUPPORTING_DATASET",
        ).length,
      0,
    ),
    REDTABLE_EXPECTED_TOTAL_DATASETS,
  );
  assert.equal(openCalls, 0);
  assert.equal(materializeCalls, 0);
});

test("APPLY boundary rejects missing explicit confirmation before collection or DB access", async () => {
  let collectCalls = 0;
  let openCalls = 0;
  await assert.rejects(
    executeRedtableLedgerCommand(
      {
        mode: "APPLY",
        epoch_id: EPOCH_ID,
        run_group_id: "redtable-unconfirmed-apply",
        database_path: "explicit.sqlite3",
        artifact_root: "explicit-artifacts",
      },
      {
        collect: async () => {
          collectCalls += 1;
          return buildFixtureCapture().capture;
        },
        openDatabase: () => {
          openCalls += 1;
          throw new Error("unconfirmed apply opened a database");
        },
        materialize: materializeRedtableLedgerArtifacts,
      },
    ),
    /requires --confirm APPLY_REDTABLE_LEDGER/u,
  );
  assert.equal(collectCalls, 0);
  assert.equal(openCalls, 0);
});
