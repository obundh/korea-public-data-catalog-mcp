import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyDataGoApiPageAvailability,
  normalizeSwaggerOperations,
  parseDataGoApiContractPage,
  parseDataGoLegacyOperationContract,
  parseDataGoSwaggerDocument,
} from "../scripts/inventory/data-go-api-contracts-lib.js";

test("data.go.kr legacy API page deduplicates mobile operation indexes", () => {
  const html = `
    <input id="publicDataDetailPk" value="uddi:test" />
    <input id="publicDataPk" value="15000017" />
    <select id="open_api_detail_select">
      <option value="2366">국민여행총량조회</option>
      <option value="2376">관광사업체매출액조회</option>
    </select>
    <div><select id="open_api_detail_select">
      <option value="2366">국민여행총량조회</option>
      <option value="2376">관광사업체매출액조회</option>
    </select></div>
    <script>var swaggerUrl = ''; var swaggerJson = \`\`;</script>`;
  assert.deepEqual(parseDataGoApiContractPage(html, "15000017"), {
    publicDataPk: "15000017",
    publicDataDetailPk: "uddi:test",
    apiType: null,
    operationIndex: [
      { sequence: "2366", title: "국민여행총량조회" },
      { sequence: "2376", title: "관광사업체매출액조회" },
    ],
    inlineSwagger: null,
    externalSwaggerUrl: null,
    catalogMetadataUrl: null,
    temporaryServiceSuspension: false,
    outboundLinkUrl: null,
    contractMode: "LEGACY_OPERATION_FRAGMENTS",
  });
});

test("data.go.kr inline swagger page retains the official contract", () => {
  const spec = {
    swagger: "2.0",
    host: "apis.data.go.kr/B552468/msdschem",
    schemes: ["https", "http"],
    paths: { "/getChemList": { get: { operationId: "getChemList" } } },
  };
  const html = `
    <input id="publicDataDetailPk" value="uddi:new" />
    <input id="publicDataPk" value="15157612" />
    <script>var swaggerUrl = ''; var swaggerJson = \`${JSON.stringify(spec)}\`;</script>`;
  const parsed = parseDataGoApiContractPage(html, "15157612");
  assert.equal(parsed.contractMode, "INLINE_SWAGGER");
  assert.deepEqual(parsed.inlineSwagger, spec);
  assert.equal(parsed.outboundLinkUrl, null);
  assert.deepEqual(parsed.operationIndex, []);
});

test("schema.org catalog metadata is preserved as ancillary evidence and never promoted to Swagger", () => {
  const spec = {
    swagger: "2.0",
    host: "apis.data.go.kr/example",
    paths: { "/items": { get: { responses: {} } } },
  };
  const parsed = parseDataGoApiContractPage(
    `<input id="publicDataDetailPk" value="uddi:catalog-with-contract" />
     <input id="publicDataPk" value="15157612" />
     <a href="/catalog/15157612/openapi.json">schema.org</a>
     <a href="/catalog/99999999/openapi.json">schema.org</a>
     <script>var swaggerUrl = ''; var swaggerJson = \`${JSON.stringify(spec)}\`;</script>`,
    "15157612",
  );
  assert.equal(parsed.contractMode, "INLINE_SWAGGER");
  assert.deepEqual(parsed.inlineSwagger, spec);
  assert.equal(parsed.externalSwaggerUrl, null);
  assert.equal(
    parsed.catalogMetadataUrl,
    "https://www.data.go.kr/catalog/15157612/openapi.json",
  );
  assert.equal(parsed.temporaryServiceSuspension, false);

  const metadataOnly = parseDataGoApiContractPage(
    `<meta property="og:description"
       content="API \uC11C\uBE44\uC2A4 \uC81C\uACF5\uC744 \uC77C\uC2DC \uC911\uB2E8\uD569\uB2C8\uB2E4." />
     <input id="publicDataDetailPk" value="uddi:catalog-only" />
     <input id="publicDataPk" value="15108532" />
     <a href="/catalog/15108532/openapi.json">schema.org</a>
     <script>var swaggerUrl = '/catalog/15108532/openapi.json'; var swaggerJson = \`\`;</script>`,
    "15108532",
  );
  assert.equal(metadataOnly.contractMode, "UNKNOWN");
  assert.equal(metadataOnly.externalSwaggerUrl, null);
  assert.equal(
    metadataOnly.catalogMetadataUrl,
    "https://www.data.go.kr/catalog/15108532/openapi.json",
  );
  assert.equal(metadataOnly.temporaryServiceSuspension, true);
});

test("catalog metadata attribution requires the exact current data ID", () => {
  const parsed = parseDataGoApiContractPage(
    `<input id="publicDataDetailPk" value="uddi:current" />
     <input id="publicDataPk" value="15119028" />
     <a href="/catalog/15119029/openapi.json">schema.org</a>
     <a href="https://evil.example/catalog/15119028/openapi.json">schema.org</a>
     <a href="//www.data.go.kr/catalog/15119028/openapi.json">schema.org</a>
     <a href="/catalog/15119028/openapi.json?format=json">schema.org</a>
     <a href="/catalog/15119028/openapi.json#metadata">schema.org</a>
     <script>var swaggerUrl = ''; var swaggerJson = \`\`;</script>`,
    "15119028",
  );
  assert.equal(parsed.catalogMetadataUrl, null);
  assert.equal(parsed.contractMode, "UNKNOWN");
});

test("catalog metadata does not conflict with a real external Swagger declaration", () => {
  const parsed = parseDataGoApiContractPage(
    `<input id="publicDataDetailPk" value="uddi:external" />
     <input id="publicDataPk" value="15077093" />
     <a href="/catalog/15077093/openapi.json">schema.org</a>
     <script>var swaggerUrl = 'https://spec.example.go.kr/openapi.json'; var swaggerJson = \`\`;</script>`,
    "15077093",
  );
  assert.equal(parsed.contractMode, "EXTERNAL_SWAGGER");
  assert.equal(
    parsed.externalSwaggerUrl,
    "https://spec.example.go.kr/openapi.json",
  );
  assert.equal(
    parsed.catalogMetadataUrl,
    "https://www.data.go.kr/catalog/15077093/openapi.json",
  );
});

test("inline swagger decodes the portal template-literal layer without eval", () => {
  const templateEncoded = String.raw`{"swagger":"2.0","info":{"description":"\\"quoted\\" (\\"yyyy-mm-dd\\")"},"host":"apis.data.go.kr","paths":{"/items":{"get":{"responses":{"200":{"description":"ok"}}}}}}`;
  const html = `
    <input id="publicDataDetailPk" value="uddi:template-json" />
    <input id="publicDataPk" value="15107830" />
    <script>var swaggerJson = \`${templateEncoded}\`;</script>`;
  const parsed = parseDataGoApiContractPage(html, "15107830");
  assert.equal(parsed.contractMode, "INLINE_SWAGGER");
  assert.equal(
    (parsed.inlineSwagger?.info as { description: string }).description,
    '"quoted" ("yyyy-mm-dd")',
  );

  const interpolated = html.replace(
    templateEncoded,
    '{"swagger":"2.0","paths":' + '${dangerous}' + "}",
  );
  assert.throws(
    () => parseDataGoApiContractPage(interpolated, "15107830"),
    /INLINE_SWAGGER_TEMPLATE_INTERPOLATION_UNSUPPORTED/u,
  );
});

test("data.go.kr LINK page preserves the exact official outbound URL", () => {
  const html = `
    <input id="publicDataDetailPk" value="uddi:link" />
    <input id="publicDataPk" value="15001668" />
    <table><tr><th>API 유형</th><td>LINK</td></tr>
      <tr><th>URL</th><td><a href="https://owner.example.go.kr/api/guide?a=1&amp;b=2"
        onclick="fn_LinkApiRequest('uddi:link')">바로가기</a></td></tr></table>
    <a class="button link-api-btn" href="https://owner.example.go.kr/api/guide?a=1&amp;b=2"
      onclick="fn_LinkApiRequest('uddi:link')">바로가기</a>
    <script>var swaggerUrl = ''; var swaggerJson = \`\`;</script>`;
  const parsed = parseDataGoApiContractPage(html, "15001668");
  assert.equal(parsed.apiType, "LINK");
  assert.equal(parsed.contractMode, "LINK");
  assert.equal(
    parsed.outboundLinkUrl,
    "https://owner.example.go.kr/api/guide?a=1&b=2",
  );
});

test("LINK pages ignore exact portal swagger placeholders and undefined sentinels", () => {
  const placeholder = {
    swagger: "2.0",
    info: { description: "", version: "1.0.0", title: "" },
    host: "",
    basePath: "",
    schemes: ["https", "http"],
    paths: {},
    definitions: {},
  };
  const shell = (swaggerJson: string) => `
    <input id="publicDataDetailPk" value="uddi:link-placeholder" />
    <input id="publicDataPk" value="3052782" />
    <table><tr><th>API 유형</th><td>LINK</td></tr>
      <tr><th>URL</th><td><a href="https://owner.example.go.kr/guide"
        onclick="fn_LinkApiRequest('uddi:link-placeholder')">guide</a></td></tr></table>
    <script>var swaggerUrl = ''; var swaggerJson = \`${swaggerJson}\`;</script>`;
  const populatedMetadataShell = {
    ...placeholder,
    info: {
      description: "portal metadata without an operation contract",
      version: "1.0.0",
      title: "LINK catalog title",
    },
    host: "apis.data.go.kr/B553084/",
    definitions: { MetadataOnly: { type: "object" } },
  };
  for (const swaggerJson of [
    JSON.stringify(placeholder),
    JSON.stringify(populatedMetadataShell),
    "undefined",
    "null",
  ]) {
    const parsed = parseDataGoApiContractPage(shell(swaggerJson), "3052782");
    assert.equal(parsed.contractMode, "LINK");
    assert.equal(parsed.inlineSwagger, null);
    assert.equal(parsed.outboundLinkUrl, "https://owner.example.go.kr/guide");
  }
});

test("a standalone exact portal swagger placeholder remains explicit inline no-operation evidence", () => {
  const placeholder = {
    swagger: "2.0",
    info: { description: "", version: "1.0.0", title: "" },
    host: "",
    basePath: "",
    schemes: ["https", "http"],
    paths: {},
    definitions: {},
  };
  const parsed = parseDataGoApiContractPage(
    `<input id="publicDataDetailPk" value="uddi:standalone-placeholder" />
     <input id="publicDataPk" value="15001041" />
     <script>var swaggerUrl = ''; var swaggerJson = \`${JSON.stringify(placeholder)}\`;</script>`,
    "15001041",
  );
  assert.equal(parsed.contractMode, "INLINE_SWAGGER");
  assert.deepEqual(parsed.inlineSwagger, placeholder);
  assert.equal(parsed.outboundLinkUrl, null);
});

test("LINK URL table is authoritative over live-shaped related-data buttons", () => {
  const currentDetailPk =
    "uddi:b86a5fef-af38-496f-917c-8961c5f51171_202306301308";
  const currentUrl =
    "https://www.nfqs.go.kr/hpmg/api/actionApiDetail.do?apiCd=004";
  const html = `
    <input id="publicDataDetailPk" value="${currentDetailPk}" />
    <input id="publicDataPk" value="3033749" />
    <table><tr><th>API 유형</th><td>LINK</td></tr>
      <tr><th>URL</th><td><a href="${currentUrl}"
        onclick="fn_LinkApiRequest('${currentDetailPk}')">current desktop</a></td></tr>
      <tr><th>URL</th><td><a href="${currentUrl}"
        onclick="fn_LinkApiRequest('${currentDetailPk}')">current mobile</a></td></tr>
    </table>
    <a class="button mb-3 link-api-btn" href="${currentUrl}"
      onclick="fn_LinkApiRequest('${currentDetailPk}')">current</a>
    <div class="recommend-pc" data-dpk="uddi:related">
      <a class="iconset ico-link black ml-2"
        href="https://www.nfqs.go.kr/hpmg/api/actionApiDetail.do?apiCd=003"
        onclick="fn_LinkApiRequest('uddi:related')">related</a>
    </div>`;
  const parsed = parseDataGoApiContractPage(html, "3033749");
  assert.equal(parsed.contractMode, "LINK");
  assert.equal(parsed.outboundLinkUrl, currentUrl);
});

test("LINK fallback selects only the button matching the current detail PK", () => {
  const html = `
    <input id="publicDataDetailPk" value="uddi:current" />
    <input id="publicDataPk" value="3033861" />
    <table><tr><th>API 유형</th><td>LINK</td></tr></table>
    <a class="button link-api-btn" href="https://owner.example.go.kr/current"
      onclick="fn_LinkApiRequest('uddi:current')">current</a>
    <a href="https://owner.example.go.kr/related-one"
      onclick="fn_LinkApiRequest('uddi:related-one')">related one</a>
    <a href="https://owner.example.go.kr/related-two"
      onclick="fn_LinkApiRequest('uddi:related-two')">related two</a>`;
  assert.equal(
    parseDataGoApiContractPage(html, "3033861").outboundLinkUrl,
    "https://owner.example.go.kr/current",
  );
});

test("LINK current table and detail-matched fallback still block conflicting URLs", () => {
  const shell = (body: string) => `
    <input id="publicDataDetailPk" value="uddi:current" />
    <input id="publicDataPk" value="3033861" />
    <table><tr><th>API 유형</th><td>LINK</td></tr>${body}</table>`;
  assert.throws(
    () => parseDataGoApiContractPage(
      shell(`
        <tr><th>URL</th><td><a href="https://owner.example.go.kr/one">one</a></td></tr>
        <tr><th>URL</th><td><a href="https://owner.example.go.kr/two">two</a></td></tr>`),
      "3033861",
    ),
    /Conflicting current LINK URL table values/,
  );
  assert.throws(
    () => parseDataGoApiContractPage(
      shell("") + `
        <a href="https://owner.example.go.kr/one"
          onclick="fn_LinkApiRequest('uddi:current')">one</a>
        <a href="https://owner.example.go.kr/two"
          onclick="fn_LinkApiRequest('uddi:current')">two</a>`,
      "3033861",
    ),
    /Conflicting current-detail LINK fallback URL values/,
  );
});

test("LINK mode fails closed when the official outbound URL is absent", () => {
  const html = `
    <input id="publicDataDetailPk" value="uddi:link" />
    <input id="publicDataPk" value="15001668" />
    <table><tr><th>API 유형</th><td>LINK</td></tr></table>`;
  assert.throws(
    () => parseDataGoApiContractPage(html, "15001668"),
    /missing an official outbound HTTP\(S\) URL/,
  );
});

test("only official removal shells without valid identity or contract fields are WITHDRAWN", () => {
  assert.deepEqual(classifyDataGoApiPageAvailability(404, "not found"), {
    state: "UPSTREAM_MISSING",
    reason: "HTTP_404",
    retryable: false,
  });
  assert.equal(
    classifyDataGoApiPageAvailability(
      404,
      "<main>요청하신 페이지를 찾을 수 없습니다.</main>",
    ).state,
    "WITHDRAWN",
  );
  assert.equal(
    classifyDataGoApiPageAvailability(
      200,
      "<main>요청하신 페이지를 찾을 수 없습니다.</main>",
    ).state,
    "WITHDRAWN",
  );
  const validDetailWithRemovalWords = `
    <input id="publicDataPk" value="15000017" />
    <input id="publicDataDetailPk" value="uddi:valid" />
    <main>삭제된 데이터 대신 최신 데이터를 제공합니다.</main>`;
  assert.deepEqual(
    classifyDataGoApiPageAvailability(200, validDetailWithRemovalWords),
    { state: "AVAILABLE", reason: "HTTP_200", retryable: false },
  );
  const contractShellWithRemovalWords = `
    <select id="open_api_detail_select">
      <option value="2366">삭제된 데이터 대체 조회</option>
    </select>`;
  assert.deepEqual(
    classifyDataGoApiPageAvailability(200, contractShellWithRemovalWords),
    { state: "AVAILABLE", reason: "HTTP_200", retryable: false },
  );
});

test("transient failures remain retryable", () => {
  assert.deepEqual(classifyDataGoApiPageAvailability(503, "maintenance"), {
    state: "UPSTREAM_MISSING",
    reason: "HTTP_503",
    retryable: true,
  });
  assert.deepEqual(classifyDataGoApiPageAvailability(410, "gone"), {
    state: "UPSTREAM_MISSING",
    reason: "HTTP_410",
    retryable: false,
  });
});

test("legacy operation fragment preserves request/response contract and stable hash", () => {
  const fragment = `
    <div id="open-api-detail-result">
      <h4 class="tit">관광사업체 매출 정보를 제공하는 기능</h4>
      <div class="box-gray"><ul>
        <li><strong>활용승인 절차</strong> 개발단계 : 자동승인</li>
        <li><strong>신청가능 트래픽</strong> 개발계정 : 1,000</li>
        <li><strong>요청주소</strong> https://apis.example.go.kr/service/getSales/list</li>
        <li><strong>서비스URL</strong> https://apis.example.go.kr/service/getSales</li>
      </ul></div>
      <h4 class="tit">요청변수(Request Parameter)</h4>
      <div class="col-table"><table><tbody>
        <tr><td>년도</td><td>YY</td><td>4</td><td>필수</td><td>2025</td><td>조회년도</td></tr>
      </tbody></table></div>
      <h4 class="tit">출력결과(Response Element)</h4>
      <div class="col-table"><table><tbody>
        <tr><td>결과코드</td><td>resultCode</td><td>4</td><td>필수</td><td>0000</td><td>결과코드</td></tr>
      </tbody></table></div>
      <script>dataObj.serviceKey = "";</script>
    </div>`;
  const parsed = parseDataGoLegacyOperationContract(fragment, {
    apiId: "15000017",
    sequence: "2376",
    title: "관광사업체매출액조회",
  });
  assert.equal(parsed.complete, true);
  assert.deepEqual(parsed.serviceUrls, [
    "https://apis.example.go.kr/service/getSales",
  ]);
  assert.deepEqual(parsed.requestUrls, [
    "https://apis.example.go.kr/service/getSales/list",
  ]);
  assert.deepEqual(parsed.endpointTemplates, [
    "https://apis.example.go.kr/service/getSales/list",
  ]);
  assert.deepEqual(parsed.protocols, ["HTTPS"]);
  assert.deepEqual(
    parsed.authentication.variables.map((variable) => ({
      name: variable.name,
      location: variable.location,
      source: variable.source,
    })),
    [
      {
        name: "serviceKey",
        location: "query",
        source: "PORTAL_SAMPLE_CODE",
      },
    ],
  );
  assert.equal(parsed.requestParameters[0]?.name, "YY");
  assert.equal(parsed.requestParameters[0]?.required, true);
  assert.equal(parsed.responseElements[0]?.name, "resultCode");
  assert.match(parsed.contractSha256, /^[a-f0-9]{64}$/);
  assert.equal(
    parseDataGoLegacyOperationContract(fragment, {
      apiId: "15000017",
      sequence: "2376",
      title: "관광사업체매출액조회",
    }).contractSha256,
    parsed.contractSha256,
  );
});

test("live SOAP-shaped legacy fragments keep sibling auth and numeric required flags without inventing an endpoint", () => {
  const fragment = `
    <div id="open-api-detail-result">
      <h4 class="tit">SOAP operation description</h4>
      <div class="box-gray"><ul>
        <li><strong>활용승인 절차</strong> 개발단계 : 심의승인</li>
        <li><strong>신청가능 트래픽</strong> 개발계정 : 100</li>
        <li><strong>요청주소</strong></li>
        <li><strong>서비스URL</strong> getSoapItems</li>
      </ul></div>
      <h4 class="tit">요청변수(Request Parameter)</h4>
      <div class="col-table"><table><tbody>
        <tr><td>인증키</td><td>ServiceKey</td><td>100</td><td>1</td><td>encoded-key-must-not-persist</td><td>인증키</td></tr>
        <tr><td>검색어</td><td>query</td><td>20</td><td>0</td><td></td><td>검색어</td></tr>
      </tbody></table></div>
      <h4 class="tit">출력결과(Response Element)</h4>
      <div class="col-table"><table><tbody>
        <tr><td>결과</td><td>result</td><td>10</td><td>1</td><td>ok</td><td>결과</td></tr>
      </tbody></table></div>
    </div>
    <script>dataObj.serviceKey = "";</script>`;
  const parsed = parseDataGoLegacyOperationContract(fragment, {
    apiId: "15000021",
    sequence: "22492",
    title: "SOAP operation",
  });
  assert.equal(parsed.complete, false);
  assert.deepEqual(parsed.serviceUrls, []);
  assert.equal(parsed.requestParameters[0]?.required, true);
  assert.equal(parsed.requestParameters[0]?.sample, null);
  assert.equal(parsed.requestParameters[1]?.required, false);
  assert.equal(parsed.responseElements[0]?.required, true);
  assert.deepEqual(
    parsed.authentication.variables.map((variable) => ({
      name: variable.name,
      location: variable.location,
      source: variable.source,
    })),
    [
      {
        name: "ServiceKey",
        location: "query",
        source: "DECLARED_PARAMETER",
      },
    ],
  );
  assert.doesNotMatch(JSON.stringify(parsed), /encoded-key-must-not-persist/);
});

test("Swagger 2 host-with-path is normalized into exact endpoint templates", () => {
  const operations = normalizeSwaggerOperations({
    swagger: "2.0",
    host: "apis.data.go.kr/B552468/msdschem",
    basePath: "",
    schemes: ["https", "http"],
    produces: ["application/xml"],
    paths: {
      "/getChemList": {
        parameters: [{ name: "shared", in: "query" }],
        get: {
          operationId: "getChemList",
          summary: "목록",
          parameters: [{ name: "serviceKey", in: "query", required: true }],
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });
  assert.equal(operations.length, 1);
  assert.deepEqual(operations[0]?.endpointTemplates, [
    "http://apis.data.go.kr/B552468/msdschem/getChemList",
    "https://apis.data.go.kr/B552468/msdschem/getChemList",
  ]);
  assert.equal(operations[0]?.parameters.length, 2);
  assert.deepEqual(operations[0]?.responseStatusCodes, ["200"]);
  assert.deepEqual(operations[0]?.protocols, ["HTTP", "HTTPS"]);
  assert.deepEqual(
    operations[0]?.authentication.variables.map((variable) => [
      variable.name,
      variable.location,
    ]),
    [["serviceKey", "query"]],
  );
});

test("OpenAPI 3 operations retain servers, content types, and request bodies", () => {
  const operations = normalizeSwaggerOperations({
    openapi: "3.0.3",
    servers: [{ url: "https://api.example.go.kr/v1" }],
    paths: {
      "/items/{id}": {
        get: {
          parameters: [{ name: "id", in: "path", required: true }],
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id"],
                    properties: {
                      id: { type: "string", description: "identifier" },
                    },
                  },
                },
              },
            },
          },
        },
        post: {
          requestBody: { required: true },
          responses: { "201": { description: "created" } },
        },
      },
    },
  });
  assert.deepEqual(
    operations.map((operation) => `${operation.method} ${operation.path}`),
    ["GET /items/{id}", "POST /items/{id}"],
  );
  assert.deepEqual(operations[0]?.endpointTemplates, [
    "https://api.example.go.kr/v1/items/{id}",
  ]);
  assert.deepEqual(operations[0]?.produces, ["application/json"]);
  assert.deepEqual(
    operations[0]?.responseFields.map((field) => ({
      path: field.path,
      required: field.required,
      type: field.type,
      status: field.statusCode,
      media: field.mediaType,
    })),
    [
      {
        path: "$response.id",
        required: true,
        type: "string",
        status: "200",
        media: "application/json",
      },
    ],
  );
  assert.deepEqual(operations[1]?.requestBody, { required: true });
});

test("present-but-malformed OpenAPI contract members fail closed", () => {
  const operationSpec = (operation: Record<string, unknown>) => ({
    openapi: "3.0.3",
    servers: [{ url: "https://api.example.go.kr" }],
    paths: { "/items": { get: operation } },
  });
  for (const malformed of ["broken", null, 42]) {
    assert.throws(
      () => normalizeSwaggerOperations(operationSpec({ responses: malformed })),
      /OPENAPI_OPERATION_RESPONSES_MALFORMED/,
    );
  }
  assert.throws(
    () =>
      normalizeSwaggerOperations({
        ...operationSpec({ responses: { "200": { description: "ok" } } }),
        paths: {
          "/items": {
            get: { responses: { "200": { description: "ok" } } },
            postt: { responses: { "201": { description: "created" } } },
          },
        },
      }),
    /OPENAPI_PATH_ITEM_KEY_UNRECOGNIZED:.*:postt/,
  );
  assert.throws(
    () =>
      normalizeSwaggerOperations(
        operationSpec({
          requestBody: "broken",
          responses: { "200": { description: "ok" } },
        }),
      ),
    /OPENAPI_REQUEST_BODY_MALFORMED/,
  );
  assert.throws(
    () =>
      normalizeSwaggerOperations(
        operationSpec({
          requestBody: { required: "yes", content: {} },
          responses: { "200": { description: "ok" } },
        }),
      ),
    /OPENAPI_REQUEST_BODY_REQUIRED_MALFORMED/,
  );
  assert.throws(
    () =>
      normalizeSwaggerOperations(
        operationSpec({
          responses: { "200": { description: "ok", content: "broken" } },
        }),
      ),
    /OPENAPI_RESPONSE_CONTENT_MALFORMED/,
  );
  assert.throws(
    () =>
      normalizeSwaggerOperations({
        swagger: "2.0",
        host: "api.example.go.kr",
        schemes: ["https"],
        produces: ["application/json", 42],
        paths: {
          "/items": { get: { responses: { "200": { description: "ok" } } } },
        },
      }),
    /produces contains a non-string or empty value/,
  );
});

test("legacy operation indexes fail closed on malformed options instead of losing rows", () => {
  const shell = (option: string) => `
    <input id="publicDataDetailPk" value="uddi:test" />
    <input id="publicDataPk" value="15000017" />
    <select id="open_api_detail_select">${option}</select>`;
  assert.throws(
    () => parseDataGoApiContractPage(shell('<option value="not-a-number">title</option>')),
    /MALFORMED_LEGACY_OPERATION_OPTION: non-numeric sequence/,
  );
  assert.throws(
    () => parseDataGoApiContractPage(shell('<option value="123">  </option>')),
    /MALFORMED_LEGACY_OPERATION_OPTION: empty title/,
  );
});

test("legacy field tables fail closed when a raw row has fewer than six contract columns", () => {
  const malformed = `
    <div id="open-api-detail-result">
      <h4 class="tit">operation</h4>
      <div class="box-gray"><ul>
        <li><strong>?쒕퉬?짾RL</strong> https://api.example.go.kr/items</li>
      </ul></div>
      <h4 class="tit">Request Parameter</h4>
      <div class="col-table"><table><tbody>
        <tr><td>name</td><td>wireName</td></tr>
      </tbody></table></div>
    </div>`;
  assert.throws(
    () => parseDataGoLegacyOperationContract(malformed, {
      apiId: "15000017",
      sequence: "1",
      title: "operation",
    }),
    /MALFORMED_LEGACY_FIELD_ROW:Request Parameter:row=1:expected>=6:actual=2/,
  );
});

test("legacy field tables classify the exact portal no-results placeholder", () => {
  const unavailable = `
    <div id="open-api-detail-result">
      <h4 class="tit">operation</h4>
      <h4 class="tit">Request Parameter</h4>
      <div class="col-table"><table><tbody>
        <tr><td>검색 결과가 없습니다.</td></tr>
      </tbody></table></div>
    </div>`;
  const contract = parseDataGoLegacyOperationContract(unavailable, {
      apiId: "15000371",
      sequence: "158",
      title: "HScode search",
    });
  assert.equal(contract.requestFieldAvailability, "PORTAL_NO_RESULTS");
  assert.equal(contract.responseFieldAvailability, "TABLE_MISSING");
  assert.deepEqual(contract.requestParameters, []);
  assert.equal(contract.complete, false);
});

test("legacy field tables ignore only exact six-cell empty portal placeholders", () => {
  const shell = (placeholder: string) => `
    <div id="open-api-detail-result">
      <h4 class="tit">operation</h4>
      <div class="box-gray"><ul>
        <li><strong>??뺥돩?吏푋L</strong> https://api.example.go.kr/items</li>
      </ul></div>
      <h4 class="tit">Request Parameter</h4>
      <div class="col-table"><table><tbody>
        <tr><td>서비스키</td><td>serviceKey</td><td>40</td><td>필수</td><td>-</td><td>인증키</td></tr>
        ${placeholder}
      </tbody></table></div>
    </div>`;
  const operation = parseDataGoLegacyOperationContract(
    shell("<tr><td></td><td></td><td></td><td></td><td></td><td></td></tr>"),
    { apiId: "3047269", sequence: "18756", title: "operation" },
  );
  assert.deepEqual(operation.requestParameters.map((field) => field.name), [
    "serviceKey",
  ]);
  assert.throws(
    () =>
      parseDataGoLegacyOperationContract(
        shell(
          "<tr><td>표시명</td><td></td><td>10</td><td>필수</td><td></td><td>설명</td></tr>",
        ),
        { apiId: "3047269", sequence: "18756", title: "operation" },
      ),
    /MALFORMED_LEGACY_FIELD_ROW:Request Parameter:row=2:empty-wire-name/,
  );
});

function openApiWithResponseSchema(schema: unknown): Record<string, unknown> {
  return {
    openapi: "3.0.3",
    servers: [{ url: "https://api.example.go.kr/v1" }],
    paths: {
      "/items": {
        get: {
          responses: {
            "200": {
              description: "ok",
              content: { "application/json": { schema } },
            },
          },
        },
      },
    },
  };
}

test("OpenAPI refs fail closed with unresolved, external, and cyclic diagnostics", () => {
  assert.throws(
    () => normalizeSwaggerOperations(
      openApiWithResponseSchema({ $ref: "#/components/schemas/Missing" }),
    ),
    /UNRESOLVED_LOCAL_REF:#\/components\/schemas\/Missing/,
  );
  assert.throws(
    () => normalizeSwaggerOperations({
      ...openApiWithResponseSchema({ type: "object" }),
      components: {
        schemas: {
          Unused: { $ref: "https://schemas.example.go.kr/common.yaml#/Thing" },
        },
      },
    }),
    /EXTERNAL_REF_UNSUPPORTED:https:\/\/schemas\.example\.go\.kr/,
  );
  const recursive = openApiWithResponseSchema({
    $ref: "#/components/schemas/Node",
  });
  recursive.components = {
    schemas: {
      Node: {
        type: "object",
        properties: {
          child: { $ref: "#/components/schemas/Node" },
        },
      },
    },
  };
  assert.throws(
    () => normalizeSwaggerOperations(recursive),
    /CYCLIC_REF_UNSUPPORTED:#\/components\/schemas\/Node/,
  );
});

test("OpenAPI normalization enforces global node, ref, and field budgets", () => {
  const referenced = openApiWithResponseSchema({
    $ref: "#/components/schemas/Item",
  });
  referenced.components = {
    schemas: {
      Item: {
        type: "object",
        properties: { first: { type: "string" }, second: { type: "string" } },
      },
    },
  };
  assert.throws(
    () => normalizeSwaggerOperations(referenced, { maxDocumentNodes: 5 }),
    /OPENAPI_NODE_BUDGET_EXCEEDED:5/,
  );
  assert.throws(
    () => normalizeSwaggerOperations(referenced, { maxReferenceResolutions: 1 }),
    /OPENAPI_REF_BUDGET_EXCEEDED:1/,
  );
  assert.throws(
    () => normalizeSwaggerOperations(referenced, { maxFields: 1 }),
    /OPENAPI_FIELD_BUDGET_EXCEEDED:1/,
  );
  assert.throws(
    () => normalizeSwaggerOperations(referenced, { maxDepth: 3 }),
    /OPENAPI_DEPTH_BUDGET_EXCEEDED:3/,
  );
});

test("omitted and relative OpenAPI bases resolve only from the fetched document URL", () => {
  const omitted = normalizeSwaggerOperations(
    {
      openapi: "3.0.3",
      paths: { "/items": { get: { responses: {} } } },
    },
    { documentUrl: "https://spec.example.go.kr/contracts/openapi.yaml" },
  );
  assert.deepEqual(omitted[0]?.endpointTemplates, [
    "https://spec.example.go.kr/items",
  ]);
  const relative = normalizeSwaggerOperations(
    {
      openapi: "3.0.3",
      servers: [{ url: "../v2" }],
      paths: { "/items": { get: { responses: {} } } },
    },
    { documentUrl: "https://spec.example.go.kr/contracts/openapi.yaml" },
  );
  assert.deepEqual(relative[0]?.endpointTemplates, [
    "https://spec.example.go.kr/v2/items",
  ]);
  assert.throws(
    () => normalizeSwaggerOperations({
      openapi: "3.0.3",
      paths: { "/items": { get: { responses: {} } } },
    }),
    /OPENAPI_DOCUMENT_URL_REQUIRED:GET \/items has a relative server URL/,
  );
});

test("Swagger 2 derives omitted host and scheme from the fetched document URL", () => {
  const operations = normalizeSwaggerOperations(
    {
      swagger: "2.0",
      basePath: "/v1",
      paths: { "/items": { get: { responses: {} } } },
    },
    { documentUrl: "https://spec.example.go.kr/contracts/swagger.json" },
  );
  assert.deepEqual(operations[0]?.endpointTemplates, [
    "https://spec.example.go.kr/v1/items",
  ]);
  assert.throws(
    () => normalizeSwaggerOperations({
      swagger: "2.0",
      paths: { "/items": { get: { responses: {} } } },
    }),
    /OPENAPI_DOCUMENT_URL_REQUIRED:Swagger 2 schemes are omitted/,
  );
});

test("an empty security requirement object is an anonymous alternative", () => {
  const [operation] = normalizeSwaggerOperations({
    openapi: "3.0.3",
    servers: [{ url: "https://api.example.go.kr" }],
    components: {
      securitySchemes: {
        portalKey: { type: "apiKey", in: "query", name: "serviceKey" },
      },
    },
    security: [{}, { portalKey: [] }],
    paths: { "/items": { get: { responses: {} } } },
  });
  assert.equal(operation?.authentication.required, false);
  assert.deepEqual(
    operation?.authentication.variables.map((variable) => ({
      name: variable.name,
      required: variable.required,
    })),
    [{ name: "serviceKey", required: false }],
  );
});

test("external Swagger documents support strict JSON and safe YAML parsing", () => {
  const yaml = `
openapi: 3.0.3
servers:
  - url: ../v1
paths:
  /items:
    get:
      responses: {}`;
  const document = parseDataGoSwaggerDocument(yaml, "application/yaml");
  const operations = normalizeSwaggerOperations(document, {
    documentUrl: "https://spec.example.go.kr/contracts/openapi.yaml",
  });
  assert.deepEqual(operations[0]?.endpointTemplates, [
    "https://spec.example.go.kr/v1/items",
  ]);
  assert.throws(
    () => parseDataGoSwaggerDocument('{ openapi: "3.0.3" }', "application/json"),
    /SWAGGER_JSON_PARSE_FAILED/,
  );
  assert.throws(
    () => parseDataGoSwaggerDocument("openapi: 3.0.3\nopenapi: 3.1.0", "text/yaml"),
    /SWAGGER_YAML_PARSE_FAILED/,
  );
  const aliasExpansion = `
a: &a [1,2,3,4,5,6,7,8,9,10]
b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]
c: [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]`;
  assert.throws(
    () => parseDataGoSwaggerDocument(aliasExpansion, "application/yaml"),
    /SWAGGER_YAML_ALIAS_BUDGET_EXCEEDED/,
  );
});
