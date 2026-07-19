import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createSourceServer } from "../src/source-mcp/runtime.js";
import { dataGoKrLiveCatalogManifest } from "../src/source-mcp/manifests/data-go-kr-live-catalog.js";
import type { SourceRuntimeDependencies } from "../src/source-mcp/types.js";

type CatalogType = "FILE" | "API" | "STD" | "LINKED";

const TYPES = ["FILE", "API", "STD", "LINKED"] as const;
const PUBLIC_DNS = async () => ["93.184.216.34"];
const TYPE_CONFIG: Record<
  CatalogType,
  { container: string; suffix: string; heading: string }
> = {
  FILE: {
    container: "fileDataList",
    suffix: "fileData.do",
    heading: "데이터 상세",
  },
  API: {
    container: "apiDataList",
    suffix: "openapi.do",
    heading: "오픈API 상세",
  },
  STD: {
    container: "stdDataList",
    suffix: "standard.do",
    heading: "표준데이터 상세",
  },
  LINKED: {
    container: "linkedDataList",
    suffix: "linkedData.do",
    heading: "연계데이터 상세",
  },
};

interface FixtureRecord {
  id: string;
  title: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function recordRows(type: CatalogType, total: number, page: number): FixtureRecord[] {
  const start = (page - 1) * 50;
  const length = Math.max(0, Math.min(50, total - start));
  return Array.from({ length }, (_value, index) => ({
    // The same numeric id may legitimately exist in another type. The public
    // identity must therefore remain TYPE:id.
    id: String(1000 + start + index),
    title: `${type} fixture ${start + index}`,
  }));
}

function catalogHtml(options: {
  type: CatalogType;
  keyword: string;
  page: number;
  total: number;
  rows?: FixtureRecord[];
}): string {
  const { type, keyword, page, total } = options;
  const config = TYPE_CONFIG[type];
  const rows = options.rows ?? recordRows(type, total, page);
  const heading =
    type === "STD"
      ? `표준데이터셋 ${total.toLocaleString("en-US")}개 (${(
          total * 3
        ).toLocaleString("en-US")}건)`
      : `${
          { FILE: "파일데이터", API: "오픈 API", LINKED: "연계데이터셋" }[
            type
          ]
        } (${total.toLocaleString("en-US")}건)`;
  return `<!doctype html><html><body>
    <form id="statusFrm">
      <input id="search-form-d-type" name="dType" value="${type}">
      <input id="search-form-keyword" name="keyword" value="${escapeHtml(keyword)}">
      <input id="search-form-current-page" name="currentPage" value="${page}">
      <input id="search-form-per-page" name="perPage" value="50">
      <input name="sort" value="updtDt">
    </form>
    <section id="${config.container}">
      <div class="tit-group"><h3>${heading}</h3></div>
      <div class="result-list"><ul>${rows
        .map(
          (record) => `<li>
            <dl><dt><a href="/data/${record.id}/${config.suffix}">
              <span class="tagset">JSON</span>
              <span class="title">${escapeHtml(record.title)}</span>
            </a></dt><dd class="publicDataDesc">${type} 설명 ${record.id}</dd></dl>
            <div class="tag-area"><span class="labelset">공공행정</span><span class="labelset">국가기관</span></div>
            <div class="info-data">
              <p><span class="tit">제공기관</span>${type} 제공기관</p>
              <p><span class="tit">수정일</span>2026-07-19</p>
              <p><span class="tit">키워드</span>${type},fixture</p>
            </div>
          </li>`,
        )
        .join("")}</ul></div>
    </section>
  </body></html>`;
}

function landingHtml(type: CatalogType, id: string): string {
  const config = TYPE_CONFIG[type];
  const url = `https://www.data.go.kr/data/${id}/${config.suffix}`;
  const title = type === "LINKED" ? "공공데이터 포털" : `${type} 공식 제목 ${id}`;
  return `<!doctype html><html><head>
    <meta property="og:url" content="${url}">
    <meta property="og:title" content="${title}">
    <meta property="og:description" content="${type} 공식 설명 ${id}">
  </head><body><h2>${config.heading}</h2></body></html>`;
}

function htmlResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html;charset=UTF-8" },
  });
}

function requestUrl(input: string | URL | Request): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

async function withClient(
  dependencies: SourceRuntimeDependencies,
  callback: (client: Client) => Promise<void>,
): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const { server } = createSourceServer(
    "data-go-kr-live-catalog",
    dependencies,
  );
  const client = new Client({
    name: "data-go-kr-live-catalog-source-test",
    version: "0.1.0",
  });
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

test("manifest는 data.go.kr의 exact GET 경로·5개 목록 쿼리·4개 landing만 허용하고 credential이 없다", () => {
  assert.deepEqual(dataGoKrLiveCatalogManifest.allowedHosts, ["www.data.go.kr"]);
  assert.deepEqual(dataGoKrLiveCatalogManifest.credentials, []);
  assert.equal(dataGoKrLiveCatalogManifest.operations.length, 5);
  const list = dataGoKrLiveCatalogManifest.operations.find(
    (operation) => operation.id === "list_catalog_page",
  );
  assert.ok(list);
  assert.equal(list.method, "GET");
  assert.equal(list.hostname, "www.data.go.kr");
  assert.equal(list.pathTemplate, "/tcs/dss/selectDataSetList.do");
  assert.deepEqual(
    list.parameters.map((parameter) => parameter.wireName ?? parameter.name),
    ["dType", "keyword", "sort", "perPage", "currentPage"],
  );
  assert.deepEqual(
    list.parameters.find((parameter) => parameter.name === "d_type")?.enum,
    TYPES,
  );
  assert.deepEqual(
    list.parameters.find((parameter) => parameter.name === "per_page")?.enum,
    [50],
  );
  assert.ok(
    dataGoKrLiveCatalogManifest.operations.every(
      (operation) =>
        operation.hostname === "www.data.go.kr" &&
        operation.credentialId === null &&
        operation.risk === "read",
    ),
  );
});

test("검색은 네 유형 총계를 먼저 읽고 필요한 경계 페이지만 fetch하며 TYPE:id namespace를 보존한다", async () => {
  const totals: Record<CatalogType, number> = {
    FILE: 51,
    API: 2,
    STD: 1,
    LINKED: 1,
  };
  const requested: URL[] = [];
  const unconfiguredSecret = "must-not-be-sent-7f0c4e";
  await withClient(
    {
      env: { DATA_GO_KR_API_KEY: unconfiguredSecret },
      resolveHost: PUBLIC_DNS,
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        requested.push(url);
        assert.equal(url.origin, "https://www.data.go.kr");
        assert.equal(url.pathname, "/tcs/dss/selectDataSetList.do");
        assert.deepEqual([...url.searchParams.keys()], [
          "dType",
          "keyword",
          "sort",
          "perPage",
          "currentPage",
        ]);
        assert.equal(new Headers(init?.headers).has("authorization"), false);
        assert.equal(new Headers(init?.headers).has("apikey"), false);
        assert.equal(url.toString().includes(unconfiguredSecret), false);
        const type = url.searchParams.get("dType") as CatalogType;
        const page = Number(url.searchParams.get("currentPage"));
        return htmlResponse(
          catalogHtml({
            type,
            keyword: url.searchParams.get("keyword") ?? "",
            page,
            total: totals[type],
          }),
        );
      },
    },
    async (client) => {
      const result = structured<{
        matched_total: number;
        next_cursor: number | null;
        namespace_order: string[];
        coverage_scope: {
          type_totals: Record<CatalogType, number>;
          type_total_sum: number;
          four_type_totals_reconciled: boolean;
          fetched_pages: string[];
          credentials_required: boolean;
          actual_source_api_proxy: boolean;
        };
        items: Array<{ dataset_id: string; external_id: string; record_type: string }>;
      }>(
        await client.callTool({
          name: "search_datasets",
          arguments: { query: "주차장 데이터", cursor: 49, limit: 5 },
        }),
      );
      assert.equal(result.matched_total, 55);
      assert.equal(result.next_cursor, 54);
      assert.deepEqual(result.namespace_order, TYPES);
      assert.deepEqual(result.coverage_scope.type_totals, totals);
      assert.equal(result.coverage_scope.type_total_sum, 55);
      assert.equal(result.coverage_scope.four_type_totals_reconciled, true);
      assert.equal(result.coverage_scope.credentials_required, false);
      assert.equal(result.coverage_scope.actual_source_api_proxy, false);
      assert.deepEqual(result.items.map((item) => item.dataset_id), [
        "FILE:1049",
        "FILE:1050",
        "API:1000",
        "API:1001",
        "STD:1000",
      ]);
      assert.deepEqual(result.coverage_scope.fetched_pages, [
        "API:1",
        "FILE:1",
        "FILE:2",
        "LINKED:1",
        "STD:1",
      ]);
      assert.equal(requested.length, 5);
      assert.ok(
        requested.every(
          (url) => url.searchParams.get("keyword") === "주차장 데이터",
        ),
      );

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
      assert.equal(JSON.stringify(requirements).includes(unconfiguredSecret), false);
    },
  );
});

test("빈 검색과 마지막 cursor는 네 첫 페이지만 확인하고 빈 slice를 정확히 반환한다", async () => {
  let fetchCount = 0;
  await withClient(
    {
      env: {},
      resolveHost: PUBLIC_DNS,
      fetchImpl: async (input) => {
        fetchCount += 1;
        const url = requestUrl(input);
        const type = url.searchParams.get("dType") as CatalogType;
        return htmlResponse(
          catalogHtml({
            type,
            keyword: url.searchParams.get("keyword") ?? "",
            page: 1,
            total: 0,
          }),
        );
      },
    },
    async (client) => {
      const empty = structured<{
        matched_total: number;
        next_cursor: null;
        items: unknown[];
      }>(
        await client.callTool({
          name: "search_datasets",
          arguments: { query: "no-results", cursor: 9_999, limit: 50 },
        }),
      );
      assert.equal(empty.matched_total, 0);
      assert.equal(empty.next_cursor, null);
      assert.deepEqual(empty.items, []);
      assert.equal(fetchCount, 4);
    },
  );
});

test("페이지 행수·페이지 사이 총계·같은 TYPE:id 중복이 바뀌면 모두 fail-closed 한다", async (t) => {
  const runFailure = async (
    mode: "row-count" | "total-change" | "duplicate",
  ): Promise<void> => {
    await withClient(
      {
        env: {},
        resolveHost: PUBLIC_DNS,
        fetchImpl: async (input) => {
          const url = requestUrl(input);
          const type = url.searchParams.get("dType") as CatalogType;
          const page = Number(url.searchParams.get("currentPage"));
          let total = type === "FILE" ? 51 : 0;
          let rows = recordRows(type, total, page);
          if (mode === "row-count" && type === "FILE" && page === 1) {
            rows = rows.slice(0, 49);
          }
          if (mode === "total-change" && type === "FILE" && page === 2) {
            total = 52;
            rows = recordRows(type, total, page);
          }
          if (mode === "duplicate" && type === "FILE" && page === 2) {
            rows = [{ id: "1000", title: "duplicate from page one" }];
          }
          return htmlResponse(
            catalogHtml({
              type,
              keyword: url.searchParams.get("keyword") ?? "",
              page,
              total,
              rows,
            }),
          );
        },
      },
      async (client) => {
        const result = await client.callTool({
          name: "search_datasets",
          arguments: { cursor: mode === "row-count" ? 0 : 50, limit: 1 },
        });
        assert.equal(result.isError, true);
        assert.equal(errorCode(result), "UPSTREAM_RESPONSE_INVALID");
      },
    );
  };

  await t.test("첫 페이지 행수 불일치", () => runFailure("row-count"));
  await t.test("후속 페이지 보고 총계 변경", () => runFailure("total-change"));
  await t.test("후속 페이지 같은 TYPE:id 중복", () => runFailure("duplicate"));
});

test("get_dataset_details는 안전한 TYPE:id만 받아 exact landing URL·표지·기본 메타만 반환한다", async () => {
  const requested: URL[] = [];
  await withClient(
    {
      env: {},
      resolveHost: PUBLIC_DNS,
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        requested.push(url);
        const match = url.pathname.match(
          /^\/data\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/(fileData|openapi|standard|linkedData)\.do$/,
        );
        assert.ok(match?.[1] && match[2]);
        const type = {
          fileData: "FILE",
          openapi: "API",
          standard: "STD",
          linkedData: "LINKED",
        }[match[2]] as CatalogType;
        return htmlResponse(landingHtml(type, match[1]));
      },
    },
    async (client) => {
      const details = structured<{
        dataset_id: string;
        landing_url: string;
        official_page_verified: boolean;
        basic_metadata: { title: string | null; description: string | null };
        list_record_contract: string[];
      }>(
        await client.callTool({
          name: "get_dataset_details",
          arguments: { dataset_id: "API:1000", kind: "dataset" },
        }),
      );
      assert.equal(details.dataset_id, "API:1000");
      assert.equal(
        details.landing_url,
        "https://www.data.go.kr/data/1000/openapi.do",
      );
      assert.equal(details.official_page_verified, true);
      assert.equal(details.basic_metadata.title, "API 공식 제목 1000");
      assert.equal(details.basic_metadata.description, "API 공식 설명 1000");
      assert.ok(details.list_record_contract.includes("provider_name"));
      assert.equal(requested.length, 1);

      const linked = structured<{
        basic_metadata: { title: null; title_source: string };
      }>(
        await client.callTool({
          name: "get_dataset_details",
          arguments: { dataset_id: "LINKED:OT5EH10012030D12149" },
        }),
      );
      assert.equal(linked.basic_metadata.title, null);
      assert.equal(
        linked.basic_metadata.title_source,
        "not_exposed_as_dataset_specific_og:title",
      );

      const unsafe = await client.callTool({
        name: "get_dataset_details",
        arguments: { dataset_id: "OTHER:1000" },
      });
      assert.equal(unsafe.isError, true);
      assert.equal(errorCode(unsafe), "INVALID_ARGUMENT");
      assert.equal(requested.length, 2);

      const packageKind = await client.callTool({
        name: "get_dataset_details",
        arguments: { dataset_id: "FILE:1000", kind: "package" },
      });
      assert.equal(packageKind.isError, true);
      assert.equal(errorCode(packageKind), "INVALID_ARGUMENT");
      assert.equal(requested.length, 2);

      const arbitrary = await client.callTool({
        name: "call_api",
        arguments: {
          operation_id: "get_api_landing",
          arguments: {
            dataset_id: "1000",
            url: "http://169.254.169.254/latest/meta-data",
          },
        },
      });
      assert.equal(arbitrary.isError, true);
      assert.equal(errorCode(arbitrary), "INVALID_ARGUMENT");
      assert.equal(requested.length, 2);
    },
  );
});
