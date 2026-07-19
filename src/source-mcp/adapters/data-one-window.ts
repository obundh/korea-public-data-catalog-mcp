import { createHash, type Hash } from "node:crypto";

import { SourceMcpError } from "../error.js";
import {
  dataOneWindowManifest,
  dataOneWindowRuntimeSeal,
  type DataOneWindowCatalogDataset,
  type DataOneWindowMarker,
  type DataOneWindowProductType,
} from "../manifests/data-one-window.js";
import {
  scanSealedJsonl,
  type StreamableJsonlProjectionSeal,
} from "../streaming-jsonl.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  SearchDatasetsInput,
  SourceAdapter,
  SourceRuntimeContext,
} from "../types.js";

const DEFAULT_ASSET_URL = new URL(
  "../assets/catalogs/data-one-window.jsonl",
  import.meta.url,
);
const DATASET_ID_PATTERN = /^[0-9]{6,9}$/u;
const PLATFORM_ID_PATTERN = /^[0-9]+$/u;
const OFFICIAL_DETAIL_PREFIX =
  "https://www.data1window.kr/dbSrch/detail?id=";

interface DataOneWindowScanState {
  previous_dataset_id: string;
  dataset_count: number;
  landing_relation_count: number;
  data_access_relation_count: number;
  identity_hash: Hash;
  provider_platform_counts: Record<string, number>;
  product_type_counts: Record<DataOneWindowProductType, number>;
  marker_counts: Record<"PUBLIC" | "PRIVATE" | "UNSPECIFIED", number>;
}

function invalidAsset(message: string): SourceMcpError {
  return new SourceMcpError("UPSTREAM_RESPONSE_INVALID", message);
}

function asJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidAsset(`${context} must be a nonempty string.`);
  }
  return value;
}

function nullableString(value: unknown, context: string): string | null {
  return value === null ? null : requiredString(value, context);
}

function parseCatalogIds(value: unknown, context: string): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) {
    throw invalidAsset(`${context} must contain one to four catalog IDs.`);
  }
  const ids = value.map((item, index) =>
    requiredString(item, `${context}[${index}]`),
  );
  if (ids.some((id, index) => ids.indexOf(id) !== index)) {
    throw invalidAsset(`${context} contains a duplicate catalog ID.`);
  }
  return ids;
}

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function sortedCounts(counts: Readonly<Record<string, number>>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(counts).sort(([left], [right]) =>
      compareStrings(left, right),
    ),
  );
}

function freshScanState(): DataOneWindowScanState {
  const identityHash = createHash("sha256");
  identityHash.update("[");
  return {
    previous_dataset_id: "",
    dataset_count: 0,
    landing_relation_count: 0,
    data_access_relation_count: 0,
    identity_hash: identityHash,
    provider_platform_counts: {},
    product_type_counts: {
      "데이터서비스(API)": 0,
      "파일 데이터(FILE)": 0,
    },
    marker_counts: { PUBLIC: 0, PRIVATE: 0, UNSPECIFIED: 0 },
  };
}

export function validateDataOneWindowRuntimeTuple(
  value: unknown,
  zeroBasedLine: number,
  state: DataOneWindowScanState,
): DataOneWindowCatalogDataset {
  const context = `Data One-window runtime tuple line ${zeroBasedLine + 1}`;
  if (!Array.isArray(value) || value.length !== 19) {
    throw invalidAsset(`${context} must be the exact 19-slot tuple.`);
  }
  const datasetId = requiredString(value[0], `${context}.dataset_id`);
  if (
    !DATASET_ID_PATTERN.test(datasetId) ||
    (state.previous_dataset_id !== "" &&
      compareStrings(state.previous_dataset_id, datasetId) >= 0)
  ) {
    throw invalidAsset(`${context} has an invalid, duplicate, or unordered ID.`);
  }
  const catalogIds = parseCatalogIds(value[1], `${context}.catalog_ids`);
  const title = requiredString(value[2], `${context}.title`);
  if (typeof value[3] !== "string") {
    throw invalidAsset(`${context}.description must be a string.`);
  }
  const description = value[3];
  const platformName = requiredString(value[4], `${context}.platform_name`);
  const platformId = requiredString(
    value[5],
    `${context}.platform_registry_id`,
  );
  const platformRegistryName = requiredString(
    value[6],
    `${context}.platform_registry_name`,
  );
  if (!PLATFORM_ID_PATTERN.test(platformId)) {
    throw invalidAsset(`${context} has an invalid platform registry ID.`);
  }
  const homepageUrl = nullableString(
    value[7],
    `${context}.platform_homepage_url`,
  );
  const listedOwner = nullableString(
    value[8],
    `${context}.platform_listed_owner`,
  );
  const sectorName = requiredString(value[9], `${context}.sector_name`);
  const categoryName = requiredString(value[10], `${context}.category_name`);
  const catalogClassification = requiredString(
    value[11],
    `${context}.catalog_classification`,
  );
  const markerCode = value[12];
  const exactPublicPortal =
    platformId === "81" &&
    platformName === "공공데이터포털" &&
    platformRegistryName === "공공데이터포털";
  if (
    (markerCode !== "P" && markerCode !== "U") ||
    (markerCode === "P" && !exactPublicPortal) ||
    (markerCode === "U" && exactPublicPortal)
  ) {
    throw invalidAsset(`${context} has an invalid public/private marker proof.`);
  }
  const marker: DataOneWindowMarker = markerCode === "P" ? "PUBLIC" : "UNSPECIFIED";
  const productCode = value[13];
  if (productCode !== "A" && productCode !== "F") {
    throw invalidAsset(`${context} has an unknown product type code.`);
  }
  const productType: DataOneWindowProductType =
    productCode === "A" ? "데이터서비스(API)" : "파일 데이터(FILE)";
  const fileType = requiredString(value[14], `${context}.file_type`);
  if (value[15] !== "Y" && value[15] !== "N") {
    throw invalidAsset(`${context}.price_info_raw must be Y or N.`);
  }
  const priceInfo = value[15];
  const keywords = nullableString(value[16], `${context}.keywords`);
  const modifiedRaw = requiredString(value[17], `${context}.modified_raw`);
  const sourceModifiedAt = nullableString(
    value[18],
    `${context}.source_modified_at`,
  );

  if (state.dataset_count > 0) state.identity_hash.update(",");
  state.identity_hash.update(JSON.stringify(datasetId));
  state.previous_dataset_id = datasetId;
  state.dataset_count += 1;
  state.landing_relation_count += 1;
  state.data_access_relation_count += 1;
  increment(state.provider_platform_counts, platformName);
  state.product_type_counts[productType] += 1;
  state.marker_counts[marker] += 1;

  return {
    dataset_id: datasetId,
    catalog_ids: catalogIds,
    title,
    description,
    provider_platform: {
      name: platformName,
      registry_id: platformId,
      registry_name: platformRegistryName,
      homepage_url: homepageUrl,
      listed_owner: listedOwner,
    },
    classification: {
      sector_name: sectorName,
      category_name: categoryName,
      catalog_classification: catalogClassification,
    },
    public_private_marker: {
      value: marker,
      evidence:
        marker === "PUBLIC"
          ? "EXACT_PLATFORM_REGISTRY_ID_81_PUBLIC_DATA_PORTAL"
          : "DATASET_LEVEL_PUBLIC_PRIVATE_FIELD_NOT_EXPOSED",
    },
    format: { product_type: productType, file_type: fileType },
    access_metadata: { price_info_raw: priceInfo },
    keywords,
    modified_raw: modifiedRaw,
    source_modified_at: sourceModifiedAt,
  };
}

function finishScan(state: DataOneWindowScanState): void {
  const identitySha = state.identity_hash.update("]").digest("hex");
  if (
    state.dataset_count !== dataOneWindowRuntimeSeal.projection.dataset_count ||
    state.landing_relation_count !==
      dataOneWindowRuntimeSeal.projection.landing_relation_count ||
    state.data_access_relation_count !==
      dataOneWindowRuntimeSeal.projection.data_access_relation_count ||
    identitySha !==
      dataOneWindowRuntimeSeal.projection.dataset_identity_sha256 ||
    JSON.stringify(sortedCounts(state.provider_platform_counts)) !==
      JSON.stringify(
        dataOneWindowRuntimeSeal.projection.provider_platform_counts,
      ) ||
    JSON.stringify(state.product_type_counts) !==
      JSON.stringify(dataOneWindowRuntimeSeal.projection.product_type_counts) ||
    JSON.stringify(state.marker_counts) !==
      JSON.stringify(
        dataOneWindowRuntimeSeal.projection.public_private_marker_counts,
      )
  ) {
    throw invalidAsset(
      "Data One-window tuple counts, order, markers, or derived parents do not match the seal.",
    );
  }
}

async function scanDataOneWindowCatalog(
  assetUrl: URL,
  projection: StreamableJsonlProjectionSeal,
  visit: (dataset: DataOneWindowCatalogDataset) => void,
): Promise<void> {
  const state = freshScanState();
  await scanSealedJsonl<unknown>(assetUrl, projection, (raw, line) => {
    visit(validateDataOneWindowRuntimeTuple(raw, line, state));
  });
  finishScan(state);
}

function externalNavigationBlocker(): Record<string, JsonValue> {
  return {
    code: "EXTERNAL_NAVIGATION_DISABLED",
    reason:
      "이 MCP는 봉인된 로컬 소재정보만 검색하며 One-윈도우 또는 제공 플랫폼 페이지를 대신 열지 않습니다.",
  };
}

function remoteDataBlocker(): Record<string, JsonValue> {
  return {
    code: "REMOTE_DATA_CONTRACT_NOT_SEALED",
    reason:
      "원천 데이터의 endpoint, method, parameter, 인증, 성공 fixture 계약이 봉인되지 않아 원격 데이터를 호출하지 않습니다.",
  };
}

function homepageMetadata(
  dataset: DataOneWindowCatalogDataset,
): Record<string, JsonValue> | null {
  const url = dataset.provider_platform.homepage_url;
  return url === null
    ? null
    : {
        url,
        callable: false,
        operation_id: null,
        blocker: externalNavigationBlocker(),
      };
}

function officialLanding(
  dataset: DataOneWindowCatalogDataset,
): Record<string, JsonValue> {
  return {
    landing_id: `landing:${dataset.dataset_id}`,
    parent_dataset_id: dataset.dataset_id,
    url: `${OFFICIAL_DETAIL_PREFIX}${dataset.dataset_id}`,
    callable: false,
    operation_id: null,
    blocker: externalNavigationBlocker(),
  };
}

function dataAccess(
  dataset: DataOneWindowCatalogDataset,
): Record<string, JsonValue> {
  return {
    access_id: `data-access:${dataset.dataset_id}`,
    parent_dataset_id: dataset.dataset_id,
    endpoint_url: null,
    callable: false,
    operation_id: null,
    blocker: remoteDataBlocker(),
  };
}

function publicDataset(
  dataset: DataOneWindowCatalogDataset,
): Record<string, JsonValue> {
  return {
    dataset_id: dataset.dataset_id,
    kind: "dataset",
    catalog_ids: dataset.catalog_ids,
    title: dataset.title,
    description: dataset.description,
    provider_platform: {
      name: dataset.provider_platform.name,
      registry_id: dataset.provider_platform.registry_id,
      registry_name: dataset.provider_platform.registry_name,
      homepage_metadata: homepageMetadata(dataset),
      listed_owner: dataset.provider_platform.listed_owner,
    },
    classification: dataset.classification,
    public_private_marker: dataset.public_private_marker,
    format: dataset.format,
    access_metadata: dataset.access_metadata,
    keywords: dataset.keywords,
    modified_raw: dataset.modified_raw,
    source_modified_at: dataset.source_modified_at,
    official_landing: officialLanding(dataset),
    data_access: dataAccess(dataset),
  };
}

function datasetSearchText(dataset: DataOneWindowCatalogDataset): string {
  return normalize(
    [
      dataset.dataset_id,
      ...dataset.catalog_ids,
      dataset.title,
      dataset.description,
      dataset.provider_platform.name,
      dataset.provider_platform.registry_id,
      dataset.provider_platform.registry_name,
      dataset.provider_platform.listed_owner ?? "",
      dataset.classification.sector_name,
      dataset.classification.category_name,
      dataset.classification.catalog_classification,
      dataset.public_private_marker.value,
      dataset.public_private_marker.evidence,
      dataset.format.product_type,
      dataset.format.file_type,
      dataset.access_metadata.price_info_raw,
      dataset.keywords ?? "",
      dataset.modified_raw,
      dataset.source_modified_at ?? "",
    ].join(" "),
  );
}

function matchesDatasetQuery(
  dataset: DataOneWindowCatalogDataset,
  normalizedQuery: string,
): boolean {
  if (normalizedQuery === "public") {
    return dataset.public_private_marker.value === "PUBLIC";
  }
  if (normalizedQuery === "unspecified") {
    return dataset.public_private_marker.value === "UNSPECIFIED";
  }
  if (normalizedQuery === "private") {
    return false;
  }
  return datasetSearchText(dataset).includes(normalizedQuery);
}

function relationSearchText(relation: Record<string, JsonValue>): string {
  return normalize(JSON.stringify(relation));
}

export function createDataOneWindowAdapter(options: {
  assetUrl?: URL;
} = {}): SourceAdapter {
  const assetUrl = options.assetUrl ?? DEFAULT_ASSET_URL;
  const projection: StreamableJsonlProjectionSeal =
    dataOneWindowRuntimeSeal.projection;
  return {
    manifest: dataOneWindowManifest,

    async searchDatasets(
      input: SearchDatasetsInput,
      _context: SourceRuntimeContext,
    ): Promise<JsonValue> {
      const query = normalize(input.query ?? "");
      const page: Array<Record<string, JsonValue>> = [];
      let matchedTotal = 0;
      await scanDataOneWindowCatalog(assetUrl, projection, (dataset) => {
        if (query && !matchesDatasetQuery(dataset, query)) return;
        if (matchedTotal >= input.cursor && page.length < input.limit) {
          page.push(publicDataset(dataset));
        }
        matchedTotal += 1;
      });
      const nextCursor = input.cursor + page.length;
      return asJsonValue({
        source_id: dataOneWindowManifest.sourceId,
        contract_version: dataOneWindowRuntimeSeal.source_contract_version,
        runtime_seal_version: dataOneWindowRuntimeSeal.contract_version,
        runtime_asset_sha256: dataOneWindowRuntimeSeal.projection.sha256,
        coverage_scope: {
          source_authority: "AGGREGATOR",
          catalog_scope: "PUBLIC_AND_PRIVATE_PLATFORM_LOCATION_METADATA",
          complete_korean_public_data_claim: false,
          logical_dataset_total: dataOneWindowRuntimeSeal.counts.datasets,
          indexed_platform_total:
            dataOneWindowRuntimeSeal.counts.indexed_platforms,
          source_parent_relationship_total: 0,
          exposed_operation_total: 0,
          local_catalog_only: true,
          network_used_for_search: false,
          external_navigation_supported: false,
          remote_data_execution_supported: false,
        },
        public_private_scope: {
          dataset_level_field_exposed: false,
          public_count:
            dataOneWindowRuntimeSeal.counts.public_private_markers.PUBLIC,
          private_count: 0,
          unspecified_count:
            dataOneWindowRuntimeSeal.counts.public_private_markers.UNSPECIFIED,
          private_inference_performed: false,
        },
        query: input.query ?? null,
        cursor: input.cursor,
        limit: input.limit,
        matched_total: matchedTotal,
        next_cursor: nextCursor < matchedTotal ? nextCursor : null,
        items: page,
        caveat:
          "One-윈도우의 플랫폼 소재정보 스냅샷이며 한국 공공데이터 전체 목록이 아닙니다. PUBLIC은 공공데이터포털 registry_id=81만 확정했고 나머지는 UNSPECIFIED이며 PRIVATE로 추론하지 않았습니다.",
      });
    },

    async getDatasetDetails(
      input: GetDatasetDetailsInput,
      _context: SourceRuntimeContext,
    ): Promise<JsonValue> {
      if (input.kind !== "dataset") {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "One-윈도우 정적 카탈로그에는 package 계층이 없습니다. kind=dataset을 사용하세요.",
        );
      }
      if (!DATASET_ID_PATTERN.test(input.datasetId)) {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "datasetId는 search_datasets가 반환한 6~9자리 One-윈도우 dataset_id여야 합니다.",
        );
      }
      let selected: DataOneWindowCatalogDataset | undefined;
      await scanDataOneWindowCatalog(assetUrl, projection, (dataset) => {
        if (dataset.dataset_id === input.datasetId) selected = dataset;
      });
      if (!selected) {
        throw new SourceMcpError(
          "DATASET_NOT_FOUND",
          `봉인된 One-윈도우 133,339건 스냅샷에 '${input.datasetId}'가 없습니다.`,
        );
      }
      const dataset: DataOneWindowCatalogDataset = selected;
      const allRelations = [officialLanding(dataset), dataAccess(dataset)];
      const relationQuery = normalize(input.fileQuery ?? "");
      const matchedRelations = relationQuery
        ? allRelations.filter((relation) =>
            relationSearchText(relation).includes(relationQuery),
          )
        : allRelations;
      const relationPage = matchedRelations.slice(
        input.cursor,
        input.cursor + input.limit,
      );
      const nextCursor = input.cursor + relationPage.length;
      return asJsonValue({
        source_id: dataOneWindowManifest.sourceId,
        contract_version: dataOneWindowRuntimeSeal.source_contract_version,
        runtime_seal_version: dataOneWindowRuntimeSeal.contract_version,
        runtime_asset_sha256: dataOneWindowRuntimeSeal.projection.sha256,
        dataset: publicDataset(dataset),
        source_hierarchy: {
          source_record_type: "ONE_WINDOW_DATASET",
          source_parent_relationship: null,
          provider_platform_is_nested_metadata: true,
        },
        derived_relation_total: 2,
        relation_query: input.fileQuery ?? null,
        matched_relation_total: matchedRelations.length,
        relation_cursor: input.cursor,
        relation_limit: input.limit,
        next_relation_cursor:
          nextCursor < matchedRelations.length ? nextCursor : null,
        relations: relationPage,
        operations: [],
        credentials: [],
        external_navigation_supported: false,
        remote_data_execution_supported: false,
        product_counter_caveat:
          dataOneWindowRuntimeSeal.product_counter_caveat,
        caveat:
          "공식 landing URL과 data-access 관계는 dataset_id에서 파생한 비호출 메타데이터입니다. 이 MCP는 외부 페이지를 열거나 원천 데이터를 호출하지 않습니다.",
      });
    },
  };
}

export const dataOneWindowAdapter = createDataOneWindowAdapter();
