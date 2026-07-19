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
} from "../scripts/inventory/canonical-metadata-snapshot-lib.js";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function createFixture(path: string): void {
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
      'epoch-kma', '2026-07-19T00:00:00.000Z', '2026-07-19T00:00:00.000Z'
    );
    INSERT INTO source_registry VALUES (
      'kma-api-hub', '기상청', 'https://apihub.kma.go.kr/'
    );
    INSERT INTO crawl_run VALUES ('run-kma');
  `);
  const insert = database.prepare(`
    INSERT INTO source_observation (
      observation_id, source_id, external_id, record_type, title, description,
      classification, provider_code, provider_name, landing_url,
      source_modified_at, payload_json, payload_sha256, active_in_source,
      first_seen_at, last_seen_at, first_run_id, last_run_id
    ) VALUES (?, 'kma-api-hub', ?, ?, ?, ?, ?, 'KMA', '기상청', ?, NULL,
              ?, ?, 1, ?, ?, 'run-kma', 'run-kma')
  `);
  const observedAt = "2026-07-19T00:00:00.000Z";
  const add = (
    id: string,
    externalId: string,
    recordType: string,
    title: string,
    description: string,
    classification: string,
    landingUrl: string,
    payload: Record<string, unknown>,
    checklist: string,
  ): void => {
    const payloadJson = canonicalJson(payload);
    insert.run(
      id,
      externalId,
      recordType,
      title,
      description,
      classification,
      landingUrl,
      payloadJson,
      digest(payloadJson),
      observedAt,
      observedAt,
    );
    database.prepare("INSERT INTO mcp_checklist VALUES (?, ?)").run(id, checklist);
  };
  add(
    "category",
    "category:2",
    "KMA_API_CATEGORY",
    "지상관측",
    "지상 관측자료",
    "지상관측",
    "https://apihub.kma.go.kr/apiList.do?seqApi=2",
    { category_id: "2", access_type: "API_CATALOG_CATEGORY" },
    "NON_DATA_RECORD_CONFIRMED",
  );
  add(
    "group",
    "group:2:238",
    "KMA_API_GROUP",
    "종관기상관측(ASOS)",
    "지상관측 > 종관기상관측(ASOS)",
    "지상관측 > 종관기상관측(ASOS)",
    "https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=238",
    {
      parent_source_id: "kma-api-hub",
      parent_external_id: "category:2",
      parent_record_type: "KMA_API_CATEGORY",
      access_type: "API_CATALOG_GROUP",
    },
    "NON_DATA_RECORD_CONFIRMED",
  );
  add(
    "operation",
    "operation:418",
    "KMA_API_OPERATION",
    "시간자료",
    "시간자료 조회 API",
    "지상관측 > 종관기상관측(ASOS)",
    "https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=238",
    {
      method: "GET",
      access_type: "API",
      authentication_required: true,
      authentication_environment_variable: null,
      endpoint_templates: [
        "https://apihub.kma.go.kr/api/typ01/url/kma_sfctm2.php?tm={tm}&authKey={credential}",
      ],
      request_fields: [
        { name: "tm", meaning: "관측시각" },
        { name: "stn", meaning: "지점번호" },
        { name: "authKey", meaning: "인증키" },
      ],
      response_fields: [
        { name: "TM", meaning: "관측시각" },
        { name: "STN", meaning: "지점번호" },
      ],
      actual_value_calls_performed: false,
    },
    "BLOCKED_AUTH",
  );
  add(
    "placement",
    "placement:2:238:418:fixture",
    "KMA_API_OPERATION_PLACEMENT",
    "1.1 시간자료",
    "공식 렌더링 변형",
    "지상관측 > 종관기상관측(ASOS) > 지상 관측자료 조회",
    "https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=238",
    {
      parent_source_id: "kma-api-hub",
      parent_external_id: "operation:418",
      parent_record_type: "KMA_API_OPERATION",
      access_type: "API_VARIANT_RELATION",
      authentication_required: true,
      request_fields: [{ name: "tm" }, { name: "stn" }],
      response_fields: [{ name: "TM" }, { name: "STN" }],
    },
    "ACCESS_EVIDENCE_READY",
  );
  database.close();
}

test("KMA operation and placement project as typed operation/relation without changing existing projection semantics", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kma-canonical-projection-"));
  try {
    const databasePath = join(directory, "fixture.sqlite3");
    createFixture(databasePath);
    const firstJsonl = join(directory, "first.jsonl");
    const firstManifest = join(directory, "first.manifest.json");
    const secondJsonl = join(directory, "second.jsonl");
    const secondManifest = join(directory, "second.manifest.json");
    const first = await exportCanonicalMetadataSnapshot({
      databasePath,
      outputJsonlPath: firstJsonl,
      manifestPath: firstManifest,
    });
    const second = await exportCanonicalMetadataSnapshot({
      databasePath,
      outputJsonlPath: secondJsonl,
      manifestPath: secondManifest,
    });
    assert.deepEqual(first, second);
    assert.deepEqual(readFileSync(firstJsonl), readFileSync(secondJsonl));
    assert.deepEqual(readFileSync(firstManifest), readFileSync(secondManifest));
    assert.equal(first.raw_observation_count, 4);
    assert.equal(first.emitted_record_count, 4);
    assert.deepEqual(first.record_kind_counts, {
      access_unit: 0,
      dataset: 0,
      non_data: 2,
      operation: 1,
      relation: 1,
    });
    assert.deepEqual(first.unsupported_record_types, []);

    const records = readFileSync(firstJsonl, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as CanonicalMetadataRecord);
    const operation = records.find(
      (record) => record.source.record_type === "KMA_API_OPERATION",
    );
    const relation = records.find(
      (record) => record.source.record_type === "KMA_API_OPERATION_PLACEMENT",
    );
    const category = records.find(
      (record) => record.source.record_type === "KMA_API_CATEGORY",
    );
    assert.equal(operation?.record_kind, "operation");
    assert.equal(operation?.metadata.authentication_required, true);
    assert.deepEqual(operation?.field_evidence.names, [
      "STN",
      "TM",
      "authKey",
      "stn",
      "tm",
    ]);
    assert.equal(relation?.record_kind, "relation");
    assert.equal(relation?.parent?.external_id, "operation:418");
    assert.equal(category?.record_kind, "non_data");
    assert.equal(category?.exclusion_reason, "SUPPORTING_METADATA_NOT_DATA_ACCESS_UNIT");
    assert.doesNotMatch(readFileSync(firstJsonl, "utf8"), /real-secret|actual_value/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
