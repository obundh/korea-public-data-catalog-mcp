import assert from "node:assert/strict";
import test from "node:test";

import {
  buildOfficialPortalProbeUrls,
  buildAdministrativeLexicon,
  classifyRegionalProvider,
  currentTopLevelRegions,
  isRegionalDataPortalText,
  normalizeOfficialHomepageRoot,
  parseGov24DirectoryPage,
  parseGov24DirectoryTotal,
} from "../scripts/inventory/regional-provider-portal-lib.js";

const providers = [
  ...currentTopLevelRegions,
  "경기도 성남시",
  "경상남도 창원시",
  "서울특별시 종로구",
  "부산광역시 중구",
  "대구광역시 중구",
  "전남광주통합특별시 순천시",
];
const lexicon = buildAdministrativeLexicon(providers);

test("2026-07 원장에 나타난 16개 현행 시·도 명칭을 광역행정기관으로만 정확히 분류한다", () => {
  assert.equal(currentTopLevelRegions.length, 16);
  for (const region of currentTopLevelRegions) {
    assert.deepEqual(classifyRegionalProvider(region, lexicon), {
      kind: "METROPOLITAN_GOVERNMENT",
      regions: [region],
      rationale: "제공기관명이 원장에 나타난 현행 16개 시·도 명칭과 정확히 일치",
    });
  }
});

test("원장식 시·도 접두어를 가진 시군구를 기초행정기관으로 분류한다", () => {
  assert.equal(
    classifyRegionalProvider("경기도 성남시", lexicon).kind,
    "BASIC_LOCAL_GOVERNMENT",
  );
  assert.equal(
    classifyRegionalProvider("서울특별시 종로구", lexicon).kind,
    "BASIC_LOCAL_GOVERNMENT",
  );
  assert.equal(
    classifyRegionalProvider("전남광주통합특별시 순천시", lexicon).kind,
    "BASIC_LOCAL_GOVERNMENT",
  );
});

test("교육청과 지방공기업 후보를 결정 규칙과 후보 규칙으로 분리한다", () => {
  assert.equal(
    classifyRegionalProvider("경기도교육청", lexicon).kind,
    "LOCAL_EDUCATION_AUTHORITY",
  );
  assert.deepEqual(
    classifyRegionalProvider("성남도시개발공사", lexicon).regions,
    ["경기도"],
  );
  assert.equal(
    classifyRegionalProvider("성남도시개발공사", lexicon).kind,
    "LOCAL_PUBLIC_BODY_CANDIDATE",
  );
  assert.deepEqual(
    classifyRegionalProvider("전남개발공사", lexicon).regions,
    ["전남광주통합특별시"],
  );
});

test("중구처럼 여러 시·도에 있는 짧은 명칭은 단일 소유지역으로 과장하지 않는다", () => {
  const result = classifyRegionalProvider("중구시설관리공단", lexicon);
  assert.equal(result.kind, "LOCAL_PUBLIC_BODY_CANDIDATE");
  assert.deepEqual(result.regions, ["대구광역시", "부산광역시"]);
});

test("지역 근거 없는 공공기관은 지역 1차 추출에서 제외한다", () => {
  assert.equal(
    classifyRegionalProvider("한국은행", lexicon).kind,
    "OUTSIDE_REGIONAL_FIRST_PASS",
  );
});

test("공식 홈페이지에서 재현 가능한 데이터 포털 후보 URL 집합을 만든다", () => {
  assert.equal(
    normalizeOfficialHomepageRoot("http://www.seosan.go.kr/main?a=1"),
    "https://seosan.go.kr/",
  );
  const urls = buildOfficialPortalProbeUrls("https://www.seosan.go.kr/");
  assert.equal(urls.length, 10);
  assert.ok(urls.includes("https://data.seosan.go.kr/"));
  assert.ok(urls.includes("https://seosan.go.kr/dataportal/"));
});

test("일반 정보공개 문구와 데이터 포털·OpenAPI 문구를 구분한다", () => {
  assert.equal(isRegionalDataPortalText("정보공개 및 민원 안내"), false);
  assert.equal(isRegionalDataPortalText("영등포구 열린 데이터 광장"), true);
  assert.equal(isRegionalDataPortalText("공공빅데이터포털"), true);
  assert.equal(isRegionalDataPortalText("Open API 개발자 공간"), true);
});

test("정부24 누리집 페이지에서 전체 건수와 기관·소유기관·URL을 추출한다", () => {
  const fixture = `
    <span class="dt">누리집</span><span class="dd"><strong class="sum">923</strong>건</span>
    <ul class="gov-web"><li>
      <dt><a onclick="fncGoSite('https://data.example.go.kr/', 'https://data.example.go.kr/', '_blank')"><b>예시시 데이터포털</b></a></dt>
      <span> (예시도)</span>
      <dd>예시시 공공데이터와 Open API를 제공합니다.</dd>
      <dd><a>https://data.example.go.kr/</a></dd>
    </li></ul>`;
  assert.equal(parseGov24DirectoryTotal(fixture), 923);
  assert.deepEqual(parseGov24DirectoryPage(fixture), [
    {
      title: "예시시 데이터포털",
      owner: "예시도",
      description: "예시시 공공데이터와 Open API를 제공합니다.",
      url: "https://data.example.go.kr/",
    },
  ]);
});
