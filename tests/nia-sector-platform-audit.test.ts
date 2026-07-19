import assert from "node:assert/strict";
import test from "node:test";

import {
  canonicalNiaAuditSignature,
  niaPlatformDefinitions,
  parseNfarmDatasetPage,
  parseOneWindowDatasetSearch,
  parseOneWindowPlatformList,
  probeMatchesExpectedPlatform,
} from "../scripts/inventory/nia-sector-platform-audit-lib.js";

test("NIA audit universe contains the integrated map and exactly 21 unique sectors", () => {
  assert.equal(niaPlatformDefinitions.length, 22);
  assert.equal(niaPlatformDefinitions[0]?.id, "integrated-map");
  assert.equal(new Set(niaPlatformDefinitions.map((item) => item.id)).size, 22);
  assert.equal(
    new Set(
      niaPlatformDefinitions.map((item) =>
        new URL(item.historicUrl).hostname.replace(/^www\./, ""),
      ),
    ).size,
    22,
  );
  const geospatial = niaPlatformDefinitions.find(
    (item) => item.id === "geospatial",
  );
  assert.equal(geospatial?.historicUrl, "https://bigdata-geo.kr/");
  assert.equal(geospatial?.currentUrl, "https://geomarket.kr/user/main.do");
  assert.equal(
    geospatial?.decision,
    "HISTORIC_DOMAIN_REPURPOSED_ALIAS_ACTIVE",
  );
});

test("One-window platform parser reconciles its declared count and rejects duplicates", () => {
  const parsed = parseOneWindowPlatformList({
    totalCount: "2",
    result: [
      {
        pltfrmNo: "1",
        pltfrmNm: "금융",
        hmpgAddr: "www.bigdata-finance.kr",
        sthdrNm: null,
      },
      {
        pltfrmNo: "2",
        pltfrmNm: "환경",
        hmpgAddr: "https://www.bigdata-environment.kr/",
        sthdrNm: "한국수자원공사",
      },
    ],
  });
  assert.equal(parsed.reportedTotal, 2);
  assert.deepEqual(parsed.rows[1], {
    platformId: "2",
    name: "환경",
    homepage: "https://www.bigdata-environment.kr/",
    owner: "한국수자원공사",
  });
  assert.throws(
    () =>
      parseOneWindowPlatformList({
        totalCount: "2",
        result: [
          { pltfrmNo: "1", pltfrmNm: "금융" },
          { pltfrmNo: "1", pltfrmNm: "환경" },
        ],
      }),
    /duplicate platform IDs/,
  );
});

test("One-window sector enumeration reconciles exact total, IDs, and duplicates", () => {
  const parsed = parseOneWindowDatasetSearch(
    {
      hits: {
        total: { value: 2, relation: "eq" },
        hits: [
          {
            _id: "e-2",
            _source: {
              dataset_id: "20",
              plaform_name: "환경",
              title: "환경 데이터 B",
              type: "파일 데이터(FILE)",
              modified: "20260718",
              crtr_gds_no: "catalog-b",
            },
          },
          {
            _id: "e-1",
            _source: {
              dataset_id: "10",
              plaform_name: "환경",
              title: "환경 데이터 A",
            },
          },
        ],
      },
    },
    "환경",
  );
  assert.equal(parsed.reportedTotal, 2);
  assert.equal(parsed.countDelta, 0);
  assert.equal(parsed.uniqueDatasetIds, 2);
  assert.deepEqual(parsed.duplicateDatasetIds, []);
  assert.match(parsed.datasetIdSha256, /^[a-f0-9]{64}$/);

  const duplicate = parseOneWindowDatasetSearch(
    {
      hits: {
        total: { value: 2, relation: "eq" },
        hits: [
          {
            _id: "one",
            _source: {
              dataset_id: "10",
              plaform_name: "환경",
              title: "A",
            },
          },
          {
            _id: "two",
            _source: {
              dataset_id: "10",
              plaform_name: "환경",
              title: "A duplicate",
            },
          },
        ],
      },
    },
    "환경",
  );
  assert.deepEqual(duplicate.duplicateDatasetIds, ["10"]);
  assert.equal(duplicate.uniqueDatasetIds, 1);
});

test("dataset parser rejects approximate totals and platform contamination", () => {
  assert.throws(
    () =>
      parseOneWindowDatasetSearch(
        { hits: { total: { value: 10_000, relation: "gte" }, hits: [] } },
        "문화",
      ),
    /relation=eq/,
  );
  assert.throws(
    () =>
      parseOneWindowDatasetSearch(
        {
          hits: {
            total: { value: 1, relation: "eq" },
            hits: [
              {
                _id: "1",
                _source: {
                  dataset_id: "1",
                  plaform_name: "금융",
                  title: "wrong platform",
                },
              },
            ],
          },
        },
        "문화",
      ),
    /platform mismatch/,
  );
});

test("N-farm parser reconciles the direct catalog total and UUID identifiers", () => {
  const parsed = parseNfarmDatasetPage({
    totalElements: 2,
    totalPages: 1,
    content: [
      {
        dataSetId: "c01a5050-80fb-11ed-91e5-8b37c9dd1946",
        title: "근권부 생육 데이터",
        dataType: "정형",
        mediaType: "csv",
      },
      {
        dataSetId: "f9221400-3286-4e4a-a7f6-89e99bdf2600",
        title: "시설원예 데이터",
      },
    ],
  });
  assert.equal(parsed.reportedTotal, 2);
  assert.equal(parsed.countDelta, 0);
  assert.equal(parsed.uniqueDatasetIds, 2);
  assert.deepEqual(parsed.duplicateDatasetIds, []);
  assert.match(parsed.datasetIdSha256, /^[a-f0-9]{64}$/);
});

test("canonical audit signature is order-independent but detects status and ID changes", () => {
  const first = [
    {
      id: "a",
      decision: "ACTIVE_CURRENT_DOMAIN" as const,
      currentUrl: "https://a.example/",
      aliases: ["https://old-a.example/", "https://a.example/"],
      oneWindowReportedTotal: 2,
      oneWindowDatasetIdSha256: "a".repeat(64),
    },
    {
      id: "b",
      decision: "MOVED_TO_CURRENT_ALIAS" as const,
      currentUrl: "https://b.example/",
      aliases: ["https://b.example/"],
      oneWindowReportedTotal: 1,
      oneWindowDatasetIdSha256: "b".repeat(64),
    },
  ];
  assert.equal(
    canonicalNiaAuditSignature(first),
    canonicalNiaAuditSignature([
      { ...first[1]!, aliases: [...first[1]!.aliases].reverse() },
      { ...first[0]!, aliases: [...first[0]!.aliases].reverse() },
    ]),
  );
  assert.notEqual(
    canonicalNiaAuditSignature(first),
    canonicalNiaAuditSignature([
      first[0]!,
      { ...first[1]!, oneWindowReportedTotal: 2 },
    ]),
  );
});

test("probe marker matching ignores scripts/styles and prevents recycled-domain false positives", () => {
  assert.equal(
    probeMatchesExpectedPlatform(
      "<title>공간데이터마켓</title><main>OPEN API 신청</main>",
      ["공간데이터마켓", "open api 신청"],
    ),
    true,
  );
  assert.equal(
    probeMatchesExpectedPlatform(
      "<title>지오데이터 인사이트</title><main>부동산 분석 정보 미디어</main>",
      ["공간데이터마켓", "open api 신청"],
    ),
    false,
  );
});
