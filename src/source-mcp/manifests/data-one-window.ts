import { createHash } from "node:crypto";

import rawSeal from "../generated/data-one-window-runtime-seal.json" with { type: "json" };

import type { SourceManifest, SourceOperationManifest } from "../types.js";

const OFFICIAL_CATALOG_URL =
  "https://www.data1window.kr/dbSrch/list" as const;
const EXPECTED_RUNTIME_SEAL_PAYLOAD_SHA256 =
  "3a94057023d825e21d1924d94389faf0e620eec9f274bb873d9cdd9f92fe3f13";
const EXPECTED_RUNTIME_ASSET_SHA256 =
  "3675a7c588e7dc8ec9d2243627c6d5e18f5df0de36f03cf32302b4d5ebbb9b6f";
const EXPECTED_EVIDENCE_GZIP_SHA256 =
  "8e1efe81c0719b48e3196bb9e12fccef8496b73994d176d3662e90696ac78534";
const EXPECTED_EVIDENCE_RAW_SHA256 =
  "57ee0fd6654a0c5d22bd92194c200293e64dff7f300b2c7f61090f40d10c3a04";

export const dataOneWindowTupleFields = [
  "dataset_id",
  "catalog_ids",
  "title",
  "description",
  "platform_name",
  "platform_registry_id",
  "platform_registry_name",
  "platform_homepage_url",
  "platform_listed_owner",
  "sector_name",
  "category_name",
  "catalog_classification",
  "public_private_marker_code",
  "product_type_code",
  "file_type",
  "price_info_raw",
  "keywords",
  "modified_raw",
  "source_modified_at",
] as const;

export type DataOneWindowMarker = "PUBLIC" | "UNSPECIFIED";
export type DataOneWindowProductType =
  | "데이터서비스(API)"
  | "파일 데이터(FILE)";

export type DataOneWindowRuntimeTuple = [
  dataset_id: string,
  catalog_ids: string[],
  title: string,
  description: string,
  platform_name: string,
  platform_registry_id: string,
  platform_registry_name: string,
  platform_homepage_url: string | null,
  platform_listed_owner: string | null,
  sector_name: string,
  category_name: string,
  catalog_classification: string,
  public_private_marker_code: "P" | "U",
  product_type_code: "A" | "F",
  file_type: string,
  price_info_raw: "Y" | "N",
  keywords: string | null,
  modified_raw: string,
  source_modified_at: string | null,
];

export interface DataOneWindowCatalogDataset {
  dataset_id: string;
  catalog_ids: string[];
  title: string;
  description: string;
  provider_platform: {
    name: string;
    registry_id: string;
    registry_name: string;
    homepage_url: string | null;
    listed_owner: string | null;
  };
  classification: {
    sector_name: string;
    category_name: string;
    catalog_classification: string;
  };
  public_private_marker: {
    value: DataOneWindowMarker;
    evidence:
      | "EXACT_PLATFORM_REGISTRY_ID_81_PUBLIC_DATA_PORTAL"
      | "DATASET_LEVEL_PUBLIC_PRIVATE_FIELD_NOT_EXPOSED";
  };
  format: {
    product_type: DataOneWindowProductType;
    file_type: string;
  };
  access_metadata: { price_info_raw: "Y" | "N" };
  keywords: string | null;
  modified_raw: string;
  source_modified_at: string | null;
}

export interface DataOneWindowRuntimeSeal {
  contract_version: "streamable-static-catalog-seal-v1";
  source_contract_version: "data-one-window-catalog-source-contracts-v1";
  official_source_id: "data-one-window";
  official_catalog_url: typeof OFFICIAL_CATALOG_URL;
  source_authority: "AGGREGATOR";
  scope: {
    catalog_scope: "PUBLIC_AND_PRIVATE_PLATFORM_LOCATION_METADATA";
    complete_korean_public_data_claim: false;
    dataset_level_public_private_field_exposed: false;
  };
  provenance: {
    epoch_id: "kr-public-data-2026-07-18";
    baseline_run_id: "data-one-window-catalog-20260718171542444";
    repeat_run_id: "data-one-window-catalog-20260718171908936";
    snapshot_run_id: "data-one-window-catalog-20260718172228821";
    collector_version: "data-one-window-pit-crawler-v1";
    parser_version: "one-window-search-index-strict-v2";
    snapshot_report_sha256: string;
    repeat_comparison_report_sha256: string;
    source_document_hash_pair_sha256: string;
    snapshot_membership_identity_sha256: string;
    dataset_id_sha256: string;
    convergence_review_state: "CONVERGED";
  };
  counts: {
    datasets: 133_339;
    source_record_types: { ONE_WINDOW_DATASET: 133_339 };
    source_parent_relationships: 0;
    platform_registry_rows: 43;
    indexed_platforms: 36;
    search_pages: 14;
    raw_artifacts: 18;
    product_types: Record<DataOneWindowProductType, number>;
    public_private_markers: {
      PUBLIC: 109_299;
      PRIVATE: 0;
      UNSPECIFIED: 24_040;
    };
    checklist_statuses: { ACCESS_EVIDENCE_READY: 133_339 };
  };
  product_counter_caveat: {
    status: "OPEN";
    reported_product_counter_sum: 134_392;
    observed_search_index_rows: 133_339;
    delta: -1_053;
  };
  hierarchy: {
    source_record_types: ["ONE_WINDOW_DATASET"];
    source_parent_relationships: "NONE";
    platform_metadata_is_nested: true;
    runtime_external_relations_are_derived_noncallable_metadata: true;
  };
  operations: [];
  credentials: [];
  runtime_policy: {
    local_catalog_only: true;
    network_access: false;
    external_navigation_supported: false;
    remote_data_execution_supported: false;
    all_external_relations_callable: false;
    blocker_codes: [
      "EXTERNAL_NAVIGATION_DISABLED",
      "REMOTE_DATA_CONTRACT_NOT_SEALED",
    ];
  };
  content_addressed_evidence: {
    format: "JSONL_GZIP";
    relative_path: string;
    gzip_sha256: string;
    gzip_byte_length: number;
    raw_sha256: string;
    raw_byte_length: number;
    line_count: 133_340;
  };
  projection: {
    format: "JSONL";
    schema_version: "data-one-window-runtime-tuple-v1";
    tuple_fields: [...typeof dataOneWindowTupleFields];
    marker_encoding: { P: "PUBLIC"; U: "UNSPECIFIED" };
    product_type_encoding: {
      A: "데이터서비스(API)";
      F: "파일 데이터(FILE)";
    };
    relative_asset_path: "assets/catalogs/data-one-window.jsonl";
    sha256: string;
    byte_length: number;
    line_count: 133_339;
    max_line_bytes: number;
    dataset_count: 133_339;
    landing_relation_count: 133_339;
    data_access_relation_count: 133_339;
    dataset_identity_sha256: string;
    provider_platform_counts: Record<string, number>;
    product_type_counts: Record<DataOneWindowProductType, number>;
    public_private_marker_counts: {
      PUBLIC: 109_299;
      PRIVATE: 0;
      UNSPECIFIED: 24_040;
    };
  };
  generated_payload_sha256: string;
}

export const dataOneWindowRuntimeSeal =
  rawSeal as unknown as DataOneWindowRuntimeSeal;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function generatedPayloadHash(bundle: DataOneWindowRuntimeSeal): string {
  const { generated_payload_sha256: _digest, ...payload } = bundle;
  return sha256(JSON.stringify(payload));
}

function sumCounts(counts: Readonly<Record<string, number>>): number {
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

function validateRuntimeSeal(bundle: DataOneWindowRuntimeSeal): void {
  const platformNames = Object.keys(bundle.projection.provider_platform_counts);
  if (
    bundle.contract_version !== "streamable-static-catalog-seal-v1" ||
    bundle.source_contract_version !==
      "data-one-window-catalog-source-contracts-v1" ||
    bundle.official_source_id !== "data-one-window" ||
    bundle.official_catalog_url !== OFFICIAL_CATALOG_URL ||
    bundle.source_authority !== "AGGREGATOR" ||
    bundle.scope.catalog_scope !==
      "PUBLIC_AND_PRIVATE_PLATFORM_LOCATION_METADATA" ||
    bundle.scope.complete_korean_public_data_claim !== false ||
    bundle.scope.dataset_level_public_private_field_exposed !== false ||
    bundle.provenance.snapshot_run_id !==
      "data-one-window-catalog-20260718172228821" ||
    bundle.provenance.convergence_review_state !== "CONVERGED" ||
    bundle.provenance.snapshot_report_sha256 !==
      "c574ef4988482ab55683a68d884091669f2444da6b740aa13cc595afb46d7d95" ||
    bundle.provenance.repeat_comparison_report_sha256 !==
      "bb3479179361cf9562ed7319d1bd233aa8ef716427bdfb8c772ffd303bc84d23" ||
    bundle.provenance.source_document_hash_pair_sha256 !==
      "0564962c300a6e720d3c2e9786172a028d80b6e4f0ee22d2d702151da7b8d541" ||
    bundle.provenance.snapshot_membership_identity_sha256 !==
      "f6735bae99a21bb3670c2e8d7b8f475c045809387755da12be00f13e39b69dae" ||
    bundle.provenance.dataset_id_sha256 !==
      "d298e6c74fb1d550328275838997e7ebc4a920a87dfa115d361b5075cbf56036" ||
    bundle.counts.datasets !== 133_339 ||
    bundle.counts.source_record_types.ONE_WINDOW_DATASET !== 133_339 ||
    bundle.counts.source_parent_relationships !== 0 ||
    bundle.counts.indexed_platforms !== 36 ||
    bundle.counts.product_types["데이터서비스(API)"] !== 14_935 ||
    bundle.counts.product_types["파일 데이터(FILE)"] !== 118_404 ||
    bundle.counts.public_private_markers.PUBLIC !== 109_299 ||
    bundle.counts.public_private_markers.PRIVATE !== 0 ||
    bundle.counts.public_private_markers.UNSPECIFIED !== 24_040 ||
    bundle.product_counter_caveat.status !== "OPEN" ||
    bundle.product_counter_caveat.delta !== -1_053 ||
    bundle.hierarchy.source_parent_relationships !== "NONE" ||
    bundle.hierarchy.platform_metadata_is_nested !== true ||
    bundle.operations.length !== 0 ||
    bundle.credentials.length !== 0 ||
    bundle.runtime_policy.local_catalog_only !== true ||
    bundle.runtime_policy.network_access !== false ||
    bundle.runtime_policy.external_navigation_supported !== false ||
    bundle.runtime_policy.remote_data_execution_supported !== false ||
    bundle.runtime_policy.all_external_relations_callable !== false ||
    bundle.content_addressed_evidence.relative_path !==
      `inventory/exports/data-one-window-evidence-${EXPECTED_EVIDENCE_GZIP_SHA256}.jsonl.gz` ||
    bundle.content_addressed_evidence.gzip_sha256 !==
      EXPECTED_EVIDENCE_GZIP_SHA256 ||
    bundle.content_addressed_evidence.gzip_byte_length !== 49_774_411 ||
    bundle.content_addressed_evidence.raw_sha256 !==
      EXPECTED_EVIDENCE_RAW_SHA256 ||
    bundle.content_addressed_evidence.raw_byte_length !== 338_772_358 ||
    bundle.content_addressed_evidence.line_count !== 133_340 ||
    bundle.projection.schema_version !==
      "data-one-window-runtime-tuple-v1" ||
    JSON.stringify(bundle.projection.tuple_fields) !==
      JSON.stringify(dataOneWindowTupleFields) ||
    JSON.stringify(bundle.projection.marker_encoding) !==
      JSON.stringify({ P: "PUBLIC", U: "UNSPECIFIED" }) ||
    JSON.stringify(bundle.projection.product_type_encoding) !==
      JSON.stringify({ A: "데이터서비스(API)", F: "파일 데이터(FILE)" }) ||
    bundle.projection.relative_asset_path !==
      "assets/catalogs/data-one-window.jsonl" ||
    bundle.projection.sha256 !== EXPECTED_RUNTIME_ASSET_SHA256 ||
    bundle.projection.byte_length !== 138_586_813 ||
    bundle.projection.line_count !== 133_339 ||
    bundle.projection.max_line_bytes !== 14_542 ||
    bundle.projection.dataset_count !== 133_339 ||
    bundle.projection.landing_relation_count !== 133_339 ||
    bundle.projection.data_access_relation_count !== 133_339 ||
    bundle.projection.dataset_identity_sha256 !==
      "3eaff4ab7312c65d8a6f510103ef839e669e5c2ddec2569608fac1cd8e6173d3" ||
    platformNames.length !== 36 ||
    bundle.projection.provider_platform_counts["공공데이터포털"] !==
      109_299 ||
    sumCounts(bundle.projection.provider_platform_counts) !== 133_339 ||
    bundle.projection.product_type_counts["데이터서비스(API)"] !== 14_935 ||
    bundle.projection.product_type_counts["파일 데이터(FILE)"] !== 118_404 ||
    bundle.projection.public_private_marker_counts.PUBLIC !== 109_299 ||
    bundle.projection.public_private_marker_counts.PRIVATE !== 0 ||
    bundle.projection.public_private_marker_counts.UNSPECIFIED !== 24_040 ||
    bundle.generated_payload_sha256 !==
      EXPECTED_RUNTIME_SEAL_PAYLOAD_SHA256 ||
    generatedPayloadHash(bundle) !== EXPECTED_RUNTIME_SEAL_PAYLOAD_SHA256
  ) {
    throw new Error(
      "Data One-window runtime seal changed; regenerate twice and re-audit before registration",
    );
  }
}

validateRuntimeSeal(dataOneWindowRuntimeSeal);

export const dataOneWindowOperations: SourceOperationManifest[] = [];

export const dataOneWindowManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "data-one-window",
  displayName: "One-윈도우 공공·민간 플랫폼 소재정보 정적 카탈로그 MCP",
  status: "experimental",
  owner: "과학기술정보통신부·한국지능정보사회진흥원",
  description:
    "One-윈도우가 색인한 공공·민간 데이터 플랫폼의 데이터셋 소재정보 133,339건을 로컬에서 검색합니다. 한국 공공데이터 전체 목록이나 원천 데이터 실행 API가 아니며, 외부 페이지 이동과 데이터 호출은 제공하지 않습니다.",
  officialGuideUrl: OFFICIAL_CATALOG_URL,
  allowedHosts: ["www.data1window.kr"],
  credentials: [],
  operations: dataOneWindowOperations,
  downloadPolicy: {
    optInEnvVar: "DATA_ONE_WINDOW_ALLOW_DOWNLOADS",
    defaultMaxBytes: 1_048_576,
    hardMaxBytes: 1_048_576,
  },
};
