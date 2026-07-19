import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign as signBytes,
  verify as verifyBytes,
  type KeyObject,
} from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  LEGAL_POLICY_VERSION,
  sanitizePublicText,
} from "../../src/legal-compliance.js";
import {
  SNAPSHOT_VERSION,
  canonicalJson,
} from "./canonical-metadata-snapshot-lib.js";
import {
  LEGAL_SAFE_RUNTIME_INDEX_VERSION,
  LEGAL_SAFE_SEARCH_INDEX_VERSION,
  type LegalSafeSearchIndexManifest,
} from "./legal-safe-search-index-lib.js";
import {
  LEGAL_SAFE_ATTESTATION_VERSION,
  LEGAL_SAFE_SNAPSHOT_VERSION,
  type LegalSafeSnapshotAttestation,
  type LegalSafeSnapshotManifest,
} from "./legal-safe-snapshot-lib.js";
import {
  assertLegalRightsApprovalTrustConfiguration,
  type LegalRightsApprovalTrustConfiguration,
} from "./legal-rights-keyring-lib.js";
import { LEGAL_RIGHTS_APPROVAL_VERSION } from "./legal-rights-approval-lib.js";
import { LEGAL_RIGHTS_DECISION_VERSION } from "./legal-rights-decision-version.js";
import { SOURCE_COLLECTION_AUTHORIZATION_DECISION_VERSION } from "./source-collection-authorization-lib.js";
import {
  bindLegalSafeAttestationToTakedownDenylist,
  verifyLegalTakedownDenylist,
  type LegalSafeReleaseBinding,
  type LegalTakedownDenylistManifest,
} from "./legal-takedown-denylist-lib.js";

export const LEGAL_SAFE_SIGNED_RELEASE_VERSION =
  "legal-safe-signed-release-v1" as const;
export const LEGAL_SAFE_SIGNED_POINTER_VERSION =
  "legal-safe-signed-pointer-v1" as const;
export const LEGAL_SAFE_SIGNATURE_ALGORITHM = "Ed25519" as const;

const RELEASE_SIGNATURE_DOMAIN =
  "korea-public-data/legal-safe-signed-release/v1";
const POINTER_SIGNATURE_DOMAIN =
  "korea-public-data/legal-safe-signed-pointer/v1";
const SHA256 = /^[a-f0-9]{64}$/u;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,191}$/u;
const SAFE_KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const SAFE_RECORD_KINDS = new Set([
  "access_unit",
  "dataset",
  "non_data",
  "operation",
  "relation",
]);
const SAFE_LICENSE_CODES = new Set([
  "KOGL_0",
  "KOGL_1",
  "KOGL_2",
  "KOGL_3",
  "KOGL_4",
  "CUSTOM",
  "NOT_APPLICABLE",
]);
const SAFE_OBLIGATIONS = new Set([
  "ATTRIBUTION_REQUIRED",
  "LINK_ONLY",
  "NON_COMMERCIAL_USE_ONLY",
  "NOTICE_RETENTION_REQUIRED",
  "NO_DERIVATIVE_WORKS",
  "PROVIDER_APPROVAL_REQUIRED",
  "SHARE_ALIKE_REQUIRED",
]);
const REQUIRED_LICENSE_OBLIGATIONS: Readonly<Record<string, readonly string[]>> = {
  KOGL_1: ["ATTRIBUTION_REQUIRED"],
  KOGL_2: ["ATTRIBUTION_REQUIRED", "NON_COMMERCIAL_USE_ONLY"],
  KOGL_3: ["ATTRIBUTION_REQUIRED", "NO_DERIVATIVE_WORKS"],
  KOGL_4: [
    "ATTRIBUTION_REQUIRED",
    "NON_COMMERCIAL_USE_ONLY",
    "NO_DERIVATIVE_WORKS",
  ],
};
const FORBIDDEN_SAFE_KEYS = new Set([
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

const SAFE_JSONL_FILE = "safe-snapshot.jsonl";
const SAFE_MANIFEST_FILE = "safe-snapshot.manifest.json";
const SAFE_ATTESTATION_FILE = "safe-snapshot.attestation.json";
const INDEX_DATABASE_FILE = "legal-safe-search.sqlite3";
const INDEX_MANIFEST_FILE = "legal-safe-search.manifest.json";
const DENYLIST_ARTIFACT_FILE = "legal-takedown-denylist.json";
const DENYLIST_MANIFEST_FILE = "legal-takedown-denylist.manifest.json";
const RELEASE_MANIFEST_FILE = "release.json";
const CURRENT_LEGAL_POINTER_FILE = "current-legal.json";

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

const EXPECTED_GUARANTEES = [
  "NO_SOURCE_DESCRIPTION_COPIED",
  "NO_RAW_LICENSE_COPIED",
  "NO_RAW_TERMS_COPIED",
  "CONTROLLED_OBLIGATION_CODES_ONLY",
  "POTENTIAL_PII_FIELDS_SUPPRESS_WHOLE_RECORD",
] as const;

const INDEX_MANIFEST_KEYS = [
  "index_version",
  "runtime_index_version",
  "safe_snapshot_version",
  "source_snapshot_version",
  "epoch_id",
  "cutoff_at",
  "evaluated_at",
  "legal_valid_until",
  "legal_policy_version",
  "legal_contact_uri",
  "assessment_mode",
  "projection_mode",
  "safe_content_sha256",
  "safe_content_bytes",
  "safe_manifest_file_sha256",
  "safe_manifest_summary_sha256",
  "safe_attestation_file_sha256",
  "safe_attestation_sha256",
  "legal_state_sha256",
  "takedown_denylist_binding_sha256",
  "legal_gate_binding_sha256",
  "record_count",
  "dataset_count",
  "access_unit_count",
  "operation_count",
  "relation_count",
  "non_data_count",
  "source_count",
  "sources_with_records",
  "join_key_count",
  "alias_count",
  "exact_alias_count",
  "assessment_count",
  "sqlite_byte_length",
  "sqlite_sha256",
  "summary_sha256",
] as const;

export interface LegalSafeReleaseFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface LegalSafeSignatureEnvelope {
  algorithm: typeof LEGAL_SAFE_SIGNATURE_ALGORITHM;
  key_id: string;
  signature_base64: string;
}

export interface LegalSafeSignedRelease {
  release_version: typeof LEGAL_SAFE_SIGNED_RELEASE_VERSION;
  release_id: string;
  release_sequence: number;
  published_at: string;
  previous_release_id: string | null;
  previous_release_sequence: number | null;
  legal_policy_version: typeof LEGAL_POLICY_VERSION;
  legal_contact_uri: string;
  source_epoch_id: string;
  source_cutoff_at: string;
  legal_evaluated_at: string;
  legal_valid_until: string | null;
  denylist_evaluated_at: string;
  legal_state_sha256: string;
  takedown_release_binding_sha256: string;
  record_count: number;
  safe_snapshot: {
    jsonl: LegalSafeReleaseFile;
    manifest: LegalSafeReleaseFile;
    attestation: LegalSafeReleaseFile;
  };
  search_index: {
    database: LegalSafeReleaseFile;
    manifest: LegalSafeReleaseFile;
  };
  takedown_denylist: {
    artifact: LegalSafeReleaseFile;
    manifest: LegalSafeReleaseFile;
  };
  payload_sha256: string;
  signature: LegalSafeSignatureEnvelope;
}

export interface LegalSafeSignedPointer {
  pointer_version: typeof LEGAL_SAFE_SIGNED_POINTER_VERSION;
  release_id: string;
  release_sequence: number;
  release_manifest: string;
  release_manifest_sha256: string;
  release_manifest_bytes: number;
  updated_at: string;
  legal_policy_version: typeof LEGAL_POLICY_VERSION;
  legal_state_sha256: string;
  takedown_release_binding_sha256: string;
  payload_sha256: string;
  signature: LegalSafeSignatureEnvelope;
}

export interface PublishLegalSafeSignedReleaseOptions {
  safeJsonlPath: string;
  safeManifestPath: string;
  safeAttestationPath: string;
  searchIndexPath: string;
  searchIndexManifestPath: string;
  denylistArtifactPath: string;
  denylistManifestPath: string;
  releaseRoot: string;
  releaseSequence: number;
  keyId: string;
  privateKeyPem: string;
  trustedPublicKeys: Readonly<Record<string, string>>;
  approvalTrust: LegalRightsApprovalTrustConfiguration;
  publishedAt?: string;
}

export interface VerifyLegalSafeSignedReleaseOptions {
  releaseRoot: string;
  trustedPublicKeys: Readonly<Record<string, string>>;
  minimumSequence?: number;
}

export interface VerifiedLegalSafeSignedRelease {
  pointer: LegalSafeSignedPointer;
  release: LegalSafeSignedRelease;
  releaseManifestPath: string;
  safeJsonlPath: string;
  safeManifestPath: string;
  safeAttestationPath: string;
  searchIndexPath: string;
  searchIndexManifestPath: string;
  denylistArtifactPath: string;
  denylistManifestPath: string;
}

export interface PublishLegalSafeSignedReleaseResult
  extends VerifiedLegalSafeSignedRelease {
  currentLegalPointerPath: string;
}

type JsonObject = Record<string, unknown>;

interface CanonicalDocument {
  bytes: Buffer;
  value: JsonObject;
  sha256: string;
}

interface VerifiedSafeSnapshot {
  manifest: LegalSafeSnapshotManifest;
  attestation: LegalSafeSnapshotAttestation;
  jsonl: LegalSafeReleaseFile;
  manifestFile: LegalSafeReleaseFile;
  attestationFile: LegalSafeReleaseFile;
}

interface VerifiedIndex {
  manifest: LegalSafeSearchIndexManifest;
  database: LegalSafeReleaseFile;
  manifestFile: LegalSafeReleaseFile;
}

interface VerifiedDenylist {
  manifest: LegalTakedownDenylistManifest;
  artifact: LegalSafeReleaseFile;
  manifestFile: LegalSafeReleaseFile;
  binding: LegalSafeReleaseBinding;
}

interface VerifiedArtifactSet {
  safe: VerifiedSafeSnapshot;
  index: VerifiedIndex;
  denylist: VerifiedDenylist;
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

function exactKeys(
  value: JsonObject,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort(compareText);
  const wanted = [...expected].sort(compareText);
  if (
    actual.length !== wanted.length ||
    actual.some((item, index) => item !== wanted[index])
  ) {
    throw new Error(`${label} has unexpected or missing fields`);
  }
}

function requiredString(value: unknown, label: string, maximum = 16_384): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximum ||
    value.normalize("NFKC").trim() !== value ||
    value.includes("\0")
  ) {
    throw new Error(`${label} must be a stable non-empty string`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return value as number;
}

function positiveInteger(value: unknown, label: string): number {
  const result = nonNegativeInteger(value, label);
  if (result === 0) throw new Error(`${label} must be positive`);
  return result;
}

function sha256Value(value: unknown, label: string): string {
  const text = requiredString(value, label, 64);
  if (!SHA256.test(text)) throw new Error(`${label} must be lowercase SHA-256`);
  return text;
}

function canonicalTimestamp(value: unknown, label: string): string {
  const text = requiredString(value, label, 64);
  const parsed = new Date(text);
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString() !== text) {
    throw new Error(`${label} must be a canonical UTC ISO timestamp`);
  }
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

function readCanonicalDocument(path: string, label: string): CanonicalDocument {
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
  return { bytes, value: parsed, sha256: sha256(bytes) };
}

function fileReference(path: string, relativePath: string): LegalSafeReleaseFile {
  const stats = statSync(path);
  if (!stats.isFile()) throw new Error(`release artifact is not a file: ${path}`);
  return {
    path: relativePath,
    sha256: sha256File(path),
    bytes: stats.size,
  };
}

function assertFileReference(
  value: unknown,
  expectedPath: string,
  label: string,
): LegalSafeReleaseFile {
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  exactKeys(value, ["path", "sha256", "bytes"], label);
  if (value.path !== expectedPath) {
    throw new Error(`${label}.path must be ${expectedPath}`);
  }
  return {
    path: expectedPath,
    sha256: sha256Value(value.sha256, `${label}.sha256`),
    bytes: nonNegativeInteger(value.bytes, `${label}.bytes`),
  };
}

function validateKeyId(value: unknown, label: string): string {
  const text = requiredString(value, label, 128);
  if (!SAFE_KEY_ID.test(text)) throw new Error(`${label} is not a safe key id`);
  return text;
}

function privateEd25519Key(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error("privateKeyPem is not a valid private PEM key");
  }
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") {
    throw new Error("only an Ed25519 private PEM key is allowed");
  }
  return key;
}

function trustedEd25519Key(
  trustedPublicKeys: Readonly<Record<string, string>>,
  keyId: string,
): KeyObject {
  if (!Object.hasOwn(trustedPublicKeys, keyId)) {
    throw new Error(`untrusted signing key_id: ${keyId}`);
  }
  let key: KeyObject;
  try {
    key = createPublicKey(trustedPublicKeys[keyId]!);
  } catch {
    throw new Error(`trusted public key ${keyId} is not valid PEM`);
  }
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    throw new Error(`trusted public key ${keyId} must be Ed25519`);
  }
  return key;
}

function signatureMessage(domain: string, payload: JsonObject): Buffer {
  return Buffer.from(`${domain}\0${canonicalJson(payload)}`, "utf8");
}

function signatureEnvelope(
  domain: string,
  payload: JsonObject,
  keyId: string,
  privateKey: KeyObject,
): LegalSafeSignatureEnvelope {
  return {
    algorithm: LEGAL_SAFE_SIGNATURE_ALGORITHM,
    key_id: keyId,
    signature_base64: signBytes(
      null,
      signatureMessage(domain, payload),
      privateKey,
    ).toString("base64"),
  };
}

function parseSignature(value: unknown, label: string): LegalSafeSignatureEnvelope {
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  exactKeys(value, ["algorithm", "key_id", "signature_base64"], label);
  if (value.algorithm !== LEGAL_SAFE_SIGNATURE_ALGORITHM) {
    throw new Error(`${label} algorithm must be Ed25519`);
  }
  const keyId = validateKeyId(value.key_id, `${label}.key_id`);
  const encoded = requiredString(value.signature_base64, `${label}.signature_base64`, 256);
  if (!BASE64.test(encoded)) throw new Error(`${label} is not canonical base64`);
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.length !== 64 || decoded.toString("base64") !== encoded) {
    throw new Error(`${label} is not a canonical Ed25519 signature`);
  }
  return {
    algorithm: LEGAL_SAFE_SIGNATURE_ALGORITHM,
    key_id: keyId,
    signature_base64: encoded,
  };
}

function verifySignature(
  domain: string,
  payload: JsonObject,
  envelope: LegalSafeSignatureEnvelope,
  trustedPublicKeys: Readonly<Record<string, string>>,
): void {
  const publicKey = trustedEd25519Key(trustedPublicKeys, envelope.key_id);
  if (
    !verifyBytes(
      null,
      signatureMessage(domain, payload),
      publicKey,
      Buffer.from(envelope.signature_base64, "base64"),
    )
  ) {
    throw new Error(`Ed25519 signature verification failed for ${envelope.key_id}`);
  }
}

function assertOwnSigningKeyTrusted(
  keyId: string,
  privateKey: KeyObject,
  trustedPublicKeys: Readonly<Record<string, string>>,
): void {
  const trusted = trustedEd25519Key(trustedPublicKeys, keyId);
  const derived = createPublicKey(privateKey);
  const trustedDer = trusted.export({ type: "spki", format: "der" });
  const derivedDer = derived.export({ type: "spki", format: "der" });
  if (!Buffer.from(trustedDer).equals(Buffer.from(derivedDer))) {
    throw new Error(`private key does not match trusted public key ${keyId}`);
  }
}

function validateCommonSummary(value: JsonObject, label: string): void {
  if (value.source_snapshot_version !== SNAPSHOT_VERSION) {
    throw new Error(`${label}.source_snapshot_version is invalid`);
  }
  requiredString(value.source_epoch_id, `${label}.source_epoch_id`);
  const cutoff = canonicalTimestamp(value.cutoff_at, `${label}.cutoff_at`);
  const evaluated = canonicalTimestamp(value.evaluated_at, `${label}.evaluated_at`);
  if (Date.parse(evaluated) < Date.parse(cutoff)) {
    throw new Error(`${label}.evaluated_at predates cutoff_at`);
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
  const input = nonNegativeInteger(value.input_count, `${label}.input_count`);
  const emitted = nonNegativeInteger(value.emitted, `${label}.emitted`);
  const suppressed = [
    "suppressed_unknown",
    "suppressed_restricted",
    "suppressed_personal",
    "suppressed_stale_or_invalid",
    "suppressed_other",
  ].reduce(
    (total, key) => total + nonNegativeInteger(value[key], `${label}.${key}`),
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
      Date.parse(evaluated) >= Date.parse(legalValidUntil)) ||
    emitted !== outputCount ||
    approvedEmittedRecordCount !== emitted ||
    sourceAuthorizedEmittedRecordCount !== emitted ||
    verifiedSourceCount > evaluatedSourceCount ||
    emittedSourceCount > verifiedSourceCount ||
    emittedSourceCount > sourceAuthorizedEmittedRecordCount ||
    (sourceAuthorizedEmittedRecordCount > 0 && emittedSourceCount === 0) ||
    input !== emitted + suppressed
  ) {
    throw new Error(`${label} reconciliation invariant is invalid`);
  }
}

function pickedCommon(value: JsonObject): JsonObject {
  return Object.fromEntries(COMMON_SUMMARY_KEYS.map((key) => [key, value[key]]));
}

function requiredApprovalTrust(
  value: unknown,
): LegalRightsApprovalTrustConfiguration {
  if (!isObject(value)) {
    throw new Error(
      "approvalTrust from an external legal-rights approval keyring is required",
    );
  }
  const trust = value as unknown as LegalRightsApprovalTrustConfiguration;
  assertLegalRightsApprovalTrustConfiguration(trust);
  return trust;
}

function verifyApprovalTrustCommitments(
  safe: VerifiedSafeSnapshot,
  trust: LegalRightsApprovalTrustConfiguration,
): void {
  const documents: ReadonlyArray<readonly [string, LegalSafeSnapshotManifest | LegalSafeSnapshotAttestation]> = [
    ["safe manifest", safe.manifest],
    ["safe attestation", safe.attestation],
  ];
  for (const [label, document] of documents) {
    if (
      document.legal_rights_approval_policy_version !== trust.policyVersion ||
      document.legal_rights_approval_keyring_sha256 !== trust.keyringSha256 ||
      document.legal_rights_required_independent_approvals !==
        trust.requiredApprovals
    ) {
      throw new Error(
        `${label} legal-rights approval commitments do not match the external approval keyring`,
      );
    }
    if (
      document.source_collection_authorization_approval_policy_version !==
        trust.policyVersion ||
      document.source_collection_authorization_approval_keyring_sha256 !==
        trust.keyringSha256 ||
      document.source_collection_authorization_required_independent_approvals !==
        trust.requiredApprovals
    ) {
      throw new Error(
        `${label} source-collection approval commitments do not match the external approval keyring`,
      );
    }
  }
}

function verifySafeSnapshot(
  jsonlPath: string,
  manifestPath: string,
  attestationPath: string,
): VerifiedSafeSnapshot {
  const manifestDocument = readCanonicalDocument(manifestPath, "safe manifest");
  const manifestValue = manifestDocument.value;
  exactKeys(
    manifestValue,
    ["snapshot_version", ...COMMON_SUMMARY_KEYS, "attestation_sha256", "summary_sha256"],
    "safe manifest",
  );
  if (manifestValue.snapshot_version !== LEGAL_SAFE_SNAPSHOT_VERSION) {
    throw new Error("safe manifest snapshot_version is invalid");
  }
  validateCommonSummary(manifestValue, "safe manifest");
  const manifestAttestationSha = sha256Value(
    manifestValue.attestation_sha256,
    "safe manifest.attestation_sha256",
  );
  const summarySha = sha256Value(
    manifestValue.summary_sha256,
    "safe manifest.summary_sha256",
  );
  const { summary_sha256: _summary, ...unsignedManifest } = manifestValue;
  if (sha256(canonicalJson(unsignedManifest)) !== summarySha) {
    throw new Error("safe manifest summary hash mismatch");
  }

  const attestationDocument = readCanonicalDocument(
    attestationPath,
    "safe attestation",
  );
  const attestationValue = attestationDocument.value;
  exactKeys(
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
    attestationValue.assessment_mode !== "PER_OBSERVATION_PAYLOAD_HASH_EXACT_V1" ||
    attestationValue.projection_mode !== "RIGHTS_FILTERED_RECONSTRUCTED_METADATA_V1" ||
    canonicalJson(attestationValue.guarantees) !== canonicalJson(EXPECTED_GUARANTEES)
  ) {
    throw new Error("safe attestation is not the required exact per-record PASS attestation");
  }
  validateCommonSummary(attestationValue, "safe attestation");
  if (
    canonicalJson(pickedCommon(manifestValue)) !==
    canonicalJson(pickedCommon(attestationValue))
  ) {
    throw new Error("safe manifest and attestation common summaries differ");
  }
  const attestationSha = sha256Value(
    attestationValue.attestation_sha256,
    "safe attestation.attestation_sha256",
  );
  const { attestation_sha256: _attestationSha, ...unsignedAttestation } =
    attestationValue;
  if (
    sha256(canonicalJson(unsignedAttestation)) !== attestationSha ||
    manifestAttestationSha !== attestationSha
  ) {
    throw new Error("safe attestation self hash mismatch");
  }

  const jsonlStats = statSync(jsonlPath);
  if (
    !jsonlStats.isFile() ||
    jsonlStats.size !== manifestValue.output_bytes ||
    sha256File(jsonlPath) !== manifestValue.output_sha256
  ) {
    throw new Error("safe JSONL bytes or content hash mismatch");
  }
  return {
    manifest: manifestValue as unknown as LegalSafeSnapshotManifest,
    attestation: attestationValue as unknown as LegalSafeSnapshotAttestation,
    jsonl: fileReference(jsonlPath, SAFE_JSONL_FILE),
    manifestFile: {
      path: SAFE_MANIFEST_FILE,
      sha256: manifestDocument.sha256,
      bytes: manifestDocument.bytes.length,
    },
    attestationFile: {
      path: SAFE_ATTESTATION_FILE,
      sha256: attestationDocument.sha256,
      bytes: attestationDocument.bytes.length,
    },
  };
}

function validateIndexManifest(
  path: string,
  safe: VerifiedSafeSnapshot,
  binding: LegalSafeReleaseBinding,
): { manifest: LegalSafeSearchIndexManifest; file: LegalSafeReleaseFile } {
  const document = readCanonicalDocument(path, "legal-safe search index manifest");
  const value = document.value;
  exactKeys(value, INDEX_MANIFEST_KEYS, "legal-safe search index manifest");
  if (
    value.index_version !== LEGAL_SAFE_SEARCH_INDEX_VERSION ||
    value.runtime_index_version !== LEGAL_SAFE_RUNTIME_INDEX_VERSION ||
    value.safe_snapshot_version !== LEGAL_SAFE_SNAPSHOT_VERSION ||
    value.source_snapshot_version !== SNAPSHOT_VERSION ||
    value.legal_policy_version !== LEGAL_POLICY_VERSION ||
    value.assessment_mode !== "PER_OBSERVATION_PAYLOAD_HASH_EXACT_V1" ||
    value.projection_mode !== "RIGHTS_FILTERED_RECONSTRUCTED_METADATA_V1"
  ) {
    throw new Error("legal-safe search index manifest contract is invalid");
  }
  requiredString(value.epoch_id, "index.epoch_id");
  canonicalTimestamp(value.cutoff_at, "index.cutoff_at");
  canonicalTimestamp(value.evaluated_at, "index.evaluated_at");
  const indexLegalValidUntil = value.legal_valid_until === null
    ? null
    : canonicalTimestamp(
      value.legal_valid_until,
      "index.legal_valid_until",
    );
  legalContactUri(value.legal_contact_uri);
  for (const key of [
    "safe_content_sha256",
    "safe_manifest_file_sha256",
    "safe_manifest_summary_sha256",
    "safe_attestation_file_sha256",
    "safe_attestation_sha256",
    "legal_state_sha256",
    "takedown_denylist_binding_sha256",
    "legal_gate_binding_sha256",
    "sqlite_sha256",
    "summary_sha256",
  ] as const) {
    sha256Value(value[key], `index.${key}`);
  }
  for (const key of [
    "safe_content_bytes",
    "record_count",
    "dataset_count",
    "access_unit_count",
    "operation_count",
    "relation_count",
    "non_data_count",
    "source_count",
    "sources_with_records",
    "join_key_count",
    "alias_count",
    "exact_alias_count",
    "assessment_count",
    "sqlite_byte_length",
  ] as const) {
    nonNegativeInteger(value[key], `index.${key}`);
  }
  const { summary_sha256: _summary, ...unsigned } = value;
  if (sha256(canonicalJson(unsigned)) !== value.summary_sha256) {
    throw new Error("legal-safe search index manifest summary hash mismatch");
  }
  const safeManifest = safe.manifest;
  const recordCount = nonNegativeInteger(value.record_count, "index.record_count");
  const datasetCount = nonNegativeInteger(value.dataset_count, "index.dataset_count");
  const accessUnitCount = nonNegativeInteger(
    value.access_unit_count,
    "index.access_unit_count",
  );
  const operationCount = nonNegativeInteger(
    value.operation_count,
    "index.operation_count",
  );
  const relationCount = nonNegativeInteger(value.relation_count, "index.relation_count");
  const nonDataCount = nonNegativeInteger(value.non_data_count, "index.non_data_count");
  if (
    value.epoch_id !== safeManifest.source_epoch_id ||
    value.cutoff_at !== safeManifest.cutoff_at ||
    value.evaluated_at !== safeManifest.evaluated_at ||
    indexLegalValidUntil !== safeManifest.legal_valid_until ||
    value.legal_contact_uri !== safeManifest.legal_contact_uri ||
    value.safe_content_sha256 !== safeManifest.output_sha256 ||
    value.safe_content_bytes !== safeManifest.output_bytes ||
    value.safe_manifest_file_sha256 !== safe.manifestFile.sha256 ||
    value.safe_manifest_summary_sha256 !== safeManifest.summary_sha256 ||
    value.safe_attestation_file_sha256 !== safe.attestationFile.sha256 ||
    value.safe_attestation_sha256 !== safe.attestation.attestation_sha256 ||
    value.legal_state_sha256 !== safeManifest.legal_state_sha256 ||
    recordCount !== safeManifest.output_count ||
    value.assessment_count !== recordCount ||
    value.alias_count !== 0 ||
    value.exact_alias_count !== 0 ||
    value.source_count !== value.sources_with_records ||
    datasetCount + accessUnitCount + operationCount + relationCount +
      nonDataCount !== recordCount ||
    value.takedown_denylist_binding_sha256 !== binding.release_binding_sha256
  ) {
    throw new Error("legal-safe index does not exactly bind the safe snapshot and denylist");
  }
  return {
    manifest: value as unknown as LegalSafeSearchIndexManifest,
    file: {
      path: INDEX_MANIFEST_FILE,
      sha256: document.sha256,
      bytes: document.bytes.length,
    },
  };
}

function metadataValue(database: DatabaseSync, key: string): string {
  const row = database
    .prepare("SELECT value_json FROM metadata WHERE key = ?")
    .get(key) as { value_json: string } | undefined;
  if (row === undefined) throw new Error(`legal-safe index metadata ${key} is missing`);
  return row.value_json;
}

function countTable(database: DatabaseSync, table: string): number {
  const allowed = new Set([
    "records",
    "record_rights_assessment",
    "record_search",
    "join_keys",
    "aliases",
    "sources",
  ]);
  if (!allowed.has(table)) throw new Error(`unsupported count table ${table}`);
  const row = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
    count: number;
  };
  return row.count;
}

function optionalStableString(value: unknown, label: string): string | null {
  if (value === null) return null;
  return requiredString(value, label);
}

function boundedStringArray(
  value: unknown,
  label: string,
  maximum: number,
): string[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new Error(`${label} must be a bounded string array`);
  }
  const result = value.map((item, index) =>
    requiredString(item, `${label}[${index}]`)
  );
  if (new Set(result).size !== result.length) {
    throw new Error(`${label} contains duplicates`);
  }
  return result;
}

function safeHttpUrl(value: unknown, label: string, httpsOnly: boolean): string {
  const text = requiredString(value, label, 4096);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`${label} must be an absolute HTTP URL`);
  }
  if (
    (httpsOnly
      ? parsed.protocol !== "https:"
      : !["https:", "http:"].includes(parsed.protocol)) ||
    parsed.hostname === "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.toString() !== text
  ) {
    throw new Error(`${label} must be a canonical absolute HTTP URL`);
  }
  return text;
}

function assertSafeRecordKeys(value: unknown, label: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafeRecordKeys(item, `${label}[${index}]`));
    return;
  }
  if (!isObject(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (
      FORBIDDEN_SAFE_KEYS.has(key.toLowerCase()) ||
      /^(?:raw|local|absolute|relative|filesystem)_.+$/iu.test(key) ||
      /_path$/iu.test(key)
    ) {
      throw new Error(`${label} contains forbidden raw/credential/path field ${key}`);
    }
    assertSafeRecordKeys(item, `${label}.${key}`);
  }
}

function assertSafeRecordStrings(value: unknown, label: string): void {
  if (typeof value === "string") {
    if (value.includes("\0") || /[\r\n]/u.test(value)) {
      throw new Error(`${label} contains forbidden control text`);
    }
    const sanitized = sanitizePublicText(value);
    if (sanitized.findings.length > 0 || sanitized.value !== value) {
      throw new Error(`${label} contains personal or credential material`);
    }
    if (
      /^(?:[A-Za-z]:[\\/]|\\\\|\.\.?[\\/]|\/(?!\/))/u.test(value) ||
      /(?:^|[\\/])(?:inventory|raw|quarantine|src|scripts|secrets?)[\\/]/iu.test(value) ||
      /\b(?:api[_-]?key|service[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[=:]\s*\S+/iu.test(value) ||
      /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/u.test(value)
    ) {
      throw new Error(`${label} contains a path or credential material`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafeRecordStrings(item, `${label}[${index}]`));
    return;
  }
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      assertSafeRecordStrings(item, `${label}.${key}`);
    }
  }
}

function reconstructedDescription(record: JsonObject): string {
  const provider = record.provider as JsonObject;
  const metadata = record.metadata as JsonObject;
  const formats = metadata.formats as string[];
  const facts: string[] = [];
  if (provider.name) facts.push(`\uC81C\uACF5\uAE30\uAD00: ${String(provider.name)}`);
  if (record.classification) facts.push(`\uBD84\uB958: ${String(record.classification)}`);
  if (formats.length > 0) facts.push(`\uD615\uC2DD: ${formats.join(", ")}`);
  if (metadata.update_cycle) {
    facts.push(`\uAC31\uC2E0\uC8FC\uAE30: ${String(metadata.update_cycle)}`);
  }
  if (facts.length === 0) facts.push(`\uB808\uCF54\uB4DC \uC720\uD615: ${String(record.record_kind)}`);
  return `${facts.join(" \u00B7 ")}.`;
}

function validateSafeRecordRow(
  row: {
    canonical_record_id: string;
    record_json: string;
    license: string | null;
    assessed_payload_sha256: string;
    license_code: string;
    standard_license_sha256: string;
    rights_status: string;
    redistribution_scope: string;
    personal_data_status: string;
    third_party_rights_status: string;
    obligations_json: string;
    terms_evidence_json: string;
    reviewed_at: string;
    next_review_at: string;
    decision_sha256: string;
    recommendation_eligible: number;
    safe_record_sha256: string;
    legal_attestation_sha256: string;
  },
  safe: VerifiedSafeSnapshot,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.record_json) as unknown;
  } catch {
    throw new Error(`index record_json is invalid for ${row.canonical_record_id}`);
  }
  if (!isObject(parsed) || canonicalJson(parsed) !== row.record_json) {
    throw new Error(`index record_json is not canonical for ${row.canonical_record_id}`);
  }
  assertSafeRecordKeys(parsed, `safe record ${row.canonical_record_id}`);
  assertSafeRecordStrings(parsed, `safe record ${row.canonical_record_id}`);
  exactKeys(
    parsed,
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
    `safe record ${row.canonical_record_id}`,
  );
  if (
    parsed.schema_version !== LEGAL_SAFE_SNAPSHOT_VERSION ||
    parsed.canonical_record_id !== row.canonical_record_id ||
    !SAFE_RECORD_KINDS.has(String(parsed.record_kind)) ||
    !isObject(parsed.source) ||
    !isObject(parsed.provider) ||
    !isObject(parsed.metadata) ||
    !isObject(parsed.fields) ||
    !Array.isArray(parsed.join_keys) ||
    !isObject(parsed.rights) ||
    !isObject(parsed.provenance)
  ) {
    throw new Error(`safe record identity contract is invalid for ${row.canonical_record_id}`);
  }
  exactKeys(
    parsed.source,
    ["source_id", "external_id", "record_type"],
    `safe record source ${row.canonical_record_id}`,
  );
  requiredString(parsed.source.source_id, "record.source.source_id", 512);
  requiredString(parsed.source.external_id, "record.source.external_id", 4096);
  requiredString(parsed.source.record_type, "record.source.record_type", 512);
  requiredString(parsed.title, "record.title", 4096);
  requiredString(parsed.description, "record.description", 16_384);
  exactKeys(
    parsed.provider,
    ["code", "name"],
    `safe record provider ${row.canonical_record_id}`,
  );
  optionalStableString(parsed.provider.code, "record.provider.code");
  optionalStableString(parsed.provider.name, "record.provider.name");
  if (parsed.official_landing_url !== null) {
    safeHttpUrl(parsed.official_landing_url, "record.official_landing_url", false);
  }
  optionalStableString(parsed.classification, "record.classification");
  optionalStableString(parsed.access_type, "record.access_type");
  exactKeys(
    parsed.metadata,
    ["formats", "update_cycle"],
    `safe record metadata ${row.canonical_record_id}`,
  );
  boundedStringArray(parsed.metadata.formats, "record.metadata.formats", 100);
  optionalStableString(parsed.metadata.update_cycle, "record.metadata.update_cycle");
  exactKeys(
    parsed.fields,
    ["names", "authoritative"],
    `safe record fields ${row.canonical_record_id}`,
  );
  const fieldNames = boundedStringArray(parsed.fields.names, "record.fields.names", 20_000);
  if (typeof parsed.fields.authoritative !== "boolean") {
    throw new Error(`safe record fields.authoritative is invalid for ${row.canonical_record_id}`);
  }
  if (parsed.join_keys.length > 20_000) {
    throw new Error(`safe record join_keys is too large for ${row.canonical_record_id}`);
  }
  const joinIdentities = new Set<string>();
  parsed.join_keys.forEach((item, index) => {
    if (!isObject(item)) throw new Error(`record.join_keys[${index}] is invalid`);
    exactKeys(item, ["key", "basis", "confidence"], `record.join_keys[${index}]`);
    const key = requiredString(item.key, `record.join_keys[${index}].key`);
    if (
      !["EXPLICIT_PARENT_REFERENCE", "EXPLICIT_FIELD_NAME_CANDIDATE"].includes(String(item.basis)) ||
      !["EXACT", "CANDIDATE"].includes(String(item.confidence))
    ) {
      throw new Error(`record.join_keys[${index}] contract is invalid`);
    }
    const identity = `${key}\0${String(item.basis)}`;
    if (joinIdentities.has(identity)) throw new Error("record.join_keys contains duplicates");
    joinIdentities.add(identity);
  });
  if (parsed.description !== reconstructedDescription(parsed)) {
    throw new Error(`safe record description is not reconstructed for ${row.canonical_record_id}`);
  }
  const rights = parsed.rights;
  const provenance = parsed.provenance;
  exactKeys(
    rights,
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
    `safe record rights ${row.canonical_record_id}`,
  );
  exactKeys(
    provenance,
    ["observation_id", "payload_sha256", "source_projection_rule_version"],
    `safe record provenance ${row.canonical_record_id}`,
  );
  if (
    !["VERIFIED_OPEN", "VERIFIED_CONDITIONAL"].includes(String(rights.rights_status)) ||
    !["METADATA_ONLY", "METADATA_AND_SCHEMA", "DATA_AND_DERIVATIVES"].includes(String(rights.scope)) ||
    !["NONE_EVIDENCED", "REDACTED", "NOT_APPLICABLE"].includes(String(rights.personal_data_status)) ||
    rights.third_party_rights_status !== "NONE_EVIDENCED" ||
    rights.recommendation_eligible !== true ||
    provenance.source_projection_rule_version !== SNAPSHOT_VERSION
  ) {
    throw new Error(`unsafe record rights state for ${row.canonical_record_id}`);
  }
  const licenseCode = requiredString(rights.license_code, "record.rights.license_code");
  if (
    !SAFE_LICENSE_CODES.has(licenseCode) ||
    (["KOGL_0", "KOGL_1"].includes(licenseCode) &&
      rights.rights_status !== "VERIFIED_OPEN") ||
    (["KOGL_2", "KOGL_3", "KOGL_4"].includes(licenseCode) &&
      rights.rights_status !== "VERIFIED_CONDITIONAL") ||
    (licenseCode === "NOT_APPLICABLE" && parsed.record_kind !== "non_data")
  ) {
    throw new Error(`safe record license/status contract is invalid for ${row.canonical_record_id}`);
  }
  const payloadSha = sha256Value(provenance.payload_sha256, "record.payload_sha256");
  const decisionSha = sha256Value(rights.decision_sha256, "record.decision_sha256");
  const reviewedAt = canonicalTimestamp(rights.reviewed_at, "record.rights.reviewed_at");
  const nextReviewAt = canonicalTimestamp(rights.next_review_at, "record.rights.next_review_at");
  if (
    Date.parse(reviewedAt) > Date.parse(safe.attestation.evaluated_at) ||
    Date.parse(nextReviewAt) <= Date.parse(safe.attestation.evaluated_at) ||
    Date.parse(nextReviewAt) <= Date.parse(reviewedAt)
  ) {
    throw new Error(`safe record rights review window is invalid for ${row.canonical_record_id}`);
  }
  const obligations = boundedStringArray(rights.obligations, "record.rights.obligations", 200);
  if (
    obligations.some((item) => !SAFE_OBLIGATIONS.has(item)) ||
    !obligations.includes("ATTRIBUTION_REQUIRED") ||
    (REQUIRED_LICENSE_OBLIGATIONS[licenseCode] ?? []).some(
      (item) => !obligations.includes(item),
    )
  ) {
    throw new Error(`safe record obligations are invalid for ${row.canonical_record_id}`);
  }
  if (
    rights.scope === "METADATA_ONLY" &&
    (fieldNames.length > 0 || parsed.join_keys.length > 0 || parsed.fields.authoritative)
  ) {
    throw new Error(`safe record exposes schema outside its rights scope for ${row.canonical_record_id}`);
  }
  if (!Array.isArray(rights.evidence) || rights.evidence.length === 0 || rights.evidence.length > 200) {
    throw new Error(`safe record evidence must be non-empty and bounded for ${row.canonical_record_id}`);
  }
  const evidenceIdentities = new Set<string>();
  rights.evidence.forEach((item, index) => {
    if (!isObject(item)) throw new Error(`record.rights.evidence[${index}] is invalid`);
    exactKeys(
      item,
      ["official_url", "artifact_id", "artifact_sha256", "selected_text_sha256", "captured_at"],
      `record.rights.evidence[${index}]`,
    );
    const officialUrl = safeHttpUrl(
      item.official_url,
      `record.rights.evidence[${index}].official_url`,
      true,
    );
    const artifactId = requiredString(
      item.artifact_id,
      `record.rights.evidence[${index}].artifact_id`,
      1024,
    );
    const artifactSha = sha256Value(
      item.artifact_sha256,
      `record.rights.evidence[${index}].artifact_sha256`,
    );
    const selectedSha = sha256Value(
      item.selected_text_sha256,
      `record.rights.evidence[${index}].selected_text_sha256`,
    );
    const capturedAt = canonicalTimestamp(
      item.captured_at,
      `record.rights.evidence[${index}].captured_at`,
    );
    if (Date.parse(capturedAt) > Date.parse(safe.attestation.evaluated_at)) {
      throw new Error(`record.rights.evidence[${index}] postdates legal evaluation`);
    }
    const identity = `${officialUrl}\0${artifactId}\0${artifactSha}\0${selectedSha}`;
    if (evidenceIdentities.has(identity)) throw new Error("record rights evidence contains duplicates");
    evidenceIdentities.add(identity);
  });
  requiredString(provenance.observation_id, "record.provenance.observation_id", 2048);
  if (
    row.license !== licenseCode ||
    row.license_code !== licenseCode ||
    row.standard_license_sha256 !== sha256(licenseCode.normalize("NFKC").trim()) ||
    row.assessed_payload_sha256 !== payloadSha ||
    row.rights_status !== rights.rights_status ||
    row.redistribution_scope !== rights.scope ||
    row.personal_data_status !== rights.personal_data_status ||
    row.third_party_rights_status !== "NONE_EVIDENCED" ||
    row.obligations_json !== canonicalJson(rights.obligations) ||
    row.terms_evidence_json !== canonicalJson(rights.evidence) ||
    row.reviewed_at !== rights.reviewed_at ||
    row.next_review_at !== rights.next_review_at ||
    row.decision_sha256 !== decisionSha ||
    row.recommendation_eligible !== 1 ||
    row.safe_record_sha256 !== sha256(row.record_json) ||
    row.legal_attestation_sha256 !== safe.attestation.attestation_sha256
  ) {
    throw new Error(`record rights assessment is not exact for ${row.canonical_record_id}`);
  }
}

function verifyIndexDatabase(
  databasePath: string,
  manifest: LegalSafeSearchIndexManifest,
  safe: VerifiedSafeSnapshot,
): LegalSafeReleaseFile {
  const stats = statSync(databasePath);
  if (
    !stats.isFile() ||
    stats.size !== manifest.sqlite_byte_length ||
    sha256File(databasePath) !== manifest.sqlite_sha256
  ) {
    throw new Error("legal-safe search index bytes or SHA-256 mismatch");
  }
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA query_only = ON; PRAGMA foreign_keys = ON;");
    const integrity = database.prepare("PRAGMA integrity_check").get() as {
      integrity_check: string;
    };
    if (integrity.integrity_check !== "ok") {
      throw new Error(`legal-safe index integrity_check=${integrity.integrity_check}`);
    }
    if (database.prepare("PRAGMA foreign_key_check").all().length !== 0) {
      throw new Error("legal-safe index has foreign-key errors");
    }
    const expectedCounts: Array<[string, number]> = [
      ["records", manifest.record_count],
      ["record_rights_assessment", manifest.assessment_count],
      ["record_search", manifest.record_count],
      ["join_keys", manifest.join_key_count],
      ["aliases", 0],
      ["sources", manifest.source_count],
    ];
    for (const [table, expected] of expectedCounts) {
      if (countTable(database, table) !== expected) {
        throw new Error(`legal-safe index ${table} count mismatch`);
      }
    }
    if (
      metadataValue(database, "legal_safe_manifest") !== canonicalJson(safe.manifest) ||
      metadataValue(database, "legal_safe_attestation") !== canonicalJson(safe.attestation) ||
      metadataValue(database, "canonical_content_sha256") !== canonicalJson(safe.manifest.output_sha256) ||
      metadataValue(database, "index_version") !== canonicalJson(LEGAL_SAFE_RUNTIME_INDEX_VERSION)
    ) {
      throw new Error("legal-safe index embedded metadata differs from signed inputs");
    }
    const gateBase = {
      policy_version: LEGAL_POLICY_VERSION,
      output_content_sha256: safe.manifest.output_sha256,
      legal_attestation_sha256: safe.attestation.attestation_sha256,
      legal_attestation_file_sha256: safe.attestationFile.sha256,
      safe_manifest_sha256: safe.manifestFile.sha256,
      safe_manifest_summary_sha256: safe.manifest.summary_sha256,
      legal_state_sha256: safe.manifest.legal_state_sha256,
      legal_valid_until: safe.manifest.legal_valid_until,
      takedown_denylist_binding_sha256:
        manifest.takedown_denylist_binding_sha256,
      assessment_mode: safe.attestation.assessment_mode,
      projection_mode: safe.attestation.projection_mode,
      public_record_count: manifest.record_count,
    };
    const expectedGate = {
      policy_version: LEGAL_POLICY_VERSION,
      status: "PASS",
      snapshot_content_sha256: safe.manifest.output_sha256,
      output_content_sha256: safe.manifest.output_sha256,
      assessment_mode: safe.attestation.assessment_mode,
      artifact_projection_mode: safe.attestation.projection_mode,
      public_record_count: manifest.record_count,
      assessed_record_count: manifest.record_count,
      legal_attestation_sha256: safe.attestation.attestation_sha256,
      legal_attestation_file_sha256: safe.attestationFile.sha256,
      safe_manifest_sha256: safe.manifestFile.sha256,
      safe_manifest_summary_sha256: safe.manifest.summary_sha256,
      legal_state_sha256: safe.manifest.legal_state_sha256,
      legal_valid_until: safe.manifest.legal_valid_until,
      takedown_denylist_binding_sha256:
        manifest.takedown_denylist_binding_sha256,
      legal_contact_uri: safe.manifest.legal_contact_uri,
      binding_sha256: sha256(canonicalJson(gateBase)),
    };
    if (
      expectedGate.binding_sha256 !== manifest.legal_gate_binding_sha256 ||
      metadataValue(database, "legal_gate") !== canonicalJson(expectedGate)
    ) {
      throw new Error("legal-safe index legal gate binding is invalid");
    }

    const jsonlDigest = createHash("sha256");
    let jsonlBytes = 0;
    let recordCount = 0;
    const statement = database.prepare(
      `SELECT r.canonical_record_id, r.record_json, r.license,
              a.assessed_payload_sha256, a.license_code,
              a.standard_license_sha256, a.rights_status,
              a.redistribution_scope, a.personal_data_status,
              a.third_party_rights_status, a.obligations_json,
              a.terms_evidence_json, a.reviewed_at, a.next_review_at,
              a.decision_sha256, a.recommendation_eligible,
              a.safe_record_sha256, a.legal_attestation_sha256
       FROM records r
       JOIN record_rights_assessment a USING (canonical_record_id)
       ORDER BY r.canonical_record_id`,
    );
    type RecordRow = Parameters<typeof validateSafeRecordRow>[0];
    for (const rawRow of statement.iterate() as Iterable<RecordRow>) {
      validateSafeRecordRow(rawRow, safe);
      const line = `${rawRow.record_json}\n`;
      jsonlDigest.update(line, "utf8");
      jsonlBytes += Buffer.byteLength(line);
      recordCount += 1;
    }
    if (
      recordCount !== safe.manifest.output_count ||
      jsonlBytes !== safe.manifest.output_bytes ||
      jsonlDigest.digest("hex") !== safe.manifest.output_sha256
    ) {
      throw new Error("legal-safe index records do not exactly reproduce the safe JSONL");
    }
  } finally {
    database.close();
  }
  return fileReference(databasePath, INDEX_DATABASE_FILE);
}

function verifyDenylist(
  artifactPath: string,
  manifestPath: string,
  safe: VerifiedSafeSnapshot,
): VerifiedDenylist {
  const verified = verifyLegalTakedownDenylist({ artifactPath, manifestPath });
  const binding = bindLegalSafeAttestationToTakedownDenylist(
    safe.attestation,
    verified.manifest,
  );
  return {
    manifest: verified.manifest,
    artifact: fileReference(artifactPath, DENYLIST_ARTIFACT_FILE),
    manifestFile: fileReference(manifestPath, DENYLIST_MANIFEST_FILE),
    binding,
  };
}

function verifyArtifactSet(paths: {
  safeJsonlPath: string;
  safeManifestPath: string;
  safeAttestationPath: string;
  searchIndexPath: string;
  searchIndexManifestPath: string;
  denylistArtifactPath: string;
  denylistManifestPath: string;
}): VerifiedArtifactSet {
  for (const [label, path] of Object.entries(paths)) {
    assertRegularNonSymlink(path, label);
  }
  const safe = verifySafeSnapshot(
    paths.safeJsonlPath,
    paths.safeManifestPath,
    paths.safeAttestationPath,
  );
  const denylist = verifyDenylist(
    paths.denylistArtifactPath,
    paths.denylistManifestPath,
    safe,
  );
  const indexManifest = validateIndexManifest(
    paths.searchIndexManifestPath,
    safe,
    denylist.binding,
  );
  const indexDatabase = verifyIndexDatabase(
    paths.searchIndexPath,
    indexManifest.manifest,
    safe,
  );
  return {
    safe,
    denylist,
    index: {
      manifest: indexManifest.manifest,
      manifestFile: indexManifest.file,
      database: indexDatabase,
    },
  };
}

function assertRegularNonSymlink(path: string, label: string): void {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file`);
  }
}

function ensureDirectory(path: string, label: string): void {
  mkdirSync(path, { recursive: true });
  const stats = lstatSync(path);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a non-symlink directory`);
  }
}

function insideRoot(root: string, child: string, label: string): string {
  const resolvedRoot = resolve(root);
  const resolvedChild = resolve(child);
  const rel = relative(resolvedRoot, resolvedChild);
  if (rel === "" || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
    throw new Error(`${label} escapes its release root`);
  }
  return resolvedChild;
}

function assertNoSymlinkChain(root: string, target: string, label: string): void {
  const resolvedRoot = resolve(root);
  const resolvedTarget = insideRoot(resolvedRoot, target, label);
  const rel = relative(resolvedRoot, resolvedTarget);
  const parts = rel.split(/[\\/]+/u);
  let current = resolvedRoot;
  const rootStats = lstatSync(current);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new Error("release root must be a non-symlink directory");
  }
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    const stats = lstatSync(current);
    if (stats.isSymbolicLink()) throw new Error(`${label} contains a symlink`);
    if (index < parts.length - 1 && !stats.isDirectory()) {
      throw new Error(`${label} has a non-directory parent component`);
    }
  }
}

function safeReleaseId(value: unknown, label: string): string {
  const id = requiredString(value, label, 192);
  if (!SAFE_ID.test(id) || id === "." || id === "..") {
    throw new Error(`${label} is not a safe release id`);
  }
  return id;
}

function releasePaths(releaseDirectory: string) {
  return {
    safeJsonlPath: resolve(releaseDirectory, SAFE_JSONL_FILE),
    safeManifestPath: resolve(releaseDirectory, SAFE_MANIFEST_FILE),
    safeAttestationPath: resolve(releaseDirectory, SAFE_ATTESTATION_FILE),
    searchIndexPath: resolve(releaseDirectory, INDEX_DATABASE_FILE),
    searchIndexManifestPath: resolve(releaseDirectory, INDEX_MANIFEST_FILE),
    denylistArtifactPath: resolve(releaseDirectory, DENYLIST_ARTIFACT_FILE),
    denylistManifestPath: resolve(releaseDirectory, DENYLIST_MANIFEST_FILE),
  };
}

function parseRelease(
  path: string,
  trustedPublicKeys: Readonly<Record<string, string>>,
): LegalSafeSignedRelease {
  const document = readCanonicalDocument(path, "signed legal-safe release manifest");
  const value = document.value;
  exactKeys(
    value,
    [
      "release_version",
      "release_id",
      "release_sequence",
      "published_at",
      "previous_release_id",
      "previous_release_sequence",
      "legal_policy_version",
      "legal_contact_uri",
      "source_epoch_id",
      "source_cutoff_at",
      "legal_evaluated_at",
      "legal_valid_until",
      "denylist_evaluated_at",
      "legal_state_sha256",
      "takedown_release_binding_sha256",
      "record_count",
      "safe_snapshot",
      "search_index",
      "takedown_denylist",
      "payload_sha256",
      "signature",
    ],
    "signed legal-safe release manifest",
  );
  if (value.release_version !== LEGAL_SAFE_SIGNED_RELEASE_VERSION) {
    throw new Error("signed legal-safe release version is invalid");
  }
  safeReleaseId(value.release_id, "release_id");
  positiveInteger(value.release_sequence, "release_sequence");
  canonicalTimestamp(value.published_at, "published_at");
  if ((value.previous_release_id === null) !== (value.previous_release_sequence === null)) {
    throw new Error("previous release id and sequence must both be null or present");
  }
  if (value.previous_release_id !== null) {
    safeReleaseId(value.previous_release_id, "previous_release_id");
    const previous = positiveInteger(value.previous_release_sequence, "previous_release_sequence");
    if (previous >= (value.release_sequence as number)) {
      throw new Error("previous release sequence must be smaller");
    }
  }
  if (value.legal_policy_version !== LEGAL_POLICY_VERSION) {
    throw new Error("release legal policy version is invalid");
  }
  legalContactUri(value.legal_contact_uri);
  requiredString(value.source_epoch_id, "source_epoch_id");
  canonicalTimestamp(value.source_cutoff_at, "source_cutoff_at");
  const legalEvaluatedAt = canonicalTimestamp(
    value.legal_evaluated_at,
    "legal_evaluated_at",
  );
  const legalValidUntil = value.legal_valid_until === null
    ? null
    : canonicalTimestamp(value.legal_valid_until, "legal_valid_until");
  const denylistEvaluatedAt = canonicalTimestamp(
    value.denylist_evaluated_at,
    "denylist_evaluated_at",
  );
  if (
    Date.parse(legalEvaluatedAt) > Date.parse(denylistEvaluatedAt) ||
    Date.parse(denylistEvaluatedAt) > Date.parse(value.published_at as string)
  ) {
    throw new Error("release evaluation and publication timestamps are out of order");
  }
  sha256Value(value.legal_state_sha256, "release.legal_state_sha256");
  sha256Value(
    value.takedown_release_binding_sha256,
    "release.takedown_release_binding_sha256",
  );
  nonNegativeInteger(value.record_count, "release.record_count");
  if (
    ((value.record_count as number) === 0) !== (legalValidUntil === null) ||
    (legalValidUntil !== null &&
      Date.parse(legalEvaluatedAt) >= Date.parse(legalValidUntil))
  ) {
    throw new Error("release legal validity window is invalid");
  }
  if (!isObject(value.safe_snapshot) || !isObject(value.search_index) || !isObject(value.takedown_denylist)) {
    throw new Error("release artifact groups must be objects");
  }
  exactKeys(value.safe_snapshot, ["jsonl", "manifest", "attestation"], "safe_snapshot");
  exactKeys(value.search_index, ["database", "manifest"], "search_index");
  exactKeys(value.takedown_denylist, ["artifact", "manifest"], "takedown_denylist");
  assertFileReference(value.safe_snapshot.jsonl, SAFE_JSONL_FILE, "safe_snapshot.jsonl");
  assertFileReference(value.safe_snapshot.manifest, SAFE_MANIFEST_FILE, "safe_snapshot.manifest");
  assertFileReference(value.safe_snapshot.attestation, SAFE_ATTESTATION_FILE, "safe_snapshot.attestation");
  assertFileReference(value.search_index.database, INDEX_DATABASE_FILE, "search_index.database");
  assertFileReference(value.search_index.manifest, INDEX_MANIFEST_FILE, "search_index.manifest");
  assertFileReference(value.takedown_denylist.artifact, DENYLIST_ARTIFACT_FILE, "takedown_denylist.artifact");
  assertFileReference(value.takedown_denylist.manifest, DENYLIST_MANIFEST_FILE, "takedown_denylist.manifest");
  const payloadSha = sha256Value(value.payload_sha256, "release.payload_sha256");
  const signature = parseSignature(value.signature, "release.signature");
  const { payload_sha256: _payloadSha, signature: _signature, ...payload } = value;
  if (sha256(canonicalJson(payload)) !== payloadSha) {
    throw new Error("release payload SHA-256 mismatch");
  }
  verifySignature(RELEASE_SIGNATURE_DOMAIN, payload, signature, trustedPublicKeys);
  return value as unknown as LegalSafeSignedRelease;
}

function parsePointer(
  path: string,
  trustedPublicKeys: Readonly<Record<string, string>>,
): LegalSafeSignedPointer {
  const document = readCanonicalDocument(path, "current-legal pointer");
  const value = document.value;
  exactKeys(
    value,
    [
      "pointer_version",
      "release_id",
      "release_sequence",
      "release_manifest",
      "release_manifest_sha256",
      "release_manifest_bytes",
      "updated_at",
      "legal_policy_version",
      "legal_state_sha256",
      "takedown_release_binding_sha256",
      "payload_sha256",
      "signature",
    ],
    "current-legal pointer",
  );
  if (value.pointer_version !== LEGAL_SAFE_SIGNED_POINTER_VERSION) {
    throw new Error("current-legal pointer version is invalid");
  }
  const releaseId = safeReleaseId(value.release_id, "pointer.release_id");
  positiveInteger(value.release_sequence, "pointer.release_sequence");
  const expectedReleasePath = `versions/${releaseId}/${RELEASE_MANIFEST_FILE}`;
  if (value.release_manifest !== expectedReleasePath) {
    throw new Error("current-legal release_manifest contains traversal or is non-canonical");
  }
  sha256Value(value.release_manifest_sha256, "pointer.release_manifest_sha256");
  positiveInteger(value.release_manifest_bytes, "pointer.release_manifest_bytes");
  canonicalTimestamp(value.updated_at, "pointer.updated_at");
  if (value.legal_policy_version !== LEGAL_POLICY_VERSION) {
    throw new Error("pointer legal policy version is invalid");
  }
  sha256Value(value.legal_state_sha256, "pointer.legal_state_sha256");
  sha256Value(
    value.takedown_release_binding_sha256,
    "pointer.takedown_release_binding_sha256",
  );
  const payloadSha = sha256Value(value.payload_sha256, "pointer.payload_sha256");
  const signature = parseSignature(value.signature, "pointer.signature");
  const { payload_sha256: _payloadSha, signature: _signature, ...payload } = value;
  if (sha256(canonicalJson(payload)) !== payloadSha) {
    throw new Error("current-legal pointer payload SHA-256 mismatch");
  }
  verifySignature(POINTER_SIGNATURE_DOMAIN, payload, signature, trustedPublicKeys);
  return value as unknown as LegalSafeSignedPointer;
}

function crossCheckRelease(
  release: LegalSafeSignedRelease,
  artifacts: VerifiedArtifactSet,
): void {
  const expectedSafe = {
    jsonl: artifacts.safe.jsonl,
    manifest: artifacts.safe.manifestFile,
    attestation: artifacts.safe.attestationFile,
  };
  const expectedIndex = {
    database: artifacts.index.database,
    manifest: artifacts.index.manifestFile,
  };
  const expectedDenylist = {
    artifact: artifacts.denylist.artifact,
    manifest: artifacts.denylist.manifestFile,
  };
  if (
    release.release_id !== releaseIdFor(release.release_sequence, artifacts) ||
    canonicalJson(release.safe_snapshot) !== canonicalJson(expectedSafe) ||
    canonicalJson(release.search_index) !== canonicalJson(expectedIndex) ||
    canonicalJson(release.takedown_denylist) !== canonicalJson(expectedDenylist) ||
    release.legal_policy_version !== artifacts.safe.manifest.legal_policy_version ||
    release.legal_contact_uri !== artifacts.safe.manifest.legal_contact_uri ||
    release.source_epoch_id !== artifacts.safe.manifest.source_epoch_id ||
    release.source_cutoff_at !== artifacts.safe.manifest.cutoff_at ||
    release.legal_evaluated_at !== artifacts.safe.manifest.evaluated_at ||
    release.legal_valid_until !== artifacts.safe.manifest.legal_valid_until ||
    release.denylist_evaluated_at !== artifacts.denylist.manifest.cutoff_at ||
    release.legal_state_sha256 !== artifacts.safe.manifest.legal_state_sha256 ||
    release.takedown_release_binding_sha256 !== artifacts.denylist.binding.release_binding_sha256 ||
    release.record_count !== artifacts.safe.manifest.output_count ||
    release.record_count !== artifacts.index.manifest.record_count ||
    artifacts.index.manifest.takedown_denylist_binding_sha256 !==
      artifacts.denylist.binding.release_binding_sha256 ||
    artifacts.index.manifest.legal_valid_until !== release.legal_valid_until
  ) {
    throw new Error("signed release fields do not exactly match the verified legal-safe artifacts");
  }
}

function verifyReleaseAtPath(
  releaseRoot: string,
  releaseManifestPath: string,
  trustedPublicKeys: Readonly<Record<string, string>>,
): Omit<VerifiedLegalSafeSignedRelease, "pointer"> {
  assertNoSymlinkChain(releaseRoot, releaseManifestPath, "release manifest path");
  const release = parseRelease(releaseManifestPath, trustedPublicKeys);
  const releaseDirectory = dirname(releaseManifestPath);
  if (basename(releaseDirectory) !== release.release_id) {
    throw new Error("release directory does not match signed release_id");
  }
  const paths = releasePaths(releaseDirectory);
  for (const [label, path] of Object.entries(paths)) {
    assertNoSymlinkChain(releaseRoot, path, label);
  }
  const artifacts = verifyArtifactSet(paths);
  crossCheckRelease(release, artifacts);
  return {
    release,
    releaseManifestPath,
    ...paths,
  };
}

export async function verifyLegalSafeSignedRelease(
  options: VerifyLegalSafeSignedReleaseOptions,
): Promise<VerifiedLegalSafeSignedRelease> {
  const releaseRoot = resolve(options.releaseRoot);
  if (!existsSync(releaseRoot)) throw new Error("legal release root does not exist");
  const rootStats = lstatSync(releaseRoot);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new Error("legal release root must be a non-symlink directory");
  }
  if (options.minimumSequence !== undefined) {
    positiveInteger(options.minimumSequence, "minimumSequence");
  }
  const pointerPath = resolve(releaseRoot, CURRENT_LEGAL_POINTER_FILE);
  if (!existsSync(pointerPath)) throw new Error("no signed current-legal release exists");
  assertNoSymlinkChain(releaseRoot, pointerPath, "current-legal pointer path");
  const pointer = parsePointer(pointerPath, options.trustedPublicKeys);
  if (
    options.minimumSequence !== undefined &&
    pointer.release_sequence < options.minimumSequence
  ) {
    throw new Error(
      `rollback detected: release sequence ${pointer.release_sequence} is below minimum ${options.minimumSequence}`,
    );
  }
  const releaseManifestPath = insideRoot(
    releaseRoot,
    resolve(releaseRoot, ...pointer.release_manifest.split("/")),
    "current-legal release manifest",
  );
  assertNoSymlinkChain(releaseRoot, releaseManifestPath, "current-legal release manifest");
  const releaseStats = statSync(releaseManifestPath);
  if (
    !releaseStats.isFile() ||
    releaseStats.size !== pointer.release_manifest_bytes ||
    sha256File(releaseManifestPath) !== pointer.release_manifest_sha256
  ) {
    throw new Error("current-legal pointer release manifest hash or size mismatch");
  }
  const verified = verifyReleaseAtPath(
    releaseRoot,
    releaseManifestPath,
    options.trustedPublicKeys,
  );
  if (
    verified.release.release_id !== pointer.release_id ||
    verified.release.release_sequence !== pointer.release_sequence ||
    verified.release.published_at !== pointer.updated_at ||
    verified.release.legal_policy_version !== pointer.legal_policy_version ||
    verified.release.legal_state_sha256 !== pointer.legal_state_sha256 ||
    verified.release.takedown_release_binding_sha256 !==
      pointer.takedown_release_binding_sha256 ||
    verified.release.signature.key_id !== pointer.signature.key_id
  ) {
    throw new Error("current-legal pointer and signed release manifest disagree");
  }
  return { pointer, ...verified };
}

function copyAndRehash(
  source: string,
  target: string,
  expected: LegalSafeReleaseFile,
): void {
  copyFileSync(source, target, 0);
  const copied = fileReference(target, expected.path);
  if (copied.sha256 !== expected.sha256 || copied.bytes !== expected.bytes) {
    throw new Error(`copied artifact changed while staging: ${expected.path}`);
  }
  const descriptor = openSync(target, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function writeDurableCanonical(path: string, value: unknown): void {
  writeFileSync(path, `${canonicalJson(value)}\n`, { encoding: "utf8", flag: "wx" });
  const descriptor = openSync(path, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function signedRelease(
  artifacts: VerifiedArtifactSet,
  releaseId: string,
  releaseSequence: number,
  publishedAt: string,
  previous: LegalSafeSignedPointer | null,
  keyId: string,
  privateKey: KeyObject,
): LegalSafeSignedRelease {
  const payload: Omit<LegalSafeSignedRelease, "payload_sha256" | "signature"> = {
    release_version: LEGAL_SAFE_SIGNED_RELEASE_VERSION,
    release_id: releaseId,
    release_sequence: releaseSequence,
    published_at: publishedAt,
    previous_release_id: previous?.release_id ?? null,
    previous_release_sequence: previous?.release_sequence ?? null,
    legal_policy_version: LEGAL_POLICY_VERSION,
    legal_contact_uri: artifacts.safe.manifest.legal_contact_uri,
    source_epoch_id: artifacts.safe.manifest.source_epoch_id,
    source_cutoff_at: artifacts.safe.manifest.cutoff_at,
    legal_evaluated_at: artifacts.safe.manifest.evaluated_at,
    legal_valid_until: artifacts.safe.manifest.legal_valid_until,
    denylist_evaluated_at: artifacts.denylist.manifest.cutoff_at,
    legal_state_sha256: artifacts.safe.manifest.legal_state_sha256,
    takedown_release_binding_sha256:
      artifacts.denylist.binding.release_binding_sha256,
    record_count: artifacts.safe.manifest.output_count,
    safe_snapshot: {
      jsonl: artifacts.safe.jsonl,
      manifest: artifacts.safe.manifestFile,
      attestation: artifacts.safe.attestationFile,
    },
    search_index: {
      database: artifacts.index.database,
      manifest: artifacts.index.manifestFile,
    },
    takedown_denylist: {
      artifact: artifacts.denylist.artifact,
      manifest: artifacts.denylist.manifestFile,
    },
  };
  return {
    ...payload,
    payload_sha256: sha256(canonicalJson(payload)),
    signature: signatureEnvelope(
      RELEASE_SIGNATURE_DOMAIN,
      payload as unknown as JsonObject,
      keyId,
      privateKey,
    ),
  };
}

function signedPointer(
  release: LegalSafeSignedRelease,
  releaseManifest: LegalSafeReleaseFile,
  keyId: string,
  privateKey: KeyObject,
): LegalSafeSignedPointer {
  const payload: Omit<LegalSafeSignedPointer, "payload_sha256" | "signature"> = {
    pointer_version: LEGAL_SAFE_SIGNED_POINTER_VERSION,
    release_id: release.release_id,
    release_sequence: release.release_sequence,
    release_manifest: `versions/${release.release_id}/${RELEASE_MANIFEST_FILE}`,
    release_manifest_sha256: releaseManifest.sha256,
    release_manifest_bytes: releaseManifest.bytes,
    updated_at: release.published_at,
    legal_policy_version: LEGAL_POLICY_VERSION,
    legal_state_sha256: release.legal_state_sha256,
    takedown_release_binding_sha256: release.takedown_release_binding_sha256,
  };
  return {
    ...payload,
    payload_sha256: sha256(canonicalJson(payload)),
    signature: signatureEnvelope(
      POINTER_SIGNATURE_DOMAIN,
      payload as unknown as JsonObject,
      keyId,
      privateKey,
    ),
  };
}

function releaseIdFor(
  releaseSequence: number,
  artifacts: VerifiedArtifactSet,
): string {
  return `legal-${releaseSequence}-${artifacts.denylist.binding.release_binding_sha256.slice(0, 16)}-${artifacts.index.database.sha256.slice(0, 16)}`;
}

export async function publishLegalSafeSignedRelease(
  options: PublishLegalSafeSignedReleaseOptions,
): Promise<PublishLegalSafeSignedReleaseResult> {
  const releaseSequence = positiveInteger(options.releaseSequence, "releaseSequence");
  const approvalTrust = requiredApprovalTrust(options.approvalTrust);
  const keyId = validateKeyId(options.keyId, "keyId");
  const publishedAt = canonicalTimestamp(
    options.publishedAt ?? new Date().toISOString(),
    "publishedAt",
  );
  const privateKey = privateEd25519Key(options.privateKeyPem);
  assertOwnSigningKeyTrusted(keyId, privateKey, options.trustedPublicKeys);

  const releaseRoot = resolve(options.releaseRoot);
  ensureDirectory(releaseRoot, "legal release root");
  const versionsRoot = resolve(releaseRoot, "versions");
  ensureDirectory(versionsRoot, "legal release versions root");
  const pointerPath = resolve(releaseRoot, CURRENT_LEGAL_POINTER_FILE);
  let current: VerifiedLegalSafeSignedRelease | null = null;
  if (existsSync(pointerPath)) {
    current = await verifyLegalSafeSignedRelease({
      releaseRoot,
      trustedPublicKeys: options.trustedPublicKeys,
    });
    if (releaseSequence <= current.pointer.release_sequence) {
      throw new Error(
        `releaseSequence must be strictly greater than current sequence ${current.pointer.release_sequence}`,
      );
    }
    if (Date.parse(publishedAt) < Date.parse(current.pointer.updated_at)) {
      throw new Error("publishedAt cannot predate the current signed release");
    }
  }

  const sourcePaths = {
    safeJsonlPath: resolve(options.safeJsonlPath),
    safeManifestPath: resolve(options.safeManifestPath),
    safeAttestationPath: resolve(options.safeAttestationPath),
    searchIndexPath: resolve(options.searchIndexPath),
    searchIndexManifestPath: resolve(options.searchIndexManifestPath),
    denylistArtifactPath: resolve(options.denylistArtifactPath),
    denylistManifestPath: resolve(options.denylistManifestPath),
  };
  const sourceArtifacts = verifyArtifactSet(sourcePaths);
  verifyApprovalTrustCommitments(sourceArtifacts.safe, approvalTrust);
  const releaseId = releaseIdFor(releaseSequence, sourceArtifacts);
  const finalDirectory = resolve(versionsRoot, releaseId);
  if (existsSync(finalDirectory)) {
    throw new Error(`immutable legal release directory already exists: ${releaseId}`);
  }

  const stagingDirectory = mkdtempSync(join(versionsRoot, ".legal-staging-"));
  let installed = false;
  let pointerTemporary: string | null = null;
  try {
    const stagedPaths = releasePaths(stagingDirectory);
    copyAndRehash(sourcePaths.safeJsonlPath, stagedPaths.safeJsonlPath, sourceArtifacts.safe.jsonl);
    copyAndRehash(sourcePaths.safeManifestPath, stagedPaths.safeManifestPath, sourceArtifacts.safe.manifestFile);
    copyAndRehash(sourcePaths.safeAttestationPath, stagedPaths.safeAttestationPath, sourceArtifacts.safe.attestationFile);
    copyAndRehash(sourcePaths.searchIndexPath, stagedPaths.searchIndexPath, sourceArtifacts.index.database);
    copyAndRehash(sourcePaths.searchIndexManifestPath, stagedPaths.searchIndexManifestPath, sourceArtifacts.index.manifestFile);
    copyAndRehash(sourcePaths.denylistArtifactPath, stagedPaths.denylistArtifactPath, sourceArtifacts.denylist.artifact);
    copyAndRehash(sourcePaths.denylistManifestPath, stagedPaths.denylistManifestPath, sourceArtifacts.denylist.manifestFile);

    const stagedArtifacts = verifyArtifactSet(stagedPaths);
    verifyApprovalTrustCommitments(stagedArtifacts.safe, approvalTrust);
    if (
      canonicalJson(stagedArtifacts.safe.manifest) !== canonicalJson(sourceArtifacts.safe.manifest) ||
      stagedArtifacts.index.database.sha256 !== sourceArtifacts.index.database.sha256 ||
      stagedArtifacts.denylist.binding.release_binding_sha256 !==
        sourceArtifacts.denylist.binding.release_binding_sha256
    ) {
      throw new Error("staged legal-safe artifacts differ from the verified source set");
    }
    const release = signedRelease(
      stagedArtifacts,
      releaseId,
      releaseSequence,
      publishedAt,
      current?.pointer ?? null,
      keyId,
      privateKey,
    );
    const stagedReleasePath = resolve(stagingDirectory, RELEASE_MANIFEST_FILE);
    writeDurableCanonical(stagedReleasePath, release);
    const parsedStagedRelease = parseRelease(stagedReleasePath, options.trustedPublicKeys);
    crossCheckRelease(parsedStagedRelease, stagedArtifacts);

    renameSync(stagingDirectory, finalDirectory);
    installed = true;
    const finalReleasePath = resolve(finalDirectory, RELEASE_MANIFEST_FILE);
    const finalVerified = verifyReleaseAtPath(
      releaseRoot,
      finalReleasePath,
      options.trustedPublicKeys,
    );
    const releaseManifestRef = fileReference(
      finalReleasePath,
      `versions/${releaseId}/${RELEASE_MANIFEST_FILE}`,
    );
    const pointer = signedPointer(
      finalVerified.release,
      releaseManifestRef,
      keyId,
      privateKey,
    );
    pointerTemporary = resolve(
      releaseRoot,
      `.${CURRENT_LEGAL_POINTER_FILE}.${process.pid}-${randomUUID()}.tmp`,
    );
    writeDurableCanonical(pointerTemporary, pointer);
    const parsedPointer = parsePointer(pointerTemporary, options.trustedPublicKeys);
    if (
      parsedPointer.release_manifest_sha256 !== releaseManifestRef.sha256 ||
      parsedPointer.release_manifest_bytes !== releaseManifestRef.bytes
    ) {
      throw new Error("staged current-legal pointer does not bind the release manifest");
    }
    renameSync(pointerTemporary, pointerPath);
    pointerTemporary = null;

    const verified = await verifyLegalSafeSignedRelease({
      releaseRoot,
      trustedPublicKeys: options.trustedPublicKeys,
      minimumSequence: releaseSequence,
    });
    return {
      ...verified,
      currentLegalPointerPath: pointerPath,
    };
  } catch (error) {
    if (!installed) rmSync(stagingDirectory, { recursive: true, force: true });
    if (pointerTemporary !== null) rmSync(pointerTemporary, { force: true });
    throw error;
  }
}
