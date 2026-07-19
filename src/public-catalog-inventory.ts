import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

import {
  assessPublicDataRights,
  LEGAL_POLICY_VERSION,
  type PublicDataRightsAssessment,
  type PublicMetadataPrivacyAssessment,
} from "./legal-compliance.js";
import type {
  DesignProductInput,
  DownstreamDataClearanceRequirement,
  FeasibilityInput,
  InventoryRecordSummary,
  InventorySnapshotIdentity,
  PublicDataRecordKind,
  RecommendCombinationInput,
  SearchDatasetsInput,
} from "./public-data-inventory.js";

const DEFAULT_CATALOG_URL = new URL(
  "../catalog/data-go-kr-public-catalog-2026-06-30.json.gz",
  import.meta.url,
);
const DEFAULT_MANIFEST_URL = new URL(
  "../catalog/data-go-kr-public-catalog-2026-06-30.manifest.json",
  import.meta.url,
);
const SOURCE_ID = "data-go-kr-monthly-list";
const SOURCE_BASE_URL = "https://www.data.go.kr/";
const SOURCE_ENUMERATION_URL =
  "https://www.data.go.kr/data/15062804/fileData.do";

type CompactCatalogRecord = readonly [
  catalogKey: string,
  catalogType: string,
  title: string,
  provider: string,
  classification: string,
  format: string,
  updateCycle: string,
  officialUrl: string,
  sourceLicenseLabel: string,
  keywords: string,
];

interface BundledPublicCatalog {
  catalog_version: string;
  source_id: string;
  source_url: string;
  source_snapshot_date: string;
  source_artifact_sha256: string;
  parsed_record_count: number;
  source_reported_record_count: number;
  count_discrepancy: number;
  catalog_type_counts: Record<string, number>;
  count_reconciliation: string;
  contains_actual_data_values: false;
  contains_source_descriptions: false;
  contains_contact_details: false;
  fields: string[];
  records: CompactCatalogRecord[];
}

interface PublicCatalogManifest {
  catalog_version: string;
  source_id: string;
  source_url: string;
  source_snapshot_date: string;
  source_artifact_sha256: string;
  parsed_record_count: number;
  source_reported_record_count: number;
  count_discrepancy: number;
  catalog_type_counts: Record<string, number>;
  compressed_sha256: string;
  uncompressed_sha256: string;
}

export interface PublicCatalogRightsAssessment
  extends PublicDataRightsAssessment {
  rights_status: "SOURCE_LABEL_UNVERIFIED";
  source_declared_license_label: string;
  source_label_observed_at: string;
  source_label_is_legal_approval: false;
  current_terms_check_required: true;
}

export interface PublicCatalogRecordSummary
  extends Omit<InventoryRecordSummary, "rights"> {
  rights: PublicCatalogRightsAssessment;
  catalog_metadata: {
    catalog_key: string;
    catalog_type: string;
    source_snapshot_date: string;
    source_license_label: string;
    keywords: string[];
    routing_only: true;
    actual_data_values_included: false;
    source_description_included: false;
    contact_details_included: false;
  };
}

export interface PublicCatalogSearchHit extends PublicCatalogRecordSummary {
  score: number;
  reference_status: "METADATA_ROUTING_CANDIDATE";
}

interface PublicCatalogInventoryOptions {
  catalogPath?: string | URL;
  manifestPath?: string | URL;
}

interface ScoredRecord {
  index: number;
  score: number;
}

const EXPECTED_FIELDS = Object.freeze([
  "catalog_key",
  "catalog_type",
  "title",
  "provider",
  "classification",
  "format",
  "update_cycle",
  "official_url",
  "source_license_label",
  "keywords",
]);

const REGION_ALIASES = new Map<string, readonly string[]>([
  ["서울", ["서울", "서울특별시"]],
  ["부산", ["부산", "부산광역시"]],
  ["대구", ["대구", "대구광역시"]],
  ["인천", ["인천", "인천광역시"]],
  ["광주", ["광주", "광주광역시"]],
  ["대전", ["대전", "대전광역시"]],
  ["울산", ["울산", "울산광역시"]],
  ["세종", ["세종", "세종특별자치시"]],
  ["경기", ["경기", "경기도"]],
  ["강원", ["강원", "강원특별자치도"]],
  ["충북", ["충북", "충청북도"]],
  ["충남", ["충남", "충청남도"]],
  ["전북", ["전북", "전북특별자치도", "전라북도"]],
  ["전남", ["전남", "전라남도"]],
  ["경북", ["경북", "경상북도"]],
  ["경남", ["경남", "경상남도"]],
  ["제주", ["제주", "제주특별자치도"]],
]);

const QUERY_SYNONYMS = new Map<string, readonly string[]>([
  ["병원", ["병원", "의료기관", "의료"]],
  ["약국", ["약국", "의약품"]],
  ["학교", ["학교", "교육기관"]],
  ["어린이집", ["어린이집", "보육"]],
  ["대기질", ["대기질", "대기오염", "미세먼지"]],
  ["날씨", ["날씨", "기상", "기온", "강수"]],
  ["주택가격", ["주택가격", "공동주택가격", "부동산가격"]],
  ["대피소", ["대피소", "대피시설"]],
  ["주차장", ["주차장", "주차"]],
  ["버스", ["버스", "대중교통"]],
]);

const DOCUMENT_ROUTING_TERMS = Object.freeze([
  "보고서",
  "백서",
  "매뉴얼",
  "안내서",
  "지침서",
  "자료집",
  "간행물",
  "소식지",
  "브로슈어",
]);

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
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

function parseFormats(value: string): string[] {
  const normalizedValue = value.normalize("NFKC").trim();
  if (!normalizedValue) return [];
  return [
    ...new Set(
      normalizedValue
        .split(/\s*(?:,|\+|\||\/)\s*/u)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function canonicalId(row: CompactCatalogRecord): string {
  return `data-go-kr-${normalized(row[1])}-${row[0]}`;
}

function identityKey(row: CompactCatalogRecord): string {
  return `data.go.kr:${row[1]}:${row[0]}`;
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

function rightsAssessment(
  row: CompactCatalogRecord,
  snapshotDate: string,
): PublicCatalogRightsAssessment {
  const sourceLabel = row[8];
  return {
    ...assessPublicDataRights({
      rawLicense: sourceLabel || null,
      officialOwner: row[3],
      officialUrl: row[7],
      sourceBaseUrl: SOURCE_BASE_URL,
      checkedAt: null,
      verifiedTermsEvidence: false,
    }),
    rights_status: "SOURCE_LABEL_UNVERIFIED",
    source_declared_license_label: sourceLabel,
    source_label_observed_at: snapshotDate,
    source_label_is_legal_approval: false,
    current_terms_check_required: true,
  };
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

function rowSearchText(row: CompactCatalogRecord): string {
  return normalized(
    [row[2], row[3], row[4], row[1], row[5], row[6], row[9]].join(" "),
  );
}

function tokenVariants(query: string): string[][] {
  const rawTokens = normalized(query)
    .split(/[\s_/(),·-]+/u)
    .map((token) => token.trim())
    .filter(Boolean);
  return rawTokens.map((token) => {
    const variants = new Set<string>([token]);
    for (const suffix of [
      "에서는",
      "으로는",
      "에게서",
      "에서",
      "으로",
      "에게",
      "처럼",
      "까지",
      "부터",
      "하고",
      "이며",
      "의",
      "을",
      "를",
      "이",
      "가",
      "은",
      "는",
    ]) {
      if (token.endsWith(suffix) && token.length > suffix.length + 1) {
        variants.add(token.slice(0, -suffix.length));
      }
    }
    for (const [keyword, synonyms] of QUERY_SYNONYMS) {
      if (variants.has(keyword) || token.includes(keyword)) {
        synonyms.forEach((synonym) => variants.add(normalized(synonym)));
      }
    }
    return [...variants];
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hasStandalonePhrase(haystack: string, needle: string): boolean {
  if (!needle) return false;
  return new RegExp(
    `(?:^|[^\\p{L}\\p{N}])${escapeRegExp(needle)}(?=$|[^\\p{L}\\p{N}])`,
    "u",
  ).test(haystack);
}

function metadataAlignmentBonus(
  row: CompactCatalogRecord,
  normalizedQuery: string,
  matchedGroups: readonly string[][],
): number {
  const title = normalized(row[2]);
  const keywordTokens = row[9]
    .split(/\s*,\s*/u)
    .map(normalized)
    .filter(Boolean);
  const keywords = new Set(keywordTokens);
  let bonus = 0;

  // A source-supplied keyword token is stronger evidence than an incidental
  // substring in a long title. This also distinguishes concepts such as
  // "병원" from a compound such as "동물병원" without maintaining a
  // topic-specific exclusion list.
  if (keywords.has(normalizedQuery)) bonus += 8;
  if (hasStandalonePhrase(title, normalizedQuery)) bonus += 3;
  for (const variants of matchedGroups) {
    if (variants.some((variant) => keywords.has(variant))) bonus += 2;
  }
  return bonus;
}

function documentaryTitlePenalty(
  row: CompactCatalogRecord,
  normalizedQuery: string,
): number {
  const title = normalized(row[2]);
  const documentTerms = DOCUMENT_ROUTING_TERMS.filter((term) =>
    title.includes(term),
  );
  if (documentTerms.length === 0) return 0;
  if (documentTerms.some((term) => normalizedQuery.includes(term))) return 0;
  return -8;
}

function relevanceScore(
  row: CompactCatalogRecord,
  searchText: string,
  normalizedQuery: string,
  groups: readonly string[][],
): number | null {
  if (!normalizedQuery) return 1;
  if (groups.length === 0) return 1;
  const matchedGroups = groups.filter((variants) =>
    variants.some((variant) => searchText.includes(variant)),
  );
  if (matchedGroups.length === 0) return null;
  const distinctiveGroups = groups.filter((variants) =>
    variants.some((variant) => variant.length >= 4),
  );
  if (
    distinctiveGroups.length > 0 &&
    !distinctiveGroups.some((variants) =>
      variants.some((variant) => searchText.includes(variant)),
    )
  ) {
    return null;
  }
  const title = normalized(row[2]);
  const provider = normalized(row[3]);
  const classification = normalized(row[4]);
  let score = matchedGroups.length / groups.length;
  if (title.includes(normalizedQuery)) score += 12;
  for (const variants of matchedGroups) {
    if (variants.some((variant) => title.includes(variant))) score += 4;
    if (variants.some((variant) => provider.includes(variant))) score += 2;
    if (variants.some((variant) => classification.includes(variant))) score += 1;
  }
  score += metadataAlignmentBonus(row, normalizedQuery, matchedGroups);
  score += documentaryTitlePenalty(row, normalizedQuery);
  return Number(score.toFixed(6));
}

function normalizedFilters(values: readonly string[] | undefined): string[] {
  return nonEmptyStrings(values).map(normalized);
}

function matchesPrepared(haystack: string, needles: readonly string[]): boolean {
  if (needles.length === 0) return true;
  const value = normalized(haystack);
  return needles.some(
    (needle) => value.includes(needle) || needle.includes(value),
  );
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

function canonicalRegion(value: string): string | null {
  const candidate = normalized(value);
  for (const [canonical, aliases] of REGION_ALIASES) {
    if (aliases.some((alias) => candidate.includes(normalized(alias)))) return canonical;
  }
  return null;
}

function rowRegions(row: CompactCatalogRecord): Set<string> {
  const text = normalized(`${row[2]} ${row[3]}`);
  const regions = new Set<string>();
  for (const [canonical, aliases] of REGION_ALIASES) {
    // Region aliases are already normalized Korean literals. Avoid repeating
    // locale normalization for every alias across all 96k rows at startup.
    if (aliases.some((alias) => text.includes(alias))) {
      regions.add(canonical);
    }
  }
  return regions;
}

function rowRegionCodes(row: CompactCatalogRecord): string[] {
  return [...rowRegions(row)];
}

function rowExcludedRegionCodes(row: CompactCatalogRecord): string[] {
  const text = normalized(`${row[2]} ${row[9]}`);
  const excluded: string[] = [];
  for (const [canonical, aliases] of REGION_ALIASES) {
    if (
      aliases.some((alias) =>
        [`${alias} 제외`, `${alias}제외`, `제외 ${alias}`, `제외${alias}`].some(
          (pattern) => text.includes(pattern),
        ),
      )
    ) {
      excluded.push(canonical);
    }
  }
  return excluded;
}

function routingUtilityBonus(row: CompactCatalogRecord): number {
  const format = normalized(row[5]);
  let bonus = row[1] === "API" ? 1.5 : 0;
  if (/(?:^|\W)(?:csv|json|xml|xls|xlsx|shp|geojson|parquet)(?:$|\W)/iu.test(format)) {
    bonus += 1;
  }
  if (/(?:^|\W)(?:mp4|avi|jpg|jpeg|png|gif|fbx|hwp|hwpx)(?:$|\W)/iu.test(format)) {
    bonus -= 1;
  }
  return bonus;
}

function regionCompatible(
  row: CompactCatalogRecord,
  requestedRegions: readonly string[] | undefined,
): boolean {
  const requested = new Set(
    nonEmptyStrings(requestedRegions)
      .map(canonicalRegion)
      .filter((value): value is string => value !== null),
  );
  if (requested.size === 0) return true;
  const observed = rowRegions(row);
  if (observed.size === 0) return true;
  return [...observed].some((region) => requested.has(region));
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

function validateLoadedCatalog(
  catalog: BundledPublicCatalog,
  manifest: PublicCatalogManifest,
): void {
  if (catalog.catalog_version !== manifest.catalog_version) {
    throw new Error("public catalog version does not match its manifest");
  }
  if (catalog.source_id !== SOURCE_ID || manifest.source_id !== SOURCE_ID) {
    throw new Error("public catalog source id is not recognized");
  }
  if (
    catalog.parsed_record_count !== manifest.parsed_record_count ||
    catalog.records.length !== catalog.parsed_record_count
  ) {
    throw new Error("public catalog parsed record count is inconsistent");
  }
  if (
    catalog.source_reported_record_count !==
      manifest.source_reported_record_count ||
    catalog.count_discrepancy !== manifest.count_discrepancy ||
    catalog.count_discrepancy !==
      catalog.parsed_record_count - catalog.source_reported_record_count
  ) {
    throw new Error("public catalog count reconciliation is inconsistent");
  }
  const expectedTypeCounts = { FILE: 83_695, API: 12_061, STD: 300 };
  if (
    JSON.stringify(catalog.catalog_type_counts) !== JSON.stringify(expectedTypeCounts) ||
    JSON.stringify(manifest.catalog_type_counts) !== JSON.stringify(expectedTypeCounts)
  ) {
    throw new Error("public catalog type counts are inconsistent");
  }
  if (JSON.stringify(catalog.fields) !== JSON.stringify(EXPECTED_FIELDS)) {
    throw new Error("public catalog field boundary is not recognized");
  }
  if (
    catalog.contains_actual_data_values !== false ||
    catalog.contains_source_descriptions !== false ||
    catalog.contains_contact_details !== false
  ) {
    throw new Error("public catalog contains fields outside the routing boundary");
  }
  const identities = new Set<string>();
  for (const [index, row] of catalog.records.entries()) {
    if (row.length !== EXPECTED_FIELDS.length || row.some((item) => typeof item !== "string")) {
      throw new Error(`public catalog row ${index} is malformed`);
    }
    if (!row[0] || !row[1] || !row[2] || !row[3] || !row[7]) {
      throw new Error(`public catalog row ${index} is missing a required field`);
    }
    if (!/^https:\/\/www\.data\.go\.kr\//u.test(row[7])) {
      throw new Error(`public catalog row ${index} has a non-official URL`);
    }
    const identity = `${row[1]}\0${row[0]}`;
    if (identities.has(identity)) {
      throw new Error(`public catalog has a duplicate identity: ${row[1]}:${row[0]}`);
    }
    identities.add(identity);
  }
}

export class PublicCatalogInventory {
  readonly releaseChannel = "PUBLIC_CATALOG_BETA" as const;
  readonly snapshot: InventorySnapshotIdentity;
  private readonly catalog: BundledPublicCatalog;
  private readonly manifest: PublicCatalogManifest;
  private readonly searchTexts: string[];
  private readonly regionCodes: string[][];
  private readonly excludedRegionCodes: string[][];
  private readonly indexByIdentifier = new Map<string, number>();
  private closed = false;

  constructor(options: PublicCatalogInventoryOptions = {}) {
    const compressed = readFileSync(options.catalogPath ?? DEFAULT_CATALOG_URL);
    const manifest = JSON.parse(
      readFileSync(options.manifestPath ?? DEFAULT_MANIFEST_URL, "utf8"),
    ) as PublicCatalogManifest;
    if (sha256(compressed) !== manifest.compressed_sha256) {
      throw new Error("public catalog compressed sha256 does not match its manifest");
    }
    const uncompressed = gunzipSync(compressed);
    if (sha256(uncompressed) !== manifest.uncompressed_sha256) {
      throw new Error("public catalog uncompressed sha256 does not match its manifest");
    }
    const catalog = JSON.parse(uncompressed.toString("utf8")) as BundledPublicCatalog;
    validateLoadedCatalog(catalog, manifest);
    this.catalog = catalog;
    this.manifest = manifest;
    this.searchTexts = catalog.records.map(rowSearchText);
    this.regionCodes = catalog.records.map(rowRegionCodes);
    this.excludedRegionCodes = catalog.records.map(rowExcludedRegionCodes);
    for (const [index, row] of catalog.records.entries()) {
      this.indexByIdentifier.set(canonicalId(row), index);
      this.indexByIdentifier.set(identityKey(row), index);
    }
    this.snapshot = Object.freeze({
      index_version: catalog.catalog_version,
      snapshot_version: `data-go-kr-monthly-list-${catalog.source_snapshot_date}`,
      epoch_id: `data-go-kr-public-routing-${catalog.source_snapshot_date}`,
      cutoff_at: catalog.source_snapshot_date,
      content_sha256: manifest.uncompressed_sha256,
      summary_sha256: manifest.compressed_sha256,
      legal_policy_version: LEGAL_POLICY_VERSION,
      legal_gate_passed: false,
      legal_contact_uri: null,
    });
  }

  close(): void {
    this.closed = true;
  }

  coverage() {
    this.assertOpen();
    const recordCount = this.catalog.records.length;
    return {
      snapshot: this.snapshot,
      release_channel: this.releaseChannel,
      count_source: "OFFICIAL_DATA_GO_KR_MONTHLY_CSV" as const,
      count_scope: "OFFICIAL_CSV_PARSED_ROWS" as const,
      parsed_record_count: this.catalog.parsed_record_count,
      source_reported_record_count: this.catalog.source_reported_record_count,
      count_discrepancy: this.catalog.count_discrepancy,
      count_reconciliation: this.catalog.count_reconciliation,
      is_national_total: false as const,
      national_total_known: false as const,
      completeness_claimed: false as const,
      source_count: 1,
      sources_with_records: 1,
      raw_observation_count: 0,
      typed_projection_count: recordCount,
      emitted_record_count: recordCount,
      record_count: recordCount,
      catalog_entry_count: recordCount,
      record_kind_counts: {
        dataset: recordCount,
        access_unit: 0,
        operation: 0,
        relation: 0,
        non_data: 0,
      } satisfies Record<PublicDataRecordKind, number>,
      catalog_type_counts: cloneJson(this.catalog.catalog_type_counts),
      status_counts: { METADATA_ROUTING_ONLY: recordCount },
      join_key_count: 0,
      exact_alias_count: 0,
      exact_alias_evidence_count: 0,
      alias_collapsed_count: 0,
      hard_blocker_count: 0,
      blocker_record_count: 0,
      metadata_gap_record_count: recordCount,
      data_access_unit_count_before_dedup: 0,
      data_access_unit_count_after_dedup: 0,
      access_unit_count: 0,
      logical_dataset_count_before_dedup: null,
      logical_dataset_count_after_dedup: null,
      logical_dataset_count: null,
      row_identity: ["catalog_type", "catalog_key"] as const,
      source_snapshot_date: this.catalog.source_snapshot_date,
      network_access: false as const,
      actual_data_values_included: false as const,
      source_descriptions_included: false as const,
      contact_details_included: false as const,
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
      "공공데이터포털 행정안전부 공공데이터활용지원센터 data.go.kr 월간 목록",
    );
    const visible =
      (!options.query?.trim() || searchable.includes(normalized(options.query))) &&
      matchesAny("OFFICIAL_PORTAL_PUBLISHED_CSV", options.authority_levels) &&
      matchesAny("STATIC_ROUTING_SNAPSHOT", options.review_states) &&
      (options.enabled === undefined || options.enabled);
    const allSources = visible
      ? [
          {
            source_id: SOURCE_ID,
            name: "공공데이터포털 목록개방현황 정적 스냅샷",
            official_owner: "행정안전부·한국지능정보사회진흥원",
            official_urls: {
              base: SOURCE_BASE_URL,
              enumeration: SOURCE_ENUMERATION_URL,
            },
            authority_level: "OFFICIAL_PORTAL_PUBLISHED_CSV",
            collector_type: "BUNDLED_STATIC_METADATA_CATALOG",
            review_state: "STATIC_ROUTING_SNAPSHOT",
            enabled: true,
            source_snapshot_date: this.catalog.source_snapshot_date,
            coverage: {
              records: this.catalog.parsed_record_count,
              parsed_record_count: this.catalog.parsed_record_count,
              source_reported_record_count: this.catalog.source_reported_record_count,
              count_discrepancy: this.catalog.count_discrepancy,
              datasets: this.catalog.parsed_record_count,
              access_units: 0,
              operations: 0,
              relations: 0,
              non_data: 0,
              blockers: 0,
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
        static_snapshot: true,
        official_csv_parsed_rows: this.catalog.parsed_record_count,
        source_reported_rows: this.catalog.source_reported_record_count,
        count_discrepancy: this.catalog.count_discrepancy,
        is_national_source_total: false,
        completeness_claimed: false,
        routing_only: true,
      },
    };
  }

  searchDatasets(input: SearchDatasetsInput = {}) {
    this.assertOpen();
    const limit = boundedInteger(input.limit, 20, 100);
    const offset = boundedInteger(input.offset, 0, 1_000_000_000);
    const query = input.query?.normalize("NFKC").trim() ?? "";
    const normalizedQuery = normalized(query);
    const queryGroups = tokenVariants(query);
    const requestedKinds = nonEmptyStrings(input.record_kinds) as PublicDataRecordKind[];
    if (requestedKinds.length > 0 && !requestedKinds.includes("dataset")) {
      return this.emptySearchResult(query, limit, offset);
    }
    if (
      input.authentication_required !== undefined ||
      !matchesAny(SOURCE_ID, input.source_ids) ||
      !matchesAny("METADATA_ROUTING_ONLY", input.statuses)
    ) {
      return this.emptySearchResult(query, limit, offset);
    }
    const classificationFilters = normalizedFilters(input.classifications);
    const providerFilters = normalizedFilters(input.providers);
    const accessTypeFilters = normalizedFilters(input.access_types);
    const formatFilters = normalizedFilters(input.formats);
    const licenseFilters = normalizedFilters(input.licenses);
    const requestedRegions = new Set(
      nonEmptyStrings(input.regions)
        .map(canonicalRegion)
        .filter((value): value is string => value !== null),
    );
    const candidates: ScoredRecord[] = [];
    for (const [index, row] of this.catalog.records.entries()) {
      if (!matchesPrepared(row[4], classificationFilters)) continue;
      if (!matchesPrepared(row[3], providerFilters)) continue;
      if (!matchesPrepared(row[1], accessTypeFilters)) continue;
      if (!matchesPrepared(row[5], formatFilters)) continue;
      if (!matchesPrepared(row[8], licenseFilters)) continue;
      const observedRegions = this.regionCodes[index] ?? [];
      const excludedRegions = this.excludedRegionCodes[index] ?? [];
      if (
        requestedRegions.size > 0 &&
        (excludedRegions.some((region) => requestedRegions.has(region)) ||
          (observedRegions.length > 0 &&
            !observedRegions.some((region) => requestedRegions.has(region))))
      ) {
        continue;
      }
      const baseScore = relevanceScore(
        row,
        this.searchTexts[index] ?? "",
        normalizedQuery,
        queryGroups,
      );
      if (baseScore !== null) {
        const regionBonus =
          requestedRegions.size > 0 &&
          observedRegions.some((region) => requestedRegions.has(region))
            ? 3
            : 0;
        candidates.push({
          index,
          score: Number(
            (baseScore + regionBonus + routingUtilityBonus(row)).toFixed(6),
          ),
        });
      }
    }
    if (query) {
      candidates.sort((left, right) => {
        const leftRow = this.catalog.records[left.index];
        const rightRow = this.catalog.records[right.index];
        if (!leftRow || !rightRow) return right.score - left.score;
        return (
          right.score - left.score ||
          leftRow[2].localeCompare(rightRow[2], "ko-KR") ||
          leftRow[1].localeCompare(rightRow[1]) ||
          leftRow[0].localeCompare(rightRow[0])
        );
      });
    }
    const items = candidates.slice(offset, offset + limit).flatMap(({ index, score }) => {
      const row = this.catalog.records[index];
      return row
        ? [
            {
              ...this.recordFromRow(row),
              score,
              reference_status: "METADATA_ROUTING_CANDIDATE" as const,
            },
          ]
        : [];
    });
    return {
      snapshot: this.snapshot,
      query,
      result_basis: "DATASET" as const,
      total: candidates.length,
      limit,
      offset,
      items,
      non_data_excluded: true as const,
      catalog_scope: {
        release_channel: this.releaseChannel,
        source_snapshot_date: this.catalog.source_snapshot_date,
        parsed_record_count: this.catalog.parsed_record_count,
        source_reported_record_count: this.catalog.source_reported_record_count,
        count_discrepancy: this.catalog.count_discrepancy,
        is_national_total: false as const,
        completeness_claimed: false as const,
        routing_only: true as const,
      },
    };
  }

  getDatasetDetails(idOrIdentityKey: string) {
    this.assertOpen();
    const requestedId = idOrIdentityKey.normalize("NFKC").trim();
    if (!requestedId) throw new Error("dataset id or identity key is required");
    const index = this.indexByIdentifier.get(requestedId);
    if (index === undefined) return null;
    const row = this.catalog.records[index];
    if (!row) return null;
    const record = this.recordFromRow(row);
    return {
      snapshot: this.snapshot,
      requested_id: requestedId,
      match_basis:
        record.canonical_record_id === requestedId
          ? ("CANONICAL_RECORD_ID" as const)
          : ("IDENTITY_KEY" as const),
      identity_match_count: 1 as const,
      record,
      linked: {
        datasets: [] as PublicCatalogRecordSummary[],
        access_units: [] as PublicCatalogRecordSummary[],
        operations: [] as PublicCatalogRecordSummary[],
        relations: [] as PublicCatalogRecordSummary[],
        truncated: false as const,
      },
      deduplication_basis: "UNIQUE_SOURCE_CATALOG_TYPE_AND_KEY" as const,
    };
  }

  recommendCombination(input: RecommendCombinationInput) {
    this.assertOpen();
    const goal = input.goal.normalize("NFKC").trim();
    if (!goal) throw new Error("goal is required");
    const suppliedNeeds = nonEmptyStrings(input.data_needs);
    const dataNeeds = suppliedNeeds.length > 0 ? suppliedNeeds : [goal];
    const regions = nonEmptyStrings(input.regions);
    const limit = Math.max(1, boundedInteger(input.limit, 8, 20));
    const selected = new Map<
      string,
      PublicCatalogSearchHit & {
        matched_needs: string[];
        recommendation_reason: string;
      }
    >();
    const primaryIds: string[] = [];
    const unmetNeeds: string[] = [];
    for (const need of dataNeeds) {
      const matches = this.searchDatasets({
        query: need,
        regions,
        limit: Math.min(20, limit),
      }).items;
      if (matches.length === 0) {
        unmetNeeds.push(need);
        continue;
      }
      const primary = matches[0];
      if (primary !== undefined) primaryIds.push(primary.canonical_record_id);
      for (const hit of matches.slice(0, 3)) {
        const existing = selected.get(hit.canonical_record_id);
        if (existing) {
          existing.matched_needs = nonEmptyStrings([...existing.matched_needs, need]);
          continue;
        }
        selected.set(hit.canonical_record_id, {
          ...hit,
          matched_needs: [need],
          recommendation_reason:
            `요구 키워드 '${need}'와 명칭·기관·분류 메타데이터가 일치하는 라우팅 후보입니다. ` +
            "공식 페이지에서 실제 데이터 내용과 현재 이용조건을 확인하세요.",
        });
      }
    }
    const compareCandidates = (
      left: PublicCatalogSearchHit & { matched_needs: string[] },
      right: PublicCatalogSearchHit & { matched_needs: string[] },
    ) =>
      right.matched_needs.length - left.matched_needs.length ||
      right.score - left.score ||
      left.canonical_record_id.localeCompare(right.canonical_record_id);
    const uniquePrimaryIds = [...new Set(primaryIds)];
    const primaryCandidates = uniquePrimaryIds.flatMap((id) => {
      const candidate = selected.get(id);
      return candidate === undefined ? [] : [candidate];
    });
    const primaryIdSet = new Set(uniquePrimaryIds);
    const additionalCandidates = [...selected.values()]
      .filter((candidate) => !primaryIdSet.has(candidate.canonical_record_id))
      .sort(compareCandidates);
    const recommended = [...primaryCandidates, ...additionalCandidates].slice(0, limit);
    return {
      snapshot: this.snapshot,
      goal,
      data_needs: dataNeeds,
      regions,
      release_channel: this.releaseChannel,
      recommendation_status: "REFERENCE_CANDIDATES_ONLY" as const,
      recommended_datasets: recommended,
      unmet_needs: unmetNeeds,
      join_plan: pairwise(recommended).map(([left, right]) => ({
        left_id: left.canonical_record_id,
        right_id: right.canonical_record_id,
        shared_keys: [] as [],
        assessment: "NO_VERIFIED_KEY" as const,
      })),
      combination_steps: [
        "후보의 공식 data.go.kr 페이지에서 실제 제공 항목과 현재 게시 상태를 확인합니다.",
        "실제 파일 또는 API의 필드·지역·시점·코드 체계를 확인합니다.",
        "공통 식별자가 확인된 후보만 제품에서 결합합니다.",
      ],
      limitations: [
        `STATIC_SNAPSHOT: ${this.catalog.source_snapshot_date} 기준 공공데이터포털 목록 메타데이터입니다.`,
        "ROUTING_ONLY: 원자료를 내려받거나 API를 호출하지 않습니다.",
        "SOURCE_COUNT_MISMATCH: CSV 96,056행과 포털 표시 87,581행이 일치하지 않아 대한민국 전체 총량으로 보지 않습니다.",
        "CURRENT_TERMS_CHECK_REQUIRED: 이용허락 표시는 출처 메타데이터이며 실제 활용 전 공식 페이지에서 현재 조건을 확인해야 합니다.",
        "NO_VERIFIED_SCHEMA_OR_JOIN_KEYS: 실제 스키마와 결합 키를 포함하지 않습니다.",
        ...unmetNeeds.map(
          (need) => `${need}: 현재 정적 목록에서 명칭·기관·분류 일치 후보를 찾지 못했습니다.`,
        ),
      ],
      downstream_data_clearance: downstreamDataClearanceRequirement(),
      deduplication_basis: "UNIQUE_SOURCE_CATALOG_TYPE_AND_KEY" as const,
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
        `목표와 관련된 ${recommendation.recommended_datasets.length}개 공공데이터 종류와 공식 제공처를 출발점으로 삼는 제품 설계 초안입니다.`,
      recommended_datasets: recommendation.recommended_datasets,
      components: [
        {
          name: "메타데이터 라우터",
          responsibility: "명칭·기관·분류·형식으로 관련 공공데이터 종류를 찾습니다.",
        },
        {
          name: "공식 페이지 확인",
          responsibility: "실제 데이터 항목, 최신성, 이용조건과 접근 방법은 연결된 공식 페이지에서 확인합니다.",
        },
        {
          name: "제품 수집·결합 계층",
          responsibility: "확인된 데이터만 제품 개발자가 별도로 수집하고 스키마를 맞춥니다.",
        },
      ],
      data_flow: [
        "사용자 아이디어 → 관련 공공데이터 종류 검색",
        "메타데이터 후보 → 기관·형식·공식 URL 안내",
        "공식 페이지 확인 이후의 취득·가공·결합은 사용자 제품 영역",
      ],
      expected_outputs:
        desiredOutputs.length > 0
          ? desiredOutputs
          : ["후보 데이터 종류", "제공기관", "공식 확인 링크", "조합 아이디어"],
      update_strategy: [
        `이 MCP는 ${this.catalog.source_snapshot_date} 기준 정적 목록을 네트워크 호출 없이 검색합니다.`,
        "새 스냅샷을 배포할 때만 카탈로그가 바뀌며 실행 때마다 포털을 크롤링하지 않습니다.",
        "실제 제품의 원자료 갱신 주기는 각 공식 페이지에서 별도로 확인합니다.",
      ],
      implementation_constraints: [
        ...recommendation.limitations,
        "이 설계는 데이터 종류와 공식 제공처를 찾기 위한 참고 결과이며 원자료의 품질이나 제품 구현 성공을 보증하지 않습니다.",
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
      { record: PublicCatalogRecordSummary; requested: string[] }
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
        .map(([recordId, entry]) => ({
          canonical_record_id: recordId,
          requested_ids: entry.requested,
          basis: "SAME_SOURCE_CATALOG_TYPE_AND_KEY" as const,
        })),
      joins: pairwise(records).map(([left, right]) => ({
        left_id: left.canonical_record_id,
        right_id: right.canonical_record_id,
        shared_keys: [] as [],
        compatible: false,
      })),
      blockers: missingIds.map(() => "UNKNOWN_CATALOG_ENTRY"),
      warnings: [
        "ROUTING_ONLY_NOT_DATA_EXECUTION",
        "NO_VERIFIED_SCHEMA_OR_JOIN_KEYS",
        "CURRENT_PROVIDER_PAGE_CHECK_REQUIRED",
        ...(nonEmptyStrings(input.regions).length > 0
          ? ["REQUESTED_REGION_MUST_BE_CHECKED_AGAINST_ACTUAL_DATA"]
          : []),
      ],
      authentication_requirements: records.map((record) => ({
        canonical_record_id: record.canonical_record_id,
        required: null,
        environment_variable: null,
      })),
      license_requirements: records.map((record) => ({
        canonical_record_id: record.canonical_record_id,
        license: record.license,
        source_declared_license_label:
          record.catalog_metadata.source_license_label,
        source_label_is_legal_approval: false as const,
        current_terms_check_required: true as const,
      })),
      downstream_data_clearance: downstreamDataClearanceRequirement(),
      deduplication_basis: "UNIQUE_SOURCE_CATALOG_TYPE_AND_KEY" as const,
    };
  }

  checkCombinationFeasibility(input: FeasibilityInput) {
    return this.checkFeasibility(input);
  }

  private emptySearchResult(query: string, limit: number, offset: number) {
    return {
      snapshot: this.snapshot,
      query,
      result_basis: "DATASET" as const,
      total: 0,
      limit,
      offset,
      items: [] as PublicCatalogSearchHit[],
      non_data_excluded: true as const,
      catalog_scope: {
        release_channel: this.releaseChannel,
        source_snapshot_date: this.catalog.source_snapshot_date,
        parsed_record_count: this.catalog.parsed_record_count,
        source_reported_record_count: this.catalog.source_reported_record_count,
        count_discrepancy: this.catalog.count_discrepancy,
        is_national_total: false as const,
        completeness_claimed: false as const,
        routing_only: true as const,
      },
    };
  }

  private recordFromRow(row: CompactCatalogRecord): PublicCatalogRecordSummary {
    const formats = parseFormats(row[5]);
    return {
      canonical_record_id: canonicalId(row),
      identity_key: identityKey(row),
      logical_dataset_identity_key: null,
      record_kind: "dataset",
      title: row[2],
      description:
        "공공데이터 종류와 공식 제공처를 안내하기 위한 정적 목록 메타데이터입니다.",
      classification: row[4] || null,
      access_type: row[1] || null,
      status: "METADATA_ROUTING_ONLY",
      exclusion_reason: null,
      provider: {
        code: null,
        name: row[3],
        official_owner: row[3],
      },
      source: {
        source_id: SOURCE_ID,
        source_name: "공공데이터포털 목록개방현황",
        authority_level: "OFFICIAL_PORTAL_PUBLISHED_CSV",
        base_url: SOURCE_BASE_URL,
        enumeration_url: SOURCE_ENUMERATION_URL,
        review_state: "STATIC_ROUTING_SNAPSHOT",
      },
      official_url: row[7],
      formats,
      update_cycle: row[6] || null,
      temporal_coverage: null,
      geographic_coverage: null,
      license: row[8] || null,
      rights: rightsAssessment(row, this.catalog.source_snapshot_date),
      privacy: privacyAssessment(),
      authentication: {
        required: null,
        environment_variable: null,
      },
      fields: {
        names: [],
        authoritative: false,
      },
      join_keys: [],
      exact_aliases: [],
      blockers: [],
      uncertainties: [
        "STATIC_SNAPSHOT_CURRENTNESS_NOT_GUARANTEED",
        "ACTUAL_SCHEMA_NOT_INCLUDED",
        "ACTUAL_DATA_COVERAGE_NOT_INCLUDED",
      ],
      catalog_metadata: {
        catalog_key: row[0],
        catalog_type: row[1],
        source_snapshot_date: this.catalog.source_snapshot_date,
        source_license_label: row[8],
        keywords: row[9]
          .split(/\s*,\s*/u)
          .map((item) => item.trim())
          .filter(Boolean),
        routing_only: true,
        actual_data_values_included: false,
        source_description_included: false,
        contact_details_included: false,
      },
    };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("PublicCatalogInventory is closed");
  }
}

export const PUBLIC_CATALOG_PARSED_RECORD_COUNT = 96_056;
export const PUBLIC_CATALOG_SOURCE_REPORTED_RECORD_COUNT = 87_581;
