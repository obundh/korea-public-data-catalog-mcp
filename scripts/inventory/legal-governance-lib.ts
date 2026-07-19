import type { DatabaseSync } from "node:sqlite";

export interface RawArtifactGovernanceBackfillPlan {
  artifact_count: number;
  governed_count: number;
  pending_backfill_count: number;
}

function count(
  database: DatabaseSync,
  sql: string,
): number {
  return (database.prepare(sql).get() as { count: number }).count;
}

export function hasRawArtifactGovernanceSchema(database: DatabaseSync): boolean {
  return database
    .prepare(
      `SELECT 1 AS present
       FROM sqlite_schema
       WHERE type = 'table' AND name = 'raw_artifact_governance'`,
    )
    .get() !== undefined;
}

export function planRawArtifactGovernanceBackfill(
  database: DatabaseSync,
): RawArtifactGovernanceBackfillPlan {
  const artifactCount = count(database, "SELECT COUNT(*) AS count FROM raw_artifact");
  if (!hasRawArtifactGovernanceSchema(database)) {
    return {
      artifact_count: artifactCount,
      governed_count: 0,
      pending_backfill_count: artifactCount,
    };
  }
  const governedCount = count(
    database,
    "SELECT COUNT(*) AS count FROM raw_artifact_governance",
  );
  const pending = count(
    database,
    `SELECT COUNT(*) AS count
     FROM raw_artifact a
     LEFT JOIN raw_artifact_governance g ON g.artifact_id = a.artifact_id
     WHERE g.artifact_id IS NULL`,
  );
  return {
    artifact_count: artifactCount,
    governed_count: governedCount,
    pending_backfill_count: pending,
  };
}

export function applyRawArtifactGovernanceBackfill(
  database: DatabaseSync,
): {
  before: RawArtifactGovernanceBackfillPlan;
  inserted_count: number;
  after: RawArtifactGovernanceBackfillPlan;
} {
  if (!hasRawArtifactGovernanceSchema(database)) {
    throw new Error("raw_artifact_governance schema is not installed");
  }
  const before = planRawArtifactGovernanceBackfill(database);
  database.exec("BEGIN IMMEDIATE");
  let inserted = 0;
  try {
    const result = database.prepare(
      `INSERT INTO raw_artifact_governance (
         artifact_id, artifact_class, retention_class, access_scope,
         pii_scan_status, secret_scan_status, redaction_status,
         legal_hold, takedown_status, created_at, updated_at
       )
       SELECT a.artifact_id, 'QUARANTINED', 'PENDING_REVIEW', 'INTERNAL',
              'PENDING', 'PENDING', 'PENDING', 0, 'NONE',
              a.fetched_at, a.fetched_at
       FROM raw_artifact a
       LEFT JOIN raw_artifact_governance g ON g.artifact_id = a.artifact_id
       WHERE g.artifact_id IS NULL
       ORDER BY a.artifact_id`,
    ).run();
    inserted = Number(result.changes);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  const after = planRawArtifactGovernanceBackfill(database);
  if (after.pending_backfill_count !== 0) {
    throw new Error(
      `raw artifact governance backfill left ${after.pending_backfill_count} artifacts ungoverned`,
    );
  }
  if (inserted !== before.pending_backfill_count) {
    throw new Error(
      `backfill inserted ${inserted}, expected ${before.pending_backfill_count}`,
    );
  }
  return { before, inserted_count: inserted, after };
}
