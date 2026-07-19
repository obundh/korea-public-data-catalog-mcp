import assert from "node:assert/strict";
import test from "node:test";

import { strToU8, zipSync } from "fflate";

import {
  normalizeSeoulAccessType,
  parseCatalogApiResponse,
  parseCatalogSheetResponse,
  parseManifestWorkbook,
  parsePortalAccessCounts,
  parseUiCatalogPage,
} from "../scripts/inventory/crawl-seoul-open-data.js";

test("서울 포털의 7개 접근 유형을 폐쇄적으로 정규화한다", () => {
  assert.equal(normalizeSeoulAccessType("SHEET"), "SHEET");
  assert.equal(normalizeSeoulAccessType("OpenAPI"), "OPEN_API");
  assert.equal(normalizeSeoulAccessType("OPEN API"), "OPEN_API");
  assert.equal(normalizeSeoulAccessType("FILE"), "FILE");
  assert.equal(normalizeSeoulAccessType("LOD"), "LOD");
  assert.equal(normalizeSeoulAccessType("CHART"), "CHART");
  assert.equal(normalizeSeoulAccessType("MAP"), "MAP");
  assert.equal(normalizeSeoulAccessType("LINK"), "LINK");
  assert.throws(() => normalizeSeoulAccessType("UNKNOWN"), /Unknown/);
});

test("포털 메인 유형별 총계와 화면 데이터셋 접근 단위를 파싱한다", () => {
  const indexHtml = `
    <div class="data-detail"><ul>
      <li data-detail="OPEN API"><span>OpenAPI</span><span>5,622</span></li>
      <li data-detail="SHEET"><span>SHEET</span><span>7,323</span></li>
      <li data-detail="FILE"><span>FILE</span><span>1,177</span></li>
      <li data-detail="LOD"><span>LOD</span><span>91</span></li>
      <li data-detail="CHART"><span>CHART</span><span>1,883</span></li>
      <li data-detail="MAP"><span>MAP</span><span>124</span></li>
      <li data-detail="LINK"><span>LINK</span><span>334</span></li>
    </ul></div>`;
  assert.deepEqual(parsePortalAccessCounts(indexHtml), {
    OPEN_API: 5_622,
    SHEET: 7_323,
    FILE: 1_177,
    LOD: 91,
    CHART: 1_883,
    MAP: 124,
    LINK: 334,
  });

  const pageHtml = `
    <div class="search-result">전체 검색결과 <strong>1</strong>건을 찾았습니다.</div>
    <div class="list-statistics"><dl>
      <dt>
        <em class="stat-ctg"><span>공공데이터</span></em>
        <em class="stat-class-1">[교통]</em>
        <a class="goView" data-rel="OA-1/S/1/datasetView.do"><strong>실시간 교통 <img></strong></a>
      </dt>
      <dd class="list-statistics-info1">설명입니다.</dd>
      <dd class="list-statistics-info2">
        <span><b>수정일자 :</b> 2026-07-18</span>
        <span><b>제공기관 :</b> 서울특별시</span>
        <span><b>제공부서 :</b> 데이터전략과</span>
      </dd>
      <dd class="list-statistics-info3">
        <button data-rel="OA-1/S/1/datasetView.do?tab=S">SHEET</button>
        <button data-rel="OA-1/S/1/datasetView.do?tab=A">OpenAPI</button>
        <button data-rel="OA-1/S/1/datasetView.do?tab=F">FILE</button>
        <button data-rel="OA-1/S/1/datasetView.do?tab=O">LOD</button>
        <button data-rel="OA-1/S/1/datasetView.do?tab=C">CHART</button>
        <button data-rel="OA-1/S/1/datasetView.do?tab=M">MAP</button>
        <button data-rel="OA-1/S/1/datasetView.do?tab=L">LINK</button>
      </dd>
    </dl></div>`;
  const page = parseUiCatalogPage(pageHtml, 1);
  assert.equal(page.reportedDatasetTotal, 1);
  assert.equal(page.datasets[0]?.landingId, "OA-1");
  assert.equal(page.datasets[0]?.providerName, "서울특별시");
  assert.deepEqual(
    page.datasets[0]?.accesses.map((access) => access.type),
    ["SHEET", "OPEN_API", "FILE", "LOD", "CHART", "MAP", "LINK"],
  );
});

test("공식 SearchOpenDataServiceList 행에서 서울 ID와 실시간 모드를 보존한다", () => {
  const response = JSON.stringify({
    SearchOpenDataServiceList: {
      list_total_count: 1,
      RESULT: { CODE: "INFO-000", MESSAGE: "정상 처리되었습니다" },
      row: [
        {
          INF_ID: "OA-1000",
          INF_NM: "서울시 실시간 통계",
          SRV_TYPE: "OPENAPI",
          SHORT_URL:
            "https://data.seoul.go.kr/dataList/DT201004K050009/A/2/datasetView.do",
          PAR_INFO_TYPE_NM: "교통",
          MNG_ORGAN_NAME: "서울특별시",
          MNG_STATION_NAME: "데이터전략과",
          CHNG_LOAD_CYCLE: "실시간",
          INF_EXP: "실시간으로 제공합니다.",
          DATA_REG_DTTM: "2020-01-01",
          LAST_UPD_DTTM: "2026-07-18",
        },
      ],
    },
  });
  const result = parseCatalogApiResponse(response);
  assert.equal(result.reportedAccessTotal, 1);
  assert.equal(result.records[0]?.catalogId, "OA-1000");
  assert.equal(result.records[0]?.landingId, "DT201004K050009");
  assert.equal(result.records[0]?.type, "OPEN_API");
  assert.equal(result.records[0]?.realtime, true);
});

test("인증 없는 공식 Sheet 전수 메타 응답도 같은 접근 단위로 파싱한다", () => {
  const response = `{result:"ok",page:{pageNo:1,pageCount:166,totalCount:16554,listCount:16554},list:[{
    INF_ID:"OA-1",INF_NM:"실시간 지도",SRV_TYPE:"MAP",
    SHORT_URL:"https://data.seoul.go.kr/dataList/OA-1/M/1/datasetView.do",
    PAR_INFO_TYPE_NM:"교통",MNG_ORGAN_NAME:"서울특별시",
    MNG_STATION_NAME:"데이터전략과",CHNG_LOAD_CYCLE:"실시간",
    INF_EXP:"지도 설명",DATA_REG_DTTM:"2020-01-01",LAST_UPD_DTTM:"2026-07-18"
  }]}`;
  const result = parseCatalogSheetResponse(response);
  assert.equal(result.pageNumber, 1);
  assert.equal(result.reportedAccessTotal, 16_554);
  assert.equal(result.records[0]?.landingId, "OA-1");
  assert.equal(result.records[0]?.type, "MAP");
  assert.equal(result.records[0]?.realtime, true);
});

test("공식 월간 XLSX의 실제 데이터 행만 읽고 스타일 잔여 행은 제외한다", () => {
  const strings = [
    "서비스 ID",
    "구분",
    "서비스명",
    "서비스 설명",
    "분류체계",
    "제공부서",
    "서비스 등록일",
    "데이터 수정일",
    "목록 URL",
    "키워드",
    "서비스 여부",
    "총 이용건수",
    "OA-1",
    "공공데이터",
    "테스트 서비스",
    "테스트 설명",
    "교통",
    "데이터전략과",
    "https://data.seoul.go.kr/dataList/OA-1/S/1/datasetView.do",
    "버스,실시간",
    "서비스 중",
  ];
  const sharedStrings = `<?xml version="1.0" encoding="UTF-8"?>
    <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      ${strings.map((value) => `<si><t>${value}</t></si>`).join("")}
    </sst>`;
  const headerCells = strings
    .slice(0, 12)
    .map(
      (_value, index) =>
        `<c r="${String.fromCharCode(65 + index)}1" t="s"><v>${index}</v></c>`,
    )
    .join("");
  const rowValues: Array<string | number> = [
    12,
    13,
    14,
    15,
    16,
    17,
    43831,
    46220,
    18,
    19,
    20,
    123,
  ];
  const rowCells = rowValues
    .map((value, index) => {
      const reference = `${String.fromCharCode(65 + index)}2`;
      return index === 6 || index === 7 || index === 11
        ? `<c r="${reference}"><v>${value}</v></c>`
        : `<c r="${reference}" t="s"><v>${value}</v></c>`;
    })
    .join("");
  const sheet = `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <dimension ref="A1:L99"/>
      <sheetData>
        <row r="1">${headerCells}</row>
        <row r="2">${rowCells}</row>
        <row r="99"><c r="G99"/></row>
      </sheetData>
    </worksheet>`;
  const workbook = zipSync({
    "xl/sharedStrings.xml": strToU8(sharedStrings),
    "xl/worksheets/sheet1.xml": strToU8(sheet),
  });
  const parsed = parseManifestWorkbook(workbook);
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.records[0]?.serviceId, "OA-1");
  assert.equal(parsed.records[0]?.landingId, "OA-1");
  assert.deepEqual(parsed.records[0]?.keywords, ["버스", "실시간"]);
  assert.equal(parsed.records[0]?.totalUseCount, 123);
  assert.equal(parsed.physicalRowCount, 3);
  assert.equal(parsed.styledEmptyRowCount, 1);
});
