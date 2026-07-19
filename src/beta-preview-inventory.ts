import { createHash } from "node:crypto";

import {
  LEGAL_POLICY_VERSION,
  type PublicDataRightsAssessment,
  type PublicMetadataPrivacyAssessment,
} from "./legal-compliance.js";
import type {
  DesignProductInput,
  DownstreamDataClearanceRequirement,
  FeasibilityInput,
  InventoryExactAlias,
  InventoryJoinKey,
  InventoryRecordSummary,
  InventorySnapshotIdentity,
  PublicDataRecordKind,
  RecommendCombinationInput,
  SearchDatasetsInput,
} from "./public-data-inventory.js";

const BETA_PREVIEW_VERSION = "bundled-beta-preview-v1";
const BETA_PREVIEW_SOURCE_ID = "data-go-kr-bundled-beta-preview";
const BETA_PREVIEW_CUTOFF_AT = "2026-07-19";
const BETA_PREVIEW_BASE_URL = "https://www.data.go.kr/";
const BETA_PREVIEW_ENUMERATION_URL =
  "https://www.data.go.kr/tcs/dss/selectDataSetList.do";

interface BetaPreviewSeed {
  external_id: string;
  title: string;
  provider: string;
  classification: string;
  access_type: "FILE" | "API";
  formats: string[];
  update_cycle: string | null;
  geographic_coverage: string;
  official_url: string;
  source_declared_license_label: string;
  keywords: string[];
}

// These entries are intentionally small and hand-curated. They contain only
// factual metadata fields and official landing-page links observed in the
// public data.go.kr catalog snapshot. No source descriptions, schemas, sample
// values, credentials, or downloaded data are bundled here.
const BETA_PREVIEW_SEEDS: readonly BetaPreviewSeed[] = Object.freeze([
  {
    external_id: "15000563",
    title: "국립중앙의료원_전국 응급의료기관 정보 조회 서비스",
    provider: "국립중앙의료원",
    classification: "보건의료 - 보건의료",
    access_type: "API",
    formats: ["XML"],
    update_cycle: null,
    geographic_coverage: "전국",
    official_url: "https://www.data.go.kr/data/15000563/openapi.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["응급실", "응급의료", "병원", "의료기관", "전국"],
  },
  {
    external_id: "15047085",
    title: "서울특별시_공원(공원율) 통계",
    provider: "서울특별시",
    classification: "환경기상 - 자연",
    access_type: "FILE",
    formats: ["XLSX"],
    update_cycle: "수시",
    geographic_coverage: "대한민국 서울특별시",
    official_url: "https://www.data.go.kr/data/15047085/fileData.do",
    source_declared_license_label: "공공저작물 : 출처표시 (제 1유형)",
    keywords: ["공원", "녹지", "자연", "생활권", "서울"],
  },
  {
    external_id: "15096534",
    title: "대구광역시 북구_공유개방 주차장 현황",
    provider: "대구광역시 북구",
    classification: "교통물류 - 물류등기타",
    access_type: "FILE",
    formats: ["CSV"],
    update_cycle: "연간",
    geographic_coverage: "대한민국 대구광역시 북구",
    official_url: "https://www.data.go.kr/data/15096534/fileData.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["주차장", "주차", "공유", "개방", "대구"],
  },
  {
    external_id: "15099377",
    title: "서울특별시_행정동별 버스 총 승차 승객수 정보",
    provider: "서울특별시",
    classification: "교통물류 - 도로",
    access_type: "FILE",
    formats: ["CSV"],
    update_cycle: "수시",
    geographic_coverage: "대한민국 서울특별시",
    official_url: "https://www.data.go.kr/data/15099377/fileData.do",
    source_declared_license_label: "제3자 권리 포함 : 저작권 표시/공공저작물 : 출처표시 (제 1유형)",
    keywords: ["버스", "승객수", "승차", "행정동", "서울"],
  },
  {
    external_id: "15057151",
    title: "경기도_배수펌프장 현황",
    provider: "경기도",
    classification: "국토관리 - 수자원",
    access_type: "API",
    formats: ["XML"],
    update_cycle: null,
    geographic_coverage: "대한민국 경기도",
    official_url: "https://www.data.go.kr/data/15057151/openapi.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["배수펌프장", "배수", "침수", "수방", "경기도"],
  },
  {
    external_id: "15128034",
    title: "보건복지부_어린이집 현황",
    provider: "보건복지부",
    classification: "사회복지 - 보육·가족및여성",
    access_type: "FILE",
    formats: ["CSV"],
    update_cycle: "연간",
    geographic_coverage: "대한민국",
    official_url: "https://www.data.go.kr/data/15128034/fileData.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["어린이집", "보육", "유아", "가족", "복지"],
  },
  {
    external_id: "15130537",
    title: "서울시설공단_자동차전용도로 침수 기록",
    provider: "서울시설공단",
    classification: "교통물류 - 도로",
    access_type: "FILE",
    formats: ["CSV"],
    update_cycle: "연간",
    geographic_coverage: "대한민국 서울특별시",
    official_url: "https://www.data.go.kr/data/15130537/fileData.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["침수", "홍수", "재난", "도로", "서울"],
  },
  {
    external_id: "15057210",
    title: "기상청_지상(종관, ASOS) 시간자료 조회서비스",
    provider: "기상청",
    classification: "과학기술 - 과학기술연구",
    access_type: "API",
    formats: ["JSON", "XML"],
    update_cycle: null,
    geographic_coverage: "대한민국(공식 페이지에서 지점 범위 재확인 필요)",
    official_url: "https://www.data.go.kr/data/15057210/openapi.do",
    source_declared_license_label: "제3자 권리 포함 : 저작권 표시/공공저작물 : 출처표시 (제 1유형)",
    keywords: ["날씨", "기상", "ASOS", "기온", "강수"],
  },
  {
    external_id: "15139580",
    title: "경상북도 포항시_지역별 생활 인구 현황",
    provider: "경상북도 포항시",
    classification: "공공행정 - 국가통계",
    access_type: "API",
    formats: ["JSON"],
    update_cycle: null,
    geographic_coverage: "대한민국 경상북도 포항시",
    official_url: "https://www.data.go.kr/data/15139580/openapi.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["인구", "생활인구", "통계", "지역", "포항"],
  },
  {
    external_id: "15142599",
    title: "기후에너지환경부 국립환경과학원_환경영향평가 대기질정보",
    provider: "기후에너지환경부 국립환경과학원",
    classification: "환경기상 - 대기",
    access_type: "API",
    formats: ["JSON", "XML"],
    update_cycle: null,
    geographic_coverage: "대한민국",
    official_url: "https://www.data.go.kr/data/15142599/openapi.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["대기질", "미세먼지", "환경", "기후", "평가"],
  },
  {
    external_id: "15151674",
    title: "충청남도교육청 충청남도예산교육지원청_관내 학교 현황",
    provider: "충청남도교육청 충청남도예산교육지원청",
    classification: "교육 - 교육일반",
    access_type: "FILE",
    formats: ["CSV"],
    update_cycle: "연간",
    geographic_coverage: "대한민국 충청남도 예산군",
    official_url: "https://www.data.go.kr/data/15151674/fileData.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["학교", "교육", "학교현황", "예산", "충남"],
  },
  {
    external_id: "3043726",
    title: "부산광역시 연제구_약국 현황",
    provider: "부산광역시 연제구",
    classification: "식품건강 - 식품의약안전",
    access_type: "FILE",
    formats: ["CSV"],
    update_cycle: "연간",
    geographic_coverage: "대한민국 부산광역시 연제구",
    official_url: "https://www.data.go.kr/data/3043726/fileData.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["약국", "의약품", "보건", "건강", "부산"],
  },
  {
    external_id: "15110767",
    title: "충청북도 충주시_대피시설",
    provider: "충청북도 충주시",
    classification: "재난안전 - 안전관리",
    access_type: "API",
    formats: ["JSON", "XML"],
    update_cycle: null,
    geographic_coverage: "대한민국 충청북도 충주시",
    official_url: "https://www.data.go.kr/data/15110767/openapi.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["대피소", "대피시설", "재난", "안전", "충주"],
  },
  {
    external_id: "15124003",
    title: "국토교통부_공동주택가격정보(WMS/WFS/속성정보)",
    provider: "국토교통부",
    classification: "국토관리 - 지역및도시",
    access_type: "API",
    formats: ["JSON", "XML"],
    update_cycle: null,
    geographic_coverage: "전국",
    official_url: "https://www.data.go.kr/data/15124003/openapi.do",
    source_declared_license_label: "이용허락범위 제한 없음",
    keywords: ["공동주택", "아파트", "주택가격", "부동산", "전국"],
  },
]);

const THIRD_PARTY_RIGHTS_RECORD_IDS = new Set(["15057210", "15099377"]);
const NATIONWIDE_RECORD_IDS = new Set(["15000563", "15124003"]);
const UNKNOWN_REGION_RECORD_IDS = new Set(["15057210", "15128034", "15142599"]);

type BetaGeographicScope = "NATIONWIDE" | "LOCAL" | "UNKNOWN";

function geographicScope(seed: BetaPreviewSeed): BetaGeographicScope {
  if (NATIONWIDE_RECORD_IDS.has(seed.external_id)) return "NATIONWIDE";
  if (UNKNOWN_REGION_RECORD_IDS.has(seed.external_id)) return "UNKNOWN";
  return "LOCAL";
}

export interface BetaPreviewRightsAssessment
  extends PublicDataRightsAssessment {
  rights_status: "SOURCE_LABEL_UNVERIFIED";
  source_declared_license_label: string;
  source_label_observed_at: string;
  source_label_is_legal_approval: false;
  current_terms_check_required: true;
  third_party_rights_review_required: boolean;
}

export interface BetaPreviewRecordSummary
  extends Omit<InventoryRecordSummary, "rights"> {
  rights: BetaPreviewRightsAssessment;
  beta_preview: {
    release_channel: "BETA_PREVIEW";
    reference_only: true;
    actual_data_values_included: false;
    source_description_copied: false;
    schema_verified: false;
    join_keys_verified: false;
    currentness_guaranteed: false;
    completeness_guaranteed: false;
    official_endorsement_claimed: false;
    geographic_scope: BetaGeographicScope;
    geographic_coverage_basis:
      | "SOURCE_METADATA"
      | "TITLE_OR_PROVIDER_INFERENCE"
      | "UNVERIFIED";
  };
}

export interface BetaPreviewSearchHit extends BetaPreviewRecordSummary {
  score: number;
  reference_status: "REFERENCE_CANDIDATE_ONLY";
}

export interface BetaPreviewSearchResult {
  snapshot: InventorySnapshotIdentity;
  query: string;
  result_basis: "DATASET";
  total: number;
  limit: number;
  offset: number;
  items: BetaPreviewSearchHit[];
  non_data_excluded: true;
  beta_scope: {
    release_channel: "BETA_PREVIEW";
    curated_examples_only: true;
    is_national_total: false;
    completeness_claimed: false;
  };
}

export interface BetaPreviewDatasetDetails {
  snapshot: InventorySnapshotIdentity;
  requested_id: string;
  match_basis: "CANONICAL_RECORD_ID" | "IDENTITY_KEY";
  identity_match_count: 1;
  record: BetaPreviewRecordSummary;
  linked: {
    datasets: BetaPreviewRecordSummary[];
    access_units: BetaPreviewRecordSummary[];
    operations: BetaPreviewRecordSummary[];
    relations: BetaPreviewRecordSummary[];
    truncated: false;
  };
  deduplication_basis: "NO_BETA_DEDUPLICATION_CLAIM";
}

export interface BetaPreviewRecommendation {
  snapshot: InventorySnapshotIdentity;
  goal: string;
  data_needs: string[];
  regions: string[];
  recommendation_status: "REFERENCE_CANDIDATES_ONLY";
  recommended_datasets: Array<
    BetaPreviewSearchHit & {
      matched_needs: string[];
      recommendation_reason: string;
    }
  >;
  unmet_needs: string[];
  join_plan: Array<{
    left_id: string;
    right_id: string;
    shared_keys: [];
    assessment: "NO_VERIFIED_KEY";
  }>;
  combination_steps: string[];
  limitations: string[];
  downstream_data_clearance: DownstreamDataClearanceRequirement;
  deduplication_basis: "NO_BETA_DEDUPLICATION_CLAIM";
}

function normalized(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase("ko-KR");
}

function nonEmptyStrings(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  return [
    ...new Set(
      values.map((value) => value.normalize("NFKC").trim()).filter(Boolean),
    ),
  ];
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error("pagination values must be non-negative integers");
  }
  return Math.min(value, maximum);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function downstreamDataClearanceRequirement(): DownstreamDataClearanceRequirement {
  return {
    status: "REQUIRED",
    reason_code: "DOWNSTREAM_DATA_CLEARANCE_REQUIRED",
    assessment_scope: "METADATA_DISCOVERY_AND_PLANNING_ONLY",
    authorization_effect: "NO_DOWNSTREAM_DATA_USE_AUTHORIZATION",
    separate_review_required: {
      actual_data_acquisition: true,
      commercial_use: true,
      modification_or_processing: true,
      dataset_combination: true,
      personal_data_processing_lawfulness: true,
    },
    required_review_sources: ["CURRENT_PROVIDER_TERMS", "LEGAL_REVIEW"],
  };
}

function privacyAssessment(): PublicMetadataPrivacyAssessment {
  return {
    policy_version: LEGAL_POLICY_VERSION,
    actual_data_values_collected: false,
    public_text_status: "NOT_DETECTED",
    redaction_categories: [],
    potential_personal_data_fields: [],
  };
}

function rightsAssessment(seed: BetaPreviewSeed): BetaPreviewRightsAssessment {
  const thirdPartyRights = THIRD_PARTY_RIGHTS_RECORD_IDS.has(seed.external_id);
  return {
    policy_version: LEGAL_POLICY_VERSION,
    license_status: thirdPartyRights ? "THIRD_PARTY_REVIEW" : "MANUAL_REVIEW",
    license_type: "SOURCE_SPECIFIC_UNREVIEWED",
    raw_license: seed.source_declared_license_label,
    license_evidence_url: seed.official_url,
    license_checked_at: null,
    attribution_required: true,
    attribution_text: `출처: ${seed.provider} (${seed.official_url})`,
    commercial_use_allowed: null,
    modification_allowed: null,
    ai_training_addendum: false,
    ai_training_only: false,
    third_party_rights_status: thirdPartyRights ? "PRESENT" : "NOT_STATED",
    public_disclosure_scope: "FACTUAL_METADATA_AND_OFFICIAL_LINK",
    provider_confirmation_required: true,
    verified_terms_evidence: false,
    recommendation_eligible: false,
    actual_data_values_collected: false,
    rights_status: "SOURCE_LABEL_UNVERIFIED",
    source_declared_license_label: seed.source_declared_license_label,
    source_label_observed_at: BETA_PREVIEW_CUTOFF_AT,
    source_label_is_legal_approval: false,
    current_terms_check_required: true,
    third_party_rights_review_required: thirdPartyRights,
  };
}

function recordFromSeed(seed: BetaPreviewSeed): BetaPreviewRecordSummary {
  const apiUnknown = seed.access_type === "API";
  const scope = geographicScope(seed);
  const thirdPartyRights = THIRD_PARTY_RIGHTS_RECORD_IDS.has(seed.external_id);
  return {
    canonical_record_id: `beta-data-go-kr-${seed.external_id}`,
    identity_key: `data.go.kr:data:${seed.external_id}`,
    logical_dataset_identity_key: `data.go.kr:data:${seed.external_id}`,
    record_kind: "dataset",
    title: seed.title,
    description:
      "공식 랜딩 페이지로 연결하기 위해 베타 예시 목록에 재구성한 정적 메타데이터 항목입니다.",
    classification: seed.classification,
    access_type: seed.access_type,
    status: "REFERENCE_ONLY",
    exclusion_reason: null,
    provider: {
      code: null,
      name: seed.provider,
      official_owner: seed.provider,
    },
    source: {
      source_id: BETA_PREVIEW_SOURCE_ID,
      source_name: "공공데이터포털 정적 베타 예시",
      authority_level: "OFFICIAL_PORTAL_INDEX",
      base_url: BETA_PREVIEW_BASE_URL,
      enumeration_url: BETA_PREVIEW_ENUMERATION_URL,
      review_state: "BETA_REFERENCE_ONLY",
    },
    official_url: seed.official_url,
    formats: [...seed.formats],
    update_cycle: seed.update_cycle,
    temporal_coverage: null,
    geographic_coverage: seed.geographic_coverage,
    license: `출처 표기(현재 조건 재확인 필요): ${seed.source_declared_license_label}`,
    rights: rightsAssessment(seed),
    privacy: privacyAssessment(),
    authentication: {
      required: null,
      environment_variable: null,
    },
    fields: {
      names: [],
      authoritative: false,
    },
    join_keys: [] as InventoryJoinKey[],
    exact_aliases: [] as InventoryExactAlias[],
    blockers: [
      "CURRENT_PROVIDER_TERMS_REVIEW_REQUIRED",
      "CURRENT_AVAILABILITY_NOT_VERIFIED",
      "SCHEMA_NOT_BUNDLED_OR_VERIFIED",
      "JOIN_KEYS_NOT_VERIFIED",
      ...(thirdPartyRights ? ["THIRD_PARTY_RIGHTS_REVIEW_REQUIRED"] : []),
      ...(apiUnknown ? ["AUTHENTICATION_REQUIREMENT_UNKNOWN"] : []),
    ],
    uncertainties: [
      "BETA_SAMPLE_NOT_NATIONAL_INVENTORY",
      "SOURCE_DECLARED_LICENSE_LABEL_IS_NOT_LEGAL_APPROVAL",
      "METADATA_CURRENTNESS_NOT_GUARANTEED",
      "GEOGRAPHIC_COVERAGE_INFERRED_FROM_TITLE_OR_PROVIDER",
    ],
    beta_preview: {
      release_channel: "BETA_PREVIEW",
      reference_only: true,
      actual_data_values_included: false,
      source_description_copied: false,
      schema_verified: false,
      join_keys_verified: false,
      currentness_guaranteed: false,
      completeness_guaranteed: false,
      official_endorsement_claimed: false,
      geographic_scope: scope,
      geographic_coverage_basis:
        scope === "NATIONWIDE"
          ? "SOURCE_METADATA"
          : scope === "LOCAL"
            ? "TITLE_OR_PROVIDER_INFERENCE"
            : "UNVERIFIED",
    },
  };
}

function seedSearchText(seed: BetaPreviewSeed): string {
  return normalized(
    [
      seed.title,
      seed.provider,
      seed.classification,
      seed.access_type,
      seed.geographic_coverage,
      ...seed.formats,
      ...seed.keywords,
    ].join(" "),
  );
}

function queryTokens(query: string): string[] {
  return nonEmptyStrings(
    normalized(query)
      .split(/[\s_/(),·-]+/u)
      .filter((token) => token.length > 0),
  );
}

function relevanceScore(seed: BetaPreviewSeed, query: string): number | null {
  if (!query.trim()) return 1;
  const text = seedSearchText(seed);
  const tokens = queryTokens(query);
  if (tokens.length === 0) return 1;
  const matching = tokens.filter((token) => text.includes(token));
  if (matching.length === 0) return null;
  const title = normalized(seed.title);
  const provider = normalized(seed.provider);
  const keywordSet = seed.keywords.map(normalized);
  let score = matching.length / tokens.length;
  for (const token of matching) {
    if (title.includes(token)) score += 2;
    if (provider.includes(token)) score += 0.75;
    if (keywordSet.some((keyword) => keyword.includes(token) || token.includes(keyword))) {
      score += 1;
    }
  }
  return Number(score.toFixed(6));
}

function matchesAny(haystack: string, values: readonly string[] | undefined): boolean {
  const needles = nonEmptyStrings(values).map(normalized);
  if (needles.length === 0) return true;
  const normalizedHaystack = normalized(haystack);
  return needles.some(
    (needle) =>
      normalizedHaystack.includes(needle) || needle.includes(normalizedHaystack),
  );
}

function regionDisposition(
  record: BetaPreviewRecordSummary,
  requestedRegions: readonly string[] | undefined,
): "MATCH" | "UNCERTAIN" | "CONFLICT" {
  const regions = nonEmptyStrings(requestedRegions);
  if (regions.length === 0) return "MATCH";
  if (record.beta_preview.geographic_scope === "NATIONWIDE") return "MATCH";
  const coverage = normalized(record.geographic_coverage ?? "");
  if (regions.some((region) => coverage.includes(normalized(region)))) return "MATCH";
  return record.beta_preview.geographic_scope === "LOCAL"
    ? "CONFLICT"
    : "UNCERTAIN";
}

function pairwise<T>(items: readonly T[]): Array<[T, T]> {
  const pairs: Array<[T, T]> = [];
  for (let left = 0; left < items.length; left += 1) {
    for (let right = left + 1; right < items.length; right += 1) {
      const leftItem = items[left];
      const rightItem = items[right];
      if (leftItem !== undefined && rightItem !== undefined) {
        pairs.push([leftItem, rightItem]);
      }
    }
  }
  return pairs;
}

const BETA_CONTENT_SHA256 = createHash("sha256")
  .update(JSON.stringify(BETA_PREVIEW_SEEDS), "utf8")
  .digest("hex");

const BETA_SNAPSHOT: InventorySnapshotIdentity = Object.freeze({
  index_version: BETA_PREVIEW_VERSION,
  snapshot_version: "bundled-static-metadata-examples-v1",
  epoch_id: "bundled-beta-preview-2026-07-19",
  cutoff_at: BETA_PREVIEW_CUTOFF_AT,
  content_sha256: BETA_CONTENT_SHA256,
  summary_sha256: BETA_CONTENT_SHA256,
  legal_policy_version: LEGAL_POLICY_VERSION,
  legal_gate_passed: false,
  legal_contact_uri: null,
});

export class BetaPreviewInventory {
  readonly snapshot: InventorySnapshotIdentity = BETA_SNAPSHOT;
  readonly releaseChannel = "BETA_PREVIEW" as const;
  private readonly records = BETA_PREVIEW_SEEDS.map(recordFromSeed);
  private closed = false;

  close(): void {
    this.closed = true;
  }

  coverage() {
    this.assertOpen();
    const recordCount = this.records.length;
    return {
      snapshot: this.snapshot,
      release_channel: this.releaseChannel,
      count_source: "BUNDLED_BETA_PREVIEW" as const,
      count_scope: "CURATED_EXAMPLES_ONLY" as const,
      is_national_total: false as const,
      national_total_known: false as const,
      completeness_claimed: false as const,
      source_count: 1,
      sources_with_records: 1,
      raw_observation_count: 0,
      typed_projection_count: recordCount,
      emitted_record_count: recordCount,
      record_count: recordCount,
      record_kind_counts: {
        dataset: recordCount,
        access_unit: 0,
        operation: 0,
        relation: 0,
        non_data: 0,
      } satisfies Record<PublicDataRecordKind, number>,
      status_counts: { REFERENCE_ONLY: recordCount },
      join_key_count: 0,
      exact_alias_count: 0,
      exact_alias_evidence_count: 0,
      alias_collapsed_count: 0,
      hard_blocker_count: recordCount,
      blocker_record_count: recordCount,
      metadata_gap_record_count: recordCount,
      data_access_unit_count_before_dedup: 0,
      data_access_unit_count_after_dedup: 0,
      access_unit_count: 0,
      logical_dataset_count_before_dedup: recordCount,
      logical_dataset_count_after_dedup: recordCount,
      logical_dataset_count: recordCount,
      network_access: false as const,
      actual_data_values_included: false as const,
    };
  }

  getCoverageStatus() {
    return this.coverage();
  }

  listSources(
    options: {
      query?: string;
      authority_levels?: string[];
      review_states?: string[];
      enabled?: boolean;
      only_with_records?: boolean;
      limit?: number;
      offset?: number;
    } = {},
  ) {
    this.assertOpen();
    const limit = boundedInteger(options.limit, 50, 200);
    const offset = boundedInteger(options.offset, 0, 1_000_000_000);
    const searchable = normalized(
      "공공데이터포털 행정안전부 공공데이터활용지원센터 data.go.kr",
    );
    const queryMatches =
      !options.query?.trim() || searchable.includes(normalized(options.query));
    const authorityMatches =
      nonEmptyStrings(options.authority_levels).length === 0 ||
      matchesAny("OFFICIAL_PORTAL_INDEX", options.authority_levels);
    const reviewMatches =
      nonEmptyStrings(options.review_states).length === 0 ||
      matchesAny("BETA_REFERENCE_ONLY", options.review_states);
    const enabledMatches = options.enabled === undefined || options.enabled;
    const visible = queryMatches && authorityMatches && reviewMatches && enabledMatches;
    const allSources = visible
      ? [
          {
            source_id: BETA_PREVIEW_SOURCE_ID,
            name: "공공데이터포털 정적 베타 예시",
            official_owner: "행정안전부·공공데이터활용지원센터",
            official_urls: {
              base: BETA_PREVIEW_BASE_URL,
              enumeration: BETA_PREVIEW_ENUMERATION_URL,
            },
            authority_level: "OFFICIAL_PORTAL_INDEX",
            collector_type: "BUNDLED_STATIC_PREVIEW",
            review_state: "BETA_REFERENCE_ONLY",
            enabled: true,
            coverage: {
              records: this.records.length,
              datasets: this.records.length,
              access_units: 0,
              operations: 0,
              relations: 0,
              non_data: 0,
              blockers: this.records.length,
            },
          },
        ]
      : [];
    return {
      snapshot: this.snapshot,
      release_channel: this.releaseChannel,
      total: allSources.length,
      limit,
      offset,
      sources: cloneJson(allSources.slice(offset, offset + limit)),
      scope_notice: {
        curated_examples_only: true,
        is_national_source_total: false,
        completeness_claimed: false,
      },
    };
  }

  searchDatasets(input: SearchDatasetsInput = {}): BetaPreviewSearchResult {
    this.assertOpen();
    const limit = boundedInteger(input.limit, 20, 100);
    const offset = boundedInteger(input.offset, 0, 1_000_000_000);
    const query = input.query?.normalize("NFKC").trim() ?? "";
    const requestedKinds = nonEmptyStrings(input.record_kinds) as PublicDataRecordKind[];
    const kindMatches =
      requestedKinds.length === 0 || requestedKinds.includes("dataset");
    let candidates = kindMatches
      ? BETA_PREVIEW_SEEDS.map((seed, index) => ({
          seed,
          record: this.records[index],
          score: relevanceScore(seed, query),
        })).filter(
          (
            item,
          ): item is {
            seed: BetaPreviewSeed;
            record: BetaPreviewRecordSummary;
            score: number;
          } => item.record !== undefined && item.score !== null,
        )
      : [];

    candidates = candidates.filter(({ seed, record }) => {
      if (
        nonEmptyStrings(input.statuses).length > 0 &&
        !matchesAny(record.status, input.statuses)
      ) {
        return false;
      }
      if (!matchesAny(seed.classification, input.classifications)) return false;
      if (!matchesAny(seed.provider, input.providers)) return false;
      if (!matchesAny(BETA_PREVIEW_SOURCE_ID, input.source_ids)) return false;
      if (!matchesAny(seed.access_type, input.access_types)) return false;
      if (regionDisposition(record, input.regions) === "CONFLICT") return false;
      if (!matchesAny(seed.formats.join(" "), input.formats)) return false;
      if (
        !matchesAny(seed.source_declared_license_label, input.licenses)
      ) {
        return false;
      }
      if (input.authentication_required !== undefined) return false;
      return true;
    });

    candidates.sort(
      (left, right) =>
        right.score - left.score ||
        left.seed.title.localeCompare(right.seed.title, "ko-KR") ||
        left.seed.external_id.localeCompare(right.seed.external_id),
    );
    const items = candidates.slice(offset, offset + limit).map(({ record, score }) => ({
      ...cloneJson(record),
      score,
      reference_status: "REFERENCE_CANDIDATE_ONLY" as const,
    }));
    return {
      snapshot: this.snapshot,
      query,
      result_basis: "DATASET",
      total: candidates.length,
      limit,
      offset,
      items,
      non_data_excluded: true,
      beta_scope: {
        release_channel: "BETA_PREVIEW",
        curated_examples_only: true,
        is_national_total: false,
        completeness_claimed: false,
      },
    };
  }

  getDatasetDetails(idOrIdentityKey: string): BetaPreviewDatasetDetails | null {
    this.assertOpen();
    const requestedId = idOrIdentityKey.normalize("NFKC").trim();
    if (!requestedId) throw new Error("dataset id or identity key is required");
    const record = this.records.find(
      (item) =>
        item.canonical_record_id === requestedId || item.identity_key === requestedId,
    );
    if (!record) return null;
    return {
      snapshot: this.snapshot,
      requested_id: requestedId,
      match_basis:
        record.canonical_record_id === requestedId
          ? "CANONICAL_RECORD_ID"
          : "IDENTITY_KEY",
      identity_match_count: 1,
      record: cloneJson(record),
      linked: {
        datasets: [],
        access_units: [],
        operations: [],
        relations: [],
        truncated: false,
      },
      deduplication_basis: "NO_BETA_DEDUPLICATION_CLAIM",
    };
  }

  recommendCombination(input: RecommendCombinationInput): BetaPreviewRecommendation {
    this.assertOpen();
    const goal = input.goal.normalize("NFKC").trim();
    if (!goal) throw new Error("goal is required");
    const suppliedNeeds = nonEmptyStrings(input.data_needs);
    const dataNeeds = suppliedNeeds.length > 0 ? suppliedNeeds : [goal];
    const regions = nonEmptyStrings(input.regions);
    const limit = Math.max(1, boundedInteger(input.limit, 8, 20));
    const selected = new Map<
      string,
      BetaPreviewSearchHit & {
        matched_needs: string[];
        recommendation_reason: string;
      }
    >();
    const unmetNeeds: string[] = [];

    for (const need of dataNeeds) {
      const matches = this.searchDatasets({ query: need, limit: 100 }).items;
      const regionCompatibleMatches = matches.filter(
        (hit) => regionDisposition(hit, regions) !== "CONFLICT",
      );
      if (regionCompatibleMatches.length === 0) {
        unmetNeeds.push(need);
        continue;
      }
      for (const hit of regionCompatibleMatches.slice(0, 3)) {
        const existing = selected.get(hit.canonical_record_id);
        if (existing) {
          existing.matched_needs = nonEmptyStrings([...existing.matched_needs, need]);
          continue;
        }
        const regionalDisposition = regionDisposition(hit, regions);
        selected.set(hit.canonical_record_id, {
          ...hit,
          uncertainties: regionalDisposition === "MATCH"
            ? hit.uncertainties
            : nonEmptyStrings([
                ...hit.uncertainties,
                "REQUESTED_REGION_APPLICABILITY_NOT_VERIFIED",
              ]),
          matched_needs: [need],
          recommendation_reason:
            `요구 키워드 '${need}'와 제목·분류·제공기관 메타데이터가 일치하는 정적 참고 후보입니다. ` +
            "실제 사용 전 공식 페이지의 현재 제공 여부, 스키마, 이용조건을 재확인해야 합니다.",
        });
      }
    }

    const recommended = [...selected.values()]
      .sort(
        (left, right) =>
          right.matched_needs.length - left.matched_needs.length ||
          right.score - left.score ||
          left.canonical_record_id.localeCompare(right.canonical_record_id),
      )
      .slice(0, limit);
    const joinPlan = pairwise(recommended).map(([left, right]) => ({
      left_id: left.canonical_record_id,
      right_id: right.canonical_record_id,
      shared_keys: [] as [],
      assessment: "NO_VERIFIED_KEY" as const,
    }));
    return {
      snapshot: this.snapshot,
      goal,
      data_needs: dataNeeds,
      regions,
      recommendation_status: "REFERENCE_CANDIDATES_ONLY",
      recommended_datasets: recommended,
      unmet_needs: unmetNeeds,
      join_plan: joinPlan,
      combination_steps: [
        "각 후보의 공식 data.go.kr 페이지를 열어 현재 게시 상태와 최종 수정일을 확인합니다.",
        "현재 이용조건, 출처표시, 상업적 이용, 변경, 제3자 권리 조건을 제공기관 기준으로 검토합니다.",
        "실제 파일이나 API 응답의 필드, 코드 체계, 시점, 지역 범위를 별도로 검증합니다.",
        "검증된 공통 키가 있을 때만 결합하고, 없으면 수작업 매핑과 표본 검증을 설계합니다.",
      ],
      limitations: [
        "BETA_PREVIEW_ONLY: 이 결과는 소수의 예시이며 대한민국 공공데이터 전체 목록이 아닙니다.",
        "STATIC_METADATA_ONLY: 실제 데이터 값이나 API를 조회하지 않습니다.",
        "CURRENTNESS_NOT_GUARANTEED: 이후 변경·중단·폐기를 자동 반영하지 않습니다.",
        "RIGHTS_NOT_APPROVED: 출처의 라이선스 표기는 법률 의견이나 이용 승인이 아니며 현재 약관 재확인이 필요합니다.",
        "NO_VERIFIED_SCHEMA_OR_JOIN_KEYS: 스키마와 결합 키를 보증하지 않습니다.",
        ...unmetNeeds.map(
          (need) => `${need}: 베타 예시 목록에서 일치 후보를 찾지 못했습니다.`,
        ),
      ],
      downstream_data_clearance: downstreamDataClearanceRequirement(),
      deduplication_basis: "NO_BETA_DEDUPLICATION_CLAIM",
    };
  }

  designProduct(input: DesignProductInput) {
    this.assertOpen();
    const recommendation = this.recommendCombination(input);
    const desiredOutputs = nonEmptyStrings(input.desired_outputs);
    return {
      snapshot: this.snapshot,
      goal: recommendation.goal,
      release_channel: this.releaseChannel,
      design_status: "REFERENCE_ARCHITECTURE_ONLY" as const,
      product_concept:
        `목표에 맞는 ${recommendation.recommended_datasets.length}개의 공식 메타데이터 링크를 출발점으로 삼는 탐색·설계 초안입니다.`,
      recommended_datasets: recommendation.recommended_datasets,
      components: [
        {
          name: "메타데이터 탐색기",
          responsibility: "베타 예시의 제목·분류·제공기관·공식 URL로 후보를 찾습니다.",
        },
        {
          name: "제공기관 확인 단계",
          responsibility: "사용자가 공식 페이지에서 현재성·이용조건·인증·스키마를 확인합니다.",
        },
        {
          name: "수집 어댑터",
          responsibility: "제품 구현자가 검토를 마친 파일이나 API만 별도로 수집합니다.",
        },
        {
          name: "표준화·결합 계층",
          responsibility: "실제 스키마를 바탕으로 지역코드·시점·식별자를 표준화합니다.",
        },
        {
          name: "권리·개인정보 검토",
          responsibility: "현재 약관, 제3자 권리, 개인정보 처리 근거를 출시 전에 별도 확인합니다.",
        },
      ],
      data_flow: [
        "사용자 목표 → 정적 메타데이터 후보 검색",
        "후보 링크 → 공식 페이지에서 사람이 현재 조건 확인",
        "승인된 소스 → 제품의 별도 수집·표준화 어댑터",
        "검증된 키 → 결합·분석 → 제품 출력",
      ],
      expected_outputs:
        desiredOutputs.length > 0
          ? desiredOutputs
          : ["후보 데이터 목록", "공식 확인 링크", "결합 전 검증 체크리스트"],
      update_strategy: [
        `이 MCP 베타는 ${this.snapshot.cutoff_at} 기준의 소수 예시를 실행 중 네트워크 없이 사용합니다.`,
        "베타 예시를 갱신하는 것과 제품이 실제 원천데이터를 갱신하는 것은 서로 다른 작업입니다.",
        "제품 출시 전과 중요 조건 변경 시점에 공식 페이지를 다시 확인합니다.",
      ],
      implementation_constraints: [
        ...recommendation.limitations,
        "이 설계는 아키텍처 참고용이며, 실제 데이터 정확도·적합성·법적 적합성을 보증하지 않습니다.",
        "생성형 AI가 이 설계안을 사용자에게 재서술하면 적용되는 고지·표시 의무를 확인하고 AI 생성 결과임을 알기 쉽게 표시합니다.",
        "제공기관·정부의 공식 서비스, 인증 또는 후원으로 오인되지 않도록 비공식 참고 서비스임을 표시합니다.",
      ],
      downstream_data_clearance: downstreamDataClearanceRequirement(),
      unmet_needs: recommendation.unmet_needs,
    };
  }

  checkFeasibility(input: FeasibilityInput) {
    this.assertOpen();
    const requestedIds = input.dataset_ids
      .map((item) => item.normalize("NFKC").trim())
      .filter(Boolean);
    if (requestedIds.length === 0) {
      throw new Error("at least one dataset id is required");
    }
    const resolved = new Map<
      string,
      { record: BetaPreviewRecordSummary; requested: string[] }
    >();
    const missingIds: string[] = [];
    for (const requested of requestedIds) {
      const details = this.getDatasetDetails(requested);
      if (!details) {
        missingIds.push(requested);
        continue;
      }
      const id = details.record.canonical_record_id;
      const existing = resolved.get(id);
      if (existing) existing.requested.push(requested);
      else resolved.set(id, { record: details.record, requested: [requested] });
    }
    const records = [...resolved.values()]
      .map((entry) => entry.record)
      .sort((left, right) =>
        left.canonical_record_id.localeCompare(right.canonical_record_id),
      );
    const joins = pairwise(records).map(([left, right]) => ({
      left_id: left.canonical_record_id,
      right_id: right.canonical_record_id,
      shared_keys: [] as [],
      compatible: false,
    }));
    const blockers = nonEmptyStrings([
      "BETA_PREVIEW_ONLY",
      ...records.flatMap((record) => record.blockers),
    ]);
    const warnings = nonEmptyStrings([
      "DOWNSTREAM_DATA_CLEARANCE_REQUIRED",
      "REFERENCE_ONLY_NOT_EXECUTION_OR_LEGAL_APPROVAL",
      "NO_VERIFIED_SCHEMA_OR_JOIN_KEYS",
      ...records.flatMap((record) => record.uncertainties),
      ...(nonEmptyStrings(input.regions).length > 0
        ? ["REQUESTED_REGION_MUST_BE_RECHECKED_AGAINST_ACTUAL_DATA"]
        : []),
    ]);
    return {
      snapshot: this.snapshot,
      release_channel: this.releaseChannel,
      status:
        missingIds.length > 0 || records.length === 0
          ? ("NOT_FEASIBLE" as const)
          : ("PARTIAL" as const),
      assessment_scope: "METADATA_DISCOVERY_AND_PLANNING_ONLY" as const,
      requested_ids: requestedIds,
      resolved_records: records,
      missing_ids: missingIds,
      duplicate_inputs: [...resolved.entries()]
        .filter(([, entry]) => entry.requested.length > 1)
        .map(([canonicalId, entry]) => ({
          canonical_record_id: canonicalId,
          requested_ids: entry.requested,
          basis: "SAME_CANONICAL_RECORD" as const,
        })),
      joins,
      blockers,
      warnings,
      authentication_requirements: records.map((record) => ({
        canonical_record_id: record.canonical_record_id,
        required: record.authentication.required,
        environment_variable: record.authentication.environment_variable,
      })),
      license_requirements: records.map((record) => ({
        canonical_record_id: record.canonical_record_id,
        license: record.license,
        license_status: record.rights.license_status,
        license_type: record.rights.license_type,
        commercial_use_allowed: record.rights.commercial_use_allowed,
        modification_allowed: record.rights.modification_allowed,
        third_party_rights_status: record.rights.third_party_rights_status,
        provider_confirmation_required: true as const,
        source_label_is_legal_approval: false as const,
      })),
      downstream_data_clearance: downstreamDataClearanceRequirement(),
      deduplication_basis: "NO_BETA_DEDUPLICATION_CLAIM" as const,
    };
  }

  checkCombinationFeasibility(input: FeasibilityInput) {
    return this.checkFeasibility(input);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("BetaPreviewInventory is closed");
  }
}

export const BETA_PREVIEW_RECORD_COUNT = BETA_PREVIEW_SEEDS.length;
