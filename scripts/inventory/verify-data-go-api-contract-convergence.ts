import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  dataGoApiContractFinalizationReceiptPath,
  readDataGoApiContractFinalizationReceipt,
  verifyDataGoApiContractFinalizationReceiptArtifacts,
  type DataGoApiContractFinalizationReceipt,
} from "./data-go-api-contract-finalization-receipt.js";

const SOURCE_ID = "data-go-kr-api-contracts";
const EXPECTED_API_COUNT = 12_061;
const SNAPSHOT_SCHEMA_V1 = "data-go-kr-normalized-contract-snapshot-v1";
const SNAPSHOT_SCHEMA_V2 = "data-go-kr-normalized-contract-snapshot-v2";
const PERSISTENCE_SCHEMA_V2 = "data-go-api-contract-persistence-v2";
const VERDICT_SCHEMA_VERSION =
  "data-go-kr-api-contract-convergence-verdict-v3";
const RUN_REPORT_PATTERN =
  /^data-go-kr-api-contracts-full-(\d{17})\.json$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const CONTRACT_RECORD_TYPES = new Set([
  "DATA_GO_KR_API_CONTRACT",
  "DATA_GO_KR_API_OPERATION",
  "DATA_GO_KR_API_LINK",
  "DATA_GO_KR_API_CONTRACT_BLOCKER",
]);

type JsonObject = Record<string, unknown>;

export interface NormalizedContractSnapshotEntry {
  record_type: string;
  external_id: string;
  payload_sha256: string;
  observation_sha256: string;
}

interface SnapshotReportMetadata {
  path: string;
  sha256: string;
  byte_length: number;
  observation_count: number;
  payload_aggregate_sha256: string;
  observation_aggregate_sha256: string;
  retained_observation_count: number | null;
  retained_payload_aggregate_sha256: string | null;
  retained_observation_aggregate_sha256: string | null;
}

interface RetainedActiveUnseenCounts {
  count: number;
  payloadAggregateSha256: string;
  observationAggregateSha256: string;
}

interface PersistenceCounts {
  observationCount: number;
  newCount: number;
  changedCount: number;
  reactivatedCount: number;
  missingCount: number;
  deactivatedCount: number;
  schemaVersion: typeof PERSISTENCE_SCHEMA_V2 | null;
  retainedActiveUnseen: RetainedActiveUnseenCounts | null;
}

interface BlockerCounts {
  total: number;
  blocking_for_complete: number;
  by_kind: Record<string, number>;
  by_kind_and_blocking: Record<string, number>;
}

interface AuditCounts {
  expected_api_count: number;
  metadata_api_count: number;
  selected_api_count: number;
  raw_openapi_page_response_count: number;
  terminal_api_count: number;
  discovered_operation_count: number;
  parsed_operation_count: number;
  complete_operation_count: number;
  state_counts: Record<string, number>;
  blocker_counts: BlockerCounts;
  partial_reasons: string[];
}

interface EligibleRunReport {
  runId: string;
  epochId: string;
  status: "COMPLETE" | "PARTIAL";
  collectorVersion: string;
  parserVersion: string;
  startedAt: string;
  finishedAt: string;
  metadataParentAggregateSha256: string;
  reportRelativePath: string;
  receiptRelativePath: string;
  receipt: DataGoApiContractFinalizationReceipt;
  snapshotMetadata: SnapshotReportMetadata;
  persistence: PersistenceCounts;
  audit: AuditCounts;
}

interface LoadedRun extends EligibleRunReport {
  snapshotRelativePath: string;
  snapshotSchemaVersion: typeof SNAPSHOT_SCHEMA_V1 | typeof SNAPSHOT_SCHEMA_V2;
  snapshotEntries: NormalizedContractSnapshotEntry[];
  retainedSnapshotEntries: NormalizedContractSnapshotEntry[];
  computedSnapshotSha256: string;
  computedPayloadAggregateSha256: string;
  computedObservationAggregateSha256: string;
  computedRetainedPayloadAggregateSha256: string;
  computedRetainedObservationAggregateSha256: string;
}

export interface CandidateEvaluation {
  report_path: string;
  run_id: string;
  run_timestamp: string;
  status: string | null;
  classification:
    | "ELIGIBLE"
    | "REJECTED_RUNNING"
    | "REJECTED_FAILED"
    | "REJECTED_CAPPED"
    | "INVALID";
  eligible: boolean;
  reasons: string[];
}

export interface ConvergenceCheck {
  name: string;
  passed: boolean;
  details?: unknown;
}

export interface DataGoConvergenceVerdict {
  schema_version: typeof VERDICT_SCHEMA_VERSION;
  generated_at: string;
  source_id: typeof SOURCE_ID;
  verdict: "CONVERGED" | "NOT_CONVERGED" | "INSUFFICIENT_RUNS" | "ERROR";
  exit_code: 0 | 2;
  immutable_run_artifacts_only: true;
  mutable_database_read: false;
  selection_policy: {
    required_statuses: ["COMPLETE", "PARTIAL"];
    required_mode: "FULL";
    required_max_apis: null;
    expected_api_count: number;
    selected_run_count: 2;
  };
  discovery: {
    reports_directory: string;
    candidates: CandidateEvaluation[];
    eligible_run_ids_newest_first: string[];
    invalid_newer_than_selection: string[];
    terminal_barriers_newer_than_selection: string[];
  };
  selected_runs: Array<{
    run_id: string;
    status: "COMPLETE" | "PARTIAL";
    epoch_id: string;
    report_path: string;
    finalization_receipt_path: string;
    finalization_receipt_sha256: string;
    artifact_set_sha256: string;
    normalized_snapshot_path: string;
    metadata_parent_aggregate_sha256: string;
    collector_version: string;
    parser_version: string;
    snapshot_schema_version:
      | typeof SNAPSHOT_SCHEMA_V1
      | typeof SNAPSHOT_SCHEMA_V2;
    snapshot_sha256: string;
    observation_count: number;
    payload_aggregate_sha256: string;
    observation_aggregate_sha256: string;
    retained_observation_count: number;
    retained_payload_aggregate_sha256: string;
    retained_observation_aggregate_sha256: string;
    persistence: PersistenceCounts;
    audit: AuditCounts;
  }>;
  checks: ConvergenceCheck[];
  entry_differences: {
    previous_only_count: number;
    later_only_count: number;
    payload_changed_count: number;
    observation_changed_count: number;
    previous_only_sample: string[];
    later_only_sample: string[];
    payload_changed_sample: string[];
    observation_changed_sample: string[];
  } | null;
  retained_entry_differences: {
    previous_only_count: number;
    later_only_count: number;
    payload_changed_count: number;
    observation_changed_count: number;
    previous_only_sample: string[];
    later_only_sample: string[];
    payload_changed_sample: string[];
    observation_changed_sample: string[];
  } | null;
  reasons: string[];
}

interface CandidateAssessment {
  evaluation: CandidateEvaluation;
  report: EligibleRunReport | null;
}

interface VerificationOptions {
  generatedAt?: string;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: JsonObject, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length &&
    actual.every((key, index) => key === wanted[index]);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) >= 0
    ? Number(value)
    : null;
}

function validSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

function sortedStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return null;
  }
  return [...(value as string[])].sort();
}

function parseTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    return null;
  }
  return value;
}

function relativePosix(root: string, path: string): string {
  return relative(root, path).replaceAll("\\", "/");
}

function expectedSnapshotRelativePath(runId: string): string {
  return `inventory/raw/data-go-kr-api-contracts/${runId}/normalized-contract-snapshot.json`;
}

function resolveContainedPath(root: string, relativePath: string): string {
  if (isAbsolute(relativePath)) {
    throw new Error(`artifact path must be repository-relative: ${relativePath}`);
  }
  const target = resolve(root, relativePath);
  const fromRoot = relative(root, target);
  if (fromRoot === "" || fromRoot === ".." || fromRoot.startsWith(`..\\`) ||
      fromRoot.startsWith("../") || isAbsolute(fromRoot)) {
    throw new Error(`artifact path escapes repository root: ${relativePath}`);
  }
  return target;
}

function summarizeBlockers(value: unknown): BlockerCounts | null {
  if (!Array.isArray(value)) return null;
  const byKind: Record<string, number> = {};
  const byKindAndBlocking: Record<string, number> = {};
  let blocking = 0;
  for (const item of value) {
    if (!isObject(item)) return null;
    const kind = nonEmptyString(item.kind);
    if (kind === null || typeof item.blockingForComplete !== "boolean") {
      return null;
    }
    if (item.blockingForComplete) blocking += 1;
    byKind[kind] = (byKind[kind] ?? 0) + 1;
    const combined = `${kind}:${item.blockingForComplete ? "BLOCKING" : "NON_BLOCKING"}`;
    byKindAndBlocking[combined] = (byKindAndBlocking[combined] ?? 0) + 1;
  }
  return {
    total: value.length,
    blocking_for_complete: blocking,
    by_kind: Object.fromEntries(Object.entries(byKind).sort()),
    by_kind_and_blocking: Object.fromEntries(
      Object.entries(byKindAndBlocking).sort(),
    ),
  };
}

function parseStateCounts(value: unknown): Record<string, number> | null {
  if (!isObject(value)) return null;
  const entries: Array<[string, number]> = [];
  for (const [key, item] of Object.entries(value)) {
    const count = nonNegativeInteger(item);
    if (!key || count === null) return null;
    entries.push([key, count]);
  }
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
}

function parseSnapshotMetadata(value: unknown): SnapshotReportMetadata | null {
  if (!isObject(value)) return null;
  const path = nonEmptyString(value.path);
  const byteLength = nonNegativeInteger(value.byte_length);
  const observationCount = nonNegativeInteger(value.observation_count);
  if (
    path === null ||
    !validSha256(value.sha256) ||
    byteLength === null ||
    observationCount === null ||
    !validSha256(value.payload_aggregate_sha256) ||
    !validSha256(value.observation_aggregate_sha256)
  ) {
    return null;
  }
  const retainedValues = [
    value.retained_observation_count,
    value.retained_payload_aggregate_sha256,
    value.retained_observation_aggregate_sha256,
  ];
  const retainedPresentCount = retainedValues.filter(
    (item) => item !== undefined,
  ).length;
  if (retainedPresentCount !== 0 && retainedPresentCount !== retainedValues.length) {
    return null;
  }
  const retainedObservationCount = retainedPresentCount === 0
    ? null
    : nonNegativeInteger(value.retained_observation_count);
  const retainedPayloadAggregate = retainedPresentCount === 0
    ? null
    : validSha256(value.retained_payload_aggregate_sha256)
      ? value.retained_payload_aggregate_sha256
      : null;
  const retainedObservationAggregate = retainedPresentCount === 0
    ? null
    : validSha256(value.retained_observation_aggregate_sha256)
      ? value.retained_observation_aggregate_sha256
      : null;
  if (
    retainedPresentCount !== 0 &&
    (retainedObservationCount === null ||
      retainedPayloadAggregate === null ||
      retainedObservationAggregate === null)
  ) {
    return null;
  }
  return {
    path,
    sha256: value.sha256,
    byte_length: byteLength,
    observation_count: observationCount,
    payload_aggregate_sha256: value.payload_aggregate_sha256,
    observation_aggregate_sha256: value.observation_aggregate_sha256,
    retained_observation_count: retainedObservationCount,
    retained_payload_aggregate_sha256: retainedPayloadAggregate,
    retained_observation_aggregate_sha256: retainedObservationAggregate,
  };
}

function parsePersistence(value: unknown): PersistenceCounts | null {
  if (!isObject(value)) return null;
  const observationCount = nonNegativeInteger(value.observationCount);
  const newCount = nonNegativeInteger(value.newCount);
  const changedCount = nonNegativeInteger(value.changedCount);
  const reactivatedCount = nonNegativeInteger(value.reactivatedCount);
  const missingCount = nonNegativeInteger(value.missingCount);
  const deactivatedCount = nonNegativeInteger(value.deactivatedCount);
  if (
    observationCount === null ||
    newCount === null ||
    changedCount === null ||
    reactivatedCount === null ||
    missingCount === null ||
    deactivatedCount === null
  ) {
    return null;
  }
  const hasSchema = value.schemaVersion !== undefined;
  const hasRetained = value.retainedActiveUnseen !== undefined;
  if (hasSchema !== hasRetained) return null;
  if (!hasSchema) {
    return {
      observationCount,
      newCount,
      changedCount,
      reactivatedCount,
      missingCount,
      deactivatedCount,
      schemaVersion: null,
      retainedActiveUnseen: null,
    };
  }
  if (
    value.schemaVersion !== PERSISTENCE_SCHEMA_V2 ||
    !isObject(value.retainedActiveUnseen)
  ) {
    return null;
  }
  const retainedCount = nonNegativeInteger(value.retainedActiveUnseen.count);
  if (
    retainedCount === null ||
    !validSha256(value.retainedActiveUnseen.payloadAggregateSha256) ||
    !validSha256(value.retainedActiveUnseen.observationAggregateSha256) ||
    missingCount !== deactivatedCount + retainedCount
  ) {
    return null;
  }
  return {
    observationCount,
    newCount,
    changedCount,
    reactivatedCount,
    missingCount,
    deactivatedCount,
    schemaVersion: PERSISTENCE_SCHEMA_V2,
    retainedActiveUnseen: {
      count: retainedCount,
      payloadAggregateSha256:
        value.retainedActiveUnseen.payloadAggregateSha256,
      observationAggregateSha256:
        value.retainedActiveUnseen.observationAggregateSha256,
    },
  };
}

function invalidAssessment(
  reportRelativePath: string,
  runId: string,
  runTimestamp: string,
  status: string | null,
  classification: CandidateEvaluation["classification"],
  reasons: string[],
): CandidateAssessment {
  return {
    evaluation: {
      report_path: reportRelativePath,
      run_id: runId,
      run_timestamp: runTimestamp,
      status,
      classification,
      eligible: false,
      reasons,
    },
    report: null,
  };
}

function assessCandidateReport(
  root: string,
  reportPath: string,
  runIdFromFilename: string,
  runTimestamp: string,
): CandidateAssessment {
  const reportRelativePath = relativePosix(root, reportPath);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(reportPath, "utf8")) as unknown;
  } catch (error) {
    return invalidAssessment(
      reportRelativePath,
      runIdFromFilename,
      runTimestamp,
      null,
      "INVALID",
      [`REPORT_JSON_INVALID:${error instanceof Error ? error.message : String(error)}`],
    );
  }
  if (!isObject(value)) {
    return invalidAssessment(
      reportRelativePath,
      runIdFromFilename,
      runTimestamp,
      null,
      "INVALID",
      ["REPORT_NOT_OBJECT"],
    );
  }
  const status = typeof value.status === "string" ? value.status : null;
  const identityReasons: string[] = [];
  if (value.run_id !== runIdFromFilename) identityReasons.push("RUN_ID_FILENAME_MISMATCH");
  if (value.source_id !== SOURCE_ID) identityReasons.push("SOURCE_ID_MISMATCH");
  if (identityReasons.length > 0) {
    return invalidAssessment(
      reportRelativePath,
      runIdFromFilename,
      runTimestamp,
      status,
      "INVALID",
      identityReasons,
    );
  }
  const options = isObject(value.options) ? value.options : null;
  const audit = isObject(value.audit) ? value.audit : null;
  const partialReasons = audit === null ? null : sortedStringArray(audit.partialReasons);
  const capWasApplied =
    (options !== null && typeof options.maxApis === "number") ||
    partialReasons?.some((reason) => reason.startsWith("MAX_APIS_CAP_APPLIED:")) === true;
  if (capWasApplied) {
    return invalidAssessment(
      reportRelativePath,
      runIdFromFilename,
      runTimestamp,
      status,
      "REJECTED_CAPPED",
      ["MAX_APIS_CAP_APPLIED"],
    );
  }
  if (status === "RUNNING") {
    return invalidAssessment(
      reportRelativePath,
      runIdFromFilename,
      runTimestamp,
      status,
      "REJECTED_RUNNING",
      ["RUN_STATUS_RUNNING"],
    );
  }
  if (status === "FAILED") {
    return invalidAssessment(
      reportRelativePath,
      runIdFromFilename,
      runTimestamp,
      status,
      "REJECTED_FAILED",
      ["RUN_STATUS_FAILED"],
    );
  }
  if (status !== "COMPLETE" && status !== "PARTIAL") {
    return invalidAssessment(
      reportRelativePath,
      runIdFromFilename,
      runTimestamp,
      status,
      "INVALID",
      ["SUCCESS_STATUS_MUST_BE_COMPLETE_OR_PARTIAL"],
    );
  }

  const reasons: string[] = [];
  if (options === null || options.maxApis !== null) reasons.push("MAX_APIS_NULL_NOT_PROVEN");
  if (options?.expectedApiCount !== EXPECTED_API_COUNT) {
    reasons.push("OPTIONS_EXPECTED_API_COUNT_MISMATCH");
  }
  const epochId = nonEmptyString(value.epoch_id);
  const collectorVersion = nonEmptyString(value.collector_version);
  const parserVersion = nonEmptyString(value.parser_version);
  const startedAt = parseTimestamp(value.started_at);
  const finishedAt = parseTimestamp(value.finished_at);
  if (epochId === null) reasons.push("EPOCH_ID_MISSING");
  if (collectorVersion === null) reasons.push("COLLECTOR_VERSION_MISSING");
  if (parserVersion === null) reasons.push("PARSER_VERSION_MISSING");
  if (startedAt === null) reasons.push("STARTED_AT_INVALID");
  if (finishedAt === null) reasons.push("FINISHED_AT_INVALID");

  const metadataParent = isObject(value.metadata_parent)
    ? value.metadata_parent
    : null;
  const metadataParentAggregate = metadataParent?.aggregate_sha256;
  if (!validSha256(metadataParentAggregate)) {
    reasons.push("METADATA_PARENT_AGGREGATE_INVALID");
  }
  if (metadataParent?.api_count !== EXPECTED_API_COUNT) {
    reasons.push("METADATA_PARENT_API_COUNT_MISMATCH");
  }

  let auditCounts: AuditCounts | null = null;
  if (audit === null) {
    reasons.push("AUDIT_MISSING");
  } else {
    const expectedApiCount = nonNegativeInteger(audit.expectedApiCount);
    const metadataApiCount = nonNegativeInteger(audit.metadataApiCount);
    const selectedApiCount = nonNegativeInteger(audit.selectedApiCount);
    const rawResponseCount = nonNegativeInteger(audit.rawOpenapiPageResponseCount);
    const terminalApiCount = nonNegativeInteger(audit.terminalApiCount);
    const discoveredOperationCount = nonNegativeInteger(
      audit.discoveredOperationCount,
    );
    const parsedOperationCount = nonNegativeInteger(audit.parsedOperationCount);
    const completeOperationCount = nonNegativeInteger(
      audit.completeOperationCount,
    );
    const stateCounts = parseStateCounts(audit.stateCounts);
    const blockerCounts = summarizeBlockers(audit.blockers);
    if (audit.status !== status) reasons.push("AUDIT_STATUS_MISMATCH");
    if (partialReasons === null) reasons.push("AUDIT_PARTIAL_REASONS_INVALID");
    if (status === "COMPLETE" && partialReasons?.length !== 0) {
      reasons.push("COMPLETE_RUN_HAS_PARTIAL_REASONS");
    }
    if (status === "PARTIAL" && partialReasons?.length === 0) {
      reasons.push("PARTIAL_RUN_LACKS_REASONS");
    }
    if (expectedApiCount !== EXPECTED_API_COUNT) reasons.push("AUDIT_EXPECTED_COUNT_MISMATCH");
    if (metadataApiCount !== EXPECTED_API_COUNT) reasons.push("AUDIT_METADATA_COUNT_MISMATCH");
    if (selectedApiCount !== EXPECTED_API_COUNT) reasons.push("AUDIT_SELECTED_COUNT_NOT_FULL");
    if (audit.metadataIdsUnique !== true) reasons.push("METADATA_IDS_NOT_UNIQUE");
    if (audit.metadataIdsExact !== true) reasons.push("METADATA_IDS_NOT_EXACT");
    if (rawResponseCount === null) reasons.push("RAW_RESPONSE_COUNT_INVALID");
    if (terminalApiCount === null) reasons.push("TERMINAL_COUNT_INVALID");
    if (discoveredOperationCount === null) {
      reasons.push("DISCOVERED_OPERATION_COUNT_INVALID");
    }
    if (parsedOperationCount === null) reasons.push("PARSED_OPERATION_COUNT_INVALID");
    if (completeOperationCount === null) {
      reasons.push("COMPLETE_OPERATION_COUNT_INVALID");
    }
    if (
      discoveredOperationCount !== null &&
      parsedOperationCount !== null &&
      parsedOperationCount > discoveredOperationCount
    ) {
      reasons.push("PARSED_OPERATION_COUNT_EXCEEDS_DISCOVERED");
    }
    if (
      parsedOperationCount !== null &&
      completeOperationCount !== null &&
      completeOperationCount > parsedOperationCount
    ) {
      reasons.push("COMPLETE_OPERATION_COUNT_EXCEEDS_PARSED");
    }
    if (stateCounts === null) reasons.push("STATE_COUNTS_INVALID");
    if (blockerCounts === null) reasons.push("BLOCKERS_INVALID");
    if (
      stateCounts !== null &&
      selectedApiCount !== null &&
      Object.values(stateCounts).reduce((sum, count) => sum + count, 0) !== selectedApiCount
    ) {
      reasons.push("STATE_COUNTS_DO_NOT_SUM_TO_SELECTED_COUNT");
    }
    if (
      selectedApiCount !== null &&
      rawResponseCount !== null &&
      rawResponseCount > selectedApiCount
    ) {
      reasons.push("RAW_RESPONSE_COUNT_EXCEEDS_SELECTED_COUNT");
    }
    if (
      selectedApiCount !== null &&
      terminalApiCount !== null &&
      terminalApiCount > selectedApiCount
    ) {
      reasons.push("TERMINAL_COUNT_EXCEEDS_SELECTED_COUNT");
    }
    if (
      selectedApiCount !== null &&
      blockerCounts !== null &&
      blockerCounts.total > selectedApiCount
    ) {
      reasons.push("BLOCKER_COUNT_EXCEEDS_SELECTED_COUNT");
    }
    if (
      partialReasons !== null &&
      selectedApiCount !== null &&
      rawResponseCount !== null &&
      terminalApiCount !== null &&
      discoveredOperationCount !== null &&
      parsedOperationCount !== null &&
      completeOperationCount !== null &&
      blockerCounts !== null
    ) {
      const derivedPartialReasons = [
        rawResponseCount !== selectedApiCount
          ? `RAW_OPENAPI_PAGE_RESPONSE_COVERAGE_MISMATCH:${rawResponseCount}/${selectedApiCount}`
          : null,
        terminalApiCount !== selectedApiCount
          ? `TERMINAL_API_STATE_COVERAGE_MISMATCH:${terminalApiCount}/${selectedApiCount}`
          : null,
        parsedOperationCount !== discoveredOperationCount
          ? `OPERATION_PARSE_RECONCILIATION_FAILED:${parsedOperationCount}/${discoveredOperationCount}`
          : null,
        completeOperationCount !== parsedOperationCount
          ? `OPERATION_CONTRACT_COMPLETENESS_FAILED:${completeOperationCount}/${parsedOperationCount}`
          : null,
        blockerCounts.blocking_for_complete > 0
          ? `BLOCKING_UPSTREAM_RECORDS:${blockerCounts.blocking_for_complete}`
          : null,
      ]
        .filter((item): item is string => item !== null)
        .sort();
      if (!exactCanonicalEqual(partialReasons, derivedPartialReasons)) {
        reasons.push("AUDIT_PARTIAL_REASONS_NOT_DERIVABLE_FROM_COUNTS");
      }
    }
    if (
      expectedApiCount !== null &&
      metadataApiCount !== null &&
      selectedApiCount !== null &&
      rawResponseCount !== null &&
      terminalApiCount !== null &&
      discoveredOperationCount !== null &&
      parsedOperationCount !== null &&
      completeOperationCount !== null &&
      stateCounts !== null &&
      blockerCounts !== null &&
      partialReasons !== null
    ) {
      auditCounts = {
        expected_api_count: expectedApiCount,
        metadata_api_count: metadataApiCount,
        selected_api_count: selectedApiCount,
        raw_openapi_page_response_count: rawResponseCount,
        terminal_api_count: terminalApiCount,
        discovered_operation_count: discoveredOperationCount,
        parsed_operation_count: parsedOperationCount,
        complete_operation_count: completeOperationCount,
        state_counts: stateCounts,
        blocker_counts: blockerCounts,
        partial_reasons: partialReasons,
      };
    }
  }

  const snapshotMetadata = parseSnapshotMetadata(
    value.normalized_contract_snapshot,
  );
  if (snapshotMetadata === null) reasons.push("SNAPSHOT_REPORT_METADATA_INVALID");
  else if (snapshotMetadata.path !== expectedSnapshotRelativePath(runIdFromFilename)) {
    reasons.push("SNAPSHOT_PATH_DOES_NOT_MATCH_RUN");
  }
  const persistence = parsePersistence(value.persistence);
  if (persistence === null) reasons.push("PERSISTENCE_COUNTS_INVALID");
  if (
    snapshotMetadata !== null &&
    persistence !== null &&
    snapshotMetadata.observation_count !== persistence.observationCount
  ) {
    reasons.push("REPORT_SNAPSHOT_PERSISTENCE_COUNT_MISMATCH");
  }
  const collectorMajor = collectorVersion === null
    ? null
    : Number.parseInt(/collector-v(\d+)$/u.exec(collectorVersion)?.[1] ?? "", 10);
  if (
    collectorMajor !== null &&
    Number.isFinite(collectorMajor) &&
    collectorMajor >= 6 &&
    persistence?.schemaVersion !== PERSISTENCE_SCHEMA_V2
  ) {
    reasons.push("PERSISTENCE_V2_REQUIRED_FOR_COLLECTOR_V6_PLUS");
  }
  if (persistence?.schemaVersion === PERSISTENCE_SCHEMA_V2) {
    const retained = persistence.retainedActiveUnseen!;
    if (
      snapshotMetadata === null ||
      snapshotMetadata.retained_observation_count !== retained.count ||
      snapshotMetadata.retained_payload_aggregate_sha256 !==
        retained.payloadAggregateSha256 ||
      snapshotMetadata.retained_observation_aggregate_sha256 !==
        retained.observationAggregateSha256
    ) {
      reasons.push("REPORT_RETAINED_SNAPSHOT_PERSISTENCE_MISMATCH");
    }
  } else if (
    snapshotMetadata !== null &&
    snapshotMetadata.retained_observation_count !== null
  ) {
    reasons.push("LEGACY_PERSISTENCE_HAS_RETAINED_SNAPSHOT_METADATA");
  }

  const receiptPath = dataGoApiContractFinalizationReceiptPath(
    root,
    runIdFromFilename,
  );
  const receiptRelativePath = relativePosix(root, receiptPath);
  let receipt: DataGoApiContractFinalizationReceipt | null = null;
  if (!existsSync(receiptPath)) {
    reasons.push("FINALIZATION_RECEIPT_MISSING");
  } else {
    try {
      receipt = readDataGoApiContractFinalizationReceipt(root, receiptPath);
      if (
        receipt.run_id !== runIdFromFilename ||
        receipt.epoch_id !== epochId ||
        receipt.run_status !== status ||
        receipt.report_path !== reportRelativePath ||
        receipt.collector_version !== collectorVersion ||
        receipt.parser_version !== parserVersion ||
        receipt.finalized_at !== finishedAt ||
        receipt.max_apis !== null
      ) {
        reasons.push("FINALIZATION_RECEIPT_REPORT_IDENTITY_MISMATCH");
      }
    } catch (error) {
      reasons.push(
        `FINALIZATION_RECEIPT_INVALID:${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  if (
    reasons.length > 0 ||
    epochId === null ||
    collectorVersion === null ||
    parserVersion === null ||
    startedAt === null ||
    finishedAt === null ||
    !validSha256(metadataParentAggregate) ||
    auditCounts === null ||
    snapshotMetadata === null ||
    persistence === null ||
    receipt === null
  ) {
    return invalidAssessment(
      reportRelativePath,
      runIdFromFilename,
      runTimestamp,
      status,
      "INVALID",
      reasons.length > 0 ? reasons : ["REPORT_SHAPE_INVALID"],
    );
  }

  const report: EligibleRunReport = {
    runId: runIdFromFilename,
    epochId,
    status,
    collectorVersion,
    parserVersion,
    startedAt,
    finishedAt,
    metadataParentAggregateSha256: metadataParentAggregate,
    reportRelativePath,
    receiptRelativePath,
    receipt,
    snapshotMetadata,
    persistence,
    audit: auditCounts,
  };
  return {
    evaluation: {
      report_path: reportRelativePath,
      run_id: runIdFromFilename,
      run_timestamp: runTimestamp,
      status,
      classification: "ELIGIBLE",
      eligible: true,
      reasons: [],
    },
    report,
  };
}

function entryKey(entry: NormalizedContractSnapshotEntry): string {
  return `${entry.record_type}\0${entry.external_id}`;
}

function entryDisplayKey(entry: NormalizedContractSnapshotEntry): string {
  return `${entry.record_type}:${entry.external_id}`;
}

function compareSnapshotEntries(
  left: NormalizedContractSnapshotEntry,
  right: NormalizedContractSnapshotEntry,
): number {
  return (
    left.record_type.localeCompare(right.record_type) ||
    left.external_id.localeCompare(right.external_id, "en", { numeric: true })
  );
}

function loadSnapshot(root: string, report: EligibleRunReport): LoadedRun {
  const expectedPath = expectedSnapshotRelativePath(report.runId);
  if (report.snapshotMetadata.path !== expectedPath) {
    throw new Error(`SNAPSHOT_PATH_DOES_NOT_MATCH_RUN:${report.runId}`);
  }
  const path = resolveContainedPath(root, report.snapshotMetadata.path);
  if (!existsSync(path)) throw new Error(`SNAPSHOT_FILE_MISSING:${report.runId}`);
  const bytes = readFileSync(path);
  if (bytes.length !== report.snapshotMetadata.byte_length) {
    throw new Error(
      `SNAPSHOT_BYTE_LENGTH_MISMATCH:${report.runId}:${bytes.length}/${report.snapshotMetadata.byte_length}`,
    );
  }
  const computedSnapshotSha256 = sha256(bytes);
  if (computedSnapshotSha256 !== report.snapshotMetadata.sha256) {
    throw new Error(`SNAPSHOT_FILE_SHA256_MISMATCH:${report.runId}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `SNAPSHOT_JSON_INVALID:${report.runId}:${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isObject(value)) throw new Error(`SNAPSHOT_NOT_OBJECT:${report.runId}`);
  const schemaVersion = value.schema_version;
  if (schemaVersion !== SNAPSHOT_SCHEMA_V1 && schemaVersion !== SNAPSHOT_SCHEMA_V2) {
    throw new Error(`SNAPSHOT_SCHEMA_UNSUPPORTED:${report.runId}`);
  }
  const expectedTopLevelKeys = schemaVersion === SNAPSHOT_SCHEMA_V2
    ? [
        "schema_version",
        "source_id",
        "metadata_parent_aggregate_sha256",
        "observations",
        "retained_observations",
      ]
    : [
        "schema_version",
        "source_id",
        "metadata_parent_aggregate_sha256",
        "observations",
      ];
  if (!hasExactKeys(value, expectedTopLevelKeys)) {
    throw new Error(`SNAPSHOT_TOP_LEVEL_FIELDS_INVALID:${report.runId}`);
  }
  if (value.source_id !== SOURCE_ID) {
    throw new Error(`SNAPSHOT_SOURCE_ID_MISMATCH:${report.runId}`);
  }
  if (
    value.metadata_parent_aggregate_sha256 !==
    report.metadataParentAggregateSha256
  ) {
    throw new Error(`SNAPSHOT_PARENT_AGGREGATE_MISMATCH:${report.runId}`);
  }
  const parseEntries = (
    input: unknown,
    label: "OBSERVATIONS" | "RETAINED_OBSERVATIONS",
  ): NormalizedContractSnapshotEntry[] => {
    if (!Array.isArray(input)) {
      throw new Error(`SNAPSHOT_${label}_INVALID:${report.runId}`);
    }
    const entries: NormalizedContractSnapshotEntry[] = [];
    const keys = new Set<string>();
    for (const [index, item] of input.entries()) {
      if (!isObject(item)) {
        throw new Error(`SNAPSHOT_${label}_ENTRY_NOT_OBJECT:${report.runId}:${index}`);
      }
      if (
        !hasExactKeys(item, [
          "record_type",
          "external_id",
          "payload_sha256",
          "observation_sha256",
        ])
      ) {
        throw new Error(`SNAPSHOT_${label}_ENTRY_FIELDS_INVALID:${report.runId}:${index}`);
      }
      const recordType = nonEmptyString(item.record_type);
      const externalId = nonEmptyString(item.external_id);
      if (recordType === null || !CONTRACT_RECORD_TYPES.has(recordType)) {
        throw new Error(`SNAPSHOT_${label}_RECORD_TYPE_INVALID:${report.runId}:${index}`);
      }
      if (externalId === null) {
        throw new Error(`SNAPSHOT_${label}_EXTERNAL_ID_INVALID:${report.runId}:${index}`);
      }
      if (!validSha256(item.payload_sha256) || !validSha256(item.observation_sha256)) {
        throw new Error(`SNAPSHOT_${label}_ENTRY_HASH_INVALID:${report.runId}:${index}`);
      }
      const entry = {
        record_type: recordType,
        external_id: externalId,
        payload_sha256: item.payload_sha256,
        observation_sha256: item.observation_sha256,
      };
      const key = entryKey(entry);
      if (keys.has(key)) {
        throw new Error(`SNAPSHOT_${label}_ENTRY_DUPLICATE:${report.runId}:${entryDisplayKey(entry)}`);
      }
      keys.add(key);
      entries.push(entry);
    }
    for (let index = 1; index < entries.length; index += 1) {
      const previous = entries[index - 1];
      const current = entries[index];
      if (
        previous === undefined ||
        current === undefined ||
        compareSnapshotEntries(previous, current) >= 0
      ) {
        throw new Error(
          label === "OBSERVATIONS"
            ? `SNAPSHOT_ENTRIES_NOT_STRICTLY_SORTED:${report.runId}:${index}`
            : `SNAPSHOT_RETAINED_OBSERVATIONS_NOT_STRICTLY_SORTED:${report.runId}:${index}`,
        );
      }
    }
    return entries;
  };
  const entries = parseEntries(value.observations, "OBSERVATIONS");
  const retainedEntries = schemaVersion === SNAPSHOT_SCHEMA_V2
    ? parseEntries(value.retained_observations, "RETAINED_OBSERVATIONS")
    : [];
  const stagedKeys = new Set(entries.map(entryKey));
  const overlap = retainedEntries.find((entry) => stagedKeys.has(entryKey(entry)));
  if (overlap !== undefined) {
    throw new Error(
      `SNAPSHOT_STAGED_RETAINED_IDENTITY_OVERLAP:${report.runId}:${entryDisplayKey(overlap)}`,
    );
  }
  if (entries.length !== report.snapshotMetadata.observation_count) {
    throw new Error(
      `SNAPSHOT_OBSERVATION_COUNT_MISMATCH:${report.runId}:${entries.length}/${report.snapshotMetadata.observation_count}`,
    );
  }
  if (entries.length !== report.persistence.observationCount) {
    throw new Error(`SNAPSHOT_PERSISTENCE_COUNT_MISMATCH:${report.runId}`);
  }
  const computedPayloadAggregateSha256 = sha256(
    canonicalJson(
      entries.map((entry) => ({
        record_type: entry.record_type,
        external_id: entry.external_id,
        payload_sha256: entry.payload_sha256,
      })),
    ),
  );
  const computedObservationAggregateSha256 = sha256(canonicalJson(entries));
  if (
    computedPayloadAggregateSha256 !==
    report.snapshotMetadata.payload_aggregate_sha256
  ) {
    throw new Error(`SNAPSHOT_PAYLOAD_AGGREGATE_MISMATCH:${report.runId}`);
  }
  if (
    computedObservationAggregateSha256 !==
    report.snapshotMetadata.observation_aggregate_sha256
  ) {
    throw new Error(`SNAPSHOT_OBSERVATION_AGGREGATE_MISMATCH:${report.runId}`);
  }
  const computedRetainedPayloadAggregateSha256 = sha256(
    canonicalJson(
      retainedEntries.map((entry) => ({
        record_type: entry.record_type,
        external_id: entry.external_id,
        payload_sha256: entry.payload_sha256,
      })),
    ),
  );
  const computedRetainedObservationAggregateSha256 = sha256(
    canonicalJson(retainedEntries),
  );
  if (schemaVersion === SNAPSHOT_SCHEMA_V2) {
    const retainedPersistence = report.persistence.retainedActiveUnseen;
    if (
      report.persistence.schemaVersion !== PERSISTENCE_SCHEMA_V2 ||
      retainedPersistence === null ||
      retainedEntries.length !== report.snapshotMetadata.retained_observation_count ||
      retainedEntries.length !== retainedPersistence.count ||
      computedRetainedPayloadAggregateSha256 !==
        report.snapshotMetadata.retained_payload_aggregate_sha256 ||
      computedRetainedPayloadAggregateSha256 !==
        retainedPersistence.payloadAggregateSha256 ||
      computedRetainedObservationAggregateSha256 !==
        report.snapshotMetadata.retained_observation_aggregate_sha256 ||
      computedRetainedObservationAggregateSha256 !==
        retainedPersistence.observationAggregateSha256
    ) {
      throw new Error(`SNAPSHOT_RETAINED_EVIDENCE_MISMATCH:${report.runId}`);
    }
  } else if (
    report.persistence.schemaVersion !== null ||
    report.snapshotMetadata.retained_observation_count !== null
  ) {
    throw new Error(`SNAPSHOT_LEGACY_V1_EVIDENCE_MISMATCH:${report.runId}`);
  }
  return {
    ...report,
    snapshotRelativePath: report.snapshotMetadata.path,
    snapshotSchemaVersion: schemaVersion,
    snapshotEntries: entries,
    retainedSnapshotEntries: retainedEntries,
    computedSnapshotSha256,
    computedPayloadAggregateSha256,
    computedObservationAggregateSha256,
    computedRetainedPayloadAggregateSha256,
    computedRetainedObservationAggregateSha256,
  };
}

function exactCanonicalEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function compareEntries(
  previous: readonly NormalizedContractSnapshotEntry[],
  later: readonly NormalizedContractSnapshotEntry[],
): NonNullable<DataGoConvergenceVerdict["entry_differences"]> & {
  exact: boolean;
} {
  const previousByKey = new Map(previous.map((entry) => [entryKey(entry), entry]));
  const laterByKey = new Map(later.map((entry) => [entryKey(entry), entry]));
  const previousOnly: string[] = [];
  const laterOnly: string[] = [];
  const payloadChanged: string[] = [];
  const observationChanged: string[] = [];
  for (const entry of previous) {
    const laterEntry = laterByKey.get(entryKey(entry));
    if (laterEntry === undefined) previousOnly.push(entryDisplayKey(entry));
    else {
      if (entry.payload_sha256 !== laterEntry.payload_sha256) {
        payloadChanged.push(entryDisplayKey(entry));
      }
      if (entry.observation_sha256 !== laterEntry.observation_sha256) {
        observationChanged.push(entryDisplayKey(entry));
      }
    }
  }
  for (const entry of later) {
    if (!previousByKey.has(entryKey(entry))) laterOnly.push(entryDisplayKey(entry));
  }
  const sample = (values: string[]): string[] => values.slice(0, 100);
  const exact =
    previous.length === later.length &&
    previous.every((entry, index) => {
      const candidate = later[index];
      return candidate !== undefined &&
        entry.record_type === candidate.record_type &&
        entry.external_id === candidate.external_id &&
        entry.payload_sha256 === candidate.payload_sha256 &&
        entry.observation_sha256 === candidate.observation_sha256;
    });
  return {
    exact,
    previous_only_count: previousOnly.length,
    later_only_count: laterOnly.length,
    payload_changed_count: payloadChanged.length,
    observation_changed_count: observationChanged.length,
    previous_only_sample: sample(previousOnly),
    later_only_sample: sample(laterOnly),
    payload_changed_sample: sample(payloadChanged),
    observation_changed_sample: sample(observationChanged),
  };
}

function selectedRunSummary(run: LoadedRun): DataGoConvergenceVerdict["selected_runs"][number] {
  return {
    run_id: run.runId,
    status: run.status,
    epoch_id: run.epochId,
    report_path: run.reportRelativePath,
    finalization_receipt_path: run.receiptRelativePath,
    finalization_receipt_sha256:
      run.receipt.integrity.canonical_body_sha256,
    artifact_set_sha256: run.receipt.artifact_set_sha256,
    normalized_snapshot_path: run.snapshotRelativePath,
    metadata_parent_aggregate_sha256: run.metadataParentAggregateSha256,
    collector_version: run.collectorVersion,
    parser_version: run.parserVersion,
    snapshot_schema_version: run.snapshotSchemaVersion,
    snapshot_sha256: run.computedSnapshotSha256,
    observation_count: run.snapshotEntries.length,
    payload_aggregate_sha256: run.computedPayloadAggregateSha256,
    observation_aggregate_sha256: run.computedObservationAggregateSha256,
    retained_observation_count: run.retainedSnapshotEntries.length,
    retained_payload_aggregate_sha256:
      run.computedRetainedPayloadAggregateSha256,
    retained_observation_aggregate_sha256:
      run.computedRetainedObservationAggregateSha256,
    persistence: run.persistence,
    audit: run.audit,
  };
}

function baseVerdict(
  generatedAt: string,
  candidates: CandidateEvaluation[],
  eligibleRunIds: string[],
  invalidNewer: string[],
  terminalBarriers: string[],
  reportsDirectory: string,
): Omit<
  DataGoConvergenceVerdict,
  | "verdict"
  | "exit_code"
  | "selected_runs"
  | "checks"
  | "entry_differences"
  | "retained_entry_differences"
  | "reasons"
> {
  return {
    schema_version: VERDICT_SCHEMA_VERSION,
    generated_at: generatedAt,
    source_id: SOURCE_ID,
    immutable_run_artifacts_only: true,
    mutable_database_read: false,
    selection_policy: {
      required_statuses: ["COMPLETE", "PARTIAL"],
      required_mode: "FULL",
      required_max_apis: null,
      expected_api_count: EXPECTED_API_COUNT,
      selected_run_count: 2,
    },
    discovery: {
      reports_directory: reportsDirectory,
      candidates,
      eligible_run_ids_newest_first: eligibleRunIds,
      invalid_newer_than_selection: invalidNewer,
      terminal_barriers_newer_than_selection: terminalBarriers,
    },
  };
}

export function verifyDataGoApiContractConvergence(
  repositoryRoot: string,
  options: VerificationOptions = {},
): DataGoConvergenceVerdict {
  const root = resolve(repositoryRoot);
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const reportsDirectoryPath = resolve(root, "inventory/reports");
  const reportsDirectory = relativePosix(root, reportsDirectoryPath);
  if (!existsSync(reportsDirectoryPath)) {
    return {
      ...baseVerdict(generatedAt, [], [], [], [], reportsDirectory),
      verdict: "INSUFFICIENT_RUNS",
      exit_code: 2,
      selected_runs: [],
      checks: [],
      entry_differences: null,
      retained_entry_differences: null,
      reasons: ["REPORTS_DIRECTORY_MISSING"],
    };
  }

  const assessments = readdirSync(reportsDirectoryPath, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const match = RUN_REPORT_PATTERN.exec(entry.name);
      if (match === null || match[1] === undefined) return null;
      const runId = entry.name.slice(0, -".json".length);
      return assessCandidateReport(
        root,
        resolve(reportsDirectoryPath, entry.name),
        runId,
        match[1],
      );
    })
    .filter((assessment): assessment is CandidateAssessment => assessment !== null)
    .sort((left, right) => right.evaluation.run_timestamp.localeCompare(left.evaluation.run_timestamp));
  const eligible = assessments
    .filter((assessment): assessment is CandidateAssessment & { report: EligibleRunReport } =>
      assessment.report !== null && assessment.evaluation.eligible,
    );
  const selected = eligible.slice(0, 2);
  const oldestSelectedTimestamp = selected[1]?.evaluation.run_timestamp ?? null;
  const invalidNewer = assessments
    .filter(
      ({ evaluation }) =>
        evaluation.classification === "INVALID" &&
        (oldestSelectedTimestamp === null || evaluation.run_timestamp >= oldestSelectedTimestamp),
    )
    .map(({ evaluation }) => evaluation.run_id);
  const terminalBarriers = assessments
    .filter(
      ({ evaluation }) =>
        (evaluation.classification === "REJECTED_RUNNING" ||
          evaluation.classification === "REJECTED_FAILED") &&
        (oldestSelectedTimestamp === null ||
          evaluation.run_timestamp >= oldestSelectedTimestamp),
    )
    .map(({ evaluation }) => evaluation.run_id);
  const base = baseVerdict(
    generatedAt,
    assessments.map(({ evaluation }) => evaluation),
    eligible.map(({ evaluation }) => evaluation.run_id),
    invalidNewer,
    terminalBarriers,
    reportsDirectory,
  );
  if (selected.length < 2) {
    const blocked = invalidNewer.length > 0 || terminalBarriers.length > 0;
    return {
      ...base,
      verdict: blocked ? "ERROR" : "INSUFFICIENT_RUNS",
      exit_code: 2,
      selected_runs: [],
      checks: [],
      entry_differences: null,
      retained_entry_differences: null,
      reasons: [
        ...(invalidNewer.length > 0 ? ["INVALID_RECENT_SUCCESS_REPORT"] : []),
        ...(terminalBarriers.length > 0
          ? ["RECENT_UNCAPPED_FAILED_OR_RUNNING_RUN"]
          : []),
        `FEWER_THAN_TWO_ELIGIBLE_FULL_UNCAPPED_RUNS:${selected.length}/2`,
      ],
    };
  }
  if (invalidNewer.length > 0 || terminalBarriers.length > 0) {
    return {
      ...base,
      verdict: "ERROR",
      exit_code: 2,
      selected_runs: [],
      checks: [],
      entry_differences: null,
      retained_entry_differences: null,
      reasons: [
        ...(invalidNewer.length > 0 ? ["INVALID_RECENT_SUCCESS_REPORT"] : []),
        ...(terminalBarriers.length > 0
          ? ["RECENT_UNCAPPED_FAILED_OR_RUNNING_RUN"]
          : []),
      ],
    };
  }

  let later: LoadedRun;
  let previous: LoadedRun;
  try {
    const laterSelection = selected[0];
    const previousSelection = selected[1];
    if (laterSelection === undefined || previousSelection === undefined) {
      throw new Error("SELECTED_RUN_COUNT_CHANGED_DURING_VERIFICATION");
    }
    verifyDataGoApiContractFinalizationReceiptArtifacts(
      root,
      laterSelection.report.receipt,
    );
    verifyDataGoApiContractFinalizationReceiptArtifacts(
      root,
      previousSelection.report.receipt,
    );
    later = loadSnapshot(root, laterSelection.report);
    previous = loadSnapshot(root, previousSelection.report);
  } catch (error) {
    return {
      ...base,
      verdict: "ERROR",
      exit_code: 2,
      selected_runs: [],
      checks: [],
      entry_differences: null,
      retained_entry_differences: null,
      reasons: [error instanceof Error ? error.message : String(error)],
    };
  }

  const differences = compareEntries(previous.snapshotEntries, later.snapshotEntries);
  const retainedDifferences = compareEntries(
    previous.retainedSnapshotEntries,
    later.retainedSnapshotEntries,
  );
  const laterDelta = {
    new_count: later.persistence.newCount,
    changed_count: later.persistence.changedCount,
    reactivated_count: later.persistence.reactivatedCount,
    deactivated_count: later.persistence.deactivatedCount,
    ...(later.persistence.schemaVersion === null
      ? { missing_count: later.persistence.missingCount }
      : {}),
  };
  const checks: ConvergenceCheck[] = [
    {
      name: "same_metadata_parent_aggregate",
      passed:
        previous.metadataParentAggregateSha256 ===
        later.metadataParentAggregateSha256,
      details: {
        previous: previous.metadataParentAggregateSha256,
        later: later.metadataParentAggregateSha256,
      },
    },
    {
      name: "same_epoch",
      passed: previous.epochId === later.epochId,
      details: { previous: previous.epochId, later: later.epochId },
    },
    {
      name: "same_collector_and_parser_versions",
      passed:
        previous.collectorVersion === later.collectorVersion &&
        previous.parserVersion === later.parserVersion,
      details: {
        previous: {
          collector: previous.collectorVersion,
          parser: previous.parserVersion,
        },
        later: {
          collector: later.collectorVersion,
          parser: later.parserVersion,
        },
      },
    },
    {
      name: "same_snapshot_and_persistence_schemas",
      passed:
        previous.snapshotSchemaVersion === later.snapshotSchemaVersion &&
        previous.persistence.schemaVersion === later.persistence.schemaVersion,
      details: {
        previous: {
          snapshot: previous.snapshotSchemaVersion,
          persistence: previous.persistence.schemaVersion,
        },
        later: {
          snapshot: later.snapshotSchemaVersion,
          persistence: later.persistence.schemaVersion,
        },
      },
    },
    {
      name: "same_snapshot_file_sha256",
      passed: previous.computedSnapshotSha256 === later.computedSnapshotSha256,
    },
    {
      name: "same_observation_count",
      passed: previous.snapshotEntries.length === later.snapshotEntries.length,
      details: {
        previous: previous.snapshotEntries.length,
        later: later.snapshotEntries.length,
      },
    },
    {
      name: "same_payload_aggregate_sha256",
      passed:
        previous.computedPayloadAggregateSha256 ===
        later.computedPayloadAggregateSha256,
    },
    {
      name: "same_observation_aggregate_sha256",
      passed:
        previous.computedObservationAggregateSha256 ===
        later.computedObservationAggregateSha256,
    },
    {
      name: "exact_sorted_snapshot_entries_equal",
      passed: differences.exact,
      details: {
        previous_only_count: differences.previous_only_count,
        later_only_count: differences.later_only_count,
        payload_changed_count: differences.payload_changed_count,
        observation_changed_count: differences.observation_changed_count,
      },
    },
    {
      name: "same_retained_active_unseen_count",
      passed:
        previous.retainedSnapshotEntries.length ===
        later.retainedSnapshotEntries.length,
      details: {
        previous: previous.retainedSnapshotEntries.length,
        later: later.retainedSnapshotEntries.length,
      },
    },
    {
      name: "same_retained_payload_aggregate_sha256",
      passed:
        previous.computedRetainedPayloadAggregateSha256 ===
        later.computedRetainedPayloadAggregateSha256,
    },
    {
      name: "same_retained_observation_aggregate_sha256",
      passed:
        previous.computedRetainedObservationAggregateSha256 ===
        later.computedRetainedObservationAggregateSha256,
    },
    {
      name: "exact_sorted_retained_entries_equal",
      passed: retainedDifferences.exact,
      details: {
        previous_only_count: retainedDifferences.previous_only_count,
        later_only_count: retainedDifferences.later_only_count,
        payload_changed_count: retainedDifferences.payload_changed_count,
        observation_changed_count:
          retainedDifferences.observation_changed_count,
      },
    },
    {
      name: "later_persistence_delta_is_zero",
      passed: Object.values(laterDelta).every((count) => count === 0),
      details: {
        mutation_delta: laterDelta,
        missing_accounting: {
          total_active_unseen: later.persistence.missingCount,
          deactivated: later.persistence.deactivatedCount,
          retained:
            later.persistence.retainedActiveUnseen?.count ?? null,
        },
      },
    },
    {
      name: "same_terminal_api_count",
      passed: previous.audit.terminal_api_count === later.audit.terminal_api_count,
      details: {
        previous: previous.audit.terminal_api_count,
        later: later.audit.terminal_api_count,
      },
    },
    {
      name: "same_blocker_counts",
      passed: exactCanonicalEqual(
        previous.audit.blocker_counts,
        later.audit.blocker_counts,
      ),
      details: {
        previous: previous.audit.blocker_counts,
        later: later.audit.blocker_counts,
      },
    },
    {
      name: "same_state_counts",
      passed: exactCanonicalEqual(
        previous.audit.state_counts,
        later.audit.state_counts,
      ),
      details: {
        previous: previous.audit.state_counts,
        later: later.audit.state_counts,
      },
    },
    {
      name: "same_partial_reasons",
      passed: exactCanonicalEqual(
        previous.audit.partial_reasons,
        later.audit.partial_reasons,
      ),
      details: {
        previous: previous.audit.partial_reasons,
        later: later.audit.partial_reasons,
      },
    },
    {
      name: "same_audit_coverage_counts",
      passed:
        previous.audit.expected_api_count === later.audit.expected_api_count &&
        previous.audit.metadata_api_count === later.audit.metadata_api_count &&
        previous.audit.selected_api_count === later.audit.selected_api_count &&
        previous.audit.raw_openapi_page_response_count ===
          later.audit.raw_openapi_page_response_count &&
        previous.audit.discovered_operation_count ===
          later.audit.discovered_operation_count &&
        previous.audit.parsed_operation_count ===
          later.audit.parsed_operation_count &&
        previous.audit.complete_operation_count ===
          later.audit.complete_operation_count,
      details: {
        previous: {
          expected: previous.audit.expected_api_count,
          metadata: previous.audit.metadata_api_count,
          selected: previous.audit.selected_api_count,
          raw_openapi_pages: previous.audit.raw_openapi_page_response_count,
          discovered_operations: previous.audit.discovered_operation_count,
          parsed_operations: previous.audit.parsed_operation_count,
          complete_operations: previous.audit.complete_operation_count,
        },
        later: {
          expected: later.audit.expected_api_count,
          metadata: later.audit.metadata_api_count,
          selected: later.audit.selected_api_count,
          raw_openapi_pages: later.audit.raw_openapi_page_response_count,
          discovered_operations: later.audit.discovered_operation_count,
          parsed_operations: later.audit.parsed_operation_count,
          complete_operations: later.audit.complete_operation_count,
        },
      },
    },
    {
      name: "same_run_status",
      passed: previous.status === later.status,
      details: { previous: previous.status, later: later.status },
    },
  ];
  const failedChecks = checks.filter((check) => !check.passed);
  return {
    ...base,
    verdict: failedChecks.length === 0 ? "CONVERGED" : "NOT_CONVERGED",
    exit_code: failedChecks.length === 0 ? 0 : 2,
    selected_runs: [selectedRunSummary(previous), selectedRunSummary(later)],
    checks,
    entry_differences: {
      previous_only_count: differences.previous_only_count,
      later_only_count: differences.later_only_count,
      payload_changed_count: differences.payload_changed_count,
      observation_changed_count: differences.observation_changed_count,
      previous_only_sample: differences.previous_only_sample,
      later_only_sample: differences.later_only_sample,
      payload_changed_sample: differences.payload_changed_sample,
      observation_changed_sample: differences.observation_changed_sample,
    },
    retained_entry_differences: {
      previous_only_count: retainedDifferences.previous_only_count,
      later_only_count: retainedDifferences.later_only_count,
      payload_changed_count: retainedDifferences.payload_changed_count,
      observation_changed_count:
        retainedDifferences.observation_changed_count,
      previous_only_sample: retainedDifferences.previous_only_sample,
      later_only_sample: retainedDifferences.later_only_sample,
      payload_changed_sample: retainedDifferences.payload_changed_sample,
      observation_changed_sample:
        retainedDifferences.observation_changed_sample,
    },
    reasons: failedChecks.map((check) => `CHECK_FAILED:${check.name}`),
  };
}

function parseCliArguments(argv: readonly string[]): {
  repositoryRoot: string;
  outputPath: string | null;
} {
  const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  let repositoryRoot = scriptRoot;
  let outputPath: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--repository-root") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--repository-root requires a path");
      repositoryRoot = resolve(value);
      index += 1;
    } else if (argument === "--output") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--output requires a path");
      outputPath = resolve(value);
      index += 1;
    } else {
      throw new Error(
        `Unknown argument ${argument}. Usage: verify-data-go-api-contract-convergence.ts [--repository-root PATH] [--output PATH]`,
      );
    }
  }
  return { repositoryRoot, outputPath };
}

function compactTimestamp(isoTimestamp: string): string {
  return isoTimestamp.replace(/[-:.TZ]/g, "");
}

export function main(argv: readonly string[] = process.argv.slice(2)): void {
  const { repositoryRoot, outputPath } = parseCliArguments(argv);
  const generatedAt = new Date().toISOString();
  const verdict = verifyDataGoApiContractConvergence(repositoryRoot, {
    generatedAt,
  });
  const finalOutputPath = outputPath ?? resolve(
    repositoryRoot,
    "inventory/reports",
    `data-go-kr-api-contract-convergence-${compactTimestamp(generatedAt)}.json`,
  );
  mkdirSync(dirname(finalOutputPath), { recursive: true });
  writeFileSync(finalOutputPath, `${JSON.stringify(verdict, null, 2)}\n`, "utf8");
  console.log(
    JSON.stringify(
      {
        ...verdict,
        verdict_report_path: relativePosix(repositoryRoot, finalOutputPath),
      },
      null,
      2,
    ),
  );
  process.exitCode = verdict.exit_code;
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(
      JSON.stringify(
        {
          schema_version: VERDICT_SCHEMA_VERSION,
          verdict: "ERROR",
          exit_code: 2,
          reasons: [error instanceof Error ? error.message : String(error)],
        },
        null,
        2,
      ),
    );
    process.exitCode = 2;
  }
}
