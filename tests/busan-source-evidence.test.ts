import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";

import {
  buildBusanCatalogSourceContracts,
  expectedBusanCatalogEvidence,
  generateBusanCatalogSourceContracts,
} from "../scripts/inventory/export-busan-catalog-source-contracts.js";
import { repositoryRoot } from "../scripts/inventory/db.js";

const fullArtifactPath = resolve(
  repositoryRoot,
  "src/source-mcp/generated/busan-catalog-contracts.json",
);
const runtimeSealPath = resolve(
  repositoryRoot,
  "src/source-mcp/generated/busan-runtime-seal.json",
);
const runtimeAssetPath = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/busan-data.jsonl",
);
const stableExportPath = resolve(
  repositoryRoot,
  "inventory/exports/busan-data-access-units.json.gz",
);

function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("Busan audit bundle, compact seal, and JSONL projection are byte sealed", () => {
  assert.equal(
    fileSha256(fullArtifactPath),
    "7515e28fa03681f8b76cb345be71045e48acd3011069cf90a061699a145b36c4",
  );
  assert.equal(statSync(fullArtifactPath).size, 20_039_295);
  assert.equal(
    fileSha256(runtimeSealPath),
    "4b532f12adc46d5ea8a72c6a0ade5e1c91e047b8ea8c40e35e81b585a7e5f4a7",
  );
  assert.ok(statSync(runtimeSealPath).size < 4_096);
  assert.equal(
    fileSha256(runtimeAssetPath),
    "89b44f3f962696d29e6a4fb90dbb332d8d30807c3234f9b3c572ce97d53e9f6a",
  );
  assert.equal(statSync(runtimeAssetPath).size, 12_585_061);

  const seal = JSON.parse(readFileSync(runtimeSealPath, "utf8")) as Record<
    string,
    any
  >;
  assert.equal(seal.contract_version, "streamable-static-catalog-seal-v1");
  assert.equal(
    seal.audit_generated_payload_sha256,
    "d07fa04d52303648abf8c926ff8104cc3cb746fe33426846607962c93b66f2ca",
  );
  assert.deepEqual(seal.operations, []);
  assert.deepEqual(seal.runtime_policy, {
    local_catalog_only: true,
    network_access: false,
    remote_data_execution_supported: false,
    credential_material_accepted: false,
  });
  assert.deepEqual(
    {
      line_count: seal.projection.line_count,
      dataset_count: seal.projection.dataset_count,
      access_unit_count: seal.projection.access_unit_count,
      byte_length: seal.projection.byte_length,
      max_line_bytes: seal.projection.max_line_bytes,
    },
    {
      line_count: 12_392,
      dataset_count: 12_392,
      access_unit_count: 15_319,
      byte_length: 12_585_061,
      max_line_bytes: 2_411,
    },
  );
});

test("Busan runtime modules never import or materialize the 20 MB audit JSON", () => {
  const manifestSource = readFileSync(
    resolve(repositoryRoot, "src/source-mcp/manifests/busan.ts"),
    "utf8",
  );
  const adapterSource = readFileSync(
    resolve(repositoryRoot, "src/source-mcp/adapters/busan.ts"),
    "utf8",
  );
  assert.equal(manifestSource.includes("busan-catalog-contracts.json"), false);
  assert.equal(adapterSource.includes("busan-catalog-contracts.json"), false);
  assert.equal(adapterSource.includes("new Map("), false);
  assert.match(manifestSource, /busan-runtime-seal\.json/u);
  assert.match(adapterSource, /scanSealedJsonl/u);

  const script = `
    global.gc();
    const before = process.memoryUsage();
    await import('./src/source-mcp/adapters/busan.ts');
    global.gc();
    const after = process.memoryUsage();
    process.stdout.write(JSON.stringify({
      heap_delta: after.heapUsed - before.heapUsed,
      rss_delta: after.rss - before.rss
    }));
  `;
  const measured = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--expose-gc",
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        script,
      ],
      { cwd: repositoryRoot, encoding: "utf8" },
    ),
  ) as { heap_delta: number; rss_delta: number };
  assert.ok(measured.heap_delta < 24 * 1024 * 1024, JSON.stringify(measured));
  assert.ok(measured.rss_delta < 64 * 1024 * 1024, JSON.stringify(measured));
});

test("Busan exporter is deterministic across repeated full/seal/projection writes", () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "busan-source-contracts-"),
  );
  const outputPath = resolve(temporaryDirectory, "full.json");
  const sealPath = resolve(temporaryDirectory, "seal.json");
  const assetPath = resolve(temporaryDirectory, "busan-data.jsonl");
  try {
    const first = generateBusanCatalogSourceContracts({
      outputPath,
      runtimeSealPath: sealPath,
      runtimeAssetPath: assetPath,
    });
    const firstHashes = [outputPath, sealPath, assetPath].map(fileSha256);
    const second = generateBusanCatalogSourceContracts({
      outputPath,
      runtimeSealPath: sealPath,
      runtimeAssetPath: assetPath,
    });
    const secondHashes = [outputPath, sealPath, assetPath].map(fileSha256);
    assert.deepEqual(second, first);
    assert.deepEqual(secondHashes, firstHashes);
    assert.deepEqual(secondHashes, [
      "7515e28fa03681f8b76cb345be71045e48acd3011069cf90a061699a145b36c4",
      "4b532f12adc46d5ea8a72c6a0ade5e1c91e047b8ea8c40e35e81b585a7e5f4a7",
      "89b44f3f962696d29e6a4fb90dbb332d8d30807c3234f9b3c572ce97d53e9f6a",
    ]);
    assert.equal(readFileSync(assetPath).equals(readFileSync(runtimeAssetPath)), true);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("Busan source contract build fails closed on counts, duplicates, and parents", () => {
  const raw = JSON.parse(
    gunzipSync(readFileSync(stableExportPath)).toString("utf8"),
  ) as Record<string, any>;
  const evidence = expectedBusanCatalogEvidence();

  const originalCount = raw.catalog_dataset_count;
  raw.catalog_dataset_count = originalCount - 1;
  assert.throws(
    () => buildBusanCatalogSourceContracts(raw, evidence),
    /header\/count invariant changed/u,
  );
  raw.catalog_dataset_count = originalCount;

  const originalSecondRecord = raw.records[1];
  raw.records[1] = raw.records[0];
  assert.throws(
    () => buildBusanCatalogSourceContracts(raw, evidence),
    /duplicate Busan record identity/u,
  );
  raw.records[1] = originalSecondRecord;

  const access = raw.records.find(
    (record: Record<string, unknown>) =>
      record.record_type === "BUSAN_ACCESS_UNIT",
  ) as Record<string, any>;
  const originalParent = access.payload.parent_dataset_external_id;
  access.payload.parent_dataset_external_id = "dataset:tampered-parent";
  assert.throws(
    () => buildBusanCatalogSourceContracts(raw, evidence),
    /access identity\/parent\/type invariant changed/u,
  );
  access.payload.parent_dataset_external_id = originalParent;
});

test("legacy source MCP asset copier includes the exact Busan JSONL outside public dist", () => {
  execFileSync(
    process.execPath,
    [
      resolve(repositoryRoot, "scripts/copy-source-mcp-assets.mjs"),
      "--output-root=dist-legacy",
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  const copiedPath = resolve(
    repositoryRoot,
    "dist-legacy/source-mcp/assets/catalogs/busan-data.jsonl",
  );
  assert.equal(readFileSync(copiedPath).equals(readFileSync(runtimeAssetPath)), true);
  assert.equal(
    fileSha256(copiedPath),
    "89b44f3f962696d29e6a4fb90dbb332d8d30807c3234f9b3c572ce97d53e9f6a",
  );
});
