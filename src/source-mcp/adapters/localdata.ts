import { SourceMcpError } from "../error.js";
import {
  localdataContracts,
  localdataManifest,
  type LocaldataAccessType,
  type LocaldataAccessUnitContract,
  type LocaldataDatasetContract,
} from "../manifests/localdata.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  OperationArguments,
  OperationCallOptions,
  SearchDatasetsInput,
  SourceAdapter,
  SourceOperationManifest,
  SourceRuntimeContext,
} from "../types.js";

const logicalById = new Map(
  localdataContracts.logical_datasets.map((dataset) => [
    dataset.dataset_id,
    dataset,
  ]),
);
const accessById = new Map<
  string,
  { access: LocaldataAccessUnitContract; parent: LocaldataDatasetContract }
>();
const publicIdsByType: Record<LocaldataAccessType, Set<string>> = {
  API: new Set(),
  FILE: new Set(),
};
for (const dataset of localdataContracts.logical_datasets) {
  for (const access of dataset.access_units) {
    accessById.set(access.dataset_id, { access, parent: dataset });
    publicIdsByType[access.access_type].add(access.public_data_id);
  }
}

function asJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function accessSearchText(access: LocaldataAccessUnitContract): string {
  return normalize(
    [
      access.dataset_id,
      access.public_data_id,
      access.access_type,
      access.title,
      access.format,
      access.api_type ?? "",
      ...access.access_views,
    ].join(" "),
  );
}

function logicalSearchText(dataset: LocaldataDatasetContract): string {
  return normalize(
    [
      dataset.dataset_id,
      dataset.universe_kind,
      dataset.universe_label,
      dataset.group_name,
      dataset.logical_service_name,
      ...dataset.access_units.map(accessSearchText),
    ].join(" "),
  );
}

function publicAccessUnit(
  access: LocaldataAccessUnitContract,
): Record<string, JsonValue> {
  return {
    dataset_id: access.dataset_id,
    access_type: access.access_type,
    public_data_id: access.public_data_id,
    title: access.title,
    landing_url: access.landing_url,
    source_modified_at: access.source_modified_at,
    access_views: access.access_views,
    format: access.format,
    api_type: access.api_type,
    reported_file_rows: access.reported_file_rows,
    mcp_checklist_status: access.mcp_checklist_status,
    credential_required: false,
    actual_source_api_call_supported: false,
    download_supported: false,
  };
}

function publicLogicalSummary(
  dataset: LocaldataDatasetContract,
): Record<string, JsonValue> {
  return {
    dataset_id: dataset.dataset_id,
    kind: "dataset",
    universe_sequence: dataset.universe_sequence,
    universe_kind: dataset.universe_kind,
    universe_label: dataset.universe_label,
    group_name: dataset.group_name,
    logical_service_name: dataset.logical_service_name,
    title: dataset.logical_service_name,
    access_unit_count: dataset.access_units.length,
    pair_complete:
      dataset.access_units.length === 2 &&
      dataset.access_units[0]?.access_type === "API" &&
      dataset.access_units[1]?.access_type === "FILE",
    access_units: dataset.access_units.map(publicAccessUnit),
  };
}

function datasetForId(datasetId: string): {
  parent: LocaldataDatasetContract;
  selectedAccessUnitId: string | null;
} {
  if (/^LOGICAL:[0-9]{4}$/.test(datasetId)) {
    const parent = logicalById.get(datasetId);
    if (!parent) {
      throw new SourceMcpError(
        "DATASET_NOT_FOUND",
        `LOCALDATA 209개 논리 데이터셋에 '${datasetId}'가 없습니다.`,
      );
    }
    return { parent, selectedAccessUnitId: null };
  }
  if (/^(?:API|FILE):[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(datasetId)) {
    const selected = accessById.get(datasetId);
    if (!selected) {
      throw new SourceMcpError(
        "DATASET_NOT_FOUND",
        `LOCALDATA 418개 접근 단위에 '${datasetId}'가 없습니다.`,
      );
    }
    return { parent: selected.parent, selectedAccessUnitId: datasetId };
  }
  throw new SourceMcpError(
    "INVALID_ARGUMENT",
    "dataset_id는 search_datasets가 반환한 LOGICAL:0001 또는 API:<id>/FILE:<id> 형식이어야 합니다.",
  );
}

export const localdataAdapter: SourceAdapter = {
  manifest: localdataManifest,

  async searchDatasets(
    input: SearchDatasetsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const query = normalize(input.query ?? "");
    const matched = localdataContracts.logical_datasets.filter(
      (dataset) => !query || logicalSearchText(dataset).includes(query),
    );
    const page = matched.slice(input.cursor, input.cursor + input.limit);
    const nextCursor = input.cursor + page.length;
    return asJsonValue({
      source_id: localdataManifest.sourceId,
      contract_version: localdataContracts.contract_version,
      generated_payload_sha256:
        localdataContracts.generated_payload_sha256,
      source_export_sha256: localdataContracts.source_export_sha256,
      query: input.query ?? null,
      cursor: input.cursor,
      limit: input.limit,
      matched_total: matched.length,
      next_cursor: nextCursor < matched.length ? nextCursor : null,
      coverage_scope: {
        enumeration_status: localdataContracts.enumeration_status,
        content_capture_status: localdataContracts.content_capture_status,
        logical_dataset_total: localdataContracts.logical_dataset_count,
        access_unit_total: localdataContracts.access_unit_count,
        access_type_counts: localdataContracts.access_type_counts,
        universe_kind_counts: localdataContracts.universe_kind_counts,
        every_logical_dataset_has_exact_api_file_pair: true,
        credentials_required: false,
        embedded_catalog: true,
        network_used_for_search: false,
        actual_source_api_proxy: false,
        downloads_supported: false,
        packages_supported: false,
      },
      items: page.map(publicLogicalSummary),
    });
  },

  async getDatasetDetails(
    input: GetDatasetDetailsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    if (input.kind !== "dataset") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "LOCALDATA 생성 계약에는 package kind가 없습니다. kind=dataset을 사용하세요.",
      );
    }
    const { parent, selectedAccessUnitId } = datasetForId(input.datasetId);
    const query = normalize(input.fileQuery ?? "");
    const matchedAccessUnits = parent.access_units.filter(
      (access) => !query || accessSearchText(access).includes(query),
    );
    const accessPage = matchedAccessUnits.slice(
      input.cursor,
      input.cursor + input.limit,
    );
    const nextCursor = input.cursor + accessPage.length;
    return asJsonValue({
      source_id: localdataManifest.sourceId,
      contract_version: localdataContracts.contract_version,
      generated_payload_sha256:
        localdataContracts.generated_payload_sha256,
      requested_dataset_id: input.datasetId,
      selected_access_unit_id: selectedAccessUnitId,
      logical_dataset: {
        dataset_id: parent.dataset_id,
        universe_sequence: parent.universe_sequence,
        universe_kind: parent.universe_kind,
        universe_label: parent.universe_label,
        group_name: parent.group_name,
        logical_service_name: parent.logical_service_name,
      },
      pair_complete:
        parent.access_units.length === 2 &&
        parent.access_units[0]?.access_type === "API" &&
        parent.access_units[1]?.access_type === "FILE",
      access_unit_total: parent.access_units.length,
      access_unit_query: input.fileQuery ?? null,
      matched_access_unit_total: matchedAccessUnits.length,
      access_unit_cursor: input.cursor,
      access_unit_limit: input.limit,
      next_access_unit_cursor:
        nextCursor < matchedAccessUnits.length ? nextCursor : null,
      access_units: accessPage.map(publicAccessUnit),
      content_capture_status:
        localdataContracts.content_capture_status,
      caveat:
        "생성 계약과 공공데이터포털 landing URL 메타만 제공합니다. 실제 API 호출·파일 다운로드·공유 키는 지원하지 않습니다.",
    });
  },

  async beforeCallApi(
    operation: SourceOperationManifest,
    args: OperationArguments,
    _options: OperationCallOptions,
    _context: SourceRuntimeContext,
  ): Promise<void> {
    const value = args.public_data_id;
    if (typeof value !== "string") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${operation.id}.public_data_id는 문자열이어야 합니다.`,
      );
    }
    const expectedType: LocaldataAccessType | null =
      operation.id === "get_api_landing"
        ? "API"
        : operation.id === "get_file_landing"
          ? "FILE"
          : null;
    if (!expectedType || !publicIdsByType[expectedType].has(value)) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${operation.id}는 생성 계약의 ${expectedType ?? "unknown"} 접근 단위 ID만 허용합니다.`,
      );
    }
  },
};
