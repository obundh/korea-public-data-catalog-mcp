import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  acquireDataGoCrawlerWriterLock,
  finalizationFromPublishJournal,
} from "../scripts/inventory/crawl-data-go-kr-api-contracts.js";
import {
  DATA_GO_API_CONTRACT_FINALIZATION_RECEIPT_SCHEMA,
  readDataGoApiContractFinalizationReceipt,
  verifyDataGoApiContractFinalizationReceiptArtifacts,
  writeDataGoApiContractFinalizationReceipt,
} from "../scripts/inventory/data-go-api-contract-finalization-receipt.js";
import {
  DataGoContractPublishJournalError,
  prepareDataGoContractPublishJournal,
  recoverDataGoContractPublishJournal,
  type DataGoContractPublishJournal,
} from "../scripts/inventory/data-go-api-contract-publish-journal.js";
import {
  DATA_GO_API_RECONCILIATION_METRIC_NAMES,
  finalizeDataGoApiContractRun,
  readDataGoApiContractRunPublicationState,
  upsertDataGoApiCountReconciliations,
  upsertDataGoApiContractSource,
} from "../scripts/inventory/data-go-api-contracts-store.js";
import { canonicalJson } from "../scripts/inventory/data-go-api-contracts-lib.js";
import type { DataGoApiCollectorAudit } from "../scripts/inventory/data-go-api-contracts-collector-lib.js";

const SOURCE_ID = "data-go-kr-api-contracts";
const EPOCH_ID = "data-go-publication-integration-epoch";
const RUN_ID = "data-go-publication-integration-run";
const CREATED_AT = "2026-07-19T04:00:00.000Z";
const FINISHED_AT = "2026-07-19T05:00:00.000Z";

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function jsonBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function repositoryRelative(root: string, path: string): string {
  return relative(root, path).replaceAll("\\", "/");
}

interface IntegrationFixture {
  root: string;
  database: DatabaseSync;
  databasePath: string;
  reportPath: string;
  receiptPath: string;
  runRegistryPath: string;
  portablePath: string;
  normalizedSnapshotPath: string;
  rawPaths: [string, string, string];
  stablePath: string;
  journalPath: string;
  previousStableBytes: Buffer;
  runRegistryBytes: Buffer;
  location: {
    repositoryRoot: string;
    journalPath: string;
    expectedSourceId: string;
    expectedStableTargetPath: string;
  };
  close(): void;
}

interface MutablePartialReport {
  collector_version: string;
  parser_version: string;
  status: "PARTIAL";
  metadata_parent: Record<string, unknown>;
  audit: Record<string, unknown>;
  persistence: Record<string, unknown>;
  normalized_contract_snapshot: Record<string, unknown>;
  portable_contract_export: Record<string, unknown>;
  raw_evidence: {
    aggregate_sha256: string;
    artifacts: Array<{
      localPath: string;
      sha256: string;
      rowCount: number;
    }>;
  };
  registry: Record<string, unknown>;
}

interface PartialFixtureConfiguration {
  report: MutablePartialReport;
  notes: Record<string, unknown>;
  retainedEntries: Array<{
    record_type: string;
    external_id: string;
    payload_sha256: string;
    observation_sha256: string;
  }>;
}

function createIntegrationFixture(): IntegrationFixture {
  const root = mkdtempSync(join(tmpdir(), "data-go-publication-integration-"));
  const runDirectory = join(
    root,
    "inventory",
    "raw",
    "data-go-kr-api-contracts",
    RUN_ID,
  );
  const exportDirectory = join(root, "inventory", "exports");
  const reportPath = join(root, "inventory", "reports", `${RUN_ID}.json`);
  const receiptPath = join(
    root,
    "inventory",
    "reports",
    `${RUN_ID}.finalization-receipt.json`,
  );
  const runRegistryPath = join(runDirectory, "contract-registry.json");
  const portablePath = join(
    exportDirectory,
    "data-go-kr-api-contracts-integration.jsonl",
  );
  const normalizedSnapshotPath = join(
    runDirectory,
    "normalized-contract-snapshot.json",
  );
  const rawPaths: [string, string, string] = [
    join(runDirectory, "openapi-pages.jsonl.gz"),
    join(runDirectory, "legacy-operation-fragments.jsonl.gz"),
    join(runDirectory, "external-swagger.jsonl.gz"),
  ];
  const stablePath = join(exportDirectory, "data-go-kr-api-contracts.json");
  const journalPath = join(
    exportDirectory,
    "data-go-kr-api-contracts.publish-journal.json",
  );
  const databasePath = join(root, "inventory", "publication.sqlite");
  for (const path of [
    reportPath,
    receiptPath,
    runRegistryPath,
    portablePath,
    normalizedSnapshotPath,
    ...rawPaths,
    stablePath,
    databasePath,
  ]) {
    mkdirSync(dirname(path), { recursive: true });
  }

  const emptyObservationAggregate = sha256(canonicalJson([]));
  const metadataIdentities = Array.from({ length: 12_061 }, (_, index) => {
    const apiId = String(index + 1);
    const payloadJson = canonicalJson({ list_key: apiId });
    return { api_id: apiId, payload_sha256: sha256(payloadJson) };
  });
  const metadataParentAggregate = sha256(canonicalJson(metadataIdentities));
  const portableBytes = Buffer.from(
    `${JSON.stringify({
      schema_version: "data-go-kr-api-contract-portable-v1",
      record_type: "DATA_GO_KR_API_LINK",
      external_id: "api:fixture:link",
    })}\n`,
    "utf8",
  );
  const normalizedSnapshotBytes = jsonBytes({
    schema_version: "data-go-kr-normalized-contract-snapshot-v1",
    source_id: SOURCE_ID,
    metadata_parent_aggregate_sha256: metadataParentAggregate,
    observations: [],
  });
  const rawBytes = [
    Buffer.from("raw-openapi-pages-evidence", "utf8"),
    Buffer.from("raw-legacy-operation-fragments-evidence", "utf8"),
    Buffer.from("raw-external-swagger-evidence", "utf8"),
  ] as const;
  writeFileSync(portablePath, portableBytes);
  writeFileSync(normalizedSnapshotPath, normalizedSnapshotBytes);
  for (let index = 0; index < rawPaths.length; index += 1) {
    writeFileSync(rawPaths[index], rawBytes[index]);
  }

  const portableDescriptor = {
    path: repositoryRelative(root, portablePath),
    sha256: sha256(portableBytes),
    byte_length: portableBytes.length,
    observation_count: 0,
    payload_aggregate_sha256: emptyObservationAggregate,
    observation_aggregate_sha256: emptyObservationAggregate,
  };
  const normalizedSnapshotDescriptor = {
    path: repositoryRelative(root, normalizedSnapshotPath),
    sha256: sha256(normalizedSnapshotBytes),
    byte_length: normalizedSnapshotBytes.length,
    observation_count: 0,
    payload_aggregate_sha256: portableDescriptor.payload_aggregate_sha256,
    observation_aggregate_sha256:
      portableDescriptor.observation_aggregate_sha256,
  };
  const rawArtifacts = rawPaths.map((path, index) => ({
    officialUrl:
      index === 0
        ? "https://www.data.go.kr/data/fixture/openapi.do"
        : "https://www.data.go.kr/",
    localPath: repositoryRelative(root, path),
    fetchedAt: FINISHED_AT,
    mimeType: "application/gzip; profile=raw-http-jsonl",
    byteLength: rawBytes[index].length,
    sha256: sha256(rawBytes[index]),
    rowCount: index === 0 ? 12_061 : 0,
  }));
  const rawAggregateSha256 = sha256(
    rawArtifacts
      .map((artifact) => artifact.sha256)
      .sort()
      .join("\n"),
  );
  const metadataParent = {
    source_id: "data-go-kr-metadata-list",
    record_type: "DATA_GO_KR_METADATA_API",
    api_count: 12_061,
    run_ids: ["metadata-parent-run"],
    run_statuses: [
      { run_id: "metadata-parent-run", status: "COMPLETE" as const },
    ],
    aggregate_sha256: metadataParentAggregate,
    every_parent_run_terminal: true,
    active_api_ids_unique: true,
    every_active_observation_in_last_run_snapshot: true,
  };
  const audit = {
    status: "COMPLETE",
    expectedApiCount: 12_061,
    metadataApiCount: 12_061,
    metadataIdsUnique: true,
    metadataIdsExact: true,
    selectedApiCount: 12_061,
    rawOpenapiPageResponseCount: 12_061,
    terminalApiCount: 12_061,
    stateCounts: {
      LEGACY_OPERATION_FRAGMENTS: 12_061,
      INLINE_SWAGGER: 0,
      EXTERNAL_SWAGGER: 0,
      LINK: 0,
      WITHDRAWN: 0,
      UPSTREAM_MISSING: 0,
    },
    discoveredOperationCount: 12_061,
    parsedOperationCount: 12_061,
    completeOperationCount: 12_061,
    requestFieldCount: 0,
    responseFieldCount: 0,
    protocolCounts: { HTTP: 0, HTTPS: 12_061 },
    authenticationLocationCounts: {},
    blockers: [],
    partialReasons: [],
  };
  const persistence = {
    observationCount: 0,
    newCount: 0,
    changedCount: 0,
    reactivatedCount: 0,
    missingCount: 0,
    deactivatedCount: 0,
  };
  const runRegistryRelativePath = repositoryRelative(root, runRegistryPath);
  const stableRelativePath = repositoryRelative(root, stablePath);
  const report = {
    run_id: RUN_ID,
    epoch_id: EPOCH_ID,
    source_id: SOURCE_ID,
    parent_source_id: "data-go-kr-metadata-list",
    metadata_parent: metadataParent,
    collector_version: "integration-collector-v1",
    parser_version: "integration-parser-v1",
    started_at: CREATED_AT,
    finished_at: FINISHED_AT,
    status: "COMPLETE",
    options: { expectedApiCount: 12_061, maxApis: null },
    audit,
    persistence,
    deactivation_policy: "ALL_UNSEEN",
    normalized_contract_snapshot: normalizedSnapshotDescriptor,
    portable_contract_export: portableDescriptor,
    raw_evidence: {
      aggregate_sha256: rawAggregateSha256,
      artifacts: rawArtifacts,
      close_failures: [],
    },
    registry: {
      run_path: runRegistryRelativePath,
      stable_path: stableRelativePath,
      stable_export_requires_complete: true,
    },
  };
  const runRegistry = {
    schema_version: "data-go-kr-api-contract-coverage-index-v1",
    generated_at: FINISHED_AT,
    source_id: SOURCE_ID,
    parent_source_id: "data-go-kr-metadata-list",
    metadata_parent: metadataParent,
    run_id: RUN_ID,
    status: "COMPLETE",
    expected_api_count: 12_061,
    normalized_contract_snapshot: normalizedSnapshotDescriptor,
    portable_contract_export: portableDescriptor,
    audit,
    api_contracts: [],
  };
  const runRegistryBytes = jsonBytes(runRegistry);
  writeFileSync(reportPath, jsonBytes(report));
  writeFileSync(runRegistryPath, runRegistryBytes);
  const previousStableBytes = jsonBytes({
    schema_version: "data-go-kr-api-contract-coverage-index-v1",
    source_id: SOURCE_ID,
    run_id: "previous-complete-run",
    status: "COMPLETE",
  });
  writeFileSync(stablePath, previousStableBytes);

  const database = new DatabaseSync(databasePath);
  database.exec(readFileSync(resolve("inventory/schema.sql"), "utf8"));
  database
    .prepare(
      `INSERT INTO census_epoch (
        epoch_id, cutoff_at, scope_policy_version, state, created_at
      ) VALUES (?, ?, 'integration-test', 'OPEN', ?)`,
    )
    .run(EPOCH_ID, CREATED_AT, CREATED_AT);
  database.exec("BEGIN IMMEDIATE");
  try {
    database
      .prepare(
        `INSERT INTO source_registry (
          source_id, name, official_owner, base_url, authority_level,
          collector_type, enumeration_url, review_state, enabled,
          discovered_from, notes
        ) VALUES (
          'data-go-kr-metadata-list', 'metadata', 'owner',
          'https://www.data.go.kr/', 'NATIONAL_CATALOG', 'MANIFEST',
          'https://www.data.go.kr/data/15121937/fileData.do',
          'ENUMERATION_VERIFIED', 1, 'integration-test', ''
        )`,
      )
      .run();
    database
      .prepare(
        `INSERT INTO crawl_run (
          run_id, epoch_id, source_id, mode, collector_version, parser_version,
          started_at, finished_at, status, reported_total, fetched_count,
          unique_count, notes
        ) VALUES (
          'metadata-parent-run', ?, 'data-go-kr-metadata-list', 'IMPORT',
          'integration', 'integration', ?, ?, 'COMPLETE', 12061, 12061,
          12061, ?
        )`,
      )
      .run(
        EPOCH_ID,
        CREATED_AT,
        FINISHED_AT,
        JSON.stringify({
          type_counts: { API: 12_061 },
          internal_checks: { api_count_matches: true },
        }),
      );
    const insertMetadata = database.prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name, landing_url,
        source_modified_at, payload_json, payload_sha256, active_in_source,
        first_seen_at, last_seen_at, first_run_id, last_run_id
      ) VALUES (
        ?, 'data-go-kr-metadata-list', ?, 'DATA_GO_KR_METADATA_API', ?, '',
        'API', ?, ?, ?, NULL, ?, ?, 1, ?, ?, 'metadata-parent-run',
        'metadata-parent-run'
      )`,
    );
    const insertMetadataMember = database.prepare(
      `INSERT INTO source_snapshot_member (run_id, observation_id)
       VALUES ('metadata-parent-run', ?)`,
    );
    for (const identity of metadataIdentities) {
      const payloadJson = canonicalJson({ list_key: identity.api_id });
      const observationId = `metadata-parent-${identity.api_id}`;
      insertMetadata.run(
        observationId,
        `api:${identity.api_id}`,
        `API ${identity.api_id}`,
        `P${identity.api_id}`,
        `Provider ${identity.api_id}`,
        `https://www.data.go.kr/data/${identity.api_id}/openapi.do`,
        payloadJson,
        identity.payload_sha256,
        CREATED_AT,
        CREATED_AT,
      );
      insertMetadataMember.run(observationId);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  upsertDataGoApiContractSource(database, CREATED_AT);
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status, reported_total, notes
      ) VALUES (?, ?, ?, 'FULL', 'integration-collector-v1',
        'integration-parser-v1', ?, 'RUNNING', 12061, '{}')`,
    )
    .run(RUN_ID, EPOCH_ID, SOURCE_ID, CREATED_AT);
  database.exec("BEGIN IMMEDIATE");
  try {
    const insertTerminal = database.prepare(
      `INSERT INTO data_go_api_contract_terminal_api_staging (
        run_id, api_id, staged_at
      ) VALUES (?, ?, ?)`,
    );
    for (const identity of metadataIdentities) {
      insertTerminal.run(RUN_ID, identity.api_id, FINISHED_AT);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  return {
    root,
    database,
    databasePath,
    reportPath,
    receiptPath,
    runRegistryPath,
    portablePath,
    normalizedSnapshotPath,
    rawPaths,
    stablePath,
    journalPath,
    previousStableBytes,
    runRegistryBytes,
    location: {
      repositoryRoot: root,
      journalPath,
      expectedSourceId: SOURCE_ID,
      expectedStableTargetPath: stablePath,
    },
    close(): void {
      database.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function configurePartialReceiptFixture(
  fixture: IntegrationFixture,
  persistenceV2: boolean,
): PartialFixtureConfiguration {
  const report = JSON.parse(
    readFileSync(fixture.reportPath, "utf8"),
  ) as MutablePartialReport;
  report.collector_version = persistenceV2
    ? "data-go-api-contracts-collector-v6"
    : "data-go-api-contracts-collector-v5";
  report.parser_version = persistenceV2
    ? "data-go-api-contracts-parser-v8"
    : "data-go-api-contracts-parser-v7";
  report.status = "PARTIAL";
  report.audit.status = "PARTIAL";
  report.audit.terminalApiCount = 12_060;
  report.audit.stateCounts = {
    LEGACY_OPERATION_FRAGMENTS: 12_060,
    INLINE_SWAGGER: 0,
    EXTERNAL_SWAGGER: 0,
    LINK: 0,
    WITHDRAWN: 0,
    UPSTREAM_MISSING: 1,
  };
  report.audit.partialReasons = [
    "TERMINAL_API_STATE_COVERAGE_MISMATCH:12060/12061",
  ];

  const retainedEntries = persistenceV2
    ? [
        {
          record_type: "DATA_GO_KR_API_CONTRACT",
          external_id: "api:12060:contract",
          payload_sha256: sha256("retained-payload-12060"),
          observation_sha256: sha256("retained-observation-12060"),
        },
        {
          record_type: "DATA_GO_KR_API_OPERATION",
          external_id: "api:12060:operation:1",
          payload_sha256: sha256("retained-payload-operation-12060"),
          observation_sha256: sha256("retained-observation-operation-12060"),
        },
      ]
    : [];
  const retainedPayloadAggregate = sha256(
    canonicalJson(
      retainedEntries.map((entry) => ({
        record_type: entry.record_type,
        external_id: entry.external_id,
        payload_sha256: entry.payload_sha256,
      })),
    ),
  );
  const retainedObservationAggregate = sha256(canonicalJson(retainedEntries));
  const metadataParentAggregate = report.metadata_parent.aggregate_sha256;
  assert.ok(typeof metadataParentAggregate === "string");
  const normalizedSnapshot = {
    schema_version: persistenceV2
      ? "data-go-kr-normalized-contract-snapshot-v2"
      : "data-go-kr-normalized-contract-snapshot-v1",
    source_id: SOURCE_ID,
    metadata_parent_aggregate_sha256: metadataParentAggregate,
    observations: [],
    ...(persistenceV2 ? { retained_observations: retainedEntries } : {}),
  };
  const normalizedSnapshotBytes = jsonBytes(normalizedSnapshot);
  writeFileSync(fixture.normalizedSnapshotPath, normalizedSnapshotBytes);
  const emptyAggregate = sha256(canonicalJson([]));
  report.normalized_contract_snapshot = {
    path: repositoryRelative(fixture.root, fixture.normalizedSnapshotPath),
    sha256: sha256(normalizedSnapshotBytes),
    byte_length: normalizedSnapshotBytes.length,
    observation_count: 0,
    payload_aggregate_sha256: emptyAggregate,
    observation_aggregate_sha256: emptyAggregate,
    ...(persistenceV2
      ? {
          retained_observation_count: retainedEntries.length,
          retained_payload_aggregate_sha256: retainedPayloadAggregate,
          retained_observation_aggregate_sha256: retainedObservationAggregate,
        }
      : {}),
  };
  report.persistence = {
    observationCount: 0,
    newCount: 0,
    changedCount: 0,
    reactivatedCount: 0,
    missingCount: retainedEntries.length || 2,
    deactivatedCount: 0,
    ...(persistenceV2
      ? {
          schemaVersion: "data-go-api-contract-persistence-v2",
          retainedActiveUnseen: {
            count: retainedEntries.length,
            payloadAggregateSha256: retainedPayloadAggregate,
            observationAggregateSha256: retainedObservationAggregate,
          },
        }
      : {}),
  };
  report.registry.stable_path = null;

  const runRegistry = JSON.parse(
    readFileSync(fixture.runRegistryPath, "utf8"),
  ) as Record<string, unknown>;
  runRegistry.status = "PARTIAL";
  runRegistry.audit = report.audit;
  runRegistry.normalized_contract_snapshot =
    report.normalized_contract_snapshot;
  runRegistry.portable_contract_export = report.portable_contract_export;
  writeFileSync(fixture.runRegistryPath, jsonBytes(runRegistry));
  writeFileSync(fixture.reportPath, jsonBytes(report));

  const reportRelativePath = repositoryRelative(
    fixture.root,
    fixture.reportPath,
  );
  const runRegistryRelativePath = report.registry.run_path;
  assert.ok(typeof runRegistryRelativePath === "string");
  const notes = {
    audit: report.audit,
    metadata_parent: report.metadata_parent,
    persistence: report.persistence,
    normalized_contract_snapshot: report.normalized_contract_snapshot,
    portable_contract_export: report.portable_contract_export,
    report_path: reportRelativePath,
    run_registry_path: runRegistryRelativePath,
    stable_registry_path: null,
    artifacts: report.raw_evidence.artifacts.map((artifact) => ({
      local_path: artifact.localPath,
      sha256: artifact.sha256,
      row_count: artifact.rowCount,
    })),
  };
  const update = fixture.database
    .prepare(
      `UPDATE crawl_run
       SET collector_version = ?, parser_version = ?, finished_at = ?,
           status = 'PARTIAL', reported_total = 12061, fetched_count = 12061,
           unique_count = 0, new_count = 0, changed_count = 0,
           missing_count = ?, fatal_error_count = 0, artifact_sha256 = ?,
           notes = ?
       WHERE run_id = ? AND status = 'RUNNING'`,
    )
    .run(
      report.collector_version,
      report.parser_version,
      FINISHED_AT,
      retainedEntries.length || 2,
      report.raw_evidence.aggregate_sha256,
      JSON.stringify(notes),
      RUN_ID,
    );
  assert.equal(update.changes, 1);
  upsertDataGoApiCountReconciliations(fixture.database, {
    epochId: EPOCH_ID,
    runId: RUN_ID,
    audit: report.audit as unknown as DataGoApiCollectorAudit,
    reportPath: reportRelativePath,
    updatedAt: FINISHED_AT,
  });
  return { report, notes, retainedEntries };
}

function prepareSevenArtifactJournal(
  fixture: IntegrationFixture,
): DataGoContractPublishJournal {
  const journal = prepareDataGoContractPublishJournal({
    repositoryRoot: fixture.root,
    journalPath: fixture.journalPath,
    sourceId: SOURCE_ID,
    epochId: EPOCH_ID,
    runId: RUN_ID,
    reportPath: fixture.reportPath,
    runRegistryPath: fixture.runRegistryPath,
    portableArtifacts: [
      {
        artifactId: "portable-contract-jsonl",
        path: fixture.portablePath,
      },
      {
        artifactId: "normalized-contract-snapshot",
        path: fixture.normalizedSnapshotPath,
      },
      {
        artifactId: "raw-evidence-openapi-pages",
        path: fixture.rawPaths[0],
      },
      {
        artifactId: "raw-evidence-legacy-operation-fragments",
        path: fixture.rawPaths[1],
      },
      {
        artifactId: "raw-evidence-external-swagger",
        path: fixture.rawPaths[2],
      },
    ],
    stableTargetPath: fixture.stablePath,
    now: () => CREATED_AT,
  });
  assert.equal(journal.artifacts.length, 7);
  assert.deepEqual(
    new Set(journal.artifacts.map((artifact) => artifact.artifact_id)),
    new Set([
      "report",
      "run-registry",
      "portable-contract-jsonl",
      "normalized-contract-snapshot",
      "raw-evidence-openapi-pages",
      "raw-evidence-legacy-operation-fragments",
      "raw-evidence-external-swagger",
    ]),
  );
  return journal;
}

function recoveryCallbacks(fixture: IntegrationFixture): {
  readDatabaseState: (
    journal: Readonly<DataGoContractPublishJournal>,
  ) => ReturnType<typeof readDataGoApiContractRunPublicationState>;
  finalizeDatabase: (journal: Readonly<DataGoContractPublishJournal>) => void;
  finalizeReceipt: (journal: Readonly<DataGoContractPublishJournal>) => void;
} {
  return {
    readDatabaseState: (journal) => {
      const expected = finalizationFromPublishJournal(journal, fixture.root);
      return readDataGoApiContractRunPublicationState(fixture.database, {
        epochId: journal.epoch_id,
        runId: journal.run_id,
        expected,
      });
    },
    finalizeDatabase: (journal) => {
      finalizeDataGoApiContractRun(
        fixture.database,
        finalizationFromPublishJournal(journal, fixture.root),
      );
    },
    finalizeReceipt: (journal) => {
      writeDataGoApiContractFinalizationReceipt({
        repositoryRoot: fixture.root,
        receiptPath: fixture.receiptPath,
        reportPath: fixture.reportPath,
        database: fixture.database,
        journal,
      });
    },
  };
}

test("seven-artifact recovery publishes stable output and atomically finalizes SQLite", async () => {
  const fixture = createIntegrationFixture();
  try {
    const prepared = prepareSevenArtifactJournal(fixture);
    const expectedFinalization = finalizationFromPublishJournal(
      prepared,
      fixture.root,
    );
    assert.deepEqual(
      readDataGoApiContractRunPublicationState(fixture.database, {
        epochId: EPOCH_ID,
        runId: RUN_ID,
        expected: expectedFinalization,
      }),
      { runStatus: "RUNNING", reconciliationFinalized: false },
    );

    const recovered = await recoverDataGoContractPublishJournal({
      ...fixture.location,
      ...recoveryCallbacks(fixture),
      now: () => FINISHED_AT,
    });

    assert.deepEqual(recovered, {
      status: "RECOVERED",
      run_id: RUN_ID,
      stable_published: true,
      database_finalized: true,
    });
    assert.deepEqual(
      readFileSync(fixture.stablePath),
      fixture.runRegistryBytes,
    );
    assert.equal(existsSync(fixture.journalPath), false);
    assert.equal(existsSync(fixture.receiptPath), true);
    const receipt = readDataGoApiContractFinalizationReceipt(
      fixture.root,
      fixture.receiptPath,
    );
    assert.equal(receipt.run_id, RUN_ID);
    assert.equal(receipt.run_status, "COMPLETE");
    assert.equal(receipt.publication.kind, "JOURNALED_COMPLETE");
    assert.equal(receipt.artifacts.length, 7);
    assert.deepEqual(
      readDataGoApiContractRunPublicationState(fixture.database, {
        epochId: EPOCH_ID,
        runId: RUN_ID,
        expected: expectedFinalization,
      }),
      { runStatus: "COMPLETE", reconciliationFinalized: true },
    );
    assert.equal(DATA_GO_API_RECONCILIATION_METRIC_NAMES.length, 4);
    assert.deepEqual(
      fixture.database
        .prepare(
          `SELECT metric_name, status, delta, last_run_id
           FROM count_reconciliation
           WHERE epoch_id = ? AND source_id = ?
           ORDER BY metric_name`,
        )
        .all(EPOCH_ID, SOURCE_ID)
        .map((row) => ({
          metric_name: row.metric_name,
          status: row.status,
          delta: row.delta,
          last_run_id: row.last_run_id,
        })),
      [...DATA_GO_API_RECONCILIATION_METRIC_NAMES].sort().map((metricName) => ({
        metric_name: metricName,
        status: "RESOLVED",
        delta: 0,
        last_run_id: RUN_ID,
      })),
    );
    assert.equal(
      fixture.database
        .prepare(`SELECT status FROM crawl_run WHERE run_id = ?`)
        .get(RUN_ID)?.status,
      "COMPLETE",
    );
  } finally {
    fixture.close();
  }
});

test("PARTIAL persistence v2 seals a nonzero retained snapshot in its v1 receipt", () => {
  const fixture = createIntegrationFixture();
  try {
    const configured = configurePartialReceiptFixture(fixture, true);
    const receipt = writeDataGoApiContractFinalizationReceipt({
      repositoryRoot: fixture.root,
      receiptPath: fixture.receiptPath,
      reportPath: fixture.reportPath,
      database: fixture.database,
    });

    assert.equal(
      receipt.schema_version,
      DATA_GO_API_CONTRACT_FINALIZATION_RECEIPT_SCHEMA,
    );
    assert.equal(receipt.run_status, "PARTIAL");
    assert.equal(
      receipt.collector_version,
      "data-go-api-contracts-collector-v6",
    );
    assert.equal(receipt.parser_version, "data-go-api-contracts-parser-v8");
    assert.equal(receipt.database.crawl_run.missing_count, 2);
    assert.equal(
      receipt.database.crawl_run.notes_sha256,
      sha256(JSON.stringify(configured.notes)),
    );
    assert.equal(
      configured.report.persistence.schemaVersion,
      "data-go-api-contract-persistence-v2",
    );
    assert.equal(configured.retainedEntries.length, 2);
    verifyDataGoApiContractFinalizationReceiptArtifacts(fixture.root, receipt);
  } finally {
    fixture.close();
  }
});

test("PARTIAL persistence v2 rejects partition, hash, snapshot, and downgrade mismatches", async (t) => {
  const fixture = createIntegrationFixture();
  try {
    configurePartialReceiptFixture(fixture, true);
    const originalReportBytes = readFileSync(fixture.reportPath);
    const cases: ReadonlyArray<{
      name: string;
      mutate(report: MutablePartialReport): void;
      error: RegExp;
    }> = [
      {
        name: "missing partition",
        mutate: (report) => {
          report.persistence.missingCount = 3;
        },
        error: /missing count does not partition/u,
      },
      {
        name: "retained hash",
        mutate: (report) => {
          const retained = report.persistence.retainedActiveUnseen as Record<
            string,
            unknown
          >;
          retained.payloadAggregateSha256 = sha256("different-retained-set");
        },
        error: /retained evidence does not reconcile/u,
      },
      {
        name: "normalized retained metadata",
        mutate: (report) => {
          report.normalized_contract_snapshot.retained_observation_count = 1;
        },
        error: /retained evidence does not reconcile/u,
      },
      {
        name: "collector v6 downgrade",
        mutate: (report) => {
          delete report.persistence.schemaVersion;
          delete report.persistence.retainedActiveUnseen;
          delete report.normalized_contract_snapshot.retained_observation_count;
          delete report.normalized_contract_snapshot
            .retained_payload_aggregate_sha256;
          delete report.normalized_contract_snapshot
            .retained_observation_aggregate_sha256;
        },
        error: /collector v6\+ report must contain persistence v2 evidence/u,
      },
    ];

    for (const item of cases) {
      await t.test(item.name, () => {
        const report = JSON.parse(
          originalReportBytes.toString("utf8"),
        ) as MutablePartialReport;
        item.mutate(report);
        writeFileSync(fixture.reportPath, jsonBytes(report));
        assert.throws(
          () =>
            writeDataGoApiContractFinalizationReceipt({
              repositoryRoot: fixture.root,
              receiptPath: fixture.receiptPath,
              reportPath: fixture.reportPath,
              database: fixture.database,
            }),
          item.error,
        );
        assert.equal(existsSync(fixture.receiptPath), false);
        writeFileSync(fixture.reportPath, originalReportBytes);
      });
    }
  } finally {
    fixture.close();
  }
});

test("legacy v5/v7 PARTIAL v1 receipt remains readable and idempotent", () => {
  const fixture = createIntegrationFixture();
  try {
    const configured = configurePartialReceiptFixture(fixture, false);
    assert.equal(configured.report.persistence.schemaVersion, undefined);
    assert.equal(
      configured.report.normalized_contract_snapshot.retained_observation_count,
      undefined,
    );
    const first = writeDataGoApiContractFinalizationReceipt({
      repositoryRoot: fixture.root,
      receiptPath: fixture.receiptPath,
      reportPath: fixture.reportPath,
      database: fixture.database,
    });
    const firstBytes = readFileSync(fixture.receiptPath);
    const second = writeDataGoApiContractFinalizationReceipt({
      repositoryRoot: fixture.root,
      receiptPath: fixture.receiptPath,
      reportPath: fixture.reportPath,
      database: fixture.database,
    });

    assert.deepEqual(second, first);
    assert.deepEqual(readFileSync(fixture.receiptPath), firstBytes);
    assert.equal(
      first.schema_version,
      DATA_GO_API_CONTRACT_FINALIZATION_RECEIPT_SCHEMA,
    );
    assert.equal(first.collector_version, "data-go-api-contracts-collector-v5");
    assert.equal(first.parser_version, "data-go-api-contracts-parser-v7");
    assert.equal(first.run_status, "PARTIAL");
    assert.equal(first.database.crawl_run.missing_count, 2);
    assert.equal(
      first.database.crawl_run.notes_sha256,
      sha256(JSON.stringify(configured.notes)),
    );
    assert.deepEqual(
      readDataGoApiContractFinalizationReceipt(
        fixture.root,
        fixture.receiptPath,
      ),
      first,
    );
    verifyDataGoApiContractFinalizationReceiptArtifacts(fixture.root, first);
  } finally {
    fixture.close();
  }
});

test("finalization receipt requires an integer complete operation count", async (t) => {
  const cases: ReadonlyArray<{
    name: string;
    mutate(audit: Record<string, unknown>): void;
  }> = [
    {
      name: "missing",
      mutate: (audit) => {
        delete audit.completeOperationCount;
      },
    },
    {
      name: "string",
      mutate: (audit) => {
        audit.completeOperationCount = "12061";
      },
    },
    {
      name: "negative",
      mutate: (audit) => {
        audit.completeOperationCount = -1;
      },
    },
  ];

  for (const item of cases) {
    await t.test(item.name, () => {
      const fixture = createIntegrationFixture();
      try {
        const report = JSON.parse(readFileSync(fixture.reportPath, "utf8")) as {
          audit: Record<string, unknown>;
        };
        item.mutate(report.audit);
        writeFileSync(fixture.reportPath, jsonBytes(report));

        assert.throws(
          () =>
            writeDataGoApiContractFinalizationReceipt({
              repositoryRoot: fixture.root,
              receiptPath: fixture.receiptPath,
              reportPath: fixture.reportPath,
              database: fixture.database,
            }),
          /audit\.completeOperationCount must be a non-negative safe integer/u,
        );
        assert.equal(existsSync(fixture.receiptPath), false);
      } finally {
        fixture.close();
      }
    });
  }
});

test("finalization receipt rejects incoherent operation count ordering", () => {
  const fixture = createIntegrationFixture();
  try {
    const report = JSON.parse(readFileSync(fixture.reportPath, "utf8")) as {
      audit: Record<string, unknown>;
    };
    report.audit.completeOperationCount = 12_062;
    writeFileSync(fixture.reportPath, jsonBytes(report));

    assert.throws(
      () =>
        writeDataGoApiContractFinalizationReceipt({
          repositoryRoot: fixture.root,
          receiptPath: fixture.receiptPath,
          reportPath: fixture.reportPath,
          database: fixture.database,
        }),
      /operation counts must satisfy complete <= parsed <= discovered/u,
    );
    assert.equal(existsSync(fixture.receiptPath), false);
  } finally {
    fixture.close();
  }
});

test("raw evidence tampering fails closed before stable publication or database finalization", async () => {
  const fixture = createIntegrationFixture();
  try {
    prepareSevenArtifactJournal(fixture);
    const original = readFileSync(fixture.rawPaths[1]);
    writeFileSync(fixture.rawPaths[1], Buffer.alloc(original.length, 0x78));

    await assert.rejects(
      recoverDataGoContractPublishJournal({
        ...fixture.location,
        ...recoveryCallbacks(fixture),
        now: () => FINISHED_AT,
      }),
      (error: unknown) => {
        assert.ok(error instanceof DataGoContractPublishJournalError);
        assert.equal(error.code, "ARTIFACT_HASH_MISMATCH");
        return true;
      },
    );
    assert.deepEqual(
      readFileSync(fixture.stablePath),
      fixture.previousStableBytes,
    );
    assert.equal(existsSync(fixture.journalPath), true);
    assert.equal(
      fixture.database
        .prepare(`SELECT status FROM crawl_run WHERE run_id = ?`)
        .get(RUN_ID)?.status,
      "RUNNING",
    );
    assert.equal(
      fixture.database
        .prepare(`SELECT COUNT(*) AS count FROM count_reconciliation`)
        .get()?.count,
      0,
    );
  } finally {
    fixture.close();
  }
});

test("writer lock rejects a live owner, reclaims a stale owner, and preserves malformed locks", () => {
  const root = mkdtempSync(join(tmpdir(), "data-go-writer-lock-integration-"));
  const lockPath = join(root, "data-go.writer.lock");
  try {
    const liveLock = acquireDataGoCrawlerWriterLock(lockPath);
    try {
      assert.throws(
        () => acquireDataGoCrawlerWriterLock(lockPath),
        new RegExp(`already running as PID ${process.pid}`),
      );
    } finally {
      liveLock.release();
    }
    assert.equal(existsSync(lockPath), false);

    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
    });
    assert.equal(exited.status, 0);
    assert.ok(typeof exited.pid === "number" && exited.pid > 0);
    assert.throws(
      () => process.kill(exited.pid!, 0),
      (error: unknown) => {
        assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
        return true;
      },
    );
    writeFileSync(
      lockPath,
      jsonBytes({
        schema_version: "data-go-kr-api-contract-writer-lock-v1",
        pid: exited.pid,
        token: "stale-owner",
        acquired_at: CREATED_AT,
      }),
    );
    const reclaimedLock = acquireDataGoCrawlerWriterLock(lockPath);
    try {
      const owner = JSON.parse(readFileSync(lockPath, "utf8")) as {
        pid: number;
        token: string;
      };
      assert.equal(owner.pid, process.pid);
      assert.notEqual(owner.token, "stale-owner");
    } finally {
      reclaimedLock.release();
    }
    assert.equal(existsSync(lockPath), false);

    writeFileSync(lockPath, "{not-json\n", "utf8");
    assert.throws(
      () => acquireDataGoCrawlerWriterLock(lockPath),
      /malformed data\.go writer lock requires review/,
    );
    assert.equal(readFileSync(lockPath, "utf8"), "{not-json\n");

    writeFileSync(lockPath, jsonBytes({ pid: 0 }));
    assert.throws(
      () => acquireDataGoCrawlerWriterLock(lockPath),
      /malformed data\.go writer lock PID/,
    );
    assert.deepEqual(JSON.parse(readFileSync(lockPath, "utf8")), { pid: 0 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
