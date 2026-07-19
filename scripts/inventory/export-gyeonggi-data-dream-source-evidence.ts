import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

export const GYEONGGI_SOURCE_RUN_ID =
  "gyeonggi-data-dream-catalog-20260718165905342";
const SOURCE_ID = "gyeonggi-data-dream";
const EPOCH_ID = "kr-public-data-2026-07-18";
const DEFAULT_DATABASE_PATH = resolve(repositoryRoot, "inventory/census.sqlite3");
const DEFAULT_REPORT_PATH = resolve(
  repositoryRoot,
  `inventory/reports/${GYEONGGI_SOURCE_RUN_ID}.json`,
);
const DEFAULT_FULL_EVIDENCE_DIRECTORY = resolve(
  repositoryRoot,
  "inventory/exports",
);
const DEFAULT_RUNTIME_ASSET_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/gyeonggi-data-dream.jsonl",
);
const DEFAULT_RUNTIME_SEAL_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/gyeonggi-data-dream-runtime-seal.json",
);
const EXPECTED_REPORT_SHA256 =
  "5d350ba5d8b3746b94f8ec453323449f58d5d0ca9bdd07f1e1d985e881785f27";
const EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256 =
  "bc95004395e460740f05e6a48d20ee482a24be22fc592a5de6f2624e7ae78ed5";
const CATALOG_URL =
  "https://data.gg.go.kr/portal/data/dataset/searchDatasetPage.do";
const API_USAGE_URL = "https://data.gg.go.kr/portal/openapi/usagePage.do";

export type GyeonggiDistributionType =
  | "API"
  | "CHART"
  | "FILE"
  | "LINK"
  | "MAP"
  | "MULTIMEDIA"
  | "SHEET";

type ChecklistStatus =
  | "ACCESS_EVIDENCE_READY"
  | "BLOCKED_AUTH"
  | "BLOCKED_UPSTREAM"
  | "NON_DATA_RECORD_CONFIRMED";

const EXPECTED_RECORD_TYPE_COUNTS = {
  GYEONGGI_CITY_DATASET_ASSOCIATION: 19_045,
  GYEONGGI_DATASET: 2_287,
  GYEONGGI_DISTRIBUTION_API: 2_123,
  GYEONGGI_DISTRIBUTION_CHART: 194,
  GYEONGGI_DISTRIBUTION_FILE: 285,
  GYEONGGI_DISTRIBUTION_LINK: 108,
  GYEONGGI_DISTRIBUTION_MAP: 780,
  GYEONGGI_DISTRIBUTION_MULTIMEDIA: 27,
  GYEONGGI_DISTRIBUTION_SHEET: 2_167,
  GYEONGGI_FILE_ASSET: 1_877,
  GYEONGGI_LINK_TARGET: 214,
  GYEONGGI_PROVIDER: 72,
  GYEONGGI_PROVIDER_DATASET_ASSOCIATION: 2_216,
} as const;

const EXPECTED_DISTRIBUTION_COUNTS: Record<GyeonggiDistributionType, number> = {
  API: 2_123,
  CHART: 194,
  FILE: 285,
  LINK: 108,
  MAP: 780,
  MULTIMEDIA: 27,
  SHEET: 2_167,
};

const EXPECTED_SNAPSHOT_OBSERVATIONS = 31_395;
const EXPECTED_DISTRIBUTIONS = 5_684;

export interface GyeonggiSnapshotObservation {
  source_id: string;
  external_id: string;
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
  last_run_id: string;
  checklist_status: string | null;
}

export interface GyeonggiSnapshotRun {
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
  fatal_error_count: number;
  artifact_sha256: string | null;
}

export interface GyeonggiEvidenceInput {
  report: unknown;
  report_sha256: string;
  run: GyeonggiSnapshotRun;
  observations: GyeonggiSnapshotObservation[];
}

export interface GeneratedGyeonggiDistribution {
  distribution_id: string;
  access_type: GyeonggiDistributionType;
  access_sequence: number;
  title: string;
  landing_url: string;
  source_modified_at: string | null;
  payload_sha256: string;
  checklist_status: Exclude<ChecklistStatus, "NON_DATA_RECORD_CONFIRMED">;
  metadata_evidence_present: boolean;
  child_asset_count: number;
  callable: false;
  operation_id: null;
  operation_arguments: null;
}

export interface GeneratedGyeonggiCityAssociation {
  city_code: string;
  city_name: string;
  access_types: GyeonggiDistributionType[];
  payload_sha256: string;
}

export interface GeneratedGyeonggiProviderAssociation {
  provider_code: string;
  provider_name: string;
  access_types: GyeonggiDistributionType[];
  access_count: number;
  payload_sha256: string;
}

export interface GeneratedGyeonggiDataset {
  dataset_id: string;
  gyeonggi_dataset_id: string;
  title: string;
  description: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  source_modified_at: string | null;
  catalog_class: "GENERAL_DATA" | "AI_TRAINING_DATA" | "PRIVATE_PUBLIC_INTEREST_DATA" | null;
  in_general_catalog: boolean;
  in_multimedia_catalog: boolean;
  payload_sha256: string;
  access_types: GyeonggiDistributionType[];
  distributions: GeneratedGyeonggiDistribution[];
  city_associations: GeneratedGyeonggiCityAssociation[];
  provider_associations: GeneratedGyeonggiProviderAssociation[];
  callable: false;
  operation_id: null;
  operation_arguments: null;
}

export interface GeneratedGyeonggiCity {
  city_code: string;
  city_name: string;
  dataset_association_count: number;
}

export interface GeneratedGyeonggiProvider {
  provider_code: string;
  provider_name: string;
  reported_access_count: number;
  observed_access_count: number;
  dataset_association_count: number;
  access_count_reconciled: boolean;
}

export interface GyeonggiDataDreamSourceEvidenceBundle {
  contract_version: "gyeonggi-data-dream-source-evidence-v1";
  official_source_id: "gyeonggi-data-dream";
  official_catalog_url: string;
  official_api_usage_url: string;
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
    catalog_dataset_count: 2_287;
    general_catalog_count: 2_264;
    multimedia_catalog_count: 27;
    multimedia_overlap_count: 4;
    distribution_relationship_count: 5_684;
    distribution_type_counts: Record<GyeonggiDistributionType, number>;
    official_city_count: 31;
    city_dataset_association_count: 19_045;
    official_provider_count: 72;
    provider_dataset_association_count: 2_216;
    file_asset_relationship_count: 1_877;
    link_target_relationship_count: 214;
    catalog_api_distribution_count: 2_123;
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
    chart_filter_reported_count: 195;
    chart_sequence_relationship_count: 194;
    chart_filter_only_dataset_ids: string[];
    provider_reported_access_count: 5_591;
    provider_observed_access_count: 5_538;
    provider_mismatch_count: number;
    access_metadata_error_count: 18;
    live_api_attempted_count: 0;
    live_api_verified_count: 0;
    user_credential_success_fixture: false;
    credential_env_var_not_exposed_because_no_remote_operations: "GYEONGGI_DATA_API_KEY";
  };
  cities: GeneratedGyeonggiCity[];
  providers: GeneratedGyeonggiProvider[];
  datasets: GeneratedGyeonggiDataset[];
  generated_payload_sha256: string;
}

export interface GyeonggiJsonlArtifactSeal {
  format: "JSONL";
  schema_version: string;
  relative_path: string;
  sha256: string;
  byte_length: number;
  line_count: number;
  max_line_bytes: number;
}

export interface GyeonggiRuntimeProjectionSeal {
  format: "JSONL";
  schema_version: "gyeonggi-data-dream-runtime-dataset-v1";
  relative_asset_path: "assets/catalogs/gyeonggi-data-dream.jsonl";
  sha256: string;
  byte_length: number;
  line_count: 2_287;
  max_line_bytes: number;
}

export interface GyeonggiDataDreamRuntimeSeal {
  contract_version: "gyeonggi-data-dream-runtime-seal-v1";
  official_source_id: "gyeonggi-data-dream";
  official_catalog_url: string;
  official_api_usage_url: string;
  source_bundle_payload_sha256: string;
  provenance: GyeonggiDataDreamSourceEvidenceBundle["provenance"];
  coverage: GyeonggiDataDreamSourceEvidenceBundle["coverage"];
  blockers: GyeonggiDataDreamSourceEvidenceBundle["blockers"];
  cities: GeneratedGyeonggiCity[];
  providers: GeneratedGyeonggiProvider[];
  full_evidence: GyeonggiJsonlArtifactSeal;
  runtime_projection: GyeonggiRuntimeProjectionSeal;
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

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown, context: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${context} must be an object`);
  return value;
}

function array(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${context} must be an array`);
  return value;
}

function stringValue(value: unknown, context: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value === "")) {
    throw new Error(`${context} must be ${allowEmpty ? "a string" : "a nonempty string"}`);
  }
  return value;
}

function integer(value: unknown, context: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new Error(`${context} must be a safe integer >= ${minimum}`);
  }
  return value as number;
}

function booleanValue(value: unknown, context: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${context} must be boolean`);
  return value;
}

function exact(actual: unknown, expected: unknown, context: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `Gyeonggi evidence invariant changed at ${context}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
    );
  }
}

function parsePayload(row: GyeonggiSnapshotObservation): Record<string, unknown> {
  if (sha256(row.payload_json) !== row.payload_sha256) {
    throw new Error(`payload hash mismatch for ${row.record_type}/${row.external_id}`);
  }
  try {
    return record(JSON.parse(row.payload_json), `${row.record_type}/${row.external_id}.payload`);
  } catch (error) {
    throw new Error(`invalid payload JSON for ${row.record_type}/${row.external_id}`, {
      cause: error,
    });
  }
}

function safeOfficialDataUrl(value: string, context: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "data.gg.go.kr" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    !url.pathname.startsWith("/portal/data/")
  ) {
    throw new Error(`${context} is outside the exact data.gg.go.kr catalog surface`);
  }
  return url.toString();
}

function accessTypes(value: unknown, context: string): GyeonggiDistributionType[] {
  const allowed = new Set<GyeonggiDistributionType>([
    "API",
    "CHART",
    "FILE",
    "LINK",
    "MAP",
    "MULTIMEDIA",
    "SHEET",
  ]);
  const values = array(value, context).map((item, index) => {
    const text = stringValue(item, `${context}[${index}]`) as GyeonggiDistributionType;
    if (!allowed.has(text)) throw new Error(`${context}[${index}] has unknown access type`);
    return text;
  });
  if (new Set(values).size !== values.length) {
    throw new Error(`${context} contains duplicate access types`);
  }
  return values.sort();
}

function checklist(
  value: string | null,
  allowed: readonly ChecklistStatus[],
  context: string,
): ChecklistStatus {
  if (value === null || !allowed.includes(value as ChecklistStatus)) {
    throw new Error(`${context} has unexpected checklist status ${value}`);
  }
  return value as ChecklistStatus;
}

function validateRun(run: GyeonggiSnapshotRun): void {
  exact(
    {
      run_id: run.run_id,
      epoch_id: run.epoch_id,
      source_id: run.source_id,
      mode: run.mode,
      collector_version: run.collector_version,
      parser_version: run.parser_version,
      status: run.status,
      reported_total: run.reported_total,
      fetched_count: run.fetched_count,
      unique_count: run.unique_count,
      fatal_error_count: run.fatal_error_count,
      artifact_sha256: run.artifact_sha256,
    },
    {
      run_id: GYEONGGI_SOURCE_RUN_ID,
      epoch_id: EPOCH_ID,
      source_id: SOURCE_ID,
      mode: "FULL",
      collector_version: "gyeonggi-owner-catalog-crawler-v1",
      parser_version: "gyeonggi-json-html-parser-v1",
      status: "PARTIAL",
      reported_total: 2_287,
      fetched_count: 31_483,
      unique_count: EXPECTED_SNAPSHOT_OBSERVATIONS,
      fatal_error_count: 18,
      artifact_sha256: EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256,
    },
    "crawl_run",
  );
}

interface ReportSummary {
  rawArtifactCount: number;
  chartFilterOnlyDatasetIds: string[];
  providerMismatchCount: number;
  cities: GeneratedGyeonggiCity[];
  providers: GeneratedGyeonggiProvider[];
}

function validateReport(value: unknown, reportSha256: string): ReportSummary {
  exact(reportSha256, EXPECTED_REPORT_SHA256, "report sha256");
  const report = record(value, "report");
  exact(report.run_id, GYEONGGI_SOURCE_RUN_ID, "report.run_id");
  exact(report.source_id, SOURCE_ID, "report.source_id");
  exact(report.epoch_id, EPOCH_ID, "report.epoch_id");
  exact(report.status, "PARTIAL", "report.status");

  const authentication = record(report.authentication, "report.authentication");
  exact(
    {
      env_var: authentication.env_var,
      present: authentication.present,
      catalog_enumeration_requires_key:
        authentication.catalog_enumeration_requires_key,
      owner_manifest_full_rows_requires_key:
        authentication.owner_manifest_full_rows_requires_key,
      actual_api_calls_require_key: authentication.actual_api_calls_require_key,
      actual_api_verification_complete:
        authentication.actual_api_verification_complete,
    },
    {
      env_var: "GYEONGGI_DATA_API_KEY",
      present: false,
      catalog_enumeration_requires_key: false,
      owner_manifest_full_rows_requires_key: true,
      actual_api_calls_require_key: true,
      actual_api_verification_complete: false,
    },
    "report.authentication",
  );

  const loop = record(report.loop_test, "report.loop_test");
  exact(
    {
      main: loop.main_catalog_unique,
      partition: loop.category_partition_unique,
      onlyMain: loop.only_in_main,
      onlyPartition: loop.only_in_category_partition,
      duplicates: loop.duplicate_category_memberships,
      stable: loop.stable,
    },
    {
      main: 2_264,
      partition: 2_264,
      onlyMain: [],
      onlyPartition: [],
      duplicates: [],
      stable: true,
    },
    "report.loop_test",
  );

  const catalog = record(report.catalog, "report.catalog");
  exact(
    {
      main_reported_total: catalog.main_reported_total,
      main_unique: catalog.main_unique,
      multimedia_reported_total: catalog.multimedia_reported_total,
      multimedia_unique: catalog.multimedia_unique,
      multimedia_overlap_count: catalog.multimedia_overlap_count,
      portal_union_unique: catalog.portal_union_unique,
      owner_manifest_reported_total: catalog.owner_manifest_reported_total,
      owner_manifest_rows_collected: catalog.owner_manifest_rows_collected,
      owner_manifest_sample_limited: catalog.owner_manifest_sample_limited,
      enumeration_complete: catalog.enumeration_complete,
    },
    {
      main_reported_total: 2_264,
      main_unique: 2_264,
      multimedia_reported_total: 27,
      multimedia_unique: 27,
      multimedia_overlap_count: 4,
      portal_union_unique: 2_287,
      owner_manifest_reported_total: 2_287,
      owner_manifest_rows_collected: 5,
      owner_manifest_sample_limited: true,
      enumeration_complete: false,
    },
    "report.catalog",
  );

  const access = record(report.access_types, "report.access_types");
  for (const [type, expected] of Object.entries(EXPECTED_DISTRIBUTION_COUNTS)) {
    const row = record(access[type], `report.access_types.${type}`);
    exact(row.observed_dataset_count, expected, `report.access_types.${type}.observed`);
  }
  const chart = record(access.CHART, "report.access_types.CHART");
  exact(chart.reported_total, 195, "report.access_types.CHART.reported_total");
  exact(chart.reconciled, false, "report.access_types.CHART.reconciled");
  const chartFilterOnlyDatasetIds = array(
    chart.only_in_service_filter,
    "report.access_types.CHART.only_in_service_filter",
  ).map((item, index) =>
    stringValue(item, `report.access_types.CHART.only_in_service_filter[${index}]`),
  );
  exact(chartFilterOnlyDatasetIds, ["TPJYNTEISWOJXY855NL019396027"], "chart blocker");

  const citiesValue = record(report.cities, "report.cities");
  exact(
    {
      official: citiesValue.official_city_count,
      branches: citiesValue.branches_collected,
      reported: citiesValue.association_reported_total,
      observed: citiesValue.association_observed_total,
      reconciled: citiesValue.reconciled,
    },
    {
      official: 31,
      branches: 31,
      reported: 19_045,
      observed: 19_045,
      reconciled: true,
    },
    "report.cities",
  );
  const cityCodes = new Set<string>();
  const cities = array(citiesValue.rows, "report.cities.rows")
    .map((item, index): GeneratedGyeonggiCity => {
      const city = record(item, `report.cities.rows[${index}]`);
      const cityCode = stringValue(city.code, `report.cities.rows[${index}].code`);
      if (!/^41\d{3}$/.test(cityCode) || cityCodes.has(cityCode)) {
        throw new Error(`invalid or duplicate official city ${cityCode}`);
      }
      cityCodes.add(cityCode);
      exact(city.complete, true, `report.cities.rows[${index}].complete`);
      exact(city.reported_total, city.unique, `report.cities.rows[${index}].count`);
      return {
        city_code: cityCode,
        city_name: stringValue(city.name, `report.cities.rows[${index}].name`),
        dataset_association_count: integer(
          city.unique,
          `report.cities.rows[${index}].unique`,
        ),
      };
    })
    .sort((left, right) => left.city_code.localeCompare(right.city_code));
  exact(cities.length, 31, "city registry count");
  exact(
    cities.reduce((sum, city) => sum + city.dataset_association_count, 0),
    19_045,
    "city association sum",
  );

  const providersValue = record(report.providers, "report.providers");
  exact(providersValue.official_provider_count, 72, "report.providers.official_provider_count");
  exact(providersValue.branches_collected, 72, "report.providers.branches_collected");
  exact(providersValue.reconciled, false, "report.providers.reconciled");
  const providerMismatches = array(
    providersValue.mismatches,
    "report.providers.mismatches",
  );
  const providerCodes = new Set<string>();
  const providers = array(providersValue.rows, "report.providers.rows")
    .map((item, index): GeneratedGyeonggiProvider => {
      const provider = record(item, `report.providers.rows[${index}]`);
      const code = stringValue(provider.code, `report.providers.rows[${index}].code`);
      if (!/^[A-Z0-9]{2,16}$/.test(code) || providerCodes.has(code)) {
        throw new Error(`invalid or duplicate provider ${code}`);
      }
      providerCodes.add(code);
      exact(provider.complete, true, `report.providers.rows[${index}].complete`);
      const reported = integer(
        provider.reported_access_count,
        `report.providers.rows[${index}].reported_access_count`,
      );
      const observed = integer(
        provider.observed_access_count,
        `report.providers.rows[${index}].observed_access_count`,
      );
      return {
        provider_code: code,
        provider_name: stringValue(
          provider.name,
          `report.providers.rows[${index}].name`,
        ),
        reported_access_count: reported,
        observed_access_count: observed,
        dataset_association_count: integer(
          provider.observed_dataset_count,
          `report.providers.rows[${index}].observed_dataset_count`,
        ),
        access_count_reconciled: reported === observed,
      };
    })
    .sort((left, right) => left.provider_code.localeCompare(right.provider_code));
  exact(providers.length, 72, "provider registry count");
  exact(
    providers.reduce((sum, provider) => sum + provider.reported_access_count, 0),
    5_591,
    "provider reported access sum",
  );
  exact(
    providers.reduce((sum, provider) => sum + provider.observed_access_count, 0),
    5_538,
    "provider observed access sum",
  );
  exact(
    providers.reduce((sum, provider) => sum + provider.dataset_association_count, 0),
    2_216,
    "provider association sum",
  );

  const metadata = record(report.access_metadata, "report.access_metadata");
  exact(
    {
      expected: metadata.expected_distributions,
      collected: metadata.collected,
      errorCount: array(metadata.errors, "report.access_metadata.errors").length,
      complete: metadata.complete,
      fileAssets: metadata.file_assets,
      linkTargets: metadata.link_targets,
    },
    {
      expected: 5_657,
      collected: 5_657,
      errorCount: 18,
      complete: false,
      fileAssets: 1_877,
      linkTargets: 214,
    },
    "report.access_metadata",
  );
  const live = record(report.live_api, "report.live_api");
  exact(
    {
      api_distributions: live.api_distributions,
      attempted: live.attempted,
      verified: live.verified,
      failures: live.failures,
    },
    { api_distributions: 2_123, attempted: 0, verified: 0, failures: [] },
    "report.live_api",
  );
  const inventory = record(report.inventory, "report.inventory");
  exact(inventory.record_count, EXPECTED_SNAPSHOT_OBSERVATIONS, "report.inventory.record_count");
  const raw = record(report.raw_evidence, "report.raw_evidence");
  exact(raw.aggregate_sha256, EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256, "raw aggregate");
  exact(raw.artifact_count, 6_756, "raw artifact count");

  return {
    rawArtifactCount: 6_756,
    chartFilterOnlyDatasetIds,
    providerMismatchCount: providerMismatches.length,
    cities,
    providers,
  };
}

export function loadGyeonggiDataDreamEvidenceInput(options: {
  databasePath?: string;
  reportPath?: string;
} = {}): GyeonggiEvidenceInput {
  const reportPath = resolve(options.reportPath ?? DEFAULT_REPORT_PATH);
  const reportBytes = readFileSync(reportPath);
  let report: unknown;
  try {
    report = JSON.parse(reportBytes.toString("utf8"));
  } catch (error) {
    throw new Error("Gyeonggi report is not valid UTF-8 JSON", { cause: error });
  }

  const database = new DatabaseSync(resolve(options.databasePath ?? DEFAULT_DATABASE_PATH), {
    readOnly: true,
  });
  try {
    const run = database
      .prepare(
        `SELECT run_id, epoch_id, source_id, mode, collector_version,
                parser_version, status, reported_total, fetched_count,
                unique_count, fatal_error_count, artifact_sha256
         FROM crawl_run WHERE run_id = ?`,
      )
      .get(GYEONGGI_SOURCE_RUN_ID) as GyeonggiSnapshotRun | undefined;
    if (!run) throw new Error(`missing Gyeonggi crawl run ${GYEONGGI_SOURCE_RUN_ID}`);
    const observations = database
      .prepare(
        `SELECT o.source_id, o.external_id, o.record_type, o.title,
                o.description, o.classification, o.provider_code,
                o.provider_name, o.landing_url, o.source_modified_at,
                o.payload_json, o.payload_sha256, o.last_run_id,
                m.status AS checklist_status
         FROM source_snapshot_member s
         JOIN source_observation o ON o.observation_id = s.observation_id
         LEFT JOIN mcp_checklist m ON m.observation_id = o.observation_id
         WHERE s.run_id = ?
         ORDER BY o.record_type, o.external_id`,
      )
      .all(GYEONGGI_SOURCE_RUN_ID) as unknown as GyeonggiSnapshotObservation[];
    return {
      report,
      report_sha256: sha256(reportBytes),
      run,
      observations,
    };
  } finally {
    database.close();
  }
}

function snapshotAggregate(rows: readonly GyeonggiSnapshotObservation[]): string {
  return sha256(
    rows
      .map((row) =>
        JSON.stringify({
          source_id: row.source_id,
          external_id: row.external_id,
          record_type: row.record_type,
          title: row.title,
          description: row.description,
          classification: row.classification,
          provider_code: row.provider_code,
          provider_name: row.provider_name,
          landing_url: row.landing_url,
          source_modified_at: row.source_modified_at,
          payload_sha256: row.payload_sha256,
          checklist_status: row.checklist_status,
        }),
      )
      .join("\n"),
  );
}

interface MutableDataset extends GeneratedGyeonggiDataset {}

export function buildGyeonggiDataDreamSourceEvidence(
  input: GyeonggiEvidenceInput,
): GyeonggiDataDreamSourceEvidenceBundle {
  validateRun(input.run);
  const report = validateReport(input.report, input.report_sha256);
  exact(input.observations.length, EXPECTED_SNAPSHOT_OBSERVATIONS, "snapshot row count");

  const recordTypeCounts = new Map<string, number>();
  const rowKeys = new Set<string>();
  const parsedRows = input.observations.map((row) => {
    if (row.source_id !== SOURCE_ID || row.last_run_id !== GYEONGGI_SOURCE_RUN_ID) {
      throw new Error(
        `snapshot row is not owned and last written by the sealed run: ${row.record_type}/${row.external_id}`,
      );
    }
    const key = `${row.record_type}\0${row.external_id}`;
    if (rowKeys.has(key)) throw new Error(`duplicate snapshot record ${key}`);
    rowKeys.add(key);
    recordTypeCounts.set(row.record_type, (recordTypeCounts.get(row.record_type) ?? 0) + 1);
    return { row, payload: parsePayload(row) };
  });
  exact(
    Object.fromEntries([...recordTypeCounts.entries()].sort(([a], [b]) => a.localeCompare(b))),
    EXPECTED_RECORD_TYPE_COUNTS,
    "snapshot record type counts",
  );

  const datasets = new Map<string, MutableDataset>();
  for (const { row, payload } of parsedRows.filter(
    (item) => item.row.record_type === "GYEONGGI_DATASET",
  )) {
    const match = row.external_id.match(/^dataset:([A-Z0-9]{8,64})$/);
    if (!match?.[1]) throw new Error(`invalid Gyeonggi dataset ID ${row.external_id}`);
    const id = match[1];
    exact(payload.hierarchy_level, "DATASET", `${row.external_id}.hierarchy_level`);
    exact(payload.gyeonggi_dataset_id, id, `${row.external_id}.gyeonggi_dataset_id`);
    const catalogClass = payload.catalog_class;
    if (
      catalogClass !== null &&
      catalogClass !== "GENERAL_DATA" &&
      catalogClass !== "AI_TRAINING_DATA" &&
      catalogClass !== "PRIVATE_PUBLIC_INTEREST_DATA"
    ) {
      throw new Error(`${row.external_id} has unknown catalog class`);
    }
    const inGeneral = payload.general_catalog_record !== null;
    const inMultimedia = payload.multimedia_catalog_record !== null;
    if (!inGeneral && !inMultimedia) {
      throw new Error(`${row.external_id} belongs to neither official catalog surface`);
    }
    checklist(row.checklist_status, ["ACCESS_EVIDENCE_READY"], row.external_id);
    datasets.set(row.external_id, {
      dataset_id: row.external_id,
      gyeonggi_dataset_id: id,
      title: stringValue(row.title, `${row.external_id}.title`),
      description: stringValue(row.description, `${row.external_id}.description`, true),
      classification: stringValue(
        row.classification,
        `${row.external_id}.classification`,
        true,
      ),
      provider_code: stringValue(row.provider_code, `${row.external_id}.provider_code`, true),
      provider_name: stringValue(row.provider_name, `${row.external_id}.provider_name`, true),
      landing_url: safeOfficialDataUrl(row.landing_url, `${row.external_id}.landing_url`),
      source_modified_at: row.source_modified_at,
      catalog_class: catalogClass,
      in_general_catalog: inGeneral,
      in_multimedia_catalog: inMultimedia,
      payload_sha256: row.payload_sha256,
      access_types: accessTypes(payload.access_types, `${row.external_id}.access_types`),
      distributions: [],
      city_associations: [],
      provider_associations: [],
      callable: false,
      operation_id: null,
      operation_arguments: null,
    });
  }
  exact(datasets.size, 2_287, "dataset map count");
  exact(
    [...datasets.values()].filter((dataset) => dataset.in_general_catalog).length,
    2_264,
    "general catalog membership",
  );
  exact(
    [...datasets.values()].filter((dataset) => dataset.in_multimedia_catalog).length,
    27,
    "multimedia catalog membership",
  );
  exact(
    [...datasets.values()].filter(
      (dataset) => dataset.in_general_catalog && dataset.in_multimedia_catalog,
    ).length,
    4,
    "multimedia overlap",
  );

  const providersById = new Map<string, GeneratedGyeonggiProvider>();
  for (const { row, payload } of parsedRows.filter(
    (item) => item.row.record_type === "GYEONGGI_PROVIDER",
  )) {
    const match = row.external_id.match(/^provider:([A-Z0-9]{2,16})$/);
    if (!match?.[1]) throw new Error(`invalid provider record ${row.external_id}`);
    const code = match[1];
    exact(payload.hierarchy_level, "PROVIDER", `${row.external_id}.hierarchy_level`);
    exact(payload.provider_code, code, `${row.external_id}.provider_code`);
    checklist(row.checklist_status, ["NON_DATA_RECORD_CONFIRMED"], row.external_id);
    const expected = report.providers.find((provider) => provider.provider_code === code);
    if (!expected) throw new Error(`${row.external_id} is absent from report provider registry`);
    exact(payload.provider_name, expected.provider_name, `${row.external_id}.provider_name`);
    exact(
      payload.reported_access_count,
      expected.reported_access_count,
      `${row.external_id}.reported_access_count`,
    );
    exact(
      payload.observed_access_count,
      expected.observed_access_count,
      `${row.external_id}.observed_access_count`,
    );
    exact(
      payload.observed_dataset_count,
      expected.dataset_association_count,
      `${row.external_id}.observed_dataset_count`,
    );
    providersById.set(row.external_id, expected);
  }
  exact(providersById.size, 72, "provider parent count");

  const distributionsById = new Map<string, GeneratedGyeonggiDistribution>();
  const distributionCounts = Object.fromEntries(
    Object.keys(EXPECTED_DISTRIBUTION_COUNTS).map((type) => [type, 0]),
  ) as Record<GyeonggiDistributionType, number>;
  for (const { row, payload } of parsedRows.filter((item) =>
    item.row.record_type.startsWith("GYEONGGI_DISTRIBUTION_"),
  )) {
    const type = row.record_type.slice("GYEONGGI_DISTRIBUTION_".length) as GyeonggiDistributionType;
    if (!(type in EXPECTED_DISTRIBUTION_COUNTS)) {
      throw new Error(`unknown distribution type ${type}`);
    }
    const match = row.external_id.match(
      new RegExp(`^distribution:([A-Z0-9]{8,64}):${type}:(\\d+)$`),
    );
    if (!match?.[1] || !match[2]) {
      throw new Error(`invalid distribution ID ${row.external_id}`);
    }
    const datasetId = `dataset:${match[1]}`;
    const dataset = datasets.get(datasetId);
    if (!dataset) throw new Error(`${row.external_id} has missing parent ${datasetId}`);
    const sequence = integer(Number(match[2]), `${row.external_id}.sequence`, 1);
    exact(payload.parent_dataset_external_id, datasetId, `${row.external_id}.parent`);
    exact(payload.gyeonggi_dataset_id, match[1], `${row.external_id}.dataset_id`);
    exact(payload.access_sequence, sequence, `${row.external_id}.access_sequence`);
    if (type !== "MULTIMEDIA") {
      exact(payload.access_type, type, `${row.external_id}.access_type`);
    }
    const status = checklist(
      row.checklist_status,
      type === "API"
        ? ["BLOCKED_AUTH"]
        : type === "MAP"
          ? ["ACCESS_EVIDENCE_READY", "BLOCKED_UPSTREAM"]
          : ["ACCESS_EVIDENCE_READY"],
      row.external_id,
    ) as Exclude<ChecklistStatus, "NON_DATA_RECORD_CONFIRMED">;
    const distribution: GeneratedGyeonggiDistribution = {
      distribution_id: row.external_id,
      access_type: type,
      access_sequence: sequence,
      title: stringValue(row.title, `${row.external_id}.title`),
      landing_url: safeOfficialDataUrl(row.landing_url, `${row.external_id}.landing_url`),
      source_modified_at: row.source_modified_at,
      payload_sha256: row.payload_sha256,
      checklist_status: status,
      metadata_evidence_present:
        type === "MULTIMEDIA" || (payload.metadata !== null && payload.metadata !== undefined),
      child_asset_count: 0,
      callable: false,
      operation_id: null,
      operation_arguments: null,
    };
    if (distributionsById.has(row.external_id)) {
      throw new Error(`duplicate distribution ${row.external_id}`);
    }
    distributionsById.set(row.external_id, distribution);
    dataset.distributions.push(distribution);
    distributionCounts[type] += 1;
  }
  exact(distributionsById.size, EXPECTED_DISTRIBUTIONS, "distribution count");
  exact(distributionCounts, EXPECTED_DISTRIBUTION_COUNTS, "distribution type counts");

  const cityByCode = new Map(report.cities.map((city) => [city.city_code, city]));
  const cityAssociationCounts = new Map<string, number>();
  for (const { row, payload } of parsedRows.filter(
    (item) => item.row.record_type === "GYEONGGI_CITY_DATASET_ASSOCIATION",
  )) {
    const match = row.external_id.match(/^city:(41\d{3}):dataset:([A-Z0-9]{8,64})$/);
    if (!match?.[1] || !match[2]) throw new Error(`invalid city relation ${row.external_id}`);
    const datasetId = `dataset:${match[2]}`;
    const dataset = datasets.get(datasetId);
    const city = cityByCode.get(match[1]);
    if (!dataset) throw new Error(`${row.external_id} has missing dataset parent`);
    if (!city) throw new Error(`${row.external_id} has missing city registry parent`);
    exact(payload.parent_dataset_external_id, datasetId, `${row.external_id}.parent`);
    exact(payload.city_code, city.city_code, `${row.external_id}.city_code`);
    exact(payload.city_name, city.city_name, `${row.external_id}.city_name`);
    checklist(row.checklist_status, ["ACCESS_EVIDENCE_READY"], row.external_id);
    const relationshipAccessTypes = accessTypes(
      payload.access_types,
      `${row.external_id}.access_types`,
    );
    if (
      relationshipAccessTypes.some(
        (accessType) => !dataset.access_types.includes(accessType),
      )
    ) {
      throw new Error(`${row.external_id} references an access type absent from its dataset`);
    }
    dataset.city_associations.push({
      city_code: city.city_code,
      city_name: city.city_name,
      access_types: relationshipAccessTypes,
      payload_sha256: row.payload_sha256,
    });
    cityAssociationCounts.set(
      city.city_code,
      (cityAssociationCounts.get(city.city_code) ?? 0) + 1,
    );
  }
  exact(
    [...cityAssociationCounts.values()].reduce((sum, count) => sum + count, 0),
    19_045,
    "city relationship count",
  );
  for (const city of report.cities) {
    exact(
      cityAssociationCounts.get(city.city_code) ?? 0,
      city.dataset_association_count,
      `city ${city.city_code} relationship count`,
    );
  }

  const providerAssociationCounts = new Map<string, number>();
  for (const { row, payload } of parsedRows.filter(
    (item) => item.row.record_type === "GYEONGGI_PROVIDER_DATASET_ASSOCIATION",
  )) {
    const match = row.external_id.match(
      /^provider:([A-Z0-9]{2,16}):dataset:([A-Z0-9]{8,64})$/,
    );
    if (!match?.[1] || !match[2]) {
      throw new Error(`invalid provider relationship ${row.external_id}`);
    }
    const providerId = `provider:${match[1]}`;
    const datasetId = `dataset:${match[2]}`;
    const provider = providersById.get(providerId);
    const dataset = datasets.get(datasetId);
    if (!provider) throw new Error(`${row.external_id} has missing provider parent`);
    if (!dataset) throw new Error(`${row.external_id} has missing dataset parent`);
    exact(payload.parent_provider_external_id, providerId, `${row.external_id}.provider_parent`);
    exact(payload.parent_dataset_external_id, datasetId, `${row.external_id}.dataset_parent`);
    exact(payload.provider_code, provider.provider_code, `${row.external_id}.provider_code`);
    exact(payload.provider_name, provider.provider_name, `${row.external_id}.provider_name`);
    checklist(row.checklist_status, ["ACCESS_EVIDENCE_READY"], row.external_id);
    const relationshipAccessTypes = accessTypes(
      payload.access_types,
      `${row.external_id}.access_types`,
    );
    if (
      relationshipAccessTypes.some(
        (accessType) => !dataset.access_types.includes(accessType),
      )
    ) {
      throw new Error(`${row.external_id} references an access type absent from its dataset`);
    }
    const accessCount = integer(payload.access_count, `${row.external_id}.access_count`);
    exact(accessCount, relationshipAccessTypes.length, `${row.external_id}.access_count`);
    dataset.provider_associations.push({
      provider_code: provider.provider_code,
      provider_name: provider.provider_name,
      access_types: relationshipAccessTypes,
      access_count: accessCount,
      payload_sha256: row.payload_sha256,
    });
    providerAssociationCounts.set(
      provider.provider_code,
      (providerAssociationCounts.get(provider.provider_code) ?? 0) + 1,
    );
  }
  exact(
    [...providerAssociationCounts.values()].reduce((sum, count) => sum + count, 0),
    2_216,
    "provider relationship count",
  );
  for (const provider of report.providers) {
    exact(
      providerAssociationCounts.get(provider.provider_code) ?? 0,
      provider.dataset_association_count,
      `provider ${provider.provider_code} relationship count`,
    );
  }

  const childCounts = { file: 0, link: 0 };
  for (const { row, payload } of parsedRows.filter(
    (item) =>
      item.row.record_type === "GYEONGGI_FILE_ASSET" ||
      item.row.record_type === "GYEONGGI_LINK_TARGET",
  )) {
    const expectedType = row.record_type === "GYEONGGI_FILE_ASSET" ? "FILE" : "LINK";
    const parentId = stringValue(
      payload.parent_distribution_external_id,
      `${row.external_id}.parent_distribution_external_id`,
    );
    const parent = distributionsById.get(parentId);
    if (!parent || parent.access_type !== expectedType) {
      throw new Error(`${row.external_id} has missing or wrong distribution parent ${parentId}`);
    }
    const expectedDatasetId = parentId.split(":")[1];
    exact(payload.gyeonggi_dataset_id, expectedDatasetId, `${row.external_id}.dataset_id`);
    checklist(row.checklist_status, ["ACCESS_EVIDENCE_READY"], row.external_id);
    parent.child_asset_count += 1;
    if (expectedType === "FILE") childCounts.file += 1;
    else childCounts.link += 1;
  }
  exact(childCounts, { file: 1_877, link: 214 }, "child relationship counts");

  for (const dataset of datasets.values()) {
    dataset.distributions.sort(
      (left, right) =>
        left.access_type.localeCompare(right.access_type) ||
        left.access_sequence - right.access_sequence,
    );
    dataset.city_associations.sort((left, right) =>
      left.city_code.localeCompare(right.city_code),
    );
    dataset.provider_associations.sort((left, right) =>
      left.provider_code.localeCompare(right.provider_code),
    );
    const relationshipTypes = [
      ...new Set(dataset.distributions.map((distribution) => distribution.access_type)),
    ].sort();
    exact(relationshipTypes, dataset.access_types, `${dataset.dataset_id}.distribution types`);
  }

  const sortedDatasets = [...datasets.values()].sort((left, right) =>
    left.dataset_id.localeCompare(right.dataset_id),
  );
  const snapshotObservationAggregateSha256 = snapshotAggregate(input.observations);
  const payload = {
    contract_version: "gyeonggi-data-dream-source-evidence-v1" as const,
    official_source_id: "gyeonggi-data-dream" as const,
    official_catalog_url: CATALOG_URL,
    official_api_usage_url: API_USAGE_URL,
    provenance: {
      run_id: GYEONGGI_SOURCE_RUN_ID,
      epoch_id: EPOCH_ID,
      collector_version: input.run.collector_version,
      parser_version: input.run.parser_version,
      report_path: `inventory/reports/${GYEONGGI_SOURCE_RUN_ID}.json`,
      report_sha256: input.report_sha256,
      raw_artifact_count: report.rawArtifactCount,
      raw_artifact_aggregate_sha256: EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256,
      snapshot_observation_count: EXPECTED_SNAPSHOT_OBSERVATIONS,
      snapshot_observation_aggregate_sha256: snapshotObservationAggregateSha256,
      snapshot_membership_used_instead_of_mutable_active_rows: true as const,
    },
    coverage: {
      status: "PARTIAL" as const,
      exact_catalog_dataset_id_union: true as const,
      catalog_dataset_count: 2_287 as const,
      general_catalog_count: 2_264 as const,
      multimedia_catalog_count: 27 as const,
      multimedia_overlap_count: 4 as const,
      distribution_relationship_count: 5_684 as const,
      distribution_type_counts: distributionCounts,
      official_city_count: 31 as const,
      city_dataset_association_count: 19_045 as const,
      official_provider_count: 72 as const,
      provider_dataset_association_count: 2_216 as const,
      file_asset_relationship_count: 1_877 as const,
      link_target_relationship_count: 214 as const,
      catalog_api_distribution_count: 2_123 as const,
      executable_remote_operation_count: 0 as const,
      executable_api_distribution_count: 0 as const,
      catalog_coverage_equals_executable_api_coverage: false as const,
      network_used_for_embedded_search: false as const,
      credential_required_for_embedded_search: false as const,
      packages_supported: false as const,
      files_or_downloads_callable: false as const,
      scope_statement:
        "The embedded catalog is the exact 2,287-ID union observed across the complete general and multimedia UI loops and reconciled to the official owner-manifest total. It does not claim complete provider/access metadata reconciliation, executable API coverage, file access, or download support.",
      partial_reasons: [
        "CHART_FILTER_195_VS_SEQUENCE_RELATIONSHIP_194",
        "PROVIDER_ACCESS_COUNTS_NOT_RECONCILED",
        "ACCESS_METADATA_18_UPSTREAM_ERRORS",
        "NO_USER_CREDENTIAL_OR_LIVE_API_SUCCESS_FIXTURE",
        "CATALOG_COVERAGE_IS_NOT_EXECUTABLE_API_COVERAGE",
      ],
    },
    blockers: {
      chart_filter_reported_count: 195 as const,
      chart_sequence_relationship_count: 194 as const,
      chart_filter_only_dataset_ids: report.chartFilterOnlyDatasetIds,
      provider_reported_access_count: 5_591 as const,
      provider_observed_access_count: 5_538 as const,
      provider_mismatch_count: report.providerMismatchCount,
      access_metadata_error_count: 18 as const,
      live_api_attempted_count: 0 as const,
      live_api_verified_count: 0 as const,
      user_credential_success_fixture: false as const,
      credential_env_var_not_exposed_because_no_remote_operations:
        "GYEONGGI_DATA_API_KEY" as const,
    },
    cities: report.cities,
    providers: report.providers,
    datasets: sortedDatasets,
  };
  return {
    ...payload,
    generated_payload_sha256: sha256(JSON.stringify(payload)),
  };
}

export function generateGyeonggiDataDreamSourceEvidence(options: {
  databasePath?: string;
  reportPath?: string;
  fullEvidenceDirectory?: string;
  runtimeAssetPath?: string;
  runtimeSealPath?: string;
} = {}): {
  full_evidence_path: string;
  runtime_asset_path: string;
  runtime_seal_path: string;
  source_bundle_payload_sha256: string;
  runtime_seal_payload_sha256: string;
  full_evidence_sha256: string;
  runtime_projection_sha256: string;
  snapshot_observation_aggregate_sha256: string;
  dataset_count: number;
  distribution_relationship_count: number;
} {
  const input = loadGyeonggiDataDreamEvidenceInput(options);
  const bundle = buildGyeonggiDataDreamSourceEvidence(input);
  const { datasets, ...header } = bundle;
  const fullEvidenceLines = [
    JSON.stringify({
      record_type: "GYEONGGI_SOURCE_EVIDENCE_HEADER",
      evidence: header,
    }),
    ...datasets.map((dataset) =>
      JSON.stringify({
        record_type: "GYEONGGI_DATASET_WITH_RELATIONSHIPS",
        dataset,
      }),
    ),
  ];
  const fullEvidenceBytes = Buffer.from(`${fullEvidenceLines.join("\n")}\n`, "utf8");
  const fullEvidenceSha256 = sha256(fullEvidenceBytes);
  const fullEvidenceFileName =
    `gyeonggi-data-dream-source-evidence-${fullEvidenceSha256}.jsonl`;
  const fullEvidencePath = resolve(
    options.fullEvidenceDirectory ?? DEFAULT_FULL_EVIDENCE_DIRECTORY,
    fullEvidenceFileName,
  );

  const runtimeLines = datasets.map((dataset) => JSON.stringify(dataset));
  const runtimeBytes = Buffer.from(`${runtimeLines.join("\n")}\n`, "utf8");
  const runtimeProjectionSha256 = sha256(runtimeBytes);
  const runtimeAssetPath = resolve(
    options.runtimeAssetPath ?? DEFAULT_RUNTIME_ASSET_PATH,
  );
  const runtimeSealPath = resolve(
    options.runtimeSealPath ?? DEFAULT_RUNTIME_SEAL_PATH,
  );

  const artifactMaxLineBytes = (lines: readonly string[]): number =>
    Math.max(...lines.map((line) => Buffer.byteLength(line, "utf8")));
  const runtimeSealPayload = {
    contract_version: "gyeonggi-data-dream-runtime-seal-v1" as const,
    official_source_id: "gyeonggi-data-dream" as const,
    official_catalog_url: bundle.official_catalog_url,
    official_api_usage_url: bundle.official_api_usage_url,
    source_bundle_payload_sha256: bundle.generated_payload_sha256,
    provenance: bundle.provenance,
    coverage: bundle.coverage,
    blockers: bundle.blockers,
    cities: bundle.cities,
    providers: bundle.providers,
    full_evidence: {
      format: "JSONL" as const,
      schema_version: "gyeonggi-data-dream-full-evidence-v1",
      relative_path: `inventory/exports/${fullEvidenceFileName}`,
      sha256: fullEvidenceSha256,
      byte_length: fullEvidenceBytes.byteLength,
      line_count: fullEvidenceLines.length,
      max_line_bytes: artifactMaxLineBytes(fullEvidenceLines),
    },
    runtime_projection: {
      format: "JSONL" as const,
      schema_version: "gyeonggi-data-dream-runtime-dataset-v1" as const,
      relative_asset_path: "assets/catalogs/gyeonggi-data-dream.jsonl" as const,
      sha256: runtimeProjectionSha256,
      byte_length: runtimeBytes.byteLength,
      line_count: 2_287 as const,
      max_line_bytes: artifactMaxLineBytes(runtimeLines),
    },
    runtime_policy: {
      catalog_only: true as const,
      operations: [] as [],
      credentials: [] as [],
      all_distributions_callable: false as const,
      data_value_access_supported: false as const,
      file_or_download_access_supported: false as const,
      network_used_for_local_catalog_tools: false as const,
      unknown_operation_rejected_before_network: true as const,
      catalog_coverage_equals_executable_api_coverage: false as const,
      blocker_codes: [...bundle.coverage.partial_reasons],
    },
  };
  const runtimeSeal: GyeonggiDataDreamRuntimeSeal = {
    ...runtimeSealPayload,
    generated_payload_sha256: sha256(JSON.stringify(runtimeSealPayload)),
  };

  mkdirSync(dirname(fullEvidencePath), { recursive: true });
  mkdirSync(dirname(runtimeAssetPath), { recursive: true });
  mkdirSync(dirname(runtimeSealPath), { recursive: true });
  writeFileSync(fullEvidencePath, fullEvidenceBytes);
  writeFileSync(runtimeAssetPath, runtimeBytes);
  writeFileSync(runtimeSealPath, `${JSON.stringify(runtimeSeal, null, 2)}\n`, "utf8");
  return {
    full_evidence_path: fullEvidencePath,
    runtime_asset_path: runtimeAssetPath,
    runtime_seal_path: runtimeSealPath,
    source_bundle_payload_sha256: bundle.generated_payload_sha256,
    runtime_seal_payload_sha256: runtimeSeal.generated_payload_sha256,
    full_evidence_sha256: fullEvidenceSha256,
    runtime_projection_sha256: runtimeProjectionSha256,
    snapshot_observation_aggregate_sha256:
      bundle.provenance.snapshot_observation_aggregate_sha256,
    dataset_count: bundle.coverage.catalog_dataset_count,
    distribution_relationship_count:
      bundle.coverage.distribution_relationship_count,
  };
}

function main(): void {
  const result = generateGyeonggiDataDreamSourceEvidence({
    databasePath: process.env.GYEONGGI_SOURCE_EVIDENCE_DATABASE?.trim() || undefined,
    reportPath: process.env.GYEONGGI_SOURCE_EVIDENCE_REPORT?.trim() || undefined,
    fullEvidenceDirectory:
      process.env.GYEONGGI_SOURCE_EVIDENCE_DIRECTORY?.trim() || undefined,
    runtimeAssetPath:
      process.env.GYEONGGI_RUNTIME_ASSET_OUTPUT?.trim() || undefined,
    runtimeSealPath:
      process.env.GYEONGGI_RUNTIME_SEAL_OUTPUT?.trim() || undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main();
}
