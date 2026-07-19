import assert from "node:assert/strict";
import test from "node:test";

import { seoulOpenDataAdapter } from "../src/source-mcp/adapters/seoul-open-data.js";
import { SourceMcpError } from "../src/source-mcp/error.js";
import { validateSourceManifest } from "../src/source-mcp/manifest.js";
import {
  seoulOpenDataBlockerCodes,
  seoulOpenDataManifest,
  seoulOpenDataRuntimeSeal,
} from "../src/source-mcp/manifests/seoul-open-data.js";
import { SafeOperationClient } from "../src/source-mcp/security.js";
import type { SourceRuntimeContext } from "../src/source-mcp/types.js";

function context(
  env: Readonly<Record<string, string | undefined>> = {},
): SourceRuntimeContext {
  return {
    manifest: seoulOpenDataManifest,
    env,
    async callOperation() {
      throw new Error("Seoul local catalog methods must never call a network operation");
    },
  };
}

function sourceError(code: SourceMcpError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof SourceMcpError && error.code === code;
}

test("Seoul manifest is catalog-only with zero credentials and zero operations", () => {
  assert.equal(validateSourceManifest(seoulOpenDataManifest), seoulOpenDataManifest);
  assert.equal(seoulOpenDataManifest.sourceId, "seoul-open-data");
  assert.equal(
    seoulOpenDataManifest.officialGuideUrl,
    "https://data.seoul.go.kr/dataList/OA-2250/A/1/datasetView.do",
  );
  assert.deepEqual(seoulOpenDataManifest.allowedHosts, ["data.seoul.go.kr"]);
  assert.deepEqual(seoulOpenDataManifest.credentials, []);
  assert.deepEqual(seoulOpenDataManifest.operations, []);
  assert.equal(
    seoulOpenDataManifest.allowedHosts.includes("openapi.seoul.go.kr"),
    false,
  );
  assert.deepEqual(seoulOpenDataRuntimeSeal.runtime_policy.blocker_codes, [
    "UNSAFE_HTTP_8088_TRANSPORT",
    "MISSING_EXACT_SERVICE_CONTRACTS",
    "NO_DATA_VALUE_SUCCESS_FIXTURES",
    "AUTHENTICATED_CATALOG_API_NOT_FULL",
  ]);
});

test("Seoul local search covers all 8,257 datasets without a key or network", async () => {
  const secret = "must-not-appear-in-seoul-local-output";
  const all = (await seoulOpenDataAdapter.searchDatasets(
    { cursor: 0, limit: 3, includePackages: true },
    context({ SEOUL_OPEN_DATA_API_KEY: secret }),
  )) as Record<string, any>;
  assert.equal(all.matched_total, 8_257);
  assert.equal(all.items.length, 3);
  assert.equal(all.next_cursor, 3);
  assert.equal(all.packages_supported, false);
  assert.equal(all.coverage_scope.local_catalog_status, "RECONCILED_LOCAL_CATALOG");
  assert.equal(all.coverage_scope.dataset_count, 8_257);
  assert.equal(all.coverage_scope.access_unit_count, 16_554);
  assert.equal(all.coverage_scope.catalog_ui_full, true);
  assert.equal(all.coverage_scope.catalog_sheet_full, true);
  assert.equal(all.coverage_scope.catalog_api_full, false);
  assert.equal(all.runtime_policy.all_access_units_callable, false);
  assert.equal(all.runtime_policy.data_value_access_supported, false);
  assert.equal(all.runtime_policy.network_used_for_local_catalog_tools, false);
  assert.deepEqual(all.runtime_policy.credentials, []);
  assert.deepEqual(all.runtime_policy.operations, []);
  assert.equal(JSON.stringify(all).includes(secret), false);

  const exact = (await seoulOpenDataAdapter.searchDatasets(
    {
      query: "DT201003A010006",
      cursor: 0,
      limit: 20,
      includePackages: false,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(exact.matched_total, 1);
  assert.equal(exact.items[0].dataset_id, "DT201003A010006");
  assert.equal(exact.items[0].title, "서울시 등록인구(연령별/동별) 통계");
  assert.equal(exact.items[0].access_unit_count, 2);
  assert.deepEqual(exact.items[0].access_types, ["CHART", "SHEET"]);
  assert.equal(exact.items[0].data_values_callable, false);
  assert.deepEqual(exact.items[0].operation_ids, []);
});

test("Seoul details page all official access metadata as explicitly non-callable", async () => {
  const details = (await seoulOpenDataAdapter.getDatasetDetails(
    {
      datasetId: "DT201003A010006",
      kind: "dataset",
      cursor: 0,
      limit: 20,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(details.dataset_id, "DT201003A010006");
  assert.equal(details.access_matched_total, 2);
  assert.equal(details.access_next_cursor, null);
  assert.deepEqual(
    details.access_units.map((access: Record<string, any>) => access.access_type),
    ["CHART", "SHEET"],
  );
  for (const access of details.access_units) {
    assert.equal(access.parent_dataset_id, details.dataset_id);
    assert.equal(access.callable, false);
    assert.equal(access.operation_id, null);
    assert.deepEqual(access.blocker_codes, [...seoulOpenDataBlockerCodes]);
    assert.equal(
      new URL(access.landing_url).origin,
      "https://data.seoul.go.kr",
    );
  }
  assert.equal(details.credential_required_for_local_catalog, false);
  assert.equal(details.credential_values_returned, false);
  assert.deepEqual(details.runtime_policy.credentials, []);
  assert.deepEqual(details.runtime_policy.operations, []);

  const filtered = (await seoulOpenDataAdapter.getDatasetDetails(
    {
      datasetId: "DT201003A010006",
      kind: "dataset",
      fileQuery: "chart",
      cursor: 0,
      limit: 1,
    },
    context(),
  )) as Record<string, any>;
  assert.equal(filtered.access_matched_total, 1);
  assert.equal(filtered.access_units[0].access_type, "CHART");

  await assert.rejects(
    () =>
      seoulOpenDataAdapter.getDatasetDetails(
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
      seoulOpenDataAdapter.getDatasetDetails(
        {
          datasetId: "DT201003A010006",
          kind: "package",
          cursor: 0,
          limit: 20,
        },
        context(),
      ),
    sourceError("INVALID_ARGUMENT"),
  );
});

test("every call_api identifier fails before DNS or fetch", async () => {
  let dnsCount = 0;
  let fetchCount = 0;
  const client = new SafeOperationClient(seoulOpenDataManifest, {
    env: { SEOUL_OPEN_DATA_API_KEY: "ignored-upstream-key" },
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
    "SearchOpenDataServiceList",
    "query_data",
    "http://openapi.seoul.go.kr:8088",
  ]) {
    await assert.rejects(
      () => client.call(operationId, {}),
      sourceError("UNKNOWN_OPERATION"),
    );
  }
  assert.equal(dnsCount, 0);
  assert.equal(fetchCount, 0);
});
