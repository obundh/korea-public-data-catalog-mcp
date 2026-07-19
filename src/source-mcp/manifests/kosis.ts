import { createHash } from "node:crypto";

import rawEvidence from "../generated/kosis-source-evidence.json" with { type: "json" };

import type {
  JsonValue,
  OperationParameterManifest,
  SourceManifest,
  SourceOperationManifest,
} from "../types.js";

const HOST = "kosis.kr";
const ORIGIN = `https://${HOST}`;
const GUIDE = "https://kosis.kr/openapi/devGuide/devGuide_0101List.do";
const SEARCH_GUIDE =
  "https://kosis.kr/openapi/devGuide/devGuide_0701List.do";
const DATA_GUIDE = "https://kosis.kr/openapi/devGuide/devGuide_0201List.do";
const EXPECTED_GENERATED_PAYLOAD_SHA256 =
  "5d84106ac5cbdca23d788a702f210022091518c8868cba3af366e11a14dff77d";
const EXPECTED_RUN_REPORT_SHA256 =
  "e0a8038e64d27bde9fcd86efc4db77831187366a65d877f193419cc2ecb73d6e";
const EXPECTED_RAW_ARTIFACT_SHA256 =
  "6da5149ec3b019ce7932c141364d7d2d2d3d1a11ddf4aab8266dde051de60a5f";
const EXPECTED_RAW_GZIP_SHA256 =
  "4ea2164177d6ae1fa0acee4b066c50f396556139d4a77c33874a57fb482554e1";
const EXPECTED_SOURCE_OBSERVATION_AGGREGATE_SHA256 =
  "e55c6ae82d5e44ca2e598a6684d336f607a5dde234873520258476c838f0f43d";

export type KosisCallableOperationId =
  | "list_statistics_tree"
  | "search_statistics_tables";

export interface KosisOperationEvidence {
  operation_id:
    | KosisCallableOperationId
    | "query_statistics_parameterized";
  callable: boolean;
  readiness: string;
  method: "GET";
  origin: string;
  path: string;
  documentation_url: string;
  credential_query_parameter: string;
  fixed_query: Record<string, string>;
  required_query_parameters: string[];
  optional_query_parameters: string[];
  response_fields: string[];
  evidence: {
    official_documentation_verified_at: string;
    authenticated_success_fixture: boolean;
    unauthenticated_missing_key_probe: {
      verified: boolean;
      http_status: number;
      error_code: string;
    };
  };
  constraints?: Record<string, JsonValue>;
  blockers?: string[];
}

export interface KosisObservedTable {
  external_id: string;
  org_id: string;
  table_id: string;
  table_name: string;
  stat_ids: string[];
  provider_code: string;
  provider_name: string;
  source_modified_at: string;
  landing_url: string;
  view_code: string;
  parent_list_id: string;
  payload_sha256: string;
}

export interface KosisSourceEvidenceBundle {
  contract_version: "kosis-source-evidence-v1";
  official_source_id: "kosis";
  official_api_origin: "https://kosis.kr";
  credential_environment_variable: "KOSIS_API_KEY";
  official_contract_verified_at: string;
  official_limits: {
    calls_per_minute: number;
    cells_per_request: number;
  };
  runtime_readiness: {
    list_statistics_tree: string;
    search_statistics_tables: string;
    query_statistics_parameterized: string;
  };
  provenance: {
    run_id: string;
    epoch_id: string;
    collector_version: string;
    parser_version: string;
    run_report_path: string;
    run_report_sha256: string;
    raw_artifact_path: string;
    raw_artifact_sha256: string;
    raw_gzip_sha256: string;
    source_observation_aggregate_sha256: string;
    authenticated_with_environment_key: boolean;
    credential_persisted: boolean;
  };
  coverage: {
    status: "PARTIAL";
    embedded_table_results_complete: boolean;
    nationwide_table_coverage: boolean;
    scope_statement: string;
    official_view_count: number;
    requested_view_count: number;
    official_view_codes: string[];
    requested_view_codes: string[];
    start_parent_id: string;
    root_parent_id_for_full_traversal: string;
    configured_max_branches: number;
    visited_branches: number;
    pending_branches: number;
    table_observation_count: number;
    partial_reasons: string[];
  };
  operations: KosisOperationEvidence[];
  observed_tables: KosisObservedTable[];
  generated_payload_sha256: string;
}

export const kosisEvidence = rawEvidence as unknown as KosisSourceEvidenceBundle;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function payloadHash(bundle: KosisSourceEvidenceBundle): string {
  const { generated_payload_sha256: _generatedHash, ...payload } = bundle;
  return sha256(JSON.stringify(payload));
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

const OFFICIAL_VIEW_CODES = [
  "MT_ZTITLE",
  "MT_OTITLE",
  "MT_GTITLE01",
  "MT_GTITLE02",
  "MT_CHOSUN_TITLE",
  "MT_HANKUK_TITLE",
  "MT_STOP_TITLE",
  "MT_RTITLE",
  "MT_BUKHAN",
  "MT_TM1_TITLE",
  "MT_TM2_TITLE",
  "MT_ETITLE",
] as const;

const fixedMethodParameter: OperationParameterManifest = {
  name: "method",
  location: "query",
  type: "string",
  required: false,
  description:
    "공식 요청 URL의 고정 동작명입니다. 생략하면 adapter가 getList를 주입합니다.",
  enum: ["getList"],
};

const fixedJsonFormatParameter: OperationParameterManifest = {
  name: "format",
  location: "query",
  type: "string",
  required: false,
  description:
    "v1에서 검증한 고정 응답 형식입니다. 생략하면 adapter가 json을 주입합니다.",
  enum: ["json"],
};

const contentParameter: OperationParameterManifest = {
  name: "content",
  location: "query",
  type: "string",
  required: false,
  description: "공식 문서의 선택 헤더 유형.",
  enum: ["html", "json"],
};

const responseContract = {
  credentialId: "kosis-api-key",
  risk: "read" as const,
  timeoutMs: 15_000,
  maxResponseBytes: 2 * 1024 * 1024,
  acceptedStatusCodes: [200],
  // KOSIS는 JSON 본문도 text/html로 응답하는 경우가 있으며, 무인증
  // error-code=10 실측도 text/html;charset=UTF-8이었다.
  acceptedContentTypes: ["application/json", "text/html"],
};

export const kosisOperations: SourceOperationManifest[] = [
  {
    id: "list_statistics_tree",
    title: "KOSIS 통계목록 트리 조회",
    description:
      "사용자 KOSIS_API_KEY로 공식 12개 서비스뷰 중 한 목록 노드의 자식 목록·통계표 메타데이터를 조회합니다. embedded 19건과 달리 이 원격 호출의 범위는 입력한 노드 한 곳입니다.",
    method: "GET",
    hostname: HOST,
    pathTemplate: "/openapi/statisticsList.do",
    parameters: [
      fixedMethodParameter,
      fixedJsonFormatParameter,
      {
        name: "json_vd",
        wireName: "jsonVD",
        location: "query",
        type: "string",
        required: false,
        description:
          "공식 R 예제와 인증 성공 fixture에서 검증한 JSON 직렬화 고정값입니다. 생략하면 adapter가 Y를 주입합니다.",
        enum: ["Y"],
      },
      {
        name: "vw_cd",
        wireName: "vwCd",
        location: "query",
        type: "string",
        required: true,
        description: "공식 KOSIS 서비스뷰 코드.",
        enum: [...OFFICIAL_VIEW_CODES],
      },
      {
        name: "parent_list_id",
        wireName: "parentListId",
        location: "query",
        type: "string",
        required: true,
        description:
          "시작 목록 ID. 빈 문자열은 공식 전체 순회의 루트입니다. 공식 요청표의 parentId 표기와 달리 공식 R 예제 및 인증 성공 fixture가 검증한 parentListId를 전송합니다.",
        pattern: "^[^\\u0000-\\u001F\\u007F]{0,40}$",
      },
      contentParameter,
    ],
    ...responseContract,
  },
  {
    id: "search_statistics_tables",
    title: "KOSIS 통합 통계표 검색",
    description:
      "사용자 KOSIS_API_KEY로 공식 KOSIS 통합검색을 호출합니다. embedded 19건의 부분 snapshot보다 넓은 live 검색이지만 KOSIS 전체 목록을 완전 열거한다는 뜻은 아닙니다.",
    method: "GET",
    hostname: HOST,
    pathTemplate: "/openapi/statisticsSearch.do",
    parameters: [
      fixedMethodParameter,
      fixedJsonFormatParameter,
      {
        name: "search_nm",
        wireName: "searchNm",
        location: "query",
        type: "string",
        required: true,
        description: "통계표 검색어.",
        pattern: "^[^\\u0000-\\u001F\\u007F]{1,200}$",
      },
      {
        name: "org_id",
        wireName: "orgId",
        location: "query",
        type: "string",
        required: false,
        description: "선택 기관코드.",
        pattern: "^[A-Za-z0-9._-]{1,40}$",
      },
      {
        name: "sort",
        location: "query",
        type: "string",
        required: false,
        description: "RANK는 정확도순, DATE는 최신순. 공식 기본값은 RANK입니다.",
        enum: ["RANK", "DATE"],
      },
      {
        name: "start_count",
        wireName: "startCount",
        location: "query",
        type: "integer",
        required: false,
        description: "1부터 시작하는 페이지 번호. 100,000은 로컬 안전 상한입니다.",
        minimum: 1,
        maximum: 100_000,
      },
      {
        name: "result_count",
        wireName: "resultCount",
        location: "query",
        type: "integer",
        required: false,
        description:
          "페이지당 결과 수. 응답 크기와 호출 부하를 제한하기 위한 로컬 안전 상한은 100입니다.",
        minimum: 1,
        maximum: 100,
      },
      contentParameter,
    ],
    ...responseContract,
  },
];

function parameterWireNames(operation: SourceOperationManifest): string[] {
  return operation.parameters
    .map((parameter) => parameter.wireName ?? parameter.name)
    .sort();
}

function validateOperationEvidence(bundle: KosisSourceEvidenceBundle): void {
  const operationsById = new Map(
    bundle.operations.map((operation) => [operation.operation_id, operation]),
  );
  if (
    operationsById.size !== 3 ||
    bundle.operations.length !== 3 ||
    kosisOperations.length !== 2
  ) {
    throw new Error("KOSIS operation evidence cardinality changed");
  }

  const expected: Record<
    KosisCallableOperationId,
    {
      readiness: string;
      path: string;
      guide: string;
      fixed: Record<string, string>;
      required: string[];
      optional: string[];
      responseCount: number;
      authenticatedSuccessFixture: boolean;
    }
  > = {
    list_statistics_tree: {
      readiness: "READY_AUTHENTICATED_PARTIAL_FIXTURE",
      path: "/openapi/statisticsList.do",
      guide: GUIDE,
      fixed: { method: "getList", format: "json", jsonVD: "Y" },
      required: ["apiKey", "vwCd", "parentListId"],
      optional: ["content"],
      responseCount: 10,
      authenticatedSuccessFixture: true,
    },
    search_statistics_tables: {
      readiness: "READY_OFFICIAL_CONTRACT_AUTH_SMOKE",
      path: "/openapi/statisticsSearch.do",
      guide: SEARCH_GUIDE,
      fixed: { method: "getList", format: "json" },
      required: ["apiKey", "searchNm"],
      optional: ["orgId", "sort", "startCount", "resultCount", "content"],
      responseCount: 18,
      authenticatedSuccessFixture: false,
    },
  };

  for (const manifestOperation of kosisOperations) {
    const id = manifestOperation.id as KosisCallableOperationId;
    const contract = operationsById.get(id);
    const contractExpected = expected[id];
    const expectedWireNames = [
      ...Object.keys(contractExpected.fixed),
      ...contractExpected.required.filter((name) => name !== "apiKey"),
      ...contractExpected.optional,
    ].sort();
    if (
      !contract ||
      contract.callable !== true ||
      contract.readiness !== contractExpected.readiness ||
      contract.method !== "GET" ||
      contract.origin !== ORIGIN ||
      contract.path !== contractExpected.path ||
      contract.documentation_url !== contractExpected.guide ||
      contract.credential_query_parameter !== "apiKey" ||
      JSON.stringify(contract.fixed_query) !==
        JSON.stringify(contractExpected.fixed) ||
      !sameValues(contract.required_query_parameters, contractExpected.required) ||
      !sameValues(contract.optional_query_parameters, contractExpected.optional) ||
      contract.response_fields.length !== contractExpected.responseCount ||
      contract.evidence.official_documentation_verified_at !== "2026-07-19" ||
      contract.evidence.authenticated_success_fixture !==
        contractExpected.authenticatedSuccessFixture ||
      contract.evidence.unauthenticated_missing_key_probe.verified !== true ||
      contract.evidence.unauthenticated_missing_key_probe.http_status !== 200 ||
      contract.evidence.unauthenticated_missing_key_probe.error_code !== "10" ||
      JSON.stringify(parameterWireNames(manifestOperation)) !==
        JSON.stringify(expectedWireNames)
    ) {
      throw new Error(`KOSIS callable operation evidence mismatch: ${id}`);
    }
  }

  const blocked = operationsById.get("query_statistics_parameterized");
  if (
    !blocked ||
    blocked.callable !== false ||
    blocked.readiness !==
      "BLOCKED_NO_SUCCESS_FIXTURE_OR_SEALED_DIMENSION_METADATA" ||
    blocked.origin !== ORIGIN ||
    blocked.path !== "/openapi/Param/statisticsParameterData.do" ||
    blocked.documentation_url !== DATA_GUIDE ||
    blocked.evidence.authenticated_success_fixture !== false ||
    blocked.blockers?.length !== 3 ||
    kosisOperations.some(
      (operation) => operation.id === "query_statistics_parameterized",
    )
  ) {
    throw new Error(
      "KOSIS parameterized data query must remain non-callable until its blockers are resolved",
    );
  }
}

function validateObservedTables(bundle: KosisSourceEvidenceBundle): void {
  const identifiers = new Set<string>();
  let previous = "";
  for (const table of bundle.observed_tables) {
    let landing: URL;
    try {
      landing = new URL(table.landing_url);
    } catch {
      throw new Error(`KOSIS table landing URL is invalid: ${table.external_id}`);
    }
    if (
      table.external_id !== `${table.org_id}/${table.table_id}` ||
      table.external_id <= previous ||
      identifiers.has(table.external_id) ||
      !/^[A-Za-z0-9._-]{1,40}$/.test(table.org_id) ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(table.table_id) ||
      table.table_name.trim() === "" ||
      table.stat_ids.length === 0 ||
      new Set(table.stat_ids).size !== table.stat_ids.length ||
      table.provider_code !== table.org_id ||
      table.provider_name.trim() === "" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(table.source_modified_at) ||
      table.view_code !== "MT_ZTITLE" ||
      table.parent_list_id !== "A111" ||
      !/^[0-9a-f]{64}$/.test(table.payload_sha256) ||
      landing.protocol !== "https:" ||
      landing.hostname !== HOST ||
      landing.port !== "" ||
      landing.username !== "" ||
      landing.password !== "" ||
      landing.hash !== "" ||
      landing.pathname !== "/statHtml/statHtml.do" ||
      [...landing.searchParams.keys()].join("\0") !== "orgId\0tblId" ||
      landing.searchParams.get("orgId") !== table.org_id ||
      landing.searchParams.get("tblId") !== table.table_id
    ) {
      throw new Error(`KOSIS observed table invariant failed: ${table.external_id}`);
    }
    identifiers.add(table.external_id);
    previous = table.external_id;
  }
}

function validateEvidence(bundle: KosisSourceEvidenceBundle): void {
  if (
    bundle.contract_version !== "kosis-source-evidence-v1" ||
    bundle.official_source_id !== "kosis" ||
    bundle.official_api_origin !== ORIGIN ||
    bundle.credential_environment_variable !== "KOSIS_API_KEY" ||
    bundle.official_contract_verified_at !== "2026-07-19" ||
    bundle.official_limits.calls_per_minute !== 200 ||
    bundle.official_limits.cells_per_request !== 40_000 ||
    bundle.runtime_readiness.list_statistics_tree !==
      "READY_AUTHENTICATED_PARTIAL_FIXTURE" ||
    bundle.runtime_readiness.search_statistics_tables !==
      "READY_OFFICIAL_CONTRACT_AUTH_SMOKE" ||
    bundle.runtime_readiness.query_statistics_parameterized !==
      "BLOCKED_NO_SUCCESS_FIXTURE_OR_SEALED_DIMENSION_METADATA" ||
    bundle.provenance.run_id !==
      "kosis-statistics-list-full-20260718135148336" ||
    bundle.provenance.epoch_id !== "kr-public-data-2026-07-18" ||
    bundle.provenance.collector_version !==
      "kosis-statistics-list-tree-crawler-v1" ||
    bundle.provenance.parser_version !==
      "kosis-statistics-list-json-parser-v1" ||
    bundle.provenance.run_report_sha256 !== EXPECTED_RUN_REPORT_SHA256 ||
    bundle.provenance.raw_artifact_sha256 !== EXPECTED_RAW_ARTIFACT_SHA256 ||
    bundle.provenance.raw_gzip_sha256 !== EXPECTED_RAW_GZIP_SHA256 ||
    bundle.provenance.source_observation_aggregate_sha256 !==
      EXPECTED_SOURCE_OBSERVATION_AGGREGATE_SHA256 ||
    bundle.provenance.authenticated_with_environment_key !== true ||
    bundle.provenance.credential_persisted !== false ||
    bundle.coverage.status !== "PARTIAL" ||
    bundle.coverage.embedded_table_results_complete !== false ||
    bundle.coverage.nationwide_table_coverage !== false ||
    bundle.coverage.official_view_count !== OFFICIAL_VIEW_CODES.length ||
    bundle.coverage.requested_view_count !== 1 ||
    !sameValues(bundle.coverage.official_view_codes, OFFICIAL_VIEW_CODES) ||
    !sameValues(bundle.coverage.requested_view_codes, ["MT_ZTITLE"]) ||
    bundle.coverage.start_parent_id !== "A111" ||
    bundle.coverage.root_parent_id_for_full_traversal !== "" ||
    bundle.coverage.configured_max_branches !== 1 ||
    bundle.coverage.visited_branches !== 1 ||
    bundle.coverage.pending_branches !== 0 ||
    bundle.coverage.table_observation_count !== 19 ||
    !sameValues(bundle.coverage.partial_reasons, [
      "PARTIAL_VIEW_SCOPE",
      "CUSTOM_START_PARENT_ID",
      "BRANCH_CAP_CONFIGURED",
    ]) ||
    !/not a KOSIS-wide table census/i.test(bundle.coverage.scope_statement) ||
    bundle.observed_tables.length !== 19 ||
    bundle.generated_payload_sha256 !== EXPECTED_GENERATED_PAYLOAD_SHA256 ||
    payloadHash(bundle) !== bundle.generated_payload_sha256
  ) {
    throw new Error(
      "KOSIS generated evidence invariant changed; regenerate twice and re-audit before registering the source MCP",
    );
  }
  validateOperationEvidence(bundle);
  validateObservedTables(bundle);
}

validateEvidence(kosisEvidence);

export const kosisManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "kosis",
  displayName: "국가통계포털 KOSIS 소스 MCP",
  status: "experimental",
  owner: "국가데이터처",
  description:
    "KOSIS 공식 통계목록·통합검색 계약만 사용자 키로 호출하고, 로컬 탐색은 MT_ZTITLE/A111에서 관측한 19개 부분 fixture임을 명시하는 실험적 소스 MCP. KOSIS 전체 목록 또는 수치 데이터 완전 지원을 주장하지 않습니다.",
  officialGuideUrl: GUIDE,
  allowedHosts: [HOST],
  credentials: [
    {
      id: "kosis-api-key",
      envVar: "KOSIS_API_KEY",
      injection: { location: "query", wireName: "apiKey" },
      description:
        "KOSIS 공유서비스에서 발급받은 사용자 인증키. 도구 인자가 아니라 실행 프로세스 환경변수에서만 읽고 query apiKey로 주입하며 결과에는 반환하지 않습니다.",
      requiredFor: kosisOperations.map((operation) => operation.id),
      approvalRequired: false,
      officialGuideUrl: GUIDE,
    },
  ],
  operations: kosisOperations,
  downloadPolicy: {
    optInEnvVar: "KOSIS_ALLOW_DOWNLOADS",
    defaultMaxBytes: 1024 * 1024,
    hardMaxBytes: 2 * 1024 * 1024,
  },
};
