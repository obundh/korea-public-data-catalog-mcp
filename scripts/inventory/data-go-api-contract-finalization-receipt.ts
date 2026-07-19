import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { DataGoContractPublishJournal } from "./data-go-api-contract-publish-journal.js";

export const DATA_GO_API_CONTRACT_FINALIZATION_RECEIPT_SCHEMA =
  "data-go-kr-api-contract-finalization-receipt-v1";

export const DATA_GO_API_CONTRACT_RECEIPT_ARTIFACT_IDS = [
  "report",
  "run-registry",
  "normalized-contract-snapshot",
  "portable-contract-jsonl",
  "raw-evidence-external-swagger",
  "raw-evidence-legacy-operation-fragments",
  "raw-evidence-openapi-pages",
] as const;

const SOURCE_ID = "data-go-kr-api-contracts";
const EXPECTED_API_COUNT = 12_061;
const PERSISTENCE_SCHEMA_V2 = "data-go-api-contract-persistence-v2";
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const RECONCILIATION_METRICS = [
  "metadata_api_ids",
  "openapi_page_raw_response_coverage",
  "api_contract_terminal_states",
  "api_operations_discovered_vs_parsed",
] as const;

type JsonObject = Record<string, unknown>;
type ReceiptStatus = "COMPLETE" | "PARTIAL";
type ArtifactId = (typeof DATA_GO_API_CONTRACT_RECEIPT_ARTIFACT_IDS)[number];

export type DataGoFinalizationArtifactRole =
  | "REPORT"
  | "RUN_REGISTRY"
  | "NORMALIZED_SNAPSHOT"
  | "PORTABLE_EXPORT"
  | "RAW_EVIDENCE";

export interface DataGoFinalizationArtifactDescriptor {
  artifact_id: ArtifactId;
  role: DataGoFinalizationArtifactRole;
  path: string;
  byte_length: number;
  sha256: string;
}

export interface DataGoFinalizationCrawlRunEvidence {
  run_id: string;
  epoch_id: string;
  source_id: typeof SOURCE_ID;
  mode: "FULL";
  collector_version: string;
  parser_version: string;
  started_at: string;
  finished_at: string;
  status: ReceiptStatus;
  reported_total: number;
  fetched_count: number;
  unique_count: number;
  new_count: number;
  changed_count: number;
  missing_count: number;
  fatal_error_count: 0;
  artifact_sha256: string;
  notes_sha256: string;
}

export interface DataGoFinalizationReconciliationEvidence {
  metric_name: (typeof RECONCILIATION_METRICS)[number];
  reported_value: number;
  observed_value: number;
  delta: number;
  status: "RESOLVED" | "OPEN";
  last_run_id: string;
  updated_at: string;
  reason_sha256: string;
  evidence_json_sha256: string;
}

export interface DataGoApiContractFinalizationReceiptBody {
  schema_version: typeof DATA_GO_API_CONTRACT_FINALIZATION_RECEIPT_SCHEMA;
  source_id: typeof SOURCE_ID;
  epoch_id: string;
  run_id: string;
  run_status: ReceiptStatus;
  mode: "FULL";
  max_apis: number | null;
  collector_version: string;
  parser_version: string;
  finalized_at: string;
  report_path: string;
  artifacts: DataGoFinalizationArtifactDescriptor[];
  artifact_set_sha256: string;
  database: {
    crawl_run: DataGoFinalizationCrawlRunEvidence;
    reconciliations: DataGoFinalizationReconciliationEvidence[];
    terminal_state_sha256: string;
  };
  publication:
    | {
        kind: "JOURNALED_COMPLETE";
        journal_id: string;
        journal_integrity_sha256: string;
        journal_phase: "DATABASE_FINALIZED";
        stable_target: {
          path: string;
          byte_length: number;
          sha256: string;
        };
      }
    | {
        kind: "TERMINAL_PARTIAL";
        journal_id: null;
        journal_integrity_sha256: null;
        journal_phase: null;
        stable_target: null;
      };
}

export interface DataGoApiContractFinalizationReceipt
  extends DataGoApiContractFinalizationReceiptBody {
  integrity: {
    algorithm: "SHA-256";
    canonical_body_sha256: string;
  };
}

export interface WriteDataGoApiContractFinalizationReceiptOptions {
  repositoryRoot: string;
  receiptPath: string;
  reportPath: string;
  database: DatabaseSync;
  journal?: Readonly<DataGoContractPublishJournal>;
}

export function dataGoApiContractFinalizationReceiptPath(
  repositoryRoot: string,
  runId: string,
): string {
  if (!/^data-go-kr-api-contracts-full-\d{17}$/u.test(runId)) {
    throw new Error(`invalid data.go contract run ID for receipt: ${runId}`);
  }
  return resolve(
    repositoryRoot,
    "inventory/reports",
    `${runId}.finalization-receipt.json`,
  );
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function exactKeys(value: JsonObject, keys: readonly string[], label: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    throw new Error(`${label} keys are not exact`);
  }
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function timestampValue(value: unknown, label: string): string {
  const result = stringValue(value, label);
  if (!Number.isFinite(Date.parse(result))) throw new Error(`${label} is not a timestamp`);
  return result;
}

function sha256Value(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function integerValue(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return Number(value);
}

function nullablePositiveInteger(value: unknown, label: string): number | null {
  if (value === null) return null;
  const result = integerValue(value, label);
  if (result === 0) throw new Error(`${label} must be positive when present`);
  return result;
}

function normalizedRelativePath(value: unknown, label: string): string {
  const path = stringValue(value, label);
  if (
    isAbsolute(path) ||
    path.includes("\\") ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`${label} must be a normalized repository-relative path`);
  }
  return path;
}

function pathWithin(root: string, candidate: string): boolean {
  const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normalizedCandidate =
    process.platform === "win32" ? candidate.toLowerCase() : candidate;
  return normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${sep}`);
}

function containedPath(root: string, value: string, label: string): string {
  const relativePath = normalizedRelativePath(value, label);
  const absolutePath = resolve(root, relativePath);
  if (absolutePath === root || !pathWithin(root, absolutePath)) {
    throw new Error(`${label} escapes repository root`);
  }
  return absolutePath;
}

function assertRegularFileInsideRoot(root: string, path: string, label: string): void {
  if (!existsSync(path)) throw new Error(`${label} is missing`);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symlink file`);
  }
  if (!pathWithin(realpathSync.native(root), realpathSync.native(path))) {
    throw new Error(`${label} resolves outside repository root`);
  }
}

function relativePath(root: string, path: string, label: string): string {
  const absolute = resolve(path);
  if (absolute === root || !pathWithin(root, absolute)) {
    throw new Error(`${label} escapes repository root`);
  }
  return normalizedRelativePath(relative(root, absolute).replaceAll("\\", "/"), label);
}

/** Hashes with a fixed-size buffer; artifact bytes are never accumulated in memory. */
export function streamDataGoFinalizationArtifactDigest(
  repositoryRoot: string,
  artifactPath: string,
): { byte_length: number; sha256: string } {
  const root = resolve(repositoryRoot);
  const absolutePath = containedPath(root, artifactPath, "artifact path");
  if (!existsSync(absolutePath)) throw new Error(`artifact is missing: ${artifactPath}`);
  const before = lstatSync(absolutePath);
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error(`artifact must be a regular non-symlink file: ${artifactPath}`);
  }
  const realRoot = realpathSync.native(root);
  const realArtifact = realpathSync.native(absolutePath);
  if (!pathWithin(realRoot, realArtifact)) {
    throw new Error(`artifact resolves outside repository root: ${artifactPath}`);
  }
  const descriptor = openSync(absolutePath, fsConstants.O_RDONLY);
  const openedBefore = fstatSync(descriptor);
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let byteLength = 0;
  let openedAfter = openedBefore;
  try {
    while (true) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      digest.update(buffer.subarray(0, count));
      byteLength += count;
    }
    openedAfter = fstatSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  const after = statSync(absolutePath);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    openedBefore.dev !== openedAfter.dev ||
    openedBefore.ino !== openedAfter.ino ||
    openedBefore.size !== openedAfter.size ||
    openedBefore.mtimeMs !== openedAfter.mtimeMs ||
    openedAfter.dev !== after.dev ||
    openedAfter.ino !== after.ino ||
    byteLength !== after.size
  ) {
    throw new Error(`artifact changed while hashing: ${artifactPath}`);
  }
  return { byte_length: byteLength, sha256: digest.digest("hex") };
}

function flushDataGoFinalizationArtifact(
  repositoryRoot: string,
  artifactPath: string,
): void {
  const root = resolve(repositoryRoot);
  const absolutePath = containedPath(root, artifactPath, "artifact path");
  assertRegularFileInsideRoot(root, absolutePath, `artifact ${artifactPath}`);
  const descriptor = openSync(absolutePath, fsConstants.O_RDWR);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  let current = dirname(absolutePath);
  while (pathWithin(root, current)) {
    fsyncDirectory(current);
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function rawArtifactId(path: string): ArtifactId {
  if (path.endsWith("/openapi-pages.jsonl.gz")) return "raw-evidence-openapi-pages";
  if (path.endsWith("/legacy-operation-fragments.jsonl.gz")) {
    return "raw-evidence-legacy-operation-fragments";
  }
  if (path.endsWith("/external-swagger.jsonl.gz")) {
    return "raw-evidence-external-swagger";
  }
  throw new Error(`unexpected raw evidence artifact path: ${path}`);
}

function roleForArtifact(id: ArtifactId): DataGoFinalizationArtifactRole {
  if (id === "report") return "REPORT";
  if (id === "run-registry") return "RUN_REGISTRY";
  if (id === "normalized-contract-snapshot") return "NORMALIZED_SNAPSHOT";
  if (id === "portable-contract-jsonl") return "PORTABLE_EXPORT";
  return "RAW_EVIDENCE";
}

function parseJsonFile(path: string, label: string): JsonObject {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${String(error)}`);
  }
  if (!isObject(value)) throw new Error(`${label} must be a JSON object`);
  return value;
}

interface ParsedReport {
  value: JsonObject;
  runId: string;
  epochId: string;
  status: ReceiptStatus;
  collectorVersion: string;
  parserVersion: string;
  startedAt: string;
  finishedAt: string;
  maxApis: number | null;
  audit: JsonObject;
  persistence: JsonObject;
  rawEvidence: JsonObject;
  registry: JsonObject;
  normalized: JsonObject;
  portable: JsonObject;
}

function validateReportPersistenceEvidence(
  persistence: JsonObject,
  normalized: JsonObject,
  collectorVersion: string,
  status: ReceiptStatus,
): void {
  const base = Object.fromEntries(
    [
      "observationCount",
      "newCount",
      "changedCount",
      "reactivatedCount",
      "missingCount",
      "deactivatedCount",
    ].map((field) => [
      field,
      integerValue(persistence[field], `report.persistence.${field}`),
    ]),
  ) as Record<string, number>;
  const hasSchema = persistence.schemaVersion !== undefined;
  const hasRetained = persistence.retainedActiveUnseen !== undefined;
  if (hasSchema !== hasRetained) {
    throw new Error(
      "report persistence v2 schema and retained evidence must appear together",
    );
  }
  const normalizedRetainedFields = [
    "retained_observation_count",
    "retained_payload_aggregate_sha256",
    "retained_observation_aggregate_sha256",
  ] as const;
  const normalizedRetainedCount = normalizedRetainedFields.filter(
    (field) => normalized[field] !== undefined,
  ).length;
  if (
    normalizedRetainedCount !== 0 &&
    normalizedRetainedCount !== normalizedRetainedFields.length
  ) {
    throw new Error("report normalized retained metadata is incomplete");
  }
  const collectorMajor = Number.parseInt(
    /collector-v(\d+)$/u.exec(collectorVersion)?.[1] ?? "",
    10,
  );
  if (!hasSchema) {
    if (normalizedRetainedCount !== 0) {
      throw new Error("legacy persistence cannot claim retained snapshot metadata");
    }
    if (Number.isFinite(collectorMajor) && collectorMajor >= 6) {
      throw new Error("collector v6+ report must contain persistence v2 evidence");
    }
    return;
  }
  if (persistence.schemaVersion !== PERSISTENCE_SCHEMA_V2) {
    throw new Error("report persistence schema is unsupported");
  }
  if (!isObject(persistence.retainedActiveUnseen)) {
    throw new Error("report retainedActiveUnseen evidence is malformed");
  }
  const retained = persistence.retainedActiveUnseen;
  const retainedCount = integerValue(
    retained.count,
    "report.persistence.retainedActiveUnseen.count",
  );
  const retainedPayloadAggregate = sha256Value(
    retained.payloadAggregateSha256,
    "report.persistence retained payload aggregate",
  );
  const retainedObservationAggregate = sha256Value(
    retained.observationAggregateSha256,
    "report.persistence retained observation aggregate",
  );
  if (base.missingCount !== base.deactivatedCount! + retainedCount) {
    throw new Error(
      "report persistence missing count does not partition into deactivated and retained rows",
    );
  }
  if (normalizedRetainedCount !== normalizedRetainedFields.length) {
    throw new Error("persistence v2 requires normalized retained metadata");
  }
  if (
    integerValue(
      normalized.retained_observation_count,
      "report normalized retained count",
    ) !== retainedCount ||
    sha256Value(
      normalized.retained_payload_aggregate_sha256,
      "report normalized retained payload aggregate",
    ) !== retainedPayloadAggregate ||
    sha256Value(
      normalized.retained_observation_aggregate_sha256,
      "report normalized retained observation aggregate",
    ) !== retainedObservationAggregate
  ) {
    throw new Error(
      "report persistence retained evidence does not reconcile with normalized snapshot",
    );
  }
  if (
    status === "COMPLETE" &&
    (retainedCount !== 0 ||
      retainedPayloadAggregate !== sha256("[]") ||
      retainedObservationAggregate !== sha256("[]"))
  ) {
    throw new Error("COMPLETE report cannot retain active unseen observations");
  }
}

function parseReport(value: JsonObject): ParsedReport {
  if (value.source_id !== SOURCE_ID) throw new Error("report source_id mismatch");
  if (value.status !== "COMPLETE" && value.status !== "PARTIAL") {
    throw new Error("report is not terminal successful");
  }
  const status = value.status;
  const options = isObject(value.options) ? value.options : null;
  if (options === null) throw new Error("report options missing");
  const audit = isObject(value.audit) ? value.audit : null;
  const persistence = isObject(value.persistence) ? value.persistence : null;
  const rawEvidence = isObject(value.raw_evidence) ? value.raw_evidence : null;
  const registry = isObject(value.registry) ? value.registry : null;
  const normalized = isObject(value.normalized_contract_snapshot)
    ? value.normalized_contract_snapshot
    : null;
  const portable = isObject(value.portable_contract_export)
    ? value.portable_contract_export
    : null;
  if (
    audit === null ||
    persistence === null ||
    rawEvidence === null ||
    registry === null ||
    normalized === null ||
    portable === null
  ) {
    throw new Error("report finalization sections are missing");
  }
  if (audit.status !== status) throw new Error("report audit status mismatch");
  if (options.expectedApiCount !== EXPECTED_API_COUNT) {
    throw new Error("report expected API count mismatch");
  }
  const auditIntegerFields = [
    "expectedApiCount",
    "metadataApiCount",
    "selectedApiCount",
    "rawOpenapiPageResponseCount",
    "terminalApiCount",
    "discoveredOperationCount",
    "parsedOperationCount",
    "completeOperationCount",
    "requestFieldCount",
    "responseFieldCount",
  ] as const;
  const auditIntegers = Object.fromEntries(
    auditIntegerFields.map((field) => [
      field,
      integerValue(audit[field], `audit.${field}`),
    ]),
  ) as Record<(typeof auditIntegerFields)[number], number>;
  if (
    auditIntegers.parsedOperationCount >
      auditIntegers.discoveredOperationCount ||
    auditIntegers.completeOperationCount > auditIntegers.parsedOperationCount
  ) {
    throw new Error(
      "report audit operation counts must satisfy complete <= parsed <= discovered",
    );
  }
  if (
    status === "COMPLETE" &&
    (auditIntegers.discoveredOperationCount !==
      auditIntegers.parsedOperationCount ||
      auditIntegers.parsedOperationCount !==
        auditIntegers.completeOperationCount)
  ) {
    throw new Error(
      "COMPLETE report audit must reconcile discovered, parsed, and complete operations",
    );
  }
  const maxApis = nullablePositiveInteger(options.maxApis, "report.options.maxApis");
  const collectorVersion = stringValue(
    value.collector_version,
    "report.collector_version",
  );
  validateReportPersistenceEvidence(
    persistence,
    normalized,
    collectorVersion,
    status,
  );
  return {
    value,
    runId: stringValue(value.run_id, "report.run_id"),
    epochId: stringValue(value.epoch_id, "report.epoch_id"),
    status,
    collectorVersion,
    parserVersion: stringValue(value.parser_version, "report.parser_version"),
    startedAt: timestampValue(value.started_at, "report.started_at"),
    finishedAt: timestampValue(value.finished_at, "report.finished_at"),
    maxApis,
    audit,
    persistence,
    rawEvidence,
    registry,
    normalized,
    portable,
  };
}

function buildExpectedArtifacts(
  root: string,
  reportRelativePath: string,
  report: ParsedReport,
): Array<{ artifact_id: ArtifactId; role: DataGoFinalizationArtifactRole; path: string }> {
  const registryPath = normalizedRelativePath(
    report.registry.run_path,
    "report.registry.run_path",
  );
  const normalizedPath = normalizedRelativePath(
    report.normalized.path,
    "report.normalized_contract_snapshot.path",
  );
  const portablePath = normalizedRelativePath(
    report.portable.path,
    "report.portable_contract_export.path",
  );
  const raw = report.rawEvidence.artifacts;
  if (!Array.isArray(raw) || raw.length !== 3) {
    throw new Error("report must contain exactly three raw evidence artifacts");
  }
  const rawArtifacts = raw.map((item, index) => {
    if (!isObject(item)) throw new Error(`raw evidence artifact ${index} is malformed`);
    const path = normalizedRelativePath(item.localPath, `raw artifact ${index}.localPath`);
    return { artifact_id: rawArtifactId(path), role: "RAW_EVIDENCE" as const, path };
  });
  const artifacts = [
    { artifact_id: "report" as const, role: "REPORT" as const, path: reportRelativePath },
    { artifact_id: "run-registry" as const, role: "RUN_REGISTRY" as const, path: registryPath },
    {
      artifact_id: "normalized-contract-snapshot" as const,
      role: "NORMALIZED_SNAPSHOT" as const,
      path: normalizedPath,
    },
    {
      artifact_id: "portable-contract-jsonl" as const,
      role: "PORTABLE_EXPORT" as const,
      path: portablePath,
    },
    ...rawArtifacts,
  ].sort((left, right) => left.artifact_id.localeCompare(right.artifact_id));
  if (
    artifacts.length !== DATA_GO_API_CONTRACT_RECEIPT_ARTIFACT_IDS.length ||
    new Set(artifacts.map((artifact) => artifact.artifact_id)).size !== artifacts.length ||
    new Set(artifacts.map((artifact) => artifact.path)).size !== artifacts.length
  ) {
    throw new Error("report finalization artifact set is not exact");
  }
  for (const artifact of artifacts) containedPath(root, artifact.path, artifact.artifact_id);
  return artifacts;
}

function expectedReportedObserved(
  report: ParsedReport,
  metricName: (typeof RECONCILIATION_METRICS)[number],
): { reported: number; observed: number } {
  const audit = report.audit;
  if (metricName === "metadata_api_ids") {
    return {
      reported: integerValue(audit.expectedApiCount, "audit.expectedApiCount"),
      observed: integerValue(audit.metadataApiCount, "audit.metadataApiCount"),
    };
  }
  if (metricName === "openapi_page_raw_response_coverage") {
    return {
      reported: integerValue(audit.expectedApiCount, "audit.expectedApiCount"),
      observed: integerValue(
        audit.rawOpenapiPageResponseCount,
        "audit.rawOpenapiPageResponseCount",
      ),
    };
  }
  if (metricName === "api_contract_terminal_states") {
    return {
      reported: integerValue(audit.expectedApiCount, "audit.expectedApiCount"),
      observed: integerValue(audit.terminalApiCount, "audit.terminalApiCount"),
    };
  }
  return {
    reported: integerValue(
      audit.discoveredOperationCount,
      "audit.discoveredOperationCount",
    ),
    observed: integerValue(audit.parsedOperationCount, "audit.parsedOperationCount"),
  };
}

function expectedReconciliationReason(
  metricName: (typeof RECONCILIATION_METRICS)[number],
): string {
  if (metricName === "metadata_api_ids") {
    return "data-go-kr-metadata-list DATA_GO_KR_METADATA_API exact ID reconciliation";
  }
  if (metricName === "openapi_page_raw_response_coverage") {
    return "Every metadata API ID must have raw openapi.do response evidence";
  }
  if (metricName === "api_contract_terminal_states") {
    return "LEGACY/Swagger/LINK/WITHDRAWN terminal-state reconciliation";
  }
  return "Every discovered LEGACY or Swagger operation must parse";
}

function exactExpectedNotes(report: ParsedReport, reportRelativePath: string): JsonObject {
  const raw = report.rawEvidence.artifacts as unknown[];
  return {
    audit: report.audit,
    metadata_parent: report.value.metadata_parent,
    persistence: report.persistence,
    normalized_contract_snapshot: report.normalized,
    portable_contract_export: report.portable,
    report_path: reportRelativePath,
    run_registry_path: report.registry.run_path,
    stable_registry_path:
      report.status === "COMPLETE" ? report.registry.stable_path : null,
    artifacts: raw.map((item, index) => {
      if (!isObject(item)) throw new Error(`raw artifact ${index} is malformed`);
      return {
        local_path: item.localPath,
        sha256: item.sha256,
        row_count: item.rowCount,
      };
    }),
  };
}

function databaseEvidence(
  database: DatabaseSync,
  report: ParsedReport,
  reportRelativePath: string,
): DataGoApiContractFinalizationReceiptBody["database"] {
  const row = database
    .prepare(
      `SELECT run_id, epoch_id, source_id, mode, collector_version, parser_version,
              started_at, finished_at, status, reported_total, fetched_count,
              unique_count, new_count, changed_count, missing_count,
              fatal_error_count, artifact_sha256, notes
       FROM crawl_run WHERE run_id = ?`,
    )
    .get(report.runId) as JsonObject | undefined;
  if (row === undefined) throw new Error("terminal crawl_run row is missing");
  const persistence = report.persistence;
  const rawAggregate = sha256Value(
    report.rawEvidence.aggregate_sha256,
    "report.raw_evidence.aggregate_sha256",
  );
  const expectedNotes = exactExpectedNotes(report, reportRelativePath);
  const notes = stringValue(row.notes, "crawl_run.notes");
  let parsedNotes: unknown;
  try {
    parsedNotes = JSON.parse(notes);
  } catch {
    throw new Error("crawl_run.notes is not valid JSON");
  }
  const exactPairs: Array<[unknown, unknown, string]> = [
    [row.run_id, report.runId, "run_id"],
    [row.epoch_id, report.epochId, "epoch_id"],
    [row.source_id, SOURCE_ID, "source_id"],
    [row.mode, "FULL", "mode"],
    [row.collector_version, report.collectorVersion, "collector_version"],
    [row.parser_version, report.parserVersion, "parser_version"],
    [row.started_at, report.startedAt, "started_at"],
    [row.finished_at, report.finishedAt, "finished_at"],
    [row.status, report.status, "status"],
    [row.reported_total, EXPECTED_API_COUNT, "reported_total"],
    [
      row.fetched_count,
      integerValue(report.audit.rawOpenapiPageResponseCount, "audit raw count"),
      "fetched_count",
    ],
    [
      row.unique_count,
      integerValue(persistence.observationCount, "persistence observation count"),
      "unique_count",
    ],
    [row.new_count, integerValue(persistence.newCount, "persistence new count"), "new_count"],
    [
      row.changed_count,
      integerValue(persistence.changedCount, "persistence changed count"),
      "changed_count",
    ],
    [
      row.missing_count,
      integerValue(persistence.missingCount, "persistence missing count"),
      "missing_count",
    ],
    [row.fatal_error_count, 0, "fatal_error_count"],
    [row.artifact_sha256, rawAggregate, "artifact_sha256"],
  ];
  for (const [actual, expected, label] of exactPairs) {
    if (actual !== expected) throw new Error(`crawl_run ${label} does not match report`);
  }
  if (canonicalJson(parsedNotes) !== canonicalJson(expectedNotes)) {
    throw new Error("crawl_run notes do not match immutable report");
  }

  const crawlRun: DataGoFinalizationCrawlRunEvidence = {
    run_id: report.runId,
    epoch_id: report.epochId,
    source_id: SOURCE_ID,
    mode: "FULL",
    collector_version: report.collectorVersion,
    parser_version: report.parserVersion,
    started_at: report.startedAt,
    finished_at: report.finishedAt,
    status: report.status,
    reported_total: EXPECTED_API_COUNT,
    fetched_count: Number(row.fetched_count),
    unique_count: Number(row.unique_count),
    new_count: Number(row.new_count),
    changed_count: Number(row.changed_count),
    missing_count: Number(row.missing_count),
    fatal_error_count: 0,
    artifact_sha256: rawAggregate,
    notes_sha256: sha256(notes),
  };

  const rows = database
    .prepare(
      `SELECT metric_name, reported_value, observed_value, delta, status,
              reason, evidence_json, last_run_id, updated_at
       FROM count_reconciliation
       WHERE epoch_id = ? AND source_id = ?`,
    )
    .all(report.epochId, SOURCE_ID) as unknown as JsonObject[];
  const expectedNames = new Set<string>(RECONCILIATION_METRICS);
  const selected = rows.filter((item) => expectedNames.has(String(item.metric_name)));
  if (
    rows.length !== RECONCILIATION_METRICS.length ||
    selected.length !== RECONCILIATION_METRICS.length ||
    new Set(selected.map((item) => item.metric_name)).size !== RECONCILIATION_METRICS.length
  ) {
    throw new Error("terminal reconciliation metric set is not exact");
  }
  const byName = new Map(selected.map((item) => [String(item.metric_name), item]));
  const reconciliations = RECONCILIATION_METRICS.map((metricName) => {
    const item = byName.get(metricName);
    if (item === undefined) throw new Error(`reconciliation ${metricName} is missing`);
    const { reported, observed } = expectedReportedObserved(report, metricName);
    const delta = observed - reported;
    const status = report.status === "COMPLETE" && delta === 0 ? "RESOLVED" : "OPEN";
    const expectedEvidence = JSON.stringify([
      {
        run_id: report.runId,
        report_path: reportRelativePath,
        collector_status: report.status,
      },
    ]);
    const expectedReason = expectedReconciliationReason(metricName);
    const exact: Array<[unknown, unknown, string]> = [
      [item.reported_value, reported, "reported_value"],
      [item.observed_value, observed, "observed_value"],
      [item.delta, delta, "delta"],
      [item.status, status, "status"],
      [item.last_run_id, report.runId, "last_run_id"],
      [item.updated_at, report.finishedAt, "updated_at"],
      [item.evidence_json, expectedEvidence, "evidence_json"],
      [item.reason, expectedReason, "reason"],
    ];
    for (const [actual, expected, label] of exact) {
      if (actual !== expected) {
        throw new Error(`reconciliation ${metricName}.${label} does not match report`);
      }
    }
    return {
      metric_name: metricName,
      reported_value: reported,
      observed_value: observed,
      delta,
      status,
      last_run_id: report.runId,
      updated_at: report.finishedAt,
      reason_sha256: sha256(expectedReason),
      evidence_json_sha256: sha256(expectedEvidence),
    } satisfies DataGoFinalizationReconciliationEvidence;
  }).sort((left, right) => left.metric_name.localeCompare(right.metric_name));
  const terminalState = { crawl_run: crawlRun, reconciliations };
  return {
    ...terminalState,
    terminal_state_sha256: sha256(canonicalJson(terminalState)),
  };
}

function validateArtifactMetadataAgainstReport(
  descriptors: readonly DataGoFinalizationArtifactDescriptor[],
  report: ParsedReport,
): void {
  if (
    !Array.isArray(report.rawEvidence.close_failures) ||
    report.rawEvidence.close_failures.length !== 0
  ) {
    throw new Error("terminal successful report contains raw evidence close failures");
  }
  const byId = new Map(descriptors.map((descriptor) => [descriptor.artifact_id, descriptor]));
  const normalized = byId.get("normalized-contract-snapshot")!;
  const portable = byId.get("portable-contract-jsonl")!;
  if (
    report.normalized.sha256 !== normalized.sha256 ||
    report.normalized.byte_length !== normalized.byte_length
  ) {
    throw new Error("normalized snapshot descriptor does not match report metadata");
  }
  if (
    report.portable.sha256 !== portable.sha256 ||
    report.portable.byte_length !== portable.byte_length
  ) {
    throw new Error("portable export descriptor does not match report metadata");
  }
  for (const field of [
    "observation_count",
    "payload_aggregate_sha256",
    "observation_aggregate_sha256",
  ] as const) {
    if (report.portable[field] !== report.normalized[field]) {
      throw new Error(`portable export ${field} does not reconcile with snapshot`);
    }
  }
  const raw = report.rawEvidence.artifacts as unknown[];
  const rawDigests: string[] = [];
  for (const [index, item] of raw.entries()) {
    if (!isObject(item)) throw new Error(`raw artifact ${index} is malformed`);
    const id = rawArtifactId(String(item.localPath));
    integerValue(item.rowCount, `raw artifact ${id}.rowCount`);
    const descriptor = byId.get(id)!;
    if (
      item.sha256 !== descriptor.sha256 ||
      item.byteLength !== descriptor.byte_length
    ) {
      throw new Error(`raw evidence descriptor ${id} does not match report metadata`);
    }
    rawDigests.push(descriptor.sha256);
  }
  const aggregate = sha256(rawDigests.sort().join("\n"));
  if (report.rawEvidence.aggregate_sha256 !== aggregate) {
    throw new Error("raw evidence aggregate does not match artifact descriptors");
  }
}

function journalBodyIntegrity(journal: Readonly<DataGoContractPublishJournal>): string {
  const { integrity: _integrity, ...body } = journal;
  return sha256(canonicalJson(body));
}

function publicationEvidence(
  root: string,
  report: ParsedReport,
  descriptors: readonly DataGoFinalizationArtifactDescriptor[],
  journal: Readonly<DataGoContractPublishJournal> | undefined,
): DataGoApiContractFinalizationReceiptBody["publication"] {
  if (report.status === "PARTIAL") {
    if (journal !== undefined) throw new Error("PARTIAL receipt cannot claim a publish journal");
    if (report.registry.stable_path !== null) {
      throw new Error("PARTIAL report cannot claim a stable registry path");
    }
    return {
      kind: "TERMINAL_PARTIAL",
      journal_id: null,
      journal_integrity_sha256: null,
      journal_phase: null,
      stable_target: null,
    };
  }
  if (journal === undefined) throw new Error("COMPLETE receipt requires its verified journal");
  if (
    journal.phase !== "DATABASE_FINALIZED" ||
    journal.expected_database_status !== "COMPLETE" ||
    journal.source_id !== SOURCE_ID ||
    journal.epoch_id !== report.epochId ||
    journal.run_id !== report.runId
  ) {
    throw new Error("COMPLETE journal is not database-finalized for this run");
  }
  const computedIntegrity = journalBodyIntegrity(journal);
  if (
    journal.integrity.algorithm !== "SHA-256" ||
    journal.integrity.canonical_body_sha256 !== computedIntegrity
  ) {
    throw new Error("COMPLETE journal integrity does not verify");
  }
  const journalById = new Map(journal.artifacts.map((artifact) => [artifact.artifact_id, artifact]));
  if (
    journal.artifacts.length !== descriptors.length ||
    new Set(journal.artifacts.map((artifact) => artifact.artifact_id)).size !== descriptors.length
  ) {
    throw new Error("COMPLETE journal artifact set is not exact");
  }
  for (const descriptor of descriptors) {
    const artifact = journalById.get(descriptor.artifact_id);
    if (
      artifact === undefined ||
      artifact.path !== descriptor.path ||
      artifact.byte_length !== descriptor.byte_length ||
      artifact.sha256 !== descriptor.sha256
    ) {
      throw new Error(`COMPLETE journal artifact ${descriptor.artifact_id} mismatch`);
    }
  }
  const stablePath = normalizedRelativePath(
    report.registry.stable_path,
    "report.registry.stable_path",
  );
  if (journal.stable_publish.target_path !== stablePath) {
    throw new Error("COMPLETE journal stable target does not match report");
  }
  const stableDigest = streamDataGoFinalizationArtifactDigest(root, stablePath);
  if (
    stableDigest.byte_length !== journal.stable_publish.byte_length ||
    stableDigest.sha256 !== journal.stable_publish.sha256
  ) {
    throw new Error("COMPLETE stable target does not match database-finalized journal");
  }
  return {
    kind: "JOURNALED_COMPLETE",
    journal_id: sha256Value(journal.journal_id, "journal.journal_id"),
    journal_integrity_sha256: computedIntegrity,
    journal_phase: "DATABASE_FINALIZED",
    stable_target: {
      path: stablePath,
      byte_length: stableDigest.byte_length,
      sha256: stableDigest.sha256,
    },
  };
}

function fsyncDirectory(path: string): void {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, fsConstants.O_RDONLY);
    fsyncSync(descriptor);
  } catch (error) {
    const code = isObject(error) && typeof error.code === "string" ? error.code : "";
    if (
      process.platform !== "win32" ||
      !["EACCES", "EBADF", "EINVAL", "EISDIR", "ENOTSUP", "EPERM"].includes(code)
    ) {
      throw error;
    }
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function atomicWrite(path: string, bytes: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = resolve(
    dirname(path),
    `.${path.slice(path.lastIndexOf(sep) + 1)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      temporary,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporary, path);
    fsyncDirectory(dirname(path));
  } catch (error) {
    if (descriptor !== null) closeSync(descriptor);
    if (existsSync(temporary)) unlinkSync(temporary);
    throw error;
  }
}

function envelope(
  body: DataGoApiContractFinalizationReceiptBody,
): DataGoApiContractFinalizationReceipt {
  return {
    ...body,
    integrity: {
      algorithm: "SHA-256",
      canonical_body_sha256: sha256(canonicalJson(body)),
    },
  };
}

export function writeDataGoApiContractFinalizationReceipt(
  options: WriteDataGoApiContractFinalizationReceiptOptions,
): DataGoApiContractFinalizationReceipt {
  const root = resolve(options.repositoryRoot);
  const realRoot = realpathSync.native(root);
  const reportAbsolutePath = resolve(root, options.reportPath);
  const reportRelativePath = relativePath(root, reportAbsolutePath, "report path");
  const receiptAbsolutePath = resolve(root, options.receiptPath);
  relativePath(root, receiptAbsolutePath, "receipt path");
  if (receiptAbsolutePath === reportAbsolutePath) {
    throw new Error("receipt path cannot alias report path");
  }
  assertRegularFileInsideRoot(root, reportAbsolutePath, "run report");
  const report = parseReport(parseJsonFile(reportAbsolutePath, "run report"));
  const artifactInputs = buildExpectedArtifacts(root, reportRelativePath, report);
  const artifacts = artifactInputs.map((artifact) => {
    flushDataGoFinalizationArtifact(root, artifact.path);
    const digest = streamDataGoFinalizationArtifactDigest(root, artifact.path);
    return { ...artifact, ...digest } satisfies DataGoFinalizationArtifactDescriptor;
  });
  validateArtifactMetadataAgainstReport(artifacts, report);
  const database = databaseEvidence(
    options.database,
    report,
    reportRelativePath,
  );
  const publication = publicationEvidence(root, report, artifacts, options.journal);
  const body: DataGoApiContractFinalizationReceiptBody = {
    schema_version: DATA_GO_API_CONTRACT_FINALIZATION_RECEIPT_SCHEMA,
    source_id: SOURCE_ID,
    epoch_id: report.epochId,
    run_id: report.runId,
    run_status: report.status,
    mode: "FULL",
    max_apis: report.maxApis,
    collector_version: report.collectorVersion,
    parser_version: report.parserVersion,
    finalized_at: report.finishedAt,
    report_path: reportRelativePath,
    artifacts,
    artifact_set_sha256: sha256(canonicalJson(artifacts)),
    database,
    publication,
  };
  const receipt = envelope(body);
  const bytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  if (existsSync(receiptAbsolutePath)) {
    const existing = readDataGoApiContractFinalizationReceipt(root, receiptAbsolutePath);
    if (canonicalJson(existing) !== canonicalJson(receipt)) {
      throw new Error(`existing finalization receipt conflicts: ${receiptAbsolutePath}`);
    }
    return existing;
  }
  const parent = dirname(receiptAbsolutePath);
  mkdirSync(parent, { recursive: true });
  if (!pathWithin(realRoot, realpathSync.native(parent))) {
    throw new Error("receipt parent resolves outside repository root");
  }
  atomicWrite(receiptAbsolutePath, bytes);
  return readDataGoApiContractFinalizationReceipt(root, receiptAbsolutePath);
}

function parseArtifact(value: unknown, index: number): DataGoFinalizationArtifactDescriptor {
  if (!isObject(value)) throw new Error(`receipt.artifacts[${index}] is malformed`);
  exactKeys(
    value,
    ["artifact_id", "role", "path", "byte_length", "sha256"],
    `receipt.artifacts[${index}]`,
  );
  if (
    !DATA_GO_API_CONTRACT_RECEIPT_ARTIFACT_IDS.includes(value.artifact_id as ArtifactId)
  ) {
    throw new Error(`receipt.artifacts[${index}].artifact_id is unsupported`);
  }
  const artifactId = value.artifact_id as ArtifactId;
  const expectedRole = roleForArtifact(artifactId);
  if (value.role !== expectedRole) {
    throw new Error(`receipt artifact ${artifactId} role mismatch`);
  }
  return {
    artifact_id: artifactId,
    role: expectedRole,
    path: normalizedRelativePath(value.path, `receipt artifact ${artifactId}.path`),
    byte_length: integerValue(value.byte_length, `receipt artifact ${artifactId}.byte_length`),
    sha256: sha256Value(value.sha256, `receipt artifact ${artifactId}.sha256`),
  };
}

function parseCrawlRun(value: unknown): DataGoFinalizationCrawlRunEvidence {
  if (!isObject(value)) throw new Error("receipt.database.crawl_run is malformed");
  exactKeys(
    value,
    [
      "run_id", "epoch_id", "source_id", "mode", "collector_version",
      "parser_version", "started_at", "finished_at", "status", "reported_total",
      "fetched_count", "unique_count", "new_count", "changed_count", "missing_count",
      "fatal_error_count", "artifact_sha256", "notes_sha256",
    ],
    "receipt.database.crawl_run",
  );
  if (value.source_id !== SOURCE_ID || value.mode !== "FULL") {
    throw new Error("receipt crawl_run source/mode mismatch");
  }
  if (value.status !== "COMPLETE" && value.status !== "PARTIAL") {
    throw new Error("receipt crawl_run status is not terminal successful");
  }
  if (value.fatal_error_count !== 0) throw new Error("receipt crawl_run is fatal");
  return {
    run_id: stringValue(value.run_id, "receipt crawl_run.run_id"),
    epoch_id: stringValue(value.epoch_id, "receipt crawl_run.epoch_id"),
    source_id: SOURCE_ID,
    mode: "FULL",
    collector_version: stringValue(value.collector_version, "receipt collector_version"),
    parser_version: stringValue(value.parser_version, "receipt parser_version"),
    started_at: timestampValue(value.started_at, "receipt started_at"),
    finished_at: timestampValue(value.finished_at, "receipt finished_at"),
    status: value.status,
    reported_total: integerValue(value.reported_total, "receipt reported_total"),
    fetched_count: integerValue(value.fetched_count, "receipt fetched_count"),
    unique_count: integerValue(value.unique_count, "receipt unique_count"),
    new_count: integerValue(value.new_count, "receipt new_count"),
    changed_count: integerValue(value.changed_count, "receipt changed_count"),
    missing_count: integerValue(value.missing_count, "receipt missing_count"),
    fatal_error_count: 0,
    artifact_sha256: sha256Value(value.artifact_sha256, "receipt artifact_sha256"),
    notes_sha256: sha256Value(value.notes_sha256, "receipt notes_sha256"),
  };
}

function parseReconciliation(
  value: unknown,
  index: number,
): DataGoFinalizationReconciliationEvidence {
  if (!isObject(value)) throw new Error(`receipt reconciliation ${index} is malformed`);
  exactKeys(
    value,
    [
      "metric_name", "reported_value", "observed_value", "delta", "status",
      "last_run_id", "updated_at", "reason_sha256", "evidence_json_sha256",
    ],
    `receipt reconciliation ${index}`,
  );
  if (!RECONCILIATION_METRICS.includes(value.metric_name as typeof RECONCILIATION_METRICS[number])) {
    throw new Error(`receipt reconciliation ${index} metric unsupported`);
  }
  if (value.status !== "RESOLVED" && value.status !== "OPEN") {
    throw new Error(`receipt reconciliation ${index} status unsupported`);
  }
  if (!Number.isSafeInteger(value.delta)) {
    throw new Error(`receipt reconciliation ${index}.delta must be an integer`);
  }
  return {
    metric_name: value.metric_name as typeof RECONCILIATION_METRICS[number],
    reported_value: integerValue(value.reported_value, `receipt reconciliation ${index}.reported`),
    observed_value: integerValue(value.observed_value, `receipt reconciliation ${index}.observed`),
    delta: Number(value.delta),
    status: value.status,
    last_run_id: stringValue(value.last_run_id, `receipt reconciliation ${index}.run_id`),
    updated_at: timestampValue(value.updated_at, `receipt reconciliation ${index}.updated_at`),
    reason_sha256: sha256Value(value.reason_sha256, `receipt reconciliation ${index}.reason_sha256`),
    evidence_json_sha256: sha256Value(
      value.evidence_json_sha256,
      `receipt reconciliation ${index}.evidence_json_sha256`,
    ),
  };
}

export function readDataGoApiContractFinalizationReceipt(
  repositoryRoot: string,
  receiptPath: string,
): DataGoApiContractFinalizationReceipt {
  const root = resolve(repositoryRoot);
  const absolutePath = resolve(root, receiptPath);
  relativePath(root, absolutePath, "receipt path");
  assertRegularFileInsideRoot(root, absolutePath, "finalization receipt");
  const parsed = parseJsonFile(absolutePath, "finalization receipt");
  exactKeys(
    parsed,
    [
      "schema_version", "source_id", "epoch_id", "run_id", "run_status", "mode",
      "max_apis", "collector_version", "parser_version", "finalized_at", "report_path",
      "artifacts", "artifact_set_sha256", "database", "publication", "integrity",
    ],
    "finalization receipt",
  );
  if (
    parsed.schema_version !== DATA_GO_API_CONTRACT_FINALIZATION_RECEIPT_SCHEMA ||
    parsed.source_id !== SOURCE_ID ||
    parsed.mode !== "FULL" ||
    (parsed.run_status !== "COMPLETE" && parsed.run_status !== "PARTIAL")
  ) {
    throw new Error("finalization receipt identity is unsupported");
  }
  if (!Array.isArray(parsed.artifacts)) throw new Error("receipt artifacts must be an array");
  const artifacts = parsed.artifacts.map(parseArtifact).sort((left, right) =>
    left.artifact_id.localeCompare(right.artifact_id)
  );
  if (
    artifacts.length !== DATA_GO_API_CONTRACT_RECEIPT_ARTIFACT_IDS.length ||
    new Set(artifacts.map((artifact) => artifact.artifact_id)).size !== artifacts.length ||
    new Set(artifacts.map((artifact) => artifact.path)).size !== artifacts.length
  ) {
    throw new Error("receipt artifact set is not exact");
  }
  const expectedIds = [...DATA_GO_API_CONTRACT_RECEIPT_ARTIFACT_IDS].sort();
  if (artifacts.some((artifact, index) => artifact.artifact_id !== expectedIds[index])) {
    throw new Error("receipt artifact IDs are incomplete");
  }
  if (!isObject(parsed.database)) throw new Error("receipt database evidence malformed");
  exactKeys(
    parsed.database,
    ["crawl_run", "reconciliations", "terminal_state_sha256"],
    "receipt database",
  );
  const crawlRun = parseCrawlRun(parsed.database.crawl_run);
  if (!Array.isArray(parsed.database.reconciliations)) {
    throw new Error("receipt reconciliations must be an array");
  }
  const reconciliations = parsed.database.reconciliations
    .map(parseReconciliation)
    .sort((left, right) => left.metric_name.localeCompare(right.metric_name));
  if (
    reconciliations.length !== RECONCILIATION_METRICS.length ||
    new Set(reconciliations.map((item) => item.metric_name)).size !== reconciliations.length
  ) {
    throw new Error("receipt reconciliation metric set is not exact");
  }
  const terminalState = { crawl_run: crawlRun, reconciliations };
  const terminalStateSha = sha256(canonicalJson(terminalState));
  if (parsed.database.terminal_state_sha256 !== terminalStateSha) {
    throw new Error("receipt terminal database state checksum mismatch");
  }
  if (!isObject(parsed.publication)) throw new Error("receipt publication malformed");
  exactKeys(
    parsed.publication,
    ["kind", "journal_id", "journal_integrity_sha256", "journal_phase", "stable_target"],
    "receipt publication",
  );
  let publication: DataGoApiContractFinalizationReceiptBody["publication"];
  if (parsed.run_status === "COMPLETE") {
    if (
      parsed.publication.kind !== "JOURNALED_COMPLETE" ||
      parsed.publication.journal_phase !== "DATABASE_FINALIZED" ||
      !isObject(parsed.publication.stable_target)
    ) {
      throw new Error("COMPLETE receipt lacks database-finalized journal proof");
    }
    exactKeys(
      parsed.publication.stable_target,
      ["path", "byte_length", "sha256"],
      "receipt stable target",
    );
    publication = {
      kind: "JOURNALED_COMPLETE",
      journal_id: sha256Value(parsed.publication.journal_id, "receipt journal_id"),
      journal_integrity_sha256: sha256Value(
        parsed.publication.journal_integrity_sha256,
        "receipt journal integrity",
      ),
      journal_phase: "DATABASE_FINALIZED",
      stable_target: {
        path: normalizedRelativePath(
          parsed.publication.stable_target.path,
          "receipt stable target path",
        ),
        byte_length: integerValue(
          parsed.publication.stable_target.byte_length,
          "receipt stable target size",
        ),
        sha256: sha256Value(
          parsed.publication.stable_target.sha256,
          "receipt stable target sha256",
        ),
      },
    };
  } else {
    if (
      parsed.publication.kind !== "TERMINAL_PARTIAL" ||
      parsed.publication.journal_id !== null ||
      parsed.publication.journal_integrity_sha256 !== null ||
      parsed.publication.journal_phase !== null ||
      parsed.publication.stable_target !== null
    ) {
      throw new Error("PARTIAL receipt claims invalid publication proof");
    }
    publication = {
      kind: "TERMINAL_PARTIAL",
      journal_id: null,
      journal_integrity_sha256: null,
      journal_phase: null,
      stable_target: null,
    };
  }
  if (!isObject(parsed.integrity)) throw new Error("receipt integrity malformed");
  exactKeys(parsed.integrity, ["algorithm", "canonical_body_sha256"], "receipt integrity");
  if (parsed.integrity.algorithm !== "SHA-256") throw new Error("receipt integrity algorithm invalid");
  const body: DataGoApiContractFinalizationReceiptBody = {
    schema_version: DATA_GO_API_CONTRACT_FINALIZATION_RECEIPT_SCHEMA,
    source_id: SOURCE_ID,
    epoch_id: stringValue(parsed.epoch_id, "receipt epoch_id"),
    run_id: stringValue(parsed.run_id, "receipt run_id"),
    run_status: parsed.run_status,
    mode: "FULL",
    max_apis: nullablePositiveInteger(parsed.max_apis, "receipt max_apis"),
    collector_version: stringValue(parsed.collector_version, "receipt collector_version"),
    parser_version: stringValue(parsed.parser_version, "receipt parser_version"),
    finalized_at: timestampValue(parsed.finalized_at, "receipt finalized_at"),
    report_path: normalizedRelativePath(parsed.report_path, "receipt report_path"),
    artifacts,
    artifact_set_sha256: sha256Value(parsed.artifact_set_sha256, "receipt artifact_set_sha256"),
    database: {
      ...terminalState,
      terminal_state_sha256: terminalStateSha,
    },
    publication,
  };
  if (body.artifact_set_sha256 !== sha256(canonicalJson(artifacts))) {
    throw new Error("receipt artifact set checksum mismatch");
  }
  if (
    body.run_id !== crawlRun.run_id ||
    body.epoch_id !== crawlRun.epoch_id ||
    body.source_id !== crawlRun.source_id ||
    body.run_status !== crawlRun.status ||
    body.collector_version !== crawlRun.collector_version ||
    body.parser_version !== crawlRun.parser_version ||
    body.finalized_at !== crawlRun.finished_at ||
    body.report_path !== artifacts.find((item) => item.artifact_id === "report")?.path ||
    reconciliations.some(
      (item) => item.last_run_id !== body.run_id || item.updated_at !== body.finalized_at,
    )
  ) {
    throw new Error("receipt run/database/artifact identity mismatch");
  }
  const integrity = sha256Value(
    parsed.integrity.canonical_body_sha256,
    "receipt integrity sha256",
  );
  if (integrity !== sha256(canonicalJson(body))) {
    throw new Error("receipt canonical body checksum mismatch");
  }
  return {
    ...body,
    integrity: { algorithm: "SHA-256", canonical_body_sha256: integrity },
  };
}

function validateReceiptEvidenceAgainstReport(
  repositoryRoot: string,
  receipt: Readonly<DataGoApiContractFinalizationReceipt>,
): void {
  const reportDescriptor = receipt.artifacts.find(
    (artifact) => artifact.artifact_id === "report",
  );
  if (reportDescriptor === undefined || reportDescriptor.path !== receipt.report_path) {
    throw new Error(`FINALIZATION_RECEIPT_REPORT_DESCRIPTOR_INVALID:${receipt.run_id}`);
  }
  const reportAbsolutePath = containedPath(
    resolve(repositoryRoot),
    receipt.report_path,
    "receipt report path",
  );
  const report = parseReport(parseJsonFile(reportAbsolutePath, "receipt run report"));
  if (
    report.runId !== receipt.run_id ||
    report.epochId !== receipt.epoch_id ||
    report.status !== receipt.run_status ||
    report.collectorVersion !== receipt.collector_version ||
    report.parserVersion !== receipt.parser_version ||
    report.finishedAt !== receipt.finalized_at ||
    report.maxApis !== receipt.max_apis
  ) {
    throw new Error(`FINALIZATION_RECEIPT_REPORT_IDENTITY_MISMATCH:${receipt.run_id}`);
  }
  const expectedArtifacts = buildExpectedArtifacts(
    resolve(repositoryRoot),
    receipt.report_path,
    report,
  );
  const receiptById = new Map(
    receipt.artifacts.map((artifact) => [artifact.artifact_id, artifact]),
  );
  for (const expected of expectedArtifacts) {
    const artifact = receiptById.get(expected.artifact_id);
    if (
      artifact === undefined ||
      artifact.role !== expected.role ||
      artifact.path !== expected.path
    ) {
      throw new Error(
        `FINALIZATION_RECEIPT_ARTIFACT_IDENTITY_MISMATCH:${receipt.run_id}:${expected.artifact_id}`,
      );
    }
  }
  validateArtifactMetadataAgainstReport(receipt.artifacts, report);

  const registryDescriptor = receiptById.get("run-registry");
  if (registryDescriptor === undefined) {
    throw new Error(`FINALIZATION_RECEIPT_RUN_REGISTRY_MISSING:${receipt.run_id}`);
  }
  const registry = parseJsonFile(
    containedPath(resolve(repositoryRoot), registryDescriptor.path, "run registry path"),
    "run registry",
  );
  if (
    registry.source_id !== SOURCE_ID ||
    registry.run_id !== receipt.run_id ||
    registry.status !== receipt.run_status ||
    canonicalJson(registry.metadata_parent) !== canonicalJson(report.value.metadata_parent) ||
    canonicalJson(registry.normalized_contract_snapshot) !== canonicalJson(report.normalized) ||
    canonicalJson(registry.portable_contract_export) !== canonicalJson(report.portable) ||
    canonicalJson(registry.audit) !== canonicalJson(report.audit)
  ) {
    throw new Error(`FINALIZATION_RECEIPT_RUN_REGISTRY_MISMATCH:${receipt.run_id}`);
  }

  const rawAggregate = sha256Value(
    report.rawEvidence.aggregate_sha256,
    "report raw aggregate",
  );
  const persistence = report.persistence;
  const crawlRun = receipt.database.crawl_run;
  const expectedNotes = exactExpectedNotes(report, receipt.report_path);
  const crawlPairs: Array<[unknown, unknown]> = [
    [crawlRun.run_id, report.runId],
    [crawlRun.epoch_id, report.epochId],
    [crawlRun.source_id, SOURCE_ID],
    [crawlRun.mode, "FULL"],
    [crawlRun.collector_version, report.collectorVersion],
    [crawlRun.parser_version, report.parserVersion],
    [crawlRun.started_at, report.startedAt],
    [crawlRun.finished_at, report.finishedAt],
    [crawlRun.status, report.status],
    [crawlRun.reported_total, EXPECTED_API_COUNT],
    [
      crawlRun.fetched_count,
      integerValue(report.audit.rawOpenapiPageResponseCount, "audit raw response count"),
    ],
    [
      crawlRun.unique_count,
      integerValue(persistence.observationCount, "persistence observation count"),
    ],
    [crawlRun.new_count, integerValue(persistence.newCount, "persistence new count")],
    [
      crawlRun.changed_count,
      integerValue(persistence.changedCount, "persistence changed count"),
    ],
    [
      crawlRun.missing_count,
      integerValue(persistence.missingCount, "persistence missing count"),
    ],
    [crawlRun.fatal_error_count, 0],
    [crawlRun.artifact_sha256, rawAggregate],
    [crawlRun.notes_sha256, sha256(JSON.stringify(expectedNotes))],
  ];
  if (crawlPairs.some(([actual, expected]) => actual !== expected)) {
    throw new Error(`FINALIZATION_RECEIPT_DATABASE_EVIDENCE_MISMATCH:${receipt.run_id}`);
  }

  const reconciliationsByName = new Map(
    receipt.database.reconciliations.map((item) => [item.metric_name, item]),
  );
  for (const metricName of RECONCILIATION_METRICS) {
    const item = reconciliationsByName.get(metricName);
    if (item === undefined) {
      throw new Error(`FINALIZATION_RECEIPT_RECONCILIATION_MISSING:${receipt.run_id}:${metricName}`);
    }
    const { reported, observed } = expectedReportedObserved(report, metricName);
    const delta = observed - reported;
    const status = report.status === "COMPLETE" && delta === 0 ? "RESOLVED" : "OPEN";
    const evidence = JSON.stringify([
      {
        run_id: report.runId,
        report_path: receipt.report_path,
        collector_status: report.status,
      },
    ]);
    if (
      item.reported_value !== reported ||
      item.observed_value !== observed ||
      item.delta !== delta ||
      item.status !== status ||
      item.last_run_id !== report.runId ||
      item.updated_at !== report.finishedAt ||
      item.reason_sha256 !== sha256(expectedReconciliationReason(metricName)) ||
      item.evidence_json_sha256 !== sha256(evidence)
    ) {
      throw new Error(
        `FINALIZATION_RECEIPT_RECONCILIATION_MISMATCH:${receipt.run_id}:${metricName}`,
      );
    }
  }
  if (report.status === "COMPLETE") {
    if (
      receipt.publication.kind !== "JOURNALED_COMPLETE" ||
      receipt.publication.stable_target.path !== report.registry.stable_path
    ) {
      throw new Error(`FINALIZATION_RECEIPT_PUBLICATION_MISMATCH:${receipt.run_id}`);
    }
  } else if (
    receipt.publication.kind !== "TERMINAL_PARTIAL" ||
    report.registry.stable_path !== null
  ) {
    throw new Error(`FINALIZATION_RECEIPT_PARTIAL_PUBLICATION_INVALID:${receipt.run_id}`);
  }
}

/** Re-hashes every immutable run artifact with bounded memory. */
export function verifyDataGoApiContractFinalizationReceiptArtifacts(
  repositoryRoot: string,
  receipt: Readonly<DataGoApiContractFinalizationReceipt>,
): void {
  for (const artifact of receipt.artifacts) {
    const digest = streamDataGoFinalizationArtifactDigest(repositoryRoot, artifact.path);
    if (
      digest.byte_length !== artifact.byte_length ||
      digest.sha256 !== artifact.sha256
    ) {
      throw new Error(`FINALIZATION_RECEIPT_ARTIFACT_MISMATCH:${receipt.run_id}:${artifact.artifact_id}`);
    }
  }
  // The stable pointer is intentionally not re-hashed here: later COMPLETE
  // runs legitimately replace it. Its exact bytes were verified while the
  // DATABASE_FINALIZED journal still existed and are sealed in this receipt.
  validateReceiptEvidenceAgainstReport(repositoryRoot, receipt);
}
