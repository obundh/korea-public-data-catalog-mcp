import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import {
  DATA_GO_API_CONTRACT_SOURCE_ID,
  DATA_GO_API_EXPECTED_TOTAL,
  DATA_GO_API_METADATA_RECORD_TYPE,
  DATA_GO_API_METADATA_SOURCE_ID,
  type DataGoApiCollectorAudit,
  type DataGoApiContractInventoryRecord,
  type DataGoApiItemResult,
  type DataGoApiMetadataRow,
} from "./data-go-api-contracts-collector-lib.js";
import { canonicalJson } from "./data-go-api-contracts-lib.js";

const CONTRACT_RECORD_TYPES = [
  "DATA_GO_KR_API_CONTRACT",
  "DATA_GO_KR_API_OPERATION",
  "DATA_GO_KR_API_LINK",
  "DATA_GO_KR_API_CONTRACT_BLOCKER",
] as const;

export interface DataGoRawArtifact {
  officialUrl: string;
  localPath: string;
  fetchedAt: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  rowCount: number;
}

export const DATA_GO_API_CONTRACT_PERSISTENCE_SCHEMA_VERSION =
  "data-go-api-contract-persistence-v2" as const;

export interface DataGoRetainedActiveUnseenSnapshot {
  count: number;
  payloadAggregateSha256: string;
  observationAggregateSha256: string;
}

export interface DataGoContractPersistCounts {
  observationCount: number;
  newCount: number;
  changedCount: number;
  reactivatedCount: number;
  /** Every previously-active canonical row absent from the current stage. */
  missingCount: number;
  /** The policy-scoped subset of missingCount that this run deactivates. */
  deactivatedCount: number;
  /**
   * Added in persistence v2. Omitted only while recovering legacy v1 publish
   * journals. Current runs always seal the exact active unseen rows preserved
   * by PARTIAL/NONE policy into the normalized snapshot and these aggregates.
   */
  schemaVersion?: typeof DATA_GO_API_CONTRACT_PERSISTENCE_SCHEMA_VERSION;
  retainedActiveUnseen?: DataGoRetainedActiveUnseenSnapshot;
}

export type DataGoApiContractDeactivationPolicy =
  | "ALL_UNSEEN"
  | "TERMINAL_APIS_ONLY"
  | "NONE";

export interface DataGoApiContractStagingSnapshot {
  observationCount: number;
  payloadAggregateSha256: string;
  observationAggregateSha256: string;
}

export interface DataGoApiContractRunFinalization {
  epochId: string;
  runId: string;
  audit: DataGoApiCollectorAudit;
  persistence: DataGoContractPersistCounts;
  deactivationPolicy: DataGoApiContractDeactivationPolicy;
  metadataParent: DataGoMetadataParentProvenance;
  stagingSnapshot: DataGoApiContractStagingSnapshot;
  reportPath: string;
  artifactAggregateSha256: string;
  notes: unknown;
  updatedAt: string;
}

export interface DataGoApiContractRunPublicationState {
  runStatus: "RUNNING" | "COMPLETE" | "PARTIAL" | "FAILED" | "MISSING";
  reconciliationFinalized: boolean;
}

export type DataGoApiContractStorageGuardPhase =
  | "UPSERT_SOURCE"
  | "INITIALIZE_RUN"
  | "PERSIST_API_RESULT"
  | "PERSIST_RAW_ARTIFACTS"
  | "UPSERT_RECONCILIATION"
  | "FINALIZE_RUN"
  | "FAIL_RUN";

export interface DataGoApiContractStorageGuardContext {
  phase: DataGoApiContractStorageGuardPhase;
  runId: string;
  apiId?: string;
}

/**
 * Runs synchronously inside the active SQLite transaction after its pending
 * writes and integrity checks, immediately before COMMIT. Throwing is a
 * fail-closed signal: the transaction owner rolls back the entire write set.
 */
export type DataGoApiContractPreCommitStorageGuard = (
  context: Readonly<DataGoApiContractStorageGuardContext>,
) => void;

export interface DataGoApiContractStorageGuardOptions {
  beforeTransactionStorageGuard?: DataGoApiContractPreCommitStorageGuard;
  preCommitStorageGuard?: DataGoApiContractPreCommitStorageGuard;
  postCommitStorageGuard?: DataGoApiContractPreCommitStorageGuard;
  rollbackStorageGuard?: DataGoApiContractPreCommitStorageGuard;
}

/**
 * Owns the complete SQLite transaction lifecycle. In particular, a COMMIT
 * error is not evidence that the transaction is still open: DatabaseSync's
 * isTransaction flag is the authoritative rollback gate. This preserves the
 * original error and never claims to roll back an already-durable COMMIT.
 */
export function runDataGoApiContractStorageTransaction<T>(
  database: DatabaseSync,
  context: Readonly<DataGoApiContractStorageGuardContext>,
  operation: () => T,
  options: DataGoApiContractStorageGuardOptions = {},
): T {
  let transactionStarted = false;
  let committed = false;
  try {
    options.beforeTransactionStorageGuard?.(context);
    database.exec("BEGIN IMMEDIATE");
    transactionStarted = true;
    const result = operation();
    options.preCommitStorageGuard?.(context);
    database.exec("COMMIT");
    committed = true;
    options.postCommitStorageGuard?.(context);
    return result;
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (transactionStarted && database.isTransaction) {
      try {
        database.exec("ROLLBACK");
      } catch (rollbackError) {
        cleanupErrors.push(rollbackError);
      }
    }
    try {
      options.rollbackStorageGuard?.(context);
    } catch (guardCleanupError) {
      cleanupErrors.push(guardCleanupError);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        committed
          ? `post-COMMIT storage cleanup failed during ${context.phase}`
          : `transaction rollback cleanup failed during ${context.phase}`,
        { cause: error },
      );
    }
    throw error;
  }
}

export interface DataGoContractSnapshotEntry {
  record_type: (typeof CONTRACT_RECORD_TYPES)[number];
  external_id: string;
  payload_sha256: string;
  observation_sha256: string;
}

export interface DataGoMetadataParentProvenance {
  source_id: typeof DATA_GO_API_METADATA_SOURCE_ID;
  record_type: typeof DATA_GO_API_METADATA_RECORD_TYPE;
  api_count: number;
  run_ids: string[];
  run_statuses: Array<{ run_id: string; status: "COMPLETE" | "PARTIAL" }>;
  aggregate_sha256: string;
  every_parent_run_terminal: true;
  active_api_ids_unique: true;
  every_active_observation_in_last_run_snapshot: true;
}

interface StagedContractObservationRow {
  run_id: string;
  observation_id: string;
  api_id: string;
  external_id: string;
  record_type: (typeof CONTRACT_RECORD_TYPES)[number];
  title: string;
  description: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  payload_json: string;
  payload_sha256: string;
  observation_sha256: string;
  checklist_status: DataGoApiContractInventoryRecord["checklistStatus"];
  checklist_evidence_json: string;
  staged_at: string;
}

export interface DataGoApiContractStagedObservation {
  observation_id: string;
  source_id: typeof DATA_GO_API_CONTRACT_SOURCE_ID;
  external_id: string;
  record_type: (typeof CONTRACT_RECORD_TYPES)[number];
  title: string;
  description: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  payload_json: string;
  payload_sha256: string;
  observation_sha256: string;
  last_run_id: string;
}

interface MetadataObservationRow {
  external_id: string;
  title: string;
  description: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  payload_json: string;
  payload_sha256: string;
  last_run_id: string;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function contractObservationSha256(values: {
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  payloadSha256: string;
}): string {
  return sha256(
    canonicalJson({
      title: values.title,
      description: values.description,
      classification: values.classification,
      provider_code: values.providerCode,
      provider_name: values.providerName,
      landing_url: values.landingUrl,
      payload_sha256: values.payloadSha256,
    }),
  );
}

function requiredString(
  value: unknown,
  label: string,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is missing`);
  }
  return value.trim();
}

export function loadDataGoApiMetadataRows(
  database: DatabaseSync,
): DataGoApiMetadataRow[] {
  const rows = database
    .prepare(
      `SELECT external_id, title, description, provider_code, provider_name,
              landing_url, payload_json, payload_sha256, last_run_id
       FROM source_observation
       WHERE source_id = ? AND record_type = ? AND active_in_source = 1
       ORDER BY external_id`,
    )
    .all(
      DATA_GO_API_METADATA_SOURCE_ID,
      DATA_GO_API_METADATA_RECORD_TYPE,
    ) as unknown as MetadataObservationRow[];
  return rows
    .map((row): DataGoApiMetadataRow => {
      const payload = JSON.parse(row.payload_json) as unknown;
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error(`metadata payload is not an object: ${row.external_id}`);
      }
      const apiId = requiredString(
        (payload as Record<string, unknown>).list_key,
        `${row.external_id}.payload.list_key`,
      );
      return {
        apiId,
        externalId: row.external_id,
        title: row.title,
        description: row.description,
        providerCode: row.provider_code,
        providerName: row.provider_name,
        landingUrl: row.landing_url,
        payloadSha256: row.payload_sha256,
        lastRunId: row.last_run_id,
      };
    })
    .sort((left, right) =>
      left.apiId.localeCompare(right.apiId, "en", { numeric: true }),
    );
}

export function dataGoMetadataParentAggregateSha256(
  rows: readonly DataGoApiMetadataRow[],
): string {
  const identities = rows
    .map((row) => ({
      api_id: row.apiId,
      payload_sha256: row.payloadSha256,
    }))
    .sort((left, right) =>
      left.api_id.localeCompare(right.api_id, "en", { numeric: true }),
    );
  if (new Set(identities.map((row) => row.api_id)).size !== identities.length) {
    throw new Error("metadata parent aggregate contains duplicate API IDs");
  }
  return sha256(canonicalJson(identities));
}

export function buildDataGoMetadataParentProvenance(
  database: DatabaseSync,
  rows: readonly DataGoApiMetadataRow[],
  expectedEpochId: string,
): DataGoMetadataParentProvenance {
  const runIds = [...new Set(rows.map((row) => requiredString(
    row.lastRunId,
    `${row.apiId}.lastRunId`,
  )))].sort();
  if (runIds.length === 0) {
    throw new Error("metadata parent provenance has no crawl run IDs");
  }
  if (runIds.length !== 1) {
    throw new Error(
      `metadata parent must be one coherent run snapshot, found ${runIds.length} runs`,
    );
  }
  const getRun = database.prepare(
    `SELECT source_id, epoch_id, mode, status, finished_at, notes
     FROM crawl_run WHERE run_id = ?`,
  );
  const runStatuses: DataGoMetadataParentProvenance["run_statuses"] = [];
  for (const runId of runIds) {
    const run = getRun.get(runId) as
      | {
          source_id: string;
          epoch_id: string;
          mode: string;
          status: string;
          finished_at: string | null;
          notes: string | null;
        }
      | undefined;
    if (
      run?.source_id !== DATA_GO_API_METADATA_SOURCE_ID ||
      run.epoch_id !== expectedEpochId ||
      run.mode !== "IMPORT" ||
      !run.finished_at?.trim() ||
      !["COMPLETE", "PARTIAL"].includes(run.status)
    ) {
      throw new Error(
        `metadata parent run must be terminal (COMPLETE or PARTIAL) in epoch ${expectedEpochId} for ${DATA_GO_API_METADATA_SOURCE_ID}: ${runId}`,
      );
    }
    runStatuses.push({
      run_id: runId,
      status: run.status as "COMPLETE" | "PARTIAL",
    });
    let notes: Record<string, unknown>;
    try {
      notes = JSON.parse(run.notes ?? "") as Record<string, unknown>;
    } catch {
      throw new Error(`metadata parent run notes are not valid JSON: ${runId}`);
    }
    const typeCounts = notes.type_counts as Record<string, unknown> | undefined;
    const internalChecks = notes.internal_checks as
      | Record<string, unknown>
      | undefined;
    if (
      typeCounts?.API !== rows.length ||
      internalChecks?.api_count_matches !== true
    ) {
      throw new Error(
        `metadata parent API subset did not reconcile in run notes: ${runId}`,
      );
    }
  }
  const activeCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM source_observation
         WHERE source_id = ? AND record_type = ? AND active_in_source = 1`,
      )
      .get(DATA_GO_API_METADATA_SOURCE_ID, DATA_GO_API_METADATA_RECORD_TYPE)
      ?.count ?? -1,
  );
  if (activeCount !== rows.length) {
    throw new Error(
      `metadata parent active-row mismatch: loaded ${rows.length}, database ${activeCount}`,
    );
  }
  const snapshotCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM source_observation AS observation
         JOIN source_snapshot_member AS member
           ON member.observation_id = observation.observation_id
          AND member.run_id = observation.last_run_id
         WHERE observation.source_id = ?
           AND observation.record_type = ?
           AND observation.active_in_source = 1`,
      )
      .get(DATA_GO_API_METADATA_SOURCE_ID, DATA_GO_API_METADATA_RECORD_TYPE)
      ?.count ?? -1,
  );
  if (snapshotCount !== rows.length) {
    throw new Error(
      `metadata parent snapshot membership mismatch: ${snapshotCount}/${rows.length}`,
    );
  }
  const parentRunId = runIds[0]!;
  const snapshotRows = (database
    .prepare(
      `SELECT observation.external_id, observation.payload_sha256
       FROM source_snapshot_member AS member
       JOIN source_observation AS observation
         ON observation.observation_id = member.observation_id
       WHERE member.run_id = ?
         AND observation.source_id = ?
         AND observation.record_type = ?
       ORDER BY observation.external_id`,
    )
    .all(
      parentRunId,
      DATA_GO_API_METADATA_SOURCE_ID,
      DATA_GO_API_METADATA_RECORD_TYPE,
    ) as unknown as Array<{ external_id: string; payload_sha256: string }>)
    .sort((left, right) =>
      left.external_id.localeCompare(right.external_id, "en", {
        numeric: true,
      }),
    );
  const expectedSnapshotRows = rows
    .map((row) => ({
      external_id: row.externalId,
      payload_sha256: row.payloadSha256,
    }))
    .sort((left, right) =>
      left.external_id.localeCompare(right.external_id, "en", {
        numeric: true,
      }),
    );
  if (canonicalJson(snapshotRows) !== canonicalJson(expectedSnapshotRows)) {
    throw new Error(
      `metadata parent snapshot ID/hash set mismatch: ${snapshotRows.length}/${rows.length}`,
    );
  }
  return {
    source_id: DATA_GO_API_METADATA_SOURCE_ID,
    record_type: DATA_GO_API_METADATA_RECORD_TYPE,
    api_count: rows.length,
    run_ids: runIds,
    run_statuses: runStatuses,
    aggregate_sha256: dataGoMetadataParentAggregateSha256(rows),
    every_parent_run_terminal: true,
    active_api_ids_unique: true,
    every_active_observation_in_last_run_snapshot: true,
  };
}

export function upsertDataGoApiContractSource(
  database: DatabaseSync,
  checkedAt: string,
  options: DataGoApiContractStorageGuardOptions = {},
): void {
  runDataGoApiContractStorageTransaction(
    database,
    {
      phase: "UPSERT_SOURCE",
      runId: DATA_GO_API_CONTRACT_SOURCE_ID,
    },
    () => {
      database
        .prepare(
      `INSERT INTO source_registry (
        source_id, name, official_owner, base_url, authority_level,
        collector_type, enumeration_url, auth_env_var, review_state, enabled,
        discovered_from, notes, last_checked_at
      ) VALUES (?, ?, ?, ?, 'NATIONAL_CATALOG', 'TREE', ?, NULL,
        'OFFICIAL_URL_VERIFIED', 1, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        name = excluded.name,
        official_owner = excluded.official_owner,
        base_url = excluded.base_url,
        authority_level = excluded.authority_level,
        collector_type = excluded.collector_type,
        enumeration_url = excluded.enumeration_url,
        auth_env_var = excluded.auth_env_var,
        review_state = CASE
          WHEN source_registry.review_state IN ('ENUMERATION_VERIFIED', 'CONVERGED')
            THEN source_registry.review_state
          ELSE excluded.review_state
        END,
        enabled = 1,
        discovered_from = excluded.discovered_from,
        notes = excluded.notes,
        last_checked_at = excluded.last_checked_at`,
    )
        .run(
      DATA_GO_API_CONTRACT_SOURCE_ID,
      "공공데이터포털 API 상세 계약",
      "행정안전부·공공데이터활용지원센터",
      "https://www.data.go.kr/",
      "https://www.data.go.kr/data/15121937/fileData.do",
      "공공데이터포털 공식 목록 메타정보 DATA_GO_KR_METADATA_API 12,061개",
      "목록 메타정보의 exact API ID 전체를 openapi.do로 조회한다. LEGACY operation POST, inline/external Swagger, LINK outbound URL, WITHDRAWN/UPSTREAM_MISSING을 서로 다른 terminal/blocker 상태로 보존한다.",
          checkedAt,
        );
    },
    options,
  );
}

const STAGED_NATURAL_SORT_FUNCTION =
  "data_go_api_contract_staged_natural_sort_key";

function naturalAsciiSortKey(value: string): Buffer {
  if (/[^\x20-\x7e]/u.test(value)) {
    throw new Error(`staged external ID is not printable ASCII: ${value}`);
  }
  const parts = value.match(/\d+|\D+/gu) ?? [];
  const buffers: Buffer[] = [];
  for (const part of parts) {
    if (/^\d+$/u.test(part)) {
      const normalized = part.replace(/^0+(?=\d)/u, "");
      const header = Buffer.allocUnsafe(5);
      header[0] = 1;
      header.writeUInt32BE(Buffer.byteLength(normalized), 1);
      buffers.push(header, Buffer.from(normalized, "ascii"), Buffer.from([0]));
    } else {
      buffers.push(Buffer.from([2]), Buffer.from(part, "ascii"), Buffer.from([0]));
    }
  }
  return Buffer.concat(buffers);
}

function assertContractRunIdentity(
  database: DatabaseSync,
  runId: string,
  allowedStatuses: readonly string[],
): { source_id: string; epoch_id: string; status: string } {
  const run = database
    .prepare(
      `SELECT source_id, epoch_id, status
       FROM crawl_run
       WHERE run_id = ?`,
    )
    .get(runId) as
    | { source_id: string; epoch_id: string; status: string }
    | undefined;
  if (
    run?.source_id !== DATA_GO_API_CONTRACT_SOURCE_ID ||
    !allowedStatuses.includes(run.status)
  ) {
    throw new Error(
      `contract run identity/status mismatch: ${runId}/${run?.status ?? "MISSING"}`,
    );
  }
  return run;
}

function assertStagedRowIntegrity(
  row: StagedContractObservationRow,
  runId: string,
): void {
  if (row.run_id !== runId) {
    throw new Error(`staged contract row belongs to another run: ${row.run_id}`);
  }
  if (!(CONTRACT_RECORD_TYPES as readonly string[]).includes(row.record_type)) {
    throw new Error(`unsupported staged contract record type: ${row.record_type}`);
  }
  if (!row.api_id || !row.external_id.startsWith(`api:${row.api_id}:`)) {
    throw new Error(`staged API identity mismatch: ${row.external_id}`);
  }
  const expectedObservationId = sha256(
    `${DATA_GO_API_CONTRACT_SOURCE_ID}\0${row.record_type}\0${row.external_id}`,
  );
  if (row.observation_id !== expectedObservationId) {
    throw new Error(`staged observation ID mismatch: ${row.external_id}`);
  }
  if (sha256(row.payload_json) !== row.payload_sha256) {
    throw new Error(`staged payload hash mismatch: ${row.external_id}`);
  }
  try {
    if (canonicalJson(JSON.parse(row.payload_json)) !== row.payload_json) {
      throw new Error("not canonical");
    }
  } catch {
    throw new Error(`staged payload JSON is not canonical: ${row.external_id}`);
  }
  try {
    if (!Array.isArray(JSON.parse(row.checklist_evidence_json))) {
      throw new Error("not an array");
    }
  } catch {
    throw new Error(`staged checklist evidence is invalid: ${row.external_id}`);
  }
  const expectedObservationSha256 = contractObservationSha256({
    title: row.title,
    description: row.description,
    classification: row.classification,
    providerCode: row.provider_code,
    providerName: row.provider_name,
    landingUrl: row.landing_url,
    payloadSha256: row.payload_sha256,
  });
  if (row.observation_sha256 !== expectedObservationSha256) {
    throw new Error(`staged observation hash mismatch: ${row.external_id}`);
  }
}

/**
 * Iterates a RUNNING run's durable pre-publication observations in the exact
 * numeric comparator order used by normalized and portable exports. The
 * iterator validates one row at a time and therefore has bounded memory use.
 */
export function* iterateDataGoApiContractStagedObservations(
  database: DatabaseSync,
  runId: string,
): IterableIterator<DataGoApiContractStagedObservation> {
  assertContractRunIdentity(database, runId, ["RUNNING"]);
  const prematureSnapshotCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM source_snapshot_member
         WHERE run_id = ?`,
      )
      .get(runId)?.count ?? -1,
  );
  if (prematureSnapshotCount !== 0) {
    throw new Error(
      `RUNNING contract run already has canonical snapshot members: ${prematureSnapshotCount}`,
    );
  }
  database.function(
    STAGED_NATURAL_SORT_FUNCTION,
    { deterministic: true },
    (value: unknown) => {
      if (typeof value !== "string") {
        throw new Error("staged natural-sort input must be a string");
      }
      return naturalAsciiSortKey(value);
    },
  );
  const expectedCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM data_go_api_contract_run_staging
         WHERE run_id = ?`,
      )
      .get(runId)?.count ?? -1,
  );
  const sortStatement = database.prepare(
    `SELECT observation_id, record_type, external_id
     FROM data_go_api_contract_run_staging
     WHERE run_id = ?
     ORDER BY record_type,
              ${STAGED_NATURAL_SORT_FUNCTION}(external_id),
              external_id, observation_id`,
  );
  const readRow = database.prepare(
    `SELECT run_id, observation_id, api_id, external_id, record_type, title,
            description, classification, provider_code, provider_name,
            landing_url, payload_json, payload_sha256, observation_sha256,
            checklist_status, checklist_evidence_json, staged_at
     FROM data_go_api_contract_run_staging
     WHERE run_id = ? AND observation_id = ?`,
  );
  let count = 0;
  for (const rawKey of sortStatement.iterate(runId)) {
    const key = rawKey as {
      observation_id: string;
      record_type: string;
      external_id: string;
    };
    const row = readRow.get(
      runId,
      key.observation_id,
    ) as unknown as StagedContractObservationRow | undefined;
    if (
      row === undefined ||
      row.record_type !== key.record_type ||
      row.external_id !== key.external_id
    ) {
      throw new Error(`staged observation sort-key lookup mismatch: ${key.observation_id}`);
    }
    assertStagedRowIntegrity(row, runId);
    count += 1;
    yield {
      observation_id: row.observation_id,
      source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
      external_id: row.external_id,
      record_type: row.record_type,
      title: row.title,
      description: row.description,
      classification: row.classification,
      provider_code: row.provider_code,
      provider_name: row.provider_name,
      landing_url: row.landing_url,
      payload_json: row.payload_json,
      payload_sha256: row.payload_sha256,
      observation_sha256: row.observation_sha256,
      last_run_id: runId,
    };
  }
  if (count !== expectedCount) {
    throw new Error(`staged observation iteration mismatch: ${count}/${expectedCount}`);
  }
  const invalidTerminalCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM data_go_api_contract_terminal_api_staging
         WHERE run_id = ?
           AND (api_id = '' OR api_id GLOB '*[^0-9]*')`,
      )
      .get(runId)?.count ?? -1,
  );
  if (invalidTerminalCount !== 0) {
    throw new Error(`invalid staged terminal API IDs: ${invalidTerminalCount}`);
  }
}

export function readDataGoApiContractStagingSnapshot(
  database: DatabaseSync,
  runId: string,
): DataGoApiContractStagingSnapshot {
  const payloadHash = createHash("sha256").update("[");
  const observationHash = createHash("sha256").update("[");
  let observationCount = 0;
  for (const row of iterateDataGoApiContractStagedObservations(database, runId)) {
    const separator = observationCount === 0 ? "" : ",";
    payloadHash.update(separator).update(
      canonicalJson({
        record_type: row.record_type,
        external_id: row.external_id,
        payload_sha256: row.payload_sha256,
      }),
    );
    observationHash.update(separator).update(
      canonicalJson({
        record_type: row.record_type,
        external_id: row.external_id,
        payload_sha256: row.payload_sha256,
        observation_sha256: row.observation_sha256,
      }),
    );
    observationCount += 1;
  }
  return {
    observationCount,
    payloadAggregateSha256: payloadHash.update("]").digest("hex"),
    observationAggregateSha256: observationHash.update("]").digest("hex"),
  };
}

export function dataGoApiContractDeactivationPolicy(
  enumerationComplete: boolean,
  allowPerApiDeactivation = true,
): DataGoApiContractDeactivationPolicy {
  return enumerationComplete
    ? "ALL_UNSEEN"
    : allowPerApiDeactivation
      ? "TERMINAL_APIS_ONLY"
      : "NONE";
}

interface ActiveUnseenContractObservationRow {
  observation_id: string;
  external_id: string;
  record_type: (typeof CONTRACT_RECORD_TYPES)[number];
  title: string;
  description: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  payload_json: string;
  payload_sha256: string;
}

interface ClassifiedActiveUnseenContractObservation {
  entry: DataGoContractSnapshotEntry;
  apiId: string;
  deactivatedByPolicy: boolean;
}

function contractApiIdFromExternalId(externalId: string): string {
  const match = /^api:(\d+):/u.exec(externalId);
  if (!match?.[1]) {
    throw new Error(`active contract observation has invalid API identity: ${externalId}`);
  }
  return match[1];
}

function stringSetFromRunQuery(
  database: DatabaseSync,
  sql: string,
  runId: string,
): Set<string> {
  const values = new Set<string>();
  for (const raw of database.prepare(sql).iterate(runId)) {
    const value = (raw as { api_id?: unknown }).api_id;
    if (typeof value !== "string" || !/^\d+$/u.test(value)) {
      throw new Error(`contract staging contains an invalid API ID: ${String(value)}`);
    }
    values.add(value);
  }
  return values;
}

function* iterateClassifiedActiveUnseenContractObservations(
  database: DatabaseSync,
  runId: string,
  deactivationPolicy: DataGoApiContractDeactivationPolicy,
): IterableIterator<ClassifiedActiveUnseenContractObservation> {
  assertContractRunIdentity(database, runId, ["RUNNING"]);
  const terminalApiIds = stringSetFromRunQuery(
    database,
    `SELECT api_id
     FROM data_go_api_contract_terminal_api_staging
     WHERE run_id = ?
     ORDER BY api_id`,
    runId,
  );
  const selectedApiIds = stringSetFromRunQuery(
    database,
    `SELECT DISTINCT api_id
     FROM data_go_api_contract_run_staging
     WHERE run_id = ?
     ORDER BY api_id`,
    runId,
  );
  database.function(
    STAGED_NATURAL_SORT_FUNCTION,
    { deterministic: true },
    (value: unknown) => {
      if (typeof value !== "string") {
        throw new Error("active unseen natural-sort input must be a string");
      }
      return naturalAsciiSortKey(value);
    },
  );
  const placeholders = CONTRACT_RECORD_TYPES.map(() => "?").join(", ");
  const statement = database.prepare(
    `SELECT observation.observation_id, observation.external_id,
            observation.record_type, observation.title,
            observation.description, observation.classification,
            observation.provider_code, observation.provider_name,
            observation.landing_url, observation.payload_json,
            observation.payload_sha256
     FROM source_observation AS observation
     WHERE observation.source_id = ?
       AND observation.record_type IN (${placeholders})
       AND observation.active_in_source = 1
       AND NOT EXISTS (
         SELECT 1
         FROM data_go_api_contract_run_staging AS stage
         WHERE stage.run_id = ?
           AND stage.external_id = observation.external_id
           AND stage.record_type = observation.record_type
       )
     ORDER BY observation.record_type,
              ${STAGED_NATURAL_SORT_FUNCTION}(observation.external_id),
              observation.external_id, observation.observation_id`,
  );
  for (const raw of statement.iterate(
    DATA_GO_API_CONTRACT_SOURCE_ID,
    ...CONTRACT_RECORD_TYPES,
    runId,
  )) {
    const row = raw as unknown as ActiveUnseenContractObservationRow;
    if (!(CONTRACT_RECORD_TYPES as readonly string[]).includes(row.record_type)) {
      throw new Error(
        `active unseen observation has unsupported type: ${row.record_type}`,
      );
    }
    const apiId = contractApiIdFromExternalId(row.external_id);
    if (sha256(row.payload_json) !== row.payload_sha256) {
      throw new Error(`active unseen payload hash mismatch: ${row.external_id}`);
    }
    try {
      if (canonicalJson(JSON.parse(row.payload_json)) !== row.payload_json) {
        throw new Error("not canonical");
      }
    } catch {
      throw new Error(`active unseen payload JSON is not canonical: ${row.external_id}`);
    }
    const partialEvidenceForSelectedApi =
      row.external_id.startsWith(`api:${apiId}:partial:`) &&
      selectedApiIds.has(apiId);
    const deactivatedByPolicy = deactivationPolicy === "ALL_UNSEEN" ||
      (deactivationPolicy === "TERMINAL_APIS_ONLY" &&
        (terminalApiIds.has(apiId) || partialEvidenceForSelectedApi));
    yield {
      apiId,
      deactivatedByPolicy,
      entry: {
        record_type: row.record_type,
        external_id: row.external_id,
        payload_sha256: row.payload_sha256,
        observation_sha256: contractObservationSha256({
          title: row.title,
          description: row.description,
          classification: row.classification,
          providerCode: row.provider_code,
          providerName: row.provider_name,
          landingUrl: row.landing_url,
          payloadSha256: row.payload_sha256,
        }),
      },
    };
  }
}

export function* iterateDataGoApiContractRetainedActiveUnseenObservations(
  database: DatabaseSync,
  runId: string,
  deactivationPolicy: DataGoApiContractDeactivationPolicy,
): IterableIterator<DataGoContractSnapshotEntry> {
  for (const observation of iterateClassifiedActiveUnseenContractObservations(
    database,
    runId,
    deactivationPolicy,
  )) {
    if (!observation.deactivatedByPolicy) yield observation.entry;
  }
}

function calculateDataGoApiContractPersistence(
  database: DatabaseSync,
  runId: string,
  deactivationPolicy: DataGoApiContractDeactivationPolicy,
): DataGoContractPersistCounts {
  const staged = database
    .prepare(
      `SELECT
         COUNT(*) AS observation_count,
         COALESCE(SUM(CASE WHEN observation.observation_id IS NULL THEN 1 ELSE 0 END), 0)
           AS new_count,
         COALESCE(SUM(CASE
           WHEN observation.observation_id IS NOT NULL AND (
             observation.active_in_source = 0 OR
             observation.title <> stage.title OR
             observation.description <> stage.description OR
             observation.classification <> stage.classification OR
             observation.provider_code <> stage.provider_code OR
             observation.provider_name <> stage.provider_name OR
             observation.landing_url <> stage.landing_url OR
             observation.payload_sha256 <> stage.payload_sha256
           ) THEN 1 ELSE 0 END), 0) AS changed_count,
         COALESCE(SUM(CASE
           WHEN observation.observation_id IS NOT NULL
            AND observation.active_in_source = 0 THEN 1 ELSE 0 END), 0)
           AS reactivated_count
       FROM data_go_api_contract_run_staging AS stage
       LEFT JOIN source_observation AS observation
         ON observation.source_id = ?
        AND observation.external_id = stage.external_id
        AND observation.record_type = stage.record_type
       WHERE stage.run_id = ?`,
    )
    .get(DATA_GO_API_CONTRACT_SOURCE_ID, runId) as {
    observation_count: number;
    new_count: number;
    changed_count: number;
    reactivated_count: number;
  };
  const payloadHash = createHash("sha256").update("[");
  const observationHash = createHash("sha256").update("[");
  let missingCount = 0;
  let deactivatedCount = 0;
  let retainedCount = 0;
  for (const observation of iterateClassifiedActiveUnseenContractObservations(
    database,
    runId,
    deactivationPolicy,
  )) {
    missingCount += 1;
    if (observation.deactivatedByPolicy) {
      deactivatedCount += 1;
      continue;
    }
    const separator = retainedCount === 0 ? "" : ",";
    payloadHash.update(separator).update(
      canonicalJson({
        record_type: observation.entry.record_type,
        external_id: observation.entry.external_id,
        payload_sha256: observation.entry.payload_sha256,
      }),
    );
    observationHash.update(separator).update(canonicalJson(observation.entry));
    retainedCount += 1;
  }
  return {
    observationCount: Number(staged.observation_count),
    newCount: Number(staged.new_count),
    changedCount: Number(staged.changed_count),
    reactivatedCount: Number(staged.reactivated_count),
    missingCount,
    deactivatedCount,
    schemaVersion: DATA_GO_API_CONTRACT_PERSISTENCE_SCHEMA_VERSION,
    retainedActiveUnseen: {
      count: retainedCount,
      payloadAggregateSha256: payloadHash.update("]").digest("hex"),
      observationAggregateSha256: observationHash.update("]").digest("hex"),
    },
  };
}

export class DataGoApiContractRunStore {
  private readonly insertStagedObservation;
  private readonly insertStagedTerminalApi;
  private readonly storageGuardOptions: DataGoApiContractStorageGuardOptions;
  private preparedPolicy: DataGoApiContractDeactivationPolicy | null = null;

  constructor(
    private readonly database: DatabaseSync,
    private readonly runId: string,
    private readonly now: () => string,
    options: DataGoApiContractStorageGuardOptions = {},
  ) {
    assertContractRunIdentity(database, this.runId, ["RUNNING"]);
    this.storageGuardOptions = options;
    this.insertStagedObservation = database.prepare(
      `INSERT INTO data_go_api_contract_run_staging (
        run_id, observation_id, api_id, external_id, record_type, title,
        description, classification, provider_code, provider_name, landing_url,
        payload_json, payload_sha256, observation_sha256, checklist_status,
        checklist_evidence_json, staged_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertStagedTerminalApi = database.prepare(
      `INSERT INTO data_go_api_contract_terminal_api_staging (
        run_id, api_id, staged_at
      ) VALUES (?, ?, ?)`,
    );
  }

  persistApiResult(result: DataGoApiItemResult): void {
    if (this.preparedPolicy !== null) {
      throw new Error(`contract run store is already prepared: ${this.runId}`);
    }
    this.assertApiResultStorageInvariants(result);
    const timestamp = this.now();
    runDataGoApiContractStorageTransaction(
      this.database,
      {
        phase: "PERSIST_API_RESULT",
        runId: this.runId,
        apiId: result.summary.apiId,
      },
      () => {
        for (const record of result.records) {
          this.persistRecord(record, result, timestamp);
        }
        if (result.summary.terminalComplete) {
          this.insertStagedTerminalApi.run(
            this.runId,
            result.summary.apiId,
            timestamp,
          );
        }
      },
      this.storageGuardOptions,
    );
  }

  private assertApiResultStorageInvariants(result: DataGoApiItemResult): void {
    if (result.records.length === 0) {
      throw new Error(`API result must contain at least one record: ${result.summary.apiId}`);
    }
    if (result.summary.recordCount !== result.records.length) {
      throw new Error(
        `API result record count mismatch: ${result.summary.apiId}:` +
          `${result.summary.recordCount}/${result.records.length}`,
      );
    }
    const apiPrefix = `api:${result.summary.apiId}:`;
    const partialPrefix = `${apiPrefix}partial:`;
    for (const record of result.records) {
      if (!record.externalId.startsWith(apiPrefix)) {
        throw new Error(
          `API result record identity mismatch: ${result.summary.apiId}:${record.externalId}`,
        );
      }
      if (record.payload.api_id !== result.summary.apiId) {
        throw new Error(
          `API result payload identity mismatch: ${result.summary.apiId}:${record.externalId}`,
        );
      }
      const partialIdentity = record.externalId.startsWith(partialPrefix);
      if (partialIdentity && record.recordType !== "DATA_GO_KR_API_OPERATION") {
        throw new Error(
          `partial namespace is reserved for operation evidence: ${record.externalId}`,
        );
      }
      if (record.recordType !== "DATA_GO_KR_API_OPERATION") continue;
      if (result.summary.terminalComplete) {
        if (partialIdentity || record.payload.api_contract_terminal !== true) {
          throw new Error(
            `terminal operation must use canonical identity and terminal payload: ${record.externalId}`,
          );
        }
      } else if (
        !partialIdentity ||
        record.payload.api_contract_terminal !== false ||
        record.checklistStatus !== "BLOCKED_UPSTREAM"
      ) {
        throw new Error(
          `nonterminal operation must use blocked partial evidence identity: ${record.externalId}`,
        );
      }
    }
  }

  private persistRecord(
    record: DataGoApiContractInventoryRecord,
    result: DataGoApiItemResult,
    timestamp: string,
  ): void {
    const key = `${record.recordType}\0${record.externalId}`;
    const duplicate = this.database
      .prepare(
        `SELECT 1 AS present
         FROM data_go_api_contract_run_staging
         WHERE run_id = ? AND record_type = ? AND external_id = ?`,
      )
      .get(this.runId, record.recordType, record.externalId);
    if (duplicate !== undefined) {
      throw new Error(`duplicate contract observation in run: ${key}`);
    }
    const payloadJson = canonicalJson(record.payload);
    const payloadSha256 = sha256(payloadJson);
    const observationSha256 = contractObservationSha256({
      title: record.title,
      description: record.description,
      classification: record.classification,
      providerCode: record.providerCode,
      providerName: record.providerName,
      landingUrl: record.landingUrl,
      payloadSha256,
    });
    const observationId = sha256(
      `${DATA_GO_API_CONTRACT_SOURCE_ID}\0${record.recordType}\0${record.externalId}`,
    );
    this.insertStagedObservation.run(
      this.runId,
      observationId,
      result.summary.apiId,
      record.externalId,
      record.recordType,
      record.title,
      record.description,
      record.classification,
      record.providerCode,
      record.providerName,
      record.landingUrl,
      payloadJson,
      payloadSha256,
      observationSha256,
      record.checklistStatus,
      JSON.stringify([
        {
          kind: "DATA_GO_KR_API_CONTRACT_EVIDENCE",
          run_id: this.runId,
          api_id: result.summary.apiId,
          api_type: result.summary.apiType,
          state: result.summary.state,
          page_sha256: result.summary.pageSha256,
          external_swagger_sha256: result.summary.externalSwaggerSha256,
          official_url: record.landingUrl,
          parent_source_id: DATA_GO_API_METADATA_SOURCE_ID,
          parent_record_type: DATA_GO_API_METADATA_RECORD_TYPE,
        },
      ]),
      timestamp,
    );
  }

  finish(
    enumerationComplete: boolean,
    allowPerApiDeactivation = true,
  ): DataGoContractPersistCounts {
    const policy = dataGoApiContractDeactivationPolicy(
      enumerationComplete,
      allowPerApiDeactivation,
    );
    if (this.preparedPolicy !== null && this.preparedPolicy !== policy) {
      throw new Error(
        `contract run was already prepared with ${this.preparedPolicy}, not ${policy}`,
      );
    }
    // Fully validate the durable stage without mutating it. This iterator is
    // deliberately consumed even though counts are set-based so corruption
    // cannot survive until artifact generation.
    readDataGoApiContractStagingSnapshot(this.database, this.runId);
    const counts = calculateDataGoApiContractPersistence(
      this.database,
      this.runId,
      policy,
    );
    this.preparedPolicy = policy;
    return counts;
  }

  retainedActiveUnseenEntries(): Iterable<DataGoContractSnapshotEntry> {
    if (this.preparedPolicy === null) {
      throw new Error("contract run must be prepared before reading retained rows");
    }
    return iterateDataGoApiContractRetainedActiveUnseenObservations(
      this.database,
      this.runId,
      this.preparedPolicy,
    );
  }

  snapshotEntries(): DataGoContractSnapshotEntry[] {
    return [...iterateDataGoApiContractStagedObservations(this.database, this.runId)]
      .map((row) => ({
        record_type: row.record_type,
        external_id: row.external_id,
        payload_sha256: row.payload_sha256,
        observation_sha256: row.observation_sha256,
      }));
  }
}

export function persistDataGoRawArtifacts(
  database: DatabaseSync,
  runId: string,
  artifacts: readonly DataGoRawArtifact[],
  options: DataGoApiContractStorageGuardOptions = {},
): void {
  const insertArtifact = database.prepare(
    `INSERT OR IGNORE INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertOccurrence = database.prepare(
    `INSERT OR IGNORE INTO raw_artifact_occurrence (
      occurrence_id, run_id, source_id, artifact_sha256, official_url,
      local_path, fetched_at, mime_type, byte_length, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  runDataGoApiContractStorageTransaction(
    database,
    { phase: "PERSIST_RAW_ARTIFACTS", runId },
    () => {
      for (const artifact of artifacts) {
        insertArtifact.run(
          sha256(`${DATA_GO_API_CONTRACT_SOURCE_ID}\0${artifact.sha256}`),
          runId,
          DATA_GO_API_CONTRACT_SOURCE_ID,
          artifact.officialUrl,
          artifact.localPath,
          artifact.fetchedAt,
          artifact.mimeType,
          artifact.byteLength,
          artifact.sha256,
          artifact.rowCount,
        );
        insertOccurrence.run(
          sha256(`${runId}\0${artifact.localPath}\0${artifact.sha256}`),
          runId,
          DATA_GO_API_CONTRACT_SOURCE_ID,
          artifact.sha256,
          artifact.officialUrl,
          artifact.localPath,
          artifact.fetchedAt,
          artifact.mimeType,
          artifact.byteLength,
          artifact.rowCount,
        );
      }
    },
    options,
  );
}

export const DATA_GO_API_RECONCILIATION_METRIC_NAMES = [
  "metadata_api_ids",
  "openapi_page_raw_response_coverage",
  "api_contract_terminal_states",
  "api_operations_discovered_vs_parsed",
] as const;

function writeDataGoApiCountReconciliations(
  database: DatabaseSync,
  values: {
    epochId: string;
    runId: string;
    audit: DataGoApiCollectorAudit;
    reportPath: string;
    updatedAt: string;
  },
): void {
  const metrics = dataGoApiReconciliationMetrics(values);
  const upsert = database.prepare(
    `INSERT INTO count_reconciliation (
      reconciliation_id, epoch_id, source_id, metric_name,
      reported_value, observed_value, delta, status,
      consecutive_identical_full_runs, reason, evidence_json,
      first_run_id, last_run_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(epoch_id, source_id, metric_name) DO UPDATE SET
      reported_value = excluded.reported_value,
      observed_value = excluded.observed_value,
      delta = excluded.delta,
      status = excluded.status,
      consecutive_identical_full_runs = CASE
        WHEN count_reconciliation.last_run_id = excluded.last_run_id
        THEN count_reconciliation.consecutive_identical_full_runs
        WHEN excluded.status <> 'RESOLVED'
        THEN count_reconciliation.consecutive_identical_full_runs
        WHEN count_reconciliation.status = 'RESOLVED'
         AND count_reconciliation.reported_value = excluded.reported_value
         AND count_reconciliation.observed_value = excluded.observed_value
         AND count_reconciliation.delta = excluded.delta
        THEN count_reconciliation.consecutive_identical_full_runs + 1
        ELSE 1 END,
      reason = excluded.reason,
      evidence_json = excluded.evidence_json,
      last_run_id = excluded.last_run_id,
      updated_at = excluded.updated_at`,
  );
  for (const metric of metrics) {
    upsert.run(
      sha256(
        `${values.epochId}\0${DATA_GO_API_CONTRACT_SOURCE_ID}\0${metric.name}`,
      ),
      values.epochId,
      DATA_GO_API_CONTRACT_SOURCE_ID,
      metric.name,
      metric.reported,
      metric.observed,
      metric.delta,
      metric.status,
      values.audit.status === "COMPLETE" ? 1 : 0,
      metric.reason,
      metric.evidenceJson,
      values.runId,
      values.runId,
      values.updatedAt,
      values.updatedAt,
    );
  }
}

interface DataGoApiReconciliationMetric {
  name: (typeof DATA_GO_API_RECONCILIATION_METRIC_NAMES)[number];
  reported: number;
  observed: number;
  delta: number;
  status: "RESOLVED" | "OPEN";
  reason: string;
  evidenceJson: string;
}

function dataGoApiReconciliationMetrics(values: {
  audit: DataGoApiCollectorAudit;
  runId: string;
  reportPath: string;
}): DataGoApiReconciliationMetric[] {
  const base = [
    {
      name: DATA_GO_API_RECONCILIATION_METRIC_NAMES[0],
      reported: values.audit.expectedApiCount,
      observed: values.audit.metadataApiCount,
      reason: "data-go-kr-metadata-list DATA_GO_KR_METADATA_API exact ID reconciliation",
    },
    {
      name: DATA_GO_API_RECONCILIATION_METRIC_NAMES[1],
      reported: values.audit.expectedApiCount,
      observed: values.audit.rawOpenapiPageResponseCount,
      reason: "Every metadata API ID must have raw openapi.do response evidence",
    },
    {
      name: DATA_GO_API_RECONCILIATION_METRIC_NAMES[2],
      reported: values.audit.expectedApiCount,
      observed: values.audit.terminalApiCount,
      reason: "LEGACY/Swagger/LINK/WITHDRAWN terminal-state reconciliation",
    },
    {
      name: DATA_GO_API_RECONCILIATION_METRIC_NAMES[3],
      reported: values.audit.discoveredOperationCount,
      observed: values.audit.parsedOperationCount,
      reason: "Every discovered LEGACY or Swagger operation must parse",
    },
  ];
  return base.map((metric) => {
    const delta = metric.observed - metric.reported;
    return {
      ...metric,
      delta,
      status:
        values.audit.status === "COMPLETE" && delta === 0
          ? "RESOLVED" as const
          : "OPEN" as const,
      evidenceJson: JSON.stringify([
          {
            run_id: values.runId,
            report_path: values.reportPath,
            collector_status: values.audit.status,
          },
        ]),
    };
  });
}

export function upsertDataGoApiCountReconciliations(
  database: DatabaseSync,
  values: {
    epochId: string;
    runId: string;
    audit: DataGoApiCollectorAudit;
    reportPath: string;
    updatedAt: string;
  },
  options: DataGoApiContractStorageGuardOptions = {},
): void {
  runDataGoApiContractStorageTransaction(
    database,
    { phase: "UPSERT_RECONCILIATION", runId: values.runId },
    () => writeDataGoApiCountReconciliations(database, values),
    options,
  );
}

export function readDataGoApiContractRunPublicationState(
  database: DatabaseSync,
  values: {
    epochId: string;
    runId: string;
    expected?: DataGoApiContractRunFinalization;
  },
): DataGoApiContractRunPublicationState {
  if (values.expected !== undefined) {
    assertDataGoApiContractRunFinalization(values.expected);
  }
  const run = database
    .prepare(
      `SELECT source_id, epoch_id, status
       FROM crawl_run
       WHERE run_id = ?`,
    )
    .get(values.runId) as
    | { source_id: string; epoch_id: string; status: string }
    | undefined;
  if (run === undefined) {
    return { runStatus: "MISSING", reconciliationFinalized: false };
  }
  if (
    run.source_id !== DATA_GO_API_CONTRACT_SOURCE_ID ||
    run.epoch_id !== values.epochId
  ) {
    throw new Error(
      `crawl_run identity mismatch while reading publication state: ${values.runId}`,
    );
  }
  if (!["RUNNING", "COMPLETE", "PARTIAL", "FAILED"].includes(run.status)) {
    throw new Error(
      `unsupported crawl_run status while reading publication state: ${run.status}`,
    );
  }
  const reconciliationFinalized =
    run.status === "COMPLETE" &&
    values.expected !== undefined &&
    storedDataGoApiRunFinalizationMatches(database, values.expected);
  return {
    runStatus: run.status as Exclude<
      DataGoApiContractRunPublicationState["runStatus"],
      "MISSING"
    >,
    reconciliationFinalized,
  };
}

function assertDataGoApiContractRunFinalization(
  values: DataGoApiContractRunFinalization,
): void {
  if (values.audit.status !== "COMPLETE" && values.audit.status !== "PARTIAL") {
    throw new Error(`cannot finalize successful run as ${values.audit.status}`);
  }
  if (!/^[a-f0-9]{64}$/u.test(values.artifactAggregateSha256)) {
    throw new Error("artifactAggregateSha256 must be a lowercase SHA-256 digest");
  }
  if (
    !["ALL_UNSEEN", "TERMINAL_APIS_ONLY", "NONE"].includes(
      values.deactivationPolicy,
    )
  ) {
    throw new Error(`unsupported deactivation policy: ${values.deactivationPolicy}`);
  }
  if (
    values.audit.status === "COMPLETE" &&
    values.deactivationPolicy !== "ALL_UNSEEN"
  ) {
    throw new Error("COMPLETE finalization must deactivate every unseen row");
  }
  if (
    values.audit.status === "PARTIAL" &&
    values.deactivationPolicy === "ALL_UNSEEN"
  ) {
    throw new Error("PARTIAL finalization cannot deactivate unrelated APIs");
  }
  for (const [name, count] of [
    ["observationCount", values.persistence.observationCount],
    ["newCount", values.persistence.newCount],
    ["changedCount", values.persistence.changedCount],
    ["reactivatedCount", values.persistence.reactivatedCount],
    ["missingCount", values.persistence.missingCount],
    ["deactivatedCount", values.persistence.deactivatedCount],
  ] as const) {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`persistence.${name} must be a non-negative safe integer`);
    }
  }
  if (values.persistence.deactivatedCount > values.persistence.missingCount) {
    throw new Error("deactivatedCount cannot exceed missingCount");
  }
  const hasV2Schema = values.persistence.schemaVersion !== undefined;
  const retained = values.persistence.retainedActiveUnseen;
  if (hasV2Schema !== (retained !== undefined)) {
    throw new Error("persistence v2 schema and retained snapshot must appear together");
  }
  if (hasV2Schema) {
    if (
      values.persistence.schemaVersion !==
        DATA_GO_API_CONTRACT_PERSISTENCE_SCHEMA_VERSION
    ) {
      throw new Error(
        `unsupported contract persistence schema: ${values.persistence.schemaVersion}`,
      );
    }
    if (!Number.isSafeInteger(retained!.count) || retained!.count < 0) {
      throw new Error("persistence retainedActiveUnseen.count is invalid");
    }
    for (const [name, digest] of [
      ["payloadAggregateSha256", retained!.payloadAggregateSha256],
      ["observationAggregateSha256", retained!.observationAggregateSha256],
    ] as const) {
      if (!/^[a-f0-9]{64}$/u.test(digest)) {
        throw new Error(
          `persistence retainedActiveUnseen.${name} must be a lowercase SHA-256`,
        );
      }
    }
    if (
      values.persistence.missingCount !==
        values.persistence.deactivatedCount + retained!.count
    ) {
      throw new Error(
        "persistence missingCount must partition into deactivated and retained rows",
      );
    }
    if (
      values.deactivationPolicy === "ALL_UNSEEN" &&
      retained!.count !== 0
    ) {
      throw new Error("ALL_UNSEEN persistence cannot retain active unseen rows");
    }
    if (
      values.deactivationPolicy === "NONE" &&
      values.persistence.deactivatedCount !== 0
    ) {
      throw new Error("NONE persistence cannot deactivate active unseen rows");
    }
  }
  if (
    !Number.isSafeInteger(values.stagingSnapshot.observationCount) ||
    values.stagingSnapshot.observationCount < 0 ||
    values.stagingSnapshot.observationCount !==
      values.persistence.observationCount
  ) {
    throw new Error("staging snapshot observation count does not match persistence");
  }
  for (const [name, digest] of [
    ["payloadAggregateSha256", values.stagingSnapshot.payloadAggregateSha256],
    [
      "observationAggregateSha256",
      values.stagingSnapshot.observationAggregateSha256,
    ],
  ] as const) {
    if (!/^[a-f0-9]{64}$/u.test(digest)) {
      throw new Error(`stagingSnapshot.${name} must be a lowercase SHA-256`);
    }
  }
  if (
    values.metadataParent.source_id !== DATA_GO_API_METADATA_SOURCE_ID ||
    values.metadataParent.record_type !== DATA_GO_API_METADATA_RECORD_TYPE ||
    !/^[a-f0-9]{64}$/u.test(values.metadataParent.aggregate_sha256)
  ) {
    throw new Error("metadata parent identity or aggregate is invalid");
  }
  if (values.audit.status !== "COMPLETE") return;
  if (
    values.audit.expectedApiCount !== DATA_GO_API_EXPECTED_TOTAL ||
    values.audit.metadataApiCount !== DATA_GO_API_EXPECTED_TOTAL ||
    values.audit.selectedApiCount !== DATA_GO_API_EXPECTED_TOTAL ||
    values.audit.rawOpenapiPageResponseCount !== DATA_GO_API_EXPECTED_TOTAL ||
    values.audit.terminalApiCount !== DATA_GO_API_EXPECTED_TOTAL ||
    values.audit.metadataIdsUnique !== true ||
    values.audit.metadataIdsExact !== true ||
    values.audit.discoveredOperationCount !== values.audit.parsedOperationCount ||
    values.audit.parsedOperationCount !== values.audit.completeOperationCount ||
    values.audit.partialReasons.length !== 0 ||
    values.audit.blockers.some((blocker) => blocker.blockingForComplete)
  ) {
    throw new Error("COMPLETE audit does not satisfy exact finalization invariants");
  }
  const metrics = dataGoApiReconciliationMetrics({
    audit: values.audit,
    runId: values.runId,
    reportPath: values.reportPath,
  });
  if (metrics.some((metric) => metric.status !== "RESOLVED" || metric.delta !== 0)) {
    throw new Error("COMPLETE audit does not resolve all exact-count metrics");
  }
}

function storedDataGoApiRunFinalizationMatches(
  database: DatabaseSync,
  values: DataGoApiContractRunFinalization,
): boolean {
  const run = database
    .prepare(
      `SELECT source_id, epoch_id, status, finished_at, reported_total,
              fetched_count, unique_count, new_count, changed_count,
              missing_count, fatal_error_count, artifact_sha256, notes
       FROM crawl_run
       WHERE run_id = ?`,
    )
    .get(values.runId) as
    | {
        source_id: string;
        epoch_id: string;
        status: string;
        finished_at: string | null;
        reported_total: number | null;
        fetched_count: number | null;
        unique_count: number | null;
        new_count: number | null;
        changed_count: number | null;
        missing_count: number | null;
        fatal_error_count: number | null;
        artifact_sha256: string | null;
        notes: string | null;
      }
    | undefined;
  if (
    run === undefined ||
    run.source_id !== DATA_GO_API_CONTRACT_SOURCE_ID ||
    run.epoch_id !== values.epochId ||
    run.status !== values.audit.status ||
    run.finished_at !== values.updatedAt ||
    run.reported_total !== DATA_GO_API_EXPECTED_TOTAL ||
    run.fetched_count !== values.audit.rawOpenapiPageResponseCount ||
    run.unique_count !== values.persistence.observationCount ||
    run.new_count !== values.persistence.newCount ||
    run.changed_count !== values.persistence.changedCount ||
    run.missing_count !== values.persistence.missingCount ||
    run.fatal_error_count !== 0 ||
    run.artifact_sha256 !== values.artifactAggregateSha256 ||
    run.notes !== JSON.stringify(values.notes)
  ) {
    return false;
  }
  const rows = database
    .prepare(
      `SELECT metric_name, reported_value, observed_value, delta, status,
              reason, evidence_json, last_run_id, updated_at
       FROM count_reconciliation
       WHERE epoch_id = ? AND source_id = ?`,
    )
    .all(values.epochId, DATA_GO_API_CONTRACT_SOURCE_ID) as unknown as Array<{
    metric_name: string;
    reported_value: number;
    observed_value: number;
    delta: number;
    status: string;
    reason: string;
    evidence_json: string;
    last_run_id: string;
    updated_at: string;
  }>;
  const expectedMetrics = dataGoApiReconciliationMetrics({
    audit: values.audit,
    runId: values.runId,
    reportPath: values.reportPath,
  });
  const expectedNames = new Set<string>(
    expectedMetrics.map((metric) => metric.name),
  );
  const matching = rows.filter((row) => expectedNames.has(row.metric_name));
  if (
    matching.length !== expectedMetrics.length ||
    new Set(matching.map((row) => row.metric_name)).size !== expectedMetrics.length
  ) {
    return false;
  }
  const rowsByName = new Map(matching.map((row) => [row.metric_name, row]));
  const reconciliationsMatch = expectedMetrics.every((metric) => {
    const row = rowsByName.get(metric.name);
    return (
      row !== undefined &&
      row.reported_value === metric.reported &&
      row.observed_value === metric.observed &&
      row.delta === metric.delta &&
      row.status === metric.status &&
      row.reason === metric.reason &&
      row.evidence_json === metric.evidenceJson &&
      row.last_run_id === values.runId &&
      row.updated_at === values.updatedAt
    );
  });
  if (!reconciliationsMatch) return false;
  const remainingStagingCount = Number(
    database
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM data_go_api_contract_run_staging
            WHERE run_id = ?) +
           (SELECT COUNT(*) FROM data_go_api_contract_terminal_api_staging
            WHERE run_id = ?) AS count`,
      )
      .get(values.runId, values.runId)?.count ?? -1,
  );
  if (remainingStagingCount !== 0) return false;
  try {
    return stagingSnapshotsEqual(
      readCanonicalDataGoApiContractSnapshot(database, values.runId),
      values.stagingSnapshot,
    );
  } catch {
    return false;
  }
}

function persistenceCountsEqual(
  left: DataGoContractPersistCounts,
  right: DataGoContractPersistCounts,
): boolean {
  const baseCountsEqual =
    left.observationCount === right.observationCount &&
    left.newCount === right.newCount &&
    left.changedCount === right.changedCount &&
    left.reactivatedCount === right.reactivatedCount &&
    left.missingCount === right.missingCount &&
    left.deactivatedCount === right.deactivatedCount;
  if (!baseCountsEqual) return false;
  // A legacy v1 publish journal has no retained-row evidence. Preserve exact
  // recovery compatibility while every newly-created v2 finalization must
  // compare the sealed retained snapshot as well.
  if (
    right.schemaVersion === undefined &&
    right.retainedActiveUnseen === undefined
  ) {
    return true;
  }
  return (
    left.schemaVersion === right.schemaVersion &&
    canonicalJson(left.retainedActiveUnseen) ===
      canonicalJson(right.retainedActiveUnseen)
  );
}

function stagingSnapshotsEqual(
  left: DataGoApiContractStagingSnapshot,
  right: DataGoApiContractStagingSnapshot,
): boolean {
  return (
    left.observationCount === right.observationCount &&
    left.payloadAggregateSha256 === right.payloadAggregateSha256 &&
    left.observationAggregateSha256 === right.observationAggregateSha256
  );
}

function assertMetadataParentUnchanged(
  database: DatabaseSync,
  values: DataGoApiContractRunFinalization,
): void {
  const rows = loadDataGoApiMetadataRows(database);
  assertExpectedMetadataApiCount(rows);
  const actual = buildDataGoMetadataParentProvenance(
    database,
    rows,
    values.epochId,
  );
  if (canonicalJson(actual) !== canonicalJson(values.metadataParent)) {
    throw new Error("metadata parent changed before contract terminal commit");
  }
}

function readCanonicalDataGoApiContractSnapshot(
  database: DatabaseSync,
  runId: string,
): DataGoApiContractStagingSnapshot {
  database.function(
    STAGED_NATURAL_SORT_FUNCTION,
    { deterministic: true },
    (value: unknown) => {
      if (typeof value !== "string") {
        throw new Error("canonical natural-sort input must be a string");
      }
      return naturalAsciiSortKey(value);
    },
  );
  const expectedCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM source_snapshot_member
         WHERE run_id = ?`,
      )
      .get(runId)?.count ?? -1,
  );
  const sortKeys = database.prepare(
    `SELECT observation.observation_id, observation.record_type,
            observation.external_id
     FROM source_snapshot_member AS member
     JOIN source_observation AS observation
       ON observation.observation_id = member.observation_id
     WHERE member.run_id = ?
     ORDER BY observation.record_type,
              ${STAGED_NATURAL_SORT_FUNCTION}(observation.external_id),
              observation.external_id, observation.observation_id`,
  );
  const readRow = database.prepare(
    `SELECT observation.observation_id, observation.source_id,
            observation.external_id, observation.record_type,
            observation.title, observation.description,
            observation.classification, observation.provider_code,
            observation.provider_name, observation.landing_url,
            observation.payload_json, observation.payload_sha256,
            observation.last_run_id
     FROM source_snapshot_member AS member
     JOIN source_observation AS observation
       ON observation.observation_id = member.observation_id
     WHERE member.run_id = ? AND member.observation_id = ?`,
  );
  const payloadHash = createHash("sha256").update("[");
  const observationHash = createHash("sha256").update("[");
  let observationCount = 0;
  for (const rawKey of sortKeys.iterate(runId)) {
    const key = rawKey as {
      observation_id: string;
      record_type: string;
      external_id: string;
    };
    const row = readRow.get(runId, key.observation_id) as
      | {
          observation_id: string;
          source_id: string;
          external_id: string;
          record_type: string;
          title: string;
          description: string;
          classification: string;
          provider_code: string;
          provider_name: string;
          landing_url: string;
          payload_json: string;
          payload_sha256: string;
          last_run_id: string;
        }
      | undefined;
    if (
      row === undefined ||
      row.record_type !== key.record_type ||
      row.external_id !== key.external_id ||
      row.source_id !== DATA_GO_API_CONTRACT_SOURCE_ID ||
      row.last_run_id !== runId ||
      !(CONTRACT_RECORD_TYPES as readonly string[]).includes(row.record_type) ||
      sha256(row.payload_json) !== row.payload_sha256
    ) {
      throw new Error(`canonical contract snapshot row mismatch: ${key.observation_id}`);
    }
    try {
      if (canonicalJson(JSON.parse(row.payload_json)) !== row.payload_json) {
        throw new Error("not canonical");
      }
    } catch {
      throw new Error(`canonical payload is invalid: ${row.external_id}`);
    }
    const semanticHash = contractObservationSha256({
      title: row.title,
      description: row.description,
      classification: row.classification,
      providerCode: row.provider_code,
      providerName: row.provider_name,
      landingUrl: row.landing_url,
      payloadSha256: row.payload_sha256,
    });
    const separator = observationCount === 0 ? "" : ",";
    payloadHash.update(separator).update(
      canonicalJson({
        record_type: row.record_type,
        external_id: row.external_id,
        payload_sha256: row.payload_sha256,
      }),
    );
    observationHash.update(separator).update(
      canonicalJson({
        record_type: row.record_type,
        external_id: row.external_id,
        payload_sha256: row.payload_sha256,
        observation_sha256: semanticHash,
      }),
    );
    observationCount += 1;
  }
  if (observationCount !== expectedCount) {
    throw new Error(
      `canonical snapshot iteration mismatch: ${observationCount}/${expectedCount}`,
    );
  }
  return {
    observationCount,
    payloadAggregateSha256: payloadHash.update("]").digest("hex"),
    observationAggregateSha256: observationHash.update("]").digest("hex"),
  };
}

const SYSTEM_MANAGED_RETAINED_CHECKLIST_STATUSES = new Set([
  "UNASSESSED",
  "ACCESS_EVIDENCE_READY",
  "SPEC_READY",
  "STALE",
  "BLOCKED_UPSTREAM",
  "WITHDRAWN_CONFIRMED",
]);

interface RetainedBlockedChecklistRow {
  observation_id: string;
  external_id: string;
  record_type: string;
  title: string;
  description: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  payload_sha256: string;
  last_run_id: string;
  checklist_status: string | null;
  checklist_evidence_json: string | null;
  blocker_observation_id: string;
  blocker_external_id: string;
  blocker_payload_json: string;
  blocker_payload_sha256: string;
}

/**
 * A PARTIAL run deliberately keeps last-known-good canonical observations for
 * an API whose current contract is blocked. Those rows must not continue to
 * advertise SPEC_READY merely because their source payload is preserved.
 *
 * The evidence deliberately excludes this run's ID and timestamps. An exact
 * repeat therefore leaves both evidence_json and updated_at untouched, while
 * a changed blocker or retained observation produces a meaningful update.
 */
function markRetainedBlockedChecklistsStale(
  database: DatabaseSync,
  values: DataGoApiContractRunFinalization,
): void {
  const retained = values.persistence.retainedActiveUnseen;
  if (retained === undefined || retained.count === 0) return;

  const rows = database
    .prepare(
      `SELECT retained.observation_id, retained.external_id,
              retained.record_type, retained.title, retained.description,
              retained.classification, retained.provider_code,
              retained.provider_name, retained.landing_url,
              retained.payload_sha256, retained.last_run_id,
              checklist.status AS checklist_status,
              checklist.evidence_json AS checklist_evidence_json,
              blocker.observation_id AS blocker_observation_id,
              blocker.external_id AS blocker_external_id,
              blocker.payload_json AS blocker_payload_json,
              blocker.payload_sha256 AS blocker_payload_sha256
       FROM source_observation AS retained
       LEFT JOIN mcp_checklist AS checklist
         ON checklist.observation_id = retained.observation_id
       JOIN data_go_api_contract_run_staging AS blocker
         ON blocker.run_id = ?
        AND blocker.api_id = substr(
          retained.external_id,
          5,
          instr(substr(retained.external_id, 5), ':') - 1
        )
        AND blocker.record_type = 'DATA_GO_KR_API_CONTRACT_BLOCKER'
        AND blocker.checklist_status = 'BLOCKED_UPSTREAM'
       WHERE retained.source_id = ?
         AND retained.record_type IN (
           'DATA_GO_KR_API_CONTRACT',
           'DATA_GO_KR_API_OPERATION',
           'DATA_GO_KR_API_LINK',
           'DATA_GO_KR_API_CONTRACT_BLOCKER'
         )
         AND retained.active_in_source = 1
         AND NOT EXISTS (
           SELECT 1
           FROM data_go_api_contract_run_staging AS current
           WHERE current.run_id = ?
             AND current.external_id = retained.external_id
             AND current.record_type = retained.record_type
         )
         AND NOT EXISTS (
           SELECT 1
           FROM data_go_api_contract_terminal_api_staging AS terminal
           WHERE terminal.run_id = ?
             AND terminal.api_id = blocker.api_id
         )
       ORDER BY retained.record_type, retained.external_id,
                retained.observation_id`,
    )
    .all(
      values.runId,
      DATA_GO_API_CONTRACT_SOURCE_ID,
      values.runId,
      values.runId,
    ) as unknown as RetainedBlockedChecklistRow[];

  const update = database.prepare(
    `UPDATE mcp_checklist
     SET status = 'STALE', evidence_json = ?, updated_at = ?
     WHERE observation_id = ?
       AND status IN (
         'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'SPEC_READY', 'STALE',
         'BLOCKED_UPSTREAM', 'WITHDRAWN_CONFIRMED'
       )
       AND (status <> 'STALE' OR evidence_json <> ?)`,
  );
  const insert = database.prepare(
    `INSERT INTO mcp_checklist (
       observation_id, status, evidence_json, updated_at
     ) VALUES (?, 'STALE', ?, ?)`,
  );
  for (const row of rows) {
    if (
      (row.checklist_status === null) !==
        (row.checklist_evidence_json === null)
    ) {
      throw new Error(
        `retained active unseen observation has a partial checklist row: ` +
          `${row.external_id}`,
      );
    }
    let blockerPayload: unknown;
    try {
      blockerPayload = JSON.parse(row.blocker_payload_json) as unknown;
    } catch {
      throw new Error(`retained blocker payload is not JSON: ${row.external_id}`);
    }
    if (
      blockerPayload === null ||
      typeof blockerPayload !== "object" ||
      Array.isArray(blockerPayload)
    ) {
      throw new Error(`retained blocker payload is not an object: ${row.external_id}`);
    }
    const blocker = blockerPayload as Record<string, unknown>;
    const apiId = contractApiIdFromExternalId(row.external_id);
    if (
      blocker.api_id !== apiId ||
      blocker.state !== "UPSTREAM_MISSING" ||
      typeof blocker.reason !== "string" ||
      blocker.reason.length === 0 ||
      (blocker.blocking_for_complete !== undefined &&
        blocker.blocking_for_complete !== true) ||
      (blocker.terminal_state !== undefined && blocker.terminal_state !== false)
    ) {
      throw new Error(
        `retained observation is linked to a malformed nonterminal blocker: ` +
          `${row.external_id}`,
      );
    }
    const evidenceJson = canonicalJson([
      {
        kind: "DATA_GO_KR_RETAINED_LAST_KNOWN_GOOD_STALE",
        source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
        api_id: apiId,
        retained_observation: {
          observation_id: row.observation_id,
          external_id: row.external_id,
          record_type: row.record_type,
          payload_sha256: row.payload_sha256,
          observation_sha256: contractObservationSha256({
            title: row.title,
            description: row.description,
            classification: row.classification,
            providerCode: row.provider_code,
            providerName: row.provider_name,
            landingUrl: row.landing_url,
            payloadSha256: row.payload_sha256,
          }),
          last_observed_run_id: row.last_run_id,
        },
        current_blocker: {
          observation_id: row.blocker_observation_id,
          external_id: row.blocker_external_id,
          payload_sha256: row.blocker_payload_sha256,
          state: blocker.state,
          reason: blocker.reason,
          discovered_mode: blocker.discovered_mode ?? null,
        },
      },
    ]);

    if (row.checklist_status === null) {
      const changed = insert.run(
        row.observation_id,
        evidenceJson,
        values.updatedAt,
      ).changes;
      if (changed !== 1) {
        throw new Error(
          `retained checklist stale insertion lost its row: ${row.external_id}`,
        );
      }
      continue;
    }
    if (!SYSTEM_MANAGED_RETAINED_CHECKLIST_STATUSES.has(row.checklist_status)) {
      continue;
    }
    if (
      row.checklist_status === "STALE" &&
      row.checklist_evidence_json === evidenceJson
    ) {
      continue;
    }
    const changed = update.run(
      evidenceJson,
      values.updatedAt,
      row.observation_id,
      evidenceJson,
    ).changes;
    if (changed !== 1) {
      throw new Error(
        `retained checklist stale transition lost its guarded row: ` +
          `${row.external_id}`,
      );
    }
  }
}

function mergeStagedDataGoApiContracts(
  database: DatabaseSync,
  values: DataGoApiContractRunFinalization,
): void {
  const preexistingSnapshotCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM source_snapshot_member
         WHERE run_id = ?`,
      )
      .get(values.runId)?.count ?? -1,
  );
  if (preexistingSnapshotCount !== 0) {
    throw new Error(
      `RUNNING contract run has premature canonical snapshot rows: ${preexistingSnapshotCount}`,
    );
  }
  database
    .prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name,
        landing_url, source_modified_at, payload_json, payload_sha256,
        active_in_source, first_seen_at, last_seen_at, first_run_id, last_run_id
      )
      SELECT stage.observation_id, ?, stage.external_id, stage.record_type,
             stage.title, stage.description, stage.classification,
             stage.provider_code, stage.provider_name, stage.landing_url,
             NULL, stage.payload_json, stage.payload_sha256, 1,
             stage.staged_at, stage.staged_at, stage.run_id, stage.run_id
      FROM data_go_api_contract_run_staging AS stage
      WHERE stage.run_id = ?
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
    )
    .run(DATA_GO_API_CONTRACT_SOURCE_ID, values.runId);
  database
    .prepare(
      `INSERT INTO source_snapshot_member (run_id, observation_id)
       SELECT ?, observation.observation_id
       FROM data_go_api_contract_run_staging AS stage
       JOIN source_observation AS observation
         ON observation.source_id = ?
        AND observation.external_id = stage.external_id
        AND observation.record_type = stage.record_type
       WHERE stage.run_id = ?`,
    )
    .run(values.runId, DATA_GO_API_CONTRACT_SOURCE_ID, values.runId);
  database
    .prepare(
      `INSERT INTO mcp_checklist (
        observation_id, status, evidence_json, updated_at
      )
      SELECT observation.observation_id, stage.checklist_status,
             stage.checklist_evidence_json, stage.staged_at
      FROM data_go_api_contract_run_staging AS stage
      JOIN source_observation AS observation
        ON observation.source_id = ?
       AND observation.external_id = stage.external_id
       AND observation.record_type = stage.record_type
      WHERE stage.run_id = ?
      ON CONFLICT(observation_id) DO UPDATE SET
        status = CASE
          WHEN mcp_checklist.status IN (
            'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'SPEC_READY', 'STALE',
            'BLOCKED_UPSTREAM', 'WITHDRAWN_CONFIRMED'
          ) THEN excluded.status ELSE mcp_checklist.status END,
        evidence_json = CASE
          WHEN mcp_checklist.status IN (
            'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'SPEC_READY', 'STALE',
            'BLOCKED_UPSTREAM', 'WITHDRAWN_CONFIRMED'
          ) THEN excluded.evidence_json ELSE mcp_checklist.evidence_json END,
        updated_at = CASE
          WHEN mcp_checklist.status IN (
            'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'SPEC_READY', 'STALE',
            'BLOCKED_UPSTREAM', 'WITHDRAWN_CONFIRMED'
          ) THEN excluded.updated_at ELSE mcp_checklist.updated_at END`,
    )
    .run(DATA_GO_API_CONTRACT_SOURCE_ID, values.runId);

  const recordTypePlaceholders = CONTRACT_RECORD_TYPES.map(() => "?").join(", ");
  let deactivatedChanges = 0;
  if (values.deactivationPolicy !== "NONE") {
    const terminalClause = values.deactivationPolicy === "TERMINAL_APIS_ONLY"
      ? `AND (
           EXISTS (
             SELECT 1
             FROM data_go_api_contract_terminal_api_staging AS terminal
             WHERE terminal.run_id = ?
               AND terminal.api_id = substr(
                 observation.external_id,
                 5,
                 instr(substr(observation.external_id, 5), ':') - 1
               )
           )
           OR (
             observation.external_id GLOB 'api:*:partial:*'
             AND EXISTS (
               SELECT 1
               FROM data_go_api_contract_run_staging AS selected
               WHERE selected.run_id = ?
                 AND selected.api_id = substr(
                   observation.external_id,
                   5,
                   instr(substr(observation.external_id, 5), ':') - 1
                 )
             )
           )
         )`
      : "";
    const parameters: Array<string> = [
      values.updatedAt,
      values.runId,
      DATA_GO_API_CONTRACT_SOURCE_ID,
      ...CONTRACT_RECORD_TYPES,
      values.runId,
    ];
    if (values.deactivationPolicy === "TERMINAL_APIS_ONLY") {
      parameters.push(values.runId, values.runId);
    }
    deactivatedChanges = Number(
      database
        .prepare(
          `UPDATE source_observation AS observation
           SET active_in_source = 0, last_seen_at = ?, last_run_id = ?
           WHERE observation.source_id = ?
             AND observation.record_type IN (${recordTypePlaceholders})
             AND observation.active_in_source = 1
             AND NOT EXISTS (
               SELECT 1
               FROM data_go_api_contract_run_staging AS stage
               WHERE stage.run_id = ?
                 AND stage.external_id = observation.external_id
                 AND stage.record_type = observation.record_type
             )
             ${terminalClause}`,
        )
        .run(...parameters).changes,
    );
  }
  if (deactivatedChanges !== values.persistence.deactivatedCount) {
    throw new Error(
      `canonical deactivation count mismatch: ${deactivatedChanges}/${values.persistence.deactivatedCount}`,
    );
  }
  if (values.persistence.retainedActiveUnseen !== undefined) {
    const postMergePersistence = calculateDataGoApiContractPersistence(
      database,
      values.runId,
      values.deactivationPolicy,
    );
    const postMergeRetained = postMergePersistence.retainedActiveUnseen;
    if (
      postMergeRetained === undefined ||
      postMergePersistence.missingCount !==
        values.persistence.retainedActiveUnseen.count ||
      postMergePersistence.deactivatedCount !== 0 ||
      canonicalJson(postMergeRetained) !==
        canonicalJson(values.persistence.retainedActiveUnseen)
    ) {
      throw new Error(
        "retained active unseen snapshot changed during canonical merge",
      );
    }
    markRetainedBlockedChecklistsStale(database, values);
  }
  const canonicalMismatchCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM data_go_api_contract_run_staging AS stage
         LEFT JOIN source_observation AS observation
           ON observation.source_id = ?
          AND observation.external_id = stage.external_id
          AND observation.record_type = stage.record_type
         WHERE stage.run_id = ?
           AND (
             observation.observation_id IS NULL OR
             observation.title <> stage.title OR
             observation.description <> stage.description OR
             observation.classification <> stage.classification OR
             observation.provider_code <> stage.provider_code OR
             observation.provider_name <> stage.provider_name OR
             observation.landing_url <> stage.landing_url OR
             observation.payload_json <> stage.payload_json OR
             observation.payload_sha256 <> stage.payload_sha256 OR
             observation.active_in_source <> 1 OR
             observation.last_run_id <> ?
           )`,
      )
      .get(
        DATA_GO_API_CONTRACT_SOURCE_ID,
        values.runId,
        values.runId,
      )?.count ?? -1,
  );
  if (canonicalMismatchCount !== 0) {
    throw new Error(`canonical contract merge mismatch: ${canonicalMismatchCount}`);
  }
  const snapshotCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM source_snapshot_member
         WHERE run_id = ?`,
      )
      .get(values.runId)?.count ?? -1,
  );
  if (snapshotCount !== values.persistence.observationCount) {
    throw new Error(
      `canonical snapshot count mismatch: ${snapshotCount}/${values.persistence.observationCount}`,
    );
  }
  const checklistCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM data_go_api_contract_run_staging AS stage
         JOIN source_observation AS observation
           ON observation.source_id = ?
          AND observation.external_id = stage.external_id
          AND observation.record_type = stage.record_type
         JOIN mcp_checklist AS checklist
           ON checklist.observation_id = observation.observation_id
         WHERE stage.run_id = ?`,
      )
      .get(DATA_GO_API_CONTRACT_SOURCE_ID, values.runId)?.count ?? -1,
  );
  if (checklistCount !== values.persistence.observationCount) {
    throw new Error(
      `canonical checklist count mismatch: ${checklistCount}/${values.persistence.observationCount}`,
    );
  }
  const canonicalSnapshot = readCanonicalDataGoApiContractSnapshot(
    database,
    values.runId,
  );
  if (!stagingSnapshotsEqual(canonicalSnapshot, values.stagingSnapshot)) {
    throw new Error("canonical snapshot hashes do not match staged export hashes");
  }
  database
    .prepare(
      `DELETE FROM data_go_api_contract_terminal_api_staging
       WHERE run_id = ?`,
    )
    .run(values.runId);
  database
    .prepare(
      `DELETE FROM data_go_api_contract_run_staging
       WHERE run_id = ?`,
    )
    .run(values.runId);
}

/**
 * Atomically commits the terminal crawl_run row and all four exact-count
 * reconciliations. Reapplying the same run is safe and does not increment the
 * consecutive-run counters twice.
 */
export function finalizeDataGoApiContractRun(
  database: DatabaseSync,
  values: DataGoApiContractRunFinalization,
  options: DataGoApiContractStorageGuardOptions = {},
): void {
  assertDataGoApiContractRunFinalization(values);
  runDataGoApiContractStorageTransaction(
    database,
    { phase: "FINALIZE_RUN", runId: values.runId },
    () => {
    const current = database
      .prepare(
        `SELECT source_id, epoch_id, status
         FROM crawl_run
         WHERE run_id = ?`,
      )
      .get(values.runId) as
      | { source_id: string; epoch_id: string; status: string }
      | undefined;
    if (
      current === undefined ||
      current.source_id !== DATA_GO_API_CONTRACT_SOURCE_ID ||
      current.epoch_id !== values.epochId
    ) {
      throw new Error(`crawl_run identity mismatch during finalization: ${values.runId}`);
    }
    if (current.status !== "RUNNING" && current.status !== values.audit.status) {
      throw new Error(
        `crawl_run ${values.runId} cannot transition from ${current.status} to ${values.audit.status}`,
      );
    }
    if (current.status === values.audit.status) {
      if (!storedDataGoApiRunFinalizationMatches(database, values)) {
        throw new Error(
          `terminal crawl_run ${values.runId} does not match its immutable report`,
        );
      }
      return;
    }
    assertMetadataParentUnchanged(database, values);
    const currentStagingSnapshot = readDataGoApiContractStagingSnapshot(
      database,
      values.runId,
    );
    if (!stagingSnapshotsEqual(currentStagingSnapshot, values.stagingSnapshot)) {
      throw new Error("durable contract staging changed after artifact generation");
    }
    const stagedTerminalApiCount = Number(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM data_go_api_contract_terminal_api_staging
           WHERE run_id = ?`,
        )
        .get(values.runId)?.count ?? -1,
    );
    if (stagedTerminalApiCount !== values.audit.terminalApiCount) {
      throw new Error(
        `staged terminal API count mismatch: ${stagedTerminalApiCount}/${values.audit.terminalApiCount}`,
      );
    }
    const currentPersistence = calculateDataGoApiContractPersistence(
      database,
      values.runId,
      values.deactivationPolicy,
    );
    if (!persistenceCountsEqual(currentPersistence, values.persistence)) {
      throw new Error(
        `contract persistence changed before terminal commit: ${canonicalJson({
          expected: values.persistence,
          actual: currentPersistence,
        })}`,
      );
    }
    mergeStagedDataGoApiContracts(database, values);
    writeDataGoApiCountReconciliations(database, {
      epochId: values.epochId,
      runId: values.runId,
      audit: values.audit,
      reportPath: values.reportPath,
      updatedAt: values.updatedAt,
    });
    const update = database
      .prepare(
        `UPDATE crawl_run
         SET finished_at = ?, status = ?, reported_total = ?, fetched_count = ?,
             unique_count = ?, new_count = ?, changed_count = ?, missing_count = ?,
             fatal_error_count = 0, artifact_sha256 = ?, notes = ?
         WHERE run_id = ? AND epoch_id = ? AND source_id = ?
           AND status = 'RUNNING'`,
      )
      .run(
        values.updatedAt,
        values.audit.status,
        DATA_GO_API_EXPECTED_TOTAL,
        values.audit.rawOpenapiPageResponseCount,
        values.persistence.observationCount,
        values.persistence.newCount,
        values.persistence.changedCount,
        values.persistence.missingCount,
        values.artifactAggregateSha256,
        JSON.stringify(values.notes),
        values.runId,
        values.epochId,
        DATA_GO_API_CONTRACT_SOURCE_ID,
      );
    if (update.changes !== 1) {
      throw new Error(`crawl_run finalization updated ${update.changes} rows`);
    }
    if (!storedDataGoApiRunFinalizationMatches(database, values)) {
      throw new Error("crawl_run finalization did not match its immutable report");
    }
    if (values.audit.status === "COMPLETE") {
      const state = readDataGoApiContractRunPublicationState(database, {
        epochId: values.epochId,
        runId: values.runId,
        expected: values,
      });
      if (state.runStatus !== "COMPLETE" || !state.reconciliationFinalized) {
        throw new Error("COMPLETE crawl_run reconciliation did not finalize atomically");
      }
    }
    },
    options,
  );
}

export function assertExpectedMetadataApiCount(
  rows: readonly DataGoApiMetadataRow[],
): void {
  if (rows.length !== DATA_GO_API_EXPECTED_TOTAL) {
    throw new Error(
      `Expected ${DATA_GO_API_EXPECTED_TOTAL} active metadata APIs, found ${rows.length}`,
    );
  }
}
