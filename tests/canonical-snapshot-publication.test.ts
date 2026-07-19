import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  CANONICAL_SNAPSHOT_VERSION,
  diffCanonicalSnapshots,
  publishCanonicalSnapshot,
  verifyCanonicalSnapshot,
  verifyCurrentSnapshot,
  type CanonicalSnapshotManifest,
} from "../scripts/inventory/canonical-snapshot-publication-lib.js";

interface FixtureRecord {
  canonical_record_id: string;
  record_kind: string;
  source_id: string;
  title: string;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function writeCandidate(
  root: string,
  name: string,
  records: FixtureRecord[],
): { dataPath: string; manifestPath: string; manifest: CanonicalSnapshotManifest } {
  const data = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  const dataPath = resolve(root, `${name}.jsonl`);
  const manifestPath = resolve(root, `${name}.manifest.json`);
  const recordKindCounts: Record<string, number> = {};
  const sourceCounts: Record<string, number> = {};
  const sourceRecordTypeCounts: Record<string, number> = {};
  for (const record of records) {
    recordKindCounts[record.record_kind] =
      (recordKindCounts[record.record_kind] ?? 0) + 1;
    sourceCounts[record.source_id] = (sourceCounts[record.source_id] ?? 0) + 1;
    const sourceTypeKey = `${record.source_id}\0${record.record_kind}`;
    sourceRecordTypeCounts[sourceTypeKey] =
      (sourceRecordTypeCounts[sourceTypeKey] ?? 0) + 1;
  }
  const manifest: CanonicalSnapshotManifest = {
    snapshot_version: CANONICAL_SNAPSHOT_VERSION,
    epoch_id: "fixture-epoch",
    cutoff_at: "2026-07-18T14:59:59.000Z",
    raw_observation_count: records.length,
    emitted_record_count: records.length,
    record_kind_counts: recordKindCounts,
    source_counts: sourceCounts,
    source_record_type_counts: sourceRecordTypeCounts,
    data_access_unit_count_before_dedup: records.length,
    data_access_unit_count_after_dedup: records.length,
    logical_dataset_count_before_dedup: 0,
    logical_dataset_count_after_dedup: 0,
    alias_collapsed_count: 0,
    blocker_count: 0,
    metadata_gap_record_count: 0,
    unsupported_record_types: [],
    jsonl_byte_length: Buffer.byteLength(data),
    content_sha256: digest(data),
    summary_sha256: digest("fixture-summary"),
  };
  writeFileSync(dataPath, data, "utf8");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { dataPath, manifestPath, manifest };
}

const alpha = (title = "Alpha"): FixtureRecord => ({
  canonical_record_id: "dataset:source-a:DATASET:alpha",
  record_kind: "dataset",
  source_id: "source-a",
  title,
});
const beta = (): FixtureRecord => ({
  canonical_record_id: "dataset:source-a:DATASET:beta",
  record_kind: "dataset",
  source_id: "source-a",
  title: "Beta",
});
const gamma = (): FixtureRecord => ({
  canonical_record_id: "dataset:source-b:DATASET:gamma",
  record_kind: "dataset",
  source_id: "source-b",
  title: "Gamma",
});
const omega = (): FixtureRecord => ({
  canonical_record_id: "dataset:source-b:DATASET:omega",
  record_kind: "dataset",
  source_id: "source-b",
  title: "Omega",
});

test("candidate verification enforces exact hash, bytes, count, sorted ids, and uniqueness", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "canonical-publication-verify-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const valid = writeCandidate(root, "valid", [alpha(), beta(), gamma()]);
  const verified = await verifyCanonicalSnapshot(valid.dataPath, valid.manifestPath);
  assert.equal(verified.inspection.record_count, 3);
  assert.equal(verified.inspection.content_sha256, valid.manifest.content_sha256);

  const unordered = writeCandidate(root, "unordered", [beta(), alpha()]);
  await assert.rejects(
    verifyCanonicalSnapshot(unordered.dataPath, unordered.manifestPath),
    /order\/uniqueness violation/u,
  );

  writeFileSync(valid.dataPath, `${readFileSync(valid.dataPath, "utf8")} `, "utf8");
  await assert.rejects(
    verifyCanonicalSnapshot(valid.dataPath, valid.manifestPath),
    /LF-terminated record/u,
  );
});

test("merge diff distinguishes additions, mutations, and deletions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "canonical-publication-diff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const before = writeCandidate(root, "before", [alpha(), beta(), gamma()]);
  const after = writeCandidate(root, "after", [alpha("Alpha changed"), beta(), omega()]);
  const diff = await diffCanonicalSnapshots({
    baseDataPath: before.dataPath,
    baseSnapshotId: "before",
    candidateDataPath: after.dataPath,
    candidateSnapshotId: "after",
    previousRecordCount: 3,
    candidateRecordCount: 3,
  });
  assert.deepEqual(
    {
      added: diff.added_count,
      changed: diff.changed_count,
      deleted: diff.deleted_count,
      unchanged: diff.unchanged_count,
    },
    { added: 1, changed: 1, deleted: 1, unchanged: 1 },
  );
});

test("abnormal deletion is held while last-known-good remains current, then explicit approval publishes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "canonical-publication-lkg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const releaseRoot = resolve(root, "releases");
  const first = writeCandidate(root, "first", [alpha(), beta(), gamma(), omega()]);
  const firstResult = await publishCanonicalSnapshot({
    candidateDataPath: first.dataPath,
    candidateManifestPath: first.manifestPath,
    releaseRoot,
    publishedAt: "2026-07-19T00:00:00.000Z",
  });
  assert.equal(firstResult.status, "PUBLISHED");
  const initialCurrent = await verifyCurrentSnapshot(releaseRoot);
  assert.equal(initialCurrent.pointer.snapshot_id, firstResult.snapshot_id);

  const reduced = writeCandidate(root, "reduced", [alpha()]);
  const held = await publishCanonicalSnapshot({
    candidateDataPath: reduced.dataPath,
    candidateManifestPath: reduced.manifestPath,
    releaseRoot,
    publishedAt: "2026-07-19T01:00:00.000Z",
    maximumDeletionRatio: 0.2,
    maximumTotalChangeRatio: 0.5,
  });
  assert.equal(held.status, "HELD_FOR_REVIEW");
  assert.equal(held.last_known_good_preserved, true);
  assert.ok(held.review_queue_path);
  const afterHold = await verifyCurrentSnapshot(releaseRoot);
  assert.equal(afterHold.pointer.snapshot_id, firstResult.snapshot_id);

  const approved = await publishCanonicalSnapshot({
    candidateDataPath: reduced.dataPath,
    candidateManifestPath: reduced.manifestPath,
    releaseRoot,
    publishedAt: "2026-07-19T02:00:00.000Z",
    maximumDeletionRatio: 0.2,
    maximumTotalChangeRatio: 0.5,
    approveDrift: true,
  });
  assert.equal(approved.status, "PUBLISHED");
  const finalCurrent = await verifyCurrentSnapshot(releaseRoot);
  assert.equal(finalCurrent.pointer.snapshot_id, approved.snapshot_id);
  assert.equal(finalCurrent.release.emitted_record_count, 1);
});
