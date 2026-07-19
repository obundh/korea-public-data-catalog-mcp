import assert from "node:assert/strict";
import test from "node:test";

import {
  auditOneWindowEnumeration,
  buildOneWindowInventoryRecord,
  canonicalOneWindowJson,
  evaluateOneWindowRunCompleteness,
  ONE_WINDOW_DATASET_SOURCE_FIELDS,
  parseOneWindowPitPage,
  resolveOneWindowPlatformMetadata,
  sha256OneWindow,
  type OneWindowDatasetDocument,
} from "../scripts/inventory/one-window-collector-lib.js";

function source(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    dataset_id: "dataset-1",
    crtr_gds_no: "catalog-1",
    title: "테스트 데이터",
    description: "설명",
    plaform_name: "공공데이터포털",
    gds_clsf_nm: "경제금융",
    categories: "공공행정",
    classifies: "공공데이터포털 카탈로그(기타)",
    type: "파일 데이터(FILE)",
    file_type: "CSV",
    price_info: "N",
    keywords: "테스트 데이터",
    modified: "20260105",
    index_time: "volatile-index-time",
    title_embedding: [0.1, 0.2],
    ...overrides,
  };
}

function page(
  overrides: Record<string, unknown> = {},
  sourceOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    pit_id: "volatile-pit-1",
    hits: {
      total: { value: 1, relation: "eq" },
      hits: [
        {
          _id: "elastic-1",
          _score: 0.123,
          _source: source(sourceOverrides),
          sort: [77],
        },
      ],
    },
    ...overrides,
  };
}

test("PIT parser keeps the stable catalog metadata required by inventory", () => {
  const parsed = parseOneWindowPitPage(page());
  assert.equal(parsed.reportedTotal, 1);
  assert.equal(parsed.hits.length, 1);
  assert.deepEqual(parsed.hits[0]?.document, {
    elasticId: "elastic-1",
    datasetId: "dataset-1",
    catalogId: "catalog-1",
    title: "테스트 데이터",
    description: "설명",
    platformName: "공공데이터포털",
    sectorName: "경제금융",
    categoryName: "공공행정",
    catalogClassification: "공공데이터포털 카탈로그(기타)",
    productType: "파일 데이터(FILE)",
    fileType: "CSV",
    priceInfo: "N",
    keywords: "테스트 데이터",
    modified: "20260105",
  });
  assert.equal(parsed.hits[0]?.sort[0], 77);
});

test("payload hash excludes PIT, score, sort, index time, and embedding volatility", () => {
  const first = parseOneWindowPitPage(page()).hits[0]!.document;
  const secondPage = page(
    { pit_id: "volatile-pit-2" },
    {
      index_time: "changed-index-time",
      title_embedding: [9, 8, 7],
    },
  );
  const hits = (secondPage.hits as { hits: Array<Record<string, unknown>> }).hits;
  hits[0]!.sort = [999];
  hits[0]!._score = 999;
  const second = parseOneWindowPitPage(secondPage).hits[0]!.document;
  const metadata = {
    platformId: "81",
    listedName: "공공데이터포털",
    homepage: "https://www.data.go.kr/",
    owner: null,
  };
  const firstPayload = canonicalOneWindowJson(
    buildOneWindowInventoryRecord(first, metadata).payload,
  );
  const secondPayload = canonicalOneWindowJson(
    buildOneWindowInventoryRecord(second, metadata).payload,
  );
  assert.equal(firstPayload, secondPayload);
  assert.equal(sha256OneWindow(firstPayload), sha256OneWindow(secondPayload));
  assert.doesNotMatch(firstPayload, /pit|index_time|embedding|_score|sort/);
  assert.equal(
    ONE_WINDOW_DATASET_SOURCE_FIELDS.includes("index_time" as never),
    false,
  );
});

test("multi-catalog order and its derived classifies text do not churn payload hashes", () => {
  const first = parseOneWindowPitPage(
    page({}, {
      crtr_gds_no: "117550311 100189422",
      classifies: "스마트팜 데이터 카탈로그 장미 데이터",
    }),
  ).hits[0]!.document;
  const second = parseOneWindowPitPage(
    page({}, {
      crtr_gds_no: "100189422 117550311",
      classifies: "장미 데이터 스마트팜 데이터 카탈로그",
    }),
  ).hits[0]!.document;
  const metadata = {
    platformId: "119",
    listedName: "스마트팜",
    homepage: "www.n-farm.kr",
    owner: null,
  };
  const firstPayload = canonicalOneWindowJson(
    buildOneWindowInventoryRecord(first, metadata).payload,
  );
  const secondPayload = canonicalOneWindowJson(
    buildOneWindowInventoryRecord(second, metadata).payload,
  );
  assert.equal(firstPayload, secondPayload);
  assert.match(firstPayload, /"catalog_ids":\["100189422","117550311"\]/);
  assert.doesNotMatch(firstPayload, /catalog_classification|classifies/);
});

test("spatial index alias resolves to the current platform-list identity", () => {
  const resolved = resolveOneWindowPlatformMetadata("공간융합", [
    {
      platformId: "118",
      name: "공간데이터마켓",
      homepage: "www.bigdata-geo.kr",
      owner: null,
    },
  ]);
  assert.deepEqual(resolved, {
    platformId: "118",
    listedName: "공간데이터마켓",
    homepage: "www.bigdata-geo.kr",
    owner: null,
  });
});

test("enumeration audit reconciles every partition and exposes duplicate IDs", () => {
  const first = parseOneWindowPitPage(page()).hits[0]!.document;
  const second: OneWindowDatasetDocument = {
    ...first,
    elasticId: "elastic-2",
    datasetId: "dataset-2",
    catalogId: "catalog-2",
    productType: "데이터서비스(API)",
    fileType: "JSON",
  };
  const exact = auditOneWindowEnumeration([first, second], 2);
  assert.equal(exact.uniqueDatasetIds, 2);
  assert.deepEqual(exact.duplicateDatasetIds, []);
  assert.equal(exact.platformPartitionSum, 2);
  assert.equal(exact.sectorPartitionSum, 2);
  assert.equal(exact.categoryPartitionSum, 2);
  assert.equal(exact.productTypePartitionSum, 2);
  assert.equal(exact.fileTypePartitionSum, 2);
  assert.deepEqual(exact.productTypeCounts, {
    "데이터서비스(API)": 1,
    "파일 데이터(FILE)": 1,
  });

  const duplicate = auditOneWindowEnumeration(
    [first, { ...second, datasetId: first.datasetId }],
    2,
  );
  assert.equal(duplicate.uniqueDatasetIds, 1);
  assert.deepEqual(duplicate.duplicateDatasetIds, ["dataset-1"]);
});

test("only an uncapped, exact, raw-evidenced traversal can be COMPLETE", () => {
  const complete = evaluateOneWindowRunCompleteness({
    explicitCapConfigured: false,
    reportedTotal: 2,
    enumeratedRows: 2,
    uniqueDatasetIds: 2,
    duplicateDatasetIds: [],
    totalsConsistentAcrossPages: true,
    platformPartitionSum: 2,
    sectorPartitionSum: 2,
    categoryPartitionSum: 2,
    productTypePartitionSum: 2,
    fileTypePartitionSum: 2,
    unmatchedPlatformNames: [],
    rawPageCount: 1,
  });
  assert.deepEqual(complete, {
    status: "COMPLETE",
    complete: true,
    partialReasons: [],
  });

  const capped = evaluateOneWindowRunCompleteness({
    explicitCapConfigured: true,
    reportedTotal: 2,
    enumeratedRows: 2,
    uniqueDatasetIds: 2,
    duplicateDatasetIds: [],
    totalsConsistentAcrossPages: true,
    platformPartitionSum: 2,
    sectorPartitionSum: 2,
    categoryPartitionSum: 2,
    productTypePartitionSum: 2,
    fileTypePartitionSum: 2,
    unmatchedPlatformNames: [],
    rawPageCount: 1,
  });
  assert.equal(capped.status, "PARTIAL");
  assert.deepEqual(capped.partialReasons, ["EXPLICIT_PAGE_CAP_CONFIGURED"]);
});

test("approximate totals and missing required classification fields are rejected", () => {
  assert.throws(
    () =>
      parseOneWindowPitPage(
        page({
          hits: {
            total: { value: 1, relation: "gte" },
            hits: [],
          },
        }),
      ),
    /relation=eq/,
  );
  assert.throws(
    () => parseOneWindowPitPage(page({}, { gds_clsf_nm: "" })),
    /gds_clsf_nm/,
  );
});
