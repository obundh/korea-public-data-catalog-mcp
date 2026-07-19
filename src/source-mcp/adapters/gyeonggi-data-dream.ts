import { SourceMcpError } from "../error.js";
import {
  gyeonggiDataDreamManifest,
  gyeonggiDataDreamRuntimeSeal,
  gyeonggiDistributionTypes,
  type GyeonggiDatasetProjection,
  type GyeonggiDistributionProjection,
  type GyeonggiDistributionType,
} from "../manifests/gyeonggi-data-dream.js";
import { scanSealedJsonl } from "../streaming-jsonl.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  SearchDatasetsInput,
  SourceAdapter,
  SourceRuntimeContext,
} from "../types.js";

const RUNTIME_ASSET_URL = new URL(
  "../assets/catalogs/gyeonggi-data-dream.jsonl",
  import.meta.url,
);
const HASH = /^[0-9a-f]{64}$/u;
const DATASET_EXTERNAL_ID = /^dataset:([A-Z0-9]{8,64})$/u;
const CITY_CODE = /^41\d{3}$/u;
const PROVIDER_CODE = /^[A-Z0-9]{2,16}$/u;
const allowedTypes = new Set<GyeonggiDistributionType>(
  gyeonggiDistributionTypes,
);

interface ProjectionTotals {
  datasets: number;
  general: number;
  multimedia: number;
  overlap: number;
  distributions: number;
  distributionTypes: Record<GyeonggiDistributionType, number>;
  cityAssociations: Map<string, number>;
  providerAssociations: Map<string, number>;
  fileAssets: number;
  linkTargets: number;
  mapUpstreamBlockers: number;
}

function invalidProjection(message: string): never {
  throw new SourceMcpError(
    "UPSTREAM_RESPONSE_INVALID",
    `The sealed Gyeonggi catalog projection is invalid: ${message}`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

function officialCatalogUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "data.gg.go.kr" &&
      url.port === "" &&
      url.username === "" &&
      url.password === "" &&
      url.pathname.startsWith("/portal/data/")
    );
  } catch {
    return false;
  }
}

function exactAccessTypes(
  value: unknown,
  context: string,
): GyeonggiDistributionType[] {
  if (!Array.isArray(value)) invalidProjection(`${context} is not an array`);
  const values: GyeonggiDistributionType[] = [];
  let previous = "";
  for (const item of value) {
    if (
      typeof item !== "string" ||
      !allowedTypes.has(item as GyeonggiDistributionType) ||
      item <= previous
    ) {
      invalidProjection(`${context} is not a unique sorted access-type list`);
    }
    values.push(item as GyeonggiDistributionType);
    previous = item;
  }
  return values;
}

function validOptionalDate(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function validateDistribution(
  value: unknown,
  dataset: GyeonggiDatasetProjection,
  seenDistributionIds: Set<string>,
  totals: ProjectionTotals,
): GyeonggiDistributionProjection {
  if (!isRecord(value)) invalidProjection("distribution is not an object");
  const distribution = value as unknown as GyeonggiDistributionProjection;
  if (
    typeof distribution.distribution_id !== "string" ||
    typeof distribution.access_type !== "string" ||
    !allowedTypes.has(distribution.access_type) ||
    !Number.isSafeInteger(distribution.access_sequence) ||
    distribution.access_sequence < 1 ||
    distribution.distribution_id !==
      `distribution:${dataset.gyeonggi_dataset_id}:${distribution.access_type}:${distribution.access_sequence}` ||
    seenDistributionIds.has(distribution.distribution_id) ||
    typeof distribution.title !== "string" ||
    distribution.title.trim() === "" ||
    !officialCatalogUrl(distribution.landing_url) ||
    !validOptionalDate(distribution.source_modified_at) ||
    typeof distribution.payload_sha256 !== "string" ||
    !HASH.test(distribution.payload_sha256) ||
    typeof distribution.metadata_evidence_present !== "boolean" ||
    !Number.isSafeInteger(distribution.child_asset_count) ||
    distribution.child_asset_count < 0 ||
    distribution.callable !== false ||
    distribution.operation_id !== null ||
    distribution.operation_arguments !== null
  ) {
    invalidProjection(
      `distribution relationship failed for ${String(distribution.distribution_id)}`,
    );
  }
  if (
    (distribution.access_type === "API" &&
      distribution.checklist_status !== "BLOCKED_AUTH") ||
    (distribution.access_type === "MAP" &&
      distribution.checklist_status !== "ACCESS_EVIDENCE_READY" &&
      distribution.checklist_status !== "BLOCKED_UPSTREAM") ||
    (distribution.access_type !== "API" &&
      distribution.access_type !== "MAP" &&
      distribution.checklist_status !== "ACCESS_EVIDENCE_READY")
  ) {
    invalidProjection(
      `distribution checklist failed for ${distribution.distribution_id}`,
    );
  }
  seenDistributionIds.add(distribution.distribution_id);
  totals.distributions += 1;
  totals.distributionTypes[distribution.access_type] += 1;
  if (distribution.access_type === "FILE") {
    totals.fileAssets += distribution.child_asset_count;
  } else if (distribution.access_type === "LINK") {
    totals.linkTargets += distribution.child_asset_count;
  } else if (distribution.child_asset_count !== 0) {
    invalidProjection(
      `non-file/link distribution has children: ${distribution.distribution_id}`,
    );
  }
  if (
    distribution.access_type === "MAP" &&
    distribution.checklist_status === "BLOCKED_UPSTREAM"
  ) {
    totals.mapUpstreamBlockers += 1;
  }
  return distribution;
}

function validateDataset(
  value: unknown,
  line: number,
  previousDatasetId: string,
  seenDatasetIds: Set<string>,
  seenDistributionIds: Set<string>,
  totals: ProjectionTotals,
  cityNames: ReadonlyMap<string, string>,
  providerNames: ReadonlyMap<string, string>,
): GyeonggiDatasetProjection {
  if (!isRecord(value)) invalidProjection(`line ${line + 1} is not an object`);
  const dataset = value as unknown as GyeonggiDatasetProjection;
  const idMatch =
    typeof dataset.dataset_id === "string"
      ? dataset.dataset_id.match(DATASET_EXTERNAL_ID)
      : null;
  if (
    !idMatch?.[1] ||
    dataset.gyeonggi_dataset_id !== idMatch[1] ||
    dataset.dataset_id <= previousDatasetId ||
    seenDatasetIds.has(dataset.dataset_id) ||
    typeof dataset.title !== "string" ||
    dataset.title.trim() === "" ||
    typeof dataset.description !== "string" ||
    typeof dataset.classification !== "string" ||
    typeof dataset.provider_code !== "string" ||
    typeof dataset.provider_name !== "string" ||
    !officialCatalogUrl(dataset.landing_url) ||
    !validOptionalDate(dataset.source_modified_at) ||
    ![
      null,
      "GENERAL_DATA",
      "AI_TRAINING_DATA",
      "PRIVATE_PUBLIC_INTEREST_DATA",
    ].includes(dataset.catalog_class) ||
    typeof dataset.in_general_catalog !== "boolean" ||
    typeof dataset.in_multimedia_catalog !== "boolean" ||
    (!dataset.in_general_catalog && !dataset.in_multimedia_catalog) ||
    typeof dataset.payload_sha256 !== "string" ||
    !HASH.test(dataset.payload_sha256) ||
    dataset.callable !== false ||
    dataset.operation_id !== null ||
    dataset.operation_arguments !== null ||
    !Array.isArray(dataset.distributions) ||
    !Array.isArray(dataset.city_associations) ||
    !Array.isArray(dataset.provider_associations)
  ) {
    invalidProjection(`dataset invariant failed on line ${line + 1}`);
  }
  const datasetAccessTypes = exactAccessTypes(
    dataset.access_types,
    `${dataset.dataset_id}.access_types`,
  );
  seenDatasetIds.add(dataset.dataset_id);
  totals.datasets += 1;
  if (dataset.in_general_catalog) totals.general += 1;
  if (dataset.in_multimedia_catalog) totals.multimedia += 1;
  if (dataset.in_general_catalog && dataset.in_multimedia_catalog) {
    totals.overlap += 1;
  }

  let previousDistributionIdentity = "";
  const observedTypes = new Set<GyeonggiDistributionType>();
  for (const rawDistribution of dataset.distributions) {
    const distribution = validateDistribution(
      rawDistribution,
      dataset,
      seenDistributionIds,
      totals,
    );
    const identity = `${distribution.access_type}\0${String(distribution.access_sequence).padStart(10, "0")}`;
    if (identity <= previousDistributionIdentity) {
      invalidProjection(
        `${dataset.dataset_id} distributions are not uniquely sorted`,
      );
    }
    previousDistributionIdentity = identity;
    observedTypes.add(distribution.access_type);
  }
  if (
    JSON.stringify([...observedTypes].sort()) !==
    JSON.stringify(datasetAccessTypes)
  ) {
    invalidProjection(`${dataset.dataset_id} access-type parent relation drifted`);
  }

  const localCities = new Set<string>();
  let previousCity = "";
  for (const rawAssociation of dataset.city_associations) {
    if (!isRecord(rawAssociation)) {
      invalidProjection(`${dataset.dataset_id} city relation is not an object`);
    }
    const code = rawAssociation.city_code;
    const name = rawAssociation.city_name;
    if (
      typeof code !== "string" ||
      !CITY_CODE.test(code) ||
      code <= previousCity ||
      localCities.has(code) ||
      typeof name !== "string" ||
      cityNames.get(code) !== name ||
      typeof rawAssociation.payload_sha256 !== "string" ||
      !HASH.test(rawAssociation.payload_sha256)
    ) {
      invalidProjection(`${dataset.dataset_id} city parent relation failed`);
    }
    const relationshipTypes = exactAccessTypes(
      rawAssociation.access_types,
      `${dataset.dataset_id}/city:${code}.access_types`,
    );
    if (
      relationshipTypes.some(
        (accessType) => !datasetAccessTypes.includes(accessType),
      )
    ) {
      invalidProjection(`${dataset.dataset_id} city access parent drifted`);
    }
    localCities.add(code);
    previousCity = code;
    totals.cityAssociations.set(
      code,
      (totals.cityAssociations.get(code) ?? 0) + 1,
    );
  }

  const localProviders = new Set<string>();
  let previousProvider = "";
  for (const rawAssociation of dataset.provider_associations) {
    if (!isRecord(rawAssociation)) {
      invalidProjection(`${dataset.dataset_id} provider relation is not an object`);
    }
    const code = rawAssociation.provider_code;
    const name = rawAssociation.provider_name;
    const relationshipTypes = exactAccessTypes(
      rawAssociation.access_types,
      `${dataset.dataset_id}/provider:${String(code)}.access_types`,
    );
    if (
      typeof code !== "string" ||
      !PROVIDER_CODE.test(code) ||
      code <= previousProvider ||
      localProviders.has(code) ||
      typeof name !== "string" ||
      providerNames.get(code) !== name ||
      !Number.isSafeInteger(rawAssociation.access_count) ||
      rawAssociation.access_count !== relationshipTypes.length ||
      relationshipTypes.some(
        (accessType) => !datasetAccessTypes.includes(accessType),
      ) ||
      typeof rawAssociation.payload_sha256 !== "string" ||
      !HASH.test(rawAssociation.payload_sha256)
    ) {
      invalidProjection(`${dataset.dataset_id} provider parent relation failed`);
    }
    localProviders.add(code);
    previousProvider = code;
    totals.providerAssociations.set(
      code,
      (totals.providerAssociations.get(code) ?? 0) + 1,
    );
  }
  return dataset;
}

function newTotals(): ProjectionTotals {
  return {
    datasets: 0,
    general: 0,
    multimedia: 0,
    overlap: 0,
    distributions: 0,
    distributionTypes: {
      API: 0,
      CHART: 0,
      FILE: 0,
      LINK: 0,
      MAP: 0,
      MULTIMEDIA: 0,
      SHEET: 0,
    },
    cityAssociations: new Map(),
    providerAssociations: new Map(),
    fileAssets: 0,
    linkTargets: 0,
    mapUpstreamBlockers: 0,
  };
}

function finalizeTotals(totals: ProjectionTotals): void {
  const coverage = gyeonggiDataDreamRuntimeSeal.coverage;
  if (
    totals.datasets !== coverage.catalog_dataset_count ||
    totals.general !== coverage.general_catalog_count ||
    totals.multimedia !== coverage.multimedia_catalog_count ||
    totals.overlap !== coverage.multimedia_overlap_count ||
    totals.distributions !== coverage.distribution_relationship_count ||
    JSON.stringify(totals.distributionTypes) !==
      JSON.stringify(coverage.distribution_type_counts) ||
    totals.fileAssets !== coverage.file_asset_relationship_count ||
    totals.linkTargets !== coverage.link_target_relationship_count ||
    totals.mapUpstreamBlockers !==
      gyeonggiDataDreamRuntimeSeal.blockers.access_metadata_error_count
  ) {
    invalidProjection("catalog or distribution totals do not match the seal");
  }
  for (const city of gyeonggiDataDreamRuntimeSeal.cities) {
    if (
      (totals.cityAssociations.get(city.city_code) ?? 0) !==
      city.dataset_association_count
    ) {
      invalidProjection(`city total drifted for ${city.city_code}`);
    }
  }
  for (const provider of gyeonggiDataDreamRuntimeSeal.providers) {
    if (
      (totals.providerAssociations.get(provider.provider_code) ?? 0) !==
      provider.dataset_association_count
    ) {
      invalidProjection(`provider total drifted for ${provider.provider_code}`);
    }
  }
  if (
    [...totals.cityAssociations.values()].reduce(
      (sum, count) => sum + count,
      0,
    ) !== coverage.city_dataset_association_count ||
    [...totals.providerAssociations.values()].reduce(
      (sum, count) => sum + count,
      0,
    ) !== coverage.provider_dataset_association_count
  ) {
    invalidProjection("city/provider relationship totals do not match the seal");
  }
}

export async function scanGyeonggiDataDreamProjection(
  visit: (dataset: GyeonggiDatasetProjection, line: number) => void,
): Promise<void> {
  const totals = newTotals();
  const seenDatasetIds = new Set<string>();
  const seenDistributionIds = new Set<string>();
  const cityNames = new Map(
    gyeonggiDataDreamRuntimeSeal.cities.map((city) => [
      city.city_code,
      city.city_name,
    ]),
  );
  const providerNames = new Map(
    gyeonggiDataDreamRuntimeSeal.providers.map((provider) => [
      provider.provider_code,
      provider.provider_name,
    ]),
  );
  let previousDatasetId = "";
  await scanSealedJsonl<unknown>(
    RUNTIME_ASSET_URL,
    gyeonggiDataDreamRuntimeSeal.runtime_projection,
    (rawDataset, line) => {
      const dataset = validateDataset(
        rawDataset,
        line,
        previousDatasetId,
        seenDatasetIds,
        seenDistributionIds,
        totals,
        cityNames,
        providerNames,
      );
      previousDatasetId = dataset.dataset_id;
      visit(dataset, line);
    },
  );
  finalizeTotals(totals);
}

function datasetSearchText(dataset: GyeonggiDatasetProjection): string {
  return normalize(
    [
      dataset.dataset_id,
      dataset.gyeonggi_dataset_id,
      dataset.title,
      dataset.description,
      dataset.classification,
      dataset.provider_code,
      dataset.provider_name,
      dataset.catalog_class ?? "",
      ...dataset.access_types,
      ...dataset.distributions.flatMap((distribution) => [
        distribution.distribution_id,
        distribution.access_type,
        distribution.title,
        distribution.checklist_status,
      ]),
      ...dataset.city_associations.flatMap((association) => [
        association.city_code,
        association.city_name,
      ]),
      ...dataset.provider_associations.flatMap((association) => [
        association.provider_code,
        association.provider_name,
      ]),
    ].join(" "),
  );
}

function accessSearchText(distribution: GyeonggiDistributionProjection): string {
  return normalize(
    [
      distribution.distribution_id,
      distribution.access_type,
      distribution.title,
      distribution.checklist_status,
    ].join(" "),
  );
}

function distributionCounts(
  dataset: GyeonggiDatasetProjection,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const distribution of dataset.distributions) {
    counts[distribution.access_type] =
      (counts[distribution.access_type] ?? 0) + 1;
  }
  return counts;
}

function publicDatasetSummary(
  dataset: GyeonggiDatasetProjection,
): Record<string, JsonValue> {
  return {
    dataset_id: dataset.dataset_id,
    gyeonggi_dataset_id: dataset.gyeonggi_dataset_id,
    kind: "dataset",
    title: dataset.title,
    description: dataset.description,
    classification: dataset.classification,
    provider_code: dataset.provider_code,
    provider_name: dataset.provider_name,
    landing_url: dataset.landing_url,
    source_modified_at: dataset.source_modified_at,
    catalog_class: dataset.catalog_class,
    in_general_catalog: dataset.in_general_catalog,
    in_multimedia_catalog: dataset.in_multimedia_catalog,
    access_types: dataset.access_types,
    distribution_count: dataset.distributions.length,
    distribution_type_counts: distributionCounts(dataset),
    city_association_count: dataset.city_associations.length,
    provider_association_count: dataset.provider_associations.length,
    catalog_metadata_embedded: true,
    data_values_embedded: false,
    data_values_callable: false,
    distributions_callable: false,
    files_or_downloads_callable: false,
    operation_ids: [],
  };
}

function publicDistribution(
  distribution: GyeonggiDistributionProjection,
): Record<string, JsonValue> {
  return {
    distribution_id: distribution.distribution_id,
    access_type: distribution.access_type,
    access_sequence: distribution.access_sequence,
    title: distribution.title,
    landing_url: distribution.landing_url,
    source_modified_at: distribution.source_modified_at,
    payload_sha256: distribution.payload_sha256,
    checklist_status: distribution.checklist_status,
    metadata_evidence_present: distribution.metadata_evidence_present,
    child_asset_count: distribution.child_asset_count,
    callable: false,
    operation_id: null,
    operation_arguments: null,
    data_values_callable: false,
    files_or_downloads_callable: false,
    blocker_codes: gyeonggiDataDreamRuntimeSeal.runtime_policy.blocker_codes,
  };
}

function coverageScope(): Record<string, JsonValue> {
  const coverage = gyeonggiDataDreamRuntimeSeal.coverage;
  return {
    status: coverage.status,
    exact_catalog_dataset_id_union: coverage.exact_catalog_dataset_id_union,
    catalog_dataset_count: coverage.catalog_dataset_count,
    general_catalog_count: coverage.general_catalog_count,
    multimedia_catalog_count: coverage.multimedia_catalog_count,
    multimedia_overlap_count: coverage.multimedia_overlap_count,
    distribution_relationship_count: coverage.distribution_relationship_count,
    distribution_type_counts: coverage.distribution_type_counts,
    city_dataset_association_count: coverage.city_dataset_association_count,
    provider_dataset_association_count:
      coverage.provider_dataset_association_count,
    catalog_api_distribution_count: coverage.catalog_api_distribution_count,
    executable_remote_operation_count:
      coverage.executable_remote_operation_count,
    executable_api_distribution_count:
      coverage.executable_api_distribution_count,
    catalog_coverage_equals_executable_api_coverage:
      coverage.catalog_coverage_equals_executable_api_coverage,
    files_or_downloads_callable: coverage.files_or_downloads_callable,
    scope_statement: coverage.scope_statement,
    partial_reasons: coverage.partial_reasons,
  };
}

function runtimePolicy(): Record<string, JsonValue> {
  const policy = gyeonggiDataDreamRuntimeSeal.runtime_policy;
  return {
    catalog_only: policy.catalog_only,
    operations: [],
    credentials: [],
    all_distributions_callable: policy.all_distributions_callable,
    data_value_access_supported: policy.data_value_access_supported,
    file_or_download_access_supported:
      policy.file_or_download_access_supported,
    network_used_for_local_catalog_tools:
      policy.network_used_for_local_catalog_tools,
    unknown_operation_rejected_before_network:
      policy.unknown_operation_rejected_before_network,
    catalog_coverage_equals_executable_api_coverage:
      policy.catalog_coverage_equals_executable_api_coverage,
    blocker_codes: policy.blocker_codes,
  };
}

function asJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

export const gyeonggiDataDreamAdapter: SourceAdapter = {
  manifest: gyeonggiDataDreamManifest,

  async searchDatasets(
    input: SearchDatasetsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const query = normalize(input.query ?? "");
    let matchedTotal = 0;
    const items: Record<string, JsonValue>[] = [];
    await scanGyeonggiDataDreamProjection((dataset) => {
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
      source_id: gyeonggiDataDreamManifest.sourceId,
      contract_version: gyeonggiDataDreamRuntimeSeal.contract_version,
      runtime_projection_sha256:
        gyeonggiDataDreamRuntimeSeal.runtime_projection.sha256,
      source_run_id: gyeonggiDataDreamRuntimeSeal.provenance.run_id,
      coverage_scope: coverageScope(),
      runtime_policy: runtimePolicy(),
      query: input.query ?? null,
      cursor: input.cursor,
      limit: input.limit,
      include_packages_requested: input.includePackages,
      packages_supported: false,
      matched_total: matchedTotal,
      next_cursor: nextCursor < matchedTotal ? nextCursor : null,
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
        "Gyeonggi Data Dream exposes datasets only; use kind=dataset.",
      );
    }
    if (!DATASET_EXTERNAL_ID.test(input.datasetId)) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "dataset_id must be an exact Gyeonggi dataset identifier returned by search_datasets.",
      );
    }
    let selected: GyeonggiDatasetProjection | null = null;
    await scanGyeonggiDataDreamProjection((dataset) => {
      if (dataset.dataset_id === input.datasetId) selected = dataset;
    });
    if (selected === null) {
      throw new SourceMcpError(
        "DATASET_NOT_FOUND",
        `The sealed Gyeonggi catalog does not contain dataset_id '${input.datasetId}'.`,
      );
    }
    const dataset: GyeonggiDatasetProjection = selected;
    const distributionQuery = normalize(input.fileQuery ?? "");
    const matchedDistributions = dataset.distributions.filter(
      (distribution) =>
        distributionQuery === "" ||
        accessSearchText(distribution).includes(distributionQuery),
    );
    const page = matchedDistributions.slice(
      input.cursor,
      input.cursor + input.limit,
    );
    const nextCursor = input.cursor + page.length;
    return asJsonValue({
      source_id: gyeonggiDataDreamManifest.sourceId,
      contract_version: gyeonggiDataDreamRuntimeSeal.contract_version,
      runtime_projection_sha256:
        gyeonggiDataDreamRuntimeSeal.runtime_projection.sha256,
      source_run_id: gyeonggiDataDreamRuntimeSeal.provenance.run_id,
      dataset: {
        ...publicDatasetSummary(dataset),
        payload_sha256: dataset.payload_sha256,
        callable: false,
        operation_id: null,
        operation_arguments: null,
        city_associations: dataset.city_associations,
        provider_associations: dataset.provider_associations,
      },
      distribution_total: dataset.distributions.length,
      distribution_query: input.fileQuery ?? null,
      matched_distribution_total: matchedDistributions.length,
      distribution_cursor: input.cursor,
      distribution_limit: input.limit,
      next_distribution_cursor:
        nextCursor < matchedDistributions.length ? nextCursor : null,
      distributions: page.map(publicDistribution),
      operations: [],
      credentials: [],
      coverage_scope: coverageScope(),
      runtime_policy: runtimePolicy(),
      blockers: gyeonggiDataDreamRuntimeSeal.blockers,
      caveat:
        "This response contains sealed catalog metadata and relationship evidence only. It does not execute upstream APIs, fetch data values, open links, or download files.",
    });
  },
};
