import { SourceMcpError } from "../error.js";
import {
  seoulOpenDataAccessTypes,
  seoulOpenDataBlockerCodes,
  seoulOpenDataManifest,
  seoulOpenDataRuntimeSeal,
  type SeoulOpenDataAccessType,
  type SeoulOpenDataAccessUnit,
  type SeoulOpenDataAlias,
  type SeoulOpenDataDataset,
} from "../manifests/seoul-open-data.js";
import { scanSealedJsonl } from "../streaming-jsonl.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  SearchDatasetsInput,
  SourceAdapter,
  SourceRuntimeContext,
} from "../types.js";

const CATALOG_ASSET_URL = new URL(
  "../assets/catalogs/seoul-open-data.jsonl",
  import.meta.url,
);

function asJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactPortalUrl(value: string, datasetId: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === "data.seoul.go.kr" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.pathname.startsWith(`/dataList/${datasetId}/`)
  );
}

function exactDataGoAlias(alias: unknown): alias is SeoulOpenDataAlias {
  if (
    !isRecord(alias) ||
    typeof alias.source_id !== "string" ||
    typeof alias.external_id !== "string" ||
    typeof alias.record_type !== "string" ||
    typeof alias.landing_url !== "string"
  ) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(alias.landing_url);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === "www.data.go.kr" &&
    url.port === "" &&
    url.username === "" &&
    url.password === ""
  );
}

interface CatalogScanState {
  previous_dataset_id: string;
  dataset_count: number;
  access_unit_count: number;
  access_type_counts: Record<SeoulOpenDataAccessType, number>;
}

function freshScanState(): CatalogScanState {
  return {
    previous_dataset_id: "",
    dataset_count: 0,
    access_unit_count: 0,
    access_type_counts: Object.fromEntries(
      seoulOpenDataAccessTypes.map((type) => [type, 0]),
    ) as Record<SeoulOpenDataAccessType, number>,
  };
}

function invalidRecord(line: number, message: string): never {
  throw new SourceMcpError(
    "UPSTREAM_RESPONSE_INVALID",
    `Seoul static catalog line ${line + 1} is invalid: ${message}`,
  );
}

function validatedAccessUnit(
  value: unknown,
  datasetId: string,
  previousType: string,
  line: number,
): SeoulOpenDataAccessUnit {
  if (!isRecord(value)) invalidRecord(line, "access unit is not an object");
  const accessType = value.access_type;
  if (
    typeof accessType !== "string" ||
    !seoulOpenDataAccessTypes.includes(
      accessType as SeoulOpenDataAccessType,
    ) ||
    accessType <= previousType ||
    value.access_id !== `${datasetId}:${accessType}` ||
    value.parent_dataset_id !== datasetId ||
    typeof value.landing_url !== "string" ||
    !exactPortalUrl(value.landing_url, datasetId) ||
    !(
      value.source_modified_at === null ||
      typeof value.source_modified_at === "string"
    ) ||
    typeof value.payload_sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(value.payload_sha256) ||
    !(
      value.seoul_catalog_id === null ||
      typeof value.seoul_catalog_id === "string"
    ) ||
    !(value.portal_label === null || typeof value.portal_label === "string") ||
    !(
      value.portal_tab_code === null ||
      typeof value.portal_tab_code === "string"
    ) ||
    !(value.update_cycle === null || typeof value.update_cycle === "string") ||
    typeof value.delivery_mode !== "string" ||
    typeof value.realtime !== "boolean" ||
    value.upstream_authentication_required !== (accessType === "OPEN_API") ||
    typeof value.official_catalog_metadata_observed !== "boolean" ||
    value.callable !== false ||
    value.operation_id !== null ||
    value.runtime_policy_ref !== "runtime_policy"
  ) {
    invalidRecord(line, `access invariant failed for ${datasetId}:${String(accessType)}`);
  }
  return value as unknown as SeoulOpenDataAccessUnit;
}

function validatedDataset(
  value: unknown,
  line: number,
  state: CatalogScanState,
): SeoulOpenDataDataset {
  if (!isRecord(value)) invalidRecord(line, "dataset is not an object");
  const datasetId = value.dataset_id;
  if (
    typeof datasetId !== "string" ||
    !/^[A-Za-z0-9._-]{1,64}$/u.test(datasetId) ||
    datasetId <= state.previous_dataset_id ||
    typeof value.title !== "string" ||
    value.title.trim() === "" ||
    typeof value.description !== "string" ||
    typeof value.classification !== "string" ||
    typeof value.provider_name !== "string" ||
    typeof value.landing_url !== "string" ||
    !exactPortalUrl(value.landing_url, datasetId) ||
    !(
      value.source_modified_at === null ||
      typeof value.source_modified_at === "string"
    ) ||
    typeof value.payload_sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(value.payload_sha256) ||
    !Array.isArray(value.seoul_catalog_ids) ||
    value.seoul_catalog_ids.some((item) => typeof item !== "string") ||
    new Set(value.seoul_catalog_ids).size !== value.seoul_catalog_ids.length ||
    typeof value.dataset_kind !== "string" ||
    !(value.service_kind === null || typeof value.service_kind === "string") ||
    value.current_ui_observed !== true ||
    typeof value.official_catalog_api_observed !== "boolean" ||
    !(
      value.latest_monthly_manifest === null ||
      isRecord(value.latest_monthly_manifest)
    ) ||
    !Array.isArray(value.data_go_kr_aliases) ||
    value.data_go_kr_aliases.some((alias) => !exactDataGoAlias(alias)) ||
    !Array.isArray(value.access_units) ||
    value.access_units.length < 1
  ) {
    invalidRecord(line, `dataset invariant failed for ${String(datasetId)}`);
  }
  let previousAccessType = "";
  for (const rawAccess of value.access_units) {
    const access = validatedAccessUnit(
      rawAccess,
      datasetId,
      previousAccessType,
      line,
    );
    previousAccessType = access.access_type;
    state.access_unit_count += 1;
    state.access_type_counts[access.access_type] += 1;
  }
  state.previous_dataset_id = datasetId;
  state.dataset_count += 1;
  return value as unknown as SeoulOpenDataDataset;
}

function validateScanTotals(state: CatalogScanState): void {
  const projection = seoulOpenDataRuntimeSeal.projection;
  if (
    state.dataset_count !== projection.dataset_count ||
    state.access_unit_count !== projection.access_unit_count ||
    seoulOpenDataAccessTypes.some(
      (type) =>
        state.access_type_counts[type] !==
        projection.access_type_counts[type],
    )
  ) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      "Seoul static catalog dataset, access, or type counts do not match the runtime seal.",
    );
  }
}

async function scanCatalog(
  visit: (dataset: SeoulOpenDataDataset) => void,
): Promise<void> {
  const state = freshScanState();
  await scanSealedJsonl<unknown>(
    CATALOG_ASSET_URL,
    seoulOpenDataRuntimeSeal.projection,
    (raw, line) => visit(validatedDataset(raw, line, state)),
  );
  validateScanTotals(state);
}

function searchableScalarValues(value: unknown, output: string[]): void {
  if (typeof value === "string" || typeof value === "number") {
    output.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) searchableScalarValues(item, output);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) searchableScalarValues(item, output);
  }
}

function datasetSearchText(dataset: SeoulOpenDataDataset): string {
  const values: string[] = [
    dataset.dataset_id,
    dataset.title,
    dataset.description,
    dataset.classification,
    dataset.provider_name,
    dataset.dataset_kind,
    dataset.service_kind ?? "",
    ...dataset.seoul_catalog_ids,
  ];
  searchableScalarValues(dataset.latest_monthly_manifest, values);
  for (const alias of dataset.data_go_kr_aliases) {
    values.push(alias.source_id, alias.external_id, alias.record_type);
  }
  for (const access of dataset.access_units) {
    values.push(
      access.access_id,
      access.access_type,
      access.seoul_catalog_id ?? "",
      access.portal_label ?? "",
      access.portal_tab_code ?? "",
      access.update_cycle ?? "",
      access.delivery_mode,
    );
  }
  return normalize(values.join(" "));
}

function accessTypeCounts(
  dataset: SeoulOpenDataDataset,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const access of dataset.access_units) {
    counts[access.access_type] = (counts[access.access_type] ?? 0) + 1;
  }
  return counts;
}

function publicDatasetSummary(
  dataset: SeoulOpenDataDataset,
): Record<string, JsonValue> {
  return {
    dataset_id: dataset.dataset_id,
    kind: "dataset",
    title: dataset.title,
    description: dataset.description,
    classification: dataset.classification,
    provider_name: dataset.provider_name,
    landing_url: dataset.landing_url,
    source_modified_at: dataset.source_modified_at,
    payload_sha256: dataset.payload_sha256,
    seoul_catalog_ids: dataset.seoul_catalog_ids,
    dataset_kind: dataset.dataset_kind,
    service_kind: dataset.service_kind,
    access_unit_count: dataset.access_units.length,
    access_type_counts: accessTypeCounts(dataset),
    access_types: dataset.access_units.map((access) => access.access_type),
    catalog_metadata_embedded: true,
    data_values_embedded: false,
    data_values_callable: false,
    access_units_callable: false,
    operation_ids: [],
  };
}

function publicAccessUnit(
  access: SeoulOpenDataAccessUnit,
): Record<string, JsonValue> {
  return {
    access_id: access.access_id,
    parent_dataset_id: access.parent_dataset_id,
    access_type: access.access_type,
    landing_url: access.landing_url,
    source_modified_at: access.source_modified_at,
    payload_sha256: access.payload_sha256,
    seoul_catalog_id: access.seoul_catalog_id,
    portal_label: access.portal_label,
    portal_tab_code: access.portal_tab_code,
    update_cycle: access.update_cycle,
    delivery_mode: access.delivery_mode,
    realtime: access.realtime,
    upstream_authentication_required:
      access.upstream_authentication_required,
    official_catalog_metadata_observed:
      access.official_catalog_metadata_observed,
    callable: false,
    operation_id: null,
    blocker_codes: [...seoulOpenDataBlockerCodes],
    blocker_policy_ref: access.runtime_policy_ref,
  };
}

function runtimePolicy(): Record<string, JsonValue> {
  const policy = seoulOpenDataRuntimeSeal.runtime_policy;
  return {
    catalog_only: true,
    operations: [],
    credentials: [],
    all_access_units_callable: false,
    data_value_access_supported: false,
    network_used_for_local_catalog_tools: false,
    unknown_operation_rejected_before_network: true,
    unsafe_transport_origin: policy.unsafe_transport_origin,
    unsafe_transport_allowlisted: false,
    blocker_codes: [...seoulOpenDataBlockerCodes],
    blocker_statement: policy.blocker_statement,
  };
}

function coverageScope(): Record<string, JsonValue> {
  const coverage = seoulOpenDataRuntimeSeal.coverage;
  return {
    overall_run_status: coverage.overall_run_status,
    local_catalog_status: coverage.local_catalog_status,
    local_catalog_complete_for_observed_run:
      coverage.local_catalog_complete_for_observed_run,
    absence_from_local_catalog_is_evidence_of_current_ui_absence:
      coverage.absence_from_local_catalog_is_evidence_of_current_ui_absence,
    dataset_count: coverage.dataset_count,
    access_unit_count: coverage.access_unit_count,
    access_type_counts: coverage.access_type_counts,
    catalog_ui_full: coverage.catalog_ui_full,
    catalog_sheet_full: coverage.catalog_sheet_full,
    catalog_api_full: coverage.catalog_api_full,
    catalog_api_sample_rows: coverage.catalog_api_sample_rows,
    monthly_manifest_rows: coverage.monthly_manifest_rows,
    ui_sheet_symmetric_difference_zero:
      coverage.ui_sheet_symmetric_difference_zero,
    api_ui_symmetric_difference_evaluated:
      coverage.api_ui_symmetric_difference_evaluated,
    scope_statement: coverage.scope_statement,
  };
}

function accessSearchText(access: SeoulOpenDataAccessUnit): string {
  return normalize(
    [
      access.access_id,
      access.access_type,
      access.seoul_catalog_id ?? "",
      access.portal_label ?? "",
      access.portal_tab_code ?? "",
      access.update_cycle ?? "",
      access.delivery_mode,
      access.realtime ? "실시간 realtime" : "",
    ].join(" "),
  );
}

export const seoulOpenDataAdapter: SourceAdapter = {
  manifest: seoulOpenDataManifest,

  async searchDatasets(
    input: SearchDatasetsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const query = normalize(input.query ?? "");
    if (query.length > 500) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "Seoul local catalog query exceeds 500 normalized characters.",
      );
    }
    const items: Array<Record<string, JsonValue>> = [];
    let matchedTotal = 0;
    await scanCatalog((dataset) => {
      if (query !== "" && !datasetSearchText(dataset).includes(query)) return;
      if (
        matchedTotal >= input.cursor &&
        items.length < input.limit
      ) {
        items.push(publicDatasetSummary(dataset));
      }
      matchedTotal += 1;
    });
    const nextCursor = input.cursor + items.length;
    return asJsonValue({
      source_id: seoulOpenDataManifest.sourceId,
      contract_version: seoulOpenDataRuntimeSeal.source_contract_version,
      runtime_seal_payload_sha256:
        seoulOpenDataRuntimeSeal.generated_payload_sha256,
      catalog_projection_sha256:
        seoulOpenDataRuntimeSeal.projection.sha256,
      source_run_id: seoulOpenDataRuntimeSeal.provenance.run_id,
      query: input.query ?? null,
      cursor: input.cursor,
      limit: input.limit,
      matched_total: matchedTotal,
      next_cursor: nextCursor < matchedTotal ? nextCursor : null,
      packages_supported: false,
      coverage_scope: coverageScope(),
      runtime_policy: runtimePolicy(),
      items,
    });
  },

  async getDatasetDetails(
    input: GetDatasetDetailsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    if (input.kind !== "dataset") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "The Seoul local catalog has no package kind; use kind=dataset.",
      );
    }
    if (!/^[A-Za-z0-9._-]{1,64}$/u.test(input.datasetId)) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "dataset_id must be an exact Seoul catalog identifier returned by search_datasets.",
      );
    }
    let found: SeoulOpenDataDataset | null = null;
    await scanCatalog((dataset) => {
      if (dataset.dataset_id === input.datasetId) found = dataset;
    });
    if (found === null) {
      throw new SourceMcpError(
        "DATASET_NOT_FOUND",
        `The sealed Seoul catalog snapshot does not contain dataset_id '${input.datasetId}'.`,
      );
    }
    const dataset: SeoulOpenDataDataset = found;
    const accessQuery = normalize(input.fileQuery ?? "");
    if (accessQuery.length > 500) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "Seoul access query exceeds 500 normalized characters.",
      );
    }
    const matchedAccessUnits = dataset.access_units.filter(
      (access) =>
        accessQuery === "" || accessSearchText(access).includes(accessQuery),
    );
    const page = matchedAccessUnits.slice(
      input.cursor,
      input.cursor + input.limit,
    );
    const nextCursor = input.cursor + page.length;
    return asJsonValue({
      source_id: seoulOpenDataManifest.sourceId,
      contract_version: seoulOpenDataRuntimeSeal.source_contract_version,
      runtime_seal_payload_sha256:
        seoulOpenDataRuntimeSeal.generated_payload_sha256,
      catalog_projection_sha256:
        seoulOpenDataRuntimeSeal.projection.sha256,
      source_run_id: seoulOpenDataRuntimeSeal.provenance.run_id,
      ...publicDatasetSummary(dataset),
      current_ui_observed: dataset.current_ui_observed,
      official_catalog_api_observed:
        dataset.official_catalog_api_observed,
      latest_monthly_manifest: dataset.latest_monthly_manifest,
      data_go_kr_aliases: dataset.data_go_kr_aliases,
      access_query: input.fileQuery ?? null,
      access_cursor: input.cursor,
      access_limit: input.limit,
      access_matched_total: matchedAccessUnits.length,
      access_next_cursor:
        nextCursor < matchedAccessUnits.length ? nextCursor : null,
      access_units: page.map(publicAccessUnit),
      coverage_scope: coverageScope(),
      runtime_policy: runtimePolicy(),
      credential_required_for_local_catalog: false,
      credential_values_returned: false,
      caveat:
        "The embedded records are catalog metadata and official HTTPS landing links only. No Seoul API request is made, no data values are embedded, and no access unit is callable.",
    });
  },
};
