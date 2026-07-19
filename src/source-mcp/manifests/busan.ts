import { createHash } from "node:crypto";

import rawSeal from "../generated/busan-runtime-seal.json" with { type: "json" };

import type { SourceManifest, SourceOperationManifest } from "../types.js";

const CATALOG_URL =
  "https://data.busan.go.kr/bdip/opendata/dataSet.do" as const;
const OPENAPI_GUIDE_URL =
  "https://data.busan.go.kr/bdip/openApiUses.do" as const;
const EXPECTED_AUDIT_PAYLOAD_SHA256 =
  "d07fa04d52303648abf8c926ff8104cc3cb746fe33426846607962c93b66f2ca";
const EXPECTED_RUNTIME_SEAL_PAYLOAD_SHA256 =
  "595fd892a2c357d23bd46c2db0b8682f2af937d81d9e3aab43bb4960b4e06b12";
const EXPECTED_RUNTIME_ASSET_SHA256 =
  "89b44f3f962696d29e6a4fb90dbb332d8d30807c3234f9b3c572ce97d53e9f6a";

export const busanAccessTypes = {
  F: "FILE",
  A: "OPEN_API",
  L: "LINK",
  H: "SHP",
  S: "SHEET",
  C: "CHART",
  M: "MAP",
} as const;

export type BusanAccessCode = keyof typeof busanAccessTypes;
export type BusanAccessType = (typeof busanAccessTypes)[BusanAccessCode];
export type BusanChecklistStatus = "ACCESS_EVIDENCE_READY" | "BLOCKED_AUTH";

export interface BusanCatalogAccessContract {
  access_id: string;
  access_code: BusanAccessCode;
  access_type: BusanAccessType;
  title: string;
  landing_url: string;
  checklist_status: BusanChecklistStatus;
  source_operation_metadata_count: number;
  callable: false;
  operation_id: null;
}

export interface BusanExactInventoryAlias {
  source_id: "data-go-kr-live-catalog" | "data-go-kr-monthly-list";
  record_type: "API" | "FILE" | "STD";
  external_id: string;
  landing_url: string;
}

export interface BusanCatalogDatasetContract {
  schema_version: "static-catalog-dataset-v1";
  dataset_id: string;
  source_external_id: string;
  title: string;
  landing_url: string;
  classification_code: string;
  provider_code: string;
  keywords: string;
  registered_at: string;
  modified_at: string | null;
  download_count: number;
  view_count: number;
  data_go_kr_alias: {
    public_data_id: string;
    generic_catalog_url: string;
    exact_inventory_aliases: BusanExactInventoryAlias[];
  } | null;
  access_units: BusanCatalogAccessContract[];
}

export interface BusanRuntimeSeal {
  contract_version: "streamable-static-catalog-seal-v1";
  source_contract_version: "busan-catalog-source-contracts-v1";
  official_source_id: "busan-data";
  official_catalog_url: typeof CATALOG_URL;
  official_openapi_guide_url: typeof OPENAPI_GUIDE_URL;
  audit_generated_payload_sha256: string;
  provenance: {
    run_id: "busan-data-catalog-auth-blocked-20260718145231162";
    epoch_id: "kr-public-data-2026-07-18";
    collector_version: "busan-catalog-access-operation-crawler-v1";
    parser_version: "busan-official-search-json-html-parser-v1";
    report_sha256: string;
    source_export_gzip_sha256: string;
    source_export_raw_sha256: string;
    source_export_compact_sha256: string;
    source_observation_aggregate_sha256: string;
    raw_artifact_aggregate_sha256: string;
    catalog_export_artifact_sha256: string;
  };
  coverage: {
    catalog_enumeration: "COMPLETE";
    local_catalog_only: true;
    remote_data_execution: "BLOCKED_UNSEALED_CONTRACTS";
  };
  counts: {
    datasets: 12_392;
    access_units: 15_319;
    source_operation_metadata_rows: 423;
    active_observations: 28_134;
    raw_artifacts: 372;
    numeric_dataset_ids: 3_123;
    numeric_ids_with_exact_data_go_kr_alias: 3_122;
  };
  access_type_counts: Record<BusanAccessCode, number>;
  access_checklist_status_counts: {
    ACCESS_EVIDENCE_READY: 15_037;
    BLOCKED_AUTH: 282;
  };
  remote_operation_contract_audit: {
    source_metadata_rows: 423;
    open_api_call_rows: 418;
    link_backed_rows: 5;
    authentication_required_rows: 374;
    keyless_rows: 49;
    https_effective_url_rows: 412;
    http_effective_url_rows: 11;
    method_evidenced_rows: 0;
    request_name_description_count_mismatch_rows: 68;
    authenticated_success_fixture_rows: 0;
    exposed_operations: 0;
    blockers: string[];
  };
  operations: [];
  runtime_policy: {
    local_catalog_only: true;
    network_access: false;
    remote_data_execution_supported: false;
    credential_material_accepted: false;
  };
  projection: {
    format: "JSONL";
    schema_version: "static-catalog-dataset-v1";
    relative_asset_path: "assets/catalogs/busan-data.jsonl";
    sha256: string;
    byte_length: number;
    line_count: number;
    dataset_count: number;
    access_unit_count: number;
    access_type_counts: Record<BusanAccessCode, number>;
    max_line_bytes: number;
  };
  generated_payload_sha256: string;
}

export const busanRuntimeSeal = rawSeal as unknown as BusanRuntimeSeal;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function generatedPayloadHash(bundle: BusanRuntimeSeal): string {
  const { generated_payload_sha256: _digest, ...payload } = bundle;
  return sha256(JSON.stringify(payload));
}

function validateRuntimeSeal(bundle: BusanRuntimeSeal): void {
  const expectedAccessCounts: Record<BusanAccessCode, number> = {
    F: 2_660,
    A: 331,
    L: 9_366,
    H: 51,
    S: 2_463,
    C: 164,
    M: 284,
  };
  if (
    bundle.contract_version !== "streamable-static-catalog-seal-v1" ||
    bundle.source_contract_version !== "busan-catalog-source-contracts-v1" ||
    bundle.official_source_id !== "busan-data" ||
    bundle.official_catalog_url !== CATALOG_URL ||
    bundle.official_openapi_guide_url !== OPENAPI_GUIDE_URL ||
    bundle.audit_generated_payload_sha256 !== EXPECTED_AUDIT_PAYLOAD_SHA256 ||
    bundle.provenance.run_id !==
      "busan-data-catalog-auth-blocked-20260718145231162" ||
    bundle.provenance.report_sha256 !==
      "701d89888ad812073dfe8e7b1614bc2fe2d45711181f3e657edf6797e7848c29" ||
    bundle.provenance.source_export_gzip_sha256 !==
      "3fd0896f50a0d04c29bc694914b700ca376c654c87134b981f09c0377dc889b2" ||
    bundle.provenance.source_export_raw_sha256 !==
      "87c3a1a2a4a644c4d6f942229f8b8f6f90855f2ccbcaeee3a61d84ef17a7f467" ||
    bundle.provenance.source_export_compact_sha256 !==
      "e86c177504fceafd3f9172427487de4c77ad2b4dfc5d8d27e5d144ca81866a77" ||
    bundle.provenance.source_observation_aggregate_sha256 !==
      "97df85211555f4db667967e4ad3832856de3f1b82058763ec3b7cdcc5d7873ca" ||
    bundle.provenance.raw_artifact_aggregate_sha256 !==
      "33dfc2daca1ada9e4b845661a183455e5623c32a0331e8139c1b2d1b7ed07e27" ||
    bundle.provenance.catalog_export_artifact_sha256 !==
      "e6040f8dab36cdc6c7ca08e74e618a04d1ec382c940a4bce31d8e867663656b9" ||
    bundle.coverage.catalog_enumeration !== "COMPLETE" ||
    bundle.coverage.local_catalog_only !== true ||
    bundle.coverage.remote_data_execution !== "BLOCKED_UNSEALED_CONTRACTS" ||
    bundle.counts.datasets !== 12_392 ||
    bundle.counts.access_units !== 15_319 ||
    bundle.counts.source_operation_metadata_rows !== 423 ||
    bundle.counts.active_observations !== 28_134 ||
    bundle.counts.raw_artifacts !== 372 ||
    bundle.counts.numeric_dataset_ids !== 3_123 ||
    bundle.counts.numeric_ids_with_exact_data_go_kr_alias !== 3_122 ||
    JSON.stringify(bundle.access_type_counts) !==
      JSON.stringify(expectedAccessCounts) ||
    bundle.access_checklist_status_counts.ACCESS_EVIDENCE_READY !== 15_037 ||
    bundle.access_checklist_status_counts.BLOCKED_AUTH !== 282 ||
    bundle.remote_operation_contract_audit.source_metadata_rows !== 423 ||
    bundle.remote_operation_contract_audit.method_evidenced_rows !== 0 ||
    bundle.remote_operation_contract_audit.http_effective_url_rows !== 11 ||
    bundle.remote_operation_contract_audit
      .request_name_description_count_mismatch_rows !== 68 ||
    bundle.remote_operation_contract_audit.authenticated_success_fixture_rows !==
      0 ||
    bundle.remote_operation_contract_audit.exposed_operations !== 0 ||
    bundle.operations.length !== 0 ||
    bundle.runtime_policy.local_catalog_only !== true ||
    bundle.runtime_policy.network_access !== false ||
    bundle.runtime_policy.remote_data_execution_supported !== false ||
    bundle.runtime_policy.credential_material_accepted !== false ||
    bundle.projection.format !== "JSONL" ||
    bundle.projection.schema_version !== "static-catalog-dataset-v1" ||
    bundle.projection.relative_asset_path !==
      "assets/catalogs/busan-data.jsonl" ||
    bundle.projection.sha256 !== EXPECTED_RUNTIME_ASSET_SHA256 ||
    bundle.projection.byte_length !== 12_585_061 ||
    bundle.projection.line_count !== bundle.counts.datasets ||
    bundle.projection.dataset_count !== bundle.counts.datasets ||
    bundle.projection.access_unit_count !== bundle.counts.access_units ||
    JSON.stringify(bundle.projection.access_type_counts) !==
      JSON.stringify(expectedAccessCounts) ||
    bundle.projection.max_line_bytes !== 2_411 ||
    bundle.generated_payload_sha256 !==
      EXPECTED_RUNTIME_SEAL_PAYLOAD_SHA256 ||
    generatedPayloadHash(bundle) !== EXPECTED_RUNTIME_SEAL_PAYLOAD_SHA256
  ) {
    throw new Error(
      "Busan runtime catalog seal changed; regenerate twice and re-audit before registration",
    );
  }
}

validateRuntimeSeal(busanRuntimeSeal);

/** Compatibility name for callers that only need compact sealed metadata. */
export const busanCatalogContracts = busanRuntimeSeal;

export const busanOperations: SourceOperationManifest[] = [];

export const busanManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "busan-data",
  displayName: "부산 Big-데이터웨이브 정적 카탈로그 MCP",
  status: "experimental",
  owner: "부산광역시",
  description:
    "봉인된 부산 공식 카탈로그 12,392개 데이터셋과 15,319개 접근유형 관계를 로컬 검색합니다. 실제 API 호출·파일 다운로드·LINK 이동은 노출하지 않습니다.",
  officialGuideUrl: CATALOG_URL,
  allowedHosts: ["data.busan.go.kr"],
  credentials: [],
  operations: busanOperations,
  downloadPolicy: {
    optInEnvVar: "BUSAN_ALLOW_DOWNLOADS",
    defaultMaxBytes: 1_048_576,
    hardMaxBytes: 1_048_576,
  },
};
