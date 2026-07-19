import {
  KeyObject,
  createHash,
  sign as signMessage,
  verify as verifyMessage,
} from "node:crypto";
import {
  closeSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { canonicalJson } from "./canonical-metadata-snapshot-lib.js";
import {
  assertLegalRightsApprovalTrustConfiguration,
  type LegalRightsApprovalTrustConfiguration,
} from "./legal-rights-keyring-lib.js";

export const SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION =
  "source-collection-authorization-decision-v2" as const;
export const SOURCE_COLLECTION_AUTHORIZATION_APPROVAL_VERSION =
  "source-collection-authorization-approval-v1" as const;
export const SOURCE_COLLECTION_AUTHORIZATION_SIGNATURE_DOMAIN =
  "korea-public-data/source-collection-authorization-approval/v1" as const;

export const REQUIRED_SOURCE_AUTHORIZATION_SCOPES = [
  "PUBLIC_METADATA_ENUMERATION",
  "RECONSTRUCTED_METADATA_PUBLICATION",
] as const;

export type SourceAuthorizationScope =
  (typeof REQUIRED_SOURCE_AUTHORIZATION_SCOPES)[number];
export type SourceAuthorizationStatus =
  | "UNKNOWN"
  | "AUTHORIZED"
  | "CONDITIONAL"
  | "PROHIBITED";
export type AutomationAccessMode =
  | "WEB_PAGE_CRAWL"
  | "OFFICIAL_API"
  | "OFFICIAL_BULK_DOWNLOAD";
export type RobotsAccessStatus =
  | "UNKNOWN"
  | "ALLOWED"
  | "DISALLOWED"
  | "NOT_APPLICABLE_EVIDENCED";

const SHA256 = /^[a-f0-9]{64}$/u;
const REVIEWER_REF = /^reviewer:[a-z0-9][a-z0-9_-]{2,63}$/u;
const REVIEWER_ROLE = /^[A-Z][A-Z0-9_]{2,63}$/u;
const KEY_ID = /^[a-z0-9][a-z0-9._:-]{2,127}$/u;
const POLICY_VERSION = /^[a-z0-9][a-z0-9._/-]{2,127}$/u;
const BASE64_SIGNATURE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export interface SourceAuthorizationEvidence {
  official_url: string;
  artifact_id: string;
  artifact_sha256: string;
  selected_text_sha256: string;
  captured_at: string;
  selection_byte_start: number;
  selection_byte_end: number;
}

export interface SourceCollectionAuthorizationDecisionInput {
  authorization_id: string;
  source_id: string;
  source_registry_sha256: string;
  authorization_status: SourceAuthorizationStatus;
  authorized_scopes: readonly SourceAuthorizationScope[];
  automated_access_allowed: boolean;
  metadata_publication_allowed: boolean;
  automation_access_mode: AutomationAccessMode;
  robots_access_status: RobotsAccessStatus;
  terms_evidence: readonly SourceAuthorizationEvidence[];
  robots_evidence: readonly SourceAuthorizationEvidence[];
  assessment_basis: string;
  reviewed_at: string;
  next_review_at: string;
  enabled: boolean;
}

export interface SourceCollectionAuthorizationApprovalEnvelope {
  version: typeof SOURCE_COLLECTION_AUTHORIZATION_APPROVAL_VERSION;
  decision_sha256: string;
  reviewer_ref: string;
  reviewer_role: string;
  approved_at: string;
  key_id: string;
  policy_version: string;
  signature_base64: string;
}

interface UnsignedSourceCollectionAuthorizationApprovalEnvelope {
  version: typeof SOURCE_COLLECTION_AUTHORIZATION_APPROVAL_VERSION;
  decision_sha256: string;
  reviewer_ref: string;
  reviewer_role: string;
  approved_at: string;
  key_id: string;
  policy_version: string;
}

export interface CreateSourceCollectionAuthorizationApprovalInput {
  decisionSha256: string;
  reviewerRef: string;
  reviewerRole: string;
  approvedAt: string;
  keyId: string;
  policyVersion: string;
  privateKey: KeyObject;
}

export type SourceCollectionAuthorizationBlocker =
  | "SOURCE_COLLECTION_AUTHORIZATION_SCHEMA_UNAVAILABLE"
  | "SOURCE_NOT_FOUND"
  | "SOURCE_DISABLED"
  | "SOURCE_REGISTRY_INVALID"
  | "SOURCE_COLLECTION_AUTHORIZATION_NOT_STATED"
  | "SOURCE_COLLECTION_AUTHORIZATION_AMBIGUOUS"
  | "SOURCE_COLLECTION_AUTHORIZATION_INVALID"
  | "SOURCE_COLLECTION_AUTHORIZATION_STALE"
  | "SOURCE_COLLECTION_AUTHORIZATION_STATUS_NOT_AUTHORIZED"
  | "SOURCE_COLLECTION_AUTHORIZATION_SCOPES_NOT_EXACT"
  | "SOURCE_AUTOMATED_ACCESS_NOT_ALLOWED"
  | "SOURCE_METADATA_PUBLICATION_NOT_ALLOWED"
  | "SOURCE_AUTOMATION_ACCESS_MODE_INVALID"
  | "SOURCE_ROBOTS_ACCESS_NOT_ALLOWED"
  | "SOURCE_AUTHORIZATION_TERMS_EVIDENCE_NOT_STATED"
  | "SOURCE_AUTHORIZATION_ROBOTS_EVIDENCE_NOT_STATED"
  | "SOURCE_AUTHORIZATION_EVIDENCE_INVALID"
  | "SOURCE_AUTHORIZATION_EVIDENCE_URL_INVALID"
  | "SOURCE_AUTHORIZATION_ROBOTS_URL_INVALID"
  | "SOURCE_AUTHORIZATION_EVIDENCE_CAPTURED_AT_INVALID"
  | "SOURCE_AUTHORIZATION_EVIDENCE_CAPTURED_AFTER_REVIEW"
  | "SOURCE_AUTHORIZATION_EVIDENCE_ARTIFACT_NOT_FOUND"
  | "SOURCE_AUTHORIZATION_EVIDENCE_SOURCE_MISMATCH"
  | "SOURCE_AUTHORIZATION_EVIDENCE_ARTIFACT_SHA256_MISMATCH"
  | "SOURCE_AUTHORIZATION_EVIDENCE_URL_MISMATCH"
  | "SOURCE_AUTHORIZATION_EVIDENCE_CAPTURED_AT_MISMATCH"
  | "SOURCE_AUTHORIZATION_EVIDENCE_GOVERNANCE_MISSING"
  | "SOURCE_AUTHORIZATION_EVIDENCE_GOVERNANCE_NOT_READY"
  | "SOURCE_AUTHORIZATION_EVIDENCE_TAKEDOWN_ACTIVE"
  | "SOURCE_AUTHORIZATION_EVIDENCE_FILE_PATH_INVALID"
  | "SOURCE_AUTHORIZATION_EVIDENCE_FILE_MISSING"
  | "SOURCE_AUTHORIZATION_EVIDENCE_FILE_SIZE_MISMATCH"
  | "SOURCE_AUTHORIZATION_EVIDENCE_FILE_SHA256_MISMATCH"
  | "SOURCE_AUTHORIZATION_EVIDENCE_SELECTION_INVALID"
  | "SOURCE_AUTHORIZATION_EVIDENCE_SELECTION_SHA256_MISMATCH"
  | "SOURCE_AUTHORIZATION_APPROVAL_CONFIGURATION_MISSING"
  | "SOURCE_AUTHORIZATION_APPROVAL_CONFIGURATION_INVALID"
  | "SOURCE_AUTHORIZATION_APPROVAL_STORAGE_INVALID"
  | "SOURCE_AUTHORIZATION_APPROVAL_ENVELOPE_INVALID"
  | "SOURCE_AUTHORIZATION_APPROVAL_DECISION_MISMATCH"
  | "SOURCE_AUTHORIZATION_APPROVAL_POLICY_MISMATCH"
  | "SOURCE_AUTHORIZATION_APPROVAL_TIME_INVALID"
  | "SOURCE_AUTHORIZATION_APPROVAL_KEY_UNKNOWN"
  | "SOURCE_AUTHORIZATION_APPROVAL_KEY_REVIEWER_MISMATCH"
  | "SOURCE_AUTHORIZATION_APPROVAL_ROLE_NOT_ALLOWED"
  | "SOURCE_AUTHORIZATION_APPROVAL_KEY_NOT_VALID"
  | "SOURCE_AUTHORIZATION_APPROVAL_KEY_REVOKED"
  | "SOURCE_AUTHORIZATION_APPROVAL_KEY_EXPIRED"
  | "SOURCE_AUTHORIZATION_APPROVAL_SIGNATURE_INVALID"
  | "SOURCE_AUTHORIZATION_INSUFFICIENT_INDEPENDENT_APPROVALS";

export interface ResolveSourceCollectionAuthorizationInput {
  sourceId: string;
  now?: string;
  artifactBasePath?: string;
  approvalTrust?: LegalRightsApprovalTrustConfiguration;
}

export interface ResolvedSourceCollectionAuthorization {
  source_id: string;
  authorization_id: string | null;
  authorization_status: SourceAuthorizationStatus;
  authorized_scopes: SourceAuthorizationScope[];
  automated_access_allowed: boolean;
  metadata_publication_allowed: boolean;
  automation_access_mode: AutomationAccessMode | null;
  robots_access_status: RobotsAccessStatus;
  robots_is_legal_permission: false;
  reviewed_at: string | null;
  next_review_at: string | null;
  decision_sha256: string | null;
  approval_verified: boolean;
  approval_policy_version: string | null;
  approval_keyring_sha256: string | null;
  approval_set_sha256: string | null;
  independent_approval_count: number;
  required_approval_count: number;
  authorized: boolean;
  blockers: SourceCollectionAuthorizationBlocker[];
}

interface SourceRegistryRow {
  source_id: string;
  base_url: string;
  enumeration_url: string | null;
  enabled: number;
}

interface AuthorizationRow {
  authorization_id: string;
  source_id: string;
  source_registry_sha256: string;
  authorization_status: SourceAuthorizationStatus;
  authorized_scopes_json: string;
  automated_access_allowed: number;
  metadata_publication_allowed: number;
  automation_access_mode: AutomationAccessMode;
  robots_access_status: RobotsAccessStatus;
  terms_evidence_json: string;
  robots_evidence_json: string;
  assessment_basis: string;
  reviewed_at: string;
  next_review_at: string;
  decision_sha256: string;
  enabled: number;
}

interface ArtifactRow {
  artifact_id: string;
  source_id: string;
  official_url: string;
  local_path: string;
  fetched_at: string;
  byte_length: number;
  sha256: string;
  artifact_class: string | null;
  retention_class: string | null;
  access_scope: string | null;
  pii_scan_status: string | null;
  secret_scan_status: string | null;
  redaction_status: string | null;
  takedown_status: string | null;
}

interface ApprovalStorageRow {
  approval_id: string;
  envelope_sha256: string;
  envelope_json: string;
  recorded_at: string;
}

type JsonObject = Record<string, unknown>;

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: JsonObject, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort(compareText);
  const wanted = [...expected].sort(compareText);
  return actual.length === wanted.length &&
    actual.every((key, index) => key === wanted[index]);
}

function canonicalTimestamp(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    !/(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
  ) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.valueOf()) ? parsed.toISOString() : null;
}

function canonicalHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname === "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function tableExists(database: DatabaseSync, name: string): boolean {
  return database.prepare(
    `SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = ?`,
  ).get(name) !== undefined;
}

function sourceAuthorizationSchemaIsCurrent(database: DatabaseSync): boolean {
  const columns = database.prepare(
    "PRAGMA table_info(source_collection_authorization)",
  ).all() as unknown as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  const table = database.prepare(
    `SELECT sql FROM sqlite_schema
     WHERE type = 'table' AND name = 'source_collection_authorization'`,
  ).get() as { sql: string | null } | undefined;
  return [
    "source_registry_sha256",
    "authorized_scopes_json",
    "automated_access_allowed",
    "metadata_publication_allowed",
    "automation_access_mode",
    "robots_access_status",
    "terms_evidence_json",
    "robots_evidence_json",
    "decision_sha256",
  ].every((name) => names.has(name)) &&
    table?.sql?.includes("NOT_APPLICABLE_EVIDENCED") === true;
}

export function sourceRegistryAuthorizationBindingSha256(input: {
  source_id: string;
  base_url: string;
  enumeration_url: string | null;
}): string {
  const sourceId = input.source_id.trim();
  const baseUrl = canonicalHttpsUrl(input.base_url);
  const enumerationUrl = input.enumeration_url === null
    ? null
    : canonicalHttpsUrl(input.enumeration_url);
  if (sourceId === "" || baseUrl === null ||
      (input.enumeration_url !== null && enumerationUrl === null)) {
    throw new Error("source registry authorization target is invalid");
  }
  return sha256(canonicalJson({
    binding_version: "source-registry-authorization-target-v1",
    source_id: sourceId,
    base_url: baseUrl,
    enumeration_url: enumerationUrl,
  }));
}

export function sourceCollectionAuthorizationDecisionSha256(
  input: SourceCollectionAuthorizationDecisionInput,
): string {
  return sha256(canonicalJson({
    decision_version: SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION,
    decision_kind: "SOURCE_COLLECTION_AND_RECONSTRUCTED_METADATA_PUBLICATION",
    ...input,
    authorized_scopes: [...input.authorized_scopes],
    terms_evidence: [...input.terms_evidence],
    robots_evidence: [...input.robots_evidence],
  }));
}

function approvalSigningBytes(
  envelope: UnsignedSourceCollectionAuthorizationApprovalEnvelope,
): Buffer {
  return Buffer.from(canonicalJson({
    signature_domain: SOURCE_COLLECTION_AUTHORIZATION_SIGNATURE_DOMAIN,
    decision_version: SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION,
    approval: envelope,
  }), "utf8");
}

export function createSourceCollectionAuthorizationApprovalEnvelope(
  input: CreateSourceCollectionAuthorizationApprovalInput,
): SourceCollectionAuthorizationApprovalEnvelope {
  const approvedAt = canonicalTimestamp(input.approvedAt);
  if (!SHA256.test(input.decisionSha256)) {
    throw new Error("decisionSha256 must be a lowercase SHA-256 digest");
  }
  if (!REVIEWER_REF.test(input.reviewerRef)) throw new Error("reviewerRef is invalid");
  if (!REVIEWER_ROLE.test(input.reviewerRole)) throw new Error("reviewerRole is invalid");
  if (!KEY_ID.test(input.keyId)) throw new Error("keyId is invalid");
  if (!POLICY_VERSION.test(input.policyVersion)) throw new Error("policyVersion is invalid");
  if (approvedAt === null) throw new Error("approvedAt is invalid");
  if (
    !(input.privateKey instanceof KeyObject) ||
    input.privateKey.type !== "private" ||
    input.privateKey.asymmetricKeyType !== "ed25519"
  ) {
    throw new Error("privateKey must be an Ed25519 private KeyObject");
  }
  const unsigned: UnsignedSourceCollectionAuthorizationApprovalEnvelope = {
    version: SOURCE_COLLECTION_AUTHORIZATION_APPROVAL_VERSION,
    decision_sha256: input.decisionSha256,
    reviewer_ref: input.reviewerRef,
    reviewer_role: input.reviewerRole,
    approved_at: approvedAt,
    key_id: input.keyId,
    policy_version: input.policyVersion,
  };
  const signature = signMessage(null, approvalSigningBytes(unsigned), input.privateKey);
  if (signature.byteLength !== 64) throw new Error("unexpected Ed25519 signature size");
  return { ...unsigned, signature_base64: signature.toString("base64") };
}

function parseScopes(value: string): {
  value: SourceAuthorizationScope[];
  valid: boolean;
} {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || parsed.some((item) =>
      typeof item !== "string" ||
      !REQUIRED_SOURCE_AUTHORIZATION_SCOPES.includes(item as SourceAuthorizationScope)
    )) {
      return { value: [], valid: false };
    }
    return { value: parsed as SourceAuthorizationScope[], valid: true };
  } catch {
    return { value: [], valid: false };
  }
}

function parseEvidence(value: string): {
  value: SourceAuthorizationEvidence[];
  valid: boolean;
} {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return { value: [], valid: false };
    const evidence: SourceAuthorizationEvidence[] = [];
    for (const item of parsed) {
      if (
        !isObject(item) ||
        !exactKeys(item, [
          "official_url",
          "artifact_id",
          "artifact_sha256",
          "selected_text_sha256",
          "captured_at",
          "selection_byte_start",
          "selection_byte_end",
        ]) ||
        canonicalHttpsUrl(item.official_url) === null ||
        typeof item.artifact_id !== "string" || item.artifact_id.trim() === "" ||
        typeof item.artifact_sha256 !== "string" || !SHA256.test(item.artifact_sha256) ||
        typeof item.selected_text_sha256 !== "string" || !SHA256.test(item.selected_text_sha256) ||
        canonicalTimestamp(item.captured_at) === null ||
        !Number.isSafeInteger(item.selection_byte_start) ||
        !Number.isSafeInteger(item.selection_byte_end) ||
        (item.selection_byte_start as number) < 0 ||
        (item.selection_byte_end as number) <= (item.selection_byte_start as number)
      ) {
        return { value: [], valid: false };
      }
      evidence.push(item as unknown as SourceAuthorizationEvidence);
    }
    return { value: evidence, valid: true };
  } catch {
    return { value: [], valid: false };
  }
}

function parseApprovalEnvelope(
  value: unknown,
): SourceCollectionAuthorizationApprovalEnvelope | null {
  if (
    !isObject(value) ||
    !exactKeys(value, [
      "version",
      "decision_sha256",
      "reviewer_ref",
      "reviewer_role",
      "approved_at",
      "key_id",
      "policy_version",
      "signature_base64",
    ]) ||
    value.version !== SOURCE_COLLECTION_AUTHORIZATION_APPROVAL_VERSION ||
    typeof value.decision_sha256 !== "string" || !SHA256.test(value.decision_sha256) ||
    typeof value.reviewer_ref !== "string" || !REVIEWER_REF.test(value.reviewer_ref) ||
    typeof value.reviewer_role !== "string" || !REVIEWER_ROLE.test(value.reviewer_role) ||
    canonicalTimestamp(value.approved_at) === null ||
    typeof value.key_id !== "string" || !KEY_ID.test(value.key_id) ||
    typeof value.policy_version !== "string" || !POLICY_VERSION.test(value.policy_version) ||
    typeof value.signature_base64 !== "string" ||
    !BASE64_SIGNATURE.test(value.signature_base64)
  ) {
    return null;
  }
  const signature = Buffer.from(value.signature_base64, "base64");
  if (signature.byteLength !== 64 || signature.toString("base64") !== value.signature_base64) {
    return null;
  }
  return value as unknown as SourceCollectionAuthorizationApprovalEnvelope;
}

function unsignedApproval(
  envelope: SourceCollectionAuthorizationApprovalEnvelope,
): UnsignedSourceCollectionAuthorizationApprovalEnvelope {
  return {
    version: envelope.version,
    decision_sha256: envelope.decision_sha256,
    reviewer_ref: envelope.reviewer_ref,
    reviewer_role: envelope.reviewer_role,
    approved_at: envelope.approved_at,
    key_id: envelope.key_id,
    policy_version: envelope.policy_version,
  };
}

function safeArtifactPath(
  localPath: string,
  artifactBasePath: string | undefined,
): string | null {
  if (localPath.trim() === "") return null;
  const base = resolve(artifactBasePath ?? process.cwd());
  const candidate = isAbsolute(localPath) ? resolve(localPath) : resolve(base, localPath);
  if (candidate !== base && !candidate.startsWith(`${base}${sep}`)) return null;
  try {
    const realBase = realpathSync(base);
    const realCandidate = realpathSync(candidate);
    if (realCandidate !== realBase && !realCandidate.startsWith(`${realBase}${sep}`)) {
      return null;
    }
    return realCandidate;
  } catch {
    return candidate;
  }
}

function verifyArtifactFile(
  row: ArtifactRow,
  evidence: SourceAuthorizationEvidence,
  artifactBasePath: string | undefined,
): SourceCollectionAuthorizationBlocker[] {
  const blockers: SourceCollectionAuthorizationBlocker[] = [];
  const path = safeArtifactPath(row.local_path, artifactBasePath);
  if (path === null) return ["SOURCE_AUTHORIZATION_EVIDENCE_FILE_PATH_INVALID"];
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch {
    return ["SOURCE_AUTHORIZATION_EVIDENCE_FILE_MISSING"];
  }
  try {
    const stat = statSync(path);
    if (!stat.isFile()) blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_FILE_PATH_INVALID");
    if (stat.size !== row.byte_length) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_FILE_SIZE_MISMATCH");
    }
    const digest = createHash("sha256");
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (true) {
      const bytesRead = readSync(descriptor, chunk, 0, chunk.byteLength, position);
      if (bytesRead === 0) break;
      digest.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (digest.digest("hex") !== row.sha256) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_FILE_SHA256_MISMATCH");
    }
    if (
      evidence.selection_byte_start < 0 ||
      evidence.selection_byte_end <= evidence.selection_byte_start ||
      evidence.selection_byte_end > stat.size
    ) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_SELECTION_INVALID");
    } else {
      const selection = Buffer.allocUnsafe(
        evidence.selection_byte_end - evidence.selection_byte_start,
      );
      let offset = 0;
      while (offset < selection.byteLength) {
        const bytesRead = readSync(
          descriptor,
          selection,
          offset,
          selection.byteLength - offset,
          evidence.selection_byte_start + offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== selection.byteLength) {
        blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_SELECTION_INVALID");
      } else if (sha256(selection) !== evidence.selected_text_sha256) {
        blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_SELECTION_SHA256_MISMATCH");
      }
    }
  } finally {
    closeSync(descriptor);
  }
  return blockers;
}

function validateEvidence(
  database: DatabaseSync,
  sourceId: string,
  kind: "TERMS" | "AUTOMATION_POLICY",
  evidence: readonly SourceAuthorizationEvidence[],
  reviewedAt: number,
  artifactBasePath: string | undefined,
  requireRobotsUrl = false,
): SourceCollectionAuthorizationBlocker[] {
  const blockers: SourceCollectionAuthorizationBlocker[] = [];
  if (evidence.length === 0) {
    return [kind === "TERMS"
      ? "SOURCE_AUTHORIZATION_TERMS_EVIDENCE_NOT_STATED"
      : "SOURCE_AUTHORIZATION_ROBOTS_EVIDENCE_NOT_STATED"];
  }
  for (const item of evidence) {
    const officialUrl = canonicalHttpsUrl(item.official_url);
    if (officialUrl === null) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_URL_INVALID");
      continue;
    }
    if (requireRobotsUrl) {
      const parsed = new URL(officialUrl);
      if (parsed.pathname !== "/robots.txt" || parsed.search !== "" || parsed.hash !== "") {
        blockers.push("SOURCE_AUTHORIZATION_ROBOTS_URL_INVALID");
      }
    }
    const capturedAt = canonicalTimestamp(item.captured_at);
    if (capturedAt === null) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_CAPTURED_AT_INVALID");
    } else if (Date.parse(capturedAt) > reviewedAt) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_CAPTURED_AFTER_REVIEW");
    }
    const row = database.prepare(
      `SELECT a.artifact_id, a.source_id, a.official_url, a.local_path,
              a.fetched_at, a.byte_length, a.sha256,
              g.artifact_class, g.retention_class, g.access_scope,
              g.pii_scan_status, g.secret_scan_status, g.redaction_status,
              g.takedown_status
       FROM raw_artifact a
       LEFT JOIN raw_artifact_governance g ON g.artifact_id = a.artifact_id
       WHERE a.artifact_id = ?`,
    ).get(item.artifact_id) as ArtifactRow | undefined;
    if (row === undefined) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_ARTIFACT_NOT_FOUND");
      continue;
    }
    if (row.source_id !== sourceId) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_SOURCE_MISMATCH");
    }
    if (row.sha256 !== item.artifact_sha256) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_ARTIFACT_SHA256_MISMATCH");
    }
    if (canonicalHttpsUrl(row.official_url) !== officialUrl) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_URL_MISMATCH");
    }
    if (
      capturedAt === null ||
      canonicalTimestamp(row.fetched_at) !== capturedAt
    ) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_CAPTURED_AT_MISMATCH");
    }
    if (
      row.artifact_class === null || row.retention_class === null ||
      row.access_scope === null || row.pii_scan_status === null ||
      row.secret_scan_status === null || row.redaction_status === null ||
      row.takedown_status === null
    ) {
      blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_GOVERNANCE_MISSING");
    } else {
      if (
        !["INTERNAL_EVIDENCE", "LEGAL_ONLY"].includes(row.artifact_class) ||
        !["EVIDENCE", "LEGAL_HOLD"].includes(row.retention_class) ||
        !["INTERNAL", "LEGAL_ONLY"].includes(row.access_scope) ||
        !["PASS", "REDACTED"].includes(row.pii_scan_status) ||
        !["PASS", "REDACTED"].includes(row.secret_scan_status) ||
        !["NOT_REQUIRED", "COMPLETE"].includes(row.redaction_status)
      ) {
        blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_GOVERNANCE_NOT_READY");
      }
      if (row.takedown_status !== "NONE") {
        blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_TAKEDOWN_ACTIVE");
      }
    }
    blockers.push(...verifyArtifactFile(row, item, artifactBasePath));
  }
  return unique(blockers);
}

interface ApprovalVerification {
  verified: boolean;
  policyVersion: string | null;
  keyringSha256: string | null;
  approvalSetSha256: string | null;
  independentCount: number;
  requiredCount: number;
  blockers: SourceCollectionAuthorizationBlocker[];
}

function verifyApprovals(
  database: DatabaseSync,
  row: AuthorizationRow,
  now: number,
  trust: LegalRightsApprovalTrustConfiguration | undefined,
): ApprovalVerification {
  if (trust === undefined) {
    return {
      verified: false,
      policyVersion: null,
      keyringSha256: null,
      approvalSetSha256: null,
      independentCount: 0,
      requiredCount: 2,
      blockers: ["SOURCE_AUTHORIZATION_APPROVAL_CONFIGURATION_MISSING"],
    };
  }
  try {
    assertLegalRightsApprovalTrustConfiguration(trust);
    if (trust.requiredApprovals < 2) throw new Error("threshold below two");
  } catch {
    return {
      verified: false,
      policyVersion: trust.policyVersion,
      keyringSha256: trust.keyringSha256,
      approvalSetSha256: null,
      independentCount: 0,
      requiredCount: Math.max(2, trust.requiredApprovals),
      blockers: ["SOURCE_AUTHORIZATION_APPROVAL_CONFIGURATION_INVALID"],
    };
  }
  const blockers: SourceCollectionAuthorizationBlocker[] = [];
  const accepted: SourceCollectionAuthorizationApprovalEnvelope[] = [];
  const stored = database.prepare(
    `SELECT approval_id, envelope_sha256, envelope_json, recorded_at
     FROM source_collection_authorization_approval
     WHERE decision_sha256 = ? ORDER BY approval_id`,
  ).all(row.decision_sha256) as unknown as ApprovalStorageRow[];
  const reviewedAt = Date.parse(row.reviewed_at);
  for (const storedApproval of stored) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(storedApproval.envelope_json) as unknown;
      if (
        !SHA256.test(storedApproval.envelope_sha256) ||
        sha256(canonicalJson(parsed)) !== storedApproval.envelope_sha256
      ) {
        blockers.push("SOURCE_AUTHORIZATION_APPROVAL_STORAGE_INVALID");
      }
    } catch {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_STORAGE_INVALID");
      continue;
    }
    const envelope = parseApprovalEnvelope(parsed);
    if (envelope === null) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_ENVELOPE_INVALID");
      continue;
    }
    if (envelope.decision_sha256 !== row.decision_sha256) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_DECISION_MISMATCH");
    }
    if (envelope.policy_version !== trust.policyVersion) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_POLICY_MISMATCH");
    }
    const approvedAt = Date.parse(envelope.approved_at);
    const recordedAtText = canonicalTimestamp(storedApproval.recorded_at);
    const recordedAt = recordedAtText === null ? Number.NaN : Date.parse(recordedAtText);
    if (
      !Number.isFinite(reviewedAt) || approvedAt < reviewedAt || approvedAt > now ||
      !Number.isFinite(recordedAt) || recordedAt < approvedAt || recordedAt > now
    ) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_TIME_INVALID");
    }
    const key = trust.trustedKeys[envelope.key_id];
    if (key === undefined) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_KEY_UNKNOWN");
      continue;
    }
    if (key.reviewer_ref !== envelope.reviewer_ref) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_KEY_REVIEWER_MISMATCH");
    }
    if (!key.allowed_reviewer_roles.includes(envelope.reviewer_role)) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_ROLE_NOT_ALLOWED");
    }
    const validFrom = Date.parse(key.valid_from);
    if (approvedAt < validFrom || now < validFrom) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_KEY_NOT_VALID");
    }
    if (key.status === "REVOKED" ||
        (key.revoked_at !== null && Date.parse(key.revoked_at) <= now)) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_KEY_REVOKED");
    }
    if (key.expires_at !== null &&
        (approvedAt >= Date.parse(key.expires_at) || now >= Date.parse(key.expires_at))) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_KEY_EXPIRED");
    }
    let signatureValid = false;
    try {
      signatureValid = verifyMessage(
        null,
        approvalSigningBytes(unsignedApproval(envelope)),
        key.public_key,
        Buffer.from(envelope.signature_base64, "base64"),
      );
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) {
      blockers.push("SOURCE_AUTHORIZATION_APPROVAL_SIGNATURE_INVALID");
    } else {
      accepted.push(envelope);
    }
  }
  const independent: SourceCollectionAuthorizationApprovalEnvelope[] = [];
  const reviewers = new Set<string>();
  const keyIds = new Set<string>();
  for (const envelope of [...accepted].sort((left, right) =>
    compareText(`${left.reviewer_ref}\0${left.key_id}`, `${right.reviewer_ref}\0${right.key_id}`)
  )) {
    if (reviewers.has(envelope.reviewer_ref) || keyIds.has(envelope.key_id)) continue;
    reviewers.add(envelope.reviewer_ref);
    keyIds.add(envelope.key_id);
    independent.push(envelope);
  }
  if (independent.length < trust.requiredApprovals) {
    blockers.push("SOURCE_AUTHORIZATION_INSUFFICIENT_INDEPENDENT_APPROVALS");
  }
  const uniqueBlockers = unique(blockers).sort(compareText);
  return {
    verified: uniqueBlockers.length === 0,
    policyVersion: trust.policyVersion,
    keyringSha256: trust.keyringSha256,
    approvalSetSha256: sha256(canonicalJson(independent)),
    independentCount: independent.length,
    requiredCount: trust.requiredApprovals,
    blockers: uniqueBlockers,
  };
}

function emptyResult(
  sourceId: string,
  blockers: readonly SourceCollectionAuthorizationBlocker[],
  trust?: LegalRightsApprovalTrustConfiguration,
): ResolvedSourceCollectionAuthorization {
  return {
    source_id: sourceId,
    authorization_id: null,
    authorization_status: "UNKNOWN",
    authorized_scopes: [],
    automated_access_allowed: false,
    metadata_publication_allowed: false,
    automation_access_mode: null,
    robots_access_status: "UNKNOWN",
    robots_is_legal_permission: false,
    reviewed_at: null,
    next_review_at: null,
    decision_sha256: null,
    approval_verified: false,
    approval_policy_version: trust?.policyVersion ?? null,
    approval_keyring_sha256: trust?.keyringSha256 ?? null,
    approval_set_sha256: null,
    independent_approval_count: 0,
    required_approval_count: trust?.requiredApprovals ?? 2,
    authorized: false,
    blockers: unique(blockers).sort(compareText),
  };
}

export function resolveSourceCollectionAuthorization(
  database: DatabaseSync,
  input: ResolveSourceCollectionAuthorizationInput,
): ResolvedSourceCollectionAuthorization {
  const sourceId = input.sourceId.trim();
  if (sourceId === "") throw new Error("sourceId is required");
  const nowText = canonicalTimestamp(input.now ?? new Date().toISOString());
  if (nowText === null) throw new Error("now must be an ISO timestamp with a timezone");
  const now = Date.parse(nowText);
  const requiredTables = [
    "source_registry",
    "source_collection_authorization",
    "source_collection_authorization_approval",
    "raw_artifact",
    "raw_artifact_governance",
  ];
  if (requiredTables.some((name) => !tableExists(database, name))) {
    return emptyResult(sourceId, ["SOURCE_COLLECTION_AUTHORIZATION_SCHEMA_UNAVAILABLE"], input.approvalTrust);
  }
  if (!sourceAuthorizationSchemaIsCurrent(database)) {
    return emptyResult(
      sourceId,
      ["SOURCE_COLLECTION_AUTHORIZATION_SCHEMA_UNAVAILABLE"],
      input.approvalTrust,
    );
  }
  const source = database.prepare(
    `SELECT source_id, base_url, enumeration_url, enabled
     FROM source_registry WHERE source_id = ?`,
  ).get(sourceId) as SourceRegistryRow | undefined;
  if (source === undefined) return emptyResult(sourceId, ["SOURCE_NOT_FOUND"], input.approvalTrust);
  if (source.enabled !== 1) return emptyResult(sourceId, ["SOURCE_DISABLED"], input.approvalTrust);
  let registrySha256: string;
  try {
    registrySha256 = sourceRegistryAuthorizationBindingSha256(source);
  } catch {
    return emptyResult(sourceId, ["SOURCE_REGISTRY_INVALID"], input.approvalTrust);
  }
  const rows = database.prepare(
    `SELECT authorization_id, source_id, source_registry_sha256,
            authorization_status, authorized_scopes_json,
            automated_access_allowed, metadata_publication_allowed,
            automation_access_mode,
            robots_access_status, terms_evidence_json, robots_evidence_json,
            assessment_basis, reviewed_at, next_review_at, decision_sha256,
            enabled
     FROM source_collection_authorization
     WHERE source_id = ? AND enabled = 1 ORDER BY authorization_id`,
  ).all(sourceId) as unknown as AuthorizationRow[];
  if (rows.length === 0) {
    return emptyResult(sourceId, ["SOURCE_COLLECTION_AUTHORIZATION_NOT_STATED"], input.approvalTrust);
  }
  if (rows.length !== 1) {
    return emptyResult(sourceId, ["SOURCE_COLLECTION_AUTHORIZATION_AMBIGUOUS"], input.approvalTrust);
  }
  const row = rows[0]!;
  const blockers: SourceCollectionAuthorizationBlocker[] = [];
  const scopes = parseScopes(row.authorized_scopes_json);
  const termsEvidence = parseEvidence(row.terms_evidence_json);
  const robotsEvidence = parseEvidence(row.robots_evidence_json);
  const reviewedAtText = canonicalTimestamp(row.reviewed_at);
  const nextReviewAtText = canonicalTimestamp(row.next_review_at);
  const reviewedAt = reviewedAtText === null ? Number.NaN : Date.parse(reviewedAtText);
  const nextReviewAt = nextReviewAtText === null ? Number.NaN : Date.parse(nextReviewAtText);
  if (
    row.source_id !== sourceId || row.source_registry_sha256 !== registrySha256 ||
    row.assessment_basis.trim() === "" || !SHA256.test(row.decision_sha256) ||
    reviewedAtText === null || nextReviewAtText === null ||
    reviewedAt > now || nextReviewAt <= reviewedAt
  ) {
    blockers.push("SOURCE_COLLECTION_AUTHORIZATION_INVALID");
  } else if (nextReviewAt <= now) {
    blockers.push("SOURCE_COLLECTION_AUTHORIZATION_STALE");
  }
  if (!scopes.valid || !termsEvidence.valid || !robotsEvidence.valid) {
    blockers.push("SOURCE_AUTHORIZATION_EVIDENCE_INVALID");
  }
  if (row.authorization_status !== "AUTHORIZED") {
    blockers.push("SOURCE_COLLECTION_AUTHORIZATION_STATUS_NOT_AUTHORIZED");
  }
  const exactScopes = scopes.valid &&
    scopes.value.length === REQUIRED_SOURCE_AUTHORIZATION_SCOPES.length &&
    new Set(scopes.value).size === REQUIRED_SOURCE_AUTHORIZATION_SCOPES.length &&
    REQUIRED_SOURCE_AUTHORIZATION_SCOPES.every((scope) => scopes.value.includes(scope));
  if (!exactScopes) blockers.push("SOURCE_COLLECTION_AUTHORIZATION_SCOPES_NOT_EXACT");
  if (row.automated_access_allowed !== 1) blockers.push("SOURCE_AUTOMATED_ACCESS_NOT_ALLOWED");
  if (row.metadata_publication_allowed !== 1) blockers.push("SOURCE_METADATA_PUBLICATION_NOT_ALLOWED");
  const robotsAllowed = row.robots_access_status === "ALLOWED" &&
    row.automation_access_mode === "WEB_PAGE_CRAWL";
  const robotsNotApplicableEvidenced =
    row.robots_access_status === "NOT_APPLICABLE_EVIDENCED" &&
    ["OFFICIAL_API", "OFFICIAL_BULK_DOWNLOAD"].includes(
      row.automation_access_mode,
    );
  if (
    (row.robots_access_status === "ALLOWED" && !robotsAllowed) ||
    (row.robots_access_status === "NOT_APPLICABLE_EVIDENCED" &&
      !robotsNotApplicableEvidenced)
  ) {
    blockers.push("SOURCE_AUTOMATION_ACCESS_MODE_INVALID");
  }
  if (!robotsAllowed && !robotsNotApplicableEvidenced) {
    blockers.push("SOURCE_ROBOTS_ACCESS_NOT_ALLOWED");
  }
  if (termsEvidence.valid) {
    blockers.push(...validateEvidence(
      database,
      sourceId,
      "TERMS",
      termsEvidence.value,
      reviewedAt,
      input.artifactBasePath,
    ));
  }
  if (robotsEvidence.valid) {
    blockers.push(...validateEvidence(
      database,
      sourceId,
      "AUTOMATION_POLICY",
      robotsEvidence.value,
      reviewedAt,
      input.artifactBasePath,
      robotsAllowed,
    ));
  }
  if (
    scopes.valid && termsEvidence.valid && robotsEvidence.valid &&
    sourceCollectionAuthorizationDecisionSha256({
      authorization_id: row.authorization_id,
      source_id: row.source_id,
      source_registry_sha256: row.source_registry_sha256,
      authorization_status: row.authorization_status,
      authorized_scopes: scopes.value,
      automated_access_allowed: row.automated_access_allowed === 1,
      metadata_publication_allowed: row.metadata_publication_allowed === 1,
      automation_access_mode: row.automation_access_mode,
      robots_access_status: row.robots_access_status,
      terms_evidence: termsEvidence.value,
      robots_evidence: robotsEvidence.value,
      assessment_basis: row.assessment_basis,
      reviewed_at: row.reviewed_at,
      next_review_at: row.next_review_at,
      enabled: row.enabled === 1,
    }) !== row.decision_sha256
  ) {
    blockers.push("SOURCE_COLLECTION_AUTHORIZATION_INVALID");
  }
  const approval = verifyApprovals(database, row, now, input.approvalTrust);
  blockers.push(...approval.blockers);
  const uniqueBlockers = unique(blockers).sort(compareText);
  return {
    source_id: sourceId,
    authorization_id: row.authorization_id,
    authorization_status: row.authorization_status,
    authorized_scopes: scopes.value,
    automated_access_allowed: row.automated_access_allowed === 1,
    metadata_publication_allowed: row.metadata_publication_allowed === 1,
    automation_access_mode: row.automation_access_mode,
    robots_access_status: row.robots_access_status,
    robots_is_legal_permission: false,
    reviewed_at: reviewedAtText,
    next_review_at: nextReviewAtText,
    decision_sha256: row.decision_sha256,
    approval_verified: approval.verified,
    approval_policy_version: approval.policyVersion,
    approval_keyring_sha256: approval.keyringSha256,
    approval_set_sha256: approval.approvalSetSha256,
    independent_approval_count: approval.independentCount,
    required_approval_count: approval.requiredCount,
    authorized: uniqueBlockers.length === 0 && approval.verified,
    blockers: uniqueBlockers,
  };
}
