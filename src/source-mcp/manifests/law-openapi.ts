import { createHash } from "node:crypto";

import rawEvidence from "../generated/law-openapi-source-evidence.json" with { type: "json" };

import type {
  OperationParameterManifest,
  SourceManifest,
  SourceOperationManifest,
} from "../types.js";

const HOST = "www.law.go.kr";
const GUIDE =
  "https://open.law.go.kr/LSO/openApi/guideResult.do?htmlName=lsNwListGuide";
const CREDENTIAL_GUIDE =
  "https://open.law.go.kr/LSO/usr/usrOcInfoMod.do";
const EXPECTED_GENERATED_PAYLOAD_SHA256 =
  "392f636400ed90a20c22c10f2a0a2684509b9db3d7ce026c4a12fd2b9ae527a8";
const EXPECTED_CATALOG_SHA256 =
  "b04e5f7e022a706707850aef277d7bb8ee2c1eb14385ea51c87962645d15b3c3";
const EXPECTED_GUIDE_SHA256 =
  "3cd0556a0cb0a78d56212b50082e05967648f38cc43c641d007dbd3df1a77c55";
const EXPECTED_SAMPLE_SHA256 =
  "695a1db99b7618d0c6662f57f9257daff262a2aec1eb87aed5a247c43cdc9e2a";

export type LawOpenApiCallableOperationId =
  "search_current_laws_by_name";

export interface LawOpenApiGuideEntry {
  dataset_id: "guide:lsNwListGuide";
  html_name: "lsNwListGuide";
  title: string;
  heading: string;
  catalog_position: number;
  catalog_group: string;
  catalog_classification: string;
  catalog_column: "LEFT";
  guide_url: string;
  request_url: string;
  target: "law";
  endpoint_kind: "SEARCH";
  supported_operation_id: LawOpenApiCallableOperationId;
  request_parameters_verbatim: Array<{
    name: string;
    value: string;
    description: string;
    required: boolean;
  }>;
  official_response_fields_verbatim: Array<{
    name: string;
    value: string;
    description: string;
  }>;
  observed_json_envelope_fields: string[];
  observed_json_row_fields: string[];
  response_field_normalization_status:
    "RAW_ONLY_GUIDE_AND_FIXTURE_DIFFER";
  raw_guide_sha256: string;
}

interface LawOpenApiSourceEvidenceBundle {
  contract_version: "law-openapi-source-evidence-v1";
  official_source_id: "law-openapi";
  official_api_origin: "https://www.law.go.kr";
  official_guide_origin: "https://open.law.go.kr";
  credential_environment_variable: "LAW_OPEN_API_OC";
  official_contract_verified_at: string;
  runtime_readiness: Record<LawOpenApiCallableOperationId, string>;
  provenance: {
    run_id: string;
    epoch_id: string;
    collector_version: string;
    parser_version: string;
    report_path: string;
    report_sha256: string;
    catalog_artifact_path: string;
    catalog_artifact_sha256: string;
    catalog_gzip_sha256: string;
    guide_artifact_path: string;
    guide_artifact_sha256: string;
    guide_gzip_sha256: string;
    sample_artifact_path: string;
    sample_artifact_sha256: string;
    sample_gzip_sha256: string;
    credential_mode: "OFFICIAL_SAMPLE";
    user_credential_success_fixture: false;
    credential_persisted: false;
  };
  coverage: {
    status: "PARTIAL";
    embedded_guide_entry_count: 1;
    observed_catalog_reported_count: 191;
    observed_catalog_dom_guide_document_count: 195;
    observed_catalog_unique_html_name_count: 195;
    all_guide_documents_or_schema_variants_claimed: false;
    normalized_response_schema_claimed: false;
    scope_statement: string;
    partial_reasons: string[];
  };
  operations: Array<{
    operation_id: LawOpenApiCallableOperationId;
    callable: true;
    readiness: string;
    method: "GET";
    origin: "https://www.law.go.kr";
    path: "/DRF/lawSearch.do";
    documentation_url: string;
    credential_query_parameter: "OC";
    fixed_query: { target: "law"; type: "JSON"; search: "1" };
    required_query_parameters: string[];
    optional_query_parameters: string[];
    constraints: {
      query_non_blank: boolean;
      query_max_characters_local_safety_limit: number;
      display_minimum: number;
      display_maximum: number;
      page_minimum: number;
      page_maximum_local_safety_limit: number;
      current_law_target_only: boolean;
      body_search_supported: boolean;
      raw_json_passthrough_only: boolean;
      normalized_law_row_schema: boolean;
    };
    evidence: {
      official_documentation_verified_at: string;
      official_sample_success_fixture: boolean;
      user_credential_success_fixture: boolean;
      sample: {
        http_status: number;
        content_type: string;
        result_code: string;
        result_message: string;
        target: string;
        page: number;
        returned_rows: number;
        reported_total: number;
        observed_envelope_fields: string[];
        observed_row_fields: string[];
      };
    };
  }>;
  guide_entries: LawOpenApiGuideEntry[];
  generated_payload_sha256: string;
}

export const lawOpenApiEvidence =
  rawEvidence as unknown as LawOpenApiSourceEvidenceBundle;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function payloadHash(bundle: LawOpenApiSourceEvidenceBundle): string {
  const { generated_payload_sha256: _generatedHash, ...payload } = bundle;
  return sha256(JSON.stringify(payload));
}

function exact(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`LAW OPEN API evidence invariant changed: ${label}`);
  }
}

function validateEvidence(bundle: LawOpenApiSourceEvidenceBundle): void {
  exact(bundle.contract_version, "law-openapi-source-evidence-v1", "version");
  exact(bundle.official_source_id, "law-openapi", "source id");
  exact(bundle.official_api_origin, "https://www.law.go.kr", "API origin");
  exact(
    bundle.credential_environment_variable,
    "LAW_OPEN_API_OC",
    "credential env",
  );
  exact(
    bundle.generated_payload_sha256,
    EXPECTED_GENERATED_PAYLOAD_SHA256,
    "payload hash",
  );
  exact(payloadHash(bundle), EXPECTED_GENERATED_PAYLOAD_SHA256, "content hash");
  exact(
    bundle.provenance.catalog_artifact_sha256,
    EXPECTED_CATALOG_SHA256,
    "catalog hash",
  );
  exact(
    bundle.provenance.guide_artifact_sha256,
    EXPECTED_GUIDE_SHA256,
    "guide hash",
  );
  exact(
    bundle.provenance.sample_artifact_sha256,
    EXPECTED_SAMPLE_SHA256,
    "sample hash",
  );
  exact(
    {
      status: bundle.coverage.status,
      embedded: bundle.coverage.embedded_guide_entry_count,
      reported: bundle.coverage.observed_catalog_reported_count,
      dom: bundle.coverage.observed_catalog_dom_guide_document_count,
      unique: bundle.coverage.observed_catalog_unique_html_name_count,
      allClaimed:
        bundle.coverage.all_guide_documents_or_schema_variants_claimed,
      normalized: bundle.coverage.normalized_response_schema_claimed,
    },
    {
      status: "PARTIAL",
      embedded: 1,
      reported: 191,
      dom: 195,
      unique: 195,
      allClaimed: false,
      normalized: false,
    },
    "coverage",
  );
  exact(bundle.operations.length, 1, "operation count");
  const operation = bundle.operations[0];
  if (!operation) throw new Error("LAW OPEN API operation evidence is missing");
  exact(
    {
      id: operation.operation_id,
      callable: operation.callable,
      method: operation.method,
      origin: operation.origin,
      path: operation.path,
      credential: operation.credential_query_parameter,
      fixed: operation.fixed_query,
      required: operation.required_query_parameters,
      optional: operation.optional_query_parameters,
    },
    {
      id: "search_current_laws_by_name",
      callable: true,
      method: "GET",
      origin: "https://www.law.go.kr",
      path: "/DRF/lawSearch.do",
      credential: "OC",
      fixed: { target: "law", type: "JSON", search: "1" },
      required: ["OC", "query"],
      optional: ["display", "page"],
    },
    "callable operation",
  );
  exact(operation.constraints.raw_json_passthrough_only, true, "raw response");
  exact(operation.constraints.normalized_law_row_schema, false, "normalization");
  exact(operation.evidence.official_sample_success_fixture, true, "sample success");
  exact(operation.evidence.user_credential_success_fixture, false, "user-key fixture");
  exact(bundle.guide_entries.length, 1, "guide entry count");
  const guide = bundle.guide_entries[0];
  if (!guide) throw new Error("LAW OPEN API guide evidence is missing");
  exact(guide.dataset_id, "guide:lsNwListGuide", "guide dataset id");
  exact(guide.target, "law", "guide target");
  exact(
    guide.response_field_normalization_status,
    "RAW_ONLY_GUIDE_AND_FIXTURE_DIFFER",
    "response field status",
  );
  exact(
    guide.official_response_fields_verbatim.filter(
      (field) => field.name === "공포번호",
    ).length,
    2,
    "duplicate official response label",
  );
  if (
    JSON.stringify(bundle).includes("OC=test") ||
    bundle.provenance.credential_persisted
  ) {
    throw new Error("LAW OPEN API generated evidence contains a credential");
  }
}

validateEvidence(lawOpenApiEvidence);

const fixedTargetParameter: OperationParameterManifest = {
  name: "target",
  location: "query",
  type: "string",
  required: false,
  description:
    "v1에서 검증한 현행법령(공포일) 목록 대상입니다. 생략하면 adapter가 law를 주입합니다.",
  enum: ["law"],
};

const fixedTypeParameter: OperationParameterManifest = {
  name: "type",
  location: "query",
  type: "string",
  required: false,
  description:
    "v1의 검증된 raw JSON 응답 형식입니다. 생략하면 adapter가 JSON을 주입합니다.",
  enum: ["JSON"],
};

const fixedSearchParameter: OperationParameterManifest = {
  name: "search",
  location: "query",
  type: "integer",
  required: false,
  description:
    "법령명 검색만 허용하는 고정 검색범위입니다. 본문검색 search=2는 v1에서 지원하지 않습니다.",
  enum: [1],
};

export const lawOpenApiOperations: SourceOperationManifest[] = [
  {
    id: "search_current_laws_by_name",
    title: "현행법령(공포일) 법령명 검색",
    description:
      "사용자 LAW_OPEN_API_OC로 국가법령정보센터의 target=law 현행법령 목록을 법령명으로 검색하고 검증된 upstream JSON을 정규화하지 않은 채 반환합니다.",
    method: "GET",
    hostname: HOST,
    pathTemplate: "/DRF/lawSearch.do",
    parameters: [
      fixedTargetParameter,
      fixedTypeParameter,
      fixedSearchParameter,
      {
        name: "query",
        location: "query",
        type: "string",
        required: true,
        description: "검색할 비어 있지 않은 법령명 문자열.",
        pattern: "^[^\\u0000-\\u001F\\u007F]{1,200}$",
      },
      {
        name: "display",
        location: "query",
        type: "integer",
        required: false,
        description: "페이지당 결과 수. 공식 최댓값은 100입니다.",
        minimum: 1,
        maximum: 100,
      },
      {
        name: "page",
        location: "query",
        type: "integer",
        required: false,
        description: "1부터 시작하는 결과 페이지. 100,000은 로컬 안전 상한입니다.",
        minimum: 1,
        maximum: 100_000,
      },
    ],
    credentialId: "law-open-api-oc",
    risk: "read",
    timeoutMs: 15_000,
    maxResponseBytes: 2 * 1024 * 1024,
    acceptedStatusCodes: [200],
    acceptedContentTypes: ["application/json"],
  },
];

export const lawOpenApiManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "law-openapi",
  displayName: "국가법령정보센터 Open API 소스 MCP",
  status: "experimental",
  owner: "법제처",
  description:
    "hash-sealed lsNwListGuide 한 건을 키 없이 탐색하고 사용자 OC로 현행법령(공포일) 법령명 검색 한 operation만 raw JSON으로 호출하는 실험적 소스 MCP. 191/195 가이드 전체 또는 정규화된 법령 응답 스키마를 주장하지 않습니다.",
  officialGuideUrl: GUIDE,
  allowedHosts: [HOST],
  credentials: [
    {
      id: "law-open-api-oc",
      envVar: "LAW_OPEN_API_OC",
      injection: { location: "query", wireName: "OC" },
      description:
        "국가법령정보 공동활용에서 사용자가 발급·관리하는 OC. 도구 인자가 아니라 실행 프로세스 환경변수에서만 읽고 고정 OC 쿼리에 주입하며 결과에는 반환하지 않습니다.",
      requiredFor: ["search_current_laws_by_name"],
      approvalRequired: false,
      officialGuideUrl: CREDENTIAL_GUIDE,
    },
  ],
  operations: lawOpenApiOperations,
  downloadPolicy: {
    optInEnvVar: "LAW_OPEN_API_ALLOW_DOWNLOADS",
    defaultMaxBytes: 1024 * 1024,
    hardMaxBytes: 2 * 1024 * 1024,
  },
};
