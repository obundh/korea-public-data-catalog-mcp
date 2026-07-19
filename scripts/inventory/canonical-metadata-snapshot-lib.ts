import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SNAPSHOT_VERSION = "canonical-metadata-snapshot-v1";

export type CanonicalRecordKind =
  | "access_unit"
  | "dataset"
  | "non_data"
  | "operation"
  | "relation";

const RECORD_KIND_ORDER: readonly CanonicalRecordKind[] = [
  "access_unit",
  "dataset",
  "non_data",
  "operation",
  "relation",
];

export interface CanonicalObservationProjectionRow {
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
  first_seen_at: string;
  last_seen_at: string;
  first_run_id: string;
  last_run_id: string;
  checklist_status: string | null;
  official_owner: string;
  source_base_url: string;
}

type ObservationRow = CanonicalObservationProjectionRow;

interface ProjectionSpec {
  kind: CanonicalRecordKind;
  role?: string;
  accessType?: string | null;
  identityKey?: string;
  logicalDatasetIdentityKey?: string | null;
  parentExternalId?: string | null;
  parentSourceId?: string | null;
  status?: "ACTIVE" | "BLOCKED" | "EXCLUDED";
  exclusionReason?: string | null;
}

export interface CanonicalMetadataRecord {
  schema_version: typeof SNAPSHOT_VERSION;
  canonical_record_id: string;
  record_kind: CanonicalRecordKind;
  identity_key: string;
  logical_dataset_identity_key: string | null;
  source: {
    source_id: string;
    external_id: string;
    record_type: string;
  };
  title: string;
  description: string;
  provider: { code: string | null; name: string | null };
  official_landing_url: string | null;
  classification: string | null;
  access_type: string | null;
  status: "ACTIVE" | "BLOCKED" | "EXCLUDED";
  exclusion_reason: string | null;
  parent: {
    source_id: string;
    external_id: string;
  } | null;
  metadata: {
    formats: string[];
    update_cycle: string | null;
    temporal_coverage: string | null;
    geographic_coverage: string | null;
    license: string | null;
    authentication_required: boolean | null;
    authentication_environment_variable: string | null;
  };
  field_evidence: {
    names: string[];
    evidence_paths: string[];
    authoritative: boolean;
  };
  join_key_evidence: Array<{
    key: string;
    basis: "EXPLICIT_PARENT_REFERENCE" | "EXPLICIT_FIELD_NAME_CANDIDATE";
    evidence_path: string;
    confidence: "EXACT" | "CANDIDATE";
  }>;
  aliases: Array<{
    identity_key: string;
    source_id: string;
    external_id: string;
    record_type: string;
    match_basis: string;
    exact: boolean;
  }>;
  blockers: string[];
  provenance: {
    observation_id: string;
    payload_sha256: string;
    first_run_id: string;
    last_run_id: string;
    first_seen_at: string;
    last_seen_at: string;
    source_modified_at: string | null;
    checklist_status: string | null;
    source_official_owner: string;
    source_base_url: string;
    projection_rule_version: typeof SNAPSHOT_VERSION;
  };
}

export interface CanonicalSnapshotManifest {
  snapshot_version: typeof SNAPSHOT_VERSION;
  epoch_id: string;
  cutoff_at: string;
  raw_observation_count: number;
  emitted_record_count: number;
  record_kind_counts: Record<CanonicalRecordKind, number>;
  source_counts: Record<string, number>;
  source_record_type_counts: Record<string, number>;
  data_access_unit_count_before_dedup: number;
  data_access_unit_count_after_dedup: number;
  logical_dataset_count_before_dedup: number;
  logical_dataset_count_after_dedup: number;
  alias_collapsed_count: number;
  blocker_count: number;
  metadata_gap_record_count: number;
  unsupported_record_types: string[];
  jsonl_byte_length: number;
  content_sha256: string;
  summary_sha256: string;
}

export interface ExportCanonicalSnapshotOptions {
  databasePath: string;
  outputJsonlPath: string;
  manifestPath: string;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function atPath(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

function firstString(value: unknown, paths: readonly (readonly string[])[]): string | null {
  for (const path of paths) {
    const found = asString(atPath(value, path));
    if (found !== null) return found;
  }
  return null;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(asString)
    .filter((item): item is string => item !== null)
    .sort(compareText);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort(compareText)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function component(value: string): string {
  return encodeURIComponent(value).replaceAll("!", "%21");
}

function recordId(row: ObservationRow, spec: ProjectionSpec): string {
  const pieces = [spec.kind, row.source_id, row.record_type, row.external_id];
  if (spec.role) pieces.push(spec.role);
  return pieces.map(component).join("!");
}

function sourceIdentity(row: ObservationRow, spec: ProjectionSpec): string {
  return `${spec.kind}:${row.source_id}:${row.record_type}:${row.external_id}${spec.role ? `:${spec.role}` : ""}`;
}

function dataGoIdentity(recordType: string, externalId: string): string | null {
  const normalized = recordType === "DATA_GO_KR_METADATA_API"
    ? "API"
    : recordType === "DATA_GO_KR_METADATA_FILE"
      ? "FILE"
      : recordType;
  if (!new Set(["API", "FILE", "STD", "LINKED"]).has(normalized)) return null;
  return `data-go-kr:${normalized}:${externalId.replace(/^(api|file):/, "")}`;
}

function parentFromPayload(payload: JsonObject): {
  sourceId: string | null;
  externalId: string | null;
} {
  return {
    sourceId: firstString(payload, [["parent_source_id"]]),
    externalId: firstString(payload, [
      ["parent_dataset_external_id"],
      ["parent_external_id"],
      ["parent_table_external_id"],
      ["parent_distribution_external_id"],
      ["parent_operation_external_id"],
    ]),
  };
}

function logicalIdentityForParent(
  row: ObservationRow,
  payload: JsonObject,
): string | null {
  const parent = parentFromPayload(payload);
  if (parent.externalId) {
    const sourceId = parent.sourceId ?? row.source_id;
    if (
      sourceId === "data-go-kr-metadata-list" &&
      parent.externalId.startsWith("api:")
    ) {
      return `data-go-kr:API:${parent.externalId.slice(4)}`;
    }
    return `logical:${sourceId}:${parent.externalId}`;
  }
  return null;
}

function aliasesFromPayload(payload: JsonObject): CanonicalMetadataRecord["aliases"] {
  const candidates: unknown[] = [];
  for (const path of [
    ["data_go_aliases"],
    ["data_go_kr_alias", "exact_inventory_aliases"],
  ] as const) {
    const value = atPath(payload, path);
    if (Array.isArray(value)) candidates.push(...value);
  }
  const aliases: CanonicalMetadataRecord["aliases"] = [];
  for (const value of candidates) {
    if (!isObject(value)) continue;
    const sourceId = asString(value.source_id);
    const externalId = asString(value.external_id);
    const recordType = asString(value.record_type);
    if (!sourceId || !externalId || !recordType) continue;
    const matchBasis = asString(value.match_basis) ?? "EXACT_INVENTORY_ALIAS";
    const exact =
      matchBasis === "EXACT_INVENTORY_ALIAS" ||
      matchBasis === "EXACT_IDENTIFIER" ||
      matchBasis === "PUBLIC_DATA_ID";
    aliases.push({
      identity_key:
        dataGoIdentity(recordType, externalId) ??
        `source:${sourceId}:${recordType}:${externalId}`,
      source_id: sourceId,
      external_id: externalId,
      record_type: recordType,
      match_basis: matchBasis,
      exact,
    });
  }
  aliases.sort((left, right) =>
    compareText(
      `${left.source_id}\0${left.record_type}\0${left.external_id}`,
      `${right.source_id}\0${right.record_type}\0${right.external_id}`,
    ),
  );
  return aliases;
}

function namesFromArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (item.trim()) names.push(item.trim());
      continue;
    }
    if (!isObject(item)) continue;
    const name = firstString(item, [
      ["name"], ["key"], ["colId"], ["colCd"], ["SaveName"],
      ["srcColId"], ["koreanName"], ["Header"],
    ]);
    if (name) names.push(name);
  }
  return names;
}

const FIELD_PATHS: readonly (readonly string[])[] = [
  ["request_fields"],
  ["response_fields"],
  ["request_parameter_names"],
  ["response_parameter_names"],
  ["detail", "fields"],
  ["metadata", "variables"],
  ["metadata", "columns"],
  ["metadata", "filters"],
  ["metadata", "data", "items"],
  ["metadata", "data", "xaxes"],
  ["metadata", "data", "yaxes"],
  ["metadata", "data", "filters"],
];

function fieldEvidence(payload: JsonObject): CanonicalMetadataRecord["field_evidence"] {
  const names = new Set<string>();
  const evidencePaths: string[] = [];
  for (const path of FIELD_PATHS) {
    const found = namesFromArray(atPath(payload, path));
    if (found.length === 0) continue;
    evidencePaths.push(`payload.${path.join(".")}`);
    for (const name of found) names.add(name);
  }
  const schemaSegments = stringArray(payload.comma_segments_best_effort);
  if (schemaSegments.length > 0) {
    evidencePaths.push("payload.comma_segments_best_effort");
    for (const name of schemaSegments) names.add(name);
  }
  return {
    names: [...names].sort(compareText),
    evidence_paths: evidencePaths.sort(compareText),
    authoritative:
      schemaSegments.length === 0 || payload.comma_segmentation_is_authoritative === true,
  };
}

function joinKeyEvidence(
  payload: JsonObject,
  fields: CanonicalMetadataRecord["field_evidence"],
): CanonicalMetadataRecord["join_key_evidence"] {
  const result: CanonicalMetadataRecord["join_key_evidence"] = [];
  const parent = parentFromPayload(payload);
  if (parent.externalId) {
    result.push({
      key: parent.externalId,
      basis: "EXPLICIT_PARENT_REFERENCE",
      evidence_path: parent.sourceId
        ? "payload.parent_source_id + payload parent external ID"
        : "payload parent external ID",
      confidence: "EXACT",
    });
  }
  const candidatePattern = /(id|key|code|코드|키|식별|관리번호|행정동|법정동|시군|주소|좌표|위도|경도)/i;
  for (const name of fields.names) {
    if (!candidatePattern.test(name)) continue;
    result.push({
      key: name,
      basis: "EXPLICIT_FIELD_NAME_CANDIDATE",
      evidence_path: fields.evidence_paths.join(" | "),
      confidence: "CANDIDATE",
    });
  }
  return result;
}

function catalogDatasetAndAccess(
  row: ObservationRow,
  accessType: string,
  identity: string,
): ProjectionSpec[] {
  return [
    {
      kind: "dataset",
      role: "catalog-dataset",
      identityKey: `logical:${identity}`,
      logicalDatasetIdentityKey: `logical:${identity}`,
      accessType,
    },
    {
      kind: "access_unit",
      role: "catalog-access",
      identityKey: `access:${identity}`,
      logicalDatasetIdentityKey: `logical:${identity}`,
      accessType,
    },
  ];
}

function specsFor(row: ObservationRow, payload: JsonObject): ProjectionSpec[] {
  const key = `${row.source_id}\0${row.record_type}`;
  const dataGo = dataGoIdentity(row.record_type, row.external_id);
  if (
    ["data-go-kr-live-catalog", "data-go-kr-monthly-list", "data-go-kr-search-api"]
      .includes(row.source_id) && dataGo
  ) {
    return catalogDatasetAndAccess(row, row.record_type, dataGo);
  }
  if (
    row.source_id === "data-go-kr-metadata-list" &&
    ["DATA_GO_KR_METADATA_API", "DATA_GO_KR_METADATA_FILE"].includes(row.record_type) &&
    dataGo
  ) {
    const accessType = row.record_type.endsWith("_API") ? "API" : "FILE";
    return catalogDatasetAndAccess(row, accessType, dataGo);
  }

  switch (key) {
    case "ai-hub\0AIHUB_DATASET":
    case "ai-hub\0AIHUB_DATA_PACKAGE":
    case "ai-hub\0AIHUB_EXTERNAL_DATASET":
    case "busan-data\0BUSAN_CATALOG_DATASET":
    case "data-one-window\0ONE_WINDOW_DATASET":
    case "gyeonggi-data-dream\0GYEONGGI_DATASET":
    case "kosis\0KOSIS_STATISTICAL_TABLE":
    case "law-openapi\0LAW_DATASET":
    case "open-dart\0DART_DATASET":
    case "seoul-open-data\0DATASET":
    case "vworld\0VWORLD_DOWNLOAD_DATASET": {
      const identity = `logical:${row.source_id}:${row.external_id}`;
      const result: ProjectionSpec[] = [{
        kind: "dataset",
        identityKey: identity,
        logicalDatasetIdentityKey: identity,
      }];
      if (["data-one-window", "kosis"].includes(row.source_id)) {
        result.push({
          kind: "access_unit",
          role: "catalog-access",
          identityKey: `access:${row.source_id}:${row.external_id}`,
          logicalDatasetIdentityKey: identity,
          accessType: firstString(payload, [["format", "product_type"]]) ?? "CATALOG",
        });
      }
      return result;
    }
    case "ecos\0ECOS_STATISTICAL_TABLE": {
      if (payload.searchable === true) {
        const identity = `logical:ecos:${row.external_id}`;
        return [{ kind: "dataset", identityKey: identity, logicalDatasetIdentityKey: identity }];
      }
      return [{ kind: "non_data", status: "EXCLUDED", exclusionReason: "CATALOG_CLASSIFICATION_NODE" }];
    }
    case "ai-hub\0AIHUB_DATASET_FILE":
    case "ai-hub\0AIHUB_PACKAGE_FILE":
    case "busan-data\0BUSAN_ACCESS_UNIT":
    case "data-go-kr-api-contracts\0DATA_GO_KR_API_LINK":
    case "gyeonggi-data-dream\0GYEONGGI_DISTRIBUTION_API":
    case "gyeonggi-data-dream\0GYEONGGI_DISTRIBUTION_CHART":
    case "gyeonggi-data-dream\0GYEONGGI_DISTRIBUTION_FILE":
    case "gyeonggi-data-dream\0GYEONGGI_DISTRIBUTION_LINK":
    case "gyeonggi-data-dream\0GYEONGGI_DISTRIBUTION_MAP":
    case "gyeonggi-data-dream\0GYEONGGI_DISTRIBUTION_MULTIMEDIA":
    case "gyeonggi-data-dream\0GYEONGGI_DISTRIBUTION_SHEET":
    case "gyeonggi-data-dream\0GYEONGGI_FILE_ASSET":
    case "gyeonggi-data-dream\0GYEONGGI_LINK_TARGET":
    case "open-dart\0DART_DISTRIBUTION":
    case "seoul-open-data\0CHART":
    case "seoul-open-data\0FILE":
    case "seoul-open-data\0LINK":
    case "seoul-open-data\0LOD":
    case "seoul-open-data\0MAP":
    case "seoul-open-data\0OPEN_API":
    case "seoul-open-data\0SHEET":
    case "vworld\0VWORLD_2D_DATA_SERVICE":
    case "vworld\0VWORLD_DOWNLOAD_LAYER":
    case "vworld\0VWORLD_DOWNLOAD_RESOURCE":
    case "vworld\0VWORLD_WMS_WFS_LAYER": {
      const accessType = firstString(payload, [
        ["access_type"], ["listing_type"], ["resource_kind"], ["format", "product_type"],
      ]) ?? row.record_type;
      let identity = `access:${row.source_id}:${row.record_type}:${row.external_id}`;
      const aliases = aliasesFromPayload(payload).filter((alias) => alias.exact);
      const matchingAlias = aliases.find((alias) =>
        accessType.includes(alias.record_type) || alias.record_type.includes(accessType),
      );
      if (matchingAlias) identity = `access:${matchingAlias.identity_key}`;
      const logical = logicalIdentityForParent(row, payload) ??
        (row.source_id === "seoul-open-data"
          ? `logical:seoul-open-data:${row.external_id}`
          : null);
      return [{ kind: "access_unit", accessType, identityKey: identity, logicalDatasetIdentityKey: logical }];
    }
    case "localdata\0API":
    case "localdata\0FILE": {
      const publicDataId = firstString(payload, [["public_data_id"]]) ?? row.external_id;
      const accessType = firstString(payload, [["access_type"]]) ?? row.record_type;
      const logicalKey = firstString(payload, [["logical_service_key"]]);
      return [{
        kind: "access_unit",
        accessType,
        identityKey: `access:data-go-kr:${accessType}:${publicDataId}`,
        logicalDatasetIdentityKey: logicalKey ? `logical:localdata:${logicalKey}` : null,
      }];
    }
    case "data-go-kr-metadata-list\0DATA_GO_KR_METADATA_STD_MEMBER":
    case "data-go-kr-standard-members\0STD_MEMBER": {
      const listKey = firstString(payload, [["list_key"], ["standard_data_id"]]);
      const providerCode = firstString(payload, [["provider_code"]]) ?? row.provider_code;
      const logical = listKey ? `logical:data-go-kr:STD:${listKey}` : null;
      const accessIdentity = listKey
        ? `access:data-go-kr:STD_MEMBER:${listKey}:${providerCode || row.external_id}`
        : sourceIdentity(row, { kind: "access_unit" });
      return [
        { kind: "access_unit", accessType: "STANDARD_MEMBER_FILE", identityKey: accessIdentity, logicalDatasetIdentityKey: logical },
        { kind: "relation", role: "provider-membership", identityKey: `relation:${accessIdentity}`, logicalDatasetIdentityKey: logical },
      ];
    }
    case "gyeonggi-data-dream\0GYEONGGI_CITY_DATASET_ASSOCIATION":
    case "gyeonggi-data-dream\0GYEONGGI_PROVIDER_DATASET_ASSOCIATION":
    case "kma-api-hub\0KMA_API_OPERATION_PLACEMENT":
    case "ecos\0ECOS_STATISTICAL_ITEM":
      return [{ kind: "relation", logicalDatasetIdentityKey: logicalIdentityForParent(row, payload) }];
    case "ai-hub\0AIHUB_API_OPERATION":
    case "busan-data\0BUSAN_OPENAPI_OPERATION":
    case "data-go-kr-api-contracts\0DATA_GO_KR_API_OPERATION":
    case "ecos\0ECOS_STATISTIC_SEARCH_OPERATION":
    case "law-openapi\0LAW_OPEN_API_OPERATION":
    case "kma-api-hub\0KMA_API_OPERATION":
    case "open-dart\0DART_API_OPERATION":
    case "vworld\0VWORLD_API_VARIANT":
    case "vworld\0VWORLD_CATALOG_OPERATION":
    case "vworld\0VWORLD_NATIONAL_KEY_API":
      return [{ kind: "operation", logicalDatasetIdentityKey: logicalIdentityForParent(row, payload) }];
    case "data-go-kr-api-contracts\0DATA_GO_KR_API_CONTRACT_BLOCKER":
    case "data-go-kr-metadata-list\0DATA_GO_KR_METADATA_QUARANTINE":
      return [{ kind: "non_data", status: "BLOCKED", exclusionReason: firstString(payload, [["reason"]]) ?? "UPSTREAM_METADATA_BLOCKER" }];
    case "data-go-kr-api-contracts\0DATA_GO_KR_API_CONTRACT":
    case "data-go-kr-metadata-list\0DATA_GO_KR_API_REQUEST_SCHEMA":
    case "data-go-kr-metadata-list\0DATA_GO_KR_API_RESPONSE_SCHEMA":
    case "gyeonggi-data-dream\0GYEONGGI_PROVIDER":
    case "kma-api-hub\0KMA_API_CATEGORY":
    case "kma-api-hub\0KMA_API_GROUP":
    case "law-openapi\0LAW_DATA_RECORD":
    case "vworld\0VWORLD_API_FAMILY":
    case "vworld\0VWORLD_DOWNLOAD_CLASS":
      return [{
        kind: "non_data",
        status: "EXCLUDED",
        exclusionReason:
          row.record_type === "LAW_DATA_RECORD"
            ? "DATA_BODY_SAMPLE_NOT_METADATA_ACCESS_UNIT"
            : "SUPPORTING_METADATA_NOT_DATA_ACCESS_UNIT",
      }];
    default:
      return [];
  }
}

function metadataFromPayload(payload: JsonObject): CanonicalMetadataRecord["metadata"] {
  const formats = new Set<string>();
  for (const path of [
    ["formats"], ["format"], ["data_format"], ["normalized_format"],
    ["output_format"], ["file", "file_extension"], ["file_extension"],
    ["metadata", "format"], ["확장자(데이터포맷)"],
  ] as const) {
    const value = atPath(payload, path);
    if (Array.isArray(value)) {
      for (const item of stringArray(value)) formats.add(item);
    } else {
      const item = asString(value);
      if (item) formats.add(item);
    }
  }
  const authRequiredValue = atPath(payload, ["authentication_required"]);
  const authRequired = typeof authRequiredValue === "boolean"
    ? authRequiredValue
    : isObject(payload.authentication) && typeof payload.authentication.required === "boolean"
      ? payload.authentication.required
      : firstString(payload, [["credential_env_var"], ["authentication_environment_variable"]])
        ? true
        : null;
  return {
    formats: [...formats].sort(compareText),
    update_cycle: firstString(payload, [["update_cycle"], ["metadata", "update_cycle"], ["업데이트 주기"], ["주기"]]),
    temporal_coverage: firstString(payload, [["시간범위"], ["temporal_coverage"]]),
    geographic_coverage: firstString(payload, [["공간범위"], ["geographic_coverage"]]),
    license: firstString(payload, [["이용허락범위"], ["license"]]),
    authentication_required: authRequired,
    authentication_environment_variable: firstString(payload, [
      ["authentication_environment_variable"], ["credential_env_var"],
      ["authentication", "environmentVariable"], ["authentication", "variables", "0"],
    ]),
  };
}

function toRecord(row: ObservationRow, payload: JsonObject, spec: ProjectionSpec): CanonicalMetadataRecord {
  const fields = fieldEvidence(payload);
  const aliases = aliasesFromPayload(payload);
  const parent = parentFromPayload(payload);
  const landing = row.landing_url.trim() || firstString(payload, [
    ["landing_url"], ["detail_url"], ["metadata_url"], ["목록 URL"],
    ["catalog", "landingUrl"],
  ]);
  const identity = spec.identityKey ?? sourceIdentity(row, spec);
  const status = spec.status ?? "ACTIVE";
  const blockers: string[] = [];
  if (["dataset", "access_unit"].includes(spec.kind)) {
    if (!landing) blockers.push("OFFICIAL_LANDING_URL_MISSING");
    if (!row.provider_name.trim() && !row.official_owner.trim()) blockers.push("PROVIDER_MISSING");
    if (fields.names.length === 0) blockers.push("FIELD_SCHEMA_NOT_ENUMERATED");
    if (joinKeyEvidence(payload, fields).length === 0) blockers.push("JOIN_KEY_NOT_VERIFIED");
  }
  if (status === "BLOCKED") blockers.push("SOURCE_RECORD_BLOCKED");
  return {
    schema_version: SNAPSHOT_VERSION,
    canonical_record_id: recordId(row, spec),
    record_kind: spec.kind,
    identity_key: identity,
    logical_dataset_identity_key: spec.logicalDatasetIdentityKey ??
      (spec.kind === "dataset" ? identity : logicalIdentityForParent(row, payload)),
    source: {
      source_id: row.source_id,
      external_id: row.external_id,
      record_type: row.record_type,
    },
    title: row.title,
    description: row.description,
    provider: {
      code: row.provider_code.trim() || firstString(payload, [["provider_code"]]),
      name: row.provider_name.trim() || firstString(payload, [["provider_name"]]) || row.official_owner.trim() || null,
    },
    official_landing_url: landing,
    classification: row.classification.trim() || null,
    access_type: spec.accessType ?? null,
    status,
    exclusion_reason: spec.exclusionReason ?? null,
    parent: (spec.parentExternalId ?? parent.externalId)
      ? {
          source_id: spec.parentSourceId ?? parent.sourceId ?? row.source_id,
          external_id: spec.parentExternalId ?? parent.externalId ?? "",
        }
      : null,
    metadata: metadataFromPayload(payload),
    field_evidence: fields,
    join_key_evidence: joinKeyEvidence(payload, fields),
    aliases,
    blockers: [...new Set(blockers)].sort(compareText),
    provenance: {
      observation_id: row.observation_id,
      payload_sha256: row.payload_sha256,
      first_run_id: row.first_run_id,
      last_run_id: row.last_run_id,
      first_seen_at: row.first_seen_at,
      last_seen_at: row.last_seen_at,
      source_modified_at: row.source_modified_at,
      checklist_status: row.checklist_status,
      source_official_owner: row.official_owner,
      source_base_url: row.source_base_url,
      projection_rule_version: SNAPSHOT_VERSION,
    },
  };
}

export function canonicalMetadataRecordsForObservation(
  database: DatabaseSync,
  observationId: string,
): CanonicalMetadataRecord[] {
  const row = database.prepare(
    `SELECT o.observation_id, o.source_id, o.external_id, o.record_type,
            o.title, o.description, o.classification, o.provider_code,
            o.provider_name, o.landing_url, o.source_modified_at,
            o.payload_json, o.payload_sha256, o.first_seen_at, o.last_seen_at,
            o.first_run_id, o.last_run_id, c.status AS checklist_status,
            r.official_owner, r.base_url AS source_base_url
     FROM source_observation o
     JOIN source_registry r ON r.source_id = o.source_id
     LEFT JOIN mcp_checklist c ON c.observation_id = o.observation_id
     WHERE o.observation_id = ? AND o.active_in_source = 1`,
  ).get(observationId) as unknown as ObservationRow | undefined;
  if (row === undefined) return [];
  let payload: JsonObject;
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    payload = isObject(parsed) ? parsed : {};
  } catch {
    payload = {};
  }
  return specsFor(row, payload)
    .map((spec) => toRecord(row, payload, spec))
    .sort((left, right) => compareText(left.canonical_record_id, right.canonical_record_id));
}

function derivedLocaldataDatasets(database: DatabaseSync): CanonicalMetadataRecord[] {
  const rows = database.prepare(
    `SELECT MIN(o.observation_id) AS observation_id,
            'localdata' AS source_id,
            json_extract(o.payload_json, '$.logical_service_key') AS external_id,
            'DERIVED_LOGICAL_DATASET' AS record_type,
            MIN(json_extract(o.payload_json, '$.logical_service_name')) AS title,
            MIN(o.description) AS description,
            MIN(o.classification) AS classification,
            MIN(o.provider_code) AS provider_code,
            MIN(o.provider_name) AS provider_name,
            MIN(o.landing_url) AS landing_url,
            MAX(o.source_modified_at) AS source_modified_at,
            MIN(o.payload_json) AS payload_json,
            MIN(o.payload_sha256) AS payload_sha256,
            MIN(o.first_seen_at) AS first_seen_at,
            MAX(o.last_seen_at) AS last_seen_at,
            MIN(o.first_run_id) AS first_run_id,
            MAX(o.last_run_id) AS last_run_id,
            MIN(c.status) AS checklist_status,
            MIN(r.official_owner) AS official_owner,
            MIN(r.base_url) AS source_base_url
     FROM source_observation o
     JOIN source_registry r ON r.source_id = o.source_id
     LEFT JOIN mcp_checklist c ON c.observation_id = o.observation_id
     WHERE o.source_id = 'localdata' AND o.active_in_source = 1
       AND o.record_type IN ('API', 'FILE')
       AND json_extract(o.payload_json, '$.logical_service_key') IS NOT NULL
     GROUP BY json_extract(o.payload_json, '$.logical_service_key')
     ORDER BY external_id`,
  ).all() as unknown as ObservationRow[];
  return rows.map((row) => {
    const payload = JSON.parse(row.payload_json) as JsonObject;
    const identity = `logical:localdata:${row.external_id}`;
    return toRecord(row, payload, {
      kind: "dataset",
      role: "derived-logical-dataset",
      identityKey: identity,
      logicalDatasetIdentityKey: identity,
    });
  }).sort((left, right) => compareText(left.canonical_record_id, right.canonical_record_id));
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function zeroKindCounts(): Record<CanonicalRecordKind, number> {
  return { access_unit: 0, dataset: 0, non_data: 0, operation: 0, relation: 0 };
}

export async function exportCanonicalMetadataSnapshot(
  options: ExportCanonicalSnapshotOptions,
): Promise<CanonicalSnapshotManifest> {
  const databasePath = resolve(options.databasePath);
  const outputPath = resolve(options.outputJsonlPath);
  const manifestPath = resolve(options.manifestPath);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  database.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 30000;");
  database.function(
    "canonical_component",
    { deterministic: true, directOnly: true },
    (value: unknown) => component(value === null ? "" : String(value)),
  );
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "canonical-metadata-"));
  const kindPaths = new Map<CanonicalRecordKind, string>();
  const kindDescriptors = new Map<CanonicalRecordKind, number>();
  const kindBuffers = new Map<CanonicalRecordKind, string>();
  const recordKindCounts = zeroKindCounts();
  const sourceCounts: Record<string, number> = {};
  const sourceRecordTypeCounts: Record<string, number> = {};
  const accessIdentities = new Set<string>();
  const datasetIdentities = new Set<string>();
  let accessBefore = 0;
  let datasetBefore = 0;
  let blockerCount = 0;
  let metadataGapRecordCount = 0;
  let emitted = 0;
  let rawObservationCount = 0;
  const unsupported = new Set<string>();

  try {
    const epoch = database.prepare(
      `SELECT epoch_id, cutoff_at FROM census_epoch
       ORDER BY created_at DESC, epoch_id DESC LIMIT 1`,
    ).get() as unknown as { epoch_id: string; cutoff_at: string } | undefined;
    if (!epoch) throw new Error("census_epoch is empty");

    rawObservationCount = (database.prepare(
      `SELECT COUNT(*) AS count FROM source_observation WHERE active_in_source = 1`,
    ).get() as unknown as { count: number }).count;

    for (const kind of RECORD_KIND_ORDER) {
      const path = join(temporaryDirectory, `${kind}.jsonl`);
      kindPaths.set(kind, path);
      kindDescriptors.set(kind, openSync(path, "w"));
      kindBuffers.set(kind, "");
    }

    const seenIds = new Set<string>();
    const emit = (record: CanonicalMetadataRecord): void => {
      if (seenIds.has(record.canonical_record_id)) {
        throw new Error(`duplicate canonical_record_id: ${record.canonical_record_id}`);
      }
      seenIds.add(record.canonical_record_id);
      const descriptor = kindDescriptors.get(record.record_kind);
      if (descriptor === undefined) throw new Error(`missing descriptor for ${record.record_kind}`);
      const buffered = `${kindBuffers.get(record.record_kind) ?? ""}${canonicalJson(record)}\n`;
      if (buffered.length >= 1024 * 1024) {
        writeSync(descriptor, buffered, undefined, "utf8");
        kindBuffers.set(record.record_kind, "");
      } else {
        kindBuffers.set(record.record_kind, buffered);
      }
      emitted += 1;
      recordKindCounts[record.record_kind] += 1;
      sourceCounts[record.source.source_id] = (sourceCounts[record.source.source_id] ?? 0) + 1;
      const sourceTypeKey = `${record.source.source_id}:${record.source.record_type}`;
      sourceRecordTypeCounts[sourceTypeKey] = (sourceRecordTypeCounts[sourceTypeKey] ?? 0) + 1;
      if (record.record_kind === "access_unit") {
        accessBefore += 1;
        accessIdentities.add(record.identity_key);
      }
      if (record.record_kind === "dataset") {
        datasetBefore += 1;
        datasetIdentities.add(record.identity_key);
      }
      if (record.status === "BLOCKED") blockerCount += 1;
      if (record.blockers.length > 0) metadataGapRecordCount += 1;
    };

    const localdataDatasets = derivedLocaldataDatasets(database);
    let localdataDatasetsEmitted = false;
    const emitLocaldataDatasets = (): void => {
      if (localdataDatasetsEmitted) return;
      for (const record of localdataDatasets) emit(record);
      localdataDatasetsEmitted = true;
    };
    const rows = database.prepare(
      `SELECT o.observation_id, o.source_id, o.external_id, o.record_type,
              o.title, o.description, o.classification, o.provider_code,
              o.provider_name, o.landing_url, o.source_modified_at,
              o.payload_json, o.payload_sha256, o.first_seen_at, o.last_seen_at,
              o.first_run_id, o.last_run_id, c.status AS checklist_status,
              r.official_owner, r.base_url AS source_base_url
       FROM source_observation o
       JOIN source_registry r ON r.source_id = o.source_id
       LEFT JOIN mcp_checklist c ON c.observation_id = o.observation_id
       WHERE o.active_in_source = 1
       ORDER BY canonical_component(o.source_id),
                canonical_component(o.record_type),
                canonical_component(o.external_id)`,
    ).iterate() as Iterable<ObservationRow>;
    for (const row of rows) {
      if (!localdataDatasetsEmitted && compareText(row.source_id, "localdata") > 0) {
        emitLocaldataDatasets();
      }
      let payload: JsonObject;
      try {
        const parsed = JSON.parse(row.payload_json) as unknown;
        payload = isObject(parsed) ? parsed : {};
      } catch {
        payload = {};
      }
      const specs = specsFor(row, payload);
      if (specs.length === 0) {
        unsupported.add(`${row.source_id}:${row.record_type}`);
        continue;
      }
      for (const spec of specs) emit(toRecord(row, payload, spec));
    }
    emitLocaldataDatasets();
    for (const kind of RECORD_KIND_ORDER) {
      const descriptor = kindDescriptors.get(kind);
      if (descriptor === undefined) continue;
      const buffered = kindBuffers.get(kind) ?? "";
      if (buffered) writeSync(descriptor, buffered, undefined, "utf8");
      closeSync(descriptor);
    }
    kindDescriptors.clear();

    mkdirSync(dirname(outputPath), { recursive: true });
    const outputDescriptor = openSync(outputPath, "w");
    for (const kind of RECORD_KIND_ORDER) {
      const path = kindPaths.get(kind);
      if (!path) throw new Error(`missing temporary output for ${kind}`);
      const inputDescriptor = openSync(path, "r");
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        while (true) {
          const bytesRead = readSync(inputDescriptor, buffer, 0, buffer.length, null);
          if (bytesRead === 0) break;
          writeSync(outputDescriptor, buffer, 0, bytesRead);
        }
      } finally {
        closeSync(inputDescriptor);
      }
    }
    closeSync(outputDescriptor);

    const summary = {
      snapshot_version: SNAPSHOT_VERSION,
      epoch_id: epoch.epoch_id,
      cutoff_at: epoch.cutoff_at,
      raw_observation_count: rawObservationCount,
      emitted_record_count: emitted,
      record_kind_counts: recordKindCounts,
      source_counts: Object.fromEntries(Object.entries(sourceCounts).sort(([a], [b]) => compareText(a, b))),
      source_record_type_counts: Object.fromEntries(Object.entries(sourceRecordTypeCounts).sort(([a], [b]) => compareText(a, b))),
      data_access_unit_count_before_dedup: accessBefore,
      data_access_unit_count_after_dedup: accessIdentities.size,
      logical_dataset_count_before_dedup: datasetBefore,
      logical_dataset_count_after_dedup: datasetIdentities.size,
      alias_collapsed_count:
        accessBefore - accessIdentities.size + datasetBefore - datasetIdentities.size,
      blocker_count: blockerCount,
      metadata_gap_record_count: metadataGapRecordCount,
      unsupported_record_types: [...unsupported].sort(compareText),
    } as const;
    const manifest: CanonicalSnapshotManifest = {
      ...summary,
      jsonl_byte_length: statSync(outputPath).size,
      content_sha256: await sha256File(outputPath),
      summary_sha256: createHash("sha256").update(canonicalJson(summary)).digest("hex"),
    };
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, `${canonicalJson(manifest)}\n`, "utf8");
    return manifest;
  } finally {
    for (const descriptor of kindDescriptors.values()) closeSync(descriptor);
    database.close();
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
