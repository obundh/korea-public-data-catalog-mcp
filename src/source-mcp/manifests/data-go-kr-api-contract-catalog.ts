import { createHash } from "node:crypto";

import rawRuntimeSeal from "../generated/data-go-kr-api-contract-catalog-runtime-seal.json" with { type: "json" };

import type { StreamableJsonlProjectionSeal } from "../streaming-jsonl.js";
import type { SourceManifest } from "../types.js";

const PORTAL_HOST = "www.data.go.kr";
const PORTAL_ORIGIN = `https://${PORTAL_HOST}`;
const GUIDE_URL =
  `${PORTAL_ORIGIN}/ugs/selectPublicDataUseGuideView.do`;
const EXPECTED_GENERATED_PAYLOAD_SHA256 =
  "198e2c0807531093cb6749314a859eb415dd2a6ccfbfaf3c84b932bfee9d761f";
const EXPECTED_PROJECTION_SHA256 =
  "08c6a5ffdc54e5c0abda00b4175c75ebcf9710d91b1aa0537afcdb7e2ea7f27f";
const EXPECTED_PARENT_IDENTITY_SHA256 =
  "555ca3d1bccd0179dd0f6b7bda64981ec218236dfc9e25a5adf39ff0cd7eb96d";
const EXPECTED_OPERATION_IDENTITY_SHA256 =
  "f62594d839940867035e43231d4f1d5042a5ba54de4d7a1de03efc799e78cc68";

export const dataGoApiContractParentKinds = [
  "CONTRACT",
  "LINK",
  "BLOCKER",
] as const;
export type DataGoApiContractParentKind =
  (typeof dataGoApiContractParentKinds)[number];

export const dataGoApiContractModes = [
  "LEGACY_OPERATION_FRAGMENTS",
  "INLINE_SWAGGER",
  "EXTERNAL_SWAGGER",
] as const;
export type DataGoApiContractMode =
  (typeof dataGoApiContractModes)[number];
export type DataGoApiContractDiscoveredMode =
  | DataGoApiContractMode
  | "UNKNOWN";

export const dataGoApiContractCatalogBlockerCodes = [
  "CATALOG_ONLY_NO_REMOTE_OPERATIONS",
  "CONVERGED_REPEATED_PARTIAL_NOT_NATIONWIDE_COMPLETE",
  "BLOCKING_UPSTREAM_RECORDS_151",
  "OPERATION_CONTRACTS_NOT_ALL_COMPLETE",
] as const;

export interface DataGoApiContractAuthenticationVariable {
  name: string;
  location: string | null;
  required: boolean;
  scheme_type: string | null;
}

export interface DataGoApiContractOperationSummary {
  source_operation_external_id: string;
  source_operation_id: string | null;
  source_operation_sequence: string | null;
  title: string;
  description: string;
  contract_mode: DataGoApiContractMode;
  method: string | null;
  path: string | null;
  spec_version: string | null;
  protocols: string[];
  produces: string[];
  response_status_codes: string[];
  authentication_required: boolean;
  authentication_variables: DataGoApiContractAuthenticationVariable[];
  request_field_availability: string | null;
  request_field_count: number;
  request_field_names: string[];
  required_request_field_names: string[];
  response_field_availability: string | null;
  response_field_count: number;
  response_field_names: string[];
  contract_complete: boolean;
  api_contract_terminal: boolean;
  deprecated: boolean;
  preservation_mode:
    | "PARTIAL_API_EVIDENCE"
    | "DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION"
    | null;
  strict_normalization_error_present: boolean;
  source_contract_sha256: string | null;
  payload_sha256: string;
  observation_sha256: string;
  callable: false;
  runtime_operation_id: null;
}

export interface DataGoApiContractCatalogDataset {
  schema_version: "data-go-kr-api-contract-catalog-dataset-v1";
  dataset_id: string;
  api_id: string;
  parent_kind: DataGoApiContractParentKind;
  title: string;
  description: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  api_type: string | null;
  contract_mode: DataGoApiContractMode | "LINK" | null;
  discovered_mode: DataGoApiContractDiscoveredMode | null;
  terminal_state: boolean;
  public_data_detail_pk: string | null;
  source_parent_external_id: string;
  parent_payload_sha256: string;
  parent_observation_sha256: string;
  declared_operation_count: number;
  attached_operation_count: number;
  blocker: {
    state: "UPSTREAM_MISSING";
    reason: string;
    blocking_for_complete: true;
    page_http_status: number | null;
  } | null;
  link: {
    official_outbound_url: string;
    protocols: string[];
  } | null;
  operation_schema_summaries: DataGoApiContractOperationSummary[];
  callable: false;
  operation_id: null;
  runtime_policy_ref: "runtime_policy";
}

export interface DataGoApiContractCatalogRuntimeSeal {
  contract_version: "streamable-static-catalog-seal-v1";
  source_contract_version: "data-go-kr-api-contract-catalog-v1";
  official_source_id: "data-go-kr-api-contracts";
  audit_source_id: "data-go-kr-api-contracts";
  official_portal_origin: "https://www.data.go.kr";
  official_guide_url: typeof GUIDE_URL;
  convergence: {
    verdict: "CONVERGED";
    convergence_scope: "REPEATED_FULL_PARTIAL_ARTIFACT_STABILITY";
    nationwide_complete: false;
    immutable_run_artifacts_only: true;
    mutable_database_read: false;
    report_path: string;
    report_file_sha256: string;
    report_schema_version: "data-go-kr-api-contract-convergence-verdict-v3";
    generated_at: string;
    selected_runs: Array<{
      run_id: string;
      status: "PARTIAL";
      receipt_path: string;
      receipt_file_sha256: string;
      receipt_canonical_body_sha256: string;
      artifact_set_sha256: string;
      report_sha256: string;
      retained_observation_count: number;
      retained_payload_aggregate_sha256: string;
      retained_observation_aggregate_sha256: string;
    }>;
    partial_reasons: string[];
    scope_statement: string;
  };
  audit_portable: {
    path: string;
    schema_version: "data-go-kr-portable-api-contract-observation-v1";
    sha256: string;
    byte_length: number;
    observation_count: number;
    payload_aggregate_sha256: string;
    observation_aggregate_sha256: string;
    max_record_byte_length: number;
    record_type_counts: Record<string, number>;
  };
  coverage: {
    api_count: number;
    parent_kind_counts: Record<DataGoApiContractParentKind, number>;
    terminal_api_count: number;
    blocker_count: number;
    blockers_with_attached_operations: number;
    operation_count: number;
    declared_contract_operation_count: number;
    blocker_attached_operation_count: number;
    discovered_operation_count: number;
    parsed_operation_count: number;
    complete_operation_count: number;
    incomplete_operation_count: number;
    operation_terminal_count: number;
    operation_nonterminal_count: number;
    operation_preservation_mode_counts: {
      NONE: number;
      PARTIAL_API_EVIDENCE: number;
      DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION: number;
    };
    strict_normalization_error_operation_count: number;
    contract_mode_counts: Record<DataGoApiContractMode, number>;
    operation_mode_counts: Record<DataGoApiContractMode, number>;
  };
  runtime_policy: {
    catalog_only: true;
    operations: [];
    credentials: [];
    all_api_datasets_callable: false;
    all_operation_summaries_callable: false;
    network_used_for_local_catalog_tools: false;
    unknown_operation_rejected_before_network: true;
    blocker_codes: string[];
    blocker_statement: string;
  };
  projection: StreamableJsonlProjectionSeal & {
    schema_version: "data-go-kr-api-contract-catalog-dataset-v1";
    relative_asset_path: "assets/catalogs/data-go-kr-api-contract-catalog.jsonl";
    dataset_count: number;
    operation_count: number;
    parent_kind_counts: Record<DataGoApiContractParentKind, number>;
    contract_mode_counts: Record<DataGoApiContractMode, number>;
    operation_mode_counts: Record<DataGoApiContractMode, number>;
    parent_identity_aggregate_sha256: string;
    operation_identity_aggregate_sha256: string;
  };
  generated_payload_sha256: string;
}

export const dataGoApiContractCatalogRuntimeSeal =
  rawRuntimeSeal as unknown as DataGoApiContractCatalogRuntimeSeal;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function generatedPayloadHash(
  seal: DataGoApiContractCatalogRuntimeSeal,
): string {
  const { generated_payload_sha256: _hash, ...payload } = seal;
  return sha256(JSON.stringify(payload));
}

function validateRuntimeSeal(
  seal: DataGoApiContractCatalogRuntimeSeal,
): void {
  const selectedRuns = [
    {
      run_id: "data-go-kr-api-contracts-full-20260718220003000",
      status: "PARTIAL",
      receipt_path:
        "inventory/reports/data-go-kr-api-contracts-full-20260718220003000.finalization-receipt.json",
      receipt_file_sha256:
        "cb776ea06acbb77422e48d5412285b5b5bb4bb53ea8223ac42f62e2e40232790",
      receipt_canonical_body_sha256:
        "820f3baf2ca45381153381137da41ecdbbed9b81abb4a866faca9ad972e9636a",
      artifact_set_sha256:
        "5029c418d4d1dc923143a1716c1423a445f9a1ccdf412f78d7a0a484c219f6c9",
      report_sha256:
        "d41efd06df0802da185221279f772b6a1db4490271ec972a1b50e8dd7f276895",
      retained_observation_count: 32,
      retained_payload_aggregate_sha256:
        "185f0b5aadc2d48227813aee4bb7a11b00c6415d3a3a885c9b30c5e328320717",
      retained_observation_aggregate_sha256:
        "2196bb96603960cc8796adf67c0c8bcd95d7effc863a8af90c7f2e45b112a0a7",
    },
    {
      run_id: "data-go-kr-api-contracts-full-20260718222159708",
      status: "PARTIAL",
      receipt_path:
        "inventory/reports/data-go-kr-api-contracts-full-20260718222159708.finalization-receipt.json",
      receipt_file_sha256:
        "18790140e4a77a1ed0ab85510b045183e6270b80c023ecc50d681ba6ea2ffb26",
      receipt_canonical_body_sha256:
        "c6c0c5bbb42924017d20e837bc9916e69b8e25123447d46a3e1670e248294276",
      artifact_set_sha256:
        "2a66ee2ba7f13484c99e5582fa112a5edf51e62591c3a7b8f292b53625154929",
      report_sha256:
        "5a2a19c998a9f6b60079b614f0b77a8eb77d0896b428f55670a82f254ea85b59",
      retained_observation_count: 32,
      retained_payload_aggregate_sha256:
        "185f0b5aadc2d48227813aee4bb7a11b00c6415d3a3a885c9b30c5e328320717",
      retained_observation_aggregate_sha256:
        "2196bb96603960cc8796adf67c0c8bcd95d7effc863a8af90c7f2e45b112a0a7",
    },
  ];
  const partialReasons = [
    "BLOCKING_UPSTREAM_RECORDS:151",
    "OPERATION_CONTRACT_COMPLETENESS_FAILED:12087/12148",
    "OPERATION_PARSE_RECONCILIATION_FAILED:12148/12185",
    "TERMINAL_API_STATE_COVERAGE_MISMATCH:11910/12061",
  ];
  const parentCounts = seal.coverage.parent_kind_counts;
  const contractModes = seal.coverage.contract_mode_counts;
  const operationModes = seal.coverage.operation_mode_counts;
  const preservation = seal.coverage.operation_preservation_mode_counts;
  const projection = seal.projection;
  if (
    seal.contract_version !== "streamable-static-catalog-seal-v1" ||
    seal.source_contract_version !== "data-go-kr-api-contract-catalog-v1" ||
    seal.official_source_id !== "data-go-kr-api-contracts" ||
    seal.audit_source_id !== "data-go-kr-api-contracts" ||
    seal.official_portal_origin !== PORTAL_ORIGIN ||
    seal.official_guide_url !== GUIDE_URL ||
    seal.convergence.verdict !== "CONVERGED" ||
    seal.convergence.convergence_scope !==
      "REPEATED_FULL_PARTIAL_ARTIFACT_STABILITY" ||
    seal.convergence.nationwide_complete !== false ||
    seal.convergence.immutable_run_artifacts_only !== true ||
    seal.convergence.mutable_database_read !== false ||
    seal.convergence.report_path !==
      "inventory/reports/data-go-kr-api-contract-convergence-20260718224302614.json" ||
    seal.convergence.report_file_sha256 !==
      "76866e184e30c60a987352ff51b7ec308f824394748eba294ad8fb1e0fb04962" ||
    seal.convergence.report_schema_version !==
      "data-go-kr-api-contract-convergence-verdict-v3" ||
    seal.convergence.generated_at !== "2026-07-18T22:43:02.614Z" ||
    JSON.stringify(seal.convergence.selected_runs) !==
      JSON.stringify(selectedRuns) ||
    JSON.stringify(seal.convergence.partial_reasons) !==
      JSON.stringify(partialReasons) ||
    !seal.convergence.scope_statement.includes(
      "does not mean nationwide API contract completeness",
    ) ||
    seal.audit_portable.path !==
      "inventory/exports/data-go-kr-api-contracts-6bb794cd063000010b8fe5c2a9ef61c8f1a6fb49f0b4d6af491e4f54d8c59057.jsonl" ||
    seal.audit_portable.schema_version !==
      "data-go-kr-portable-api-contract-observation-v1" ||
    seal.audit_portable.sha256 !==
      "6bb794cd063000010b8fe5c2a9ef61c8f1a6fb49f0b4d6af491e4f54d8c59057" ||
    seal.audit_portable.byte_length !== 172_172_927 ||
    seal.audit_portable.observation_count !== 24_245 ||
    seal.audit_portable.payload_aggregate_sha256 !==
      "ee9e8c6a383d9e757b061f1ef3ba2056a2b8a99c8e50d59d3199ef27b0b379bd" ||
    seal.audit_portable.observation_aggregate_sha256 !==
      "598cc9550610fe2b533e52471aafa9483949d7ccd9b078f96c0f0c10f4c5d1f5" ||
    seal.audit_portable.max_record_byte_length !== 485_149 ||
    seal.audit_portable.record_type_counts.DATA_GO_KR_API_CONTRACT !== 7_134 ||
    seal.audit_portable.record_type_counts.DATA_GO_KR_API_OPERATION !== 12_184 ||
    seal.audit_portable.record_type_counts.DATA_GO_KR_API_LINK !== 4_776 ||
    seal.audit_portable.record_type_counts.DATA_GO_KR_API_CONTRACT_BLOCKER !== 151 ||
    seal.coverage.api_count !== 12_061 ||
    parentCounts.CONTRACT !== 7_134 ||
    parentCounts.LINK !== 4_776 ||
    parentCounts.BLOCKER !== 151 ||
    seal.coverage.terminal_api_count !== 11_910 ||
    seal.coverage.blocker_count !== 151 ||
    seal.coverage.blockers_with_attached_operations !== 37 ||
    seal.coverage.operation_count !== 12_184 ||
    seal.coverage.declared_contract_operation_count !== 12_061 ||
    seal.coverage.blocker_attached_operation_count !== 123 ||
    seal.coverage.discovered_operation_count !== 12_185 ||
    seal.coverage.parsed_operation_count !== 12_148 ||
    seal.coverage.complete_operation_count !== 12_087 ||
    seal.coverage.incomplete_operation_count !== 97 ||
    seal.coverage.operation_terminal_count !== 12_061 ||
    seal.coverage.operation_nonterminal_count !== 123 ||
    preservation.NONE !== 12_061 ||
    preservation.PARTIAL_API_EVIDENCE !== 87 ||
    preservation.DIRECT_DECLARATION_WITHOUT_REFERENCE_RESOLUTION !== 36 ||
    seal.coverage.strict_normalization_error_operation_count !== 36 ||
    contractModes.LEGACY_OPERATION_FRAGMENTS !== 2_818 ||
    contractModes.INLINE_SWAGGER !== 4_291 ||
    contractModes.EXTERNAL_SWAGGER !== 25 ||
    operationModes.LEGACY_OPERATION_FRAGMENTS !== 4_773 ||
    operationModes.INLINE_SWAGGER !== 7_348 ||
    operationModes.EXTERNAL_SWAGGER !== 63 ||
    seal.runtime_policy.catalog_only !== true ||
    seal.runtime_policy.operations.length !== 0 ||
    seal.runtime_policy.credentials.length !== 0 ||
    seal.runtime_policy.all_api_datasets_callable !== false ||
    seal.runtime_policy.all_operation_summaries_callable !== false ||
    seal.runtime_policy.network_used_for_local_catalog_tools !== false ||
    seal.runtime_policy.unknown_operation_rejected_before_network !== true ||
    JSON.stringify(seal.runtime_policy.blocker_codes) !==
      JSON.stringify(dataGoApiContractCatalogBlockerCodes) ||
    projection.format !== "JSONL" ||
    projection.schema_version !==
      "data-go-kr-api-contract-catalog-dataset-v1" ||
    projection.relative_asset_path !==
      "assets/catalogs/data-go-kr-api-contract-catalog.jsonl" ||
    projection.sha256 !== EXPECTED_PROJECTION_SHA256 ||
    projection.byte_length !== 35_466_463 ||
    projection.line_count !== 12_061 ||
    projection.max_line_bytes !== 81_817 ||
    projection.dataset_count !== 12_061 ||
    projection.operation_count !== 12_184 ||
    projection.parent_kind_counts.CONTRACT !== 7_134 ||
    projection.parent_kind_counts.LINK !== 4_776 ||
    projection.parent_kind_counts.BLOCKER !== 151 ||
    projection.contract_mode_counts.LEGACY_OPERATION_FRAGMENTS !== 2_818 ||
    projection.contract_mode_counts.INLINE_SWAGGER !== 4_291 ||
    projection.contract_mode_counts.EXTERNAL_SWAGGER !== 25 ||
    projection.operation_mode_counts.LEGACY_OPERATION_FRAGMENTS !== 4_773 ||
    projection.operation_mode_counts.INLINE_SWAGGER !== 7_348 ||
    projection.operation_mode_counts.EXTERNAL_SWAGGER !== 63 ||
    projection.parent_identity_aggregate_sha256 !==
      EXPECTED_PARENT_IDENTITY_SHA256 ||
    projection.operation_identity_aggregate_sha256 !==
      EXPECTED_OPERATION_IDENTITY_SHA256 ||
    seal.generated_payload_sha256 !== EXPECTED_GENERATED_PAYLOAD_SHA256 ||
    generatedPayloadHash(seal) !== seal.generated_payload_sha256
  ) {
    throw new Error(
      "data.go.kr API contract catalog runtime seal changed; regenerate twice and re-audit the immutable receipts before registration",
    );
  }
}

validateRuntimeSeal(dataGoApiContractCatalogRuntimeSeal);

export const dataGoApiContractCatalogManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "data-go-kr-api-contracts",
  displayName: "공공데이터포털 API 계약 로컬 카탈로그 MCP",
  status: "experimental",
  owner: "행정안전부 공공데이터포털",
  description:
    "두 번의 무제한 FULL 수집에서 동일하게 유지된 PARTIAL 계약 증거를 로컬에서 검색합니다. API 부모 12,061건과 operation 스키마 요약 12,184건을 제공하지만, 151건의 차단 상태가 남아 있어 전국 완전 수집을 뜻하지 않습니다. 원격 호출과 credential은 모두 비활성화되어 있습니다.",
  officialGuideUrl: GUIDE_URL,
  allowedHosts: [PORTAL_HOST],
  credentials: [],
  operations: [],
  downloadPolicy: {
    optInEnvVar: "DATA_GO_API_CONTRACT_CATALOG_MCP_ENABLE_DOWNLOAD",
    defaultMaxBytes: 1,
    hardMaxBytes: 1,
  },
};
