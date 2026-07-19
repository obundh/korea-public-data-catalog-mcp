import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { createGzip, gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import {
  canonicalOneWindowJson,
  normalizeOneWindowCatalogIds,
  parseOneWindowPitPage,
  resolveOneWindowPlatformMetadata,
  sha256OneWindow,
  type OneWindowDatasetDocument,
  type OneWindowPlatformMetadata,
} from "./one-window-collector-lib.js";
import { parseOneWindowPlatformList } from "./nia-sector-platform-audit-lib.js";
import { defaultDatabasePath, repositoryRoot } from "./db.js";

const SOURCE_ID = "data-one-window" as const;
const EPOCH_ID = "kr-public-data-2026-07-18" as const;
const SOURCE_RECORD_TYPE = "ONE_WINDOW_DATASET" as const;
const COLLECTOR_VERSION = "data-one-window-pit-crawler-v1" as const;
const PARSER_VERSION = "one-window-search-index-strict-v2" as const;
const OFFICIAL_ORIGIN = "https://www.data1window.kr" as const;
const OFFICIAL_CATALOG_URL =
  "https://www.data1window.kr/dbSrch/list" as const;
const ENUMERATION_URL =
  "https://www.data1window.kr/vsearch/vector_dataset_index*/_search" as const;

const BASELINE_RUN_ID =
  "data-one-window-catalog-20260718171542444" as const;
const REPEAT_RUN_ID =
  "data-one-window-catalog-20260718171908936" as const;
const LATEST_RUN_ID =
  "data-one-window-catalog-20260718172228821" as const;
const CONVERGENCE_RUN_IDS = [
  BASELINE_RUN_ID,
  REPEAT_RUN_ID,
  LATEST_RUN_ID,
] as const;
const COMPARISON_REPORT_NAME =
  "data-one-window-repeat-comparison-20260718172614205.json" as const;

const EXPECTED_REPORT_SHA256: Record<
  (typeof CONVERGENCE_RUN_IDS)[number],
  string
> = {
  [BASELINE_RUN_ID]:
    "586dd702f4e02423c824516066a6fe82c57bf2aceca15fb4826d3cc47bd6c7fc",
  [REPEAT_RUN_ID]:
    "d4b883e1f207a5388b477084ad0092726bd44aa267a8e2da223dc3ab6f55420f",
  [LATEST_RUN_ID]:
    "c574ef4988482ab55683a68d884091669f2444da6b740aa13cc595afb46d7d95",
};
const EXPECTED_COMPARISON_REPORT_SHA256 =
  "bb3479179361cf9562ed7319d1bd233aa8ef716427bdfb8c772ffd303bc84d23";
const EXPECTED_DATASET_ID_SHA256 =
  "d298e6c74fb1d550328275838997e7ebc4a920a87dfa115d361b5075cbf56036";
const EXPECTED_SOURCE_DOCUMENT_HASH_PAIR_SHA256 =
  "0564962c300a6e720d3c2e9786172a028d80b6e4f0ee22d2d702151da7b8d541";
const EXPECTED_INVENTORY_PAYLOAD_HASH_PAIR_SHA256 =
  "dddb0452aee112bb9ec37abb7eee78b62be05d252041206030c3b6edfccd305e";
const EXPECTED_SNAPSHOT_IDENTITY_SHA256 =
  "f6735bae99a21bb3670c2e8d7b8f475c045809387755da12be00f13e39b69dae";
const EXPECTED_PLATFORM_LIST_FILE_SHA256 =
  "7db25e9fb1dd27b00a9a24b3b5be48329bbbb1ce9f059698a5de9134b2902e0e";
const EXPECTED_PLATFORM_LIST_CANONICAL_SHA256 =
  "db95c94d6121adec4f4ac03a3e1c7bc2e97959aed827f8ef832496a56b8c8824";
const EXPECTED_DATASET_MANIFEST_GZIP_SHA256 =
  "4d434d1f10192325b92fc2b162ab9bac969073c522e11e5b8ca640fdc78a0267";
const EXPECTED_DATASET_MANIFEST_RAW_SHA256 =
  "d82b9a775c980b35a38407f4db59785400221ba38dc6d0b491db9c2cd053e62d";
const EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256 =
  "e4f650ec6702ffdde7a2bee4d0d0fd993a60e435388bab0ae821cf2985fc667b";
const EXPECTED_LATEST_PAGE_GZIP_AGGREGATE_SHA256 =
  "47c26bd62c6f6e7d9336640650cb396d73c7a7a18f48e954555993852e30378b";
const EXPECTED_LATEST_PAGE_RAW_AGGREGATE_SHA256 =
  "71fc7c17ff6b822685d7f27abc1f6f6609ed670c2716ece4acc3c666dae119ac";

const EXPECTED_COUNTS = {
  datasets: 133_339,
  source_record_types: { ONE_WINDOW_DATASET: 133_339 },
  source_parent_relationships: 0,
  platform_registry_rows: 43,
  indexed_platforms: 36,
  search_pages: 14,
  raw_artifacts: 18,
  product_types: {
    "데이터서비스(API)": 14_935,
    "파일 데이터(FILE)": 118_404,
  },
  public_private_markers: {
    PUBLIC: 109_299,
    PRIVATE: 0,
    UNSPECIFIED: 24_040,
  },
  checklist_statuses: { ACCESS_EVIDENCE_READY: 133_339 },
} as const;

const DEFAULT_REPORT_DIRECTORY = resolve(repositoryRoot, "inventory/reports");
const DEFAULT_RAW_ROOT = resolve(repositoryRoot, "inventory/raw/data-one-window");
const DEFAULT_EVIDENCE_DIRECTORY = resolve(repositoryRoot, "inventory/exports");
const DEFAULT_RUNTIME_SEAL_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/data-one-window-runtime-seal.json",
);
const DEFAULT_RUNTIME_ASSET_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/data-one-window.jsonl",
);

export type DataOneWindowPublicPrivateMarker =
  | "PUBLIC"
  | "PRIVATE"
  | "UNSPECIFIED";

export interface DataOneWindowPlatformProjection {
  name: string;
  registry_id: string;
  registry_name: string;
  homepage_metadata: {
    url: string;
    callable: false;
    operation_id: null;
    blocker_code: "EXTERNAL_NAVIGATION_DISABLED";
  } | null;
  listed_owner: string | null;
}

export interface DataOneWindowRuntimeDataset {
  schema_version: "static-catalog-dataset-v1";
  dataset_id: string;
  catalog_ids: string[];
  title: string;
  description: string;
  provider_platform: DataOneWindowPlatformProjection;
  classification: {
    sector_name: string;
    category_name: string;
    catalog_classification: string;
  };
  public_private_marker: {
    value: DataOneWindowPublicPrivateMarker;
    evidence:
      | "EXACT_PLATFORM_REGISTRY_ID_81_PUBLIC_DATA_PORTAL"
      | "DATASET_LEVEL_PUBLIC_PRIVATE_FIELD_NOT_EXPOSED";
  };
  format: {
    product_type: "데이터서비스(API)" | "파일 데이터(FILE)";
    file_type: string;
  };
  access_metadata: {
    price_info_raw: "Y" | "N";
  };
  keywords: string | null;
  modified_raw: string;
  source_modified_at: string | null;
  official_landing: {
    landing_id: string;
    parent_dataset_id: string;
    url: string;
    callable: false;
    operation_id: null;
    blocker_code: "EXTERNAL_NAVIGATION_DISABLED";
  };
  data_access: {
    access_id: string;
    parent_dataset_id: string;
    endpoint_url: null;
    callable: false;
    operation_id: null;
    blocker_code: "REMOTE_DATA_CONTRACT_NOT_SEALED";
  };
}

/**
 * Deployment-only row encoding. Field names, relationship wrappers, constant
 * booleans/nulls, blocker codes, and official URL prefixes live in the small
 * runtime seal/adapter instead of being repeated 133,339 times.
 */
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

export interface DataOneWindowRuntimeSeal {
  contract_version: "streamable-static-catalog-seal-v1";
  source_contract_version: "data-one-window-catalog-source-contracts-v1";
  official_source_id: typeof SOURCE_ID;
  official_catalog_url: typeof OFFICIAL_CATALOG_URL;
  source_authority: "AGGREGATOR";
  scope: {
    catalog_scope: "PUBLIC_AND_PRIVATE_PLATFORM_LOCATION_METADATA";
    complete_korean_public_data_claim: false;
    dataset_level_public_private_field_exposed: false;
  };
  provenance: {
    epoch_id: typeof EPOCH_ID;
    baseline_run_id: typeof BASELINE_RUN_ID;
    repeat_run_id: typeof REPEAT_RUN_ID;
    snapshot_run_id: typeof LATEST_RUN_ID;
    collector_version: typeof COLLECTOR_VERSION;
    parser_version: typeof PARSER_VERSION;
    snapshot_report_sha256: string;
    repeat_comparison_report_sha256: string;
    source_document_hash_pair_sha256: string;
    snapshot_membership_identity_sha256: string;
    dataset_id_sha256: string;
    convergence_review_state: "CONVERGED";
  };
  counts: typeof EXPECTED_COUNTS;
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
    tuple_fields: [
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
    ];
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
    product_type_counts: Record<string, number>;
    public_private_marker_counts: Record<
      DataOneWindowPublicPrivateMarker,
      number
    >;
  };
  generated_payload_sha256: string;
}

function compactRuntimeTuple(
  dataset: DataOneWindowRuntimeDataset,
): DataOneWindowRuntimeTuple {
  return [
    dataset.dataset_id,
    dataset.catalog_ids,
    dataset.title,
    dataset.description,
    dataset.provider_platform.name,
    dataset.provider_platform.registry_id,
    dataset.provider_platform.registry_name,
    dataset.provider_platform.homepage_metadata?.url ?? null,
    dataset.provider_platform.listed_owner,
    dataset.classification.sector_name,
    dataset.classification.category_name,
    dataset.classification.catalog_classification,
    dataset.public_private_marker.value === "PUBLIC" ? "P" : "U",
    dataset.format.product_type === "데이터서비스(API)" ? "A" : "F",
    dataset.format.file_type,
    dataset.access_metadata.price_info_raw,
    dataset.keywords,
    dataset.modified_raw,
    dataset.source_modified_at,
  ];
}

interface CrawlReport {
  report_version: "data-one-window-catalog-crawl-v1";
  run_id: string;
  epoch_id: string;
  source_id: string;
  collector_version: string;
  parser_version: string;
  status: string;
  enumeration_url: string;
  page_size: number;
  configured_max_pages: number | null;
  explicit_cap_configured: boolean;
  pages_fetched: number;
  totals_consistent_across_pages: boolean;
  partial_reasons: unknown[];
  reported_total: number;
  enumerated_rows: number;
  unique_dataset_ids: number;
  duplicate_dataset_ids: string[];
  dataset_id_sha256: string;
  dataset_id_manifest_path: string;
  dataset_id_manifest_sha256: string;
  platform_registry_count: number;
  indexed_platform_count: number;
  unmatched_platform_names: string[];
  platform_counts: Record<string, number>;
  sector_counts: Record<string, number>;
  category_counts: Record<string, number>;
  product_type_counts: Record<string, number>;
  file_type_counts: Record<string, number>;
  file_product_count: number;
  api_product_count: number;
  product_count_sum: number;
  search_index_minus_product_count: number;
  product_counter_blocker_open: boolean;
  raw_artifact_count: number;
  new_count: number;
  changed_count: number;
  missing_count: number;
}

interface RawSupplement {
  source_document_sha256: string;
  inventory_payload_sha256: string;
  catalog_classification: string;
}

interface RawPageEvidence {
  local_path: string;
  gzip_sha256: string;
  raw_sha256: string;
  raw_byte_length: number;
  row_count: number;
}

interface RawSnapshot {
  report: CrawlReport;
  supplements: Map<string, RawSupplement> | null;
  source_document_hash_pair_sha256: string;
  inventory_payload_hash_pair_sha256: string;
  page_evidence: RawPageEvidence[];
}

interface SnapshotObservationRow {
  external_id: string;
  observation_id: string;
  record_type: string;
  title: string;
  description: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  source_modified_at: string | null;
  payload_json: string;
  payload_sha256: string;
  checklist_status: string | null;
}

interface FileWriter {
  path: string;
  descriptor: number;
  hash: ReturnType<typeof createHash>;
  byte_length: number;
  line_count: number;
  max_line_bytes: number;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  context: string,
): void {
  const actual = Object.keys(value).sort(compareStrings);
  const wanted = [...expected].sort(compareStrings);
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`${context} keys changed`);
  }
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${context} must be a nonempty string`);
  }
  return value;
}

function nullableString(value: unknown, context: string): string | null {
  return value === null ? null : requiredString(value, context);
}

function stringArray(value: unknown, context: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${context} must be a nonempty array`);
  }
  const result = value.map((item, index) =>
    requiredString(item, `${context}[${index}]`),
  );
  if (new Set(result).size !== result.length) {
    throw new Error(`${context} contains duplicates`);
  }
  return result;
}

function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function sortedCounts(counts: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...counts.entries()].sort(([a], [b]) => compareStrings(a, b)));
}

function readJson(path: string, context: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`${context} is not valid UTF-8 JSON`, { cause: error });
  }
}

function readSealedJson(
  path: string,
  expectedSha256: string,
  context: string,
): unknown {
  const bytes = readFileSync(path);
  if (sha256(bytes) !== expectedSha256) {
    throw new Error(`${context} SHA-256 changed`);
  }
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error(`${context} is not valid UTF-8 JSON`, { cause: error });
  }
}

function parseReport(
  reportDirectory: string,
  runId: (typeof CONVERGENCE_RUN_IDS)[number],
): CrawlReport {
  const value = readSealedJson(
    resolve(reportDirectory, `${runId}.json`),
    EXPECTED_REPORT_SHA256[runId],
    `${runId} report`,
  );
  if (!isRecord(value)) throw new Error(`${runId} report must be an object`);
  const report = value as unknown as CrawlReport;
  const expectedChanged = runId === BASELINE_RUN_ID ? 133_339 : 0;
  if (
    report.report_version !== "data-one-window-catalog-crawl-v1" ||
    report.run_id !== runId ||
    report.epoch_id !== EPOCH_ID ||
    report.source_id !== SOURCE_ID ||
    report.collector_version !== COLLECTOR_VERSION ||
    report.parser_version !== PARSER_VERSION ||
    report.status !== "COMPLETE" ||
    report.enumeration_url !== ENUMERATION_URL ||
    report.page_size !== 10_000 ||
    report.configured_max_pages !== null ||
    report.explicit_cap_configured !== false ||
    report.pages_fetched !== EXPECTED_COUNTS.search_pages ||
    report.totals_consistent_across_pages !== true ||
    !Array.isArray(report.partial_reasons) ||
    report.partial_reasons.length !== 0 ||
    report.reported_total !== EXPECTED_COUNTS.datasets ||
    report.enumerated_rows !== EXPECTED_COUNTS.datasets ||
    report.unique_dataset_ids !== EXPECTED_COUNTS.datasets ||
    !Array.isArray(report.duplicate_dataset_ids) ||
    report.duplicate_dataset_ids.length !== 0 ||
    report.dataset_id_sha256 !== EXPECTED_DATASET_ID_SHA256 ||
    report.dataset_id_manifest_sha256 !==
      EXPECTED_DATASET_MANIFEST_RAW_SHA256 ||
    report.platform_registry_count !==
      EXPECTED_COUNTS.platform_registry_rows ||
    report.indexed_platform_count !== EXPECTED_COUNTS.indexed_platforms ||
    !Array.isArray(report.unmatched_platform_names) ||
    report.unmatched_platform_names.length !== 0 ||
    report.file_product_count !== 119_209 ||
    report.api_product_count !== 15_183 ||
    report.product_count_sum !== 134_392 ||
    report.search_index_minus_product_count !== -1_053 ||
    report.product_counter_blocker_open !== true ||
    report.raw_artifact_count !== EXPECTED_COUNTS.raw_artifacts ||
    report.new_count !== 0 ||
    report.changed_count !== expectedChanged ||
    report.missing_count !== 0
  ) {
    throw new Error(`${runId} COMPLETE report invariant changed`);
  }
  return report;
}

function validateComparisonReport(reportDirectory: string): void {
  const value = readSealedJson(
    resolve(reportDirectory, COMPARISON_REPORT_NAME),
    EXPECTED_COMPARISON_REPORT_SHA256,
    "data-one-window repeat comparison report",
  );
  if (!isRecord(value)) throw new Error("repeat comparison must be an object");
  const comparisons = value.comparisons;
  const pageCounts = value.raw_page_counts;
  if (
    value.report_version !== "data-one-window-repeat-comparison-v1" ||
    value.status !== "STABLE" ||
    value.baseline_run_id !== BASELINE_RUN_ID ||
    JSON.stringify(value.zero_delta_run_ids) !==
      JSON.stringify([REPEAT_RUN_ID, LATEST_RUN_ID]) ||
    JSON.stringify(value.collector_versions) !==
      JSON.stringify([COLLECTOR_VERSION]) ||
    JSON.stringify(value.parser_versions) !== JSON.stringify([PARSER_VERSION]) ||
    value.reported_total !== EXPECTED_COUNTS.datasets ||
    value.unique_dataset_ids !== EXPECTED_COUNTS.datasets ||
    value.dataset_id_sha256 !== EXPECTED_DATASET_ID_SHA256 ||
    value.repeat_runs_have_zero_db_delta !== true ||
    value.product_counter_delta !== -1_053 ||
    !Array.isArray(comparisons) ||
    comparisons.length !== 2 ||
    !comparisons.every(
      (item) =>
        isRecord(item) &&
        item.status === "STABLE" &&
        item.left_only_count === 0 &&
        item.right_only_count === 0 &&
        item.payload_changed_count === 0 &&
        item.id_sha256_equal === true &&
        item.platform_counts_equal === true &&
        item.sector_counts_equal === true &&
        item.product_type_counts_equal === true &&
        item.product_counter_delta_equal === true,
    ) ||
    !Array.isArray(pageCounts) ||
    pageCounts.length !== 3 ||
    !pageCounts.every(
      (item, index) =>
        isRecord(item) &&
        item.run_id === CONVERGENCE_RUN_IDS[index] &&
        item.raw_page_count === EXPECTED_COUNTS.search_pages,
    )
  ) {
    throw new Error("data-one-window repeat comparison evidence changed");
  }
}

function inventoryPayload(
  document: OneWindowDatasetDocument,
  platform: OneWindowPlatformMetadata,
): Record<string, unknown> {
  const sourceModifiedAt = /^\d{8}$/u.test(document.modified)
    ? `${document.modified.slice(0, 4)}-${document.modified.slice(4, 6)}-${document.modified.slice(6, 8)}`
    : document.modified || null;
  return {
    schema_version: "one-window-dataset-v2",
    elastic_id: document.elasticId,
    dataset_id: document.datasetId,
    catalog_ids: normalizeOneWindowCatalogIds(document.catalogId),
    title: document.title,
    description: document.description,
    platform: {
      name: document.platformName,
      registry_id: platform.platformId,
      registry_name: platform.listedName,
      homepage: platform.homepage,
      listed_owner: platform.owner,
    },
    sector: {
      name: document.sectorName,
      category: document.categoryName,
    },
    format: {
      product_type: document.productType,
      file_type: document.fileType,
    },
    access: { price_info: document.priceInfo },
    keywords: document.keywords,
    modified: document.modified,
    source_modified_at: sourceModifiedAt,
    landing_url: `${OFFICIAL_ORIGIN}/dbSrch/detail?id=${encodeURIComponent(document.elasticId)}`,
  };
}

function hashPairs(
  entries: Array<[string, string]>,
): string {
  entries.sort(([left], [right]) => compareStrings(left, right));
  return sha256(JSON.stringify(entries));
}

function loadRawSnapshot(
  rawRoot: string,
  reportDirectory: string,
  runId: (typeof CONVERGENCE_RUN_IDS)[number],
  retainSupplements: boolean,
): RawSnapshot {
  const report = parseReport(reportDirectory, runId);
  const runDirectory = resolve(rawRoot, runId);
  const platformBytes = readFileSync(resolve(runDirectory, "platform-list.json"));
  if (sha256(platformBytes) !== EXPECTED_PLATFORM_LIST_FILE_SHA256) {
    throw new Error(`${runId} platform-list bytes changed`);
  }
  const platformList = parseOneWindowPlatformList(
    JSON.parse(platformBytes.toString("utf8")) as unknown,
  );
  if (
    platformList.reportedTotal !== EXPECTED_COUNTS.platform_registry_rows ||
    sha256(canonicalOneWindowJson(platformList)) !==
      EXPECTED_PLATFORM_LIST_CANONICAL_SHA256
  ) {
    throw new Error(`${runId} platform registry changed`);
  }
  const pageNames = readdirSync(runDirectory)
    .filter((name) => /^search-page-\d{4}\.json\.gz$/u.test(name))
    .sort(compareStrings);
  if (
    pageNames.length !== EXPECTED_COUNTS.search_pages ||
    pageNames.some(
      (name, index) => name !== `search-page-${String(index + 1).padStart(4, "0")}.json.gz`,
    )
  ) {
    throw new Error(`${runId} raw page membership changed`);
  }
  const sourcePairs: Array<[string, string]> = [];
  const payloadPairs: Array<[string, string]> = [];
  const supplements = retainSupplements
    ? new Map<string, RawSupplement>()
    : null;
  const platformCounts = new Map<string, number>();
  const sectorCounts = new Map<string, number>();
  const categoryCounts = new Map<string, number>();
  const productTypeCounts = new Map<string, number>();
  const fileTypeCounts = new Map<string, number>();
  const datasetIds: string[] = [];
  const pageEvidence: RawPageEvidence[] = [];
  let enumerated = 0;
  for (const pageName of pageNames) {
    const localPath = resolve(runDirectory, pageName);
    const gzipBytes = readFileSync(localPath);
    let rawBytes: Buffer;
    try {
      rawBytes = gunzipSync(gzipBytes);
    } catch (error) {
      throw new Error(`${runId}/${pageName} is not valid gzip`, { cause: error });
    }
    const page = parseOneWindowPitPage(
      JSON.parse(rawBytes.toString("utf8")) as unknown,
    );
    if (page.reportedTotal !== EXPECTED_COUNTS.datasets) {
      throw new Error(`${runId}/${pageName} reported total changed`);
    }
    pageEvidence.push({
      local_path: relative(repositoryRoot, localPath).replaceAll("\\", "/"),
      gzip_sha256: sha256(gzipBytes),
      raw_sha256: sha256(rawBytes),
      raw_byte_length: rawBytes.byteLength,
      row_count: page.hits.length,
    });
    for (const { document } of page.hits) {
      if (
        !/^[0-9]{6,9}$/u.test(document.datasetId) ||
        document.elasticId !== document.datasetId
      ) {
        throw new Error(`${runId} dataset/elastic identity changed`);
      }
      const platform = resolveOneWindowPlatformMetadata(
        document.platformName,
        platformList.rows,
      );
      if (platform.platformId === null || platform.listedName === null) {
        throw new Error(`${runId} unmatched platform ${document.platformName}`);
      }
      const payloadJson = canonicalOneWindowJson(
        inventoryPayload(document, platform),
      );
      const sourceDocumentSha = sha256(canonicalOneWindowJson(document));
      const inventoryPayloadSha = sha256(payloadJson);
      datasetIds.push(document.datasetId);
      sourcePairs.push([document.datasetId, sourceDocumentSha]);
      payloadPairs.push([document.datasetId, inventoryPayloadSha]);
      if (supplements) {
        if (
          supplements.has(document.datasetId) ||
          document.catalogClassification.trim() === ""
        ) {
          throw new Error(`${runId} duplicate/empty supplemental dataset metadata`);
        }
        supplements.set(document.datasetId, {
          source_document_sha256: sourceDocumentSha,
          inventory_payload_sha256: inventoryPayloadSha,
          catalog_classification: document.catalogClassification,
        });
      }
      increment(platformCounts, document.platformName);
      increment(sectorCounts, document.sectorName);
      increment(categoryCounts, document.categoryName);
      increment(productTypeCounts, document.productType);
      increment(fileTypeCounts, document.fileType);
      enumerated += 1;
    }
  }
  const uniqueIds = new Set(datasetIds);
  const numericSortedIds = [...uniqueIds].sort((left, right) =>
    left.localeCompare(right, "en", { numeric: true }),
  );
  const sourcePairSha = hashPairs(sourcePairs);
  const payloadPairSha = hashPairs(payloadPairs);
  if (
    enumerated !== EXPECTED_COUNTS.datasets ||
    uniqueIds.size !== EXPECTED_COUNTS.datasets ||
    sha256(numericSortedIds.join("\n")) !== EXPECTED_DATASET_ID_SHA256 ||
    sourcePairSha !== EXPECTED_SOURCE_DOCUMENT_HASH_PAIR_SHA256 ||
    payloadPairSha !== EXPECTED_INVENTORY_PAYLOAD_HASH_PAIR_SHA256 ||
    canonicalOneWindowJson(sortedCounts(platformCounts)) !==
      canonicalOneWindowJson(report.platform_counts) ||
    canonicalOneWindowJson(sortedCounts(sectorCounts)) !==
      canonicalOneWindowJson(report.sector_counts) ||
    canonicalOneWindowJson(sortedCounts(categoryCounts)) !==
      canonicalOneWindowJson(report.category_counts) ||
    canonicalOneWindowJson(sortedCounts(productTypeCounts)) !==
      canonicalOneWindowJson(report.product_type_counts) ||
    canonicalOneWindowJson(sortedCounts(fileTypeCounts)) !==
      canonicalOneWindowJson(report.file_type_counts)
  ) {
    throw new Error(`${runId} raw snapshot/count/hash reconciliation changed`);
  }
  if (runId === LATEST_RUN_ID) {
    const gzipAggregate = sha256(
      canonicalOneWindowJson(
        pageEvidence.map((page) => [basename(page.local_path), page.gzip_sha256]),
      ),
    );
    const rawAggregate = sha256(
      canonicalOneWindowJson(
        pageEvidence.map((page) => [basename(page.local_path), page.raw_sha256]),
      ),
    );
    if (
      gzipAggregate !== EXPECTED_LATEST_PAGE_GZIP_AGGREGATE_SHA256 ||
      rawAggregate !== EXPECTED_LATEST_PAGE_RAW_AGGREGATE_SHA256
    ) {
      throw new Error("latest data-one-window raw page aggregate changed");
    }
  }
  return {
    report,
    supplements,
    source_document_hash_pair_sha256: sourcePairSha,
    inventory_payload_hash_pair_sha256: payloadPairSha,
    page_evidence: pageEvidence,
  };
}

function validateDatasetManifest(
  rawRoot: string,
  supplements: ReadonlyMap<string, RawSupplement>,
): void {
  const path = resolve(
    rawRoot,
    LATEST_RUN_ID,
    "dataset-id-manifest.json.gz",
  );
  const gzipBytes = readFileSync(path);
  if (sha256(gzipBytes) !== EXPECTED_DATASET_MANIFEST_GZIP_SHA256) {
    throw new Error("data-one-window dataset manifest gzip changed");
  }
  const rawBytes = gunzipSync(gzipBytes);
  if (sha256(rawBytes) !== EXPECTED_DATASET_MANIFEST_RAW_SHA256) {
    throw new Error("data-one-window dataset manifest raw content changed");
  }
  const value = JSON.parse(rawBytes.toString("utf8")) as unknown;
  if (!isRecord(value) || !Array.isArray(value.dataset_ids)) {
    throw new Error("data-one-window dataset manifest shape changed");
  }
  const ids = value.dataset_ids;
  if (
    value.manifest_version !== "data-one-window-id-manifest-v1" ||
    value.source_id !== SOURCE_ID ||
    value.enumeration_url !== ENUMERATION_URL ||
    value.reported_total !== EXPECTED_COUNTS.datasets ||
    value.enumerated_rows !== EXPECTED_COUNTS.datasets ||
    value.unique_dataset_ids !== EXPECTED_COUNTS.datasets ||
    value.dataset_id_sha256 !== EXPECTED_DATASET_ID_SHA256 ||
    ids.length !== EXPECTED_COUNTS.datasets ||
    ids.some((id) => typeof id !== "string" || !supplements.has(id))
  ) {
    throw new Error("data-one-window dataset manifest membership changed");
  }
}

export function assertDataOneWindowLatestRunOrder(
  runs: readonly Readonly<Record<string, unknown>>[],
): void {
  if (
    runs.length !== 6 ||
    runs[0]?.run_id !== LATEST_RUN_ID ||
    runs[1]?.run_id !== REPEAT_RUN_ID ||
    runs[2]?.run_id !== BASELINE_RUN_ID
  ) {
    throw new Error("data-one-window latest FULL snapshot run drifted");
  }
}

function validateDatabaseHeader(database: DatabaseSync): void {
  const source = database
    .prepare(
      `SELECT name, official_owner, base_url, authority_level, collector_type,
              enumeration_url, auth_env_var, review_state, enabled
         FROM source_registry WHERE source_id = ?`,
    )
    .get(SOURCE_ID) as Record<string, unknown> | undefined;
  if (
    !source ||
    source.base_url !== "https://data1window.kr/" ||
    source.authority_level !== "AGGREGATOR" ||
    source.collector_type !== "CURSOR" ||
    source.enumeration_url !== ENUMERATION_URL ||
    source.auth_env_var !== null ||
    source.review_state !== "CONVERGED" ||
    source.enabled !== 1
  ) {
    throw new Error("data-one-window CONVERGED source registry evidence changed");
  }
  const runs = database
    .prepare(
      `SELECT run_id, epoch_id, mode, collector_version, parser_version,
              status, reported_total, fetched_count, unique_count, new_count,
              changed_count, missing_count, fatal_error_count, artifact_sha256
         FROM crawl_run WHERE source_id = ? ORDER BY finished_at DESC`,
    )
    .all(SOURCE_ID) as Array<Record<string, unknown>>;
  assertDataOneWindowLatestRunOrder(runs);
  for (const [index, runId] of CONVERGENCE_RUN_IDS.entries()) {
    const row = runs[2 - index];
    if (
      !row ||
      row.run_id !== runId ||
      row.epoch_id !== EPOCH_ID ||
      row.mode !== "FULL" ||
      row.collector_version !== COLLECTOR_VERSION ||
      row.parser_version !== PARSER_VERSION ||
      row.status !== "COMPLETE" ||
      row.reported_total !== EXPECTED_COUNTS.datasets ||
      row.fetched_count !== EXPECTED_COUNTS.datasets ||
      row.unique_count !== EXPECTED_COUNTS.datasets ||
      row.new_count !== 0 ||
      row.changed_count !== (runId === BASELINE_RUN_ID ? 133_339 : 0) ||
      row.missing_count !== 0 ||
      row.fatal_error_count !== 0 ||
      row.artifact_sha256 !== EXPECTED_DATASET_MANIFEST_RAW_SHA256
    ) {
      throw new Error(`${runId} database crawl_run evidence changed`);
    }
  }
  const expectedMetrics: Record<string, [number, number, number, string]> = {
    category_partition_sum: [133_339, 133_339, 0, "RESOLVED"],
    file_type_partition_sum: [133_339, 133_339, 0, "RESOLVED"],
    platform_partition_sum: [133_339, 133_339, 0, "RESOLVED"],
    platform_registry_count: [43, 43, 0, "RESOLVED"],
    product_counter_sum_vs_search_index: [134_392, 133_339, -1_053, "OPEN"],
    product_type_partition_sum: [133_339, 133_339, 0, "RESOLVED"],
    search_index_duplicate_dataset_ids: [0, 0, 0, "RESOLVED"],
    search_index_reported_vs_enumerated_rows: [133_339, 133_339, 0, "RESOLVED"],
    search_index_reported_vs_unique_dataset_ids: [133_339, 133_339, 0, "RESOLVED"],
    sector_partition_sum: [133_339, 133_339, 0, "RESOLVED"],
  };
  const metrics = database
    .prepare(
      `SELECT metric_name, reported_value, observed_value, delta, status,
              consecutive_identical_full_runs, first_run_id, last_run_id
         FROM count_reconciliation
        WHERE epoch_id = ? AND source_id = ? ORDER BY metric_name`,
    )
    .all(EPOCH_ID, SOURCE_ID) as Array<Record<string, unknown>>;
  if (metrics.length !== Object.keys(expectedMetrics).length) {
    throw new Error("data-one-window reconciliation metric membership changed");
  }
  for (const metric of metrics) {
    const expected = expectedMetrics[String(metric.metric_name)];
    if (
      !expected ||
      metric.reported_value !== expected[0] ||
      metric.observed_value !== expected[1] ||
      metric.delta !== expected[2] ||
      metric.status !== expected[3] ||
      metric.consecutive_identical_full_runs !== 6 ||
      metric.first_run_id !== "data-one-window-catalog-20260718161600510" ||
      metric.last_run_id !== LATEST_RUN_ID
    ) {
      throw new Error(`data-one-window reconciliation changed: ${String(metric.metric_name)}`);
    }
  }
  for (const runId of CONVERGENCE_RUN_IDS) {
    const count = Number(
      (
        database
          .prepare(`SELECT COUNT(*) AS count FROM source_snapshot_member WHERE run_id = ?`)
          .get(runId) as { count: number }
      ).count,
    );
    if (count !== EXPECTED_COUNTS.datasets) {
      throw new Error(`${runId} snapshot membership count changed`);
    }
  }
  for (const [left, right] of [
    [BASELINE_RUN_ID, REPEAT_RUN_ID],
    [REPEAT_RUN_ID, LATEST_RUN_ID],
  ] as const) {
    const differences = Number(
      (
        database
          .prepare(
            `SELECT COUNT(*) AS count FROM (
               SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
               EXCEPT
               SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
             )`,
          )
          .get(left, right) as { count: number }
      ).count,
    );
    const reverseDifferences = Number(
      (
        database
          .prepare(
            `SELECT COUNT(*) AS count FROM (
               SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
               EXCEPT
               SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
             )`,
          )
          .get(right, left) as { count: number }
      ).count,
    );
    if (differences !== 0 || reverseDifferences !== 0) {
      throw new Error(`${left}/${right} snapshot membership drifted`);
    }
  }
}

function validateRawArtifactOccurrences(
  database: DatabaseSync,
  latestPageEvidence: readonly RawPageEvidence[],
): void {
  const rows = database
    .prepare(
      `SELECT artifact_sha256, official_url, local_path, mime_type,
              byte_length, row_count
         FROM raw_artifact_occurrence WHERE run_id = ? ORDER BY local_path`,
    )
    .all(LATEST_RUN_ID) as Array<{
    artifact_sha256: string;
    official_url: string;
    local_path: string;
    mime_type: string;
    byte_length: number;
    row_count: number | null;
  }>;
  if (
    rows.length !== EXPECTED_COUNTS.raw_artifacts ||
    sha256(JSON.stringify(rows)) !== EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256
  ) {
    throw new Error("data-one-window raw artifact occurrence seal changed");
  }
  const pages = new Map(latestPageEvidence.map((page) => [page.local_path, page]));
  for (const row of rows) {
    const path = resolve(repositoryRoot, row.local_path);
    const page = pages.get(row.local_path);
    if (page) {
      if (
        page.raw_sha256 !== row.artifact_sha256 ||
        page.raw_byte_length !== row.byte_length ||
        page.row_count !== row.row_count
      ) {
        throw new Error(`${row.local_path} raw occurrence differs from parsed page`);
      }
      continue;
    }
    const bytes = readFileSync(path);
    if (sha256(bytes) !== row.artifact_sha256 || bytes.byteLength !== row.byte_length) {
      throw new Error(`${row.local_path} raw occurrence content changed`);
    }
  }
}

function parseInventoryPayload(
  row: SnapshotObservationRow,
  supplement: RawSupplement,
): DataOneWindowRuntimeDataset {
  if (
    row.record_type !== SOURCE_RECORD_TYPE ||
    row.checklist_status !== "ACCESS_EVIDENCE_READY" ||
    row.observation_id !==
      sha256OneWindow(`${SOURCE_ID}\0${SOURCE_RECORD_TYPE}\0${row.external_id}`) ||
    row.payload_sha256 !== supplement.inventory_payload_sha256 ||
    sha256(row.payload_json) !== row.payload_sha256
  ) {
    throw new Error(`snapshot identity/payload mismatch for ${row.external_id}`);
  }
  const value = JSON.parse(row.payload_json) as unknown;
  if (!isRecord(value)) throw new Error(`${row.external_id} payload must be object`);
  exactKeys(
    value,
    [
      "access",
      "catalog_ids",
      "dataset_id",
      "description",
      "elastic_id",
      "format",
      "keywords",
      "landing_url",
      "modified",
      "platform",
      "schema_version",
      "sector",
      "source_modified_at",
      "title",
    ],
    `${row.external_id} payload`,
  );
  if (
    value.schema_version !== "one-window-dataset-v2" ||
    value.dataset_id !== row.external_id ||
    value.elastic_id !== row.external_id ||
    !/^[0-9]{6,9}$/u.test(row.external_id) ||
    !isRecord(value.platform) ||
    !isRecord(value.sector) ||
    !isRecord(value.format) ||
    !isRecord(value.access)
  ) {
    throw new Error(`${row.external_id} payload identity/nesting changed`);
  }
  exactKeys(
    value.platform,
    ["homepage", "listed_owner", "name", "registry_id", "registry_name"],
    `${row.external_id}.platform`,
  );
  exactKeys(value.sector, ["category", "name"], `${row.external_id}.sector`);
  exactKeys(value.format, ["file_type", "product_type"], `${row.external_id}.format`);
  exactKeys(value.access, ["price_info"], `${row.external_id}.access`);
  const title = requiredString(value.title, `${row.external_id}.title`);
  if (typeof value.description !== "string") {
    throw new Error(`${row.external_id}.description must be string`);
  }
  const description = value.description;
  const platformName = requiredString(value.platform.name, `${row.external_id}.platform.name`);
  const platformId = requiredString(
    value.platform.registry_id,
    `${row.external_id}.platform.registry_id`,
  );
  const platformRegistryName = requiredString(
    value.platform.registry_name,
    `${row.external_id}.platform.registry_name`,
  );
  const homepage = nullableString(
    value.platform.homepage,
    `${row.external_id}.platform.homepage`,
  );
  const listedOwner = nullableString(
    value.platform.listed_owner,
    `${row.external_id}.platform.listed_owner`,
  );
  const sectorName = requiredString(value.sector.name, `${row.external_id}.sector.name`);
  const categoryName = requiredString(
    value.sector.category,
    `${row.external_id}.sector.category`,
  );
  const productType = requiredString(
    value.format.product_type,
    `${row.external_id}.format.product_type`,
  );
  if (productType !== "데이터서비스(API)" && productType !== "파일 데이터(FILE)") {
    throw new Error(`${row.external_id} product type changed`);
  }
  const fileType = requiredString(value.format.file_type, `${row.external_id}.format.file_type`);
  const priceInfo = requiredString(value.access.price_info, `${row.external_id}.access.price_info`);
  if (priceInfo !== "Y" && priceInfo !== "N") {
    throw new Error(`${row.external_id} price_info changed`);
  }
  const keywords = nullableString(value.keywords, `${row.external_id}.keywords`);
  const modified = requiredString(value.modified, `${row.external_id}.modified`);
  const sourceModifiedAt = nullableString(
    value.source_modified_at,
    `${row.external_id}.source_modified_at`,
  );
  const catalogIds = stringArray(value.catalog_ids, `${row.external_id}.catalog_ids`);
  const landingUrl = `${OFFICIAL_ORIGIN}/dbSrch/detail?id=${row.external_id}`;
  const classificationParts = [platformName, sectorName, categoryName].filter(
    (part, index, parts) => parts.indexOf(part) === index,
  );
  if (
    value.landing_url !== landingUrl ||
    row.title !== title ||
    row.description !== description ||
    row.provider_code !== platformId ||
    row.provider_name !== platformName ||
    row.classification !== classificationParts.join(" > ") ||
    row.landing_url !== landingUrl ||
    row.source_modified_at !== sourceModifiedAt
  ) {
    throw new Error(`${row.external_id} DB metadata/payload projection changed`);
  }
  const isPublicPortal = platformId === "81" && platformName === "공공데이터포털";
  return {
    schema_version: "static-catalog-dataset-v1",
    dataset_id: row.external_id,
    catalog_ids: catalogIds,
    title,
    description,
    provider_platform: {
      name: platformName,
      registry_id: platformId,
      registry_name: platformRegistryName,
      homepage_metadata:
        homepage === null
          ? null
          : {
              url: homepage,
              callable: false,
              operation_id: null,
              blocker_code: "EXTERNAL_NAVIGATION_DISABLED",
            },
      listed_owner: listedOwner,
    },
    classification: {
      sector_name: sectorName,
      category_name: categoryName,
      catalog_classification: supplement.catalog_classification,
    },
    public_private_marker: isPublicPortal
      ? {
          value: "PUBLIC",
          evidence: "EXACT_PLATFORM_REGISTRY_ID_81_PUBLIC_DATA_PORTAL",
        }
      : {
          value: "UNSPECIFIED",
          evidence: "DATASET_LEVEL_PUBLIC_PRIVATE_FIELD_NOT_EXPOSED",
        },
    format: { product_type: productType, file_type: fileType },
    access_metadata: { price_info_raw: priceInfo },
    keywords,
    modified_raw: modified,
    source_modified_at: sourceModifiedAt,
    official_landing: {
      landing_id: `landing:${row.external_id}`,
      parent_dataset_id: row.external_id,
      url: landingUrl,
      callable: false,
      operation_id: null,
      blocker_code: "EXTERNAL_NAVIGATION_DISABLED",
    },
    data_access: {
      access_id: `data-access:${row.external_id}`,
      parent_dataset_id: row.external_id,
      endpoint_url: null,
      callable: false,
      operation_id: null,
      blocker_code: "REMOTE_DATA_CONTRACT_NOT_SEALED",
    },
  };
}

function openWriter(path: string): FileWriter {
  mkdirSync(dirname(path), { recursive: true });
  return {
    path,
    descriptor: openSync(path, "wx"),
    hash: createHash("sha256"),
    byte_length: 0,
    line_count: 0,
    max_line_bytes: 0,
  };
}

function writeBuffer(writer: FileWriter, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.byteLength) {
    offset += writeSync(
      writer.descriptor,
      buffer,
      offset,
      buffer.byteLength - offset,
    );
  }
  writer.hash.update(buffer);
  writer.byte_length += buffer.byteLength;
}

function writeJsonLine(writer: FileWriter, value: unknown): void {
  const line = Buffer.from(JSON.stringify(value), "utf8");
  writeBuffer(writer, line);
  writeBuffer(writer, Buffer.from("\n"));
  writer.line_count += 1;
  writer.max_line_bytes = Math.max(writer.max_line_bytes, line.byteLength);
}

function closeWriter(writer: FileWriter): {
  sha256: string;
  byte_length: number;
  line_count: number;
  max_line_bytes: number;
} {
  closeSync(writer.descriptor);
  writer.descriptor = -1;
  return {
    sha256: writer.hash.digest("hex"),
    byte_length: writer.byte_length,
    line_count: writer.line_count,
    max_line_bytes: writer.max_line_bytes,
  };
}

function fileSha256(path: string): string {
  const descriptor = openSync(path, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const count = readSync(descriptor, buffer, 0, buffer.byteLength, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(descriptor);
  }
  return hash.digest("hex");
}

function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Preserve the original error.
    }
    throw error;
  }
}

function evidenceHeader(): Record<string, unknown> {
  const payload = {
    schema_version: "data-one-window-content-evidence-header-v1",
    official_source_id: SOURCE_ID,
    official_catalog_url: OFFICIAL_CATALOG_URL,
    source_authority: "AGGREGATOR",
    scope: {
      catalog_scope: "PUBLIC_AND_PRIVATE_PLATFORM_LOCATION_METADATA",
      complete_korean_public_data_claim: false,
      dataset_level_public_private_field_exposed: false,
      marker_policy:
        "Only exact platform registry ID 81 (공공데이터포털) is marked PUBLIC; every other dataset remains UNSPECIFIED rather than inferred PRIVATE.",
    },
    provenance: {
      epoch_id: EPOCH_ID,
      convergence_run_ids: CONVERGENCE_RUN_IDS,
      snapshot_run_id: LATEST_RUN_ID,
      collector_version: COLLECTOR_VERSION,
      parser_version: PARSER_VERSION,
      snapshot_report_sha256: EXPECTED_REPORT_SHA256[LATEST_RUN_ID],
      repeat_comparison_report_sha256: EXPECTED_COMPARISON_REPORT_SHA256,
      source_document_hash_pair_sha256:
        EXPECTED_SOURCE_DOCUMENT_HASH_PAIR_SHA256,
      inventory_payload_hash_pair_sha256:
        EXPECTED_INVENTORY_PAYLOAD_HASH_PAIR_SHA256,
      snapshot_membership_identity_sha256:
        EXPECTED_SNAPSHOT_IDENTITY_SHA256,
      dataset_id_sha256: EXPECTED_DATASET_ID_SHA256,
      convergence_review_state: "CONVERGED",
    },
    counts: EXPECTED_COUNTS,
    hierarchy: {
      source_record_types: [SOURCE_RECORD_TYPE],
      source_parent_relationships: "NONE",
      platform_metadata_is_nested: true,
      runtime_external_relations_are_derived_noncallable_metadata: true,
    },
    product_counter_caveat: {
      status: "OPEN",
      reported_product_counter_sum: 134_392,
      observed_search_index_rows: 133_339,
      delta: -1_053,
      impact:
        "The exact PIT search-index snapshot is sealed; the separate product counters are not treated as additional dataset rows.",
    },
    operations: [],
    credentials: [],
  };
  return {
    ...payload,
    header_payload_sha256: sha256(JSON.stringify(payload)),
  };
}

export async function generateDataOneWindowSourceContracts(options: {
  databasePath?: string;
  reportDirectory?: string;
  rawRoot?: string;
  evidenceDirectory?: string;
  runtimeSealPath?: string;
  runtimeAssetPath?: string;
} = {}): Promise<{
  evidence_path: string;
  evidence_gzip_sha256: string;
  evidence_raw_sha256: string;
  runtime_seal_path: string;
  runtime_seal_payload_sha256: string;
  runtime_asset_path: string;
  runtime_asset_sha256: string;
  runtime_asset_byte_length: number;
  runtime_asset_max_line_bytes: number;
  dataset_count: 133_339;
  operation_count: 0;
}> {
  const databasePath = resolve(options.databasePath ?? defaultDatabasePath);
  const reportDirectory = resolve(
    options.reportDirectory ?? DEFAULT_REPORT_DIRECTORY,
  );
  const rawRoot = resolve(options.rawRoot ?? DEFAULT_RAW_ROOT);
  const evidenceDirectory = resolve(
    options.evidenceDirectory ?? DEFAULT_EVIDENCE_DIRECTORY,
  );
  const runtimeSealPath = resolve(
    options.runtimeSealPath ?? DEFAULT_RUNTIME_SEAL_PATH,
  );
  const runtimeAssetPath = resolve(
    options.runtimeAssetPath ?? DEFAULT_RUNTIME_ASSET_PATH,
  );
  validateComparisonReport(reportDirectory);
  const snapshots = CONVERGENCE_RUN_IDS.map((runId) =>
    loadRawSnapshot(rawRoot, reportDirectory, runId, runId === LATEST_RUN_ID),
  );
  if (
    new Set(
      snapshots.map((snapshot) => snapshot.source_document_hash_pair_sha256),
    ).size !== 1 ||
    new Set(
      snapshots.map((snapshot) => snapshot.inventory_payload_hash_pair_sha256),
    ).size !== 1
  ) {
    throw new Error("data-one-window repeated raw snapshots are not semantically stable");
  }
  const latest = snapshots[2]!;
  const supplements = latest.supplements;
  if (!supplements || supplements.size !== EXPECTED_COUNTS.datasets) {
    throw new Error("latest data-one-window raw supplement membership changed");
  }
  validateDatasetManifest(rawRoot, supplements);

  const database = new DatabaseSync(databasePath, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 30000");
  const runtimeTemporary = `${runtimeAssetPath}.${process.pid}.${randomUUID()}.tmp`;
  mkdirSync(evidenceDirectory, { recursive: true });
  const evidenceRawTemporary = resolve(
    evidenceDirectory,
    `.data-one-window-evidence.${process.pid}.${randomUUID()}.jsonl.tmp`,
  );
  const evidenceGzipTemporary = resolve(
    evidenceDirectory,
    `.data-one-window-evidence.${process.pid}.${randomUUID()}.jsonl.gz.tmp`,
  );
  let runtimeWriter: FileWriter | null = null;
  let evidenceWriter: FileWriter | null = null;
  try {
    validateDatabaseHeader(database);
    validateRawArtifactOccurrences(database, latest.page_evidence);
    mkdirSync(dirname(runtimeTemporary), { recursive: true });
    runtimeWriter = openWriter(runtimeTemporary);
    evidenceWriter = openWriter(evidenceRawTemporary);
    writeJsonLine(evidenceWriter, evidenceHeader());
    const identityHash = createHash("sha256");
    identityHash.update("[");
    const datasetIdentityHash = createHash("sha256");
    datasetIdentityHash.update("[");
    const platformCounts = new Map<string, number>();
    const productTypeCounts = new Map<string, number>();
    const markerCounts: Record<DataOneWindowPublicPrivateMarker, number> = {
      PUBLIC: 0,
      PRIVATE: 0,
      UNSPECIFIED: 0,
    };
    let count = 0;
    let previousId = "";
    const statement = database.prepare(
      `SELECT so.external_id, so.observation_id, so.record_type, so.title,
              so.description, so.classification, so.provider_code,
              so.provider_name, so.landing_url, so.source_modified_at,
              so.payload_json, so.payload_sha256, mc.status AS checklist_status
         FROM source_snapshot_member AS ssm
         JOIN source_observation AS so ON so.observation_id = ssm.observation_id
         LEFT JOIN mcp_checklist AS mc ON mc.observation_id = so.observation_id
        WHERE ssm.run_id = ?
        ORDER BY so.external_id COLLATE BINARY`,
    );
    for (const rawRow of statement.iterate(LATEST_RUN_ID)) {
      const row = rawRow as unknown as SnapshotObservationRow;
      const supplement = supplements.get(row.external_id);
      if (
        !supplement ||
        (previousId !== "" && compareStrings(previousId, row.external_id) >= 0)
      ) {
        throw new Error(`snapshot duplicate/order/raw parent changed: ${row.external_id}`);
      }
      const runtime = parseInventoryPayload(row, supplement);
      if (count > 0) {
        identityHash.update(",");
        datasetIdentityHash.update(",");
      }
      identityHash.update(
        JSON.stringify([row.external_id, row.observation_id, row.record_type]),
      );
      datasetIdentityHash.update(JSON.stringify(row.external_id));
      writeJsonLine(runtimeWriter, compactRuntimeTuple(runtime));
      writeJsonLine(evidenceWriter, {
        schema_version: "data-one-window-evidence-dataset-v1",
        snapshot_run_id: LATEST_RUN_ID,
        observation_id: row.observation_id,
        record_type: SOURCE_RECORD_TYPE,
        checklist_status: "ACCESS_EVIDENCE_READY",
        source_document_sha256: supplement.source_document_sha256,
        inventory_payload_sha256: row.payload_sha256,
        runtime_projection: runtime,
      });
      increment(platformCounts, runtime.provider_platform.name);
      increment(productTypeCounts, runtime.format.product_type);
      markerCounts[runtime.public_private_marker.value] += 1;
      supplements.delete(row.external_id);
      previousId = row.external_id;
      count += 1;
    }
    const observedIdentitySha = identityHash.update("]").digest("hex");
    const datasetIdentitySha = datasetIdentityHash.update("]").digest("hex");
    if (
      count !== EXPECTED_COUNTS.datasets ||
      Number(supplements.size) !== 0 ||
      observedIdentitySha !== EXPECTED_SNAPSHOT_IDENTITY_SHA256 ||
      canonicalOneWindowJson(sortedCounts(platformCounts)) !==
        canonicalOneWindowJson(latest.report.platform_counts) ||
      canonicalOneWindowJson(sortedCounts(productTypeCounts)) !==
        canonicalOneWindowJson(EXPECTED_COUNTS.product_types) ||
      JSON.stringify(markerCounts) !==
        JSON.stringify(EXPECTED_COUNTS.public_private_markers)
    ) {
      throw new Error("data-one-window snapshot/runtime count reconciliation changed");
    }
    const runtimeMeta = closeWriter(runtimeWriter);
    runtimeWriter = null;
    const evidenceRawMeta = closeWriter(evidenceWriter);
    evidenceWriter = null;
    if (
      runtimeMeta.line_count !== EXPECTED_COUNTS.datasets ||
      evidenceRawMeta.line_count !== EXPECTED_COUNTS.datasets + 1
    ) {
      throw new Error("data-one-window output line count changed");
    }
    await pipeline(
      createReadStream(evidenceRawTemporary),
      createGzip({ level: 9 }),
      createWriteStream(evidenceGzipTemporary, { flags: "wx" }),
    );
    const evidenceGzipSha = fileSha256(evidenceGzipTemporary);
    const evidenceFinalPath = resolve(
      evidenceDirectory,
      `data-one-window-evidence-${evidenceGzipSha}.jsonl.gz`,
    );
    const evidenceGzipBytes = statSync(evidenceGzipTemporary).size;
    if (existsSync(evidenceFinalPath)) {
      if (
        statSync(evidenceFinalPath).size !== evidenceGzipBytes ||
        fileSha256(evidenceFinalPath) !== evidenceGzipSha
      ) {
        throw new Error("content-addressed data-one-window evidence collision");
      }
      unlinkSync(evidenceGzipTemporary);
    } else {
      renameSync(evidenceGzipTemporary, evidenceFinalPath);
    }
    unlinkSync(evidenceRawTemporary);
    const sealPayload = {
      contract_version: "streamable-static-catalog-seal-v1" as const,
      source_contract_version:
        "data-one-window-catalog-source-contracts-v1" as const,
      official_source_id: SOURCE_ID,
      official_catalog_url: OFFICIAL_CATALOG_URL,
      source_authority: "AGGREGATOR" as const,
      scope: {
        catalog_scope: "PUBLIC_AND_PRIVATE_PLATFORM_LOCATION_METADATA" as const,
        complete_korean_public_data_claim: false as const,
        dataset_level_public_private_field_exposed: false as const,
      },
      provenance: {
        epoch_id: EPOCH_ID,
        baseline_run_id: BASELINE_RUN_ID,
        repeat_run_id: REPEAT_RUN_ID,
        snapshot_run_id: LATEST_RUN_ID,
        collector_version: COLLECTOR_VERSION,
        parser_version: PARSER_VERSION,
        snapshot_report_sha256: EXPECTED_REPORT_SHA256[LATEST_RUN_ID],
        repeat_comparison_report_sha256:
          EXPECTED_COMPARISON_REPORT_SHA256,
        source_document_hash_pair_sha256:
          EXPECTED_SOURCE_DOCUMENT_HASH_PAIR_SHA256,
        snapshot_membership_identity_sha256:
          EXPECTED_SNAPSHOT_IDENTITY_SHA256,
        dataset_id_sha256: EXPECTED_DATASET_ID_SHA256,
        convergence_review_state: "CONVERGED" as const,
      },
      counts: EXPECTED_COUNTS,
      product_counter_caveat: {
        status: "OPEN" as const,
        reported_product_counter_sum: 134_392 as const,
        observed_search_index_rows: 133_339 as const,
        delta: -1_053 as const,
      },
      hierarchy: {
        source_record_types: [SOURCE_RECORD_TYPE] as [typeof SOURCE_RECORD_TYPE],
        source_parent_relationships: "NONE" as const,
        platform_metadata_is_nested: true as const,
        runtime_external_relations_are_derived_noncallable_metadata: true as const,
      },
      operations: [] as [],
      credentials: [] as [],
      runtime_policy: {
        local_catalog_only: true as const,
        network_access: false as const,
        external_navigation_supported: false as const,
        remote_data_execution_supported: false as const,
        all_external_relations_callable: false as const,
        blocker_codes: [
          "EXTERNAL_NAVIGATION_DISABLED",
          "REMOTE_DATA_CONTRACT_NOT_SEALED",
        ] as [
          "EXTERNAL_NAVIGATION_DISABLED",
          "REMOTE_DATA_CONTRACT_NOT_SEALED",
        ],
      },
      content_addressed_evidence: {
        format: "JSONL_GZIP" as const,
        relative_path: relative(repositoryRoot, evidenceFinalPath).replaceAll(
          "\\",
          "/",
        ),
        gzip_sha256: evidenceGzipSha,
        gzip_byte_length: evidenceGzipBytes,
        raw_sha256: evidenceRawMeta.sha256,
        raw_byte_length: evidenceRawMeta.byte_length,
        line_count: 133_340 as const,
      },
      projection: {
        format: "JSONL" as const,
        schema_version: "data-one-window-runtime-tuple-v1" as const,
        tuple_fields: [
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
        ] as DataOneWindowRuntimeSeal["projection"]["tuple_fields"],
        marker_encoding: {
          P: "PUBLIC" as const,
          U: "UNSPECIFIED" as const,
        },
        product_type_encoding: {
          A: "데이터서비스(API)" as const,
          F: "파일 데이터(FILE)" as const,
        },
        relative_asset_path: "assets/catalogs/data-one-window.jsonl" as const,
        sha256: runtimeMeta.sha256,
        byte_length: runtimeMeta.byte_length,
        line_count: 133_339 as const,
        max_line_bytes: runtimeMeta.max_line_bytes,
        dataset_count: 133_339 as const,
        landing_relation_count: 133_339 as const,
        data_access_relation_count: 133_339 as const,
        dataset_identity_sha256: datasetIdentitySha,
        provider_platform_counts: sortedCounts(platformCounts),
        product_type_counts: sortedCounts(productTypeCounts),
        public_private_marker_counts: markerCounts,
      },
    };
    const seal: DataOneWindowRuntimeSeal = {
      ...sealPayload,
      generated_payload_sha256: sha256(JSON.stringify(sealPayload)),
    };
    renameSync(runtimeTemporary, runtimeAssetPath);
    atomicWriteJson(runtimeSealPath, seal);
    return {
      evidence_path: evidenceFinalPath,
      evidence_gzip_sha256: evidenceGzipSha,
      evidence_raw_sha256: evidenceRawMeta.sha256,
      runtime_seal_path: runtimeSealPath,
      runtime_seal_payload_sha256: seal.generated_payload_sha256,
      runtime_asset_path: runtimeAssetPath,
      runtime_asset_sha256: runtimeMeta.sha256,
      runtime_asset_byte_length: runtimeMeta.byte_length,
      runtime_asset_max_line_bytes: runtimeMeta.max_line_bytes,
      dataset_count: 133_339,
      operation_count: 0,
    };
  } finally {
    database.close();
    for (const writer of [runtimeWriter, evidenceWriter]) {
      if (writer && writer.descriptor >= 0) {
        try {
          closeSync(writer.descriptor);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    for (const path of [
      runtimeTemporary,
      evidenceRawTemporary,
      evidenceGzipTemporary,
    ]) {
      if (existsSync(path)) {
        try {
          unlinkSync(path);
        } catch {
          // Preserve the primary error.
        }
      }
    }
  }
}

async function main(): Promise<void> {
  const result = await generateDataOneWindowSourceContracts({
    databasePath: process.env.DATA_ONE_WINDOW_SOURCE_DATABASE?.trim() || undefined,
    reportDirectory:
      process.env.DATA_ONE_WINDOW_REPORT_DIRECTORY?.trim() || undefined,
    rawRoot: process.env.DATA_ONE_WINDOW_RAW_ROOT?.trim() || undefined,
    evidenceDirectory:
      process.env.DATA_ONE_WINDOW_EVIDENCE_DIRECTORY?.trim() || undefined,
    runtimeSealPath:
      process.env.DATA_ONE_WINDOW_RUNTIME_SEAL_OUTPUT?.trim() || undefined,
    runtimeAssetPath:
      process.env.DATA_ONE_WINDOW_RUNTIME_ASSET_OUTPUT?.trim() || undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await main();
}
