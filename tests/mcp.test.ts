import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { catalog, getCatalogEntry } from "../src/catalog.js";
import { recommendMcps } from "../src/recommender.js";
import { CatalogSchema } from "../src/schemas.js";
import { createServer } from "../src/server.js";
import { getSourceAdapter } from "../src/source-mcp/adapters/index.js";
import {
  getSourceManifest,
  listSourceIds,
} from "../src/source-mcp/manifest.js";

test("카탈로그 초안은 스키마를 통과하고 비밀 키 값을 포함하지 않는다", () => {
  assert.equal(catalog.catalog_version, "0.3.0-draft");
  assert.equal(catalog.entries.length, 21);
  assert.equal(
    catalog.entries.filter((entry) => entry.status.state === "planned").length,
    7,
  );
  assert.ok(catalog.entries.every((entry) => entry.install === null));
  assert.equal(
    catalog.entries.filter((entry) => entry.local_execution !== null).length,
    14,
  );
  assert.ok(
    catalog.entries.every((entry) =>
      entry.credentials.every((credential) =>
        credential.env_var === null || /^[A-Z][A-Z0-9_]*$/.test(credential.env_var),
      ),
    ),
  );
});

test("기본 추천은 설치할 수 없는 planned 엔트리를 제외한다", () => {
  const result = recommendMcps({ goal: "아파트 실거래가를 보고 싶어" });
  assert.deepEqual(result.recommendations, []);
  assert.deepEqual(result.uncovered_needs, ["아파트 실거래가를 보고 싶어"]);
});

test("AI 학습데이터·이미지·음성·텍스트·AI Hub 질의는 로컬 experimental 소스 MCP를 기본 1순위로 추천한다", () => {
  const goals = [
    "AI 학습데이터를 찾고 싶어",
    "이미지 데이터를 찾아줘",
    "한국어 음성 데이터를 찾고 싶어",
    "텍스트 데이터를 찾아줘",
    "AI Hub 데이터셋을 검색해줘",
  ];
  for (const goal of goals) {
    const result = recommendMcps({ goal });
    const recommendation = result.recommendations[0];
    assert.equal(recommendation?.mcp_id, "ai-hub-source", goal);
    assert.equal(recommendation?.status, "experimental", goal);
    assert.equal(recommendation?.install_summary, null, goal);
    assert.equal(
      recommendation?.local_execution_summary?.source_id,
      "ai-hub",
      goal,
    );
  }

  const discovery = recommendMcps({ goal: "AI Hub 학습데이터를 찾아줘" })
    .recommendations[0];
  assert.equal(discovery?.credential_summary.requirement, "none");
  assert.deepEqual(discovery?.credential_summary.env_vars, []);

  const download = recommendMcps({
    goal: "승인받은 AI Hub 작은 fileSn 파일을 다운로드하고 싶어",
  }).recommendations[0];
  assert.equal(download?.mcp_id, "ai-hub-source");
  assert.equal(download?.credential_summary.requirement, "required");
  assert.deepEqual(download?.credential_summary.env_vars, ["AIHUB_API_KEY"]);
});

test("한국은행 경제통계 질의는 ECOS 소스 MCP를 기본 추천하고 시계열에만 키를 요구한다", () => {
  for (const goal of [
    "한국은행 ECOS에서 기준금리 통계표를 찾아줘",
    "환율 경제통계를 확인하고 싶어",
    "국내총생산 GDP 통계 항목을 찾아줘",
    "본원통화 통계를 찾아줘",
  ]) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, "ecos-source", goal);
    assert.equal(recommendation?.status, "experimental", goal);
    assert.equal(recommendation?.install_summary, null, goal);
    assert.equal(recommendation?.local_execution_summary?.source_id, "ecos", goal);
    assert.equal(recommendation?.credential_summary.requirement, "none", goal);
  }

  const timeSeries = recommendMcps({
    goal: "내 ECOS 키로 2020년부터 기준금리 시계열을 조회해줘",
  }).recommendations[0];
  assert.equal(timeSeries?.mcp_id, "ecos-source");
  assert.equal(timeSeries?.credential_summary.requirement, "required");
  assert.deepEqual(timeSeries?.credential_summary.env_vars, ["ECOS_API_KEY"]);
});

test("KOSIS 부분 스냅샷은 키 없이, 원격 통계목록은 사용자 키로 추천하며 범위 밖 요청과 충돌을 차단한다", () => {
  for (const goal of [
    "KOSIS에서 서울특별시 총조사인구 표를 찾아줘",
    "총조사인구 읍면동 성 연령별 표",
    "DT_1IN0001 표를 찾아줘",
  ]) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, "kosis-source", goal);
    assert.equal(recommendation?.status, "experimental", goal);
    assert.equal(recommendation?.install_summary, null, goal);
    assert.equal(
      recommendation?.local_execution_summary?.source_id,
      "kosis",
      goal,
    );
    assert.equal(recommendation?.credential_summary.requirement, "none", goal);
    assert.deepEqual(recommendation?.credential_summary.env_vars, [], goal);
  }

  for (const goal of [
    "KOSIS 통계목록을 검색해줘",
    "국가통계포털에서 통계표를 찾아줘",
    "통계청 국가통계 목록을 찾아줘",
  ]) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, "kosis-source", goal);
    assert.equal(recommendation?.credential_summary.requirement, "required", goal);
    assert.deepEqual(
      recommendation?.credential_summary.env_vars,
      ["KOSIS_API_KEY"],
      goal,
    );
  }

  const keylessOnly = recommendMcps({
    goal: "KOSIS 통계목록을 검색해줘",
    constraints: { credential_policy: "require_none" },
  });
  assert.ok(
    keylessOnly.recommendations.every(
      (recommendation) => recommendation.mcp_id !== "kosis-source",
    ),
  );

  for (const [goal, expected] of [
    ["한국은행 ECOS 기준금리 통계표", "ecos-source"],
    ["환율 경제통계", "ecos-source"],
    ["공공데이터포털 통계표 목록", "data-go-kr-catalog-source"],
  ] as const) {
    assert.equal(recommendMcps({ goal }).recommendations[0]?.mcp_id, expected, goal);
  }

  for (const goal of [
    "KOSIS API로 통계값을 조회해줘",
    "KOSIS 통계자료를 다운로드해줘",
  ]) {
    assert.ok(
      recommendMcps({ goal }).recommendations.every(
        (recommendation) => recommendation.mcp_id !== "kosis-source",
      ),
      goal,
    );
  }

  const entry = getCatalogEntry("kosis-source");
  assert.ok(entry);
  assert.match(entry.caveats.join(" "), /19개/);
  assert.match(entry.caveats.join(" "), /PARTIAL/);
  assert.match(entry.caveats.join(" "), /statisticsData·parameterData/);
  assert.match(entry.caveats.join(" "), /파일 다운로드는 v1에서 지원하지 않/);
});

test("국가법령정보센터는 봉인된 단일 가이드와 법령명 범위 검색만 추천하며 인증·충돌·미지원 범위를 구분한다", () => {
  for (const goal of [
    "국가법령정보센터 Open API 가이드에서 현행법령 공포일 목록을 찾아줘",
    "lsNwListGuide 계약을 찾아줘",
  ]) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, "law-openapi-source", goal);
    assert.equal(recommendation?.status, "experimental", goal);
    assert.equal(recommendation?.install_summary, null, goal);
    assert.equal(
      recommendation?.local_execution_summary?.source_id,
      "law-openapi",
      goal,
    );
    assert.equal(recommendation?.credential_summary.requirement, "none", goal);
    assert.deepEqual(recommendation?.credential_summary.env_vars, [], goal);
  }

  for (const goal of [
    "국가법령정보센터에서 자동차관리법을 법령명으로 검색해줘",
    "현행법령 법령명 검색으로 도서관법을 찾아줘",
  ]) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, "law-openapi-source", goal);
    assert.equal(recommendation?.credential_summary.requirement, "required", goal);
    assert.deepEqual(
      recommendation?.credential_summary.env_vars,
      ["LAW_OPEN_API_OC"],
      goal,
    );
  }

  const keylessOnly = recommendMcps({
    goal: "국가법령정보센터에서 자동차관리법을 법령명으로 검색해줘",
    constraints: { credential_policy: "require_none" },
  });
  assert.ok(
    keylessOnly.recommendations.every(
      (recommendation) => recommendation.mcp_id !== "law-openapi-source",
    ),
  );

  for (const [goal, expected] of [
    ["공공데이터포털에서 법령 데이터셋을 찾아줘", "data-go-kr-catalog-source"],
    ["KOSIS 통계목록에서 법령 관련 통계를 찾아줘", "kosis-source"],
    ["Open DART에서 법령 관련 기업공시를 찾아줘", "open-dart-source"],
  ] as const) {
    assert.equal(recommendMcps({ goal }).recommendations[0]?.mcp_id, expected, goal);
  }

  for (const unsupportedGoal of [
    "국가법령정보센터에서 판례를 검색해줘",
    "국가법령정보센터에서 법령 본문을 조회해줘",
    "국가법령정보센터에서 행정규칙을 검색해줘",
    "국가법령정보센터 별표 파일을 다운로드해줘",
    "국가법령정보센터 법령 본문 전체검색",
  ]) {
    assert.ok(
      recommendMcps({ goal: unsupportedGoal }).recommendations.every(
        (recommendation) => recommendation.mcp_id !== "law-openapi-source",
      ),
      unsupportedGoal,
    );
  }

  const entry = getCatalogEntry("law-openapi-source");
  assert.ok(entry);
  assert.match(entry.caveats.join(" "), /lsNwListGuide 한 건/);
  assert.match(entry.caveats.join(" "), /191건/);
  assert.match(entry.caveats.join(" "), /195개/);
  assert.match(entry.caveats.join(" "), /target=law·type=JSON·search=1/);
  assert.match(entry.caveats.join(" "), /정규화하지 않고 그대로 반환/);
  assert.match(entry.caveats.join(" "), /본문 전체검색/);
  assert.match(entry.caveats.join(" "), /판례/);
  assert.match(entry.caveats.join(" "), /행정규칙/);
  assert.match(entry.caveats.join(" "), /파일 다운로드는 v1에서 지원하지 않/);
});

test("기업공시 질의는 Open DART 소스 MCP를 추천하고 계약 검색에는 키를 요구하지 않는다", () => {
  for (const goal of [
    "Open DART API 목록에서 재무제표 API를 찾아줘",
    "DART 개발가이드에서 공시검색 요청 필드를 확인해줘",
    "기업공시 API 계약을 찾아줘",
  ]) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, "open-dart-source", goal);
    assert.equal(recommendation?.status, "experimental", goal);
    assert.equal(recommendation?.local_execution_summary?.source_id, "open-dart", goal);
    assert.equal(recommendation?.credential_summary.requirement, "none", goal);
  }

  for (const goal of [
    "내 DART 키로 삼성전자 최근 공시를 조회해줘",
    "Open DART에서 이 회사의 사업보고서 재무제표를 조회해줘",
    "DART 고유번호 ZIP을 요청해줘",
  ]) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, "open-dart-source", goal);
    assert.equal(recommendation?.credential_summary.requirement, "required", goal);
    assert.deepEqual(recommendation?.credential_summary.env_vars, ["DART_API_KEY"], goal);
  }
});

test("공공데이터포털 카탈로그 질의는 키 없는 data.go.kr 목록 전용 소스 MCP를 추천한다", () => {
  for (const goal of [
    "공공데이터포털에서 주차장 데이터셋을 찾아줘",
    "data.go.kr 카탈로그를 검색해줘",
    "사용할 수 있는 공공데이터 API를 찾아줘",
    "공공데이터 파일·오픈 API·표준·연계 목록을 찾아줘",
  ]) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, "data-go-kr-catalog-source", goal);
    assert.equal(recommendation?.status, "experimental", goal);
    assert.equal(
      recommendation?.local_execution_summary?.source_id,
      "data-go-kr-live-catalog",
      goal,
    );
    assert.equal(recommendation?.credential_summary.requirement, "none", goal);
    assert.deepEqual(recommendation?.credential_summary.env_vars, [], goal);
  }
});

test("공공데이터포털 API 계약과 표준 제공기관 목록 의도는 두 봉인 로컬 카탈로그를 추천한다", () => {
  const cases = [
    [
      "공공데이터포털 API 계약 카탈로그에서 INLINE_SWAGGER operation 스키마를 찾아줘",
      "data-go-kr-api-contract-catalog-source",
      "data-go-kr-api-contracts",
    ],
    [
      "공공데이터포털 표준데이터 정의별 제공기관 member 목록을 찾아줘",
      "data-go-kr-standard-members-source",
      "data-go-kr-standard-members",
    ],
  ] as const;
  for (const [goal, expectedId, expectedSourceId] of cases) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, expectedId, goal);
    assert.equal(recommendation?.status, "experimental", goal);
    assert.equal(recommendation?.install_summary, null, goal);
    assert.equal(
      recommendation?.local_execution_summary?.source_id,
      expectedSourceId,
      goal,
    );
    assert.equal(recommendation?.credential_summary.requirement, "none", goal);
    assert.deepEqual(recommendation?.credential_summary.env_vars, [], goal);
  }

  const contracts = getCatalogEntry("data-go-kr-api-contract-catalog-source");
  assert.ok(contracts);
  assert.deepEqual(contracts.credentials, []);
  assert.match(contracts.caveats.join(" "), /12,061/);
  assert.match(contracts.caveats.join(" "), /12,184/);
  assert.match(contracts.caveats.join(" "), /151/);
  assert.match(contracts.caveats.join(" "), /CONVERGED/);
  assert.match(contracts.caveats.join(" "), /COMPLETE/);

  const standards = getCatalogEntry("data-go-kr-standard-members-source");
  assert.ok(standards);
  assert.deepEqual(standards.credentials, []);
  assert.match(standards.caveats.join(" "), /300/);
  assert.match(standards.caveats.join(" "), /12,434/);
  assert.match(standards.caveats.join(" "), /12,433/);
  assert.match(standards.caveats.join(" "), /CONVERGED/);
  assert.match(standards.caveats.join(" "), /COMPLETE/);
});

test("두 catalog_only 소스는 실제 API 호출·다운로드 의도에는 추천되지 않는다", () => {
  const unsupported = [
    [
      "공공데이터포털 API를 실제로 호출해서 데이터 값을 가져와줘",
      "data-go-kr-api-contract-catalog-source",
    ],
    [
      "공공데이터포털 표준데이터 파일을 다운로드해줘",
      "data-go-kr-standard-members-source",
    ],
  ] as const;
  for (const [goal, excludedId] of unsupported) {
    assert.ok(
      recommendMcps({ goal }).recommendations.every(
        (recommendation) => recommendation.mcp_id !== excludedId,
      ),
      goal,
    );
  }
});

test("LOCALDATA·지방행정 인허가·생활편의 질의는 API/FILE pair 카탈로그를 키 없이 추천한다", () => {
  for (const goal of [
    "LOCALDATA에서 병원 인허가 데이터 찾아줘",
    "지방행정 업종별 인허가 목록을 검색해줘",
    "행정안전부 생활편의정보 CCTV API와 파일을 찾아줘",
  ]) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, "localdata-source", goal);
    assert.equal(recommendation?.status, "experimental", goal);
    assert.equal(
      recommendation?.local_execution_summary?.source_id,
      "localdata",
      goal,
    );
    assert.equal(recommendation?.credential_summary.requirement, "none", goal);
    assert.deepEqual(recommendation?.credential_summary.env_vars, [], goal);
  }
});

test("연속지적도·VWorld 공간정보·공간정보 다운로드 목록 질의는 무키 VWorld 카탈로그를 추천한다", () => {
  for (const goal of [
    "연속지적도",
    "VWorld 공간정보",
    "공간정보 다운로드 목록",
  ]) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, "vworld-source", goal);
    assert.equal(recommendation?.status, "experimental", goal);
    assert.equal(recommendation?.install_summary, null, goal);
    assert.equal(
      recommendation?.local_execution_summary?.source_id,
      "vworld",
      goal,
    );
    assert.equal(recommendation?.credential_summary.requirement, "none", goal);
    assert.deepEqual(recommendation?.credential_summary.env_vars, [], goal);
  }

  const entry = getCatalogEntry("vworld-source");
  assert.ok(entry);
  assert.deepEqual(entry.credentials, []);
  assert.match(entry.caveats.join(" "), /2D 데이터 API/);
  assert.match(entry.caveats.join(" "), /WMS\/WFS/);
  assert.match(entry.caveats.join(" "), /국가중점데이터 API/);
  assert.match(entry.caveats.join(" "), /파일 다운로드는 지원하지 않/);

  for (const unsupportedGoal of [
    "VWorld 2D 지도 API를 호출해줘",
    "VWorld WMS API를 호출해줘",
    "VWorld 국가중점데이터 API를 호출해줘",
  ]) {
    assert.ok(
      recommendMcps({ goal: unsupportedGoal }).recommendations.every(
        (recommendation) => recommendation.mcp_id !== "vworld-source",
      ),
      unsupportedGoal,
    );
  }
});

test("서울·부산·경기 공식 목록 질의는 각 지역의 봉인된 로컬 카탈로그를 추천한다", () => {
  const cases = [
    [
      "서울 열린데이터광장 카탈로그에서 등록인구 데이터셋을 찾아줘",
      "seoul-open-data-source",
      "seoul-open-data",
    ],
    [
      "부산 Big-데이터웨이브 카탈로그에서 교통 데이터셋을 찾아줘",
      "busan-data-source",
      "busan-data",
    ],
    [
      "경기데이터드림 카탈로그에서 수원시 교통 데이터셋을 찾아줘",
      "gyeonggi-data-dream-source",
      "gyeonggi-data-dream",
    ],
  ] as const;

  for (const [goal, expectedId, expectedSourceId] of cases) {
    const recommendation = recommendMcps({ goal }).recommendations[0];
    assert.equal(recommendation?.mcp_id, expectedId, goal);
    assert.equal(recommendation?.status, "experimental", goal);
    assert.equal(recommendation?.install_summary, null, goal);
    assert.equal(
      recommendation?.local_execution_summary?.source_id,
      expectedSourceId,
      goal,
    );
    assert.equal(recommendation?.credential_summary.requirement, "none", goal);
    assert.deepEqual(recommendation?.credential_summary.env_vars, [], goal);
  }

  assert.match(
    getCatalogEntry("seoul-open-data-source")?.caveats.join(" ") ?? "",
    /5,622개/u,
  );
  assert.match(
    getCatalogEntry("busan-data-source")?.caveats.join(" ") ?? "",
    /method 증거 0개/u,
  );
  assert.match(
    getCatalogEntry("gyeonggi-data-dream-source")?.caveats.join(" ") ?? "",
    /PARTIAL blocker/u,
  );
});

test("지역 카탈로그 전용 capability는 실제 호출·값·다운로드 요청에 오추천되지 않는다", () => {
  const unsupported = [
    ["서울 열린데이터광장 API를 호출해줘", "seoul-open-data-source"],
    ["부산 데이터 파일을 다운로드해줘", "busan-data-source"],
    ["경기데이터드림 API 데이터 값을 조회해줘", "gyeonggi-data-dream-source"],
  ] as const;
  for (const [goal, excludedId] of unsupported) {
    assert.ok(
      recommendMcps({ goal }).recommendations.every(
        (recommendation) => recommendation.mcp_id !== excludedId,
      ),
      goal,
    );
  }

  const splitExecutionRequest = recommendMcps({
    goal: "서울 열린데이터광장 API를 실제로 호출해줘",
    data_needs: ["서울 공공데이터"],
  });
  assert.ok(
    splitExecutionRequest.recommendations.every(
      (recommendation) => recommendation.mcp_id !== "seoul-open-data-source",
    ),
  );

  for (const goal of [
    "서울 OPEN API 목록을 찾아줘",
    "부산 파일 데이터셋 카탈로그를 검색해줘",
    "경기도 OPEN API 목록을 검색해줘",
  ]) {
    assert.ok(recommendMcps({ goal }).recommendations.length > 0, goal);
  }
});

test("아파트 실거래 목적에는 부동산 MCP를 첫 번째로 추천한다", () => {
  const result = recommendMcps({
    goal: "강남구 최근 3개월 아파트 실거래가를 비교하고 싶어",
    include_planned: true,
  });

  assert.equal(result.recommendations[0]?.mcp_id, "korea-real-estate");
  assert.equal(result.recommendations[0]?.status, "planned");
  assert.equal(result.recommendations[0]?.install_summary, null);
  assert.match(result.recommendations[0]?.caveats.join(" ") ?? "", /설치하거나 호출할 수 없습니다/);
  assert.ok(
    result.recommendations.every(
      (recommendation) => recommendation.mcp_id !== "korea-weather-disaster",
    ),
  );
});

test("대표 한국어 질의를 각 도메인 MCP에 안정적으로 연결한다", () => {
  const cases = [
    ["버스 정류장 도착시간을 알고 싶어", "korea-transport"],
    ["지금 진료 가능한 주변 응급실을 찾아줘", "korea-health"],
    ["제주도 태풍 기상특보를 확인하고 싶어", "korea-weather-disaster"],
    ["청년이 받을 수 있는 지원금을 찾아줘", "korea-welfare"],
    ["아이와 갈 만한 주말 문화행사를 찾아줘", "korea-tourism-culture"],
    ["서울의 현재 미세먼지를 확인하고 싶어", "korea-environment"],
  ] as const;

  for (const [goal, expectedMcpId] of cases) {
    const result = recommendMcps({ goal, include_planned: true });
    assert.equal(result.recommendations[0]?.mcp_id, expectedMcpId, goal);
  }
});

test("복합 요구에는 부동산과 교통 MCP 조합을 제안한다", () => {
  const result = recommendMcps({
    goal: "집값이 적당하고 지하철 접근성이 좋은 서울 동네를 찾고 싶어",
    data_needs: ["아파트 실거래가", "지하철역 위치"],
    include_planned: true,
  });

  assert.deepEqual(
    new Set(result.combination?.mcp_ids),
    new Set(["korea-real-estate", "korea-transport"]),
  );
  assert.deepEqual(result.combination?.uncovered_needs, []);
});

test("관련 데이터가 없으면 빈 추천과 미충족 요구를 반환한다", () => {
  const result = recommendMcps({
    goal: "셰익스피어 원문의 운율 구조를 분석하고 싶어",
  });

  assert.deepEqual(result.recommendations, []);
  assert.deepEqual(result.uncovered_needs, ["셰익스피어 원문의 운율 구조를 분석하고 싶어"]);
});

test("키가 없어야 한다는 제약은 요구사항이 불명확한 후보도 제외한다", () => {
  const result = recommendMcps({
    goal: "현재 미세먼지를 확인하고 싶어",
    include_planned: true,
    constraints: { credential_policy: "require_none" },
  });

  assert.deepEqual(result.recommendations, []);
  assert.deepEqual(result.uncovered_needs, ["현재 미세먼지를 확인하고 싶어"]);
});

test("갱신 주기 제약은 충족하지 못하는 capability를 추천하지 않는다", () => {
  const dailyHospital = recommendMcps({
    goal: "주변 병원을 찾고 싶어",
    include_planned: true,
    constraints: { freshness: "realtime" },
  });
  assert.deepEqual(dailyHospital.recommendations, []);

  const realtimeEmergencyRoom = recommendMcps({
    goal: "지금 진료 가능한 응급실을 찾고 싶어",
    include_planned: true,
    constraints: { freshness: "realtime" },
  });
  assert.equal(realtimeEmergencyRoom.recommendations[0]?.mcp_id, "korea-health");

  const historicalBus = recommendMcps({
    goal: "과거 버스 도착 정보를 분석하고 싶어",
    include_planned: true,
    constraints: { freshness: "historical" },
  });
  assert.deepEqual(historicalBus.recommendations, []);
});

test("모호한 안전 표현만으로 재난 MCP를 추천하지 않는다", () => {
  const result = recommendMcps({
    goal: "주말에 안전하고 조용한 곳을 찾고 싶어",
    include_planned: true,
  });
  assert.ok(
    result.recommendations.every(
      (recommendation) => recommendation.mcp_id !== "korea-weather-disaster",
    ),
  );
});

test("중복 data_needs는 추천 커버리지를 부풀리지 않는다", () => {
  const result = recommendMcps({
    goal: "부동산 거래를 분석하고 싶어",
    data_needs: ["아파트 실거래가", "아파트 실거래가"],
    include_planned: true,
  });
  assert.deepEqual(result.normalized_needs, ["아파트 실거래가"]);
  assert.equal(result.recommendations[0]?.matched_needs.length, 1);
});

test("data_needs가 짧아도 원래 goal을 추천 문맥으로 사용한다", () => {
  const result = recommendMcps({
    goal: "대중교통 시설의 접근성을 비교하고 싶어",
    data_needs: ["시설 위치"],
    include_planned: true,
  });
  assert.equal(result.recommendations[0]?.mcp_id, "korea-transport");
});

test("카탈로그 ID와 capability 참조 무결성을 검증한다", () => {
  const duplicateIdCatalog = structuredClone(catalog);
  const firstEntry = duplicateIdCatalog.entries[0];
  const secondEntry = duplicateIdCatalog.entries[1];
  assert.ok(firstEntry && secondEntry);
  secondEntry.id = firstEntry.id;
  assert.equal(CatalogSchema.safeParse(duplicateIdCatalog).success, false);

  const brokenReferenceCatalog = structuredClone(catalog);
  const source = brokenReferenceCatalog.entries[0]?.sources[0];
  assert.ok(source);
  source.capability_ids = ["missing_capability"];
  assert.equal(CatalogSchema.safeParse(brokenReferenceCatalog).success, false);

  const missingExecutionCatalog = structuredClone(catalog);
  const experimental = missingExecutionCatalog.entries.find(
    (entry) => entry.id === "ai-hub-source",
  );
  assert.ok(experimental);
  experimental.local_execution = null;
  assert.equal(CatalogSchema.safeParse(missingExecutionCatalog).success, false);

  const malformedExecutionCatalog = structuredClone(catalog);
  const malformed = malformedExecutionCatalog.entries.find(
    (entry) => entry.id === "ai-hub-source",
  );
  assert.ok(malformed?.local_execution);
  malformed.local_execution.args = ["--source", "different-source"];
  assert.equal(CatalogSchema.safeParse(malformedExecutionCatalog).success, false);

  const plannedWithExecutionCatalog = structuredClone(catalog);
  const planned = plannedWithExecutionCatalog.entries.find(
    (entry) => entry.status.state === "planned",
  );
  const verifiedExecution = catalog.entries.find(
    (entry) => entry.id === "ai-hub-source",
  )?.local_execution;
  assert.ok(planned && verifiedExecution);
  planned.local_execution = structuredClone(verifiedExecution);
  assert.equal(CatalogSchema.safeParse(plannedWithExecutionCatalog).success, false);
});

test("모든 source runtime manifest는 카탈로그의 단 하나의 local_execution과 양방향 동기화된다", () => {
  const localEntries = catalog.entries.filter(
    (entry) => entry.local_execution !== null,
  );
  const catalogSourceIds = localEntries
    .map((entry) => entry.local_execution!.source_id)
    .sort();
  assert.deepEqual(catalogSourceIds, listSourceIds());
  assert.equal(new Set(catalogSourceIds).size, catalogSourceIds.length);

  for (const entry of localEntries) {
    const execution = entry.local_execution!;
    const manifest = getSourceManifest(execution.source_id);
    assert.equal(
      getSourceAdapter(execution.source_id).manifest,
      manifest,
      `${entry.id}: adapter manifest mismatch`,
    );
    assert.equal(entry.status.state, manifest.status, entry.id);
    assert.equal(
      entry.status.last_verified_at,
      execution.verification.verified_at,
      entry.id,
    );
    assert.deepEqual(execution.args, ["--source", manifest.sourceId], entry.id);
    assert.ok(
      entry.sources.some((source) =>
        source.portal_url.startsWith(manifest.officialGuideUrl),
      ),
      `${entry.id}: official guide source missing`,
    );
    assert.deepEqual(
      entry.credentials
        .map((credential) => ({
          id: credential.id,
          env_var: credential.env_var,
          obtain_url: credential.obtain_url,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
      manifest.credentials
        .map((credential) => ({
          id: credential.id,
          env_var: credential.envVar,
          obtain_url: credential.officialGuideUrl,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
      entry.id,
    );
    assert.deepEqual(
      [
        ...new Set(
          entry.capabilities.flatMap(
            (capability) => capability.planned_tool_names,
          ),
        ),
      ].sort(),
      [
        "call_api",
        "get_credential_requirements",
        "get_dataset_details",
        "get_operation_schema",
        "search_datasets",
      ],
      entry.id,
    );
  }
});

test(
  "봉인 로컬 카탈로그 6종은 built stdio에서 asset을 읽고 원격 호출을 거부한다",
  { timeout: 30_000 },
  async () => {
    const cases = [
      {
        catalogId: "seoul-open-data-source",
        sourceId: "seoul-open-data",
        query: "DT201003A010006",
        datasetId: "DT201003A010006",
      },
      {
        catalogId: "busan-data-source",
        sourceId: "busan-data",
        query: "15000522",
        datasetId: "15000522",
      },
      {
        catalogId: "gyeonggi-data-dream-source",
        sourceId: "gyeonggi-data-dream",
        query: "00625Y5Q9LP8R6MK64X886314",
        datasetId: "dataset:00625Y5Q9LP8R6MK64X886314",
      },
      {
        catalogId: "data-go-kr-api-contract-catalog-source",
        sourceId: "data-go-kr-api-contracts",
        query: "3033573",
        datasetId: "api:3033573",
      },
      {
        catalogId: "data-go-kr-standard-members-source",
        sourceId: "data-go-kr-standard-members",
        query: "15012890",
        datasetId: "standard-definition:15012890",
      },
      {
        catalogId: "data-one-window-source",
        sourceId: "data-one-window",
        query: "100143788",
        datasetId: "100143788",
      },
    ] as const;
    const expectedTools = [
      "call_api",
      "get_credential_requirements",
      "get_dataset_details",
      "get_operation_schema",
      "search_datasets",
    ];

    for (const item of cases) {
      const entry = getCatalogEntry(item.catalogId);
      assert.ok(entry?.local_execution);
      assert.equal(entry.local_execution.source_id, item.sourceId);
      const transport = new StdioClientTransport({
        command: entry.local_execution.command,
        args: [
          entry.local_execution.entrypoint,
          ...entry.local_execution.args,
        ],
        cwd: process.cwd(),
        env: {},
        stderr: "pipe",
      });
      const client = new Client({
        name: `regional-built-${item.sourceId}-test`,
        version: "0.1.0",
      });
      await client.connect(transport);
      try {
        const tools = await client.listTools();
        assert.deepEqual(
          tools.tools.map((tool) => tool.name).sort(),
          expectedTools,
          item.sourceId,
        );
        const search = await client.callTool({
          name: "search_datasets",
          arguments: { query: item.query, cursor: 0, limit: 1 },
        });
        assert.equal(search.isError, undefined, item.sourceId);
        const first = (
          search.structuredContent as {
            items: Array<{ dataset_id?: string }>;
          }
        ).items[0];
        assert.equal(first?.dataset_id, item.datasetId, item.sourceId);

        const schema = await client.callTool({
          name: "get_operation_schema",
          arguments: {},
        });
        assert.deepEqual(
          (schema.structuredContent as { operations: unknown[] }).operations,
          [],
          item.sourceId,
        );
        const credentials = await client.callTool({
          name: "get_credential_requirements",
          arguments: {},
        });
        assert.deepEqual(
          (credentials.structuredContent as { credentials: unknown[] })
            .credentials,
          [],
          item.sourceId,
        );
        const rejected = await client.callTool({
          name: "call_api",
          arguments: { operation_id: "not-exposed", arguments: {} },
        });
        assert.equal(rejected.isError, true, item.sourceId);
        assert.equal(
          (
            rejected.structuredContent as {
              error: { code: string };
            }
          ).error.code,
          "UNKNOWN_OPERATION",
          item.sourceId,
        );
      } finally {
        await client.close();
      }
    }
  },
);

test("상세 조회는 카탈로그의 안정적인 ID를 사용한다", () => {
  assert.equal(getCatalogEntry("korea-health")?.display_name, "한국 의료·보건 공공데이터 MCP");
  assert.equal(getCatalogEntry("does-not-exist"), undefined);
});

test(
  "AI Hub catalog entry는 실제 manifest·credential·도구·built stdio entrypoint와 동기화된다",
  { timeout: 15_000 },
  async () => {
    const entry = getCatalogEntry("ai-hub-source");
    assert.ok(entry?.local_execution);
    const execution = entry.local_execution;
    const manifest = getSourceManifest(execution.source_id);
    assert.equal(manifest.sourceId, execution.source_id);
    assert.equal(entry.status.state, manifest.status);
    assert.equal(
      execution.verification.verified_at,
      entry.status.last_verified_at,
    );
    assert.ok(
      entry.sources.some(
        (source) => source.portal_url === manifest.officialGuideUrl,
      ),
    );
    assert.deepEqual(
      entry.sources.map((source) => source.portal_url).sort(),
      [
        "https://www.aihub.or.kr/aihubdata/data/list.do?currMenu=115&topMenu=100",
        "https://www.aihub.or.kr/aihubdata/extrldata/list.do?currMenu=118&topMenu=100",
        "https://www.aihub.or.kr/devsport/apishell/list.do?currMenu=403&topMenu=100",
      ].sort(),
    );
    assert.deepEqual(
      entry.credentials
        .map((credential) => ({
          id: credential.id,
          env_var: credential.env_var,
          obtain_url: credential.obtain_url,
          secret: credential.secret,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      manifest.credentials
        .map((credential) => ({
          id: credential.id,
          env_var: credential.envVar,
          obtain_url: credential.officialGuideUrl,
          secret: true,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );

    const expectedTools = entry.capabilities
      .flatMap((capability) => capability.planned_tool_names)
      .sort();
    assert.deepEqual(expectedTools, [
      "call_api",
      "get_credential_requirements",
      "get_dataset_details",
      "get_operation_schema",
      "search_datasets",
    ]);

    const entrypoint = resolve(execution.entrypoint);
    await access(entrypoint);
    assert.match(await readFile(entrypoint, "utf8"), /^#!\/usr\/bin\/env node/);

    const runtimeSecret = `catalog-sync-${randomUUID()}`;
    const transport = new StdioClientTransport({
      command: execution.command,
      args: [execution.entrypoint, ...execution.args],
      cwd: process.cwd(),
      env: { AIHUB_API_KEY: runtimeSecret },
      stderr: "pipe",
    });
    const stderr: Buffer[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const client = new Client({
      name: "catalog-built-source-sync-test",
      version: "0.1.0",
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        expectedTools,
      );
      const credentials = await client.callTool({
        name: "get_credential_requirements",
        arguments: {},
      });
      assert.equal(JSON.stringify(credentials).includes(runtimeSecret), false);
    } finally {
      await client.close();
    }
    const stderrText = Buffer.concat(stderr).toString("utf8");
    assert.equal(stderrText.includes(runtimeSecret), false);
  },
);

test(
  "ECOS catalog entry는 실제 manifest·경로 인증·built stdio entrypoint와 동기화된다",
  { timeout: 15_000 },
  async () => {
    const entry = getCatalogEntry("ecos-source");
    assert.ok(entry?.local_execution);
    const execution = entry.local_execution;
    const manifest = getSourceManifest(execution.source_id);
    assert.equal(manifest.sourceId, "ecos");
    assert.equal(entry.status.state, manifest.status);
    assert.equal(
      execution.verification.verified_at,
      entry.status.last_verified_at,
    );
    assert.ok(
      entry.sources.every((source) =>
        source.portal_url.startsWith(manifest.officialGuideUrl),
      ),
    );
    assert.deepEqual(
      entry.credentials.map((credential) => ({
        id: credential.id,
        env_var: credential.env_var,
        obtain_url: credential.obtain_url,
        secret: credential.secret,
      })),
      manifest.credentials.map((credential) => ({
        id: credential.id,
        env_var: credential.envVar,
        obtain_url: credential.officialGuideUrl,
        secret: true,
      })),
    );
    assert.deepEqual(manifest.credentials[0]?.injection, {
      location: "path",
      placeholder: "ecos_api_key",
    });

    const expectedTools = [
      ...new Set(
        entry.capabilities.flatMap(
          (capability) => capability.planned_tool_names,
        ),
      ),
    ].sort();
    assert.deepEqual(expectedTools, [
      "call_api",
      "get_credential_requirements",
      "get_dataset_details",
      "get_operation_schema",
      "search_datasets",
    ]);

    const entrypoint = resolve(execution.entrypoint);
    await access(entrypoint);
    const runtimeSecret = `ecos-catalog-sync-${randomUUID()}+/=`;
    const transport = new StdioClientTransport({
      command: execution.command,
      args: [execution.entrypoint, ...execution.args],
      cwd: process.cwd(),
      env: { ECOS_API_KEY: runtimeSecret },
      stderr: "pipe",
    });
    const stderr: Buffer[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const client = new Client({
      name: "catalog-built-ecos-sync-test",
      version: "0.1.0",
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        expectedTools,
      );
      const credentials = await client.callTool({
        name: "get_credential_requirements",
        arguments: { operation_id: "search_statistics_1d" },
      });
      const serialized = JSON.stringify(credentials);
      assert.equal(serialized.includes(runtimeSecret), false);
      assert.match(serialized, /ECOS_API_KEY/);
      assert.match(serialized, /"location":"path"/);
    } finally {
      await client.close();
    }
    assert.equal(Buffer.concat(stderr).toString("utf8").includes(runtimeSecret), false);
  },
);

test(
  "Open DART catalog entry는 85개 기능·167개 접근점 manifest와 built stdio entrypoint에 동기화된다",
  { timeout: 15_000 },
  async () => {
    const entry = getCatalogEntry("open-dart-source");
    assert.ok(entry?.local_execution);
    const execution = entry.local_execution;
    const manifest = getSourceManifest(execution.source_id);
    assert.equal(manifest.sourceId, "open-dart");
    assert.equal(manifest.operations.length, 167);
    assert.equal(manifest.operations.filter((operation) => operation.risk === "download").length, 3);
    assert.deepEqual(manifest.credentials[0]?.injection, {
      location: "query",
      wireName: "crtfc_key",
    });
    assert.equal(manifest.credentials[0]?.requiredFor.length, 167);
    assert.equal(entry.status.state, manifest.status);
    assert.equal(execution.verification.verified_at, entry.status.last_verified_at);
    assert.ok(
      entry.sources.every((source) =>
        source.portal_url.startsWith(manifest.officialGuideUrl),
      ),
    );

    const expectedTools = [
      ...new Set(
        entry.capabilities.flatMap(
          (capability) => capability.planned_tool_names,
        ),
      ),
    ].sort();
    assert.deepEqual(expectedTools, [
      "call_api",
      "get_credential_requirements",
      "get_dataset_details",
      "get_operation_schema",
      "search_datasets",
    ]);

    const entrypoint = resolve(execution.entrypoint);
    await access(entrypoint);
    const runtimeSecret = `D${randomUUID().replaceAll("-", "").slice(0, 39)}`;
    assert.equal(runtimeSecret.length, 33);
    const validRuntimeSecret = runtimeSecret.padEnd(40, "A");
    const transport = new StdioClientTransport({
      command: execution.command,
      args: [execution.entrypoint, ...execution.args],
      cwd: process.cwd(),
      env: { DART_API_KEY: validRuntimeSecret },
      stderr: "pipe",
    });
    const stderr: Buffer[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const client = new Client({
      name: "catalog-built-open-dart-sync-test",
      version: "0.1.0",
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        expectedTools,
      );
      const credentials = await client.callTool({
        name: "get_credential_requirements",
        arguments: { operation_id: "api_2019002_json" },
      });
      const serializedCredentials = JSON.stringify(credentials);
      assert.equal(serializedCredentials.includes(validRuntimeSecret), false);
      assert.match(serializedCredentials, /DART_API_KEY/);
      assert.match(serializedCredentials, /crtfc_key/);

      const search = await client.callTool({
        name: "search_datasets",
        arguments: { query: "공시검색", cursor: 0, limit: 20 },
      });
      assert.equal(search.isError, undefined);
      assert.match(JSON.stringify(search), /2019001/);
      assert.equal(JSON.stringify(search).includes(validRuntimeSecret), false);
    } finally {
      await client.close();
    }
    assert.equal(
      Buffer.concat(stderr).toString("utf8").includes(validRuntimeSecret),
      false,
    );
  },
);

test(
  "공공데이터포털 catalog entry는 무인증 5-operation manifest와 built stdio entrypoint에 동기화된다",
  { timeout: 15_000 },
  async () => {
    const entry = getCatalogEntry("data-go-kr-catalog-source");
    assert.ok(entry?.local_execution);
    const execution = entry.local_execution;
    const manifest = getSourceManifest(execution.source_id);
    assert.equal(manifest.sourceId, "data-go-kr-live-catalog");
    assert.equal(manifest.operations.length, 5);
    assert.deepEqual(manifest.credentials, []);
    assert.ok(
      manifest.operations.every(
        (operation) =>
          operation.hostname === "www.data.go.kr" &&
          operation.credentialId === null &&
          operation.risk === "read",
      ),
    );
    assert.equal(entry.status.state, manifest.status);
    assert.equal(execution.verification.verified_at, entry.status.last_verified_at);
    assert.ok(
      entry.sources.every((source) =>
        source.portal_url.startsWith(manifest.officialGuideUrl),
      ),
    );

    const expectedTools = [
      ...new Set(
        entry.capabilities.flatMap(
          (capability) => capability.planned_tool_names,
        ),
      ),
    ].sort();
    assert.deepEqual(expectedTools, [
      "call_api",
      "get_credential_requirements",
      "get_dataset_details",
      "get_operation_schema",
      "search_datasets",
    ]);

    const entrypoint = resolve(execution.entrypoint);
    await access(entrypoint);
    const ignoredSecret = `data-go-catalog-${randomUUID()}`;
    const transport = new StdioClientTransport({
      command: execution.command,
      args: [execution.entrypoint, ...execution.args],
      cwd: process.cwd(),
      env: { DATA_GO_KR_API_KEY: ignoredSecret },
      stderr: "pipe",
    });
    const stderr: Buffer[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const client = new Client({
      name: "catalog-built-data-go-kr-sync-test",
      version: "0.1.0",
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        expectedTools,
      );
      const credentials = await client.callTool({
        name: "get_credential_requirements",
        arguments: {},
      });
      const serialized = JSON.stringify(credentials);
      assert.equal(serialized.includes(ignoredSecret), false);
      assert.match(serialized, /"credentials":\[\]/);
      assert.match(serialized, /"download_policy":null/);
    } finally {
      await client.close();
    }
    assert.equal(Buffer.concat(stderr).toString("utf8").includes(ignoredSecret), false);
  },
);

test(
  "LOCALDATA catalog entry는 209 logical·418 paired access 계약과 built stdio entrypoint에 동기화된다",
  { timeout: 15_000 },
  async () => {
    const entry = getCatalogEntry("localdata-source");
    assert.ok(entry?.local_execution);
    const execution = entry.local_execution;
    const manifest = getSourceManifest(execution.source_id);
    assert.equal(manifest.sourceId, "localdata");
    assert.equal(manifest.operations.length, 2);
    assert.deepEqual(manifest.credentials, []);
    assert.ok(
      manifest.operations.every(
        (operation) =>
          operation.hostname === "www.data.go.kr" &&
          operation.credentialId === null &&
          operation.risk === "read" &&
          operation.pathTemplate.startsWith("/data/{public_data_id}/"),
      ),
    );
    assert.equal(entry.status.state, manifest.status);
    assert.equal(execution.verification.verified_at, entry.status.last_verified_at);
    assert.ok(
      entry.sources.some(
        (source) => source.portal_url === manifest.officialGuideUrl,
      ),
    );

    const expectedTools = [
      ...new Set(
        entry.capabilities.flatMap(
          (capability) => capability.planned_tool_names,
        ),
      ),
    ].sort();
    assert.deepEqual(expectedTools, [
      "call_api",
      "get_credential_requirements",
      "get_dataset_details",
      "get_operation_schema",
      "search_datasets",
    ]);

    const entrypoint = resolve(execution.entrypoint);
    await access(entrypoint);
    const ignoredSecret = `localdata-catalog-${randomUUID()}`;
    const transport = new StdioClientTransport({
      command: execution.command,
      args: [execution.entrypoint, ...execution.args],
      cwd: process.cwd(),
      env: {
        DATA_GO_KR_SERVICE_KEY: ignoredSecret,
        LOCALDATA_API_KEY: ignoredSecret,
      },
      stderr: "pipe",
    });
    const stderr: Buffer[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const client = new Client({
      name: "catalog-built-localdata-sync-test",
      version: "0.1.0",
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        expectedTools,
      );
      const credentials = await client.callTool({
        name: "get_credential_requirements",
        arguments: {},
      });
      const serializedCredentials = JSON.stringify(credentials);
      assert.equal(serializedCredentials.includes(ignoredSecret), false);
      assert.match(serializedCredentials, /"credentials":\[\]/);
      assert.match(serializedCredentials, /"download_policy":null/);

      const search = await client.callTool({
        name: "search_datasets",
        arguments: { query: "CCTV", cursor: 0, limit: 10 },
      });
      assert.equal(search.isError, undefined);
      const serializedSearch = JSON.stringify(search);
      assert.match(serializedSearch, /LOGICAL:0209/);
      assert.match(serializedSearch, /API:15155042/);
      assert.match(serializedSearch, /FILE:15075538/);
      assert.equal(serializedSearch.includes(ignoredSecret), false);
    } finally {
      await client.close();
    }
    assert.equal(
      Buffer.concat(stderr).toString("utf8").includes(ignoredSecret),
      false,
    );
  },
);

test(
  "VWorld catalog entry는 무키 다운로드 카탈로그 4-operation과 built stdio entrypoint에 동기화된다",
  { timeout: 15_000 },
  async () => {
    const entry = getCatalogEntry("vworld-source");
    assert.ok(entry?.local_execution);
    const execution = entry.local_execution;
    const manifest = getSourceManifest(execution.source_id);
    assert.equal(manifest.sourceId, "vworld");
    assert.deepEqual(
      manifest.operations.map((operation) => operation.id).sort(),
      [
        "list_download_classes",
        "list_download_datasets",
        "list_download_resources_by_dataset_id",
        "search_download_resources_by_name",
      ],
    );
    assert.deepEqual(manifest.credentials, []);
    assert.ok(
      manifest.operations.every(
        (operation) =>
          operation.hostname === "api.vworld.kr" &&
          operation.method === "GET" &&
          operation.credentialId === null &&
          operation.risk === "read",
      ),
    );
    assert.equal(entry.status.state, manifest.status);
    assert.equal(execution.verification.verified_at, entry.status.last_verified_at);
    assert.ok(
      entry.sources.some(
        (source) => source.portal_url === manifest.officialGuideUrl,
      ),
    );

    const expectedTools = [
      ...new Set(
        entry.capabilities.flatMap(
          (capability) => capability.planned_tool_names,
        ),
      ),
    ].sort();
    assert.deepEqual(expectedTools, [
      "call_api",
      "get_credential_requirements",
      "get_dataset_details",
      "get_operation_schema",
      "search_datasets",
    ]);

    const entrypoint = resolve(execution.entrypoint);
    await access(entrypoint);
    const ignoredApiKey = `vworld-api-${randomUUID()}`;
    const ignoredSession = `vworld-session-${randomUUID()}`;
    const transport = new StdioClientTransport({
      command: execution.command,
      args: [execution.entrypoint, ...execution.args],
      cwd: process.cwd(),
      env: {
        VWORLD_API_KEY: ignoredApiKey,
        VWORLD_PORTAL_SESSION_COOKIE: ignoredSession,
      },
      stderr: "pipe",
    });
    const stderr: Buffer[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const client = new Client({
      name: "catalog-built-vworld-sync-test",
      version: "0.1.0",
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        expectedTools,
      );
      const credentials = await client.callTool({
        name: "get_credential_requirements",
        arguments: {},
      });
      const serializedCredentials = JSON.stringify(credentials);
      assert.equal(serializedCredentials.includes(ignoredApiKey), false);
      assert.equal(serializedCredentials.includes(ignoredSession), false);
      assert.match(serializedCredentials, /"credentials":\[\]/);
      assert.match(serializedCredentials, /"download_policy":null/);

      const search = await client.callTool({
        name: "search_datasets",
        arguments: { query: "연속지적도", cursor: 0, limit: 10 },
      });
      assert.equal(search.isError, undefined);
      const structured = search.structuredContent as {
        items: Array<{
          dataset_id: string;
          title: string;
          service_code: string;
          callable: boolean;
          operation_id: string | null;
          operation_arguments: Record<string, unknown> | null;
        }>;
      };
      const cadastralMap = structured.items.find(
        (dataset) =>
          dataset.dataset_id === "download:DT:DAT_0000000000000068",
      );
      assert.ok(cadastralMap);
      assert.equal(cadastralMap.title, "연속지적도");
      assert.equal(cadastralMap.service_code, "DT");
      assert.equal(cadastralMap.callable, false);
      assert.equal(cadastralMap.operation_id, null);
      assert.equal(cadastralMap.operation_arguments, null);
      const serializedSearch = JSON.stringify(search);
      assert.equal(serializedSearch.includes(ignoredApiKey), false);
      assert.equal(serializedSearch.includes(ignoredSession), false);
    } finally {
      await client.close();
    }
    const serializedStderr = Buffer.concat(stderr).toString("utf8");
    assert.equal(serializedStderr.includes(ignoredApiKey), false);
    assert.equal(serializedStderr.includes(ignoredSession), false);
  },
);

test(
  "KOSIS catalog entry는 PARTIAL 19-table snapshot·키 기반 2-operation·built stdio entrypoint와 동기화된다",
  { timeout: 15_000 },
  async () => {
    const entry = getCatalogEntry("kosis-source");
    assert.ok(entry?.local_execution);
    const execution = entry.local_execution;
    const manifest = getSourceManifest(execution.source_id);
    assert.equal(manifest.sourceId, "kosis");
    assert.equal(manifest.owner, "국가데이터처");
    assert.deepEqual(
      manifest.operations.map((operation) => operation.id).sort(),
      ["list_statistics_tree", "search_statistics_tables"],
    );
    assert.ok(
      manifest.operations.every(
        (operation) =>
          operation.hostname === "kosis.kr" &&
          operation.method === "GET" &&
          operation.credentialId === "kosis-api-key" &&
          operation.risk === "read",
      ),
    );
    assert.equal(
      manifest.operations.some(
        (operation) => operation.id === "query_statistics_parameterized",
      ),
      false,
    );
    assert.deepEqual(manifest.credentials, [
      {
        ...manifest.credentials[0],
        id: "kosis-api-key",
        envVar: "KOSIS_API_KEY",
        injection: { location: "query", wireName: "apiKey" },
        requiredFor: ["list_statistics_tree", "search_statistics_tables"],
      },
    ]);
    assert.equal(entry.status.state, manifest.status);
    assert.equal(execution.verification.verified_at, entry.status.last_verified_at);
    assert.ok(
      entry.sources.some(
        (source) => source.portal_url === manifest.officialGuideUrl,
      ),
    );

    const expectedTools = [
      ...new Set(
        entry.capabilities.flatMap(
          (capability) => capability.planned_tool_names,
        ),
      ),
    ].sort();
    assert.deepEqual(expectedTools, [
      "call_api",
      "get_credential_requirements",
      "get_dataset_details",
      "get_operation_schema",
      "search_datasets",
    ]);

    const entrypoint = resolve(execution.entrypoint);
    await access(entrypoint);
    const runtimeSecret = `kosis-catalog-sync-${randomUUID()}+/=`;
    const transport = new StdioClientTransport({
      command: execution.command,
      args: [execution.entrypoint, ...execution.args],
      cwd: process.cwd(),
      env: { KOSIS_API_KEY: runtimeSecret },
      stderr: "pipe",
    });
    const stderr: Buffer[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const client = new Client({
      name: "catalog-built-kosis-sync-test",
      version: "0.1.0",
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        expectedTools,
      );

      const credentials = await client.callTool({
        name: "get_credential_requirements",
        arguments: { operation_id: "search_statistics_tables" },
      });
      const serializedCredentials = JSON.stringify(credentials);
      assert.equal(serializedCredentials.includes(runtimeSecret), false);
      assert.match(serializedCredentials, /KOSIS_API_KEY/);
      assert.match(serializedCredentials, /apiKey/);
      assert.match(serializedCredentials, /"download_policy":null/);

      const search = await client.callTool({
        name: "search_datasets",
        arguments: { query: "총조사인구", cursor: 0, limit: 20 },
      });
      assert.equal(search.isError, undefined);
      const structured = search.structuredContent as {
        matched_total: number;
        coverage_scope: {
          status: string;
          embedded_table_observation_count: number;
          nationwide_table_coverage: boolean;
          parameterized_statistical_data_supported: boolean;
          files_supported: boolean;
        };
        items: Array<{
          dataset_id: string;
          title: string;
          embedded_statistical_values: boolean;
          data_query_operation_id: string | null;
        }>;
      };
      assert.equal(structured.matched_total, 19);
      assert.equal(structured.coverage_scope.status, "PARTIAL");
      assert.equal(
        structured.coverage_scope.embedded_table_observation_count,
        19,
      );
      assert.equal(structured.coverage_scope.nationwide_table_coverage, false);
      assert.equal(
        structured.coverage_scope.parameterized_statistical_data_supported,
        false,
      );
      assert.equal(structured.coverage_scope.files_supported, false);
      const firstTable = structured.items.find(
        (item) => item.dataset_id === "101/DT_1IN0001",
      );
      assert.ok(firstTable);
      assert.equal(firstTable.title, "총조사인구 총괄(읍면동/성/연령별)");
      assert.equal(firstTable.embedded_statistical_values, false);
      assert.equal(firstTable.data_query_operation_id, null);
      assert.equal(JSON.stringify(search).includes(runtimeSecret), false);
    } finally {
      await client.close();
    }
    assert.equal(
      Buffer.concat(stderr).toString("utf8").includes(runtimeSecret),
      false,
    );
  },
);

test(
  "LAW OPEN API catalog entry는 단일 가이드·단일 법령명 operation·built stdio entrypoint와 동기화된다",
  { timeout: 15_000 },
  async () => {
    const entry = getCatalogEntry("law-openapi-source");
    assert.ok(entry?.local_execution);
    const execution = entry.local_execution;
    const manifest = getSourceManifest(execution.source_id);
    assert.equal(manifest.sourceId, "law-openapi");
    assert.equal(manifest.owner, "법제처");
    assert.deepEqual(
      manifest.operations.map((operation) => ({
        id: operation.id,
        host: operation.hostname,
        path: operation.pathTemplate,
        method: operation.method,
        credential: operation.credentialId,
        risk: operation.risk,
      })),
      [
        {
          id: "search_current_laws_by_name",
          host: "www.law.go.kr",
          path: "/DRF/lawSearch.do",
          method: "GET",
          credential: "law-open-api-oc",
          risk: "read",
        },
      ],
    );
    assert.deepEqual(manifest.credentials, [
      {
        ...manifest.credentials[0],
        id: "law-open-api-oc",
        envVar: "LAW_OPEN_API_OC",
        injection: { location: "query", wireName: "OC" },
        requiredFor: ["search_current_laws_by_name"],
        approvalRequired: false,
      },
    ]);
    assert.equal(entry.status.state, manifest.status);
    assert.equal(execution.verification.verified_at, entry.status.last_verified_at);
    assert.ok(
      entry.sources.some(
        (source) => source.portal_url === manifest.officialGuideUrl,
      ),
    );

    const expectedTools = [
      ...new Set(
        entry.capabilities.flatMap(
          (capability) => capability.planned_tool_names,
        ),
      ),
    ].sort();
    assert.deepEqual(expectedTools, [
      "call_api",
      "get_credential_requirements",
      "get_dataset_details",
      "get_operation_schema",
      "search_datasets",
    ]);

    const entrypoint = resolve(execution.entrypoint);
    await access(entrypoint);
    const runtimeSecret = `law-catalog-sync-${randomUUID()}+/=`;
    const transport = new StdioClientTransport({
      command: execution.command,
      args: [execution.entrypoint, ...execution.args],
      cwd: process.cwd(),
      env: { LAW_OPEN_API_OC: runtimeSecret },
      stderr: "pipe",
    });
    const stderr: Buffer[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    const client = new Client({
      name: "catalog-built-law-openapi-sync-test",
      version: "0.1.0",
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        expectedTools,
      );

      const operationSchema = await client.callTool({
        name: "get_operation_schema",
        arguments: { operation_id: "search_current_laws_by_name" },
      });
      const serializedSchema = JSON.stringify(operationSchema);
      assert.equal(serializedSchema.includes(runtimeSecret), false);
      assert.match(serializedSchema, /search_current_laws_by_name/);
      assert.match(serializedSchema, /www\.law\.go\.kr/);
      assert.match(serializedSchema, /\/DRF\/lawSearch\.do/);
      assert.match(serializedSchema, /LAW_OPEN_API_OC/);
      assert.match(serializedSchema, /"wire_name":"OC"/);
      assert.match(serializedSchema, /"name":"query"/);
      assert.match(serializedSchema, /"name":"search"/);
      assert.match(serializedSchema, /"enum":\[1\]/);

      const credentials = await client.callTool({
        name: "get_credential_requirements",
        arguments: { operation_id: "search_current_laws_by_name" },
      });
      const serializedCredentials = JSON.stringify(credentials);
      assert.equal(serializedCredentials.includes(runtimeSecret), false);
      assert.match(serializedCredentials, /LAW_OPEN_API_OC/);
      assert.match(serializedCredentials, /"wire_name":"OC"/);
      assert.match(serializedCredentials, /"present":true/);
      assert.match(serializedCredentials, /"download_policy":null/);
      assert.match(serializedCredentials, /"secret_values_returned":false/);

      const search = await client.callTool({
        name: "search_datasets",
        arguments: { query: "현행법령 공포일", cursor: 0, limit: 10 },
      });
      assert.equal(search.isError, undefined);
      const structured = search.structuredContent as {
        matched_total: number;
        coverage_scope: {
          status: string;
          embedded_guide_entry_count: number;
          observed_catalog_reported_count: number;
          observed_catalog_dom_guide_document_count: number;
          observed_catalog_unique_html_name_count: number;
          all_guide_documents_or_schema_variants_claimed: boolean;
          normalized_response_schema_claimed: boolean;
          body_search_supported: boolean;
          files_supported: boolean;
        };
        items: Array<{
          dataset_id: string;
          operation_id: string;
          raw_json_passthrough_only: boolean;
          normalized_law_row_schema: boolean;
        }>;
      };
      assert.equal(structured.matched_total, 1);
      assert.equal(structured.coverage_scope.status, "PARTIAL");
      assert.equal(structured.coverage_scope.embedded_guide_entry_count, 1);
      assert.equal(structured.coverage_scope.observed_catalog_reported_count, 191);
      assert.equal(
        structured.coverage_scope.observed_catalog_dom_guide_document_count,
        195,
      );
      assert.equal(
        structured.coverage_scope.observed_catalog_unique_html_name_count,
        195,
      );
      assert.equal(
        structured.coverage_scope.all_guide_documents_or_schema_variants_claimed,
        false,
      );
      assert.equal(
        structured.coverage_scope.normalized_response_schema_claimed,
        false,
      );
      assert.equal(structured.coverage_scope.body_search_supported, false);
      assert.equal(structured.coverage_scope.files_supported, false);
      assert.deepEqual(structured.items, [
        {
          ...structured.items[0],
          dataset_id: "guide:lsNwListGuide",
          operation_id: "search_current_laws_by_name",
          raw_json_passthrough_only: true,
          normalized_law_row_schema: false,
        },
      ]);
      assert.equal(JSON.stringify(search).includes(runtimeSecret), false);

      const details = await client.callTool({
        name: "get_dataset_details",
        arguments: {
          dataset_id: "guide:lsNwListGuide",
          kind: "dataset",
          cursor: 0,
          limit: 50,
        },
      });
      assert.equal(details.isError, undefined);
      const detail = details.structuredContent as {
        dataset_id: string;
        target: string;
        raw_json_passthrough_only: boolean;
        normalized_law_row_schema: boolean;
        official_response_fields_verbatim: Array<{ name: string }>;
        observed_json_row_fields: string[];
      };
      assert.equal(detail.dataset_id, "guide:lsNwListGuide");
      assert.equal(detail.target, "law");
      assert.equal(detail.raw_json_passthrough_only, true);
      assert.equal(detail.normalized_law_row_schema, false);
      assert.equal(
        detail.official_response_fields_verbatim.filter(
          (field) => field.name === "공포번호",
        ).length,
        2,
      );
      assert.ok(detail.observed_json_row_fields.includes("공동부령정보"));
      assert.equal(JSON.stringify(details).includes(runtimeSecret), false);

      for (const request of [
        {
          name: "call_api",
          arguments: {
            operation_id: "search_precedents",
            arguments: { query: "자동차" },
          },
        },
        {
          name: "call_api",
          arguments: {
            operation_id: "search_current_laws_by_name",
            arguments: {
              query: "자동차관리법",
              target: "eflaw",
              type: "JSON",
              search: 1,
            },
          },
        },
        {
          name: "call_api",
          arguments: {
            operation_id: "search_current_laws_by_name",
            arguments: {
              query: "자동차관리법",
              target: "law",
              type: "JSON",
              search: 2,
            },
          },
        },
      ]) {
        const rejected = await client.callTool(request);
        assert.equal(rejected.isError, true);
        assert.equal(JSON.stringify(rejected).includes(runtimeSecret), false);
      }
    } finally {
      await client.close();
    }
    assert.equal(
      Buffer.concat(stderr).toString("utf8").includes(runtimeSecret),
      false,
    );
  },
);

test("메인 MCP 프로토콜은 정적 공공데이터 도구 7개만 노출한다", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  const client = new Client({ name: "catalog-test-client", version: "0.1.0" });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      [
        "check_combination_feasibility",
        "design_public_data_product",
        "get_inventory_coverage_status",
        "get_public_dataset_details",
        "list_public_data_sources",
        "recommend_data_combination",
        "search_public_datasets",
      ],
    );
  } finally {
    await client.close();
    await server.close();
  }
});
