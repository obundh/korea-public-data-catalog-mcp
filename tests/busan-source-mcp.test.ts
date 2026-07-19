import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import {
  busanAdapter,
  createBusanAdapter,
} from "../src/source-mcp/adapters/busan.js";
import { SourceMcpError } from "../src/source-mcp/error.js";
import { validateSourceManifest } from "../src/source-mcp/manifest.js";
import {
  busanManifest,
  busanRuntimeSeal,
} from "../src/source-mcp/manifests/busan.js";
import { SafeOperationClient } from "../src/source-mcp/security.js";
import type { SourceRuntimeContext } from "../src/source-mcp/types.js";
import { repositoryRoot } from "../scripts/inventory/db.js";

const runtimeAssetPath = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/busan-data.jsonl",
);

function context(
  env: Readonly<Record<string, string | undefined>> = {},
): SourceRuntimeContext {
  return {
    manifest: busanManifest,
    env,
    async callOperation() {
      throw new Error("Busan local catalog methods must never call a network operation");
    },
  };
}

function sourceError(code: SourceMcpError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof SourceMcpError && error.code === code;
}

test("Busan manifest exposes a local catalog with zero credentials and operations", () => {
  assert.equal(validateSourceManifest(busanManifest), busanManifest);
  assert.equal(busanManifest.sourceId, "busan-data");
  assert.equal(
    busanManifest.officialGuideUrl,
    "https://data.busan.go.kr/bdip/opendata/dataSet.do",
  );
  assert.deepEqual(busanManifest.allowedHosts, ["data.busan.go.kr"]);
  assert.deepEqual(busanManifest.credentials, []);
  assert.deepEqual(busanManifest.operations, []);
  assert.deepEqual(busanRuntimeSeal.operations, []);
  assert.equal(busanRuntimeSeal.counts.datasets, 12_392);
  assert.equal(busanRuntimeSeal.counts.access_units, 15_319);
  assert.equal(busanRuntimeSeal.remote_operation_contract_audit.exposed_operations, 0);
  assert.equal(busanRuntimeSeal.remote_operation_contract_audit.method_evidenced_rows, 0);
});

test("Busan local search streams all exact dataset/access relationships without a key or network", async () => {
  const secret = "must-not-appear-in-busan-local-output";
  const all = (await busanAdapter.searchDatasets(
    { cursor: 0, limit: 3, includePackages: true },
    context({ DATA_GO_KR_SERVICE_KEY: secret }),
  )) as Record<string, any>;
  assert.equal(all.matched_total, 12_392);
  assert.equal(all.items.length, 3);
  assert.equal(all.next_cursor, 3);
  assert.equal(all.coverage_scope.logical_dataset_total, 12_392);
  assert.equal(all.coverage_scope.access_unit_total, 15_319);
  assert.equal(all.coverage_scope.source_operation_metadata_row_total, 423);
  assert.equal(all.coverage_scope.exposed_operation_total, 0);
  assert.equal(all.coverage_scope.network_used_for_search, false);
  assert.equal(all.coverage_scope.remote_data_execution_supported, false);
  assert.equal(JSON.stringify(all).includes(secret), false);

  const exact = (await busanAdapter.searchDatasets(
    {
      query: "15000522",
      cursor: 0,
      limit: 20,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(exact.matched_total, 1);
  assert.equal(exact.items[0].dataset_id, "15000522");
  assert.equal(exact.items[0].access_unit_count, 2);
  assert.deepEqual(exact.items[0].access_types, ["OPEN_API", "SHEET"]);
  assert.equal(exact.items[0].callable_access_unit_count, 0);
  for (const access of exact.items[0].access_units) {
    assert.equal(access.callable, false);
    assert.equal(access.operation_id, null);
    assert.equal(access.blocker.code, "REMOTE_ACCESS_CONTRACT_NOT_SEALED");
  }

  const blocked = (await busanAdapter.searchDatasets(
    {
      query: "BLOCKED_AUTH",
      cursor: 0,
      limit: 2,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(blocked.matched_total, 282);
  assert.equal(blocked.items.length, 2);
});

test("Busan details retain exact aliases/access parents and reject absent or package IDs", async () => {
  const details = (await busanAdapter.getDatasetDetails(
    {
      datasetId: "15000522",
      kind: "dataset",
      cursor: 0,
      limit: 20,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(details.dataset.dataset_id, "15000522");
  assert.equal(details.dataset.source_external_id, "dataset:15000522");
  assert.equal(details.access_unit_total, 2);
  assert.equal(details.matched_access_unit_total, 2);
  assert.deepEqual(
    details.access_units.map((access: Record<string, any>) => access.access_id),
    ["access:15000522:A", "access:15000522:S"],
  );
  assert.equal(details.dataset.data_go_kr_alias.public_data_id, "15000522");
  assert.equal(details.dataset.data_go_kr_alias.exact_inventory_aliases.length, 2);
  assert.deepEqual(details.operations, []);
  assert.equal(details.remote_data_execution_supported, false);
  assert.equal(details.credential_material_accepted, false);

  const filtered = (await busanAdapter.getDatasetDetails(
    {
      datasetId: "15000522",
      kind: "dataset",
      fileQuery: "OPEN_API",
      cursor: 0,
      limit: 1,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(filtered.matched_access_unit_total, 1);
  assert.equal(filtered.access_units[0].access_type, "OPEN_API");

  await assert.rejects(
    () =>
      busanAdapter.getDatasetDetails(
        {
          datasetId: "DOES_NOT_EXIST",
          kind: "dataset",
          cursor: 0,
          limit: 20,
        },
        context(),
      ),
    sourceError("DATASET_NOT_FOUND"),
  );
  await assert.rejects(
    () =>
      busanAdapter.getDatasetDetails(
        {
          datasetId: "15000522",
          kind: "package",
          cursor: 0,
          limit: 20,
        },
        context(),
      ),
    sourceError("INVALID_ARGUMENT"),
  );
});

test("Busan JSONL hash, final LF, and source parent mutations all fail closed", async () => {
  const temporaryDirectory = mkdtempSync(resolve(tmpdir(), "busan-jsonl-drift-"));
  const assetPath = resolve(temporaryDirectory, "busan-data.jsonl");
  const official = readFileSync(runtimeAssetPath);
  try {
    const contentDrift = Buffer.from(official);
    const countNeedle = Buffer.from('"download_count":569', "utf8");
    const countOffset = contentDrift.indexOf(countNeedle);
    assert.ok(countOffset >= 0);
    contentDrift[countOffset + countNeedle.length - 1] = "8".charCodeAt(0);
    writeFileSync(assetPath, contentDrift);
    const contentAdapter = createBusanAdapter({
      assetUrl: pathToFileURL(assetPath),
    });
    await assert.rejects(
      () =>
        contentAdapter.searchDatasets(
          { cursor: 0, limit: 1, includePackages: false },
          context(),
        ),
      sourceError("UPSTREAM_RESPONSE_INVALID"),
    );

    writeFileSync(assetPath, official.subarray(0, official.length - 1));
    const noFinalLfAdapter = createBusanAdapter({
      assetUrl: pathToFileURL(assetPath),
    });
    await assert.rejects(
      () =>
        noFinalLfAdapter.searchDatasets(
          { cursor: 0, limit: 1, includePackages: false },
          context(),
        ),
      sourceError("UPSTREAM_RESPONSE_INVALID"),
    );

    const parentDrift = Buffer.from(official);
    const parentNeedle = Buffer.from(
      '"source_external_id":"dataset:15000522"',
      "utf8",
    );
    const parentOffset = parentDrift.indexOf(parentNeedle);
    assert.ok(parentOffset >= 0);
    parentDrift[parentOffset + parentNeedle.length - 2] = "3".charCodeAt(0);
    writeFileSync(assetPath, parentDrift);
    const parentAdapter = createBusanAdapter({
      assetUrl: pathToFileURL(assetPath),
    });
    await assert.rejects(
      () =>
        parentAdapter.searchDatasets(
          { cursor: 0, limit: 1, includePackages: false },
          context(),
        ),
      sourceError("UPSTREAM_RESPONSE_INVALID"),
    );
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("every Busan call_api identifier fails before DNS or fetch", async () => {
  let dnsCount = 0;
  let fetchCount = 0;
  const client = new SafeOperationClient(busanManifest, {
    env: { DATA_GO_KR_SERVICE_KEY: "ignored-shared-key" },
    resolveHost: async () => {
      dnsCount += 1;
      return ["93.184.216.34"];
    },
    fetchImpl: async () => {
      fetchCount += 1;
      return new Response("should never happen");
    },
  });
  for (const operationId of [
    "query_data",
    "download_file",
    "https://data.busan.go.kr/bdip/openApiUses.do",
  ]) {
    await assert.rejects(
      () => client.call(operationId, {}),
      sourceError("UNKNOWN_OPERATION"),
    );
  }
  assert.equal(dnsCount, 0);
  assert.equal(fetchCount, 0);
});
