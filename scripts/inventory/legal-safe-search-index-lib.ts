import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  LEGAL_POLICY_VERSION,
  sanitizePublicText,
} from "../../src/legal-compliance.js";
import {
  SNAPSHOT_VERSION,
  canonicalJson,
  type CanonicalRecordKind,
} from "./canonical-metadata-snapshot-lib.js";
import {
  LEGAL_SAFE_ATTESTATION_VERSION,
  LEGAL_SAFE_SNAPSHOT_VERSION,
  type LegalSafeSnapshotAttestation,
  type LegalSafeSnapshotManifest,
  type LegalSafeSnapshotRecord,
} from "./legal-safe-snapshot-lib.js";
import { LEGAL_RIGHTS_APPROVAL_VERSION } from "./legal-rights-approval-lib.js";
import { LEGAL_RIGHTS_DECISION_VERSION } from "./legal-rights-decision-version.js";
import { SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION } from "./source-collection-authorization-lib.js";

export const LEGAL_SAFE_SEARCH_INDEX_VERSION =
  "legal-safe-search-index-v1" as const;
export const LEGAL_SAFE_RUNTIME_INDEX_VERSION =
  "canonical-search-index-v1" as const;

const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_JSONL_LINE_BYTES = 4 * 1024 * 1024;
const RECORD_KINDS = [
  "access_unit",
  "dataset",
  "non_data",
  "operation",
  "relation",
] as const satisfies readonly CanonicalRecordKind[];
const RECORD_KIND_SET = new Set<string>(RECORD_KINDS);
const LICENSE_CODES = new Set([
  "KOGL_0",
  "KOGL_1",
  "KOGL_2",
  "KOGL_3",
  "KOGL_4",
  "CUSTOM",
  "NOT_APPLICABLE",
]);
const RIGHTS_STATUSES = new Set(["VERIFIED_OPEN", "VERIFIED_CONDITIONAL"]);
const REDISTRIBUTION_SCOPES = new Set([
  "METADATA_ONLY",
  "METADATA_AND_SCHEMA",
  "DATA_AND_DERIVATIVES",
]);
const PERSONAL_DATA_STATUSES = new Set([
  "NONE_EVIDENCED",
  "REDACTED",
  "NOT_APPLICABLE",
]);
const EXPECTED_GUARANTEES = [
  "NO_SOURCE_DESCRIPTION_COPIED",
  "NO_RAW_LICENSE_COPIED",
  "NO_RAW_TERMS_COPIED",
  "CONTROLLED_OBLIGATION_CODES_ONLY",
  "POTENTIAL_PII_FIELDS_SUPPRESS_WHOLE_RECORD",
] as const;
const SAFE_OBLIGATION_CODES = new Set([
  "ATTRIBUTION_REQUIRED",
  "LINK_ONLY",
  "NON_COMMERCIAL_USE_ONLY",
  "NOTICE_RETENTION_REQUIRED",
  "NO_DERIVATIVE_WORKS",
  "PROVIDER_APPROVAL_REQUIRED",
  "SHARE_ALIKE_REQUIRED",
]);
const REQUIRED_KOGL_OBLIGATIONS: Readonly<Record<string, readonly string[]>> = {
  KOGL_1: ["ATTRIBUTION_REQUIRED"],
  KOGL_2: ["ATTRIBUTION_REQUIRED", "NON_COMMERCIAL_USE_ONLY"],
  KOGL_3: ["ATTRIBUTION_REQUIRED", "NO_DERIVATIVE_WORKS"],
  KOGL_4: [
    "ATTRIBUTION_REQUIRED",
    "NON_COMMERCIAL_USE_ONLY",
    "NO_DERIVATIVE_WORKS",
  ],
};
const COMMON_SUMMARY_KEYS = [
  "source_snapshot_version",
  "source_epoch_id",
  "cutoff_at",
  "evaluated_at",
  "legal_valid_until",
  "source_content_sha256",
  "source_manifest_sha256",
  "legal_policy_version",
  "legal_contact_uri",
  "legal_rights_decision_version",
  "legal_rights_approval_version",
  "legal_rights_approval_policy_version",
  "legal_rights_approval_keyring_sha256",
  "legal_rights_required_independent_approvals",
  "legal_rights_approved_emitted_record_count",
  "source_collection_authorization_decision_version",
  "source_collection_authorization_approval_policy_version",
  "source_collection_authorization_approval_keyring_sha256",
  "source_collection_authorization_required_independent_approvals",
  "source_collection_authorization_evaluated_source_count",
  "source_collection_authorization_verified_source_count",
  "source_collection_authorization_emitted_source_count",
  "source_collection_authorization_emitted_record_count",
  "legal_state_sha256",
  "input_count",
  "emitted",
  "suppressed_unknown",
  "suppressed_restricted",
  "suppressed_personal",
  "suppressed_stale_or_invalid",
  "suppressed_other",
  "output_sha256",
  "output_bytes",
  "output_count",
  "reconciliation_valid",
] as const;
const FORBIDDEN_KEYS = new Set([
  "raw_description",
  "source_description",
  "description_raw",
  "raw_license",
  "license_text",
  "raw_terms",
  "terms_text",
  "selected_text",
  "terms_html",
  "local_path",
  "file_path",
  "source_path",
  "evidence_path",
  "artifact_path",
  "absolute_path",
  "relative_path",
  "credential",
  "credentials",
  "auth_env_var",
  "authentication_environment_variable",
  "api_key",
  "service_key",
  "access_token",
  "client_secret",
  "password",
]);

type JsonObject = Record<string, unknown>;

interface CanonicalRuntimeManifest {
  snapshot_version: typeof LEGAL_SAFE_SNAPSHOT_VERSION;
  epoch_id: string;
  cutoff_at: string;
  content_sha256: string;
  summary_sha256: string;
  raw_observation_count: number;
  emitted_record_count: number;
  record_kind_counts: Record<CanonicalRecordKind, number>;
  data_access_unit_count_before_dedup: number;
  data_access_unit_count_after_dedup: number;
  logical_dataset_count_before_dedup: number;
  logical_dataset_count_after_dedup: number;
  alias_collapsed_count: 0;
  blocker_count: 0;
  metadata_gap_record_count: 0;
}

interface LegalGateMetadata {
  policy_version: typeof LEGAL_POLICY_VERSION;
  status: "PASS";
  snapshot_content_sha256: string;
  output_content_sha256: string;
  assessment_mode: LegalSafeSnapshotAttestation["assessment_mode"];
  artifact_projection_mode: LegalSafeSnapshotAttestation["projection_mode"];
  public_record_count: number;
  assessed_record_count: number;
  legal_attestation_sha256: string;
  legal_attestation_file_sha256: string;
  safe_manifest_sha256: string;
  safe_manifest_summary_sha256: string;
  legal_state_sha256: string;
  legal_valid_until: string | null;
  takedown_denylist_binding_sha256: string;
  legal_contact_uri: string;
  binding_sha256: string;
}

export interface BuildLegalSafeSearchIndexOptions {
  safeJsonlPath: string;
  safeManifestPath: string;
  safeAttestationPath: string;
  takedownDenylistBindingSha256: string;
  outputDatabasePath: string;
  outputManifestPath: string;
}

export interface LegalSafeSearchIndexManifest {
  index_version: typeof LEGAL_SAFE_SEARCH_INDEX_VERSION;
  runtime_index_version: typeof LEGAL_SAFE_RUNTIME_INDEX_VERSION;
  safe_snapshot_version: typeof LEGAL_SAFE_SNAPSHOT_VERSION;
  source_snapshot_version: typeof SNAPSHOT_VERSION;
  epoch_id: string;
  cutoff_at: string;
  evaluated_at: string;
  legal_valid_until: string | null;
  legal_policy_version: typeof LEGAL_POLICY_VERSION;
  legal_contact_uri: string;
  assessment_mode: LegalSafeSnapshotAttestation["assessment_mode"];
  projection_mode: LegalSafeSnapshotAttestation["projection_mode"];
  safe_content_sha256: string;
  safe_content_bytes: number;
  safe_manifest_file_sha256: string;
  safe_manifest_summary_sha256: string;
  safe_attestation_file_sha256: string;
  safe_attestation_sha256: string;
  legal_state_sha256: string;
  takedown_denylist_binding_sha256: string;
  legal_gate_binding_sha256: string;
  record_count: number;
  dataset_count: number;
  access_unit_count: number;
  operation_count: number;
  relation_count: number;
  non_data_count: number;
  source_count: number;
  sources_with_records: number;
  join_key_count: number;
  alias_count: 0;
  exact_alias_count: 0;
  assessment_count: number;
  sqlite_byte_length: number;
  sqlite_sha256: string;
  summary_sha256: string;
}

interface VerifiedSafeInputs {
  jsonlPath: string;
  manifestPath: string;
  attestationPath: string;
  manifest: LegalSafeSnapshotManifest;
  attestation: LegalSafeSnapshotAttestation;
  manifestFileSha256: string;
  attestationFileSha256: string;
}

interface SourceProjection {
  source_id: string;
  name: string;
  official_owner: string;
  base_url: string;
  enumeration_url: string | null;
}

interface InputSummary {
  recordKindCounts: Record<CanonicalRecordKind, number>;
  recordCount: number;
  joinKeyCount: number;
  sources: SourceProjection[];
}

interface StagedFile {
  target: string;
  temporary: string;
  backup: string;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function sha256File(path: string): string {
  const digest = createHash("sha256");
  const descriptor = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) return digest.digest("hex");
      digest.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(descriptor);
  }
}

function assertExactKeys(
  value: JsonObject,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort(compareText);
  const wanted = [...expected].sort(compareText);
  if (canonicalJson(actual) !== canonicalJson(wanted)) {
    throw new Error(`${label} has unexpected or missing fields`);
  }
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return value as number;
}

function requiredString(value: unknown, label: string, maximum = 16_384): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximum ||
    value.normalize("NFKC").trim() !== value
  ) {
    throw new Error(`${label} must be a stable non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, label: string): string | null {
  if (value === null) return null;
  return requiredString(value, label);
}

function canonicalTimestamp(value: unknown, label: string): string {
  const text = requiredString(value, label, 64);
  const parsed = new Date(text);
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString() !== text) {
    throw new Error(`${label} must be a canonical UTC ISO timestamp`);
  }
  return text;
}

function sha256Value(value: unknown, label: string): string {
  const text = requiredString(value, label, 64);
  if (!SHA256.test(text)) throw new Error(`${label} must be lowercase SHA-256`);
  return text;
}

function legalContactUri(value: unknown): string {
  const text = requiredString(value, "legal_contact_uri", 2048);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error("legal_contact_uri must be an https: or mailto: URI");
  }
  if (
    !["https:", "mailto:"].includes(parsed.protocol) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.protocol === "https:" && parsed.hostname === "") ||
    (parsed.protocol === "mailto:" && parsed.pathname.trim() === "")
  ) {
    throw new Error("legal_contact_uri must be an https: or mailto: URI");
  }
  return text;
}

function readCanonicalDocument(path: string, label: string): {
  value: JsonObject;
  fileSha256: string;
} {
  const bytes = readFileSync(path);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new Error(`${label} is not valid canonical UTF-8`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  if (!isObject(parsed) || text !== `${canonicalJson(parsed)}\n`) {
    throw new Error(`${label} must be one canonical JSON object plus LF`);
  }
  return { value: parsed, fileSha256: sha256(bytes) };
}

function validateCommonSummary(value: JsonObject, label: string): void {
  if (value.source_snapshot_version !== SNAPSHOT_VERSION) {
    throw new Error(`${label}.source_snapshot_version is invalid`);
  }
  requiredString(value.source_epoch_id, `${label}.source_epoch_id`);
  const cutoffAt = canonicalTimestamp(value.cutoff_at, `${label}.cutoff_at`);
  const evaluatedAt = canonicalTimestamp(value.evaluated_at, `${label}.evaluated_at`);
  if (Date.parse(evaluatedAt) < Date.parse(cutoffAt)) {
    throw new Error(`${label}.evaluated_at cannot precede cutoff_at`);
  }
  sha256Value(value.source_content_sha256, `${label}.source_content_sha256`);
  sha256Value(value.source_manifest_sha256, `${label}.source_manifest_sha256`);
  if (value.legal_policy_version !== LEGAL_POLICY_VERSION) {
    throw new Error(`${label}.legal_policy_version is invalid`);
  }
  legalContactUri(value.legal_contact_uri);
  if (
    value.legal_rights_decision_version !== LEGAL_RIGHTS_DECISION_VERSION ||
    value.legal_rights_approval_version !== LEGAL_RIGHTS_APPROVAL_VERSION ||
    value.legal_rights_approval_policy_version !== LEGAL_POLICY_VERSION
  ) {
    throw new Error(`${label} legal-rights approval contract is invalid`);
  }
  const rightsKeyringSha256 = sha256Value(
    value.legal_rights_approval_keyring_sha256,
    `${label}.legal_rights_approval_keyring_sha256`,
  );
  const requiredRightsApprovals = nonNegativeInteger(
    value.legal_rights_required_independent_approvals,
    `${label}.legal_rights_required_independent_approvals`,
  );
  if (requiredRightsApprovals < 2) {
    throw new Error(`${label} requires at least two independent rights approvals`);
  }
  if (
    value.source_collection_authorization_decision_version !==
      SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION ||
    value.source_collection_authorization_approval_policy_version !==
      LEGAL_POLICY_VERSION
  ) {
    throw new Error(`${label} source-collection authorization contract is invalid`);
  }
  const sourceApprovalKeyringSha256 = sha256Value(
    value.source_collection_authorization_approval_keyring_sha256,
    `${label}.source_collection_authorization_approval_keyring_sha256`,
  );
  const requiredSourceApprovals = nonNegativeInteger(
    value.source_collection_authorization_required_independent_approvals,
    `${label}.source_collection_authorization_required_independent_approvals`,
  );
  if (
    requiredSourceApprovals < 2 ||
    requiredSourceApprovals !== requiredRightsApprovals ||
    sourceApprovalKeyringSha256 !== rightsKeyringSha256
  ) {
    throw new Error(`${label} approval trust commitments are inconsistent`);
  }
  sha256Value(value.legal_state_sha256, `${label}.legal_state_sha256`);
  const inputCount = nonNegativeInteger(value.input_count, `${label}.input_count`);
  const emitted = nonNegativeInteger(value.emitted, `${label}.emitted`);
  const suppressed = [
    "suppressed_unknown",
    "suppressed_restricted",
    "suppressed_personal",
    "suppressed_stale_or_invalid",
    "suppressed_other",
  ].reduce(
    (sum, key) => sum + nonNegativeInteger(value[key], `${label}.${key}`),
    0,
  );
  const outputCount = nonNegativeInteger(value.output_count, `${label}.output_count`);
  const legalValidUntil = value.legal_valid_until === null
    ? null
    : canonicalTimestamp(
      value.legal_valid_until,
      `${label}.legal_valid_until`,
    );
  const approvedEmittedRecordCount = nonNegativeInteger(
    value.legal_rights_approved_emitted_record_count,
    `${label}.legal_rights_approved_emitted_record_count`,
  );
  const evaluatedSourceCount = nonNegativeInteger(
    value.source_collection_authorization_evaluated_source_count,
    `${label}.source_collection_authorization_evaluated_source_count`,
  );
  const verifiedSourceCount = nonNegativeInteger(
    value.source_collection_authorization_verified_source_count,
    `${label}.source_collection_authorization_verified_source_count`,
  );
  const emittedSourceCount = nonNegativeInteger(
    value.source_collection_authorization_emitted_source_count,
    `${label}.source_collection_authorization_emitted_source_count`,
  );
  const sourceAuthorizedEmittedRecordCount = nonNegativeInteger(
    value.source_collection_authorization_emitted_record_count,
    `${label}.source_collection_authorization_emitted_record_count`,
  );
  nonNegativeInteger(value.output_bytes, `${label}.output_bytes`);
  sha256Value(value.output_sha256, `${label}.output_sha256`);
  if (
    value.reconciliation_valid !== true ||
    (outputCount === 0) !== (legalValidUntil === null) ||
    (legalValidUntil !== null &&
      Date.parse(evaluatedAt) >= Date.parse(legalValidUntil)) ||
    emitted !== outputCount ||
    approvedEmittedRecordCount !== emitted ||
    sourceAuthorizedEmittedRecordCount !== emitted ||
    verifiedSourceCount > evaluatedSourceCount ||
    emittedSourceCount > verifiedSourceCount ||
    emittedSourceCount > sourceAuthorizedEmittedRecordCount ||
    (sourceAuthorizedEmittedRecordCount > 0 && emittedSourceCount === 0) ||
    inputCount !== emitted + suppressed
  ) {
    throw new Error(`${label} reconciliation invariant is invalid`);
  }
}

function pickedCommon(value: JsonObject): JsonObject {
  return Object.fromEntries(COMMON_SUMMARY_KEYS.map((key) => [key, value[key]]));
}

function verifySafeInputs(options: BuildLegalSafeSearchIndexOptions): VerifiedSafeInputs {
  const jsonlPath = resolve(options.safeJsonlPath);
  const manifestPath = resolve(options.safeManifestPath);
  const attestationPath = resolve(options.safeAttestationPath);
  const manifestDocument = readCanonicalDocument(manifestPath, "safe manifest");
  const manifestValue = manifestDocument.value;
  assertExactKeys(
    manifestValue,
    ["snapshot_version", ...COMMON_SUMMARY_KEYS, "attestation_sha256", "summary_sha256"],
    "safe manifest",
  );
  if (manifestValue.snapshot_version !== LEGAL_SAFE_SNAPSHOT_VERSION) {
    throw new Error("safe manifest snapshot_version is invalid");
  }
  validateCommonSummary(manifestValue, "safe manifest");
  const manifestAttestationSha256 = sha256Value(
    manifestValue.attestation_sha256,
    "safe manifest.attestation_sha256",
  );
  const manifestSummarySha256 = sha256Value(
    manifestValue.summary_sha256,
    "safe manifest.summary_sha256",
  );
  const { summary_sha256: _summarySha256, ...unsignedManifest } = manifestValue;
  if (sha256(canonicalJson(unsignedManifest)) !== manifestSummarySha256) {
    throw new Error("safe manifest summary hash mismatch");
  }

  const attestationDocument = readCanonicalDocument(
    attestationPath,
    "safe attestation",
  );
  const attestationValue = attestationDocument.value;
  assertExactKeys(
    attestationValue,
    [
      "attestation_version",
      "status",
      "assessment_mode",
      "projection_mode",
      "guarantees",
      ...COMMON_SUMMARY_KEYS,
      "attestation_sha256",
    ],
    "safe attestation",
  );
  if (
    attestationValue.attestation_version !== LEGAL_SAFE_ATTESTATION_VERSION ||
    attestationValue.status !== "PASS" ||
    attestationValue.assessment_mode !==
      "PER_OBSERVATION_PAYLOAD_HASH_EXACT_V1" ||
    attestationValue.projection_mode !==
      "RIGHTS_FILTERED_RECONSTRUCTED_METADATA_V1" ||
    canonicalJson(attestationValue.guarantees) !== canonicalJson(EXPECTED_GUARANTEES)
  ) {
    throw new Error("safe attestation is not the required per-record PASS attestation");
  }
  validateCommonSummary(attestationValue, "safe attestation");
  if (
    canonicalJson(pickedCommon(manifestValue)) !==
    canonicalJson(pickedCommon(attestationValue))
  ) {
    throw new Error("safe manifest and attestation common summaries differ");
  }
  const attestationSha256 = sha256Value(
    attestationValue.attestation_sha256,
    "safe attestation.attestation_sha256",
  );
  const { attestation_sha256: _attestationSha256, ...unsignedAttestation } =
    attestationValue;
  if (
    sha256(canonicalJson(unsignedAttestation)) !== attestationSha256 ||
    manifestAttestationSha256 !== attestationSha256
  ) {
    throw new Error("safe attestation self hash mismatch");
  }

  const jsonlStats = statSync(jsonlPath);
  if (
    jsonlStats.size !== manifestValue.output_bytes ||
    sha256File(jsonlPath) !== manifestValue.output_sha256
  ) {
    throw new Error("safe JSONL bytes or content hash mismatch");
  }
  return {
    jsonlPath,
    manifestPath,
    attestationPath,
    manifest: manifestValue as unknown as LegalSafeSnapshotManifest,
    attestation: attestationValue as unknown as LegalSafeSnapshotAttestation,
    manifestFileSha256: manifestDocument.fileSha256,
    attestationFileSha256: attestationDocument.fileSha256,
  };
}

function assertSafeKeyNames(value: unknown, label: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafeKeyNames(item, `${label}[${index}]`));
    return;
  }
  if (!isObject(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (
      FORBIDDEN_KEYS.has(key.toLowerCase()) ||
      /^(?:raw|local|absolute|relative|filesystem)_.+$/iu.test(key) ||
      /_path$/iu.test(key)
    ) {
      throw new Error(`${label} contains forbidden raw/credential/path field ${key}`);
    }
    assertSafeKeyNames(item, `${label}.${key}`);
  }
}

function assertSafeString(value: string, label: string): void {
  if (value.includes("\0") || /[\r\n]/u.test(value)) {
    throw new Error(`${label} contains forbidden control text`);
  }
  const sanitized = sanitizePublicText(value);
  if (sanitized.findings.length > 0 || sanitized.value !== value) {
    throw new Error(`${label} contains personal or credential material`);
  }
  if (
    /^(?:[A-Za-z]:[\\/]|\\\\|\.\.?[\\/]|\/(?!\/))/u.test(value) ||
    /(?:^|[\\/])(?:inventory|raw|quarantine|src|scripts|secrets?)[\\/]/iu.test(value)
  ) {
    throw new Error(`${label} contains a filesystem path`);
  }
  if (
    /\b(?:api[_-]?key|service[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[=:]\s*\S+/iu.test(
      value,
    ) ||
    /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/u.test(value) ||
    /^(?:[A-Z][A-Z0-9]*_)*(?:API_KEY|TOKEN|SECRET|PASSWORD)$/u.test(value)
  ) {
    throw new Error(`${label} contains credential material`);
  }
}

function scanSafeStrings(value: unknown, label: string): void {
  if (typeof value === "string") {
    assertSafeString(value, label);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanSafeStrings(item, `${label}[${index}]`));
    return;
  }
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      scanSafeStrings(item, `${label}.${key}`);
    }
  }
}

function stringArray(
  value: unknown,
  label: string,
  maximumItems: number,
): string[] {
  if (!Array.isArray(value) || value.length > maximumItems) {
    throw new Error(`${label} must be a bounded string array`);
  }
  return value.map((item, index) => requiredString(item, `${label}[${index}]`));
}

function assertUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new Error(`${label} contains duplicates`);
  }
}

function httpUrl(value: unknown, label: string, httpsOnly: boolean): string {
  const text = requiredString(value, label, 4096);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`${label} must be an absolute HTTP URL`);
  }
  if (
    (httpsOnly ? parsed.protocol !== "https:" : !["https:", "http:"].includes(parsed.protocol)) ||
    parsed.hostname === "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.toString() !== text
  ) {
    throw new Error(`${label} must be a canonical${httpsOnly ? " HTTPS" : " HTTP"} URL`);
  }
  return text;
}

function generatedDescription(record: LegalSafeSnapshotRecord): string {
  const facts: string[] = [];
  if (record.provider.name) facts.push(`\uC81C\uACF5\uAE30\uAD00: ${record.provider.name}`);
  if (record.classification) facts.push(`\uBD84\uB958: ${record.classification}`);
  if (record.metadata.formats.length > 0) {
    facts.push(`\uD615\uC2DD: ${record.metadata.formats.join(", ")}`);
  }
  if (record.metadata.update_cycle) {
    facts.push(`\uAC31\uC2E0\uC8FC\uAE30: ${record.metadata.update_cycle}`);
  }
  if (facts.length === 0) facts.push(`\uB808\uCF54\uB4DC \uC720\uD615: ${record.record_kind}`);
  return `${facts.join(" \u00B7 ")}.`;
}

function validateSafeRecord(
  value: unknown,
  lineNumber: number,
  evaluatedAt: string,
): LegalSafeSnapshotRecord {
  const label = `safe record line ${lineNumber}`;
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  assertSafeKeyNames(value, label);
  assertExactKeys(
    value,
    [
      "schema_version",
      "canonical_record_id",
      "record_kind",
      "source",
      "title",
      "description",
      "provider",
      "official_landing_url",
      "classification",
      "access_type",
      "metadata",
      "fields",
      "join_keys",
      "rights",
      "provenance",
    ],
    label,
  );
  if (value.schema_version !== LEGAL_SAFE_SNAPSHOT_VERSION) {
    throw new Error(`${label}.schema_version is invalid`);
  }
  requiredString(value.canonical_record_id, `${label}.canonical_record_id`, 2048);
  if (!RECORD_KIND_SET.has(String(value.record_kind))) {
    throw new Error(`${label}.record_kind is invalid`);
  }

  if (!isObject(value.source)) throw new Error(`${label}.source is invalid`);
  assertExactKeys(value.source, ["source_id", "external_id", "record_type"], `${label}.source`);
  requiredString(value.source.source_id, `${label}.source.source_id`, 512);
  requiredString(value.source.external_id, `${label}.source.external_id`, 4096);
  requiredString(value.source.record_type, `${label}.source.record_type`, 512);
  requiredString(value.title, `${label}.title`, 4096);
  requiredString(value.description, `${label}.description`, 16_384);

  if (!isObject(value.provider)) throw new Error(`${label}.provider is invalid`);
  assertExactKeys(value.provider, ["code", "name"], `${label}.provider`);
  optionalString(value.provider.code, `${label}.provider.code`);
  optionalString(value.provider.name, `${label}.provider.name`);
  if (value.official_landing_url !== null) {
    httpUrl(value.official_landing_url, `${label}.official_landing_url`, false);
  }
  optionalString(value.classification, `${label}.classification`);
  optionalString(value.access_type, `${label}.access_type`);

  if (!isObject(value.metadata)) throw new Error(`${label}.metadata is invalid`);
  assertExactKeys(value.metadata, ["formats", "update_cycle"], `${label}.metadata`);
  const formats = stringArray(value.metadata.formats, `${label}.metadata.formats`, 100);
  assertUnique(formats, `${label}.metadata.formats`);
  optionalString(value.metadata.update_cycle, `${label}.metadata.update_cycle`);

  if (!isObject(value.fields)) throw new Error(`${label}.fields is invalid`);
  assertExactKeys(value.fields, ["names", "authoritative"], `${label}.fields`);
  const fieldNames = stringArray(value.fields.names, `${label}.fields.names`, 20_000);
  assertUnique(fieldNames, `${label}.fields.names`);
  if (typeof value.fields.authoritative !== "boolean") {
    throw new Error(`${label}.fields.authoritative is invalid`);
  }

  if (!Array.isArray(value.join_keys) || value.join_keys.length > 20_000) {
    throw new Error(`${label}.join_keys is invalid`);
  }
  const joinIdentities = new Set<string>();
  value.join_keys.forEach((item, index) => {
    if (!isObject(item)) throw new Error(`${label}.join_keys[${index}] is invalid`);
    assertExactKeys(item, ["key", "basis", "confidence"], `${label}.join_keys[${index}]`);
    const key = requiredString(item.key, `${label}.join_keys[${index}].key`);
    if (!new Set(["EXPLICIT_PARENT_REFERENCE", "EXPLICIT_FIELD_NAME_CANDIDATE"]).has(String(item.basis))) {
      throw new Error(`${label}.join_keys[${index}].basis is invalid`);
    }
    if (!new Set(["EXACT", "CANDIDATE"]).has(String(item.confidence))) {
      throw new Error(`${label}.join_keys[${index}].confidence is invalid`);
    }
    const identity = `${key}\0${String(item.basis)}`;
    if (joinIdentities.has(identity)) throw new Error(`${label}.join_keys contains duplicates`);
    joinIdentities.add(identity);
  });

  if (!isObject(value.rights)) throw new Error(`${label}.rights is invalid`);
  assertExactKeys(
    value.rights,
    [
      "rights_status",
      "license_code",
      "scope",
      "personal_data_status",
      "third_party_rights_status",
      "obligations",
      "evidence",
      "reviewed_at",
      "next_review_at",
      "decision_sha256",
      "recommendation_eligible",
    ],
    `${label}.rights`,
  );
  if (!RIGHTS_STATUSES.has(String(value.rights.rights_status))) {
    throw new Error(`${label}.rights.rights_status is invalid`);
  }
  if (!LICENSE_CODES.has(String(value.rights.license_code))) {
    throw new Error(`${label}.rights.license_code is not public-safe`);
  }
  if (!REDISTRIBUTION_SCOPES.has(String(value.rights.scope))) {
    throw new Error(`${label}.rights.scope is invalid`);
  }
  const licenseCode = String(value.rights.license_code);
  const rightsStatus = String(value.rights.rights_status);
  if (
    (["KOGL_0", "KOGL_1"].includes(licenseCode) &&
      rightsStatus !== "VERIFIED_OPEN") ||
    (["KOGL_2", "KOGL_3", "KOGL_4"].includes(licenseCode) &&
      rightsStatus !== "VERIFIED_CONDITIONAL") ||
    (licenseCode === "NOT_APPLICABLE" && value.record_kind !== "non_data")
  ) {
    throw new Error(`${label}.rights status and standardized license are inconsistent`);
  }
  if (!PERSONAL_DATA_STATUSES.has(String(value.rights.personal_data_status))) {
    throw new Error(`${label}.rights.personal_data_status is invalid`);
  }
  if (
    value.rights.third_party_rights_status !== "NONE_EVIDENCED" ||
    value.rights.recommendation_eligible !== true
  ) {
    throw new Error(`${label}.rights is not recommendation-eligible`);
  }
  const obligations = stringArray(value.rights.obligations, `${label}.rights.obligations`, 200);
  assertUnique(obligations, `${label}.rights.obligations`);
  if (obligations.some((item) => !SAFE_OBLIGATION_CODES.has(item))) {
    throw new Error(`${label}.rights.obligations contains uncontrolled text`);
  }
  const requiredObligations =
    REQUIRED_KOGL_OBLIGATIONS[String(value.rights.license_code)] ?? [];
  if (requiredObligations.some((item) => !obligations.includes(item))) {
    throw new Error(`${label}.rights.obligations omits a required license obligation`);
  }
  if (!obligations.includes("ATTRIBUTION_REQUIRED")) {
    throw new Error(`${label}.rights.obligations must retain project attribution`);
  }
  if (
    value.rights.scope === "METADATA_ONLY" &&
    (fieldNames.length > 0 || value.join_keys.length > 0 || value.fields.authoritative)
  ) {
    throw new Error(`${label} exposes schema fields outside its rights scope`);
  }
  if (!Array.isArray(value.rights.evidence) || value.rights.evidence.length === 0 || value.rights.evidence.length > 200) {
    throw new Error(`${label}.rights.evidence must be a bounded non-empty array`);
  }
  const evidenceIdentities = new Set<string>();
  value.rights.evidence.forEach((item, index) => {
    if (!isObject(item)) throw new Error(`${label}.rights.evidence[${index}] is invalid`);
    assertExactKeys(
      item,
      ["official_url", "artifact_id", "artifact_sha256", "selected_text_sha256", "captured_at"],
      `${label}.rights.evidence[${index}]`,
    );
    const officialUrl = httpUrl(item.official_url, `${label}.rights.evidence[${index}].official_url`, true);
    const artifactId = requiredString(item.artifact_id, `${label}.rights.evidence[${index}].artifact_id`, 1024);
    const artifactSha256 = sha256Value(item.artifact_sha256, `${label}.rights.evidence[${index}].artifact_sha256`);
    const selectedTextSha256 = sha256Value(item.selected_text_sha256, `${label}.rights.evidence[${index}].selected_text_sha256`);
    const capturedAt = canonicalTimestamp(item.captured_at, `${label}.rights.evidence[${index}].captured_at`);
    if (Date.parse(capturedAt) > Date.parse(evaluatedAt)) {
      throw new Error(`${label}.rights.evidence[${index}] was captured after evaluation`);
    }
    const identity = `${officialUrl}\0${artifactId}\0${artifactSha256}\0${selectedTextSha256}`;
    if (evidenceIdentities.has(identity)) throw new Error(`${label}.rights.evidence contains duplicates`);
    evidenceIdentities.add(identity);
  });
  const reviewedAt = canonicalTimestamp(value.rights.reviewed_at, `${label}.rights.reviewed_at`);
  const nextReviewAt = canonicalTimestamp(value.rights.next_review_at, `${label}.rights.next_review_at`);
  if (
    Date.parse(reviewedAt) > Date.parse(evaluatedAt) ||
    Date.parse(nextReviewAt) <= Date.parse(evaluatedAt) ||
    Date.parse(nextReviewAt) <= Date.parse(reviewedAt)
  ) {
    throw new Error(`${label}.rights review window is invalid`);
  }
  sha256Value(value.rights.decision_sha256, `${label}.rights.decision_sha256`);

  if (!isObject(value.provenance)) throw new Error(`${label}.provenance is invalid`);
  assertExactKeys(
    value.provenance,
    ["observation_id", "payload_sha256", "source_projection_rule_version"],
    `${label}.provenance`,
  );
  requiredString(value.provenance.observation_id, `${label}.provenance.observation_id`, 2048);
  sha256Value(value.provenance.payload_sha256, `${label}.provenance.payload_sha256`);
  if (value.provenance.source_projection_rule_version !== SNAPSHOT_VERSION) {
    throw new Error(`${label}.provenance.source_projection_rule_version is invalid`);
  }

  scanSafeStrings(value, label);
  const record = value as unknown as LegalSafeSnapshotRecord;
  if (record.description !== generatedDescription(record)) {
    throw new Error(`${label}.description is not the reconstructed safe description`);
  }
  return record;
}

async function* records(
  path: string,
  evaluatedAt: string,
): AsyncGenerator<{ record: LegalSafeSnapshotRecord; raw: string }> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffered = "";
  let lineNumber = 0;
  let previousId: string | null = null;
  for await (const rawChunk of createReadStream(path)) {
    buffered += decoder.decode(rawChunk as Buffer, { stream: true });
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline < 0) break;
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      lineNumber += 1;
      if (line.length === 0 || Buffer.byteLength(line, "utf8") > MAX_JSONL_LINE_BYTES) {
        throw new Error(`safe record line ${lineNumber} is empty or too large`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        throw new Error(`safe record line ${lineNumber} is not valid JSON`);
      }
      const record = validateSafeRecord(parsed, lineNumber, evaluatedAt);
      if (line !== canonicalJson(record)) {
        throw new Error(`safe record line ${lineNumber} is not canonical JSON`);
      }
      if (previousId !== null && compareText(previousId, record.canonical_record_id) >= 0) {
        throw new Error("safe JSONL canonical_record_id values must be unique and sorted");
      }
      previousId = record.canonical_record_id;
      yield { record, raw: line };
    }
  }
  buffered += decoder.decode();
  if (buffered.length !== 0) throw new Error("safe JSONL must be LF terminated");
}

function sourceBaseUrl(record: LegalSafeSnapshotRecord): string | null {
  if (record.official_landing_url === null) return null;
  const parsed = new URL(record.official_landing_url);
  return `${parsed.origin}/`;
}

function emptyKindCounts(): Record<CanonicalRecordKind, number> {
  return {
    access_unit: 0,
    dataset: 0,
    non_data: 0,
    operation: 0,
    relation: 0,
  };
}

async function summarizeInputs(inputs: VerifiedSafeInputs): Promise<InputSummary> {
  const sourceCandidates = new Map<
    string,
    {
      names: Set<string>;
      owners: Set<string>;
      baseUrls: Set<string>;
    }
  >();
  const recordKindCounts = emptyKindCounts();
  let recordCount = 0;
  let joinKeyCount = 0;
  for await (const { record } of records(inputs.jsonlPath, inputs.attestation.evaluated_at)) {
    recordKindCounts[record.record_kind] += 1;
    recordCount += 1;
    joinKeyCount += record.join_keys.length;
    const candidates = sourceCandidates.get(record.source.source_id) ?? {
      names: new Set<string>(),
      owners: new Set<string>(),
      baseUrls: new Set<string>(),
    };
    candidates.names.add(record.provider.name ?? record.provider.code ?? record.source.source_id);
    candidates.owners.add(record.provider.name ?? record.provider.code ?? record.source.source_id);
    const baseUrl = sourceBaseUrl(record);
    if (baseUrl !== null) candidates.baseUrls.add(baseUrl);
    sourceCandidates.set(record.source.source_id, candidates);
  }
  if (recordCount !== inputs.manifest.output_count) {
    throw new Error(
      `safe JSONL count ${recordCount} does not match manifest ${inputs.manifest.output_count}`,
    );
  }
  const sources = [...sourceCandidates.entries()]
    .map(([sourceId, candidates]) => {
      const baseUrls = [...candidates.baseUrls].sort(compareText);
      if (baseUrls.length !== 1) {
        throw new Error(
          `safe source ${sourceId} has conflicting official URL origins`,
        );
      }
      const names = [...candidates.names].sort(compareText);
      const owners = [...candidates.owners].sort(compareText);
      return {
        source_id: sourceId,
        name: names.length === 1 ? names[0]! : sourceId,
        official_owner: owners.length === 1 ? owners[0]! : sourceId,
        base_url: baseUrls[0]!,
        enumeration_url: null,
      };
    })
    .sort((left, right) => compareText(left.source_id, right.source_id));
  return { recordKindCounts, recordCount, joinKeyCount, sources };
}

function initializeSchema(database: DatabaseSync): void {
  database.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = FULL;
    PRAGMA temp_store = MEMORY;
    PRAGMA foreign_keys = ON;
    PRAGMA user_version = 1;

    CREATE TABLE metadata (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE sources (
      source_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      official_owner TEXT NOT NULL,
      base_url TEXT NOT NULL,
      authority_level TEXT NOT NULL,
      collector_type TEXT NOT NULL,
      enumeration_url TEXT,
      auth_env_var TEXT,
      review_state TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      discovered_from TEXT NOT NULL,
      notes TEXT NOT NULL,
      record_count INTEGER NOT NULL DEFAULT 0,
      dataset_count INTEGER NOT NULL DEFAULT 0,
      access_unit_count INTEGER NOT NULL DEFAULT 0,
      operation_count INTEGER NOT NULL DEFAULT 0,
      relation_count INTEGER NOT NULL DEFAULT 0,
      non_data_count INTEGER NOT NULL DEFAULT 0,
      blocker_record_count INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;

    CREATE TABLE records (
      canonical_record_id TEXT PRIMARY KEY,
      record_kind TEXT NOT NULL,
      identity_key TEXT NOT NULL,
      logical_dataset_identity_key TEXT,
      source_id TEXT NOT NULL REFERENCES sources(source_id),
      external_id TEXT NOT NULL,
      source_record_type TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      provider_code TEXT,
      provider_name TEXT,
      official_landing_url TEXT,
      classification TEXT,
      access_type TEXT,
      status TEXT NOT NULL,
      exclusion_reason TEXT,
      formats_json TEXT NOT NULL,
      update_cycle TEXT,
      temporal_coverage TEXT,
      geographic_coverage TEXT,
      license TEXT,
      authentication_required INTEGER,
      authentication_environment_variable TEXT,
      field_names_json TEXT NOT NULL,
      field_authoritative INTEGER NOT NULL CHECK (field_authoritative IN (0, 1)),
      blockers_json TEXT NOT NULL,
      record_json TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX records_identity_idx ON records(identity_key, record_kind);
    CREATE INDEX records_logical_idx ON records(logical_dataset_identity_key, record_kind);
    CREATE INDEX records_source_idx ON records(source_id, record_kind, status);
    CREATE INDEX records_kind_idx ON records(record_kind, status);

    CREATE TABLE record_rights_assessment (
      canonical_record_id TEXT PRIMARY KEY REFERENCES records(canonical_record_id),
      assessed_payload_sha256 TEXT NOT NULL,
      license_code TEXT NOT NULL,
      standard_license_sha256 TEXT NOT NULL,
      rights_status TEXT NOT NULL,
      redistribution_scope TEXT NOT NULL,
      personal_data_status TEXT NOT NULL,
      third_party_rights_status TEXT NOT NULL,
      obligations_json TEXT NOT NULL,
      terms_evidence_json TEXT NOT NULL,
      reviewed_at TEXT NOT NULL,
      next_review_at TEXT NOT NULL,
      decision_sha256 TEXT NOT NULL,
      recommendation_eligible INTEGER NOT NULL CHECK (recommendation_eligible = 1),
      safe_record_sha256 TEXT NOT NULL,
      legal_attestation_sha256 TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE join_keys (
      canonical_record_id TEXT NOT NULL REFERENCES records(canonical_record_id),
      key_name TEXT NOT NULL,
      basis TEXT NOT NULL,
      evidence_path TEXT NOT NULL,
      confidence TEXT NOT NULL,
      PRIMARY KEY (canonical_record_id, key_name, basis, evidence_path)
    ) WITHOUT ROWID;
    CREATE INDEX join_keys_name_idx ON join_keys(key_name, confidence);

    CREATE TABLE aliases (
      canonical_record_id TEXT NOT NULL REFERENCES records(canonical_record_id),
      identity_key TEXT NOT NULL,
      source_id TEXT NOT NULL,
      external_id TEXT NOT NULL,
      source_record_type TEXT NOT NULL,
      match_basis TEXT NOT NULL,
      exact INTEGER NOT NULL CHECK (exact IN (0, 1)),
      PRIMARY KEY (canonical_record_id, identity_key, source_id, external_id, source_record_type)
    ) WITHOUT ROWID;
    CREATE INDEX aliases_identity_idx ON aliases(identity_key, exact);

    CREATE VIRTUAL TABLE record_search USING fts5(
      canonical_record_id UNINDEXED,
      title,
      description,
      provider_name,
      classification,
      access_type,
      field_names,
      metadata_text,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `);
}

function runtimeManifest(
  inputs: VerifiedSafeInputs,
  summary: InputSummary,
): CanonicalRuntimeManifest {
  const unsigned: Omit<CanonicalRuntimeManifest, "summary_sha256"> = {
    snapshot_version: LEGAL_SAFE_SNAPSHOT_VERSION,
    epoch_id: inputs.manifest.source_epoch_id,
    cutoff_at: inputs.manifest.cutoff_at,
    content_sha256: inputs.manifest.output_sha256,
    raw_observation_count: inputs.manifest.input_count,
    emitted_record_count: summary.recordCount,
    record_kind_counts: summary.recordKindCounts,
    data_access_unit_count_before_dedup: summary.recordKindCounts.access_unit,
    data_access_unit_count_after_dedup: summary.recordKindCounts.access_unit,
    logical_dataset_count_before_dedup: summary.recordKindCounts.dataset,
    logical_dataset_count_after_dedup: summary.recordKindCounts.dataset,
    alias_collapsed_count: 0,
    blocker_count: 0,
    metadata_gap_record_count: 0,
  };
  return {
    ...unsigned,
    summary_sha256: sha256(canonicalJson(unsigned)),
  };
}

function legalGate(
  inputs: VerifiedSafeInputs,
  recordCount: number,
  takedownDenylistBindingSha256: string,
): LegalGateMetadata {
  const binding = {
    policy_version: LEGAL_POLICY_VERSION,
    output_content_sha256: inputs.manifest.output_sha256,
    legal_attestation_sha256: inputs.attestation.attestation_sha256,
    legal_attestation_file_sha256: inputs.attestationFileSha256,
    safe_manifest_sha256: inputs.manifestFileSha256,
    safe_manifest_summary_sha256: inputs.manifest.summary_sha256,
    legal_state_sha256: inputs.manifest.legal_state_sha256,
    legal_valid_until: inputs.manifest.legal_valid_until,
    takedown_denylist_binding_sha256: takedownDenylistBindingSha256,
    assessment_mode: inputs.attestation.assessment_mode,
    projection_mode: inputs.attestation.projection_mode,
    public_record_count: recordCount,
  };
  return {
    policy_version: LEGAL_POLICY_VERSION,
    status: "PASS",
    snapshot_content_sha256: inputs.manifest.output_sha256,
    output_content_sha256: inputs.manifest.output_sha256,
    assessment_mode: inputs.attestation.assessment_mode,
    artifact_projection_mode: inputs.attestation.projection_mode,
    public_record_count: recordCount,
    assessed_record_count: recordCount,
    legal_attestation_sha256: inputs.attestation.attestation_sha256,
    legal_attestation_file_sha256: inputs.attestationFileSha256,
    safe_manifest_sha256: inputs.manifestFileSha256,
    safe_manifest_summary_sha256: inputs.manifest.summary_sha256,
    legal_state_sha256: inputs.manifest.legal_state_sha256,
    legal_valid_until: inputs.manifest.legal_valid_until,
    takedown_denylist_binding_sha256: takedownDenylistBindingSha256,
    legal_contact_uri: inputs.manifest.legal_contact_uri,
    binding_sha256: sha256(canonicalJson(binding)),
  };
}

async function buildDatabase(
  path: string,
  inputs: VerifiedSafeInputs,
  summary: InputSummary,
  embeddedManifest: CanonicalRuntimeManifest,
  gate: LegalGateMetadata,
): Promise<void> {
  const database = new DatabaseSync(path);
  let insertedRecords = 0;
  let insertedJoins = 0;
  try {
    initializeSchema(database);
    const insertSource = database.prepare(`
      INSERT INTO sources (
        source_id, name, official_owner, base_url, authority_level,
        collector_type, enumeration_url, auth_env_var, review_state,
        enabled, discovered_from, notes
      ) VALUES (?, ?, ?, ?, 'OWNER', 'LEGAL_SAFE_SNAPSHOT', ?, NULL,
                'LEGAL_SAFE_ATTESTED', 1, 'LEGAL_SAFE_SNAPSHOT',
                '')
    `);
    const insertRecord = database.prepare(`
      INSERT INTO records (
        canonical_record_id, record_kind, identity_key,
        logical_dataset_identity_key, source_id, external_id,
        source_record_type, title, description, provider_code, provider_name,
        official_landing_url, classification, access_type, status,
        exclusion_reason, formats_json, update_cycle, temporal_coverage,
        geographic_coverage, license, authentication_required,
        authentication_environment_variable, field_names_json,
        field_authoritative, blockers_json, record_json
      ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                NULL, NULL, ?, NULL, NULL, ?, ?, '[]', ?)
    `);
    const insertAssessment = database.prepare(`
      INSERT INTO record_rights_assessment (
        canonical_record_id, assessed_payload_sha256, license_code,
        standard_license_sha256, rights_status, redistribution_scope,
        personal_data_status, third_party_rights_status, obligations_json,
        terms_evidence_json, reviewed_at, next_review_at, decision_sha256,
        recommendation_eligible, safe_record_sha256,
        legal_attestation_sha256
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);
    const insertJoin = database.prepare(`
      INSERT INTO join_keys (
        canonical_record_id, key_name, basis, evidence_path, confidence
      ) VALUES (?, ?, ?, 'LEGAL_SAFE_SNAPSHOT', ?)
    `);
    const insertSearch = database.prepare(`
      INSERT INTO record_search (
        canonical_record_id, title, description, provider_name,
        classification, access_type, field_names, metadata_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertMetadata = database.prepare(
      "INSERT INTO metadata (key, value_json) VALUES (?, ?)",
    );

    database.exec("BEGIN IMMEDIATE");
    try {
      for (const source of summary.sources) {
        insertSource.run(
          source.source_id,
          source.name,
          source.official_owner,
          source.base_url,
          source.enumeration_url,
        );
      }
      for await (const { record, raw } of records(
        inputs.jsonlPath,
        inputs.attestation.evaluated_at,
      )) {
        const licenseCode = record.rights.license_code;
        const licenseFingerprint = sha256(licenseCode.normalize("NFKC").trim());
        const status = record.record_kind === "non_data" ? "EXCLUDED" : "ACTIVE";
        const exclusionReason = record.record_kind === "non_data"
          ? "LEGAL_SAFE_NON_DATA"
          : null;
        insertRecord.run(
          record.canonical_record_id,
          record.record_kind,
          record.canonical_record_id,
          record.source.source_id,
          record.source.external_id,
          record.source.record_type,
          record.title,
          record.description,
          record.provider.code,
          record.provider.name,
          record.official_landing_url,
          record.classification,
          record.access_type,
          status,
          exclusionReason,
          canonicalJson(record.metadata.formats),
          record.metadata.update_cycle,
          licenseCode,
          canonicalJson(record.fields.names),
          record.fields.authoritative ? 1 : 0,
          raw,
        );
        insertAssessment.run(
          record.canonical_record_id,
          record.provenance.payload_sha256,
          licenseCode,
          licenseFingerprint,
          record.rights.rights_status,
          record.rights.scope,
          record.rights.personal_data_status,
          record.rights.third_party_rights_status,
          canonicalJson(record.rights.obligations),
          canonicalJson(record.rights.evidence),
          record.rights.reviewed_at,
          record.rights.next_review_at,
          record.rights.decision_sha256,
          sha256(raw),
          inputs.attestation.attestation_sha256,
        );
        for (const join of record.join_keys) {
          insertJoin.run(
            record.canonical_record_id,
            join.key,
            join.basis,
            join.confidence,
          );
          insertedJoins += 1;
        }
        const metadataText = [
          record.source.source_id,
          record.source.external_id,
          ...record.metadata.formats,
          record.metadata.update_cycle,
          licenseCode,
          ...record.rights.obligations,
        ]
          .filter((item): item is string => typeof item === "string")
          .join(" ");
        insertSearch.run(
          record.canonical_record_id,
          record.title,
          record.description,
          record.provider.name ?? "",
          record.classification ?? "",
          record.access_type ?? "",
          record.fields.names.join(" "),
          metadataText,
        );
        insertedRecords += 1;
      }
      if (
        insertedRecords !== summary.recordCount ||
        insertedJoins !== summary.joinKeyCount
      ) {
        throw new Error("safe index insertion counts changed between validation passes");
      }
      database.exec(`
        UPDATE sources SET
          record_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id),
          dataset_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id AND record_kind = 'dataset'),
          access_unit_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id AND record_kind = 'access_unit'),
          operation_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id AND record_kind = 'operation'),
          relation_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id AND record_kind = 'relation'),
          non_data_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id AND record_kind = 'non_data'),
          blocker_record_count = 0;
      `);
      const metadataRows: Array<[string, unknown]> = [
        ["canonical_content_sha256", embeddedManifest.content_sha256],
        ["canonical_manifest", embeddedManifest],
        ["index_version", LEGAL_SAFE_RUNTIME_INDEX_VERSION],
        ["legal_gate", gate],
        ["legal_safe_attestation", inputs.attestation],
        ["legal_safe_manifest", inputs.manifest],
      ];
      for (const [key, value] of metadataRows) {
        insertMetadata.run(key, canonicalJson(value));
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    database.exec("ANALYZE; VACUUM;");
  } finally {
    database.close();
  }
  rmSync(`${path}-journal`, { force: true });
  const descriptor = openSync(path, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function verifyBuiltDatabase(
  path: string,
  inputs: VerifiedSafeInputs,
  summary: InputSummary,
  gate: LegalGateMetadata,
): void {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA foreign_keys = ON;");
    const integrity = database.prepare("PRAGMA integrity_check").get() as {
      integrity_check: string;
    };
    if (integrity.integrity_check !== "ok") {
      throw new Error(`legal-safe search index integrity_check=${integrity.integrity_check}`);
    }
    const foreignKeys = database.prepare("PRAGMA foreign_key_check").all();
    if (foreignKeys.length !== 0) throw new Error("legal-safe search index has foreign-key errors");
    for (const [table, expected] of [
      ["records", summary.recordCount],
      ["record_rights_assessment", summary.recordCount],
      ["record_search", summary.recordCount],
      ["join_keys", summary.joinKeyCount],
      ["aliases", 0],
    ] as const) {
      const actual = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
        count: number;
      };
      if (actual.count !== expected) {
        throw new Error(`${table} count ${actual.count} != ${expected}`);
      }
    }
    const storedGate = database
      .prepare("SELECT value_json FROM metadata WHERE key = 'legal_gate'")
      .get() as { value_json: string } | undefined;
    if (storedGate === undefined || storedGate.value_json !== canonicalJson(gate)) {
      throw new Error("legal gate metadata changed while building the index");
    }
    const rows = database
      .prepare(
        `SELECT r.record_json, r.license, a.assessed_payload_sha256,
                a.license_code, a.standard_license_sha256,
                a.safe_record_sha256, a.legal_attestation_sha256,
                a.decision_sha256, a.terms_evidence_json
         FROM records r JOIN record_rights_assessment a USING (canonical_record_id)
         ORDER BY r.canonical_record_id`,
      )
      .all() as unknown as Array<{
      record_json: string;
      license: string;
      assessed_payload_sha256: string;
      license_code: string;
      standard_license_sha256: string;
      safe_record_sha256: string;
      legal_attestation_sha256: string;
      decision_sha256: string;
      terms_evidence_json: string;
    }>;
    for (const [index, row] of rows.entries()) {
      const record = validateSafeRecord(
        JSON.parse(row.record_json) as unknown,
        index + 1,
        inputs.attestation.evaluated_at,
      );
      if (
        row.record_json !== canonicalJson(record) ||
        row.license !== record.rights.license_code ||
        row.license_code !== record.rights.license_code ||
        row.standard_license_sha256 !== sha256(record.rights.license_code.normalize("NFKC").trim()) ||
        row.assessed_payload_sha256 !== record.provenance.payload_sha256 ||
        row.safe_record_sha256 !== sha256(row.record_json) ||
        row.legal_attestation_sha256 !== inputs.attestation.attestation_sha256 ||
        row.decision_sha256 !== record.rights.decision_sha256 ||
        row.terms_evidence_json !== canonicalJson(record.rights.evidence)
      ) {
        throw new Error(`record_rights_assessment is not exact for ${record.canonical_record_id}`);
      }
    }
  } finally {
    database.close();
  }
}

function stagedFile(targetPath: string): StagedFile {
  const target = resolve(targetPath);
  const nonce = `${process.pid}-${randomUUID()}`;
  return {
    target,
    temporary: resolve(dirname(target), `.${basename(target)}.${nonce}.tmp`),
    backup: resolve(dirname(target), `.${basename(target)}.${nonce}.bak`),
  };
}

function writeStagedText(stage: StagedFile, value: string): void {
  writeFileSync(stage.temporary, value, { encoding: "utf8", flag: "wx" });
  const descriptor = openSync(stage.temporary, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function commitStagedFiles(stages: readonly StagedFile[]): void {
  const backedUp: StagedFile[] = [];
  const installed: StagedFile[] = [];
  try {
    for (const stage of stages) {
      if (existsSync(stage.target)) {
        renameSync(stage.target, stage.backup);
        backedUp.push(stage);
      }
    }
    for (const stage of stages) {
      renameSync(stage.temporary, stage.target);
      installed.push(stage);
    }
  } catch (error) {
    for (const stage of [...installed].reverse()) rmSync(stage.target, { force: true });
    for (const stage of [...backedUp].reverse()) {
      if (existsSync(stage.backup)) renameSync(stage.backup, stage.target);
    }
    throw error;
  } finally {
    for (const stage of stages) rmSync(stage.temporary, { force: true });
  }
  for (const stage of backedUp) rmSync(stage.backup, { force: true });
}

function validateOutputPaths(
  options: BuildLegalSafeSearchIndexOptions,
  inputs: VerifiedSafeInputs,
): [StagedFile, StagedFile] {
  const stages = [
    stagedFile(options.outputDatabasePath),
    stagedFile(options.outputManifestPath),
  ] as [StagedFile, StagedFile];
  const inputsSet = new Set([
    inputs.jsonlPath,
    inputs.manifestPath,
    inputs.attestationPath,
  ]);
  if (
    stages[0].target === stages[1].target ||
    stages.some((stage) => inputsSet.has(stage.target))
  ) {
    throw new Error("legal-safe index outputs must be unique and separate from inputs");
  }
  for (const stage of stages) mkdirSync(dirname(stage.target), { recursive: true });
  return stages;
}

export async function buildLegalSafeSearchIndex(
  options: BuildLegalSafeSearchIndexOptions,
): Promise<LegalSafeSearchIndexManifest> {
  const takedownDenylistBindingSha256 = sha256Value(
    options.takedownDenylistBindingSha256,
    "takedownDenylistBindingSha256",
  );
  const inputs = verifySafeInputs(options);
  const summary = await summarizeInputs(inputs);
  if (
    inputs.manifest.source_collection_authorization_emitted_source_count !==
    summary.sources.length
  ) {
    throw new Error(
      "safe snapshot emitted source count does not match indexed sources",
    );
  }
  const stages = validateOutputPaths(options, inputs);
  const embeddedManifest = runtimeManifest(inputs, summary);
  const gate = legalGate(
    inputs,
    summary.recordCount,
    takedownDenylistBindingSha256,
  );
  try {
    await buildDatabase(stages[0].temporary, inputs, summary, embeddedManifest, gate);
    if (
      statSync(inputs.jsonlPath).size !== inputs.manifest.output_bytes ||
      sha256File(inputs.jsonlPath) !== inputs.manifest.output_sha256 ||
      sha256File(inputs.manifestPath) !== inputs.manifestFileSha256 ||
      sha256File(inputs.attestationPath) !== inputs.attestationFileSha256
    ) {
      throw new Error("legal-safe inputs changed while building the search index");
    }
    verifyBuiltDatabase(stages[0].temporary, inputs, summary, gate);
    const sqliteByteLength = statSync(stages[0].temporary).size;
    const sqliteSha256 = sha256File(stages[0].temporary);
    const unsignedManifest: Omit<
      LegalSafeSearchIndexManifest,
      "summary_sha256"
    > = {
      index_version: LEGAL_SAFE_SEARCH_INDEX_VERSION,
      runtime_index_version: LEGAL_SAFE_RUNTIME_INDEX_VERSION,
      safe_snapshot_version: LEGAL_SAFE_SNAPSHOT_VERSION,
      source_snapshot_version: SNAPSHOT_VERSION,
      epoch_id: inputs.manifest.source_epoch_id,
      cutoff_at: inputs.manifest.cutoff_at,
      evaluated_at: inputs.manifest.evaluated_at,
      legal_valid_until: inputs.manifest.legal_valid_until,
      legal_policy_version: LEGAL_POLICY_VERSION,
      legal_contact_uri: inputs.manifest.legal_contact_uri,
      assessment_mode: inputs.attestation.assessment_mode,
      projection_mode: inputs.attestation.projection_mode,
      safe_content_sha256: inputs.manifest.output_sha256,
      safe_content_bytes: inputs.manifest.output_bytes,
      safe_manifest_file_sha256: inputs.manifestFileSha256,
      safe_manifest_summary_sha256: inputs.manifest.summary_sha256,
      safe_attestation_file_sha256: inputs.attestationFileSha256,
      safe_attestation_sha256: inputs.attestation.attestation_sha256,
      legal_state_sha256: inputs.manifest.legal_state_sha256,
      takedown_denylist_binding_sha256: takedownDenylistBindingSha256,
      legal_gate_binding_sha256: gate.binding_sha256,
      record_count: summary.recordCount,
      dataset_count: summary.recordKindCounts.dataset,
      access_unit_count: summary.recordKindCounts.access_unit,
      operation_count: summary.recordKindCounts.operation,
      relation_count: summary.recordKindCounts.relation,
      non_data_count: summary.recordKindCounts.non_data,
      source_count: summary.sources.length,
      sources_with_records: summary.sources.length,
      join_key_count: summary.joinKeyCount,
      alias_count: 0 as const,
      exact_alias_count: 0 as const,
      assessment_count: summary.recordCount,
      sqlite_byte_length: sqliteByteLength,
      sqlite_sha256: sqliteSha256,
    };
    const manifest: LegalSafeSearchIndexManifest = {
      ...unsignedManifest,
      summary_sha256: sha256(canonicalJson(unsignedManifest)),
    };
    writeStagedText(stages[1], `${canonicalJson(manifest)}\n`);
    commitStagedFiles(stages);
    if (
      sha256File(stages[0].target) !== manifest.sqlite_sha256 ||
      statSync(stages[0].target).size !== manifest.sqlite_byte_length
    ) {
      throw new Error("installed legal-safe search index changed after atomic commit");
    }
    return manifest;
  } catch (error) {
    for (const stage of stages) {
      rmSync(stage.temporary, { force: true });
      rmSync(`${stage.temporary}-journal`, { force: true });
    }
    throw error;
  }
}
