import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  canonicalJson,
  exportCanonicalMetadataSnapshot,
  type CanonicalMetadataRecord,
  type CanonicalSnapshotManifest,
} from "../scripts/inventory/canonical-metadata-snapshot-lib.js";

function sha(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fixtureDatabase(path: string): void {
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE census_epoch (
      epoch_id TEXT PRIMARY KEY, cutoff_at TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE source_registry (
      source_id TEXT PRIMARY KEY, official_owner TEXT NOT NULL, base_url TEXT NOT NULL
    );
    CREATE TABLE crawl_run (run_id TEXT PRIMARY KEY);
    CREATE TABLE source_observation (
      observation_id TEXT PRIMARY KEY, source_id TEXT NOT NULL,
      external_id TEXT NOT NULL, record_type TEXT NOT NULL, title TEXT NOT NULL,
      description TEXT NOT NULL, classification TEXT NOT NULL,
      provider_code TEXT NOT NULL, provider_name TEXT NOT NULL,
      landing_url TEXT NOT NULL, source_modified_at TEXT,
      payload_json TEXT NOT NULL, payload_sha256 TEXT NOT NULL,
      active_in_source INTEGER NOT NULL, first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL, first_run_id TEXT NOT NULL,
      last_run_id TEXT NOT NULL
    );
    CREATE TABLE mcp_checklist (observation_id TEXT PRIMARY KEY, status TEXT NOT NULL);
    INSERT INTO census_epoch VALUES (
      'epoch-fixture', '2026-07-19T00:00:00.000Z', '2026-07-19T00:00:00.000Z'
    );
    INSERT INTO source_registry VALUES
      ('data-go-kr-live-catalog', '행정안전부', 'https://www.data.go.kr'),
      ('data-go-kr-monthly-list', '행정안전부', 'https://www.data.go.kr'),
      ('data-go-kr-metadata-list', '행정안전부', 'https://www.data.go.kr'),
      ('law-openapi', '법제처', 'https://open.law.go.kr'),
      ('localdata', '행정안전부', 'https://www.localdata.go.kr'),
      ('unknown-source', '미확인', 'https://example.invalid');
    INSERT INTO crawl_run VALUES ('run-1');
  `);
  const insert = database.prepare(`
    INSERT INTO source_observation (
      observation_id, source_id, external_id, record_type, title, description,
      classification, provider_code, provider_name, landing_url,
      source_modified_at, payload_json, payload_sha256, active_in_source,
      first_seen_at, last_seen_at, first_run_id, last_run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'run-1', 'run-1')
  `);
  const observedAt = "2026-07-19T00:00:00.000Z";
  const add = (
    id: string,
    sourceId: string,
    externalId: string,
    recordType: string,
    title: string,
    provider: string,
    landing: string,
    payload: Record<string, unknown>,
  ): void => {
    const payloadJson = canonicalJson(payload);
    insert.run(
      id, sourceId, externalId, recordType, title, "설명", "분류", "P1",
      provider, landing, "2026-07-18", payloadJson, sha(payloadJson), observedAt,
      observedAt,
    );
    database.prepare("INSERT INTO mcp_checklist VALUES (?, 'ACCESS_EVIDENCE_READY')").run(id);
  };
  add(
    "o-live", "data-go-kr-live-catalog", "15000017", "API", "관광실태조사",
    "한국문화관광연구원", "https://www.data.go.kr/data/15000017/openapi.do",
    { formats: ["XML"], update_cycle: "월간" },
  );
  add(
    "o-monthly", "data-go-kr-monthly-list", "15000017", "API", "관광실태조사",
    "한국문화관광연구원", "https://www.data.go.kr/data/15000017/openapi.do",
    {
      "목록키": "15000017",
      "목록 URL": "https://www.data.go.kr/data/15000017/openapi.do",
      "업데이트 주기": "월간",
      "확장자(데이터포맷)": "XML",
    },
  );
  add(
    "o-local-api", "localdata", "15100001", "API", "병원 조회서비스",
    "행정안전부", "https://www.data.go.kr/data/15100001/openapi.do",
    {
      logical_service_key: "행정안전부_건강_병원",
      logical_service_name: "행정안전부_건강_병원",
      public_data_id: "15100001",
      access_type: "API",
      request_fields: [{ name: "행정동코드" }],
    },
  );
  add(
    "o-local-file", "localdata", "15000001", "FILE", "병원 파일",
    "행정안전부", "https://www.data.go.kr/data/15000001/fileData.do",
    {
      logical_service_key: "행정안전부_건강_병원",
      logical_service_name: "행정안전부_건강_병원",
      public_data_id: "15000001",
      access_type: "FILE",
    },
  );
  add(
    "o-quarantine", "data-go-kr-metadata-list", "q:1",
    "DATA_GO_KR_METADATA_QUARANTINE", "격리 레코드", "행정안전부", "",
    { reason: "BLANK_LIST_KEY_CONTINUATION" },
  );
  add(
    "o-body", "law-openapi", "record:1", "LAW_DATA_RECORD", "본문 표본",
    "법제처", "https://open.law.go.kr", { upstream_record: { secret_body: "본문" } },
  );
  add(
    "o-unknown", "unknown-source", "1", "UNKNOWN_RECORD", "미지원", "미확인",
    "https://example.invalid/1", { value: 1 },
  );
  database.close();
}

test("canonical snapshot은 read-only이며 byte 결정적이고 exact identity만 중복 제거한다", async () => {
  const directory = mkdtempSync(join(tmpdir(), "canonical-snapshot-test-"));
  try {
    const databasePath = join(directory, "fixture.sqlite3");
    fixtureDatabase(databasePath);
    const firstJsonl = join(directory, "first.jsonl");
    const firstManifest = join(directory, "first.manifest.json");
    const secondJsonl = join(directory, "second.jsonl");
    const secondManifest = join(directory, "second.manifest.json");

    const first = await exportCanonicalMetadataSnapshot({
      databasePath, outputJsonlPath: firstJsonl, manifestPath: firstManifest,
    });
    const second = await exportCanonicalMetadataSnapshot({
      databasePath, outputJsonlPath: secondJsonl, manifestPath: secondManifest,
    });

    assert.deepEqual(first, second);
    assert.deepEqual(readFileSync(firstJsonl), readFileSync(secondJsonl));
    assert.deepEqual(readFileSync(firstManifest), readFileSync(secondManifest));
    assert.equal(first.raw_observation_count, 7);
    assert.equal(first.logical_dataset_count_before_dedup, 3);
    assert.equal(first.logical_dataset_count_after_dedup, 2);
    assert.equal(first.data_access_unit_count_before_dedup, 4);
    assert.equal(first.data_access_unit_count_after_dedup, 3);
    assert.equal(first.alias_collapsed_count, 2);
    assert.equal(first.blocker_count, 1);
    assert.ok(first.metadata_gap_record_count >= 1);
    assert.deepEqual(first.unsupported_record_types, ["unknown-source:UNKNOWN_RECORD"]);

    const records = readFileSync(firstJsonl, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as CanonicalMetadataRecord);
    const ids = records.map((record) => record.canonical_record_id);
    assert.deepEqual(ids, [...ids].sort());
    assert.equal(new Set(ids).size, ids.length);
    const localdataDataset = records.find((record) =>
      record.source.record_type === "DERIVED_LOGICAL_DATASET"
    );
    assert.equal(localdataDataset?.record_kind, "dataset");
    assert.equal(
      localdataDataset?.logical_dataset_identity_key,
      "logical:localdata:행정안전부_건강_병원",
    );
    const localApi = records.find((record) => record.source.external_id === "15100001");
    assert.deepEqual(localApi?.field_evidence.names, ["행정동코드"]);
    assert.equal(localApi?.join_key_evidence[0]?.confidence, "CANDIDATE");
    const body = records.find((record) => record.source.record_type === "LAW_DATA_RECORD");
    assert.equal(body?.record_kind, "non_data");
    assert.equal(body?.exclusion_reason, "DATA_BODY_SAMPLE_NOT_METADATA_ACCESS_UNIT");
    assert.doesNotMatch(readFileSync(firstJsonl, "utf8"), /secret_body|본문\"/);

    const persisted = JSON.parse(readFileSync(firstManifest, "utf8")) as CanonicalSnapshotManifest;
    assert.deepEqual(persisted, first);
    const database = new DatabaseSync(databasePath, { readOnly: true });
    assert.equal(
      (database.prepare("SELECT COUNT(*) AS count FROM source_observation").get() as { count: number }).count,
      7,
    );
    assert.throws(() => database.prepare("INSERT INTO crawl_run VALUES ('forbidden')").run());
    database.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
