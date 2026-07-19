import { readFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = resolve(scriptDirectory, "../..");
export const defaultDatabasePath = resolve(
  repositoryRoot,
  "inventory/census.sqlite3",
);

function migrateSourceCollectionAuthorization(database: DatabaseSync): void {
  const table = database.prepare(
    `SELECT sql FROM sqlite_schema
     WHERE type = 'table' AND name = 'source_collection_authorization'`,
  ).get() as { sql: string | null } | undefined;
  if (table === undefined) return;
  const columns = database.prepare(
    "PRAGMA table_info(source_collection_authorization)",
  ).all() as unknown as Array<{ name: string }>;
  const hasAutomationMode = columns.some(
    (column) => column.name === "automation_access_mode",
  );
  const supportsEvidenceBackedNotApplicable =
    table.sql?.includes("NOT_APPLICABLE_EVIDENCED") === true;
  if (hasAutomationMode && supportsEvidenceBackedNotApplicable) return;

  const automationModeExpression = hasAutomationMode
    ? `CASE
         WHEN automation_access_mode IN (
           'WEB_PAGE_CRAWL', 'OFFICIAL_API', 'OFFICIAL_BULK_DOWNLOAD'
         ) THEN automation_access_mode
         ELSE 'WEB_PAGE_CRAWL'
       END`
    : "'WEB_PAGE_CRAWL'";
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(`
      ALTER TABLE source_collection_authorization
      RENAME TO source_collection_authorization_legacy_v1;

      CREATE TABLE source_collection_authorization (
        authorization_id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES source_registry(source_id),
        source_registry_sha256 TEXT NOT NULL CHECK (length(source_registry_sha256) = 64),
        authorization_status TEXT NOT NULL CHECK (authorization_status IN (
          'UNKNOWN', 'AUTHORIZED', 'CONDITIONAL', 'PROHIBITED'
        )),
        authorized_scopes_json TEXT NOT NULL DEFAULT '[]',
        automated_access_allowed INTEGER NOT NULL CHECK (automated_access_allowed IN (0, 1)),
        metadata_publication_allowed INTEGER NOT NULL CHECK (metadata_publication_allowed IN (0, 1)),
        automation_access_mode TEXT NOT NULL CHECK (automation_access_mode IN (
          'WEB_PAGE_CRAWL', 'OFFICIAL_API', 'OFFICIAL_BULK_DOWNLOAD'
        )),
        robots_access_status TEXT NOT NULL CHECK (robots_access_status IN (
          'UNKNOWN', 'ALLOWED', 'DISALLOWED', 'NOT_APPLICABLE_EVIDENCED'
        )),
        terms_evidence_json TEXT NOT NULL DEFAULT '[]',
        robots_evidence_json TEXT NOT NULL DEFAULT '[]',
        assessment_basis TEXT NOT NULL,
        reviewed_at TEXT NOT NULL,
        next_review_at TEXT NOT NULL,
        decision_sha256 TEXT NOT NULL CHECK (length(decision_sha256) = 64),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        UNIQUE (source_id, decision_sha256)
      );

      INSERT INTO source_collection_authorization (
        authorization_id, source_id, source_registry_sha256,
        authorization_status, authorized_scopes_json,
        automated_access_allowed, metadata_publication_allowed,
        automation_access_mode, robots_access_status,
        terms_evidence_json, robots_evidence_json, assessment_basis,
        reviewed_at, next_review_at, decision_sha256, enabled
      )
      SELECT authorization_id, source_id, source_registry_sha256,
             authorization_status, authorized_scopes_json,
             automated_access_allowed, metadata_publication_allowed,
             ${automationModeExpression}, robots_access_status,
             terms_evidence_json, robots_evidence_json, assessment_basis,
             reviewed_at, next_review_at, decision_sha256,
             0
      FROM source_collection_authorization_legacy_v1;

      DROP TABLE source_collection_authorization_legacy_v1;
      CREATE INDEX IF NOT EXISTS idx_source_collection_authorization_lookup
        ON source_collection_authorization(source_id, enabled, next_review_at);
    `);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function openInventoryDatabase(
  databasePath = defaultDatabasePath,
): DatabaseSync {
  mkdirSync(dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  database.exec("PRAGMA busy_timeout = 30000");
  const schema = readFileSync(
    resolve(repositoryRoot, "inventory/schema.sql"),
    "utf8",
  );
  database.exec(schema);
  migrateSourceCollectionAuthorization(database);
  const observationRightsColumns = database
    .prepare("PRAGMA table_info(observation_rights_assessment)")
    .all() as unknown as Array<{ name: string }>;
  if (
    observationRightsColumns.length > 0 &&
    !observationRightsColumns.some((column) => column.name === "third_party_rights_status")
  ) {
    database.exec(`
      ALTER TABLE observation_rights_assessment
      ADD COLUMN third_party_rights_status TEXT NOT NULL DEFAULT 'UNKNOWN'
      CHECK (third_party_rights_status IN ('UNKNOWN', 'NONE_EVIDENCED', 'PRESENT'))
    `);
  }
  return database;
}

export function utcNow(): string {
  return new Date().toISOString();
}

export function compactTimestamp(): string {
  return new Date().toISOString().replace(/[-:.TZ]/g, "");
}
