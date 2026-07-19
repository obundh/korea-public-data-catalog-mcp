import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { DatabaseSync } from "node:sqlite";

export const sourceRegistryAuthorityLevels = [
  "OWNER",
  "NATIONAL_CATALOG",
  "AGGREGATOR",
] as const;
export type SourceRegistryAuthorityLevel =
  (typeof sourceRegistryAuthorityLevels)[number];

export const sourceRegistryCollectorTypes = [
  "MANIFEST",
  "PAGE",
  "CURSOR",
  "TREE",
  "DELTA",
  "SITEMAP",
  "MANUAL_REVIEW",
] as const;
export type SourceRegistryCollectorType =
  (typeof sourceRegistryCollectorTypes)[number];

export const sourceRegistryReviewStates = [
  "CANDIDATE",
  "OFFICIAL_URL_VERIFIED",
  "ENUMERATION_VERIFIED",
  "CONVERGED",
  "REJECTED",
] as const;
export type SourceRegistryReviewState =
  (typeof sourceRegistryReviewStates)[number];

export interface SourceRegistryRecord {
  source_id: string;
  name: string;
  official_owner: string;
  base_url: string;
  authority_level: SourceRegistryAuthorityLevel;
  collector_type: SourceRegistryCollectorType;
  enumeration_url: string | null;
  auth_env_var: string | null;
  review_state: SourceRegistryReviewState;
  enabled: boolean;
  discovered_from: string;
  notes: string;
}

export interface DatabaseSourceRegistryRow
  extends Omit<SourceRegistryRecord, "enabled"> {
  enabled: number;
  last_checked_at: string | null;
}

export type SourceRegistryPatch = Partial<
  Omit<SourceRegistryRecord, "source_id">
>;

export interface SourceRegistrySyncChange {
  sourceId: string;
  patch: SourceRegistryPatch;
  /** Undefined preserves the current DB-only timestamp. */
  lastCheckedAt?: string | null;
  /** Guards a patch derived from the current JSON row against stale reuse. */
  expectedJsonRowSha256?: string;
}

export interface SourceRegistryRepairExpectation {
  sourceId: string;
  jsonRowSha256: string;
  databaseRowSha256: string;
}

export type SourceRegistrySyncFailureInjection =
  | "AFTER_DATABASE_UPDATE"
  | "AFTER_REGISTRY_SWAP"
  | "AFTER_DATABASE_COMMIT";

export interface SourceRegistryInspectionEntry {
  source_id: string;
  aligned: boolean;
  differing_fields: string[];
  json_row_sha256: string;
  database_row_sha256: string;
  json_row: SourceRegistryRecord;
  database_row: DatabaseSourceRegistryRow;
}

export interface SourceRegistryInspection {
  registry_sha256: string;
  database_registry_sha256: string;
  source_count: number;
  entries: SourceRegistryInspectionEntry[];
}

export interface SourceRegistrySyncPreflightEntry
  extends SourceRegistryInspectionEntry {
  drift_authorization: "ALIGNED" | "EXPECTED_REPAIR";
  target_row_sha256: string;
  target_database_row_sha256: string;
  target_row: SourceRegistryRecord;
  target_last_checked_at: string | null;
  file_change_required: boolean;
  database_change_required: boolean;
}

export interface SourceRegistrySyncPreflight {
  registry_before_sha256: string;
  registry_after_sha256: string;
  source_count: number;
  change_count: number;
  changed_source_count: number;
  already_applied: boolean;
  entries: SourceRegistrySyncPreflightEntry[];
  registry_after: string;
}

export interface ExecuteSourceRegistrySyncOptions {
  database: DatabaseSync;
  registryPath: string;
  changes: readonly SourceRegistrySyncChange[];
  apply: boolean;
  repairExpectations?: readonly SourceRegistryRepairExpectation[];
  failureInjection?: SourceRegistrySyncFailureInjection;
  /** Test-only hard process exit used to prove journal recovery. */
  abruptExitInjection?: SourceRegistrySyncFailureInjection;
  /** Re-run domain-specific evidence checks while the SQLite write lock is held. */
  validateDatabasePreconditions?: () => void;
}

export interface SourceRegistryRecoveryResult {
  recovered: boolean;
  outcome: "NONE" | "ROLLED_BACK" | "COMPLETED";
  phase: SourceRegistryJournalPhase | null;
}

type SourceRegistryJournalPhase =
  | "PREPARED"
  | "DATABASE_UPDATED"
  | "REGISTRY_SWAPPED"
  | "DATABASE_COMMITTED";

interface SourceRegistrySyncJournal {
  version: "source-registry-sync-journal-v1";
  sequence: number;
  phase: SourceRegistryJournalPhase;
  owner_pid: number;
  created_at: string;
  registry_path: string;
  registry_before: string;
  registry_before_sha256: string;
  registry_after: string;
  registry_after_sha256: string;
  database_before_rows: DatabaseSourceRegistryRow[];
  database_before_sha256: string;
  database_after_rows: DatabaseSourceRegistryRow[];
  database_after_sha256: string;
  temp_path: string;
  backup_path: string;
  lock_path: string;
}

export interface ExecuteSourceRegistrySyncResult {
  mode: "DRY_RUN" | "APPLIED";
  preflight: Omit<SourceRegistrySyncPreflight, "registry_after">;
}

const CORE_FIELDS = [
  "source_id",
  "name",
  "official_owner",
  "base_url",
  "authority_level",
  "collector_type",
  "enumeration_url",
  "auth_env_var",
  "review_state",
  "enabled",
  "discovered_from",
  "notes",
] as const;

const PATCH_FIELDS = new Set<string>(CORE_FIELDS.filter((field) => field !== "source_id"));

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.trim() === "")) {
    throw new Error(`${label} must be ${allowEmpty ? "a string" : "non-empty text"}`);
  }
  return value;
}

function nullableText(value: unknown, label: string): string | null {
  if (value === null) return null;
  return text(value, label);
}

function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error(`${label} has an unsupported value`);
  }
  return value as T;
}

export function parseSourceRegistryRecord(
  value: unknown,
  label = "source registry record",
): SourceRegistryRecord {
  const row = object(value, label);
  const sourceId = text(row.source_id, `${label}.source_id`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(sourceId)) {
    throw new Error(`${label}.source_id is not stable kebab-case: ${sourceId}`);
  }
  if (typeof row.enabled !== "boolean") {
    throw new Error(`${label}.enabled must be boolean`);
  }
  return {
    source_id: sourceId,
    name: text(row.name, `${label}.name`),
    official_owner: text(row.official_owner, `${label}.official_owner`),
    base_url: text(row.base_url, `${label}.base_url`),
    authority_level: enumValue(
      row.authority_level,
      sourceRegistryAuthorityLevels,
      `${label}.authority_level`,
    ),
    collector_type: enumValue(
      row.collector_type,
      sourceRegistryCollectorTypes,
      `${label}.collector_type`,
    ),
    enumeration_url: nullableText(row.enumeration_url, `${label}.enumeration_url`),
    auth_env_var: nullableText(row.auth_env_var, `${label}.auth_env_var`),
    review_state: enumValue(
      row.review_state,
      sourceRegistryReviewStates,
      `${label}.review_state`,
    ),
    enabled: row.enabled,
    discovered_from: text(row.discovered_from, `${label}.discovered_from`),
    notes: text(row.notes, `${label}.notes`, true),
  };
}

function databaseCore(row: DatabaseSourceRegistryRow): SourceRegistryRecord {
  return parseSourceRegistryRecord(
    {
      ...row,
      enabled: row.enabled === 1,
    },
    `SQLite source_registry row ${row.source_id}`,
  );
}

function canonicalCore(row: SourceRegistryRecord): string {
  return JSON.stringify({
    source_id: row.source_id,
    name: row.name,
    official_owner: row.official_owner,
    base_url: row.base_url,
    authority_level: row.authority_level,
    collector_type: row.collector_type,
    enumeration_url: row.enumeration_url,
    auth_env_var: row.auth_env_var,
    review_state: row.review_state,
    enabled: row.enabled,
    discovered_from: row.discovered_from,
    notes: row.notes,
  });
}

export function sourceRegistryRowSha256(row: SourceRegistryRecord): string {
  return sha256(canonicalCore(row));
}

export function databaseSourceRegistryRowSha256(
  row: DatabaseSourceRegistryRow,
): string {
  return sha256(
    JSON.stringify({
      ...JSON.parse(canonicalCore(databaseCore(row))) as Record<string, unknown>,
      last_checked_at: row.last_checked_at,
    }),
  );
}

export function databaseSourceRegistrySnapshotSha256(
  rows: readonly DatabaseSourceRegistryRow[],
): string {
  return sha256(
    JSON.stringify(
      [...rows]
        .sort((left, right) => left.source_id.localeCompare(right.source_id))
        .map((row) => ({
          ...JSON.parse(canonicalCore(databaseCore(row))) as Record<string, unknown>,
          last_checked_at: row.last_checked_at,
        })),
    ),
  );
}

function targetDatabaseRowSha256(
  row: SourceRegistryRecord,
  lastCheckedAt: string | null,
): string {
  return sha256(
    JSON.stringify({
      ...JSON.parse(canonicalCore(row)) as Record<string, unknown>,
      last_checked_at: lastCheckedAt,
    }),
  );
}

function differingCoreFields(
  left: SourceRegistryRecord,
  right: SourceRegistryRecord,
): string[] {
  return CORE_FIELDS.filter(
    (field) => JSON.stringify(left[field]) !== JSON.stringify(right[field]),
  );
}

function readRegistry(
  registryText: string,
): { rows: SourceRegistryRecord[]; byId: Map<string, SourceRegistryRecord> } {
  const parsed = JSON.parse(registryText) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("source-registry.json must contain an array");
  }
  const rows = parsed.map((row, index) =>
    parseSourceRegistryRecord(row, `source-registry.json[${index}]`),
  );
  const byId = new Map<string, SourceRegistryRecord>();
  for (const row of rows) {
    if (byId.has(row.source_id)) {
      throw new Error(`Duplicate source_id in source-registry.json: ${row.source_id}`);
    }
    byId.set(row.source_id, row);
  }
  return { rows, byId };
}

function readDatabaseRegistry(database: DatabaseSync): {
  rows: DatabaseSourceRegistryRow[];
  byId: Map<string, DatabaseSourceRegistryRow>;
} {
  const rows = database
    .prepare(
      `SELECT source_id, name, official_owner, base_url, authority_level,
              collector_type, enumeration_url, auth_env_var, review_state,
              enabled, discovered_from, notes, last_checked_at
       FROM source_registry
       ORDER BY source_id`,
    )
    .all() as unknown as DatabaseSourceRegistryRow[];
  return {
    rows,
    byId: new Map(rows.map((row) => [row.source_id, row])),
  };
}

function assertSameSourceUniverse(
  fileIds: readonly string[],
  databaseIds: readonly string[],
): void {
  const left = [...fileIds].sort();
  const right = [...databaseIds].sort();
  if (JSON.stringify(left) !== JSON.stringify(right)) {
    const onlyJson = left.filter((id) => !right.includes(id));
    const onlyDatabase = right.filter((id) => !left.includes(id));
    throw new Error(
      `source registry ID universe diverges (JSON-only=${onlyJson.join(",") || "none"}; ` +
        `SQLite-only=${onlyDatabase.join(",") || "none"})`,
    );
  }
}

function inspectFromText(
  database: DatabaseSync,
  registryText: string,
  sourceIds: readonly string[],
): SourceRegistryInspection {
  const registry = readRegistry(registryText);
  const databaseRegistry = readDatabaseRegistry(database);
  assertSameSourceUniverse(
    [...registry.byId.keys()],
    [...databaseRegistry.byId.keys()],
  );
  const uniqueIds = [...new Set(sourceIds)];
  if (uniqueIds.length !== sourceIds.length) {
    throw new Error("source registry inspection contains duplicate source IDs");
  }
  const entries = uniqueIds.map((sourceId): SourceRegistryInspectionEntry => {
    const jsonRow = registry.byId.get(sourceId);
    const databaseRow = databaseRegistry.byId.get(sourceId);
    if (!jsonRow || !databaseRow) {
      throw new Error(`source registry entry is absent: ${sourceId}`);
    }
    const databaseNormalized = databaseCore(databaseRow);
    const differingFields = differingCoreFields(jsonRow, databaseNormalized);
    return {
      source_id: sourceId,
      aligned: differingFields.length === 0,
      differing_fields: differingFields,
      json_row_sha256: sourceRegistryRowSha256(jsonRow),
      database_row_sha256: databaseSourceRegistryRowSha256(databaseRow),
      json_row: jsonRow,
      database_row: databaseRow,
    };
  });
  return {
    registry_sha256: sha256(registryText),
    database_registry_sha256: databaseSourceRegistrySnapshotSha256(
      databaseRegistry.rows,
    ),
    source_count: registry.rows.length,
    entries,
  };
}

export function inspectSourceRegistryEntries(
  database: DatabaseSync,
  registryPath: string,
  sourceIds: readonly string[],
): SourceRegistryInspection {
  return inspectFromText(
    database,
    readFileSync(registryPath, "utf8"),
    sourceIds,
  );
}

export function inspectEntireSourceRegistry(
  database: DatabaseSync,
  registryPath: string,
): SourceRegistryInspection {
  const registryText = readFileSync(registryPath, "utf8");
  const registry = readRegistry(registryText);
  return inspectFromText(
    database,
    registryText,
    registry.rows.map((row) => row.source_id),
  );
}

function validatePatch(change: SourceRegistrySyncChange): void {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(change.sourceId)) {
    throw new Error(`Invalid sourceId in registry sync change: ${change.sourceId}`);
  }
  for (const key of Object.keys(change.patch)) {
    if (!PATCH_FIELDS.has(key)) {
      throw new Error(`Unsupported source registry patch field: ${key}`);
    }
  }
  if (
    change.expectedJsonRowSha256 !== undefined &&
    !/^[a-f0-9]{64}$/.test(change.expectedJsonRowSha256)
  ) {
    throw new Error(`Invalid expected JSON row hash for ${change.sourceId}`);
  }
}

function buildPreflight(
  database: DatabaseSync,
  registryText: string,
  changes: readonly SourceRegistrySyncChange[],
  repairExpectations: readonly SourceRegistryRepairExpectation[],
): SourceRegistrySyncPreflight {
  if (changes.length === 0) {
    throw new Error("source registry sync requires at least one change");
  }
  const changeIds = changes.map((change) => change.sourceId);
  if (new Set(changeIds).size !== changeIds.length) {
    throw new Error("source registry sync contains duplicate source IDs");
  }
  for (const change of changes) validatePatch(change);
  const repairById = new Map<string, SourceRegistryRepairExpectation>();
  for (const expectation of repairExpectations) {
    if (repairById.has(expectation.sourceId)) {
      throw new Error(`Duplicate repair expectation: ${expectation.sourceId}`);
    }
    if (
      !/^[a-f0-9]{64}$/.test(expectation.jsonRowSha256) ||
      !/^[a-f0-9]{64}$/.test(expectation.databaseRowSha256)
    ) {
      throw new Error(`Invalid repair expectation hash: ${expectation.sourceId}`);
    }
    repairById.set(expectation.sourceId, expectation);
  }
  for (const sourceId of repairById.keys()) {
    if (!changeIds.includes(sourceId)) {
      throw new Error(`Repair expectation has no matching change: ${sourceId}`);
    }
  }

  const registry = readRegistry(registryText);
  const inspection = inspectFromText(database, registryText, changeIds);
  const inspectionById = new Map(
    inspection.entries.map((entry) => [entry.source_id, entry]),
  );
  const targetById = new Map<string, SourceRegistryRecord>();
  const entries = changes.map((change): SourceRegistrySyncPreflightEntry => {
    const current = inspectionById.get(change.sourceId)!;
    const target = parseSourceRegistryRecord(
      {
        ...current.json_row,
        ...change.patch,
        source_id: change.sourceId,
      },
      `target source registry row ${change.sourceId}`,
    );
    const targetHash = sourceRegistryRowSha256(target);
    const databaseCoreRow = databaseCore(current.database_row);
    const targetLastCheckedAt =
      change.lastCheckedAt === undefined
        ? current.database_row.last_checked_at
        : change.lastCheckedAt;
    const fileChangeRequired = canonicalCore(current.json_row) !== canonicalCore(target);
    const databaseChangeRequired =
      canonicalCore(databaseCoreRow) !== canonicalCore(target) ||
      current.database_row.last_checked_at !== targetLastCheckedAt;

    if (
      change.expectedJsonRowSha256 !== undefined &&
      current.json_row_sha256 !== change.expectedJsonRowSha256 &&
      (fileChangeRequired || databaseChangeRequired)
    ) {
      throw new Error(
        `JSON source registry row changed after target derivation: ${change.sourceId}`,
      );
    }

    let driftAuthorization: "ALIGNED" | "EXPECTED_REPAIR" = "ALIGNED";
    if (!current.aligned) {
      const expected = repairById.get(change.sourceId);
      if (
        expected?.jsonRowSha256 !== current.json_row_sha256 ||
        expected.databaseRowSha256 !== current.database_row_sha256
      ) {
        throw new SourceRegistryDriftError(
          `JSON/SQLite source registry drift detected for ${change.sourceId}: ` +
            current.differing_fields.join(", "),
          current,
        );
      }
      driftAuthorization = "EXPECTED_REPAIR";
    }
    targetById.set(change.sourceId, target);
    return {
      ...current,
      drift_authorization: driftAuthorization,
      target_row_sha256: targetHash,
      target_database_row_sha256: targetDatabaseRowSha256(
        target,
        targetLastCheckedAt,
      ),
      target_row: target,
      target_last_checked_at: targetLastCheckedAt,
      file_change_required: fileChangeRequired,
      database_change_required: databaseChangeRequired,
    };
  });

  const nextRows = registry.rows.map(
    (row) => targetById.get(row.source_id) ?? row,
  );
  const registryAfter = entries.some((entry) => entry.file_change_required)
    ? `${JSON.stringify(nextRows, null, 2)}\n`
    : registryText;
  return {
    registry_before_sha256: sha256(registryText),
    registry_after_sha256: sha256(registryAfter),
    source_count: registry.rows.length,
    change_count: changes.length,
    changed_source_count: entries.filter(
      (entry) => entry.file_change_required || entry.database_change_required,
    ).length,
    already_applied: entries.every(
      (entry) => !entry.file_change_required && !entry.database_change_required,
    ),
    entries,
    registry_after: registryAfter,
  };
}

export class SourceRegistryDriftError extends Error {
  readonly inspection: SourceRegistryInspectionEntry;

  constructor(message: string, inspection: SourceRegistryInspectionEntry) {
    super(message);
    this.name = "SourceRegistryDriftError";
    this.inspection = inspection;
  }
}

function publicPreflight(
  preflight: SourceRegistrySyncPreflight,
): Omit<SourceRegistrySyncPreflight, "registry_after"> {
  const { registry_after: _registryAfter, ...result } = preflight;
  return result;
}

function durableWrite(path: string, content: string): void {
  const descriptor = openSync(path, "wx");
  try {
    writeFileSync(descriptor, content, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function journalPaths(registryPath: string): [string, string] {
  return [
    `${registryPath}.sync-journal-a.json`,
    `${registryPath}.sync-journal-b.json`,
  ];
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function parseJournal(value: unknown, path: string): SourceRegistrySyncJournal {
  const journal = object(value, `source registry sync journal ${path}`);
  if (journal.version !== "source-registry-sync-journal-v1") {
    throw new Error(`Unsupported source registry sync journal: ${path}`);
  }
  const sequence = Number(journal.sequence);
  const ownerPid = Number(journal.owner_pid);
  if (!Number.isSafeInteger(sequence) || sequence <= 0) {
    throw new Error(`Invalid source registry sync journal sequence: ${path}`);
  }
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
    throw new Error(`Invalid source registry sync journal PID: ${path}`);
  }
  const phase = journal.phase;
  if (
    phase !== "PREPARED" &&
    phase !== "DATABASE_UPDATED" &&
    phase !== "REGISTRY_SWAPPED" &&
    phase !== "DATABASE_COMMITTED"
  ) {
    throw new Error(`Invalid source registry sync journal phase: ${path}`);
  }
  const beforeRows = journal.database_before_rows;
  const afterRows = journal.database_after_rows;
  if (!Array.isArray(beforeRows) || !Array.isArray(afterRows)) {
    throw new Error(`Invalid source registry sync journal rows: ${path}`);
  }
  const parsed = journal as unknown as SourceRegistrySyncJournal;
  if (
    sha256(parsed.registry_before) !== parsed.registry_before_sha256 ||
    sha256(parsed.registry_after) !== parsed.registry_after_sha256 ||
    databaseSourceRegistrySnapshotSha256(parsed.database_before_rows) !==
      parsed.database_before_sha256 ||
    databaseSourceRegistrySnapshotSha256(parsed.database_after_rows) !==
      parsed.database_after_sha256
  ) {
    throw new Error(`Source registry sync journal hash validation failed: ${path}`);
  }
  return parsed;
}

function readLatestJournal(registryPath: string): SourceRegistrySyncJournal | null {
  const existingPaths = journalPaths(registryPath).filter((path) => existsSync(path));
  if (existingPaths.length === 0) return null;
  const valid: SourceRegistrySyncJournal[] = [];
  const errors: unknown[] = [];
  for (const path of existingPaths) {
    try {
      valid.push(parseJournal(JSON.parse(readFileSync(path, "utf8")), path));
    } catch (error) {
      errors.push(error);
    }
  }
  if (valid.length === 0) {
    throw new AggregateError(errors, "No valid source registry recovery journal remains");
  }
  return valid.sort((left, right) => right.sequence - left.sequence)[0]!;
}

function writeJournal(journal: SourceRegistrySyncJournal): void {
  const slots = journalPaths(journal.registry_path);
  const slot = slots[(journal.sequence - 1) % slots.length]!;
  const temporary = `${slot}.next-${process.pid}`;
  if (existsSync(temporary)) unlinkSync(temporary);
  durableWrite(temporary, `${JSON.stringify(journal)}\n`);
  if (existsSync(slot)) unlinkSync(slot);
  renameSync(temporary, slot);
}

function nextJournalPhase(
  journal: SourceRegistrySyncJournal,
  phase: SourceRegistryJournalPhase,
): SourceRegistrySyncJournal {
  const next = { ...journal, sequence: journal.sequence + 1, phase };
  writeJournal(next);
  return next;
}

function rowsForSourceIds(
  database: DatabaseSync,
  sourceIds: readonly string[],
): DatabaseSourceRegistryRow[] {
  const query = database.prepare(
    `SELECT source_id, name, official_owner, base_url, authority_level,
            collector_type, enumeration_url, auth_env_var, review_state,
            enabled, discovered_from, notes, last_checked_at
     FROM source_registry WHERE source_id = ?`,
  );
  return sourceIds
    .map((sourceId) => {
      const row = query.get(sourceId) as DatabaseSourceRegistryRow | undefined;
      if (!row) throw new Error(`Source registry recovery row is absent: ${sourceId}`);
      return row;
    })
    .sort((left, right) => left.source_id.localeCompare(right.source_id));
}

function databaseAfterRows(
  entries: readonly SourceRegistrySyncPreflightEntry[],
): DatabaseSourceRegistryRow[] {
  return entries
    .map((entry) => ({
      ...entry.target_row,
      enabled: entry.target_row.enabled ? 1 : 0,
      last_checked_at: entry.target_last_checked_at,
    }))
    .sort((left, right) => left.source_id.localeCompare(right.source_id));
}

function fileHashAt(path: string): string | null {
  return existsSync(path) ? sha256(readFileSync(path, "utf8")) : null;
}

function removeIfExists(path: string): void {
  if (existsSync(path)) unlinkSync(path);
}

function atomicInstallKnownRegistry(
  registryPath: string,
  content: string,
): void {
  const installPath = `${registryPath}.sync-recovery-install`;
  const displacedPath = `${registryPath}.sync-recovery-displaced`;
  removeIfExists(installPath);
  durableWrite(installPath, content);
  if (!existsSync(registryPath)) {
    renameSync(installPath, registryPath);
    return;
  }
  removeIfExists(displacedPath);
  renameSync(registryPath, displacedPath);
  try {
    renameSync(installPath, registryPath);
  } catch (error) {
    renameSync(displacedPath, registryPath);
    throw error;
  }
  removeIfExists(displacedPath);
}

function cleanupJournalFiles(journal: SourceRegistrySyncJournal): void {
  for (const path of [
    ...journalPaths(journal.registry_path),
    journal.temp_path,
    journal.backup_path,
    `${journal.registry_path}.sync-recovery-install`,
    `${journal.registry_path}.sync-recovery-displaced`,
  ]) {
    removeIfExists(path);
  }
  removeIfExists(journal.lock_path);
}

function knownInterruptedFileState(
  journal: SourceRegistrySyncJournal,
): "OLD" | "NEW" | "BOTH" | "UNKNOWN" {
  const current = fileHashAt(journal.registry_path);
  if (current === journal.registry_before_sha256 && current === journal.registry_after_sha256) {
    return "BOTH";
  }
  if (current === journal.registry_before_sha256) return "OLD";
  if (current === journal.registry_after_sha256) return "NEW";
  if (current !== null) return "UNKNOWN";
  // A crash can occur between renaming the current file aside and installing
  // its replacement. Accept only journal-owned paths with a known hash.
  const candidates = [
    journal.temp_path,
    journal.backup_path,
    `${journal.registry_path}.sync-recovery-install`,
    `${journal.registry_path}.sync-recovery-displaced`,
  ].map(fileHashAt);
  if (candidates.includes(journal.registry_before_sha256)) return "OLD";
  if (candidates.includes(journal.registry_after_sha256)) return "NEW";
  return "UNKNOWN";
}

export function recoverInterruptedSourceRegistrySync(
  database: DatabaseSync,
  registryPath: string,
): SourceRegistryRecoveryResult {
  const lockPath = `${registryPath}.sync.lock`;
  const journal = readLatestJournal(registryPath);
  if (journal === null) {
    if (!existsSync(lockPath)) {
      return { recovered: false, outcome: "NONE", phase: null };
    }
    const lock = object(
      JSON.parse(readFileSync(lockPath, "utf8")),
      "source registry sync lock",
    );
    const ownerPid = Number(lock.pid);
    if (processIsAlive(ownerPid)) {
      throw new Error(`Source registry sync is active in PID ${ownerPid}`);
    }
    if (lock.phase !== "LOCK_ACQUIRED") {
      throw new Error("Stale source registry lock has no recoverable journal or phase");
    }
    removeIfExists(lockPath);
    return { recovered: true, outcome: "ROLLED_BACK", phase: null };
  }
  if (journal.registry_path !== registryPath || journal.lock_path !== lockPath) {
    throw new Error("Source registry recovery journal targets a different registry path");
  }
  if (processIsAlive(journal.owner_pid)) {
    throw new Error(`Source registry sync is active in PID ${journal.owner_pid}`);
  }
  const fileState = knownInterruptedFileState(journal);
  if (fileState === "UNKNOWN") {
    throw new Error("Interrupted source registry file is neither journal OLD nor NEW state");
  }
  const sourceIds = journal.database_before_rows.map((row) => row.source_id);
  const currentRows = rowsForSourceIds(database, sourceIds);
  const databaseHash = databaseSourceRegistrySnapshotSha256(currentRows);
  let outcome: "ROLLED_BACK" | "COMPLETED";
  let desiredRegistry: string;
  if (databaseHash === journal.database_before_sha256) {
    outcome = "ROLLED_BACK";
    desiredRegistry = journal.registry_before;
  } else if (databaseHash === journal.database_after_sha256) {
    outcome = "COMPLETED";
    desiredRegistry = journal.registry_after;
  } else {
    throw new Error("Interrupted SQLite source registry rows are neither journal OLD nor NEW state");
  }
  if (sha256(readFileSync(registryPath, "utf8")) !== sha256(desiredRegistry)) {
    atomicInstallKnownRegistry(registryPath, desiredRegistry);
  }
  if (sha256(readFileSync(registryPath, "utf8")) !== sha256(desiredRegistry)) {
    throw new Error("Source registry recovery file verification failed");
  }
  cleanupJournalFiles(journal);
  return { recovered: true, outcome, phase: journal.phase };
}

function updateDatabaseRow(
  database: DatabaseSync,
  row: SourceRegistryRecord,
  lastCheckedAt: string | null,
): void {
  const result = database
    .prepare(
      `UPDATE source_registry
       SET name = ?, official_owner = ?, base_url = ?, authority_level = ?,
           collector_type = ?, enumeration_url = ?, auth_env_var = ?,
           review_state = ?, enabled = ?, discovered_from = ?, notes = ?,
           last_checked_at = ?
       WHERE source_id = ?`,
    )
    .run(
      row.name,
      row.official_owner,
      row.base_url,
      row.authority_level,
      row.collector_type,
      row.enumeration_url,
      row.auth_env_var,
      row.review_state,
      row.enabled ? 1 : 0,
      row.discovered_from,
      row.notes,
      lastCheckedAt,
      row.source_id,
    );
  if (result.changes !== 1) {
    throw new Error(`Failed to update source_registry row: ${row.source_id}`);
  }
}

function restoreDatabaseRow(
  database: DatabaseSync,
  row: DatabaseSourceRegistryRow,
): void {
  updateDatabaseRow(database, databaseCore(row), row.last_checked_at);
}

function verifyDatabaseTargets(
  database: DatabaseSync,
  entries: readonly SourceRegistrySyncPreflightEntry[],
): void {
  const query = database.prepare(
    `SELECT source_id, name, official_owner, base_url, authority_level,
            collector_type, enumeration_url, auth_env_var, review_state,
            enabled, discovered_from, notes, last_checked_at
     FROM source_registry WHERE source_id = ?`,
  );
  for (const entry of entries) {
    const row = query.get(entry.source_id) as
      | DatabaseSourceRegistryRow
      | undefined;
    if (!row) throw new Error(`Updated source_registry row disappeared: ${entry.source_id}`);
    if (
      databaseSourceRegistryRowSha256(row) !==
      entry.target_database_row_sha256
    ) {
      throw new Error(`SQLite source registry target verification failed: ${entry.source_id}`);
    }
  }
}

function restoreAfterCommittedFailure(
  database: DatabaseSync,
  entries: readonly SourceRegistrySyncPreflightEntry[],
  registryPath: string,
  registryBackupPath: string,
  registrySwapped: boolean,
): void {
  const displacedTargetPath = `${registryPath}.sync-rollback-target-${process.pid}-${Date.now()}`;
  let transactionOpen = false;
  let originalFileRestored = false;
  let targetFileDisplaced = false;
  try {
    database.exec("BEGIN IMMEDIATE");
    transactionOpen = true;
    for (const entry of entries) {
      restoreDatabaseRow(database, entry.database_row);
    }
    if (registrySwapped) {
      renameSync(registryPath, displacedTargetPath);
      targetFileDisplaced = true;
      try {
        renameSync(registryBackupPath, registryPath);
        originalFileRestored = true;
      } catch (error) {
        renameSync(displacedTargetPath, registryPath);
        targetFileDisplaced = false;
        throw error;
      }
    }
    database.exec("COMMIT");
    transactionOpen = false;
    if (targetFileDisplaced && existsSync(displacedTargetPath)) {
      unlinkSync(displacedTargetPath);
    }
  } catch (error) {
    if (transactionOpen) database.exec("ROLLBACK");
    // If the compensating DB commit failed, return the file to the already
    // committed target state so the two representations do not split again.
    if (originalFileRestored && targetFileDisplaced) {
      renameSync(registryPath, registryBackupPath);
      renameSync(displacedTargetPath, registryPath);
    }
    throw error;
  }
}

export function executeSourceRegistrySync(
  options: ExecuteSourceRegistrySyncOptions,
): ExecuteSourceRegistrySyncResult {
  const repairExpectations = options.repairExpectations ?? [];
  if (!options.apply) {
    options.validateDatabasePreconditions?.();
    const preflight = buildPreflight(
      options.database,
      readFileSync(options.registryPath, "utf8"),
      options.changes,
      repairExpectations,
    );
    return { mode: "DRY_RUN", preflight: publicPreflight(preflight) };
  }

  const unique = `${process.pid}-${Date.now()}`;
  const lockPath = `${options.registryPath}.sync.lock`;
  const registryTempPath = `${options.registryPath}.sync-${unique}`;
  const registryBackupPath = `${options.registryPath}.sync-backup-${unique}`;
  let lockDescriptor: number | null = null;
  let transactionOpen = false;
  let registrySwapped = false;
  let databaseCommitted = false;
  let preflight: SourceRegistrySyncPreflight | null = null;
  try {
    lockDescriptor = openSync(lockPath, "wx");
    writeFileSync(
      lockDescriptor,
      JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }),
      "utf8",
    );
    fsyncSync(lockDescriptor);
    closeSync(lockDescriptor);
    lockDescriptor = null;

    const registryBefore = readFileSync(options.registryPath, "utf8");
    options.database.exec("BEGIN IMMEDIATE");
    transactionOpen = true;
    if (readFileSync(options.registryPath, "utf8") !== registryBefore) {
      throw new Error("source-registry.json changed before the write lock was acquired");
    }
    options.validateDatabasePreconditions?.();
    preflight = buildPreflight(
      options.database,
      registryBefore,
      options.changes,
      repairExpectations,
    );

    if (preflight.registry_after !== registryBefore) {
      durableWrite(registryTempPath, preflight.registry_after);
    }
    for (const entry of preflight.entries) {
      if (entry.database_change_required) {
        updateDatabaseRow(
          options.database,
          entry.target_row,
          entry.target_last_checked_at,
        );
      }
    }
    verifyDatabaseTargets(options.database, preflight.entries);
    if (options.failureInjection === "AFTER_DATABASE_UPDATE") {
      throw new Error("Injected failure after source registry database update");
    }

    if (preflight.registry_after !== registryBefore) {
      renameSync(options.registryPath, registryBackupPath);
      try {
        renameSync(registryTempPath, options.registryPath);
        registrySwapped = true;
      } catch (error) {
        renameSync(registryBackupPath, options.registryPath);
        throw error;
      }
    }
    if (options.failureInjection === "AFTER_REGISTRY_SWAP") {
      throw new Error("Injected failure after source registry file swap");
    }

    options.database.exec("COMMIT");
    transactionOpen = false;
    databaseCommitted = true;
    if (options.failureInjection === "AFTER_DATABASE_COMMIT") {
      throw new Error("Injected failure after source registry database commit");
    }
    verifyDatabaseTargets(options.database, preflight.entries);
    const installed = inspectFromText(
      options.database,
      readFileSync(options.registryPath, "utf8"),
      preflight.entries.map((entry) => entry.source_id),
    );
    if (installed.entries.some((entry) => !entry.aligned)) {
      throw new Error("Committed source registry representations are not aligned");
    }
    for (const entry of preflight.entries) {
      const installedEntry = installed.entries.find(
        (candidate) => candidate.source_id === entry.source_id,
      )!;
      if (installedEntry.json_row_sha256 !== entry.target_row_sha256) {
        throw new Error(`Committed source registry target mismatch: ${entry.source_id}`);
      }
    }

    databaseCommitted = false;
    registrySwapped = false;
    if (existsSync(registryBackupPath)) {
      try {
        unlinkSync(registryBackupPath);
      } catch {
        // The committed file and DB are authoritative. A backup is recoverable.
      }
    }
    return { mode: "APPLIED", preflight: publicPreflight(preflight) };
  } catch (error) {
    if (transactionOpen) {
      options.database.exec("ROLLBACK");
      transactionOpen = false;
    }
    if (databaseCommitted && preflight !== null) {
      try {
        restoreAfterCommittedFailure(
          options.database,
          preflight.entries,
          options.registryPath,
          registryBackupPath,
          registrySwapped,
        );
        databaseCommitted = false;
        registrySwapped = false;
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "Source registry sync failed and committed-state compensation also failed",
        );
      }
    } else if (registrySwapped && existsSync(registryBackupPath)) {
      if (existsSync(options.registryPath)) unlinkSync(options.registryPath);
      renameSync(registryBackupPath, options.registryPath);
      registrySwapped = false;
    }
    throw error;
  } finally {
    if (lockDescriptor !== null) closeSync(lockDescriptor);
    if (existsSync(registryTempPath)) unlinkSync(registryTempPath);
    if (!databaseCommitted && !registrySwapped && existsSync(registryBackupPath)) {
      unlinkSync(registryBackupPath);
    }
    if (existsSync(lockPath)) {
      try {
        unlinkSync(lockPath);
      } catch {
        // A stale lock is safer than allowing an overlapping registry writer.
      }
    }
  }
}
