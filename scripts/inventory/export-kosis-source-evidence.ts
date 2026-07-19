import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import { defaultDatabasePath, repositoryRoot } from "./db.js";

const SOURCE_ID = "kosis" as const;
const RECORD_TYPE = "KOSIS_STATISTICAL_TABLE" as const;
const API_ORIGIN = "https://kosis.kr" as const;
const CREDENTIAL_ENVIRONMENT_VARIABLE = "KOSIS_API_KEY" as const;
const CONTRACT_VERIFIED_AT = "2026-07-19" as const;
const OUTPUT_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/kosis-source-evidence.json",
);

const EXPECTED = {
  run_id: "kosis-statistics-list-full-20260718135148336",
  epoch_id: "kr-public-data-2026-07-18",
  collector_version: "kosis-statistics-list-tree-crawler-v1",
  parser_version: "kosis-statistics-list-json-parser-v1",
  run_report_path:
    "inventory/reports/kosis-statistics-list-full-20260718135148336.json",
  run_report_sha256:
    "e0a8038e64d27bde9fcd86efc4db77831187366a65d877f193419cc2ecb73d6e",
  raw_artifact_path:
    "inventory/raw/kosis-statistics-list/kosis-statistics-list-full-20260718135148336/MT_ZTITLE--A111--02249782357d.json.gz",
  raw_artifact_sha256:
    "6da5149ec3b019ce7932c141364d7d2d2d3d1a11ddf4aab8266dde051de60a5f",
  raw_gzip_sha256:
    "4ea2164177d6ae1fa0acee4b066c50f396556139d4a77c33874a57fb482554e1",
  source_observation_aggregate_sha256:
    "e55c6ae82d5e44ca2e598a6684d336f607a5dde234873520258476c838f0f43d",
  raw_byte_length: 4_286,
  table_observation_count: 19,
} as const;

const OFFICIAL_VIEW_CODES = [
  "MT_ZTITLE",
  "MT_OTITLE",
  "MT_GTITLE01",
  "MT_GTITLE02",
  "MT_CHOSUN_TITLE",
  "MT_HANKUK_TITLE",
  "MT_STOP_TITLE",
  "MT_RTITLE",
  "MT_BUKHAN",
  "MT_TM1_TITLE",
  "MT_TM2_TITLE",
  "MT_ETITLE",
] as const;

const PARTIAL_REASONS = [
  "PARTIAL_VIEW_SCOPE",
  "CUSTOM_START_PARENT_ID",
  "BRANCH_CAP_CONFIGURED",
] as const;

const LIST_RESPONSE_FIELDS = [
  "VW_CD",
  "VW_NM",
  "LIST_ID",
  "LIST_NM",
  "ORG_ID",
  "TBL_ID",
  "TBL_NM",
  "STAT_ID",
  "SEND_DE",
  "REC_TBL_SE",
] as const;

const SEARCH_RESPONSE_FIELDS = [
  "ORG_ID",
  "ORG_NM",
  "TBL_ID",
  "TBL_NM",
  "STAT_ID",
  "STAT_NM",
  "VW_CD",
  "MT_ATITLE",
  "FULL_PATH_ID",
  "CONTENTS",
  "STRT_PRD_DE",
  "END_PRD_DE",
  "ITEM03",
  "REC_TBL_SE",
  "TBL_VIEW_URL",
  "LINK_URL",
  "STAT_DB_CNT",
  "QUERY",
] as const;

const DATA_RESPONSE_FIELDS = [
  "ORG_ID",
  "TBL_ID",
  "TBL_NM",
  ...Array.from({ length: 8 }, (_value, index) => `C${index + 1}`),
  ...Array.from(
    { length: 8 },
    (_value, index) => `C${index + 1}_OBJ_NM`,
  ),
  ...Array.from(
    { length: 8 },
    (_value, index) => `C${index + 1}_OBJ_NM_ENG`,
  ),
  ...Array.from({ length: 8 }, (_value, index) => `C${index + 1}_NM`),
  ...Array.from(
    { length: 8 },
    (_value, index) => `C${index + 1}_NM_ENG`,
  ),
  "ITM_ID",
  "ITM_NM",
  "ITM_NM_ENG",
  "UNIT_ID",
  "UNIT_NM",
  "UNIT_NM_ENG",
  "PRD_SE",
  "PRD_DE",
  "DT",
  "LST_CHN_DE",
] as const;

interface RunRow {
  run_id: string;
  epoch_id: string;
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

interface ObservationRow {
  external_id: string;
  title: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  source_modified_at: string | null;
  payload_json: string;
  payload_sha256: string;
  active_in_source: number;
  first_run_id: string;
  last_run_id: string;
}

interface KosisMembership {
  view_code: string;
  view_name: string;
  parent_list_id: string;
  list_path: Array<{ list_id: string; list_name: string | null }>;
}

interface KosisTablePayload {
  org_id: string;
  table_id: string;
  table_name: string;
  stat_ids: string[];
  send_dates: string[];
  recommended_table_values: string[];
  provider_code: string;
  provider_name: string;
  landing_url: string;
  memberships: KosisMembership[];
  metadata_variants: Array<Record<string, unknown>>;
}

export interface GeneratedKosisOperation {
  operation_id:
    | "list_statistics_tree"
    | "search_statistics_tables"
    | "query_statistics_parameterized";
  callable: boolean;
  readiness:
    | "READY_AUTHENTICATED_PARTIAL_FIXTURE"
    | "READY_OFFICIAL_CONTRACT_AUTH_SMOKE"
    | "BLOCKED_NO_SUCCESS_FIXTURE_OR_SEALED_DIMENSION_METADATA";
  method: "GET";
  origin: typeof API_ORIGIN;
  path:
    | "/openapi/statisticsList.do"
    | "/openapi/statisticsSearch.do"
    | "/openapi/Param/statisticsParameterData.do";
  documentation_url: string;
  credential_query_parameter: "apiKey";
  fixed_query: Record<string, string>;
  required_query_parameters: string[];
  optional_query_parameters: string[];
  response_fields: readonly string[];
  evidence: {
    official_documentation_verified_at: typeof CONTRACT_VERIFIED_AT;
    authenticated_success_fixture: boolean;
    unauthenticated_missing_key_probe: {
      verified: true;
      http_status: 200;
      error_code: "10";
    };
  };
  constraints?: Record<string, unknown>;
  blockers?: string[];
}

export interface GeneratedKosisObservedTable {
  external_id: string;
  org_id: string;
  table_id: string;
  table_name: string;
  stat_ids: string[];
  provider_code: string;
  provider_name: string;
  source_modified_at: string | null;
  landing_url: string;
  view_code: "MT_ZTITLE";
  parent_list_id: "A111";
  payload_sha256: string;
}

export interface GeneratedKosisSourceEvidence {
  contract_version: "kosis-source-evidence-v1";
  official_source_id: typeof SOURCE_ID;
  official_api_origin: typeof API_ORIGIN;
  credential_environment_variable: typeof CREDENTIAL_ENVIRONMENT_VARIABLE;
  official_contract_verified_at: typeof CONTRACT_VERIFIED_AT;
  official_limits: {
    calls_per_minute: 200;
    cells_per_request: 40_000;
  };
  runtime_readiness: {
    list_statistics_tree: "READY_AUTHENTICATED_PARTIAL_FIXTURE";
    search_statistics_tables: "READY_OFFICIAL_CONTRACT_AUTH_SMOKE";
    query_statistics_parameterized: "BLOCKED_NO_SUCCESS_FIXTURE_OR_SEALED_DIMENSION_METADATA";
  };
  provenance: {
    run_id: typeof EXPECTED.run_id;
    epoch_id: typeof EXPECTED.epoch_id;
    collector_version: typeof EXPECTED.collector_version;
    parser_version: typeof EXPECTED.parser_version;
    run_report_path: typeof EXPECTED.run_report_path;
    run_report_sha256: typeof EXPECTED.run_report_sha256;
    raw_artifact_path: typeof EXPECTED.raw_artifact_path;
    raw_artifact_sha256: typeof EXPECTED.raw_artifact_sha256;
    raw_gzip_sha256: typeof EXPECTED.raw_gzip_sha256;
    source_observation_aggregate_sha256: typeof EXPECTED.source_observation_aggregate_sha256;
    authenticated_with_environment_key: true;
    credential_persisted: false;
  };
  coverage: {
    status: "PARTIAL";
    embedded_table_results_complete: false;
    nationwide_table_coverage: false;
    scope_statement: string;
    official_view_count: 12;
    requested_view_count: 1;
    official_view_codes: readonly string[];
    requested_view_codes: ["MT_ZTITLE"];
    start_parent_id: "A111";
    root_parent_id_for_full_traversal: "";
    configured_max_branches: 1;
    visited_branches: 1;
    pending_branches: 0;
    table_observation_count: 19;
    partial_reasons: readonly string[];
  };
  operations: GeneratedKosisOperation[];
  observed_tables: GeneratedKosisObservedTable[];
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

function parseObject(value: string, context: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`${context} is not valid JSON`, { cause: error });
  }
  if (!isRecord(parsed)) throw new Error(`${context} must be a JSON object`);
  return parsed;
}

function exact(value: unknown, expected: unknown, context: string): void {
  if (JSON.stringify(value) !== JSON.stringify(expected)) {
    throw new Error(
      `${context} changed: expected ${JSON.stringify(expected)}, observed ${JSON.stringify(value)}`,
    );
  }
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

function stringArray(value: unknown, context: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${context} must be a nonempty array`);
  }
  const result = value.map((item, index) =>
    requiredString(item, `${context}[${index}]`),
  );
  if (new Set(result).size !== result.length) {
    throw new Error(`${context} must not contain duplicates`);
  }
  return result;
}

function assertExpectedRun(row: RunRow | undefined): RunRow {
  if (!row) throw new Error("KOSIS full crawl run is missing");
  exact(row.run_id, EXPECTED.run_id, "KOSIS latest full run_id");
  exact(row.epoch_id, EXPECTED.epoch_id, "KOSIS epoch_id");
  exact(row.mode, "FULL", "KOSIS run mode");
  exact(
    row.collector_version,
    EXPECTED.collector_version,
    "KOSIS collector_version",
  );
  exact(row.parser_version, EXPECTED.parser_version, "KOSIS parser_version");
  exact(row.status, "PARTIAL", "KOSIS run status");
  exact(row.reported_total, null, "KOSIS reported_total");
  exact(row.fetched_count, 19, "KOSIS fetched_count");
  exact(row.unique_count, 19, "KOSIS unique_count");
  exact(row.new_count, 0, "KOSIS new_count");
  exact(row.changed_count, 0, "KOSIS changed_count");
  exact(row.missing_count, 0, "KOSIS missing_count");
  exact(row.fatal_error_count, 0, "KOSIS fatal_error_count");
  exact(row.artifact_sha256, null, "KOSIS run artifact_sha256");
  return row;
}

function assertRunNotes(notes: Record<string, unknown>): void {
  exact(
    notes.documentation_url,
    "https://kosis.kr/openapi/devGuide/devGuide_0101List.do",
    "KOSIS notes documentation_url",
  );
  exact(notes.authenticated_with_environment_key, true, "KOSIS auth evidence");
  exact(notes.credential_persisted, false, "KOSIS credential persistence");
  exact(notes.official_view_codes, OFFICIAL_VIEW_CODES, "KOSIS official views");
  exact(notes.requested_views, ["MT_ZTITLE"], "KOSIS requested views");
  exact(notes.start_parent_id, "A111", "KOSIS start parent");
  exact(notes.root_parent_id_for_full_traversal, "", "KOSIS root parent");
  exact(notes.configured_max_branches, 1, "KOSIS branch cap");
  exact(notes.limited_by_branch_cap, false, "KOSIS cap reached flag");
  exact(notes.tree_branches_reconciled, true, "KOSIS tree reconciliation");
  exact(notes.artifact_rows_reconciled, true, "KOSIS artifact reconciliation");
  exact(notes.parsed_rows_reconciled, true, "KOSIS parse reconciliation");
  exact(notes.all_selected_roots_visited, true, "KOSIS selected root coverage");
  exact(notes.partial_reasons, PARTIAL_REASONS, "KOSIS partial reasons");
  exact(notes.unique_discovered_branches, 1, "KOSIS discovered branches");
  exact(notes.visited_branches, 1, "KOSIS visited branches");
  exact(notes.pending_branches, 0, "KOSIS pending branches");
  exact(notes.table_references, 19, "KOSIS table references");
  exact(notes.unique_table_channel_ids, 19, "KOSIS unique tables");
  exact(notes.exact_duplicate_rows, 0, "KOSIS duplicate rows");
  exact(notes.within_view_metadata_conflicts, 0, "KOSIS metadata conflicts");
}

function loadAndValidateReport(root: string, run: RunRow): {
  rawPath: string;
  rawExternalIds: string[];
} {
  const reportPath = resolve(root, EXPECTED.run_report_path);
  const reportBytes = readFileSync(reportPath);
  exact(
    sha256(reportBytes),
    EXPECTED.run_report_sha256,
    "KOSIS run report SHA-256",
  );
  const report = parseObject(reportBytes.toString("utf8"), "KOSIS run report");
  exact(report.run_id, run.run_id, "KOSIS report run_id");
  exact(report.epoch_id, run.epoch_id, "KOSIS report epoch_id");
  exact(report.source_id, SOURCE_ID, "KOSIS report source_id");
  exact(report.status, "PARTIAL", "KOSIS report status");
  assertRunNotes(report);
  exact(report.fetched_response_rows, 19, "KOSIS report fetched rows");
  exact(report.unique_tables, 19, "KOSIS report unique tables");
  exact(report.new_count, 0, "KOSIS report new_count");
  exact(report.changed_count, 0, "KOSIS report changed_count");
  exact(report.missing_count, 0, "KOSIS report missing_count");

  if (!Array.isArray(report.branch_audits) || report.branch_audits.length !== 1) {
    throw new Error("KOSIS report must contain exactly one bounded branch audit");
  }
  const audit = report.branch_audits[0];
  if (!isRecord(audit)) throw new Error("KOSIS branch audit must be an object");
  exact(audit.view_code, "MT_ZTITLE", "KOSIS branch view");
  exact(audit.parent_list_id, "A111", "KOSIS branch parent");
  exact(audit.local_path, EXPECTED.raw_artifact_path, "KOSIS raw path");
  exact(audit.raw_sha256, EXPECTED.raw_artifact_sha256, "KOSIS raw SHA-256");
  exact(audit.raw_byte_length, EXPECTED.raw_byte_length, "KOSIS raw byte length");
  exact(audit.row_count, 19, "KOSIS raw row count");
  exact(audit.response_kind, "ROWS", "KOSIS branch response kind");
  exact(audit.list_node_rows, 0, "KOSIS list-node rows");
  exact(audit.table_rows, 19, "KOSIS table rows");
  exact(audit.child_list_ids, [], "KOSIS child list ids");
  exact(audit.exact_duplicate_rows, 0, "KOSIS branch duplicates");

  const officialUrl = new URL(requiredString(audit.official_url, "official_url"));
  exact(officialUrl.origin, API_ORIGIN, "KOSIS evidence origin");
  exact(officialUrl.pathname, "/openapi/statisticsList.do", "KOSIS list path");
  exact(
    [...officialUrl.searchParams.entries()],
    [
      ["method", "getList"],
      ["vwCd", "MT_ZTITLE"],
      ["parentListId", "A111"],
      ["format", "json"],
      ["jsonVD", "Y"],
    ],
    "KOSIS credential-free evidence URL",
  );

  const rawPath = resolve(root, EXPECTED.raw_artifact_path);
  const gzipBytes = readFileSync(rawPath);
  exact(sha256(gzipBytes), EXPECTED.raw_gzip_sha256, "KOSIS gzip SHA-256");
  const rawBytes = gunzipSync(gzipBytes);
  exact(rawBytes.byteLength, EXPECTED.raw_byte_length, "KOSIS raw bytes");
  exact(sha256(rawBytes), EXPECTED.raw_artifact_sha256, "KOSIS raw content hash");
  let raw: unknown;
  try {
    raw = JSON.parse(rawBytes.toString("utf8"));
  } catch (error) {
    throw new Error("KOSIS raw artifact is not JSON", { cause: error });
  }
  if (!Array.isArray(raw) || raw.length !== 19) {
    throw new Error("KOSIS raw artifact must contain exactly 19 table rows");
  }
  const rawExternalIds = raw.map((value, index) => {
    if (!isRecord(value)) throw new Error(`KOSIS raw row ${index} is invalid`);
    return `${requiredString(value.ORG_ID, `raw[${index}].ORG_ID`)}/${requiredString(value.TBL_ID, `raw[${index}].TBL_ID`)}`;
  });
  if (new Set(rawExternalIds).size !== rawExternalIds.length) {
    throw new Error("KOSIS raw table identities are not unique");
  }
  exact(
    [...rawExternalIds].sort(compareStrings),
    [...(audit.table_channel_ids as string[])].sort(compareStrings),
    "KOSIS raw/report table identities",
  );
  return { rawPath, rawExternalIds };
}

function validateSnapshot(database: DatabaseSync, runId: string): void {
  const snapshot = database
    .prepare(
      `SELECT COUNT(*) AS count
         FROM source_snapshot_member AS member
         JOIN source_observation AS observation
           ON observation.observation_id = member.observation_id
        WHERE member.run_id = ?
          AND observation.source_id = ?
          AND observation.record_type = ?`,
    )
    .get(runId, SOURCE_ID, RECORD_TYPE) as { count: number } | undefined;
  const lastSeen = database
    .prepare(
      `SELECT COUNT(*) AS count
         FROM source_observation
        WHERE source_id = ? AND record_type = ?
          AND active_in_source = 1 AND last_run_id = ?`,
    )
    .get(SOURCE_ID, RECORD_TYPE, runId) as { count: number } | undefined;
  exact(snapshot?.count, 19, "KOSIS run snapshot count");
  exact(lastSeen?.count, 19, "KOSIS last-run active count");
}

function parseObservedTables(
  database: DatabaseSync,
  rawExternalIds: string[],
): GeneratedKosisObservedTable[] {
  const rows = database
    .prepare(
      `SELECT external_id, title, classification, provider_code,
              provider_name, landing_url, source_modified_at, payload_json,
              payload_sha256, active_in_source, first_run_id, last_run_id
         FROM source_observation
        WHERE source_id = ? AND record_type = ?
        ORDER BY external_id`,
    )
    .all(SOURCE_ID, RECORD_TYPE) as unknown as ObservationRow[];
  exact(rows.length, 19, "KOSIS observation count");
  const aggregate = sha256(
    rows
      .map(
        (row) =>
          `${row.external_id}\0${row.payload_sha256}\0${row.last_run_id}`,
      )
      .join("\n"),
  );
  exact(
    aggregate,
    EXPECTED.source_observation_aggregate_sha256,
    "KOSIS observation aggregate",
  );
  exact(
    rows.map((row) => row.external_id),
    [...rawExternalIds].sort(compareStrings),
    "KOSIS raw/observation identities",
  );

  return rows.map((row) => {
    exact(row.classification, "", `${row.external_id} classification`);
    exact(row.active_in_source, 1, `${row.external_id} active flag`);
    exact(
      row.first_run_id,
      "kosis-statistics-list-full-20260718135025869",
      `${row.external_id} first run`,
    );
    exact(row.last_run_id, EXPECTED.run_id, `${row.external_id} last run`);
    exact(
      sha256(row.payload_json),
      row.payload_sha256,
      `${row.external_id} payload hash`,
    );
    const payload = parseObject(
      row.payload_json,
      `${row.external_id} payload`,
    ) as unknown as KosisTablePayload;
    const [expectedOrgId, expectedTableId] = row.external_id.split("/");
    exact(payload.org_id, expectedOrgId, `${row.external_id} org_id`);
    exact(payload.table_id, expectedTableId, `${row.external_id} table_id`);
    exact(payload.table_name, row.title, `${row.external_id} table_name`);
    exact(payload.provider_code, row.provider_code, `${row.external_id} provider`);
    exact(
      payload.provider_name,
      row.provider_name,
      `${row.external_id} provider name`,
    );
    exact(payload.landing_url, row.landing_url, `${row.external_id} landing URL`);
    const landing = new URL(row.landing_url);
    exact(landing.origin, API_ORIGIN, `${row.external_id} landing origin`);
    exact(landing.pathname, "/statHtml/statHtml.do", `${row.external_id} landing path`);
    exact(landing.searchParams.get("orgId"), expectedOrgId, `${row.external_id} landing orgId`);
    exact(landing.searchParams.get("tblId"), expectedTableId, `${row.external_id} landing tblId`);
    const statIds = stringArray(payload.stat_ids, `${row.external_id}.stat_ids`);
    const sendDates = stringArray(payload.send_dates, `${row.external_id}.send_dates`);
    if (row.source_modified_at === null || !sendDates.includes(row.source_modified_at)) {
      throw new Error(`${row.external_id} source_modified_at is not evidenced`);
    }
    exact(
      payload.recommended_table_values,
      ["N"],
      `${row.external_id} recommendation values`,
    );
    if (!Array.isArray(payload.memberships) || payload.memberships.length !== 1) {
      throw new Error(`${row.external_id} must have one bounded membership`);
    }
    const membership = payload.memberships[0];
    if (!membership) throw new Error(`${row.external_id} membership is missing`);
    exact(membership.view_code, "MT_ZTITLE", `${row.external_id} view`);
    exact(membership.parent_list_id, "A111", `${row.external_id} parent`);
    exact(
      membership.list_path,
      [{ list_id: "A111", list_name: null }],
      `${row.external_id} list path`,
    );
    if (
      !Array.isArray(payload.metadata_variants) ||
      payload.metadata_variants.length !== 1
    ) {
      throw new Error(`${row.external_id} metadata variants changed`);
    }
    return {
      external_id: row.external_id,
      org_id: payload.org_id,
      table_id: payload.table_id,
      table_name: row.title,
      stat_ids: statIds,
      provider_code: row.provider_code,
      provider_name: row.provider_name,
      source_modified_at: row.source_modified_at,
      landing_url: row.landing_url,
      view_code: "MT_ZTITLE" as const,
      parent_list_id: "A111" as const,
      payload_sha256: row.payload_sha256,
    };
  });
}

function operations(): GeneratedKosisOperation[] {
  const missingKeyProbe = {
    verified: true as const,
    http_status: 200 as const,
    error_code: "10" as const,
  };
  return [
    {
      operation_id: "list_statistics_tree",
      callable: true,
      readiness: "READY_AUTHENTICATED_PARTIAL_FIXTURE",
      method: "GET",
      origin: API_ORIGIN,
      path: "/openapi/statisticsList.do",
      documentation_url:
        "https://kosis.kr/openapi/devGuide/devGuide_0101List.do",
      credential_query_parameter: "apiKey",
      fixed_query: { method: "getList", format: "json", jsonVD: "Y" },
      required_query_parameters: ["apiKey", "vwCd", "parentListId"],
      optional_query_parameters: ["content"],
      response_fields: LIST_RESPONSE_FIELDS,
      evidence: {
        official_documentation_verified_at: CONTRACT_VERIFIED_AT,
        authenticated_success_fixture: true,
        unauthenticated_missing_key_probe: missingKeyProbe,
      },
      constraints: {
        official_view_codes: OFFICIAL_VIEW_CODES,
        root_parent_id: "",
        parent_parameter_note:
          "The current request table labels parentId, while the official R example and authenticated fixture use parentListId; runtime uses the evidenced parentListId spelling.",
        embedded_fixture_scope_only: {
          view_code: "MT_ZTITLE",
          parent_list_id: "A111",
          table_count: 19,
        },
      },
    },
    {
      operation_id: "search_statistics_tables",
      callable: true,
      readiness: "READY_OFFICIAL_CONTRACT_AUTH_SMOKE",
      method: "GET",
      origin: API_ORIGIN,
      path: "/openapi/statisticsSearch.do",
      documentation_url:
        "https://kosis.kr/openapi/devGuide/devGuide_0701List.do",
      credential_query_parameter: "apiKey",
      fixed_query: { method: "getList", format: "json" },
      required_query_parameters: ["apiKey", "searchNm"],
      optional_query_parameters: [
        "orgId",
        "sort",
        "startCount",
        "resultCount",
        "content",
      ],
      response_fields: SEARCH_RESPONSE_FIELDS,
      evidence: {
        official_documentation_verified_at: CONTRACT_VERIFIED_AT,
        authenticated_success_fixture: false,
        unauthenticated_missing_key_probe: missingKeyProbe,
      },
      constraints: {
        sort_values: ["RANK", "DATE"],
        default_sort: "RANK",
        start_count_semantics: "one-based page number",
        result_count_semantics: "rows per page",
        results_are_live_upstream_search_not_embedded_census: true,
        nationwide_embedded_coverage_claimed: false,
      },
    },
    {
      operation_id: "query_statistics_parameterized",
      callable: false,
      readiness:
        "BLOCKED_NO_SUCCESS_FIXTURE_OR_SEALED_DIMENSION_METADATA",
      method: "GET",
      origin: API_ORIGIN,
      path: "/openapi/Param/statisticsParameterData.do",
      documentation_url:
        "https://kosis.kr/openapi/devGuide/devGuide_0201List.do",
      credential_query_parameter: "apiKey",
      fixed_query: { method: "getList", format: "json" },
      required_query_parameters: [
        "apiKey",
        "orgId",
        "tblId",
        "objL1",
        "itmId",
        "prdSe",
      ],
      optional_query_parameters: [
        "objL2",
        "objL3",
        "objL4",
        "objL5",
        "objL6",
        "objL7",
        "objL8",
        "startPrdDe",
        "endPrdDe",
        "newEstPrdCnt",
        "prdInterval",
        "outputFields",
        "smblChk",
      ],
      response_fields: DATA_RESPONSE_FIELDS,
      evidence: {
        official_documentation_verified_at: CONTRACT_VERIFIED_AT,
        authenticated_success_fixture: false,
        unauthenticated_missing_key_probe: missingKeyProbe,
      },
      constraints: {
        time_selection:
          "startPrdDe/endPrdDe or newEstPrdCnt; the official guide says the latest one period is returned when omitted",
        optional_classification_levels: "objL2 through objL8",
        smblChk_value_for_statistical_symbols: "Y",
      },
      blockers: [
        "NO_AUTHENTICATED_SUCCESS_RESPONSE_FIXTURE",
        "CURRENT_19_TABLE_OBSERVATIONS_DO_NOT_CONTAIN_OBJL_OR_ITMID_DIMENSION_CODES",
        "OFFICIAL_TABLE_METADATA_OPERATIONS_HAVE_NOT_BEEN_EXTRACTED_AND_SEALED",
      ],
    },
  ];
}

export function buildKosisSourceEvidence(options: {
  database: DatabaseSync;
  root?: string;
}): GeneratedKosisSourceEvidence {
  const database = options.database;
  const root = resolve(options.root ?? repositoryRoot);
  const latestRun = assertExpectedRun(
    database
      .prepare(
        `SELECT run_id, epoch_id, mode, collector_version, parser_version,
                status, reported_total, fetched_count, unique_count,
                new_count, changed_count, missing_count, fatal_error_count,
                artifact_sha256, notes
           FROM crawl_run
          WHERE source_id = ? AND mode = 'FULL'
            AND status IN ('PARTIAL', 'COMPLETE')
          ORDER BY finished_at DESC, run_id DESC
          LIMIT 1`,
      )
      .get(SOURCE_ID) as RunRow | undefined,
  );
  assertRunNotes(parseObject(latestRun.notes, "KOSIS crawl notes"));
  validateSnapshot(database, latestRun.run_id);
  const report = loadAndValidateReport(root, latestRun);
  const observedTables = parseObservedTables(database, report.rawExternalIds);
  const payload = {
    contract_version: "kosis-source-evidence-v1" as const,
    official_source_id: SOURCE_ID,
    official_api_origin: API_ORIGIN,
    credential_environment_variable: CREDENTIAL_ENVIRONMENT_VARIABLE,
    official_contract_verified_at: CONTRACT_VERIFIED_AT,
    official_limits: {
      calls_per_minute: 200 as const,
      cells_per_request: 40_000 as const,
    },
    runtime_readiness: {
      list_statistics_tree: "READY_AUTHENTICATED_PARTIAL_FIXTURE" as const,
      search_statistics_tables: "READY_OFFICIAL_CONTRACT_AUTH_SMOKE" as const,
      query_statistics_parameterized:
        "BLOCKED_NO_SUCCESS_FIXTURE_OR_SEALED_DIMENSION_METADATA" as const,
    },
    provenance: {
      run_id: EXPECTED.run_id,
      epoch_id: EXPECTED.epoch_id,
      collector_version: EXPECTED.collector_version,
      parser_version: EXPECTED.parser_version,
      run_report_path: EXPECTED.run_report_path,
      run_report_sha256: EXPECTED.run_report_sha256,
      raw_artifact_path: EXPECTED.raw_artifact_path,
      raw_artifact_sha256: EXPECTED.raw_artifact_sha256,
      raw_gzip_sha256: EXPECTED.raw_gzip_sha256,
      source_observation_aggregate_sha256:
        EXPECTED.source_observation_aggregate_sha256,
      authenticated_with_environment_key: true as const,
      credential_persisted: false as const,
    },
    coverage: {
      status: "PARTIAL" as const,
      embedded_table_results_complete: false as const,
      nationwide_table_coverage: false as const,
      scope_statement:
        "The embedded 19 tables are only the reconciled MT_ZTITLE/A111 branch fixture. They are not a KOSIS-wide table census.",
      official_view_count: 12 as const,
      requested_view_count: 1 as const,
      official_view_codes: OFFICIAL_VIEW_CODES,
      requested_view_codes: ["MT_ZTITLE"] as ["MT_ZTITLE"],
      start_parent_id: "A111" as const,
      root_parent_id_for_full_traversal: "" as const,
      configured_max_branches: 1 as const,
      visited_branches: 1 as const,
      pending_branches: 0 as const,
      table_observation_count: EXPECTED.table_observation_count,
      partial_reasons: PARTIAL_REASONS,
    },
    operations: operations(),
    observed_tables: observedTables,
  };
  return {
    ...payload,
    generated_payload_sha256: sha256(JSON.stringify(payload)),
  };
}

export function generateKosisSourceEvidence(
  options: { databasePath?: string; outputPath?: string; root?: string } = {},
): {
  output_path: string;
  generated_payload_sha256: string;
  source_observation_aggregate_sha256: string;
  table_observation_count: number;
  nationwide_table_coverage: false;
} {
  const databasePath = resolve(options.databasePath ?? defaultDatabasePath);
  const outputPath = resolve(options.outputPath ?? OUTPUT_PATH);
  const root = resolve(options.root ?? repositoryRoot);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 30000; PRAGMA query_only = ON");
  let evidence: GeneratedKosisSourceEvidence;
  try {
    evidence = buildKosisSourceEvidence({ database, root });
  } finally {
    database.close();
  }
  const bytes = Buffer.from(`${JSON.stringify(evidence, null, 2)}\n`, "utf8");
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
    output_path: relative(repositoryRoot, outputPath).replaceAll("\\", "/"),
    generated_payload_sha256: evidence.generated_payload_sha256,
    source_observation_aggregate_sha256:
      evidence.provenance.source_observation_aggregate_sha256,
    table_observation_count: evidence.coverage.table_observation_count,
    nationwide_table_coverage: false,
  };
}

function main(): void {
  const result = generateKosisSourceEvidence({
    databasePath: process.env.INVENTORY_DATABASE_PATH?.trim() || undefined,
    outputPath: process.env.KOSIS_SOURCE_EVIDENCE_OUTPUT?.trim() || undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main();
}
