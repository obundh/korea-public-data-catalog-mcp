import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { canonicalJson } from "./canonical-metadata-snapshot-lib.js";
import {
  verifyLegalRightsApprovals,
  type LegalRightsApprovalBlocker,
} from "./legal-rights-approval-lib.js";
import {
  assertLegalRightsApprovalTrustConfiguration,
  type LegalRightsApprovalTrustConfiguration,
} from "./legal-rights-keyring-lib.js";
export { LEGAL_RIGHTS_DECISION_VERSION } from "./legal-rights-decision-version.js";
import { LEGAL_RIGHTS_DECISION_VERSION } from "./legal-rights-decision-version.js";

export type RightsStatus =
  | "UNKNOWN"
  | "VERIFIED_OPEN"
  | "VERIFIED_CONDITIONAL"
  | "RESTRICTED"
  | "WITHDRAWN";

export type LicenseCode =
  | "UNKNOWN"
  | "KOGL_0"
  | "KOGL_1"
  | "KOGL_2"
  | "KOGL_3"
  | "KOGL_4"
  | "CUSTOM"
  | "THIRD_PARTY_OR_MIXED"
  | "NOT_APPLICABLE";

export type RedistributionScope =
  | "UNKNOWN"
  | "NONE"
  | "LINK_ONLY"
  | "METADATA_ONLY"
  | "METADATA_AND_SCHEMA"
  | "DATA_AND_DERIVATIVES";

export type PersonalDataStatus =
  | "UNKNOWN"
  | "NONE_EVIDENCED"
  | "POTENTIAL"
  | "PRESENT"
  | "REDACTED"
  | "NOT_APPLICABLE";

export type LegalRightsResolutionSource =
  | "NOT_STATED"
  | "SOURCE_POLICY"
  | "OBSERVATION_OVERRIDE"
  | "SUPPRESSION";

export type LegalRightsBlocker =
  | "LEGAL_RIGHTS_SCHEMA_UNAVAILABLE"
  | "OBSERVATION_NOT_FOUND"
  | "RIGHTS_NOT_STATED"
  | "RAW_LICENSE_NOT_STATED"
  | "OBSERVATION_ASSESSMENT_PAYLOAD_MISMATCH"
  | "OBSERVATION_ASSESSMENT_INVALID"
  | "OBSERVATION_ASSESSMENT_STALE"
  | "SOURCE_POLICY_NOT_STATED"
  | "SOURCE_POLICY_AMBIGUOUS"
  | "SOURCE_POLICY_INVALID"
  | "SOURCE_POLICY_STALE"
  | "TERMS_EVIDENCE_NOT_STATED"
  | "TERMS_EVIDENCE_INVALID"
  | "TERMS_EVIDENCE_STALE"
  | "TERMS_EVIDENCE_ITEM_INVALID"
  | "TERMS_EVIDENCE_OFFICIAL_URL_INVALID"
  | "TERMS_EVIDENCE_CAPTURED_AT_INVALID"
  | "TERMS_EVIDENCE_CAPTURED_AT_FUTURE"
  | "TERMS_EVIDENCE_ARTIFACT_ID_MISSING"
  | "TERMS_EVIDENCE_ARTIFACT_SHA256_INVALID"
  | "TERMS_EVIDENCE_SELECTED_TEXT_SHA256_INVALID"
  | "TERMS_EVIDENCE_SELECTION_RANGE_INVALID"
  | "TERMS_EVIDENCE_SELECTED_TEXT_SHA256_MISMATCH"
  | "TERMS_EVIDENCE_ARTIFACT_NOT_FOUND"
  | "TERMS_EVIDENCE_ARTIFACT_SHA256_MISMATCH"
  | "TERMS_EVIDENCE_ARTIFACT_FILE_PATH_INVALID"
  | "TERMS_EVIDENCE_ARTIFACT_FILE_MISSING"
  | "TERMS_EVIDENCE_ARTIFACT_FILE_SIZE_MISMATCH"
  | "TERMS_EVIDENCE_ARTIFACT_FILE_SHA256_MISMATCH"
  | "TERMS_EVIDENCE_OFFICIAL_URL_MISMATCH"
  | "TERMS_EVIDENCE_CAPTURED_AT_MISMATCH"
  | "TERMS_EVIDENCE_ARTIFACT_GOVERNANCE_MISSING"
  | "TERMS_EVIDENCE_ARTIFACT_SCAN_NOT_READY"
  | "TERMS_EVIDENCE_ARTIFACT_REDACTION_NOT_READY"
  | "RIGHTS_STATUS_NOT_ELIGIBLE"
  | "LICENSE_NOT_ELIGIBLE"
  | "REDISTRIBUTION_SCOPE_NOT_ELIGIBLE"
  | "PERSONAL_DATA_STATUS_BLOCKED"
  | "CONDITIONAL_OBLIGATIONS_NOT_STATED"
  | "SOURCE_POLICY_AI_TRAINING_ONLY"
  | "SOURCE_POLICY_THIRD_PARTY_RIGHTS_BLOCKED"
  | "ASSESSMENT_NOT_RECOMMENDATION_ELIGIBLE"
  | "RIGHTS_APPROVAL_CONFIGURATION_MISSING"
  | "RIGHTS_APPROVAL_CONFIGURATION_INVALID"
  | "RIGHTS_APPROVAL_DECISION_CONTEXT_INVALID"
  | "RIGHTS_APPROVAL_STORAGE_INVALID"
  | "LEGAL_SUPPRESSION_ACTIVE"
  | "RAW_ARTIFACT_TAKEDOWN_ACTIVE"
  | LegalRightsApprovalBlocker;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ResolveObservationRightsInput {
  observationId: string;
  rawLicenseSha256?: string | null;
  artifactIds?: readonly string[];
  now?: string;
  artifactBasePath?: string;
  approvalTrust?: LegalRightsApprovalTrustConfiguration;
}

export interface ResolvedObservationRights {
  observation_id: string;
  source_id: string | null;
  record_type: string | null;
  assessed_payload_sha256: string | null;
  resolution_source: LegalRightsResolutionSource;
  policy_id: string | null;
  rights_status: RightsStatus;
  license_code: LicenseCode;
  redistribution_scope: RedistributionScope;
  personal_data_status: PersonalDataStatus;
  third_party_rights_status: "UNKNOWN" | "NONE_EVIDENCED" | "PRESENT";
  obligations: string[];
  terms_evidence: JsonValue[];
  assessment_basis: string;
  reviewed_at: string | null;
  next_review_at: string | null;
  decision_sha256: string | null;
  approval_verified: boolean;
  approval_policy_version: string | null;
  approval_keyring_sha256: string | null;
  approval_set_sha256: string | null;
  independent_approval_count: number;
  required_approval_count: number;
  recommendation_eligible: boolean;
  blockers: LegalRightsBlocker[];
  suppression_ids: string[];
}

export interface ObservationRightsDecisionInput {
  observation_id: string;
  assessed_payload_sha256: string;
  policy_id: string | null;
  rights_status: RightsStatus;
  license_code: LicenseCode;
  redistribution_scope: RedistributionScope;
  personal_data_status: PersonalDataStatus;
  third_party_rights_status: "UNKNOWN" | "NONE_EVIDENCED" | "PRESENT";
  obligations: readonly string[];
  terms_evidence: readonly JsonValue[];
  assessment_basis: string;
  reviewed_at: string;
  next_review_at: string;
  recommendation_eligible: boolean;
}

export interface SourceRightsPolicyDecisionInput {
  policy_id: string;
  source_id: string;
  record_type: string;
  raw_license_sha256: string;
  rights_status: RightsStatus;
  license_code: LicenseCode;
  redistribution_scope: RedistributionScope;
  personal_data_status: PersonalDataStatus;
  commercial_use_allowed: number | null;
  modification_allowed: number | null;
  attribution_required: number;
  ai_training_only: number;
  third_party_rights_status: "UNKNOWN" | "NONE_EVIDENCED" | "PRESENT";
  obligations: readonly string[];
  terms_evidence: readonly JsonValue[];
  assessment_basis: string;
  reviewed_at: string;
  next_review_at: string;
  enabled: number;
}

interface ObservationRow {
  observation_id: string;
  source_id: string;
  record_type: string;
  payload_sha256: string;
}

interface CommonAssessmentRow {
  policy_id: string | null;
  rights_status: RightsStatus;
  license_code: LicenseCode;
  redistribution_scope: RedistributionScope;
  personal_data_status: PersonalDataStatus;
  third_party_rights_status: "UNKNOWN" | "NONE_EVIDENCED" | "PRESENT";
  obligations_json: string;
  terms_evidence_json: string;
  assessment_basis: string;
  reviewed_at: string;
  next_review_at: string;
  decision_sha256: string;
}

interface ObservationAssessmentRow extends CommonAssessmentRow {
  observation_id: string;
  assessed_payload_sha256: string;
  recommendation_eligible: number;
}

interface SourcePolicyRow extends CommonAssessmentRow {
  source_id: string;
  record_type: string;
  raw_license_sha256: string;
  commercial_use_allowed: number | null;
  modification_allowed: number | null;
  attribution_required: number;
  ai_training_only: number;
  enabled: number;
}

interface SuppressionRow {
  suppression_id: string;
  target_type: "SOURCE" | "OBSERVATION" | "ARTIFACT";
  action: "SUPPRESS_PUBLIC" | "QUARANTINE_RAW" | "PURGE_REQUESTED";
  effective_at: string;
  expires_at: string | null;
}

interface ApprovalRow {
  approval_id: string;
  envelope_sha256: string;
  envelope_json: string;
  recorded_at: string;
}

interface ResolvedApprovalState {
  verified: boolean;
  policyVersion: string | null;
  keyringSha256: string | null;
  approvalSetSha256: string | null;
  independentApprovalCount: number;
  requiredApprovalCount: number;
  blockers: LegalRightsBlocker[];
}

interface ParsedAssessment {
  obligations: string[];
  termsEvidence: JsonValue[];
  blockers: LegalRightsBlocker[];
}

interface EvidenceArtifactExpectation {
  artifactId: string;
  artifactSha256: string;
  officialUrl: string;
  capturedAt: string;
  selectedTextSha256: string;
  selectionByteStart: number;
  selectionByteEnd: number;
}

interface EvidenceArtifactRow {
  artifact_id: string;
  official_url: string;
  local_path: string;
  fetched_at: string;
  byte_length: number;
  sha256: string;
  pii_scan_status: string | null;
  secret_scan_status: string | null;
  redaction_status: string | null;
  takedown_status: string | null;
}

const SHA256 = /^[a-f0-9]{64}$/u;
const RECOMMENDABLE_RIGHTS = new Set<RightsStatus>([
  "VERIFIED_OPEN",
  "VERIFIED_CONDITIONAL",
]);
const RECOMMENDABLE_SCOPES = new Set<RedistributionScope>([
  "METADATA_ONLY",
  "METADATA_AND_SCHEMA",
  "DATA_AND_DERIVATIVES",
]);
const SAFE_PERSONAL_DATA = new Set<PersonalDataStatus>([
  "NONE_EVIDENCED",
  "REDACTED",
  "NOT_APPLICABLE",
]);
const ACTIVE_TAKEDOWN_STATUSES = new Set([
  "REQUESTED",
  "SUPPRESSED",
  "PURGE_APPROVED",
  "PURGED",
]);
const READY_SCAN_STATUSES = new Set(["PASS", "REDACTED"]);
const READY_REDACTION_STATUSES = new Set(["NOT_REQUIRED", "COMPLETE"]);

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function canonicalDecisionSha256(value: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

export function observationRightsDecisionSha256(
  input: ObservationRightsDecisionInput,
): string {
  return canonicalDecisionSha256({
    decision_version: LEGAL_RIGHTS_DECISION_VERSION,
    decision_kind: "OBSERVATION_OVERRIDE",
    ...input,
    obligations: [...input.obligations],
    terms_evidence: [...input.terms_evidence],
  });
}

export function sourceRightsPolicyDecisionSha256(
  input: SourceRightsPolicyDecisionInput,
): string {
  return canonicalDecisionSha256({
    decision_version: LEGAL_RIGHTS_DECISION_VERSION,
    decision_kind: "SOURCE_POLICY",
    ...input,
    obligations: [...input.obligations],
    terms_evidence: [...input.terms_evidence],
  });
}

function tableExists(database: DatabaseSync, name: string): boolean {
  return database
    .prepare(
      `SELECT 1 AS present
       FROM sqlite_schema
       WHERE type = 'table' AND name = ?`,
    )
    .get(name) !== undefined;
}

function timestamp(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveNow(value: string | undefined): number {
  const resolved = value ?? new Date().toISOString();
  const parsed = timestamp(resolved);
  if (parsed === null) throw new Error("now must be an ISO-compatible timestamp");
  return parsed;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== "object") return false;
  return Object.values(value as Record<string, unknown>).every(isJsonValue);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseObligations(value: string): {
  value: string[];
  valid: boolean;
} {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      return { value: [], valid: false };
    }
    return {
      value: unique(parsed.map((item) => item.trim()).filter(Boolean)),
      valid: true,
    };
  } catch {
    return { value: [], valid: false };
  }
}

function parseTermsEvidence(value: string): {
  value: JsonValue[];
  valid: boolean;
} {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.every(isJsonValue)
      ? { value: parsed, valid: true }
      : { value: [], valid: false };
  } catch {
    return { value: [], valid: false };
  }
}

function evidenceStale(evidence: readonly JsonValue[], now: number): boolean {
  for (const item of evidence) {
    if (item === null || Array.isArray(item) || typeof item !== "object") continue;
    for (const field of ["expires_at", "next_review_at", "valid_until"] as const) {
      const value = item[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string") return true;
      const parsed = timestamp(value);
      if (parsed === null || parsed <= now) return true;
    }
  }
  return false;
}

function parseAssessment(
  row: CommonAssessmentRow,
  now: number,
  invalidBlocker: "OBSERVATION_ASSESSMENT_INVALID" | "SOURCE_POLICY_INVALID",
  staleBlocker: "OBSERVATION_ASSESSMENT_STALE" | "SOURCE_POLICY_STALE",
): ParsedAssessment {
  const blockers: LegalRightsBlocker[] = [];
  const obligations = parseObligations(row.obligations_json);
  const termsEvidence = parseTermsEvidence(row.terms_evidence_json);
  if (!obligations.valid) blockers.push(invalidBlocker);
  if (!termsEvidence.valid) blockers.push("TERMS_EVIDENCE_INVALID", invalidBlocker);
  if (!SHA256.test(row.decision_sha256) || row.assessment_basis.trim() === "") {
    blockers.push(invalidBlocker);
  }
  const reviewedAt = timestamp(row.reviewed_at);
  const nextReviewAt = timestamp(row.next_review_at);
  if (reviewedAt === null || nextReviewAt === null || reviewedAt > now) {
    blockers.push(invalidBlocker);
  } else if (nextReviewAt <= now) {
    blockers.push(staleBlocker);
  }
  if (termsEvidence.valid && evidenceStale(termsEvidence.value, now)) {
    blockers.push("TERMS_EVIDENCE_STALE", staleBlocker);
  }
  if (
    RECOMMENDABLE_RIGHTS.has(row.rights_status) &&
    termsEvidence.valid &&
    termsEvidence.value.length === 0
  ) {
    blockers.push("TERMS_EVIDENCE_NOT_STATED", invalidBlocker);
  }
  return {
    obligations: obligations.value,
    termsEvidence: termsEvidence.value,
    blockers: unique(blockers),
  };
}

function emptyApprovalState(
  trust: LegalRightsApprovalTrustConfiguration | undefined,
  blockers: readonly LegalRightsBlocker[] = [],
): ResolvedApprovalState {
  return {
    verified: false,
    policyVersion: trust?.policyVersion ?? null,
    keyringSha256: trust?.keyringSha256 ?? null,
    approvalSetSha256: null,
    independentApprovalCount: 0,
    requiredApprovalCount: trust?.requiredApprovals ?? 2,
    blockers: unique(blockers),
  };
}

function verifyStoredApprovals(
  database: DatabaseSync,
  row: CommonAssessmentRow,
  trust: LegalRightsApprovalTrustConfiguration | undefined,
  now: number,
): ResolvedApprovalState {
  if (trust === undefined) {
    return emptyApprovalState(undefined, ["RIGHTS_APPROVAL_CONFIGURATION_MISSING"]);
  }
  try {
    assertLegalRightsApprovalTrustConfiguration(trust);
  } catch {
    return emptyApprovalState(trust, ["RIGHTS_APPROVAL_CONFIGURATION_INVALID"]);
  }
  const rows = database.prepare(
    `SELECT approval_id, envelope_sha256, envelope_json, recorded_at
     FROM legal_rights_approval
     WHERE decision_sha256 = ?
     ORDER BY approval_id`,
  ).all(row.decision_sha256) as unknown as ApprovalRow[];
  const approvals: unknown[] = [];
  const storageBlockers: LegalRightsBlocker[] = [];
  for (const approval of rows) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(approval.envelope_json) as unknown;
      const digest = createHash("sha256")
        .update(canonicalJson(parsed), "utf8")
        .digest("hex");
      if (!SHA256.test(approval.envelope_sha256) || digest !== approval.envelope_sha256) {
        storageBlockers.push("RIGHTS_APPROVAL_STORAGE_INVALID");
      }
      const approvedAt =
        isObject(parsed) && typeof parsed.approved_at === "string"
          ? timestamp(parsed.approved_at)
          : null;
      const recordedAt = timestamp(approval.recorded_at);
      if (
        approvedAt === null ||
        recordedAt === null ||
        new Date(recordedAt).toISOString() !== approval.recorded_at ||
        recordedAt < approvedAt ||
        recordedAt > now
      ) {
        storageBlockers.push("RIGHTS_APPROVAL_STORAGE_INVALID");
      }
    } catch {
      storageBlockers.push("RIGHTS_APPROVAL_STORAGE_INVALID");
    }
    approvals.push(parsed);
  }
  let verification;
  try {
    verification = verifyLegalRightsApprovals({
      decisionSha256: row.decision_sha256,
      reviewedAt: row.reviewed_at,
      evaluatedAt: new Date(now).toISOString(),
      policyVersion: trust.policyVersion,
      approvals,
      trustedKeys: trust.trustedKeys,
      requiredApprovals: trust.requiredApprovals,
    });
  } catch {
    return emptyApprovalState(trust, [
      ...storageBlockers,
      "RIGHTS_APPROVAL_DECISION_CONTEXT_INVALID",
    ]);
  }
  const blockers = unique<LegalRightsBlocker>([
    ...storageBlockers,
    ...verification.blockers,
  ]);
  return {
    verified: verification.approved && storageBlockers.length === 0,
    policyVersion: trust.policyVersion,
    keyringSha256: trust.keyringSha256,
    approvalSetSha256: verification.accepted_approval_set_sha256,
    independentApprovalCount: verification.independent_approval_count,
    requiredApprovalCount: verification.required_approvals,
    blockers,
  };
}

function unknownResult(
  observationId: string,
  observation: ObservationRow | null,
  blockers: readonly LegalRightsBlocker[],
): ResolvedObservationRights {
  return {
    observation_id: observationId,
    source_id: observation?.source_id ?? null,
    record_type: observation?.record_type ?? null,
    assessed_payload_sha256: observation?.payload_sha256 ?? null,
    resolution_source: "NOT_STATED",
    policy_id: null,
    rights_status: "UNKNOWN",
    license_code: "UNKNOWN",
    redistribution_scope: "UNKNOWN",
    personal_data_status: "UNKNOWN",
    third_party_rights_status: "UNKNOWN",
    obligations: [],
    terms_evidence: [],
    assessment_basis: "NOT_STATED",
    reviewed_at: null,
    next_review_at: null,
    decision_sha256: null,
    approval_verified: false,
    approval_policy_version: null,
    approval_keyring_sha256: null,
    approval_set_sha256: null,
    independent_approval_count: 0,
    required_approval_count: 2,
    recommendation_eligible: false,
    blockers: unique(blockers),
    suppression_ids: [],
  };
}

function suppressionResult(
  observation: ObservationRow,
  suppressionIds: readonly string[],
  blocker: "LEGAL_SUPPRESSION_ACTIVE" | "RAW_ARTIFACT_TAKEDOWN_ACTIVE",
): ResolvedObservationRights {
  return {
    observation_id: observation.observation_id,
    source_id: observation.source_id,
    record_type: observation.record_type,
    assessed_payload_sha256: observation.payload_sha256,
    resolution_source: "SUPPRESSION",
    policy_id: null,
    rights_status: "WITHDRAWN",
    license_code: "UNKNOWN",
    redistribution_scope: "NONE",
    personal_data_status: "UNKNOWN",
    third_party_rights_status: "UNKNOWN",
    obligations: [],
    terms_evidence: [],
    assessment_basis: "ACTIVE_LEGAL_SUPPRESSION",
    reviewed_at: null,
    next_review_at: null,
    decision_sha256: null,
    approval_verified: false,
    approval_policy_version: null,
    approval_keyring_sha256: null,
    approval_set_sha256: null,
    independent_approval_count: 0,
    required_approval_count: 2,
    recommendation_eligible: false,
    blockers: [blocker],
    suppression_ids: unique(suppressionIds).sort(),
  };
}

function effectiveSuppression(row: SuppressionRow, now: number): boolean {
  const effectiveAt = timestamp(row.effective_at);
  if (effectiveAt === null) return true;
  if (effectiveAt > now) return false;
  if (row.expires_at === null) return true;
  const expiresAt = timestamp(row.expires_at);
  return expiresAt === null || expiresAt > now;
}

function activeSuppressions(
  database: DatabaseSync,
  observation: ObservationRow,
  artifactIds: readonly string[],
  now: number,
): SuppressionRow[] {
  const artifactClause = artifactIds.length === 0
    ? ""
    : ` OR (target_type = 'ARTIFACT' AND artifact_id IN (${artifactIds.map(() => "?").join(", ")}))`;
  return (database
    .prepare(
      `SELECT suppression_id, target_type, action, effective_at, expires_at
       FROM legal_suppression
       WHERE active = 1 AND (
         (target_type = 'SOURCE' AND source_id = ?)
         OR (target_type = 'OBSERVATION' AND observation_id = ?)
         OR (target_type = 'ARTIFACT' AND artifact_id IN (
           SELECT artifact_id FROM raw_artifact WHERE source_id = ?
         ))
         ${artifactClause}
       )
       ORDER BY suppression_id`,
    )
    .all(
      observation.source_id,
      observation.observation_id,
      observation.source_id,
      ...artifactIds,
    ) as unknown as SuppressionRow[])
    .filter((row) => effectiveSuppression(row, now));
}

function activeArtifactTakedowns(
  database: DatabaseSync,
  sourceId: string,
  artifactIds: readonly string[],
): string[] {
  const explicitClause = artifactIds.length === 0
    ? ""
    : ` OR a.artifact_id IN (${artifactIds.map(() => "?").join(", ")})`;
  return (database
    .prepare(
      `SELECT a.artifact_id, g.takedown_status
       FROM raw_artifact a
       JOIN raw_artifact_governance g ON g.artifact_id = a.artifact_id
       WHERE a.source_id = ? ${explicitClause}
       ORDER BY a.artifact_id`,
    )
    .all(sourceId, ...artifactIds) as unknown as Array<{
      artifact_id: string;
      takedown_status: string;
    }>)
    .filter((row) => ACTIVE_TAKEDOWN_STATUSES.has(row.takedown_status))
    .map((row) => row.artifact_id);
}

function evidenceArtifactIds(evidence: readonly JsonValue[]): string[] {
  return unique(
    evidence.flatMap((item) => {
      if (item === null || Array.isArray(item) || typeof item !== "object") return [];
      return typeof item.artifact_id === "string" && item.artifact_id.trim() !== ""
        ? [item.artifact_id.trim()]
        : [];
    }),
  ).sort();
}

function validHttpsUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" &&
      parsed.hostname !== "" &&
      parsed.username === "" &&
      parsed.password === "";
  } catch {
    return false;
  }
}

function normalizedHttpsUrl(value: string): string | null {
  if (!validHttpsUrl(value)) return null;
  return new URL(value).toString();
}

function verifiedArtifactFile(
  row: EvidenceArtifactRow,
  artifactBasePath: string | undefined,
): {
  blockers: LegalRightsBlocker[];
  readSelection(start: number, end: number): Buffer | null;
  close(): void;
} {
  const blockers: LegalRightsBlocker[] = [];
  const base = resolve(artifactBasePath ?? process.cwd());
  const path = isAbsolute(row.local_path)
    ? resolve(row.local_path)
    : resolve(base, row.local_path);
  if (
    row.local_path.trim() === "" ||
    (artifactBasePath !== undefined &&
      path !== base &&
      !path.startsWith(`${base}${sep}`)) ||
    (!isAbsolute(row.local_path) &&
      path !== base &&
      !path.startsWith(`${base}${sep}`))
  ) {
    return {
      blockers: ["TERMS_EVIDENCE_ARTIFACT_FILE_PATH_INVALID"],
      readSelection: () => null,
      close: () => undefined,
    };
  }
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch {
    return {
      blockers: ["TERMS_EVIDENCE_ARTIFACT_FILE_MISSING"],
      readSelection: () => null,
      close: () => undefined,
    };
  }
  try {
    const stat = statSync(path);
    if (!stat.isFile()) blockers.push("TERMS_EVIDENCE_ARTIFACT_FILE_PATH_INVALID");
    if (stat.size !== row.byte_length) {
      blockers.push("TERMS_EVIDENCE_ARTIFACT_FILE_SIZE_MISMATCH");
    }
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (true) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      digest.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (digest.digest("hex") !== row.sha256) {
      blockers.push("TERMS_EVIDENCE_ARTIFACT_FILE_SHA256_MISMATCH");
    }
    return {
      blockers,
      readSelection(start: number, end: number): Buffer | null {
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          end <= start ||
          end > stat.size
        ) {
          return null;
        }
        const selection = Buffer.allocUnsafe(end - start);
        let offset = 0;
        while (offset < selection.length) {
          const bytesRead = readSync(
            descriptor,
            selection,
            offset,
            selection.length - offset,
            start + offset,
          );
          if (bytesRead === 0) return null;
          offset += bytesRead;
        }
        return selection;
      },
      close(): void {
        closeSync(descriptor);
      },
    };
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

function validateRecommendableTermsEvidence(
  database: DatabaseSync,
  evidence: readonly JsonValue[],
  now: number,
  artifactBasePath: string | undefined,
): LegalRightsBlocker[] {
  const blockers: LegalRightsBlocker[] = [];
  const expectations: EvidenceArtifactExpectation[] = [];
  for (const item of evidence) {
    if (item === null || Array.isArray(item) || typeof item !== "object") {
      blockers.push("TERMS_EVIDENCE_ITEM_INVALID");
      continue;
    }
    const officialUrl = typeof item.official_url === "string"
      ? item.official_url
      : "";
    if (!validHttpsUrl(officialUrl)) {
      blockers.push("TERMS_EVIDENCE_OFFICIAL_URL_INVALID");
    }
    const capturedAtText = typeof item.captured_at === "string"
      ? item.captured_at
      : "";
    if (capturedAtText === "") {
      blockers.push("TERMS_EVIDENCE_CAPTURED_AT_INVALID");
    } else {
      const capturedAt = timestamp(capturedAtText);
      if (capturedAt === null) {
        blockers.push("TERMS_EVIDENCE_CAPTURED_AT_INVALID");
      } else if (capturedAt > now) {
        blockers.push("TERMS_EVIDENCE_CAPTURED_AT_FUTURE");
      }
    }
    const artifactId = typeof item.artifact_id === "string"
      ? item.artifact_id.trim()
      : "";
    if (artifactId === "") blockers.push("TERMS_EVIDENCE_ARTIFACT_ID_MISSING");
    const artifactSha256 = typeof item.artifact_sha256 === "string"
      ? item.artifact_sha256
      : "";
    if (!SHA256.test(artifactSha256)) {
      blockers.push("TERMS_EVIDENCE_ARTIFACT_SHA256_INVALID");
    }
    const selectedTextSha256 = typeof item.selected_text_sha256 === "string"
      ? item.selected_text_sha256
      : "";
    if (!SHA256.test(selectedTextSha256)) {
      blockers.push("TERMS_EVIDENCE_SELECTED_TEXT_SHA256_INVALID");
    }
    const selectionByteStart = item.selection_byte_start;
    const selectionByteEnd = item.selection_byte_end;
    if (
      typeof selectionByteStart !== "number" ||
      !Number.isSafeInteger(selectionByteStart) ||
      selectionByteStart < 0 ||
      typeof selectionByteEnd !== "number" ||
      !Number.isSafeInteger(selectionByteEnd) ||
      selectionByteEnd <= selectionByteStart
    ) {
      blockers.push("TERMS_EVIDENCE_SELECTION_RANGE_INVALID");
    }
    if (
      artifactId !== "" &&
      SHA256.test(artifactSha256) &&
      validHttpsUrl(officialUrl) &&
      timestamp(capturedAtText) !== null &&
      SHA256.test(selectedTextSha256) &&
      typeof selectionByteStart === "number" &&
      Number.isSafeInteger(selectionByteStart) &&
      selectionByteStart >= 0 &&
      typeof selectionByteEnd === "number" &&
      Number.isSafeInteger(selectionByteEnd) &&
      selectionByteEnd > selectionByteStart
    ) {
      expectations.push({
        artifactId,
        artifactSha256,
        officialUrl,
        capturedAt: capturedAtText,
        selectedTextSha256,
        selectionByteStart,
        selectionByteEnd,
      });
    }
  }

  const artifactIds = unique(expectations.map((item) => item.artifactId)).sort();
  if (artifactIds.length === 0) return unique(blockers);
  const rows = database
    .prepare(
      `SELECT a.artifact_id, a.official_url, a.local_path, a.fetched_at,
              a.byte_length, a.sha256,
              g.pii_scan_status, g.secret_scan_status,
              g.redaction_status, g.takedown_status
       FROM raw_artifact a
       LEFT JOIN raw_artifact_governance g ON g.artifact_id = a.artifact_id
       WHERE a.artifact_id IN (${artifactIds.map(() => "?").join(", ")})
       ORDER BY a.artifact_id`,
    )
    .all(...artifactIds) as unknown as EvidenceArtifactRow[];
  const rowsById = new Map(rows.map((row) => [row.artifact_id, row]));
  for (const expectation of expectations) {
    const row = rowsById.get(expectation.artifactId);
    if (row === undefined) {
      blockers.push("TERMS_EVIDENCE_ARTIFACT_NOT_FOUND");
      continue;
    }
    if (row.sha256 !== expectation.artifactSha256) {
      blockers.push("TERMS_EVIDENCE_ARTIFACT_SHA256_MISMATCH");
    }
    if (
      normalizedHttpsUrl(row.official_url) !==
      normalizedHttpsUrl(expectation.officialUrl)
    ) {
      blockers.push("TERMS_EVIDENCE_OFFICIAL_URL_MISMATCH");
    }
    if (
      timestamp(row.fetched_at) === null ||
      timestamp(row.fetched_at) !== timestamp(expectation.capturedAt)
    ) {
      blockers.push("TERMS_EVIDENCE_CAPTURED_AT_MISMATCH");
    }
    const artifactFile = verifiedArtifactFile(row, artifactBasePath);
    blockers.push(...artifactFile.blockers);
    try {
      const selection = artifactFile.readSelection(
        expectation.selectionByteStart,
        expectation.selectionByteEnd,
      );
      if (selection === null) {
        blockers.push("TERMS_EVIDENCE_SELECTION_RANGE_INVALID");
      } else if (createHash("sha256").update(selection).digest("hex") !==
        expectation.selectedTextSha256) {
        blockers.push("TERMS_EVIDENCE_SELECTED_TEXT_SHA256_MISMATCH");
      }
    } finally {
      artifactFile.close();
    }
    if (
      row.pii_scan_status === null ||
      row.secret_scan_status === null ||
      row.redaction_status === null ||
      row.takedown_status === null
    ) {
      blockers.push("TERMS_EVIDENCE_ARTIFACT_GOVERNANCE_MISSING");
    } else if (
      !READY_SCAN_STATUSES.has(row.pii_scan_status) ||
      !READY_SCAN_STATUSES.has(row.secret_scan_status)
    ) {
      blockers.push("TERMS_EVIDENCE_ARTIFACT_SCAN_NOT_READY");
    }
    if (
      row.redaction_status !== null &&
      !READY_REDACTION_STATUSES.has(row.redaction_status)
    ) {
      blockers.push("TERMS_EVIDENCE_ARTIFACT_REDACTION_NOT_READY");
    }
  }
  return unique(blockers);
}

function eligibilityBlockers(
  row: CommonAssessmentRow,
  parsed: ParsedAssessment,
  options: {
    storedEligibility?: number;
    aiTrainingOnly?: number;
  },
): LegalRightsBlocker[] {
  const blockers: LegalRightsBlocker[] = [];
  if (!RECOMMENDABLE_RIGHTS.has(row.rights_status)) {
    blockers.push("RIGHTS_STATUS_NOT_ELIGIBLE");
  }
  if (row.license_code === "UNKNOWN" || row.license_code === "THIRD_PARTY_OR_MIXED") {
    blockers.push("LICENSE_NOT_ELIGIBLE");
  }
  if (!RECOMMENDABLE_SCOPES.has(row.redistribution_scope)) {
    blockers.push("REDISTRIBUTION_SCOPE_NOT_ELIGIBLE");
  }
  if (!SAFE_PERSONAL_DATA.has(row.personal_data_status)) {
    blockers.push("PERSONAL_DATA_STATUS_BLOCKED");
  }
  if (row.rights_status === "VERIFIED_CONDITIONAL" && parsed.obligations.length === 0) {
    blockers.push("CONDITIONAL_OBLIGATIONS_NOT_STATED");
  }
  if (parsed.termsEvidence.length === 0) blockers.push("TERMS_EVIDENCE_NOT_STATED");
  if (options.aiTrainingOnly === 1) blockers.push("SOURCE_POLICY_AI_TRAINING_ONLY");
  if (row.third_party_rights_status !== "NONE_EVIDENCED") {
    blockers.push("SOURCE_POLICY_THIRD_PARTY_RIGHTS_BLOCKED");
  }
  if (options.storedEligibility === 0) {
    blockers.push("ASSESSMENT_NOT_RECOMMENDATION_ELIGIBLE");
  }
  return unique([...parsed.blockers, ...blockers]);
}

function resolvedResult(
  observation: ObservationRow,
  row: CommonAssessmentRow,
  parsed: ParsedAssessment,
  source: "SOURCE_POLICY" | "OBSERVATION_OVERRIDE",
  blockers: readonly LegalRightsBlocker[],
  approval: ResolvedApprovalState,
): ResolvedObservationRights {
  return {
    observation_id: observation.observation_id,
    source_id: observation.source_id,
    record_type: observation.record_type,
    assessed_payload_sha256: observation.payload_sha256,
    resolution_source: source,
    policy_id: row.policy_id,
    rights_status: row.rights_status,
    license_code: row.license_code,
    redistribution_scope: row.redistribution_scope,
    personal_data_status: row.personal_data_status,
    third_party_rights_status: row.third_party_rights_status,
    obligations: parsed.obligations,
    terms_evidence: parsed.termsEvidence,
    assessment_basis: row.assessment_basis,
    reviewed_at: row.reviewed_at,
    next_review_at: row.next_review_at,
    decision_sha256: row.decision_sha256,
    approval_verified: approval.verified,
    approval_policy_version: approval.policyVersion,
    approval_keyring_sha256: approval.keyringSha256,
    approval_set_sha256: approval.approvalSetSha256,
    independent_approval_count: approval.independentApprovalCount,
    required_approval_count: approval.requiredApprovalCount,
    recommendation_eligible: blockers.length === 0,
    blockers: unique(blockers),
    suppression_ids: [],
  };
}

export function rawLicenseSha256(value: string): string {
  return createHash("sha256")
    .update(value.normalize("NFKC").trim(), "utf8")
    .digest("hex");
}

export function resolveObservationRights(
  database: DatabaseSync,
  input: ResolveObservationRightsInput,
): ResolvedObservationRights {
  const observationId = input.observationId.trim();
  if (observationId === "") throw new Error("observationId is required");
  const now = resolveNow(input.now);
  const observation = database
    .prepare(
      `SELECT observation_id, source_id, record_type, payload_sha256
       FROM source_observation WHERE observation_id = ?`,
    )
    .get(observationId) as ObservationRow | undefined;
  if (observation === undefined) {
    return unknownResult(observationId, null, ["OBSERVATION_NOT_FOUND"]);
  }

  const requiredTables = [
    "raw_artifact",
    "source_rights_policy",
    "observation_rights_assessment",
    "legal_rights_approval",
    "legal_suppression",
    "raw_artifact_governance",
  ];
  if (requiredTables.some((name) => !tableExists(database, name))) {
    return unknownResult(observationId, observation, ["LEGAL_RIGHTS_SCHEMA_UNAVAILABLE"]);
  }

  const explicitArtifactIds = unique(
    (input.artifactIds ?? []).map((value) => value.trim()).filter(Boolean),
  ).sort();
  const earlySuppressions = activeSuppressions(
    database,
    observation,
    explicitArtifactIds,
    now,
  );
  if (earlySuppressions.length > 0) {
    return suppressionResult(
      observation,
      earlySuppressions.map((row) => row.suppression_id),
      "LEGAL_SUPPRESSION_ACTIVE",
    );
  }
  const earlyTakedowns = activeArtifactTakedowns(
    database,
    observation.source_id,
    explicitArtifactIds,
  );
  if (earlyTakedowns.length > 0) {
    return suppressionResult(
      observation,
      earlyTakedowns.map((artifactId) => `artifact:${artifactId}`),
      "RAW_ARTIFACT_TAKEDOWN_ACTIVE",
    );
  }

  const assessments = database
    .prepare(
      `SELECT observation_id, assessed_payload_sha256, policy_id,
              rights_status, license_code, redistribution_scope,
              personal_data_status, third_party_rights_status,
              obligations_json, terms_evidence_json,
              assessment_basis, reviewed_at, next_review_at, decision_sha256,
              recommendation_eligible
       FROM observation_rights_assessment
       WHERE observation_id = ?
       ORDER BY assessed_payload_sha256`,
    )
    .all(observationId) as unknown as ObservationAssessmentRow[];

  let selected: CommonAssessmentRow | null = null;
  let parsed: ParsedAssessment | null = null;
  let source: "SOURCE_POLICY" | "OBSERVATION_OVERRIDE" | null = null;
  let eligibility: LegalRightsBlocker[] = [];

  if (assessments.length > 0) {
    const exact = assessments.find(
      (row) => row.assessed_payload_sha256 === observation.payload_sha256,
    );
    if (exact === undefined) {
      return unknownResult(observationId, observation, [
        "OBSERVATION_ASSESSMENT_PAYLOAD_MISMATCH",
      ]);
    }
    const exactParsed = parseAssessment(
      exact,
      now,
      "OBSERVATION_ASSESSMENT_INVALID",
      "OBSERVATION_ASSESSMENT_STALE",
    );
    if (
      exactParsed.blockers.length === 0 &&
      observationRightsDecisionSha256({
        observation_id: exact.observation_id,
        assessed_payload_sha256: exact.assessed_payload_sha256,
        policy_id: exact.policy_id,
        rights_status: exact.rights_status,
        license_code: exact.license_code,
        redistribution_scope: exact.redistribution_scope,
        personal_data_status: exact.personal_data_status,
        third_party_rights_status: exact.third_party_rights_status,
        obligations: exactParsed.obligations,
        terms_evidence: exactParsed.termsEvidence,
        assessment_basis: exact.assessment_basis,
        reviewed_at: exact.reviewed_at,
        next_review_at: exact.next_review_at,
        recommendation_eligible: exact.recommendation_eligible === 1,
      }) !== exact.decision_sha256
    ) {
      exactParsed.blockers.push("OBSERVATION_ASSESSMENT_INVALID");
    }
    if (exactParsed.blockers.length > 0) {
      return unknownResult(observationId, observation, exactParsed.blockers);
    }
    selected = exact;
    parsed = exactParsed;
    source = "OBSERVATION_OVERRIDE";
    eligibility = eligibilityBlockers(exact, exactParsed, {
      storedEligibility: exact.recommendation_eligible,
    });
  } else {
    const rawLicenseHash = input.rawLicenseSha256?.trim() ?? "";
    if (rawLicenseHash === "") {
      return unknownResult(observationId, observation, [
        "RIGHTS_NOT_STATED",
        "RAW_LICENSE_NOT_STATED",
      ]);
    }
    if (!SHA256.test(rawLicenseHash)) {
      throw new Error("rawLicenseSha256 must be a lowercase SHA-256 digest");
    }
    const policies = database
      .prepare(
        `SELECT policy_id, source_id, record_type, raw_license_sha256,
                rights_status, license_code, redistribution_scope,
                personal_data_status, commercial_use_allowed,
                modification_allowed, attribution_required, ai_training_only,
                third_party_rights_status, obligations_json,
                terms_evidence_json, assessment_basis, reviewed_at,
                next_review_at, decision_sha256, enabled
         FROM source_rights_policy
         WHERE source_id = ? AND record_type = ?
           AND raw_license_sha256 = ? AND enabled = 1
         ORDER BY policy_id`,
      )
      .all(
        observation.source_id,
        observation.record_type,
        rawLicenseHash,
      ) as unknown as SourcePolicyRow[];
    if (policies.length === 0) {
      return unknownResult(observationId, observation, ["SOURCE_POLICY_NOT_STATED"]);
    }
    if (policies.length !== 1) {
      return unknownResult(observationId, observation, ["SOURCE_POLICY_AMBIGUOUS"]);
    }
    const policy = policies[0]!;
    const policyParsed = parseAssessment(
      policy,
      now,
      "SOURCE_POLICY_INVALID",
      "SOURCE_POLICY_STALE",
    );
    if (
      policyParsed.blockers.length === 0 &&
      sourceRightsPolicyDecisionSha256({
        policy_id: policy.policy_id ?? "",
        source_id: policy.source_id,
        record_type: policy.record_type,
        raw_license_sha256: policy.raw_license_sha256,
        rights_status: policy.rights_status,
        license_code: policy.license_code,
        redistribution_scope: policy.redistribution_scope,
        personal_data_status: policy.personal_data_status,
        commercial_use_allowed: policy.commercial_use_allowed,
        modification_allowed: policy.modification_allowed,
        attribution_required: policy.attribution_required,
        ai_training_only: policy.ai_training_only,
        third_party_rights_status: policy.third_party_rights_status,
        obligations: policyParsed.obligations,
        terms_evidence: policyParsed.termsEvidence,
        assessment_basis: policy.assessment_basis,
        reviewed_at: policy.reviewed_at,
        next_review_at: policy.next_review_at,
        enabled: policy.enabled,
      }) !== policy.decision_sha256
    ) {
      policyParsed.blockers.push("SOURCE_POLICY_INVALID");
    }
    if (policyParsed.blockers.length > 0) {
      return unknownResult(observationId, observation, policyParsed.blockers);
    }
    selected = policy;
    parsed = policyParsed;
    source = "SOURCE_POLICY";
    eligibility = eligibilityBlockers(policy, policyParsed, {
      aiTrainingOnly: policy.ai_training_only,
    });
  }

  const evidenceArtifacts = evidenceArtifactIds(parsed.termsEvidence);
  const allArtifactIds = unique([...explicitArtifactIds, ...evidenceArtifacts]).sort();
  const lateSuppressions = activeSuppressions(database, observation, allArtifactIds, now);
  if (lateSuppressions.length > 0) {
    return suppressionResult(
      observation,
      lateSuppressions.map((row) => row.suppression_id),
      "LEGAL_SUPPRESSION_ACTIVE",
    );
  }
  const lateTakedowns = activeArtifactTakedowns(
    database,
    observation.source_id,
    allArtifactIds,
  );
  if (lateTakedowns.length > 0) {
    return suppressionResult(
      observation,
      lateTakedowns.map((artifactId) => `artifact:${artifactId}`),
      "RAW_ARTIFACT_TAKEDOWN_ACTIVE",
    );
  }

  if (RECOMMENDABLE_RIGHTS.has(selected.rights_status)) {
    eligibility = unique([
      ...eligibility,
      ...validateRecommendableTermsEvidence(
        database,
        parsed.termsEvidence,
        now,
        input.artifactBasePath,
      ),
    ]);
  }
  const approval = RECOMMENDABLE_RIGHTS.has(selected.rights_status)
    ? verifyStoredApprovals(database, selected, input.approvalTrust, now)
    : emptyApprovalState(input.approvalTrust);
  eligibility = unique([...eligibility, ...approval.blockers]);

  return resolvedResult(
    observation,
    selected,
    parsed,
    source,
    eligibility,
    approval,
  );
}
