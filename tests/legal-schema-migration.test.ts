import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { openInventoryDatabase } from "../scripts/inventory/db.js";

test("기존 observation 권리평가 테이블에 제3자 권리 상태를 fail-closed로 추가한다", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "legal-schema-migration-"));
  const path = resolve(root, "inventory.sqlite3");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE observation_rights_assessment (
      observation_id TEXT NOT NULL,
      assessed_payload_sha256 TEXT NOT NULL,
      policy_id TEXT,
      rights_status TEXT NOT NULL,
      license_code TEXT NOT NULL,
      redistribution_scope TEXT NOT NULL,
      personal_data_status TEXT NOT NULL,
      obligations_json TEXT NOT NULL DEFAULT '[]',
      terms_evidence_json TEXT NOT NULL DEFAULT '[]',
      assessment_basis TEXT NOT NULL,
      reviewed_at TEXT NOT NULL,
      next_review_at TEXT NOT NULL,
      decision_sha256 TEXT NOT NULL,
      recommendation_eligible INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (observation_id, assessed_payload_sha256)
    );
    INSERT INTO observation_rights_assessment (
      observation_id, assessed_payload_sha256, rights_status, license_code,
      redistribution_scope, personal_data_status, assessment_basis,
      reviewed_at, next_review_at, decision_sha256
    ) VALUES (
      'legacy-observation', '${"a".repeat(64)}', 'VERIFIED_OPEN', 'KOGL_1',
      'METADATA_AND_SCHEMA', 'NONE_EVIDENCED', 'legacy',
      '2026-07-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z',
      '${"b".repeat(64)}'
    );
  `);
  legacy.close();

  const migrated = openInventoryDatabase(path);
  try {
    const columns = migrated
      .prepare("PRAGMA table_info(observation_rights_assessment)")
      .all() as unknown as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "third_party_rights_status"));
    const row = migrated
      .prepare(
        "SELECT third_party_rights_status FROM observation_rights_assessment WHERE observation_id = ?",
      )
      .get("legacy-observation") as { third_party_rights_status: string };
    assert.equal(row.third_party_rights_status, "UNKNOWN");
  } finally {
    migrated.close();
  }
});

test("legacy source authorization rows migrate to v2 disabled and support evidenced API automation mode", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "source-authorization-migration-"));
  const path = resolve(root, "inventory.sqlite3");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE source_registry (source_id TEXT PRIMARY KEY);
    INSERT INTO source_registry (source_id) VALUES ('legacy-source');
    CREATE TABLE source_collection_authorization (
      authorization_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL REFERENCES source_registry(source_id),
      source_registry_sha256 TEXT NOT NULL,
      authorization_status TEXT NOT NULL,
      authorized_scopes_json TEXT NOT NULL,
      automated_access_allowed INTEGER NOT NULL,
      metadata_publication_allowed INTEGER NOT NULL,
      robots_access_status TEXT NOT NULL CHECK (
        robots_access_status IN ('UNKNOWN', 'ALLOWED', 'DISALLOWED')
      ),
      terms_evidence_json TEXT NOT NULL,
      robots_evidence_json TEXT NOT NULL,
      assessment_basis TEXT NOT NULL,
      reviewed_at TEXT NOT NULL,
      next_review_at TEXT NOT NULL,
      decision_sha256 TEXT NOT NULL,
      enabled INTEGER NOT NULL
    );
    INSERT INTO source_collection_authorization (
      authorization_id, source_id, source_registry_sha256,
      authorization_status, authorized_scopes_json,
      automated_access_allowed, metadata_publication_allowed,
      robots_access_status, terms_evidence_json, robots_evidence_json,
      assessment_basis, reviewed_at, next_review_at, decision_sha256, enabled
    ) VALUES (
      'legacy-auth', 'legacy-source', '${"a".repeat(64)}', 'AUTHORIZED',
      '["PUBLIC_METADATA_ENUMERATION","RECONSTRUCTED_METADATA_PUBLICATION"]',
      1, 1, 'ALLOWED', '[]', '[]', 'legacy-v1',
      '2026-07-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z',
      '${"b".repeat(64)}', 1
    );
  `);
  legacy.close();

  const migrated = openInventoryDatabase(path);
  try {
    const columns = migrated.prepare(
      "PRAGMA table_info(source_collection_authorization)",
    ).all() as unknown as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "automation_access_mode"));
    const table = migrated.prepare(
      `SELECT sql FROM sqlite_schema
       WHERE type = 'table' AND name = 'source_collection_authorization'`,
    ).get() as { sql: string };
    assert.match(table.sql, /NOT_APPLICABLE_EVIDENCED/u);
    const row = migrated.prepare(
      `SELECT automation_access_mode, enabled
       FROM source_collection_authorization WHERE authorization_id = 'legacy-auth'`,
    ).get() as { automation_access_mode: string; enabled: number };
    assert.deepEqual({ ...row }, {
      automation_access_mode: "WEB_PAGE_CRAWL",
      enabled: 0,
    });
    migrated.prepare(
      `INSERT INTO source_collection_authorization (
        authorization_id, source_id, source_registry_sha256,
        authorization_status, authorized_scopes_json,
        automated_access_allowed, metadata_publication_allowed,
        automation_access_mode, robots_access_status,
        terms_evidence_json, robots_evidence_json, assessment_basis,
        reviewed_at, next_review_at, decision_sha256, enabled
      ) VALUES (
        'api-auth', 'legacy-source', ?, 'AUTHORIZED', ?, 1, 1,
        'OFFICIAL_API', 'NOT_APPLICABLE_EVIDENCED', '[]', '[]', 'v2',
        '2026-07-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', ?, 0
      )`,
    ).run(
      "c".repeat(64),
      '["PUBLIC_METADATA_ENUMERATION","RECONSTRUCTED_METADATA_PUBLICATION"]',
      "d".repeat(64),
    );
  } finally {
    migrated.close();
  }
});
