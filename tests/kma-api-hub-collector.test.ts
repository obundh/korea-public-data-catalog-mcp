import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  KmaCatalogTransportError,
  KmaCatalogValidationError,
  assertKmaDocumentationUrl,
  auditKmaCatalog,
  buildKmaInventoryRecords,
  canonicalKmaJson,
  deriveKmaCatalogContract,
  fetchKmaHtml,
  normalizeKmaEndpointTemplate,
  parseKmaIndustrialGroupPage,
  parseKmaIndustrialIndexPage,
  parseKmaMainPage,
  parseKmaNormalGroupPage,
  sanitizeKmaDocumentHtml,
  type KmaCollectedCatalog,
  type KmaOperationPlacement,
} from "../scripts/inventory/kma-api-hub-collector-lib.js";

const fixture = (name: string): string =>
  readFileSync(`tests/fixtures/kma-api-hub/${name}`, "utf8");

function parsedFixtureCatalog(): KmaCollectedCatalog {
  const categories = parseKmaMainPage(fixture("main.html"));
  const normalCategory = categories.find((category) => category.categoryId === "2");
  const industrialCategory = categories.find(
    (category) => category.categoryId === "1085",
  );
  assert.ok(normalCategory);
  assert.ok(industrialCategory);
  const normalSeed = {
    categoryId: "2",
    groupId: "238",
    title: "종관기상관측(ASOS)",
    kind: "NORMAL" as const,
    dataTab: null,
    landingUrl: "https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=238",
  };
  const normal = parseKmaNormalGroupPage(
    fixture("normal-group.html"),
    normalCategory,
    normalSeed,
  );
  const industrialIndex = parseKmaIndustrialIndexPage(
    fixture("industrial-group.html"),
  );
  const industrial = parseKmaIndustrialGroupPage(
    fixture("industrial-group.html"),
    industrialCategory,
    industrialIndex.groups[0]!,
  );
  const groups = [normal.selectedGroup, industrial.selectedGroup];
  const placements = [...normal.placements, ...industrial.placements];
  const expected = deriveKmaCatalogContract(categories, groups, placements);
  const audit = auditKmaCatalog(categories, groups, placements, expected);
  return { categories, groups, placements, documents: [], audit };
}

test("main, normal, and industrial fixtures preserve category/group/route structure", () => {
  const catalog = parsedFixtureCatalog();
  assert.deepEqual(
    catalog.categories.map((category) => [category.categoryId, category.kind]),
    [
      ["2", "NORMAL"],
      ["3", "NORMAL"],
      ["1085", "INDUSTRIAL"],
    ],
  );
  assert.equal(catalog.groups.length, 2);
  assert.equal(catalog.placements.length, 3);
  assert.deepEqual(
    catalog.placements.map((placement) => placement.operationId),
    ["418", "418", "1099"],
  );
  assert.equal(catalog.placements[0]?.endpointTemplate.includes("202211"), false);
  assert.match(
    catalog.placements[0]?.endpointTemplate ?? "",
    /tm=\{tm\}.*authKey=\{credential\}/u,
  );
  assert.deepEqual(
    catalog.placements[1]?.requestFields.map((field) => field.name),
    ["authKey", "tm1", "tm2"],
  );
  assert.deepEqual(
    catalog.placements[1]?.responseFields.map((field) => field.name),
    ["TM", "STN"],
  );
  assert.equal(catalog.audit.complete, true);
});

test("unique operation observations and rendered placement relations remain separate and deterministic", () => {
  const catalog = parsedFixtureCatalog();
  const records = buildKmaInventoryRecords(catalog);
  assert.deepEqual(
    Object.fromEntries(
      [
        "KMA_API_CATEGORY",
        "KMA_API_GROUP",
        "KMA_API_OPERATION",
        "KMA_API_OPERATION_PLACEMENT",
      ].map((type) => [type, records.filter((record) => record.recordType === type).length]),
    ),
    {
      KMA_API_CATEGORY: 3,
      KMA_API_GROUP: 2,
      KMA_API_OPERATION: 2,
      KMA_API_OPERATION_PLACEMENT: 3,
    },
  );
  const operation = records.find(
    (record) =>
      record.recordType === "KMA_API_OPERATION" &&
      record.externalId === "operation:418",
  );
  assert.equal(operation?.payload.placement_count, 2);
  assert.deepEqual(
    (operation?.payload.request_fields as Array<{ name: string }>).map(
      (field) => field.name,
    ),
    ["authKey", "tm1", "tm2"],
  );
  assert.equal(operation?.checklistStatus, "BLOCKED_AUTH");
  assert.doesNotMatch(canonicalKmaJson(records), /public-looking-secret/u);

  const reversed = {
    ...catalog,
    categories: [...catalog.categories].reverse(),
    groups: [...catalog.groups].reverse(),
    placements: [...catalog.placements].reverse(),
  };
  reversed.audit = auditKmaCatalog(
    reversed.categories,
    reversed.groups,
    reversed.placements,
    catalog.audit.expectedContract,
  );
  assert.equal(reversed.audit.complete, true);
  assert.equal(
    canonicalKmaJson(buildKmaInventoryRecords(reversed)),
    canonicalKmaJson(records),
  );
});

test("count, ID-set, multiplicity, and per-group churn fail closed", () => {
  const catalog = parsedFixtureCatalog();
  const missing = catalog.placements.slice(1);
  const missingAudit = auditKmaCatalog(
    catalog.categories,
    catalog.groups,
    missing,
    catalog.audit.expectedContract,
  );
  assert.equal(missingAudit.complete, false);
  assert.ok(
    missingAudit.blockers.some(
      (blocker) => blocker.code === "PLACEMENT_COUNT_MISMATCH",
    ),
  );
  assert.throws(
    () => buildKmaInventoryRecords({ ...catalog, placements: missing, audit: missingAudit }),
    /refusing to build observations/u,
  );

  const first = catalog.placements[0]!;
  const second = catalog.placements[1]!;
  const synthetic: KmaOperationPlacement[] = [
    first,
    { ...second, operationId: "419", title: "두 번째 route" },
    { ...first, title: "첫 번째 route의 추가 변형" },
  ];
  const syntheticExpected = deriveKmaCatalogContract(
    catalog.categories,
    catalog.groups,
    synthetic,
  );
  const multiplicityChanged = synthetic.map((placement, index) =>
    index === 2 ? { ...placement, operationId: "419" } : placement,
  );
  const multiplicityAudit = auditKmaCatalog(
    catalog.categories,
    catalog.groups,
    multiplicityChanged,
    syntheticExpected,
  );
  assert.equal(multiplicityAudit.observedContract.normalPlacementCount, 3);
  assert.equal(multiplicityAudit.observedContract.normalUniqueOperationCount, 2);
  assert.ok(
    multiplicityAudit.blockers.some(
      (blocker) => blocker.code === "DUPLICATE_ID_MULTIPLICITY_CHURN",
    ),
  );
  assert.ok(
    multiplicityAudit.blockers.some(
      (blocker) => blocker.code === "GROUP_PLACEMENT_CHURN",
    ),
  );
});

test("HTML schema loss fails closed instead of silently returning fewer operations", () => {
  const categories = parseKmaMainPage(fixture("main.html"));
  const category = categories.find((value) => value.categoryId === "2")!;
  const group = {
    categoryId: "2",
    groupId: "238",
    title: "종관기상관측(ASOS)",
    kind: "NORMAL" as const,
    dataTab: null,
    landingUrl: "https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=238",
  };
  assert.throws(
    () =>
      parseKmaNormalGroupPage(
        fixture("normal-group.html").replaceAll("class=\"url-link\"", "class=\"lost-link\""),
        category,
        group,
      ),
    (error: unknown) =>
      error instanceof KmaCatalogValidationError && error.code === "SCHEMA_CHANGE",
  );
  assert.throws(
    () =>
      parseKmaNormalGroupPage(
        fixture("normal-group.html").replace("onClickGenerateUrl(418)", "onClickGenerateUrl(changed)"),
        category,
        group,
      ),
    (error: unknown) =>
      error instanceof KmaCatalogValidationError && error.code === "SCHEMA_CHANGE",
  );
});

test("documentation URL allowlist blocks SSRF and actual API value paths", () => {
  assert.equal(
    assertKmaDocumentationUrl(
      "https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=238",
    ).hostname,
    "apihub.kma.go.kr",
  );
  for (const unsafe of [
    "http://apihub.kma.go.kr/main.do",
    "https://evil.example/main.do",
    "https://apihub.kma.go.kr@evil.example/main.do",
    "https://apihub.kma.go.kr/api/typ01/url/kma_sfctm2.php",
    "https://apihub.kma.go.kr/apiList.do?seqApi=2&url=http://127.0.0.1/",
    "https://apihub.kma.go.kr/main.do?authKey=secret",
  ]) {
    assert.throws(
      () => assertKmaDocumentationUrl(unsafe),
      (error: unknown) => error instanceof KmaCatalogTransportError,
      unsafe,
    );
  }
});

test("endpoint templates erase all sample values, tolerate official positional/duplicate parameters, and scrub credentials", () => {
  const normalized = normalizeKmaEndpointTemplate(
    "https://apihub.kma.go.kr/api/typ03/cgi/aws3/example?202305031000&0&stn=108&stn=109&authKey=real-secret&authKey={인증키입력}",
  );
  assert.equal(
    normalized.endpointTemplate,
    "https://apihub.kma.go.kr/api/typ03/cgi/aws3/example?{arg1}&{arg2}&stn={stn}&stn={stn}&authKey={credential}&authKey={credential}",
  );
  assert.deepEqual(normalized.parameterNames, ["stn", "authKey"]);
  assert.deepEqual(normalized.credentialParameterNames, ["authKey"]);
  assert.doesNotMatch(canonicalKmaJson(normalized), /real-secret|202305031000/u);
  const sanitized = sanitizeKmaDocumentHtml(
    '<a href="/x?authKey=real-secret&amp;serviceKey=another-secret">x</a>',
  );
  assert.doesNotMatch(sanitized, /real-secret|another-secret/u);
  assert.match(sanitized, /authKey=\{credential\}/u);
  assert.match(sanitized, /serviceKey=\{credential\}/u);
});

test("HTTP reader rejects redirects, wrong MIME, oversized bodies, and timeouts without sending credentials", async () => {
  let capturedInit: RequestInit | undefined;
  const safeFetch: typeof fetch = async (_input, init) => {
    capturedInit = init;
    return new Response(
      '<html><a href="/x?authKey=real-secret">fixture</a></html>',
      { status: 200, headers: { "content-type": "text/html;charset=UTF-8" } },
    );
  };
  const document = await fetchKmaHtml("https://apihub.kma.go.kr/main.do", {
    fetchImpl: safeFetch,
    timeoutMs: 1_000,
    maximumBodyBytes: 4_096,
  });
  assert.equal(capturedInit?.redirect, "manual");
  assert.equal(capturedInit?.credentials, "omit");
  const headers = new Headers(capturedInit?.headers);
  assert.equal(headers.has("authorization"), false);
  assert.equal(headers.has("cookie"), false);
  assert.doesNotMatch(document.body, /real-secret/u);

  const redirectFetch: typeof fetch = async () =>
    new Response(null, {
      status: 302,
      headers: { location: "http://127.0.0.1/private" },
    });
  await assert.rejects(
    fetchKmaHtml("https://apihub.kma.go.kr/main.do", {
      fetchImpl: redirectFetch,
    }),
    /REDIRECT_REJECTED/u,
  );

  const mimeFetch: typeof fetch = async () =>
    new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  await assert.rejects(
    fetchKmaHtml("https://apihub.kma.go.kr/main.do", { fetchImpl: mimeFetch }),
    /CONTENT_TYPE_REJECTED/u,
  );

  const largeFetch: typeof fetch = async () =>
    new Response("x".repeat(2_048), {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  await assert.rejects(
    fetchKmaHtml("https://apihub.kma.go.kr/main.do", {
      fetchImpl: largeFetch,
      maximumBodyBytes: 1_024,
    }),
    /BODY_TOO_LARGE/u,
  );

  const timeoutFetch: typeof fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
        { once: true },
      );
    });
  await assert.rejects(
    fetchKmaHtml("https://apihub.kma.go.kr/main.do", {
      fetchImpl: timeoutFetch,
      timeoutMs: 100,
    }),
    /REQUEST_TIMEOUT/u,
  );
});
