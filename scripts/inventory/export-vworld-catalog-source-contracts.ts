import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import {
  parseVworldCatalogGuide,
  type VworldCatalogEndpointContract,
  type VworldCatalogGuideField,
  type VworldCatalogOperationModeId,
} from "./crawl-vworld.js";
import { defaultDatabasePath, repositoryRoot } from "./db.js";

const SOURCE_ID = "vworld";
const CATALOG_GUIDE_URL =
  "https://www.vworld.kr/dev/v4dv_catalogguide_s001.do" as const;
const API_ORIGIN = "https://api.vworld.kr" as const;
const OUTPUT_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/vworld-catalog-contracts.json",
);
const EXPECTED_LATEST_RUN_ID =
  "vworld-official-manifests-20260718224718013" as const;
const EXPECTED_PRECEDING_RUN_ID =
  "vworld-official-manifests-20260718224438251" as const;
const EXPECTED_SOURCE_ARTIFACT_AGGREGATE_SHA256 =
  "dbd7e13bef748eca164bf85e4a7e47ba968d43b9da46b4e511b72687b8cd5045";
const EXPECTED_PRECEDING_SOURCE_ARTIFACT_AGGREGATE_SHA256 =
  "7ee1de6ffed35654d0e8de0fe580942f6c3af870c953a88a90e9d4c9aa99cb45";
const EXPECTED_RUN_REPORT_SHA256 =
  "93af6737bc253a84fe7db432dcdc7f58d10b9c61824ab68ab976651726273779";
const EXPECTED_PRECEDING_RUN_REPORT_SHA256 =
  "6fce5b18995f6d87808c52498736479cb6f8cbdead50f98a6ffac82cf5411a82";
const EXPECTED_SOURCE_OBSERVATION_AGGREGATE_SHA256 =
  "dda35cc17485bbfe854438e4c62ccdaba1995232bbaf4d1a3551580ad69f655a";
const EXPECTED_ARTIFACT_IDENTITY_SHA256 =
  "9a3a2befa4a20cfc8326d439aee7ed4d900a6755e6d7b58b4743e05dd8e44a86";
const EXPECTED_RAW_ARTIFACT_OCCURRENCES = 2_694;
const EXPECTED_DISTINCT_RAW_ARTIFACT_HASHES = 2_686;
const EXPECTED_RAW_ARTIFACT_ROW_COUNT_SUM = 144_993;
const EXPECTED_COUNTS = {
  census_observations: 144_357,
  endpoints: 3,
  operation_modes: 4,
  classifications: 16,
  datasets: 737,
  public_api_exposed_datasets: 658,
  public_api_unexposed_dt_datasets: 79,
  resource_observations: 142_506,
  service_codes: { DT: 79, MK: 630, NA: 28 },
} as const;
const EXPECTED_RECORD_TYPE_COUNTS = {
  VWORLD_2D_DATA_SERVICE: 316,
  VWORLD_API_FAMILY: 16,
  VWORLD_API_VARIANT: 31,
  VWORLD_CATALOG_OPERATION: 3,
  VWORLD_DOWNLOAD_CLASS: 16,
  VWORLD_DOWNLOAD_DATASET: 737,
  VWORLD_DOWNLOAD_LAYER: 279,
  VWORLD_DOWNLOAD_RESOURCE: 142_506,
  VWORLD_NATIONAL_KEY_API: 115,
  VWORLD_WMS_WFS_LAYER: 338,
} as const;
const OPERATION_REQUEST_FIELDS: Record<
  VworldCatalogOperationModeId,
  readonly string[]
> = {
  list_download_classes: ["format"],
  list_download_datasets: ["gid_cd", "pageNo", "numOfRows", "format"],
  list_download_resources_by_dataset_id: [
    "gid_cd",
    "ds_id",
    "pageNo",
    "numOfRows",
    "format",
  ],
  search_download_resources_by_name: ["ds_nm", "pageNo", "numOfRows", "format"],
};

interface RunRow {
  run_id: string;
  epoch_id: string;
  mode: string;
  collector_version: string;
  parser_version: string;
  started_at: string;
  finished_at: string | null;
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

interface ObservationRow {
  external_id: string;
  record_type: string;
  title: string;
  description: string;
  provider_name: string;
  landing_url: string;
  source_modified_at: string | null;
  payload_json: string;
  payload_sha256: string;
  last_run_id: string;
}

interface VworldDatasetPayload {
  hierarchy_level: "DATASET";
  service_code: "DT" | "MK" | "NA";
  dataset_id: string;
  formats: string[];
  classifications: string[];
  base_date: string | null;
  modified_date: string | null;
  visible_in_public_catalog_api: boolean;
  resource_metadata_count: number;
  public_map_layer_access_count: number;
  binary_download_requires_portal_login: true;
  authentication_environment_variable: "VWORLD_PORTAL_SESSION_COOKIE";
}

export interface GeneratedVworldOperationField extends VworldCatalogGuideField {
  required: boolean;
}

export interface GeneratedVworldCatalogOperation {
  operation_id: VworldCatalogOperationModeId;
  source_operation_id: "getGidList" | "getGidDsList" | "getDatasetList";
  title: string;
  method: "GET";
  origin: typeof API_ORIGIN;
  path:
    | "/ned/dtmk/getGidList.do"
    | "/ned/dtmk/getGidDsList.do"
    | "/ned/dtmk/getDatasetList.do";
  formats: ["json", "xml"];
  request_fields: GeneratedVworldOperationField[];
  response_fields: VworldCatalogGuideField[];
}

export interface GeneratedVworldClassification {
  classification_id: string;
  gid_cd: string;
  gid_nm: string;
  dataset_count: number;
  public_api_exposed_dataset_count: number;
}

export interface GeneratedVworldDataset {
  dataset_id: string;
  vworld_dataset_id: string;
  service_code: "DT" | "MK" | "NA";
  gid_cd: string;
  gid_nm: string;
  title: string;
  description: string;
  provider: string;
  landing_url: string;
  classification_path: string[];
  formats: string[];
  base_date: string | null;
  modified_date: string | null;
  public_catalog_api_exposed: boolean;
  callable: boolean;
  resource_metadata_count: number;
  map_layer_access_count: number;
  binary_download_requires_portal_login: true;
}

export interface GeneratedVworldCatalogBundle {
  contract_version: "vworld-catalog-source-contracts-v1";
  official_source_id: "vworld";
  official_api_origin: typeof API_ORIGIN;
  official_catalog_guide_url: typeof CATALOG_GUIDE_URL;
  provenance: {
    run_id: typeof EXPECTED_LATEST_RUN_ID;
    preceding_same_version_run_id: typeof EXPECTED_PRECEDING_RUN_ID;
    epoch_id: string;
    collector_version: "vworld-hierarchical-census-v2";
    parser_version: "vworld-html-xml-strict-v2";
    source_artifact_aggregate_sha256: string;
    preceding_source_artifact_aggregate_sha256: string;
    run_report_sha256: string;
    preceding_run_report_sha256: string;
    raw_artifact_occurrence_count: number;
    raw_artifact_identity_sha256: string;
    preceding_changed_observation_count: 3;
    source_observation_aggregate_sha256: string;
    catalog_guide_artifact_sha256: string;
  };
  counts: typeof EXPECTED_COUNTS;
  operations: GeneratedVworldCatalogOperation[];
  classifications: GeneratedVworldClassification[];
  datasets: GeneratedVworldDataset[];
  generated_payload_sha256: string;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalComparisonJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (!isRecord(item)) return item;
    return Object.fromEntries(
      Object.keys(item)
        .sort(compareStrings)
        .map((key) => [key, normalize(item[key])]),
    );
  };
  return JSON.stringify(normalize(value));
}

function parseJsonObject(
  value: string,
  context: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`${context} is not valid JSON`, { cause: error });
  }
  if (!isRecord(parsed)) throw new Error(`${context} must be a JSON object`);
  return parsed;
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${context} must be a nonempty string`);
  }
  if (value !== value.normalize("NFC")) {
    throw new Error(`${context} must be NFC-normalized`);
  }
  return value;
}

function exactString(
  value: unknown,
  expected: string,
  context: string,
): string {
  const actual = requiredString(value, context);
  if (actual !== expected) {
    throw new Error(
      `${context} changed: expected ${expected}, observed ${actual}`,
    );
  }
  return actual;
}

function nonnegativeInteger(value: unknown, context: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${context} must be a nonnegative safe integer`);
  }
  return value as number;
}

function nullableString(value: unknown, context: string): string | null {
  if (value === null) return null;
  return requiredString(value, context);
}

function stringArray(
  value: unknown,
  context: string,
  options: { allowEmpty: boolean; allowDuplicates?: boolean },
): string[] {
  if (!Array.isArray(value) || (!options.allowEmpty && value.length === 0)) {
    throw new Error(
      `${context} must be a${options.allowEmpty ? "" : " nonempty"} string array`,
    );
  }
  const result = value.map((item, index) =>
    requiredString(item, `${context}[${index}]`),
  );
  if (!options.allowDuplicates && new Set(result).size !== result.length) {
    throw new Error(`${context} contains duplicate values`);
  }
  return result;
}

function validSha256(value: unknown, context: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new Error(`${context} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function assertExactRun(
  run: RunRow | undefined,
  expected: {
    label: "latest" | "preceding";
    runId: string;
    changedCount: number;
    artifactSha256: string;
  },
): RunRow {
  if (!run) throw new Error(`VWorld has no ${expected.label} full census run`);
  const scalarInvariants: Array<[unknown, unknown, string]> = [
    [run.run_id, expected.runId, "run_id"],
    [run.epoch_id, "kr-public-data-2026-07-18", "epoch_id"],
    [run.mode, "FULL", "mode"],
    [run.status, "PARTIAL", "status"],
    [
      run.collector_version,
      "vworld-hierarchical-census-v2",
      "collector_version",
    ],
    [run.parser_version, "vworld-html-xml-strict-v2", "parser_version"],
    [run.reported_total, EXPECTED_COUNTS.datasets, "reported_total"],
    [run.fetched_count, EXPECTED_COUNTS.census_observations, "fetched_count"],
    [run.unique_count, EXPECTED_COUNTS.census_observations, "unique_count"],
    [run.new_count, 0, "new_count"],
    [run.changed_count, expected.changedCount, "changed_count"],
    [run.missing_count, 0, "missing_count"],
    [run.fatal_error_count, 0, "fatal_error_count"],
    [run.artifact_sha256, expected.artifactSha256, "artifact_sha256"],
  ];
  for (const [actual, expectedValue, name] of scalarInvariants) {
    if (actual !== expectedValue) {
      throw new Error(
        `VWorld ${expected.label} stable census ${name} changed: expected ${JSON.stringify(expectedValue)}, observed ${JSON.stringify(actual)}`,
      );
    }
  }
  const notes = parseJsonObject(run.notes, `${run.run_id}.notes`);
  const scope = notes.catalog_api_scope_reconciliation;
  const identifiers = notes.identifier_reconciliation;
  if (
    !isRecord(scope) ||
    scope.ui_total !== 737 ||
    scope.api_total !== 658 ||
    scope.delta !== -79 ||
    scope.exact_excluded_DT_count !== 79 ||
    !isRecord(identifiers) ||
    !isRecord(identifiers.download_catalog) ||
    identifiers.download_catalog.exact_match !== true ||
    !isRecord(identifiers.download_detail_resources) ||
    identifiers.download_detail_resources.exact_match !== true ||
    identifiers.download_detail_resources.reported_aggregate !== 142_506 ||
    identifiers.download_detail_resources.unique_identifiers !== 142_506
  ) {
    throw new Error(
      "VWorld stable census reconciliation evidence changed; re-audit before exporting",
    );
  }
  return run;
}

function validateRecordTypeCounts(database: DatabaseSync): void {
  const rows = database
    .prepare(
      `SELECT record_type,
              COUNT(*) AS total_count,
              SUM(active_in_source) AS active_count
         FROM source_observation
        WHERE source_id = ?
        GROUP BY record_type
        ORDER BY record_type`,
    )
    .all(SOURCE_ID) as unknown as Array<{
    record_type: string;
    total_count: number;
    active_count: number;
  }>;
  const observed = Object.fromEntries(
    rows.map((row) => [row.record_type, row.active_count]),
  );
  if (
    JSON.stringify(observed) !== JSON.stringify(EXPECTED_RECORD_TYPE_COUNTS)
  ) {
    throw new Error(
      `VWorld active record-type census changed: ${JSON.stringify(observed)}`,
    );
  }
  if (rows.some((row) => row.total_count !== row.active_count)) {
    throw new Error(
      "VWorld source contains inactive historical observations; freeze/re-audit the export lineage",
    );
  }
  const total = rows.reduce((sum, row) => sum + row.active_count, 0);
  if (total !== EXPECTED_COUNTS.census_observations) {
    throw new Error(`VWorld active observation total changed: ${total}`);
  }
}

function sourceObservationAggregate(database: DatabaseSync): string {
  const statement = database.prepare(
    `SELECT record_type, external_id, payload_sha256
       FROM source_observation
      WHERE source_id = ? AND active_in_source = 1
      ORDER BY record_type, external_id`,
  );
  const hash = createHash("sha256").update("[");
  let count = 0;
  let previous = "";
  for (const rawRow of statement.iterate(SOURCE_ID)) {
    const row = rawRow as {
      record_type: string;
      external_id: string;
      payload_sha256: string;
    };
    validSha256(row.payload_sha256, `${row.record_type}/${row.external_id}`);
    const identity = `${row.record_type}\0${row.external_id}`;
    if (count > 0 && identity <= previous) {
      throw new Error(
        `VWorld observation order/identity collision at ${identity}`,
      );
    }
    hash.update(count === 0 ? "" : ",").update(
      JSON.stringify({
        record_type: row.record_type,
        external_id: row.external_id,
        payload_sha256: row.payload_sha256,
      }),
    );
    count += 1;
    previous = identity;
  }
  if (count !== EXPECTED_COUNTS.census_observations) {
    throw new Error(`VWorld aggregate observation count changed: ${count}`);
  }
  const digest = hash.update("]").digest("hex");
  if (digest !== EXPECTED_SOURCE_OBSERVATION_AGGREGATE_SHA256) {
    throw new Error(
      `VWorld source-observation aggregate changed: ${digest}`,
    );
  }
  return digest;
}

interface ArtifactOccurrenceRow {
  official_url: string;
  local_path: string;
  artifact_sha256: string;
  mime_type: string;
  byte_length: number;
  row_count: number | null;
}

function validateRunReport(
  root: string,
  run: RunRow,
  expectedReportSha256: string,
  expectedChangedCount: number,
): void {
  const reportPath = resolve(root, `inventory/reports/${run.run_id}.json`);
  const relativePath = relative(root, reportPath).replaceAll("\\", "/");
  if (relativePath !== `inventory/reports/${run.run_id}.json`) {
    throw new Error(`VWorld run report path escaped the repository: ${relativePath}`);
  }
  const bytes = readFileSync(reportPath);
  if (sha256(bytes) !== expectedReportSha256) {
    throw new Error(`VWorld ${run.run_id} report SHA-256 changed`);
  }
  const report = parseJsonObject(bytes.toString("utf8"), `${run.run_id}.report`);
  const counts = report.counts;
  if (!isRecord(counts)) {
    throw new Error(`VWorld ${run.run_id} report counts are missing`);
  }
  const expectedCounts = {
    api_families: 16,
    api_variants: 31,
    download_catalog_reported: 737,
    download_datasets: 737,
    download_service_groups: { DT: 79, MK: 630, NA: 28 },
    catalog_api_datasets: 658,
    download_resources: 142_506,
    download_resource_pages: 2_092,
    download_map_layers: 279,
    data_api_v1_services: 158,
    data_api_v2_services: 158,
    wms_wfs_v1_layers: 169,
    wms_wfs_v2_layers: 169,
    national_key_apis: 115,
    observations: 144_357,
    observations_by_type: EXPECTED_RECORD_TYPE_COUNTS,
    new_observations: 0,
    changed_observations: expectedChangedCount,
    missing_from_complete_manifest_layers: 0,
    raw_artifact_occurrences: EXPECTED_RAW_ARTIFACT_OCCURRENCES,
  };
  if (
    report.run_id !== run.run_id ||
    report.epoch_id !== run.epoch_id ||
    report.source_id !== SOURCE_ID ||
    report.status !== "PARTIAL" ||
    canonicalComparisonJson(counts) !== canonicalComparisonJson(expectedCounts) ||
    report.aggregate_artifact_sha256 !== run.artifact_sha256 ||
    report.raw_directory !== `inventory/raw/vworld/${run.run_id}`
  ) {
    throw new Error(`VWorld ${run.run_id} report invariant changed`);
  }
  const runNotes = parseJsonObject(run.notes, `${run.run_id}.notes`);
  for (const [key, value] of Object.entries(runNotes)) {
    if (
      canonicalComparisonJson(report[key]) !== canonicalComparisonJson(value)
    ) {
      throw new Error(`VWorld ${run.run_id} report/DB notes disagree at ${key}`);
    }
  }
}

function validateRunArtifacts(
  database: DatabaseSync,
  run: RunRow,
  expectedByteLengthSum: number,
): string {
  const rows = database
    .prepare(
      `SELECT official_url, local_path, artifact_sha256, mime_type,
              byte_length, row_count
         FROM raw_artifact_occurrence
        WHERE source_id = ? AND run_id = ?
        ORDER BY local_path`,
    )
    .all(SOURCE_ID, run.run_id) as unknown as ArtifactOccurrenceRow[];
  if (rows.length !== EXPECTED_RAW_ARTIFACT_OCCURRENCES) {
    throw new Error(
      `VWorld ${run.run_id} raw occurrence count changed: ${rows.length}`,
    );
  }
  const prefix = `inventory/raw/vworld/${run.run_id}/`;
  const suffixes = new Set<string>();
  let byteLengthSum = 0;
  let rowCountSum = 0;
  const hashes: string[] = [];
  const identityLines: string[] = [];
  for (const row of rows) {
    const localPath = row.local_path.replaceAll("\\", "/");
    if (!localPath.startsWith(prefix)) {
      throw new Error(`VWorld ${run.run_id} raw path escaped its run: ${localPath}`);
    }
    const suffix = localPath.slice(prefix.length);
    if (
      suffix === "" ||
      suffix.startsWith("../") ||
      isAbsolute(suffix) ||
      suffixes.has(suffix)
    ) {
      throw new Error(`VWorld ${run.run_id} raw path identity changed: ${suffix}`);
    }
    suffixes.add(suffix);
    const officialUrl = new URL(row.official_url);
    if (
      officialUrl.protocol !== "https:" ||
      (officialUrl.hostname !== "www.vworld.kr" &&
        officialUrl.hostname !== "api.vworld.kr") ||
      officialUrl.username !== "" ||
      officialUrl.password !== ""
    ) {
      throw new Error(`VWorld ${run.run_id} raw URL is unsafe: ${row.official_url}`);
    }
    validSha256(row.artifact_sha256, `${run.run_id}/${suffix}`);
    if (
      typeof row.mime_type !== "string" ||
      row.mime_type === "" ||
      !Number.isSafeInteger(row.byte_length) ||
      row.byte_length < 0 ||
      (row.row_count !== null &&
        (!Number.isSafeInteger(row.row_count) || row.row_count < 0))
    ) {
      throw new Error(`VWorld ${run.run_id} raw metadata changed at ${suffix}`);
    }
    hashes.push(row.artifact_sha256);
    byteLengthSum += row.byte_length;
    rowCountSum += row.row_count ?? 0;
    identityLines.push(
      JSON.stringify({
        relative_path: suffix,
        official_url: row.official_url,
        mime_type: row.mime_type,
        row_count: row.row_count,
      }),
    );
  }
  const aggregate = sha256([...hashes].sort(compareStrings).join("\n"));
  const identitySha256 = sha256(identityLines.join("\n"));
  if (
    aggregate !== run.artifact_sha256 ||
    new Set(hashes).size !== EXPECTED_DISTINCT_RAW_ARTIFACT_HASHES ||
    byteLengthSum !== expectedByteLengthSum ||
    rowCountSum !== EXPECTED_RAW_ARTIFACT_ROW_COUNT_SUM ||
    identitySha256 !== EXPECTED_ARTIFACT_IDENTITY_SHA256
  ) {
    throw new Error(
      `VWorld ${run.run_id} raw artifact reconciliation changed: ${JSON.stringify({ aggregate, distinct: new Set(hashes).size, byteLengthSum, rowCountSum, identitySha256 })}`,
    );
  }
  return identitySha256;
}

function validateConsecutiveRunRelationship(
  database: DatabaseSync,
  preceding: RunRow,
  latest: RunRow,
): void {
  if (
    preceding.finished_at === null ||
    latest.finished_at === null ||
    preceding.started_at >= preceding.finished_at ||
    preceding.finished_at >= latest.started_at ||
    latest.started_at >= latest.finished_at
  ) {
    throw new Error("VWorld v2 run chronology changed");
  }
  const counts = database
    .prepare(
      `SELECT run_id, COUNT(*) AS count
         FROM source_snapshot_member
        WHERE run_id IN (?, ?)
        GROUP BY run_id
        ORDER BY run_id`,
    )
    .all(preceding.run_id, latest.run_id) as unknown as Array<{
    run_id: string;
    count: number;
  }>;
  if (
    counts.length !== 2 ||
    counts.some((row) => row.count !== EXPECTED_COUNTS.census_observations)
  ) {
    throw new Error(`VWorld consecutive snapshot counts changed: ${JSON.stringify(counts)}`);
  }
  const difference = database
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM (
          SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
          EXCEPT
          SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
        )) AS preceding_only,
        (SELECT COUNT(*) FROM (
          SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
          EXCEPT
          SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
        )) AS latest_only`,
    )
    .get(
      preceding.run_id,
      latest.run_id,
      latest.run_id,
      preceding.run_id,
    ) as { preceding_only: number; latest_only: number } | undefined;
  if (difference?.preceding_only !== 0 || difference.latest_only !== 0) {
    throw new Error(
      `VWorld consecutive snapshot membership changed: ${JSON.stringify(difference)}`,
    );
  }
}

function exactGuideHtml(
  database: DatabaseSync,
  runId: string,
  root: string,
): { html: string; artifactSha256: string } {
  const variants = database
    .prepare(
      `SELECT external_id, payload_json
         FROM source_observation
        WHERE source_id = ?
          AND record_type = 'VWORLD_API_VARIANT'
          AND active_in_source = 1
          AND landing_url = ?`,
    )
    .all(SOURCE_ID, CATALOG_GUIDE_URL) as unknown as Array<{
    external_id: string;
    payload_json: string;
  }>;
  if (variants.length !== 1) {
    throw new Error(
      `VWorld catalog guide variant count changed: ${variants.length}`,
    );
  }
  const variant = variants[0]!;
  const payload = parseJsonObject(variant.payload_json, variant.external_id);
  const artifactSha256 = validSha256(
    payload.artifact_sha256,
    `${variant.external_id}.artifact_sha256`,
  );
  const occurrences = database
    .prepare(
      `SELECT official_url, local_path, artifact_sha256
         FROM raw_artifact_occurrence
        WHERE run_id = ? AND source_id = ?
          AND official_url = ? AND artifact_sha256 = ?
        ORDER BY local_path`,
    )
    .all(
      runId,
      SOURCE_ID,
      CATALOG_GUIDE_URL,
      artifactSha256,
    ) as unknown as Array<{
    official_url: string;
    local_path: string;
    artifact_sha256: string;
  }>;
  if (occurrences.length !== 1) {
    throw new Error(
      `VWorld stable run catalog guide occurrence count changed: ${occurrences.length}`,
    );
  }
  const localPath = occurrences[0]!.local_path.replaceAll("\\", "/");
  const absolutePath = resolve(root, localPath);
  const relativePath = relative(root, absolutePath).replaceAll("\\", "/");
  if (
    relativePath !== localPath ||
    relativePath.startsWith("../") ||
    isAbsolute(relativePath) ||
    !relativePath.startsWith(`inventory/raw/vworld/${runId}/`) ||
    !relativePath.endsWith(".html.gz")
  ) {
    throw new Error(
      `VWorld catalog guide artifact path is unsafe: ${localPath}`,
    );
  }
  const compressed = readFileSync(absolutePath);
  let bytes: Buffer;
  try {
    bytes = gunzipSync(compressed);
  } catch (error) {
    throw new Error("VWorld catalog guide artifact is not valid gzip", {
      cause: error,
    });
  }
  if (sha256(bytes) !== artifactSha256) {
    throw new Error("VWorld catalog guide artifact SHA-256 mismatch");
  }
  const html = bytes.toString("utf8");
  if (Buffer.from(html, "utf8").compare(bytes) !== 0) {
    throw new Error("VWorld catalog guide artifact is not canonical UTF-8");
  }
  return { html, artifactSha256 };
}

function validatePersistedEndpoints(
  database: DatabaseSync,
  guideEndpoints: readonly VworldCatalogEndpointContract[],
  guideArtifactSha256: string,
): void {
  const rows = database
    .prepare(
      `SELECT external_id, title, landing_url, payload_json
         FROM source_observation
        WHERE source_id = ?
          AND record_type = 'VWORLD_CATALOG_OPERATION'
          AND active_in_source = 1
        ORDER BY external_id`,
    )
    .all(SOURCE_ID) as unknown as Array<{
    external_id: string;
    title: string;
    landing_url: string;
    payload_json: string;
  }>;
  if (rows.length !== EXPECTED_COUNTS.endpoints) {
    throw new Error(
      `VWorld persisted catalog endpoint count changed: ${rows.length}`,
    );
  }
  const bySourceId = new Map(
    guideEndpoints.map((endpoint) => [endpoint.source_operation_id, endpoint]),
  );
  for (const row of rows) {
    const payload = parseJsonObject(row.payload_json, row.external_id);
    const sourceOperationId = requiredString(
      payload.operation_id,
      `${row.external_id}.operation_id`,
    );
    const endpoint = bySourceId.get(
      sourceOperationId as VworldCatalogEndpointContract["source_operation_id"],
    );
    if (!endpoint) {
      throw new Error(
        `${row.external_id} is not in the official catalog guide`,
      );
    }
    if (
      row.external_id !== `catalog-operation:${sourceOperationId}` ||
      row.title !== endpoint.title ||
      row.landing_url !== CATALOG_GUIDE_URL ||
      payload.hierarchy_level !== "API_OPERATION" ||
      payload.endpoint !== endpoint.endpoint ||
      payload.authentication_required !== false
    ) {
      throw new Error(`${row.external_id} conflicts with the official guide`);
    }
    const formats = stringArray(payload.formats, `${row.external_id}.formats`, {
      allowEmpty: false,
    });
    if (
      formats.length !== 2 ||
      !formats.includes("json") ||
      !formats.includes("xml")
    ) {
      throw new Error(`${row.external_id} format set changed`);
    }
    // New collector payloads seal the full guide structure. Accept the exact
    // pre-v2 endpoint rows only because the immutable raw guide above is also
    // hash-verified and parsed; reject any partially populated structure.
    const structuredKeys = [
      "request_fields",
      "response_fields",
      "operation_modes",
      "guide_artifact_sha256",
      "method",
    ];
    const present = structuredKeys.filter((key) => payload[key] !== undefined);
    if (present.length !== 0 && present.length !== structuredKeys.length) {
      throw new Error(
        `${row.external_id} has a partial structured guide payload`,
      );
    }
    if (present.length === structuredKeys.length) {
      if (
        payload.method !== endpoint.method ||
        payload.guide_artifact_sha256 !== guideArtifactSha256 ||
        canonicalComparisonJson(payload.request_fields) !==
          canonicalComparisonJson(endpoint.request_fields) ||
        canonicalComparisonJson(payload.response_fields) !==
          canonicalComparisonJson(endpoint.response_fields) ||
        canonicalComparisonJson(payload.operation_modes) !==
          canonicalComparisonJson(endpoint.operation_modes)
      ) {
        throw new Error(`${row.external_id} structured guide payload drifted`);
      }
    }
  }
}

function generatedOperations(
  endpoints: readonly VworldCatalogEndpointContract[],
): GeneratedVworldCatalogOperation[] {
  const operations: GeneratedVworldCatalogOperation[] = [];
  for (const endpoint of endpoints) {
    const parsedEndpoint = new URL(endpoint.endpoint);
    if (
      parsedEndpoint.origin !== API_ORIGIN ||
      parsedEndpoint.username !== "" ||
      parsedEndpoint.password !== "" ||
      parsedEndpoint.port !== "" ||
      parsedEndpoint.search !== "" ||
      parsedEndpoint.hash !== ""
    ) {
      throw new Error(
        `VWorld catalog endpoint is outside the exact origin: ${endpoint.endpoint}`,
      );
    }
    const fields = new Map(
      endpoint.request_fields.map((field) => [field.name, field]),
    );
    for (const mode of endpoint.operation_modes) {
      const expectedNames = OPERATION_REQUEST_FIELDS[mode.operation_id];
      const documentedNames = [
        ...mode.required_parameters,
        ...mode.optional_parameters,
      ];
      if (
        new Set(documentedNames).size !== documentedNames.length ||
        expectedNames.some((name) => !documentedNames.includes(name)) ||
        documentedNames.some((name) => !expectedNames.includes(name))
      ) {
        throw new Error(`${mode.operation_id} parameter contract changed`);
      }
      const requestFields = expectedNames.map((name) => {
        const field = fields.get(name);
        if (!field) {
          throw new Error(
            `${mode.operation_id} is missing official field ${name}`,
          );
        }
        return {
          ...field,
          required: mode.required_parameters.includes(name),
        };
      });
      operations.push({
        operation_id: mode.operation_id,
        source_operation_id: endpoint.source_operation_id,
        title: mode.title,
        method: "GET",
        origin: API_ORIGIN,
        path: parsedEndpoint.pathname as GeneratedVworldCatalogOperation["path"],
        formats: ["json", "xml"],
        request_fields: requestFields,
        response_fields: endpoint.response_fields,
      });
    }
  }
  if (
    operations.length !== EXPECTED_COUNTS.operation_modes ||
    new Set(operations.map((operation) => operation.operation_id)).size !==
      EXPECTED_COUNTS.operation_modes ||
    new Set(operations.map((operation) => operation.path)).size !==
      EXPECTED_COUNTS.endpoints
  ) {
    throw new Error("VWorld generated endpoint/mode cardinality changed");
  }
  return operations;
}

function parseClassificationRows(
  database: DatabaseSync,
): GeneratedVworldClassification[] {
  const rows = database
    .prepare(
      `SELECT external_id, title, payload_json
         FROM source_observation
        WHERE source_id = ?
          AND record_type = 'VWORLD_DOWNLOAD_CLASS'
          AND active_in_source = 1
        ORDER BY external_id`,
    )
    .all(SOURCE_ID) as unknown as Array<{
    external_id: string;
    title: string;
    payload_json: string;
  }>;
  if (rows.length !== EXPECTED_COUNTS.classifications) {
    throw new Error(`VWorld classification count changed: ${rows.length}`);
  }
  return rows.map((row, index) => {
    const payload = parseJsonObject(row.payload_json, row.external_id);
    const expectedCode = String(index + 1).padStart(2, "0");
    const gidCd = exactString(
      payload.gid_cd,
      expectedCode,
      `${row.external_id}.gid_cd`,
    );
    const gidNm = requiredString(payload.gid_nm, `${row.external_id}.gid_nm`);
    if (
      row.external_id !== `download-class:${gidCd}` ||
      row.title !== gidNm ||
      payload.hierarchy_level !== "CLASSIFICATION"
    ) {
      throw new Error(`${row.external_id} classification identity changed`);
    }
    return {
      classification_id: row.external_id,
      gid_cd: gidCd,
      gid_nm: gidNm,
      dataset_count: 0,
      public_api_exposed_dataset_count: 0,
    };
  });
}

function resourceCountsByDataset(database: DatabaseSync): Map<string, number> {
  const rows = database
    .prepare(
      `SELECT json_extract(payload_json, '$.parent_dataset_external_id') AS parent_id,
              COUNT(*) AS resource_count
         FROM source_observation
        WHERE source_id = ?
          AND record_type = 'VWORLD_DOWNLOAD_RESOURCE'
          AND active_in_source = 1
        GROUP BY parent_id
        ORDER BY parent_id`,
    )
    .all(SOURCE_ID) as unknown as Array<{
    parent_id: string | null;
    resource_count: number;
  }>;
  if (rows.some((row) => row.parent_id === null)) {
    throw new Error(
      "VWorld resource observation is missing its parent dataset identity",
    );
  }
  const result = new Map(
    rows.map((row) => [row.parent_id as string, row.resource_count]),
  );
  const total = rows.reduce((sum, row) => sum + row.resource_count, 0);
  if (
    result.size !== EXPECTED_COUNTS.public_api_exposed_datasets ||
    total !== EXPECTED_COUNTS.resource_observations
  ) {
    throw new Error(
      `VWorld resource parent/total counts changed: ${result.size}/${total}`,
    );
  }
  return result;
}

function parseDatasets(
  database: DatabaseSync,
  classifications: GeneratedVworldClassification[],
): GeneratedVworldDataset[] {
  const rows = database
    .prepare(
      `SELECT external_id, record_type, title, description, provider_name,
              landing_url, source_modified_at, payload_json, payload_sha256,
              last_run_id
         FROM source_observation
        WHERE source_id = ?
          AND record_type = 'VWORLD_DOWNLOAD_DATASET'
          AND active_in_source = 1
        ORDER BY external_id`,
    )
    .all(SOURCE_ID) as unknown as ObservationRow[];
  if (rows.length !== EXPECTED_COUNTS.datasets) {
    throw new Error(`VWorld dataset count changed: ${rows.length}`);
  }
  const classByName = new Map(
    classifications.map((classification) => [
      classification.gid_nm,
      classification,
    ]),
  );
  const resourcesByDataset = resourceCountsByDataset(database);
  const serviceCounts = { DT: 0, MK: 0, NA: 0 };
  let exposedCount = 0;
  let resourceCount = 0;
  const datasets = rows.map((row): GeneratedVworldDataset => {
    validSha256(row.payload_sha256, `${row.external_id}.payload_sha256`);
    const raw = parseJsonObject(row.payload_json, row.external_id);
    if (
      raw.hierarchy_level !== "DATASET" ||
      (raw.service_code !== "DT" &&
        raw.service_code !== "MK" &&
        raw.service_code !== "NA")
    ) {
      throw new Error(
        `${row.external_id} has an invalid dataset hierarchy/service code`,
      );
    }
    const serviceCode = raw.service_code;
    const vworldDatasetId = requiredString(
      raw.dataset_id,
      `${row.external_id}.dataset_id`,
    );
    if (!/^[A-Za-z0-9_]{1,64}$/u.test(vworldDatasetId)) {
      throw new Error(`${row.external_id}.dataset_id is not safely callable`);
    }
    if (row.external_id !== `download:${serviceCode}:${vworldDatasetId}`) {
      throw new Error(
        `${row.external_id} dataset identity conflicts with its payload`,
      );
    }
    const classificationPath = stringArray(
      raw.classifications,
      `${row.external_id}.classifications`,
      { allowEmpty: false, allowDuplicates: true },
    );
    const classification = classByName.get(classificationPath[0]!);
    if (!classification) {
      throw new Error(`${row.external_id} has no exact parent classification`);
    }
    const formats = stringArray(raw.formats, `${row.external_id}.formats`, {
      allowEmpty: true,
    });
    const resourceMetadataCount = nonnegativeInteger(
      raw.resource_metadata_count,
      `${row.external_id}.resource_metadata_count`,
    );
    const mapLayerAccessCount = nonnegativeInteger(
      raw.public_map_layer_access_count,
      `${row.external_id}.public_map_layer_access_count`,
    );
    if (typeof raw.visible_in_public_catalog_api !== "boolean") {
      throw new Error(
        `${row.external_id}.visible_in_public_catalog_api must be boolean`,
      );
    }
    const exposed = raw.visible_in_public_catalog_api;
    if (
      raw.binary_download_requires_portal_login !== true ||
      raw.authentication_environment_variable !== "VWORLD_PORTAL_SESSION_COOKIE"
    ) {
      throw new Error(
        `${row.external_id} binary-download access evidence changed`,
      );
    }
    if (
      (serviceCode === "DT" &&
        (exposed ||
          resourceMetadataCount !== 0 ||
          resourcesByDataset.has(row.external_id))) ||
      (serviceCode !== "DT" && !exposed)
    ) {
      throw new Error(
        `${row.external_id} public catalog exposure contract changed`,
      );
    }
    const exactResourceCount = resourcesByDataset.get(row.external_id) ?? 0;
    if (resourceMetadataCount !== exactResourceCount) {
      throw new Error(
        `${row.external_id} resource count mismatch: ${resourceMetadataCount}/${exactResourceCount}`,
      );
    }
    const landingUrl = new URL(row.landing_url);
    const queryKeys = [...landingUrl.searchParams.keys()];
    if (
      landingUrl.origin !== "https://www.vworld.kr" ||
      landingUrl.pathname !== "/dtmk/dtmk_ntads_s002.do" ||
      landingUrl.username !== "" ||
      landingUrl.password !== "" ||
      landingUrl.port !== "" ||
      landingUrl.hash !== "" ||
      queryKeys.join("\0") !== "svcCde\0dsId" ||
      landingUrl.searchParams.get("svcCde") !== serviceCode ||
      landingUrl.searchParams.get("dsId") !== vworldDatasetId
    ) {
      throw new Error(
        `${row.external_id} landing URL changed: ${row.landing_url}`,
      );
    }
    const title = requiredString(row.title, `${row.external_id}.title`);
    if (
      typeof row.description !== "string" ||
      typeof row.provider_name !== "string"
    ) {
      throw new Error(`${row.external_id} text metadata changed type`);
    }
    const baseDate = nullableString(
      raw.base_date,
      `${row.external_id}.base_date`,
    );
    const modifiedDate = nullableString(
      raw.modified_date,
      `${row.external_id}.modified_date`,
    );
    if (row.source_modified_at !== modifiedDate) {
      throw new Error(`${row.external_id} modified-date columns disagree`);
    }
    serviceCounts[serviceCode] += 1;
    if (exposed) exposedCount += 1;
    resourceCount += resourceMetadataCount;
    classification.dataset_count += 1;
    if (exposed) classification.public_api_exposed_dataset_count += 1;
    return {
      dataset_id: row.external_id,
      vworld_dataset_id: vworldDatasetId,
      service_code: serviceCode,
      gid_cd: classification.gid_cd,
      gid_nm: classification.gid_nm,
      title,
      description: row.description,
      provider: row.provider_name,
      landing_url: landingUrl.toString(),
      classification_path: classificationPath,
      formats,
      base_date: baseDate,
      modified_date: modifiedDate,
      public_catalog_api_exposed: exposed,
      callable: exposed,
      resource_metadata_count: resourceMetadataCount,
      map_layer_access_count: mapLayerAccessCount,
      binary_download_requires_portal_login: true,
    };
  });
  if (
    JSON.stringify(serviceCounts) !==
      JSON.stringify(EXPECTED_COUNTS.service_codes) ||
    exposedCount !== EXPECTED_COUNTS.public_api_exposed_datasets ||
    datasets.length - exposedCount !==
      EXPECTED_COUNTS.public_api_unexposed_dt_datasets ||
    resourceCount !== EXPECTED_COUNTS.resource_observations ||
    classifications.reduce((sum, value) => sum + value.dataset_count, 0) !==
      datasets.length ||
    classifications.reduce(
      (sum, value) => sum + value.public_api_exposed_dataset_count,
      0,
    ) !== exposedCount
  ) {
    throw new Error(
      `VWorld dataset exposure/count invariant changed: ${JSON.stringify({ serviceCounts, exposedCount, resourceCount })}`,
    );
  }
  return datasets;
}

function validateRunSnapshot(database: DatabaseSync, runId: string): void {
  const snapshot = database
    .prepare(
      `SELECT COUNT(*) AS count
         FROM source_snapshot_member AS member
         JOIN source_observation AS observation
           ON observation.observation_id = member.observation_id
        WHERE member.run_id = ? AND observation.source_id = ?`,
    )
    .get(runId, SOURCE_ID) as { count: number } | undefined;
  const lastSeen = database
    .prepare(
      `SELECT COUNT(*) AS count
         FROM source_observation
        WHERE source_id = ? AND active_in_source = 1 AND last_run_id = ?`,
    )
    .get(SOURCE_ID, runId) as { count: number } | undefined;
  if (
    snapshot?.count !== EXPECTED_COUNTS.census_observations ||
    lastSeen?.count !== EXPECTED_COUNTS.census_observations
  ) {
    throw new Error(
      `VWorld stable run snapshot/last-seen coverage changed: ${snapshot?.count}/${lastSeen?.count}`,
    );
  }
}

function validateReconciliations(database: DatabaseSync, runId: string): void {
  const rows = database
    .prepare(
      `SELECT metric_name, reported_value, observed_value, delta, status, last_run_id
         FROM count_reconciliation
        WHERE source_id = ? AND metric_name IN (
          'download_catalog_ui_dataset_total',
          'download_catalog_api_scope_vs_ui',
          'download_resource_metadata_total'
        )
        ORDER BY metric_name`,
    )
    .all(SOURCE_ID) as unknown as Array<{
    metric_name: string;
    reported_value: number;
    observed_value: number;
    delta: number;
    status: string;
    last_run_id: string;
  }>;
  const expected = {
    download_catalog_api_scope_vs_ui: [737, 658, -79, "EVIDENCE_ACCEPTED"],
    download_catalog_ui_dataset_total: [737, 737, 0, "RESOLVED"],
    download_resource_metadata_total: [142_506, 142_506, 0, "RESOLVED"],
  } as const;
  if (rows.length !== Object.keys(expected).length) {
    throw new Error(
      `VWorld export reconciliation count changed: ${rows.length}`,
    );
  }
  for (const row of rows) {
    const invariant = expected[row.metric_name as keyof typeof expected];
    if (
      !invariant ||
      row.reported_value !== invariant[0] ||
      row.observed_value !== invariant[1] ||
      row.delta !== invariant[2] ||
      row.status !== invariant[3] ||
      row.last_run_id !== runId
    ) {
      throw new Error(`VWorld reconciliation changed: ${JSON.stringify(row)}`);
    }
  }
}

export function buildVworldCatalogSourceContracts(options: {
  database: DatabaseSync;
  root?: string;
}): GeneratedVworldCatalogBundle {
  const root = resolve(options.root ?? repositoryRoot);
  const database = options.database;
  const runRows = database
    .prepare(
      `SELECT run_id, epoch_id, mode, collector_version, parser_version,
              started_at, finished_at, status, reported_total, fetched_count,
              unique_count, new_count, changed_count, missing_count,
              fatal_error_count, artifact_sha256, notes
         FROM crawl_run
        WHERE source_id = ? AND mode = 'FULL'
          AND status IN ('PARTIAL', 'COMPLETE')
        ORDER BY finished_at DESC, run_id DESC
        LIMIT 2`,
    )
    .all(SOURCE_ID) as unknown as RunRow[];
  if (runRows.length !== 2) {
    throw new Error(`VWorld stable-run lineage count changed: ${runRows.length}`);
  }
  const run = assertExactRun(runRows[0], {
    label: "latest",
    runId: EXPECTED_LATEST_RUN_ID,
    changedCount: 0,
    artifactSha256: EXPECTED_SOURCE_ARTIFACT_AGGREGATE_SHA256,
  });
  const precedingRun = assertExactRun(runRows[1], {
    label: "preceding",
    runId: EXPECTED_PRECEDING_RUN_ID,
    changedCount: 3,
    artifactSha256: EXPECTED_PRECEDING_SOURCE_ARTIFACT_AGGREGATE_SHA256,
  });
  validateConsecutiveRunRelationship(database, precedingRun, run);
  validateRunReport(
    root,
    precedingRun,
    EXPECTED_PRECEDING_RUN_REPORT_SHA256,
    3,
  );
  validateRunReport(root, run, EXPECTED_RUN_REPORT_SHA256, 0);
  const precedingArtifactIdentity = validateRunArtifacts(
    database,
    precedingRun,
    290_698_284,
  );
  const artifactIdentity = validateRunArtifacts(database, run, 290_698_281);
  if (precedingArtifactIdentity !== artifactIdentity) {
    throw new Error("VWorld consecutive raw artifact identity scopes changed");
  }
  validateRecordTypeCounts(database);
  validateRunSnapshot(database, run.run_id);
  validateReconciliations(database, run.run_id);
  const observationAggregate = sourceObservationAggregate(database);
  const guide = exactGuideHtml(database, run.run_id, root);
  const guideContract = parseVworldCatalogGuide(guide.html);
  validatePersistedEndpoints(
    database,
    guideContract.endpoints,
    guide.artifactSha256,
  );
  const operations = generatedOperations(guideContract.endpoints);
  const classifications = parseClassificationRows(database);
  const datasets = parseDatasets(database, classifications);
  const payload = {
    contract_version: "vworld-catalog-source-contracts-v1" as const,
    official_source_id: "vworld" as const,
    official_api_origin: API_ORIGIN,
    official_catalog_guide_url: CATALOG_GUIDE_URL,
    provenance: {
      run_id: EXPECTED_LATEST_RUN_ID,
      preceding_same_version_run_id: EXPECTED_PRECEDING_RUN_ID,
      epoch_id: run.epoch_id,
      collector_version: "vworld-hierarchical-census-v2" as const,
      parser_version: "vworld-html-xml-strict-v2" as const,
      source_artifact_aggregate_sha256:
        EXPECTED_SOURCE_ARTIFACT_AGGREGATE_SHA256,
      preceding_source_artifact_aggregate_sha256:
        EXPECTED_PRECEDING_SOURCE_ARTIFACT_AGGREGATE_SHA256,
      run_report_sha256: EXPECTED_RUN_REPORT_SHA256,
      preceding_run_report_sha256: EXPECTED_PRECEDING_RUN_REPORT_SHA256,
      raw_artifact_occurrence_count: EXPECTED_RAW_ARTIFACT_OCCURRENCES,
      raw_artifact_identity_sha256: EXPECTED_ARTIFACT_IDENTITY_SHA256,
      preceding_changed_observation_count: 3 as const,
      source_observation_aggregate_sha256: observationAggregate,
      catalog_guide_artifact_sha256: guide.artifactSha256,
    },
    counts: EXPECTED_COUNTS,
    operations,
    classifications,
    datasets,
  };
  return {
    ...payload,
    generated_payload_sha256: sha256(JSON.stringify(payload)),
  };
}

export function generateVworldCatalogSourceContracts(
  options: { databasePath?: string; outputPath?: string; root?: string } = {},
): {
  output_path: string;
  generated_payload_sha256: string;
  source_observation_aggregate_sha256: string;
  counts: typeof EXPECTED_COUNTS;
} {
  const databasePath = resolve(options.databasePath ?? defaultDatabasePath);
  const outputPath = resolve(options.outputPath ?? OUTPUT_PATH);
  const root = resolve(options.root ?? repositoryRoot);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 30000; PRAGMA query_only = ON");
  let bundle: GeneratedVworldCatalogBundle;
  try {
    bundle = buildVworldCatalogSourceContracts({ database, root });
  } finally {
    database.close();
  }
  const bytes = Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  mkdirSync(dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, bytes, { flag: "wx", mode: 0o600 });
    renameSync(temporaryPath, outputPath);
  } catch (error) {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
  return {
    output_path: outputPath,
    generated_payload_sha256: bundle.generated_payload_sha256,
    source_observation_aggregate_sha256:
      bundle.provenance.source_observation_aggregate_sha256,
    counts: bundle.counts,
  };
}

function main(): void {
  const result = generateVworldCatalogSourceContracts({
    databasePath: process.env.INVENTORY_DATABASE_PATH?.trim() || undefined,
    outputPath:
      process.env.VWORLD_CATALOG_SOURCE_CONTRACT_OUTPUT?.trim() || undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main();
}
