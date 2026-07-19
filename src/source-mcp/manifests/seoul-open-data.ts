import { createHash } from "node:crypto";

import rawRuntimeSeal from "../generated/seoul-open-data-runtime-seal.json" with { type: "json" };

import type { StreamableJsonlProjectionSeal } from "../streaming-jsonl.js";
import type { JsonValue, SourceManifest } from "../types.js";

const PORTAL_HOST = "data.seoul.go.kr";
const PORTAL_ORIGIN = `https://${PORTAL_HOST}`;
const CATALOG_URL = `${PORTAL_ORIGIN}/dataList/datasetList.do`;
const GUIDE_URL =
  `${PORTAL_ORIGIN}/dataList/OA-2250/A/1/datasetView.do`;
const EXPECTED_GENERATED_PAYLOAD_SHA256 =
  "783073e5ac389604d1a1dab294d931fc3abb7c32121568b67eb821ae17c3e775";
const EXPECTED_AUDIT_PAYLOAD_SHA256 =
  "67ec66490acf8d24e714f0ad6e0994a722589f6ced697c2c533561ea911ca917";
const EXPECTED_PROJECTION_SHA256 =
  "3d6f043725a7bdb7a26e1b4cabad7a60c2bca3007b870be2674bb8073266776a";
const EXPECTED_REPORT_SHA256 =
  "7e74dd33fe58c16e418cbb5e75e79c12ef3496672b5d7d85f559105e2025b16e";
const EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256 =
  "4695c2c838a76889465999c1ebbab2bd4d39c5843a9377f6bd01b99f22c3334c";
const EXPECTED_RAW_ARTIFACT_IDENTITY_SHA256 =
  "1e5985d3892c9906df4afbd8dc4132d06902c8e78891ecdddcaa28adac385676";
const EXPECTED_OBSERVATION_AGGREGATE_SHA256 =
  "f39cc294db9524f01e39101795929e0bc05dbc0a94c8c92560cf40c8a6ec11c1";

export const seoulOpenDataAccessTypes = [
  "CHART",
  "FILE",
  "LINK",
  "LOD",
  "MAP",
  "OPEN_API",
  "SHEET",
] as const;
export type SeoulOpenDataAccessType =
  (typeof seoulOpenDataAccessTypes)[number];

export const seoulOpenDataBlockerCodes = [
  "UNSAFE_HTTP_8088_TRANSPORT",
  "MISSING_EXACT_SERVICE_CONTRACTS",
  "NO_DATA_VALUE_SUCCESS_FIXTURES",
  "AUTHENTICATED_CATALOG_API_NOT_FULL",
] as const;

export interface SeoulOpenDataAlias {
  source_id: string;
  external_id: string;
  record_type: string;
  landing_url: string;
}

export interface SeoulOpenDataAccessUnit {
  access_id: string;
  parent_dataset_id: string;
  access_type: SeoulOpenDataAccessType;
  landing_url: string;
  source_modified_at: string | null;
  payload_sha256: string;
  seoul_catalog_id: string | null;
  portal_label: string | null;
  portal_tab_code: string | null;
  update_cycle: string | null;
  delivery_mode: string;
  realtime: boolean;
  upstream_authentication_required: boolean;
  official_catalog_metadata_observed: boolean;
  callable: false;
  operation_id: null;
  runtime_policy_ref: "runtime_policy";
}

export interface SeoulOpenDataDataset {
  dataset_id: string;
  title: string;
  description: string;
  classification: string;
  provider_name: string;
  landing_url: string;
  source_modified_at: string | null;
  payload_sha256: string;
  seoul_catalog_ids: string[];
  dataset_kind: string;
  service_kind: string | null;
  current_ui_observed: true;
  official_catalog_api_observed: boolean;
  latest_monthly_manifest: Record<string, JsonValue> | null;
  data_go_kr_aliases: SeoulOpenDataAlias[];
  access_units: SeoulOpenDataAccessUnit[];
}

export interface SeoulOpenDataRuntimeSeal {
  contract_version: "streamable-static-catalog-seal-v1";
  source_contract_version: "seoul-open-data-local-catalog-v1";
  official_source_id: "seoul-open-data";
  official_portal_origin: "https://data.seoul.go.kr";
  official_catalog_url: string;
  audit_generated_payload_sha256: string;
  provenance: {
    run_id: string;
    epoch_id: string;
    collector_version: string;
    parser_version: string;
    run_status: "PARTIAL";
    run_report_path: string;
    run_report_sha256: string;
    raw_artifact_aggregate_sha256: string;
    raw_artifact_identity_sha256: string;
    source_observation_aggregate_sha256: string;
    raw_artifact_count: number;
    raw_artifact_row_count_sum: number;
    authenticated_catalog_api_full: false;
    credential_persisted: false;
  };
  coverage: {
    overall_run_status: "PARTIAL";
    local_catalog_status: "RECONCILED_LOCAL_CATALOG";
    local_catalog_complete_for_observed_run: true;
    absence_from_local_catalog_is_evidence_of_current_ui_absence: true;
    dataset_count: number;
    access_unit_count: number;
    access_type_counts: Record<SeoulOpenDataAccessType, number>;
    catalog_ui_full: true;
    catalog_sheet_full: true;
    catalog_api_full: false;
    catalog_api_sample_rows: number;
    monthly_manifest_rows: number;
    ui_sheet_symmetric_difference_zero: true;
    api_ui_symmetric_difference_evaluated: false;
    scope_statement: string;
  };
  runtime_policy: {
    catalog_only: true;
    operations: [];
    credentials: [];
    all_access_units_callable: false;
    data_value_access_supported: false;
    network_used_for_local_catalog_tools: false;
    unknown_operation_rejected_before_network: true;
    unsafe_transport_origin: "http://openapi.seoul.go.kr:8088";
    unsafe_transport_allowlisted: false;
    blocker_codes: string[];
    blocker_statement: string;
  };
  projection: StreamableJsonlProjectionSeal & {
    schema_version: "static-catalog-dataset-v1";
    relative_asset_path: "assets/catalogs/seoul-open-data.jsonl";
    dataset_count: number;
    access_unit_count: number;
    access_type_counts: Record<SeoulOpenDataAccessType, number>;
  };
  generated_payload_sha256: string;
}

export const seoulOpenDataRuntimeSeal =
  rawRuntimeSeal as unknown as SeoulOpenDataRuntimeSeal;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function generatedPayloadHash(bundle: SeoulOpenDataRuntimeSeal): string {
  const { generated_payload_sha256: _hash, ...payload } = bundle;
  return sha256(JSON.stringify(payload));
}

function validateRuntimeSeal(bundle: SeoulOpenDataRuntimeSeal): void {
  const counts = bundle.coverage.access_type_counts;
  const projectionCounts = bundle.projection.access_type_counts;
  if (
    bundle.contract_version !== "streamable-static-catalog-seal-v1" ||
    bundle.source_contract_version !== "seoul-open-data-local-catalog-v1" ||
    bundle.official_source_id !== "seoul-open-data" ||
    bundle.official_portal_origin !== PORTAL_ORIGIN ||
    bundle.official_catalog_url !== CATALOG_URL ||
    bundle.audit_generated_payload_sha256 !==
      EXPECTED_AUDIT_PAYLOAD_SHA256 ||
    bundle.provenance.run_id !==
      "seoul-open-data-full-20260718140857108" ||
    bundle.provenance.epoch_id !== "kr-public-data-2026-07-18" ||
    bundle.provenance.collector_version !== "seoul-catalog-v1" ||
    bundle.provenance.parser_version !== "seoul-parser-v1" ||
    bundle.provenance.run_status !== "PARTIAL" ||
    bundle.provenance.run_report_path !==
      "inventory/reports/seoul-open-data-full-20260718140857108.json" ||
    bundle.provenance.run_report_sha256 !== EXPECTED_REPORT_SHA256 ||
    bundle.provenance.raw_artifact_aggregate_sha256 !==
      EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256 ||
    bundle.provenance.raw_artifact_identity_sha256 !==
      EXPECTED_RAW_ARTIFACT_IDENTITY_SHA256 ||
    bundle.provenance.source_observation_aggregate_sha256 !==
      EXPECTED_OBSERVATION_AGGREGATE_SHA256 ||
    bundle.provenance.raw_artifact_count !== 851 ||
    bundle.provenance.raw_artifact_row_count_sum !== 33_065 ||
    bundle.provenance.authenticated_catalog_api_full !== false ||
    bundle.provenance.credential_persisted !== false ||
    bundle.coverage.overall_run_status !== "PARTIAL" ||
    bundle.coverage.local_catalog_status !== "RECONCILED_LOCAL_CATALOG" ||
    bundle.coverage.local_catalog_complete_for_observed_run !== true ||
    bundle.coverage.dataset_count !== 8_257 ||
    bundle.coverage.access_unit_count !== 16_554 ||
    counts.CHART !== 1_883 ||
    counts.FILE !== 1_177 ||
    counts.LINK !== 334 ||
    counts.LOD !== 91 ||
    counts.MAP !== 124 ||
    counts.OPEN_API !== 5_622 ||
    counts.SHEET !== 7_323 ||
    bundle.coverage.catalog_ui_full !== true ||
    bundle.coverage.catalog_sheet_full !== true ||
    bundle.coverage.catalog_api_full !== false ||
    bundle.coverage.catalog_api_sample_rows !== 5 ||
    bundle.coverage.monthly_manifest_rows !== 8_249 ||
    bundle.coverage.ui_sheet_symmetric_difference_zero !== true ||
    bundle.coverage.api_ui_symmetric_difference_evaluated !== false ||
    bundle.runtime_policy.catalog_only !== true ||
    bundle.runtime_policy.operations.length !== 0 ||
    bundle.runtime_policy.credentials.length !== 0 ||
    bundle.runtime_policy.all_access_units_callable !== false ||
    bundle.runtime_policy.data_value_access_supported !== false ||
    bundle.runtime_policy.network_used_for_local_catalog_tools !== false ||
    bundle.runtime_policy.unknown_operation_rejected_before_network !== true ||
    bundle.runtime_policy.unsafe_transport_origin !==
      "http://openapi.seoul.go.kr:8088" ||
    bundle.runtime_policy.unsafe_transport_allowlisted !== false ||
    JSON.stringify(bundle.runtime_policy.blocker_codes) !==
      JSON.stringify(seoulOpenDataBlockerCodes) ||
    bundle.projection.format !== "JSONL" ||
    bundle.projection.schema_version !== "static-catalog-dataset-v1" ||
    bundle.projection.relative_asset_path !==
      "assets/catalogs/seoul-open-data.jsonl" ||
    bundle.projection.sha256 !== EXPECTED_PROJECTION_SHA256 ||
    bundle.projection.byte_length !== 23_627_450 ||
    bundle.projection.line_count !== 8_257 ||
    bundle.projection.max_line_bytes !== 4_978 ||
    bundle.projection.dataset_count !== 8_257 ||
    bundle.projection.access_unit_count !== 16_554 ||
    projectionCounts.CHART !== 1_883 ||
    projectionCounts.FILE !== 1_177 ||
    projectionCounts.LINK !== 334 ||
    projectionCounts.LOD !== 91 ||
    projectionCounts.MAP !== 124 ||
    projectionCounts.OPEN_API !== 5_622 ||
    projectionCounts.SHEET !== 7_323 ||
    bundle.generated_payload_sha256 !== EXPECTED_GENERATED_PAYLOAD_SHA256 ||
    generatedPayloadHash(bundle) !== bundle.generated_payload_sha256
  ) {
    throw new Error(
      "Seoul Open Data runtime seal changed; regenerate twice and re-audit before registration",
    );
  }
}

validateRuntimeSeal(seoulOpenDataRuntimeSeal);

export const seoulOpenDataManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "seoul-open-data",
  displayName: "서울 열린데이터광장 로컬 카탈로그 MCP",
  status: "experimental",
  owner: "서울특별시",
  description:
    "서울 열린데이터광장의 현재 UI 8,257개 데이터셋과 16,554개 접근 단위를 로컬에서만 검색·조회합니다. HTTP:8088 전송, 미확정 서비스 계약, 데이터 값 성공 fixture, 인증된 전수 API 증거가 없으므로 원격 operation과 credential은 하나도 노출하지 않습니다.",
  officialGuideUrl: GUIDE_URL,
  allowedHosts: [PORTAL_HOST],
  credentials: [],
  operations: [],
  downloadPolicy: {
    optInEnvVar: "SEOUL_OPEN_DATA_MCP_ENABLE_DOWNLOAD",
    defaultMaxBytes: 1,
    hardMaxBytes: 1,
  },
};
