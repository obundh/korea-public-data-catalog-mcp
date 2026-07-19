import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { dataGoKrStandardMembersAdapter } from "../src/source-mcp/adapters/data-go-kr-standard-members.js";
import { SourceMcpError } from "../src/source-mcp/error.js";
import { validateSourceManifest } from "../src/source-mcp/manifest.js";
import {
  dataGoKrStandardMembersManifest,
  standardMembersRuntimeSeal,
} from "../src/source-mcp/manifests/data-go-kr-standard-members.js";
import { SafeOperationClient } from "../src/source-mcp/security.js";
import type { SourceRuntimeContext } from "../src/source-mcp/types.js";

const repositoryRoot = resolve(import.meta.dirname, "..");

function context(
  env: Readonly<Record<string, string | undefined>> = {},
): SourceRuntimeContext {
  return {
    manifest: dataGoKrStandardMembersManifest,
    env,
    async callOperation() {
      throw new Error("standard-members local catalog must not use the network");
    },
  };
}

function sourceError(code: SourceMcpError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof SourceMcpError && error.code === code;
}

test("standard-members manifest is catalog-only and does not overclaim nationwide coverage", () => {
  assert.equal(
    validateSourceManifest(dataGoKrStandardMembersManifest),
    dataGoKrStandardMembersManifest,
  );
  assert.equal(
    dataGoKrStandardMembersManifest.sourceId,
    "data-go-kr-standard-members",
  );
  assert.deepEqual(dataGoKrStandardMembersManifest.allowedHosts, [
    "www.data.go.kr",
  ]);
  assert.deepEqual(dataGoKrStandardMembersManifest.credentials, []);
  assert.deepEqual(dataGoKrStandardMembersManifest.operations, []);
  assert.equal(
    standardMembersRuntimeSeal.coverage.catalog_enumeration_status,
    "CONVERGED",
  );
  assert.equal(
    standardMembersRuntimeSeal.coverage.runtime_status,
    "CATALOG_ONLY",
  );
  assert.equal(
    standardMembersRuntimeSeal.coverage.nationwide_public_data_coverage,
    false,
  );
  assert.equal(
    standardMembersRuntimeSeal.coverage
      .standard_definition_member_list_scope_only,
    true,
  );
  assert.equal(
    standardMembersRuntimeSeal.coverage.executable_remote_operation_count,
    0,
  );
  assert.equal(
    standardMembersRuntimeSeal.coverage.callable_member_file_count,
    0,
  );
});

test("standard-members search covers 300 definitions and searches child provider metadata locally", async () => {
  const secret = "must-not-appear-in-standard-members-output";
  const all = (await dataGoKrStandardMembersAdapter.searchDatasets(
    { cursor: 0, limit: 3, includePackages: true },
    context({ DATA_GO_KR_API_KEY: secret }),
  )) as Record<string, any>;
  assert.equal(all.matched_total, 300);
  assert.equal(all.items.length, 3);
  assert.equal(all.next_cursor, 3);
  assert.equal(all.packages_supported, false);
  assert.equal(all.coverage_scope.definition_count, 300);
  assert.equal(all.coverage_scope.member_relationship_count, 12_434);
  assert.equal(all.coverage_scope.unique_provider_name_count, 497);
  assert.equal(all.coverage_scope.official_reported_global_member_count, 12_433);
  assert.equal(all.coverage_scope.exhaustively_enumerated_member_count, 12_434);
  assert.equal(all.coverage_scope.accepted_global_counter_delta, 1);
  assert.equal(all.coverage_scope.nationwide_public_data_coverage, false);
  assert.equal(all.runtime_policy.file_body_access_supported, false);
  assert.equal(all.runtime_policy.navigation_supported, false);
  assert.deepEqual(all.runtime_policy.operations, []);
  assert.deepEqual(all.runtime_policy.credentials, []);
  assert.equal(JSON.stringify(all).includes(secret), false);

  const definition = (await dataGoKrStandardMembersAdapter.searchDatasets(
    {
      query: "15012890",
      cursor: 0,
      limit: 10,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(definition.matched_total, 1);
  assert.equal(
    definition.items[0].dataset_id,
    "standard-definition:15012890",
  );
  assert.equal(definition.items[0].title, "전국도시공원정보표준데이터");
  assert.equal(definition.items[0].member_file_count, 234);
  assert.equal(definition.items[0].member_files_callable, false);

  const childIdentity = (await dataGoKrStandardMembersAdapter.searchDatasets(
    {
      query: "uddi:01623674-1755-48c9-9e29-a23df62f8d8c",
      cursor: 0,
      limit: 10,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(childIdentity.matched_total, 1);
  assert.equal(
    childIdentity.items[0].dataset_id,
    "standard-definition:15012890",
  );

  const provider = (await dataGoKrStandardMembersAdapter.searchDatasets(
    {
      query: "경상남도 의령군",
      cursor: 0,
      limit: 20,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.ok(provider.matched_total >= 1);
  assert.ok(
    provider.items.some(
      (item: Record<string, any>) =>
        item.dataset_id === "standard-definition:15012890",
    ),
  );

  const zeroMember = (await dataGoKrStandardMembersAdapter.searchDatasets(
    {
      query: "15012892",
      cursor: 0,
      limit: 10,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(zeroMember.matched_total, 1);
  assert.equal(zeroMember.items[0].member_file_count, 0);
  assert.equal(
    zeroMember.items[0].member_count_source,
    "ENUMERATED_HIDDEN_FRAGMENT",
  );
});

test("standard-members details page bounded child landing metadata as explicitly non-callable", async () => {
  const datasetId = "standard-definition:15012890";
  const details = (await dataGoKrStandardMembersAdapter.getDatasetDetails(
    {
      datasetId,
      kind: "dataset",
      cursor: 0,
      limit: 5,
    },
    context({ DATA_GO_KR_API_KEY: "never-return-this-key" }),
  )) as Record<string, any>;
  assert.equal(details.definition.dataset_id, datasetId);
  assert.equal(details.definition.title, "전국도시공원정보표준데이터");
  assert.equal(details.definition.callable, false);
  assert.equal(details.member_file_total, 234);
  assert.equal(details.matched_member_file_total, 234);
  assert.equal(details.member_files.length, 5);
  assert.equal(details.next_member_file_cursor, 5);
  for (const member of details.member_files) {
    assert.equal(member.parent_definition_id, datasetId);
    assert.equal(member.record_type, "STD_MEMBER");
    assert.equal(member.callable, false);
    assert.equal(member.operation_id, null);
    assert.equal(member.operation_arguments, null);
    assert.equal(member.file_body_embedded, false);
    assert.equal(member.file_access_callable, false);
    assert.equal(member.navigation_callable, false);
    assert.equal(
      member.landing_url,
      "https://www.data.go.kr/data/15012890/standard.do",
    );
  }
  assert.deepEqual(details.operations, []);
  assert.deepEqual(details.credentials, []);
  assert.equal(details.coverage_scope.nationwide_public_data_coverage, false);
  assert.equal(JSON.stringify(details).includes("never-return-this-key"), false);

  const filtered = (await dataGoKrStandardMembersAdapter.getDatasetDetails(
    {
      datasetId,
      kind: "dataset",
      fileQuery: "uddi:01623674-1755-48c9-9e29-a23df62f8d8c",
      cursor: 0,
      limit: 5,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(filtered.matched_member_file_total, 1);
  assert.equal(
    filtered.member_files[0].provider_name,
    "경상남도 의령군",
  );

  await assert.rejects(
    () =>
      dataGoKrStandardMembersAdapter.getDatasetDetails(
        {
          datasetId: "standard-definition:99999999",
          kind: "dataset",
          cursor: 0,
          limit: 5,
        },
        context(),
      ),
    sourceError("DATASET_NOT_FOUND"),
  );
  await assert.rejects(
    () =>
      dataGoKrStandardMembersAdapter.getDatasetDetails(
        {
          datasetId,
          kind: "package",
          cursor: 0,
          limit: 5,
        },
        context(),
      ),
    sourceError("INVALID_ARGUMENT"),
  );
});

test("standard-members rejects every remote operation before DNS and fetch", async () => {
  let dnsCount = 0;
  let fetchCount = 0;
  const client = new SafeOperationClient(dataGoKrStandardMembersManifest, {
    env: { DATA_GO_KR_API_KEY: "ignored" },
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
    "download_member_file",
    "open_member_landing",
    "https://www.data.go.kr/data/15012890/standard.do",
  ]) {
    await assert.rejects(
      () => client.call(operationId, {}),
      sourceError("UNKNOWN_OPERATION"),
    );
  }
  assert.equal(dnsCount, 0);
  assert.equal(fetchCount, 0);
});

test("asset copier preserves the standard-members runtime JSONL outside public dist", () => {
  const output = execFileSync(
    process.execPath,
    [
      resolve(repositoryRoot, "scripts/copy-source-mcp-assets.mjs"),
      "--output-root=dist-legacy",
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  assert.equal(JSON.parse(output).copied_to, "dist-legacy/source-mcp/assets");
  const source = readFileSync(
    resolve(
      repositoryRoot,
      "src/source-mcp/assets/catalogs/data-go-kr-standard-members.jsonl",
    ),
  );
  const copied = readFileSync(
    resolve(
      repositoryRoot,
      "dist-legacy/source-mcp/assets/catalogs/data-go-kr-standard-members.jsonl",
    ),
  );
  assert.equal(copied.equals(source), true);
  assert.equal(
    createHash("sha256").update(copied).digest("hex"),
    standardMembersRuntimeSeal.runtime_projection.sha256,
  );
});

test("standard-members import is small and complete scan retains no catalog cache", () => {
  const script = String.raw`
    global.gc();
    const beforeImport = process.memoryUsage().heapUsed;
    const { dataGoKrStandardMembersAdapter } = await import('./src/source-mcp/adapters/data-go-kr-standard-members.ts');
    const { dataGoKrStandardMembersManifest } = await import('./src/source-mcp/manifests/data-go-kr-standard-members.ts');
    global.gc();
    const afterImport = process.memoryUsage().heapUsed;
    const peakBefore = process.resourceUsage().maxRSS;
    const context = {
      manifest: dataGoKrStandardMembersManifest,
      env: {},
      async callOperation() { throw new Error('network'); },
    };
    await dataGoKrStandardMembersAdapter.searchDatasets(
      { cursor: 0, limit: 1, includePackages: false },
      context,
    );
    global.gc();
    process.stdout.write(JSON.stringify({
      import_heap_delta: afterImport - beforeImport,
      scan_retained_heap_delta: process.memoryUsage().heapUsed - afterImport,
      scan_peak_rss_delta_kib: process.resourceUsage().maxRSS - peakBefore,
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
