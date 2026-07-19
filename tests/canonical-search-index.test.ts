import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  buildCanonicalSearchIndex,
  CANONICAL_SEARCH_INDEX_VERSION,
} from "../scripts/inventory/canonical-search-index-lib.js";
import type {
  CanonicalMetadataRecord,
  CanonicalSnapshotManifest,
} from "../scripts/inventory/canonical-metadata-snapshot-lib.js";
import { SNAPSHOT_VERSION } from "../scripts/inventory/canonical-metadata-snapshot-lib.js";
import {
  publishCanonicalSnapshot,
  verifyCurrentSnapshot,
} from "../scripts/inventory/canonical-snapshot-publication-lib.js";

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function record(options: {
  id: string;
  kind: CanonicalMetadataRecord["record_kind"];
  identity: string;
  logical?: string | null;
  title: string;
  fields?: string[];
  joinKeys?: string[];
  aliases?: CanonicalMetadataRecord["aliases"];
}): CanonicalMetadataRecord {
  return {
    schema_version: SNAPSHOT_VERSION,
    canonical_record_id: options.id,
    record_kind: options.kind,
    identity_key: options.identity,
    logical_dataset_identity_key: options.logical ?? null,
    source: {
      source_id: "fixture-source",
      external_id: options.id,
      record_type: options.kind.toUpperCase(),
    },
    title: options.title,
    description: `${options.title} 설명과 행정동 기반 메타데이터`,
    provider: { code: "P1", name: "시험 제공기관" },
    official_landing_url: `https://fixture.go.kr/data/${options.id}`,
    classification: "교통",
    access_type: options.kind === "access_unit" ? "API" : null,
    status: "ACTIVE",
    exclusion_reason: null,
    parent: null,
    metadata: {
      formats: ["JSON"],
      update_cycle: "일간",
      temporal_coverage: "2025-01-01 이후",
      geographic_coverage: "대한민국",
      license: "공공누리 1유형",
      authentication_required: options.kind === "access_unit",
      authentication_environment_variable:
        options.kind === "access_unit" ? "FIXTURE_API_KEY" : null,
    },
    field_evidence: {
      names: options.fields ?? [],
      evidence_paths: ["payload.fields"],
      authoritative: true,
    },
    join_key_evidence: (options.joinKeys ?? []).map((key) => ({
      key,
      basis: "EXPLICIT_FIELD_NAME_CANDIDATE",
      evidence_path: "payload.fields",
      confidence: "CANDIDATE",
    })),
    aliases: options.aliases ?? [],
    blockers: [],
    provenance: {
      observation_id: options.id,
      payload_sha256: hash(options.id),
      first_run_id: "run-1",
      last_run_id: "run-2",
      first_seen_at: "2026-07-18T00:00:00.000Z",
      last_seen_at: "2026-07-18T01:00:00.000Z",
      source_modified_at: null,
      checklist_status: "ACCESS_EVIDENCE_READY",
      source_official_owner: "시험기관",
      source_base_url: "https://fixture.go.kr/",
      projection_rule_version: SNAPSHOT_VERSION,
    },
  };
}

function fixture(root: string) {
  const rows = [
    record({
      id: "access_unit:fixture-source:API:bus",
      kind: "access_unit",
      identity: "access:bus",
      logical: "logical:bus",
      title: "버스 도착 API",
      fields: ["행정동코드", "정류장ID"],
      joinKeys: ["행정동코드"],
      aliases: [
        {
          identity_key: "access:data-go:bus",
          source_id: "data-go-kr",
          external_id: "bus",
          record_type: "API",
          match_basis: "EXACT_ID",
          exact: true,
        },
      ],
    }),
    record({
      id: "dataset:fixture-source:DATASET:bus",
      kind: "dataset",
      identity: "logical:bus",
      logical: "logical:bus",
      title: "전국 버스 정류장",
      fields: ["행정동코드", "위도", "경도"],
      joinKeys: ["행정동코드"],
    }),
    record({
      id: "operation:fixture-source:OPERATION:arrival",
      kind: "operation",
      identity: "operation:arrival",
      logical: "logical:bus",
      title: "도착정보 조회",
      fields: ["정류장ID"],
      joinKeys: ["정류장ID"],
    }),
  ].sort((left, right) =>
    left.canonical_record_id < right.canonical_record_id ? -1 : 1,
  );
  const jsonl = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  const dataPath = resolve(root, "canonical.jsonl");
  const manifestPath = resolve(root, "canonical.manifest.json");
  const registryPath = resolve(root, "registry.json");
  const kindCounts: CanonicalSnapshotManifest["record_kind_counts"] = {
    access_unit: 1,
    dataset: 1,
    non_data: 0,
    operation: 1,
    relation: 0,
  };
  const manifest: CanonicalSnapshotManifest = {
    snapshot_version: SNAPSHOT_VERSION,
    epoch_id: "fixture-epoch",
    cutoff_at: "2026-07-18T14:59:59.000Z",
    raw_observation_count: 3,
    emitted_record_count: 3,
    record_kind_counts: kindCounts,
    source_counts: { "fixture-source": 3 },
    source_record_type_counts: {
      "fixture-source\0ACCESS_UNIT": 1,
      "fixture-source\0DATASET": 1,
      "fixture-source\0OPERATION": 1,
    },
    data_access_unit_count_before_dedup: 1,
    data_access_unit_count_after_dedup: 1,
    logical_dataset_count_before_dedup: 1,
    logical_dataset_count_after_dedup: 1,
    alias_collapsed_count: 0,
    blocker_count: 0,
    metadata_gap_record_count: 0,
    unsupported_record_types: [],
    jsonl_byte_length: Buffer.byteLength(jsonl),
    content_sha256: hash(jsonl),
    summary_sha256: hash("fixture-summary"),
  };
  writeFileSync(dataPath, jsonl, "utf8");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(
    registryPath,
    `${JSON.stringify(
      [
        {
          source_id: "fixture-source",
          name: "시험 데이터 포털",
          official_owner: "시험기관",
          base_url: "https://fixture.go.kr/",
          authority_level: "OWNER",
          collector_type: "PAGE",
          enumeration_url: "https://fixture.go.kr/data",
          auth_env_var: null,
          review_state: "ENUMERATION_VERIFIED",
          enabled: true,
          discovered_from: "fixture",
          notes: "결정적 검색 인덱스 시험용 소스",
        },
        {
          source_id: "empty-source",
          name: "미열거 포털",
          official_owner: "다른 시험기관",
          base_url: "https://empty.go.kr/",
          authority_level: "OWNER",
          collector_type: "MANUAL_REVIEW",
          enumeration_url: null,
          auth_env_var: null,
          review_state: "OFFICIAL_URL_VERIFIED",
          enabled: true,
          discovered_from: "fixture",
          notes: "아직 명시적으로 열거되지 않은 소스",
        },
      ],
      null,
      2,
    )}\n`,
    "utf8",
  );
  return { dataPath, manifestPath, registryPath };
}

test("canonical search index is queryable, complete, and byte deterministic", async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "canonical-search-index-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = fixture(root);
  const firstPath = resolve(root, "first.sqlite3");
  const secondPath = resolve(root, "second.sqlite3");
  const first = await buildCanonicalSearchIndex({
    canonicalJsonlPath: input.dataPath,
    canonicalManifestPath: input.manifestPath,
    sourceRegistryPath: input.registryPath,
    outputDatabasePath: firstPath,
    outputManifestPath: resolve(root, "first.manifest.json"),
  });
  const second = await buildCanonicalSearchIndex({
    canonicalJsonlPath: input.dataPath,
    canonicalManifestPath: input.manifestPath,
    sourceRegistryPath: input.registryPath,
    outputDatabasePath: secondPath,
    outputManifestPath: resolve(root, "second.manifest.json"),
  });
  assert.equal(first.index_version, CANONICAL_SEARCH_INDEX_VERSION);
  assert.equal(first.record_count, 3);
  assert.equal(first.source_count, 2);
  assert.equal(first.sources_with_records, 1);
  assert.equal(first.join_key_count, 3);
  assert.equal(first.exact_alias_count, 1);
  assert.equal(first.sqlite_sha256, second.sqlite_sha256);

  const published = await publishCanonicalSnapshot({
    candidateDataPath: input.dataPath,
    candidateManifestPath: input.manifestPath,
    candidateSearchIndexPath: firstPath,
    candidateSearchIndexManifestPath: resolve(root, "first.manifest.json"),
    releaseRoot: resolve(root, "releases"),
    publishedAt: "2026-07-19T00:00:00.000Z",
  });
  assert.equal(published.status, "PUBLISHED");
  const current = await verifyCurrentSnapshot(resolve(root, "releases"));
  assert.equal(current.pointer.search_index_sha256, first.sqlite_sha256);
  assert.equal(current.release.source_registry_sha256, first.source_registry_sha256);

  const database = new DatabaseSync(firstPath, { readOnly: true });
  try {
    const search = database
      .prepare(
        `SELECT records.canonical_record_id, records.title
         FROM record_search
         JOIN records USING (canonical_record_id)
         WHERE record_search MATCH ?
         ORDER BY bm25(record_search), records.canonical_record_id`,
      )
      .all("버스") as unknown as Array<{
      canonical_record_id: string;
      title: string;
    }>;
    assert.equal(search.length, 2);
    assert.ok(search.some((row) => row.title === "전국 버스 정류장"));
    const sources = database
      .prepare("SELECT source_id, record_count FROM sources ORDER BY source_id")
      .all() as unknown as Array<{ source_id: string; record_count: number }>;
    assert.deepEqual(sources.map((row) => ({ ...row })), [
      { source_id: "empty-source", record_count: 0 },
      { source_id: "fixture-source", record_count: 3 },
    ]);
  } finally {
    database.close();
  }
});
