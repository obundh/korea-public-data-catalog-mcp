import type { SourceManifest } from "../types.js";

const HOST = "ecos.bok.or.kr";
const GUIDE = "https://ecos.bok.or.kr/api/";

const rowParameters = [
  {
    name: "start_row",
    location: "path",
    type: "integer",
    required: true,
    description: "1부터 시작하는 조회 시작 행",
    minimum: 1,
    maximum: 1_000_000,
  },
  {
    name: "end_row",
    location: "path",
    type: "integer",
    required: true,
    description: "조회 종료 행",
    minimum: 1,
    maximum: 1_000_000,
  },
] as const;

const statCodeParameter = {
  name: "stat_code",
  location: "path",
  type: "string",
  required: true,
  description: "StatisticTableList에서 확인한 통계표 코드",
  pattern: "^[A-Za-z0-9._-]{1,32}$",
} as const;

const searchBaseParameters = [
  ...rowParameters,
  statCodeParameter,
  {
    name: "cycle",
    location: "path",
    type: "string",
    required: true,
    description: "StatisticItemList에서 확인한 주기 코드",
    pattern: "^[A-Za-z0-9]{1,8}$",
  },
  {
    name: "start_time",
    location: "path",
    type: "string",
    required: true,
    description: "주기에 맞는 조회 시작 시점",
    pattern: "^[0-9]{4,12}$",
  },
  {
    name: "end_time",
    location: "path",
    type: "string",
    required: true,
    description: "주기에 맞는 조회 종료 시점",
    pattern: "^[0-9]{4,12}$",
  },
] as const;

function itemParameter(position: number) {
  return {
    name: `item_code_${position}`,
    location: "path" as const,
    type: "string" as const,
    required: true,
    description: `StatisticItemList에서 확인한 ${position}단계 항목 코드`,
    pattern: "^[A-Za-z0-9._-]{1,64}$",
  };
}

function statisticSearchOperation(dimensionCount: number) {
  const itemParameters = Array.from({ length: dimensionCount }, (_value, index) =>
    itemParameter(index + 1),
  );
  const itemPath = itemParameters
    .map((parameter) => `{${parameter.name}}`)
    .join("/");
  return {
    id: `search_statistics_${dimensionCount}d`,
    title: `${dimensionCount}차원 통계 시계열 조회`,
    description:
      `사용자 ECOS_API_KEY로 ${dimensionCount}개 항목 차원을 지정해 StatisticSearch를 호출합니다.`,
    method: "GET" as const,
    hostname: HOST,
    pathTemplate:
      `/api/StatisticSearch/{ecos_api_key}/json/kr/{start_row}/{end_row}` +
      `/{stat_code}/{cycle}/{start_time}/{end_time}/${itemPath}/`,
    parameters: [...searchBaseParameters, ...itemParameters],
    credentialId: "ecos-api-key",
    risk: "read" as const,
    timeoutMs: 20_000,
    maxResponseBytes: 4 * 1024 * 1024,
    acceptedStatusCodes: [200],
    acceptedContentTypes: ["application/json"],
  };
}

export const ecosManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "ecos",
  displayName: "한국은행 ECOS 소스 MCP",
  status: "experimental",
  owner: "한국은행",
  description:
    "ECOS 공식 통계표·항목 카탈로그를 검색하고 사용자 키로 검증된 StatisticSearch 경로만 호출하는 실험적 소스 MCP",
  officialGuideUrl: GUIDE,
  allowedHosts: [HOST],
  credentials: [
    {
      id: "ecos-api-key",
      envVar: "ECOS_API_KEY",
      injection: {
        location: "path",
        placeholder: "ecos_api_key",
      },
      description:
        "한국은행 ECOS Open API 인증키. 실제 시계열 호출에 사용하며 도구 인자로 받지 않습니다.",
      requiredFor: [
        "search_statistics_1d",
        "search_statistics_2d",
        "search_statistics_3d",
        "search_statistics_4d",
      ],
      approvalRequired: false,
      officialGuideUrl: GUIDE,
    },
  ],
  operations: [
    {
      id: "list_statistical_tables_sample",
      title: "공식 통계표 카탈로그",
      description:
        "ECOS 공식 sample 접근으로 통계표·분류 노드를 10건 단위 조회합니다.",
      method: "GET",
      hostname: HOST,
      pathTemplate:
        "/api/StatisticTableList/sample/json/kr/{start_row}/{end_row}/",
      parameters: [...rowParameters],
      credentialId: null,
      risk: "read",
      timeoutMs: 15_000,
      maxResponseBytes: 512 * 1024,
      acceptedStatusCodes: [200],
      acceptedContentTypes: ["application/json"],
    },
    {
      id: "list_statistical_items_sample",
      title: "공식 통계항목 카탈로그",
      description:
        "ECOS 공식 sample 접근으로 한 통계표의 항목·주기·수록기간을 10건 단위 조회합니다.",
      method: "GET",
      hostname: HOST,
      pathTemplate:
        "/api/StatisticItemList/sample/json/kr/{start_row}/{end_row}/{stat_code}/",
      parameters: [...rowParameters, statCodeParameter],
      credentialId: null,
      risk: "read",
      timeoutMs: 15_000,
      maxResponseBytes: 512 * 1024,
      acceptedStatusCodes: [200],
      acceptedContentTypes: ["application/json"],
    },
    statisticSearchOperation(1),
    statisticSearchOperation(2),
    statisticSearchOperation(3),
    statisticSearchOperation(4),
  ],
  downloadPolicy: {
    optInEnvVar: "ECOS_ALLOW_DOWNLOADS",
    defaultMaxBytes: 1024 * 1024,
    hardMaxBytes: 4 * 1024 * 1024,
  },
};
