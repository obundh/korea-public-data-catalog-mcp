import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createSourceServer } from "../src/source-mcp/runtime.js";
import {
  openDartContracts,
  openDartManifest,
  openDartOperations,
} from "../src/source-mcp/manifests/open-dart.js";
import type { SourceRuntimeDependencies } from "../src/source-mcp/types.js";

const PUBLIC_DNS = async () => ["93.184.216.34"];
const VALID_KEY = "A".repeat(40);

function requestUrl(input: string | URL | Request): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json;charset=UTF-8" },
  });
}

async function withDartClient(
  dependencies: SourceRuntimeDependencies,
  callback: (client: Client) => Promise<void>,
): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const { server } = createSourceServer("open-dart", dependencies);
  const client = new Client({ name: "open-dart-source-test", version: "0.1.0" });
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

function errorCode(result: { structuredContent?: unknown }): string | undefined {
  return structured<{ error?: { code?: string } }>(result).error?.code;
}

test("Open DART generated contract는 공식 85개 기능·167개 접근점을 정확히 덮는다", () => {
  assert.equal(openDartContracts.contract_sha256.length, 64);
  assert.equal(openDartContracts.operation_count, 85);
  assert.equal(openDartContracts.operations.length, 85);
  assert.equal(openDartContracts.endpoint_count, 167);
  assert.deepEqual(openDartContracts.endpoint_format_counts, {
    JSON: 82,
    XML: 82,
    ZIP: 3,
  });
  assert.equal(new Set(openDartContracts.operations.map((row) => row.api_id)).size, 85);
  assert.equal(openDartOperations.length, 167);
  assert.equal(new Set(openDartOperations.map((row) => row.id)).size, 167);
  assert.equal(openDartManifest.credentials[0]?.requiredFor.length, 167);
  assert.deepEqual(openDartManifest.credentials[0]?.injection, {
    location: "query",
    wireName: "crtfc_key",
  });
  assert.ok(
    openDartContracts.operations.every(
      (contract) =>
        contract.endpoints.length > 0 &&
        contract.endpoints.every((endpoint) => endpoint.path.startsWith("/api/")),
    ),
  );
  assert.equal(
    openDartOperations.filter((operation) => operation.risk === "download").length,
    3,
  );
});

test("키 없이도 85개 공식 기능을 검색하고 필드 계약을 페이지 조회한다", async () => {
  let fetchCount = 0;
  await withDartClient(
    {
      env: {},
      resolveHost: PUBLIC_DNS,
      fetchImpl: async () => {
        fetchCount += 1;
        throw new Error("catalog search must not use the network");
      },
    },
    async (client) => {
      const all = structured<{
        matched_total: number;
        coverage_scope: {
          official_api_function_total: number;
          official_endpoint_total: number;
          endpoint_format_counts: { JSON: number; XML: number; ZIP: number };
          exact_function_coverage: boolean;
          exact_endpoint_coverage: boolean;
          packages_supported: boolean;
        };
        items: Array<{ dataset_id: string }>;
      }>(
        await client.callTool({
          name: "search_datasets",
          arguments: { cursor: 0, limit: 50 },
        }),
      );
      assert.equal(all.matched_total, 85);
      assert.equal(all.items.length, 50);
      assert.deepEqual(all.coverage_scope, {
        official_api_function_total: 85,
        official_endpoint_total: 167,
        endpoint_format_counts: { JSON: 82, XML: 82, ZIP: 3 },
        exact_function_coverage: true,
        exact_endpoint_coverage: true,
        packages_supported: false,
      });

      const search = structured<{
        matched_total: number;
        items: Array<{ dataset_id: string; title: string }>;
      }>(
        await client.callTool({
          name: "search_datasets",
          arguments: { query: "공시검색", cursor: 0, limit: 20 },
        }),
      );
      assert.ok(search.matched_total >= 1);
      assert.ok(
        search.items.some(
          (item) => item.dataset_id === "2019001" && item.title === "공시검색",
        ),
      );

      const details = structured<{
        dataset_id: string;
        endpoint_count: number;
        endpoints: Array<{ operation_id: string; format: string }>;
        request_fields: Array<{ key: string }>;
        response_field_total: number;
        response_fields: Array<{ key: string }>;
        next_response_field_cursor: number | null;
      }>(
        await client.callTool({
          name: "get_dataset_details",
          arguments: {
            dataset_id: "2019001",
            kind: "dataset",
            file_query: "접수번호",
            cursor: 0,
            limit: 1,
          },
        }),
      );
      assert.equal(details.dataset_id, "2019001");
      assert.equal(details.endpoint_count, 2);
      assert.deepEqual(
        details.endpoints.map((endpoint) => endpoint.operation_id),
        ["api_2019001_json", "api_2019001_xml"],
      );
      assert.ok(details.request_fields.some((field) => field.key === "corp_code"));
      assert.equal(details.response_fields[0]?.key, "rcept_no");
      assert.equal(details.next_response_field_cursor, null);

      const missing = await client.callTool({
        name: "get_dataset_details",
        arguments: { dataset_id: "9999999", kind: "dataset", cursor: 0, limit: 10 },
      });
      assert.equal(missing.isError, true);
      assert.equal(errorCode(missing), "DATASET_NOT_FOUND");
      assert.equal(fetchCount, 0);
    },
  );
});

test("DART 키는 고정 쿼리에만 주입되고 응답·오류에서 제거된다", async () => {
  const requested: URL[] = [];
  await withDartClient(
    {
      env: { DART_API_KEY: VALID_KEY },
      resolveHost: PUBLIC_DNS,
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        requested.push(url);
        return jsonResponse({
          status: "000",
          message: `reflected=${VALID_KEY}`,
          crtfc_key: VALID_KEY,
          corp_code: url.searchParams.get("corp_code"),
        });
      },
    },
    async (client) => {
      const schema = structured<{
        operations: Array<{
          credential: { env_var: string; sent_as: { location: string; wire_name: string } };
        }>;
      }>(
        await client.callTool({
          name: "get_operation_schema",
          arguments: { operation_id: "api_2019002_json" },
        }),
      );
      assert.deepEqual(schema.operations[0]?.credential, {
        env_var: "DART_API_KEY",
        sent_as: { location: "query", wire_name: "crtfc_key" },
        dataset_approval_required: false,
      });

      const result = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "api_2019002_json",
          arguments: { corp_code: "00126380" },
        },
      });
      assert.equal(result.isError, undefined);
      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes(VALID_KEY), false);
      assert.match(serialized, /\[REDACTED\]/);
      assert.equal(requested.length, 1);
      assert.equal(requested[0]?.origin, "https://opendart.fss.or.kr");
      assert.equal(requested[0]?.pathname, "/api/company.json");
      assert.equal(requested[0]?.searchParams.get("crtfc_key"), VALID_KEY);
      assert.equal(requested[0]?.searchParams.get("corp_code"), "00126380");
      assert.deepEqual([...requested[0]!.searchParams.keys()].sort(), [
        "corp_code",
        "crtfc_key",
      ]);

      const unknown = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "api_2019002_json",
          arguments: { corp_code: "00126380", url: "https://example.com" },
        },
      });
      assert.equal(unknown.isError, true);
      assert.equal(errorCode(unknown), "INVALID_ARGUMENT");
      assert.equal(requested.length, 1);
    },
  );
});

test("잘못된 달력·기간·사업연도·키는 네트워크 전에 차단한다", async () => {
  let fetchCount = 0;
  const dependencies: SourceRuntimeDependencies = {
    env: { DART_API_KEY: VALID_KEY },
    resolveHost: PUBLIC_DNS,
    fetchImpl: async () => {
      fetchCount += 1;
      return jsonResponse({ status: "000" });
    },
  };
  await withDartClient(dependencies, async (client) => {
    for (const args of [
      { bgn_de: "20260230", end_de: "20260301" },
      { bgn_de: "20260401", end_de: "20260301" },
      { bgn_de: "20260101", end_de: "20260501" },
    ]) {
      const result = await client.callTool({
        name: "call_api",
        arguments: { operation_id: "api_2019001_json", arguments: args },
      });
      assert.equal(result.isError, true);
      assert.equal(errorCode(result), "INVALID_ARGUMENT");
    }

    const oldIndicator = await client.callTool({
      name: "call_api",
      arguments: {
        operation_id: "api_2022001_json",
        arguments: {
          corp_code: "00126380",
          bsns_year: "2022",
          reprt_code: "11011",
          idx_cl_code: "M210000",
        },
      },
    });
    assert.equal(oldIndicator.isError, true);
    assert.equal(errorCode(oldIndicator), "INVALID_ARGUMENT");
    assert.equal(fetchCount, 0);
  });

  await withDartClient(
    { ...dependencies, env: { DART_API_KEY: "short" } },
    async (client) => {
      const malformedKey = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "api_2019002_json",
          arguments: { corp_code: "00126380" },
        },
      });
      assert.equal(malformedKey.isError, true);
      assert.equal(errorCode(malformedKey), "INVALID_ARGUMENT");
      assert.equal(fetchCount, 0);
    },
  );
});

test("ZIP 3개 접근점은 환경 opt-in과 호출별 확인을 모두 요구한다", async () => {
  let fetchCount = 0;
  const fetchImpl: typeof fetch = async () => {
    fetchCount += 1;
    return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
      status: 200,
      headers: { "content-type": "application/zip" },
    });
  };
  await withDartClient(
    {
      env: { DART_API_KEY: VALID_KEY },
      resolveHost: PUBLIC_DNS,
      fetchImpl,
    },
    async (client) => {
      const disabled = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "api_2019018_zip",
          arguments: {},
          confirm_download: true,
        },
      });
      assert.equal(errorCode(disabled), "DOWNLOAD_DISABLED");
      assert.equal(fetchCount, 0);
    },
  );
  await withDartClient(
    {
      env: { DART_API_KEY: VALID_KEY, DART_ALLOW_DOWNLOADS: "true" },
      resolveHost: PUBLIC_DNS,
      fetchImpl,
    },
    async (client) => {
      const unconfirmed = await client.callTool({
        name: "call_api",
        arguments: { operation_id: "api_2019018_zip", arguments: {} },
      });
      assert.equal(errorCode(unconfirmed), "DOWNLOAD_CONFIRMATION_REQUIRED");
      assert.equal(fetchCount, 0);

      const downloaded = structured<{ encoding: string; byte_length: number }>(
        await client.callTool({
          name: "call_api",
          arguments: {
            operation_id: "api_2019018_zip",
            arguments: {},
            confirm_download: true,
          },
        }),
      );
      assert.equal(downloaded.encoding, "base64");
      assert.equal(downloaded.byte_length, 4);
      assert.equal(fetchCount, 1);
    },
  );
});
