import { createHash } from "node:crypto";
import {
  createReadStream,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { DatabaseSync } from "node:sqlite";

import type { CanonicalMetadataRecord } from "./canonical-metadata-snapshot-lib.js";
import {
  CANONICAL_SNAPSHOT_VERSION,
  verifyCanonicalSnapshot,
} from "./canonical-snapshot-publication-lib.js";

export const CANONICAL_SEARCH_INDEX_VERSION = "canonical-search-index-v1";

export interface SearchIndexSource {
  source_id: string;
  name: string;
  official_owner: string;
  base_url: string;
  authority_level: "OWNER" | "NATIONAL_CATALOG" | "AGGREGATOR";
  collector_type: string;
  enumeration_url: string | null;
  auth_env_var: string | null;
  review_state: string;
  enabled: boolean;
  discovered_from: string;
  notes: string;
}

export interface CanonicalSearchIndexManifest {
  index_version: typeof CANONICAL_SEARCH_INDEX_VERSION;
  canonical_snapshot_version: typeof CANONICAL_SNAPSHOT_VERSION;
  epoch_id: string;
  cutoff_at: string;
  canonical_content_sha256: string;
  canonical_summary_sha256: string;
  source_registry_sha256: string;
  record_count: number;
  dataset_count: number;
  access_unit_count: number;
  operation_count: number;
  relation_count: number;
  non_data_count: number;
  source_count: number;
  sources_with_records: number;
  join_key_count: number;
  alias_count: number;
  exact_alias_count: number;
  blocker_record_count: number;
  metadata_gap_record_count: number;
  sqlite_byte_length: number;
  sqlite_sha256: string;
}

export interface BuildCanonicalSearchIndexOptions {
  canonicalJsonlPath: string;
  canonicalManifestPath: string;
  sourceRegistryPath: string;
  outputDatabasePath: string;
  outputManifestPath: string;
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  const handle = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const count = readSync(handle, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest("hex");
  } finally {
    closeSync(handle);
  }
}

function parseRegistry(path: string): SearchIndexSource[] {
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(value)) throw new Error("source registry must be an array");
  const result: SearchIndexSource[] = [];
  const ids = new Set<string>();
  for (const [index, raw] of value.entries()) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`source registry row ${index} must be an object`);
    }
    const row = raw as Record<string, unknown>;
    const requiredStrings = [
      "source_id",
      "name",
      "official_owner",
      "base_url",
      "authority_level",
      "collector_type",
      "review_state",
      "discovered_from",
      "notes",
    ] as const;
    for (const field of requiredStrings) {
      if (typeof row[field] !== "string" || row[field].length === 0) {
        throw new Error(`source registry row ${index} has invalid ${field}`);
      }
    }
    if (ids.has(row.source_id as string)) {
      throw new Error(`duplicate source registry id: ${String(row.source_id)}`);
    }
    ids.add(row.source_id as string);
    if (
      row.enumeration_url !== null &&
      typeof row.enumeration_url !== "string"
    ) {
      throw new Error(`source registry row ${index} has invalid enumeration_url`);
    }
    if (row.auth_env_var !== null && typeof row.auth_env_var !== "string") {
      throw new Error(`source registry row ${index} has invalid auth_env_var`);
    }
    if (typeof row.enabled !== "boolean") {
      throw new Error(`source registry row ${index} has invalid enabled`);
    }
    result.push(row as unknown as SearchIndexSource);
  }
  return result.sort((left, right) => left.source_id.localeCompare(right.source_id));
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function validateRecord(value: unknown, lineNumber: number): CanonicalMetadataRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`canonical record line ${lineNumber} must be an object`);
  }
  const row = value as Partial<CanonicalMetadataRecord>;
  if (row.schema_version !== CANONICAL_SNAPSHOT_VERSION) {
    throw new Error(`canonical record line ${lineNumber} has wrong schema_version`);
  }
  if (
    typeof row.canonical_record_id !== "string" ||
    typeof row.identity_key !== "string" ||
    typeof row.record_kind !== "string" ||
    typeof row.title !== "string" ||
    typeof row.description !== "string" ||
    row.source === undefined ||
    typeof row.source.source_id !== "string" ||
    typeof row.source.external_id !== "string" ||
    typeof row.source.record_type !== "string"
  ) {
    throw new Error(`canonical record line ${lineNumber} lacks index fields`);
  }
  if (!new Set(["dataset", "access_unit", "operation", "relation", "non_data"]).has(row.record_kind)) {
    throw new Error(`canonical record line ${lineNumber} has unknown record_kind`);
  }
  return value as CanonicalMetadataRecord;
}

async function* records(path: string): AsyncGenerator<{
  record: CanonicalMetadataRecord;
  raw: string;
}> {
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  let lineNumber = 0;
  for await (const rawChunk of createReadStream(path)) {
    buffered += decoder.write(rawChunk as Buffer);
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      lineNumber += 1;
      yield {
        record: validateRecord(JSON.parse(line) as unknown, lineNumber),
        raw: line,
      };
      newline = buffered.indexOf("\n");
    }
  }
  buffered += decoder.end();
  if (buffered.length !== 0) throw new Error("canonical JSONL is not LF terminated");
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
      field_authoritative INTEGER NOT NULL,
      blockers_json TEXT NOT NULL,
      record_json TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE INDEX records_identity_idx ON records(identity_key, record_kind);
    CREATE INDEX records_logical_idx ON records(logical_dataset_identity_key, record_kind);
    CREATE INDEX records_source_idx ON records(source_id, record_kind, status);
    CREATE INDEX records_kind_idx ON records(record_kind, status);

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

function atomicallyReplace(path: string, temporaryPath: string): void {
  mkdirSync(dirname(path), { recursive: true });
  try {
    renameSync(temporaryPath, path);
  } catch (error) {
    if (!existsSync(path)) throw error;
    const backupPath = `${path}.backup-${process.pid}`;
    rmSync(backupPath, { force: true });
    renameSync(path, backupPath);
    try {
      renameSync(temporaryPath, path);
      rmSync(backupPath, { force: true });
    } catch (replacementError) {
      if (existsSync(path)) rmSync(path, { force: true });
      renameSync(backupPath, path);
      throw replacementError;
    }
  }
}

export async function buildCanonicalSearchIndex(
  options: BuildCanonicalSearchIndexOptions,
): Promise<CanonicalSearchIndexManifest> {
  const verified = await verifyCanonicalSnapshot(
    options.canonicalJsonlPath,
    options.canonicalManifestPath,
  );
  const registry = parseRegistry(options.sourceRegistryPath);
  const registryIds = new Set(registry.map((source) => source.source_id));
  const outputPath = resolve(options.outputDatabasePath);
  const temporaryPath = `${outputPath}.tmp-${process.pid}`;
  rmSync(temporaryPath, { force: true });
  rmSync(`${temporaryPath}-journal`, { force: true });
  mkdirSync(dirname(outputPath), { recursive: true });

  const database = new DatabaseSync(temporaryPath);
  let recordCount = 0;
  let joinKeyCount = 0;
  let aliasCount = 0;
  let exactAliasCount = 0;
  try {
    initializeSchema(database);
    const insertSource = database.prepare(`
      INSERT INTO sources (
        source_id, name, official_owner, base_url, authority_level,
        collector_type, enumeration_url, auth_env_var, review_state,
        enabled, discovered_from, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const source of registry) {
      insertSource.run(
        source.source_id,
        source.name,
        source.official_owner,
        source.base_url,
        source.authority_level,
        source.collector_type,
        source.enumeration_url,
        source.auth_env_var,
        source.review_state,
        source.enabled ? 1 : 0,
        source.discovered_from,
        source.notes,
      );
    }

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
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
    `);
    const insertSearch = database.prepare(`
      INSERT INTO record_search (
        canonical_record_id, title, description, provider_name,
        classification, access_type, field_names, metadata_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertJoinKey = database.prepare(`
      INSERT INTO join_keys (
        canonical_record_id, key_name, basis, evidence_path, confidence
      ) VALUES (?, ?, ?, ?, ?)
    `);
    const insertAlias = database.prepare(`
      INSERT INTO aliases (
        canonical_record_id, identity_key, source_id, external_id,
        source_record_type, match_basis, exact
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    database.exec("BEGIN IMMEDIATE");
    try {
      for await (const { record, raw } of records(options.canonicalJsonlPath)) {
        if (!registryIds.has(record.source.source_id)) {
          throw new Error(
            `canonical record references absent registry source ${record.source.source_id}`,
          );
        }
        const metadataText = [
          ...record.metadata.formats,
          record.metadata.update_cycle,
          record.metadata.temporal_coverage,
          record.metadata.geographic_coverage,
          record.metadata.license,
        ]
          .filter((value): value is string => typeof value === "string")
          .join(" ");
        insertRecord.run(
          record.canonical_record_id,
          record.record_kind,
          record.identity_key,
          record.logical_dataset_identity_key,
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
          record.status,
          record.exclusion_reason,
          JSON.stringify(record.metadata.formats),
          record.metadata.update_cycle,
          record.metadata.temporal_coverage,
          record.metadata.geographic_coverage,
          record.metadata.license,
          record.metadata.authentication_required === null
            ? null
            : record.metadata.authentication_required
              ? 1
              : 0,
          record.metadata.authentication_environment_variable,
          JSON.stringify(record.field_evidence.names),
          record.field_evidence.authoritative ? 1 : 0,
          JSON.stringify(record.blockers),
          raw,
        );
        insertSearch.run(
          record.canonical_record_id,
          record.title,
          record.description,
          record.provider.name ?? "",
          record.classification ?? "",
          record.access_type ?? "",
          record.field_evidence.names.join(" "),
          metadataText,
        );
        for (const key of record.join_key_evidence) {
          insertJoinKey.run(
            record.canonical_record_id,
            key.key,
            key.basis,
            key.evidence_path,
            key.confidence,
          );
          joinKeyCount += 1;
        }
        for (const alias of record.aliases) {
          insertAlias.run(
            record.canonical_record_id,
            alias.identity_key,
            alias.source_id,
            alias.external_id,
            alias.record_type,
            alias.match_basis,
            alias.exact ? 1 : 0,
          );
          aliasCount += 1;
          if (alias.exact) exactAliasCount += 1;
        }
        recordCount += 1;
      }
      if (recordCount !== verified.manifest.emitted_record_count) {
        throw new Error(
          `index row count ${recordCount} != manifest ${verified.manifest.emitted_record_count}`,
        );
      }
      database.exec(`
        UPDATE sources SET
          record_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id),
          dataset_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id AND record_kind = 'dataset'),
          access_unit_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id AND record_kind = 'access_unit'),
          operation_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id AND record_kind = 'operation'),
          relation_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id AND record_kind = 'relation'),
          non_data_count = (SELECT COUNT(*) FROM records WHERE records.source_id = sources.source_id AND record_kind = 'non_data'),
          blocker_record_count = (
            SELECT COUNT(*) FROM records
            WHERE records.source_id = sources.source_id
              AND (status = 'BLOCKED' OR blockers_json <> '[]')
          );
      `);
      const metadata = database.prepare(
        "INSERT INTO metadata (key, value_json) VALUES (?, ?)",
      );
      metadata.run("index_version", JSON.stringify(CANONICAL_SEARCH_INDEX_VERSION));
      metadata.run("canonical_manifest", JSON.stringify(verified.manifest));
      metadata.run("canonical_content_sha256", JSON.stringify(verified.manifest.content_sha256));
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    database.exec("ANALYZE; VACUUM;");
  } catch (error) {
    database.close();
    rmSync(temporaryPath, { force: true });
    rmSync(`${temporaryPath}-journal`, { force: true });
    throw error;
  }
  database.close();
  rmSync(`${temporaryPath}-journal`, { force: true });

  const verifyDatabase = new DatabaseSync(temporaryPath, { readOnly: true });
  let counts: Record<string, number>;
  try {
    const integrity = verifyDatabase.prepare("PRAGMA integrity_check").get() as {
      integrity_check: string;
    };
    if (integrity.integrity_check !== "ok") {
      throw new Error(`search index integrity_check=${integrity.integrity_check}`);
    }
    const rows = verifyDatabase
      .prepare("SELECT record_kind AS key, COUNT(*) AS count FROM records GROUP BY record_kind")
      .all() as unknown as Array<{ key: string; count: number }>;
    counts = Object.fromEntries(rows.map((row) => [row.key, row.count]));
  } finally {
    verifyDatabase.close();
  }

  atomicallyReplace(outputPath, temporaryPath);
  const sqliteByteLength = statSync(outputPath).size;
  const sqliteSha256 = sha256File(outputPath);
  const sourcesWithRecords = Object.values(verified.manifest.source_counts).filter(
    (count) => count > 0,
  ).length;
  const manifest: CanonicalSearchIndexManifest = {
    index_version: CANONICAL_SEARCH_INDEX_VERSION,
    canonical_snapshot_version: CANONICAL_SNAPSHOT_VERSION,
    epoch_id: verified.manifest.epoch_id,
    cutoff_at: verified.manifest.cutoff_at,
    canonical_content_sha256: verified.manifest.content_sha256,
    canonical_summary_sha256: verified.manifest.summary_sha256,
    source_registry_sha256: sha256File(options.sourceRegistryPath),
    record_count: recordCount,
    dataset_count: counts.dataset ?? 0,
    access_unit_count: counts.access_unit ?? 0,
    operation_count: counts.operation ?? 0,
    relation_count: counts.relation ?? 0,
    non_data_count: counts.non_data ?? 0,
    source_count: registry.length,
    sources_with_records: sourcesWithRecords,
    join_key_count: joinKeyCount,
    alias_count: aliasCount,
    exact_alias_count: exactAliasCount,
    blocker_record_count: verified.manifest.blocker_count,
    metadata_gap_record_count: verified.manifest.metadata_gap_record_count,
    sqlite_byte_length: sqliteByteLength,
    sqlite_sha256: sqliteSha256,
  };
  const manifestPath = resolve(options.outputManifestPath);
  const temporaryManifestPath = `${manifestPath}.tmp-${process.pid}`;
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(temporaryManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  atomicallyReplace(manifestPath, temporaryManifestPath);
  return manifest;
}

export function defaultSearchIndexPaths(repositoryRoot: string): {
  canonicalJsonlPath: string;
  canonicalManifestPath: string;
  sourceRegistryPath: string;
  outputDatabasePath: string;
  outputManifestPath: string;
} {
  return {
    canonicalJsonlPath: resolve(
      repositoryRoot,
      "inventory/exports/canonical-metadata-snapshot-v1.jsonl",
    ),
    canonicalManifestPath: resolve(
      repositoryRoot,
      "inventory/exports/canonical-metadata-snapshot-v1.manifest.json",
    ),
    sourceRegistryPath: resolve(repositoryRoot, "inventory/source-registry.json"),
    outputDatabasePath: resolve(
      repositoryRoot,
      "inventory/exports/canonical-metadata-search-v1.sqlite3",
    ),
    outputManifestPath: resolve(
      repositoryRoot,
      "inventory/exports/canonical-metadata-search-v1.manifest.json",
    ),
  };
}
