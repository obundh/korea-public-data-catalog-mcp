import { SourceMcpError } from "../error.js";
import {
  vworldContracts,
  vworldManifest,
  type VworldDatasetContract,
  type VworldOperationId,
} from "../manifests/vworld.js";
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

const datasetsById = new Map(
  vworldContracts.datasets.map((dataset) => [dataset.dataset_id, dataset]),
);
const classificationsByCode = new Map(
  vworldContracts.classifications.map((classification) => [
    classification.gid_cd,
    classification,
  ]),
);
const callableDatasets = new Map<string, VworldDatasetContract>();
for (const dataset of vworldContracts.datasets) {
  if (dataset.callable) {
    callableDatasets.set(
      `${dataset.gid_cd}\0${dataset.vworld_dataset_id}`,
      dataset,
    );
  }
}
const generatedOperationIds = new Set<VworldOperationId>(
  vworldContracts.operations.map((operation) => operation.operation_id),
);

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

function datasetSearchText(dataset: VworldDatasetContract): string {
  return normalize(
    [
      dataset.dataset_id,
      dataset.vworld_dataset_id,
      dataset.service_code,
      dataset.gid_cd,
      dataset.gid_nm,
      dataset.title,
      dataset.description,
      dataset.provider,
      ...dataset.classification_path,
      ...dataset.formats,
      dataset.base_date ?? "",
      dataset.modified_date ?? "",
    ].join(" "),
  );
}

function publicDataset(
  dataset: VworldDatasetContract,
): Record<string, JsonValue> {
  return {
    dataset_id: dataset.dataset_id,
    kind: "dataset",
    vworld_dataset_id: dataset.vworld_dataset_id,
    service_code: dataset.service_code,
    gid_cd: dataset.gid_cd,
    gid_nm: dataset.gid_nm,
    title: dataset.title,
    description: dataset.description,
    provider: dataset.provider,
    landing_url: dataset.landing_url,
    classification_path: dataset.classification_path,
    formats: dataset.formats,
    base_date: dataset.base_date,
    modified_date: dataset.modified_date,
    public_catalog_api_exposed: dataset.public_catalog_api_exposed,
    callable: dataset.callable,
    operation_id: dataset.callable
      ? "list_download_resources_by_dataset_id"
      : null,
    operation_arguments: dataset.callable
      ? {
          gid_cd: dataset.gid_cd,
          ds_id: dataset.vworld_dataset_id,
        }
      : null,
    resource_metadata_count: dataset.resource_metadata_count,
    map_layer_access_count: dataset.map_layer_access_count,
    binary_download_requires_portal_login:
      dataset.binary_download_requires_portal_login,
    credential_required: false,
    file_download_supported: false,
  };
}

function datasetForId(datasetId: string): VworldDatasetContract {
  if (!/^download:(?:DT|MK|NA):[A-Za-z0-9_]{1,64}$/.test(datasetId)) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      "dataset_id must be an exact download:DT|MK|NA:<vworld_dataset_id> returned by search_datasets.",
    );
  }
  const dataset = datasetsById.get(datasetId);
  if (!dataset) {
    throw new SourceMcpError(
      "DATASET_NOT_FOUND",
      `The generated VWorld catalog does not contain dataset_id '${datasetId}'.`,
    );
  }
  return dataset;
}

export const vworldAdapter: SourceAdapter = {
  manifest: vworldManifest,

  async searchDatasets(
    input: SearchDatasetsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const query = normalize(input.query ?? "");
    const matched = vworldContracts.datasets.filter(
      (dataset) => !query || datasetSearchText(dataset).includes(query),
    );
    const page = matched.slice(input.cursor, input.cursor + input.limit);
    const nextCursor = input.cursor + page.length;
    return asJsonValue({
      source_id: vworldManifest.sourceId,
      contract_version: vworldContracts.contract_version,
      generated_payload_sha256: vworldContracts.generated_payload_sha256,
      source_run_id: vworldContracts.provenance.run_id,
      query: input.query ?? null,
      cursor: input.cursor,
      limit: input.limit,
      matched_total: matched.length,
      next_cursor: nextCursor < matched.length ? nextCursor : null,
      coverage_scope: {
        census_observation_total: vworldContracts.counts.census_observations,
        official_endpoint_total: vworldContracts.counts.endpoints,
        manifest_operation_mode_total: vworldContracts.counts.operation_modes,
        classification_total: vworldContracts.counts.classifications,
        dataset_total: vworldContracts.counts.datasets,
        public_api_exposed_dataset_total:
          vworldContracts.counts.public_api_exposed_datasets,
        public_api_unexposed_dt_dataset_total:
          vworldContracts.counts.public_api_unexposed_dt_datasets,
        resource_metadata_observation_total:
          vworldContracts.counts.resource_observations,
        service_code_counts: vworldContracts.counts.service_codes,
        embedded_catalog: true,
        network_used_for_search: false,
        credentials_required: false,
        file_downloads_supported: false,
        key_gated_vworld_api_operations_supported: false,
        packages_supported: false,
      },
      items: page.map(publicDataset),
    });
  },

  async getDatasetDetails(
    input: GetDatasetDetailsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    if (input.kind !== "dataset") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "The VWorld catalog has no package kind; use kind=dataset.",
      );
    }
    if (normalize(input.fileQuery ?? "") !== "") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "Individual resource rows are not embedded. Use the returned read-only operation_id and operation_arguments to query official metadata.",
      );
    }
    const dataset = datasetForId(input.datasetId);
    const classification = classificationsByCode.get(dataset.gid_cd);
    if (!classification) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `Generated VWorld classification '${dataset.gid_cd}' is missing.`,
      );
    }
    return asJsonValue({
      source_id: vworldManifest.sourceId,
      contract_version: vworldContracts.contract_version,
      generated_payload_sha256: vworldContracts.generated_payload_sha256,
      ...publicDataset(dataset),
      classification: {
        classification_id: classification.classification_id,
        gid_cd: classification.gid_cd,
        gid_nm: classification.gid_nm,
        dataset_count: classification.dataset_count,
        public_api_exposed_dataset_count:
          classification.public_api_exposed_dataset_count,
      },
      resource_metadata_embedded: false,
      file_bodies_embedded: false,
      caveat: dataset.callable
        ? "call_api returns official catalog metadata only; it never downloads file bodies."
        : "DT datasets are visible in the official UI inventory but absent from the no-key catalog API and are intentionally not callable.",
    });
  },

  async beforeCallApi(
    operation: SourceOperationManifest,
    args: OperationArguments,
    _options: OperationCallOptions,
    _context: SourceRuntimeContext,
  ): Promise<void> {
    if (!generatedOperationIds.has(operation.id as VworldOperationId)) {
      throw new SourceMcpError(
        "UNKNOWN_OPERATION",
        `The generated VWorld contract does not contain operation '${operation.id}'.`,
      );
    }
    if (operation.id === "list_download_datasets") {
      const gid = args.gid_cd;
      if (typeof gid !== "string" || !classificationsByCode.has(gid)) {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "list_download_datasets accepts only generated VWorld classification codes 01..16.",
        );
      }
      return;
    }
    if (operation.id === "list_download_resources_by_dataset_id") {
      const gid = args.gid_cd;
      const datasetId = args.ds_id;
      if (
        typeof gid !== "string" ||
        typeof datasetId !== "string" ||
        !callableDatasets.has(`${gid}\0${datasetId}`)
      ) {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "Resource metadata calls require a generated, public-API-exposed gid_cd/ds_id pair. DT and unknown dataset IDs are not callable.",
        );
      }
      return;
    }
    if (operation.id === "search_download_resources_by_name") {
      const datasetName = args.ds_nm;
      if (typeof datasetName !== "string" || datasetName.trim() === "") {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "search_download_resources_by_name requires a non-blank dataset name.",
        );
      }
    }
  },
};
