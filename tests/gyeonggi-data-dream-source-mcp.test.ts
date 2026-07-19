import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

import { gyeonggiDataDreamAdapter } from "../src/source-mcp/adapters/gyeonggi-data-dream.js";
import { SourceMcpError } from "../src/source-mcp/error.js";
import { validateSourceManifest } from "../src/source-mcp/manifest.js";
import {
  gyeonggiDataDreamManifest,
  gyeonggiDataDreamRuntimeSeal,
} from "../src/source-mcp/manifests/gyeonggi-data-dream.js";
import { SafeOperationClient } from "../src/source-mcp/security.js";
import type { SourceRuntimeContext } from "../src/source-mcp/types.js";

const repositoryRoot = new URL("..", import.meta.url);

function context(
  env: Readonly<Record<string, string | undefined>> = {},
): SourceRuntimeContext {
  return {
    manifest: gyeonggiDataDreamManifest,
    env,
    async callOperation() {
      throw new Error(
        "Gyeonggi local catalog methods must never call a network operation",
      );
    },
  };
}

function sourceError(code: SourceMcpError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof SourceMcpError && error.code === code;
}

test("Gyeonggi manifest exposes a sealed local catalog and no remote capability", () => {
  assert.equal(
    validateSourceManifest(gyeonggiDataDreamManifest),
    gyeonggiDataDreamManifest,
  );
  assert.equal(gyeonggiDataDreamManifest.sourceId, "gyeonggi-data-dream");
  assert.equal(
    gyeonggiDataDreamManifest.officialGuideUrl,
    "https://data.gg.go.kr/portal/data/dataset/searchDatasetPage.do",
  );
  assert.deepEqual(gyeonggiDataDreamManifest.allowedHosts, ["data.gg.go.kr"]);
  assert.deepEqual(gyeonggiDataDreamManifest.credentials, []);
  assert.deepEqual(gyeonggiDataDreamManifest.operations, []);
  assert.equal(gyeonggiDataDreamRuntimeSeal.coverage.status, "PARTIAL");
  assert.equal(
    gyeonggiDataDreamRuntimeSeal.coverage.exact_catalog_dataset_id_union,
    true,
  );
  assert.equal(
    gyeonggiDataDreamRuntimeSeal.coverage.catalog_dataset_count,
    2_287,
  );
  assert.equal(
    gyeonggiDataDreamRuntimeSeal.coverage.catalog_api_distribution_count,
    2_123,
  );
  assert.equal(
    gyeonggiDataDreamRuntimeSeal.coverage.executable_api_distribution_count,
    0,
  );
  assert.equal(
    gyeonggiDataDreamRuntimeSeal.coverage
      .catalog_coverage_equals_executable_api_coverage,
    false,
  );
  assert.deepEqual(gyeonggiDataDreamRuntimeSeal.runtime_policy.operations, []);
  assert.deepEqual(gyeonggiDataDreamRuntimeSeal.runtime_policy.credentials, []);
  assert.equal(
    gyeonggiDataDreamRuntimeSeal.runtime_policy
      .file_or_download_access_supported,
    false,
  );
});

test("Gyeonggi local search covers all 2,287 datasets without network or credentials", async () => {
  const secret = "must-not-appear-in-gyeonggi-local-output";
  const all = (await gyeonggiDataDreamAdapter.searchDatasets(
    { cursor: 0, limit: 3, includePackages: true },
    context({ GYEONGGI_DATA_API_KEY: secret }),
  )) as Record<string, any>;
  assert.equal(all.matched_total, 2_287);
  assert.equal(all.items.length, 3);
  assert.equal(all.next_cursor, 3);
  assert.equal(all.packages_supported, false);
  assert.equal(all.coverage_scope.status, "PARTIAL");
  assert.equal(all.coverage_scope.catalog_dataset_count, 2_287);
  assert.equal(all.coverage_scope.distribution_relationship_count, 5_684);
  assert.equal(all.coverage_scope.catalog_api_distribution_count, 2_123);
  assert.equal(all.coverage_scope.executable_api_distribution_count, 0);
  assert.equal(
    all.coverage_scope.catalog_coverage_equals_executable_api_coverage,
    false,
  );
  assert.equal(all.runtime_policy.data_value_access_supported, false);
  assert.equal(all.runtime_policy.file_or_download_access_supported, false);
  assert.equal(all.runtime_policy.network_used_for_local_catalog_tools, false);
  assert.deepEqual(all.runtime_policy.operations, []);
  assert.deepEqual(all.runtime_policy.credentials, []);
  assert.equal(JSON.stringify(all).includes(secret), false);

  const exact = (await gyeonggiDataDreamAdapter.searchDatasets(
    {
      query: "00625Y5Q9LP8R6MK64X886314",
      cursor: 0,
      limit: 20,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(exact.matched_total, 1);
  assert.equal(
    exact.items[0].dataset_id,
    "dataset:00625Y5Q9LP8R6MK64X886314",
  );
  assert.equal(exact.items[0].title, "안경업체 현황");
  assert.deepEqual(exact.items[0].access_types, ["API", "MAP", "SHEET"]);
  assert.equal(exact.items[0].distribution_count, 3);
  assert.equal(exact.items[0].data_values_callable, false);
  assert.equal(exact.items[0].files_or_downloads_callable, false);
  assert.deepEqual(exact.items[0].operation_ids, []);

  const multimediaOnly = (await gyeonggiDataDreamAdapter.searchDatasets(
    {
      query: "044QF9UN33C048EIP2H13971442",
      cursor: 0,
      limit: 20,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(multimediaOnly.matched_total, 1);
  assert.equal(multimediaOnly.items[0].in_general_catalog, false);
  assert.equal(multimediaOnly.items[0].in_multimedia_catalog, true);
  assert.deepEqual(multimediaOnly.items[0].access_types, ["MULTIMEDIA"]);
});

test("Gyeonggi details expose exact relationships only as non-callable metadata", async () => {
  const datasetId = "dataset:00625Y5Q9LP8R6MK64X886314";
  const details = (await gyeonggiDataDreamAdapter.getDatasetDetails(
    {
      datasetId,
      kind: "dataset",
      cursor: 0,
      limit: 20,
    },
    context({ GYEONGGI_DATA_API_KEY: "never-return-this-key" }),
  )) as Record<string, any>;
  assert.equal(details.dataset.dataset_id, datasetId);
  assert.equal(details.dataset.callable, false);
  assert.equal(details.dataset.operation_id, null);
  assert.equal(details.distribution_total, 3);
  assert.equal(details.matched_distribution_total, 3);
  assert.deepEqual(
    details.distributions.map(
      (distribution: Record<string, any>) => distribution.access_type,
    ),
    ["API", "MAP", "SHEET"],
  );
  for (const distribution of details.distributions) {
    assert.match(distribution.distribution_id, /^distribution:/u);
    assert.equal(distribution.callable, false);
    assert.equal(distribution.operation_id, null);
    assert.equal(distribution.operation_arguments, null);
    assert.equal(distribution.data_values_callable, false);
    assert.equal(distribution.files_or_downloads_callable, false);
    assert.equal(
      new URL(distribution.landing_url).origin,
      "https://data.gg.go.kr",
    );
  }
  assert.equal(details.distributions[0].access_type, "API");
  assert.equal(details.distributions[0].checklist_status, "BLOCKED_AUTH");
  assert.deepEqual(details.operations, []);
  assert.deepEqual(details.credentials, []);
  assert.equal(details.blockers.live_api_attempted_count, 0);
  assert.equal(details.blockers.live_api_verified_count, 0);
  assert.equal(JSON.stringify(details).includes("never-return-this-key"), false);

  const filtered = (await gyeonggiDataDreamAdapter.getDatasetDetails(
    {
      datasetId,
      kind: "dataset",
      fileQuery: "api",
      cursor: 0,
      limit: 1,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(filtered.matched_distribution_total, 1);
  assert.equal(filtered.distributions[0].access_type, "API");

  await assert.rejects(
    () =>
      gyeonggiDataDreamAdapter.getDatasetDetails(
        {
          datasetId: "dataset:AAAAAAAA",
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
      gyeonggiDataDreamAdapter.getDatasetDetails(
        {
          datasetId,
          kind: "package",
          cursor: 0,
          limit: 20,
        },
        context(),
      ),
    sourceError("INVALID_ARGUMENT"),
  );
});

test("every Gyeonggi call_api identifier fails before DNS or fetch", async () => {
  let dnsCount = 0;
  let fetchCount = 0;
  const client = new SafeOperationClient(gyeonggiDataDreamManifest, {
    env: { GYEONGGI_DATA_API_KEY: "ignored-upstream-key" },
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
    "query_api_distribution",
    "download_file",
    "https://data.gg.go.kr/portal/openapi",
  ]) {
    await assert.rejects(
      () => client.call(operationId, {}),
      sourceError("UNKNOWN_OPERATION"),
    );
  }
  assert.equal(dnsCount, 0);
  assert.equal(fetchCount, 0);
});

test("Gyeonggi adapter import stays small and a complete scan retains no catalog cache", () => {
  const script = String.raw`
    global.gc();
    const beforeImport = process.memoryUsage().heapUsed;
    const { gyeonggiDataDreamAdapter } = await import('./src/source-mcp/adapters/gyeonggi-data-dream.ts');
    const { gyeonggiDataDreamManifest } = await import('./src/source-mcp/manifests/gyeonggi-data-dream.ts');
    global.gc();
    const afterImport = process.memoryUsage().heapUsed;
    const peakBeforeScan = process.resourceUsage().maxRSS;
    const context = {
      manifest: gyeonggiDataDreamManifest,
      env: {},
      async callOperation() { throw new Error('network'); },
    };
    await gyeonggiDataDreamAdapter.searchDatasets(
      { cursor: 0, limit: 1, includePackages: false },
      context,
    );
    global.gc();
    process.stdout.write(JSON.stringify({
      import_heap_delta: process.memoryUsage().heapUsed - beforeImport,
      scan_retained_heap_delta: process.memoryUsage().heapUsed - afterImport,
      scan_peak_rss_delta_kib: process.resourceUsage().maxRSS - peakBeforeScan,
    }));
  `;
  const output = execFileSync(
    process.execPath,
    ["--expose-gc", "--import", "tsx", "--input-type=module", "-e", script],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  const measurement = JSON.parse(output) as {
    import_heap_delta: number;
    scan_retained_heap_delta: number;
    scan_peak_rss_delta_kib: number;
  };
  assert.ok(measurement.import_heap_delta < 4 * 1024 * 1024, output);
  assert.ok(measurement.scan_retained_heap_delta < 4 * 1024 * 1024, output);
  assert.ok(measurement.scan_peak_rss_delta_kib < 64 * 1024, output);
});
