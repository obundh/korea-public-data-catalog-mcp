import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  applyRawArtifactGovernanceBackfill,
  planRawArtifactGovernanceBackfill,
} from "../scripts/inventory/legal-governance-lib.js";

function insertPrerequisites(database: DatabaseSync): void {
  database.prepare(
    `INSERT INTO census_epoch (
       epoch_id, cutoff_at, scope_policy_version, state, created_at
     ) VALUES ('e1', '2026-07-19T00:00:00.000Z', 'v1', 'OPEN', '2026-07-19T00:00:00.000Z')`,
  ).run();
  database.prepare(
    `INSERT INTO source_registry (
       source_id, name, official_owner, base_url, authority_level,
       collector_type, review_state, enabled, discovered_from, notes
     ) VALUES ('s1', 'source', 'owner', 'https://example.go.kr/', 'OWNER',
               'PAGE', 'ENUMERATION_VERIFIED', 1, 'fixture', '')`,
  ).run();
  database.prepare(
    `INSERT INTO crawl_run (
       run_id, epoch_id, source_id, mode, collector_version, parser_version,
       started_at, status
     ) VALUES ('r1', 'e1', 's1', 'FULL', 'v1', 'v1',
               '2026-07-19T00:00:00.000Z', 'RUNNING')`,
  ).run();
}

function insertArtifact(database: DatabaseSync, id: string, sha: string): void {
  database.prepare(
    `INSERT INTO raw_artifact (
       artifact_id, run_id, source_id, official_url, local_path, fetched_at,
       mime_type, byte_length, sha256, row_count
     ) VALUES (?, 'r1', 's1', ?, ?, '2026-07-19T00:00:00.000Z',
               'text/html', 10, ?, 1)`,
  ).run(id, `https://example.go.kr/${id}`, `inventory/raw/${id}.html`, sha);
}

test("신규 raw artifact는 즉시 격리되고 기존 artifact backfill은 멱등적이다", () => {
  const root = mkdtempSync(resolve(tmpdir(), "raw-governance-"));
  try {
    const database = new DatabaseSync(resolve(root, "fixture.sqlite3"));
    const schema = readFileSync(resolve("inventory/schema.sql"), "utf8");
    database.exec(schema);
    insertPrerequisites(database);

    insertArtifact(database, "new", "a".repeat(64));
    const quarantined = database.prepare(
      "SELECT * FROM raw_artifact_governance WHERE artifact_id = 'new'",
    ).get() as Record<string, unknown>;
    assert.equal(quarantined.artifact_class, "QUARANTINED");
    assert.equal(quarantined.pii_scan_status, "PENDING");
    assert.equal(quarantined.secret_scan_status, "PENDING");
    assert.equal(quarantined.access_scope, "INTERNAL");

    database.exec("DROP TRIGGER quarantine_new_raw_artifact");
    insertArtifact(database, "legacy", "b".repeat(64));
    assert.deepEqual(planRawArtifactGovernanceBackfill(database), {
      artifact_count: 2,
      governed_count: 1,
      pending_backfill_count: 1,
    });
    const applied = applyRawArtifactGovernanceBackfill(database);
    assert.equal(applied.inserted_count, 1);
    assert.equal(applied.after.pending_backfill_count, 0);
    const repeated = applyRawArtifactGovernanceBackfill(database);
    assert.equal(repeated.inserted_count, 0);
    assert.equal(repeated.after.governed_count, 2);

    database.exec(schema);
    insertArtifact(database, "later", "c".repeat(64));
    assert.equal(
      (database.prepare(
        "SELECT COUNT(*) AS count FROM raw_artifact_governance WHERE artifact_class = 'QUARANTINED'",
      ).get() as { count: number }).count,
      3,
    );
    database.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
