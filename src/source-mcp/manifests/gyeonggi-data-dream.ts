import { createHash } from "node:crypto";

import rawSeal from "../generated/gyeonggi-data-dream-runtime-seal.json" with { type: "json" };

import type { StreamableJsonlProjectionSeal } from "../streaming-jsonl.js";
import type { SourceManifest } from "../types.js";

const PORTAL_HOST = "data.gg.go.kr";
const CATALOG_URL =
  "https://data.gg.go.kr/portal/data/dataset/searchDatasetPage.do";
const API_USAGE_URL = "https://data.gg.go.kr/portal/openapi/usagePage.do";
const EXPECTED_SOURCE_BUNDLE_SHA256 =
  "f6c875d327d291d1a8dc9ac7ffd2cbf2e7e885c5484accefc5bbaaf6948278f2";
const EXPECTED_SEAL_PAYLOAD_SHA256 =
  "9d6f5c078571f616cb0aadb5fca89e9fd0136f31ba5425933324abdb07dd075d";
const EXPECTED_FULL_EVIDENCE_SHA256 =
  "5afa94e5918a82834cfa587342e1d085cdc17d1dbf8992e0699098b55b997a3e";
const EXPECTED_RUNTIME_PROJECTION_SHA256 =
  "15e37031e09c7e08ae0e5752c5d3f413650fa9b6022520e21191b1ef6c79eca5";
const EXPECTED_SNAPSHOT_AGGREGATE_SHA256 =
  "6c437e56e29df1c6a12338df3ac2d6ddd71ef2d9dcba3d7aa8a2fa9e6745ab8c";

export const gyeonggiDistributionTypes = [
  "API",
  "CHART",
  "FILE",
  "LINK",
  "MAP",
  "MULTIMEDIA",
  "SHEET",
] as const;
export type GyeonggiDistributionType =
  (typeof gyeonggiDistributionTypes)[number];

export interface GyeonggiDistributionProjection {
  distribution_id: string;
  access_type: GyeonggiDistributionType;
  access_sequence: number;
  title: string;
  landing_url: string;
  source_modified_at: string | null;
  payload_sha256: string;
  checklist_status:
    | "ACCESS_EVIDENCE_READY"
    | "BLOCKED_AUTH"
    | "BLOCKED_UPSTREAM";
  metadata_evidence_present: boolean;
  child_asset_count: number;
  callable: false;
  operation_id: null;
  operation_arguments: null;
}

export interface GyeonggiCityAssociationProjection {
  city_code: string;
  city_name: string;
  access_types: GyeonggiDistributionType[];
  payload_sha256: string;
}

export interface GyeonggiProviderAssociationProjection {
  provider_code: string;
  provider_name: string;
  access_types: GyeonggiDistributionType[];
  access_count: number;
  payload_sha256: string;
}

export interface GyeonggiDatasetProjection {
  dataset_id: string;
  gyeonggi_dataset_id: string;
  title: string;
  description: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  source_modified_at: string | null;
  catalog_class:
    | "GENERAL_DATA"
    | "AI_TRAINING_DATA"
    | "PRIVATE_PUBLIC_INTEREST_DATA"
    | null;
  in_general_catalog: boolean;
  in_multimedia_catalog: boolean;
  payload_sha256: string;
  access_types: GyeonggiDistributionType[];
  distributions: GyeonggiDistributionProjection[];
  city_associations: GyeonggiCityAssociationProjection[];
  provider_associations: GyeonggiProviderAssociationProjection[];
  callable: false;
  operation_id: null;
  operation_arguments: null;
}

interface GyeonggiRegistryCity {
  city_code: string;
  city_name: string;
  dataset_association_count: number;
}

interface GyeonggiRegistryProvider {
  provider_code: string;
  provider_name: string;
  reported_access_count: number;
  observed_access_count: number;
  dataset_association_count: number;
  access_count_reconciled: boolean;
}

interface GyeonggiFullEvidenceSeal {
  format: "JSONL";
  schema_version: "gyeonggi-data-dream-full-evidence-v1";
  relative_path: string;
  sha256: string;
  byte_length: number;
  line_count: number;
  max_line_bytes: number;
}

export interface GyeonggiDataDreamRuntimeSeal {
  contract_version: "gyeonggi-data-dream-runtime-seal-v1";
  official_source_id: "gyeonggi-data-dream";
  official_catalog_url: string;
  official_api_usage_url: string;
  source_bundle_payload_sha256: string;
  provenance: {
    run_id: string;
    epoch_id: string;
    collector_version: string;
    parser_version: string;
    report_path: string;
    report_sha256: string;
    raw_artifact_count: number;
    raw_artifact_aggregate_sha256: string;
    snapshot_observation_count: number;
    snapshot_observation_aggregate_sha256: string;
    snapshot_membership_used_instead_of_mutable_active_rows: true;
  };
  coverage: {
    status: "PARTIAL";
    exact_catalog_dataset_id_union: true;
    catalog_dataset_count: number;
    general_catalog_count: number;
    multimedia_catalog_count: number;
    multimedia_overlap_count: number;
    distribution_relationship_count: number;
    distribution_type_counts: Record<GyeonggiDistributionType, number>;
    official_city_count: number;
    city_dataset_association_count: number;
    official_provider_count: number;
    provider_dataset_association_count: number;
    file_asset_relationship_count: number;
    link_target_relationship_count: number;
    catalog_api_distribution_count: number;
    executable_remote_operation_count: 0;
    executable_api_distribution_count: 0;
    catalog_coverage_equals_executable_api_coverage: false;
    network_used_for_embedded_search: false;
    credential_required_for_embedded_search: false;
    packages_supported: false;
    files_or_downloads_callable: false;
    scope_statement: string;
    partial_reasons: string[];
  };
  blockers: {
    chart_filter_reported_count: number;
    chart_sequence_relationship_count: number;
    chart_filter_only_dataset_ids: string[];
    provider_reported_access_count: number;
    provider_observed_access_count: number;
    provider_mismatch_count: number;
    access_metadata_error_count: number;
    live_api_attempted_count: 0;
    live_api_verified_count: 0;
    user_credential_success_fixture: false;
    credential_env_var_not_exposed_because_no_remote_operations: string;
  };
  cities: GyeonggiRegistryCity[];
  providers: GyeonggiRegistryProvider[];
  full_evidence: GyeonggiFullEvidenceSeal;
  runtime_projection: StreamableJsonlProjectionSeal;
  runtime_policy: {
    catalog_only: true;
    operations: [];
    credentials: [];
    all_distributions_callable: false;
    data_value_access_supported: false;
    file_or_download_access_supported: false;
    network_used_for_local_catalog_tools: false;
    unknown_operation_rejected_before_network: true;
    catalog_coverage_equals_executable_api_coverage: false;
    blocker_codes: string[];
  };
  generated_payload_sha256: string;
}

export const gyeonggiDataDreamRuntimeSeal =
  rawSeal as GyeonggiDataDreamRuntimeSeal;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sealPayloadHash(seal: GyeonggiDataDreamRuntimeSeal): string {
  const { generated_payload_sha256: _hash, ...payload } = seal;
  return sha256(JSON.stringify(payload));
}

function validateSeal(seal: GyeonggiDataDreamRuntimeSeal): void {
  const coverage = seal.coverage;
  const projection = seal.runtime_projection;
  const full = seal.full_evidence;
  const expectedDistributionCounts = {
    API: 2_123,
    CHART: 194,
    FILE: 285,
    LINK: 108,
    MAP: 780,
    MULTIMEDIA: 27,
    SHEET: 2_167,
  };
  const expectedBlockers = [
    "CHART_FILTER_195_VS_SEQUENCE_RELATIONSHIP_194",
    "PROVIDER_ACCESS_COUNTS_NOT_RECONCILED",
    "ACCESS_METADATA_18_UPSTREAM_ERRORS",
    "NO_USER_CREDENTIAL_OR_LIVE_API_SUCCESS_FIXTURE",
    "CATALOG_COVERAGE_IS_NOT_EXECUTABLE_API_COVERAGE",
  ];
  if (
    seal.contract_version !== "gyeonggi-data-dream-runtime-seal-v1" ||
    seal.official_source_id !== "gyeonggi-data-dream" ||
    seal.official_catalog_url !== CATALOG_URL ||
    seal.official_api_usage_url !== API_USAGE_URL ||
    seal.source_bundle_payload_sha256 !== EXPECTED_SOURCE_BUNDLE_SHA256 ||
    seal.generated_payload_sha256 !== EXPECTED_SEAL_PAYLOAD_SHA256 ||
    sealPayloadHash(seal) !== EXPECTED_SEAL_PAYLOAD_SHA256 ||
    seal.provenance.run_id !==
      "gyeonggi-data-dream-catalog-20260718165905342" ||
    seal.provenance.epoch_id !== "kr-public-data-2026-07-18" ||
    seal.provenance.collector_version !==
      "gyeonggi-owner-catalog-crawler-v1" ||
    seal.provenance.parser_version !== "gyeonggi-json-html-parser-v1" ||
    seal.provenance.report_sha256 !==
      "5d350ba5d8b3746b94f8ec453323449f58d5d0ca9bdd07f1e1d985e881785f27" ||
    seal.provenance.raw_artifact_count !== 6_756 ||
    seal.provenance.raw_artifact_aggregate_sha256 !==
      "bc95004395e460740f05e6a48d20ee482a24be22fc592a5de6f2624e7ae78ed5" ||
    seal.provenance.snapshot_observation_count !== 31_395 ||
    seal.provenance.snapshot_observation_aggregate_sha256 !==
      EXPECTED_SNAPSHOT_AGGREGATE_SHA256 ||
    seal.provenance.snapshot_membership_used_instead_of_mutable_active_rows !==
      true ||
    coverage.status !== "PARTIAL" ||
    coverage.exact_catalog_dataset_id_union !== true ||
    coverage.catalog_dataset_count !== 2_287 ||
    coverage.general_catalog_count !== 2_264 ||
    coverage.multimedia_catalog_count !== 27 ||
    coverage.multimedia_overlap_count !== 4 ||
    coverage.distribution_relationship_count !== 5_684 ||
    JSON.stringify(coverage.distribution_type_counts) !==
      JSON.stringify(expectedDistributionCounts) ||
    coverage.official_city_count !== 31 ||
    coverage.city_dataset_association_count !== 19_045 ||
    coverage.official_provider_count !== 72 ||
    coverage.provider_dataset_association_count !== 2_216 ||
    coverage.file_asset_relationship_count !== 1_877 ||
    coverage.link_target_relationship_count !== 214 ||
    coverage.catalog_api_distribution_count !== 2_123 ||
    coverage.executable_remote_operation_count !== 0 ||
    coverage.executable_api_distribution_count !== 0 ||
    coverage.catalog_coverage_equals_executable_api_coverage !== false ||
    coverage.network_used_for_embedded_search !== false ||
    coverage.credential_required_for_embedded_search !== false ||
    coverage.packages_supported !== false ||
    coverage.files_or_downloads_callable !== false ||
    JSON.stringify(coverage.partial_reasons) !==
      JSON.stringify(expectedBlockers) ||
    seal.blockers.chart_filter_reported_count !== 195 ||
    seal.blockers.chart_sequence_relationship_count !== 194 ||
    JSON.stringify(seal.blockers.chart_filter_only_dataset_ids) !==
      JSON.stringify(["TPJYNTEISWOJXY855NL019396027"]) ||
    seal.blockers.provider_reported_access_count !== 5_591 ||
    seal.blockers.provider_observed_access_count !== 5_538 ||
    seal.blockers.provider_mismatch_count !== 22 ||
    seal.blockers.access_metadata_error_count !== 18 ||
    seal.blockers.live_api_attempted_count !== 0 ||
    seal.blockers.live_api_verified_count !== 0 ||
    seal.blockers.user_credential_success_fixture !== false ||
    full.format !== "JSONL" ||
    full.schema_version !== "gyeonggi-data-dream-full-evidence-v1" ||
    full.sha256 !== EXPECTED_FULL_EVIDENCE_SHA256 ||
    full.relative_path !==
      `inventory/exports/gyeonggi-data-dream-source-evidence-${EXPECTED_FULL_EVIDENCE_SHA256}.jsonl` ||
    full.byte_length !== 8_932_708 ||
    full.line_count !== 2_288 ||
    full.max_line_bytes !== 18_393 ||
    projection.format !== "JSONL" ||
    projection.schema_version !==
      "gyeonggi-data-dream-runtime-dataset-v1" ||
    projection.relative_asset_path !==
      "assets/catalogs/gyeonggi-data-dream.jsonl" ||
    projection.sha256 !== EXPECTED_RUNTIME_PROJECTION_SHA256 ||
    projection.byte_length !== 8_767_946 ||
    projection.line_count !== 2_287 ||
    projection.max_line_bytes !== 8_976 ||
    seal.runtime_policy.catalog_only !== true ||
    seal.runtime_policy.operations.length !== 0 ||
    seal.runtime_policy.credentials.length !== 0 ||
    seal.runtime_policy.all_distributions_callable !== false ||
    seal.runtime_policy.data_value_access_supported !== false ||
    seal.runtime_policy.file_or_download_access_supported !== false ||
    seal.runtime_policy.network_used_for_local_catalog_tools !== false ||
    seal.runtime_policy.unknown_operation_rejected_before_network !== true ||
    seal.runtime_policy.catalog_coverage_equals_executable_api_coverage !==
      false ||
    JSON.stringify(seal.runtime_policy.blocker_codes) !==
      JSON.stringify(expectedBlockers)
  ) {
    throw new Error(
      "Gyeonggi Data Dream runtime seal changed; regenerate twice and re-audit before registration",
    );
  }

  const cityCodes = new Set<string>();
  let cityAssociations = 0;
  for (const city of seal.cities) {
    if (
      !/^41\d{3}$/u.test(city.city_code) ||
      cityCodes.has(city.city_code) ||
      city.city_name.trim() === "" ||
      !Number.isSafeInteger(city.dataset_association_count) ||
      city.dataset_association_count < 1
    ) {
      throw new Error(`Invalid sealed Gyeonggi city ${city.city_code}`);
    }
    cityCodes.add(city.city_code);
    cityAssociations += city.dataset_association_count;
  }
  const providerCodes = new Set<string>();
  let providerAssociations = 0;
  let providerMismatches = 0;
  let reportedAccesses = 0;
  let observedAccesses = 0;
  for (const provider of seal.providers) {
    if (
      !/^[A-Z0-9]{2,16}$/u.test(provider.provider_code) ||
      providerCodes.has(provider.provider_code) ||
      provider.provider_name.trim() === "" ||
      provider.access_count_reconciled !==
        (provider.reported_access_count === provider.observed_access_count)
    ) {
      throw new Error(
        `Invalid sealed Gyeonggi provider ${provider.provider_code}`,
      );
    }
    providerCodes.add(provider.provider_code);
    providerAssociations += provider.dataset_association_count;
    reportedAccesses += provider.reported_access_count;
    observedAccesses += provider.observed_access_count;
    if (!provider.access_count_reconciled) providerMismatches += 1;
  }
  if (
    cityCodes.size !== 31 ||
    cityAssociations !== 19_045 ||
    providerCodes.size !== 72 ||
    providerAssociations !== 2_216 ||
    providerMismatches !== 22 ||
    reportedAccesses !== 5_591 ||
    observedAccesses !== 5_538
  ) {
    throw new Error(
      "Gyeonggi Data Dream city/provider registry reconciliation failed",
    );
  }
}

validateSeal(gyeonggiDataDreamRuntimeSeal);

export const gyeonggiDataDreamManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "gyeonggi-data-dream",
  displayName: "경기데이터드림 로컬 카탈로그 MCP",
  status: "experimental",
  owner: "경기도",
  description:
    "공식 UI 루프에서 확인한 2,287개 데이터셋과 5,684개 배포 관계를 해시 봉인된 로컬 카탈로그로 검색합니다. 인증된 성공 응답 근거가 없어 원격 API, 파일, 링크 및 다운로드 호출은 노출하지 않습니다.",
  officialGuideUrl: CATALOG_URL,
  allowedHosts: [PORTAL_HOST],
  credentials: [],
  operations: [],
  downloadPolicy: {
    optInEnvVar: "GYEONGGI_DATA_DREAM_ALLOW_DOWNLOADS",
    defaultMaxBytes: 1,
    hardMaxBytes: 1,
  },
};
