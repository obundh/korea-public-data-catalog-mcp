import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import { defaultDatabasePath, repositoryRoot } from "./db.js";

const SOURCE_ID = "seoul-open-data" as const;
const PORTAL_ORIGIN = "https://data.seoul.go.kr" as const;
const CATALOG_URL =
  "https://data.seoul.go.kr/dataList/datasetList.do" as const;
const UNSAFE_API_ORIGIN = "http://openapi.seoul.go.kr:8088" as const;
const UNSAFE_API_EVIDENCE_URL =
  "http://openapi.seoul.go.kr:8088/<SEOUL_OPEN_DATA_API_KEY>/json/SearchOpenDataServiceList/1/5/" as const;
const OUTPUT_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/seoul-open-data-catalog.json",
);
const RUNTIME_SEAL_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/seoul-open-data-runtime-seal.json",
);
const RUNTIME_PROJECTION_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/seoul-open-data.jsonl",
);
const RUNTIME_PROJECTION_RELATIVE_PATH =
  "assets/catalogs/seoul-open-data.jsonl" as const;

const ACCESS_TYPES = [
  "CHART",
  "FILE",
  "LINK",
  "LOD",
  "MAP",
  "OPEN_API",
  "SHEET",
] as const;
export type SeoulOpenDataAccessType = (typeof ACCESS_TYPES)[number];

const BLOCKER_CODES = [
  "UNSAFE_HTTP_8088_TRANSPORT",
  "MISSING_EXACT_SERVICE_CONTRACTS",
  "NO_DATA_VALUE_SUCCESS_FIXTURES",
  "AUTHENTICATED_CATALOG_API_NOT_FULL",
] as const;

const EXPECTED = {
  run_id: "seoul-open-data-full-20260718140857108",
  epoch_id: "kr-public-data-2026-07-18",
  collector_version: "seoul-catalog-v1",
  parser_version: "seoul-parser-v1",
  run_report_path:
    "inventory/reports/seoul-open-data-full-20260718140857108.json",
  run_report_sha256:
    "7e74dd33fe58c16e418cbb5e75e79c12ef3496672b5d7d85f559105e2025b16e",
  raw_artifact_aggregate_sha256:
    "4695c2c838a76889465999c1ebbab2bd4d39c5843a9377f6bd01b99f22c3334c",
  raw_artifact_identity_sha256:
    "1e5985d3892c9906df4afbd8dc4132d06902c8e78891ecdddcaa28adac385676",
  source_observation_aggregate_sha256:
    "f39cc294db9524f01e39101795929e0bc05dbc0a94c8c92560cf40c8a6ec11c1",
  run_notes:
    "SEOUL_OPEN_DATA_API_KEY가 없어 공식 전수 API는 공개 sample 키 5건만 검증됨; 공식 SearchOpenDataServiceList 전수 수집 미완료",
  raw_artifact_count: 851,
  raw_artifact_row_count_sum: 33_065,
  dataset_count: 8_257,
  access_unit_count: 16_554,
  observation_count: 24_811,
  fetched_count: 41_370,
  changed_count: 7_559,
  monthly_manifest_count: 8_249,
  ui_page_count: 826,
  sheet_request_count: 17,
  api_sample_count: 5,
  checklist_ready_count: 19_189,
  checklist_blocked_auth_count: 5_622,
  access_type_counts: {
    CHART: 1_883,
    FILE: 1_177,
    LINK: 334,
    LOD: 91,
    MAP: 124,
    OPEN_API: 5_622,
    SHEET: 7_323,
  },
} as const;

interface RunRow {
  run_id: string;
  epoch_id: string;
  source_id: string;
  mode: string;
  collector_version: string;
  parser_version: string;
  status: string;
  reported_total: number | null;
  fetched_count: number;
  unique_count: number;
  new_count: number;
  changed_count: number;
  missing_count: number;
  fatal_error_count: number;
  artifact_sha256: string | null;
  notes: string;
}

interface RegistryRow {
  name: string;
  official_owner: string;
  base_url: string;
  enumeration_url: string | null;
  auth_env_var: string | null;
  review_state: string;
  enabled: number;
}

interface ObservationRow {
  observation_id: string;
  external_id: string;
  record_type: string;
  title: string;
  description: string;
  classification: string;
  provider_name: string;
  landing_url: string;
  source_modified_at: string | null;
  payload_json: string;
  payload_sha256: string;
  active_in_source: number;
  last_run_id: string;
  checklist_status: string | null;
}

interface RawArtifactReportRow {
  label: string;
  official_url: string;
  local_path: string;
  mime_type: string;
  raw_byte_length: number;
  stored_byte_length: number;
  sha256: string;
  row_count: number | null;
}

interface TypeCounts {
  SHEET: number;
  OPEN_API: number;
  FILE: number;
  LOD: number;
  CHART: number;
  MAP: number;
  LINK: number;
}

interface SeoulRunReport {
  run_id: string;
  source_id: string;
  epoch_id: string;
  status: string;
  authentication: {
    environment_variable: string;
    configured_non_sample_key: boolean;
    sample_key_used: boolean;
    credential_persisted: boolean;
    completion_requires_non_sample_key: boolean;
  };
  official_enumerators: {
    catalog_api_documentation: string;
    catalog_api_service: string;
    catalog_sheet_metadata: string;
    catalog_ui: string;
    portal_index: string;
  };
  catalog_api: {
    reported_access_total: number;
    expected_requests: number;
    fetched_requests: number;
    fetched_rows: number;
    unique_access_units: number;
    duplicate_access_units_from_overlap: unknown[];
    counts_by_type: TypeCounts;
    full: boolean;
  };
  catalog_sheet: {
    reported_access_total: number;
    expected_requests: number;
    fetched_requests: number;
    fetched_rows: number;
    unique_access_units: number;
    duplicate_access_units: unknown[];
    counts_by_type: TypeCounts;
    full: boolean;
  };
  catalog_ui: {
    reported_dataset_total: number;
    expected_pages: number;
    fetched_pages: number;
    fetched_rows: number;
    unique_datasets: number;
    duplicate_dataset_ids: unknown[];
    access_units: number;
    unique_access_units: number;
    duplicate_access_units: unknown[];
    counts_by_type: TypeCounts;
    full: boolean;
  };
  portal_index: {
    counts_by_type: TypeCounts;
    reported_access_total: number;
    ui_count_mismatches: unknown[];
    api_count_mismatches: unknown[];
    sheet_count_mismatches: unknown[];
  };
  monthly_manifest: {
    period: string;
    records: number;
    unique_service_ids: number;
    unique_landing_ids: number;
    duplicate_service_ids: unknown[];
    duplicate_landing_ids: unknown[];
    status_counts: Record<string, number>;
    valid: boolean;
  };
  symmetric_difference: {
    api_only_access_units: unknown[];
    ui_only_from_api_access_units: unknown[];
    sheet_only_access_units: unknown[];
    ui_only_from_sheet_access_units: unknown[];
    api_evaluated: boolean;
    sheet_evaluated: boolean;
  };
  inventory: {
    observations: number;
    new: number;
    changed: number;
    missing_from_previous_complete: number;
    checklist_status_counts: Record<string, number>;
  };
  completion_predicates: Record<string, boolean>;
  raw_artifacts: RawArtifactReportRow[];
}

interface DataGoAlias {
  source_id: string;
  external_id: string;
  record_type: string;
  landing_url: string;
}

interface DatasetPayload {
  seoul_source_id: string;
  seoul_catalog_ids: string[];
  dataset_kind: string;
  service_kind: string | null;
  access_types: SeoulOpenDataAccessType[];
  current_ui_observed: boolean;
  official_catalog_api_observed: boolean;
  latest_monthly_manifest: Record<string, unknown> | null;
  data_go_kr_aliases: DataGoAlias[];
}

interface AccessPayload {
  seoul_source_id: string;
  seoul_catalog_id: string | null;
  access_type: SeoulOpenDataAccessType;
  portal_label: string | null;
  portal_tab_code: string | null;
  detail_url: string;
  update_cycle: string | null;
  delivery_mode: string;
  realtime: boolean;
  authentication_required: boolean;
  authentication_environment_variable: string | null;
  official_catalog_metadata_row: Record<string, unknown> | null;
  data_go_kr_aliases: DataGoAlias[];
}

export interface GeneratedSeoulAccessUnit {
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

export interface GeneratedSeoulDataset {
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
  latest_monthly_manifest: Record<string, unknown> | null;
  data_go_kr_aliases: DataGoAlias[];
  access_units: GeneratedSeoulAccessUnit[];
}

export interface GeneratedSeoulOpenDataCatalog {
  contract_version: "seoul-open-data-local-catalog-v1";
  official_source_id: typeof SOURCE_ID;
  official_portal_origin: typeof PORTAL_ORIGIN;
  official_catalog_url: typeof CATALOG_URL;
  provenance: {
    run_id: typeof EXPECTED.run_id;
    epoch_id: typeof EXPECTED.epoch_id;
    collector_version: typeof EXPECTED.collector_version;
    parser_version: typeof EXPECTED.parser_version;
    run_status: "PARTIAL";
    run_report_path: typeof EXPECTED.run_report_path;
    run_report_sha256: typeof EXPECTED.run_report_sha256;
    raw_artifact_aggregate_sha256:
      typeof EXPECTED.raw_artifact_aggregate_sha256;
    raw_artifact_identity_sha256:
      typeof EXPECTED.raw_artifact_identity_sha256;
    source_observation_aggregate_sha256:
      typeof EXPECTED.source_observation_aggregate_sha256;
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
    access_type_counts: TypeCounts;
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
    unsafe_transport_origin: typeof UNSAFE_API_ORIGIN;
    unsafe_transport_allowlisted: false;
    blocker_codes: readonly string[];
    blocker_statement: string;
  };
  datasets: GeneratedSeoulDataset[];
  generated_payload_sha256: string;
}

export interface GeneratedSeoulOpenDataRuntimeSeal {
  contract_version: "streamable-static-catalog-seal-v1";
  source_contract_version: "seoul-open-data-local-catalog-v1";
  official_source_id: typeof SOURCE_ID;
  official_portal_origin: typeof PORTAL_ORIGIN;
  official_catalog_url: typeof CATALOG_URL;
  audit_generated_payload_sha256: string;
  provenance: GeneratedSeoulOpenDataCatalog["provenance"];
  coverage: GeneratedSeoulOpenDataCatalog["coverage"];
  runtime_policy: GeneratedSeoulOpenDataCatalog["runtime_policy"];
  projection: {
    format: "JSONL";
    schema_version: "static-catalog-dataset-v1";
    relative_asset_path: typeof RUNTIME_PROJECTION_RELATIVE_PATH;
    sha256: string;
    byte_length: number;
    line_count: number;
    max_line_bytes: number;
    dataset_count: number;
    access_unit_count: number;
    access_type_counts: TypeCounts;
  };
  generated_payload_sha256: string;
}

export interface GeneratedSeoulOpenDataRuntimeAssets {
  projection_bytes: Buffer;
  seal: GeneratedSeoulOpenDataRuntimeSeal;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function exact(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${label} changed: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseObject<T>(value: string, label: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`${label} is not valid JSON`, { cause: error });
  }
  if (!isRecord(parsed)) throw new Error(`${label} must be a JSON object`);
  return parsed as T;
}

function assertSafePortalUrl(value: string, label: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new Error(`${label} is not a valid URL`, { cause: error });
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "data.seoul.go.kr" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new Error(`${label} is not an exact safe Seoul portal URL`);
  }
}

function assertExpectedRun(run: RunRow | undefined): RunRow {
  if (!run) throw new Error("Seoul Open Data latest full run is missing");
  if (run.run_id !== EXPECTED.run_id) {
    throw new Error(
      `Seoul Open Data latest full run_id changed: expected ${EXPECTED.run_id}, got ${run.run_id}`,
    );
  }
  exact(run.source_id, SOURCE_ID, "Seoul run source_id");
  exact(run.epoch_id, EXPECTED.epoch_id, "Seoul run epoch_id");
  exact(run.mode, "FULL", "Seoul run mode");
  exact(run.collector_version, EXPECTED.collector_version, "Seoul collector");
  exact(run.parser_version, EXPECTED.parser_version, "Seoul parser");
  exact(run.status, "PARTIAL", "Seoul run status");
  exact(run.reported_total, EXPECTED.observation_count, "Seoul reported total");
  exact(run.fetched_count, EXPECTED.fetched_count, "Seoul fetched count");
  exact(run.unique_count, EXPECTED.observation_count, "Seoul unique count");
  exact(run.new_count, 0, "Seoul new count");
  exact(run.changed_count, EXPECTED.changed_count, "Seoul changed count");
  exact(run.missing_count, 0, "Seoul missing count");
  exact(run.fatal_error_count, 0, "Seoul fatal error count");
  exact(
    run.artifact_sha256,
    EXPECTED.raw_artifact_aggregate_sha256,
    "Seoul raw artifact aggregate",
  );
  exact(run.notes, EXPECTED.run_notes, "Seoul run notes");
  return run;
}

function validateRegistry(database: DatabaseSync): void {
  const row = database
    .prepare(
      `SELECT name, official_owner, base_url, enumeration_url, auth_env_var,
              review_state, enabled
         FROM source_registry
        WHERE source_id = ?`,
    )
    .get(SOURCE_ID) as RegistryRow | undefined;
  if (!row) throw new Error("Seoul Open Data source registry row is missing");
  exact(row.name, "서울 열린데이터광장", "Seoul registry name");
  exact(row.official_owner, "서울특별시", "Seoul registry owner");
  exact(row.base_url, `${PORTAL_ORIGIN}/`, "Seoul registry base URL");
  exact(
    row.enumeration_url,
    "https://data.seoul.go.kr/dataList/OA-2250/A/1/datasetView.do",
    "Seoul registry enumeration URL",
  );
  exact(row.auth_env_var, "SEOUL_OPEN_DATA_API_KEY", "Seoul registry auth hint");
  exact(row.review_state, "ENUMERATION_VERIFIED", "Seoul review state");
  exact(row.enabled, 1, "Seoul enabled flag");
}

function validateTypeCounts(actual: TypeCounts, label: string): void {
  const keys = Object.keys(actual).sort(compareStrings);
  exact(keys, [...ACCESS_TYPES].sort(compareStrings), `${label} keys`);
  for (const type of ACCESS_TYPES) {
    exact(actual[type], EXPECTED.access_type_counts[type], `${label}.${type}`);
  }
}

function validateReportShape(report: SeoulRunReport, run: RunRow): void {
  exact(report.run_id, run.run_id, "Seoul report run_id");
  exact(report.source_id, SOURCE_ID, "Seoul report source_id");
  exact(report.epoch_id, EXPECTED.epoch_id, "Seoul report epoch_id");
  exact(report.status, "PARTIAL", "Seoul report status");
  exact(report.authentication, {
    environment_variable: "SEOUL_OPEN_DATA_API_KEY",
    configured_non_sample_key: false,
    sample_key_used: true,
    credential_persisted: false,
    completion_requires_non_sample_key: true,
  }, "Seoul report authentication");
  exact(
    report.official_enumerators.catalog_api_documentation,
    "https://data.seoul.go.kr/dataList/OA-2250/A/1/datasetView.do",
    "Seoul catalog API guide",
  );
  exact(
    report.official_enumerators.catalog_api_service,
    "SearchOpenDataServiceList",
    "Seoul catalog API service",
  );
  exact(report.official_enumerators.catalog_ui, CATALOG_URL, "Seoul catalog UI");

  exact(report.catalog_api.reported_access_total, EXPECTED.access_unit_count, "Seoul API total");
  exact(report.catalog_api.expected_requests, 1, "Seoul API expected requests");
  exact(report.catalog_api.fetched_requests, 1, "Seoul API fetched requests");
  exact(report.catalog_api.fetched_rows, EXPECTED.api_sample_count, "Seoul API rows");
  exact(report.catalog_api.unique_access_units, EXPECTED.api_sample_count, "Seoul API unique rows");
  exact(report.catalog_api.duplicate_access_units_from_overlap, [], "Seoul API duplicates");
  exact(report.catalog_api.full, false, "Seoul API full flag");

  exact(report.catalog_sheet.reported_access_total, EXPECTED.access_unit_count, "Seoul sheet total");
  exact(report.catalog_sheet.expected_requests, EXPECTED.sheet_request_count, "Seoul sheet requests");
  exact(report.catalog_sheet.fetched_requests, EXPECTED.sheet_request_count, "Seoul sheet fetched requests");
  exact(report.catalog_sheet.fetched_rows, EXPECTED.access_unit_count, "Seoul sheet rows");
  exact(report.catalog_sheet.unique_access_units, EXPECTED.access_unit_count, "Seoul sheet unique rows");
  exact(report.catalog_sheet.duplicate_access_units, [], "Seoul sheet duplicates");
  exact(report.catalog_sheet.full, true, "Seoul sheet full flag");

  exact(report.catalog_ui.reported_dataset_total, EXPECTED.dataset_count, "Seoul UI total");
  exact(report.catalog_ui.expected_pages, EXPECTED.ui_page_count, "Seoul UI pages");
  exact(report.catalog_ui.fetched_pages, EXPECTED.ui_page_count, "Seoul UI fetched pages");
  exact(report.catalog_ui.fetched_rows, EXPECTED.dataset_count, "Seoul UI rows");
  exact(report.catalog_ui.unique_datasets, EXPECTED.dataset_count, "Seoul UI unique datasets");
  exact(report.catalog_ui.duplicate_dataset_ids, [], "Seoul UI dataset duplicates");
  exact(report.catalog_ui.access_units, EXPECTED.access_unit_count, "Seoul UI access units");
  exact(report.catalog_ui.unique_access_units, EXPECTED.access_unit_count, "Seoul UI unique access units");
  exact(report.catalog_ui.duplicate_access_units, [], "Seoul UI access duplicates");
  exact(report.catalog_ui.full, true, "Seoul UI full flag");

  validateTypeCounts(report.catalog_sheet.counts_by_type, "Seoul sheet type counts");
  validateTypeCounts(report.catalog_ui.counts_by_type, "Seoul UI type counts");
  validateTypeCounts(report.portal_index.counts_by_type, "Seoul portal type counts");
  exact(report.portal_index.reported_access_total, EXPECTED.access_unit_count, "Seoul portal total");
  exact(report.portal_index.ui_count_mismatches, [], "Seoul portal/UI mismatches");
  exact(report.portal_index.sheet_count_mismatches, [], "Seoul portal/sheet mismatches");

  exact(report.monthly_manifest.period, "2026-06", "Seoul monthly period");
  exact(report.monthly_manifest.records, EXPECTED.monthly_manifest_count, "Seoul monthly rows");
  exact(report.monthly_manifest.unique_service_ids, EXPECTED.monthly_manifest_count, "Seoul monthly service IDs");
  exact(report.monthly_manifest.unique_landing_ids, EXPECTED.monthly_manifest_count, "Seoul monthly landing IDs");
  exact(report.monthly_manifest.duplicate_service_ids, [], "Seoul monthly service duplicates");
  exact(report.monthly_manifest.duplicate_landing_ids, [], "Seoul monthly landing duplicates");
  exact(report.monthly_manifest.status_counts, { "서비스 중": EXPECTED.monthly_manifest_count }, "Seoul monthly status counts");
  exact(report.monthly_manifest.valid, true, "Seoul monthly valid flag");

  exact(report.symmetric_difference.sheet_evaluated, true, "Seoul sheet comparison evaluated");
  exact(report.symmetric_difference.sheet_only_access_units, [], "Seoul sheet-only access units");
  exact(report.symmetric_difference.ui_only_from_sheet_access_units, [], "Seoul UI-only access units");
  exact(report.symmetric_difference.api_evaluated, false, "Seoul API comparison evaluated");
  exact(report.inventory.observations, EXPECTED.observation_count, "Seoul report observations");
  exact(report.inventory.new, 0, "Seoul report new count");
  exact(report.inventory.changed, EXPECTED.changed_count, "Seoul report changed count");
  exact(report.inventory.missing_from_previous_complete, 0, "Seoul report missing count");
  exact(report.inventory.checklist_status_counts, {
    ACCESS_EVIDENCE_READY: EXPECTED.checklist_ready_count,
    BLOCKED_AUTH: EXPECTED.checklist_blocked_auth_count,
  }, "Seoul checklist counts");

  exact(report.completion_predicates.non_sample_api_key, false, "Seoul non-sample key predicate");
  exact(report.completion_predicates.catalog_api_full, false, "Seoul API completion predicate");
  exact(report.completion_predicates.catalog_sheet_full, true, "Seoul sheet completion predicate");
  exact(report.completion_predicates.catalog_ui_full, true, "Seoul UI completion predicate");
  exact(report.completion_predicates.monthly_manifest_valid, true, "Seoul monthly completion predicate");
  exact(report.completion_predicates.sheet_ui_symmetric_difference_zero, true, "Seoul sheet/UI predicate");
  exact(report.completion_predicates.api_ui_symmetric_difference_zero, false, "Seoul API/UI predicate");
  exact(report.completion_predicates.access_type_counts_reconciled, true, "Seoul type reconciliation predicate");
}

function validateRawArtifacts(
  root: string,
  report: SeoulRunReport,
  run: RunRow,
): void {
  if (!Array.isArray(report.raw_artifacts)) {
    throw new Error("Seoul report raw_artifacts must be an array");
  }
  exact(report.raw_artifacts.length, EXPECTED.raw_artifact_count, "Seoul artifact count");
  const rawDirectory = resolve(
    root,
    `inventory/raw/seoul-open-data/${EXPECTED.run_id}`,
  );
  const labels = new Set<string>();
  const localPaths = new Set<string>();
  const identities: string[] = [];
  const hashes: string[] = [];
  let rowCountSum = 0;
  let unsafeEvidenceCount = 0;
  let gzipCount = 0;
  let xlsxCount = 0;
  for (const [index, artifact] of report.raw_artifacts.entries()) {
    if (!isRecord(artifact)) {
      throw new Error(`Seoul raw artifact ${index} must be an object`);
    }
    if (
      labels.has(artifact.label) ||
      localPaths.has(artifact.local_path) ||
      !/^[0-9a-f]{64}$/u.test(artifact.sha256) ||
      !Number.isSafeInteger(artifact.raw_byte_length) ||
      artifact.raw_byte_length < 1 ||
      !Number.isSafeInteger(artifact.stored_byte_length) ||
      artifact.stored_byte_length < 1 ||
      (artifact.row_count !== null &&
        (!Number.isSafeInteger(artifact.row_count) || artifact.row_count < 0))
    ) {
      throw new Error(`Seoul raw artifact metadata invariant failed: ${artifact.label}`);
    }
    labels.add(artifact.label);
    localPaths.add(artifact.local_path);
    const normalizedPath = artifact.local_path.replaceAll("\\", "/");
    const absolutePath = resolve(root, normalizedPath);
    const pathWithinRawDirectory = relative(rawDirectory, absolutePath);
    if (
      pathWithinRawDirectory === "" ||
      pathWithinRawDirectory.startsWith("..") ||
      isAbsolute(pathWithinRawDirectory)
    ) {
      throw new Error(`Seoul raw artifact escaped its run directory: ${artifact.label}`);
    }
    const stored = readFileSync(absolutePath);
    exact(statSync(absolutePath).size, artifact.stored_byte_length, `${artifact.label} stored bytes`);
    let raw: Buffer;
    if (normalizedPath.endsWith(".gz")) {
      gzipCount += 1;
      raw = gunzipSync(stored);
    } else if (normalizedPath.endsWith(".xlsx")) {
      xlsxCount += 1;
      raw = stored;
    } else {
      throw new Error(`Seoul raw artifact extension is not sealed: ${artifact.label}`);
    }
    exact(raw.byteLength, artifact.raw_byte_length, `${artifact.label} raw bytes`);
    exact(sha256(raw), artifact.sha256, `${artifact.label} raw SHA-256`);

    if (artifact.official_url === UNSAFE_API_EVIDENCE_URL) {
      unsafeEvidenceCount += 1;
      exact(artifact.label, "catalog-api-page-0001", "Seoul unsafe evidence label");
      exact(artifact.row_count, EXPECTED.api_sample_count, "Seoul unsafe evidence rows");
    } else {
      assertSafePortalUrl(artifact.official_url, `${artifact.label} official URL`);
    }
    if (/sample|<SEOUL_OPEN_DATA_API_KEY>/iu.test(raw.toString("utf8"))) {
      // The raw API response may contain the word "sample" in public data.
      // Only URL/query credential material is prohibited from the generated output;
      // the raw content remains sealed by hash and is not copied.
    }
    rowCountSum += artifact.row_count ?? 0;
    hashes.push(artifact.sha256);
    identities.push(
      [
        artifact.label,
        artifact.official_url,
        normalizedPath,
        artifact.mime_type,
        artifact.raw_byte_length,
        artifact.stored_byte_length,
        artifact.sha256,
        artifact.row_count ?? "",
      ].join("\0"),
    );
  }
  exact(unsafeEvidenceCount, 1, "Seoul unsafe API evidence count");
  exact(gzipCount, EXPECTED.raw_artifact_count - 1, "Seoul gzip artifact count");
  exact(xlsxCount, 1, "Seoul XLSX artifact count");
  exact(rowCountSum, EXPECTED.raw_artifact_row_count_sum, "Seoul artifact row sum");
  exact(
    sha256(hashes.sort(compareStrings).join("\n")),
    run.artifact_sha256,
    "Seoul artifact hash aggregate",
  );
  exact(
    sha256(identities.sort(compareStrings).join("\n")),
    EXPECTED.raw_artifact_identity_sha256,
    "Seoul artifact identity aggregate",
  );
}

function loadAndValidateReport(root: string, run: RunRow): SeoulRunReport {
  const reportPath = resolve(root, EXPECTED.run_report_path);
  const reportBytes = readFileSync(reportPath);
  exact(sha256(reportBytes), EXPECTED.run_report_sha256, "Seoul run report SHA-256");
  const report = parseObject<SeoulRunReport>(reportBytes.toString("utf8"), "Seoul run report");
  validateReportShape(report, run);
  validateRawArtifacts(root, report, run);
  return report;
}

function validateAlias(alias: DataGoAlias, label: string): void {
  if (
    typeof alias.source_id !== "string" ||
    typeof alias.external_id !== "string" ||
    typeof alias.record_type !== "string" ||
    typeof alias.landing_url !== "string"
  ) {
    throw new Error(`${label} contains an invalid data.go.kr alias`);
  }
  const landing = new URL(alias.landing_url);
  if (
    landing.protocol !== "https:" ||
    landing.hostname !== "www.data.go.kr" ||
    landing.port !== "" ||
    landing.username !== "" ||
    landing.password !== ""
  ) {
    throw new Error(`${label} alias landing URL is not an exact data.go.kr URL`);
  }
}

function parseDataset(
  row: ObservationRow,
  accessRows: ObservationRow[],
): GeneratedSeoulDataset {
  const payload = parseObject<DatasetPayload>(row.payload_json, `${row.external_id} dataset payload`);
  exact(payload.seoul_source_id, row.external_id, `${row.external_id} dataset parent ID`);
  if (
    !Array.isArray(payload.seoul_catalog_ids) ||
    new Set(payload.seoul_catalog_ids).size !== payload.seoul_catalog_ids.length ||
    payload.seoul_catalog_ids.some((value) => typeof value !== "string") ||
    !Array.isArray(payload.access_types) ||
    !Array.isArray(payload.data_go_kr_aliases)
  ) {
    throw new Error(`${row.external_id} dataset payload arrays are invalid`);
  }
  exact(payload.current_ui_observed, true, `${row.external_id} current UI evidence`);
  const actualAccessTypes = accessRows.map((access) => access.record_type).sort(compareStrings);
  exact([...payload.access_types].sort(compareStrings), actualAccessTypes, `${row.external_id} parent/access relation`);
  for (const [index, alias] of payload.data_go_kr_aliases.entries()) {
    validateAlias(alias, `${row.external_id}.data_go_kr_aliases[${index}]`);
  }
  assertSafePortalUrl(row.landing_url, `${row.external_id} dataset landing URL`);
  if (!new URL(row.landing_url).pathname.startsWith(`/dataList/${row.external_id}/`)) {
    throw new Error(`${row.external_id} dataset landing URL does not preserve its official ID`);
  }
  const accessUnits = accessRows.map((accessRow): GeneratedSeoulAccessUnit => {
    const accessType = accessRow.record_type as SeoulOpenDataAccessType;
    if (!ACCESS_TYPES.includes(accessType)) {
      throw new Error(`${row.external_id} has unsupported access type ${accessRow.record_type}`);
    }
    const access = parseObject<AccessPayload>(
      accessRow.payload_json,
      `${row.external_id}:${accessType} access payload`,
    );
    exact(access.seoul_source_id, row.external_id, `${row.external_id}:${accessType} parent ID`);
    exact(access.access_type, accessType, `${row.external_id}:${accessType} access type`);
    exact(access.detail_url, accessRow.landing_url, `${row.external_id}:${accessType} detail URL`);
    exact(
      access.authentication_required,
      accessType === "OPEN_API",
      `${row.external_id}:${accessType} upstream authentication flag`,
    );
    exact(
      access.authentication_environment_variable,
      accessType === "OPEN_API" ? "SEOUL_OPEN_DATA_API_KEY" : null,
      `${row.external_id}:${accessType} upstream authentication hint`,
    );
    assertSafePortalUrl(accessRow.landing_url, `${row.external_id}:${accessType} landing URL`);
    if (!new URL(accessRow.landing_url).pathname.startsWith(`/dataList/${row.external_id}/`)) {
      throw new Error(`${row.external_id}:${accessType} landing URL lost its parent ID`);
    }
    return {
      access_id: `${row.external_id}:${accessType}`,
      parent_dataset_id: row.external_id,
      access_type: accessType,
      landing_url: accessRow.landing_url,
      source_modified_at: accessRow.source_modified_at,
      payload_sha256: accessRow.payload_sha256,
      seoul_catalog_id: access.seoul_catalog_id,
      portal_label: access.portal_label,
      portal_tab_code: access.portal_tab_code,
      update_cycle: access.update_cycle,
      delivery_mode: access.delivery_mode,
      realtime: access.realtime,
      upstream_authentication_required: access.authentication_required,
      official_catalog_metadata_observed:
        access.official_catalog_metadata_row !== null,
      callable: false,
      operation_id: null,
      runtime_policy_ref: "runtime_policy",
    };
  });
  return {
    dataset_id: row.external_id,
    title: row.title,
    description: row.description,
    classification: row.classification,
    provider_name: row.provider_name,
    landing_url: row.landing_url,
    source_modified_at: row.source_modified_at,
    payload_sha256: row.payload_sha256,
    seoul_catalog_ids: payload.seoul_catalog_ids,
    dataset_kind: payload.dataset_kind,
    service_kind: payload.service_kind,
    current_ui_observed: true,
    official_catalog_api_observed: payload.official_catalog_api_observed,
    latest_monthly_manifest: payload.latest_monthly_manifest,
    data_go_kr_aliases: payload.data_go_kr_aliases,
    access_units: accessUnits,
  };
}

function loadDatasets(database: DatabaseSync, runId: string): GeneratedSeoulDataset[] {
  const rows = database
    .prepare(
      `SELECT observation.observation_id, observation.external_id,
              observation.record_type, observation.title,
              observation.description, observation.classification,
              observation.provider_name, observation.landing_url,
              observation.source_modified_at, observation.payload_json,
              observation.payload_sha256, observation.active_in_source,
              observation.last_run_id, checklist.status AS checklist_status
         FROM source_snapshot_member AS member
         JOIN source_observation AS observation
           ON observation.observation_id = member.observation_id
         LEFT JOIN mcp_checklist AS checklist
           ON checklist.observation_id = observation.observation_id
        WHERE member.run_id = ? AND observation.source_id = ?
        ORDER BY observation.external_id, observation.record_type`,
    )
    .all(runId, SOURCE_ID) as unknown as ObservationRow[];
  exact(rows.length, EXPECTED.observation_count, "Seoul snapshot observation count");
  const aggregate = sha256(
    rows
      .map((row) => `${row.external_id}\0${row.record_type}\0${row.payload_sha256}`)
      .sort(compareStrings)
      .join("\n"),
  );
  exact(aggregate, EXPECTED.source_observation_aggregate_sha256, "Seoul observation aggregate");

  const observationIds = new Set<string>();
  const accessIds = new Set<string>();
  const datasets = new Map<string, ObservationRow>();
  const accesses = new Map<string, ObservationRow[]>();
  const typeCounts = Object.fromEntries(
    ACCESS_TYPES.map((type) => [type, 0]),
  ) as unknown as Record<SeoulOpenDataAccessType, number>;
  let readyCount = 0;
  let blockedAuthCount = 0;
  for (const row of rows) {
    if (
      observationIds.has(row.observation_id) ||
      row.observation_id !== `${SOURCE_ID}:${row.record_type}:${row.external_id}` ||
      row.active_in_source !== 1 ||
      row.last_run_id !== runId ||
      sha256(row.payload_json) !== row.payload_sha256 ||
      !/^[A-Za-z0-9._-]{1,64}$/u.test(row.external_id) ||
      !/^[0-9a-f]{64}$/u.test(row.payload_sha256)
    ) {
      throw new Error(`Seoul observation invariant failed: ${row.record_type}:${row.external_id}`);
    }
    observationIds.add(row.observation_id);
    if (row.checklist_status === "ACCESS_EVIDENCE_READY") readyCount += 1;
    else if (row.checklist_status === "BLOCKED_AUTH") blockedAuthCount += 1;
    else throw new Error(`Seoul checklist status changed: ${row.observation_id}`);
    if (row.record_type === "DATASET") {
      if (datasets.has(row.external_id)) {
        throw new Error(`Duplicate Seoul dataset ID: ${row.external_id}`);
      }
      datasets.set(row.external_id, row);
    } else {
      const accessType = row.record_type as SeoulOpenDataAccessType;
      if (!ACCESS_TYPES.includes(accessType)) {
        throw new Error(`Unknown Seoul access type: ${row.record_type}`);
      }
      const accessId = `${row.external_id}:${accessType}`;
      if (accessIds.has(accessId)) throw new Error(`Duplicate Seoul access ID: ${accessId}`);
      accessIds.add(accessId);
      typeCounts[accessType] += 1;
      const children = accesses.get(row.external_id) ?? [];
      children.push(row);
      accesses.set(row.external_id, children);
    }
  }
  exact(datasets.size, EXPECTED.dataset_count, "Seoul dataset count");
  exact(accessIds.size, EXPECTED.access_unit_count, "Seoul access unit count");
  exact(typeCounts, EXPECTED.access_type_counts, "Seoul observation type counts");
  exact(readyCount, EXPECTED.checklist_ready_count, "Seoul checklist ready count");
  exact(blockedAuthCount, EXPECTED.checklist_blocked_auth_count, "Seoul blocked-auth count");
  const missingParents = [...accesses.keys()].filter((id) => !datasets.has(id));
  const datasetsWithoutAccess = [...datasets.keys()].filter(
    (id) => !(accesses.get(id)?.length),
  );
  exact(missingParents, [], "Seoul access units without parents");
  exact(datasetsWithoutAccess, [], "Seoul datasets without access units");

  return [...datasets.entries()]
    .sort(([left], [right]) => compareStrings(left, right))
    .map(([datasetId, row]) =>
      parseDataset(
        row,
        [...(accesses.get(datasetId) ?? [])].sort((left, right) =>
          compareStrings(left.record_type, right.record_type),
        ),
      ),
    );
}

export function buildSeoulOpenDataCatalog(options: {
  database: DatabaseSync;
  root?: string;
}): GeneratedSeoulOpenDataCatalog {
  const root = resolve(options.root ?? repositoryRoot);
  const database = options.database;
  const run = assertExpectedRun(
    database
      .prepare(
        `SELECT run_id, epoch_id, source_id, mode, collector_version,
                parser_version, status, reported_total, fetched_count,
                unique_count, new_count, changed_count, missing_count,
                fatal_error_count, artifact_sha256, notes
           FROM crawl_run
          WHERE source_id = ? AND mode = 'FULL'
            AND status IN ('PARTIAL', 'COMPLETE')
          ORDER BY finished_at DESC, run_id DESC
          LIMIT 1`,
      )
      .get(SOURCE_ID) as RunRow | undefined,
  );
  validateRegistry(database);
  loadAndValidateReport(root, run);
  const datasets = loadDatasets(database, run.run_id);
  const payload = {
    contract_version: "seoul-open-data-local-catalog-v1" as const,
    official_source_id: SOURCE_ID,
    official_portal_origin: PORTAL_ORIGIN,
    official_catalog_url: CATALOG_URL,
    provenance: {
      run_id: EXPECTED.run_id,
      epoch_id: EXPECTED.epoch_id,
      collector_version: EXPECTED.collector_version,
      parser_version: EXPECTED.parser_version,
      run_status: "PARTIAL" as const,
      run_report_path: EXPECTED.run_report_path,
      run_report_sha256: EXPECTED.run_report_sha256,
      raw_artifact_aggregate_sha256:
        EXPECTED.raw_artifact_aggregate_sha256,
      raw_artifact_identity_sha256: EXPECTED.raw_artifact_identity_sha256,
      source_observation_aggregate_sha256:
        EXPECTED.source_observation_aggregate_sha256,
      raw_artifact_count: EXPECTED.raw_artifact_count,
      raw_artifact_row_count_sum: EXPECTED.raw_artifact_row_count_sum,
      authenticated_catalog_api_full: false as const,
      credential_persisted: false as const,
    },
    coverage: {
      overall_run_status: "PARTIAL" as const,
      local_catalog_status: "RECONCILED_LOCAL_CATALOG" as const,
      local_catalog_complete_for_observed_run: true as const,
      absence_from_local_catalog_is_evidence_of_current_ui_absence: true as const,
      dataset_count: EXPECTED.dataset_count,
      access_unit_count: EXPECTED.access_unit_count,
      access_type_counts: {
        SHEET: EXPECTED.access_type_counts.SHEET,
        OPEN_API: EXPECTED.access_type_counts.OPEN_API,
        FILE: EXPECTED.access_type_counts.FILE,
        LOD: EXPECTED.access_type_counts.LOD,
        CHART: EXPECTED.access_type_counts.CHART,
        MAP: EXPECTED.access_type_counts.MAP,
        LINK: EXPECTED.access_type_counts.LINK,
      },
      catalog_ui_full: true as const,
      catalog_sheet_full: true as const,
      catalog_api_full: false as const,
      catalog_api_sample_rows: EXPECTED.api_sample_count,
      monthly_manifest_rows: EXPECTED.monthly_manifest_count,
      ui_sheet_symmetric_difference_zero: true as const,
      api_ui_symmetric_difference_evaluated: false as const,
      scope_statement:
        "All 8,257 current catalog UI datasets and their 16,554 access units are embedded from the reconciled UI/sheet snapshot. The overall collector run remains PARTIAL because the authenticated SearchOpenDataServiceList census was not completed; no data values or executable service contracts are included.",
    },
    runtime_policy: {
      catalog_only: true as const,
      operations: [] as [],
      credentials: [] as [],
      all_access_units_callable: false as const,
      data_value_access_supported: false as const,
      network_used_for_local_catalog_tools: false as const,
      unknown_operation_rejected_before_network: true as const,
      unsafe_transport_origin: UNSAFE_API_ORIGIN,
      unsafe_transport_allowlisted: false as const,
      blocker_codes: BLOCKER_CODES,
      blocker_statement:
        "The upstream catalog sample used an unsafe HTTP:8088 transport, exact per-service request contracts and successful data-value fixtures are not sealed, and the authenticated catalog API census is incomplete. Every access unit is discovery metadata only and is non-callable.",
    },
    datasets,
  };
  return {
    ...payload,
    generated_payload_sha256: sha256(JSON.stringify(payload)),
  };
}

export function buildSeoulOpenDataRuntimeAssets(
  catalog: GeneratedSeoulOpenDataCatalog,
): GeneratedSeoulOpenDataRuntimeAssets {
  const lines = catalog.datasets.map((dataset) => JSON.stringify(dataset));
  if (lines.length !== catalog.coverage.dataset_count) {
    throw new Error("Seoul runtime projection dataset count changed");
  }
  const lineByteLengths = lines.map((line) => Buffer.byteLength(line, "utf8"));
  const maximumLineBytes = Math.max(...lineByteLengths);
  if (maximumLineBytes < 2 || maximumLineBytes > 4 * 1024 * 1024) {
    throw new Error("Seoul runtime projection line bound is invalid");
  }
  const projectionBytes = Buffer.from(`${lines.join("\n")}\n`, "utf8");
  const sealPayload = {
    contract_version: "streamable-static-catalog-seal-v1" as const,
    source_contract_version: catalog.contract_version,
    official_source_id: catalog.official_source_id,
    official_portal_origin: catalog.official_portal_origin,
    official_catalog_url: catalog.official_catalog_url,
    audit_generated_payload_sha256: catalog.generated_payload_sha256,
    provenance: catalog.provenance,
    coverage: catalog.coverage,
    runtime_policy: catalog.runtime_policy,
    projection: {
      format: "JSONL" as const,
      schema_version: "static-catalog-dataset-v1" as const,
      relative_asset_path: RUNTIME_PROJECTION_RELATIVE_PATH,
      sha256: sha256(projectionBytes),
      byte_length: projectionBytes.byteLength,
      line_count: lines.length,
      max_line_bytes: maximumLineBytes,
      dataset_count: catalog.coverage.dataset_count,
      access_unit_count: catalog.coverage.access_unit_count,
      access_type_counts: catalog.coverage.access_type_counts,
    },
  };
  return {
    projection_bytes: projectionBytes,
    seal: {
      ...sealPayload,
      generated_payload_sha256: sha256(JSON.stringify(sealPayload)),
    },
  };
}

function writeAtomic(outputPath: string, bytes: Uint8Array): void {
  mkdirSync(dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, bytes, { flag: "wx", mode: 0o600 });
    renameSync(temporaryPath, outputPath);
  } catch (error) {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
}

export function generateSeoulOpenDataCatalog(
  options: {
    databasePath?: string;
    outputPath?: string;
    runtimeSealPath?: string;
    runtimeProjectionPath?: string;
    root?: string;
  } = {},
): {
  output_path: string;
  runtime_seal_path: string;
  runtime_projection_path: string;
  generated_payload_sha256: string;
  runtime_seal_payload_sha256: string;
  runtime_projection_sha256: string;
  runtime_projection_byte_length: number;
  runtime_projection_max_line_bytes: number;
  source_observation_aggregate_sha256: string;
  dataset_count: number;
  access_unit_count: number;
  all_access_units_callable: false;
} {
  const databasePath = resolve(options.databasePath ?? defaultDatabasePath);
  const outputPath = resolve(options.outputPath ?? OUTPUT_PATH);
  const derivedDirectory = options.outputPath
    ? dirname(outputPath)
    : undefined;
  const runtimeSealPath = resolve(
    options.runtimeSealPath ??
      (derivedDirectory
        ? resolve(derivedDirectory, "seoul-open-data-runtime-seal.json")
        : RUNTIME_SEAL_PATH),
  );
  const runtimeProjectionPath = resolve(
    options.runtimeProjectionPath ??
      (derivedDirectory
        ? resolve(derivedDirectory, "seoul-open-data.jsonl")
        : RUNTIME_PROJECTION_PATH),
  );
  const root = resolve(options.root ?? repositoryRoot);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 30000; PRAGMA query_only = ON");
  let catalog: GeneratedSeoulOpenDataCatalog;
  try {
    catalog = buildSeoulOpenDataCatalog({ database, root });
  } finally {
    database.close();
  }
  const runtimeAssets = buildSeoulOpenDataRuntimeAssets(catalog);
  writeAtomic(outputPath, Buffer.from(`${JSON.stringify(catalog)}\n`, "utf8"));
  writeAtomic(runtimeProjectionPath, runtimeAssets.projection_bytes);
  writeAtomic(
    runtimeSealPath,
    Buffer.from(`${JSON.stringify(runtimeAssets.seal, null, 2)}\n`, "utf8"),
  );
  return {
    output_path: relative(repositoryRoot, outputPath).replaceAll("\\", "/"),
    runtime_seal_path: relative(repositoryRoot, runtimeSealPath).replaceAll(
      "\\",
      "/",
    ),
    runtime_projection_path: relative(
      repositoryRoot,
      runtimeProjectionPath,
    ).replaceAll("\\", "/"),
    generated_payload_sha256: catalog.generated_payload_sha256,
    runtime_seal_payload_sha256:
      runtimeAssets.seal.generated_payload_sha256,
    runtime_projection_sha256: runtimeAssets.seal.projection.sha256,
    runtime_projection_byte_length:
      runtimeAssets.seal.projection.byte_length,
    runtime_projection_max_line_bytes:
      runtimeAssets.seal.projection.max_line_bytes,
    source_observation_aggregate_sha256:
      catalog.provenance.source_observation_aggregate_sha256,
    dataset_count: catalog.coverage.dataset_count,
    access_unit_count: catalog.coverage.access_unit_count,
    all_access_units_callable: false,
  };
}

function main(): void {
  const result = generateSeoulOpenDataCatalog({
    databasePath: process.env.INVENTORY_DATABASE_PATH?.trim() || undefined,
    outputPath:
      process.env.SEOUL_OPEN_DATA_CATALOG_OUTPUT?.trim() || undefined,
    runtimeSealPath:
      process.env.SEOUL_OPEN_DATA_RUNTIME_SEAL_OUTPUT?.trim() || undefined,
    runtimeProjectionPath:
      process.env.SEOUL_OPEN_DATA_RUNTIME_PROJECTION_OUTPUT?.trim() ||
      undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main();
}
