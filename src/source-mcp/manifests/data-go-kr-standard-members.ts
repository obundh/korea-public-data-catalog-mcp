import { createHash } from "node:crypto";

import rawSeal from "../generated/data-go-kr-standard-members-runtime-seal.json" with { type: "json" };

import type { StreamableJsonlProjectionSeal } from "../streaming-jsonl.js";
import type { SourceManifest } from "../types.js";

const HOST = "www.data.go.kr";
const CATALOG_URL =
  "https://www.data.go.kr/tcs/dss/selectDataSetList.do?dType=STD&keyword=&sort=updtDt&perPage=500&currentPage=1";
const EXPECTED_SOURCE_BUNDLE_SHA256 =
  "d3f8cf0b14281ebd5efa9afe7087687842984590832e74aab566e6bee7943531";
const EXPECTED_SEAL_PAYLOAD_SHA256 =
  "a8ce2b6d9383bdd34b03791ae5ebb93ea92d5b5e9ba1b6abffd30449f2bdcfeb";
const EXPECTED_FULL_EVIDENCE_SHA256 =
  "d1a6b9bcb82f286a891434a1bea83a08f487b31a57a1aaf9a944d98bae8be5f3";
const EXPECTED_RUNTIME_PROJECTION_SHA256 =
  "24078d1d9c904faee9476ae1f8b95f51ab89c504bd49d90d42870d1db049095f";

export interface StandardMemberFileProjection {
  member_id: string;
  member_detail_id: string;
  parent_definition_id: string;
  record_type: "STD_MEMBER";
  title: string;
  provider_name: string;
  landing_url: string;
  source_modified_at: string | null;
  payload_sha256: string;
  checklist_status: "UNASSESSED";
  callable: false;
  operation_id: null;
  operation_arguments: null;
  file_body_embedded: false;
  file_access_callable: false;
  navigation_callable: false;
}

export interface StandardDefinitionProjection {
  definition_id: string;
  data_go_kr_standard_id: string;
  title: string;
  description: string;
  classification: string;
  landing_url: string;
  reported_member_count: number;
  member_count_source: "DETAIL_HEADING" | "ENUMERATED_HIDDEN_FRAGMENT";
  zero_member_detail_layout: boolean;
  member_files: StandardMemberFileProjection[];
  callable: false;
  operation_id: null;
  operation_arguments: null;
  file_bodies_embedded: false;
  member_files_callable: false;
  navigation_callable: false;
}

interface FullEvidenceSeal {
  format: "JSONL";
  schema_version: "data-go-kr-standard-members-full-evidence-v1";
  relative_path: string;
  sha256: string;
  byte_length: number;
  line_count: number;
  max_line_bytes: number;
}

export interface StandardMembersRuntimeSeal {
  contract_version: "data-go-kr-standard-members-runtime-seal-v1";
  official_source_id: "data-go-kr-standard-members";
  official_catalog_url: string;
  source_bundle_payload_sha256: string;
  provenance: {
    run_id: string;
    preceding_identical_run_id: string;
    epoch_id: string;
    collector_version: string;
    parser_version: string;
    run_report_path: string;
    run_report_sha256: string;
    preceding_run_report_path: string;
    preceding_run_report_sha256: string;
    convergence_report_path: string;
    convergence_report_sha256: string;
    source_registry_review_state: "CONVERGED";
    latest_two_run_ids: string[];
    latest_snapshot_membership_used_instead_of_mutable_active_rows: true;
    latest_snapshot_identity_sha256: string;
    preceding_snapshot_identity_sha256: string;
    latest_snapshot_semantic_sha256: string;
    definition_audit_sha256: string;
    raw_artifact_occurrence_count: number;
    raw_artifact_occurrence_byte_length: number;
    raw_artifact_aggregate_sha256: string;
    preceding_raw_artifact_aggregate_sha256: string;
    definition_catalog_artifact_sha256: string;
  };
  coverage: {
    catalog_enumeration_status: "CONVERGED";
    runtime_status: "CATALOG_ONLY";
    definition_count: number;
    definition_with_members_count: number;
    zero_member_definition_count: number;
    member_relationship_count: number;
    unique_provider_name_count: number;
    official_reported_global_member_count: number;
    exhaustively_enumerated_member_count: number;
    accepted_global_counter_delta: number;
    reconciliation_status: "EVIDENCE_ACCEPTED";
    reconciliation_consecutive_runs: number;
    hidden_fragment_definition_count: number;
    hidden_fragment_member_count: number;
    maximum_members_per_definition: number;
    definition_classification_counts: Record<string, number>;
    member_classification_counts: Record<string, number>;
    executable_remote_operation_count: 0;
    callable_member_file_count: 0;
    nationwide_public_data_coverage: false;
    standard_definition_member_list_scope_only: true;
    files_or_navigation_callable: false;
    scope_statement: string;
  };
  runtime_policy: {
    catalog_only: true;
    operations: [];
    credentials: [];
    all_definitions_callable: false;
    all_member_files_callable: false;
    file_body_access_supported: false;
    navigation_supported: false;
    network_used_for_local_catalog_tools: false;
    unknown_operation_rejected_before_network: true;
  };
  full_evidence: FullEvidenceSeal;
  runtime_projection: StreamableJsonlProjectionSeal;
  generated_payload_sha256: string;
}

export const standardMembersRuntimeSeal =
  rawSeal as unknown as StandardMembersRuntimeSeal;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function payloadHash(seal: StandardMembersRuntimeSeal): string {
  const { generated_payload_sha256: _hash, ...payload } = seal;
  return sha256(JSON.stringify(payload));
}

function validateRuntimeSeal(seal: StandardMembersRuntimeSeal): void {
  const provenance = seal.provenance;
  const coverage = seal.coverage;
  const full = seal.full_evidence;
  const projection = seal.runtime_projection;
  const definitionClasses = Object.keys(
    coverage.definition_classification_counts,
  ).sort();
  const memberClasses = Object.keys(
    coverage.member_classification_counts,
  ).sort();
  if (
    seal.contract_version !==
      "data-go-kr-standard-members-runtime-seal-v1" ||
    seal.official_source_id !== "data-go-kr-standard-members" ||
    seal.official_catalog_url !== CATALOG_URL ||
    seal.source_bundle_payload_sha256 !== EXPECTED_SOURCE_BUNDLE_SHA256 ||
    seal.generated_payload_sha256 !== EXPECTED_SEAL_PAYLOAD_SHA256 ||
    payloadHash(seal) !== EXPECTED_SEAL_PAYLOAD_SHA256 ||
    provenance.run_id !==
      "data-go-kr-standard-members-full-20260718141211319" ||
    provenance.preceding_identical_run_id !==
      "data-go-kr-standard-members-full-20260718140955498" ||
    provenance.epoch_id !== "kr-public-data-2026-07-18" ||
    provenance.collector_version !==
      "data-go-kr-standard-member-crawler-v1" ||
    provenance.parser_version !== "cheerio-standard-member-parser-v1" ||
    provenance.run_report_sha256 !==
      "0a155404a223e70ee9050b080f99445c3370cbcb5fa4ec73a15028a8908b6880" ||
    provenance.preceding_run_report_sha256 !==
      "6490b7075fb46b07e7a93688db3a4c8a0fa538335c9cd20952cdf027deb810db" ||
    provenance.convergence_report_sha256 !==
      "1449e1d0899fb19b51a77172c80d134ab6526cd71907a5dbfd7e5d0718bea61b" ||
    provenance.source_registry_review_state !== "CONVERGED" ||
    JSON.stringify(provenance.latest_two_run_ids) !==
      JSON.stringify([
        "data-go-kr-standard-members-full-20260718141211319",
        "data-go-kr-standard-members-full-20260718140955498",
      ]) ||
    provenance.latest_snapshot_membership_used_instead_of_mutable_active_rows !==
      true ||
    provenance.latest_snapshot_identity_sha256 !==
      "7df2b3364b8be94044cb20590fe9cb19f38e677de34a119fc48d984a97a6816a" ||
    provenance.preceding_snapshot_identity_sha256 !==
      provenance.latest_snapshot_identity_sha256 ||
    provenance.latest_snapshot_semantic_sha256 !==
      "8194ff5e7d623dd6a080ff583f08feea249afb410726ff4bcc750a474ee72afc" ||
    provenance.definition_audit_sha256 !==
      "08e162aa1c1f22c5aa4d02f186b7ac6988d973b31e0fd26600843c6dced9cf67" ||
    provenance.raw_artifact_occurrence_count !== 2_819 ||
    provenance.raw_artifact_occurrence_byte_length !== 181_838_537 ||
    provenance.raw_artifact_aggregate_sha256 !==
      "6435a6f008092d5c82c8cccf3e28fa809ab860327a3bac8fc9b59c752264cced" ||
    provenance.preceding_raw_artifact_aggregate_sha256 !==
      "8a304bff6f30a6b9df313da1e028b1b65922f0c112eb2a692bc01ee535f556b4" ||
    provenance.definition_catalog_artifact_sha256 !==
      "6f032eb8c0163013564371435e70c6e717296cd23ae8e7453925e6721398c317" ||
    coverage.catalog_enumeration_status !== "CONVERGED" ||
    coverage.runtime_status !== "CATALOG_ONLY" ||
    coverage.definition_count !== 300 ||
    coverage.definition_with_members_count !== 179 ||
    coverage.zero_member_definition_count !== 121 ||
    coverage.member_relationship_count !== 12_434 ||
    coverage.unique_provider_name_count !== 497 ||
    coverage.official_reported_global_member_count !== 12_433 ||
    coverage.exhaustively_enumerated_member_count !== 12_434 ||
    coverage.accepted_global_counter_delta !== 1 ||
    coverage.reconciliation_status !== "EVIDENCE_ACCEPTED" ||
    coverage.reconciliation_consecutive_runs !== 3 ||
    coverage.hidden_fragment_definition_count !== 124 ||
    coverage.hidden_fragment_member_count !== 57 ||
    coverage.maximum_members_per_definition !== 348 ||
    definitionClasses.length !== 14 ||
    JSON.stringify(definitionClasses) !== JSON.stringify(memberClasses) ||
    Object.values(coverage.definition_classification_counts).reduce(
      (sum, count) => sum + count,
      0,
    ) !== 300 ||
    Object.values(coverage.member_classification_counts).reduce(
      (sum, count) => sum + count,
      0,
    ) !== 12_434 ||
    coverage.executable_remote_operation_count !== 0 ||
    coverage.callable_member_file_count !== 0 ||
    coverage.nationwide_public_data_coverage !== false ||
    coverage.standard_definition_member_list_scope_only !== true ||
    coverage.files_or_navigation_callable !== false ||
    seal.runtime_policy.catalog_only !== true ||
    seal.runtime_policy.operations.length !== 0 ||
    seal.runtime_policy.credentials.length !== 0 ||
    seal.runtime_policy.all_definitions_callable !== false ||
    seal.runtime_policy.all_member_files_callable !== false ||
    seal.runtime_policy.file_body_access_supported !== false ||
    seal.runtime_policy.navigation_supported !== false ||
    seal.runtime_policy.network_used_for_local_catalog_tools !== false ||
    seal.runtime_policy.unknown_operation_rejected_before_network !== true ||
    full.format !== "JSONL" ||
    full.schema_version !==
      "data-go-kr-standard-members-full-evidence-v1" ||
    full.sha256 !== EXPECTED_FULL_EVIDENCE_SHA256 ||
    full.relative_path !==
      `inventory/exports/data-go-kr-standard-members-source-evidence-${EXPECTED_FULL_EVIDENCE_SHA256}.jsonl` ||
    full.byte_length !== 8_796_334 ||
    full.line_count !== 301 ||
    full.max_line_bytes !== 248_119 ||
    projection.format !== "JSONL" ||
    projection.schema_version !==
      "data-go-kr-standard-members-runtime-definition-v1" ||
    projection.relative_asset_path !==
      "assets/catalogs/data-go-kr-standard-members.jsonl" ||
    projection.sha256 !== EXPECTED_RUNTIME_PROJECTION_SHA256 ||
    projection.byte_length !== 8_771_381 ||
    projection.line_count !== 300 ||
    projection.max_line_bytes !== 248_050
  ) {
    throw new Error(
      "Standard-members runtime seal changed; regenerate twice and re-audit before registration",
    );
  }
}

validateRuntimeSeal(standardMembersRuntimeSeal);

export const dataGoKrStandardMembersManifest: SourceManifest = {
  manifestVersion: "source-mcp-manifest-v0.1",
  sourceId: "data-go-kr-standard-members",
  displayName: "공공데이터포털 표준데이터 제공기관 목록 MCP",
  status: "experimental",
  owner: "행정안전부·공공데이터활용지원센터",
  description:
    "전수 수집이 수렴한 300개 표준데이터 정의와 12,434개 개별 제공기관 파일 관계를 해시 봉인된 로컬 카탈로그로 검색합니다. 전국 모든 공공데이터 범위가 아니며 파일 본문, 다운로드, API 또는 페이지 이동은 호출하지 않습니다.",
  officialGuideUrl: CATALOG_URL,
  allowedHosts: [HOST],
  credentials: [],
  operations: [],
  downloadPolicy: {
    optInEnvVar: "DATA_GO_KR_STANDARD_MEMBERS_ALLOW_DOWNLOADS",
    defaultMaxBytes: 1,
    hardMaxBytes: 1,
  },
};
