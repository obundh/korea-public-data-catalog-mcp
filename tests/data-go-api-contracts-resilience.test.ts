import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import {
  DATA_GO_API_CONTRACT_SOURCE_ID,
  DATA_GO_API_EXPECTED_TOTAL,
  DATA_GO_API_METADATA_RECORD_TYPE,
  DATA_GO_API_METADATA_SOURCE_ID,
  type DataGoApiContractInventoryRecord,
  type DataGoApiCollectorAudit,
  type DataGoApiItemResult,
  type DataGoRawEvidenceRecord,
} from "../scripts/inventory/data-go-api-contracts-collector-lib.js";
import { canonicalJson } from "../scripts/inventory/data-go-api-contracts-lib.js";
import { DataGoRunByteBudget } from "../scripts/inventory/data-go-api-contract-resource-budget.js";
import {
  buildDataGoMetadataParentProvenance,
  DataGoApiContractRunStore,
  finalizeDataGoApiContractRun,
  loadDataGoApiMetadataRows,
  readDataGoApiContractStagingSnapshot,
  upsertDataGoApiContractSource,
  type DataGoRawArtifact,
} from "../scripts/inventory/data-go-api-contracts-store.js";
import {
  EvidenceRouter,
  RawEvidenceBundle,
  type DataGoRawEvidenceBundleLike,
} from "../scripts/inventory/crawl-data-go-kr-api-contracts.js";

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function seedStoreDatabase(path = ":memory:"): DatabaseSync {
  const database = new DatabaseSync(path);
  database.exec(readFileSync(resolve("inventory/schema.sql"), "utf8"));
  database.exec(`
    INSERT INTO census_epoch (
      epoch_id, cutoff_at, scope_policy_version, state, created_at
    ) VALUES (
      'epoch', '2026-07-19T00:00:00.000Z', 'test', 'OPEN',
      '2026-07-19T00:00:00.000Z'
    );
  `);
  upsertDataGoApiContractSource(database, "2026-07-19T00:00:00.000Z");
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES (?, 'epoch', ?, 'FULL', 'test', 'test', ?, ?)`,
    )
    .run(
      "old-contract-run",
      DATA_GO_API_CONTRACT_SOURCE_ID,
      "2026-07-18T00:00:00.000Z",
      "COMPLETE",
    );
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES (?, 'epoch', ?, 'FULL', 'test', 'test', ?, 'RUNNING')`,
    )
    .run(
      "contract-run",
      DATA_GO_API_CONTRACT_SOURCE_ID,
      "2026-07-19T00:00:00.000Z",
    );
  return database;
}

function seedExactMetadataParent(database: DatabaseSync) {
  database.exec("BEGIN IMMEDIATE");
  try {
    database
      .prepare(
        `INSERT INTO source_registry (
          source_id, name, official_owner, base_url, authority_level,
          collector_type, enumeration_url, review_state, enabled,
          discovered_from, notes
        ) VALUES (?, 'metadata', 'owner', 'https://www.data.go.kr/',
          'NATIONAL_CATALOG', 'MANIFEST',
          'https://www.data.go.kr/data/15121937/fileData.do',
          'ENUMERATION_VERIFIED', 1, 'test', '')`,
      )
      .run(DATA_GO_API_METADATA_SOURCE_ID);
    database
      .prepare(
        `INSERT INTO crawl_run (
          run_id, epoch_id, source_id, mode, collector_version, parser_version,
          started_at, finished_at, status, reported_total, fetched_count,
          unique_count, notes
        ) VALUES (
          'metadata-parent-run', 'epoch', ?, 'IMPORT', 'test', 'test', ?, ?,
          'COMPLETE', ?, ?, ?, ?
        )`,
      )
      .run(
        DATA_GO_API_METADATA_SOURCE_ID,
        "2026-07-18T00:00:00.000Z",
        "2026-07-18T00:01:00.000Z",
        DATA_GO_API_EXPECTED_TOTAL,
        DATA_GO_API_EXPECTED_TOTAL,
        DATA_GO_API_EXPECTED_TOTAL,
        JSON.stringify({
          type_counts: { API: DATA_GO_API_EXPECTED_TOTAL },
          internal_checks: { api_count_matches: true },
        }),
      );
    const insertObservation = database.prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name, landing_url,
        source_modified_at, payload_json, payload_sha256, active_in_source,
        first_seen_at, last_seen_at, first_run_id, last_run_id
      ) VALUES (?, ?, ?, ?, ?, '', 'API', ?, ?, ?, NULL, ?, ?, 1, ?, ?, ?, ?)`,
    );
    const insertMember = database.prepare(
      `INSERT INTO source_snapshot_member (run_id, observation_id)
       VALUES ('metadata-parent-run', ?)`,
    );
    for (let index = 1; index <= DATA_GO_API_EXPECTED_TOTAL; index += 1) {
      const apiId = String(index);
      const observationId = `metadata-parent-${apiId}`;
      const payloadJson = canonicalJson({ list_key: apiId });
      insertObservation.run(
        observationId,
        DATA_GO_API_METADATA_SOURCE_ID,
        `api:${apiId}`,
        DATA_GO_API_METADATA_RECORD_TYPE,
        `API ${apiId}`,
        `P${apiId}`,
        `Provider ${apiId}`,
        `https://www.data.go.kr/data/${apiId}/openapi.do`,
        payloadJson,
        sha256(payloadJson),
        "2026-07-18T00:00:00.000Z",
        "2026-07-18T00:00:00.000Z",
        "metadata-parent-run",
        "metadata-parent-run",
      );
      insertMember.run(observationId);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  const rows = loadDataGoApiMetadataRows(database);
  return buildDataGoMetadataParentProvenance(database, rows, "epoch");
}

function canonicalContractState(database: DatabaseSync): unknown {
  const observations = database
    .prepare(
      `SELECT observation_id, external_id, record_type, title, description,
              classification, provider_code, provider_name, landing_url,
              payload_json, payload_sha256, active_in_source, first_seen_at,
              last_seen_at, first_run_id, last_run_id
       FROM source_observation
       WHERE source_id = ?
       ORDER BY record_type, external_id`,
    )
    .all(DATA_GO_API_CONTRACT_SOURCE_ID);
  const checklists = database
    .prepare(
      `SELECT checklist.observation_id, checklist.status,
              checklist.evidence_json, checklist.updated_at
       FROM mcp_checklist AS checklist
       JOIN source_observation AS observation
         ON observation.observation_id = checklist.observation_id
       WHERE observation.source_id = ?
       ORDER BY checklist.observation_id`,
    )
    .all(DATA_GO_API_CONTRACT_SOURCE_ID);
  const snapshots = database
    .prepare(
      `SELECT member.run_id, member.observation_id
       FROM source_snapshot_member AS member
       JOIN source_observation AS observation
         ON observation.observation_id = member.observation_id
       WHERE observation.source_id = ?
       ORDER BY member.run_id, member.observation_id`,
    )
    .all(DATA_GO_API_CONTRACT_SOURCE_ID);
  return JSON.parse(JSON.stringify({ observations, checklists, snapshots }));
}

function contractRunState(database: DatabaseSync): unknown {
  return JSON.parse(
    JSON.stringify(
      database
        .prepare(
          `SELECT run_id, epoch_id, source_id, mode, collector_version,
                  parser_version, started_at, finished_at, status,
                  reported_total, fetched_count, unique_count, new_count,
                  changed_count, missing_count, fatal_error_count,
                  artifact_sha256, notes
           FROM crawl_run
           WHERE run_id = 'contract-run'`,
        )
        .get(),
    ),
  );
}

function linkItem(): DataGoApiItemResult {
  const record: DataGoApiContractInventoryRecord = {
    externalId: "api:6001:link",
    recordType: "DATA_GO_KR_API_LINK",
    title: "API 6001",
    description: "official LINK contract",
    classification: "LINK",
    providerCode: "P6001",
    providerName: "Provider 6001",
    landingUrl: "https://www.data.go.kr/data/6001/openapi.do",
    payload: {
      api_id: "6001",
      official_outbound_url: "https://owner.example.go.kr/6001",
    },
    checklistStatus: "ACCESS_EVIDENCE_READY",
  };
  return {
    records: [record],
    summary: {
      apiId: "6001",
      apiType: "LINK",
      state: "LINK",
      discoveredMode: "LINK",
      terminalComplete: true,
      pageHttpStatus: 200,
      pageSha256: sha256("page"),
      publicDataDetailPk: "uddi:6001",
      outboundLinkUrl: "https://owner.example.go.kr/6001",
      externalSwaggerSha256: null,
      discoveredOperationCount: 0,
      parsedOperationCount: 0,
      completeOperationCount: 0,
      requestFieldCount: 0,
      responseFieldCount: 0,
      protocols: ["HTTPS"],
      authenticationVariables: [],
      blocker: null,
      recordCount: 1,
    },
  };
}

function insertPriorObservation(
  database: DatabaseSync,
  record: DataGoApiContractInventoryRecord,
  overrides: Partial<
    Pick<
      DataGoApiContractInventoryRecord,
      | "title"
      | "description"
      | "classification"
      | "providerCode"
      | "providerName"
      | "landingUrl"
    >
  > = {},
): void {
  const payloadJson = canonicalJson(record.payload);
  const values = { ...record, ...overrides };
  database
    .prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name, landing_url,
        source_modified_at, payload_json, payload_sha256, active_in_source,
        first_seen_at, last_seen_at, first_run_id, last_run_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, ?, ?, ?)`,
    )
    .run(
      sha256(`${DATA_GO_API_CONTRACT_SOURCE_ID}\0${record.recordType}\0${record.externalId}`),
      DATA_GO_API_CONTRACT_SOURCE_ID,
      record.externalId,
      record.recordType,
      values.title,
      values.description,
      values.classification,
      values.providerCode,
      values.providerName,
      values.landingUrl,
      payloadJson,
      sha256(payloadJson),
      "2026-07-18T00:00:00.000Z",
      "2026-07-18T00:00:00.000Z",
      "old-contract-run",
      "old-contract-run",
    );
}

test("store rolls back its in-memory journal when an API transaction fails", () => {
  const database = seedStoreDatabase();
  try {
    const item = linkItem();
    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T01:00:00.000Z",
    );
    const duplicateItem: DataGoApiItemResult = {
      summary: { ...item.summary, recordCount: 2 },
      records: [item.records[0]!, { ...item.records[0]! }],
    };

    assert.throws(
      () => store.persistApiResult(duplicateItem),
      /duplicate contract observation/,
    );
    assert.deepEqual(store.snapshotEntries(), []);
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM source_observation WHERE source_id = ?`,
        )
        .get(DATA_GO_API_CONTRACT_SOURCE_ID)?.count,
      0,
    );

    store.persistApiResult(item);
    const counts = store.finish(false, false);
    assert.deepEqual(
      {
        observationCount: counts.observationCount,
        newCount: counts.newCount,
        changedCount: counts.changedCount,
        reactivatedCount: counts.reactivatedCount,
      },
      {
        observationCount: 1,
        newCount: 1,
        changedCount: 0,
        reactivatedCount: 0,
      },
    );
  } finally {
    database.close();
  }
});

test("per-API pre-commit storage guard failure rolls back all staged writes", () => {
  const database = seedStoreDatabase();
  try {
    const beforeCanonical = canonicalContractState(database);
    const beforeRun = contractRunState(database);
    const guardContexts: unknown[] = [];
    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T01:15:00.000Z",
      {
        preCommitStorageGuard: (context) => {
          guardContexts.push(context);
          throw new Error("forced per-API storage guard failure");
        },
      },
    );

    assert.throws(
      () => store.persistApiResult(linkItem()),
      /forced per-API storage guard failure/,
    );
    assert.deepEqual(guardContexts, [
      {
        phase: "PERSIST_API_RESULT",
        runId: "contract-run",
        apiId: "6001",
      },
    ]);
    assert.deepEqual(store.snapshotEntries(), []);
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM data_go_api_contract_terminal_api_staging
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      0,
    );
    assert.deepEqual(canonicalContractState(database), beforeCanonical);
    assert.deepEqual(contractRunState(database), beforeRun);
  } finally {
    database.close();
  }
});

test("abandoning a staged run before finish leaves every canonical MCP-facing table unchanged", () => {
  const directory = mkdtempSync(join(tmpdir(), "data-go-contract-staging-crash-"));
  const path = join(directory, "inventory.sqlite");
  let database = seedStoreDatabase(path);
  try {
    const item = linkItem();
    const priorRecord = item.records[0]!;
    insertPriorObservation(database, priorRecord, { title: "last published title" });
    const observationId = sha256(
      `${DATA_GO_API_CONTRACT_SOURCE_ID}\0${priorRecord.recordType}\0${priorRecord.externalId}`,
    );
    database
      .prepare(
        `INSERT INTO mcp_checklist (
          observation_id, status, evidence_json, updated_at
        ) VALUES (?, 'RELEASED', '[{"kind":"published"}]', ?)`,
      )
      .run(observationId, "2026-07-18T00:00:00.000Z");
    database
      .prepare(
        `INSERT INTO source_snapshot_member (run_id, observation_id)
         VALUES ('old-contract-run', ?)`,
      )
      .run(observationId);
    const before = canonicalContractState(database);

    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T01:30:00.000Z",
    );
    store.persistApiResult(item);
    assert.throws(
      () => store.persistApiResult(item),
      /duplicate contract observation/,
    );
    assert.deepEqual(canonicalContractState(database), before);
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM data_go_api_contract_run_staging
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      1,
    );

    // Closing without finish models the durable state left by SIGKILL: the
    // WAL may contain staging progress, but canonical readers see no change.
    database.close();
    database = new DatabaseSync(path);
    database.exec("PRAGMA foreign_keys = ON");
    assert.deepEqual(canonicalContractState(database), before);

    const resumed = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T01:31:00.000Z",
    );
    assert.equal(resumed.snapshotEntries().length, 1);
    const counts = resumed.finish(false, false);
    assert.equal(counts.changedCount, 1);
    assert.equal(counts.newCount, 0);
    const repeatedCounts = resumed.finish(false, false);
    assert.deepEqual(repeatedCounts, counts);
    assert.deepEqual(canonicalContractState(database), before);
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM data_go_api_contract_run_staging
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      1,
    );
    assert.equal(
      database
        .prepare(
          `SELECT title FROM source_observation WHERE observation_id = ?`,
        )
        .get(observationId)?.title,
      "last published title",
    );
    assert.equal(
      database
        .prepare(`SELECT status FROM mcp_checklist WHERE observation_id = ?`)
        .get(observationId)?.status,
      "RELEASED",
    );
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("terminal finalization validates the parent and atomically commits merge, checklist, snapshot, deactivation, and cleanup", () => {
  const database = seedStoreDatabase();
  try {
    const metadataParent = seedExactMetadataParent(database);
    const item = linkItem();
    const stalePayload = canonicalJson({ api_id: "6001", stale: true });
    database
      .prepare(
        `INSERT INTO source_observation (
          observation_id, source_id, external_id, record_type, title,
          description, classification, provider_code, provider_name,
          landing_url, source_modified_at, payload_json, payload_sha256,
          active_in_source, first_seen_at, last_seen_at, first_run_id, last_run_id
        ) VALUES (
          'stale-6001-contract', ?, 'api:6001:contract',
          'DATA_GO_KR_API_CONTRACT', 'stale', '', '', '', '', '', NULL, ?, ?, 1,
          ?, ?, 'old-contract-run', 'old-contract-run'
        )`,
      )
      .run(
        DATA_GO_API_CONTRACT_SOURCE_ID,
        stalePayload,
        sha256(stalePayload),
        "2026-07-18T00:00:00.000Z",
        "2026-07-18T00:00:00.000Z",
      );
    const before = canonicalContractState(database);
    const runBefore = contractRunState(database);
    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T01:45:00.000Z",
    );
    store.persistApiResult(item);
    const counts = store.finish(false, true);
    assert.equal(counts.newCount, 1);
    assert.equal(counts.missingCount, 1);
    assert.equal(counts.deactivatedCount, 1);
    assert.deepEqual(canonicalContractState(database), before);
    const stagingSnapshot = readDataGoApiContractStagingSnapshot(
      database,
      "contract-run",
    );
    const audit: DataGoApiCollectorAudit = {
      status: "PARTIAL",
      expectedApiCount: DATA_GO_API_EXPECTED_TOTAL,
      metadataApiCount: DATA_GO_API_EXPECTED_TOTAL,
      metadataIdsUnique: true,
      metadataIdsExact: true,
      selectedApiCount: 1,
      rawOpenapiPageResponseCount: 1,
      terminalApiCount: 1,
      stateCounts: {
        LEGACY_OPERATION_FRAGMENTS: 0,
        INLINE_SWAGGER: 0,
        EXTERNAL_SWAGGER: 0,
        LINK: 1,
        WITHDRAWN: 0,
        UPSTREAM_MISSING: 0,
      },
      discoveredOperationCount: 0,
      parsedOperationCount: 0,
      completeOperationCount: 0,
      requestFieldCount: 0,
      responseFieldCount: 0,
      protocolCounts: { HTTP: 0, HTTPS: 1 },
      authenticationLocationCounts: {},
      blockers: [],
      partialReasons: ["fixture partial"],
    };
    const finalization = {
      epochId: "epoch",
      runId: "contract-run",
      audit,
      persistence: counts,
      deactivationPolicy: "TERMINAL_APIS_ONLY" as const,
      metadataParent,
      stagingSnapshot,
      reportPath: "inventory/reports/contract-run.json",
      artifactAggregateSha256: sha256("raw artifacts"),
      notes: { fixture: true },
      updatedAt: "2026-07-19T01:50:00.000Z",
    };
    const finalGuardContexts: unknown[] = [];
    assert.throws(
      () =>
        finalizeDataGoApiContractRun(database, finalization, {
          preCommitStorageGuard: (context) => {
            finalGuardContexts.push(context);
            throw new Error("forced final-merge storage guard failure");
          },
        }),
      /forced final-merge storage guard failure/,
    );
    assert.deepEqual(finalGuardContexts, [
      { phase: "FINALIZE_RUN", runId: "contract-run" },
    ]);
    assert.deepEqual(canonicalContractState(database), before);
    assert.deepEqual(contractRunState(database), runBefore);
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM count_reconciliation
           WHERE source_id = ? AND last_run_id = 'contract-run'`,
        )
        .get(DATA_GO_API_CONTRACT_SOURCE_ID)?.count,
      0,
    );
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM data_go_api_contract_run_staging
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      1,
    );
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM data_go_api_contract_terminal_api_staging
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      1,
    );
    database.exec(`
      CREATE TRIGGER force_contract_finish_failure
      BEFORE DELETE ON data_go_api_contract_run_staging
      WHEN OLD.run_id = 'contract-run'
      BEGIN
        SELECT RAISE(ABORT, 'forced finish fault after canonical writes');
      END;
    `);

    assert.throws(
      () => finalizeDataGoApiContractRun(database, finalization),
      /forced finish fault after canonical writes/,
    );
    assert.deepEqual(canonicalContractState(database), before);
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM data_go_api_contract_run_staging
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      1,
    );
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM data_go_api_contract_terminal_api_staging
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      1,
    );

    database.exec("DROP TRIGGER force_contract_finish_failure");
    const changedParentPayload = canonicalJson({ list_key: "1", changed: true });
    database
      .prepare(
        `UPDATE source_observation
         SET payload_json = ?, payload_sha256 = ?
         WHERE observation_id = 'metadata-parent-1'`,
      )
      .run(changedParentPayload, sha256(changedParentPayload));
    assert.throws(
      () => finalizeDataGoApiContractRun(database, finalization),
      /metadata parent changed/,
    );
    assert.deepEqual(canonicalContractState(database), before);
    const originalParentPayload = canonicalJson({ list_key: "1" });
    database
      .prepare(
        `UPDATE source_observation
         SET payload_json = ?, payload_sha256 = ?
         WHERE observation_id = 'metadata-parent-1'`,
      )
      .run(originalParentPayload, sha256(originalParentPayload));

    finalizeDataGoApiContractRun(database, finalization);
    finalizeDataGoApiContractRun(database, finalization);
    assert.equal(
      database
        .prepare(
          `SELECT active_in_source
           FROM source_observation
           WHERE observation_id = 'stale-6001-contract'`,
        )
        .get()?.active_in_source,
      0,
    );
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM source_snapshot_member
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      1,
    );
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM data_go_api_contract_run_staging
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      0,
    );
    assert.equal(
      database
        .prepare(`SELECT status FROM crawl_run WHERE run_id = 'contract-run'`)
        .get()?.status,
      "PARTIAL",
    );
  } finally {
    database.close();
  }
});

test("retained last-known-good rows become stably stale without overwriting advanced checklist states and recover on terminal restaging", () => {
  const database = seedStoreDatabase();
  try {
    const metadataParent = seedExactMetadataParent(database);
    const apiId = "7001";
    const blockerReason = "CATALOG_METADATA_ONLY_NO_API_CONTRACT";
    const systemManagedStatuses = [
      "UNASSESSED",
      "ACCESS_EVIDENCE_READY",
      "SPEC_READY",
      "STALE",
      "BLOCKED_UPSTREAM",
      "WITHDRAWN_CONFIRMED",
    ] as const;
    const advancedStatuses = [
      "MAPPED_TO_PACKAGE",
      "IMPLEMENTING",
      "FIXTURE_VERIFIED",
      "LIVE_VERIFIED",
      "SECURITY_VERIFIED",
      "RELEASED",
      "PERIODICALLY_VERIFIED",
      "BLOCKED_AUTH",
      "BLOCKED_LEGAL",
      "IMPLEMENTATION_FAILED",
      "EXACT_ALIAS_COVERED",
      "NON_DATA_RECORD_CONFIRMED",
    ] as const;
    const seededStatuses = [
      ...systemManagedStatuses,
      ...advancedStatuses,
    ] as const;
    const seededOperations = seededStatuses.map(
      (_status, index): DataGoApiContractInventoryRecord => ({
        externalId: `api:${apiId}:legacy:${index + 1}`,
        recordType: "DATA_GO_KR_API_OPERATION",
        title: `API ${apiId} operation ${index + 1}`,
        description: "last-known-good operation",
        classification: "LEGACY",
        providerCode: `P${apiId}`,
        providerName: `Provider ${apiId}`,
        landingUrl: `https://www.data.go.kr/data/${apiId}/openapi.do`,
        payload: {
          api_id: apiId,
          api_contract_terminal: true,
          contract_complete: true,
          operation_sequence: String(index + 1),
        },
        checklistStatus: "SPEC_READY",
      }),
    );
    const missingChecklistOperation: DataGoApiContractInventoryRecord = {
      ...seededOperations[0]!,
      externalId: `api:${apiId}:legacy:${seededOperations.length + 1}`,
      title: `API ${apiId} operation ${seededOperations.length + 1}`,
      payload: {
        api_id: apiId,
        api_contract_terminal: true,
        contract_complete: true,
        operation_sequence: String(seededOperations.length + 1),
      },
    };
    const operations = [...seededOperations, missingChecklistOperation];
    const originalChecklist = new Map<
      string,
      { status: string; evidence: string; packageId: string | null; toolName: string | null }
    >();
    for (const [index, record] of seededOperations.entries()) {
      const status = seededStatuses[index]!;
      insertPriorObservation(database, record);
      const observationId = sha256(
        `${DATA_GO_API_CONTRACT_SOURCE_ID}\0${record.recordType}\0${record.externalId}`,
      );
      const advanced = advancedStatuses.includes(
        status as (typeof advancedStatuses)[number],
      );
      const evidence = canonicalJson([{ kind: "ORIGINAL_CHECKLIST", status }]);
      const packageId = advanced ? `package-${index}` : null;
      const toolName = advanced ? `tool-${index}` : null;
      database
        .prepare(
          `INSERT INTO mcp_checklist (
            observation_id, status, package_id, tool_name, evidence_json,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          observationId,
          status,
          packageId,
          toolName,
          evidence,
          "2026-07-18T00:00:00.000Z",
        );
      originalChecklist.set(observationId, {
        status,
        evidence,
        packageId,
        toolName,
      });
    }
    insertPriorObservation(database, missingChecklistOperation);
    const missingChecklistObservationId = sha256(
      `${DATA_GO_API_CONTRACT_SOURCE_ID}\0${missingChecklistOperation.recordType}` +
        `\0${missingChecklistOperation.externalId}`,
    );

    const blockerRecord: DataGoApiContractInventoryRecord = {
      externalId: `api:${apiId}:blocker`,
      recordType: "DATA_GO_KR_API_CONTRACT_BLOCKER",
      title: `API ${apiId} blocker`,
      description: blockerReason,
      classification: "UPSTREAM_MISSING",
      providerCode: `P${apiId}`,
      providerName: `Provider ${apiId}`,
      landingUrl: `https://www.data.go.kr/data/${apiId}/openapi.do`,
      payload: {
        api_id: apiId,
        state: "UPSTREAM_MISSING",
        reason: blockerReason,
        blocking_for_complete: true,
        discovered_mode: "UNKNOWN",
        page_http_status: 200,
        public_data_detail_pk: `uddi:${apiId}`,
        api_type: "REST",
        terminal_state: false,
      },
      checklistStatus: "BLOCKED_UPSTREAM",
    };
    const blocker = {
      apiId,
      kind: "UPSTREAM_MISSING" as const,
      reason: blockerReason,
      blockingForComplete: true,
      discoveredMode: "UNKNOWN" as const,
    };
    const blockerItem: DataGoApiItemResult = {
      records: [blockerRecord],
      summary: {
        apiId,
        apiType: "REST",
        state: "UPSTREAM_MISSING",
        discoveredMode: "UNKNOWN",
        terminalComplete: false,
        pageHttpStatus: 200,
        pageSha256: sha256("blocked page"),
        publicDataDetailPk: `uddi:${apiId}`,
        outboundLinkUrl: null,
        externalSwaggerSha256: null,
        discoveredOperationCount: 0,
        parsedOperationCount: 0,
        completeOperationCount: 0,
        requestFieldCount: 0,
        responseFieldCount: 0,
        protocols: [],
        authenticationVariables: [],
        blocker,
        recordCount: 1,
      },
    };
    const terminalItem: DataGoApiItemResult = {
      records: operations,
      summary: {
        apiId,
        apiType: "REST",
        state: "LEGACY_OPERATION_FRAGMENTS",
        discoveredMode: "LEGACY_OPERATION_FRAGMENTS",
        terminalComplete: true,
        pageHttpStatus: 200,
        pageSha256: sha256("terminal page"),
        publicDataDetailPk: `uddi:${apiId}`,
        outboundLinkUrl: null,
        externalSwaggerSha256: null,
        discoveredOperationCount: operations.length,
        parsedOperationCount: operations.length,
        completeOperationCount: operations.length,
        requestFieldCount: 0,
        responseFieldCount: 0,
        protocols: ["HTTPS"],
        authenticationVariables: [],
        blocker: null,
        recordCount: operations.length,
      },
    };

    const insertRunningRun = (runId: string, startedAt: string): void => {
      if (runId === "contract-run") return;
      database
        .prepare(
          `INSERT INTO crawl_run (
            run_id, epoch_id, source_id, mode, collector_version,
            parser_version, started_at, status
          ) VALUES (?, 'epoch', ?, 'FULL', 'test', 'test', ?, 'RUNNING')`,
        )
        .run(runId, DATA_GO_API_CONTRACT_SOURCE_ID, startedAt);
    };
    const auditFor = (
      current: DataGoApiItemResult,
    ): DataGoApiCollectorAudit => ({
      status: "PARTIAL",
      expectedApiCount: DATA_GO_API_EXPECTED_TOTAL,
      metadataApiCount: DATA_GO_API_EXPECTED_TOTAL,
      metadataIdsUnique: true,
      metadataIdsExact: true,
      selectedApiCount: 1,
      rawOpenapiPageResponseCount: 1,
      terminalApiCount: current.summary.terminalComplete ? 1 : 0,
      stateCounts: {
        LEGACY_OPERATION_FRAGMENTS:
          current.summary.state === "LEGACY_OPERATION_FRAGMENTS" ? 1 : 0,
        INLINE_SWAGGER: 0,
        EXTERNAL_SWAGGER: 0,
        LINK: 0,
        WITHDRAWN: 0,
        UPSTREAM_MISSING:
          current.summary.state === "UPSTREAM_MISSING" ? 1 : 0,
      },
      discoveredOperationCount: current.summary.discoveredOperationCount,
      parsedOperationCount: current.summary.parsedOperationCount,
      completeOperationCount: current.summary.completeOperationCount,
      requestFieldCount: 0,
      responseFieldCount: 0,
      protocolCounts: current.summary.terminalComplete
        ? { HTTP: 0, HTTPS: 1 }
        : { HTTP: 0, HTTPS: 0 },
      authenticationLocationCounts: {},
      blockers: current.summary.blocker === null ? [] : [blocker],
      partialReasons: ["fixture partial"],
    });
    const finalizeItem = (
      runId: string,
      current: DataGoApiItemResult,
      stageAt: string,
      finalizedAt: string,
    ) => {
      insertRunningRun(runId, stageAt);
      const store = new DataGoApiContractRunStore(
        database,
        runId,
        () => stageAt,
      );
      store.persistApiResult(current);
      const persistence = store.finish(false, true);
      finalizeDataGoApiContractRun(database, {
        epochId: "epoch",
        runId,
        audit: auditFor(current),
        persistence,
        deactivationPolicy: "TERMINAL_APIS_ONLY",
        metadataParent,
        stagingSnapshot: readDataGoApiContractStagingSnapshot(database, runId),
        reportPath: `inventory/reports/${runId}.json`,
        artifactAggregateSha256: sha256(`artifact:${runId}`),
        notes: { fixture: runId },
        updatedAt: finalizedAt,
      });
      return persistence;
    };
    const checklistRows = () =>
      database
        .prepare(
          `SELECT checklist.observation_id, checklist.status,
                  checklist.package_id, checklist.tool_name,
                  checklist.evidence_json, checklist.updated_at
           FROM mcp_checklist AS checklist
           JOIN source_observation AS observation
             ON observation.observation_id = checklist.observation_id
           WHERE observation.source_id = ?
             AND observation.external_id GLOB 'api:7001:legacy:*'
           ORDER BY observation.external_id`,
        )
        .all(DATA_GO_API_CONTRACT_SOURCE_ID) as unknown as Array<{
          observation_id: string;
          status: string;
          package_id: string | null;
          tool_name: string | null;
          evidence_json: string;
          updated_at: string;
        }>;

    const firstFinalizedAt = "2026-07-19T04:01:00.000Z";
    const first = finalizeItem(
      "contract-run",
      blockerItem,
      "2026-07-19T04:00:00.000Z",
      firstFinalizedAt,
    );
    assert.equal(first.missingCount, operations.length);
    assert.equal(first.deactivatedCount, 0);
    assert.equal(first.retainedActiveUnseen?.count, operations.length);
    const firstRows = checklistRows();
    assert.equal(firstRows.length, operations.length);
    const firstStaleEvidence = new Map<string, string>();
    for (const row of firstRows) {
      const original = originalChecklist.get(row.observation_id);
      const systemManaged = original === undefined ||
        systemManagedStatuses.includes(
          original.status as (typeof systemManagedStatuses)[number],
        );
      if (systemManaged) {
        if (original === undefined) {
          assert.equal(row.observation_id, missingChecklistObservationId);
        }
        assert.equal(row.status, "STALE");
        assert.equal(row.updated_at, firstFinalizedAt);
        const evidence = JSON.parse(row.evidence_json) as Array<
          Record<string, unknown>
        >;
        assert.equal(evidence.length, 1);
        assert.equal(
          evidence[0]?.kind,
          "DATA_GO_KR_RETAINED_LAST_KNOWN_GOOD_STALE",
        );
        assert.equal(evidence[0]?.api_id, apiId);
        const retained = evidence[0]?.retained_observation as Record<
          string,
          unknown
        >;
        assert.equal(retained.last_observed_run_id, "old-contract-run");
        const currentBlocker = evidence[0]?.current_blocker as Record<
          string,
          unknown
        >;
        assert.equal(currentBlocker.external_id, `api:${apiId}:blocker`);
        assert.equal(currentBlocker.reason, blockerReason);
        firstStaleEvidence.set(row.observation_id, row.evidence_json);
      } else {
        assert.equal(row.status, original.status);
        assert.equal(row.evidence_json, original.evidence);
        assert.equal(row.updated_at, "2026-07-18T00:00:00.000Z");
        assert.equal(row.package_id, original.packageId);
        assert.equal(row.tool_name, original.toolName);
      }
    }

    const second = finalizeItem(
      "contract-run-2",
      blockerItem,
      "2026-07-19T05:00:00.000Z",
      "2026-07-19T05:01:00.000Z",
    );
    assert.equal(second.newCount, 0);
    assert.equal(second.changedCount, 0);
    assert.equal(second.missingCount, operations.length);
    assert.equal(second.deactivatedCount, 0);
    assert.equal(second.retainedActiveUnseen?.count, operations.length);
    for (const row of checklistRows()) {
      const original = originalChecklist.get(row.observation_id);
      const systemManaged = original === undefined ||
        systemManagedStatuses.includes(
          original.status as (typeof systemManagedStatuses)[number],
        );
      if (systemManaged) {
        assert.equal(row.status, "STALE");
        assert.equal(row.evidence_json, firstStaleEvidence.get(row.observation_id));
        assert.equal(row.updated_at, firstFinalizedAt);
      } else {
        assert.equal(row.status, original.status);
        assert.equal(row.evidence_json, original.evidence);
        assert.equal(row.updated_at, "2026-07-18T00:00:00.000Z");
      }
    }

    const terminal = finalizeItem(
      "contract-run-3",
      terminalItem,
      "2026-07-19T06:00:00.000Z",
      "2026-07-19T06:01:00.000Z",
    );
    assert.equal(terminal.missingCount, 1);
    assert.equal(terminal.deactivatedCount, 1);
    assert.equal(terminal.retainedActiveUnseen?.count, 0);
    for (const row of checklistRows()) {
      const original = originalChecklist.get(row.observation_id);
      const systemManaged = original === undefined ||
        systemManagedStatuses.includes(
          original.status as (typeof systemManagedStatuses)[number],
        );
      if (systemManaged) {
        assert.equal(row.status, "SPEC_READY");
        assert.equal(row.updated_at, "2026-07-19T06:00:00.000Z");
        const evidence = JSON.parse(row.evidence_json) as Array<
          Record<string, unknown>
        >;
        assert.equal(evidence[0]?.kind, "DATA_GO_KR_API_CONTRACT_EVIDENCE");
        assert.equal(evidence[0]?.run_id, "contract-run-3");
      } else {
        assert.equal(row.status, original.status);
        assert.equal(row.evidence_json, original.evidence);
        assert.equal(row.updated_at, "2026-07-18T00:00:00.000Z");
        assert.equal(row.package_id, original.packageId);
        assert.equal(row.tool_name, original.toolName);
      }
    }
  } finally {
    database.close();
  }
});

test("store changedCount covers every MCP-facing observation semantic column", async (t) => {
  const cases: Array<{
    name: string;
    override: Parameters<typeof insertPriorObservation>[2];
  }> = [
    { name: "title", override: { title: "stale title" } },
    { name: "description", override: { description: "stale description" } },
    { name: "classification", override: { classification: "stale class" } },
    { name: "provider code", override: { providerCode: "STALE" } },
    { name: "provider name", override: { providerName: "Stale provider" } },
    { name: "landing URL", override: { landingUrl: "https://example.invalid/stale" } },
  ];
  for (const testCase of cases) {
    await t.test(testCase.name, () => {
      const database = seedStoreDatabase();
      try {
        const item = linkItem();
        insertPriorObservation(database, item.records[0]!, testCase.override);
        const store = new DataGoApiContractRunStore(
          database,
          "contract-run",
          () => "2026-07-19T02:00:00.000Z",
        );
        store.persistApiResult(item);
        const counts = store.finish(false, false);
        assert.equal(counts.newCount, 0);
        assert.equal(counts.changedCount, 1);
      } finally {
        database.close();
      }
    });
  }

  await t.test("exact semantic repeat", () => {
    const database = seedStoreDatabase();
    try {
      const item = linkItem();
      insertPriorObservation(database, item.records[0]!);
      const store = new DataGoApiContractRunStore(
        database,
        "contract-run",
        () => "2026-07-19T03:00:00.000Z",
      );
      store.persistApiResult(item);
      const counts = store.finish(false, false);
      assert.equal(counts.newCount, 0);
      assert.equal(counts.changedCount, 0);
    } finally {
      database.close();
    }
  });
});

function artifact(localPath: string): DataGoRawArtifact {
  return {
    officialUrl: "https://www.data.go.kr/",
    localPath,
    fetchedAt: "2026-07-19T00:00:00.000Z",
    mimeType: "application/gzip; profile=raw-http-jsonl",
    byteLength: 10,
    sha256: sha256(localPath),
    rowCount: 1,
  };
}

test("raw evidence router memoizes close and preserves successes beside failures", async () => {
  const closeCalls = {
    OPENAPI_PAGE: 0,
    LEGACY_OPERATION_FRAGMENT: 0,
    EXTERNAL_SWAGGER: 0,
  };
  const bundle = (
    evidenceKind: keyof typeof closeCalls,
    close: () => Promise<DataGoRawArtifact>,
  ): DataGoRawEvidenceBundleLike => ({
    write: async () => {},
    close: async () => {
      closeCalls[evidenceKind] += 1;
      return close();
    },
  });
  const router = new EvidenceRouter("unused-with-injected-bundles", {
    OPENAPI_PAGE: bundle("OPENAPI_PAGE", async () => artifact("page.gz")),
    LEGACY_OPERATION_FRAGMENT: bundle(
      "LEGACY_OPERATION_FRAGMENT",
      async () => {
        throw new Error("simulated legacy close failure");
      },
    ),
    EXTERNAL_SWAGGER: bundle(
      "EXTERNAL_SWAGGER",
      async () => artifact("swagger.gz"),
    ),
  });

  const firstClose = router.close();
  const secondClose = router.close();
  assert.strictEqual(firstClose, secondClose);
  const result = await firstClose;
  assert.deepEqual(
    result.artifacts.map((value) => value.localPath),
    ["page.gz", "swagger.gz"],
  );
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]?.evidence_kind, "LEGACY_OPERATION_FRAGMENT");
  assert.match(result.failures[0]?.error ?? "", /simulated legacy close failure/);
  assert.deepEqual(closeCalls, {
    OPENAPI_PAGE: 1,
    LEGACY_OPERATION_FRAGMENT: 1,
    EXTERNAL_SWAGGER: 1,
  });
});

test("raw evidence bundle close is idempotent and waits for the gzip pipeline", async () => {
  const directory = mkdtempSync(join(tmpdir(), "data-go-raw-evidence-"));
  const path = join(directory, "evidence.jsonl.gz");
  try {
    const rawBudget = new DataGoRunByteBudget(64 * 1024, "test raw evidence");
    const bundle = new RawEvidenceBundle(
      path,
      "https://www.data.go.kr/",
      "inventory/raw/test/evidence.jsonl.gz",
      rawBudget,
    );
    const record: DataGoRawEvidenceRecord = {
      evidenceKind: "OPENAPI_PAGE",
      apiId: "6001",
      apiType: "LINK",
      operationSequence: null,
      request: {
        url: "https://www.data.go.kr/data/6001/openapi.do",
        method: "GET",
        headers: { accept: "text/html" },
        form: null,
      },
      attempt: 1,
      response: {
        url: "https://www.data.go.kr/data/6001/openapi.do",
        status: 200,
        contentType: "text/html",
        body: "<html></html>",
        fetchedAt: "2026-07-19T00:00:00.000Z",
      },
      responseSha256: sha256("<html></html>"),
      validationError: null,
      transportError: null,
    };
    await bundle.write(record);
    assert.ok(rawBudget.snapshot().consumed_bytes > 0);
    const firstClose = bundle.close();
    const secondClose = bundle.close();
    assert.strictEqual(firstClose, secondClose);
    const saved = await firstClose;
    assert.equal(saved.rowCount, 1);
    assert.ok(saved.byteLength > 0);
    assert.equal(existsSync(path), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
