import {
  createHash,
  createHmac,
  createPublicKey,
  verify as verifyBytes,
  type KeyObject,
} from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { LEGAL_POLICY_VERSION } from "./legal-compliance.js";

const RELEASE_VERSION = "legal-safe-signed-release-v1";
const POINTER_VERSION = "legal-safe-signed-pointer-v1";
const DENYLIST_VERSION = "legal-takedown-denylist-v1";
const DENYLIST_MANIFEST_VERSION = "legal-takedown-denylist-manifest-v1";
const DENYLIST_DOMAIN = "korea-public-data/legal-suppression/v1";
const RELEASE_SIGNATURE_DOMAIN = "korea-public-data/legal-safe-signed-release/v1";
const POINTER_SIGNATURE_DOMAIN = "korea-public-data/legal-safe-signed-pointer/v1";
const SHA256 = /^[a-f0-9]{64}$/u;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,191}$/u;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

const POINTER_KEYS = [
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
] as const;

const RELEASE_KEYS = [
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
] as const;

const SEARCH_INDEX_MANIFEST_KEYS = [
  "index_version", "runtime_index_version", "safe_snapshot_version",
  "source_snapshot_version", "epoch_id", "cutoff_at", "evaluated_at",
  "legal_valid_until", "legal_policy_version", "legal_contact_uri",
  "assessment_mode", "projection_mode", "safe_content_sha256",
  "safe_content_bytes", "safe_manifest_file_sha256",
  "safe_manifest_summary_sha256", "safe_attestation_file_sha256",
  "safe_attestation_sha256", "legal_state_sha256",
  "takedown_denylist_binding_sha256", "legal_gate_binding_sha256",
  "record_count", "dataset_count", "access_unit_count", "operation_count",
  "relation_count", "non_data_count", "source_count", "sources_with_records",
  "join_key_count", "alias_count", "exact_alias_count", "assessment_count",
  "sqlite_byte_length", "sqlite_sha256", "summary_sha256",
] as const;

const DENYLIST_KEYS = [
  "schema_version",
  "cutoff_at",
  "digest_algorithm",
  "digest_domain",
  "entries",
] as const;

const DENYLIST_MANIFEST_KEYS = [
  "manifest_version",
  "artifact_schema_version",
  "cutoff_at",
  "digest_algorithm",
  "digest_domain",
  "source_state_scope",
  "source_database_state_hmac_sha256",
  "key_verification_hmac_sha256",
  "entry_count",
  "content_encoding",
  "content_bytes",
  "content_sha256",
  "denylist_state_binding_sha256",
  "manifest_sha256",
] as const;

type JsonObject = Record<string, unknown>;
type TargetType = "ARTIFACT" | "OBSERVATION" | "SOURCE";

interface FileReference {
  path: string;
  sha256: string;
  bytes: number;
}

interface SignatureEnvelope {
  algorithm: "Ed25519";
  key_id: string;
  signature_base64: string;
}

interface RuntimePointer extends JsonObject {
  release_id: string;
  release_sequence: number;
  release_manifest: string;
  release_manifest_sha256: string;
  release_manifest_bytes: number;
  updated_at: string;
  legal_policy_version: typeof LEGAL_POLICY_VERSION;
  legal_state_sha256: string;
  takedown_release_binding_sha256: string;
  signature: SignatureEnvelope;
}

interface RuntimeRelease extends JsonObject {
  release_id: string;
  release_sequence: number;
  published_at: string;
  legal_contact_uri: string;
  source_epoch_id: string;
  source_cutoff_at: string;
  legal_evaluated_at: string;
  legal_valid_until: string | null;
  denylist_evaluated_at: string;
  legal_state_sha256: string;
  takedown_release_binding_sha256: string;
  record_count: number;
  search_index: { database: FileReference; manifest: FileReference };
  takedown_denylist: { artifact: FileReference; manifest: FileReference };
  signature: SignatureEnvelope;
}

export interface RuntimeLegalRelease {
  readonly release_id: string;
  readonly release_sequence: number;
  readonly published_at: string;
  readonly legal_contact_uri: string;
  readonly legal_valid_until: string | null;
  readonly legal_state_sha256: string;
  readonly takedown_release_binding_sha256: string;
  readonly record_count: number;
  readonly search_index_path: string;
  readonly search_index_sha256: string;
  readonly legal_gate_binding_sha256: string;
  readonly denylist_cutoff_at: string;
  assertUsable(): void;
  isTargetSuppressed(targetType: "SOURCE" | "OBSERVATION", targetId: string): boolean;
  isSuppressed(sourceId: string, observationId: string): boolean;
  dispose(): void;
}

interface RuntimeFileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtime_ms: number;
  readonly ctime_ms: number;
}

function runtimeFileIdentity(path: string): RuntimeFileIdentity {
  const stats = statSync(path);
  if (!stats.isFile() || lstatSync(path).isSymbolicLink()) {
    throw new Error("verified legal search index is no longer a regular non-symlink file");
  }
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtime_ms: stats.mtimeMs,
    ctime_ms: stats.ctimeMs,
  };
}

function sameRuntimeFileIdentity(
  left: RuntimeFileIdentity,
  right: RuntimeFileIdentity,
): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtime_ms === right.mtime_ms &&
    left.ctime_ms === right.ctime_ms;
}

export interface RuntimeLegalReleaseEnvironment {
  KOREA_PUBLIC_DATA_INDEX_PATH?: string;
  KOREA_PUBLIC_DATA_LEGAL_RELEASE_ROOT?: string;
  KOREA_PUBLIC_DATA_LEGAL_RELEASE_TRUSTED_KEYS_JSON?: string;
  KOREA_PUBLIC_DATA_LEGAL_RELEASE_MIN_SEQUENCE?: string;
  KOREA_PUBLIC_DATA_TAKEDOWN_HMAC_KEY_BASE64?: string;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort(compareText)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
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

function exactKeys(value: JsonObject, expected: readonly string[], label: string): void {
  const actual = Object.keys(value).sort(compareText);
  const wanted = [...expected].sort(compareText);
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new Error(`${label} has unexpected or missing fields`);
  }
}

function requiredString(value: unknown, label: string, maximum = 4096): string {
  if (typeof value !== "string" || value === "" || value.length > maximum || value.includes("\0")) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function digest(value: unknown, label: string): string {
  const text = requiredString(value, label, 64);
  if (!SHA256.test(text)) throw new Error(`${label} is not SHA-256`);
  return text;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  const integer = nonNegativeInteger(value, label);
  if (integer === 0) throw new Error(`${label} must be positive`);
  return integer;
}

function timestamp(value: unknown, label: string): string {
  const text = requiredString(value, label, 64);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(text)) {
    throw new Error(`${label} must include an ISO timezone`);
  }
  const parsed = new Date(text);
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString() !== text) {
    throw new Error(`${label} must be canonical UTC ISO time`);
  }
  return text;
}

function canonicalDocument(path: string, label: string): JsonObject {
  const bytes = readFileSync(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  if (!isObject(parsed) || bytes.toString("utf8") !== `${canonicalJson(parsed)}\n`) {
    throw new Error(`${label} is not canonical JSON`);
  }
  return parsed;
}

function safeInside(root: string, target: string, label: string): string {
  const normalizedRoot = resolve(root);
  const normalizedTarget = resolve(target);
  const pathFromRoot = relative(normalizedRoot, normalizedTarget);
  if (pathFromRoot === "" || pathFromRoot === ".." || pathFromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(pathFromRoot)) {
    throw new Error(`${label} escapes the legal release root`);
  }
  let current = normalizedRoot;
  if (lstatSync(current).isSymbolicLink()) throw new Error(`${label} root is a symlink`);
  for (const segment of pathFromRoot.split(/[\\/]/u)) {
    current = resolve(current, segment);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new Error(`${label} contains a symlink`);
    }
  }
  return normalizedTarget;
}

function verifiedFile(
  root: string,
  releaseDirectory: string,
  reference: unknown,
  expectedName: string,
  label: string,
): string {
  if (!isObject(reference)) throw new Error(`${label} is invalid`);
  exactKeys(reference, ["path", "sha256", "bytes"], label);
  if (reference.path !== expectedName) throw new Error(`${label}.path is invalid`);
  const expectedHash = digest(reference.sha256, `${label}.sha256`);
  const expectedBytes = nonNegativeInteger(reference.bytes, `${label}.bytes`);
  const path = safeInside(root, resolve(releaseDirectory, expectedName), label);
  const stats = statSync(path);
  if (!stats.isFile() || stats.size !== expectedBytes || sha256File(path) !== expectedHash) {
    throw new Error(`${label} bytes or SHA-256 mismatch`);
  }
  return path;
}

function trustedKeys(value: string | undefined): Readonly<Record<string, KeyObject>> {
  if (value === undefined || value.trim() === "") {
    throw new Error("KOREA_PUBLIC_DATA_LEGAL_RELEASE_TRUSTED_KEYS_JSON is required");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error("trusted legal release keys are not valid JSON");
  }
  if (!isObject(parsed) || Object.keys(parsed).length === 0) {
    throw new Error("trusted legal release keys must be a non-empty object");
  }
  const result: Record<string, KeyObject> = {};
  for (const [keyId, pem] of Object.entries(parsed)) {
    if (!SAFE_ID.test(keyId) || typeof pem !== "string") {
      throw new Error("trusted legal release key entry is invalid");
    }
    let key: KeyObject;
    try {
      key = createPublicKey(pem);
    } catch {
      throw new Error(`trusted legal release key ${keyId} is invalid PEM`);
    }
    if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
      throw new Error(`trusted legal release key ${keyId} must be Ed25519`);
    }
    result[keyId] = key;
  }
  return result;
}

function signature(value: unknown, label: string): SignatureEnvelope {
  if (!isObject(value)) throw new Error(`${label} is invalid`);
  exactKeys(value, ["algorithm", "key_id", "signature_base64"], label);
  if (value.algorithm !== "Ed25519") throw new Error(`${label} must use Ed25519`);
  const keyId = requiredString(value.key_id, `${label}.key_id`, 128);
  if (!SAFE_ID.test(keyId)) throw new Error(`${label}.key_id is invalid`);
  const encoded = requiredString(value.signature_base64, `${label}.signature_base64`, 256);
  if (!BASE64.test(encoded)) throw new Error(`${label}.signature_base64 is invalid`);
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length !== 64 || bytes.toString("base64") !== encoded) {
    throw new Error(`${label}.signature_base64 is non-canonical`);
  }
  return { algorithm: "Ed25519", key_id: keyId, signature_base64: encoded };
}

function verifySignature(
  domain: string,
  payload: JsonObject,
  envelope: SignatureEnvelope,
  keys: Readonly<Record<string, KeyObject>>,
): void {
  const key = keys[envelope.key_id];
  if (key === undefined) throw new Error(`untrusted legal release key ${envelope.key_id}`);
  if (!verifyBytes(
    null,
    Buffer.from(`${domain}\0${canonicalJson(payload)}`, "utf8"),
    key,
    Buffer.from(envelope.signature_base64, "base64"),
  )) {
    throw new Error("legal release Ed25519 signature verification failed");
  }
}

function signedDocument(
  value: JsonObject,
  expectedKeys: readonly string[],
  domain: string,
  keys: Readonly<Record<string, KeyObject>>,
  label: string,
): SignatureEnvelope {
  exactKeys(value, expectedKeys, label);
  const payloadHash = digest(value.payload_sha256, `${label}.payload_sha256`);
  const envelope = signature(value.signature, `${label}.signature`);
  const { payload_sha256: _hash, signature: _signature, ...payload } = value;
  if (sha256(canonicalJson(payload)) !== payloadHash) {
    throw new Error(`${label} payload SHA-256 mismatch`);
  }
  verifySignature(domain, payload, envelope, keys);
  return envelope;
}

function fileReference(value: unknown, expectedPath: string, label: string): FileReference {
  if (!isObject(value)) throw new Error(`${label} is invalid`);
  exactKeys(value, ["path", "sha256", "bytes"], label);
  if (value.path !== expectedPath) throw new Error(`${label}.path is invalid`);
  return {
    path: expectedPath,
    sha256: digest(value.sha256, `${label}.sha256`),
    bytes: nonNegativeInteger(value.bytes, `${label}.bytes`),
  };
}

function parsePointer(value: JsonObject, keys: Readonly<Record<string, KeyObject>>): RuntimePointer {
  const envelope = signedDocument(value, POINTER_KEYS, POINTER_SIGNATURE_DOMAIN, keys, "current-legal pointer");
  if (value.pointer_version !== POINTER_VERSION || value.legal_policy_version !== LEGAL_POLICY_VERSION) {
    throw new Error("current-legal pointer version or policy is invalid");
  }
  const releaseId = requiredString(value.release_id, "pointer.release_id", 192);
  if (!SAFE_ID.test(releaseId)) throw new Error("pointer.release_id is invalid");
  const sequence = positiveInteger(value.release_sequence, "pointer.release_sequence");
  if (value.release_manifest !== `versions/${releaseId}/release.json`) {
    throw new Error("pointer.release_manifest is non-canonical or contains traversal");
  }
  digest(value.release_manifest_sha256, "pointer.release_manifest_sha256");
  positiveInteger(value.release_manifest_bytes, "pointer.release_manifest_bytes");
  timestamp(value.updated_at, "pointer.updated_at");
  digest(value.legal_state_sha256, "pointer.legal_state_sha256");
  digest(value.takedown_release_binding_sha256, "pointer.takedown_release_binding_sha256");
  return {
    ...value,
    release_id: releaseId,
    release_sequence: sequence,
    release_manifest: value.release_manifest,
    release_manifest_sha256: value.release_manifest_sha256 as string,
    release_manifest_bytes: value.release_manifest_bytes as number,
    updated_at: value.updated_at as string,
    legal_policy_version: LEGAL_POLICY_VERSION,
    legal_state_sha256: value.legal_state_sha256 as string,
    takedown_release_binding_sha256: value.takedown_release_binding_sha256 as string,
    signature: envelope,
  };
}

function parseRelease(value: JsonObject, keys: Readonly<Record<string, KeyObject>>): RuntimeRelease {
  const envelope = signedDocument(value, RELEASE_KEYS, RELEASE_SIGNATURE_DOMAIN, keys, "legal release");
  if (value.release_version !== RELEASE_VERSION || value.legal_policy_version !== LEGAL_POLICY_VERSION) {
    throw new Error("legal release version or policy is invalid");
  }
  const releaseId = requiredString(value.release_id, "release.release_id", 192);
  if (!SAFE_ID.test(releaseId)) throw new Error("release.release_id is invalid");
  const sequence = positiveInteger(value.release_sequence, "release.release_sequence");
  const publishedAt = timestamp(value.published_at, "release.published_at");
  const sourceCutoff = timestamp(value.source_cutoff_at, "release.source_cutoff_at");
  const legalEvaluated = timestamp(value.legal_evaluated_at, "release.legal_evaluated_at");
  const legalValidUntil = value.legal_valid_until === null
    ? null
    : timestamp(value.legal_valid_until, "release.legal_valid_until");
  const denylistEvaluated = timestamp(value.denylist_evaluated_at, "release.denylist_evaluated_at");
  if (Date.parse(sourceCutoff) > Date.parse(legalEvaluated) || Date.parse(legalEvaluated) > Date.parse(denylistEvaluated) || Date.parse(denylistEvaluated) > Date.parse(publishedAt)) {
    throw new Error("legal release timestamps are out of order");
  }
  const contact = requiredString(value.legal_contact_uri, "release.legal_contact_uri", 2048);
  const parsedContact = new URL(contact);
  if (!new Set(["https:", "mailto:"]).has(parsedContact.protocol) || parsedContact.username !== "" || parsedContact.password !== "") {
    throw new Error("release.legal_contact_uri is invalid");
  }
  requiredString(value.source_epoch_id, "release.source_epoch_id");
  digest(value.legal_state_sha256, "release.legal_state_sha256");
  digest(value.takedown_release_binding_sha256, "release.takedown_release_binding_sha256");
  const recordCount = nonNegativeInteger(value.record_count, "release.record_count");
  if (
    (recordCount === 0) !== (legalValidUntil === null) ||
    (legalValidUntil !== null &&
      Date.parse(legalEvaluated) >= Date.parse(legalValidUntil))
  ) {
    throw new Error("legal release validity window is invalid");
  }
  if (!isObject(value.search_index) || !isObject(value.takedown_denylist) || !isObject(value.safe_snapshot)) {
    throw new Error("legal release artifact groups are invalid");
  }
  exactKeys(value.search_index, ["database", "manifest"], "release.search_index");
  exactKeys(value.takedown_denylist, ["artifact", "manifest"], "release.takedown_denylist");
  exactKeys(value.safe_snapshot, ["jsonl", "manifest", "attestation"], "release.safe_snapshot");
  fileReference(value.safe_snapshot.jsonl, "safe-snapshot.jsonl", "release.safe_snapshot.jsonl");
  fileReference(value.safe_snapshot.manifest, "safe-snapshot.manifest.json", "release.safe_snapshot.manifest");
  fileReference(value.safe_snapshot.attestation, "safe-snapshot.attestation.json", "release.safe_snapshot.attestation");
  const searchIndex = {
    database: fileReference(value.search_index.database, "legal-safe-search.sqlite3", "release.search_index.database"),
    manifest: fileReference(value.search_index.manifest, "legal-safe-search.manifest.json", "release.search_index.manifest"),
  };
  const takedown = {
    artifact: fileReference(value.takedown_denylist.artifact, "legal-takedown-denylist.json", "release.takedown_denylist.artifact"),
    manifest: fileReference(value.takedown_denylist.manifest, "legal-takedown-denylist.manifest.json", "release.takedown_denylist.manifest"),
  };
  return {
    ...value,
    release_id: releaseId,
    release_sequence: sequence,
    published_at: publishedAt,
    legal_contact_uri: contact,
    source_epoch_id: value.source_epoch_id as string,
    source_cutoff_at: sourceCutoff,
    legal_evaluated_at: legalEvaluated,
    legal_valid_until: legalValidUntil,
    denylist_evaluated_at: denylistEvaluated,
    legal_state_sha256: value.legal_state_sha256 as string,
    takedown_release_binding_sha256: value.takedown_release_binding_sha256 as string,
    record_count: recordCount,
    search_index: searchIndex,
    takedown_denylist: takedown,
    signature: envelope,
  };
}

function parseHmacKey(value: string | undefined): Buffer {
  if (value === undefined || !BASE64.test(value)) {
    throw new Error("KOREA_PUBLIC_DATA_TAKEDOWN_HMAC_KEY_BASE64 is required as canonical base64");
  }
  const key = Buffer.from(value, "base64");
  if (key.length < 32 || key.toString("base64") !== value) {
    key.fill(0);
    throw new Error("takedown HMAC key must contain at least 32 bytes");
  }
  return key;
}

function denylistMatcher(
  artifactPath: string,
  manifestPath: string,
  expectedCutoff: string,
  key: Buffer,
): { cutoff: string; matches: Readonly<Record<TargetType, ReadonlySet<string>>> } {
  const artifactBytes = readFileSync(artifactPath);
  const artifact = canonicalDocument(artifactPath, "legal takedown denylist");
  const manifest = canonicalDocument(manifestPath, "legal takedown denylist manifest");
  exactKeys(artifact, DENYLIST_KEYS, "legal takedown denylist");
  exactKeys(manifest, DENYLIST_MANIFEST_KEYS, "legal takedown denylist manifest");
  if (
    artifact.schema_version !== DENYLIST_VERSION ||
    manifest.manifest_version !== DENYLIST_MANIFEST_VERSION ||
    manifest.artifact_schema_version !== DENYLIST_VERSION ||
    artifact.digest_algorithm !== "HMAC-SHA256" ||
    manifest.digest_algorithm !== "HMAC-SHA256" ||
    artifact.digest_domain !== DENYLIST_DOMAIN ||
    manifest.digest_domain !== DENYLIST_DOMAIN ||
    manifest.content_encoding !== "canonical-json-utf8-lf"
  ) {
    throw new Error("legal takedown denylist contract is invalid");
  }
  const cutoff = timestamp(artifact.cutoff_at, "denylist.cutoff_at");
  if (cutoff !== expectedCutoff || manifest.cutoff_at !== cutoff) {
    throw new Error("legal takedown denylist cutoff disagrees with signed release");
  }
  if (
    manifest.content_bytes !== artifactBytes.length ||
    manifest.content_sha256 !== sha256(artifactBytes) ||
    !SHA256.test(String(manifest.denylist_state_binding_sha256)) ||
    !SHA256.test(String(manifest.source_database_state_hmac_sha256)) ||
    manifest.key_verification_hmac_sha256 !== createHmac("sha256", key)
      .update(`${DENYLIST_DOMAIN}\0key-verification\0`, "utf8")
      .update(DENYLIST_VERSION, "utf8")
      .digest("hex")
  ) {
    throw new Error("legal takedown denylist content binding is invalid");
  }
  const { manifest_sha256: manifestHash, ...unsignedManifest } = manifest;
  if (!SHA256.test(String(manifestHash)) || sha256(canonicalJson(unsignedManifest)) !== manifestHash) {
    throw new Error("legal takedown denylist manifest self hash is invalid");
  }
  if (!Array.isArray(artifact.entries) || artifact.entries.length !== manifest.entry_count) {
    throw new Error("legal takedown denylist entry count is invalid");
  }
  const result: Record<TargetType, Set<string>> = {
    ARTIFACT: new Set(),
    OBSERVATION: new Set(),
    SOURCE: new Set(),
  };
  const sourceSuppressionIds = new Set<string>();
  const artifactSuppressionIds: string[] = [];
  let previous = "";
  for (const entry of artifact.entries) {
    if (!isObject(entry)) throw new Error("legal takedown denylist entry is invalid");
    exactKeys(entry, ["target_type", "match_hmac_sha256", "actions", "suppression_id_hmac_sha256"], "legal takedown denylist entry");
    if (!new Set(["ARTIFACT", "OBSERVATION", "SOURCE"]).has(String(entry.target_type))) {
      throw new Error("legal takedown denylist target type is invalid");
    }
    const targetType = entry.target_type as TargetType;
    const match = digest(entry.match_hmac_sha256, "denylist.match_hmac_sha256");
    const order = `${targetType}\0${match}`;
    if (previous !== "" && order <= previous) throw new Error("legal takedown denylist is not sorted and unique");
    previous = order;
    if (!Array.isArray(entry.actions) || entry.actions.length === 0 || !entry.actions.every((item) => new Set(["PURGE_REQUESTED", "QUARANTINE_RAW", "SUPPRESS_PUBLIC"]).has(String(item)))) {
      throw new Error("legal takedown denylist actions are invalid");
    }
    if (!Array.isArray(entry.suppression_id_hmac_sha256) || entry.suppression_id_hmac_sha256.length === 0) {
      throw new Error("legal takedown denylist suppression IDs are invalid");
    }
    const suppressionIds = entry.suppression_id_hmac_sha256.map((item) => digest(item, "denylist.suppression_id_hmac_sha256"));
    if (new Set(suppressionIds).size !== suppressionIds.length || suppressionIds.some((item, index) => index > 0 && item <= suppressionIds[index - 1]!)) {
      throw new Error("legal takedown denylist suppression IDs are not sorted and unique");
    }
    result[targetType].add(match);
    if (targetType === "SOURCE") suppressionIds.forEach((item) => sourceSuppressionIds.add(item));
    if (targetType === "ARTIFACT") artifactSuppressionIds.push(...suppressionIds);
  }
  if (artifactSuppressionIds.some((item) => !sourceSuppressionIds.has(item))) {
    throw new Error("artifact takedown lacks a source-level public suppression fallback");
  }
  return { cutoff, matches: result };
}

function matchDigest(key: Buffer, targetType: "SOURCE" | "OBSERVATION", value: string): string {
  return createHmac("sha256", key)
    .update(`${DENYLIST_DOMAIN}\0target:${targetType}\0`, "utf8")
    .update(value, "utf8")
    .digest("hex");
}

export function resolveVerifiedRuntimeLegalRelease(
  environment: RuntimeLegalReleaseEnvironment = process.env,
  now: () => number = Date.now,
): RuntimeLegalRelease {
  if (environment.KOREA_PUBLIC_DATA_INDEX_PATH?.trim()) {
    throw new Error("KOREA_PUBLIC_DATA_INDEX_PATH is forbidden; use a signed current-legal release");
  }
  const keys = trustedKeys(environment.KOREA_PUBLIC_DATA_LEGAL_RELEASE_TRUSTED_KEYS_JSON);
  const minimumSequenceText = environment.KOREA_PUBLIC_DATA_LEGAL_RELEASE_MIN_SEQUENCE;
  if (!/^[1-9]\d*$/u.test(minimumSequenceText ?? "")) {
    throw new Error("KOREA_PUBLIC_DATA_LEGAL_RELEASE_MIN_SEQUENCE is required and must be positive");
  }
  const minimumSequence = positiveInteger(Number(minimumSequenceText), "minimum legal release sequence");
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const releaseRoot = resolve(
    environment.KOREA_PUBLIC_DATA_LEGAL_RELEASE_ROOT?.trim() ||
      resolve(moduleDirectory, "../inventory/legal-releases"),
  );
  if (!existsSync(releaseRoot) || !statSync(releaseRoot).isDirectory() || lstatSync(releaseRoot).isSymbolicLink()) {
    throw new Error("signed legal release root is unavailable or unsafe");
  }
  const pointerPath = safeInside(releaseRoot, resolve(releaseRoot, "current-legal.json"), "current-legal pointer");
  const pointer = parsePointer(canonicalDocument(pointerPath, "current-legal pointer"), keys);
  if (pointer.release_sequence < minimumSequence) {
    throw new Error(`legal release rollback detected: ${pointer.release_sequence} < ${minimumSequence}`);
  }
  const releasePath = safeInside(
    releaseRoot,
    resolve(releaseRoot, ...pointer.release_manifest.split("/")),
    "legal release manifest",
  );
  const releaseStats = statSync(releasePath);
  if (!releaseStats.isFile() || releaseStats.size !== pointer.release_manifest_bytes || sha256File(releasePath) !== pointer.release_manifest_sha256) {
    throw new Error("signed legal release manifest bytes or SHA-256 mismatch");
  }
  const release = parseRelease(canonicalDocument(releasePath, "legal release manifest"), keys);
  if (
    release.release_id !== pointer.release_id ||
    release.release_sequence !== pointer.release_sequence ||
    release.published_at !== pointer.updated_at ||
    release.legal_state_sha256 !== pointer.legal_state_sha256 ||
    release.takedown_release_binding_sha256 !== pointer.takedown_release_binding_sha256 ||
    release.signature.key_id !== pointer.signature.key_id
  ) {
    throw new Error("signed current-legal pointer and release manifest disagree");
  }
  const releaseDirectory = dirname(releasePath);
  const searchIndexPath = verifiedFile(releaseRoot, releaseDirectory, release.search_index.database, "legal-safe-search.sqlite3", "signed legal search index");
  const verifiedSearchIndexIdentity = runtimeFileIdentity(searchIndexPath);
  const searchIndexManifestPath = verifiedFile(releaseRoot, releaseDirectory, release.search_index.manifest, "legal-safe-search.manifest.json", "signed legal search index manifest");
  const searchIndexManifest = canonicalDocument(
    searchIndexManifestPath,
    "signed legal search index manifest",
  );
  exactKeys(
    searchIndexManifest,
    SEARCH_INDEX_MANIFEST_KEYS,
    "signed legal search index manifest",
  );
  const legalGateBindingSha256 = digest(
    searchIndexManifest.legal_gate_binding_sha256,
    "signed legal search index manifest legal_gate_binding_sha256",
  );
  if (
    searchIndexManifest.sqlite_sha256 !== release.search_index.database.sha256 ||
    searchIndexManifest.sqlite_byte_length !== release.search_index.database.bytes ||
    searchIndexManifest.legal_state_sha256 !== release.legal_state_sha256 ||
    searchIndexManifest.takedown_denylist_binding_sha256 !==
      release.takedown_release_binding_sha256 ||
    searchIndexManifest.legal_contact_uri !== release.legal_contact_uri ||
    searchIndexManifest.record_count !== release.record_count ||
    searchIndexManifest.legal_valid_until !== release.legal_valid_until
  ) {
    throw new Error("signed legal search index manifest disagrees with the release");
  }
  const denylistPath = verifiedFile(releaseRoot, releaseDirectory, release.takedown_denylist.artifact, "legal-takedown-denylist.json", "signed legal takedown denylist");
  const denylistManifestPath = verifiedFile(releaseRoot, releaseDirectory, release.takedown_denylist.manifest, "legal-takedown-denylist.manifest.json", "signed legal takedown denylist manifest");
  const hmacKey = parseHmacKey(environment.KOREA_PUBLIC_DATA_TAKEDOWN_HMAC_KEY_BASE64);
  let disposed = false;
  try {
    const denylist = denylistMatcher(
      denylistPath,
      denylistManifestPath,
      release.denylist_evaluated_at,
      hmacKey,
    );
    const assertNotDisposed = (): void => {
      if (disposed) throw new Error("runtime legal release has been disposed");
    };
    const assertUsable = (): void => {
      assertNotDisposed();
      const currentTime = now();
      if (!Number.isFinite(currentTime)) {
        throw new Error("runtime legal release clock is invalid");
      }
      if (
        release.legal_valid_until !== null &&
        currentTime >= Date.parse(release.legal_valid_until)
      ) {
        throw new Error(
          `runtime legal release expired at ${release.legal_valid_until}`,
        );
      }
      let currentIdentity: RuntimeFileIdentity;
      try {
        currentIdentity = runtimeFileIdentity(searchIndexPath);
      } catch {
        throw new Error("verified legal search index is no longer available");
      }
      if (!sameRuntimeFileIdentity(currentIdentity, verifiedSearchIndexIdentity)) {
        throw new Error("verified legal search index changed after signature verification");
      }
    };
    const isSuppressed = (sourceId: string, observationId: string): boolean => {
      assertNotDisposed();
      return denylist.matches.SOURCE.has(matchDigest(hmacKey, "SOURCE", sourceId)) ||
        denylist.matches.OBSERVATION.has(matchDigest(hmacKey, "OBSERVATION", observationId));
    };
    const isTargetSuppressed = (
      targetType: "SOURCE" | "OBSERVATION",
      targetId: string,
    ): boolean => {
      assertNotDisposed();
      if (targetId === "") return true;
      return denylist.matches[targetType].has(matchDigest(hmacKey, targetType, targetId));
    };
    const runtime: RuntimeLegalRelease = Object.freeze({
      release_id: release.release_id,
      release_sequence: release.release_sequence,
      published_at: release.published_at,
      legal_contact_uri: release.legal_contact_uri,
      legal_valid_until: release.legal_valid_until,
      legal_state_sha256: release.legal_state_sha256,
      takedown_release_binding_sha256: release.takedown_release_binding_sha256,
      record_count: release.record_count,
      search_index_path: searchIndexPath,
      search_index_sha256: release.search_index.database.sha256,
      legal_gate_binding_sha256: legalGateBindingSha256,
      denylist_cutoff_at: denylist.cutoff,
      assertUsable,
      isTargetSuppressed,
      isSuppressed,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        hmacKey.fill(0);
      },
    });
    runtime.assertUsable();
    return runtime;
  } catch (error) {
    hmacKey.fill(0);
    throw error;
  }
}
