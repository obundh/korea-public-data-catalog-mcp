import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import { load } from "cheerio";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SOURCE_ID = "data-go-kr-standard-members";
const EPOCH_ID = "kr-public-data-2026-07-18";
export const STANDARD_MEMBERS_RUN_ID =
  "data-go-kr-standard-members-full-20260718141211319";
export const STANDARD_MEMBERS_PRECEDING_RUN_ID =
  "data-go-kr-standard-members-full-20260718140955498";
const CONVERGENCE_REPORT_NAME =
  "inventory-convergence-20260718172632744.json";
const EXPECTED_REPORT_SHA256 =
  "0a155404a223e70ee9050b080f99445c3370cbcb5fa4ec73a15028a8908b6880";
const EXPECTED_PRECEDING_REPORT_SHA256 =
  "6490b7075fb46b07e7a93688db3a4c8a0fa538335c9cd20952cdf027deb810db";
const EXPECTED_CONVERGENCE_REPORT_SHA256 =
  "1449e1d0899fb19b51a77172c80d134ab6526cd71907a5dbfd7e5d0718bea61b";
const EXPECTED_ARTIFACT_AGGREGATE_SHA256 =
  "6435a6f008092d5c82c8cccf3e28fa809ab860327a3bac8fc9b59c752264cced";
const EXPECTED_PRECEDING_ARTIFACT_AGGREGATE_SHA256 =
  "8a304bff6f30a6b9df313da1e028b1b65922f0c112eb2a692bc01ee535f556b4";
const EXPECTED_CATALOG_ARTIFACT_SHA256 =
  "6f032eb8c0163013564371435e70c6e717296cd23ae8e7453925e6721398c317";
const EXPECTED_SNAPSHOT_IDENTITY_SHA256 =
  "7df2b3364b8be94044cb20590fe9cb19f38e677de34a119fc48d984a97a6816a";
const EXPECTED_SNAPSHOT_SEMANTIC_SHA256 =
  "8194ff5e7d623dd6a080ff583f08feea249afb410726ff4bcc750a474ee72afc";
const EXPECTED_DEFINITION_AUDIT_SHA256 =
  "08e162aa1c1f22c5aa4d02f186b7ac6988d973b31e0fd26600843c6dced9cf67";
const CATALOG_URL =
  "https://www.data.go.kr/tcs/dss/selectDataSetList.do?dType=STD&keyword=&sort=updtDt&perPage=500&currentPage=1";
const DEFAULT_DATABASE_PATH = resolve(repositoryRoot, "inventory/census.sqlite3");
const DEFAULT_REPORT_PATH = resolve(
  repositoryRoot,
  `inventory/reports/${STANDARD_MEMBERS_RUN_ID}.json`,
);
const DEFAULT_PRECEDING_REPORT_PATH = resolve(
  repositoryRoot,
  `inventory/reports/${STANDARD_MEMBERS_PRECEDING_RUN_ID}.json`,
);
const DEFAULT_CONVERGENCE_REPORT_PATH = resolve(
  repositoryRoot,
  `inventory/reports/${CONVERGENCE_REPORT_NAME}`,
);
const DEFAULT_FULL_EVIDENCE_DIRECTORY = resolve(repositoryRoot, "inventory/exports");
const DEFAULT_RUNTIME_ASSET_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/data-go-kr-standard-members.jsonl",
);
const DEFAULT_RUNTIME_SEAL_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/data-go-kr-standard-members-runtime-seal.json",
);

export interface StandardMembersRun {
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
  started_at: string;
  finished_at: string | null;
}

export interface StandardMemberObservation {
  observation_id: string;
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

export interface StandardMemberIdentityRow {
  record_type: string;
  external_id: string;
  payload_sha256: string;
}

export interface StandardMemberArtifactOccurrence {
  occurrence_id: string;
  run_id: string;
  source_id: string;
  artifact_sha256: string;
  official_url: string;
  local_path: string;
  mime_type: string;
  byte_length: number;
  row_count: number | null;
}

export interface StandardMembersRegistryRow {
  source_id: string;
  name: string;
  official_owner: string;
  base_url: string;
  authority_level: string;
  collector_type: string;
  enumeration_url: string;
  auth_env_var: string | null;
  review_state: string;
  enabled: number;
}

export interface StandardMembersReconciliationRow {
  epoch_id: string;
  source_id: string;
  metric_name: string;
  reported_value: number;
  observed_value: number;
  delta: number;
  status: string;
  consecutive_identical_full_runs: number;
  reason: string;
  evidence_json: string;
  first_run_id: string;
  last_run_id: string;
}

export interface StandardMembersEvidenceInput {
  report: unknown;
  report_sha256: string;
  preceding_report: unknown;
  preceding_report_sha256: string;
  convergence_report: unknown;
  convergence_report_sha256: string;
  runs: StandardMembersRun[];
  registry: StandardMembersRegistryRow;
  reconciliation: StandardMembersReconciliationRow;
  observations: StandardMemberObservation[];
  preceding_identity_rows: StandardMemberIdentityRow[];
  artifact_occurrences: StandardMemberArtifactOccurrence[];
  definition_catalog_html: string;
}

export interface GeneratedStandardMemberFile {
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

export interface GeneratedStandardDefinition {
  definition_id: string;
  data_go_kr_standard_id: string;
  title: string;
  description: string;
  classification: string;
  landing_url: string;
  reported_member_count: number;
  member_count_source: "DETAIL_HEADING" | "ENUMERATED_HIDDEN_FRAGMENT";
  zero_member_detail_layout: boolean;
  member_files: GeneratedStandardMemberFile[];
  callable: false;
  operation_id: null;
  operation_arguments: null;
  file_bodies_embedded: false;
  member_files_callable: false;
  navigation_callable: false;
}

export interface StandardMembersSourceEvidenceBundle {
  contract_version: "data-go-kr-standard-members-source-evidence-v1";
  official_source_id: "data-go-kr-standard-members";
  official_catalog_url: string;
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
    definition_count: 300;
    definition_with_members_count: 179;
    zero_member_definition_count: 121;
    member_relationship_count: 12_434;
    unique_provider_name_count: 497;
    official_reported_global_member_count: 12_433;
    exhaustively_enumerated_member_count: 12_434;
    accepted_global_counter_delta: 1;
    reconciliation_status: "EVIDENCE_ACCEPTED";
    reconciliation_consecutive_runs: 3;
    hidden_fragment_definition_count: 124;
    hidden_fragment_member_count: 57;
    maximum_members_per_definition: 348;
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
  definitions: GeneratedStandardDefinition[];
  generated_payload_sha256: string;
}

export interface StandardMembersJsonlArtifactSeal {
  format: "JSONL";
  schema_version: string;
  relative_path: string;
  sha256: string;
  byte_length: number;
  line_count: number;
  max_line_bytes: number;
}

export interface StandardMembersRuntimeProjectionSeal {
  format: "JSONL";
  schema_version: "data-go-kr-standard-members-runtime-definition-v1";
  relative_asset_path: "assets/catalogs/data-go-kr-standard-members.jsonl";
  sha256: string;
  byte_length: number;
  line_count: 300;
  max_line_bytes: number;
}

export interface StandardMembersRuntimeSeal {
  contract_version: "data-go-kr-standard-members-runtime-seal-v1";
  official_source_id: "data-go-kr-standard-members";
  official_catalog_url: string;
  source_bundle_payload_sha256: string;
  provenance: StandardMembersSourceEvidenceBundle["provenance"];
  coverage: StandardMembersSourceEvidenceBundle["coverage"];
  runtime_policy: StandardMembersSourceEvidenceBundle["runtime_policy"];
  full_evidence: StandardMembersJsonlArtifactSeal;
  runtime_projection: StandardMembersRuntimeProjectionSeal;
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
  if (typeof value !== "string" || (!allowEmpty && value.trim() === "")) {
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

function exact(actual: unknown, expected: unknown, context: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `Standard-members evidence invariant changed at ${context}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
    );
  }
}

function cleanText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function officialDefinitionUrl(value: string, standardId: string, context: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "www.data.go.kr" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== `/data/${standardId}/standard.do` ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`${context} is not an exact official standard-definition URL`);
  }
  return url.toString();
}

interface ParsedDefinitionCatalogRow {
  standard_id: string;
  title: string;
  description: string;
  classification: string;
  landing_url: string;
}

function parseDefinitionCatalog(html: string): ParsedDefinitionCatalogRow[] {
  const $ = load(html);
  const rows: ParsedDefinitionCatalogRow[] = [];
  $("#stdDataList .result-list > ul > li").each((_index, element) => {
    const item = $(element);
    const link = item.find('dt a[href$="standard.do"]').first();
    const href = link.attr("href") ?? "";
    const match = href.match(/^\/data\/(\d{8})\/standard\.do$/u);
    if (!match?.[1]) return;
    const classification = cleanText(
      item.find(".tag-area .labelset").first().text(),
    );
    rows.push({
      standard_id: match[1],
      title: cleanText(link.find(".title").first().text()),
      description: cleanText(item.find("dd.publicDataDesc").first().text()),
      classification,
      landing_url: new URL(href, "https://www.data.go.kr").toString(),
    });
  });
  return rows;
}

function readJsonWithHash(path: string, context: string): {
  value: unknown;
  sha256: string;
} {
  const bytes = readFileSync(path);
  try {
    return { value: JSON.parse(bytes.toString("utf8")), sha256: sha256(bytes) };
  } catch (error) {
    throw new Error(`${context} is not valid UTF-8 JSON`, { cause: error });
  }
}

export function loadStandardMembersEvidenceInput(options: {
  databasePath?: string;
  reportPath?: string;
  precedingReportPath?: string;
  convergenceReportPath?: string;
} = {}): StandardMembersEvidenceInput {
  const latestReport = readJsonWithHash(
    resolve(options.reportPath ?? DEFAULT_REPORT_PATH),
    "latest standard-members report",
  );
  const precedingReport = readJsonWithHash(
    resolve(options.precedingReportPath ?? DEFAULT_PRECEDING_REPORT_PATH),
    "preceding standard-members report",
  );
  const convergenceReport = readJsonWithHash(
    resolve(options.convergenceReportPath ?? DEFAULT_CONVERGENCE_REPORT_PATH),
    "standard-members convergence report",
  );
  const database = new DatabaseSync(
    resolve(options.databasePath ?? DEFAULT_DATABASE_PATH),
    { readOnly: true },
  );
  try {
    const runs = database
      .prepare(
        `SELECT run_id, epoch_id, source_id, mode, collector_version,
                parser_version, status, reported_total, fetched_count,
                unique_count, new_count, changed_count, missing_count,
                fatal_error_count, artifact_sha256, notes, started_at, finished_at
         FROM crawl_run WHERE source_id = ?
         ORDER BY started_at DESC LIMIT 2`,
      )
      .all(SOURCE_ID) as unknown as StandardMembersRun[];
    const registry = database
      .prepare(
        `SELECT source_id, name, official_owner, base_url, authority_level,
                collector_type, enumeration_url, auth_env_var, review_state, enabled
         FROM source_registry WHERE source_id = ?`,
      )
      .get(SOURCE_ID) as StandardMembersRegistryRow | undefined;
    if (!registry) throw new Error(`missing source registry row ${SOURCE_ID}`);
    const reconciliation = database
      .prepare(
        `SELECT epoch_id, source_id, metric_name, reported_value,
                observed_value, delta, status, consecutive_identical_full_runs,
                reason, evidence_json, first_run_id, last_run_id
         FROM count_reconciliation
         WHERE epoch_id = ? AND source_id = ?
           AND metric_name = 'standard_member_global_counter'`,
      )
      .get(EPOCH_ID, SOURCE_ID) as StandardMembersReconciliationRow | undefined;
    if (!reconciliation) throw new Error("missing standard-member reconciliation");
    const observations = database
      .prepare(
        `SELECT o.observation_id, o.source_id, o.external_id, o.record_type,
                o.title, o.description, o.classification, o.provider_code,
                o.provider_name, o.landing_url, o.source_modified_at,
                o.payload_json, o.payload_sha256, o.last_run_id,
                m.status AS checklist_status
         FROM source_snapshot_member s
         JOIN source_observation o ON o.observation_id = s.observation_id
         LEFT JOIN mcp_checklist m ON m.observation_id = o.observation_id
         WHERE s.run_id = ?
         ORDER BY o.record_type, o.external_id`,
      )
      .all(STANDARD_MEMBERS_RUN_ID) as unknown as StandardMemberObservation[];
    const precedingIdentityRows = database
      .prepare(
        `SELECT o.record_type, o.external_id, o.payload_sha256
         FROM source_snapshot_member s
         JOIN source_observation o ON o.observation_id = s.observation_id
         WHERE s.run_id = ?
         ORDER BY o.record_type, o.external_id`,
      )
      .all(
        STANDARD_MEMBERS_PRECEDING_RUN_ID,
      ) as unknown as StandardMemberIdentityRow[];
    const artifactOccurrences = database
      .prepare(
        `SELECT occurrence_id, run_id, source_id, artifact_sha256,
                official_url, local_path, mime_type, byte_length, row_count
         FROM raw_artifact_occurrence WHERE run_id = ?
         ORDER BY official_url`,
      )
      .all(
        STANDARD_MEMBERS_RUN_ID,
      ) as unknown as StandardMemberArtifactOccurrence[];
    const catalogArtifact = artifactOccurrences.find((artifact) =>
      artifact.local_path.endsWith("/definition-catalog-page-0001.html.gz"),
    );
    if (!catalogArtifact) throw new Error("missing definition catalog raw artifact");
    const compressed = readFileSync(resolve(repositoryRoot, catalogArtifact.local_path));
    const raw = gunzipSync(compressed);
    if (
      raw.byteLength !== catalogArtifact.byte_length ||
      sha256(raw) !== catalogArtifact.artifact_sha256
    ) {
      throw new Error("definition catalog raw artifact hash or length mismatch");
    }
    return {
      report: latestReport.value,
      report_sha256: latestReport.sha256,
      preceding_report: precedingReport.value,
      preceding_report_sha256: precedingReport.sha256,
      convergence_report: convergenceReport.value,
      convergence_report_sha256: convergenceReport.sha256,
      runs,
      registry,
      reconciliation,
      observations,
      preceding_identity_rows: precedingIdentityRows,
      artifact_occurrences: artifactOccurrences,
      definition_catalog_html: raw.toString("utf8"),
    };
  } finally {
    database.close();
  }
}

interface DefinitionAudit {
  definition_id: string;
  definition_title: string;
  reported_members: number;
  expected_pages: number;
  fetched_pages: number;
  parsed_members: number;
  unique_members: number;
  duplicate_members: number;
  zero_member_detail_layout: boolean;
  member_count_source: "DETAIL_HEADING" | "ENUMERATED_HIDDEN_FRAGMENT";
  complete: true;
}

function validateRun(run: StandardMembersRun, preceding: boolean): void {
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
      new_count: run.new_count,
      changed_count: run.changed_count,
      missing_count: run.missing_count,
      fatal_error_count: run.fatal_error_count,
      artifact_sha256: run.artifact_sha256,
    },
    {
      run_id: preceding
        ? STANDARD_MEMBERS_PRECEDING_RUN_ID
        : STANDARD_MEMBERS_RUN_ID,
      epoch_id: EPOCH_ID,
      source_id: SOURCE_ID,
      mode: "FULL",
      collector_version: "data-go-kr-standard-member-crawler-v1",
      parser_version: "cheerio-standard-member-parser-v1",
      status: "COMPLETE",
      reported_total: 12_433,
      fetched_count: 12_434,
      unique_count: 12_434,
      new_count: 0,
      changed_count: 0,
      missing_count: 0,
      fatal_error_count: 0,
      artifact_sha256: preceding
        ? EXPECTED_PRECEDING_ARTIFACT_AGGREGATE_SHA256
        : EXPECTED_ARTIFACT_AGGREGATE_SHA256,
    },
    preceding ? "preceding crawl run" : "latest crawl run",
  );
  const notes = record(JSON.parse(run.notes), `${run.run_id}.notes`);
  exact(
    {
      max_definitions: notes.max_definitions,
      max_member_pages: notes.max_member_pages,
      reported_definition_count: notes.reported_definition_count,
      parsed_definition_count: notes.parsed_definition_count,
      selected_definition_count: notes.selected_definition_count,
      reported_global_member_count: notes.reported_global_member_count,
      definition_reported_member_sum: notes.definition_reported_member_sum,
      exhaustively_enumerated_member_count:
        notes.exhaustively_enumerated_member_count,
      global_counter_delta: notes.global_counter_delta,
      hidden_fragment_definition_count:
        notes.hidden_fragment_definition_count,
      hidden_fragment_member_count: notes.hidden_fragment_member_count,
      definitions_limited: notes.definitions_limited,
      member_pages_limited: notes.member_pages_limited,
      all_definitions_complete: notes.all_definitions_complete,
      branch_enumeration_complete: notes.branch_enumeration_complete,
      aggregate_mismatch_accepted: notes.aggregate_mismatch_accepted,
      reconciliation_status: notes.reconciliation_status,
      reconciliation_consecutive_runs: notes.reconciliation_consecutive_runs,
      count_reconciled: notes.count_reconciled,
    },
    {
      max_definitions: null,
      max_member_pages: null,
      reported_definition_count: 300,
      parsed_definition_count: 300,
      selected_definition_count: 300,
      reported_global_member_count: 12_433,
      definition_reported_member_sum: 12_434,
      exhaustively_enumerated_member_count: 12_434,
      global_counter_delta: 1,
      hidden_fragment_definition_count: 124,
      hidden_fragment_member_count: 57,
      definitions_limited: false,
      member_pages_limited: false,
      all_definitions_complete: true,
      branch_enumeration_complete: true,
      aggregate_mismatch_accepted: true,
      reconciliation_status: "EVIDENCE_ACCEPTED",
      reconciliation_consecutive_runs: preceding ? 2 : 3,
      count_reconciled: true,
    },
    `${run.run_id}.notes scope`,
  );
}

function validateReport(
  value: unknown,
  reportSha256: string,
  preceding: boolean,
): DefinitionAudit[] {
  exact(
    reportSha256,
    preceding ? EXPECTED_PRECEDING_REPORT_SHA256 : EXPECTED_REPORT_SHA256,
    preceding ? "preceding report hash" : "latest report hash",
  );
  const report = record(value, preceding ? "preceding report" : "latest report");
  exact(
    {
      run_id: report.run_id,
      epoch_id: report.epoch_id,
      status: report.status,
      max_definitions: report.max_definitions,
      max_member_pages: report.max_member_pages,
      reported_definition_count: report.reported_definition_count,
      parsed_definition_count: report.parsed_definition_count,
      selected_definition_count: report.selected_definition_count,
      reported_global_member_count: report.reported_global_member_count,
      definition_reported_member_sum: report.definition_reported_member_sum,
      exhaustively_enumerated_member_count:
        report.exhaustively_enumerated_member_count,
      global_counter_delta: report.global_counter_delta,
      hidden_fragment_definition_count:
        report.hidden_fragment_definition_count,
      hidden_fragment_member_count: report.hidden_fragment_member_count,
      definitions_limited: report.definitions_limited,
      member_pages_limited: report.member_pages_limited,
      all_definitions_complete: report.all_definitions_complete,
      branch_enumeration_complete: report.branch_enumeration_complete,
      aggregate_mismatch_accepted: report.aggregate_mismatch_accepted,
      reconciliation_status: report.reconciliation_status,
      reconciliation_consecutive_runs:
        report.reconciliation_consecutive_runs,
      count_reconciled: report.count_reconciled,
      parsed_member_count: report.parsed_member_count,
      unique_member_count: report.unique_member_count,
      duplicate_member_count: report.duplicate_member_count,
      new_count: report.new_count,
      changed_count: report.changed_count,
      missing_count: report.missing_count,
      raw_pages: report.raw_pages,
      artifact_manifest_sha256: report.artifact_manifest_sha256,
    },
    {
      run_id: preceding
        ? STANDARD_MEMBERS_PRECEDING_RUN_ID
        : STANDARD_MEMBERS_RUN_ID,
      epoch_id: EPOCH_ID,
      status: "COMPLETE",
      max_definitions: null,
      max_member_pages: null,
      reported_definition_count: 300,
      parsed_definition_count: 300,
      selected_definition_count: 300,
      reported_global_member_count: 12_433,
      definition_reported_member_sum: 12_434,
      exhaustively_enumerated_member_count: 12_434,
      global_counter_delta: 1,
      hidden_fragment_definition_count: 124,
      hidden_fragment_member_count: 57,
      definitions_limited: false,
      member_pages_limited: false,
      all_definitions_complete: true,
      branch_enumeration_complete: true,
      aggregate_mismatch_accepted: true,
      reconciliation_status: "EVIDENCE_ACCEPTED",
      reconciliation_consecutive_runs: preceding ? 2 : 3,
      count_reconciled: true,
      parsed_member_count: 12_434,
      unique_member_count: 12_434,
      duplicate_member_count: 0,
      new_count: 0,
      changed_count: 0,
      missing_count: 0,
      raw_pages: 2_819,
      artifact_manifest_sha256: preceding
        ? EXPECTED_PRECEDING_ARTIFACT_AGGREGATE_SHA256
        : EXPECTED_ARTIFACT_AGGREGATE_SHA256,
    },
    preceding ? "preceding report summary" : "latest report summary",
  );
  const rawAudits = array(report.definition_audits, "report.definition_audits");
  exact(rawAudits.length, 300, "definition audit count");
  exact(
    sha256(JSON.stringify(rawAudits)),
    EXPECTED_DEFINITION_AUDIT_SHA256,
    "definition audit hash",
  );
  const ids = new Set<string>();
  return rawAudits.map((raw, index): DefinitionAudit => {
    const audit = record(raw, `report.definition_audits[${index}]`);
    const id = stringValue(audit.definition_id, `definition audit ${index}.id`);
    if (!/^\d{8}$/u.test(id) || ids.has(id)) {
      throw new Error(`invalid or duplicate definition audit ${id}`);
    }
    ids.add(id);
    const reported = integer(audit.reported_members, `${id}.reported_members`);
    const expectedPages = Math.max(1, Math.ceil(reported / 5));
    exact(
      {
        expected_pages: audit.expected_pages,
        fetched_pages: audit.fetched_pages,
        parsed_members: audit.parsed_members,
        unique_members: audit.unique_members,
        duplicate_members: audit.duplicate_members,
        complete: audit.complete,
      },
      {
        expected_pages: expectedPages,
        fetched_pages: expectedPages,
        parsed_members: reported,
        unique_members: reported,
        duplicate_members: 0,
        complete: true,
      },
      `${id}.audit reconciliation`,
    );
    if (
      typeof audit.zero_member_detail_layout !== "boolean" ||
      !["DETAIL_HEADING", "ENUMERATED_HIDDEN_FRAGMENT"].includes(
        String(audit.member_count_source),
      ) ||
      audit.zero_member_detail_layout !==
        (audit.member_count_source === "ENUMERATED_HIDDEN_FRAGMENT")
    ) {
      throw new Error(`${id} has invalid member count provenance`);
    }
    return {
      definition_id: id,
      definition_title: stringValue(
        audit.definition_title,
        `${id}.definition_title`,
      ),
      reported_members: reported,
      expected_pages: expectedPages,
      fetched_pages: expectedPages,
      parsed_members: reported,
      unique_members: reported,
      duplicate_members: 0,
      zero_member_detail_layout: audit.zero_member_detail_layout,
      member_count_source: audit.member_count_source as DefinitionAudit["member_count_source"],
      complete: true,
    };
  });
}

function validateConvergence(value: unknown, reportSha256: string): void {
  exact(
    reportSha256,
    EXPECTED_CONVERGENCE_REPORT_SHA256,
    "convergence report hash",
  );
  const report = record(value, "convergence report");
  exact(report.report_version, "inventory-convergence-v1", "convergence version");
  exact(report.epoch_id, EPOCH_ID, "convergence epoch");
  exact(report.apply, true, "convergence applied");
  const evaluations = array(report.evaluations, "convergence.evaluations");
  const matches = evaluations.filter(
    (value) => isRecord(value) && value.source_id === SOURCE_ID,
  );
  exact(matches.length, 1, "convergence source decision count");
  const decision = record(matches[0], "standard-members convergence decision");
  exact(
    {
      source_id: decision.source_id,
      previous_review_state: decision.previous_review_state,
      eligible: decision.eligible,
      reasons: decision.reasons,
      latest_two_run_ids: decision.latest_two_run_ids,
    },
    {
      source_id: SOURCE_ID,
      previous_review_state: "CONVERGED",
      eligible: true,
      reasons: [],
      latest_two_run_ids: [
        STANDARD_MEMBERS_RUN_ID,
        STANDARD_MEMBERS_PRECEDING_RUN_ID,
      ],
    },
    "standard-members convergence decision",
  );
}

function validateRegistryAndReconciliation(
  registry: StandardMembersRegistryRow,
  reconciliation: StandardMembersReconciliationRow,
): void {
  exact(
    {
      source_id: registry.source_id,
      name: registry.name,
      official_owner: registry.official_owner,
      base_url: registry.base_url,
      authority_level: registry.authority_level,
      collector_type: registry.collector_type,
      enumeration_url: registry.enumeration_url,
      auth_env_var: registry.auth_env_var,
      review_state: registry.review_state,
      enabled: registry.enabled,
    },
    {
      source_id: SOURCE_ID,
      name: "공공데이터포털 표준데이터 개별 제공기관 목록",
      official_owner: "행정안전부·공공데이터활용지원센터",
      base_url: "https://www.data.go.kr/",
      authority_level: "NATIONAL_CATALOG",
      collector_type: "TREE",
      enumeration_url: "https://www.data.go.kr/tcs/dss/stdFileList.do",
      auth_env_var: null,
      review_state: "CONVERGED",
      enabled: 1,
    },
    "source registry",
  );
  exact(
    {
      epoch_id: reconciliation.epoch_id,
      source_id: reconciliation.source_id,
      metric_name: reconciliation.metric_name,
      reported_value: reconciliation.reported_value,
      observed_value: reconciliation.observed_value,
      delta: reconciliation.delta,
      status: reconciliation.status,
      consecutive_identical_full_runs:
        reconciliation.consecutive_identical_full_runs,
      first_run_id: reconciliation.first_run_id,
      last_run_id: reconciliation.last_run_id,
    },
    {
      epoch_id: EPOCH_ID,
      source_id: SOURCE_ID,
      metric_name: "standard_member_global_counter",
      reported_value: 12_433,
      observed_value: 12_434,
      delta: 1,
      status: "EVIDENCE_ACCEPTED",
      consecutive_identical_full_runs: 3,
      first_run_id: STANDARD_MEMBERS_PRECEDING_RUN_ID,
      last_run_id: STANDARD_MEMBERS_RUN_ID,
    },
    "count reconciliation",
  );
  const evidence = record(
    JSON.parse(reconciliation.evidence_json),
    "count reconciliation evidence",
  );
  exact(
    {
      official_counter_url: evidence.official_counter_url,
      reported_global_member_count: evidence.reported_global_member_count,
      exhaustively_enumerated_member_count:
        evidence.exhaustively_enumerated_member_count,
      delta: evidence.delta,
      definitions_enumerated: evidence.definitions_enumerated,
      hidden_fragment_definitions_probed:
        evidence.hidden_fragment_definitions_probed,
      hidden_fragment_members_found: evidence.hidden_fragment_members_found,
      all_definition_branches_complete:
        evidence.all_definition_branches_complete,
      duplicate_member_count: evidence.duplicate_member_count,
      artifact_manifest_sha256: evidence.artifact_manifest_sha256,
    },
    {
      official_counter_url: CATALOG_URL,
      reported_global_member_count: 12_433,
      exhaustively_enumerated_member_count: 12_434,
      delta: 1,
      definitions_enumerated: 300,
      hidden_fragment_definitions_probed: 124,
      hidden_fragment_members_found: 57,
      all_definition_branches_complete: true,
      duplicate_member_count: 0,
      artifact_manifest_sha256: EXPECTED_ARTIFACT_AGGREGATE_SHA256,
    },
    "count reconciliation evidence",
  );
}

function snapshotIdentityAggregate(
  rows: readonly StandardMemberIdentityRow[],
): string {
  return sha256(
    rows
      .map((row) =>
        JSON.stringify({
          record_type: row.record_type,
          external_id: row.external_id,
          payload_sha256: row.payload_sha256,
        }),
      )
      .join("\n"),
  );
}

function snapshotSemanticAggregate(
  rows: readonly StandardMemberObservation[],
): string {
  return sha256(
    rows
      .map((row) =>
        JSON.stringify({
          external_id: row.external_id,
          record_type: row.record_type,
          title: row.title,
          description: row.description,
          classification: row.classification,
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

function validateArtifacts(
  artifacts: readonly StandardMemberArtifactOccurrence[],
): { totalBytes: number } {
  exact(artifacts.length, 2_819, "raw artifact occurrence count");
  const urls = new Set<string>();
  const paths = new Set<string>();
  let totalBytes = 0;
  let previousUrl = "";
  for (const artifact of artifacts) {
    if (
      artifact.run_id !== STANDARD_MEMBERS_RUN_ID ||
      artifact.source_id !== SOURCE_ID ||
      !/^[0-9a-f]{64}$/u.test(artifact.occurrence_id) ||
      !/^[0-9a-f]{64}$/u.test(artifact.artifact_sha256) ||
      artifact.mime_type !== "text/html" ||
      !Number.isSafeInteger(artifact.byte_length) ||
      artifact.byte_length < 1 ||
      !artifact.local_path.startsWith(
        `inventory/raw/${SOURCE_ID}/${STANDARD_MEMBERS_RUN_ID}/`,
      ) ||
      artifact.local_path.includes("..") ||
      artifact.official_url <= previousUrl ||
      urls.has(artifact.official_url) ||
      paths.has(artifact.local_path)
    ) {
      throw new Error(`invalid raw artifact occurrence ${artifact.official_url}`);
    }
    const official = new URL(artifact.official_url);
    if (
      official.protocol !== "https:" ||
      official.hostname !== "www.data.go.kr" ||
      official.username !== "" ||
      official.password !== "" ||
      official.port !== ""
    ) {
      throw new Error(`raw artifact URL is outside data.go.kr: ${artifact.official_url}`);
    }
    urls.add(artifact.official_url);
    paths.add(artifact.local_path);
    totalBytes += artifact.byte_length;
    previousUrl = artifact.official_url;
  }
  exact(totalBytes, 181_838_537, "raw artifact occurrence byte total");
  exact(
    sha256(
      artifacts
        .map(
          (artifact) =>
            `${artifact.official_url}\0${artifact.artifact_sha256}`,
        )
        .join("\n"),
    ),
    EXPECTED_ARTIFACT_AGGREGATE_SHA256,
    "raw artifact occurrence aggregate",
  );
  const catalog = artifacts.filter(
    (artifact) => artifact.official_url === CATALOG_URL,
  );
  exact(catalog.length, 1, "definition catalog artifact count");
  exact(
    {
      hash: catalog[0]?.artifact_sha256,
      bytes: catalog[0]?.byte_length,
      rows: catalog[0]?.row_count,
    },
    { hash: EXPECTED_CATALOG_ARTIFACT_SHA256, bytes: 820_963, rows: 300 },
    "definition catalog artifact",
  );
  return { totalBytes };
}

export function buildStandardMembersSourceEvidence(
  input: StandardMembersEvidenceInput,
): StandardMembersSourceEvidenceBundle {
  exact(input.runs.length, 2, "latest crawl run count");
  validateRun(input.runs[0]!, false);
  validateRun(input.runs[1]!, true);
  const audits = validateReport(input.report, input.report_sha256, false);
  const precedingAudits = validateReport(
    input.preceding_report,
    input.preceding_report_sha256,
    true,
  );
  exact(precedingAudits, audits, "repeated definition audits");
  validateConvergence(
    input.convergence_report,
    input.convergence_report_sha256,
  );
  validateRegistryAndReconciliation(input.registry, input.reconciliation);
  const artifacts = validateArtifacts(input.artifact_occurrences);

  exact(input.observations.length, 12_434, "latest snapshot member count");
  exact(
    input.preceding_identity_rows.length,
    12_434,
    "preceding snapshot member count",
  );
  const latestIdentityRows = input.observations.map((row) => ({
    record_type: row.record_type,
    external_id: row.external_id,
    payload_sha256: row.payload_sha256,
  }));
  const latestIdentitySha256 = snapshotIdentityAggregate(latestIdentityRows);
  const precedingIdentitySha256 = snapshotIdentityAggregate(
    input.preceding_identity_rows,
  );
  const semanticSha256 = snapshotSemanticAggregate(input.observations);

  const catalogRows = parseDefinitionCatalog(input.definition_catalog_html);
  exact(catalogRows.length, 300, "definition catalog row count");
  const catalogById = new Map<string, ParsedDefinitionCatalogRow>();
  const definitionClassificationCounts = new Map<string, number>();
  for (const definition of catalogRows) {
    if (
      catalogById.has(definition.standard_id) ||
      definition.title === "" ||
      definition.description === "" ||
      definition.classification === ""
    ) {
      throw new Error(`invalid or duplicate definition catalog row ${definition.standard_id}`);
    }
    definition.landing_url = officialDefinitionUrl(
      definition.landing_url,
      definition.standard_id,
      `${definition.standard_id}.landing_url`,
    );
    catalogById.set(definition.standard_id, definition);
    definitionClassificationCounts.set(
      definition.classification,
      (definitionClassificationCounts.get(definition.classification) ?? 0) + 1,
    );
  }
  const auditById = new Map(audits.map((audit) => [audit.definition_id, audit]));
  exact(auditById.size, 300, "definition audit parent count");
  for (const audit of audits) {
    const definition = catalogById.get(audit.definition_id);
    if (!definition || definition.title !== audit.definition_title) {
      throw new Error(`${audit.definition_id} catalog/audit definition parent mismatch`);
    }
  }

  const memberFilesByDefinition = new Map<string, GeneratedStandardMemberFile[]>();
  const memberIds = new Set<string>();
  const memberDetailIds = new Set<string>();
  const providerNames = new Set<string>();
  const memberClassificationCounts = new Map<string, number>();
  let previousKey = "";
  for (const row of input.observations) {
    const key = `${row.record_type}\0${row.external_id}`;
    if (key <= previousKey || memberIds.has(row.external_id)) {
      throw new Error(`duplicate or unsorted snapshot member ${row.external_id}`);
    }
    previousKey = key;
    if (
      row.source_id !== SOURCE_ID ||
      row.record_type !== "STD_MEMBER" ||
      row.last_run_id !== STANDARD_MEMBERS_RUN_ID ||
      row.provider_code !== "" ||
      row.checklist_status !== "UNASSESSED" ||
      sha256(row.payload_json) !== row.payload_sha256
    ) {
      throw new Error(`snapshot member ownership/hash/checklist failed: ${row.external_id}`);
    }
    const payload = record(JSON.parse(row.payload_json), `${row.external_id}.payload`);
    exact(
      Object.keys(payload).sort(),
      [
        "landing_url",
        "member_detail_id",
        "member_title",
        "provider_name",
        "source_modified_at",
        "standard_classification",
        "standard_definition_id",
        "standard_definition_title",
      ],
      `${row.external_id}.payload keys`,
    );
    const standardId = stringValue(
      payload.standard_definition_id,
      `${row.external_id}.standard_definition_id`,
    );
    const detailId = stringValue(
      payload.member_detail_id,
      `${row.external_id}.member_detail_id`,
    );
    if (
      !/^\d{8}$/u.test(standardId) ||
      detailId.length > 128 ||
      /[\u0000-\u001F\u007F]/u.test(detailId) ||
      row.external_id !== `${standardId}:${detailId}` ||
      memberDetailIds.has(detailId)
    ) {
      throw new Error(`invalid member identity or parent ${row.external_id}`);
    }
    const definition = catalogById.get(standardId);
    const audit = auditById.get(standardId);
    if (!definition || !audit) {
      throw new Error(`${row.external_id} has a missing definition parent`);
    }
    const landingUrl = officialDefinitionUrl(
      stringValue(payload.landing_url, `${row.external_id}.landing_url`),
      standardId,
      `${row.external_id}.landing_url`,
    );
    const modifiedAt = payload.source_modified_at;
    if (
      modifiedAt !== null &&
      (typeof modifiedAt !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/u.test(modifiedAt))
    ) {
      throw new Error(`${row.external_id} has invalid source_modified_at`);
    }
    const title = stringValue(payload.member_title, `${row.external_id}.member_title`);
    const providerName = stringValue(
      payload.provider_name,
      `${row.external_id}.provider_name`,
    );
    exact(
      {
        title: row.title,
        description: row.description,
        classification: row.classification,
        provider_name: row.provider_name,
        landing_url: row.landing_url,
        source_modified_at: row.source_modified_at,
        definition_title: payload.standard_definition_title,
        standard_classification: payload.standard_classification,
      },
      {
        title,
        description: `${definition.title}의 개별 제공기관 파일데이터`,
        classification: definition.classification,
        provider_name: providerName,
        landing_url: landingUrl,
        source_modified_at: modifiedAt,
        definition_title: definition.title,
        standard_classification: definition.classification,
      },
      `${row.external_id}.row/payload/definition relation`,
    );
    exact(
      row.observation_id,
      sha256(`${SOURCE_ID}\0STD_MEMBER\0${row.external_id}`),
      `${row.external_id}.observation_id`,
    );
    const member: GeneratedStandardMemberFile = {
      member_id: row.external_id,
      member_detail_id: detailId,
      parent_definition_id: `standard-definition:${standardId}`,
      record_type: "STD_MEMBER",
      title,
      provider_name: providerName,
      landing_url: landingUrl,
      source_modified_at: modifiedAt,
      payload_sha256: row.payload_sha256,
      checklist_status: "UNASSESSED",
      callable: false,
      operation_id: null,
      operation_arguments: null,
      file_body_embedded: false,
      file_access_callable: false,
      navigation_callable: false,
    };
    const members = memberFilesByDefinition.get(standardId) ?? [];
    members.push(member);
    memberFilesByDefinition.set(standardId, members);
    memberIds.add(row.external_id);
    memberDetailIds.add(detailId);
    providerNames.add(providerName);
    memberClassificationCounts.set(
      definition.classification,
      (memberClassificationCounts.get(definition.classification) ?? 0) + 1,
    );
  }
  exact(memberIds.size, 12_434, "unique member relationship count");
  exact(memberDetailIds.size, 12_434, "globally unique member detail ID count");
  exact(providerNames.size, 497, "unique provider name count");
  exact(
    latestIdentitySha256,
    EXPECTED_SNAPSHOT_IDENTITY_SHA256,
    "latest snapshot identity aggregate",
  );
  exact(
    precedingIdentitySha256,
    EXPECTED_SNAPSHOT_IDENTITY_SHA256,
    "preceding snapshot identity aggregate",
  );
  exact(
    input.preceding_identity_rows,
    latestIdentityRows,
    "repeated snapshot membership identities",
  );
  exact(
    semanticSha256,
    EXPECTED_SNAPSHOT_SEMANTIC_SHA256,
    "latest snapshot semantic aggregate",
  );

  const definitions = [...catalogById.values()]
    .sort((left, right) => left.standard_id.localeCompare(right.standard_id))
    .map((definition): GeneratedStandardDefinition => {
      const audit = auditById.get(definition.standard_id);
      if (!audit) throw new Error(`missing audit for ${definition.standard_id}`);
      const memberFiles = (memberFilesByDefinition.get(definition.standard_id) ?? [])
        .sort((left, right) => left.member_id.localeCompare(right.member_id));
      exact(
        memberFiles.length,
        audit.reported_members,
        `${definition.standard_id}.member parent count`,
      );
      return {
        definition_id: `standard-definition:${definition.standard_id}`,
        data_go_kr_standard_id: definition.standard_id,
        title: definition.title,
        description: definition.description,
        classification: definition.classification,
        landing_url: definition.landing_url,
        reported_member_count: audit.reported_members,
        member_count_source: audit.member_count_source,
        zero_member_detail_layout: audit.zero_member_detail_layout,
        member_files: memberFiles,
        callable: false,
        operation_id: null,
        operation_arguments: null,
        file_bodies_embedded: false,
        member_files_callable: false,
        navigation_callable: false,
      };
    });
  exact(definitions.length, 300, "definition parent count");
  exact(
    definitions.filter((definition) => definition.member_files.length > 0).length,
    179,
    "definition with members count",
  );
  exact(
    definitions.filter((definition) => definition.member_files.length === 0).length,
    121,
    "zero-member definition count",
  );
  exact(
    definitions.filter(
      (definition) =>
        definition.member_count_source === "ENUMERATED_HIDDEN_FRAGMENT",
    ).length,
    124,
    "hidden-fragment definition count",
  );
  exact(
    definitions
      .filter(
        (definition) =>
          definition.member_count_source === "ENUMERATED_HIDDEN_FRAGMENT",
      )
      .reduce((sum, definition) => sum + definition.member_files.length, 0),
    57,
    "hidden-fragment member count",
  );
  exact(
    Math.max(...definitions.map((definition) => definition.member_files.length)),
    348,
    "maximum members per definition",
  );

  const sortedCounts = (counts: ReadonlyMap<string, number>): Record<string, number> =>
    Object.fromEntries([...counts.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    ));
  const payload = {
    contract_version: "data-go-kr-standard-members-source-evidence-v1" as const,
    official_source_id: "data-go-kr-standard-members" as const,
    official_catalog_url: CATALOG_URL,
    provenance: {
      run_id: STANDARD_MEMBERS_RUN_ID,
      preceding_identical_run_id: STANDARD_MEMBERS_PRECEDING_RUN_ID,
      epoch_id: EPOCH_ID,
      collector_version: input.runs[0]!.collector_version,
      parser_version: input.runs[0]!.parser_version,
      run_report_path: `inventory/reports/${STANDARD_MEMBERS_RUN_ID}.json`,
      run_report_sha256: input.report_sha256,
      preceding_run_report_path:
        `inventory/reports/${STANDARD_MEMBERS_PRECEDING_RUN_ID}.json`,
      preceding_run_report_sha256: input.preceding_report_sha256,
      convergence_report_path:
        `inventory/reports/${CONVERGENCE_REPORT_NAME}`,
      convergence_report_sha256: input.convergence_report_sha256,
      source_registry_review_state: "CONVERGED" as const,
      latest_two_run_ids: [
        STANDARD_MEMBERS_RUN_ID,
        STANDARD_MEMBERS_PRECEDING_RUN_ID,
      ],
      latest_snapshot_membership_used_instead_of_mutable_active_rows:
        true as const,
      latest_snapshot_identity_sha256: latestIdentitySha256,
      preceding_snapshot_identity_sha256: precedingIdentitySha256,
      latest_snapshot_semantic_sha256: semanticSha256,
      definition_audit_sha256: EXPECTED_DEFINITION_AUDIT_SHA256,
      raw_artifact_occurrence_count: input.artifact_occurrences.length,
      raw_artifact_occurrence_byte_length: artifacts.totalBytes,
      raw_artifact_aggregate_sha256: EXPECTED_ARTIFACT_AGGREGATE_SHA256,
      preceding_raw_artifact_aggregate_sha256:
        EXPECTED_PRECEDING_ARTIFACT_AGGREGATE_SHA256,
      definition_catalog_artifact_sha256: EXPECTED_CATALOG_ARTIFACT_SHA256,
    },
    coverage: {
      catalog_enumeration_status: "CONVERGED" as const,
      runtime_status: "CATALOG_ONLY" as const,
      definition_count: 300 as const,
      definition_with_members_count: 179 as const,
      zero_member_definition_count: 121 as const,
      member_relationship_count: 12_434 as const,
      unique_provider_name_count: 497 as const,
      official_reported_global_member_count: 12_433 as const,
      exhaustively_enumerated_member_count: 12_434 as const,
      accepted_global_counter_delta: 1 as const,
      reconciliation_status: "EVIDENCE_ACCEPTED" as const,
      reconciliation_consecutive_runs: 3 as const,
      hidden_fragment_definition_count: 124 as const,
      hidden_fragment_member_count: 57 as const,
      maximum_members_per_definition: 348 as const,
      definition_classification_counts: sortedCounts(
        definitionClassificationCounts,
      ),
      member_classification_counts: sortedCounts(memberClassificationCounts),
      executable_remote_operation_count: 0 as const,
      callable_member_file_count: 0 as const,
      nationwide_public_data_coverage: false as const,
      standard_definition_member_list_scope_only: true as const,
      files_or_navigation_callable: false as const,
      scope_statement:
        "This is the converged public-data-standard definition and per-provider member-file listing observed on data.go.kr. It is not nationwide coverage of every Korean public dataset, and it does not provide file bodies, API execution, downloads, or navigation.",
    },
    runtime_policy: {
      catalog_only: true as const,
      operations: [] as [],
      credentials: [] as [],
      all_definitions_callable: false as const,
      all_member_files_callable: false as const,
      file_body_access_supported: false as const,
      navigation_supported: false as const,
      network_used_for_local_catalog_tools: false as const,
      unknown_operation_rejected_before_network: true as const,
    },
    definitions,
  };
  return {
    ...payload,
    generated_payload_sha256: sha256(JSON.stringify(payload)),
  };
}

export function generateStandardMembersSourceEvidence(options: {
  databasePath?: string;
  reportPath?: string;
  precedingReportPath?: string;
  convergenceReportPath?: string;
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
  definition_count: number;
  member_relationship_count: number;
} {
  const input = loadStandardMembersEvidenceInput(options);
  const bundle = buildStandardMembersSourceEvidence(input);
  const { definitions, ...header } = bundle;
  const fullLines = [
    JSON.stringify({
      record_type: "STANDARD_MEMBERS_SOURCE_EVIDENCE_HEADER",
      evidence: header,
    }),
    ...definitions.map((definition) =>
      JSON.stringify({
        record_type: "STANDARD_DEFINITION_WITH_MEMBER_FILES",
        definition,
      }),
    ),
  ];
  const fullBytes = Buffer.from(`${fullLines.join("\n")}\n`, "utf8");
  const fullSha256 = sha256(fullBytes);
  const fullFileName =
    `data-go-kr-standard-members-source-evidence-${fullSha256}.jsonl`;
  const fullEvidencePath = resolve(
    options.fullEvidenceDirectory ?? DEFAULT_FULL_EVIDENCE_DIRECTORY,
    fullFileName,
  );

  const runtimeLines = definitions.map((definition) => JSON.stringify(definition));
  const runtimeBytes = Buffer.from(`${runtimeLines.join("\n")}\n`, "utf8");
  const runtimeSha256 = sha256(runtimeBytes);
  const runtimeAssetPath = resolve(
    options.runtimeAssetPath ?? DEFAULT_RUNTIME_ASSET_PATH,
  );
  const runtimeSealPath = resolve(
    options.runtimeSealPath ?? DEFAULT_RUNTIME_SEAL_PATH,
  );
  const maxLineBytes = (lines: readonly string[]): number =>
    Math.max(...lines.map((line) => Buffer.byteLength(line, "utf8")));
  const sealPayload = {
    contract_version: "data-go-kr-standard-members-runtime-seal-v1" as const,
    official_source_id: "data-go-kr-standard-members" as const,
    official_catalog_url: bundle.official_catalog_url,
    source_bundle_payload_sha256: bundle.generated_payload_sha256,
    provenance: bundle.provenance,
    coverage: bundle.coverage,
    runtime_policy: bundle.runtime_policy,
    full_evidence: {
      format: "JSONL" as const,
      schema_version: "data-go-kr-standard-members-full-evidence-v1",
      relative_path: `inventory/exports/${fullFileName}`,
      sha256: fullSha256,
      byte_length: fullBytes.byteLength,
      line_count: fullLines.length,
      max_line_bytes: maxLineBytes(fullLines),
    },
    runtime_projection: {
      format: "JSONL" as const,
      schema_version:
        "data-go-kr-standard-members-runtime-definition-v1" as const,
      relative_asset_path:
        "assets/catalogs/data-go-kr-standard-members.jsonl" as const,
      sha256: runtimeSha256,
      byte_length: runtimeBytes.byteLength,
      line_count: 300 as const,
      max_line_bytes: maxLineBytes(runtimeLines),
    },
  };
  const seal: StandardMembersRuntimeSeal = {
    ...sealPayload,
    generated_payload_sha256: sha256(JSON.stringify(sealPayload)),
  };
  mkdirSync(dirname(fullEvidencePath), { recursive: true });
  mkdirSync(dirname(runtimeAssetPath), { recursive: true });
  mkdirSync(dirname(runtimeSealPath), { recursive: true });
  writeFileSync(fullEvidencePath, fullBytes);
  writeFileSync(runtimeAssetPath, runtimeBytes);
  writeFileSync(runtimeSealPath, `${JSON.stringify(seal, null, 2)}\n`, "utf8");
  return {
    full_evidence_path: fullEvidencePath,
    runtime_asset_path: runtimeAssetPath,
    runtime_seal_path: runtimeSealPath,
    source_bundle_payload_sha256: bundle.generated_payload_sha256,
    runtime_seal_payload_sha256: seal.generated_payload_sha256,
    full_evidence_sha256: fullSha256,
    runtime_projection_sha256: runtimeSha256,
    definition_count: definitions.length,
    member_relationship_count:
      bundle.coverage.member_relationship_count,
  };
}

function main(): void {
  const result = generateStandardMembersSourceEvidence({
    databasePath:
      process.env.STANDARD_MEMBERS_EVIDENCE_DATABASE?.trim() || undefined,
    reportPath:
      process.env.STANDARD_MEMBERS_EVIDENCE_REPORT?.trim() || undefined,
    precedingReportPath:
      process.env.STANDARD_MEMBERS_PRECEDING_REPORT?.trim() || undefined,
    convergenceReportPath:
      process.env.STANDARD_MEMBERS_CONVERGENCE_REPORT?.trim() || undefined,
    fullEvidenceDirectory:
      process.env.STANDARD_MEMBERS_EVIDENCE_DIRECTORY?.trim() || undefined,
    runtimeAssetPath:
      process.env.STANDARD_MEMBERS_RUNTIME_ASSET_OUTPUT?.trim() || undefined,
    runtimeSealPath:
      process.env.STANDARD_MEMBERS_RUNTIME_SEAL_OUTPUT?.trim() || undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main();
}
