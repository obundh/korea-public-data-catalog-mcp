import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DATA_GO_API_CONTRACT_SOURCE_ID } from "../scripts/inventory/data-go-api-contracts-collector-lib.js";
import { canonicalJson } from "../scripts/inventory/data-go-api-contracts-lib.js";
import {
  DataGoResourceBudgetExceededError,
  DataGoRunByteBudget,
} from "../scripts/inventory/data-go-api-contract-resource-budget.js";
import type { DataGoContractSnapshotEntry } from "../scripts/inventory/data-go-api-contracts-store.js";
import {
  DATA_GO_NORMALIZED_CONTRACT_SNAPSHOT_SCHEMA_VERSION,
  writeDataGoNormalizedContractSnapshot,
} from "../scripts/inventory/write-data-go-normalized-contract-snapshot.js";

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

test("normalized snapshot streaming writer seals exact v2 bytes and both hash sets", (t) => {
  const root = mkdtempSync(join(tmpdir(), "normalized-contract-stream-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(
    root,
    "inventory",
    "raw",
    "normalized-contract-snapshot.json",
  );
  const metadataHash = "a".repeat(64);
  const entries: DataGoContractSnapshotEntry[] = Array.from(
    { length: 4096 },
    (_, index) => ({
      record_type: "DATA_GO_KR_API_LINK",
      external_id: `api:${index + 1}:link`,
      payload_sha256: sha256(`payload-${index + 1}`),
      observation_sha256: sha256(`observation-${index + 1}`),
    }),
  );
  const retainedEntries: DataGoContractSnapshotEntry[] = Array.from(
    { length: 2048 },
    (_, index) => ({
      record_type: "DATA_GO_KR_API_OPERATION",
      external_id: `api:${index + 1}:operation:GET:/retained`,
      payload_sha256: sha256(`retained-payload-${index + 1}`),
      observation_sha256: sha256(`retained-observation-${index + 1}`),
    }),
  );
  let yielded = 0;
  let retainedYielded = 0;
  function* onePass(): IterableIterator<DataGoContractSnapshotEntry> {
    for (const entry of entries) {
      yielded += 1;
      yield entry;
    }
  }
  function* retainedOnePass(): IterableIterator<DataGoContractSnapshotEntry> {
    for (const entry of retainedEntries) {
      retainedYielded += 1;
      yield entry;
    }
  }

  const budget = new DataGoRunByteBudget(16 * 1024 * 1024, "derived artifacts");

  const result = writeDataGoNormalizedContractSnapshot({
    path,
    repositoryRoot: root,
    metadataParentAggregateSha256: metadataHash,
    entries: onePass(),
    retainedEntries: retainedOnePass(),
    outputByteBudget: budget,
  });
  const expectedBytes = Buffer.from(
    `${JSON.stringify({
      schema_version: DATA_GO_NORMALIZED_CONTRACT_SNAPSHOT_SCHEMA_VERSION,
      source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
      metadata_parent_aggregate_sha256: metadataHash,
      observations: entries,
      retained_observations: retainedEntries,
    })}\n`,
    "utf8",
  );
  assert.equal(yielded, entries.length);
  assert.equal(retainedYielded, retainedEntries.length);
  assert.equal(budget.snapshot().consumed_bytes, result.byte_length);
  assert.deepEqual(readFileSync(path), expectedBytes);
  assert.deepEqual(result, {
    path: "inventory/raw/normalized-contract-snapshot.json",
    sha256: sha256(expectedBytes),
    byte_length: expectedBytes.length,
    observation_count: entries.length,
    payload_aggregate_sha256: sha256(
      canonicalJson(
        entries.map(({ observation_sha256: _ignored, ...entry }) => entry),
      ),
    ),
    observation_aggregate_sha256: sha256(canonicalJson(entries)),
    retained_observation_count: retainedEntries.length,
    retained_payload_aggregate_sha256: sha256(
      canonicalJson(
        retainedEntries.map(
          ({ observation_sha256: _ignored, ...entry }) => entry,
        ),
      ),
    ),
    retained_observation_aggregate_sha256: sha256(
      canonicalJson(retainedEntries),
    ),
  });
  assert.equal(
    readdirSync(join(root, "inventory", "raw")).some((name) =>
      name.endsWith(".tmp"),
    ),
    false,
  );
});

test("normalized snapshot streaming writer fails closed on order and duplicates", (t) => {
  const root = mkdtempSync(join(tmpdir(), "normalized-contract-order-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = {
    record_type: "DATA_GO_KR_API_LINK" as const,
    payload_sha256: "b".repeat(64),
    observation_sha256: "c".repeat(64),
  };
  assert.throws(
    () =>
      writeDataGoNormalizedContractSnapshot({
        path: join(root, "unordered.json"),
        repositoryRoot: root,
        metadataParentAggregateSha256: "a".repeat(64),
        entries: [
          { ...base, external_id: "api:10:link" },
          { ...base, external_id: "api:2:link" },
        ],
        retainedEntries: [],
      }),
    /not strictly deterministically ordered/,
  );
  const duplicate = { ...base, external_id: "api:2:link" };
  assert.throws(
    () =>
      writeDataGoNormalizedContractSnapshot({
        path: join(root, "duplicate.json"),
        repositoryRoot: root,
        metadataParentAggregateSha256: "a".repeat(64),
        entries: [duplicate, duplicate],
        retainedEntries: [],
      }),
    /duplicate normalized contract snapshot observations entry/,
  );

  assert.throws(
    () =>
      writeDataGoNormalizedContractSnapshot({
        path: join(root, "retained-unordered.json"),
        repositoryRoot: root,
        metadataParentAggregateSha256: "a".repeat(64),
        entries: [],
        retainedEntries: [
          { ...base, external_id: "api:10:link" },
          { ...base, external_id: "api:2:link" },
        ],
      }),
    /retained observations are not strictly deterministically ordered/,
  );
  assert.throws(
    () =>
      writeDataGoNormalizedContractSnapshot({
        path: join(root, "retained-duplicate.json"),
        repositoryRoot: root,
        metadataParentAggregateSha256: "a".repeat(64),
        entries: [],
        retainedEntries: [duplicate, duplicate],
      }),
    /duplicate normalized contract snapshot retained observations entry/,
  );
  assert.equal(
    readdirSync(root).some((name) => name.endsWith(".tmp")),
    false,
  );
});

test("normalized snapshot validates hashes in both arrays and rejects overlapping identities", (t) => {
  const root = mkdtempSync(join(tmpdir(), "normalized-contract-integrity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry: DataGoContractSnapshotEntry = {
    record_type: "DATA_GO_KR_API_OPERATION",
    external_id: "api:1:operation:GET:/one",
    payload_sha256: "b".repeat(64),
    observation_sha256: "c".repeat(64),
  };
  for (const [name, entries, retainedEntries] of [
    ["observation-payload", [{ ...entry, payload_sha256: "BAD" }], []],
    ["observation-hash", [{ ...entry, observation_sha256: "BAD" }], []],
    ["retained-payload", [], [{ ...entry, payload_sha256: "BAD" }]],
    ["retained-hash", [], [{ ...entry, observation_sha256: "BAD" }]],
  ] as const) {
    assert.throws(
      () =>
        writeDataGoNormalizedContractSnapshot({
          path: join(root, `${name}.json`),
          repositoryRoot: root,
          metadataParentAggregateSha256: "a".repeat(64),
          entries,
          retainedEntries,
        }),
      /SHA-256 is invalid/,
    );
  }
  assert.throws(
    () =>
      writeDataGoNormalizedContractSnapshot({
        path: join(root, "overlap.json"),
        repositoryRoot: root,
        metadataParentAggregateSha256: "a".repeat(64),
        entries: [entry],
        retainedEntries: [{ ...entry, payload_sha256: "d".repeat(64) }],
      }),
    /identity occurs in observations and retained_observations/,
  );
  assert.equal(
    readdirSync(root).some((name) => name.endsWith(".tmp")),
    false,
  );
});

test("normalized snapshot budget failure is typed, immediate, and atomic", (t) => {
  const root = mkdtempSync(join(tmpdir(), "normalized-contract-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "snapshot.json");
  const budget = new DataGoRunByteBudget(1, "derived artifacts");
  assert.throws(
    () =>
      writeDataGoNormalizedContractSnapshot({
        path,
        repositoryRoot: root,
        metadataParentAggregateSha256: "a".repeat(64),
        entries: [],
        retainedEntries: [],
        outputByteBudget: budget,
      }),
    (error) => {
      assert.ok(error instanceof DataGoResourceBudgetExceededError);
      return true;
    },
  );
  assert.equal(budget.snapshot().consumed_bytes, 0);
  assert.deepEqual(readdirSync(root), []);
});

test("normalized snapshot retained write budget failure preserves the published file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "normalized-contract-late-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "snapshot.json");
  const metadataHash = "a".repeat(64);
  const entry: DataGoContractSnapshotEntry = {
    record_type: "DATA_GO_KR_API_CONTRACT",
    external_id: "api:1:contract",
    payload_sha256: "b".repeat(64),
    observation_sha256: "c".repeat(64),
  };
  const retainedEntry: DataGoContractSnapshotEntry = {
    ...entry,
    external_id: "api:2:contract",
  };
  const bytesBeforeRetainedEntry = Buffer.byteLength(
    `{"schema_version":${JSON.stringify(
      DATA_GO_NORMALIZED_CONTRACT_SNAPSHOT_SCHEMA_VERSION,
    )},"source_id":${JSON.stringify(
      DATA_GO_API_CONTRACT_SOURCE_ID,
    )},"metadata_parent_aggregate_sha256":${JSON.stringify(
      metadataHash,
    )},"observations":[${JSON.stringify(entry)}],"retained_observations":[`,
    "utf8",
  );
  const previousBytes = Buffer.from("previous sealed snapshot\n", "utf8");
  writeFileSync(path, previousBytes);
  const budget = new DataGoRunByteBudget(
    bytesBeforeRetainedEntry,
    "derived artifacts",
  );

  assert.throws(
    () =>
      writeDataGoNormalizedContractSnapshot({
        path,
        repositoryRoot: root,
        metadataParentAggregateSha256: metadataHash,
        entries: [entry],
        retainedEntries: [retainedEntry],
        outputByteBudget: budget,
      }),
    (error) => {
      assert.ok(error instanceof DataGoResourceBudgetExceededError);
      return true;
    },
  );
  assert.equal(budget.snapshot().consumed_bytes, bytesBeforeRetainedEntry);
  assert.deepEqual(readFileSync(path), previousBytes);
  assert.deepEqual(readdirSync(root), ["snapshot.json"]);
});
