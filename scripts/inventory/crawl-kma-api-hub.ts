import { createHash } from "node:crypto";
import {
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";

import {
  KMA_API_HUB_EXPECTED_CONTRACT,
  KMA_API_HUB_ORIGIN,
  KMA_API_HUB_SOURCE_ID,
  KmaCatalogTransportError,
  KmaCatalogValidationError,
  buildKmaInventoryRecords,
  canonicalKmaJson,
  canonicalizeKmaPayload,
  collectKmaApiHubCatalog,
  fetchKmaHtml,
  sha256,
  type KmaCatalogAudit,
  type KmaCollectedCatalog,
  type KmaInventoryRecord,
  type KmaRawDocument,
} from "./kma-api-hub-collector-lib.js";
import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import { syncKmaApiHubRegistryAfterCompleteRun } from "./kma-api-hub-registry-sync-lib.js";

const COLLECTOR_VERSION = "kma-api-hub-public-catalog-census-v1";
const PARSER_VERSION = "kma-api-hub-html-strict-v1";
const RECORD_TYPES = [
  "KMA_API_CATEGORY",
  "KMA_API_GROUP",
  "KMA_API_OPERATION",
  "KMA_API_OPERATION_PLACEMENT",
] as const;

interface CollectorConfig {
  dryRun: boolean;
  mode: "FULL" | "INCREMENTAL";
  epochId: string | null;
  databasePath: string | undefined;
  registryPath: string;
  concurrency: number;
  timeoutMs: number;
  maximumBodyBytes: number;
}

export interface PersistResult {
  newCount: number;
  changedCount: number;
  missingCount: number;
}

interface SavedArtifact {
  officialUrl: string;
  localPath: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  rowCount: number | null;
  fetchedAt: string;
}

function readInteger(
  name: string,
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function readConfig(): CollectorConfig {
  const dryRunValue = process.env.KMA_API_HUB_DRY_RUN?.trim().toLowerCase();
  const dryRun =
    process.argv.includes("--dry-run") ||
    dryRunValue === "1" ||
    dryRunValue === "true";
  const modeValue = (process.env.INVENTORY_REFRESH_MODE ?? "FULL").trim().toUpperCase();
  if (modeValue !== "FULL" && modeValue !== "INCREMENTAL") {
    throw new Error("INVENTORY_REFRESH_MODE must be FULL or INCREMENTAL");
  }
  const configuredEpoch = process.env.CENSUS_EPOCH_ID?.trim() ?? "";
  const configuredDatabase = process.env.KMA_API_HUB_DATABASE?.trim() ?? "";
  const configuredRegistry = process.env.KMA_API_HUB_REGISTRY?.trim() ?? "";
  return {
    dryRun,
    mode: modeValue,
    epochId: configuredEpoch || null,
    databasePath: configuredDatabase || undefined,
    registryPath: resolve(
      configuredRegistry ||
        resolve(repositoryRoot, "inventory/source-registry.json"),
    ),
    concurrency: readInteger(
      "KMA_API_HUB_CONCURRENCY",
      process.env.KMA_API_HUB_CONCURRENCY,
      4,
      1,
      8,
    ),
    timeoutMs: readInteger(
      "KMA_API_HUB_TIMEOUT_MS",
      process.env.KMA_API_HUB_TIMEOUT_MS,
      20_000,
      100,
      120_000,
    ),
    maximumBodyBytes: readInteger(
      "KMA_API_HUB_MAX_BODY_BYTES",
      process.env.KMA_API_HUB_MAX_BODY_BYTES,
      2 * 1024 * 1024,
      1_024,
      16 * 1024 * 1024,
    ),
  };
}

function redactSensitiveText(value: string): string {
  return value
    .replace(
      /([?&](?:api[-_]?key|auth[-_]?key|service[-_]?key|access[-_]?token|token)=)[^&#\s]*/giu,
      "$1<redacted>",
    )
    .replace(
      /((?:api[-_]?key|auth[-_]?key|service[-_]?key|access[-_]?token|password|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "$1<redacted>",
    );
}

function resolveEpochId(database: DatabaseSync, configured: string | null): string {
  if (configured !== null) {
    const row = database
      .prepare("SELECT epoch_id FROM census_epoch WHERE epoch_id = ?")
      .get(configured) as { epoch_id: string } | undefined;
    if (!row) throw new Error(`census epoch does not exist: ${configured}`);
    return row.epoch_id;
  }
  const row = database
    .prepare(
      `SELECT epoch_id
       FROM census_epoch
       WHERE state IN ('OPEN', 'CONVERGING')
       ORDER BY created_at DESC, epoch_id DESC
       LIMIT 1`,
    )
    .get() as { epoch_id: string } | undefined;
  if (!row) throw new Error("no OPEN or CONVERGING census epoch is available");
  return row.epoch_id;
}

function assertRegisteredSource(database: DatabaseSync): void {
  const row = database
    .prepare(
      `SELECT enabled, base_url
       FROM source_registry
       WHERE source_id = ?`,
    )
    .get(KMA_API_HUB_SOURCE_ID) as
    | { enabled: number; base_url: string }
    | undefined;
  if (!row || row.enabled !== 1) {
    throw new Error(`registered source is missing or disabled: ${KMA_API_HUB_SOURCE_ID}`);
  }
  const registeredOrigin = new URL(row.base_url).origin;
  if (registeredOrigin !== KMA_API_HUB_ORIGIN) {
    throw new Error(
      `registered source origin mismatch: expected ${KMA_API_HUB_ORIGIN}`,
    );
  }
}

function expectedObservationCount(): number {
  return (
    KMA_API_HUB_EXPECTED_CONTRACT.normalCategoryCount +
    KMA_API_HUB_EXPECTED_CONTRACT.industrialCategoryCount +
    KMA_API_HUB_EXPECTED_CONTRACT.normalGroupCount +
    KMA_API_HUB_EXPECTED_CONTRACT.industrialGroupCount +
    KMA_API_HUB_EXPECTED_CONTRACT.combinedUniqueOperationCount +
    KMA_API_HUB_EXPECTED_CONTRACT.normalPlacementCount +
    KMA_API_HUB_EXPECTED_CONTRACT.industrialPlacementCount
  );
}

function saveArtifacts(
  database: DatabaseSync,
  runId: string,
  documents: readonly KmaRawDocument[],
): SavedArtifact[] {
  const directory = resolve(
    repositoryRoot,
    "inventory/raw/kma-api-hub",
    runId,
  );
  mkdirSync(directory, { recursive: true });
  const artifacts = documents.map((document, index): SavedArtifact => {
    const identity = sha256(document.officialUrl).slice(0, 20);
    const localFile = resolve(
      directory,
      `${String(index + 1).padStart(3, "0")}-${identity}.html.gz`,
    );
    const bytes = Buffer.from(document.body, "utf8");
    if (sha256(bytes) !== document.sha256 || bytes.length !== document.byteLength) {
      throw new Error(`document changed in memory before persistence: ${document.officialUrl}`);
    }
    writeFileSync(localFile, gzipSync(bytes, { level: 9 }));
    return {
      officialUrl: document.officialUrl,
      localPath: relative(repositoryRoot, localFile).replaceAll("\\", "/"),
      mimeType: document.mimeType,
      byteLength: document.byteLength,
      sha256: document.sha256,
      rowCount: document.rowCount,
      fetchedAt: utcNow(),
    };
  });
  const insertArtifact = database.prepare(
    `INSERT OR IGNORE INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertOccurrence = database.prepare(
    `INSERT INTO raw_artifact_occurrence (
      occurrence_id, run_id, source_id, artifact_sha256, official_url,
      local_path, fetched_at, mime_type, byte_length, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const artifact of artifacts) {
      insertArtifact.run(
        sha256(`${KMA_API_HUB_SOURCE_ID}\0${artifact.sha256}`),
        runId,
        KMA_API_HUB_SOURCE_ID,
        artifact.officialUrl,
        artifact.localPath,
        artifact.fetchedAt,
        artifact.mimeType,
        artifact.byteLength,
        artifact.sha256,
        artifact.rowCount,
      );
      insertOccurrence.run(
        sha256(`${runId}\0${artifact.officialUrl}\0${artifact.sha256}`),
        runId,
        KMA_API_HUB_SOURCE_ID,
        artifact.sha256,
        artifact.officialUrl,
        artifact.localPath,
        artifact.fetchedAt,
        artifact.mimeType,
        artifact.byteLength,
        artifact.rowCount,
      );
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return artifacts;
}

export function persistKmaRecords(
  database: DatabaseSync,
  runId: string,
  records: readonly KmaInventoryRecord[],
): PersistResult {
  const placeholders = RECORD_TYPES.map(() => "?").join(", ");
  const existingRows = database
    .prepare(
      `SELECT observation_id, external_id, record_type, payload_sha256
       FROM source_observation
       WHERE source_id = ? AND record_type IN (${placeholders})`,
    )
    .all(KMA_API_HUB_SOURCE_ID, ...RECORD_TYPES) as unknown as Array<{
    observation_id: string;
    external_id: string;
    record_type: string;
    payload_sha256: string;
  }>;
  const existingHashes = new Map(
    existingRows.map((row) => [
      `${row.record_type}\0${row.external_id}`,
      row.payload_sha256,
    ]),
  );
  const currentKeys = new Set<string>();
  const now = utcNow();
  let newCount = 0;
  let changedCount = 0;
  const upsertObservation = database.prepare(
    `INSERT INTO source_observation (
      observation_id, source_id, external_id, record_type, title,
      description, classification, provider_code, provider_name,
      landing_url, source_modified_at, payload_json, payload_sha256,
      active_in_source, first_seen_at, last_seen_at, first_run_id, last_run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'KMA', '기상청', ?, NULL, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(source_id, external_id, record_type) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      classification = excluded.classification,
      provider_code = excluded.provider_code,
      provider_name = excluded.provider_name,
      landing_url = excluded.landing_url,
      payload_json = excluded.payload_json,
      payload_sha256 = excluded.payload_sha256,
      active_in_source = 1,
      last_seen_at = excluded.last_seen_at,
      last_run_id = excluded.last_run_id`,
  );
  const insertSnapshot = database.prepare(
    `INSERT INTO source_snapshot_member (run_id, observation_id)
     VALUES (?, ?)`,
  );
  const upsertChecklist = database.prepare(
    `INSERT INTO mcp_checklist (
      observation_id, status, evidence_json, updated_at
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(observation_id) DO UPDATE SET
      status = CASE
        WHEN mcp_checklist.status IN (
          'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'BLOCKED_AUTH',
          'LIVE_VERIFIED', 'STALE', 'NON_DATA_RECORD_CONFIRMED'
        ) THEN excluded.status ELSE mcp_checklist.status END,
      evidence_json = CASE
        WHEN mcp_checklist.status IN (
          'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'BLOCKED_AUTH',
          'LIVE_VERIFIED', 'STALE', 'NON_DATA_RECORD_CONFIRMED'
        ) THEN excluded.evidence_json ELSE mcp_checklist.evidence_json END,
      updated_at = CASE
        WHEN mcp_checklist.status IN (
          'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'BLOCKED_AUTH',
          'LIVE_VERIFIED', 'STALE', 'NON_DATA_RECORD_CONFIRMED'
        ) THEN excluded.updated_at ELSE mcp_checklist.updated_at END`,
  );
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const record of records) {
      const key = `${record.recordType}\0${record.externalId}`;
      if (currentKeys.has(key)) throw new Error(`duplicate KMA record: ${key}`);
      currentKeys.add(key);
      const payloadJson = canonicalKmaJson(record.payload);
      const payloadHash = sha256(payloadJson);
      const previousHash = existingHashes.get(key);
      if (previousHash === undefined) newCount += 1;
      else if (previousHash !== payloadHash) changedCount += 1;
      const observationId = sha256(
        `${KMA_API_HUB_SOURCE_ID}\0${record.recordType}\0${record.externalId}`,
      );
      upsertObservation.run(
        observationId,
        KMA_API_HUB_SOURCE_ID,
        record.externalId,
        record.recordType,
        record.title,
        record.description,
        record.classification,
        record.landingUrl,
        payloadJson,
        payloadHash,
        now,
        now,
        runId,
        runId,
      );
      insertSnapshot.run(runId, observationId);
      upsertChecklist.run(
        observationId,
        record.checklistStatus,
        canonicalKmaJson([
          {
            kind: "KMA_API_HUB_PUBLIC_METADATA_CENSUS",
            run_id: runId,
            catalog_enumeration_complete: true,
            actual_value_calls_performed: false,
            credentials_received: false,
            credentials_persisted: false,
            actual_api_authentication_required:
              record.recordType === "KMA_API_OPERATION" ||
              record.recordType === "KMA_API_OPERATION_PLACEMENT",
          },
        ]),
        now,
      );
    }
    database
      .prepare(
        `UPDATE source_observation
         SET active_in_source = 0
         WHERE source_id = ? AND record_type IN (${placeholders})
           AND observation_id NOT IN (
             SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
           )`,
      )
      .run(KMA_API_HUB_SOURCE_ID, ...RECORD_TYPES, runId);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return {
    newCount,
    changedCount,
    missingCount: existingRows.filter(
      (row) => !currentKeys.has(`${row.record_type}\0${row.external_id}`),
    ).length,
  };
}

function upsertReconciliation(
  database: DatabaseSync,
  epochId: string,
  runId: string,
  metricName: string,
  reportedValue: number,
  observedValue: number,
  audit: KmaCatalogAudit,
): void {
  const now = utcNow();
  database
    .prepare(
      `INSERT INTO count_reconciliation (
        reconciliation_id, epoch_id, source_id, metric_name,
        reported_value, observed_value, delta, status,
        consecutive_identical_full_runs, reason, evidence_json,
        first_run_id, last_run_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(epoch_id, source_id, metric_name) DO UPDATE SET
        reported_value = excluded.reported_value,
        observed_value = excluded.observed_value,
        delta = excluded.delta,
        status = excluded.status,
        consecutive_identical_full_runs = CASE
          WHEN count_reconciliation.reported_value = excluded.reported_value
           AND count_reconciliation.observed_value = excluded.observed_value
          THEN count_reconciliation.consecutive_identical_full_runs + 1
          ELSE 1 END,
        reason = excluded.reason,
        evidence_json = excluded.evidence_json,
        last_run_id = excluded.last_run_id,
        updated_at = excluded.updated_at`,
    )
    .run(
      sha256(`${epochId}\0${KMA_API_HUB_SOURCE_ID}\0${metricName}`),
      epochId,
      KMA_API_HUB_SOURCE_ID,
      metricName,
      reportedValue,
      observedValue,
      observedValue - reportedValue,
      reportedValue === observedValue && audit.complete ? "RESOLVED" : "OPEN",
      "Pinned public documentation census contract versus the current keyless metadata enumeration.",
      canonicalKmaJson({
        run_id: runId,
        expected_contract: audit.expectedContract,
        observed_contract: audit.observedContract,
        blockers: audit.blockers,
      }),
      runId,
      runId,
      now,
      now,
    );
}

export function persistKmaReconciliations(
  database: DatabaseSync,
  epochId: string,
  runId: string,
  audit: KmaCatalogAudit,
): void {
  const metrics: Array<[string, number, number]> = [
    [
      "normal_category_total",
      audit.expectedContract.normalCategoryCount,
      audit.observedContract.normalCategoryCount,
    ],
    [
      "industrial_category_total",
      audit.expectedContract.industrialCategoryCount,
      audit.observedContract.industrialCategoryCount,
    ],
    [
      "normal_group_total",
      audit.expectedContract.normalGroupCount,
      audit.observedContract.normalGroupCount,
    ],
    [
      "industrial_group_total",
      audit.expectedContract.industrialGroupCount,
      audit.observedContract.industrialGroupCount,
    ],
    [
      "normal_rendered_placement_total",
      audit.expectedContract.normalPlacementCount,
      audit.observedContract.normalPlacementCount,
    ],
    [
      "industrial_rendered_placement_total",
      audit.expectedContract.industrialPlacementCount,
      audit.observedContract.industrialPlacementCount,
    ],
    [
      "normal_unique_internal_operation_id_total",
      audit.expectedContract.normalUniqueOperationCount,
      audit.observedContract.normalUniqueOperationCount,
    ],
    [
      "industrial_unique_internal_operation_id_total",
      audit.expectedContract.industrialUniqueOperationCount,
      audit.observedContract.industrialUniqueOperationCount,
    ],
    [
      "combined_unique_internal_operation_id_total",
      audit.expectedContract.combinedUniqueOperationCount,
      audit.observedContract.combinedUniqueOperationCount,
    ],
  ];
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const [name, expected, observed] of metrics) {
      upsertReconciliation(
        database,
        epochId,
        runId,
        name,
        expected,
        observed,
        audit,
      );
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function aggregateArtifactHash(documents: readonly KmaRawDocument[]): string {
  return createHash("sha256")
    .update(
      documents
        .map((document) => `${document.officialUrl}\0${document.sha256}`)
        .sort()
        .join("\n"),
    )
    .digest("hex");
}

function dryRunSummary(
  catalog: KmaCollectedCatalog,
  records: readonly KmaInventoryRecord[],
): Record<string, unknown> {
  return {
    source_id: KMA_API_HUB_SOURCE_ID,
    status: catalog.audit.complete ? "COMPLETE" : "PARTIAL",
    dry_run: true,
    database_opened: false,
    database_modified: false,
    registry_modified: false,
    snapshot_modified: false,
    actual_value_calls_performed: false,
    credentials_received: false,
    documents: catalog.documents.length,
    document_bytes: catalog.documents.reduce(
      (sum, document) => sum + document.byteLength,
      0,
    ),
    counts: catalog.audit.counts,
    observation_count: records.length,
    observation_sha256: records.length === 0 ? null : sha256(canonicalKmaJson(records)),
    expected_contract: catalog.audit.expectedContract,
    observed_contract: catalog.audit.observedContract,
    blockers: catalog.audit.blockers,
  };
}

export async function main(): Promise<void> {
  const config = readConfig();
  if (config.dryRun) {
    const catalog = await collectKmaApiHubCatalog({
      concurrency: config.concurrency,
      fetchDocument: (url) =>
        fetchKmaHtml(url, {
          timeoutMs: config.timeoutMs,
          maximumBodyBytes: config.maximumBodyBytes,
        }),
    });
    const records = catalog.audit.complete ? buildKmaInventoryRecords(catalog) : [];
    console.log(JSON.stringify(dryRunSummary(catalog, records), null, 2));
    if (!catalog.audit.complete) process.exitCode = 2;
    return;
  }

  const database = openInventoryDatabase(config.databasePath);
  const runId = `kma-api-hub-${compactTimestamp()}`;
  const startedAt = utcNow();
  let epochId = "";
  try {
    assertRegisteredSource(database);
    epochId = resolveEpochId(database, config.epochId);
    database
      .prepare(
        `INSERT INTO crawl_run (
          run_id, epoch_id, source_id, mode, collector_version,
          parser_version, started_at, status, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?)`,
      )
      .run(
        runId,
        epochId,
        KMA_API_HUB_SOURCE_ID,
        config.mode,
        COLLECTOR_VERSION,
        PARSER_VERSION,
        startedAt,
        canonicalKmaJson({
          actual_value_calls_performed: false,
          credentials_received: false,
          credentials_persisted: false,
        }),
      );

    const catalog = await collectKmaApiHubCatalog({
      concurrency: config.concurrency,
      fetchDocument: (url) =>
        fetchKmaHtml(url, {
          timeoutMs: config.timeoutMs,
          maximumBodyBytes: config.maximumBodyBytes,
        }),
    });
    const artifacts = saveArtifacts(database, runId, catalog.documents);
    persistKmaReconciliations(database, epochId, runId, catalog.audit);
    const aggregateHash = aggregateArtifactHash(catalog.documents);
    const observedFetched =
      catalog.audit.counts.categories +
      catalog.audit.counts.groups +
      catalog.audit.counts.placements;
    if (!catalog.audit.complete) {
      const notes = {
        blocker: "KMA_PUBLIC_CATALOG_CONTRACT_MISMATCH",
        audit: catalog.audit,
        records_published: false,
        existing_observations_deactivated: false,
        actual_value_calls_performed: false,
        credentials_received: false,
        credentials_persisted: false,
      };
      database
        .prepare(
          `UPDATE crawl_run
           SET status = 'PARTIAL', finished_at = ?, reported_total = ?,
               fetched_count = ?, unique_count = 0, fatal_error_count = 1,
               artifact_sha256 = ?, notes = ?
           WHERE run_id = ?`,
        )
        .run(
          utcNow(),
          expectedObservationCount(),
          observedFetched,
          aggregateHash,
          canonicalKmaJson(notes),
          runId,
        );
      console.log(
        JSON.stringify(
          {
            run_id: runId,
            source_id: KMA_API_HUB_SOURCE_ID,
            status: "PARTIAL",
            blockers: catalog.audit.blockers,
            artifact_occurrences: artifacts.length,
            records_published: false,
          },
          null,
          2,
        ),
      );
      return;
    }

    const records = buildKmaInventoryRecords(catalog);
    const persisted = persistKmaRecords(database, runId, records);
    const notes = {
      catalog_enumeration_complete: true,
      expected_contract: catalog.audit.expectedContract,
      observed_contract: catalog.audit.observedContract,
      counts: catalog.audit.counts,
      record_type_counts: Object.fromEntries(
        RECORD_TYPES.map((recordType) => [
          recordType,
          records.filter((record) => record.recordType === recordType).length,
        ]),
      ),
      actual_value_calls_performed: false,
      credentials_received: false,
      credentials_persisted: false,
      actual_api_authentication_parameter: "authKey",
      actual_api_authentication_environment_variable: null,
      raw_artifact_occurrences: artifacts.length,
    };
    const finishedAt = utcNow();
    database
      .prepare(
        `UPDATE crawl_run
         SET status = 'COMPLETE', finished_at = ?, reported_total = ?,
             fetched_count = ?, unique_count = ?, new_count = ?,
             changed_count = ?, missing_count = ?, fatal_error_count = 0,
             artifact_sha256 = ?, notes = ?
         WHERE run_id = ?`,
      )
      .run(
        finishedAt,
        expectedObservationCount(),
        observedFetched,
        records.length,
        persisted.newCount,
        persisted.changedCount,
        persisted.missingCount,
        aggregateHash,
        canonicalKmaJson(notes),
        runId,
      );
    const registrySync = syncKmaApiHubRegistryAfterCompleteRun({
      database,
      registryPath: config.registryPath,
      apply: true,
      requiredRunId: runId,
    });
    const reportDirectory = resolve(
      repositoryRoot,
      "inventory/reports/kma-api-hub",
    );
    mkdirSync(reportDirectory, { recursive: true });
    const reportPath = resolve(reportDirectory, `${runId}.json`);
    const report = {
      run_id: runId,
      epoch_id: epochId,
      source_id: KMA_API_HUB_SOURCE_ID,
      status: "COMPLETE",
      started_at: startedAt,
      finished_at: finishedAt,
      ...notes,
      new_count: persisted.newCount,
      changed_count: persisted.changedCount,
      missing_count: persisted.missingCount,
      artifact_sha256: aggregateHash,
      observation_sha256: sha256(canonicalKmaJson(records)),
      registry_sync: {
        mode: registrySync.mode,
        already_applied: registrySync.preflight.already_applied,
        registry_before_sha256: registrySync.preflight.registry_before_sha256,
        registry_after_sha256: registrySync.preflight.registry_after_sha256,
      },
    };
    writeFileSync(
      reportPath,
      `${JSON.stringify(canonicalizeKmaPayload(report), null, 2)}\n`,
      "utf8",
    );
    console.log(
      JSON.stringify(
        {
          run_id: runId,
          source_id: KMA_API_HUB_SOURCE_ID,
          status: "COMPLETE",
          counts: catalog.audit.counts,
          observations: records.length,
          new_count: persisted.newCount,
          changed_count: persisted.changedCount,
          missing_count: persisted.missingCount,
          artifact_occurrences: artifacts.length,
          registry_sync: {
            already_applied: registrySync.preflight.already_applied,
            registry_after_sha256: registrySync.preflight.registry_after_sha256,
          },
          report_path: relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
        },
        null,
        2,
      ),
    );
  } catch (error) {
    const validationFailure = error instanceof KmaCatalogValidationError;
    const transportFailure = error instanceof KmaCatalogTransportError;
    const safeError = redactSensitiveText(
      error instanceof Error ? error.message : String(error),
    );
    const runExists = Boolean(
      database.prepare("SELECT 1 FROM crawl_run WHERE run_id = ?").get(runId),
    );
    if (runExists) {
      database
        .prepare(
          `UPDATE crawl_run
           SET status = ?, finished_at = ?, fatal_error_count = 1,
               notes = ?
           WHERE run_id = ?`,
        )
        .run(
          validationFailure ? "PARTIAL" : "FAILED",
          utcNow(),
          canonicalKmaJson({
            blocker: validationFailure
              ? "KMA_PUBLIC_CATALOG_SCHEMA_CHANGE"
              : transportFailure
                ? "KMA_PUBLIC_CATALOG_TRANSPORT_FAILURE"
                : "KMA_PUBLIC_CATALOG_INTERNAL_FAILURE",
            error: safeError,
            records_published: false,
            existing_observations_deactivated: false,
            actual_value_calls_performed: false,
            credentials_received: false,
            credentials_persisted: false,
          }),
          runId,
        );
    }
    if (validationFailure) {
      console.log(
        JSON.stringify(
          {
            run_id: runId,
            source_id: KMA_API_HUB_SOURCE_ID,
            status: "PARTIAL",
            blocker: "KMA_PUBLIC_CATALOG_SCHEMA_CHANGE",
            error: safeError,
            records_published: false,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.error(safeError);
    process.exitCode = 1;
  } finally {
    database.close();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  await main();
}
