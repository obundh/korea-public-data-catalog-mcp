import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { SourceMcpError } from "../src/source-mcp/error.js";
import { validateSourceManifest } from "../src/source-mcp/manifest.js";
import {
  vworldContracts,
  vworldManifest,
} from "../src/source-mcp/manifests/vworld.js";
import { createSourceServer } from "../src/source-mcp/runtime.js";
import { buildOperationUrl } from "../src/source-mcp/security.js";
import type { SourceRuntimeDependencies } from "../src/source-mcp/types.js";

const PUBLIC_DNS = async () => ["93.184.216.34"];

function requestUrl(input: string | URL | Request): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json;charset=UTF-8" },
  });
}

function jsonSha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function withClient(
  dependencies: SourceRuntimeDependencies,
  callback: (client: Client) => Promise<void>,
): Promise<void> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const { server } = createSourceServer("vworld", dependencies);
  const client = new Client({ name: "vworld-source-test", version: "0.1.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await callback(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function structured<T>(result: { structuredContent?: unknown }): T {
  assert.ok(result.structuredContent);
  return result.structuredContent as T;
}

function errorCode(result: {
  structuredContent?: unknown;
}): string | undefined {
  return structured<{ error?: { code?: string } }>(result).error?.code;
}

test("VWorld manifest exposes only the four no-key read-only catalog modes", () => {
  assert.equal(validateSourceManifest(vworldManifest), vworldManifest);
  assert.equal(
    vworldManifest.officialGuideUrl,
    "https://www.vworld.kr/dev/v4dv_catalogguide_s001.do",
  );
  assert.deepEqual(vworldManifest.allowedHosts, ["api.vworld.kr"]);
  assert.deepEqual(vworldManifest.credentials, []);
  assert.deepEqual(
    vworldManifest.operations.map((operation) => ({
      id: operation.id,
      host: operation.hostname,
      path: operation.pathTemplate,
      method: operation.method,
      risk: operation.risk,
      credential: operation.credentialId,
    })),
    [
      {
        id: "list_download_classes",
        host: "api.vworld.kr",
        path: "/ned/dtmk/getGidList.do",
        method: "GET",
        risk: "read",
        credential: null,
      },
      {
        id: "list_download_datasets",
        host: "api.vworld.kr",
        path: "/ned/dtmk/getGidDsList.do",
        method: "GET",
        risk: "read",
        credential: null,
      },
      {
        id: "list_download_resources_by_dataset_id",
        host: "api.vworld.kr",
        path: "/ned/dtmk/getDatasetList.do",
        method: "GET",
        risk: "read",
        credential: null,
      },
      {
        id: "search_download_resources_by_name",
        host: "api.vworld.kr",
        path: "/ned/dtmk/getDatasetList.do",
        method: "GET",
        risk: "read",
        credential: null,
      },
    ],
  );
  assert.ok(
    vworldManifest.operations.every(
      (operation) =>
        operation.acceptedStatusCodes.length === 1 &&
        operation.acceptedStatusCodes[0] === 200 &&
        operation.maxResponseBytes === 2 * 1024 * 1024,
    ),
  );
});

test("VWorld URL construction fixes the official host and exact documented query names", () => {
  const operation = (id: string) => {
    const found = vworldManifest.operations.find((item) => item.id === id);
    assert.ok(found);
    return found;
  };

  const classes = buildOperationUrl(
    vworldManifest,
    operation("list_download_classes"),
    { format: "json" },
  );
  assert.equal(
    classes.toString(),
    "https://api.vworld.kr/ned/dtmk/getGidList.do?format=json",
  );

  const datasets = buildOperationUrl(
    vworldManifest,
    operation("list_download_datasets"),
    { gid_cd: "01", page_no: 2, num_of_rows: 1000, format: "xml" },
  );
  assert.equal(datasets.origin, "https://api.vworld.kr");
  assert.equal(datasets.pathname, "/ned/dtmk/getGidDsList.do");
  assert.deepEqual(Object.fromEntries(datasets.searchParams), {
    gid_cd: "01",
    pageNo: "2",
    numOfRows: "1000",
    format: "xml",
  });

  const resources = buildOperationUrl(
    vworldManifest,
    operation("list_download_resources_by_dataset_id"),
    { gid_cd: "01", ds_id: "30052", page_no: 1, num_of_rows: 10 },
  );
  assert.deepEqual(Object.fromEntries(resources.searchParams), {
    gid_cd: "01",
    ds_id: "30052",
    pageNo: "1",
    numOfRows: "10",
  });

  const search = buildOperationUrl(
    vworldManifest,
    operation("search_download_resources_by_name"),
    { ds_nm: "연속지적도", format: "json" },
  );
  assert.deepEqual(Object.fromEntries(search.searchParams), {
    ds_nm: "연속지적도",
    format: "json",
  });

  for (const callback of [
    () =>
      buildOperationUrl(vworldManifest, operation("list_download_datasets"), {
        gid_cd: "17",
      }),
    () =>
      buildOperationUrl(vworldManifest, operation("list_download_datasets"), {
        gid_cd: "01",
        num_of_rows: 1001,
      }),
    () =>
      buildOperationUrl(
        vworldManifest,
        operation("search_download_resources_by_name"),
        { ds_nm: "unsafe\nname" },
      ),
    () =>
      buildOperationUrl(vworldManifest, operation("list_download_classes"), {
        url: "http://169.254.169.254/latest/meta-data",
      }),
  ]) {
    assert.throws(
      callback,
      (error) =>
        error instanceof SourceMcpError && error.code === "INVALID_ARGUMENT",
    );
  }
});

test("generated VWorld catalog is exact, duplicate-free, and marks all 79 DT datasets non-callable", () => {
  assert.equal(
    vworldContracts.generated_payload_sha256,
    "de3b8880dc53495e523891a9fe180d8d91be681f55631925ca90b4f93fbb144d",
  );
  assert.deepEqual(vworldContracts.provenance, {
    run_id: "vworld-official-manifests-20260718224718013",
    preceding_same_version_run_id:
      "vworld-official-manifests-20260718224438251",
    epoch_id: "kr-public-data-2026-07-18",
    collector_version: "vworld-hierarchical-census-v2",
    parser_version: "vworld-html-xml-strict-v2",
    source_artifact_aggregate_sha256:
      "dbd7e13bef748eca164bf85e4a7e47ba968d43b9da46b4e511b72687b8cd5045",
    preceding_source_artifact_aggregate_sha256:
      "7ee1de6ffed35654d0e8de0fe580942f6c3af870c953a88a90e9d4c9aa99cb45",
    run_report_sha256:
      "93af6737bc253a84fe7db432dcdc7f58d10b9c61824ab68ab976651726273779",
    preceding_run_report_sha256:
      "6fce5b18995f6d87808c52498736479cb6f8cbdead50f98a6ffac82cf5411a82",
    raw_artifact_occurrence_count: 2694,
    raw_artifact_identity_sha256:
      "9a3a2befa4a20cfc8326d439aee7ed4d900a6755e6d7b58b4743e05dd8e44a86",
    preceding_changed_observation_count: 3,
    source_observation_aggregate_sha256:
      "dda35cc17485bbfe854438e4c62ccdaba1995232bbaf4d1a3551580ad69f655a",
    catalog_guide_artifact_sha256:
      "46af1a03067df89f42d8d1e65f9275d7ea22db8d02847537fd7f841cd6c7529d",
  });
  assert.deepEqual(vworldContracts.counts, {
    census_observations: 144357,
    endpoints: 3,
    operation_modes: 4,
    classifications: 16,
    datasets: 737,
    public_api_exposed_datasets: 658,
    public_api_unexposed_dt_datasets: 79,
    resource_observations: 142506,
    service_codes: { DT: 79, MK: 630, NA: 28 },
  });
  // These hashes are the pre-v2 semantic baseline. Their exact equality proves
  // that the regenerated v2 artifact changed provenance, not runtime meaning.
  assert.equal(
    jsonSha256(vworldContracts.operations),
    "b70feab7031dced49e90c724d7fc945b8027b1d6d520f23fefea49c62b4189d0",
  );
  assert.equal(
    jsonSha256(vworldContracts.classifications),
    "1d6e1b1255548e45a32040c95adad05b4bf568770c772191fbd90e57e2983aaf",
  );
  assert.equal(
    jsonSha256(vworldContracts.datasets),
    "324172ea3dff045c2312bad54e64e8fcb2c499eed2487dce23deff6a4b2d8377",
  );
  assert.equal(
    jsonSha256(vworldContracts.counts),
    "fcfa9db37ef07ca0583ea0ff47343887834f5c2d810685aa55f88561b72c9fe7",
  );
  assert.equal(
    new Set(vworldContracts.datasets.map((row) => row.dataset_id)).size,
    737,
  );
  assert.equal(
    vworldContracts.datasets.filter((row) => row.callable).length,
    658,
  );
  assert.ok(
    vworldContracts.datasets.every(
      (row) =>
        row.callable === row.public_catalog_api_exposed &&
        row.callable === (row.service_code !== "DT"),
    ),
  );
  const dt = vworldContracts.datasets.find(
    (row) => row.dataset_id === "download:DT:DAT_0000000000000068",
  );
  assert.equal(dt?.title, "연속지적도");
  assert.equal(dt?.callable, false);
});

test("embedded search and details cover all 737 datasets without network or credential exposure", async () => {
  let fetchCount = 0;
  const ignoredApiKey = "ignored-vworld-api-key";
  const ignoredSession = "ignored-vworld-session-cookie";
  await withClient(
    {
      env: {
        VWORLD_API_KEY: ignoredApiKey,
        VWORLD_PORTAL_SESSION_COOKIE: ignoredSession,
      },
      resolveHost: PUBLIC_DNS,
      fetchImpl: async () => {
        fetchCount += 1;
        throw new Error("embedded VWorld search/details must not use network");
      },
    },
    async (client) => {
      const all = structured<{
        matched_total: number;
        coverage_scope: {
          dataset_total: number;
          public_api_exposed_dataset_total: number;
          public_api_unexposed_dt_dataset_total: number;
          credentials_required: boolean;
          file_downloads_supported: boolean;
        };
      }>(
        await client.callTool({
          name: "search_datasets",
          arguments: { cursor: 0, limit: 1 },
        }),
      );
      assert.equal(all.matched_total, 737);
      assert.equal(all.coverage_scope.dataset_total, 737);
      assert.equal(all.coverage_scope.public_api_exposed_dataset_total, 658);
      assert.equal(
        all.coverage_scope.public_api_unexposed_dt_dataset_total,
        79,
      );
      assert.equal(all.coverage_scope.credentials_required, false);
      assert.equal(all.coverage_scope.file_downloads_supported, false);

      const search = structured<{
        matched_total: number;
        items: Array<{
          dataset_id: string;
          title: string;
          service_code: string;
          callable: boolean;
          operation_id: string | null;
          operation_arguments: Record<string, string> | null;
        }>;
      }>(
        await client.callTool({
          name: "search_datasets",
          arguments: { query: "연속지적도", cursor: 0, limit: 20 },
        }),
      );
      const dt = search.items.find(
        (row) => row.dataset_id === "download:DT:DAT_0000000000000068",
      );
      assert.ok(search.matched_total >= 1);
      assert.deepEqual(dt, {
        ...dt,
        dataset_id: "download:DT:DAT_0000000000000068",
        title: "연속지적도",
        service_code: "DT",
        callable: false,
        operation_id: null,
        operation_arguments: null,
      });

      const dtDetails = structured<{
        dataset_id: string;
        callable: boolean;
        operation_id: null;
        operation_arguments: null;
        caveat: string;
      }>(
        await client.callTool({
          name: "get_dataset_details",
          arguments: { dataset_id: "download:DT:DAT_0000000000000068" },
        }),
      );
      assert.equal(dtDetails.dataset_id, "download:DT:DAT_0000000000000068");
      assert.equal(dtDetails.callable, false);
      assert.equal(dtDetails.operation_id, null);
      assert.equal(dtDetails.operation_arguments, null);
      assert.match(dtDetails.caveat, /not callable/i);

      const callableDetails = structured<{
        dataset_id: string;
        callable: boolean;
        operation_id: string;
        operation_arguments: { gid_cd: string; ds_id: string };
      }>(
        await client.callTool({
          name: "get_dataset_details",
          arguments: { dataset_id: "download:MK:30052" },
        }),
      );
      assert.equal(callableDetails.dataset_id, "download:MK:30052");
      assert.equal(callableDetails.callable, true);
      assert.equal(
        callableDetails.operation_id,
        "list_download_resources_by_dataset_id",
      );
      assert.deepEqual(callableDetails.operation_arguments, {
        gid_cd: "01",
        ds_id: "30052",
      });

      const requirements = structured<{
        credentials: unknown[];
        download_policy: unknown;
        secret_values_returned: boolean;
      }>(
        await client.callTool({
          name: "get_credential_requirements",
          arguments: {},
        }),
      );
      assert.deepEqual(requirements.credentials, []);
      assert.equal(requirements.download_policy, null);
      assert.equal(requirements.secret_values_returned, false);
      const serialized = JSON.stringify({ all, search, requirements });
      assert.equal(serialized.includes(ignoredApiKey), false);
      assert.equal(serialized.includes(ignoredSession), false);
      assert.equal(fetchCount, 0);
    },
  );
});

test("call_api sends only the four fixed no-key metadata requests", async () => {
  const requested: URL[] = [];
  const ignoredApiKey = "must-never-be-sent";
  const ignoredSession = "must-never-be-cookie";
  await withClient(
    {
      env: {
        VWORLD_API_KEY: ignoredApiKey,
        VWORLD_PORTAL_SESSION_COOKIE: ignoredSession,
      },
      resolveHost: PUBLIC_DNS,
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        requested.push(url);
        assert.equal(url.origin, "https://api.vworld.kr");
        const headers = new Headers(init?.headers);
        assert.equal(headers.has("authorization"), false);
        assert.equal(headers.has("apikey"), false);
        assert.equal(headers.has("cookie"), false);
        assert.equal(
          JSON.stringify([...headers]).includes(ignoredApiKey),
          false,
        );
        assert.equal(
          JSON.stringify([...headers]).includes(ignoredSession),
          false,
        );
        if (url.searchParams.get("format") === "xml") {
          return new Response(
            "<response><totalCount>1</totalCount></response>",
            {
              status: 200,
              headers: { "content-type": "application/xml;charset=UTF-8" },
            },
          );
        }
        return jsonResponse({
          data: {
            error: "",
            message: "",
            list: [],
            pageNo: url.searchParams.get("pageNo"),
            numOfRows: url.searchParams.get("numOfRows"),
          },
        });
      },
    },
    async (client) => {
      const calls = [
        {
          operation_id: "list_download_classes",
          arguments: { format: "json" },
        },
        {
          operation_id: "list_download_datasets",
          arguments: {
            gid_cd: "01",
            page_no: 1,
            num_of_rows: 10,
            format: "json",
          },
        },
        {
          operation_id: "list_download_resources_by_dataset_id",
          arguments: {
            gid_cd: "01",
            ds_id: "30052",
            page_no: 1,
            num_of_rows: 10,
            format: "json",
          },
        },
        {
          operation_id: "search_download_resources_by_name",
          arguments: {
            ds_nm: "단층",
            page_no: 1,
            num_of_rows: 10,
            format: "xml",
          },
        },
      ];
      const encodings: string[] = [];
      for (const call of calls) {
        const result = structured<{ encoding: string }>(
          await client.callTool({ name: "call_api", arguments: call }),
        );
        encodings.push(result.encoding);
      }
      assert.deepEqual(encodings, ["json", "json", "json", "base64"]);
      assert.deepEqual(
        requested.map((url) => url.pathname),
        [
          "/ned/dtmk/getGidList.do",
          "/ned/dtmk/getGidDsList.do",
          "/ned/dtmk/getDatasetList.do",
          "/ned/dtmk/getDatasetList.do",
        ],
      );
      assert.equal(requested[1]?.searchParams.get("pageNo"), "1");
      assert.equal(requested[1]?.searchParams.get("numOfRows"), "10");
      assert.equal(requested[2]?.searchParams.get("ds_id"), "30052");
      assert.equal(requested[2]?.searchParams.has("ds_nm"), false);
      assert.equal(requested[3]?.searchParams.get("ds_nm"), "단층");
      assert.equal(requested[3]?.searchParams.has("ds_id"), false);
      assert.equal(
        requested.some(
          (url) =>
            url.toString().includes(ignoredApiKey) ||
            url.toString().includes(ignoredSession),
        ),
        false,
      );
    },
  );
});

test("DT, unknown IDs, unsafe arguments, private DNS, and download operations fail before fetch", async () => {
  let fetchCount = 0;
  await withClient(
    {
      env: {},
      resolveHost: PUBLIC_DNS,
      fetchImpl: async () => {
        fetchCount += 1;
        return jsonResponse({ data: { list: [] } });
      },
    },
    async (client) => {
      const cases: Array<{
        operation_id: string;
        arguments: Record<string, string | number | boolean>;
        expected: string;
      }> = [
        {
          operation_id: "list_download_resources_by_dataset_id",
          arguments: { gid_cd: "01", ds_id: "DAT_0000000000000068" },
          expected: "INVALID_ARGUMENT",
        },
        {
          operation_id: "list_download_resources_by_dataset_id",
          arguments: { gid_cd: "02", ds_id: "30052" },
          expected: "INVALID_ARGUMENT",
        },
        {
          operation_id: "list_download_resources_by_dataset_id",
          arguments: { gid_cd: "01", ds_id: "UNKNOWN" },
          expected: "INVALID_ARGUMENT",
        },
        {
          operation_id: "list_download_datasets",
          arguments: { gid_cd: "17" },
          expected: "INVALID_ARGUMENT",
        },
        {
          operation_id: "list_download_datasets",
          arguments: { gid_cd: "01", num_of_rows: 1001 },
          expected: "INVALID_ARGUMENT",
        },
        {
          operation_id: "search_download_resources_by_name",
          arguments: { ds_nm: "unsafe\nname" },
          expected: "INVALID_ARGUMENT",
        },
        {
          operation_id: "list_download_classes",
          arguments: { url: "http://169.254.169.254/latest/meta-data" },
          expected: "INVALID_ARGUMENT",
        },
        {
          operation_id: "download_resource_file",
          arguments: {},
          expected: "UNKNOWN_OPERATION",
        },
      ];
      for (const item of cases) {
        const result = await client.callTool({
          name: "call_api",
          arguments: {
            operation_id: item.operation_id,
            arguments: item.arguments,
          },
        });
        assert.equal(result.isError, true);
        assert.equal(errorCode(result), item.expected);
      }
      assert.equal(fetchCount, 0);
    },
  );

  await withClient(
    {
      env: {},
      resolveHost: async () => ["127.0.0.1"],
      fetchImpl: async () => {
        fetchCount += 1;
        return jsonResponse({});
      },
    },
    async (client) => {
      const result = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "list_download_classes",
          arguments: { format: "json" },
        },
      });
      assert.equal(result.isError, true);
      assert.equal(errorCode(result), "SSRF_BLOCKED");
      assert.equal(fetchCount, 0);
    },
  );
});
