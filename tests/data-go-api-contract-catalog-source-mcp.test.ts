import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

import {
  dataGoApiContractCatalogAdapter,
} from "../src/source-mcp/adapters/data-go-kr-api-contract-catalog.js";
import { SourceMcpError } from "../src/source-mcp/error.js";
import { validateSourceManifest } from "../src/source-mcp/manifest.js";
import {
  dataGoApiContractCatalogBlockerCodes,
  dataGoApiContractCatalogManifest,
  dataGoApiContractCatalogRuntimeSeal,
} from "../src/source-mcp/manifests/data-go-kr-api-contract-catalog.js";
import { SafeOperationClient } from "../src/source-mcp/security.js";
import type { SourceRuntimeContext } from "../src/source-mcp/types.js";

function context(
  env: Readonly<Record<string, string | undefined>> = {},
): SourceRuntimeContext {
  return {
    manifest: dataGoApiContractCatalogManifest,
    env,
    async callOperation() {
      throw new Error(
        "The local data.go.kr contract catalog must never call a network operation",
      );
    },
  };
}

function sourceError(code: SourceMcpError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof SourceMcpError && error.code === code;
}

test("data.go.kr contract catalog manifest has no credentials or remote operations", () => {
  assert.equal(
    validateSourceManifest(dataGoApiContractCatalogManifest),
    dataGoApiContractCatalogManifest,
  );
  assert.equal(
    dataGoApiContractCatalogManifest.sourceId,
    "data-go-kr-api-contracts",
  );
  assert.equal(
    dataGoApiContractCatalogRuntimeSeal.official_source_id,
    dataGoApiContractCatalogManifest.sourceId,
  );
  assert.deepEqual(dataGoApiContractCatalogManifest.allowedHosts, [
    "www.data.go.kr",
  ]);
  assert.deepEqual(dataGoApiContractCatalogManifest.credentials, []);
  assert.deepEqual(dataGoApiContractCatalogManifest.operations, []);
  assert.equal(
    dataGoApiContractCatalogRuntimeSeal.convergence.verdict,
    "CONVERGED",
  );
  assert.equal(
    dataGoApiContractCatalogRuntimeSeal.convergence.nationwide_complete,
    false,
  );
  assert.deepEqual(
    dataGoApiContractCatalogRuntimeSeal.convergence.selected_runs.map(
      (run) => run.status,
    ),
    ["PARTIAL", "PARTIAL"],
  );
  assert.deepEqual(
    dataGoApiContractCatalogRuntimeSeal.runtime_policy.blocker_codes,
    [...dataGoApiContractCatalogBlockerCodes],
  );
});

test("local search validates and covers all 12,061 API parents", async () => {
  const secret = "must-not-appear-in-local-contract-output";
  const all = (await dataGoApiContractCatalogAdapter.searchDatasets(
    { cursor: 0, limit: 3, includePackages: true },
    context({ DATA_GO_KR_API_KEY: secret }),
  )) as Record<string, any>;
  assert.equal(all.matched_total, 12_061);
  assert.equal(all.items.length, 3);
  assert.equal(all.next_cursor, 3);
  assert.equal(all.packages_supported, false);
  assert.equal(all.coverage_scope.parent_kind_counts.CONTRACT, 7_134);
  assert.equal(all.coverage_scope.parent_kind_counts.LINK, 4_776);
  assert.equal(all.coverage_scope.parent_kind_counts.BLOCKER, 151);
  assert.equal(all.coverage_scope.operation_count, 12_184);
  assert.equal(all.coverage_scope.complete_operation_count, 12_087);
  assert.equal(all.coverage_scope.incomplete_operation_count, 97);
  assert.deepEqual(
    all.coverage_scope.operation_preservation_mode_counts,
    {
      NONE: 12_061,
      PARTIAL_API_EVIDENCE: 87,
      DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION: 36,
    },
  );
  assert.equal(all.convergence_scope.verdict, "CONVERGED");
  assert.equal(all.convergence_scope.nationwide_complete, false);
  assert.deepEqual(all.convergence_scope.selected_run_statuses, [
    "PARTIAL",
    "PARTIAL",
  ]);
  assert.deepEqual(all.runtime_policy.credentials, []);
  assert.deepEqual(all.runtime_policy.operations, []);
  assert.equal(all.runtime_policy.all_api_datasets_callable, false);
  assert.equal(all.runtime_policy.all_operation_summaries_callable, false);
  assert.equal(JSON.stringify(all).includes(secret), false);

  const exact = (await dataGoApiContractCatalogAdapter.searchDatasets(
    {
      query: "3033573",
      cursor: 0,
      limit: 20,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(exact.matched_total, 1);
  assert.equal(exact.items[0].dataset_id, "api:3033573");
  assert.equal(exact.items[0].parent_kind, "CONTRACT");
  assert.equal(exact.items[0].contract_mode, "LEGACY_OPERATION_FRAGMENTS");
  assert.equal(exact.items[0].callable, false);
  assert.deepEqual(exact.items[0].operation_ids, []);

  const blockers = (await dataGoApiContractCatalogAdapter.searchDatasets(
    {
      query: "nonterminal",
      cursor: 0,
      limit: 5,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(blockers.matched_total, 151);
  assert.ok(
    blockers.items.every(
      (item: Record<string, any>) =>
        item.parent_kind === "BLOCKER" && item.terminal_state === false,
    ),
  );

  const byMode = (await dataGoApiContractCatalogAdapter.searchDatasets(
    {
      query: "inline swagger",
      cursor: 0,
      limit: 5,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.ok(byMode.matched_total >= 4_291);
  assert.ok(
    byMode.items.every(
      (item: Record<string, any>) =>
        item.contract_mode === "INLINE_SWAGGER" ||
        item.discovered_mode === "INLINE_SWAGGER",
    ),
  );

  const byProvider = (await dataGoApiContractCatalogAdapter.searchDatasets(
    {
      query: "부산교통공사",
      cursor: 0,
      limit: 5,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.ok(byProvider.matched_total >= 1);
  assert.ok(
    byProvider.items.every(
      (item: Record<string, any>) => item.provider_name === "부산교통공사",
    ),
  );
});

test("details expose schema summaries as explicitly non-callable", async () => {
  const details = (await dataGoApiContractCatalogAdapter.getDatasetDetails(
    {
      datasetId: "api:3033573",
      kind: "dataset",
      cursor: 0,
      limit: 20,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(details.dataset_id, "api:3033573");
  assert.equal(details.operation_matched_total, 1);
  assert.equal(details.operation_next_cursor, null);
  assert.equal(details.callable, false);
  assert.deepEqual(details.operation_ids, []);
  const operation = details.operation_schema_summaries[0];
  assert.equal(
    operation.source_operation_external_id,
    "api:3033573:legacy:18783",
  );
  assert.equal(operation.request_field_count, 6);
  assert.ok(operation.request_field_names.includes("ServiceKey"));
  assert.equal(operation.response_field_count, 19);
  assert.equal(operation.contract_complete, true);
  assert.equal(operation.api_contract_terminal, true);
  assert.equal(operation.callable, false);
  assert.equal(operation.runtime_operation_id, null);
  assert.deepEqual(operation.blocker_codes, [
    ...dataGoApiContractCatalogBlockerCodes,
  ]);

  const filtered = (await dataGoApiContractCatalogAdapter.getDatasetDetails(
    {
      datasetId: "api:3033573",
      kind: "dataset",
      fileQuery: "servicekey",
      cursor: 0,
      limit: 1,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(filtered.operation_matched_total, 1);
  assert.equal(filtered.operation_schema_summaries.length, 1);
  assert.deepEqual(filtered.runtime_policy.operations, []);
  assert.deepEqual(filtered.runtime_policy.credentials, []);
  assert.match(filtered.caveat, /not nationwide completeness/u);
});

test("blocker details preserve all 151 blockers and attached partial evidence", async () => {
  const details = (await dataGoApiContractCatalogAdapter.getDatasetDetails(
    {
      datasetId: "api:15000021",
      kind: "dataset",
      cursor: 0,
      limit: 20,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(details.parent_kind, "BLOCKER");
  assert.equal(details.terminal_state, false);
  assert.equal(details.contract_mode, null);
  assert.equal(details.discovered_mode, "LEGACY_OPERATION_FRAGMENTS");
  assert.equal(details.blocker.state, "UPSTREAM_MISSING");
  assert.equal(details.blocker.blocking_for_complete, true);
  assert.equal(details.attached_operation_count, 3);
  assert.equal(details.operation_matched_total, 3);
  for (const operation of details.operation_schema_summaries) {
    assert.equal(operation.api_contract_terminal, false);
    assert.equal(operation.preservation_mode, "PARTIAL_API_EVIDENCE");
    assert.equal(operation.callable, false);
    assert.equal(operation.runtime_operation_id, null);
  }

  const noOperationBlocker =
    (await dataGoApiContractCatalogAdapter.getDatasetDetails(
      {
        datasetId: "api:15108532",
        kind: "dataset",
        cursor: 0,
        limit: 20,
      },
      context(),
    )) as Record<string, any>;
  assert.equal(noOperationBlocker.parent_kind, "BLOCKER");
  assert.equal(noOperationBlocker.discovered_mode, "UNKNOWN");
  assert.equal(noOperationBlocker.operation_matched_total, 0);
});

test("details reject unsupported kinds, malformed IDs, and absent IDs", async () => {
  await assert.rejects(
    () =>
      dataGoApiContractCatalogAdapter.getDatasetDetails(
        {
          datasetId: "api:3033573",
          kind: "package",
          cursor: 0,
          limit: 20,
        },
        context(),
      ),
    sourceError("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () =>
      dataGoApiContractCatalogAdapter.getDatasetDetails(
        {
          datasetId: "3033573",
          kind: "dataset",
          cursor: 0,
          limit: 20,
        },
        context(),
      ),
    sourceError("INVALID_ARGUMENT"),
  );
  await assert.rejects(
    () =>
      dataGoApiContractCatalogAdapter.getDatasetDetails(
        {
          datasetId: "api:999999999999999999",
          kind: "dataset",
          cursor: 0,
          limit: 20,
        },
        context(),
      ),
    sourceError("DATASET_NOT_FOUND"),
  );
});

test("every call_api identifier fails before DNS or fetch", async () => {
  let dnsCount = 0;
  let fetchCount = 0;
  const client = new SafeOperationClient(dataGoApiContractCatalogManifest, {
    env: { DATA_GO_KR_API_KEY: "ignored-key" },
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
    "api:3033573:legacy:18783",
    "call-public-api",
    "https://www.data.go.kr",
  ]) {
    await assert.rejects(
      () => client.call(operationId, {}),
      sourceError("UNKNOWN_OPERATION"),
    );
  }
  assert.equal(dnsCount, 0);
  assert.equal(fetchCount, 0);
});

test("cold import and full streaming validation retain bounded memory", () => {
  const script = `
    if (typeof global.gc !== "function") throw new Error("gc unavailable");
    global.gc();
    const before = process.memoryUsage();
    const { dataGoApiContractCatalogAdapter: adapter } = await import(
      "./src/source-mcp/adapters/data-go-kr-api-contract-catalog.ts"
    );
    global.gc();
    const imported = process.memoryUsage();
    let peakHeap = imported.heapUsed;
    let peakRss = imported.rss;
    const timer = setInterval(() => {
      const sample = process.memoryUsage();
      peakHeap = Math.max(peakHeap, sample.heapUsed);
      peakRss = Math.max(peakRss, sample.rss);
    }, 1);
    const result = await adapter.searchDatasets(
      { cursor: 0, limit: 1, includePackages: false },
      {},
    );
    clearInterval(timer);
    const finalSample = process.memoryUsage();
    peakHeap = Math.max(peakHeap, finalSample.heapUsed);
    peakRss = Math.max(peakRss, finalSample.rss);
    global.gc();
    const retained = process.memoryUsage();
    process.stdout.write(JSON.stringify({
      matched: result.matched_total,
      import_heap_delta: imported.heapUsed - before.heapUsed,
      import_rss_delta: imported.rss - before.rss,
      scan_peak_heap_delta: peakHeap - imported.heapUsed,
      scan_peak_rss_delta: peakRss - imported.rss,
      retained_heap_delta: retained.heapUsed - imported.heapUsed,
      retained_rss_delta: retained.rss - imported.rss,
    }));
  `;
  const output = execFileSync(
    process.execPath,
    [
      "--expose-gc",
      "--disable-warning=ExperimentalWarning",
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      script,
    ],
    { cwd: process.cwd(), encoding: "utf8", timeout: 120_000 },
  );
  const memory = JSON.parse(output) as Record<string, number>;
  assert.equal(memory.matched, 12_061);
  assert.ok(memory.import_heap_delta < 12 * 1024 * 1024, memory);
  assert.ok(memory.import_rss_delta < 40 * 1024 * 1024, memory);
  assert.ok(memory.scan_peak_heap_delta < 48 * 1024 * 1024, memory);
  assert.ok(memory.scan_peak_rss_delta < 96 * 1024 * 1024, memory);
  assert.ok(memory.retained_heap_delta < 8 * 1024 * 1024, memory);
  assert.ok(memory.retained_rss_delta < 48 * 1024 * 1024, memory);
});
