import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  Headers,
  Response,
  fetch as undiciFetch,
  type Dispatcher,
} from "undici";

import {
  MND_OPEN_DATA_API_DETAIL_PATH,
  MND_OPEN_DATA_ORIGIN,
  MND_OPEN_DATA_LIST_PATH,
  MndCatalogTransportError,
  MndCatalogValidationError,
  assertMndDocumentationUrl,
  auditMndCatalog,
  buildMndApiDocumentationUrl,
  buildMndInventoryRecords,
  buildMndListUrl,
  canonicalMndJson,
  collectMndOpenDataCatalog,
  deriveMndCatalogContract,
  fetchMndDocumentationHtml,
  mndSha256,
  parseMndApiDocumentation,
  parseMndDatasetListPage,
  resolveMndAliasTargetStatus,
  sanitizeMndDocumentationHtml,
  type MndCollectedCatalog,
  type MndDataGoAlias,
  type MndDocumentFetcher,
  type MndRawDocument,
} from "../scripts/inventory/mnd-open-data-collector-lib.js";
import type { ValidatedDataGoContractTarget } from "../scripts/inventory/data-go-http-security.js";

const fixture = (name: string): string =>
  readFileSync(`tests/fixtures/mnd-open-data/${name}`, "utf8");

function rawDocument(officialUrl: string, body: string): MndRawDocument {
  const bytes = Buffer.from(body, "utf8");
  return {
    officialUrl,
    body,
    mimeType: "text/html;charset=utf-8",
    byteLength: bytes.length,
    sha256: mndSha256(bytes),
  };
}

function fixtureFetcher(requests: string[]): MndDocumentFetcher {
  return async (url) => {
    requests.push(url);
    if (url === buildMndListUrl(1)) {
      return rawDocument(url, fixture("list-full.html"));
    }
    if (url === buildMndListUrl(1, true)) {
      return rawDocument(url, fixture("list-api.html"));
    }
    if (url === buildMndApiDocumentationUrl("OA-100")) {
      return rawDocument(url, fixture("api-detail.html"));
    }
    throw new Error(`fixture refused unexpected URL ${url}`);
  };
}

function fixtureExpectedContract() {
  const datasets = parseMndDatasetListPage(fixture("list-full.html")).rows;
  const detail = parseMndApiDocumentation(fixture("api-detail.html"), "OA-100");
  return deriveMndCatalogContract(datasets, [detail], [], 1, 1);
}

async function fixtureCatalog(): Promise<{
  catalog: MndCollectedCatalog;
  requests: string[];
}> {
  const requests: string[] = [];
  const catalog = await collectMndOpenDataCatalog({
    fetchDocument: fixtureFetcher(requests),
    aliases: [],
    expectedContract: fixtureExpectedContract(),
    concurrency: 4,
  });
  return { catalog, requests };
}

test("MND list and API documentation fixtures preserve dataset/API metadata without PII", () => {
  const full = parseMndDatasetListPage(fixture("list-full.html"));
  const api = parseMndDatasetListPage(fixture("list-api.html"), true);
  assert.deepEqual(
    full.rows.map((row) => [row.infId, row.formats, row.primaryFormat]),
    [
      ["OA-100", ["A", "S"], "S"],
      ["OA-200", ["F"], "F"],
    ],
  );
  assert.deepEqual(api.rows.map((row) => row.infId), ["OA-100"]);
  assert.equal(api.rows[0]?.primaryFormat, "A");

  const detail = parseMndApiDocumentation(fixture("api-detail.html"), "OA-100");
  assert.equal(detail.serviceCode, "DS_TB_MND_EXAMPLE");
  assert.equal(detail.publishedRequestAddress, "http://openapi.mnd.go.kr");
  assert.equal(detail.normalizedRequestOrigin, "https://openapi.mnd.go.kr");
  assert.equal(
    detail.endpointTemplate,
    "https://openapi.mnd.go.kr/{KEY}/{TYPE}/DS_TB_MND_EXAMPLE/{START_INDEX}/{END_INDEX}/",
  );
  assert.deepEqual(
    detail.requestFields.map((field) => field.name),
    ["KEY", "TYPE", "SERVICE", "START_INDEX", "END_INDEX"],
  );
  assert.equal(detail.responseFields.length, 6);
  assert.equal(
    detail.metadata.copyrightOwnerStatus,
    "WITHHELD_POTENTIAL_PERSONAL_DATA",
  );
  assert.ok(detail.joinCandidates.length >= 5);
  assert.ok(
    detail.joinCandidates.every(
      (candidate) =>
        candidate.confidence === "CANDIDATE" &&
        candidate.evidence === "PUBLISHED_RESPONSE_FIELD",
    ),
  );
  assert.doesNotMatch(
    canonicalMndJson(detail),
    /홍길동|김담당|010-1111-2222|02-123-4567|private-user/u,
  );
});

test("sanitizer removes value iframes, value links, and all potential personal-data cells", () => {
  const sanitized = sanitizeMndDocumentationHtml(fixture("api-detail.html"));
  assert.doesNotMatch(sanitized, /<iframe/iu);
  assert.doesNotMatch(sanitized, /public-looking-secret/u);
  assert.doesNotMatch(
    sanitized,
    /홍길동|김담당|010-1111-2222|02-123-4567|private-user/u,
  );
  assert.match(sanitized, /actual-value-api-not-fetched/u);
  const detail = parseMndApiDocumentation(sanitized, "OA-100");
  assert.equal(detail.serviceCode, "DS_TB_MND_EXAMPLE");
});

test("fixture census fetches only catalog/docs and builds deterministic dataset, API, and cautious join records", async () => {
  const { catalog, requests } = await fixtureCatalog();
  assert.equal(catalog.audit.complete, true);
  assert.deepEqual(catalog.audit.coverage, {
    datasets: 2,
    apis: 1,
    dataGoAliases: 0,
    dataGoApiAliases: 0,
    currentDataGoApiAliases: 0,
    directOnlyApis: 1,
    minimumDirectOnlyApisFromAliasEvidence: 1,
    documents: 3,
    actualValueCalls: 0,
  });
  assert.deepEqual(requests, [
    buildMndListUrl(1),
    buildMndListUrl(1, true),
    buildMndApiDocumentationUrl("OA-100"),
  ]);
  assert.ok(requests.every((url) => new URL(url).origin === MND_OPEN_DATA_ORIGIN));
  assert.ok(requests.every((url) => !url.includes("sheetview2.jsp")));

  const records = buildMndInventoryRecords(catalog);
  assert.deepEqual(
    Object.fromEntries(
      [
        "MND_OPEN_DATA_DATASET",
        "MND_OPEN_DATA_API",
        "MND_OPEN_DATA_DATA_GO_ALIAS",
      ].map((recordType) => [
        recordType,
        records.filter((record) => record.recordType === recordType).length,
      ]),
    ),
    {
      MND_OPEN_DATA_DATASET: 2,
      MND_OPEN_DATA_API: 1,
      MND_OPEN_DATA_DATA_GO_ALIAS: 0,
    },
  );
  const operation = records.find((record) => record.recordType === "MND_OPEN_DATA_API");
  assert.equal(operation?.checklistStatus, "BLOCKED_AUTH");
  assert.deepEqual(operation?.payload.access_blockers, [
    "USER_SPECIFIC_KEY_REQUIRED",
    "CENTRAL_KEY_SHARING_PROHIBITED",
  ]);
  const authentication = operation?.payload.authentication as Record<string, unknown>;
  assert.equal(authentication.userSpecificKeyRequired, true);
  assert.equal(authentication.centralKeySharingProhibited, true);
  const joinCandidates = operation?.payload.join_candidates as Array<{
    confidence: string;
    evidence: string;
  }>;
  assert.ok(
    joinCandidates.every(
      (candidate) =>
        candidate.confidence === "CANDIDATE" &&
        candidate.evidence === "PUBLISHED_RESPONSE_FIELD",
    ),
  );
  const canonical = canonicalMndJson(records);
  assert.doesNotMatch(canonical, /VERIFIED_JOIN|verified_join|public-looking-secret/u);
  assert.doesNotMatch(
    canonical,
    /홍길동|김담당|010-1111-2222|02-123-4567|private-user/u,
  );

  const reversed: MndCollectedCatalog = {
    ...catalog,
    datasets: [...catalog.datasets].reverse(),
    apiDetails: [...catalog.apiDetails].reverse(),
    aliases: [...catalog.aliases].reverse(),
  };
  assert.equal(
    canonicalMndJson(buildMndInventoryRecords(reversed)),
    canonicalMndJson(records),
  );
});

test("schema, page-total, identity, and contract drift fail closed", async () => {
  assert.throws(
    () =>
      parseMndDatasetListPage(
        fixture("list-full.html").replace("<th>조회수</th>", ""),
      ),
    (error: unknown) =>
      error instanceof MndCatalogValidationError && error.code === "SCHEMA_CHANGE",
  );
  assert.throws(
    () =>
      parseMndDatasetListPage(
        fixture("list-full.html").replace("2건,", "3건,"),
      ),
    /PAGE_TOTAL_MISMATCH/u,
  );
  assert.throws(
    () =>
      parseMndDatasetListPage(
        fixture("list-full.html").replaceAll("'OA-200','F'", "'OA-200','X'"),
      ),
    /unknown MND service format/u,
  );
  assert.throws(
    () =>
      parseMndApiDocumentation(
        fixture("api-detail.html").replace(
          "<tr><td>END_INDEX</td><td>INTEGER(필수)</td><td>요청종료위치</td><td>정수 입력</td></tr>",
          "",
        ),
        "OA-100",
      ),
    /request envelope changed/u,
  );
  assert.throws(
    () => parseMndApiDocumentation(fixture("api-detail.html"), "OA-999"),
    /DOCUMENT_IDENTITY_MISMATCH/u,
  );

  const { catalog } = await fixtureCatalog();
  const incompleteAudit = auditMndCatalog(
    catalog.datasets.slice(1),
    catalog.apiDetails,
    catalog.aliases,
    catalog.documents,
    1,
    1,
    catalog.audit.expectedContract,
  );
  assert.equal(incompleteAudit.complete, false);
  assert.ok(
    incompleteAudit.blockers.some(
      (blocker) => blocker.code === "DATASET_COUNT_MISMATCH",
    ),
  );
  assert.throws(
    () => buildMndInventoryRecords({ ...catalog, audit: incompleteAudit }),
    /refusing to build MND observations/u,
  );
});

test("historical data.go.kr aliases are classified without pretending they are current API matches", () => {
  const datasets = parseMndDatasetListPage(fixture("list-full.html")).rows;
  const details = [parseMndApiDocumentation(fixture("api-detail.html"), "OA-100")];
  const base = {
    title: "alias",
    landingUrl: "https://www.data.go.kr/data/1/openapi.do",
    observedOfficialOutboundUrl:
      "http://opendata.mnd.go.kr/openinf/openapiview2.jsp?infId=OA-100",
    normalizedMndUrl: buildMndApiDocumentationUrl("OA-100"),
    evidenceSourceId: "data-go-kr-api-contracts" as const,
    evidenceRecordType: "DATA_GO_KR_API_LINK" as const,
  };
  const aliases: MndDataGoAlias[] = [
    { ...base, dataGoId: "1", infId: "OA-100", kind: "API" },
    { ...base, dataGoId: "2", infId: "OA-100", kind: "DATASET_ONLY" },
    { ...base, dataGoId: "3", infId: "OA-200", kind: "API" },
    { ...base, dataGoId: "4", infId: "OA-999", kind: "API" },
  ];
  assert.deepEqual(
    aliases.map((value) => resolveMndAliasTargetStatus(value, datasets, details)),
    [
      "CURRENT_API",
      "CURRENT_DATASET_API_VIA_NON_API_ALIAS",
      "CURRENT_DATASET_NON_API",
      "ABSENT_FROM_CURRENT_LIST",
    ],
  );
});

function fakeDispatcher(): Dispatcher {
  return { destroy: async () => undefined } as unknown as Dispatcher;
}

const publicTransportDependencies = {
  resolveHost: async () => ["1.1.1.1"],
  createDispatcher: (_target: ValidatedDataGoContractTarget) => fakeDispatcher(),
};

test("documentation allowlist blocks SSRF, credentials, value APIs, and non-document detail bodies", () => {
  assert.equal(
    assertMndDocumentationUrl(buildMndListUrl(1)).pathname,
    MND_OPEN_DATA_LIST_PATH,
  );
  assert.equal(
    assertMndDocumentationUrl(buildMndApiDocumentationUrl("OA-100")).pathname,
    MND_OPEN_DATA_API_DETAIL_PATH,
  );
  for (const unsafe of [
    "http://opendata.mnd.go.kr/openinf/dataset/datasetlist2.jsp?pageNo=1",
    "https://evil.example/openinf/dataset/datasetlist2.jsp?pageNo=1",
    "https://opendata.mnd.go.kr@evil.example/openinf/dataset/datasetlist2.jsp?pageNo=1",
    "https://openapi.mnd.go.kr/sample/json/SERVICE/1/5/",
    "https://opendata.mnd.go.kr/openinf/sheetview2.jsp?infId=OA-100",
    "https://opendata.mnd.go.kr/openinf/openapiview2.jsp?infId=OA-100&KEY=secret",
    "https://opendata.mnd.go.kr/openinf/openapiview2.jsp?infId=OA-100&infId=OA-101",
    "https://opendata.mnd.go.kr/openinf/dataset/datasetlist2.jsp?pageNo=26",
    "https://opendata.mnd.go.kr/openinf/dataset/datasetlist2.jsp?leftSrvType=S&pageNo=1",
  ]) {
    assert.throws(
      () => assertMndDocumentationUrl(unsafe),
      (error: unknown) => error instanceof MndCatalogTransportError,
      unsafe,
    );
  }
});

test("bounded transport omits secrets, revalidates redirects/DNS, and rejects bad bodies", async () => {
  let capturedInit: Parameters<typeof undiciFetch>[1];
  const safeFetch = (async (_input, init) => {
    capturedInit = init;
    return new Response(fixture("list-full.html"), {
      status: 200,
      headers: { "content-type": "text/html;charset=utf-8" },
    });
  }) as typeof undiciFetch;
  const document = await fetchMndDocumentationHtml(buildMndListUrl(1), {
    ...publicTransportDependencies,
    fetchImpl: safeFetch,
    timeoutMs: 1_000,
  });
  assert.equal(parseMndDatasetListPage(document.body).rows.length, 2);
  assert.equal(capturedInit?.redirect, "manual");
  const headers = new Headers(capturedInit?.headers);
  assert.equal(headers.has("authorization"), false);
  assert.equal(headers.has("cookie"), false);

  let redirects = 0;
  const redirectFetch = (async () => {
    redirects += 1;
    if (redirects === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: buildMndListUrl(1, true) },
      });
    }
    return new Response(fixture("list-api.html"), {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  }) as typeof undiciFetch;
  const redirected = await fetchMndDocumentationHtml(buildMndListUrl(1), {
    ...publicTransportDependencies,
    fetchImpl: redirectFetch,
  });
  assert.equal(redirected.officialUrl, buildMndListUrl(1, true));
  assert.equal(redirects, 2);

  const unsafeRedirect = (async () =>
    new Response(null, {
      status: 302,
      headers: { location: "https://openapi.mnd.go.kr/sample/json/x/1/5/" },
    })) as typeof undiciFetch;
  await assert.rejects(
    fetchMndDocumentationHtml(buildMndListUrl(1), {
      ...publicTransportDependencies,
      fetchImpl: unsafeRedirect,
    }),
    /outside the MND public documentation origin/u,
  );

  let privateFetchCalled = false;
  await assert.rejects(
    fetchMndDocumentationHtml(buildMndListUrl(1), {
      resolveHost: async () => ["127.0.0.1"],
      fetchImpl: (async () => {
        privateFetchCalled = true;
        return new Response(fixture("list-full.html"));
      }) as typeof undiciFetch,
    }),
    /public addresses/u,
  );
  assert.equal(privateFetchCalled, false);

  const wrongMime = (async () =>
    new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof undiciFetch;
  await assert.rejects(
    fetchMndDocumentationHtml(buildMndListUrl(1), {
      ...publicTransportDependencies,
      fetchImpl: wrongMime,
    }),
    /CONTENT_TYPE_REJECTED/u,
  );

  const largeBody = (async () =>
    new Response("x".repeat(2_048), {
      status: 200,
      headers: { "content-type": "text/html" },
    })) as typeof undiciFetch;
  await assert.rejects(
    fetchMndDocumentationHtml(buildMndListUrl(1), {
      ...publicTransportDependencies,
      fetchImpl: largeBody,
      maximumBodyBytes: 1_024,
    }),
    /BODY_TOO_LARGE/u,
  );

  const timeoutFetch = (async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
        { once: true },
      );
    })) as typeof undiciFetch;
  await assert.rejects(
    fetchMndDocumentationHtml(buildMndListUrl(1), {
      ...publicTransportDependencies,
      fetchImpl: timeoutFetch,
      timeoutMs: 100,
    }),
    /REQUEST_TIMEOUT/u,
  );
});
