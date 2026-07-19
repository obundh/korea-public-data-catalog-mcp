import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { validateSourceManifest } from "../src/source-mcp/manifest.js";
import { aiHubManifest } from "../src/source-mcp/manifests/ai-hub.js";
import { ecosManifest } from "../src/source-mcp/manifests/ecos.js";
import { parseSourceArgument } from "../src/source-mcp/index.js";
import { createSourceServer } from "../src/source-mcp/runtime.js";
import {
  isForbiddenNetworkAddress,
  SafeOperationClient,
} from "../src/source-mcp/security.js";
import type {
  SourceManifest,
  SourceRuntimeDependencies,
} from "../src/source-mcp/types.js";

const PUBLIC_ADDRESSES = async () => ["93.184.216.34"];
const DATASET_LIST = `==================DataSet 목록==================
50, K-Fashion 이미지
593, 지능형 스마트양식장 통합 데이터(가리비)
==========================================`;
const PACKAGE_LIST = `==================DataPackage 목록==================
6, 국내 여행로그 분석
==========================================`;
const MAIN_CATALOG_HTML = `<!doctype html><html><body>
  <div>데이터셋 (2건)</div>
  <ul>
    <li>
      <a href="/aihubdata/data/view.do?aihubDataSe=data&dataSetSn=50">
        <p class="kind">이미지</p>
        <div class="textBox"><p class="text">K-Fashion 이미지</p></div>
        <div class="info"><p class="fileVolume" data-dataCnstcYear="2020">1024</p></div>
        <span class="btnRight down">다운로드</span>
      </a>
    </li>
    <li>
      <a href="/aihubdata/data/view.do?aihubDataSe=data&dataSetSn=593">
        <span class="labelPos">생성형AI</span>
        <p class="kind">농축수산</p>
        <div class="textBox"><p class="text">지능형 스마트양식장 통합 데이터(가리비)</p></div>
        <div class="info"><p class="fileVolume" data-dataCnstcYear="2021">11811160064</p></div>
        <span class="btnRight apply">신청하기</span>
      </a>
    </li>
  </ul>
</body></html>`;
const EXTERNAL_CATALOG_HTML = `<!doctype html><html><body>
  <div>데이터셋 (1건)</div>
  <ul><li>
    <a href="/aihubdata/data/view.do?aihubDataSe=extrldata&dataSetSn=593">
      <p class="kind">외부</p>
      <div class="textBox"><p class="text">외부 의료 영상 데이터</p></div>
      <div class="info"><p class="fileVolume" data-dataCnstcYear="2024">2048</p></div>
      <span class="btnRight apply">신청하기</span>
    </a>
  </li></ul>
</body></html>`;
const FILE_TREE = `The contents are encoded in UTF-8 including Korean characters.
=================공지사항===================
==========================================
    └─593.지능형 스마트양식장 통합 데이터(가리비)
        └─01.데이터
            └─1.Training
                └─라벨링데이터
                    └─TL1.txt | 12 B | 51937`;
const EXACT_FILE_LIST = {
  success: true,
  list: [
    {
      fileSn: 51937,
      fileSize: 12,
      fileStreCours:
        "593.지능형 스마트양식장 통합 데이터(가리비)/01.데이터/1.Training/라벨링데이터/TL1.txt",
      dataSetSn: "593",
    },
  ],
};
const PACKAGE_FILE_TREE = `The contents are encoded in UTF-8 including Korean characters.
=================공지사항===================
==========================================
    └─6.국내 여행로그 분석
        └─TS_csv.zip | 394.56 MB | 80001`;
const PACKAGE_EXACT_FILE_LIST = {
  success: true,
  list: [
    {
      fileSn: 80001,
      fileSize: 413731211,
      fileStreCours: "6.국내 여행로그 분석/TS_csv.zip",
      dataSetSn: null,
    },
  ],
};
const THREE_COLUMN_CONTINUATION_TREE = `The contents are encoded in UTF-8 including Korean characters.
=================공지사항===================
==========================================
    └─900.회귀 데이터
        └─01.데이터
            ├─1.Training
            │  ├─라벨링데이터
            │  │  └─TL.zip | 12 B | 70001
            │  └─원천데이터
            │      └─TS.zip | 13 B | 70002
            └─2.Validation
                └─라벨링데이터
                    └─VL.zip | 14 B | 70003`;
const THREE_COLUMN_EXACT_FILES = {
  success: true,
  list: [
    {
      fileSn: 70001,
      fileSize: 12,
      fileStreCours: "900.회귀 데이터/01.데이터/1.Training/라벨링데이터/TL.zip",
      dataSetSn: "900",
    },
    {
      fileSn: 70002,
      fileSize: 13,
      fileStreCours: "900.회귀 데이터/01.데이터/1.Training/원천데이터/TS.zip",
      dataSetSn: "900",
    },
    {
      fileSn: 70003,
      fileSize: 14,
      fileStreCours: "900.회귀 데이터/01.데이터/2.Validation/라벨링데이터/VL.zip",
      dataSetSn: "900",
    },
  ],
};

function requestUrl(input: string | URL | Request): string {
  return input instanceof Request ? input.url : String(input);
}

function textResponse(body: string, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "text/plain; charset=utf-8");
  }
  return new Response(body, { ...init, headers });
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { ...init, headers });
}

async function withClient(
  dependencies: SourceRuntimeDependencies,
  callback: (client: Client) => Promise<void>,
): Promise<void> {
  return withSourceClient("ai-hub", dependencies, callback);
}

async function withSourceClient(
  sourceId: string,
  dependencies: SourceRuntimeDependencies,
  callback: (client: Client) => Promise<void>,
): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const { server } = createSourceServer(sourceId, dependencies);
  const client = new Client({ name: "source-mcp-test-client", version: "0.1.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await callback(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function errorCode(result: { structuredContent?: unknown }): string | undefined {
  return (
    result.structuredContent as
      | { error?: { code?: string } }
      | undefined
  )?.error?.code;
}

test("AI Hub manifest는 experimental 상태와 정확 호스트·고정 헤더만 허용한다", () => {
  assert.equal(validateSourceManifest(aiHubManifest), aiHubManifest);
  assert.equal(aiHubManifest.status, "experimental");
  assert.deepEqual(aiHubManifest.allowedHosts, [
    "api.aihub.or.kr",
    "www.aihub.or.kr",
  ]);
  assert.equal(aiHubManifest.credentials[0]?.envVar, "AIHUB_API_KEY");
  assert.deepEqual(aiHubManifest.credentials[0]?.injection, {
    location: "header",
    wireName: "apikey",
  });
  assert.deepEqual(aiHubManifest.operations[0]?.acceptedStatusCodes, [200, 502]);
  assert.deepEqual(
    aiHubManifest.operations.find((operation) => operation.risk === "download")
      ?.acceptedStatusCodes,
    [200],
  );

  const tampered = structuredClone(aiHubManifest);
  tampered.allowedHosts = ["127.0.0.1"];
  tampered.operations[0]!.hostname = "127.0.0.1";
  assert.throws(() => validateSourceManifest(tampered), /allowed host/i);
});

test("쿼리·경로 인증은 환경변수에서만 주입되고 manifest 충돌은 차단한다", async () => {
  const manifest: SourceManifest = {
    manifestVersion: "source-mcp-manifest-v0.1",
    sourceId: "credential-routing-fixture",
    displayName: "credential routing fixture",
    status: "experimental",
    owner: "test",
    description: "query/path credential transport regression fixture",
    officialGuideUrl: "https://api.example.go.kr/guide",
    allowedHosts: ["api.example.go.kr"],
    credentials: [
      {
        id: "query-key",
        envVar: "FIXTURE_QUERY_KEY",
        injection: { location: "query", wireName: "serviceKey" },
        description: "query fixture",
        requiredFor: ["query-items"],
        approvalRequired: true,
        officialGuideUrl: "https://api.example.go.kr/guide",
      },
      {
        id: "path-key",
        envVar: "FIXTURE_PATH_KEY",
        injection: { location: "path", placeholder: "credential_key" },
        description: "path fixture",
        requiredFor: ["path-items"],
        approvalRequired: true,
        officialGuideUrl: "https://api.example.go.kr/guide",
      },
    ],
    operations: [
      {
        id: "query-items",
        title: "query credential",
        description: "query credential fixture",
        method: "GET",
        hostname: "api.example.go.kr",
        pathTemplate: "/v1/items",
        parameters: [
          {
            name: "page",
            wireName: "pageNo",
            location: "query",
            type: "integer",
            required: true,
            description: "page",
            minimum: 1,
          },
        ],
        credentialId: "query-key",
        risk: "read",
        timeoutMs: 1_000,
        maxResponseBytes: 4_096,
        acceptedStatusCodes: [200],
        acceptedContentTypes: ["application/json"],
      },
      {
        id: "path-items",
        title: "path credential",
        description: "path credential fixture",
        method: "GET",
        hostname: "api.example.go.kr",
        pathTemplate: "/api/{credential_key}/items/{dataset_id}",
        parameters: [
          {
            name: "dataset_id",
            location: "path",
            type: "string",
            required: true,
            description: "dataset id",
            pattern: "^[0-9]+$",
          },
        ],
        credentialId: "path-key",
        risk: "read",
        timeoutMs: 1_000,
        maxResponseBytes: 4_096,
        acceptedStatusCodes: [200],
        acceptedContentTypes: ["application/json"],
      },
    ],
    downloadPolicy: {
      optInEnvVar: "FIXTURE_ALLOW_DOWNLOADS",
      defaultMaxBytes: 1_024,
      hardMaxBytes: 4_096,
    },
  };
  assert.equal(validateSourceManifest(manifest), manifest);

  const queryCollision = structuredClone(manifest);
  queryCollision.operations[0]!.parameters[0]!.wireName = "serviceKey";
  assert.throws(
    () => validateSourceManifest(queryCollision),
    /credential query name collides/i,
  );
  const missingPathCredential = structuredClone(manifest);
  missingPathCredential.operations[1]!.pathTemplate = "/api/items/{dataset_id}";
  assert.throws(
    () => validateSourceManifest(missingPathCredential),
    /credential path placeholder mismatch/i,
  );

  const querySecret = `query-${process.pid}-${Math.random()}+/=`;
  const pathSecret = `path-${process.pid}-${Math.random()}/?=`;
  const observed: Array<{ url: URL; headers: Headers }> = [];
  const client = new SafeOperationClient(manifest, {
    env: {
      FIXTURE_QUERY_KEY: querySecret,
      FIXTURE_PATH_KEY: pathSecret,
    },
    resolveHost: PUBLIC_ADDRESSES,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(requestUrl(input));
      observed.push({ url, headers: new Headers(init?.headers) });
      if (url.searchParams.get("pageNo") === "3") {
        throw new Error(`synthetic transport failure at ${url.toString()}`);
      }
      return jsonResponse({ reflected: [querySecret, pathSecret] });
    }) as typeof fetch,
  });
  const queryResponse = await client.call("query-items", { page: 2 });
  const pathResponse = await client.call("path-items", { dataset_id: "17" });

  assert.equal(observed[0]?.url.searchParams.get("serviceKey"), querySecret);
  assert.equal(observed[0]?.url.searchParams.get("pageNo"), "2");
  assert.equal(observed[0]?.headers.has("serviceKey"), false);
  assert.equal(decodeURIComponent(observed[1]?.url.pathname ?? ""), `/api/${pathSecret}/items/17`);
  assert.equal(observed[1]?.url.search, "");
  for (const response of [queryResponse, pathResponse]) {
    const serialized = JSON.stringify(response);
    assert.equal(serialized.includes(querySecret), false);
    assert.equal(serialized.includes(pathSecret), false);
    assert.match(serialized, /REDACTED/);
  }
  await assert.rejects(
    client.call("query-items", { page: 3 }),
    (error: unknown) => {
      const serialized = String(error);
      assert.equal(serialized.includes(querySecret), false);
      assert.equal(serialized.includes(encodeURIComponent(querySecret)), false);
      assert.match(serialized, /REDACTED/);
      return true;
    },
  );
});

test("ECOS adapter는 10행 sample 페이지를 끝까지 대조하고 검증된 항목만 사용자 경로 키로 호출한다", async () => {
  assert.equal(validateSourceManifest(ecosManifest), ecosManifest);
  assert.equal(ecosManifest.credentials[0]?.envVar, "ECOS_API_KEY");
  assert.deepEqual(ecosManifest.credentials[0]?.injection, {
    location: "path",
    placeholder: "ecos_api_key",
  });

  const tables = Array.from({ length: 12 }, (_value, index) => ({
    P_STAT_CODE: index === 0 ? "*" : "ROOT",
    STAT_CODE: index === 0 ? "ROOT" : index === 1 ? "102Y004" : `T${index}`,
    STAT_NAME:
      index === 0
        ? "1. 통화/금융"
        : index === 1
          ? "1.1. 본원통화 구성내역"
          : `fixture table ${index}`,
    CYCLE: index === 0 ? null : "M",
    SRCH_YN: index === 0 ? "N" : "Y",
    ORG_NAME: index === 1 ? "한국은행" : null,
  }));
  const items = Array.from({ length: 12 }, (_value, index) => ({
    STAT_CODE: "102Y004",
    STAT_NAME: "1.1. 본원통화 구성내역",
    GRP_CODE: "Group1",
    GRP_NAME: "계정항목",
    ITEM_CODE: index === 0 ? "BASE" : `I${index + 1}`,
    ITEM_NAME: index === 0 ? "본원통화" : `항목 ${index + 1}`,
    P_ITEM_CODE: null,
    P_ITEM_NAME: null,
    CYCLE: "M",
    START_TIME: "202001",
    END_TIME: "202612",
    DATA_CNT: 84,
    UNIT_NAME: "십억원",
    WEIGHT: null,
  }));
  const runtimeSecret = `ecos-${process.pid}-${Math.random()}+/=`;
  let tableFetches = 0;
  let itemFetches = 0;
  let searchFetches = 0;
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(requestUrl(input));
    const segments = url.pathname.split("/").map((value) => decodeURIComponent(value));
    if (segments[2] === "StatisticTableList") {
      tableFetches += 1;
      const start = Number(segments[6]);
      const end = Number(segments[7]);
      return jsonResponse({
        StatisticTableList: {
          list_total_count: tables.length,
          row: tables.slice(start - 1, end),
        },
      });
    }
    if (segments[2] === "StatisticItemList") {
      itemFetches += 1;
      const start = Number(segments[6]);
      const end = Number(segments[7]);
      assert.equal(segments[8], "102Y004");
      return jsonResponse({
        StatisticItemList: {
          list_total_count: items.length,
          row: items.slice(start - 1, end),
        },
      });
    }
    if (segments[2] === "StatisticSearch") {
      searchFetches += 1;
      assert.equal(segments[3], runtimeSecret);
      assert.equal(segments[8], "102Y004");
      assert.equal(segments[12], "BASE");
      assert.equal(new Headers(init?.headers).has("ECOS_API_KEY"), false);
      return jsonResponse({
        StatisticSearch: {
          list_total_count: 1,
          row: [{ STAT_CODE: "102Y004", DATA_VALUE: "123", echo: runtimeSecret }],
        },
      });
    }
    throw new Error(`unexpected ECOS mock URL ${url}`);
  }) as typeof fetch;

  await withSourceClient(
    "ecos",
    {
      fetchImpl,
      resolveHost: PUBLIC_ADDRESSES,
      env: { ECOS_API_KEY: runtimeSecret },
    },
    async (client) => {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        [
          "call_api",
          "get_credential_requirements",
          "get_dataset_details",
          "get_operation_schema",
          "search_datasets",
        ],
      );
      const search = await client.callTool({
        name: "search_datasets",
        arguments: { query: "본원통화", limit: 10 },
      });
      assert.equal(search.isError, undefined);
      const searchValue = search.structuredContent as {
        matched_total: number;
        coverage_scope: {
          official_reported_total: number;
          exhaustively_enumerated_total: number;
          exact_count_reconciled: boolean;
        };
        datasets: Array<{ dataset_id: string }>;
      };
      assert.equal(searchValue.matched_total, 1);
      assert.deepEqual(searchValue.datasets, [
        {
          dataset_id: "102Y004",
          title: "1.1. 본원통화 구성내역",
          kind: "dataset",
          parent_stat_code: "ROOT",
          searchable: true,
          cycle_summary: "M",
          organization_name: "한국은행",
          landing_url: "https://ecos.bok.or.kr/api/",
        },
      ]);
      assert.deepEqual(searchValue.coverage_scope, {
        official_reported_total: 12,
        exhaustively_enumerated_total: 12,
        searchable_table_total: 11,
        classification_node_total: 1,
        exact_count_reconciled: true,
        catalog_access: "official_sample_key_10_row_pagination",
      });
      assert.equal(tableFetches, 2);

      const details = await client.callTool({
        name: "get_dataset_details",
        arguments: { dataset_id: "102Y004", limit: 5 },
      });
      assert.equal(details.isError, undefined);
      const detailsValue = details.structuredContent as {
        official_reported_item_total: number;
        exhaustively_enumerated_item_total: number;
        matched_item_total: number;
        next_cursor: number;
        groups_by_cycle: Record<string, string[]>;
        items: Array<{ item_code: string }>;
      };
      assert.equal(detailsValue.official_reported_item_total, 12);
      assert.equal(detailsValue.exhaustively_enumerated_item_total, 12);
      assert.equal(detailsValue.matched_item_total, 12);
      assert.equal(detailsValue.next_cursor, 5);
      assert.deepEqual(detailsValue.groups_by_cycle, { M: ["Group1"] });
      assert.equal(detailsValue.items[0]?.item_code, "BASE");
      assert.equal(itemFetches, 2);

      const invalidItem = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "search_statistics_1d",
          arguments: {
            start_row: 1,
            end_row: 10,
            stat_code: "102Y004",
            cycle: "M",
            start_time: "202401",
            end_time: "202412",
            item_code_1: "NOT_IN_CATALOG",
          },
        },
      });
      assert.equal(invalidItem.isError, true);
      assert.equal(errorCode(invalidItem), "INVALID_ARGUMENT");
      assert.equal(searchFetches, 0);

      const result = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "search_statistics_1d",
          arguments: {
            start_row: 1,
            end_row: 10,
            stat_code: "102Y004",
            cycle: "M",
            start_time: "202401",
            end_time: "202412",
            item_code_1: "BASE",
          },
        },
      });
      assert.equal(result.isError, undefined);
      assert.equal(searchFetches, 1);
      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes(runtimeSecret), false);
      assert.match(serialized, /REDACTED/);

      const credentials = await client.callTool({
        name: "get_credential_requirements",
        arguments: { operation_id: "search_statistics_1d" },
      });
      const credentialText = JSON.stringify(credentials);
      assert.equal(credentialText.includes(runtimeSecret), false);
      assert.match(credentialText, /"location":"path"/);
      assert.match(credentialText, /ECOS_API_KEY/);
    },
  );
});

test("별도 CLI는 정확한 --source 하나만 받는다", () => {
  assert.equal(parseSourceArgument(["--source", "ai-hub"]), "ai-hub");
  assert.throws(() => parseSourceArgument([]), /--source/);
  assert.throws(
    () => parseSourceArgument(["--source", "ai-hub", "--url", "https://example.com"]),
    /CLI/,
  );
});

test("SSRF 주소 판별은 IPv4·IPv6 사설/예약/임베디드 대역을 보수적으로 차단한다", () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "::1",
    "::ffff:7f00:1",
    "64:ff9b::7f00:1",
    "fe80::1",
    "2001:db8::1",
    "2002:7f00:1::",
  ]) {
    assert.equal(isForbiddenNetworkAddress(address), true, address);
  }
  assert.equal(isForbiddenNetworkAddress("8.8.8.8"), false);
  assert.equal(isForbiddenNetworkAddress("2001:4860:4860::8888"), false);
});

test("InMemoryTransport에서 독립 source MCP의 5개 도구와 구조화 검색 결과를 노출한다", async () => {
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(requestUrl(input));
    if (url.pathname === "/aihubdata/data/list.do") {
      assert.equal(url.hostname, "www.aihub.or.kr");
      assert.equal(url.searchParams.get("srchPagePer"), "1000");
      return textResponse(MAIN_CATALOG_HTML, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (url.pathname === "/aihubdata/extrldata/list.do") {
      assert.equal(url.hostname, "www.aihub.or.kr");
      return textResponse(EXTERNAL_CATALOG_HTML, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (url.pathname === "/aihubdata/data/aJaxS3FileList.do") {
      assert.equal(url.hostname, "www.aihub.or.kr");
      if (url.searchParams.get("dataPckageSn") === "6") {
        assert.equal(url.searchParams.get("dataSetSn"), "");
        return jsonResponse(PACKAGE_EXACT_FILE_LIST);
      }
      assert.equal(url.searchParams.get("dataSetSn"), "593");
      assert.equal(url.searchParams.get("dataPckageSn"), "");
      return jsonResponse(EXACT_FILE_LIST);
    }
    assert.equal(url.hostname, "api.aihub.or.kr");
    if (url.pathname === "/info/dataset.do") {
      return textResponse(DATASET_LIST, { status: 502 });
    }
    if (url.pathname === "/info/datapckage.do") {
      return textResponse(PACKAGE_LIST, { status: 502 });
    }
    if (url.pathname === "/info/593.do") {
      return textResponse(FILE_TREE, { status: 502 });
    }
    if (url.pathname === "/info/pckage/6.do") {
      return textResponse(PACKAGE_FILE_TREE, { status: 502 });
    }
    throw new Error(`unexpected mock URL ${url}`);
  }) as typeof fetch;

  await withClient(
    { fetchImpl, resolveHost: PUBLIC_ADDRESSES, env: {} },
    async (client) => {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        [
          "call_api",
          "get_credential_requirements",
          "get_dataset_details",
          "get_operation_schema",
          "search_datasets",
        ],
      );
      const result = await client.callTool({
        name: "search_datasets",
        arguments: { query: "가리비", limit: 5 },
      });
      assert.equal(result.isError, undefined);
      const structured = result.structuredContent as {
        source_id: string;
        catalog_total: number;
        shell_access_total: number;
        datasets: Array<{
          catalog_id: string;
          dataset_id: string;
          title: string;
          shell_file_tree_available: boolean;
        }>;
      };
      assert.equal(structured.source_id, "ai-hub");
      assert.equal(structured.catalog_total, 3);
      assert.equal(structured.shell_access_total, 2);
      assert.equal(structured.datasets.length, 1);
      assert.equal(structured.datasets[0]?.catalog_id, "data:593");
      assert.equal(structured.datasets[0]?.dataset_id, "593");
      assert.equal(
        structured.datasets[0]?.title,
        "지능형 스마트양식장 통합 데이터(가리비)",
      );
      assert.equal(structured.datasets[0]?.shell_file_tree_available, true);

      const namespaceResult = await client.callTool({
        name: "search_datasets",
        arguments: { limit: 10 },
      });
      const namespaceRows = (
        namespaceResult.structuredContent as {
          datasets: Array<{
            catalog_id: string;
            shell_file_tree_available: boolean;
          }>;
          coverage_scope: {
            catalog_total: number;
            main_catalog_total: number;
            external_catalog_total: number;
            shell_access_total: number;
          };
        }
      );
      assert.deepEqual(
        namespaceRows.datasets.map((row) => row.catalog_id),
        ["data:50", "data:593", "extrldata:593"],
      );
      assert.equal(
        namespaceRows.datasets.find((row) => row.catalog_id === "data:593")
          ?.shell_file_tree_available,
        true,
      );
      assert.equal(
        namespaceRows.datasets.find((row) => row.catalog_id === "extrldata:593")
          ?.shell_file_tree_available,
        false,
      );
      assert.deepEqual(namespaceRows.coverage_scope, {
        official_screen_catalog_complete: true,
        catalog_total: 3,
        main_catalog_total: 2,
        external_catalog_total: 1,
        screen_namespaces: ["data", "extrldata"],
        screen_rows_enumerated: 3,
        shell_access_total: 2,
        shell_to_screen_matched_total: 2,
        shell_only_total: 0,
        screen_without_shell_file_tree_total: 1,
        package_access_total: null,
        package_records_included: false,
        details_scope:
          "get_dataset_details는 shell_file_tree_available=true인 dataset/package만 지원",
      });

      const highCursorResult = await client.callTool({
        name: "search_datasets",
        arguments: { cursor: 133_338, limit: 1 },
      });
      assert.equal(highCursorResult.isError, undefined);
      assert.deepEqual(
        highCursorResult.structuredContent as {
          cursor: number;
          next_cursor: number | null;
          returned: number;
          datasets: unknown[];
        },
        {
          source_id: "ai-hub",
          catalog_surface: "official_screen_catalog_with_aihubshell_access_map",
          query: "",
          catalog_total: 3,
          shell_access_total: 2,
          searchable_record_total: 3,
          total_matches: 3,
          cursor: 133338,
          next_cursor: null,
          returned: 0,
          datasets: [],
          coverage_scope: {
            official_screen_catalog_complete: true,
            catalog_total: 3,
            main_catalog_total: 2,
            external_catalog_total: 1,
            screen_namespaces: ["data", "extrldata"],
            screen_rows_enumerated: 3,
            shell_access_total: 2,
            shell_to_screen_matched_total: 2,
            shell_only_total: 0,
            screen_without_shell_file_tree_total: 1,
            package_access_total: null,
            package_records_included: false,
            details_scope:
              "get_dataset_details는 shell_file_tree_available=true인 dataset/package만 지원",
          },
        },
      );

      const packageResult = await client.callTool({
        name: "search_datasets",
        arguments: { query: "여행로그", include_packages: true, limit: 5 },
      });
      assert.equal(
        (
          packageResult.structuredContent as {
            datasets: Array<{ catalog_id: string }>;
          }
        ).datasets[0]?.catalog_id,
        "package:6",
      );

      const packageDetails = await client.callTool({
        name: "get_dataset_details",
        arguments: { dataset_id: "6", kind: "package", limit: 1 },
      });
      assert.equal(packageDetails.isError, undefined);
      const packageFile = (
        packageDetails.structuredContent as {
          files: Array<{ file_sn: string; byte_length: number }>;
        }
      ).files[0];
      assert.deepEqual(packageFile, {
        file_sn: "80001",
        filename: "TS_csv.zip",
        display_size: "394.56 MB",
        byte_length: 413731211,
        byte_length_source: "official_ajax_fileSize",
        shell_estimated_byte_length: 413726147,
        path: ["6.국내 여행로그 분석", "TS_csv.zip"],
      });

      const schema = await client.callTool({
        name: "get_operation_schema",
        arguments: { operation_id: "download_dataset_file" },
      });
      assert.equal(schema.isError, undefined);
      assert.match(JSON.stringify(schema.structuredContent), /AIHUB_API_KEY/);
      assert.match(JSON.stringify(schema.structuredContent), /experimental/);

      const details = await client.callTool({
        name: "get_dataset_details",
        arguments: { dataset_id: "593", limit: 1 },
      });
      assert.equal(details.isError, undefined);
      assert.deepEqual(
        (details.structuredContent as { files: unknown[] }).files,
        [
          {
            file_sn: "51937",
            filename: "TL1.txt",
            display_size: "12 B",
            byte_length: 12,
            byte_length_source: "official_ajax_fileSize",
            shell_estimated_byte_length: 12,
            path: [
              "593.지능형 스마트양식장 통합 데이터(가리비)",
              "01.데이터",
              "1.Training",
              "라벨링데이터",
              "TL1.txt",
            ],
          },
        ],
      );
    },
  );
});

test("AI Hub의 3문자 `│  ` continuation에서도 파일의 전체 부모 경로를 보존한다", async () => {
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(requestUrl(input));
    return url.pathname === "/aihubdata/data/aJaxS3FileList.do"
      ? jsonResponse(THREE_COLUMN_EXACT_FILES)
      : textResponse(THREE_COLUMN_CONTINUATION_TREE, { status: 502 });
  }) as typeof fetch;
  await withClient(
    { fetchImpl, resolveHost: PUBLIC_ADDRESSES, env: {} },
    async (client) => {
      const details = await client.callTool({
        name: "get_dataset_details",
        arguments: { dataset_id: "900", limit: 10 },
      });
      assert.equal(details.isError, undefined);
      const value = details.structuredContent as {
        file_count: number;
        files: Array<{ file_sn: string; path: string[] }>;
      };
      assert.equal(value.file_count, 3);
      assert.deepEqual(value.files, [
        {
          file_sn: "70001",
          filename: "TL.zip",
          display_size: "12 B",
          byte_length: 12,
          byte_length_source: "official_ajax_fileSize",
          shell_estimated_byte_length: 12,
          path: [
            "900.회귀 데이터",
            "01.데이터",
            "1.Training",
            "라벨링데이터",
            "TL.zip",
          ],
        },
        {
          file_sn: "70002",
          filename: "TS.zip",
          display_size: "13 B",
          byte_length: 13,
          byte_length_source: "official_ajax_fileSize",
          shell_estimated_byte_length: 13,
          path: [
            "900.회귀 데이터",
            "01.데이터",
            "1.Training",
            "원천데이터",
            "TS.zip",
          ],
        },
        {
          file_sn: "70003",
          filename: "VL.zip",
          display_size: "14 B",
          byte_length: 14,
          byte_length_source: "official_ajax_fileSize",
          shell_estimated_byte_length: 14,
          path: [
            "900.회귀 데이터",
            "01.데이터",
            "2.Validation",
            "라벨링데이터",
            "VL.zip",
          ],
        },
      ]);
    },
  );
});

test("공식 화면 총계와 열거 행 수가 다르면 검색 결과를 부분 반환하지 않는다", async () => {
  const incompleteMain = MAIN_CATALOG_HTML.replace("데이터셋 (2건)", "데이터셋 (3건)");
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(requestUrl(input));
    if (url.pathname === "/aihubdata/data/list.do") {
      return textResponse(incompleteMain, {
        headers: { "content-type": "text/html" },
      });
    }
    if (url.pathname === "/aihubdata/extrldata/list.do") {
      return textResponse(EXTERNAL_CATALOG_HTML, {
        headers: { "content-type": "text/html" },
      });
    }
    return textResponse(DATASET_LIST, { status: 502 });
  }) as typeof fetch;
  await withClient(
    { fetchImpl, resolveHost: PUBLIC_ADDRESSES, env: {} },
    async (client) => {
      const result = await client.callTool({
        name: "search_datasets",
        arguments: { limit: 10 },
      });
      assert.equal(result.isError, true);
      assert.equal(errorCode(result), "UPSTREAM_RESPONSE_INVALID");
    },
  );
});

test("shell과 exact AJAX의 fileSn·경로가 다르면 details와 다운로드가 fail-closed 된다", async () => {
  const mismatch = structuredClone(EXACT_FILE_LIST);
  mismatch.list[0]!.fileStreCours =
    "593.지능형 스마트양식장 통합 데이터(가리비)/01.데이터/다른경로/TL1.txt";
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(requestUrl(input));
    return url.pathname === "/aihubdata/data/aJaxS3FileList.do"
      ? jsonResponse(mismatch)
      : textResponse(FILE_TREE, { status: 502 });
  }) as typeof fetch;
  await withClient(
    { fetchImpl, resolveHost: PUBLIC_ADDRESSES, env: {} },
    async (client) => {
      const result = await client.callTool({
        name: "get_dataset_details",
        arguments: { dataset_id: "593", limit: 1 },
      });
      assert.equal(result.isError, true);
      assert.equal(errorCode(result), "UPSTREAM_RESPONSE_INVALID");
    },
  );
});

test("임의 URL 인자·경로 탈출·비공개 DNS 결과를 SSRF 경계에서 차단한다", async () => {
  let fetchCount = 0;
  const fetchImpl = (async () => {
    fetchCount += 1;
    return textResponse(DATASET_LIST);
  }) as typeof fetch;

  await withClient(
    { fetchImpl, resolveHost: PUBLIC_ADDRESSES, env: {} },
    async (client) => {
      const arbitraryUrl = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "list_datasets",
          arguments: { url: "http://169.254.169.254/latest/meta-data" },
        },
      });
      assert.equal(arbitraryUrl.isError, true);
      assert.equal(errorCode(arbitraryUrl), "INVALID_ARGUMENT");

      const traversal = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "get_dataset_file_tree",
          arguments: { dataset_key: "../../etc/passwd" },
        },
      });
      assert.equal(traversal.isError, true);
      assert.equal(errorCode(traversal), "INVALID_ARGUMENT");
      assert.equal(fetchCount, 0);

      const invalidDownload = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "download_dataset_file",
          arguments: {
            dataset_key: "593",
            file_sn: "51937",
            url: "http://127.0.0.1/internal",
          },
          confirm_download: true,
        },
      });
      assert.equal(invalidDownload.isError, true);
      assert.equal(errorCode(invalidDownload), "INVALID_ARGUMENT");
      assert.equal(fetchCount, 0);
    },
  );

  await withClient(
    {
      fetchImpl,
      resolveHost: async () => ["127.0.0.1"],
      env: {},
    },
    async (client) => {
      const privateDns = await client.callTool({
        name: "call_api",
        arguments: { operation_id: "list_datasets", arguments: {} },
      });
      assert.equal(privateDns.isError, true);
      assert.equal(errorCode(privateDns), "SSRF_BLOCKED");
      assert.equal(fetchCount, 0);
    },
  );
});

test("사용자 키는 환경변수에서 헤더로만 주입되고 URL·결과·인증 조회에서 제거된다", async () => {
  const runtimeSecret = `runtime-${process.pid}-${Date.now()}-${Math.random()}+/\"?=x`;
  const reflectedVariants = [
    runtimeSecret,
    encodeURIComponent(runtimeSecret),
    new URLSearchParams([["secret", runtimeSecret]])
      .toString()
      .slice("secret=".length),
    JSON.stringify(runtimeSecret).slice(1, -1),
    Buffer.from(runtimeSecret, "utf8").toString("base64"),
  ];
  const urls: string[] = [];
  const observedHeaders: Array<string | null> = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = requestUrl(input);
    urls.push(url);
    observedHeaders.push(new Headers(init?.headers).get("apikey"));
    const parsed = new URL(url);
    if (parsed.pathname === "/info/593.do") return textResponse(FILE_TREE);
    if (parsed.pathname === "/aihubdata/data/aJaxS3FileList.do") {
      return jsonResponse(EXACT_FILE_LIST);
    }
    if (parsed.pathname === "/down/0.6/593.do") {
      assert.equal(parsed.searchParams.get("fileSn"), "51937");
      return textResponse(
        reflectedVariants.map((value, index) => `variant${index}=${value}`).join("\n"),
      );
    }
    throw new Error(`unexpected mock URL ${url}`);
  }) as typeof fetch;

  await withClient(
    {
      fetchImpl,
      resolveHost: PUBLIC_ADDRESSES,
      env: {
        AIHUB_API_KEY: runtimeSecret,
        AIHUB_ALLOW_SMALL_DOWNLOADS: "true",
      },
    },
    async (client) => {
      const result = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "download_dataset_file",
          arguments: { dataset_key: "593", file_sn: "51937" },
          confirm_download: true,
          max_response_bytes: 1024,
        },
      });
      assert.equal(result.isError, undefined);
      const serialized = JSON.stringify(result);
      for (const variant of reflectedVariants) {
        assert.equal(serialized.includes(variant), false);
      }
      assert.match(serialized, /REDACTED/);
      assert.equal(urls.some((url) => url.includes(runtimeSecret)), false);
      assert.equal(observedHeaders.filter((value) => value === null).length, 2);
      assert.equal(
        observedHeaders.filter((value) => value === runtimeSecret).length,
        1,
      );

      const requirements = await client.callTool({
        name: "get_credential_requirements",
        arguments: { operation_id: "download_dataset_file" },
      });
      const credentialResult = JSON.stringify(requirements);
      assert.equal(credentialResult.includes(runtimeSecret), false);
      assert.match(credentialResult, /AIHUB_API_KEY/);
      assert.match(credentialResult, /"present":true/);
    },
  );
});

test("binary 응답이 사용자 키 바이트를 반사하면 결과를 폐기한다", async () => {
  const runtimeSecret = `binary-${process.pid}-${Date.now()}-${Math.random()}`;
  let fetchCount = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    fetchCount += 1;
    const url = new URL(requestUrl(input));
    if (url.pathname === "/info/593.do") return textResponse(FILE_TREE);
    if (url.pathname === "/aihubdata/data/aJaxS3FileList.do") {
      return jsonResponse(EXACT_FILE_LIST);
    }
    return new Response(Buffer.from(`prefix:${runtimeSecret}:suffix`), {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
  }) as typeof fetch;

  await withClient(
    {
      fetchImpl,
      resolveHost: PUBLIC_ADDRESSES,
      env: {
        AIHUB_API_KEY: runtimeSecret,
        AIHUB_ALLOW_SMALL_DOWNLOADS: "true",
      },
    },
    async (client) => {
      const result = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "download_dataset_file",
          arguments: { dataset_key: "593", file_sn: "51937" },
          confirm_download: true,
          max_response_bytes: 1024,
        },
      });
      assert.equal(result.isError, true);
      assert.equal(errorCode(result), "UPSTREAM_RESPONSE_INVALID");
      assert.equal(JSON.stringify(result).includes(runtimeSecret), false);
      assert.equal(fetchCount, 3);
    },
  );
});

test("다운로드는 기본 비활성화되고 공개 트리의 대용량 파일은 키 호출 전에 거부된다", async () => {
  let fetchCount = 0;
  const keyGeneratedAtRuntime = `key-${process.pid}-${Math.random()}`;
  const fetchImpl = (async (input: string | URL | Request) => {
    fetchCount += 1;
    const url = new URL(requestUrl(input));
    if (url.pathname === "/info/593.do") {
      return textResponse(FILE_TREE.replace("12 B", "11 MB"));
    }
    if (url.pathname === "/aihubdata/data/aJaxS3FileList.do") {
      return jsonResponse({
        success: true,
        list: [
          {
            ...EXACT_FILE_LIST.list[0],
            fileSize: 11 * 1024 * 1024,
          },
        ],
      });
    }
    throw new Error(`unexpected mock URL ${url}`);
  }) as typeof fetch;

  await withClient(
    {
      fetchImpl,
      resolveHost: PUBLIC_ADDRESSES,
      env: { AIHUB_API_KEY: keyGeneratedAtRuntime },
    },
    async (client) => {
      const disabled = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "download_dataset_file",
          arguments: { dataset_key: "593", file_sn: "51937" },
          confirm_download: true,
        },
      });
      assert.equal(disabled.isError, true);
      assert.equal(errorCode(disabled), "DOWNLOAD_DISABLED");
      assert.equal(fetchCount, 0);
    },
  );

  await withClient(
    {
      fetchImpl,
      resolveHost: PUBLIC_ADDRESSES,
      env: { AIHUB_ALLOW_SMALL_DOWNLOADS: "true" },
    },
    async (client) => {
      const missingCredential = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "download_dataset_file",
          arguments: { dataset_key: "593", file_sn: "51937" },
          confirm_download: true,
        },
      });
      assert.equal(missingCredential.isError, true);
      assert.equal(errorCode(missingCredential), "CREDENTIAL_MISSING");
      assert.equal(fetchCount, 0);
    },
  );

  await withClient(
    {
      fetchImpl,
      resolveHost: PUBLIC_ADDRESSES,
      env: {
        AIHUB_API_KEY: keyGeneratedAtRuntime,
        AIHUB_ALLOW_SMALL_DOWNLOADS: "true",
      },
    },
    async (client) => {
      const tooLarge = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "download_dataset_file",
          arguments: { dataset_key: "593", file_sn: "51937" },
          confirm_download: true,
          max_response_bytes: 5 * 1024 * 1024,
        },
      });
      assert.equal(tooLarge.isError, true);
      assert.equal(errorCode(tooLarge), "DOWNLOAD_TOO_LARGE");
      assert.equal(
        fetchCount,
        2,
        "공개 shell/AJAX만 조회하고 인증 다운로드는 호출하지 않아야 함",
      );
    },
  );
});

test("상류 timeout과 응답 크기 제한을 MCP 오류 코드로 반환한다", async () => {
  const timeoutFetch = ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => reject(new DOMException("aborted", "AbortError"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    })) as typeof fetch;

  await withClient(
    { fetchImpl: timeoutFetch, resolveHost: PUBLIC_ADDRESSES, env: {} },
    async (client) => {
      const timedOut = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "list_datasets",
          arguments: {},
          timeout_ms: 50,
        },
      });
      assert.equal(timedOut.isError, true);
      assert.equal(errorCode(timedOut), "UPSTREAM_TIMEOUT");
    },
  );

  let dnsFetchCount = 0;
  await withClient(
    {
      fetchImpl: (async () => {
        dnsFetchCount += 1;
        return textResponse(DATASET_LIST);
      }) as typeof fetch,
      resolveHost: () => new Promise<string[]>(() => undefined),
      env: {},
    },
    async (client) => {
      const timedOut = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "list_datasets",
          arguments: {},
          timeout_ms: 50,
        },
      });
      assert.equal(timedOut.isError, true);
      assert.equal(errorCode(timedOut), "UPSTREAM_TIMEOUT");
      assert.equal(dnsFetchCount, 0);
    },
  );

  const largeFetch = (async () =>
    textResponse("small body is never read", {
      headers: { "content-length": "4096" },
    })) as typeof fetch;
  await withClient(
    { fetchImpl: largeFetch, resolveHost: PUBLIC_ADDRESSES, env: {} },
    async (client) => {
      const tooLarge = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "list_datasets",
          arguments: {},
          max_response_bytes: 1024,
        },
      });
      assert.equal(tooLarge.isError, true);
      assert.equal(errorCode(tooLarge), "RESPONSE_TOO_LARGE");
    },
  );

  const exactContentLengthFetch = (async () =>
    jsonResponse(
      { success: true, list: [] },
      { headers: { "content-length": String(16 * 1024 * 1024 + 1) } },
    )) as typeof fetch;
  await withClient(
    {
      fetchImpl: exactContentLengthFetch,
      resolveHost: PUBLIC_ADDRESSES,
      env: {},
    },
    async (client) => {
      const tooLarge = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "get_dataset_exact_file_list",
          arguments: { dataset_key: "593", package_key_empty: "" },
          max_response_bytes: 16 * 1024 * 1024,
        },
      });
      assert.equal(tooLarge.isError, true);
      assert.equal(errorCode(tooLarge), "RESPONSE_TOO_LARGE");
    },
  );

  const streamingFetch = (async () =>
    new Response(new Uint8Array(2048), {
      headers: { "content-type": "text/plain" },
    })) as typeof fetch;
  await withClient(
    { fetchImpl: streamingFetch, resolveHost: PUBLIC_ADDRESSES, env: {} },
    async (client) => {
      const tooLarge = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "list_datasets",
          arguments: {},
          max_response_bytes: 1024,
        },
      });
      assert.equal(tooLarge.isError, true);
      assert.equal(errorCode(tooLarge), "RESPONSE_TOO_LARGE");
    },
  );
});

test("상류 redirect는 목적지를 따라가지 않고 차단한다", async () => {
  let fetchCount = 0;
  const fetchImpl = (async () => {
    fetchCount += 1;
    return new Response(null, {
      status: 302,
      headers: { location: "http://127.0.0.1/internal" },
    });
  }) as typeof fetch;
  await withClient(
    { fetchImpl, resolveHost: PUBLIC_ADDRESSES, env: {} },
    async (client) => {
      const result = await client.callTool({
        name: "call_api",
        arguments: { operation_id: "list_datasets", arguments: {} },
      });
      assert.equal(result.isError, true);
      assert.equal(errorCode(result), "UPSTREAM_REDIRECT_BLOCKED");
      assert.equal(fetchCount, 1);
    },
  );
});

test("unknown operation은 네트워크 호출 없이 거부된다", async () => {
  let fetchCount = 0;
  const fetchImpl = (async () => {
    fetchCount += 1;
    return textResponse(DATASET_LIST);
  }) as typeof fetch;
  await withClient(
    { fetchImpl, resolveHost: PUBLIC_ADDRESSES, env: {} },
    async (client) => {
      const call = await client.callTool({
        name: "call_api",
        arguments: { operation_id: "not_in_manifest", arguments: {} },
      });
      assert.equal(call.isError, true);
      assert.equal(errorCode(call), "UNKNOWN_OPERATION");
      assert.equal(fetchCount, 0);

      const schema = await client.callTool({
        name: "get_operation_schema",
        arguments: { operation_id: "not_in_manifest" },
      });
      assert.equal(schema.isError, true);
      assert.equal(errorCode(schema), "UNKNOWN_OPERATION");
    },
  );
});
