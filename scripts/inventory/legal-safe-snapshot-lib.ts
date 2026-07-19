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
  writeSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

import {
  LEGAL_POLICY_VERSION,
  potentialPersonalDataFields,
  sanitizePublicText,
} from "../../src/legal-compliance.js";
import {
  SNAPSHOT_VERSION,
  canonicalMetadataRecordsForObservation,
  canonicalJson,
  type CanonicalMetadataRecord,
  type CanonicalRecordKind,
  type CanonicalSnapshotManifest,
} from "./canonical-metadata-snapshot-lib.js";
import {
  LEGAL_RIGHTS_DECISION_VERSION,
  rawLicenseSha256,
  resolveObservationRights,
  type LicenseCode,
  type RedistributionScope,
  type ResolvedObservationRights,
} from "./legal-rights-lib.js";
import {
  LEGAL_RIGHTS_APPROVAL_VERSION,
} from "./legal-rights-approval-lib.js";
import {
  assertLegalRightsApprovalTrustConfiguration,
  type LegalRightsApprovalTrustConfiguration,
} from "./legal-rights-keyring-lib.js";
import {
  SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION,
  resolveSourceCollectionAuthorization,
  type ResolvedSourceCollectionAuthorization,
} from "./source-collection-authorization-lib.js";

export const LEGAL_SAFE_SNAPSHOT_VERSION =
  "legal-safe-canonical-snapshot-v1" as const;
export const LEGAL_SAFE_ATTESTATION_VERSION =
  "legal-safe-snapshot-attestation-v1" as const;

export type LegalSafeObligationCode =
  | "ATTRIBUTION_REQUIRED"
  | "NON_COMMERCIAL_USE_ONLY"
  | "NO_DERIVATIVE_WORKS"
  | "NOTICE_RETENTION_REQUIRED"
  | "SHARE_ALIKE_REQUIRED"
  | "PROVIDER_APPROVAL_REQUIRED"
  | "LINK_ONLY";

const SHA256 = /^[a-f0-9]{64}$/u;
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/u;
const RECORD_KINDS = new Set<CanonicalRecordKind>([
  "access_unit",
  "dataset",
  "non_data",
  "operation",
  "relation",
]);
const ALLOWED_RIGHTS = new Set([
  "VERIFIED_OPEN",
  "VERIFIED_CONDITIONAL",
]);
const ALLOWED_SCOPES = new Set<RedistributionScope>([
  "METADATA_ONLY",
  "METADATA_AND_SCHEMA",
  "DATA_AND_DERIVATIVES",
]);
const SCHEMA_SCOPES = new Set<RedistributionScope>([
  "METADATA_AND_SCHEMA",
  "DATA_AND_DERIVATIVES",
]);
const SAFE_PERSONAL_DATA = new Set([
  "NONE_EVIDENCED",
  "REDACTED",
  "NOT_APPLICABLE",
]);
const SAFE_OBLIGATION_CODES = new Set<LegalSafeObligationCode>([
  "ATTRIBUTION_REQUIRED",
  "LINK_ONLY",
  "NON_COMMERCIAL_USE_ONLY",
  "NOTICE_RETENTION_REQUIRED",
  "NO_DERIVATIVE_WORKS",
  "PROVIDER_APPROVAL_REQUIRED",
  "SHARE_ALIKE_REQUIRED",
]);
const REQUIRED_KOGL_OBLIGATIONS: Partial<
  Record<LicenseCode, readonly LegalSafeObligationCode[]>
> = {
  KOGL_1: ["ATTRIBUTION_REQUIRED"],
  KOGL_2: ["ATTRIBUTION_REQUIRED", "NON_COMMERCIAL_USE_ONLY"],
  KOGL_3: ["ATTRIBUTION_REQUIRED", "NO_DERIVATIVE_WORKS"],
  KOGL_4: [
    "ATTRIBUTION_REQUIRED",
    "NON_COMMERCIAL_USE_ONLY",
    "NO_DERIVATIVE_WORKS",
  ],
};

type SuppressionCategory =
  | "suppressed_unknown"
  | "suppressed_restricted"
  | "suppressed_personal"
  | "suppressed_stale_or_invalid"
  | "suppressed_other";

export interface LegalSafeSnapshotRecord {
  schema_version: typeof LEGAL_SAFE_SNAPSHOT_VERSION;
  canonical_record_id: string;
  record_kind: CanonicalRecordKind;
  source: {
    source_id: string;
    external_id: string;
    record_type: string;
  };
  title: string;
  description: string;
  provider: {
    code: string | null;
    name: string | null;
  };
  official_landing_url: string | null;
  classification: string | null;
  access_type: string | null;
  metadata: {
    formats: string[];
    update_cycle: string | null;
  };
  fields: {
    names: string[];
    authoritative: boolean;
  };
  join_keys: Array<{
    key: string;
    basis: "EXPLICIT_PARENT_REFERENCE" | "EXPLICIT_FIELD_NAME_CANDIDATE";
    confidence: "EXACT" | "CANDIDATE";
  }>;
  rights: {
    rights_status: "VERIFIED_OPEN" | "VERIFIED_CONDITIONAL";
    license_code: LicenseCode;
    scope: RedistributionScope;
    personal_data_status: "NONE_EVIDENCED" | "REDACTED" | "NOT_APPLICABLE";
    third_party_rights_status: "NONE_EVIDENCED";
    obligations: LegalSafeObligationCode[];
    evidence: Array<{
      official_url: string;
      artifact_id: string;
      artifact_sha256: string;
      selected_text_sha256: string;
      captured_at: string;
    }>;
    reviewed_at: string;
    next_review_at: string;
    decision_sha256: string;
    recommendation_eligible: true;
  };
  provenance: {
    observation_id: string;
    payload_sha256: string;
    source_projection_rule_version: typeof SNAPSHOT_VERSION;
  };
}

export interface LegalSafeReconciliation {
  input_count: number;
  emitted: number;
  suppressed_unknown: number;
  suppressed_restricted: number;
  suppressed_personal: number;
  suppressed_stale_or_invalid: number;
  suppressed_other: number;
}

interface LegalSafeCommonSummary extends LegalSafeReconciliation {
  source_snapshot_version: typeof SNAPSHOT_VERSION;
  source_epoch_id: string;
  cutoff_at: string;
  evaluated_at: string;
  legal_valid_until: string | null;
  source_content_sha256: string;
  source_manifest_sha256: string;
  legal_policy_version: typeof LEGAL_POLICY_VERSION;
  legal_contact_uri: string;
  legal_rights_decision_version: typeof LEGAL_RIGHTS_DECISION_VERSION;
  legal_rights_approval_version: typeof LEGAL_RIGHTS_APPROVAL_VERSION;
  legal_rights_approval_policy_version: typeof LEGAL_POLICY_VERSION;
  legal_rights_approval_keyring_sha256: string;
  legal_rights_required_independent_approvals: number;
  legal_rights_approved_emitted_record_count: number;
  source_collection_authorization_decision_version:
    typeof SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION;
  source_collection_authorization_approval_policy_version:
    typeof LEGAL_POLICY_VERSION;
  source_collection_authorization_approval_keyring_sha256: string;
  source_collection_authorization_required_independent_approvals: number;
  source_collection_authorization_evaluated_source_count: number;
  source_collection_authorization_verified_source_count: number;
  source_collection_authorization_emitted_source_count: number;
  source_collection_authorization_emitted_record_count: number;
  legal_state_sha256: string;
  output_sha256: string;
  output_bytes: number;
  output_count: number;
  reconciliation_valid: true;
}

export interface LegalSafeSnapshotManifest extends LegalSafeCommonSummary {
  snapshot_version: typeof LEGAL_SAFE_SNAPSHOT_VERSION;
  attestation_sha256: string;
  summary_sha256: string;
}

export interface LegalSafeSnapshotAttestation extends LegalSafeCommonSummary {
  attestation_version: typeof LEGAL_SAFE_ATTESTATION_VERSION;
  status: "PASS";
  assessment_mode: "PER_OBSERVATION_PAYLOAD_HASH_EXACT_V1";
  projection_mode: "RIGHTS_FILTERED_RECONSTRUCTED_METADATA_V1";
  guarantees: [
    "NO_SOURCE_DESCRIPTION_COPIED",
    "NO_RAW_LICENSE_COPIED",
    "NO_RAW_TERMS_COPIED",
    "CONTROLLED_OBLIGATION_CODES_ONLY",
    "POTENTIAL_PII_FIELDS_SUPPRESS_WHOLE_RECORD",
  ];
  attestation_sha256: string;
}

export interface ProjectLegalSafeSnapshotOptions {
  inputJsonlPath: string;
  inputManifestPath: string;
  databasePath: string;
  outputJsonlPath: string;
  outputManifestPath: string;
  attestationPath: string;
  legalContactUri: string;
  cutoffAt: string;
  now: string;
  approvalTrust: LegalRightsApprovalTrustConfiguration;
}

export interface ProjectLegalSafeSnapshotResult {
  manifest: LegalSafeSnapshotManifest;
  attestation: LegalSafeSnapshotAttestation;
}

type JsonObject = Record<string, unknown>;

interface StagedFile {
  target: string;
  temporary: string;
  backup: string;
}

interface SafeProjection {
  record: LegalSafeSnapshotRecord;
  audit: LegalStateEntry;
}

interface SuppressedProjection {
  suppression: SuppressionCategory;
  audit: LegalStateEntry;
}

interface LegalStateEntry {
  canonical_record_id: string;
  disposition: "EMITTED" | SuppressionCategory;
  resolution_source:
    | ResolvedObservationRights["resolution_source"]
    | "NOT_RESOLVED";
  decision_sha256: string | null;
  approval_verified: boolean;
  approval_policy_version: string | null;
  approval_keyring_sha256: string | null;
  approval_set_sha256: string | null;
  independent_approval_count: number;
  required_approval_count: number;
  source_collection_authorization_decision_sha256: string | null;
  source_collection_authorization_approved: boolean;
  source_collection_authorization_approval_keyring_sha256: string | null;
  source_collection_authorization_approval_set_sha256: string | null;
  source_collection_authorization_blockers: string[];
  suppression_ids: string[];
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
  const descriptor = openSync(path, "r");
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      digest.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(descriptor);
  }
  return digest.digest("hex");
}

function canonicalTimestamp(value: string, name: string): string {
  const match = ISO_TIMESTAMP.exec(value);
  if (match === null) {
    throw new Error(`${name} must be a valid ISO timestamp with a timezone`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[8] === "Z" ? 0 : Number(match[10]);
  const offsetMinute = match[8] === "Z" ? 0 : Number(match[11]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth[month - 1]! ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    throw new Error(`${name} must be a valid ISO timestamp with a timezone`);
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.valueOf())) {
    throw new Error(`${name} must be a valid ISO timestamp with a timezone`);
  }
  return parsed.toISOString();
}

function legalContactUri(value: string): string {
  const normalized = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("legalContactUri must be an https: or mailto: URI");
  }
  if (
    !["https:", "mailto:"].includes(parsed.protocol) ||
    normalized === "" ||
    (parsed.protocol === "https:" && parsed.hostname === "") ||
    (parsed.protocol === "mailto:" && parsed.pathname.trim() === "") ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new Error("legalContactUri must be an https: or mailto: URI");
  }
  return normalized;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseSourceManifest(
  path: string,
  inputPath: string,
  cutoffAt: string,
): { manifest: CanonicalSnapshotManifest; manifestSha256: string } {
  const manifestBytes = readFileSync(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestBytes.toString("utf8")) as unknown;
  } catch {
    throw new Error("canonical snapshot manifest is not valid JSON");
  }
  if (!isObject(parsed)) {
    throw new Error("canonical snapshot manifest must be an object");
  }
  const manifest = parsed as unknown as CanonicalSnapshotManifest;
  let manifestCutoffAt: string | null = null;
  if (typeof manifest.cutoff_at === "string") {
    try {
      manifestCutoffAt = canonicalTimestamp(
        manifest.cutoff_at,
        "canonical snapshot manifest cutoff_at",
      );
    } catch {
      manifestCutoffAt = null;
    }
  }
  if (
    manifest.snapshot_version !== SNAPSHOT_VERSION ||
    typeof manifest.epoch_id !== "string" ||
    manifest.epoch_id.trim() === "" ||
    manifestCutoffAt !== cutoffAt ||
    !integer(manifest.emitted_record_count) ||
    !integer(manifest.jsonl_byte_length) ||
    !SHA256.test(manifest.content_sha256) ||
    !SHA256.test(manifest.summary_sha256)
  ) {
    throw new Error("canonical snapshot manifest contract is invalid");
  }
  const {
    jsonl_byte_length: _jsonlByteLength,
    content_sha256: _contentSha256,
    summary_sha256: _summarySha256,
    ...sourceSummary
  } = parsed;
  if (sha256(canonicalJson(sourceSummary)) !== manifest.summary_sha256) {
    throw new Error("canonical snapshot manifest summary hash mismatch");
  }
  const sourceStats = statSync(inputPath);
  if (
    sourceStats.size !== manifest.jsonl_byte_length ||
    sha256File(inputPath) !== manifest.content_sha256
  ) {
    throw new Error("canonical snapshot JSONL does not match its manifest");
  }
  return {
    manifest,
    manifestSha256: sha256(manifestBytes),
  };
}

function manifestSourceCounts(
  manifest: CanonicalSnapshotManifest,
): Array<[string, number]> {
  if (!isObject(manifest.source_counts)) {
    throw new Error("canonical snapshot manifest source_counts is invalid");
  }
  const entries: Array<[string, number]> = [];
  let total = 0;
  for (const [rawSourceId, count] of Object.entries(manifest.source_counts)) {
    const sourceId = stableString(rawSourceId);
    if (sourceId === null || sourceId !== rawSourceId || !integer(count) || count < 1) {
      throw new Error("canonical snapshot manifest source_counts is invalid");
    }
    entries.push([sourceId, count]);
    total += count;
  }
  entries.sort(([left], [right]) => compareText(left, right));
  if (total !== manifest.emitted_record_count) {
    throw new Error("canonical snapshot manifest source_counts does not reconcile");
  }
  return entries;
}

function stableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFKC").trim();
  return normalized === "" ? null : normalized;
}

function optionalStableString(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  const result = stableString(value);
  return result ?? undefined;
}

function safeText(value: string): string | null {
  const sanitized = sanitizePublicText(value);
  if (sanitized.findings.length > 0) return null;
  const normalized = sanitized.value.normalize("NFKC").trim();
  return normalized === "" ? null : normalized;
}

function safeUrl(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  const stable = stableString(value);
  if (stable === null || safeText(stable) === null) return undefined;
  try {
    const parsed = new URL(stable);
    if (
      !["https:", "http:"].includes(parsed.protocol) ||
      parsed.hostname === "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function termsEvidence(
  rights: ResolvedObservationRights,
): LegalSafeSnapshotRecord["rights"]["evidence"] | null {
  const result: LegalSafeSnapshotRecord["rights"]["evidence"] = [];
  for (const item of rights.terms_evidence) {
    if (!isObject(item)) return null;
    const officialUrl = stableString(item.official_url);
    const artifactId = stableString(item.artifact_id);
    const artifactHash = stableString(item.artifact_sha256);
    const selectedHash = stableString(item.selected_text_sha256);
    const capturedAt = stableString(item.captured_at);
    if (
      officialUrl === null ||
      artifactId === null ||
      artifactHash === null ||
      selectedHash === null ||
      capturedAt === null ||
      !SHA256.test(artifactHash) ||
      !SHA256.test(selectedHash)
    ) {
      return null;
    }
    let parsed: URL;
    try {
      parsed = new URL(officialUrl);
    } catch {
      return null;
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname === "" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      safeText(officialUrl) === null ||
      safeText(artifactId) === null
    ) {
      return null;
    }
    let normalizedCapturedAt: string;
    try {
      normalizedCapturedAt = canonicalTimestamp(capturedAt, "evidence captured_at");
    } catch {
      return null;
    }
    result.push({
      official_url: parsed.toString(),
      artifact_id: artifactId,
      artifact_sha256: artifactHash,
      selected_text_sha256: selectedHash,
      captured_at: normalizedCapturedAt,
    });
  }
  if (result.length === 0) return null;
  const unique = new Map(
    result.map((item) => [
      `${item.official_url}\0${item.artifact_id}\0${item.artifact_sha256}\0${item.selected_text_sha256}\0${item.captured_at}`,
      item,
    ] as const),
  );
  return [...unique.values()].sort((left, right) =>
    compareText(canonicalJson(left), canonicalJson(right)),
  );
}

function staleOrInvalidRights(rights: ResolvedObservationRights): boolean {
  return rights.blockers.some((blocker) =>
    blocker.includes("STALE") ||
    blocker.includes("INVALID") ||
    blocker.includes("PAYLOAD_MISMATCH") ||
    blocker === "OBSERVATION_NOT_FOUND" ||
    blocker === "LEGAL_RIGHTS_SCHEMA_UNAVAILABLE",
  );
}

function rightsSuppression(rights: ResolvedObservationRights): SuppressionCategory | null {
  if (staleOrInvalidRights(rights)) return "suppressed_stale_or_invalid";
  if (rights.rights_status === "UNKNOWN") return "suppressed_unknown";
  if (
    rights.rights_status === "RESTRICTED" ||
    rights.rights_status === "WITHDRAWN" ||
    !ALLOWED_RIGHTS.has(rights.rights_status) ||
    !ALLOWED_SCOPES.has(rights.redistribution_scope) ||
    rights.license_code === "UNKNOWN" ||
    rights.license_code === "THIRD_PARTY_OR_MIXED"
  ) {
    return "suppressed_restricted";
  }
  if (!SAFE_PERSONAL_DATA.has(rights.personal_data_status)) {
    return "suppressed_personal";
  }
  if (!rights.recommendation_eligible || rights.blockers.length > 0) {
    return "suppressed_other";
  }
  return null;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const item of value) {
    const stable = stableString(item);
    if (stable === null) return null;
    result.push(stable);
  }
  return [...new Set(result)].sort(compareText);
}

function controlledObligations(
  licenseCode: LicenseCode,
  obligations: readonly string[],
): LegalSafeObligationCode[] | null {
  const normalized = obligations.map((item) => item.normalize("NFKC").trim());
  if (
    normalized.some(
      (item) => item === "" || !SAFE_OBLIGATION_CODES.has(item as LegalSafeObligationCode),
    )
  ) {
    return null;
  }
  const result = [...new Set(normalized as LegalSafeObligationCode[])].sort(compareText);
  const required = REQUIRED_KOGL_OBLIGATIONS[licenseCode] ?? [];
  if (required.some((item) => !result.includes(item))) return null;
  return result;
}

function generatedDescription(input: {
  provider: string | null;
  classification: string | null;
  formats: readonly string[];
  updateCycle: string | null;
  recordKind: CanonicalRecordKind;
}): string {
  const facts: string[] = [];
  if (input.provider) facts.push(`제공기관: ${input.provider}`);
  if (input.classification) facts.push(`분류: ${input.classification}`);
  if (input.formats.length > 0) facts.push(`형식: ${input.formats.join(", ")}`);
  if (input.updateCycle) facts.push(`갱신주기: ${input.updateCycle}`);
  if (facts.length === 0) facts.push(`레코드 유형: ${input.recordKind}`);
  return `${facts.join(" · ")}.`;
}

function legalStateEntry(
  canonicalRecordId: string,
  disposition: LegalStateEntry["disposition"],
  rights?: ResolvedObservationRights,
  sourceAuthorization?: ResolvedSourceCollectionAuthorization,
): LegalStateEntry {
  return {
    canonical_record_id: canonicalRecordId,
    disposition,
    resolution_source: rights?.resolution_source ?? "NOT_RESOLVED",
    decision_sha256: rights?.decision_sha256 ?? null,
    approval_verified: rights?.approval_verified ?? false,
    approval_policy_version: rights?.approval_policy_version ?? null,
    approval_keyring_sha256: rights?.approval_keyring_sha256 ?? null,
    approval_set_sha256: rights?.approval_set_sha256 ?? null,
    independent_approval_count: rights?.independent_approval_count ?? 0,
    required_approval_count: rights?.required_approval_count ?? 2,
    source_collection_authorization_decision_sha256:
      sourceAuthorization?.decision_sha256 ?? null,
    source_collection_authorization_approved:
      sourceAuthorization?.authorized ?? false,
    source_collection_authorization_approval_keyring_sha256:
      sourceAuthorization?.approval_keyring_sha256 ?? null,
    source_collection_authorization_approval_set_sha256:
      sourceAuthorization?.approval_set_sha256 ?? null,
    source_collection_authorization_blockers:
      [...new Set(sourceAuthorization?.blockers ?? [])].sort(compareText),
    suppression_ids: [...new Set(rights?.suppression_ids ?? [])].sort(compareText),
  };
}

function suppress(
  canonicalRecordId: string,
  suppression: SuppressionCategory,
  rights?: ResolvedObservationRights,
  sourceAuthorization?: ResolvedSourceCollectionAuthorization,
): SuppressedProjection {
  return {
    suppression,
    audit: legalStateEntry(
      canonicalRecordId,
      suppression,
      rights,
      sourceAuthorization,
    ),
  };
}

function sourceAuthorizationSuppression(
  authorization: ResolvedSourceCollectionAuthorization,
): SuppressionCategory | null {
  if (authorization.authorized) return null;
  if (
    authorization.authorization_status === "CONDITIONAL" ||
    authorization.authorization_status === "PROHIBITED" ||
    authorization.blockers.some((blocker) => [
      "SOURCE_DISABLED",
      "SOURCE_COLLECTION_AUTHORIZATION_STATUS_NOT_AUTHORIZED",
      "SOURCE_COLLECTION_AUTHORIZATION_SCOPES_NOT_EXACT",
      "SOURCE_AUTOMATED_ACCESS_NOT_ALLOWED",
      "SOURCE_METADATA_PUBLICATION_NOT_ALLOWED",
      "SOURCE_ROBOTS_ACCESS_NOT_ALLOWED",
    ].includes(blocker))
  ) {
    return "suppressed_restricted";
  }
  if (authorization.blockers.some((blocker) =>
    blocker.includes("INVALID") ||
    blocker.includes("STALE") ||
    blocker.includes("MISMATCH") ||
    blocker.includes("TAMPER") ||
    blocker.includes("SIGNATURE") ||
    blocker.includes("EVIDENCE_FILE") ||
    blocker.includes("EVIDENCE_GOVERNANCE") ||
    blocker.includes("EVIDENCE_TAKEDOWN")
  )) {
    return "suppressed_stale_or_invalid";
  }
  return "suppressed_unknown";
}

function projectRecord(
  value: unknown,
  database: DatabaseSync,
  now: string,
  canonicalRecordId: string,
  artifactBasePath: string,
  approvalTrust: LegalRightsApprovalTrustConfiguration,
  sourceAuthorizationCache: Map<string, ResolvedSourceCollectionAuthorization>,
): SafeProjection | SuppressedProjection {
  if (!isObject(value)) {
    return suppress(canonicalRecordId, "suppressed_stale_or_invalid");
  }
  const record = value as unknown as CanonicalMetadataRecord;
  if (
    record.schema_version !== SNAPSHOT_VERSION ||
    !RECORD_KINDS.has(record.record_kind) ||
    !isObject(record.source) ||
    !isObject(record.provider) ||
    !isObject(record.metadata) ||
    !isObject(record.field_evidence) ||
    !Array.isArray(record.join_key_evidence) ||
    !isObject(record.provenance)
  ) {
    return suppress(canonicalRecordId, "suppressed_stale_or_invalid");
  }
  const embeddedCanonicalRecordId = stableString(record.canonical_record_id);
  const sourceId = stableString(record.source.source_id);
  const externalId = stableString(record.source.external_id);
  const recordType = stableString(record.source.record_type);
  const observationId = stableString(record.provenance.observation_id);
  const payloadSha256 = stableString(record.provenance.payload_sha256);
  if (
    embeddedCanonicalRecordId !== canonicalRecordId ||
    sourceId === null ||
    externalId === null ||
    recordType === null ||
    observationId === null ||
    payloadSha256 === null ||
    !SHA256.test(payloadSha256)
  ) {
    return suppress(canonicalRecordId, "suppressed_stale_or_invalid");
  }

  const sourceAuthorization = sourceAuthorizationCache.get(sourceId);
  if (sourceAuthorization === undefined) {
    throw new Error(
      `canonical record source ${sourceId} is absent from manifest source counts`,
    );
  }

  const authoritativeRecord = canonicalMetadataRecordsForObservation(
    database,
    observationId,
  ).find((candidate) => candidate.canonical_record_id === canonicalRecordId);
  if (
    authoritativeRecord === undefined ||
    canonicalJson(authoritativeRecord) !== canonicalJson(value)
  ) {
    return suppress(
      canonicalRecordId,
      "suppressed_stale_or_invalid",
      undefined,
      sourceAuthorization,
    );
  }
  const sourceAuthorizationCategory =
    sourceAuthorizationSuppression(sourceAuthorization);
  if (sourceAuthorizationCategory !== null) {
    return suppress(
      canonicalRecordId,
      sourceAuthorizationCategory,
      undefined,
      sourceAuthorization,
    );
  }

  const rawLicense = stableString(record.metadata.license);
  const rights = resolveObservationRights(database, {
    observationId,
    rawLicenseSha256: rawLicense === null ? null : rawLicenseSha256(rawLicense),
    now,
    artifactBasePath,
    approvalTrust,
  });
  if (
    rights.observation_id !== observationId ||
    rights.assessed_payload_sha256 !== payloadSha256 ||
    rights.source_id !== sourceId ||
    rights.record_type !== recordType
  ) {
    return suppress(canonicalRecordId, "suppressed_stale_or_invalid", rights, sourceAuthorization);
  }
  const rightsCategory = rightsSuppression(rights);
  if (rightsCategory !== null) {
    return suppress(canonicalRecordId, rightsCategory, rights, sourceAuthorization);
  }
  if (rights.resolution_source !== "OBSERVATION_OVERRIDE") {
    return suppress(canonicalRecordId, "suppressed_unknown", rights, sourceAuthorization);
  }
  if (record.status !== "ACTIVE") {
    return suppress(canonicalRecordId, "suppressed_other", rights, sourceAuthorization);
  }
  const exactThirdPartyStatus = rights.third_party_rights_status;
  if (exactThirdPartyStatus !== "NONE_EVIDENCED") {
    return suppress(canonicalRecordId, "suppressed_other", rights, sourceAuthorization);
  }

  const fieldNames = stringArray(record.field_evidence.names);
  if (fieldNames === null || typeof record.field_evidence.authoritative !== "boolean") {
    return suppress(canonicalRecordId, "suppressed_stale_or_invalid", rights, sourceAuthorization);
  }
  const joinKeys: LegalSafeSnapshotRecord["join_keys"] = [];
  for (const item of record.join_key_evidence) {
    if (!isObject(item)) {
      return suppress(canonicalRecordId, "suppressed_stale_or_invalid", rights, sourceAuthorization);
    }
    const key = stableString(item.key);
    if (
      key === null ||
      !["EXPLICIT_PARENT_REFERENCE", "EXPLICIT_FIELD_NAME_CANDIDATE"].includes(
        String(item.basis),
      ) ||
      !["EXACT", "CANDIDATE"].includes(String(item.confidence))
    ) {
      return suppress(canonicalRecordId, "suppressed_stale_or_invalid", rights, sourceAuthorization);
    }
    joinKeys.push({
      key,
      basis: item.basis as LegalSafeSnapshotRecord["join_keys"][number]["basis"],
      confidence:
        item.confidence as LegalSafeSnapshotRecord["join_keys"][number]["confidence"],
    });
  }
  const personalFields = potentialPersonalDataFields([
    ...fieldNames,
    ...joinKeys.map((item) => item.key),
  ]);
  if (personalFields.length > 0) {
    return suppress(canonicalRecordId, "suppressed_personal", rights, sourceAuthorization);
  }

  const title = stableString(record.title);
  const providerCode = optionalStableString(record.provider.code);
  const providerName = optionalStableString(record.provider.name);
  const classification = optionalStableString(record.classification);
  const accessType = optionalStableString(record.access_type);
  const formats = stringArray(record.metadata.formats);
  const updateCycle = optionalStableString(record.metadata.update_cycle);
  const landingUrl = safeUrl(record.official_landing_url);
  if (
    title === null ||
    providerCode === undefined ||
    providerName === undefined ||
    classification === undefined ||
    accessType === undefined ||
    formats === null ||
    updateCycle === undefined ||
    landingUrl === undefined
  ) {
    return suppress(canonicalRecordId, "suppressed_stale_or_invalid", rights, sourceAuthorization);
  }
  const obligationCodes = controlledObligations(
    rights.license_code,
    rights.obligations,
  );
  if (obligationCodes === null) {
    return suppress(canonicalRecordId, "suppressed_other", rights, sourceAuthorization);
  }
  const textValues = [
    title,
    sourceId,
    externalId,
    recordType,
    ...(providerCode ? [providerCode] : []),
    ...(providerName ? [providerName] : []),
    ...(classification ? [classification] : []),
    ...(accessType ? [accessType] : []),
    ...formats,
    ...(updateCycle ? [updateCycle] : []),
    ...fieldNames,
    ...joinKeys.map((item) => item.key),
    ...obligationCodes,
  ];
  if (textValues.some((item) => safeText(item) === null)) {
    return suppress(canonicalRecordId, "suppressed_personal", rights, sourceAuthorization);
  }
  const evidence = termsEvidence(rights);
  if (
    evidence === null ||
    rights.reviewed_at === null ||
    rights.next_review_at === null ||
    rights.decision_sha256 === null ||
    !SHA256.test(rights.decision_sha256)
  ) {
    return suppress(canonicalRecordId, "suppressed_stale_or_invalid", rights, sourceAuthorization);
  }
  let reviewedAt: string;
  let nextReviewAt: string;
  try {
    reviewedAt = canonicalTimestamp(rights.reviewed_at, "rights reviewed_at");
    nextReviewAt = canonicalTimestamp(
      rights.next_review_at,
      "rights next_review_at",
    );
  } catch {
    return suppress(canonicalRecordId, "suppressed_stale_or_invalid", rights, sourceAuthorization);
  }

  const emitSchema = SCHEMA_SCOPES.has(rights.redistribution_scope);
  const safeFormats = formats.map((item) => safeText(item)!);
  const safeProviderName = providerName === null ? null : safeText(providerName)!;
  const safeClassification = classification === null
    ? null
    : safeText(classification)!;
  const safeUpdateCycle = updateCycle === null ? null : safeText(updateCycle)!;
  const safeFields = emitSchema
    ? fieldNames.map((item) => safeText(item)!).sort(compareText)
    : [];
  const safeJoinKeys = emitSchema
    ? joinKeys
        .map((item) => ({ ...item, key: safeText(item.key)! }))
        .sort((left, right) => compareText(left.key, right.key))
    : [];
  return {
    record: {
      schema_version: LEGAL_SAFE_SNAPSHOT_VERSION,
      canonical_record_id: canonicalRecordId,
      record_kind: record.record_kind,
      source: {
        source_id: safeText(sourceId)!,
        external_id: safeText(externalId)!,
        record_type: safeText(recordType)!,
      },
      title: safeText(title)!,
      description: generatedDescription({
        provider: safeProviderName,
        classification: safeClassification,
        formats: safeFormats,
        updateCycle: safeUpdateCycle,
        recordKind: record.record_kind,
      }),
      provider: {
        code: providerCode === null ? null : safeText(providerCode)!,
        name: safeProviderName,
      },
      official_landing_url: landingUrl,
      classification: safeClassification,
      access_type: accessType === null ? null : safeText(accessType)!,
      metadata: {
        formats: safeFormats.sort(compareText),
        update_cycle: safeUpdateCycle,
      },
      fields: {
        names: safeFields,
        authoritative: emitSchema && record.field_evidence.authoritative,
      },
      join_keys: safeJoinKeys,
      rights: {
        rights_status: rights.rights_status as "VERIFIED_OPEN" | "VERIFIED_CONDITIONAL",
        license_code: rights.license_code,
        scope: rights.redistribution_scope,
        personal_data_status: rights.personal_data_status as
          | "NONE_EVIDENCED"
          | "REDACTED"
          | "NOT_APPLICABLE",
        third_party_rights_status: exactThirdPartyStatus,
        obligations: obligationCodes,
        evidence,
        reviewed_at: reviewedAt,
        next_review_at: nextReviewAt,
        decision_sha256: rights.decision_sha256,
        recommendation_eligible: true,
      },
      provenance: {
        observation_id: observationId,
        payload_sha256: payloadSha256,
        source_projection_rule_version: SNAPSHOT_VERSION,
      },
    },
    audit: legalStateEntry(
      canonicalRecordId,
      "EMITTED",
      rights,
      sourceAuthorization,
    ),
  };
}

function emptyReconciliation(): LegalSafeReconciliation {
  return {
    input_count: 0,
    emitted: 0,
    suppressed_unknown: 0,
    suppressed_restricted: 0,
    suppressed_personal: 0,
    suppressed_stale_or_invalid: 0,
    suppressed_other: 0,
  };
}

function reconciles(counts: LegalSafeReconciliation): boolean {
  return counts.input_count ===
    counts.emitted +
      counts.suppressed_unknown +
      counts.suppressed_restricted +
      counts.suppressed_personal +
      counts.suppressed_stale_or_invalid +
      counts.suppressed_other;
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
    for (const stage of [...installed].reverse()) {
      rmSync(stage.target, { force: true });
    }
    for (const stage of [...backedUp].reverse()) {
      if (existsSync(stage.backup)) renameSync(stage.backup, stage.target);
    }
    throw error;
  } finally {
    for (const stage of stages) {
      rmSync(stage.temporary, { force: true });
    }
  }
  for (const stage of backedUp) rmSync(stage.backup, { force: true });
}

function writeAll(descriptor: number, value: string): void {
  const buffer = Buffer.from(value, "utf8");
  let offset = 0;
  while (offset < buffer.byteLength) {
    offset += writeSync(
      descriptor,
      buffer,
      offset,
      buffer.byteLength - offset,
    );
  }
}

function validatePaths(options: ProjectLegalSafeSnapshotOptions): {
  inputJsonlPath: string;
  inputManifestPath: string;
  databasePath: string;
  stages: [StagedFile, StagedFile, StagedFile];
} {
  const inputJsonlPath = resolve(options.inputJsonlPath);
  const inputManifestPath = resolve(options.inputManifestPath);
  const databasePath = resolve(options.databasePath);
  const stages = [
    stagedFile(options.outputJsonlPath),
    stagedFile(options.outputManifestPath),
    stagedFile(options.attestationPath),
  ] as [StagedFile, StagedFile, StagedFile];
  const protectedPaths = new Set([
    inputJsonlPath,
    inputManifestPath,
    databasePath,
  ]);
  const targets = stages.map((stage) => stage.target);
  if (
    new Set(targets).size !== targets.length ||
    targets.some((target) => protectedPaths.has(target))
  ) {
    throw new Error("legal-safe output paths must be unique and separate from inputs");
  }
  return { inputJsonlPath, inputManifestPath, databasePath, stages };
}

export async function projectLegalSafeSnapshot(
  options: ProjectLegalSafeSnapshotOptions,
): Promise<ProjectLegalSafeSnapshotResult> {
  if (options.approvalTrust === undefined || options.approvalTrust === null) {
    throw new Error("legal-safe projection requires an external approval keyring");
  }
  assertLegalRightsApprovalTrustConfiguration(options.approvalTrust);
  if (options.approvalTrust.policyVersion !== LEGAL_POLICY_VERSION) {
    throw new Error(
      `approval keyring policy ${options.approvalTrust.policyVersion} does not match ${LEGAL_POLICY_VERSION}`,
    );
  }
  if (options.approvalTrust.requiredApprovals < 2) {
    throw new Error("legal-safe projection requires at least two independent approvals");
  }
  const cutoffAt = canonicalTimestamp(options.cutoffAt, "cutoffAt");
  const now = canonicalTimestamp(options.now, "now");
  if (Date.parse(now) < Date.parse(cutoffAt)) {
    throw new Error("now cannot be earlier than cutoffAt");
  }
  const contact = legalContactUri(options.legalContactUri);
  const { inputJsonlPath, inputManifestPath, databasePath, stages } =
    validatePaths(options);
  const { manifest: sourceManifest, manifestSha256 } = parseSourceManifest(
    inputManifestPath,
    inputJsonlPath,
    cutoffAt,
  );
  for (const stage of stages) mkdirSync(dirname(stage.target), { recursive: true });

  const database = new DatabaseSync(databasePath, { readOnly: true });
  database.exec("PRAGMA query_only = ON; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 30000;");
  database.exec("BEGIN");
  let transactionOpen = true;
  const outputStage = stages[0];
  const outputDescriptor = openSync(outputStage.temporary, "wx");
  const outputDigest = createHash("sha256");
  const counts = emptyReconciliation();
  const legalStateDigest = createHash("sha256");
  legalStateDigest.update(
    `${canonicalJson({
      state_kind: "RIGHTS_APPROVAL_TRUST_CONFIGURATION",
      policy_version: options.approvalTrust.policyVersion,
      keyring_sha256: options.approvalTrust.keyringSha256,
      required_independent_approvals: options.approvalTrust.requiredApprovals,
    })}\n`,
    "utf8",
  );
  const sourceCountEntries = manifestSourceCounts(sourceManifest);
  const sourceAuthorizationCache =
    new Map<string, ResolvedSourceCollectionAuthorization>();
  const observedSourceCounts = new Map<string, number>(
    sourceCountEntries.map(([sourceId]) => [sourceId, 0]),
  );
  const emittedSourceIds = new Set<string>();
  let rightsApprovedEmittedRecordCount = 0;
  let legalValidUntil: string | null = null;
  let outputBytes = 0;
  let outputBuffer = "";
  let outputBufferBytes = 0;
  let previousRecordId: string | null = null;
  let descriptorOpen = true;
  try {
    for (const [sourceId] of sourceCountEntries) {
      const authorization = resolveSourceCollectionAuthorization(database, {
        sourceId,
        now,
        artifactBasePath: resolve(dirname(databasePath), ".."),
        approvalTrust: options.approvalTrust,
      });
      sourceAuthorizationCache.set(sourceId, authorization);
      legalStateDigest.update(
        `${canonicalJson({
          state_kind: "SOURCE_COLLECTION_AUTHORIZATION",
          source_id: sourceId,
          decision_version: SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION,
          decision_sha256: authorization.decision_sha256,
          authorized: authorization.authorized,
          approval_policy_version: authorization.approval_policy_version,
          approval_keyring_sha256: authorization.approval_keyring_sha256,
          approval_set_sha256: authorization.approval_set_sha256,
          independent_approval_count:
            authorization.independent_approval_count,
          required_approval_count: authorization.required_approval_count,
          blockers: [...authorization.blockers].sort(compareText),
        })}\n`,
        "utf8",
      );
    }
    const lines = createInterface({
      input: createReadStream(inputJsonlPath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      counts.input_count += 1;
      let parsed: unknown;
      try {
        parsed = line.trim() === "" ? null : JSON.parse(line) as unknown;
      } catch {
        parsed = null;
      }
      if (!isObject(parsed)) {
        throw new Error("canonical JSONL line must be a JSON object");
      }
      const parsedSourceId = isObject(parsed.source)
        ? stableString(parsed.source.source_id)
        : null;
      if (parsedSourceId === null || !observedSourceCounts.has(parsedSourceId)) {
        throw new Error(
          "canonical JSONL source does not match manifest source_counts",
        );
      }
      observedSourceCounts.set(
        parsedSourceId,
        observedSourceCounts.get(parsedSourceId)! + 1,
      );
      const recordId = stableString(parsed.canonical_record_id);
      if (recordId === null) {
        throw new Error("canonical JSONL record lacks canonical_record_id");
      }
      if (
        previousRecordId !== null &&
        compareText(previousRecordId, recordId) >= 0
      ) {
        throw new Error("canonical JSONL record IDs must be unique and sorted");
      }
      previousRecordId = recordId;
      const projected = projectRecord(
        parsed,
        database,
        now,
        recordId,
        resolve(dirname(databasePath), ".."),
        options.approvalTrust,
        sourceAuthorizationCache,
      );
      legalStateDigest.update(`${canonicalJson(projected.audit)}\n`, "utf8");
      if ("suppression" in projected) {
        counts[projected.suppression] += 1;
        continue;
      }
      if (
        !projected.audit.approval_verified ||
        projected.audit.decision_sha256 === null ||
        projected.audit.approval_policy_version !==
          options.approvalTrust.policyVersion ||
        projected.audit.approval_keyring_sha256 !==
          options.approvalTrust.keyringSha256 ||
        projected.audit.required_approval_count !==
          options.approvalTrust.requiredApprovals ||
        projected.audit.independent_approval_count <
          projected.audit.required_approval_count ||
        !projected.audit.source_collection_authorization_approved ||
        projected.audit.source_collection_authorization_approval_keyring_sha256 !==
          options.approvalTrust.keyringSha256
      ) {
        throw new Error(
          "legal-safe emitted record lacks exact rights or source authorization approvals",
        );
      }
      const outputLine = `${canonicalJson(projected.record)}\n`;
      const outputLineBytes = Buffer.byteLength(outputLine, "utf8");
      outputDigest.update(outputLine, "utf8");
      outputBytes += outputLineBytes;
      counts.emitted += 1;
      rightsApprovedEmittedRecordCount += 1;
      const rightsValidUntil = canonicalTimestamp(
        projected.record.rights.next_review_at,
        "emitted rights next_review_at",
      );
      if (Date.parse(rightsValidUntil) <= Date.parse(now)) {
        throw new Error("emitted rights validity must extend beyond evaluated_at");
      }
      if (
        legalValidUntil === null ||
        Date.parse(rightsValidUntil) < Date.parse(legalValidUntil)
      ) {
        legalValidUntil = rightsValidUntil;
      }
      emittedSourceIds.add(parsedSourceId);
      outputBuffer += outputLine;
      outputBufferBytes += outputLineBytes;
      if (outputBufferBytes >= 1024 * 1024) {
        writeAll(outputDescriptor, outputBuffer);
        outputBuffer = "";
        outputBufferBytes = 0;
      }
    }
    if (outputBuffer !== "") writeAll(outputDescriptor, outputBuffer);
    fsyncSync(outputDescriptor);
    closeSync(outputDescriptor);
    descriptorOpen = false;

    if (
      statSync(inputJsonlPath).size !== sourceManifest.jsonl_byte_length ||
      sha256File(inputJsonlPath) !== sourceManifest.content_sha256 ||
      sha256(readFileSync(inputManifestPath)) !== manifestSha256
    ) {
      throw new Error("canonical snapshot inputs changed during projection");
    }
    if (counts.input_count !== sourceManifest.emitted_record_count) {
      throw new Error(
        `canonical manifest count ${sourceManifest.emitted_record_count} does not match JSONL count ${counts.input_count}`,
      );
    }
    for (const [sourceId, expectedCount] of sourceCountEntries) {
      if (observedSourceCounts.get(sourceId) !== expectedCount) {
        throw new Error(
          "canonical JSONL source counts do not match manifest source_counts",
        );
      }
    }
    if (!reconciles(counts)) {
      throw new Error("legal-safe reconciliation invariant failed");
    }
    const outputSha256 = outputDigest.digest("hex");
    if (
      statSync(outputStage.temporary).size !== outputBytes ||
      sha256File(outputStage.temporary) !== outputSha256
    ) {
      throw new Error("staged legal-safe output hash verification failed");
    }
    const verifiedSourceCount = [...sourceAuthorizationCache.values()]
      .filter((authorization) => authorization.authorized).length;
    if (
      emittedSourceIds.size > verifiedSourceCount ||
      [...emittedSourceIds].some(
        (sourceId) => !sourceAuthorizationCache.get(sourceId)?.authorized,
      ) ||
      (counts.emitted > 0 && emittedSourceIds.size === 0) ||
      rightsApprovedEmittedRecordCount !== counts.emitted
    ) {
      throw new Error(
        "legal-safe emitted records do not reconcile with source authorization",
      );
    }
    for (const sourceId of [...emittedSourceIds].sort(compareText)) {
      const sourceValidUntilRaw =
        sourceAuthorizationCache.get(sourceId)?.next_review_at ?? null;
      if (sourceValidUntilRaw === null) {
        throw new Error(
          "emitted source authorization lacks next_review_at",
        );
      }
      const sourceValidUntil = canonicalTimestamp(
        sourceValidUntilRaw,
        "emitted source authorization next_review_at",
      );
      if (Date.parse(sourceValidUntil) <= Date.parse(now)) {
        throw new Error(
          "emitted source authorization validity must extend beyond evaluated_at",
        );
      }
      if (
        legalValidUntil === null ||
        Date.parse(sourceValidUntil) < Date.parse(legalValidUntil)
      ) {
        legalValidUntil = sourceValidUntil;
      }
    }
    if ((counts.emitted === 0) !== (legalValidUntil === null)) {
      throw new Error(
        "legal_valid_until must be null exactly when no records are emitted",
      );
    }
    const common: LegalSafeCommonSummary = {
      source_snapshot_version: SNAPSHOT_VERSION,
      source_epoch_id: sourceManifest.epoch_id,
      cutoff_at: cutoffAt,
      evaluated_at: now,
      legal_valid_until: legalValidUntil,
      source_content_sha256: sourceManifest.content_sha256,
      source_manifest_sha256: manifestSha256,
      legal_policy_version: LEGAL_POLICY_VERSION,
      legal_contact_uri: contact,
      legal_rights_decision_version: LEGAL_RIGHTS_DECISION_VERSION,
      legal_rights_approval_version: LEGAL_RIGHTS_APPROVAL_VERSION,
      legal_rights_approval_policy_version:
        options.approvalTrust.policyVersion,
      legal_rights_approval_keyring_sha256:
        options.approvalTrust.keyringSha256,
      legal_rights_required_independent_approvals:
        options.approvalTrust.requiredApprovals,
      legal_rights_approved_emitted_record_count:
        rightsApprovedEmittedRecordCount,
      source_collection_authorization_decision_version:
        SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION,
      source_collection_authorization_approval_policy_version:
        options.approvalTrust.policyVersion,
      source_collection_authorization_approval_keyring_sha256:
        options.approvalTrust.keyringSha256,
      source_collection_authorization_required_independent_approvals:
        options.approvalTrust.requiredApprovals,
      source_collection_authorization_evaluated_source_count:
        sourceAuthorizationCache.size,
      source_collection_authorization_verified_source_count:
        verifiedSourceCount,
      source_collection_authorization_emitted_source_count:
        emittedSourceIds.size,
      source_collection_authorization_emitted_record_count: counts.emitted,
      legal_state_sha256: legalStateDigest.digest("hex"),
      ...counts,
      output_sha256: outputSha256,
      output_bytes: outputBytes,
      output_count: counts.emitted,
      reconciliation_valid: true,
    };
    const unsignedAttestation = {
      attestation_version: LEGAL_SAFE_ATTESTATION_VERSION,
      status: "PASS" as const,
      assessment_mode: "PER_OBSERVATION_PAYLOAD_HASH_EXACT_V1" as const,
      projection_mode: "RIGHTS_FILTERED_RECONSTRUCTED_METADATA_V1" as const,
      guarantees: [
        "NO_SOURCE_DESCRIPTION_COPIED",
        "NO_RAW_LICENSE_COPIED",
        "NO_RAW_TERMS_COPIED",
        "CONTROLLED_OBLIGATION_CODES_ONLY",
        "POTENTIAL_PII_FIELDS_SUPPRESS_WHOLE_RECORD",
      ] as LegalSafeSnapshotAttestation["guarantees"],
      ...common,
    };
    const attestation: LegalSafeSnapshotAttestation = {
      ...unsignedAttestation,
      attestation_sha256: sha256(canonicalJson(unsignedAttestation)),
    };
    const manifestSummary = {
      snapshot_version: LEGAL_SAFE_SNAPSHOT_VERSION,
      ...common,
      attestation_sha256: attestation.attestation_sha256,
    };
    const manifest: LegalSafeSnapshotManifest = {
      ...manifestSummary,
      summary_sha256: sha256(canonicalJson(manifestSummary)),
    };
    writeStagedText(stages[1], `${canonicalJson(manifest)}\n`);
    writeStagedText(stages[2], `${canonicalJson(attestation)}\n`);
    database.exec("COMMIT");
    transactionOpen = false;
    commitStagedFiles(stages);
    return { manifest, attestation };
  } catch (error) {
    for (const stage of stages) {
      rmSync(stage.temporary, { force: true });
    }
    throw error;
  } finally {
    if (descriptorOpen) closeSync(outputDescriptor);
    if (transactionOpen) database.exec("ROLLBACK");
    database.close();
  }
}
