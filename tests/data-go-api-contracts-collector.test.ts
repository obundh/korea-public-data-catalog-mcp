import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  buildLegacyOperationRequest,
  collectDataGoApiContracts,
  dataGoApiPageUrl,
  DATA_GO_API_CONTRACT_SOURCE_ID,
  type DataGoApiCollectorAudit,
  type DataGoApiContractInventoryRecord,
  type DataGoApiItemResult,
  type DataGoApiMetadataRow,
  type DataGoHttpClient,
  type DataGoHttpRequest,
  type DataGoHttpResponse,
  type DataGoRawEvidenceRecord,
} from "../scripts/inventory/data-go-api-contracts-collector-lib.js";
import { canonicalJson } from "../scripts/inventory/data-go-api-contracts-lib.js";
import { DataGoResourceBudgetExceededError } from "../scripts/inventory/data-go-api-contract-resource-budget.js";
import {
  assertExpectedMetadataApiCount,
  buildDataGoMetadataParentProvenance,
  dataGoMetadataParentAggregateSha256,
  DataGoApiContractRunStore,
  finalizeDataGoApiContractRun,
  loadDataGoApiMetadataRows,
  persistDataGoRawArtifacts,
  readDataGoApiContractStagingSnapshot,
  readDataGoApiContractRunPublicationState,
  upsertDataGoApiContractSource,
  upsertDataGoApiCountReconciliations,
} from "../scripts/inventory/data-go-api-contracts-store.js";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function metadata(apiId: string, title = `API ${apiId}`): DataGoApiMetadataRow {
  return {
    apiId,
    externalId: `api:${apiId}`,
    title,
    description: `${title} description`,
    providerCode: `P${apiId}`,
    providerName: `Provider ${apiId}`,
    landingUrl: dataGoApiPageUrl(apiId),
    payloadSha256: sha256(`metadata:${apiId}`),
    lastRunId: "metadata-run",
  };
}

test("full collector preflight requires all 12,061 active metadata API IDs", () => {
  assert.throws(
    () => assertExpectedMetadataApiCount([metadata("1")]),
    /Expected 12061 active metadata APIs, found 1/,
  );
  assert.doesNotThrow(() =>
    assertExpectedMetadataApiCount(
      Array.from({ length: 12_061 }, (_value, index) =>
        metadata(String(index + 1)),
      ),
    ),
  );
});

test("collector preflight bounds concurrency, retries, timeouts, and repeated metadata text", async () => {
  const baseOptions = {
    expectedApiCount: 1,
    concurrency: 1,
    retries: 1,
    timeoutMs: 2_000,
    maxApis: null,
  };
  const dependencies = {
    httpClient: async () => {
      throw new Error("preflight should run before HTTP");
    },
    evidenceSink: { write: async () => {} },
  };
  await assert.rejects(
    collectDataGoApiContracts(
      [metadata("1")],
      { ...baseOptions, concurrency: 65 },
      dependencies,
    ),
    /concurrency must not exceed 64/u,
  );
  await assert.rejects(
    collectDataGoApiContracts(
      [metadata("1")],
      { ...baseOptions, retries: 11 },
      dependencies,
    ),
    /retries must not exceed 10/u,
  );
  await assert.rejects(
    collectDataGoApiContracts(
      [metadata("1")],
      { ...baseOptions, timeoutMs: 300_001 },
      dependencies,
    ),
    /timeoutMs must not exceed 300000/u,
  );
  await assert.rejects(
    collectDataGoApiContracts(
      [{ ...metadata("1"), title: "가".repeat(1_366) }],
      baseOptions,
      dependencies,
    ),
    /metadata title .* exceeds 4096 UTF-8 bytes/u,
  );
});

test("metadata parent aggregate is order-stable and changes only with parent payload", () => {
  const first = metadata("1");
  const second = metadata("2");
  const forward = dataGoMetadataParentAggregateSha256([first, second]);
  assert.equal(
    dataGoMetadataParentAggregateSha256([second, first]),
    forward,
  );
  assert.notEqual(
    dataGoMetadataParentAggregateSha256([
      first,
      { ...second, payloadSha256: sha256("changed parent payload") },
    ]),
    forward,
  );
  assert.throws(
    () => dataGoMetadataParentAggregateSha256([first, first]),
    /duplicate API IDs/,
  );
});

function response(
  request: DataGoHttpRequest,
  status: number,
  body: string,
  contentType = "text/html; charset=utf-8",
): DataGoHttpResponse {
  return {
    url: request.url,
    status,
    contentType,
    body,
    fetchedAt: "2026-07-19T00:00:00.000Z",
  };
}

test("global resource-budget exhaustion aborts workers without retries", async () => {
  let calls = 0;
  let evidenceWrites = 0;
  await assert.rejects(
    collectDataGoApiContracts(
      [metadata("9101"), metadata("9102"), metadata("9103")],
      {
        expectedApiCount: 3,
        concurrency: 3,
        retries: 4,
        timeoutMs: 2_000,
        maxApis: null,
      },
      {
        httpClient: async () => {
          calls += 1;
          throw new DataGoResourceBudgetExceededError("run response limit reached");
        },
        evidenceSink: {
          write: async () => {
            evidenceWrites += 1;
          },
        },
        sleep: async () => {},
      },
    ),
    (error: unknown) =>
      error instanceof DataGoResourceBudgetExceededError &&
      error.message === "run response limit reached",
  );
  assert.equal(calls, 3);
  assert.equal(evidenceWrites, 0);
});

test("raw evidence persistence failures abort collection immediately", async () => {
  let calls = 0;
  let evidenceWrites = 0;
  await assert.rejects(
    collectDataGoApiContracts(
      [metadata("9201")],
      {
        expectedApiCount: 1,
        concurrency: 1,
        retries: 4,
        timeoutMs: 2_000,
        maxApis: null,
      },
      {
        httpClient: async (request) => {
          calls += 1;
          return response(
            request,
            200,
            pageShell(
              "9201",
              "uddi:evidence-failure",
              `<table><tr><th>URL</th><td><a href="https://owner.example.go.kr/api">URL</a></td></tr></table>`,
              "LINK",
            ),
          );
        },
        evidenceSink: {
          write: async () => {
            evidenceWrites += 1;
            throw new Error("disk write failed");
          },
        },
        sleep: async () => {},
      },
    ),
    /RAW_EVIDENCE_WRITE_FAILED:disk write failed/u,
  );
  assert.equal(calls, 1);
  assert.equal(evidenceWrites, 1);
});

function pageShell(
  apiId: string,
  detailPk: string,
  body: string,
  apiType = "REST",
): string {
  return `
    <input id="publicDataDetailPk" value="${detailPk}" />
    <input id="publicDataPk" value="${apiId}" />
    <table><tr><th>API 유형</th><td>${apiType}</td></tr></table>
    ${body}`;
}

function legacyFragment(sequence: string, protocol: "http" | "https"): string {
  return `
    <div id="open-api-detail-result">
      <h4 class="tit">Operation ${sequence} description</h4>
      <div class="box-gray"><ul>
        <li><strong>활용승인 절차</strong> 개발단계 : 자동승인</li>
        <li><strong>신청가능 트래픽</strong> 개발계정 : 1,000</li>
        <li><strong>서비스URL</strong> ${protocol}://apis.example.go.kr/service/${sequence}</li>
      </ul></div>
      <h4 class="tit">요청변수(Request Parameter)</h4>
      <div class="col-table"><table><tbody>
        <tr><td>인증키</td><td>serviceKey</td><td>100</td><td>필수</td><td></td><td>인증키</td></tr>
        <tr><td>페이지</td><td>pageNo</td><td>4</td><td>옵션</td><td>1</td><td>페이지</td></tr>
      </tbody></table></div>
      <h4 class="tit">출력결과(Response Element)</h4>
      <div class="col-table"><table><tbody>
        <tr><td>결과코드</td><td>resultCode</td><td>4</td><td>필수</td><td>00</td><td>결과코드</td></tr>
      </tbody></table></div>
    </div>`;
}

function fixtureClient(calls: DataGoHttpRequest[]): DataGoHttpClient {
  const inlineSpec = {
    swagger: "2.0",
    host: "apis.data.go.kr/inline",
    schemes: ["https"],
    paths: {
      "/items": {
        get: {
          parameters: [
            { name: "serviceKey", in: "query", required: true, type: "string" },
          ],
          responses: {
            "200": {
              description: "ok",
              schema: {
                type: "object",
                properties: { resultCode: { type: "string" } },
              },
            },
          },
        },
      },
    },
  };
  const externalSpec = {
    openapi: "3.0.3",
    servers: [{ url: "http://owner.example.go.kr/v1" }],
    paths: {
      "/search": {
        post: {
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { query: { type: "string" } },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { total: { type: "integer" } },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  return async (request) => {
    calls.push(structuredClone(request));
    const url = new URL(request.url);
    const pageMatch = url.pathname.match(/^\/data\/(\d+)\/openapi\.do$/);
    if (request.method === "GET" && pageMatch) {
      const apiId = pageMatch[1];
      if (apiId === "1001") {
        return response(
          request,
          200,
          pageShell(
            apiId,
            "uddi:legacy",
            `<select id="open_api_detail_select">
              <option value="11">First</option><option value="12">Second</option>
             </select><script>var swaggerUrl=''; var swaggerJson=\`\`;</script>`,
          ),
        );
      }
      if (apiId === "1002") {
        return response(
          request,
          200,
          pageShell(
            apiId,
            "uddi:inline",
            `<script>var swaggerUrl=''; var swaggerJson=\`${JSON.stringify(inlineSpec)}\`;</script>`,
          ),
        );
      }
      if (apiId === "1003") {
        return response(
          request,
          200,
          pageShell(
            apiId,
            "uddi:external",
            `<script>var swaggerUrl='https://spec.example.go.kr/openapi.json'; var swaggerJson=\`\`;</script>`,
          ),
        );
      }
      if (apiId === "1004") {
        return response(
          request,
          200,
          pageShell(
            apiId,
            "uddi:link",
            `<table><tr><th>URL</th><td><a class="link-api-btn"
              onclick="fn_LinkApiRequest('uddi:link')"
              href="https://owner.example.go.kr/api/guide">URL</a></td></tr></table>`,
            "LINK",
          ),
        );
      }
      if (apiId === "1005") {
        return response(
          request,
          404,
          "<main>요청하신 페이지를 찾을 수 없습니다.</main>",
        );
      }
    }
    if (
      request.method === "POST" &&
      request.url.endsWith("/tcs/dss/selectApiDetailFunction.do")
    ) {
      const sequence = request.form?.oprtinSeqNo;
      if (sequence === "11") return response(request, 200, legacyFragment("11", "http"));
      if (sequence === "12") return response(request, 200, legacyFragment("12", "https"));
    }
    if (request.url === "https://spec.example.go.kr/openapi.json") {
      return response(
        request,
        200,
        JSON.stringify(externalSpec),
        "application/json",
      );
    }
    throw new Error(`unhandled fixture request: ${request.method} ${request.url}`);
  };
}

test("collector blocks an active-parent tombstone while reconciling all usable modes", async () => {
  const calls: DataGoHttpRequest[] = [];
  const evidence: DataGoRawEvidenceRecord[] = [];
  const rows = ["1001", "1002", "1003", "1004", "1005"].map((id) =>
    metadata(id),
  );
  const result = await collectDataGoApiContracts(
    rows,
    {
      expectedApiCount: 5,
      concurrency: 3,
      retries: 2,
      timeoutMs: 2_000,
      maxApis: null,
    },
    {
      httpClient: fixtureClient(calls),
      evidenceSink: {
        write: async (record) => {
          evidence.push(record);
        },
      },
      sleep: async () => {},
    },
  );

  assert.equal(result.audit.status, "PARTIAL");
  assert.equal(result.audit.metadataIdsExact, true);
  assert.equal(result.audit.rawOpenapiPageResponseCount, 5);
  assert.equal(result.audit.terminalApiCount, 4);
  assert.deepEqual(result.audit.stateCounts, {
    LEGACY_OPERATION_FRAGMENTS: 1,
    INLINE_SWAGGER: 1,
    EXTERNAL_SWAGGER: 1,
    LINK: 1,
    WITHDRAWN: 0,
    UPSTREAM_MISSING: 1,
  });
  assert.equal(result.audit.discoveredOperationCount, 4);
  assert.equal(result.audit.parsedOperationCount, 4);
  assert.equal(result.audit.completeOperationCount, 4);
  assert.equal(result.audit.blockers.length, 1);
  assert.deepEqual(
    { ...result.audit.blockers[0], reason: undefined },
    {
    apiId: "1005",
    kind: "UPSTREAM_MISSING",
    reason: undefined,
    blockingForComplete: true,
    discoveredMode: null,
    },
  );
  assert.match(
    result.audit.blockers[0]?.reason ?? "",
    /^ACTIVE_PARENT_WITHDRAWN_DETAIL:PORTAL_REMOVAL_SHELL:HTTP_404:/,
  );
  assert.equal(
    result.records.filter((record) => record.recordType === "DATA_GO_KR_API_OPERATION")
      .length,
    4,
  );
  assert.equal(
    result.records.find((record) => record.recordType === "DATA_GO_KR_API_LINK")
      ?.payload.official_outbound_url,
    "https://owner.example.go.kr/api/guide",
  );
  assert.deepEqual(
    new Set(
      evidence
        .filter((record) => record.evidenceKind === "OPENAPI_PAGE")
        .map((record) => record.apiId),
    ),
    new Set(["1001", "1002", "1003", "1004", "1005"]),
  );
  assert.equal(
    evidence.filter(
      (record) =>
        record.evidenceKind === "OPENAPI_PAGE" && record.apiId === "1005",
    ).length,
    2,
  );
  assert.equal(
    evidence.filter((record) => record.evidenceKind === "LEGACY_OPERATION_FRAGMENT")
      .length,
    2,
  );
  assert.equal(
    evidence.filter((record) => record.evidenceKind === "EXTERNAL_SWAGGER").length,
    1,
  );
  const externalEvidence = evidence.find(
    (record) => record.evidenceKind === "EXTERNAL_SWAGGER",
  );
  assert.equal(
    result.items.find((item) => item.apiId === "1003")?.externalSwaggerSha256,
    externalEvidence?.responseSha256,
  );
  for (const record of result.records) {
    assert.equal("parent_last_run_id" in record.payload, false);
    assert.equal("page_sha256" in record.payload, false);
    assert.equal("external_swagger_sha256" in record.payload, false);
  }
  const legacyPosts = calls.filter(
    (request) => request.method === "POST" && request.form?.oprtinSeqNo,
  );
  assert.deepEqual(
    legacyPosts.map((request) => request.form),
    [
      {
        oprtinSeqNo: "11",
        publicDataDetailPk: "uddi:legacy",
        publicDataPk: "1001",
      },
      {
        oprtinSeqNo: "12",
        publicDataDetailPk: "uddi:legacy",
        publicDataPk: "1001",
      },
    ],
  );
});

test("semantic contract payload excludes parent run IDs and raw response hashes", async () => {
  const collect = async (
    lastRunId: string,
    parentPayloadSha256: string,
    volatileShellValue: string,
  ) => {
    const row = { ...metadata("1004"), lastRunId, payloadSha256: parentPayloadSha256 };
    return collectDataGoApiContracts(
      [row],
      {
        expectedApiCount: 1,
        concurrency: 1,
        retries: 1,
        timeoutMs: 2_000,
        maxApis: null,
      },
      {
        httpClient: async (request) =>
          response(
            request,
            200,
            pageShell(
              row.apiId,
              "uddi:semantic",
              `<div data-volatile="${volatileShellValue}"></div>
               <table><tr><th>URL</th><td><a class="link-api-btn"
                 onclick="fn_LinkApiRequest('uddi:semantic')"
                 href="https://owner.example.go.kr/stable">URL</a></td></tr></table>`,
              "LINK",
            ),
          ),
        evidenceSink: { write: async () => {} },
      },
    );
  };

  const first = await collect("metadata-run-a", sha256("parent-a"), "one");
  const second = await collect("metadata-run-b", sha256("parent-b"), "two");
  assert.notEqual(first.items[0]?.pageSha256, second.items[0]?.pageSha256);
  assert.deepEqual(first.records, second.records);
  assert.equal("parent_payload_sha256" in (first.records[0]?.payload ?? {}), false);
});

test("external Swagger retries are raw-evidenced and only parsed success can complete", async () => {
  const row = metadata("2001");
  const evidence: DataGoRawEvidenceRecord[] = [];
  let externalAttempts = 0;
  const client: DataGoHttpClient = async (request) => {
    if (request.url === row.landingUrl) {
      return response(
        request,
        200,
        pageShell(
          row.apiId,
          "uddi:retry",
          `<script>var swaggerUrl='https://spec.example.go.kr/retry.json'; var swaggerJson=\`\`;</script>`,
        ),
      );
    }
    externalAttempts += 1;
    if (externalAttempts === 1) return response(request, 503, "retry");
    return response(
      request,
      200,
      JSON.stringify({
        openapi: "3.0.3",
        servers: [{ url: "https://api.example.go.kr" }],
        paths: { "/ok": { get: { responses: { "204": { description: "ok" } } } } },
      }),
      "application/json",
    );
  };
  const result = await collectDataGoApiContracts(
    [row],
    {
      expectedApiCount: 1,
      concurrency: 1,
      retries: 2,
      timeoutMs: 2_000,
      maxApis: null,
    },
    {
      httpClient: client,
      evidenceSink: { write: async (record) => void evidence.push(record) },
      sleep: async () => {},
    },
  );
  assert.equal(result.audit.status, "COMPLETE");
  assert.equal(externalAttempts, 2);
  assert.deepEqual(
    evidence
      .filter((record) => record.evidenceKind === "EXTERNAL_SWAGGER")
      .map((record) => [record.attempt, record.response?.status, record.validationError]),
    [
      [1, 503, "HTTP_503"],
      [2, 200, null],
    ],
  );
});

test("inline Swagger strict failures preserve directly declared operations without resolving refs", async () => {
  const row = metadata("2002");
  const document = {
    swagger: "2.0",
    host: "api.example.go.kr",
    schemes: ["https"],
    paths: {
      "/items": {
        get: {
          operationId: "listItems",
          parameters: [
            { name: "serviceKey", in: "query", required: true, type: "string" },
          ],
          responses: {
            "200": {
              description: "ok",
              schema: { $ref: "#/definitions/MissingItems" },
            },
          },
        },
      },
    },
  };
  const result = await collectDataGoApiContracts(
    [row],
    {
      expectedApiCount: 1,
      concurrency: 1,
      retries: 1,
      timeoutMs: 2_000,
      maxApis: null,
    },
    {
      httpClient: async (request) =>
        response(
          request,
          200,
          pageShell(
            row.apiId,
            "uddi:inline-partial",
            `<script>var swaggerUrl=''; var swaggerJson=\`${JSON.stringify(document)}\`;</script>`,
          ),
        ),
      evidenceSink: { write: async () => {} },
      sleep: async () => {},
    },
  );

  assert.equal(result.audit.status, "PARTIAL");
  assert.equal(result.audit.discoveredOperationCount, 1);
  assert.equal(result.audit.parsedOperationCount, 0);
  assert.equal(result.audit.completeOperationCount, 0);
  assert.match(
    result.audit.partialReasons.join(" "),
    /OPERATION_PARSE_RECONCILIATION_FAILED:0\/1/u,
  );
  const operation = result.records.find(
    (record) => record.recordType === "DATA_GO_KR_API_OPERATION",
  );
  assert.equal(
    operation?.externalId,
    `api:${row.apiId}:partial:swagger:get:24fc235ea8e9efc40263`,
  );
  assert.equal(operation?.checklistStatus, "BLOCKED_UPSTREAM");
  assert.equal(operation?.payload.contract_complete, false);
  assert.equal(
    operation?.payload.preservation_mode,
    "DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION",
  );
  assert.deepEqual(operation?.payload.preserved_references, [
    {
      location: "#/paths/~1items/get/responses/200/schema/$ref",
      reference: "#/definitions/MissingItems",
      kind: "LOCAL",
    },
  ]);
  assert.match(
    result.items[0]?.blocker?.reason ?? "",
    /^INLINE_SWAGGER_PARSE_FAILED:UNRESOLVED_LOCAL_REF:/u,
  );
});

test("external Swagger strict failures retain source-hashed direct operations", async () => {
  const row = metadata("2003");
  const externalUrl = "https://spec.example.go.kr/dangling.json";
  const documentSource = JSON.stringify({
    openapi: "3.0.3",
    servers: [{ url: "https://api.example.go.kr" }],
    paths: {
      "/search": {
        post: {
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/MissingResult" },
                },
              },
            },
          },
        },
      },
    },
  });
  const evidence: DataGoRawEvidenceRecord[] = [];
  const result = await collectDataGoApiContracts(
    [row],
    {
      expectedApiCount: 1,
      concurrency: 1,
      retries: 2,
      timeoutMs: 2_000,
      maxApis: null,
    },
    {
      httpClient: async (request) =>
        request.url === row.landingUrl
          ? response(
              request,
              200,
              pageShell(
                row.apiId,
                "uddi:external-partial",
                `<script>var swaggerUrl='${externalUrl}'; var swaggerJson=\`\`;</script>`,
              ),
            )
          : response(request, 200, documentSource, "application/json"),
      evidenceSink: {
        write: async (record) => {
          evidence.push(record);
        },
      },
      sleep: async () => {},
    },
  );

  const expectedDocumentSha256 = sha256(documentSource);
  assert.equal(result.audit.discoveredOperationCount, 1);
  assert.equal(result.audit.parsedOperationCount, 0);
  assert.equal(result.audit.completeOperationCount, 0);
  assert.equal(
    evidence.filter((record) => record.evidenceKind === "EXTERNAL_SWAGGER").length,
    1,
  );
  assert.equal(result.items[0]?.externalSwaggerSha256, expectedDocumentSha256);
  const operation = result.records.find(
    (record) => record.recordType === "DATA_GO_KR_API_OPERATION",
  );
  assert.equal(operation?.payload.swagger_document_sha256, expectedDocumentSha256);
  assert.equal(
    operation?.payload.swagger_document_hash_basis,
    "DECODED_TEXT_UTF8",
  );
  assert.deepEqual(operation?.payload.response_status_codes, ["200"]);
  assert.match(
    result.items[0]?.blocker?.reason ?? "",
    /^EXTERNAL_SWAGGER_PARSE_FAILED:UNRESOLVED_LOCAL_REF:/u,
  );
});

test("an exact empty inline paths object is classified before host normalization", async () => {
  const row = metadata("2004");
  const result = await collectDataGoApiContracts(
    [row],
    {
      expectedApiCount: 1,
      concurrency: 1,
      retries: 1,
      timeoutMs: 2_000,
      maxApis: null,
    },
    {
      httpClient: async (request) =>
        response(
          request,
          200,
          pageShell(
            row.apiId,
            "uddi:empty-paths",
            `<script>var swaggerUrl=''; var swaggerJson=\`${JSON.stringify({ swagger: "2.0", paths: {} })}\`;</script>`,
          ),
        ),
      evidenceSink: { write: async () => {} },
      sleep: async () => {},
    },
  );

  assert.equal(result.audit.discoveredOperationCount, 0);
  assert.equal(
    result.items[0]?.blocker?.reason,
    "INLINE_SWAGGER_PARSE_FAILED:INLINE_SWAGGER_HAS_NO_OPERATIONS",
  );
  assert.equal(
    result.records.filter((record) => record.recordType === "DATA_GO_KR_API_OPERATION")
      .length,
    0,
  );
});

test("catalog metadata-only pages become explicit nonterminal blockers without fetching JSON-LD", async () => {
  const rows = [metadata("15108532"), metadata("15119028")];
  const evidence: DataGoRawEvidenceRecord[] = [];
  let calls = 0;
  const result = await collectDataGoApiContracts(
    rows,
    {
      expectedApiCount: 2,
      concurrency: 2,
      retries: 1,
      timeoutMs: 2_000,
      maxApis: null,
    },
    {
      httpClient: async (request) => {
        calls += 1;
        const apiId = new URL(request.url).pathname.split("/")[2] ?? "";
        const suspension = apiId === "15108532"
          ? `<meta property="og:description"
               content="API \uC11C\uBE44\uC2A4 \uC81C\uACF5\uC744 \uC77C\uC2DC \uC911\uB2E8\uD569\uB2C8\uB2E4." />`
          : "";
        return response(
          request,
          200,
          pageShell(
            apiId,
            `uddi:${apiId}`,
            `${suspension}
             <a href="/catalog/${apiId}/openapi.json">schema.org</a>
             <script>var swaggerUrl=''; var swaggerJson=\`\`;</script>`,
          ),
        );
      },
      evidenceSink: {
        write: async (record) => void evidence.push(record),
      },
      sleep: async () => {},
    },
  );

  assert.equal(calls, 2);
  assert.deepEqual(
    [...new Set(evidence.map((record) => record.evidenceKind))],
    ["OPENAPI_PAGE"],
  );
  assert.equal(result.audit.terminalApiCount, 0);
  assert.equal(result.audit.discoveredOperationCount, 0);
  assert.equal(result.audit.stateCounts.UPSTREAM_MISSING, 2);
  const suspended = result.items.find((item) => item.apiId === "15108532");
  assert.equal(
    suspended?.blocker?.reason,
    "SERVICE_TEMPORARILY_SUSPENDED_NO_OPERATION_CONTRACT",
  );
  const metadataOnly = result.items.find((item) => item.apiId === "15119028");
  assert.equal(
    metadataOnly?.blocker?.reason,
    "CATALOG_METADATA_ONLY_NO_API_CONTRACT",
  );
  assert.equal(metadataOnly?.terminalComplete, false);
  assert.equal(
    metadataOnly?.blocker?.catalogMetadataUrl,
    "https://www.data.go.kr/catalog/15119028/openapi.json",
  );
  assert.equal(
    result.records.find((record) => record.externalId === "api:15119028:blocker")
      ?.payload.catalog_metadata_url,
    "https://www.data.go.kr/catalog/15119028/openapi.json",
  );
});

test("UPSTREAM_MISSING and max-api caps remain PARTIAL", async () => {
  const missing = metadata("3001");
  const missingResult = await collectDataGoApiContracts(
    [missing],
    {
      expectedApiCount: 1,
      concurrency: 1,
      retries: 2,
      timeoutMs: 2_000,
      maxApis: null,
    },
    {
      httpClient: async (request) => response(request, 503, "maintenance"),
      evidenceSink: { write: async () => {} },
      sleep: async () => {},
    },
  );
  assert.equal(missingResult.audit.status, "PARTIAL");
  assert.equal(missingResult.audit.stateCounts.UPSTREAM_MISSING, 1);
  assert.match(missingResult.audit.partialReasons.join(" "), /BLOCKING_UPSTREAM_RECORDS/);
  assert.equal(
    missingResult.records[0]?.recordType,
    "DATA_GO_KR_API_CONTRACT_BLOCKER",
  );

  const rows = [metadata("4001"), metadata("4002")];
  const capped = await collectDataGoApiContracts(
    rows,
    {
      expectedApiCount: 2,
      concurrency: 2,
      retries: 1,
      timeoutMs: 2_000,
      maxApis: 1,
    },
    {
      httpClient: async (request) => {
        const apiId = new URL(request.url).pathname.split("/")[2] ?? "";
        return response(
          request,
          200,
          pageShell(
            apiId,
            `uddi:${apiId}`,
            `<a class="link-api-btn" onclick="fn_LinkApiRequest('uddi:${apiId}')"
              href="https://owner.example.go.kr/${apiId}">link</a>`,
            "LINK",
          ),
        );
      },
      evidenceSink: { write: async () => {} },
    },
  );
  assert.equal(capped.audit.status, "PARTIAL");
  assert.equal(capped.audit.selectedApiCount, 1);
  assert.match(capped.audit.partialReasons.join(" "), /MAX_APIS_CAP_APPLIED/);
});

test("legacy POST form is exact and contains no credential value", () => {
  const row = metadata("5001");
  const request = buildLegacyOperationRequest(
    row,
    {
      publicDataPk: "5001",
      publicDataDetailPk: "uddi:5001",
      apiType: "REST",
      operationIndex: [{ sequence: "77", title: "operation" }],
      inlineSwagger: null,
      externalSwaggerUrl: null,
      catalogMetadataUrl: null,
      temporaryServiceSuspension: false,
      outboundLinkUrl: null,
      contractMode: "LEGACY_OPERATION_FRAGMENTS",
    },
    "77",
  );
  assert.equal(request.method, "POST");
  assert.deepEqual(request.form, {
    oprtinSeqNo: "77",
    publicDataDetailPk: "uddi:5001",
    publicDataPk: "5001",
  });
  assert.doesNotMatch(JSON.stringify(request), /serviceKey|apiKey|authorization/i);
});

test("SOAP legacy pages retain api_type in blocker and raw evidence when the portal omits an absolute endpoint", async () => {
  const evidence: DataGoRawEvidenceRecord[] = [];
  const row = metadata("5101", "SOAP API");
  const result = await collectDataGoApiContracts(
    [row],
    {
      expectedApiCount: 1,
      concurrency: 1,
      retries: 1,
      timeoutMs: 1_000,
      maxApis: null,
    },
    {
      httpClient: async (request) => {
        if (request.method === "GET") {
          return response(
            request,
            200,
            pageShell(
              "5101",
              "uddi:soap",
              `<select id="open_api_detail_select">
                <option value="91">SOAP operation</option>
               </select><script>var swaggerUrl=''; var swaggerJson=\`\`;</script>`,
              "SOAP",
            ),
          );
        }
        return response(
          request,
          200,
          `<div id="open-api-detail-result">
            <h4 class="tit">SOAP operation description</h4>
            <div class="box-gray"><ul>
              <li><strong>서비스URL</strong> getSoapOperation</li>
            </ul></div>
            <h4 class="tit">요청변수(Request Parameter)</h4>
            <div class="col-table"><table><tbody>
              <tr><td>인증키</td><td>ServiceKey</td><td>100</td><td>1</td><td></td><td>인증키</td></tr>
            </tbody></table></div>
            <h4 class="tit">출력결과(Response Element)</h4>
            <div class="col-table"><table><tbody>
              <tr><td>결과</td><td>result</td><td>10</td><td>1</td><td>ok</td><td>결과</td></tr>
            </tbody></table></div>
          </div><script>dataObj.serviceKey = "";</script>`,
        );
      },
      evidenceSink: {
        write: async (record) => void evidence.push(record),
      },
    },
  );
  assert.equal(result.audit.status, "PARTIAL");
  assert.equal(result.items[0]?.apiType, "SOAP");
  assert.equal(result.items[0]?.state, "UPSTREAM_MISSING");
  assert.match(result.items[0]?.blocker?.reason ?? "", /CONTRACT_INCOMPLETE/);
  assert.equal(result.records[0]?.payload.api_type, "SOAP");
  assert.equal(
    evidence.find(
      (record) => record.evidenceKind === "LEGACY_OPERATION_FRAGMENT",
    )?.apiType,
    "SOAP",
  );
  assert.match(
    evidence.find((record) => record.evidenceKind === "OPENAPI_PAGE")?.response
      ?.body ?? "",
    /SOAP/,
  );
});

function seedDatabase(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(
    readFileSync(resolve("inventory/schema.sql"), "utf8"),
  );
  database
    .prepare(
      `INSERT INTO census_epoch (
        epoch_id, cutoff_at, scope_policy_version, state, created_at
      ) VALUES ('epoch', '2026-07-19T00:00:00.000Z', 'test', 'OPEN',
        '2026-07-19T00:00:00.000Z')`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO source_registry (
        source_id, name, official_owner, base_url, authority_level,
        collector_type, enumeration_url, auth_env_var, review_state, enabled,
        discovered_from, notes
      ) VALUES ('data-go-kr-metadata-list', 'metadata', 'owner',
        'https://www.data.go.kr/', 'NATIONAL_CATALOG', 'MANIFEST',
        'https://www.data.go.kr/data/15121937/fileData.do', NULL,
        'OFFICIAL_URL_VERIFIED', 1, 'test', '')`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, finished_at, status, notes
      ) VALUES ('metadata-run', 'epoch', 'data-go-kr-metadata-list', 'IMPORT',
        'test', 'test', '2026-07-19T00:00:00.000Z',
        '2026-07-19T00:01:00.000Z', 'COMPLETE', ?)`,
    )
    .run(JSON.stringify({
      type_counts: { API: 1 },
      internal_checks: { api_count_matches: true },
    }));
  const payload = JSON.stringify({ list_key: "6001" });
  database
    .prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name, landing_url,
        source_modified_at, payload_json, payload_sha256, active_in_source,
        first_seen_at, last_seen_at, first_run_id, last_run_id
      ) VALUES ('metadata-observation', 'data-go-kr-metadata-list', 'api:6001',
        'DATA_GO_KR_METADATA_API', 'API 6001', 'description', 'API', 'P6001',
        'Provider 6001', ?, NULL, ?, ?, 1, ?, ?, 'metadata-run', 'metadata-run')`,
    )
    .run(
      dataGoApiPageUrl("6001"),
      payload,
      sha256(payload),
      "2026-07-19T00:00:00.000Z",
      "2026-07-19T00:00:00.000Z",
    );
  database
    .prepare(
      `INSERT INTO source_snapshot_member (run_id, observation_id)
       VALUES ('metadata-run', 'metadata-observation')`,
    )
    .run();
  upsertDataGoApiContractSource(database, "2026-07-19T00:00:00.000Z");
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES ('old-contract-run', 'epoch', ?, 'FULL', 'test', 'test',
        '2026-07-18T00:00:00.000Z', 'PARTIAL')`,
    )
    .run(DATA_GO_API_CONTRACT_SOURCE_ID);
  database
    .prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name, landing_url,
        source_modified_at, payload_json, payload_sha256, active_in_source,
        first_seen_at, last_seen_at, first_run_id, last_run_id
      ) VALUES ('old-contract-observation', ?, 'api:9999:contract',
        'DATA_GO_KR_API_CONTRACT', 'old', '', '', '', '', '', NULL, '{}', ?, 1,
        '2026-07-18T00:00:00.000Z', '2026-07-18T00:00:00.000Z',
        'old-contract-run', 'old-contract-run')`,
    )
    .run(DATA_GO_API_CONTRACT_SOURCE_ID, sha256("{}"));
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES ('contract-run', 'epoch', ?, 'FULL', 'test', 'test',
        '2026-07-19T00:00:00.000Z', 'RUNNING')`,
    )
    .run(DATA_GO_API_CONTRACT_SOURCE_ID);
  return database;
}

function completeSeedMetadataParent(database: DatabaseSync) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const insertObservation = database.prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name, landing_url,
        source_modified_at, payload_json, payload_sha256, active_in_source,
        first_seen_at, last_seen_at, first_run_id, last_run_id
      ) VALUES (?, 'data-go-kr-metadata-list', ?, 'DATA_GO_KR_METADATA_API', ?,
        '', 'API', ?, ?, ?, NULL, ?, ?, 1, ?, ?, 'metadata-run', 'metadata-run')`,
    );
    const insertMember = database.prepare(
      `INSERT INTO source_snapshot_member (run_id, observation_id)
       VALUES ('metadata-run', ?)`,
    );
    const insertTerminal = database.prepare(
      `INSERT INTO data_go_api_contract_terminal_api_staging (
        run_id, api_id, staged_at
      ) VALUES ('contract-run', ?, '2026-07-19T00:00:00.000Z')`,
    );
    for (let index = 1; index <= 12_061; index += 1) {
      const apiId = String(index);
      insertTerminal.run(apiId);
      if (apiId === "6001") continue;
      const observationId = `metadata-observation-${apiId}`;
      const payload = canonicalJson({ list_key: apiId });
      insertObservation.run(
        observationId,
        `api:${apiId}`,
        `API ${apiId}`,
        `P${apiId}`,
        `Provider ${apiId}`,
        dataGoApiPageUrl(apiId),
        payload,
        sha256(payload),
        "2026-07-19T00:00:00.000Z",
        "2026-07-19T00:00:00.000Z",
      );
      insertMember.run(observationId);
    }
    database
      .prepare(`UPDATE crawl_run SET notes = ? WHERE run_id = 'metadata-run'`)
      .run(JSON.stringify({
        type_counts: { API: 12_061 },
        internal_checks: { api_count_matches: true },
      }));
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return buildDataGoMetadataParentProvenance(
    database,
    loadDataGoApiMetadataRows(database),
    "epoch",
  );
}

function terminalLinkItem(apiId = "6001"): DataGoApiItemResult {
  const record: DataGoApiContractInventoryRecord = {
    externalId: `api:${apiId}:link`,
    recordType: "DATA_GO_KR_API_LINK",
    title: `API ${apiId}`,
    description: "link",
    classification: "LINK",
    providerCode: `P${apiId}`,
    providerName: `Provider ${apiId}`,
    landingUrl: dataGoApiPageUrl(apiId),
    payload: {
      api_id: apiId,
      official_outbound_url: `https://owner.example.go.kr/${apiId}`,
    },
    checklistStatus: "ACCESS_EVIDENCE_READY",
  };
  return {
    records: [record],
    summary: {
      apiId,
      apiType: "LINK",
      state: "LINK",
      discoveredMode: "LINK",
      terminalComplete: true,
      pageHttpStatus: 200,
      pageSha256: sha256("page"),
      publicDataDetailPk: `uddi:${apiId}`,
      outboundLinkUrl: `https://owner.example.go.kr/${apiId}`,
      externalSwaggerSha256: null,
      discoveredOperationCount: 0,
      parsedOperationCount: 0,
      completeOperationCount: 0,
      requestFieldCount: 0,
      responseFieldCount: 0,
      protocols: ["HTTPS"],
      authenticationVariables: [],
      blocker: null,
      recordCount: 1,
    },
  };
}

function upstreamMissingItem(apiId = "6001"): DataGoApiItemResult {
  const reason = "official contract page was temporarily unavailable";
  const record: DataGoApiContractInventoryRecord = {
    externalId: `api:${apiId}:blocker`,
    recordType: "DATA_GO_KR_API_CONTRACT_BLOCKER",
    title: `API ${apiId} blocker`,
    description: reason,
    classification: "UPSTREAM_MISSING",
    providerCode: `P${apiId}`,
    providerName: `Provider ${apiId}`,
    landingUrl: dataGoApiPageUrl(apiId),
    payload: { api_id: apiId, state: "UPSTREAM_MISSING", reason },
    checklistStatus: "BLOCKED_UPSTREAM",
  };
  return {
    records: [record],
    summary: {
      apiId,
      apiType: "REST",
      state: "UPSTREAM_MISSING",
      discoveredMode: null,
      terminalComplete: false,
      pageHttpStatus: 503,
      pageSha256: sha256("unavailable"),
      publicDataDetailPk: null,
      outboundLinkUrl: null,
      externalSwaggerSha256: null,
      discoveredOperationCount: 0,
      parsedOperationCount: 0,
      completeOperationCount: 0,
      requestFieldCount: 0,
      responseFieldCount: 0,
      protocols: [],
      authenticationVariables: [],
      blocker: {
        apiId,
        kind: "UPSTREAM_MISSING",
        reason,
        blockingForComplete: true,
        discoveredMode: null,
      },
      recordCount: 1,
    },
  };
}

function insertPriorContractObservation(
  database: DatabaseSync,
  values: {
    observationId: string;
    externalId: string;
    recordType?:
      | "DATA_GO_KR_API_CONTRACT"
      | "DATA_GO_KR_API_OPERATION"
      | "DATA_GO_KR_API_LINK";
    active: 0 | 1;
    payload?: Record<string, unknown>;
  },
): void {
  const payload = JSON.stringify(values.payload ?? { prior: values.externalId });
  database
    .prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name, landing_url,
        source_modified_at, payload_json, payload_sha256, active_in_source,
        first_seen_at, last_seen_at, first_run_id, last_run_id
      ) VALUES (?, ?, ?, ?, 'prior', '', '', '', '', '', NULL, ?, ?, ?,
        '2026-07-18T00:00:00.000Z', '2026-07-18T00:00:00.000Z',
        'old-contract-run', 'old-contract-run')`,
    )
    .run(
      values.observationId,
      DATA_GO_API_CONTRACT_SOURCE_ID,
      values.externalId,
      values.recordType ?? "DATA_GO_KR_API_CONTRACT",
      payload,
      sha256(payload),
      values.active,
    );
}

test("metadata parent provenance requires terminal same-epoch snapshot-backed runs", () => {
  const database = seedDatabase();
  try {
    const rows = loadDataGoApiMetadataRows(database);
    const provenance = buildDataGoMetadataParentProvenance(database, rows, "epoch");
    assert.deepEqual(provenance, {
      source_id: "data-go-kr-metadata-list",
      record_type: "DATA_GO_KR_METADATA_API",
      api_count: 1,
      run_ids: ["metadata-run"],
      run_statuses: [{ run_id: "metadata-run", status: "COMPLETE" }],
      aggregate_sha256: dataGoMetadataParentAggregateSha256(rows),
      every_parent_run_terminal: true,
      active_api_ids_unique: true,
      every_active_observation_in_last_run_snapshot: true,
    });
    assert.throws(
      () => buildDataGoMetadataParentProvenance(
        database,
        [
          ...rows,
          {
            ...rows[0]!,
            apiId: "6002",
            externalId: "api:6002",
            lastRunId: "metadata-run-2",
          },
        ],
        "epoch",
      ),
      /one coherent run snapshot/,
    );
    assert.throws(
      () => buildDataGoMetadataParentProvenance(database, rows, "other-epoch"),
      /must be terminal .* in epoch other-epoch/,
    );

    database
      .prepare(`UPDATE crawl_run SET finished_at = NULL WHERE run_id = 'metadata-run'`)
      .run();
    assert.throws(
      () => buildDataGoMetadataParentProvenance(database, rows, "epoch"),
      /must be terminal/,
    );
    database
      .prepare(
        `UPDATE crawl_run SET finished_at = '2026-07-19T00:01:00.000Z'
         WHERE run_id = 'metadata-run'`,
      )
      .run();

    database
      .prepare(`DELETE FROM source_snapshot_member WHERE run_id = 'metadata-run'`)
      .run();
    assert.throws(
      () => buildDataGoMetadataParentProvenance(database, rows, "epoch"),
      /snapshot membership mismatch/,
    );
    database
      .prepare(
        `INSERT INTO source_snapshot_member (run_id, observation_id)
         VALUES ('metadata-run', 'metadata-observation')`,
      )
      .run();
    database
      .prepare(`UPDATE crawl_run SET status = 'PARTIAL' WHERE run_id = 'metadata-run'`)
      .run();
    assert.deepEqual(
      buildDataGoMetadataParentProvenance(database, rows, "epoch").run_statuses,
      [{ run_id: "metadata-run", status: "PARTIAL" }],
    );
    database
      .prepare(`UPDATE crawl_run SET status = 'FAILED' WHERE run_id = 'metadata-run'`)
      .run();
    assert.throws(
      () => buildDataGoMetadataParentProvenance(database, rows, "epoch"),
      /must be terminal/,
    );
  } finally {
    database.close();
  }
});

test("metadata parent snapshot comparison is numeric-ID order stable", () => {
  const database = seedDatabase();
  try {
    const payload = JSON.stringify({ list_key: "10000" });
    database
      .prepare(
        `INSERT INTO source_observation (
          observation_id, source_id, external_id, record_type, title,
          description, classification, provider_code, provider_name,
          landing_url, source_modified_at, payload_json, payload_sha256,
          active_in_source, first_seen_at, last_seen_at, first_run_id,
          last_run_id
        ) VALUES ('metadata-observation-10000', 'data-go-kr-metadata-list',
          'api:10000', 'DATA_GO_KR_METADATA_API', 'API 10000', 'description',
          'API', 'P10000', 'Provider 10000', ?, NULL, ?, ?, 1,
          '2026-07-19T00:00:00.000Z', '2026-07-19T00:00:00.000Z',
          'metadata-run', 'metadata-run')`,
      )
      .run(dataGoApiPageUrl("10000"), payload, sha256(payload));
    database
      .prepare(
        `INSERT INTO source_snapshot_member (run_id, observation_id)
         VALUES ('metadata-run', 'metadata-observation-10000')`,
      )
      .run();
    database
      .prepare(`UPDATE crawl_run SET notes = ? WHERE run_id = 'metadata-run'`)
      .run(JSON.stringify({
        type_counts: { API: 2 },
        internal_checks: { api_count_matches: true },
      }));

    const rows = loadDataGoApiMetadataRows(database);
    assert.deepEqual(rows.map((row) => row.apiId), ["6001", "10000"]);
    assert.equal(
      buildDataGoMetadataParentProvenance(database, rows, "epoch").api_count,
      2,
    );
  } finally {
    database.close();
  }
});

test("DB store upserts observations/checklists/artifact occurrences and preserves unrelated rows on PARTIAL", () => {
  const database = seedDatabase();
  try {
    const loaded = loadDataGoApiMetadataRows(database);
    assert.deepEqual(loaded.map((row) => row.apiId), ["6001"]);
    const record: DataGoApiContractInventoryRecord = {
      externalId: "api:6001:link",
      recordType: "DATA_GO_KR_API_LINK",
      title: "API 6001",
      description: "link",
      classification: "LINK",
      providerCode: "P6001",
      providerName: "Provider 6001",
      landingUrl: dataGoApiPageUrl("6001"),
      payload: {
        api_id: "6001",
        official_outbound_url: "https://owner.example.go.kr/6001",
      },
      checklistStatus: "ACCESS_EVIDENCE_READY",
    };
    const item: DataGoApiItemResult = {
      records: [record],
      summary: {
        apiId: "6001",
        apiType: "LINK",
        state: "LINK",
        discoveredMode: "LINK",
        terminalComplete: true,
        pageHttpStatus: 200,
        pageSha256: sha256("page"),
        publicDataDetailPk: "uddi:6001",
        outboundLinkUrl: "https://owner.example.go.kr/6001",
        externalSwaggerSha256: null,
        discoveredOperationCount: 0,
        parsedOperationCount: 0,
        completeOperationCount: 0,
        requestFieldCount: 0,
        responseFieldCount: 0,
        protocols: ["HTTPS"],
        authenticationVariables: [],
        blocker: null,
        recordCount: 1,
      },
    };
    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T01:00:00.000Z",
    );
    store.persistApiResult(item);
    assert.deepEqual(store.snapshotEntries(), [
      {
        record_type: record.recordType,
        external_id: record.externalId,
        payload_sha256: sha256(canonicalJson(record.payload)),
        observation_sha256: sha256(
          canonicalJson({
            title: record.title,
            description: record.description,
            classification: record.classification,
            provider_code: record.providerCode,
            provider_name: record.providerName,
            landing_url: record.landingUrl,
            payload_sha256: sha256(canonicalJson(record.payload)),
          }),
        ),
      },
    ]);
    const counts = store.finish(false);
    assert.equal(counts.observationCount, 1);
    assert.equal(counts.missingCount, 1);
    assert.equal(counts.deactivatedCount, 0);
    assert.equal(
      database
        .prepare(
          `SELECT active_in_source FROM source_observation
           WHERE observation_id = 'old-contract-observation'`,
        )
        .get()?.active_in_source,
      1,
    );
    assert.equal(
      database
        .prepare(
          `SELECT checklist_status
           FROM data_go_api_contract_run_staging
           WHERE run_id = 'contract-run' AND observation_id = ?`,
        )
        .get(
          sha256(
            `${DATA_GO_API_CONTRACT_SOURCE_ID}\0DATA_GO_KR_API_LINK\0api:6001:link`,
          ),
        )?.checklist_status,
      "ACCESS_EVIDENCE_READY",
    );
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM source_snapshot_member
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      0,
    );

    const storageGuardPhases: string[] = [];
    persistDataGoRawArtifacts(
      database,
      "contract-run",
      [
        {
          officialUrl: dataGoApiPageUrl("6001"),
          localPath: "inventory/raw/test/openapi-pages.jsonl.gz",
          fetchedAt: "2026-07-19T01:00:00.000Z",
          mimeType: "application/gzip; profile=raw-http-jsonl",
          byteLength: 123,
          sha256: sha256("gzip artifact"),
          rowCount: 1,
        },
      ],
      {
        preCommitStorageGuard: (context) => {
          storageGuardPhases.push(context.phase);
        },
      },
    );
    assert.equal(
      database.prepare(`SELECT COUNT(*) AS count FROM raw_artifact_occurrence`).get()
        ?.count,
      1,
    );

    const audit: DataGoApiCollectorAudit = {
      status: "PARTIAL",
      expectedApiCount: 12_061,
      metadataApiCount: 1,
      metadataIdsUnique: true,
      metadataIdsExact: false,
      selectedApiCount: 1,
      rawOpenapiPageResponseCount: 1,
      terminalApiCount: 1,
      stateCounts: {
        LEGACY_OPERATION_FRAGMENTS: 0,
        INLINE_SWAGGER: 0,
        EXTERNAL_SWAGGER: 0,
        LINK: 1,
        WITHDRAWN: 0,
        UPSTREAM_MISSING: 0,
      },
      discoveredOperationCount: 0,
      parsedOperationCount: 0,
      completeOperationCount: 0,
      requestFieldCount: 0,
      responseFieldCount: 0,
      protocolCounts: { HTTP: 0, HTTPS: 1 },
      authenticationLocationCounts: {},
      blockers: [],
      partialReasons: ["fixture"],
    };
    upsertDataGoApiCountReconciliations(
      database,
      {
        epochId: "epoch",
        runId: "contract-run",
        audit,
        reportPath: "inventory/reports/test.json",
        updatedAt: "2026-07-19T01:00:00.000Z",
      },
      {
        preCommitStorageGuard: (context) => {
          storageGuardPhases.push(context.phase);
        },
      },
    );
    assert.equal(
      database.prepare(`SELECT COUNT(*) AS count FROM count_reconciliation`).get()
        ?.count,
      4,
    );
    assert.deepEqual(
      database
        .prepare(
          `SELECT DISTINCT status, consecutive_identical_full_runs
           FROM count_reconciliation`,
        )
        .all()
        .map((row) => ({
          status: row.status,
          consecutive_identical_full_runs: row.consecutive_identical_full_runs,
        })),
      [{ status: "OPEN", consecutive_identical_full_runs: 0 }],
    );
    assert.deepEqual(storageGuardPhases, [
      "PERSIST_RAW_ARTIFACTS",
      "UPSERT_RECONCILIATION",
    ]);
  } finally {
    database.close();
  }
});

test("successful run finalization is atomic, exact, and same-run idempotent", () => {
  const database = seedDatabase();
  try {
    const metadataParent = completeSeedMetadataParent(database);
    const stagingSnapshot = readDataGoApiContractStagingSnapshot(
      database,
      "contract-run",
    );
    const audit: DataGoApiCollectorAudit = {
      status: "COMPLETE",
      expectedApiCount: 12_061,
      metadataApiCount: 12_061,
      metadataIdsUnique: true,
      metadataIdsExact: true,
      selectedApiCount: 12_061,
      rawOpenapiPageResponseCount: 12_061,
      terminalApiCount: 12_061,
      stateCounts: {
        LEGACY_OPERATION_FRAGMENTS: 12_061,
        INLINE_SWAGGER: 0,
        EXTERNAL_SWAGGER: 0,
        LINK: 0,
        WITHDRAWN: 0,
        UPSTREAM_MISSING: 0,
      },
      discoveredOperationCount: 12_061,
      parsedOperationCount: 12_061,
      completeOperationCount: 12_061,
      requestFieldCount: 0,
      responseFieldCount: 0,
      protocolCounts: { HTTP: 0, HTTPS: 12_061 },
      authenticationLocationCounts: {},
      blockers: [],
      partialReasons: [],
    };
    const finalization = {
      epochId: "epoch",
      runId: "contract-run",
      audit,
      persistence: {
        observationCount: 0,
        newCount: 0,
        changedCount: 0,
        reactivatedCount: 0,
        missingCount: 1,
        deactivatedCount: 1,
      },
      deactivationPolicy: "ALL_UNSEEN" as const,
      metadataParent,
      stagingSnapshot,
      reportPath: "inventory/reports/complete.json",
      artifactAggregateSha256: sha256("raw artifacts"),
      notes: { immutable: true },
      updatedAt: "2026-07-19T02:00:00.000Z",
    };
    assert.throws(
      () => finalizeDataGoApiContractRun(database, {
        ...finalization,
        audit: {
          ...audit,
          completeOperationCount: audit.completeOperationCount - 1,
        },
      }),
      /COMPLETE audit does not satisfy exact finalization invariants/,
    );
    finalizeDataGoApiContractRun(database, finalization);
    assert.deepEqual(
      readDataGoApiContractRunPublicationState(database, {
        epochId: "epoch",
        runId: "contract-run",
        expected: finalization,
      }),
      { runStatus: "COMPLETE", reconciliationFinalized: true },
    );
    finalizeDataGoApiContractRun(database, finalization);
    assert.deepEqual(
      database
        .prepare(
          `SELECT DISTINCT consecutive_identical_full_runs
           FROM count_reconciliation`,
        )
        .all()
        .map((row) => ({
          consecutive_identical_full_runs:
            row.consecutive_identical_full_runs,
        })),
      [{ consecutive_identical_full_runs: 1 }],
    );

    database
      .prepare(
        `UPDATE count_reconciliation SET reported_value = 0
         WHERE metric_name = 'metadata_api_ids'`,
      )
      .run();
    assert.deepEqual(
      readDataGoApiContractRunPublicationState(database, {
        epochId: "epoch",
        runId: "contract-run",
        expected: finalization,
      }),
      { runStatus: "COMPLETE", reconciliationFinalized: false },
    );
    assert.throws(
      () => finalizeDataGoApiContractRun(database, finalization),
      /does not match its immutable report/,
    );
  } finally {
    database.close();
  }
});

test("PARTIAL run deactivates stale rows only for APIs with a terminal result", () => {
  const database = seedDatabase();
  try {
    insertPriorContractObservation(database, {
      observationId: "stale-6001-contract",
      externalId: "api:6001:contract",
      active: 1,
    });
    insertPriorContractObservation(database, {
      observationId: "already-inactive-6001-operation",
      externalId: "api:6001:operation:inactive",
      recordType: "DATA_GO_KR_API_OPERATION",
      active: 0,
    });

    const item = terminalLinkItem();
    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T02:00:00.000Z",
    );
    store.persistApiResult(item);
    const counts = store.finish(false);

    assert.equal(counts.observationCount, 1);
    assert.equal(counts.missingCount, 2);
    assert.equal(counts.deactivatedCount, 1);
    assert.deepEqual(
      database
        .prepare(
          `SELECT observation_id, active_in_source
           FROM source_observation
           WHERE observation_id IN (
             'old-contract-observation',
             'stale-6001-contract',
             'already-inactive-6001-operation'
           )
           ORDER BY observation_id`,
        )
        .all()
        .map((row) => ({
          observation_id: row.observation_id,
          active_in_source: row.active_in_source,
        })),
      [
        {
          observation_id: "already-inactive-6001-operation",
          active_in_source: 0,
        },
        { observation_id: "old-contract-observation", active_in_source: 1 },
        { observation_id: "stale-6001-contract", active_in_source: 1 },
      ],
    );

    const repeatCounts = store.finish(false);
    assert.deepEqual(repeatCounts, counts);
  } finally {
    database.close();
  }
});

test("UPSTREAM_MISSING result preserves the last known contract for the same API", () => {
  const database = seedDatabase();
  try {
    insertPriorContractObservation(database, {
      observationId: "last-known-6001-contract",
      externalId: "api:6001:contract",
      active: 1,
    });
    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T02:00:00.000Z",
    );
    store.persistApiResult(upstreamMissingItem());
    const counts = store.finish(false);

    assert.equal(counts.missingCount, 2);
    assert.equal(counts.deactivatedCount, 0);
    assert.equal(
      database
        .prepare(
          `SELECT active_in_source FROM source_observation
           WHERE observation_id = 'last-known-6001-contract'`,
        )
        .get()?.active_in_source,
      1,
    );
  } finally {
    database.close();
  }
});

test("store rejects operation evidence whose namespace contradicts terminal state", () => {
  const database = seedDatabase();
  try {
    const item = upstreamMissingItem();
    item.records.push({
      externalId: "api:6001:swagger:get:24fc235ea8e9efc40263",
      recordType: "DATA_GO_KR_API_OPERATION",
      title: "bad canonical partial",
      description: "",
      classification: "partial",
      providerCode: "P6001",
      providerName: "Provider 6001",
      landingUrl: dataGoApiPageUrl("6001"),
      payload: {
        api_id: "6001",
        contract_complete: false,
        api_contract_terminal: false,
      },
      checklistStatus: "BLOCKED_UPSTREAM",
    });
    item.summary.recordCount = 2;
    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T02:00:00.000Z",
    );
    assert.throws(
      () => store.persistApiResult(item),
      /nonterminal operation must use blocked partial evidence identity/u,
    );
    assert.equal(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM data_go_api_contract_run_staging
           WHERE run_id = 'contract-run'`,
        )
        .get()?.count,
      0,
    );
  } finally {
    database.close();
  }
});

test("partial operation evidence cannot overwrite a last-known-good canonical operation", () => {
  const database = seedDatabase();
  try {
    const metadataParent = completeSeedMetadataParent(database);
    database
      .prepare(
        `DELETE FROM data_go_api_contract_terminal_api_staging
         WHERE run_id = 'contract-run'`,
      )
      .run();
    const canonicalExternalId =
      "api:6001:swagger:get:24fc235ea8e9efc40263";
    const partialExternalId =
      "api:6001:partial:swagger:get:24fc235ea8e9efc40263";
    insertPriorContractObservation(database, {
      observationId: "last-known-good-operation",
      externalId: canonicalExternalId,
      recordType: "DATA_GO_KR_API_OPERATION",
      active: 1,
      payload: { contract_complete: true, generation: "last-known-good" },
    });
    const stalePartialExternalId =
      "api:6001:partial:swagger:post:stale0000000000000000";
    insertPriorContractObservation(database, {
      observationId: "stale-partial-operation",
      externalId: stalePartialExternalId,
      recordType: "DATA_GO_KR_API_OPERATION",
      active: 1,
      payload: { contract_complete: false, generation: "stale-partial" },
    });
    const unrelatedPartialExternalId =
      "api:9999:partial:swagger:get:unrelated000000000000";
    insertPriorContractObservation(database, {
      observationId: "unrelated-partial-operation",
      externalId: unrelatedPartialExternalId,
      recordType: "DATA_GO_KR_API_OPERATION",
      active: 1,
      payload: { contract_complete: false, generation: "unrelated" },
    });
    const inactivePartialExternalId =
      "api:6001:partial:swagger:delete:inactive0000000000000";
    insertPriorContractObservation(database, {
      observationId: "inactive-partial-operation",
      externalId: inactivePartialExternalId,
      recordType: "DATA_GO_KR_API_OPERATION",
      active: 0,
      payload: { contract_complete: false, generation: "inactive" },
    });
    const item = upstreamMissingItem();
    const partialRecord: DataGoApiContractInventoryRecord = {
      externalId: partialExternalId,
      recordType: "DATA_GO_KR_API_OPERATION",
      title: "API 6001 — GET /items partial evidence",
      description: "dangling reference",
      classification: "INLINE_SWAGGER direct partial operation",
      providerCode: "P6001",
      providerName: "Provider 6001",
      landingUrl: dataGoApiPageUrl("6001"),
      payload: {
        api_id: "6001",
        method: "GET",
        path: "/items",
        contract_complete: false,
        api_contract_terminal: false,
      },
      checklistStatus: "BLOCKED_UPSTREAM",
    };
    item.records.push(partialRecord);
    item.summary.discoveredMode = "INLINE_SWAGGER";
    item.summary.discoveredOperationCount = 1;
    item.summary.recordCount = 2;
    if (item.summary.blocker) {
      item.summary.blocker.discoveredMode = "INLINE_SWAGGER";
    }

    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T02:00:00.000Z",
    );
    store.persistApiResult(item);
    const persistence = store.finish(false);
    assert.equal(persistence.missingCount, 4);
    assert.equal(persistence.deactivatedCount, 1);
    const stagingSnapshot = readDataGoApiContractStagingSnapshot(
      database,
      "contract-run",
    );
    const audit: DataGoApiCollectorAudit = {
      status: "PARTIAL",
      expectedApiCount: 12_061,
      metadataApiCount: 12_061,
      metadataIdsUnique: true,
      metadataIdsExact: true,
      selectedApiCount: 1,
      rawOpenapiPageResponseCount: 1,
      terminalApiCount: 0,
      stateCounts: {
        LEGACY_OPERATION_FRAGMENTS: 0,
        INLINE_SWAGGER: 0,
        EXTERNAL_SWAGGER: 0,
        LINK: 0,
        WITHDRAWN: 0,
        UPSTREAM_MISSING: 1,
      },
      discoveredOperationCount: 1,
      parsedOperationCount: 0,
      completeOperationCount: 0,
      requestFieldCount: 0,
      responseFieldCount: 0,
      protocolCounts: { HTTP: 0, HTTPS: 0 },
      authenticationLocationCounts: {},
      blockers: [item.summary.blocker!],
      partialReasons: [
        "TERMINAL_API_STATE_COVERAGE_MISMATCH:0/1",
        "OPERATION_PARSE_RECONCILIATION_FAILED:0/1",
        "BLOCKING_UPSTREAM_RECORDS:1",
      ],
    };
    finalizeDataGoApiContractRun(database, {
      epochId: "epoch",
      runId: "contract-run",
      audit,
      persistence,
      deactivationPolicy: "TERMINAL_APIS_ONLY",
      metadataParent,
      stagingSnapshot,
      reportPath: "inventory/reports/partial-evidence.json",
      artifactAggregateSha256: sha256("partial evidence artifacts"),
      notes: { regression: "partial namespace" },
      updatedAt: "2026-07-19T02:01:00.000Z",
    });

    const canonical = database
      .prepare(
        `SELECT payload_json, active_in_source, last_run_id
         FROM source_observation
         WHERE source_id = ? AND external_id = ?
           AND record_type = 'DATA_GO_KR_API_OPERATION'`,
      )
      .get(DATA_GO_API_CONTRACT_SOURCE_ID, canonicalExternalId) as {
        payload_json: string;
        active_in_source: number;
        last_run_id: string;
      };
    assert.deepEqual(JSON.parse(canonical.payload_json), {
      contract_complete: true,
      generation: "last-known-good",
    });
    assert.equal(canonical.active_in_source, 1);
    assert.equal(canonical.last_run_id, "old-contract-run");
    assert.equal(
      database
        .prepare(
          `SELECT active_in_source FROM source_observation
           WHERE source_id = ? AND external_id = ?
             AND record_type = 'DATA_GO_KR_API_OPERATION'`,
        )
        .get(DATA_GO_API_CONTRACT_SOURCE_ID, partialExternalId)?.active_in_source,
      1,
    );
    assert.equal(
      database
        .prepare(
          `SELECT active_in_source FROM source_observation
           WHERE source_id = ? AND external_id = ?
             AND record_type = 'DATA_GO_KR_API_OPERATION'`,
        )
        .get(DATA_GO_API_CONTRACT_SOURCE_ID, stalePartialExternalId)
        ?.active_in_source,
      0,
    );
    assert.equal(
      database
        .prepare(
          `SELECT active_in_source FROM source_observation
           WHERE source_id = ? AND external_id = ?
             AND record_type = 'DATA_GO_KR_API_OPERATION'`,
        )
        .get(DATA_GO_API_CONTRACT_SOURCE_ID, unrelatedPartialExternalId)
        ?.active_in_source,
      1,
    );
    assert.equal(
      database
        .prepare(
          `SELECT active_in_source FROM source_observation
           WHERE source_id = ? AND external_id = ?
             AND record_type = 'DATA_GO_KR_API_OPERATION'`,
        )
        .get(DATA_GO_API_CONTRACT_SOURCE_ID, inactivePartialExternalId)
        ?.active_in_source,
      0,
    );
  } finally {
    database.close();
  }
});

test("COMPLETE run deactivates every unseen active row but does not recount inactive rows", () => {
  const database = seedDatabase();
  try {
    insertPriorContractObservation(database, {
      observationId: "already-inactive-unrelated-operation",
      externalId: "api:inactive:operation:1",
      recordType: "DATA_GO_KR_API_OPERATION",
      active: 0,
    });
    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T04:00:00.000Z",
    );
    store.persistApiResult(terminalLinkItem());
    const counts = store.finish(true);

    assert.equal(counts.missingCount, 1);
    assert.equal(counts.deactivatedCount, 1);
    assert.equal(
      database
        .prepare(
          `SELECT active_in_source FROM source_observation
           WHERE observation_id = 'old-contract-observation'`,
        )
        .get()?.active_in_source,
      1,
    );

    const repeatCounts = store.finish(true);
    assert.deepEqual(repeatCounts, counts);
  } finally {
    database.close();
  }
});

test("same-payload inactive observation reappearance is counted as reactivation and change", () => {
  const database = seedDatabase();
  try {
    const item = terminalLinkItem();
    const record = item.records[0]!;
    const observationId = sha256(
      `${DATA_GO_API_CONTRACT_SOURCE_ID}\0${record.recordType}\0${record.externalId}`,
    );
    insertPriorContractObservation(database, {
      observationId,
      externalId: record.externalId,
      recordType: "DATA_GO_KR_API_LINK",
      active: 0,
      payload: record.payload,
    });
    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T06:00:00.000Z",
    );
    store.persistApiResult(item);
    const counts = store.finish(false);

    assert.equal(counts.newCount, 0);
    assert.equal(counts.changedCount, 1);
    assert.equal(counts.reactivatedCount, 1);
    assert.equal(
      database
        .prepare(
          `SELECT active_in_source FROM source_observation
           WHERE observation_id = ?`,
        )
        .get(observationId)?.active_in_source,
      0,
    );
  } finally {
    database.close();
  }
});

test("capped smoke finalization never deactivates pre-existing active observations", () => {
  const database = seedDatabase();
  try {
    insertPriorContractObservation(database, {
      observationId: "capped-stale-6001-contract",
      externalId: "api:6001:contract",
      active: 1,
    });
    const store = new DataGoApiContractRunStore(
      database,
      "contract-run",
      () => "2026-07-19T07:00:00.000Z",
    );
    store.persistApiResult(terminalLinkItem());
    const counts = store.finish(false, false);

    assert.equal(counts.deactivatedCount, 0);
    assert.equal(
      database
        .prepare(
          `SELECT active_in_source FROM source_observation
           WHERE observation_id = 'capped-stale-6001-contract'`,
        )
        .get()?.active_in_source,
      1,
    );
  } finally {
    database.close();
  }
});

test("collector parses external YAML and resolves relative servers from the final spec URL", async () => {
  const row = metadata("7001");
  const evidence: DataGoRawEvidenceRecord[] = [];
  const specUrl = "https://spec.example.go.kr/contracts/openapi.yaml";
  const client: DataGoHttpClient = async (request) => {
    if (request.url === row.landingUrl) {
      return response(
        request,
        200,
        pageShell(
          row.apiId,
          "uddi:yaml",
          `<script>var swaggerUrl = '${specUrl}'; var swaggerJson = \`\`;</script>`,
        ),
      );
    }
    if (request.url === specUrl) {
      return response(
        request,
        200,
        `
openapi: 3.0.3
servers:
  - url: ../v2
paths:
  /items:
    get:
      responses: {}`,
        "application/yaml; charset=utf-8",
      );
    }
    throw new Error(`unhandled YAML fixture request: ${request.url}`);
  };
  const result = await collectDataGoApiContracts(
    [row],
    {
      expectedApiCount: 1,
      concurrency: 1,
      retries: 1,
      timeoutMs: 2_000,
      maxApis: null,
    },
    {
      httpClient: client,
      evidenceSink: {
        write: async (record) => {
          evidence.push(record);
        },
      },
      sleep: async () => {},
    },
  );

  assert.equal(result.audit.status, "COMPLETE");
  assert.equal(result.audit.stateCounts.EXTERNAL_SWAGGER, 1);
  assert.deepEqual(
    result.records.find(
      (record) => record.recordType === "DATA_GO_KR_API_OPERATION",
    )?.payload.endpoint_templates,
    ["https://spec.example.go.kr/v2/items"],
  );
  assert.equal(
    evidence.filter((record) => record.evidenceKind === "EXTERNAL_SWAGGER").length,
    1,
  );
});

test("collector turns malformed legacy index and field-row mismatches into explicit blockers", async () => {
  const rows = [metadata("7002"), metadata("7003")];
  const client: DataGoHttpClient = async (request) => {
    if (request.url === rows[0]?.landingUrl) {
      return response(
        request,
        200,
        pageShell(
          "7002",
          "uddi:bad-index",
          '<select id="open_api_detail_select"><option value="bad">operation</option></select>',
        ),
      );
    }
    if (request.url === rows[1]?.landingUrl) {
      return response(
        request,
        200,
        pageShell(
          "7003",
          "uddi:bad-fields",
          '<select id="open_api_detail_select"><option value="1">operation</option></select>',
        ),
      );
    }
    if (request.method === "POST" && request.form?.publicDataPk === "7003") {
      return response(
        request,
        200,
        `
          <div id="open-api-detail-result">
            <h4 class="tit">operation</h4>
            <div class="box-gray"><ul><li><strong>?쒕퉬?짾RL</strong>
              https://api.example.go.kr/items</li></ul></div>
            <h4 class="tit">Request Parameter</h4>
            <div class="col-table"><table><tbody>
              <tr><td>name</td><td>wireName</td></tr>
            </tbody></table></div>
          </div>`,
      );
    }
    throw new Error(`unhandled malformed fixture request: ${request.url}`);
  };
  const result = await collectDataGoApiContracts(
    rows,
    {
      expectedApiCount: 2,
      concurrency: 2,
      retries: 1,
      timeoutMs: 2_000,
      maxApis: null,
    },
    {
      httpClient: client,
      evidenceSink: { write: async () => {} },
      sleep: async () => {},
    },
  );

  assert.equal(result.audit.status, "PARTIAL");
  assert.equal(result.audit.stateCounts.UPSTREAM_MISSING, 2);
  assert.match(
    result.items.find((item) => item.apiId === "7002")?.blocker?.reason ?? "",
    /MALFORMED_LEGACY_OPERATION_OPTION/,
  );
  assert.match(
    result.items.find((item) => item.apiId === "7003")?.blocker?.reason ?? "",
    /LEGACY_OPERATION_FAILURES:1:MALFORMED_LEGACY_FIELD_ROW/,
  );
});

test("collector preserves parsed incomplete legacy operations without retrying them", async () => {
  const row = metadata("7100");
  const evidence: DataGoRawEvidenceRecord[] = [];
  const operationCalls = new Map<string, number>();
  const serviceUrlLabel = "\uC11C\uBE44\uC2A4URL";
  const fragment = (sequence: string, serviceValue: string) => `
    <div id="open-api-detail-result">
      <h4 class="tit">Operation ${sequence}</h4>
      <div class="box-gray"><ul>
        <li><strong>${serviceUrlLabel}</strong> ${serviceValue}</li>
      </ul></div>
      <h4 class="tit">Request Parameter</h4>
      <div class="col-table"><table><tbody>
        <tr><td>key</td><td>serviceKey</td><td>40</td><td>required</td><td>-</td><td>key</td></tr>
      </tbody></table></div>
      <h4 class="tit">Response Element</h4>
      <div class="col-table"><table><tbody>
        <tr><td>code</td><td>resultCode</td><td>2</td><td>required</td><td>00</td><td>code</td></tr>
      </tbody></table></div>
    </div>`;
  const client: DataGoHttpClient = async (request) => {
    if (request.url === row.landingUrl) {
      return response(
        request,
        200,
        pageShell(
          row.apiId,
          "uddi:parsed-incomplete",
          `<select id="open_api_detail_select">
             <option value="1">relative endpoint</option>
             <option value="2">absolute endpoint</option>
           </select>`,
        ),
      );
    }
    const sequence = request.form?.oprtinSeqNo ?? "";
    operationCalls.set(sequence, (operationCalls.get(sequence) ?? 0) + 1);
    if (sequence === "1") {
      return response(request, 200, fragment(sequence, "getItems"));
    }
    if (sequence === "2") {
      return response(
        request,
        200,
        fragment(sequence, "https://api.example.go.kr/items"),
      );
    }
    throw new Error(`unexpected operation sequence: ${sequence}`);
  };

  const result = await collectDataGoApiContracts(
    [row],
    {
      expectedApiCount: 1,
      concurrency: 1,
      retries: 3,
      timeoutMs: 2_000,
      maxApis: null,
    },
    {
      httpClient: client,
      evidenceSink: { write: async (record) => evidence.push(record) },
      sleep: async () => {},
    },
  );

  assert.equal(result.audit.status, "PARTIAL");
  assert.equal(result.audit.discoveredOperationCount, 2);
  assert.equal(result.audit.parsedOperationCount, 2);
  assert.equal(result.audit.completeOperationCount, 1);
  assert.equal(result.audit.requestFieldCount, 2);
  assert.equal(result.audit.responseFieldCount, 2);
  assert.equal(
    result.audit.partialReasons.some((reason) =>
      reason.startsWith("OPERATION_PARSE_RECONCILIATION_FAILED")),
    false,
  );
  assert.ok(
    result.audit.partialReasons.includes(
      "OPERATION_CONTRACT_COMPLETENESS_FAILED:1/2",
    ),
  );
  assert.match(
    result.items[0]?.blocker?.reason ?? "",
    /LEGACY_OPERATION_FAILURES:1:LEGACY_OPERATION_CONTRACT_INCOMPLETE/,
  );
  assert.deepEqual(Object.fromEntries(operationCalls), { "1": 1, "2": 1 });
  assert.equal(
    evidence.filter((record) => record.evidenceKind === "LEGACY_OPERATION_FRAGMENT")
      .length,
    2,
  );
  assert.equal(
    evidence.every((record) => record.validationError === null),
    true,
  );

  const incomplete = result.records.find(
    (record) => record.externalId === "api:7100:partial:legacy:1",
  );
  const complete = result.records.find(
    (record) => record.externalId === "api:7100:partial:legacy:2",
  );
  assert.equal(incomplete?.checklistStatus, "BLOCKED_UPSTREAM");
  assert.equal(incomplete?.payload.contract_complete, false);
  assert.deepEqual(incomplete?.payload.endpoint_templates, []);
  assert.equal(complete?.checklistStatus, "BLOCKED_UPSTREAM");
  assert.equal(complete?.payload.contract_complete, true);
  assert.equal(complete?.payload.api_contract_terminal, false);
  assert.equal(complete?.payload.preservation_mode, "PARTIAL_API_EVIDENCE");
});
