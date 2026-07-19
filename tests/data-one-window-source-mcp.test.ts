import assert from "node:assert/strict";
import {
  closeSync,
  copyFileSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import {
  createDataOneWindowAdapter,
  dataOneWindowAdapter,
} from "../src/source-mcp/adapters/data-one-window.js";
import { SourceMcpError } from "../src/source-mcp/error.js";
import { validateSourceManifest } from "../src/source-mcp/manifest.js";
import {
  dataOneWindowManifest,
  dataOneWindowRuntimeSeal,
} from "../src/source-mcp/manifests/data-one-window.js";
import { SafeOperationClient } from "../src/source-mcp/security.js";
import type { SourceRuntimeContext } from "../src/source-mcp/types.js";
import { repositoryRoot } from "../scripts/inventory/db.js";

const runtimeAssetPath = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/data-one-window.jsonl",
);

function context(): SourceRuntimeContext {
  return {
    manifest: dataOneWindowManifest,
    env: {},
    async callOperation() {
      throw new Error("Data One-window local catalog must never use network");
    },
  };
}

function sourceError(code: SourceMcpError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof SourceMcpError && error.code === code;
}

test("Data One-window manifest is an aggregator-only local catalog with no callable surface", () => {
  assert.equal(validateSourceManifest(dataOneWindowManifest), dataOneWindowManifest);
  assert.equal(dataOneWindowManifest.sourceId, "data-one-window");
  assert.equal(
    dataOneWindowManifest.officialGuideUrl,
    "https://www.data1window.kr/dbSrch/list",
  );
  assert.deepEqual(dataOneWindowManifest.allowedHosts, ["www.data1window.kr"]);
  assert.deepEqual(dataOneWindowManifest.credentials, []);
  assert.deepEqual(dataOneWindowManifest.operations, []);
  assert.deepEqual(dataOneWindowRuntimeSeal.operations, []);
  assert.deepEqual(dataOneWindowRuntimeSeal.credentials, []);
  assert.equal(dataOneWindowRuntimeSeal.source_authority, "AGGREGATOR");
  assert.equal(
    dataOneWindowRuntimeSeal.scope.complete_korean_public_data_claim,
    false,
  );
  assert.equal(dataOneWindowRuntimeSeal.counts.datasets, 133_339);
  assert.equal(dataOneWindowRuntimeSeal.counts.source_parent_relationships, 0);
  assert.deepEqual(dataOneWindowRuntimeSeal.counts.public_private_markers, {
    PUBLIC: 109_299,
    PRIVATE: 0,
    UNSPECIFIED: 24_040,
  });
});

test("Data One-window search streams all rows and exposes exact platform, classification, and conservative markers", async () => {
  const all = (await dataOneWindowAdapter.searchDatasets(
    { cursor: 0, limit: 2, includePackages: true },
    context(),
  )) as Record<string, any>;
  assert.equal(all.matched_total, 133_339);
  assert.equal(all.items.length, 2);
  assert.equal(all.next_cursor, 2);
  assert.equal(all.coverage_scope.source_authority, "AGGREGATOR");
  assert.equal(all.coverage_scope.complete_korean_public_data_claim, false);
  assert.equal(all.coverage_scope.source_parent_relationship_total, 0);
  assert.equal(all.coverage_scope.exposed_operation_total, 0);
  assert.equal(all.public_private_scope.private_count, 0);
  assert.equal(all.public_private_scope.private_inference_performed, false);
  assert.equal(all.items[0].dataset_id, "100143788");
  assert.equal(all.items[0].title, "OCR 데이터(교육)");
  assert.equal(all.items[0].provider_platform.name, "AI-HUB");
  assert.equal(all.items[0].classification.sector_name, "교육과학");
  assert.equal(all.items[0].public_private_marker.value, "UNSPECIFIED");
  assert.equal(all.items[0].official_landing.callable, false);
  assert.equal(all.items[0].official_landing.operation_id, null);
  assert.equal(all.items[0].data_access.callable, false);
  assert.equal(all.items[0].data_access.endpoint_url, null);

  const exact = (await dataOneWindowAdapter.searchDatasets(
    { query: "100143788", cursor: 0, limit: 5, includePackages: false },
    context(),
  )) as Record<string, any>;
  assert.equal(exact.matched_total, 1);
  assert.equal(exact.items[0].dataset_id, "100143788");

  const publicPortal = (await dataOneWindowAdapter.searchDatasets(
    {
      query: "PUBLIC",
      cursor: 0,
      limit: 1,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(publicPortal.matched_total, 109_299);
  assert.equal(publicPortal.items[0].provider_platform.registry_id, "81");
  assert.equal(publicPortal.items[0].public_private_marker.value, "PUBLIC");
  assert.equal(
    publicPortal.items[0].public_private_marker.evidence,
    "EXACT_PLATFORM_REGISTRY_ID_81_PUBLIC_DATA_PORTAL",
  );

  const unspecified = (await dataOneWindowAdapter.searchDatasets(
    { query: "UNSPECIFIED", cursor: 0, limit: 1, includePackages: false },
    context(),
  )) as Record<string, any>;
  assert.equal(unspecified.matched_total, 24_040);
  assert.equal(unspecified.items[0].public_private_marker.value, "UNSPECIFIED");

  const privateResult = (await dataOneWindowAdapter.searchDatasets(
    { query: "PRIVATE", cursor: 0, limit: 1, includePackages: false },
    context(),
  )) as Record<string, any>;
  assert.equal(privateResult.matched_total, 0);
  assert.deepEqual(privateResult.items, []);

  const classification = (await dataOneWindowAdapter.searchDatasets(
    { query: "교육과학", cursor: 0, limit: 1, includePackages: false },
    context(),
  )) as Record<string, any>;
  assert.ok(classification.matched_total > 0);
  assert.equal(
    JSON.stringify(classification.items[0].classification).includes("교육과학"),
    true,
  );
});

test("Data One-window details retain the one-level source hierarchy and derive only noncallable relations", async () => {
  const details = (await dataOneWindowAdapter.getDatasetDetails(
    {
      datasetId: "100143788",
      kind: "dataset",
      cursor: 0,
      limit: 20,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(details.dataset.dataset_id, "100143788");
  assert.equal(details.source_hierarchy.source_record_type, "ONE_WINDOW_DATASET");
  assert.equal(details.source_hierarchy.source_parent_relationship, null);
  assert.equal(details.source_hierarchy.provider_platform_is_nested_metadata, true);
  assert.equal(details.derived_relation_total, 2);
  assert.equal(details.matched_relation_total, 2);
  assert.deepEqual(
    details.relations.map((relation: Record<string, any>) => relation.parent_dataset_id),
    ["100143788", "100143788"],
  );
  assert.deepEqual(
    details.relations.map((relation: Record<string, any>) => relation.callable),
    [false, false],
  );
  assert.deepEqual(details.operations, []);
  assert.deepEqual(details.credentials, []);
  assert.equal(details.external_navigation_supported, false);
  assert.equal(details.remote_data_execution_supported, false);
  assert.equal(details.product_counter_caveat.status, "OPEN");
  assert.equal(details.product_counter_caveat.delta, -1_053);

  const filtered = (await dataOneWindowAdapter.getDatasetDetails(
    {
      datasetId: "100143788",
      kind: "dataset",
      fileQuery: "REMOTE_DATA_CONTRACT_NOT_SEALED",
      cursor: 0,
      limit: 1,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(filtered.matched_relation_total, 1);
  assert.equal(filtered.relations[0].access_id, "data-access:100143788");

  await assert.rejects(
    () =>
      dataOneWindowAdapter.getDatasetDetails(
        { datasetId: "100143788", kind: "package", cursor: 0, limit: 20 },
        context(),
      ),
    sourceError("INVALID_ARGUMENT"),
  );
});

test("Data One-window compact JSONL fails closed on byte drift, missing final LF, and persisted parent fields", async () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "data-one-window-jsonl-drift-"),
  );
  const assetPath = resolve(temporaryDirectory, "data-one-window.jsonl");
  try {
    copyFileSync(runtimeAssetPath, assetPath);
    const descriptor = openSync(assetPath, "r+");
    try {
      const prefix = Buffer.alloc(64 * 1024);
      const bytesRead = readSync(descriptor, prefix, 0, prefix.byteLength, 0);
      const needle = Buffer.from('"100143788"', "utf8");
      const offset = prefix.subarray(0, bytesRead).indexOf(needle);
      assert.ok(offset >= 0);
      writeSync(
        descriptor,
        Buffer.from("9"),
        0,
        1,
        offset + needle.byteLength - 2,
      );
    } finally {
      closeSync(descriptor);
    }
    await assert.rejects(
      () =>
        createDataOneWindowAdapter({ assetUrl: pathToFileURL(assetPath) })
          .searchDatasets(
            { cursor: 0, limit: 1, includePackages: false },
            context(),
          ),
      sourceError("UPSTREAM_RESPONSE_INVALID"),
    );

    copyFileSync(runtimeAssetPath, assetPath);
    truncateSync(assetPath, dataOneWindowRuntimeSeal.projection.byte_length - 1);
    await assert.rejects(
      () =>
        createDataOneWindowAdapter({ assetUrl: pathToFileURL(assetPath) })
          .searchDatasets(
            { cursor: 0, limit: 1, includePackages: false },
            context(),
          ),
      sourceError("UPSTREAM_RESPONSE_INVALID"),
    );

    const prefix = Buffer.alloc(64 * 1024);
    const sourceDescriptor = openSync(runtimeAssetPath, "r");
    let prefixLength: number;
    try {
      prefixLength = readSync(
        sourceDescriptor,
        prefix,
        0,
        prefix.byteLength,
        0,
      );
    } finally {
      closeSync(sourceDescriptor);
    }
    const firstLf = prefix.subarray(0, prefixLength).indexOf(0x0a);
    assert.ok(firstLf > 0);
    const tuple = JSON.parse(prefix.subarray(0, firstLf).toString("utf8"));
    tuple.push({ parent_dataset_id: "tampered-parent" });
    writeFileSync(assetPath, `${JSON.stringify(tuple)}\n`, "utf8");
    await assert.rejects(
      () =>
        createDataOneWindowAdapter({ assetUrl: pathToFileURL(assetPath) })
          .searchDatasets(
            { cursor: 0, limit: 1, includePackages: false },
            context(),
          ),
      sourceError("UPSTREAM_RESPONSE_INVALID"),
    );
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("every Data One-window call_api identifier fails before DNS or fetch", async () => {
  let dnsCount = 0;
  let fetchCount = 0;
  const client = new SafeOperationClient(dataOneWindowManifest, {
    resolveHost: async () => {
      dnsCount += 1;
      return ["93.184.216.34"];
    },
    fetchImpl: async () => {
      fetchCount += 1;
      return new Response("must never happen");
    },
  });
  for (const operationId of [
    "query_data",
    "open_landing",
    "https://www.data1window.kr/dbSrch/detail?id=100143788",
  ]) {
    await assert.rejects(
      () => client.call(operationId, {}),
      sourceError("UNKNOWN_OPERATION"),
    );
  }
  assert.equal(dnsCount, 0);
  assert.equal(fetchCount, 0);
});
