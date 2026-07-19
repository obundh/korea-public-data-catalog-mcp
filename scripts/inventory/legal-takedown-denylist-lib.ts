import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { canonicalJson } from "./canonical-metadata-snapshot-lib.js";

export const LEGAL_TAKEDOWN_DENYLIST_VERSION =
  "legal-takedown-denylist-v1" as const;
export const LEGAL_TAKEDOWN_DENYLIST_MANIFEST_VERSION =
  "legal-takedown-denylist-manifest-v1" as const;
export const LEGAL_TAKEDOWN_DENYLIST_BINDING_VERSION =
  "legal-takedown-denylist-state-binding-v1" as const;
export const LEGAL_SAFE_RELEASE_BINDING_VERSION =
  "legal-safe-release-binding-v2" as const;
export const LEGAL_TAKEDOWN_DIGEST_DOMAIN =
  "korea-public-data/legal-suppression/v1" as const;

const DIGEST_ALGORITHM = "HMAC-SHA256" as const;
const SOURCE_STATE_SCOPE =
  "legal_suppression_rows_and_artifact_source_fallback_v1" as const;
const CONTENT_ENCODING = "canonical-json-utf8-lf" as const;
const SHA256 = /^[a-f0-9]{64}$/u;
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/u;
const TARGET_TYPES = ["ARTIFACT", "OBSERVATION", "SOURCE"] as const;
const ACTIONS = [
  "PURGE_REQUESTED",
  "QUARANTINE_RAW",
  "SUPPRESS_PUBLIC",
] as const;

export type LegalSuppressionTargetType = (typeof TARGET_TYPES)[number];
export type LegalSuppressionAction = (typeof ACTIONS)[number];

export interface LegalTakedownDenylistEntry {
  target_type: LegalSuppressionTargetType;
  match_hmac_sha256: string;
  actions: LegalSuppressionAction[];
  suppression_id_hmac_sha256: string[];
}

export interface LegalTakedownDenylistArtifact {
  schema_version: typeof LEGAL_TAKEDOWN_DENYLIST_VERSION;
  cutoff_at: string;
  digest_algorithm: typeof DIGEST_ALGORITHM;
  digest_domain: typeof LEGAL_TAKEDOWN_DIGEST_DOMAIN;
  entries: LegalTakedownDenylistEntry[];
}

export interface LegalTakedownDenylistManifest {
  manifest_version: typeof LEGAL_TAKEDOWN_DENYLIST_MANIFEST_VERSION;
  artifact_schema_version: typeof LEGAL_TAKEDOWN_DENYLIST_VERSION;
  cutoff_at: string;
  digest_algorithm: typeof DIGEST_ALGORITHM;
  digest_domain: typeof LEGAL_TAKEDOWN_DIGEST_DOMAIN;
  source_state_scope: typeof SOURCE_STATE_SCOPE;
  source_database_state_hmac_sha256: string;
  key_verification_hmac_sha256: string;
  entry_count: number;
  content_encoding: typeof CONTENT_ENCODING;
  content_bytes: number;
  content_sha256: string;
  denylist_state_binding_sha256: string;
  manifest_sha256: string;
}

export interface LegalSafeReleaseBinding {
  binding_version: typeof LEGAL_SAFE_RELEASE_BINDING_VERSION;
  source_cutoff_at: string;
  legal_evaluated_at: string;
  denylist_evaluated_at: string;
  legal_state_sha256: string;
  denylist_state_binding_sha256: string;
  denylist_manifest_sha256: string;
  release_binding_sha256: string;
}

export interface ExportLegalTakedownDenylistOptions {
  databasePath: string;
  artifactPath: string;
  manifestPath: string;
  cutoffAt: string;
  hmacKey: string | Uint8Array;
}

export interface ExportLegalTakedownDenylistResult {
  artifact: LegalTakedownDenylistArtifact;
  manifest: LegalTakedownDenylistManifest;
}

export interface VerifyLegalTakedownDenylistOptions {
  artifactPath: string;
  manifestPath: string;
}

interface SuppressionRow {
  suppression_id: string;
  target_type: string;
  source_id: string | null;
  observation_id: string | null;
  artifact_id: string | null;
  artifact_source_id: string | null;
  action: string;
  reason: string;
  contact_ref: string;
  effective_at: string;
  expires_at: string | null;
  active: number;
  created_at: string;
  updated_at: string;
}

interface MutableEntry {
  targetType: LegalSuppressionTargetType;
  rawTarget: string;
  matchDigest: string;
  actions: Set<LegalSuppressionAction>;
  suppressionDigests: Set<string>;
}

interface StagedFile {
  target: string;
  temporary: string;
  backup: string;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function exactKeys(value: JsonObject, expected: readonly string[], name: string): void {
  const actual = Object.keys(value).sort(compareText);
  const wanted = [...expected].sort(compareText);
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) {
    throw new Error(`${name} has unexpected or missing fields`);
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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

function validatedHmacKey(value: string | Uint8Array | undefined): Buffer {
  if (value === undefined) {
    throw new Error("hmacKey is required");
  }
  const key = typeof value === "string"
    ? Buffer.from(value, "utf8")
    : Buffer.from(value);
  if (key.byteLength < 32) {
    key.fill(0);
    throw new Error("hmacKey must contain at least 32 bytes");
  }
  return key;
}

function keyedDigest(key: Uint8Array, purpose: string, value: string): string {
  return createHmac("sha256", key)
    .update(`${LEGAL_TAKEDOWN_DIGEST_DOMAIN}\0${purpose}\0`, "utf8")
    .update(value, "utf8")
    .digest("hex");
}

export function legalSuppressionMatchHmacSha256(
  hmacKey: string | Uint8Array,
  targetType: LegalSuppressionTargetType,
  targetIdentifier: string,
): string {
  if (!TARGET_TYPES.includes(targetType)) {
    throw new Error("targetType is invalid");
  }
  if (targetIdentifier === "") {
    throw new Error("targetIdentifier is required");
  }
  const key = validatedHmacKey(hmacKey);
  try {
    return keyedDigest(key, `target:${targetType}`, targetIdentifier);
  } finally {
    key.fill(0);
  }
}

function suppressionIdDigest(key: Uint8Array, suppressionId: string): string {
  return keyedDigest(key, "suppression-id", suppressionId);
}

function targetValue(row: SuppressionRow): {
  targetType: LegalSuppressionTargetType;
  value: string;
} {
  if (!TARGET_TYPES.includes(row.target_type as LegalSuppressionTargetType)) {
    throw new Error(`legal_suppression target_type is invalid: ${row.suppression_id}`);
  }
  const targetType = row.target_type as LegalSuppressionTargetType;
  const values = {
    SOURCE: row.source_id,
    OBSERVATION: row.observation_id,
    ARTIFACT: row.artifact_id,
  } as const;
  const selected = values[targetType];
  const presentCount = [row.source_id, row.observation_id, row.artifact_id]
    .filter((value) => value !== null).length;
  if (
    presentCount !== 1 ||
    typeof selected !== "string" ||
    selected === ""
  ) {
    throw new Error(`legal_suppression target columns conflict: ${row.suppression_id}`);
  }
  return { targetType, value: selected };
}

function validateRow(row: SuppressionRow): void {
  const stringFields = [
    row.suppression_id,
    row.target_type,
    row.action,
    row.reason,
    row.contact_ref,
    row.effective_at,
    row.created_at,
    row.updated_at,
  ];
  if (stringFields.some((value) => typeof value !== "string")) {
    throw new Error("legal_suppression contains a non-text required field");
  }
  if (row.suppression_id === "") {
    throw new Error("legal_suppression contains an empty suppression_id");
  }
  if (
    row.expires_at !== null &&
    typeof row.expires_at !== "string"
  ) {
    throw new Error(`legal_suppression expires_at is invalid: ${row.suppression_id}`);
  }
  if (row.active !== 0 && row.active !== 1) {
    throw new Error(`legal_suppression active flag is invalid: ${row.suppression_id}`);
  }
  if (!ACTIONS.includes(row.action as LegalSuppressionAction)) {
    throw new Error(`legal_suppression action is invalid: ${row.suppression_id}`);
  }
  targetValue(row);
}

function isActiveAtCutoff(row: SuppressionRow, cutoffMillis: number): boolean {
  if (row.active === 0) return false;
  const effectiveAt = canonicalTimestamp(
    row.effective_at,
    `legal_suppression effective_at (${row.suppression_id})`,
  );
  let expiresAt: string | null = null;
  if (row.expires_at !== null) {
    expiresAt = canonicalTimestamp(
      row.expires_at,
      `legal_suppression expires_at (${row.suppression_id})`,
    );
    if (Date.parse(expiresAt) <= Date.parse(effectiveAt)) {
      throw new Error(
        `legal_suppression expiration must be later than effective_at: ${row.suppression_id}`,
      );
    }
  }
  return Date.parse(effectiveAt) <= cutoffMillis &&
    (expiresAt === null || Date.parse(expiresAt) > cutoffMillis);
}

function sourceSchemaSql(database: DatabaseSync): string {
  const row = database
    .prepare(
      `SELECT sql FROM sqlite_master
       WHERE type = 'table' AND name = 'legal_suppression'`,
    )
    .get() as { sql: string | null } | undefined;
  if (row === undefined || typeof row.sql !== "string" || row.sql.trim() === "") {
    throw new Error("legal_suppression table is unavailable");
  }
  return row.sql;
}

function rows(database: DatabaseSync): SuppressionRow[] {
  return database
    .prepare(
      `SELECT suppression_id, target_type, source_id, observation_id, artifact_id,
              (SELECT a.source_id FROM raw_artifact a
               WHERE a.artifact_id = legal_suppression.artifact_id)
                AS artifact_source_id,
              action, reason, contact_ref, effective_at, expires_at, active,
              created_at, updated_at
       FROM legal_suppression
       ORDER BY suppression_id`,
    )
    .all() as unknown as SuppressionRow[];
}

function collectArtifact(
  database: DatabaseSync,
  cutoffAt: string,
  key: Uint8Array,
): {
  artifact: LegalTakedownDenylistArtifact;
  sourceStateHmacSha256: string;
} {
  const sourceState = createHmac("sha256", key);
  sourceState.update(
    `${LEGAL_TAKEDOWN_DIGEST_DOMAIN}\0source-database-state\0`,
    "utf8",
  );
  sourceState.update(
    `${canonicalJson({ schema_sql: sourceSchemaSql(database) })}\n`,
    "utf8",
  );

  const groups = new Map<string, MutableEntry>();
  const seenSuppressionIds = new Set<string>();
  const suppressionDigestOwners = new Map<string, string>();
  const targetDigestOwners = new Map<string, string>();
  const cutoffMillis = Date.parse(cutoffAt);
  const addTarget = (
    targetType: LegalSuppressionTargetType,
    rawTarget: string,
    action: LegalSuppressionAction,
    suppressionDigest: string,
  ): void => {
    const matchDigest = keyedDigest(key, `target:${targetType}`, rawTarget);
    const rawOwner = `${targetType}\0${rawTarget}`;
    const previousTargetOwner = targetDigestOwners.get(matchDigest);
    if (previousTargetOwner !== undefined && previousTargetOwner !== rawOwner) {
      throw new Error("keyed target digest collision detected");
    }
    targetDigestOwners.set(matchDigest, rawOwner);
    const groupKey = `${targetType}\0${matchDigest}`;
    const group = groups.get(groupKey) ?? {
      targetType,
      rawTarget,
      matchDigest,
      actions: new Set<LegalSuppressionAction>(),
      suppressionDigests: new Set<string>(),
    };
    if (group.rawTarget !== rawTarget) {
      throw new Error("conflicting targets share a keyed digest");
    }
    group.actions.add(action);
    group.suppressionDigests.add(suppressionDigest);
    groups.set(groupKey, group);
  };
  for (const row of rows(database)) {
    validateRow(row);
    if (seenSuppressionIds.has(row.suppression_id)) {
      throw new Error(`duplicate suppression_id: ${row.suppression_id}`);
    }
    seenSuppressionIds.add(row.suppression_id);
    sourceState.update(`${canonicalJson(row)}\n`, "utf8");
    if (!isActiveAtCutoff(row, cutoffMillis)) continue;

    const target = targetValue(row);
    const suppressionDigest = suppressionIdDigest(key, row.suppression_id);
    const previousSuppressionOwner = suppressionDigestOwners.get(suppressionDigest);
    if (
      previousSuppressionOwner !== undefined &&
      previousSuppressionOwner !== row.suppression_id
    ) {
      throw new Error("keyed suppression digest collision detected");
    }
    suppressionDigestOwners.set(suppressionDigest, row.suppression_id);

    addTarget(
      target.targetType,
      target.value,
      row.action as LegalSuppressionAction,
      suppressionDigest,
    );
    if (target.targetType === "ARTIFACT") {
      if (typeof row.artifact_source_id !== "string" || row.artifact_source_id === "") {
        throw new Error(
          `artifact suppression has no source fallback: ${row.suppression_id}`,
        );
      }
      addTarget(
        "SOURCE",
        row.artifact_source_id,
        row.action as LegalSuppressionAction,
        suppressionDigest,
      );
    }
  }

  const entries = [...groups.values()]
    .sort((left, right) =>
      compareText(
        `${left.targetType}\0${left.matchDigest}`,
        `${right.targetType}\0${right.matchDigest}`,
      ),
    )
    .map((group): LegalTakedownDenylistEntry => ({
      target_type: group.targetType,
      match_hmac_sha256: group.matchDigest,
      actions: [...group.actions].sort(compareText),
      suppression_id_hmac_sha256: [...group.suppressionDigests].sort(compareText),
    }));
  return {
    artifact: {
      schema_version: LEGAL_TAKEDOWN_DENYLIST_VERSION,
      cutoff_at: cutoffAt,
      digest_algorithm: DIGEST_ALGORITHM,
      digest_domain: LEGAL_TAKEDOWN_DIGEST_DOMAIN,
      entries,
    },
    sourceStateHmacSha256: sourceState.digest("hex"),
  };
}

function denylistStateBindingSha256(
  input: Omit<
    LegalTakedownDenylistManifest,
    "denylist_state_binding_sha256" | "manifest_sha256"
  >,
): string {
  return sha256(canonicalJson({
    binding_version: LEGAL_TAKEDOWN_DENYLIST_BINDING_VERSION,
    artifact_schema_version: input.artifact_schema_version,
    cutoff_at: input.cutoff_at,
    source_database_state_hmac_sha256:
      input.source_database_state_hmac_sha256,
    key_verification_hmac_sha256: input.key_verification_hmac_sha256,
    entry_count: input.entry_count,
    content_bytes: input.content_bytes,
    content_sha256: input.content_sha256,
  }));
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

function writeStaged(stage: StagedFile, bytes: Uint8Array): void {
  writeFileSync(stage.temporary, bytes, { flag: "wx" });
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
    for (const stage of stages) rmSync(stage.temporary, { force: true });
  }
  for (const stage of backedUp) rmSync(stage.backup, { force: true });
}

function validateOutputPaths(
  databasePath: string,
  artifactPath: string,
  manifestPath: string,
): [StagedFile, StagedFile] {
  const database = resolve(databasePath);
  const artifact = stagedFile(artifactPath);
  const manifest = stagedFile(manifestPath);
  if (
    artifact.target === manifest.target ||
    artifact.target === database ||
    manifest.target === database
  ) {
    throw new Error("denylist output paths must be unique and separate from the database");
  }
  return [artifact, manifest];
}

export function exportLegalTakedownDenylist(
  options: ExportLegalTakedownDenylistOptions,
): ExportLegalTakedownDenylistResult {
  const key = validatedHmacKey(options.hmacKey);
  try {
    const cutoffAt = canonicalTimestamp(options.cutoffAt, "cutoffAt");
    const databasePath = resolve(options.databasePath);
    const stages = validateOutputPaths(
      databasePath,
      options.artifactPath,
      options.manifestPath,
    );
    for (const stage of stages) mkdirSync(dirname(stage.target), { recursive: true });

    const database = new DatabaseSync(databasePath, { readOnly: true });
    database.exec(
      "PRAGMA query_only = ON; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 30000;",
    );
    database.exec("BEGIN");
    let transactionOpen = true;
    try {
      const collected = collectArtifact(database, cutoffAt, key);
      const artifactBytes = Buffer.from(
        `${canonicalJson(collected.artifact)}\n`,
        "utf8",
      );
      const manifestBase = {
        manifest_version: LEGAL_TAKEDOWN_DENYLIST_MANIFEST_VERSION,
        artifact_schema_version: LEGAL_TAKEDOWN_DENYLIST_VERSION,
        cutoff_at: cutoffAt,
        digest_algorithm: DIGEST_ALGORITHM,
        digest_domain: LEGAL_TAKEDOWN_DIGEST_DOMAIN,
        source_state_scope: SOURCE_STATE_SCOPE,
        source_database_state_hmac_sha256: collected.sourceStateHmacSha256,
        key_verification_hmac_sha256: keyedDigest(
          key,
          "key-verification",
          LEGAL_TAKEDOWN_DENYLIST_VERSION,
        ),
        entry_count: collected.artifact.entries.length,
        content_encoding: CONTENT_ENCODING,
        content_bytes: artifactBytes.byteLength,
        content_sha256: sha256(artifactBytes),
      } satisfies Omit<
        LegalTakedownDenylistManifest,
        "denylist_state_binding_sha256" | "manifest_sha256"
      >;
      const unsignedManifest = {
        ...manifestBase,
        denylist_state_binding_sha256:
          denylistStateBindingSha256(manifestBase),
      };
      const manifest: LegalTakedownDenylistManifest = {
        ...unsignedManifest,
        manifest_sha256: sha256(canonicalJson(unsignedManifest)),
      };
      const manifestBytes = Buffer.from(`${canonicalJson(manifest)}\n`, "utf8");
      writeStaged(stages[0], artifactBytes);
      writeStaged(stages[1], manifestBytes);
      database.exec("COMMIT");
      transactionOpen = false;
      commitStagedFiles(stages);
      return { artifact: collected.artifact, manifest };
    } catch (error) {
      for (const stage of stages) rmSync(stage.temporary, { force: true });
      throw error;
    } finally {
      if (transactionOpen) database.exec("ROLLBACK");
      database.close();
    }
  } finally {
    key.fill(0);
  }
}

function parseCanonicalJsonFile(path: string, name: string): {
  bytes: Buffer;
  value: JsonObject;
} {
  const bytes = readFileSync(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
  if (!isObject(parsed)) throw new Error(`${name} must be a JSON object`);
  if (`${canonicalJson(parsed)}\n` !== bytes.toString("utf8")) {
    throw new Error(`${name} is not canonical JSON UTF-8 with one trailing LF`);
  }
  return { bytes, value: parsed };
}

function strictlySortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) =>
    index === 0 || compareText(values[index - 1]!, value) < 0,
  );
}

function validateArtifact(value: JsonObject): LegalTakedownDenylistArtifact {
  exactKeys(
    value,
    [
      "schema_version",
      "cutoff_at",
      "digest_algorithm",
      "digest_domain",
      "entries",
    ],
    "denylist artifact",
  );
  if (
    value.schema_version !== LEGAL_TAKEDOWN_DENYLIST_VERSION ||
    value.digest_algorithm !== DIGEST_ALGORITHM ||
    value.digest_domain !== LEGAL_TAKEDOWN_DIGEST_DOMAIN ||
    typeof value.cutoff_at !== "string" ||
    canonicalTimestamp(value.cutoff_at, "denylist cutoff_at") !== value.cutoff_at ||
    !Array.isArray(value.entries)
  ) {
    throw new Error("denylist artifact contract is invalid");
  }
  let previousEntryKey: string | null = null;
  const entries: LegalTakedownDenylistEntry[] = [];
  for (const rawEntry of value.entries) {
    if (!isObject(rawEntry)) throw new Error("denylist entry must be an object");
    exactKeys(
      rawEntry,
      [
        "target_type",
        "match_hmac_sha256",
        "actions",
        "suppression_id_hmac_sha256",
      ],
      "denylist entry",
    );
    if (
      !TARGET_TYPES.includes(rawEntry.target_type as LegalSuppressionTargetType) ||
      typeof rawEntry.match_hmac_sha256 !== "string" ||
      !SHA256.test(rawEntry.match_hmac_sha256) ||
      !Array.isArray(rawEntry.actions) ||
      rawEntry.actions.length === 0 ||
      !rawEntry.actions.every((item) =>
        typeof item === "string" &&
        ACTIONS.includes(item as LegalSuppressionAction)
      ) ||
      !strictlySortedUnique(rawEntry.actions as string[]) ||
      !Array.isArray(rawEntry.suppression_id_hmac_sha256) ||
      rawEntry.suppression_id_hmac_sha256.length === 0 ||
      !rawEntry.suppression_id_hmac_sha256.every((item) =>
        typeof item === "string" && SHA256.test(item)
      ) ||
      !strictlySortedUnique(rawEntry.suppression_id_hmac_sha256 as string[])
    ) {
      throw new Error("denylist entry contract is invalid");
    }
    const entryKey = `${rawEntry.target_type}\0${rawEntry.match_hmac_sha256}`;
    if (
      previousEntryKey !== null &&
      compareText(previousEntryKey, entryKey) >= 0
    ) {
      throw new Error("denylist entries must be unique and sorted");
    }
    previousEntryKey = entryKey;
    entries.push(rawEntry as unknown as LegalTakedownDenylistEntry);
  }
  return {
    schema_version: LEGAL_TAKEDOWN_DENYLIST_VERSION,
    cutoff_at: value.cutoff_at,
    digest_algorithm: DIGEST_ALGORITHM,
    digest_domain: LEGAL_TAKEDOWN_DIGEST_DOMAIN,
    entries,
  };
}

function validateManifest(value: JsonObject): LegalTakedownDenylistManifest {
  exactKeys(
    value,
    [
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
    ],
    "denylist manifest",
  );
  if (
    value.manifest_version !== LEGAL_TAKEDOWN_DENYLIST_MANIFEST_VERSION ||
    value.artifact_schema_version !== LEGAL_TAKEDOWN_DENYLIST_VERSION ||
    value.digest_algorithm !== DIGEST_ALGORITHM ||
    value.digest_domain !== LEGAL_TAKEDOWN_DIGEST_DOMAIN ||
    value.source_state_scope !== SOURCE_STATE_SCOPE ||
    value.content_encoding !== CONTENT_ENCODING ||
    typeof value.cutoff_at !== "string" ||
    canonicalTimestamp(value.cutoff_at, "denylist manifest cutoff_at") !==
      value.cutoff_at ||
    typeof value.source_database_state_hmac_sha256 !== "string" ||
    !SHA256.test(value.source_database_state_hmac_sha256) ||
    typeof value.key_verification_hmac_sha256 !== "string" ||
    !SHA256.test(value.key_verification_hmac_sha256) ||
    !isNonNegativeInteger(value.entry_count) ||
    !isNonNegativeInteger(value.content_bytes) ||
    typeof value.content_sha256 !== "string" ||
    !SHA256.test(value.content_sha256) ||
    typeof value.denylist_state_binding_sha256 !== "string" ||
    !SHA256.test(value.denylist_state_binding_sha256) ||
    typeof value.manifest_sha256 !== "string" ||
    !SHA256.test(value.manifest_sha256)
  ) {
    throw new Error("denylist manifest contract is invalid");
  }
  const manifest = value as unknown as LegalTakedownDenylistManifest;
  const {
    denylist_state_binding_sha256: _binding,
    manifest_sha256: _manifestSha256,
    ...manifestBase
  } = manifest;
  if (
    denylistStateBindingSha256(manifestBase) !==
    manifest.denylist_state_binding_sha256
  ) {
    throw new Error("denylist state binding hash mismatch");
  }
  const { manifest_sha256: _selfHash, ...unsignedManifest } = manifest;
  if (sha256(canonicalJson(unsignedManifest)) !== manifest.manifest_sha256) {
    throw new Error("denylist manifest self-hash mismatch");
  }
  return manifest;
}

export function verifyLegalTakedownDenylist(
  options: VerifyLegalTakedownDenylistOptions,
): ExportLegalTakedownDenylistResult {
  const artifactFile = parseCanonicalJsonFile(
    resolve(options.artifactPath),
    "denylist artifact",
  );
  const manifestFile = parseCanonicalJsonFile(
    resolve(options.manifestPath),
    "denylist manifest",
  );
  const artifact = validateArtifact(artifactFile.value);
  const manifest = validateManifest(manifestFile.value);
  if (
    artifact.cutoff_at !== manifest.cutoff_at ||
    artifact.schema_version !== manifest.artifact_schema_version ||
    artifact.digest_algorithm !== manifest.digest_algorithm ||
    artifact.digest_domain !== manifest.digest_domain ||
    artifact.entries.length !== manifest.entry_count ||
    artifactFile.bytes.byteLength !== manifest.content_bytes ||
    sha256(artifactFile.bytes) !== manifest.content_sha256
  ) {
    throw new Error("denylist artifact does not match its manifest");
  }
  return { artifact, manifest };
}

export function bindLegalSafeAttestationToTakedownDenylist(
  attestation: {
    cutoff_at: string;
    evaluated_at: string;
    legal_state_sha256: string;
  },
  manifestInput: LegalTakedownDenylistManifest,
): LegalSafeReleaseBinding {
  const manifest = validateManifest(
    manifestInput as unknown as JsonObject,
  );
  const sourceCutoffAt = canonicalTimestamp(
    attestation.cutoff_at,
    "safe snapshot attestation cutoff_at",
  );
  const legalEvaluatedAt = canonicalTimestamp(
    attestation.evaluated_at,
    "safe snapshot attestation evaluated_at",
  );
  if (Date.parse(legalEvaluatedAt) < Date.parse(sourceCutoffAt)) {
    throw new Error("safe snapshot legal evaluation predates its source cutoff");
  }
  if (Date.parse(manifest.cutoff_at) < Date.parse(legalEvaluatedAt)) {
    throw new Error("denylist evaluation predates the safe snapshot legal evaluation");
  }
  if (!SHA256.test(attestation.legal_state_sha256)) {
    throw new Error("safe snapshot legal_state_sha256 is invalid");
  }
  const unsignedBinding = {
    binding_version: LEGAL_SAFE_RELEASE_BINDING_VERSION,
    source_cutoff_at: sourceCutoffAt,
    legal_evaluated_at: legalEvaluatedAt,
    denylist_evaluated_at: manifest.cutoff_at,
    legal_state_sha256: attestation.legal_state_sha256,
    denylist_state_binding_sha256:
      manifest.denylist_state_binding_sha256,
    denylist_manifest_sha256: manifest.manifest_sha256,
  };
  return {
    ...unsignedBinding,
    release_binding_sha256: sha256(canonicalJson(unsignedBinding)),
  };
}
