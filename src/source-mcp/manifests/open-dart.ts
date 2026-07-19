import rawContracts from "../generated/open-dart-contracts.json" with { type: "json" };

import type {
  OperationParameterManifest,
  SourceManifest,
  SourceOperationManifest,
} from "../types.js";

const HOST = "opendart.fss.or.kr";
const GUIDE = "https://opendart.fss.or.kr/guide/main.do";
const EXPECTED_CONTRACT_HASH =
  "ce6607bf653ca6051f5600f3a7ba050466d66bbff43c66d65e06b5acd570a56b";

export interface OpenDartFieldContract {
  key: string;
  name: string;
  type: string | null;
  required: "Y" | "N" | null;
  description: string;
}

export interface OpenDartEndpointContract {
  method: "GET";
  path: string;
  format: "JSON" | "XML" | "ZIP";
  output_format: string;
}

export interface OpenDartOperationContract {
  api_id: string;
  title: string;
  description: string;
  group_code: string;
  group_name: string;
  guide_url: string;
  request_fields: OpenDartFieldContract[];
  response_fields: OpenDartFieldContract[];
  endpoints: OpenDartEndpointContract[];
}

interface OpenDartContractBundle {
  contract_version: string;
  official_source_id: string;
  official_guide_url: string;
  operation_count: number;
  endpoint_count: number;
  endpoint_format_counts: {
    JSON: number;
    XML: number;
    ZIP: number;
  };
  contract_sha256: string;
  operations: OpenDartOperationContract[];
}

export const openDartContracts = rawContracts as OpenDartContractBundle;

if (
  openDartContracts.contract_version !== "open-dart-source-contracts-v1" ||
  openDartContracts.official_source_id !== "open-dart" ||
  openDartContracts.official_guide_url !== GUIDE ||
  openDartContracts.operation_count !== 85 ||
  openDartContracts.endpoint_count !== 167 ||
  openDartContracts.endpoint_format_counts.JSON !== 82 ||
  openDartContracts.endpoint_format_counts.XML !== 82 ||
  openDartContracts.endpoint_format_counts.ZIP !== 3 ||
  openDartContracts.contract_sha256 !== EXPECTED_CONTRACT_HASH ||
  openDartContracts.operations.length !== openDartContracts.operation_count
) {
  throw new Error(
    "Open DART generated contract invariant failed; regenerate and re-audit the official guide before registering the source MCP.",
  );
}

const REPORT_CODES = ["11011", "11012", "11013", "11014"] as const;

function parameterFor(
  field: OpenDartFieldContract,
): OperationParameterManifest {
  const common = {
    name: field.key,
    wireName: field.key,
    location: "query" as const,
    required: field.required === "Y",
    description: `${field.name}: ${field.description || field.type || "공식 Open DART 요청 인자"}`,
  };
  switch (field.key) {
    case "page_no":
      return {
        ...common,
        type: "integer",
        minimum: 1,
        maximum: 100_000,
      };
    case "page_count":
      return {
        ...common,
        type: "integer",
        minimum: 1,
        maximum: 100,
      };
    case "corp_code":
      return {
        ...common,
        type: "string",
        pattern: "^[0-9]{8}(?:,[0-9]{8}){0,99}$",
      };
    case "bgn_de":
    case "end_de":
      return { ...common, type: "string", pattern: "^[0-9]{8}$" };
    case "bsns_year":
      return { ...common, type: "string", pattern: "^[0-9]{4}$" };
    case "rcept_no":
      return { ...common, type: "string", pattern: "^[0-9]{14}$" };
    case "last_reprt_at":
      return { ...common, type: "string", enum: ["Y", "N"] };
    case "pblntf_ty":
      return {
        ...common,
        type: "string",
        enum: ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"],
      };
    case "pblntf_detail_ty":
      return { ...common, type: "string", pattern: "^[A-J][0-9]{3}$" };
    case "corp_cls":
      return { ...common, type: "string", enum: ["Y", "K", "N", "E"] };
    case "sort":
      return { ...common, type: "string", enum: ["date", "crp", "rpt"] };
    case "sort_mth":
      return { ...common, type: "string", enum: ["asc", "desc"] };
    case "reprt_code":
      return { ...common, type: "string", enum: [...REPORT_CODES] };
    case "fs_div":
      return { ...common, type: "string", enum: ["OFS", "CFS"] };
    case "idx_cl_code":
      return {
        ...common,
        type: "string",
        enum: ["M210000", "M220000", "M230000", "M240000"],
      };
    case "sj_div":
      return { ...common, type: "string", pattern: "^[A-Z0-9]{2,5}$" };
    default:
      return {
        ...common,
        type: "string",
        pattern: "^[A-Za-z0-9._,-]{1,100}$",
      };
  }
}

export function openDartOperationId(
  apiId: string,
  format: OpenDartEndpointContract["format"],
): string {
  return `api_${apiId}_${format.toLowerCase()}`;
}

function acceptedContentTypes(
  format: OpenDartEndpointContract["format"],
): string[] {
  if (format === "JSON") return ["application/json"];
  if (format === "XML") return ["application/xml", "text/xml"];
  return [
    "application/zip",
    "application/x-zip-compressed",
    "application/x-msdownload",
    "application/octet-stream",
    "application/xml",
    "text/xml",
  ];
}

export const openDartOperations: SourceOperationManifest[] =
  openDartContracts.operations.flatMap((contract) =>
    contract.endpoints.map((endpoint) => ({
      id: openDartOperationId(contract.api_id, endpoint.format),
      title: `${contract.title} (${endpoint.format})`,
      description:
        `${contract.group_name} > ${contract.title}. ` +
        `${contract.description} 공식 apiId=${contract.api_id}.`,
      method: "GET" as const,
      hostname: HOST,
      pathTemplate: endpoint.path,
      parameters: contract.request_fields.map(parameterFor),
      credentialId: "dart-api-key",
      risk: endpoint.format === "ZIP" ? ("download" as const) : ("read" as const),
      timeoutMs: 30_000,
      maxResponseBytes: 16 * 1024 * 1024,
      acceptedStatusCodes: [200],
      acceptedContentTypes: acceptedContentTypes(endpoint.format),
    })),
  );

if (
  openDartOperations.length !== openDartContracts.endpoint_count ||
  new Set(openDartOperations.map((operation) => operation.id)).size !==
    openDartOperations.length
) {
  throw new Error("Open DART operation manifest does not exactly cover generated endpoints");
}

export const openDartManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "open-dart",
  displayName: "금융감독원 Open DART 소스 MCP",
  status: "experimental",
  owner: "금융감독원",
  description:
    "Open DART 공식 개발가이드 85개 기능과 167개 JSON·XML·ZIP 접근점을 빠짐없이 검색하고 사용자 키로 고정 호출하는 실험적 소스 MCP",
  officialGuideUrl: GUIDE,
  allowedHosts: [HOST],
  credentials: [
    {
      id: "dart-api-key",
      envVar: "DART_API_KEY",
      injection: { location: "query", wireName: "crtfc_key" },
      description:
        "Open DART에서 발급받은 40자리 인증키. 도구 인자가 아니라 실행 프로세스 환경변수에서만 읽습니다.",
      requiredFor: openDartOperations.map((operation) => operation.id),
      approvalRequired: false,
      officialGuideUrl: GUIDE,
    },
  ],
  operations: openDartOperations,
  downloadPolicy: {
    optInEnvVar: "DART_ALLOW_DOWNLOADS",
    defaultMaxBytes: 8 * 1024 * 1024,
    hardMaxBytes: 16 * 1024 * 1024,
  },
};
