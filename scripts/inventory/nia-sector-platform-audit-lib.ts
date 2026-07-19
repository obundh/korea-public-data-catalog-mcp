import { createHash } from "node:crypto";

export type NiaPlatformDecision =
  | "SUPERSEDED_BY_ONE_WINDOW"
  | "ACTIVE_CURRENT_DOMAIN"
  | "MOVED_TO_CURRENT_ALIAS"
  | "CURRENT_ALIAS_LISTED_BUT_UNREACHABLE"
  | "HISTORIC_DOMAIN_UNLISTED_UNREACHABLE"
  | "HISTORIC_DOMAIN_REPURPOSED_ALIAS_ACTIVE";

export interface NiaPlatformDefinition {
  id: string;
  name: string;
  brochurePage: number;
  owner: string;
  ownerEvidenceTokens: string[];
  historicUrl: string;
  currentUrl: string | null;
  aliases: string[];
  oneWindowPlatformName: string | null;
  oneWindowListingName?: string;
  catalogUrl: string | null;
  apiUrl: string | null;
  authentication: string;
  decision: NiaPlatformDecision;
  expectedMarkers: string[];
  evidenceUrls: string[];
  blocker: string | null;
}

const NIA_BROCHURE_PAGE =
  "https://www.nia.or.kr/site/nia_kor/ex/bbs/View.do?bcIdx=27287&cbIdx=26537";
const NIA_ONE_WINDOW_RELEASE =
  "https://www.nia.or.kr/site/nia_kor/ex/bbs/View.do?bcIdx=28579&cbIdx=90549";
const ONE_WINDOW = "https://www.data1window.kr/";

function platform(
  definition: Omit<NiaPlatformDefinition, "evidenceUrls"> & {
    evidenceUrls?: string[];
  },
): NiaPlatformDefinition {
  return {
    ...definition,
    aliases: [
      ...new Set(
        [definition.historicUrl, definition.currentUrl, ...definition.aliases].filter(
          (value): value is string => value !== null,
        ),
      ),
    ],
    evidenceUrls: [
      NIA_BROCHURE_PAGE,
      NIA_ONE_WINDOW_RELEASE,
      ONE_WINDOW,
      ...(definition.evidenceUrls ?? []),
    ],
  };
}

/**
 * Bounded universe: the integrated map and all 21 sector platforms printed on
 * page 84 of NIA's 2024 official brochure. Current aliases are kept separate
 * from the historic brochure URL so a recycled domain cannot be treated as an
 * active government-supported platform.
 */
export const niaPlatformDefinitions: NiaPlatformDefinition[] = [
  platform({
    id: "integrated-map",
    name: "통합 데이터지도",
    brochurePage: 82,
    owner: "한국지능정보사회진흥원",
    ownerEvidenceTokens: ["통합 데이터지도", "34개 공공"],
    historicUrl: "https://bigdata-map.kr/",
    currentUrl: ONE_WINDOW,
    aliases: ["https://www.bigdata-map.kr/", ONE_WINDOW],
    oneWindowPlatformName: null,
    catalogUrl: "https://www.data1window.kr/dbSrch/list",
    apiUrl: "https://www.data1window.kr/vsearch/vector_dataset_index*/_search",
    authentication:
      "검색·메타데이터 API는 비인증, 원데이터 취득은 원 제공 플랫폼 정책 적용",
    decision: "SUPERSEDED_BY_ONE_WINDOW",
    expectedMarkers: ["원윈도우", "데이터 검색"],
    blocker:
      "One-window 상품 집계 API 합계와 검색 인덱스 총건수의 차이는 별도 대조가 필요함",
  }),
  platform({
    id: "finance",
    name: "금융 빅데이터 플랫폼",
    brochurePage: 7,
    owner: "비씨카드",
    ownerEvidenceTokens: ["금융 플랫폼 주관기관인 비씨카드"],
    historicUrl: "https://bigdata-finance.kr/",
    currentUrl: "https://abp.bccard.com/aisearch/searchMainPage",
    aliases: ["https://abp.bccard.com/"],
    oneWindowPlatformName: "금융",
    catalogUrl: "https://abp.bccard.com/dataMarket/dataMarketPage",
    apiUrl: null,
    authentication: "카탈로그 열람은 비인증, 상품 이용·구매는 회원 정책 적용",
    decision: "MOVED_TO_CURRENT_ALIAS",
    expectedMarkers: ["금융빅데이터플랫폼", "데이터마켓"],
    blocker: "공개된 기계열거용 직접 API 문서를 확인하지 못함",
  }),
  platform({
    id: "environment",
    name: "환경 빅데이터 플랫폼",
    brochurePage: 10,
    owner: "한국수자원공사",
    ownerEvidenceTokens: ["환경 플랫폼 주관기관인 한국수자원공사"],
    historicUrl: "https://bigdata-environment.kr/",
    currentUrl: "https://bigdata-environment.kr/user/main.do",
    aliases: ["https://www.bigdata-environment.kr/user/main.do"],
    oneWindowPlatformName: "환경",
    catalogUrl: "https://bigdata-environment.kr/user/data_market/list.do",
    apiUrl: "https://bigdata-environment.kr/user/satellite_data/step.do",
    authentication: "카탈로그는 비인증, 데이터 API는 신청·로그인 필요",
    decision: "ACTIVE_CURRENT_DOMAIN",
    expectedMarkers: ["환경 빅데이터 플랫폼", "환경 데이터 마켓"],
    blocker: "직접 카탈로그의 안정된 전체-ID API가 문서화되어 있지 않음",
  }),
  platform({
    id: "culture",
    name: "문화 빅데이터 플랫폼",
    brochurePage: 14,
    owner: "한국문화정보원",
    ownerEvidenceTokens: ["문화 플랫폼 주관기관인 한국문화정보원"],
    historicUrl: "https://bigdata-culture.kr/",
    currentUrl: "https://www.bigdata-culture.kr/bigdata/user/main.do",
    aliases: ["https://www.bigdata-culture.kr/"],
    oneWindowPlatformName: "문화",
    catalogUrl:
      "https://www.bigdata-culture.kr/bigdata/user/data_market/list.do?dataCookieYn=N",
    apiUrl: null,
    authentication: "카탈로그는 비인증, 상품 구매·다운로드는 로그인 필요",
    decision: "ACTIVE_CURRENT_DOMAIN",
    expectedMarkers: ["문화 빅데이터", "데이터 상품"],
    blocker: "직접 카탈로그의 안정된 전체-ID API가 문서화되어 있지 않음",
  }),
  platform({
    id: "transportation",
    name: "교통 빅데이터 플랫폼",
    brochurePage: 18,
    owner: "한국교통연구원",
    ownerEvidenceTokens: ["한국교통", "차량 속도"],
    historicUrl: "https://bigdata-transportation.kr/",
    currentUrl: "https://www.bigdata-transportation.kr/",
    aliases: ["https://docs.bigdata-transportation.kr/"],
    oneWindowPlatformName: "교통",
    catalogUrl: "https://www.bigdata-transportation.kr/frn/prdt/search",
    apiUrl: null,
    authentication: "카탈로그는 비인증, 개별 상품 취득은 상품별 정책 적용",
    decision: "ACTIVE_CURRENT_DOMAIN",
    expectedMarkers: ["국가교통 데이터 오픈마켓", "데이터상품"],
    blocker: "직접 카탈로그의 안정된 전체-ID API가 문서화되어 있지 않음",
  }),
  platform({
    id: "healthcare",
    name: "헬스케어 빅데이터 플랫폼",
    brochurePage: 21,
    owner: "국립암센터",
    ownerEvidenceTokens: ["헬스케어 빅데이터 플랫폼 주관기관인 국립암센터"],
    historicUrl: "https://bigdata-cancer.kr/",
    currentUrl: "https://bigdata-cancer.kr/",
    aliases: [],
    oneWindowPlatformName: "헬스케어",
    catalogUrl: "https://bigdata-cancer.kr/ncc/dataIntro.do",
    apiUrl: "https://bigdata-cancer.kr/ncc/openApiIntro.do",
    authentication: "메타정보는 비인증, 암라이브러리·Open API는 신청·승인 필요",
    decision: "ACTIVE_CURRENT_DOMAIN",
    expectedMarkers: ["암빅데이터 플랫폼", "오픈 api 신청"],
    blocker: "직접 플랫폼은 임상 테이블·신청 단위이며 공개 전체 상품 ID API가 없음",
  }),
  platform({
    id: "market",
    name: "유통·소비 빅데이터 플랫폼",
    brochurePage: 24,
    owner: "매일방송",
    ownerEvidenceTokens: ["유통 · 소비 빅데이터 플랫폼 주관기관인 매일방송"],
    historicUrl: "https://bigdata-market.kr/",
    currentUrl: "https://kdx.kr/",
    aliases: ["https://www.kdx.kr/"],
    oneWindowPlatformName: "유통",
    catalogUrl: "https://kdx.kr/",
    apiUrl: null,
    authentication: "One-window 명부에는 현행 주소가 있으나 현재 DNS 확인 불가",
    decision: "CURRENT_ALIAS_LISTED_BUT_UNREACHABLE",
    expectedMarkers: ["kdx", "데이터"],
    blocker:
      "NIA One-window가 kdx.kr을 현행 홈페이지로 열거하지만 DNS와 직접 카탈로그를 확인하지 못함",
  }),
  platform({
    id: "telecom",
    name: "통신 빅데이터 플랫폼",
    brochurePage: 27,
    owner: "케이티",
    ownerEvidenceTokens: ["통신 빅데이터 플랫폼 주관기관인 케이티"],
    historicUrl: "https://bigdata-telecom.kr/",
    currentUrl: "https://bdp.kt.co.kr/invoke/SOKBP0000/?ver=3.0",
    aliases: ["https://bdp.kt.co.kr/"],
    oneWindowPlatformName: "통신",
    catalogUrl: "https://bdp.kt.co.kr/invoke/SOKBP0701/?ver=3.0",
    apiUrl: null,
    authentication: "카탈로그는 비인증, 상품 이용은 KT 플랫폼 회원 정책 적용",
    decision: "MOVED_TO_CURRENT_ALIAS",
    expectedMarkers: ["kt 빅데이터 플랫폼", "데이터 마켓"],
    blocker: "직접 카탈로그의 안정된 전체-ID API가 문서화되어 있지 않음",
  }),
  platform({
    id: "sme",
    name: "중소·중견기업 빅데이터 플랫폼",
    brochurePage: 30,
    owner: "더존비즈온",
    ownerEvidenceTokens: ["중소·중견기업 빅데이터 플랫폼 주관기관인 더존비즈온"],
    historicUrl: "https://bigdata-sme.kr/",
    currentUrl: "https://bigdata-sme.kr/",
    aliases: [],
    oneWindowPlatformName: "중소기업",
    catalogUrl: "https://bigdata-sme.kr/#/market/data",
    apiUrl: null,
    authentication: "카탈로그 탐색은 비인증, 구매·API 호출은 로그인·상품 정책 적용",
    decision: "ACTIVE_CURRENT_DOMAIN",
    expectedMarkers: ["중소·중견기업", "data distribution portal"],
    blocker: "SPA 내부 API가 공개 안정 인터페이스로 문서화되어 있지 않음",
  }),
  platform({
    id: "region",
    name: "지역경제 빅데이터 플랫폼",
    brochurePage: 33,
    owner: "경기도",
    ownerEvidenceTokens: ["지역경제 빅데이터 플랫폼 주관기관인 경기도청"],
    historicUrl: "https://bigdata-region.kr/",
    currentUrl: null,
    aliases: [],
    oneWindowPlatformName: "지역경제",
    catalogUrl: null,
    apiUrl: null,
    authentication: "현행 공개 접속점 미확인",
    decision: "HISTORIC_DOMAIN_UNLISTED_UNREACHABLE",
    expectedMarkers: ["지역경제 빅데이터"],
    evidenceUrls: [
      "https://www.gg.go.kr/bbs/boardView.do?bIdx=114108656&bcIdx=557&bsIdx=570&menuId=1590&page=1",
    ],
    blocker:
      "경기도는 2024년 운영 수탁 결과를 공개했으나 2026년 현재 기존 도메인과 One-window 플랫폼 명부에서 현행 카탈로그 URL을 확인하지 못함",
  }),
  platform({
    id: "forest",
    name: "산림 빅데이터 플랫폼",
    brochurePage: 36,
    owner: "한국임업진흥원",
    ownerEvidenceTokens: ["산림 빅데이터 플랫폼의 주관기관인 한국임업진흥원"],
    historicUrl: "https://bigdata-forest.kr/",
    currentUrl: "https://bigdata-forest.kr/",
    aliases: ["https://www.bigdata-forest.kr/"],
    oneWindowPlatformName: "산림",
    catalogUrl: "https://bigdata-forest.kr/product",
    apiUrl: "https://bigdata-forest.kr/service/apiInfo",
    authentication: "카탈로그는 비인증, 구매·Open API는 신청 또는 상품 정책 적용",
    decision: "ACTIVE_CURRENT_DOMAIN",
    expectedMarkers: ["산림빅데이터 거래소", "데이터상품"],
    blocker: "직접 카탈로그의 안정된 전체-ID API가 문서화되어 있지 않음",
  }),
  platform({
    id: "agrofood",
    name: "농식품 빅데이터 플랫폼",
    brochurePage: 40,
    owner: "한국농수산식품유통공사",
    ownerEvidenceTokens: ["한국농수산식품유통공사가 중심"],
    historicUrl: "https://bigdata-agrofood.kr/",
    currentUrl: "https://kadx.co.kr/",
    aliases: ["https://www.bigdata-agrofood.kr/"],
    oneWindowPlatformName: "농식품",
    catalogUrl: "https://kadx.co.kr/opmk/frn/productList/dataMarket",
    apiUrl: "https://kadx.co.kr/opmk/frn/productList/openApi",
    authentication: "카탈로그는 비인증, 상품·Open API 이용은 개별 정책 적용",
    decision: "MOVED_TO_CURRENT_ALIAS",
    expectedMarkers: ["kadx 농식품", "데이터 마켓"],
    blocker: "직접 카탈로그의 안정된 전체-ID API가 문서화되어 있지 않음",
  }),
  platform({
    id: "digital-industry",
    name: "디지털 산업혁신 빅데이터 플랫폼",
    brochurePage: 43,
    owner: "한국산업기술시험원",
    ownerEvidenceTokens: ["한국산업기술시험원이 중심"],
    historicUrl: "https://bigdata-dx.kr/",
    currentUrl: "https://data-ax.io/main",
    aliases: ["https://data-ax.io/"],
    oneWindowPlatformName: "디지털산업혁신",
    catalogUrl: "https://data-ax.io/data-map",
    apiUrl: null,
    authentication: "카탈로그는 비인증, 상품·AI 에이전트 이용은 개별 정책 적용",
    decision: "MOVED_TO_CURRENT_ALIAS",
    expectedMarkers: ["data-ax", "industrial data platform"],
    blocker:
      "One-window에는 해당 분야 메타데이터가 0건이며 Data-AX 공개 전체-ID API가 문서화되어 있지 않음",
  }),
  platform({
    id: "lifelog",
    name: "라이프로그 빅데이터 플랫폼",
    brochurePage: 47,
    owner: "연세대학교 원주연세의료원",
    ownerEvidenceTokens: ["원주 연세의료원이 중심"],
    historicUrl: "https://bigdata-lifelog.kr/",
    currentUrl: "https://bigdata-lifelog.kr/portal",
    aliases: [],
    oneWindowPlatformName: "라이프로그",
    catalogUrl: "https://bigdata-lifelog.kr/portal/find/dataList",
    apiUrl: null,
    authentication: "카탈로그는 비인증, 데이터 구매·분석 신청은 로그인 필요",
    decision: "ACTIVE_CURRENT_DOMAIN",
    expectedMarkers: ["lifelog bigdata platform", "데이터 목록"],
    blocker: "직접 카탈로그의 안정된 전체-ID API가 문서화되어 있지 않음",
  }),
  platform({
    id: "fire-safety",
    name: "소방안전 빅데이터 플랫폼",
    brochurePage: 51,
    owner: "소방청",
    ownerEvidenceTokens: ["소방청", "화재안전 특별조사"],
    historicUrl: "https://bigdata-119.kr/",
    currentUrl: "https://www.bigdata-119.kr/",
    aliases: [],
    oneWindowPlatformName: "소방안전",
    catalogUrl: "https://www.bigdata-119.kr/",
    apiUrl: null,
    authentication: "One-window 메타데이터는 비인증, 직접 플랫폼은 연결 리셋으로 확인 불가",
    decision: "CURRENT_ALIAS_LISTED_BUT_UNREACHABLE",
    expectedMarkers: ["소방안전", "safety119"],
    blocker:
      "NIA 명부와 HTTP redirect는 www 호스트를 지시하지만 TLS 응답이 반복적으로 시간초과/리셋됨",
  }),
  platform({
    id: "policing",
    name: "스마트치안 빅데이터 플랫폼",
    brochurePage: 55,
    owner: "경찰대학",
    ownerEvidenceTokens: ["경찰대학", "중심"],
    historicUrl: "https://bigdata-policing.kr/",
    currentUrl: "https://ssp.network/",
    aliases: [],
    oneWindowPlatformName: "스마트치안",
    catalogUrl: "https://ssp.network/",
    apiUrl: null,
    authentication: "현행 후보 호스트가 잘못된 TLS 인증서를 제공하여 확인 불가",
    decision: "CURRENT_ALIAS_LISTED_BUT_UNREACHABLE",
    expectedMarkers: ["스마트치안", "경찰대학"],
    evidenceUrls: [
      "https://gses.snu.ac.kr/news/notice/news?bbsidx=4792&fileidx=3035&md=down",
    ],
    blocker:
      "2026년 서울대 공식 공고는 ssp.network 경진대회 게시판을 안내하지만 현재 TLS 인증서 호스트명이 불일치하고 One-window 데이터는 0건",
  }),
  platform({
    id: "marine",
    name: "해양수산 빅데이터 플랫폼",
    brochurePage: 59,
    owner: "한국해양수산개발원",
    ownerEvidenceTokens: ["한국해양수산개발원이 중심"],
    historicUrl: "https://bigdata-sea.kr/",
    currentUrl: null,
    aliases: ["https://www.mof.go.kr/"],
    oneWindowPlatformName: "해양수산",
    catalogUrl: null,
    apiUrl: null,
    authentication: "현행 분야 카탈로그 접속점 미확인",
    decision: "CURRENT_ALIAS_LISTED_BUT_UNREACHABLE",
    expectedMarkers: ["해양수산 빅데이터"],
    blocker:
      "One-window 명부는 해양수산부 일반 홈페이지만 제시하고 기존 도메인은 NXDOMAIN이며 메타데이터도 0건",
  }),
  platform({
    id: "infectious-disease",
    name: "감염병 빅데이터 플랫폼",
    brochurePage: 63,
    owner: "한국과학기술연구원·데이터스트림즈",
    ownerEvidenceTokens: ["한국과학기술연구원", "데이터스트림즈가 중심"],
    historicUrl: "https://bigdata-covid.kr/",
    currentUrl: "https://bigdata-covid.kr/",
    aliases: ["https://www.bigdata-covid.kr/"],
    oneWindowPlatformName: "감염병",
    catalogUrl: "https://bigdata-covid.kr/",
    apiUrl: null,
    authentication: "One-window 메타데이터는 비인증, 직접 플랫폼은 연결 시간초과",
    decision: "CURRENT_ALIAS_LISTED_BUT_UNREACHABLE",
    expectedMarkers: ["감염병 빅데이터"],
    blocker:
      "One-window에는 615건이 남아 있으나 기존/current 호스트가 반복 연결 시간초과됨",
  }),
  platform({
    id: "geospatial",
    name: "공간융합 빅데이터 플랫폼",
    brochurePage: 68,
    owner: "한국국토정보공사",
    ownerEvidenceTokens: ["한국국토정보공사(LX)"],
    historicUrl: "https://bigdata-geo.kr/",
    currentUrl: "https://geomarket.kr/user/main.do",
    aliases: ["https://geomarket.kr/"],
    oneWindowPlatformName: "공간융합",
    oneWindowListingName: "공간데이터마켓",
    catalogUrl: "https://geomarket.kr/user/dataset/list.do",
    apiUrl: "https://geomarket.kr/user/data_api_apply/write.do",
    authentication: "카탈로그는 비인증, OPEN API는 신청 필요",
    decision: "HISTORIC_DOMAIN_REPURPOSED_ALIAS_ACTIVE",
    expectedMarkers: ["공간데이터마켓", "open api 신청"],
    blocker:
      "NIA/One-window의 과거 bigdata-geo.kr은 현재 무관한 WordPress 미디어로 재사용되어 반드시 제외해야 함",
  }),
  platform({
    id: "realestate",
    name: "부동산 빅데이터 플랫폼",
    brochurePage: 72,
    owner: "한국부동산원",
    ownerEvidenceTokens: ["부동산 빅데이터 플랫폼 주관기관인 한국부동산원"],
    historicUrl: "https://bigdata-realestate.kr/",
    currentUrl: "https://www.bigdata-realestate.kr/",
    aliases: [],
    oneWindowPlatformName: "부동산",
    catalogUrl: "https://www.bigdata-realestate.kr/rebpp/usr/prd/prdInfoList.do",
    apiUrl: null,
    authentication: "카탈로그는 비인증, 상품 취득은 개별 정책 적용",
    decision: "ACTIVE_CURRENT_DOMAIN",
    expectedMarkers: ["부동산 빅데이터 플랫폼", "데이터 거래소"],
    blocker: "직접 카탈로그의 안정된 전체-ID API가 문서화되어 있지 않음",
  }),
  platform({
    id: "smartfarm",
    name: "스마트팜 빅데이터 플랫폼",
    brochurePage: 75,
    owner: "네이버클라우드",
    ownerEvidenceTokens: ["스마트팜 플랫폼 주관기관인 네이버클라우드"],
    historicUrl: "https://n-farm.kr/",
    currentUrl: "https://www.n-farm.kr/home/",
    aliases: ["https://www-api.n-farm.kr/"],
    oneWindowPlatformName: "스마트팜",
    catalogUrl: "https://www.n-farm.kr/data-product/dataset-list/?category=all",
    apiUrl: "https://www-api.n-farm.kr/",
    authentication: "카탈로그 API는 비인증 조회 가능, 상품 이용은 개별 정책 적용",
    decision: "ACTIVE_CURRENT_DOMAIN",
    expectedMarkers: ["스마트팜 빅데이터 플랫폼", "데이터 상품"],
    blocker: "직접 API의 전체 열거 계약·페이지 상한은 추가 검증 필요",
  }),
  platform({
    id: "coast",
    name: "연안 빅데이터 플랫폼",
    brochurePage: 77,
    owner: "한국해양과학기술원·국립해양조사원·국립수산과학원",
    ownerEvidenceTokens: [
      "한국해양과학기술원",
      "국립해양조사원",
      "국립수산과학원",
    ],
    historicUrl: "https://bigdata-coast.kr/",
    currentUrl: "https://www.bigdata-coast.kr/main.do",
    aliases: [],
    oneWindowPlatformName: "연안",
    catalogUrl: "https://www.bigdata-coast.kr/callMenu.do?menuCd=P2001",
    apiUrl: null,
    authentication: "카탈로그는 비인증, 구매·맞춤데이터는 회원/신청 정책 적용",
    decision: "ACTIVE_CURRENT_DOMAIN",
    expectedMarkers: ["연안 빅데이터 플랫폼", "데이터 상품"],
    blocker: "직접 카탈로그의 안정된 전체-ID API가 문서화되어 있지 않음",
  }),
];

export interface OneWindowPlatformRow {
  platformId: string;
  name: string;
  homepage: string | null;
  owner: string | null;
}

export function parseOneWindowPlatformList(value: unknown): {
  reportedTotal: number;
  rows: OneWindowPlatformRow[];
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("One-window platform response must be an object");
  }
  const record = value as Record<string, unknown>;
  const reportedTotal = Number(record.totalCount);
  if (!Number.isSafeInteger(reportedTotal) || reportedTotal < 0) {
    throw new Error("One-window totalCount is invalid");
  }
  if (!Array.isArray(record.result)) {
    throw new Error("One-window result must be an array");
  }
  const rows = record.result.map((raw, index): OneWindowPlatformRow => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`One-window result[${index}] must be an object`);
    }
    const row = raw as Record<string, unknown>;
    const platformId = String(row.pltfrmNo ?? "").trim();
    const name = String(row.pltfrmNm ?? "").trim();
    if (!/^\d+$/.test(platformId) || !name) {
      throw new Error(`One-window result[${index}] lacks platform ID/name`);
    }
    const homepageValue = String(row.hmpgAddr ?? "").trim();
    const ownerValue = String(row.sthdrNm ?? "").trim();
    return {
      platformId,
      name,
      homepage: homepageValue || null,
      owner: ownerValue || null,
    };
  });
  if (rows.length !== reportedTotal) {
    throw new Error(
      `One-window platform count mismatch: reported=${reportedTotal} rows=${rows.length}`,
    );
  }
  const ids = new Set(rows.map((row) => row.platformId));
  if (ids.size !== rows.length) {
    throw new Error("One-window platform list contains duplicate platform IDs");
  }
  return { reportedTotal, rows };
}

export interface OneWindowDatasetRow {
  elasticId: string;
  datasetId: string;
  platformName: string;
  title: string;
  type: string | null;
  modified: string | null;
  catalogId: string | null;
}

export interface OneWindowDatasetEnumeration {
  reportedTotal: number;
  rows: OneWindowDatasetRow[];
  uniqueDatasetIds: number;
  countDelta: number;
  duplicateDatasetIds: string[];
  datasetIdSha256: string;
}

export function parseOneWindowDatasetSearch(
  value: unknown,
  expectedPlatformName: string,
): OneWindowDatasetEnumeration {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("One-window dataset response must be an object");
  }
  const root = value as Record<string, unknown>;
  const hitsContainer = root.hits;
  if (!hitsContainer || typeof hitsContainer !== "object" || Array.isArray(hitsContainer)) {
    throw new Error("One-window dataset response lacks hits");
  }
  const hitsRecord = hitsContainer as Record<string, unknown>;
  const totalRecord = hitsRecord.total;
  if (!totalRecord || typeof totalRecord !== "object" || Array.isArray(totalRecord)) {
    throw new Error("One-window dataset response lacks exact total");
  }
  const total = totalRecord as Record<string, unknown>;
  if (total.relation !== "eq") {
    throw new Error("One-window dataset total must use exact relation=eq");
  }
  const reportedTotal = Number(total.value);
  if (!Number.isSafeInteger(reportedTotal) || reportedTotal < 0) {
    throw new Error("One-window dataset total is invalid");
  }
  if (!Array.isArray(hitsRecord.hits)) {
    throw new Error("One-window dataset hits must be an array");
  }
  const rows = hitsRecord.hits.map((raw, index): OneWindowDatasetRow => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`One-window hit[${index}] must be an object`);
    }
    const hit = raw as Record<string, unknown>;
    const source = hit._source;
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      throw new Error(`One-window hit[${index}] lacks _source`);
    }
    const item = source as Record<string, unknown>;
    const elasticId = String(hit._id ?? "").trim();
    const datasetId = String(item.dataset_id ?? "").trim();
    const platformName = String(item.plaform_name ?? "").trim();
    const title = String(item.title ?? "").trim();
    if (!elasticId || !datasetId || !title) {
      throw new Error(`One-window hit[${index}] lacks ID/title`);
    }
    if (platformName !== expectedPlatformName) {
      throw new Error(
        `One-window hit[${index}] platform mismatch: ${platformName} != ${expectedPlatformName}`,
      );
    }
    return {
      elasticId,
      datasetId,
      platformName,
      title,
      type: typeof item.type === "string" && item.type.trim() ? item.type.trim() : null,
      modified:
        typeof item.modified === "string" && item.modified.trim()
          ? item.modified.trim()
          : null,
      catalogId:
        typeof item.crtr_gds_no === "string" && item.crtr_gds_no.trim()
          ? item.crtr_gds_no.trim()
          : null,
    };
  });
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.datasetId, (counts.get(row.datasetId) ?? 0) + 1);
  }
  const duplicateDatasetIds = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort((left, right) => left.localeCompare(right, "en", { numeric: true }));
  const ids = [...counts.keys()].sort((left, right) =>
    left.localeCompare(right, "en", { numeric: true }),
  );
  return {
    reportedTotal,
    rows,
    uniqueDatasetIds: ids.length,
    countDelta: rows.length - reportedTotal,
    duplicateDatasetIds,
    datasetIdSha256: createHash("sha256").update(ids.join("\n")).digest("hex"),
  };
}

export interface NfarmDatasetEnumeration {
  reportedTotal: number;
  reportedPages: number;
  rows: Array<{
    datasetId: string;
    title: string;
    dataType: string | null;
    mediaType: string | null;
  }>;
  uniqueDatasetIds: number;
  countDelta: number;
  duplicateDatasetIds: string[];
  datasetIdSha256: string;
}

export function parseNfarmDatasetPage(value: unknown): NfarmDatasetEnumeration {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("N-farm dataset response must be an object");
  }
  const root = value as Record<string, unknown>;
  const reportedTotal = Number(root.totalElements);
  const reportedPages = Number(root.totalPages);
  if (
    !Number.isSafeInteger(reportedTotal) ||
    reportedTotal < 0 ||
    !Number.isSafeInteger(reportedPages) ||
    reportedPages < 0 ||
    !Array.isArray(root.content)
  ) {
    throw new Error("N-farm dataset response has invalid totals/content");
  }
  const rows = root.content.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`N-farm content[${index}] must be an object`);
    }
    const item = raw as Record<string, unknown>;
    const datasetId = String(item.dataSetId ?? "").trim();
    const title = String(item.title ?? "").trim();
    if (!datasetId || !title) {
      throw new Error(`N-farm content[${index}] lacks dataset ID/title`);
    }
    return {
      datasetId,
      title,
      dataType:
        typeof item.dataType === "string" && item.dataType.trim()
          ? item.dataType.trim()
          : null,
      mediaType:
        typeof item.mediaType === "string" && item.mediaType.trim()
          ? item.mediaType.trim()
          : null,
    };
  });
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.datasetId, (counts.get(row.datasetId) ?? 0) + 1);
  }
  const duplicateDatasetIds = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort();
  const ids = [...counts.keys()].sort();
  return {
    reportedTotal,
    reportedPages,
    rows,
    uniqueDatasetIds: ids.length,
    countDelta: rows.length - reportedTotal,
    duplicateDatasetIds,
    datasetIdSha256: createHash("sha256").update(ids.join("\n")).digest("hex"),
  };
}

export interface NiaAuditComparablePlatform {
  id: string;
  decision: NiaPlatformDecision;
  currentUrl: string | null;
  aliases: string[];
  oneWindowReportedTotal: number | null;
  oneWindowDatasetIdSha256: string | null;
}

export function canonicalNiaAuditSignature(
  platforms: NiaAuditComparablePlatform[],
): string {
  const canonical = platforms
    .map((item) => ({
      id: item.id,
      decision: item.decision,
      currentUrl: item.currentUrl,
      aliases: [...new Set(item.aliases)].sort(),
      oneWindowReportedTotal: item.oneWindowReportedTotal,
      oneWindowDatasetIdSha256: item.oneWindowDatasetIdSha256,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function normalizeProbeText(value: string): string {
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function probeMatchesExpectedPlatform(
  body: string,
  markers: string[],
): boolean {
  const normalized = normalizeProbeText(body);
  return markers.some((marker) => normalized.includes(marker.toLowerCase()));
}
