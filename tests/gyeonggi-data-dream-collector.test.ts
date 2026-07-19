import assert from "node:assert/strict";
import test from "node:test";

import {
  buildGyeonggiLiveApiUrl,
  catalogUrl,
  countCatalogAccesses,
  normalizeGyeonggiAliasTitle,
  parseGyeonggiCatalogPage,
  parseGyeonggiCities,
  parseGyeonggiManifestResponse,
  parseGyeonggiMultimediaPage,
  parseGyeonggiProviders,
  stableGyeonggiAccessMetadata,
  stableGyeonggiChildData,
  stableGyeonggiRawRecord,
} from "../scripts/inventory/crawl-gyeonggi-data-dream.js";

test("catalog requests use the stable official name ordering", () => {
  const url = new URL(catalogUrl(3, 50, { category: "D" }));
  assert.equal(url.searchParams.get("page"), "3");
  assert.equal(url.searchParams.get("sort"), "name");
  assert.equal(url.searchParams.get("category"), "D");

  const providerUrl = new URL(catalogUrl(1, 50, { orgCd: "AG03" }));
  assert.equal(providerUrl.searchParams.get("orgCd"), "AG03");
  assert.equal(providerUrl.searchParams.has("tagNm"), false);
});

test("catalog parser preserves the Gyeonggi ID and all six delivery sequences", () => {
  const parsed = parseGyeonggiCatalogPage(
    JSON.stringify({
      result: {
        pageInfo: {
          currentPage: 1,
          pageSize: 50,
          totalElements: 1,
          totalPages: 1,
        },
        contents: [
          {
            seq: 7,
            infId: "GG-OWNER-ID",
            infSeq: 3,
            infNm: "테스트 데이터",
            infExp: "설명",
            topCateId: "A",
            topCateNm: "분류",
            topCateId2: "A01",
            topCateNm2: "세부분류",
            viewCnt: "1,234",
            regDttm: "2026-01-01",
            updDttm: "2026-02-02",
            scolInfSeq: 11,
            ccolInfSeq: 12,
            mcolInfSeq: 13,
            fileInfSeq: 14,
            acolInfSeq: 15,
            linkInfSeq: 16,
          },
        ],
      },
    }),
  );

  assert.equal(parsed.reportedTotal, 1);
  assert.equal(parsed.rows[0]?.datasetId, "GG-OWNER-ID");
  assert.deepEqual(parsed.rows[0]?.accesses, {
    SHEET: 11,
    CHART: 12,
    MAP: 13,
    FILE: 14,
    API: 15,
    LINK: 16,
  });
  assert.equal(countCatalogAccesses(parsed.rows[0]!), 6);
});

test("multimedia parser retains the separate multimedia access unit", () => {
  const parsed = parseGyeonggiMultimediaPage(
    JSON.stringify({
      result: {
        pageInfo: {
          currentPage: 1,
          pageSize: 20,
          totalElements: 27,
          totalPages: 2,
        },
        contents: [
          {
            seq: 1,
            infId: "MEDIA-ID",
            infSeq: 2,
            mediaNo: 9,
            infNm: "멀티미디어",
            infExp: "이미지와 영상",
            topCateId: "M",
            topCateNm: "문화",
            contentsTypeNm: "이미지",
            imgCnt: 3,
            mtnCnt: 2,
            varCnt: 1,
            sndCnt: 4,
            viewCnt: 5,
            regDttm: "2026-03-03",
          },
        ],
      },
    }),
  );

  assert.equal(parsed.reportedTotal, 27);
  assert.equal(parsed.rows[0]?.datasetId, "MEDIA-ID");
  assert.equal(parsed.rows[0]?.accessSequence, 2);
  assert.deepEqual(
    [
      parsed.rows[0]?.imageCount,
      parsed.rows[0]?.movieCount,
      parsed.rows[0]?.vrArCount,
      parsed.rows[0]?.soundCount,
    ],
    [3, 2, 1, 4],
  );
});

test("city map parser requires and preserves all 31 official city/county units", () => {
  const areas = Array.from({ length: 31 }, (_value, index) => {
    const code = String(41_000 + index).padStart(5, "0");
    return `<area orgcd="${code}" orgnm="시군-${index + 1}">`;
  }).join("");
  const cities = parseGyeonggiCities(`<map id="city_map">${areas}</map>`);

  assert.equal(cities.length, 31);
  assert.deepEqual(cities[0], { code: "41000", name: "시군-1" });
  assert.throws(
    () => parseGyeonggiCities(`<map id="city_map">${areas.slice(0, areas.lastIndexOf("<area"))}</map>`),
    /expected 31/,
  );
});

test("provider registry parser treats infCnt as an access count", () => {
  const providers = parseGyeonggiProviders(
    JSON.stringify({
      data: [
        { orgCd: "B", orgNm: "경기관광공사", infCnt: "20" },
        { orgCd: "A", orgNm: "경기도", infCnt: 100 },
      ],
    }),
  );

  assert.deepEqual(providers, [
    { code: "A", name: "경기도", reportedAccessCount: 100 },
    { code: "B", name: "경기관광공사", reportedAccessCount: 20 },
  ]);
});

test("owner and city manifests retain official totals, typed values, and source IDs", () => {
  const response = (serviceName: "opendatalist" | "Sigunsrvlist", row: object) =>
    JSON.stringify({
      [serviceName]: [
        {
          head: [
            { list_total_count: serviceName === "opendatalist" ? 2287 : 19045 },
            { RESULT: { CODE: "INFO-000", MESSAGE: "정상 처리되었습니다." } },
            { api_version: "1.0" },
          ],
        },
        { row: [row] },
      ],
    });

  const owner = parseGyeonggiManifestResponse(
    response("opendatalist", {
      INF_ID: "OWNER-ID",
      INF_NM: "원천 데이터",
      TOP_ORG_NM: { value: "경기도" },
      SHEET_SRV: "O",
      API_SRV: "O",
      SRV_URL:
        "https://data.gg.go.kr/portal/data/service/selectServicePage.do?infId=OWNER-ID&infSeq=1",
    }),
    "opendatalist",
  );
  assert.equal(owner.reportedTotal, 2287);
  assert.equal(owner.rows[0]?.datasetId, "OWNER-ID");
  assert.equal(owner.rows[0]?.providerName, "경기도");
  assert.deepEqual(owner.rows[0]?.accesses, ["SHEET", "API"]);

  const city = parseGyeonggiManifestResponse(
    response("Sigunsrvlist", {
      INF_NM: "시군 데이터",
      SIGUN_CD: "41110",
      SIGUN_NM: "수원시",
      SRV_URL:
        "https://data.gg.go.kr/portal/data/service/selectServicePage.do?infId=CITY-ID&infSeq=2",
      FILE_SRV: "O",
    }),
    "Sigunsrvlist",
  );
  assert.equal(city.reportedTotal, 19045);
  assert.equal(city.rows[0]?.datasetId, "CITY-ID");
  assert.equal(city.rows[0]?.cityCode, "41110");
  assert.deepEqual(city.rows[0]?.accesses, ["FILE"]);
});

test("live API URL replaces sample credentials and forces a one-row JSON probe", () => {
  const url = new URL(
    buildGyeonggiLiveApiUrl(
      {
        urls: [
          {
            uri: "https://openapi.gg.go.kr/TestResource?KEY=sample-key&Type=xml&pIndex=7&pSize=100",
          },
        ],
      },
      "real-key",
    ),
  );

  assert.equal(url.origin + url.pathname, "https://openapi.gg.go.kr/TestResource");
  assert.equal(url.searchParams.get("KEY"), "real-key");
  assert.equal(url.searchParams.get("Type"), "json");
  assert.equal(url.searchParams.get("pIndex"), "1");
  assert.equal(url.searchParams.get("pSize"), "1");
  assert.equal([...url.searchParams.keys()].filter((key) => key.toLowerCase() === "key").length, 1);
});

test("data.go title alias normalization is deterministic but does not claim identity", () => {
  assert.equal(
    normalizeGyeonggiAliasTitle("경기도_공공 데이터-2026.07.18"),
    normalizeGyeonggiAliasTitle("경기도 공공데이터"),
  );
});

test("semantic payload normalization removes view churn and orders child assets", () => {
  assert.deepEqual(
    stableGyeonggiRawRecord({ infId: "A", viewCnt: 99, infNm: "데이터" }),
    { infId: "A", infNm: "데이터" },
  );
  assert.deepEqual(
    stableGyeonggiChildData(
      {
        data: [
          { fileSeq: 2, viewFileNm: "둘", viewCnt: 20 },
          { fileSeq: 1, viewFileNm: "하나", viewCnt: 10 },
        ],
      },
      "FILE",
    ),
    {
      data: [
        { fileSeq: 1, viewFileNm: "하나" },
        { fileSeq: 2, viewFileNm: "둘" },
      ],
    },
  );
  assert.deepEqual(
    stableGyeonggiAccessMetadata(
      {
        data: {
          first: [{ name: "임의 샘플" }],
          columns: [{ name: "NAME" }],
          mapConfig: { latitude: "Y" },
        },
      },
      "MAP",
    ),
    {
      data: {
        columns: [{ name: "NAME" }],
        mapConfig: { latitude: "Y" },
      },
    },
  );
});
