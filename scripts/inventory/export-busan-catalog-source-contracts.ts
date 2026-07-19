import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import { defaultDatabasePath, repositoryRoot } from "./db.js";

const SOURCE_ID = "busan-data" as const;
const OFFICIAL_ORIGIN = "https://data.busan.go.kr" as const;
const OFFICIAL_CATALOG_URL =
  "https://data.busan.go.kr/bdip/opendata/dataSet.do" as const;
const OFFICIAL_OPENAPI_GUIDE_URL =
  "https://data.busan.go.kr/bdip/openApiUses.do" as const;
const EXPECTED_RUN_ID =
  "busan-data-catalog-auth-blocked-20260718145231162" as const;
const EXPECTED_REPORT_SHA256 =
  "701d89888ad812073dfe8e7b1614bc2fe2d45711181f3e657edf6797e7848c29";
const EXPECTED_SOURCE_EXPORT_GZIP_SHA256 =
  "3fd0896f50a0d04c29bc694914b700ca376c654c87134b981f09c0377dc889b2";
const EXPECTED_SOURCE_EXPORT_RAW_SHA256 =
  "87c3a1a2a4a644c4d6f942229f8b8f6f90855f2ccbcaeee3a61d84ef17a7f467";
const EXPECTED_SOURCE_EXPORT_COMPACT_SHA256 =
  "e86c177504fceafd3f9172427487de4c77ad2b4dfc5d8d27e5d144ca81866a77";
const EXPECTED_SOURCE_OBSERVATION_AGGREGATE_SHA256 =
  "97df85211555f4db667967e4ad3832856de3f1b82058763ec3b7cdcc5d7873ca";
const EXPECTED_RECORD_IDENTITY_SHA256 =
  "607985c6924136437adf42217d6187449baeefe75c849115f16dc7ff6c836d86";
const EXPECTED_DATASET_ACCESS_RELATION_SHA256 =
  "f59f62682c6027d9a3eee8b1f56d2b2560ad313506267ace0c58a3a52fbcc176";
const EXPECTED_OPERATION_RELATION_SHA256 =
  "a537d624c2c4266833ba86443b6b9b616058dfba4736d7384e971a274e472398";
const EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256 =
  "33dfc2daca1ada9e4b845661a183455e5623c32a0331e8139c1b2d1b7ed07e27";
const EXPECTED_CATALOG_EXPORT_ARTIFACT_SHA256 =
  "e6040f8dab36cdc6c7ca08e74e618a04d1ec382c940a4bce31d8e867663656b9";

const EXPECTED_COUNTS = {
  datasets: 12_392,
  access_units: 15_319,
  source_operation_metadata_rows: 423,
  active_observations: 28_134,
  raw_artifacts: 372,
  numeric_dataset_ids: 3_123,
  numeric_ids_with_exact_data_go_kr_alias: 3_122,
} as const;

export const BUSAN_ACCESS_TYPES = {
  F: "FILE",
  A: "OPEN_API",
  L: "LINK",
  H: "SHP",
  S: "SHEET",
  C: "CHART",
  M: "MAP",
} as const;

export type BusanAccessCode = keyof typeof BUSAN_ACCESS_TYPES;
export type BusanAccessType = (typeof BUSAN_ACCESS_TYPES)[BusanAccessCode];

const ACCESS_CODES = Object.keys(BUSAN_ACCESS_TYPES) as BusanAccessCode[];
const ACCESS_COUNTS: Record<BusanAccessCode, number> = {
  F: 2_660,
  A: 331,
  L: 9_366,
  H: 51,
  S: 2_463,
  C: 164,
  M: 284,
};
const ACCESS_CHECKLIST_COUNTS = {
  ACCESS_EVIDENCE_READY: 15_037,
  BLOCKED_AUTH: 282,
} as const;
const OPERATION_AUDIT = {
  source_metadata_rows: 423,
  open_api_call_rows: 418,
  link_backed_rows: 5,
  authentication_required_rows: 374,
  keyless_rows: 49,
  https_effective_url_rows: 412,
  http_effective_url_rows: 11,
  method_evidenced_rows: 0,
  request_name_description_count_mismatch_rows: 68,
  authenticated_success_fixture_rows: 0,
  exposed_operations: 0,
} as const;

const DEFAULT_INPUT_PATH = resolve(
  repositoryRoot,
  "inventory/exports/busan-data-access-units.json.gz",
);
const DEFAULT_REPORT_PATH = resolve(
  repositoryRoot,
  `inventory/reports/${EXPECTED_RUN_ID}.json`,
);
const DEFAULT_OUTPUT_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/busan-catalog-contracts.json",
);
const DEFAULT_RUNTIME_SEAL_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/busan-runtime-seal.json",
);
const DEFAULT_RUNTIME_ASSET_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/busan-data.jsonl",
);

type ChecklistStatus = "ACCESS_EVIDENCE_READY" | "BLOCKED_AUTH";

export interface GeneratedBusanExactAlias {
  source_id: "data-go-kr-live-catalog" | "data-go-kr-monthly-list";
  record_type: "API" | "FILE" | "STD";
  external_id: string;
  landing_url: string;
}

export interface GeneratedBusanDataGoKrAlias {
  public_data_id: string;
  generic_catalog_url: string;
  exact_inventory_aliases: GeneratedBusanExactAlias[];
}

export interface GeneratedBusanAccessBlocker {
  code: "REMOTE_ACCESS_CONTRACT_NOT_SEALED";
  reason: string;
}

export interface GeneratedBusanAccessUnit {
  access_id: string;
  access_code: BusanAccessCode;
  access_type: BusanAccessType;
  title: string;
  landing_url: string;
  checklist_status: ChecklistStatus;
  source_operation_metadata_count: number;
  callable: false;
  blocker: GeneratedBusanAccessBlocker;
}

export interface RuntimeBusanAccessUnit {
  access_id: string;
  access_code: BusanAccessCode;
  access_type: BusanAccessType;
  title: string;
  landing_url: string;
  checklist_status: ChecklistStatus;
  source_operation_metadata_count: number;
  callable: false;
  operation_id: null;
}

export interface GeneratedBusanDataset {
  dataset_id: string;
  source_external_id: string;
  title: string;
  landing_url: string;
  classification_code: string;
  provider_code: string;
  keywords: string;
  registered_at: string;
  modified_at: string | null;
  download_count: number;
  view_count: number;
  data_go_kr_alias: GeneratedBusanDataGoKrAlias | null;
  access_units: GeneratedBusanAccessUnit[];
}

export interface RuntimeBusanDataset
  extends Omit<GeneratedBusanDataset, "access_units"> {
  schema_version: "static-catalog-dataset-v1";
  access_units: RuntimeBusanAccessUnit[];
}

export interface BusanCatalogEvidence {
  run_id: typeof EXPECTED_RUN_ID;
  epoch_id: "kr-public-data-2026-07-18";
  collector_version: "busan-catalog-access-operation-crawler-v1";
  parser_version: "busan-official-search-json-html-parser-v1";
  report_sha256: string;
  source_export_gzip_sha256: string;
  source_export_raw_sha256: string;
  source_export_compact_sha256: string;
  source_observation_aggregate_sha256: string;
  raw_artifact_aggregate_sha256: string;
  catalog_export_artifact_sha256: string;
}

export interface GeneratedBusanCatalogBundle {
  contract_version: "busan-catalog-source-contracts-v1";
  official_source_id: typeof SOURCE_ID;
  official_catalog_url: typeof OFFICIAL_CATALOG_URL;
  official_openapi_guide_url: typeof OFFICIAL_OPENAPI_GUIDE_URL;
  provenance: BusanCatalogEvidence;
  coverage: {
    catalog_enumeration: "COMPLETE";
    local_catalog_only: true;
    remote_data_execution: "BLOCKED_UNSEALED_CONTRACTS";
  };
  counts: typeof EXPECTED_COUNTS;
  access_type_counts: Record<BusanAccessCode, number>;
  access_checklist_status_counts: typeof ACCESS_CHECKLIST_COUNTS;
  remote_operation_contract_audit: typeof OPERATION_AUDIT & {
    blockers: string[];
  };
  operations: [];
  datasets: GeneratedBusanDataset[];
  generated_payload_sha256: string;
}

export interface GeneratedBusanRuntimeSeal {
  contract_version: "streamable-static-catalog-seal-v1";
  source_contract_version: "busan-catalog-source-contracts-v1";
  official_source_id: typeof SOURCE_ID;
  official_catalog_url: typeof OFFICIAL_CATALOG_URL;
  official_openapi_guide_url: typeof OFFICIAL_OPENAPI_GUIDE_URL;
  audit_generated_payload_sha256: string;
  provenance: BusanCatalogEvidence;
  coverage: GeneratedBusanCatalogBundle["coverage"];
  counts: typeof EXPECTED_COUNTS;
  access_type_counts: Record<BusanAccessCode, number>;
  access_checklist_status_counts: typeof ACCESS_CHECKLIST_COUNTS;
  remote_operation_contract_audit:
    GeneratedBusanCatalogBundle["remote_operation_contract_audit"];
  operations: [];
  runtime_policy: {
    local_catalog_only: true;
    network_access: false;
    remote_data_execution_supported: false;
    credential_material_accepted: false;
  };
  projection: {
    format: "JSONL";
    schema_version: "static-catalog-dataset-v1";
    relative_asset_path: "assets/catalogs/busan-data.jsonl";
    sha256: string;
    byte_length: number;
    line_count: number;
    dataset_count: number;
    access_unit_count: number;
    access_type_counts: Record<BusanAccessCode, number>;
    max_line_bytes: number;
  };
  generated_payload_sha256: string;
}

interface ExportRecord {
  checklist_status: ChecklistStatus;
  external_id: string;
  landing_url: string;
  payload: Record<string, unknown>;
  record_type:
    | "BUSAN_ACCESS_UNIT"
    | "BUSAN_CATALOG_DATASET"
    | "BUSAN_OPENAPI_OPERATION";
  title: string;
}

interface ParsedExport {
  access_unit_count: number;
  catalog_dataset_count: number;
  openapi_operation_count: number;
  records: ExportRecord[];
  source_id: typeof SOURCE_ID;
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

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  context: string,
): void {
  const actual = Object.keys(value).sort(compareStrings);
  const wanted = [...expected].sort(compareStrings);
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(
      `${context} keys changed: expected ${wanted.join(",")}, observed ${actual.join(",")}`,
    );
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

function nonnegativeInteger(value: unknown, context: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${context} must be a nonnegative safe integer`);
  }
  return value as number;
}

function stringArray(
  value: unknown,
  context: string,
  allowEmpty = true,
  allowDuplicates = false,
): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new Error(`${context} must be a${allowEmpty ? "" : " nonempty"} array`);
  }
  const result = value.map((item, index) =>
    requiredString(item, `${context}[${index}]`),
  );
  if (!allowDuplicates && new Set(result).size !== result.length) {
    throw new Error(`${context} contains duplicate values`);
  }
  return result;
}

function safeDatasetId(value: unknown, context: string): string {
  const text = requiredString(value, context);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(text)) {
    throw new Error(`${context} is not a safe Busan dataset identifier`);
  }
  return text;
}

function exactLandingUrl(value: unknown, datasetId: string, context: string): string {
  const text = requiredString(value, context);
  const url = new URL(text);
  if (
    url.origin !== OFFICIAL_ORIGIN ||
    url.pathname !== "/bdip/opendata/detail.do" ||
    url.searchParams.size !== 1 ||
    url.searchParams.get("publicdatapk") !== datasetId ||
    url.hash !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== ""
  ) {
    throw new Error(`${context} is outside the exact Busan catalog detail URL`);
  }
  return text;
}

function checklistStatus(value: unknown, context: string): ChecklistStatus {
  if (value !== "ACCESS_EVIDENCE_READY" && value !== "BLOCKED_AUTH") {
    throw new Error(`${context} has an unsupported checklist status`);
  }
  return value;
}

function parseRecord(value: unknown, index: number): ExportRecord {
  const context = `records[${index}]`;
  if (!isRecord(value)) throw new Error(`${context} must be an object`);
  exactKeys(
    value,
    [
      "checklist_status",
      "external_id",
      "landing_url",
      "payload",
      "record_type",
      "title",
    ],
    context,
  );
  if (
    value.record_type !== "BUSAN_ACCESS_UNIT" &&
    value.record_type !== "BUSAN_CATALOG_DATASET" &&
    value.record_type !== "BUSAN_OPENAPI_OPERATION"
  ) {
    throw new Error(`${context}.record_type changed`);
  }
  if (!isRecord(value.payload)) throw new Error(`${context}.payload must be an object`);
  return {
    checklist_status: checklistStatus(
      value.checklist_status,
      `${context}.checklist_status`,
    ),
    external_id: requiredString(value.external_id, `${context}.external_id`),
    landing_url: requiredString(value.landing_url, `${context}.landing_url`),
    payload: value.payload,
    record_type: value.record_type,
    title: requiredString(value.title, `${context}.title`),
  };
}

function parseExport(value: unknown): ParsedExport {
  if (!isRecord(value)) throw new Error("Busan source export must be an object");
  exactKeys(
    value,
    [
      "access_unit_count",
      "catalog_dataset_count",
      "openapi_operation_count",
      "records",
      "source_id",
    ],
    "Busan source export",
  );
  if (
    value.source_id !== SOURCE_ID ||
    value.catalog_dataset_count !== EXPECTED_COUNTS.datasets ||
    value.access_unit_count !== EXPECTED_COUNTS.access_units ||
    value.openapi_operation_count !== EXPECTED_COUNTS.source_operation_metadata_rows ||
    !Array.isArray(value.records) ||
    value.records.length !== EXPECTED_COUNTS.active_observations
  ) {
    throw new Error(
      "Busan source export header/count invariant changed; re-audit before regenerating",
    );
  }
  return {
    access_unit_count: value.access_unit_count,
    catalog_dataset_count: value.catalog_dataset_count,
    openapi_operation_count: value.openapi_operation_count,
    records: value.records.map(parseRecord),
    source_id: SOURCE_ID,
  };
}

function parseAlias(
  value: unknown,
  datasetId: string,
  context: string,
): GeneratedBusanDataGoKrAlias | null {
  if (value === null) {
    if (/^[0-9]+$/u.test(datasetId)) {
      throw new Error(`${context} is missing for numeric Busan ID ${datasetId}`);
    }
    return null;
  }
  if (!isRecord(value)) throw new Error(`${context} must be an object or null`);
  exactKeys(
    value,
    [
      "exact_inventory_aliases",
      "generic_catalog_url",
      "inferred_from_busan_publicdatapk",
      "public_data_id",
    ],
    context,
  );
  if (
    !/^[0-9]+$/u.test(datasetId) ||
    value.public_data_id !== datasetId ||
    value.inferred_from_busan_publicdatapk !== true ||
    value.generic_catalog_url !==
      `https://www.data.go.kr/data/${datasetId}/data.do` ||
    !Array.isArray(value.exact_inventory_aliases)
  ) {
    throw new Error(`${context} does not match numeric Busan ID ${datasetId}`);
  }
  const aliases = value.exact_inventory_aliases.map((item, index) => {
    const aliasContext = `${context}.exact_inventory_aliases[${index}]`;
    if (!isRecord(item)) throw new Error(`${aliasContext} must be an object`);
    exactKeys(
      item,
      ["external_id", "landing_url", "record_type", "source_id"],
      aliasContext,
    );
    if (
      (item.source_id !== "data-go-kr-live-catalog" &&
        item.source_id !== "data-go-kr-monthly-list") ||
      (item.record_type !== "API" &&
        item.record_type !== "FILE" &&
        item.record_type !== "STD") ||
      item.external_id !== datasetId
    ) {
      throw new Error(`${aliasContext} identity changed`);
    }
    const suffix =
      item.record_type === "API"
        ? "openapi.do"
        : item.record_type === "FILE"
          ? "fileData.do"
          : "standard.do";
    if (
      item.landing_url !==
      `https://www.data.go.kr/data/${datasetId}/${suffix}`
    ) {
      throw new Error(`${aliasContext}.landing_url changed`);
    }
    return {
      source_id: item.source_id,
      record_type: item.record_type,
      external_id: datasetId,
      landing_url: item.landing_url,
    } as GeneratedBusanExactAlias;
  });
  if (new Set(aliases.map((item) => item.source_id)).size !== aliases.length) {
    throw new Error(`${context} contains duplicate source aliases`);
  }
  return {
    public_data_id: datasetId,
    generic_catalog_url: value.generic_catalog_url,
    exact_inventory_aliases: aliases,
  };
}

function accessBlocker(type: BusanAccessType): GeneratedBusanAccessBlocker {
  const reason =
    type === "OPEN_API"
      ? "공식 operation 메타데이터는 열거됐지만 method·HTTPS endpoint·typed required parameters·auth injection·성공 fixture가 함께 봉인되지 않아 실제 API 호출을 노출하지 않습니다."
      : "공식 카탈로그의 접근유형 소속만 봉인됐고 원격 조회·다운로드 계약과 성공 fixture가 봉인되지 않아 실행을 노출하지 않습니다.";
  return {
    code: "REMOTE_ACCESS_CONTRACT_NOT_SEALED",
    reason,
  };
}

function validateEvidence(evidence: BusanCatalogEvidence): void {
  const expected: BusanCatalogEvidence = {
    run_id: EXPECTED_RUN_ID,
    epoch_id: "kr-public-data-2026-07-18",
    collector_version: "busan-catalog-access-operation-crawler-v1",
    parser_version: "busan-official-search-json-html-parser-v1",
    report_sha256: EXPECTED_REPORT_SHA256,
    source_export_gzip_sha256: EXPECTED_SOURCE_EXPORT_GZIP_SHA256,
    source_export_raw_sha256: EXPECTED_SOURCE_EXPORT_RAW_SHA256,
    source_export_compact_sha256: EXPECTED_SOURCE_EXPORT_COMPACT_SHA256,
    source_observation_aggregate_sha256:
      EXPECTED_SOURCE_OBSERVATION_AGGREGATE_SHA256,
    raw_artifact_aggregate_sha256:
      EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256,
    catalog_export_artifact_sha256:
      EXPECTED_CATALOG_EXPORT_ARTIFACT_SHA256,
  };
  if (JSON.stringify(evidence) !== JSON.stringify(expected)) {
    throw new Error("Busan exact evidence provenance changed; re-audit before exporting");
  }
}

export function expectedBusanCatalogEvidence(): BusanCatalogEvidence {
  return {
    run_id: EXPECTED_RUN_ID,
    epoch_id: "kr-public-data-2026-07-18",
    collector_version: "busan-catalog-access-operation-crawler-v1",
    parser_version: "busan-official-search-json-html-parser-v1",
    report_sha256: EXPECTED_REPORT_SHA256,
    source_export_gzip_sha256: EXPECTED_SOURCE_EXPORT_GZIP_SHA256,
    source_export_raw_sha256: EXPECTED_SOURCE_EXPORT_RAW_SHA256,
    source_export_compact_sha256: EXPECTED_SOURCE_EXPORT_COMPACT_SHA256,
    source_observation_aggregate_sha256:
      EXPECTED_SOURCE_OBSERVATION_AGGREGATE_SHA256,
    raw_artifact_aggregate_sha256:
      EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256,
    catalog_export_artifact_sha256:
      EXPECTED_CATALOG_EXPORT_ARTIFACT_SHA256,
  };
}

export function buildBusanCatalogSourceContracts(
  rawExport: unknown,
  evidence: BusanCatalogEvidence,
): GeneratedBusanCatalogBundle {
  validateEvidence(evidence);
  const source = parseExport(rawExport);
  const recordIds = new Set<string>();
  const datasets = new Map<string, ExportRecord>();
  const accessUnits = new Map<string, ExportRecord>();
  const operations = new Map<string, ExportRecord>();
  for (const record of source.records) {
    const identity = `${record.record_type}\0${record.external_id}`;
    if (recordIds.has(identity)) {
      throw new Error(`duplicate Busan record identity ${identity}`);
    }
    recordIds.add(identity);
    const target =
      record.record_type === "BUSAN_CATALOG_DATASET"
        ? datasets
        : record.record_type === "BUSAN_ACCESS_UNIT"
          ? accessUnits
          : operations;
    if (target.has(record.external_id)) {
      throw new Error(`duplicate Busan external_id ${record.external_id}`);
    }
    target.set(record.external_id, record);
  }
  if (
    datasets.size !== EXPECTED_COUNTS.datasets ||
    accessUnits.size !== EXPECTED_COUNTS.access_units ||
    operations.size !== EXPECTED_COUNTS.source_operation_metadata_rows
  ) {
    throw new Error("Busan unique record-type counts changed");
  }

  const accessByDataset = new Map<string, ExportRecord[]>();
  const operationByDataset = new Map<string, ExportRecord[]>();
  const operationByAccess = new Map<string, ExportRecord[]>();
  const accessTypeCounts = Object.fromEntries(
    ACCESS_CODES.map((code) => [code, 0]),
  ) as Record<BusanAccessCode, number>;
  const checklistCounts = { ACCESS_EVIDENCE_READY: 0, BLOCKED_AUTH: 0 };

  for (const access of accessUnits.values()) {
    const context = access.external_id;
    exactKeys(
      access.payload,
      [
        "access_code",
        "access_type",
        "authentication_environment_variable",
        "authentication_required",
        "busan_publicdatapk",
        "data_go_kr_alias",
        "hierarchy_level",
        "official_landing_reported_count",
        "openapi_operation_external_ids",
        "parent_dataset_external_id",
      ],
      `${context}.payload`,
    );
    const datasetId = safeDatasetId(
      access.payload.busan_publicdatapk,
      `${context}.busan_publicdatapk`,
    );
    const code = access.payload.access_code;
    if (typeof code !== "string" || !ACCESS_CODES.includes(code as BusanAccessCode)) {
      throw new Error(`${context}.access_code changed`);
    }
    const typedCode = code as BusanAccessCode;
    const type = BUSAN_ACCESS_TYPES[typedCode];
    const parentId = `dataset:${datasetId}`;
    if (
      access.external_id !== `access:${datasetId}:${typedCode}` ||
      access.payload.parent_dataset_external_id !== parentId ||
      access.payload.access_type !== type ||
      access.payload.hierarchy_level !== "ACCESS_UNIT" ||
      access.payload.official_landing_reported_count !== ACCESS_COUNTS[typedCode] ||
      !datasets.has(parentId)
    ) {
      throw new Error(`${context} access identity/parent/type invariant changed`);
    }
    exactLandingUrl(access.landing_url, datasetId, `${context}.landing_url`);
    if (access.checklist_status === "BLOCKED_AUTH" && typedCode !== "A") {
      throw new Error(`${context} non-OpenAPI access unexpectedly BLOCKED_AUTH`);
    }
    if (
      (access.checklist_status === "BLOCKED_AUTH" &&
        (access.payload.authentication_required !== true ||
          access.payload.authentication_environment_variable !==
            "DATA_GO_KR_SERVICE_KEY")) ||
      (access.checklist_status === "ACCESS_EVIDENCE_READY" &&
        (access.payload.authentication_required !== false ||
          access.payload.authentication_environment_variable !== null))
    ) {
      throw new Error(`${context} access authentication evidence changed`);
    }
    stringArray(
      access.payload.openapi_operation_external_ids,
      `${context}.openapi_operation_external_ids`,
    );
    accessTypeCounts[typedCode] += 1;
    checklistCounts[access.checklist_status] += 1;
    const children = accessByDataset.get(parentId) ?? [];
    children.push(access);
    accessByDataset.set(parentId, children);
  }
  if (
    JSON.stringify(accessTypeCounts) !== JSON.stringify(ACCESS_COUNTS) ||
    JSON.stringify(checklistCounts) !== JSON.stringify(ACCESS_CHECKLIST_COUNTS)
  ) {
    throw new Error("Busan access type/checklist counts changed");
  }

  const operationAudit = {
    source_metadata_rows: 0,
    open_api_call_rows: 0,
    link_backed_rows: 0,
    authentication_required_rows: 0,
    keyless_rows: 0,
    https_effective_url_rows: 0,
    http_effective_url_rows: 0,
    method_evidenced_rows: 0,
    request_name_description_count_mismatch_rows: 0,
    authenticated_success_fixture_rows: 0,
    exposed_operations: 0,
  };
  for (const operation of operations.values()) {
    const context = operation.external_id;
    exactKeys(
      operation.payload,
      [
        "api_type",
        "authentication_environment_variable",
        "authentication_required",
        "busan_publicdatapk",
        "created_at",
        "data_format",
        "data_go_kr_alias",
        "department_name",
        "effective_access_kind",
        "effective_access_url",
        "guide_url",
        "hierarchy_level",
        "link_url",
        "list_title",
        "metadata_url",
        "modified_at",
        "operation_id",
        "operation_key",
        "operation_name",
        "operation_name_official",
        "operation_name_source",
        "operation_sequence",
        "operation_url",
        "organization_code",
        "organization_name",
        "parent_access_external_id",
        "parent_dataset_external_id",
        "request_parameter_descriptions",
        "request_parameter_names",
        "response_parameter_descriptions",
        "response_parameter_names",
      ],
      `${context}.payload`,
    );
    const datasetId = safeDatasetId(
      operation.payload.busan_publicdatapk,
      `${context}.busan_publicdatapk`,
    );
    const parentDatasetId = `dataset:${datasetId}`;
    const parentAccessId = `access:${datasetId}:A`;
    if (
      operation.payload.parent_dataset_external_id !== parentDatasetId ||
      operation.payload.parent_access_external_id !== parentAccessId ||
      operation.payload.hierarchy_level !== "OPENAPI_OPERATION" ||
      !datasets.has(parentDatasetId) ||
      !accessUnits.has(parentAccessId)
    ) {
      throw new Error(`${context} operation parent invariant changed`);
    }
    exactLandingUrl(operation.landing_url, datasetId, `${context}.landing_url`);
    requiredString(operation.payload.operation_id, `${context}.operation_id`);
    requiredString(operation.payload.operation_key, `${context}.operation_key`);
    requiredString(operation.payload.operation_name, `${context}.operation_name`);
    const effectiveKind = operation.payload.effective_access_kind;
    if (effectiveKind !== "OPEN_API_CALL" && effectiveKind !== "LINK") {
      throw new Error(`${context}.effective_access_kind changed`);
    }
    const effectiveUrl = new URL(
      requiredString(
        operation.payload.effective_access_url,
        `${context}.effective_access_url`,
      ),
    );
    if (effectiveUrl.protocol === "https:") {
      operationAudit.https_effective_url_rows += 1;
    } else if (effectiveUrl.protocol === "http:") {
      operationAudit.http_effective_url_rows += 1;
    } else {
      throw new Error(`${context}.effective_access_url uses an unsupported scheme`);
    }
    const requestNames = stringArray(
      operation.payload.request_parameter_names,
      `${context}.request_parameter_names`,
    );
    const requestDescriptions = stringArray(
      operation.payload.request_parameter_descriptions,
      `${context}.request_parameter_descriptions`,
      true,
      true,
    );
    stringArray(
      operation.payload.response_parameter_names,
      `${context}.response_parameter_names`,
    );
    stringArray(
      operation.payload.response_parameter_descriptions,
      `${context}.response_parameter_descriptions`,
      true,
      true,
    );
    if (requestNames.length !== requestDescriptions.length) {
      operationAudit.request_name_description_count_mismatch_rows += 1;
    }
    const authRequired = operation.payload.authentication_required;
    if (authRequired === true) {
      operationAudit.authentication_required_rows += 1;
      if (
        operation.payload.authentication_environment_variable !==
          "DATA_GO_KR_SERVICE_KEY" ||
        operation.checklist_status !== "BLOCKED_AUTH"
      ) {
        throw new Error(`${context} authenticated operation evidence changed`);
      }
    } else if (authRequired === false) {
      operationAudit.keyless_rows += 1;
      if (
        operation.payload.authentication_environment_variable !== null ||
        operation.checklist_status !== "ACCESS_EVIDENCE_READY"
      ) {
        throw new Error(`${context} keyless operation evidence changed`);
      }
    } else {
      throw new Error(`${context}.authentication_required changed`);
    }
    operationAudit.source_metadata_rows += 1;
    operationAudit[effectiveKind === "LINK" ? "link_backed_rows" : "open_api_call_rows"] += 1;
    const datasetChildren = operationByDataset.get(parentDatasetId) ?? [];
    datasetChildren.push(operation);
    operationByDataset.set(parentDatasetId, datasetChildren);
    const accessChildren = operationByAccess.get(parentAccessId) ?? [];
    accessChildren.push(operation);
    operationByAccess.set(parentAccessId, accessChildren);
  }
  if (JSON.stringify(operationAudit) !== JSON.stringify(OPERATION_AUDIT)) {
    throw new Error(
      `Busan remote operation evidence changed: ${JSON.stringify(operationAudit)}`,
    );
  }

  let numericDatasetIds = 0;
  let numericIdsWithExactAlias = 0;
  const generatedDatasets: GeneratedBusanDataset[] = [];
  for (const dataset of datasets.values()) {
    const context = dataset.external_id;
    exactKeys(
      dataset.payload,
      [
        "access_codes",
        "access_types",
        "busan_publicdatapk",
        "classification_code",
        "data_go_kr_alias",
        "download_count",
        "hierarchy_level",
        "keywords",
        "modified_at",
        "openapi_operation_external_ids",
        "portal_api_type",
        "provider_code",
        "registered_at",
        "view_count",
        "volatile_search_rowid_persisted",
      ],
      `${context}.payload`,
    );
    const datasetId = safeDatasetId(
      dataset.payload.busan_publicdatapk,
      `${context}.busan_publicdatapk`,
    );
    if (
      dataset.external_id !== `dataset:${datasetId}` ||
      dataset.payload.hierarchy_level !== "DATASET" ||
      dataset.payload.volatile_search_rowid_persisted !== false ||
      dataset.checklist_status !== "ACCESS_EVIDENCE_READY"
    ) {
      throw new Error(`${context} dataset identity invariant changed`);
    }
    const landingUrl = exactLandingUrl(
      dataset.landing_url,
      datasetId,
      `${context}.landing_url`,
    );
    const codes = stringArray(
      dataset.payload.access_codes,
      `${context}.access_codes`,
      false,
    );
    const types = stringArray(
      dataset.payload.access_types,
      `${context}.access_types`,
      false,
    );
    if (
      codes.length !== types.length ||
      codes.some(
        (code, index) =>
          !ACCESS_CODES.includes(code as BusanAccessCode) ||
          BUSAN_ACCESS_TYPES[code as BusanAccessCode] !== types[index],
      )
    ) {
      throw new Error(`${context} access code/type projection changed`);
    }
    const children = [...(accessByDataset.get(context) ?? [])].sort(
      (left, right) =>
        ACCESS_CODES.indexOf(left.payload.access_code as BusanAccessCode) -
        ACCESS_CODES.indexOf(right.payload.access_code as BusanAccessCode),
    );
    const childCodes = children.map((child) => child.payload.access_code as string);
    const expectedCodes = [...codes].sort(
      (left, right) =>
        ACCESS_CODES.indexOf(left as BusanAccessCode) -
        ACCESS_CODES.indexOf(right as BusanAccessCode),
    );
    if (JSON.stringify(childCodes) !== JSON.stringify(expectedCodes)) {
      throw new Error(`${context} exact dataset/access relationship changed`);
    }
    const operationIds = stringArray(
      dataset.payload.openapi_operation_external_ids,
      `${context}.openapi_operation_external_ids`,
    );
    const observedOperationIds = (operationByDataset.get(context) ?? []).map(
      (operation) => operation.external_id,
    );
    if (
      JSON.stringify([...operationIds].sort(compareStrings)) !==
      JSON.stringify([...observedOperationIds].sort(compareStrings))
    ) {
      throw new Error(`${context} operation metadata relationship changed`);
    }
    const alias = parseAlias(
      dataset.payload.data_go_kr_alias,
      datasetId,
      `${context}.data_go_kr_alias`,
    );
    if (/^[0-9]+$/u.test(datasetId)) {
      numericDatasetIds += 1;
      if ((alias?.exact_inventory_aliases.length ?? 0) > 0) {
        numericIdsWithExactAlias += 1;
      }
    }
    for (const child of children) {
      if (
        JSON.stringify(child.payload.data_go_kr_alias) !==
        JSON.stringify(dataset.payload.data_go_kr_alias)
      ) {
        throw new Error(`${child.external_id} alias differs from parent dataset`);
      }
      const childOperationIds = stringArray(
        child.payload.openapi_operation_external_ids,
        `${child.external_id}.openapi_operation_external_ids`,
      );
      const expectedChildOperations = (
        operationByAccess.get(child.external_id) ?? []
      ).map((operation) => operation.external_id);
      if (
        JSON.stringify([...childOperationIds].sort(compareStrings)) !==
        JSON.stringify([...expectedChildOperations].sort(compareStrings))
      ) {
        throw new Error(`${child.external_id} operation relationship changed`);
      }
    }
    generatedDatasets.push({
      dataset_id: datasetId,
      source_external_id: context,
      title: dataset.title,
      landing_url: landingUrl,
      classification_code: requiredString(
        dataset.payload.classification_code,
        `${context}.classification_code`,
      ),
      provider_code: requiredString(
        dataset.payload.provider_code,
        `${context}.provider_code`,
      ),
      keywords: requiredString(dataset.payload.keywords, `${context}.keywords`),
      registered_at: requiredString(
        dataset.payload.registered_at,
        `${context}.registered_at`,
      ),
      modified_at: nullableString(
        dataset.payload.modified_at,
        `${context}.modified_at`,
      ),
      download_count: nonnegativeInteger(
        dataset.payload.download_count,
        `${context}.download_count`,
      ),
      view_count: nonnegativeInteger(
        dataset.payload.view_count,
        `${context}.view_count`,
      ),
      data_go_kr_alias: alias,
      access_units: children.map((access) => {
        const code = access.payload.access_code as BusanAccessCode;
        return {
          access_id: access.external_id,
          access_code: code,
          access_type: BUSAN_ACCESS_TYPES[code],
          title: access.title,
          landing_url: access.landing_url,
          checklist_status: access.checklist_status,
          source_operation_metadata_count: (
            operationByAccess.get(access.external_id) ?? []
          ).length,
          callable: false,
          blocker: accessBlocker(BUSAN_ACCESS_TYPES[code]),
        };
      }),
    });
  }
  if (
    numericDatasetIds !== EXPECTED_COUNTS.numeric_dataset_ids ||
    numericIdsWithExactAlias !==
      EXPECTED_COUNTS.numeric_ids_with_exact_data_go_kr_alias
  ) {
    throw new Error("Busan numeric/data.go.kr alias counts changed");
  }

  const recordIdentitySha = sha256(
    JSON.stringify(
      source.records.map((record) => [record.record_type, record.external_id]),
    ),
  );
  const datasetAccessRelationSha = sha256(
    JSON.stringify(
      source.records
        .filter((record) => record.record_type === "BUSAN_ACCESS_UNIT")
        .map((record) => [
          record.external_id,
          record.payload.parent_dataset_external_id,
          record.payload.access_code,
        ]),
    ),
  );
  const operationRelationSha = sha256(
    JSON.stringify(
      source.records
        .filter((record) => record.record_type === "BUSAN_OPENAPI_OPERATION")
        .map((record) => [
          record.external_id,
          record.payload.parent_dataset_external_id,
          record.payload.parent_access_external_id,
        ]),
    ),
  );
  if (
    recordIdentitySha !== EXPECTED_RECORD_IDENTITY_SHA256 ||
    datasetAccessRelationSha !== EXPECTED_DATASET_ACCESS_RELATION_SHA256 ||
    operationRelationSha !== EXPECTED_OPERATION_RELATION_SHA256 ||
    sha256(JSON.stringify(rawExport)) !== EXPECTED_SOURCE_EXPORT_COMPACT_SHA256
  ) {
    throw new Error("Busan exact source identities/relationships/payload changed");
  }

  generatedDatasets.sort((left, right) =>
    compareStrings(left.dataset_id, right.dataset_id),
  );
  const payload = {
    contract_version: "busan-catalog-source-contracts-v1" as const,
    official_source_id: SOURCE_ID,
    official_catalog_url: OFFICIAL_CATALOG_URL,
    official_openapi_guide_url: OFFICIAL_OPENAPI_GUIDE_URL,
    provenance: evidence,
    coverage: {
      catalog_enumeration: "COMPLETE" as const,
      local_catalog_only: true as const,
      remote_data_execution: "BLOCKED_UNSEALED_CONTRACTS" as const,
    },
    counts: EXPECTED_COUNTS,
    access_type_counts: ACCESS_COUNTS,
    access_checklist_status_counts: ACCESS_CHECKLIST_COUNTS,
    remote_operation_contract_audit: {
      ...OPERATION_AUDIT,
      blockers: [
        "HTTP_METHOD_NOT_EVIDENCED_FOR_423_ROWS",
        "NON_HTTPS_EFFECTIVE_URLS:11",
        "REQUEST_PARAMETER_NAME_DESCRIPTION_COUNT_MISMATCH:68",
        "AUTHENTICATED_SUCCESS_NOT_SEALED",
      ],
    },
    operations: [] as [],
    datasets: generatedDatasets,
  };
  return {
    ...payload,
    generated_payload_sha256: sha256(JSON.stringify(payload)),
  };
}

export function projectBusanRuntimeDataset(
  dataset: GeneratedBusanDataset,
): RuntimeBusanDataset {
  return {
    schema_version: "static-catalog-dataset-v1",
    dataset_id: dataset.dataset_id,
    source_external_id: dataset.source_external_id,
    title: dataset.title,
    landing_url: dataset.landing_url,
    classification_code: dataset.classification_code,
    provider_code: dataset.provider_code,
    keywords: dataset.keywords,
    registered_at: dataset.registered_at,
    modified_at: dataset.modified_at,
    download_count: dataset.download_count,
    view_count: dataset.view_count,
    data_go_kr_alias: dataset.data_go_kr_alias,
    access_units: dataset.access_units.map((access) => ({
      access_id: access.access_id,
      access_code: access.access_code,
      access_type: access.access_type,
      title: access.title,
      landing_url: access.landing_url,
      checklist_status: access.checklist_status,
      source_operation_metadata_count: access.source_operation_metadata_count,
      callable: false,
      operation_id: null,
    })),
  };
}

export function buildBusanRuntimeArtifacts(
  bundle: GeneratedBusanCatalogBundle,
): {
  jsonl_bytes: Buffer;
  seal: GeneratedBusanRuntimeSeal;
} {
  const rows = bundle.datasets.map((dataset) =>
    JSON.stringify(projectBusanRuntimeDataset(dataset)),
  );
  if (rows.length !== EXPECTED_COUNTS.datasets) {
    throw new Error("Busan runtime projection dataset count changed");
  }
  const jsonlBytes = Buffer.from(`${rows.join("\n")}\n`, "utf8");
  const maxLineBytes = rows.reduce(
    (maximum, row) => Math.max(maximum, Buffer.byteLength(row, "utf8")),
    0,
  );
  const payload = {
    contract_version: "streamable-static-catalog-seal-v1" as const,
    source_contract_version: bundle.contract_version,
    official_source_id: bundle.official_source_id,
    official_catalog_url: bundle.official_catalog_url,
    official_openapi_guide_url: bundle.official_openapi_guide_url,
    audit_generated_payload_sha256: bundle.generated_payload_sha256,
    provenance: bundle.provenance,
    coverage: bundle.coverage,
    counts: bundle.counts,
    access_type_counts: bundle.access_type_counts,
    access_checklist_status_counts: bundle.access_checklist_status_counts,
    remote_operation_contract_audit: bundle.remote_operation_contract_audit,
    operations: [] as [],
    runtime_policy: {
      local_catalog_only: true as const,
      network_access: false as const,
      remote_data_execution_supported: false as const,
      credential_material_accepted: false as const,
    },
    projection: {
      format: "JSONL" as const,
      schema_version: "static-catalog-dataset-v1" as const,
      relative_asset_path: "assets/catalogs/busan-data.jsonl" as const,
      sha256: sha256(jsonlBytes),
      byte_length: jsonlBytes.byteLength,
      line_count: rows.length,
      dataset_count: bundle.counts.datasets,
      access_unit_count: bundle.counts.access_units,
      access_type_counts: bundle.access_type_counts,
      max_line_bytes: maxLineBytes,
    },
  };
  return {
    jsonl_bytes: jsonlBytes,
    seal: {
      ...payload,
      generated_payload_sha256: sha256(JSON.stringify(payload)),
    },
  };
}

function validateReport(reportPath: string): BusanCatalogEvidence {
  const bytes = readFileSync(reportPath);
  if (sha256(bytes) !== EXPECTED_REPORT_SHA256) {
    throw new Error("Busan sealed report SHA-256 changed");
  }
  let report: unknown;
  try {
    report = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error("Busan sealed report is not valid UTF-8 JSON", { cause: error });
  }
  if (!isRecord(report)) throw new Error("Busan sealed report must be an object");
  const caps = report.configured_caps;
  const audit = report.catalog_audit;
  const openapi = report.openapi;
  const recordCounts = report.record_type_counts;
  const exportCatalog = report.export_catalog;
  if (
    report.run_id !== EXPECTED_RUN_ID ||
    report.source_id !== SOURCE_ID ||
    report.epoch_id !== "kr-public-data-2026-07-18" ||
    report.status !== "PARTIAL" ||
    report.catalog_enumeration_complete !== true ||
    report.openapi_metadata_enumeration_complete !== true ||
    report.enumeration_complete_despite_auth !== true ||
    report.authenticated_live_verification_complete !== false ||
    report.new_count !== 0 ||
    report.changed_count !== 0 ||
    report.missing_count !== 0 ||
    report.raw_artifact_count !== EXPECTED_COUNTS.raw_artifacts ||
    report.raw_artifact_aggregate_sha256 !==
      EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256 ||
    report.stable_export_path !==
      "inventory/exports/busan-data-access-units.json.gz" ||
    !isRecord(caps) ||
    caps.explicit_cap_configured !== false ||
    caps.max_datasets !== null ||
    caps.max_openapi_datasets !== null ||
    caps.max_pages !== null ||
    !isRecord(audit) ||
    audit.reconciled !== true ||
    audit.pagedUniqueIds !== EXPECTED_COUNTS.datasets ||
    audit.exportUniqueIds !== EXPECTED_COUNTS.datasets ||
    !Array.isArray(audit.pagedDuplicateIds) ||
    audit.pagedDuplicateIds.length !== 0 ||
    !Array.isArray(audit.exportDuplicateIds) ||
    audit.exportDuplicateIds.length !== 0 ||
    !Array.isArray(audit.pagedOnlyIds) ||
    audit.pagedOnlyIds.length !== 0 ||
    !Array.isArray(audit.exportOnlyIds) ||
    audit.exportOnlyIds.length !== 0 ||
    !Array.isArray(audit.manifestMismatches) ||
    audit.manifestMismatches.length !== 0 ||
    !isRecord(recordCounts) ||
    recordCounts.BUSAN_CATALOG_DATASET !== EXPECTED_COUNTS.datasets ||
    recordCounts.BUSAN_ACCESS_UNIT !== EXPECTED_COUNTS.access_units ||
    recordCounts.BUSAN_OPENAPI_OPERATION !==
      EXPECTED_COUNTS.source_operation_metadata_rows ||
    !isRecord(exportCatalog) ||
    exportCatalog.artifact_sha256 !==
      EXPECTED_CATALOG_EXPORT_ARTIFACT_SHA256 ||
    exportCatalog.parsed_rows !== EXPECTED_COUNTS.datasets ||
    exportCatalog.selected_rows !== EXPECTED_COUNTS.datasets ||
    !isRecord(openapi) ||
    openapi.dataset_count !== 331 ||
    openapi.metadata_dataset_count !== 331 ||
    openapi.operation_count !== OPERATION_AUDIT.source_metadata_rows ||
    openapi.authentication_required_operation_count !==
      OPERATION_AUDIT.authentication_required_rows ||
    openapi.keyless_operation_count !== OPERATION_AUDIT.keyless_rows ||
    openapi.link_backed_operation_count !== OPERATION_AUDIT.link_backed_rows ||
    openapi.invalid_effective_access_url_count !== 0 ||
    !Array.isArray(openapi.live_verifications) ||
    openapi.live_verifications.length !== 0 ||
    JSON.stringify(report.partial_reasons) !==
      JSON.stringify(["BLOCKED_AUTH_DATA_GO_KR_SERVICE_KEY"])
  ) {
    throw new Error("Busan sealed report invariants changed");
  }
  return expectedBusanCatalogEvidence();
}

function validateDatabase(databasePath: string): void {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const run = database
      .prepare(
        `SELECT run_id, epoch_id, mode, collector_version, parser_version,
                status, reported_total, fetched_count, unique_count,
                new_count, changed_count, missing_count, fatal_error_count,
                artifact_sha256
           FROM crawl_run
          WHERE source_id = ?
          ORDER BY started_at DESC
          LIMIT 1`,
      )
      .get(SOURCE_ID) as Record<string, unknown> | undefined;
    if (
      !run ||
      run.run_id !== EXPECTED_RUN_ID ||
      run.epoch_id !== "kr-public-data-2026-07-18" ||
      run.mode !== "FULL" ||
      run.collector_version !== "busan-catalog-access-operation-crawler-v1" ||
      run.parser_version !== "busan-official-search-json-html-parser-v1" ||
      run.status !== "PARTIAL" ||
      run.reported_total !== EXPECTED_COUNTS.datasets ||
      run.fetched_count !== 43_186 ||
      run.unique_count !== EXPECTED_COUNTS.active_observations ||
      run.new_count !== 0 ||
      run.changed_count !== 0 ||
      run.missing_count !== 0 ||
      run.fatal_error_count !== 0 ||
      run.artifact_sha256 !== EXPECTED_RAW_ARTIFACT_AGGREGATE_SHA256
    ) {
      throw new Error("Busan latest crawl_run evidence changed");
    }
    const counts = database
      .prepare(
        `SELECT record_type, COUNT(*) AS total_count,
                SUM(active_in_source) AS active_count,
                COUNT(DISTINCT external_id) AS distinct_ids,
                MIN(last_run_id) AS min_last_run_id,
                MAX(last_run_id) AS max_last_run_id
           FROM source_observation
          WHERE source_id = ?
          GROUP BY record_type
          ORDER BY record_type`,
      )
      .all(SOURCE_ID) as unknown as Array<Record<string, unknown>>;
    const expectedCounts = {
      BUSAN_ACCESS_UNIT: EXPECTED_COUNTS.access_units,
      BUSAN_CATALOG_DATASET: EXPECTED_COUNTS.datasets,
      BUSAN_OPENAPI_OPERATION: EXPECTED_COUNTS.source_operation_metadata_rows,
    } as const;
    if (counts.length !== 3) throw new Error("Busan DB record types changed");
    for (const row of counts) {
      const expected = expectedCounts[row.record_type as keyof typeof expectedCounts];
      if (
        expected === undefined ||
        row.total_count !== expected ||
        row.active_count !== expected ||
        row.distinct_ids !== expected ||
        row.min_last_run_id !== EXPECTED_RUN_ID ||
        row.max_last_run_id !== EXPECTED_RUN_ID
      ) {
        throw new Error(`Busan DB record-type invariant changed: ${row.record_type}`);
      }
    }
    const hash = createHash("sha256").update("[");
    let count = 0;
    let previous = "";
    for (const rawRow of database
      .prepare(
        `SELECT record_type, external_id, payload_sha256
           FROM source_observation
          WHERE source_id = ? AND active_in_source = 1
          ORDER BY record_type, external_id`,
      )
      .iterate(SOURCE_ID)) {
      const row = rawRow as {
        record_type: string;
        external_id: string;
        payload_sha256: string;
      };
      if (!/^[a-f0-9]{64}$/u.test(row.payload_sha256)) {
        throw new Error(`Busan DB payload hash malformed: ${row.external_id}`);
      }
      const identity = `${row.record_type}\0${row.external_id}`;
      if (count > 0 && identity <= previous) {
        throw new Error(`Busan DB observation order/identity collision: ${identity}`);
      }
      hash.update(count === 0 ? "" : ",").update(JSON.stringify(row));
      count += 1;
      previous = identity;
    }
    const aggregate = hash.update("]").digest("hex");
    if (
      count !== EXPECTED_COUNTS.active_observations ||
      aggregate !== EXPECTED_SOURCE_OBSERVATION_AGGREGATE_SHA256
    ) {
      throw new Error(`Busan DB source-observation aggregate changed: ${aggregate}`);
    }
    const rawArtifactCount = Number(
      (
        database
          .prepare(
            `SELECT COUNT(*) AS count
               FROM raw_artifact_occurrence
              WHERE source_id = ? AND run_id = ?`,
          )
          .get(SOURCE_ID, EXPECTED_RUN_ID) as { count: number }
      ).count,
    );
    if (rawArtifactCount !== EXPECTED_COUNTS.raw_artifacts) {
      throw new Error(`Busan raw artifact occurrence count changed: ${rawArtifactCount}`);
    }
  } finally {
    database.close();
  }
}

function atomicWrite(path: string, value: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, value);
    renameSync(tempPath, path);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Preserve the original write/rename error.
    }
    throw error;
  }
}

function atomicWriteJson(path: string, value: unknown): void {
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function generateBusanCatalogSourceContracts(options: {
  inputPath?: string;
  reportPath?: string;
  databasePath?: string;
  outputPath?: string;
  runtimeSealPath?: string;
  runtimeAssetPath?: string;
} = {}): {
  output_path: string;
  runtime_seal_path: string;
  runtime_asset_path: string;
  generated_payload_sha256: string;
  runtime_seal_payload_sha256: string;
  runtime_asset_sha256: string;
  runtime_asset_byte_length: number;
  runtime_asset_max_line_bytes: number;
  dataset_count: number;
  access_unit_count: number;
  exposed_operation_count: 0;
} {
  const inputPath = resolve(options.inputPath ?? DEFAULT_INPUT_PATH);
  const reportPath = resolve(options.reportPath ?? DEFAULT_REPORT_PATH);
  const databasePath = resolve(options.databasePath ?? defaultDatabasePath);
  const outputPath = resolve(options.outputPath ?? DEFAULT_OUTPUT_PATH);
  const runtimeSealPath = resolve(
    options.runtimeSealPath ?? DEFAULT_RUNTIME_SEAL_PATH,
  );
  const runtimeAssetPath = resolve(
    options.runtimeAssetPath ?? DEFAULT_RUNTIME_ASSET_PATH,
  );
  const evidence = validateReport(reportPath);
  validateDatabase(databasePath);
  const gzipBytes = readFileSync(inputPath);
  if (sha256(gzipBytes) !== EXPECTED_SOURCE_EXPORT_GZIP_SHA256) {
    throw new Error("Busan stable source export gzip SHA-256 changed");
  }
  let rawBytes: Buffer;
  try {
    rawBytes = gunzipSync(gzipBytes);
  } catch (error) {
    throw new Error("Busan stable source export is not valid gzip", { cause: error });
  }
  if (sha256(rawBytes) !== EXPECTED_SOURCE_EXPORT_RAW_SHA256) {
    throw new Error("Busan stable source export raw SHA-256 changed");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch (error) {
    throw new Error("Busan stable source export is not valid UTF-8 JSON", {
      cause: error,
    });
  }
  const bundle = buildBusanCatalogSourceContracts(parsed, evidence);
  const runtime = buildBusanRuntimeArtifacts(bundle);
  atomicWriteJson(outputPath, bundle);
  atomicWrite(runtimeAssetPath, runtime.jsonl_bytes);
  atomicWriteJson(runtimeSealPath, runtime.seal);
  return {
    output_path: outputPath,
    runtime_seal_path: runtimeSealPath,
    runtime_asset_path: runtimeAssetPath,
    generated_payload_sha256: bundle.generated_payload_sha256,
    runtime_seal_payload_sha256: runtime.seal.generated_payload_sha256,
    runtime_asset_sha256: runtime.seal.projection.sha256,
    runtime_asset_byte_length: runtime.seal.projection.byte_length,
    runtime_asset_max_line_bytes: runtime.seal.projection.max_line_bytes,
    dataset_count: bundle.counts.datasets,
    access_unit_count: bundle.counts.access_units,
    exposed_operation_count: 0,
  };
}

function main(): void {
  const result = generateBusanCatalogSourceContracts({
    inputPath: process.env.BUSAN_CATALOG_SOURCE_EXPORT_INPUT?.trim() || undefined,
    reportPath: process.env.BUSAN_CATALOG_SOURCE_REPORT_INPUT?.trim() || undefined,
    databasePath: process.env.BUSAN_CATALOG_SOURCE_DATABASE?.trim() || undefined,
    outputPath: process.env.BUSAN_CATALOG_SOURCE_CONTRACT_OUTPUT?.trim() || undefined,
    runtimeSealPath:
      process.env.BUSAN_CATALOG_RUNTIME_SEAL_OUTPUT?.trim() || undefined,
    runtimeAssetPath:
      process.env.BUSAN_CATALOG_RUNTIME_ASSET_OUTPUT?.trim() || undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main();
}
