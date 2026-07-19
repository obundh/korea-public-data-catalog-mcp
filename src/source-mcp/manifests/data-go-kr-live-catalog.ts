import type {
  OperationParameterManifest,
  SourceManifest,
  SourceOperationManifest,
} from "../types.js";

const HOST = "www.data.go.kr";
const LIST_PATH = "/tcs/dss/selectDataSetList.do";
const GUIDE = `https://${HOST}${LIST_PATH}`;
const MAX_HTML_BYTES = 2 * 1024 * 1024;

const datasetIdParameter: OperationParameterManifest = {
  name: "dataset_id",
  location: "path",
  type: "string",
  required: true,
  description: "공공데이터포털 목록이 제공한 안전한 영문·숫자 목록키",
  pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
};

const landingOperations: SourceOperationManifest[] = [
  ["get_file_landing", "파일데이터 상세", "fileData.do"],
  ["get_api_landing", "오픈API 상세", "openapi.do"],
  ["get_standard_landing", "표준데이터 상세", "standard.do"],
  ["get_linked_landing", "연계데이터 상세", "linkedData.do"],
].map(([id, title, suffix]) => ({
  id: id!,
  title: title!,
  description:
    `공식 공공데이터포털 ${title} landing page를 고정 경로에서 읽습니다. ` +
    "원천 데이터 API를 대신 호출하지 않습니다.",
  method: "GET" as const,
  hostname: HOST,
  pathTemplate: `/data/{dataset_id}/${suffix}`,
  parameters: [datasetIdParameter],
  credentialId: null,
  risk: "read" as const,
  timeoutMs: 20_000,
  maxResponseBytes: MAX_HTML_BYTES,
  acceptedStatusCodes: [200],
  acceptedContentTypes: ["text/html"],
}));

export const dataGoKrLiveCatalogOperations: SourceOperationManifest[] = [
  {
    id: "list_catalog_page",
    title: "공공데이터포털 유형별 목록 페이지",
    description:
      "FILE·API·STD·LINKED 중 한 유형을 공식 수정일 정렬로 50행씩 검색합니다. 허용 쿼리 5개는 manifest에 고정됩니다.",
    method: "GET",
    hostname: HOST,
    pathTemplate: LIST_PATH,
    parameters: [
      {
        name: "d_type",
        wireName: "dType",
        location: "query",
        type: "string",
        required: true,
        description: "공식 목록 유형",
        enum: ["FILE", "API", "STD", "LINKED"],
      },
      {
        name: "keyword",
        location: "query",
        type: "string",
        required: true,
        description: "공식 포털 검색어. 빈 문자열은 전체 목록입니다.",
        pattern: "^[^\\u0000-\\u001F\\u007F]{0,200}$",
      },
      {
        name: "sort",
        location: "query",
        type: "string",
        required: true,
        description: "공식 수정일 정렬값",
        enum: ["updtDt"],
      },
      {
        name: "per_page",
        wireName: "perPage",
        location: "query",
        type: "integer",
        required: true,
        description: "adapter가 고정하는 bounded 페이지 크기",
        enum: [50],
      },
      {
        name: "current_page",
        wireName: "currentPage",
        location: "query",
        type: "integer",
        required: true,
        description: "1부터 시작하는 공식 페이지 번호",
        minimum: 1,
        maximum: 200_000,
      },
    ],
    credentialId: null,
    risk: "read",
    timeoutMs: 20_000,
    maxResponseBytes: MAX_HTML_BYTES,
    acceptedStatusCodes: [200],
    acceptedContentTypes: ["text/html"],
  },
  ...landingOperations,
];

export const dataGoKrLiveCatalogManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "data-go-kr-live-catalog",
  displayName: "공공데이터포털 실시간 카탈로그 소스 MCP",
  status: "experimental",
  owner: "행정안전부·한국지능정보사회진흥원",
  description:
    "공공데이터포털의 FILE·API·STD·LINKED 공개 목록을 키 없이 검색하고 공식 landing page를 검증하는 카탈로그 전용 MCP. 실제 원천 API 호출을 대행하지 않습니다.",
  officialGuideUrl: GUIDE,
  allowedHosts: [HOST],
  credentials: [],
  operations: dataGoKrLiveCatalogOperations,
  downloadPolicy: {
    optInEnvVar: "DATA_GO_KR_ALLOW_DOWNLOADS",
    defaultMaxBytes: MAX_HTML_BYTES,
    hardMaxBytes: MAX_HTML_BYTES,
  },
};
