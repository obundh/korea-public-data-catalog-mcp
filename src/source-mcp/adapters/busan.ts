import { SourceMcpError } from "../error.js";
import {
  busanAccessTypes,
  busanManifest,
  busanRuntimeSeal,
  type BusanAccessCode,
  type BusanAccessType,
  type BusanCatalogAccessContract,
  type BusanCatalogDatasetContract,
  type BusanExactInventoryAlias,
} from "../manifests/busan.js";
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
  "../assets/catalogs/busan-data.jsonl",
  import.meta.url,
);
const DATASET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const ACCESS_CODES = Object.keys(busanAccessTypes) as BusanAccessCode[];

interface BusanScanState {
  previous_dataset_id: string;
  dataset_count: number;
  access_unit_count: number;
  source_operation_metadata_count: number;
  numeric_dataset_count: number;
  numeric_dataset_with_exact_alias_count: number;
  access_type_counts: Record<BusanAccessCode, number>;
  checklist_counts: {
    ACCESS_EVIDENCE_READY: number;
    BLOCKED_AUTH: number;
  };
}

function invalidAsset(message: string): SourceMcpError {
  return new SourceMcpError("UPSTREAM_RESPONSE_INVALID", message);
}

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
    throw invalidAsset(`${context} has an unexpected field set.`);
  }
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidAsset(`${context} must be a nonempty string.`);
  }
  return value;
}

function nonnegativeInteger(value: unknown, context: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw invalidAsset(`${context} must be a nonnegative safe integer.`);
  }
  return value as number;
}

function exactLandingUrl(datasetId: string): string {
  return `https://data.busan.go.kr/bdip/opendata/detail.do?publicdatapk=${datasetId}`;
}

function parseExactAlias(
  value: unknown,
  datasetId: string,
  index: number,
): BusanExactInventoryAlias {
  const context = `dataset ${datasetId} alias ${index}`;
  if (!isRecord(value)) throw invalidAsset(`${context} must be an object.`);
  exactKeys(
    value,
    ["external_id", "landing_url", "record_type", "source_id"],
    context,
  );
  if (
    (value.source_id !== "data-go-kr-live-catalog" &&
      value.source_id !== "data-go-kr-monthly-list") ||
    (value.record_type !== "API" &&
      value.record_type !== "FILE" &&
      value.record_type !== "STD") ||
    value.external_id !== datasetId
  ) {
    throw invalidAsset(`${context} has an invalid identity.`);
  }
  const suffix =
    value.record_type === "API"
      ? "openapi.do"
      : value.record_type === "FILE"
        ? "fileData.do"
        : "standard.do";
  if (
    value.landing_url !==
    `https://www.data.go.kr/data/${datasetId}/${suffix}`
  ) {
    throw invalidAsset(`${context} has an invalid landing URL.`);
  }
  return {
    source_id: value.source_id,
    record_type: value.record_type,
    external_id: datasetId,
    landing_url: value.landing_url,
  };
}

function parseDataGoKrAlias(
  value: unknown,
  datasetId: string,
): BusanCatalogDatasetContract["data_go_kr_alias"] {
  const numeric = /^[0-9]+$/u.test(datasetId);
  if (value === null) {
    if (numeric) {
      throw invalidAsset(`Numeric dataset ${datasetId} is missing its alias.`);
    }
    return null;
  }
  if (!numeric || !isRecord(value)) {
    throw invalidAsset(`Dataset ${datasetId} has an invalid inferred alias.`);
  }
  exactKeys(
    value,
    ["exact_inventory_aliases", "generic_catalog_url", "public_data_id"],
    `dataset ${datasetId} alias`,
  );
  if (
    value.public_data_id !== datasetId ||
    value.generic_catalog_url !==
      `https://www.data.go.kr/data/${datasetId}/data.do` ||
    !Array.isArray(value.exact_inventory_aliases)
  ) {
    throw invalidAsset(`Dataset ${datasetId} alias does not match its ID.`);
  }
  const aliases = value.exact_inventory_aliases.map((alias, index) =>
    parseExactAlias(alias, datasetId, index),
  );
  if (
    aliases.length > 2 ||
    new Set(aliases.map((alias) => alias.source_id)).size !== aliases.length
  ) {
    throw invalidAsset(`Dataset ${datasetId} has duplicate source aliases.`);
  }
  return {
    public_data_id: datasetId,
    generic_catalog_url: value.generic_catalog_url,
    exact_inventory_aliases: aliases,
  };
}

function parseAccessUnit(
  value: unknown,
  datasetId: string,
  previousCodeIndex: number,
): { access: BusanCatalogAccessContract; code_index: number } {
  if (!isRecord(value)) {
    throw invalidAsset(`Dataset ${datasetId} access unit must be an object.`);
  }
  exactKeys(
    value,
    [
      "access_code",
      "access_id",
      "access_type",
      "callable",
      "checklist_status",
      "landing_url",
      "operation_id",
      "source_operation_metadata_count",
      "title",
    ],
    `dataset ${datasetId} access unit`,
  );
  if (
    typeof value.access_code !== "string" ||
    !ACCESS_CODES.includes(value.access_code as BusanAccessCode)
  ) {
    throw invalidAsset(`Dataset ${datasetId} has an unknown access code.`);
  }
  const code = value.access_code as BusanAccessCode;
  const codeIndex = ACCESS_CODES.indexOf(code);
  const accessType = busanAccessTypes[code];
  const checklist = value.checklist_status;
  const accessTitle = requiredString(
    value.title,
    `dataset ${datasetId} access title`,
  );
  const sourceOperationMetadataCount = nonnegativeInteger(
    value.source_operation_metadata_count,
    `dataset ${datasetId} access metadata count`,
  );
  if (
    codeIndex <= previousCodeIndex ||
    value.access_id !== `access:${datasetId}:${code}` ||
    value.access_type !== accessType ||
    value.landing_url !== exactLandingUrl(datasetId) ||
    (checklist !== "ACCESS_EVIDENCE_READY" && checklist !== "BLOCKED_AUTH") ||
    (checklist === "BLOCKED_AUTH" && code !== "A") ||
    (code !== "A" && sourceOperationMetadataCount !== 0) ||
    value.callable !== false ||
    value.operation_id !== null
  ) {
    throw invalidAsset(`Dataset ${datasetId} access relationship is invalid.`);
  }
  return {
    code_index: codeIndex,
    access: {
      access_id: value.access_id,
      access_code: code,
      access_type: accessType,
      title: accessTitle,
      landing_url: value.landing_url,
      checklist_status: checklist,
      source_operation_metadata_count: sourceOperationMetadataCount,
      callable: false,
      operation_id: null,
    },
  };
}

function freshScanState(): BusanScanState {
  return {
    previous_dataset_id: "",
    dataset_count: 0,
    access_unit_count: 0,
    source_operation_metadata_count: 0,
    numeric_dataset_count: 0,
    numeric_dataset_with_exact_alias_count: 0,
    access_type_counts: { F: 0, A: 0, L: 0, H: 0, S: 0, C: 0, M: 0 },
    checklist_counts: { ACCESS_EVIDENCE_READY: 0, BLOCKED_AUTH: 0 },
  };
}

export function validateBusanRuntimeDataset(
  value: unknown,
  zeroBasedLine: number,
  state: BusanScanState,
): BusanCatalogDatasetContract {
  const context = `Busan runtime dataset line ${zeroBasedLine + 1}`;
  if (!isRecord(value)) throw invalidAsset(`${context} must be an object.`);
  exactKeys(
    value,
    [
      "access_units",
      "classification_code",
      "data_go_kr_alias",
      "dataset_id",
      "download_count",
      "keywords",
      "landing_url",
      "modified_at",
      "provider_code",
      "registered_at",
      "schema_version",
      "source_external_id",
      "title",
      "view_count",
    ],
    context,
  );
  const datasetId = requiredString(value.dataset_id, `${context}.dataset_id`);
  if (
    value.schema_version !== "static-catalog-dataset-v1" ||
    !DATASET_ID_PATTERN.test(datasetId) ||
    value.source_external_id !== `dataset:${datasetId}` ||
    value.landing_url !== exactLandingUrl(datasetId) ||
    (state.previous_dataset_id !== "" &&
      compareStrings(state.previous_dataset_id, datasetId) >= 0) ||
    !Array.isArray(value.access_units) ||
    value.access_units.length < 1 ||
    value.access_units.length > 4
  ) {
    throw invalidAsset(`${context} has an invalid identity, order, or parent set.`);
  }
  const title = requiredString(value.title, `${context}.title`);
  const classificationCode = requiredString(
    value.classification_code,
    `${context}.classification_code`,
  );
  const providerCode = requiredString(
    value.provider_code,
    `${context}.provider_code`,
  );
  const keywords = requiredString(value.keywords, `${context}.keywords`);
  const registeredAt = requiredString(
    value.registered_at,
    `${context}.registered_at`,
  );
  const modifiedAt =
    value.modified_at === null
      ? null
      : requiredString(value.modified_at, `${context}.modified_at`);
  const downloadCount = nonnegativeInteger(
    value.download_count,
    `${context}.download_count`,
  );
  const viewCount = nonnegativeInteger(
    value.view_count,
    `${context}.view_count`,
  );
  const alias = parseDataGoKrAlias(value.data_go_kr_alias, datasetId);
  let previousCodeIndex = -1;
  const accessUnits = value.access_units.map((rawAccess) => {
    const parsed = parseAccessUnit(rawAccess, datasetId, previousCodeIndex);
    previousCodeIndex = parsed.code_index;
    state.access_unit_count += 1;
    state.access_type_counts[parsed.access.access_code] += 1;
    state.checklist_counts[parsed.access.checklist_status] += 1;
    state.source_operation_metadata_count +=
      parsed.access.source_operation_metadata_count;
    return parsed.access;
  });
  state.previous_dataset_id = datasetId;
  state.dataset_count += 1;
  if (/^[0-9]+$/u.test(datasetId)) {
    state.numeric_dataset_count += 1;
    if ((alias?.exact_inventory_aliases.length ?? 0) > 0) {
      state.numeric_dataset_with_exact_alias_count += 1;
    }
  }
  return {
    schema_version: "static-catalog-dataset-v1",
    dataset_id: datasetId,
    source_external_id: value.source_external_id,
    title,
    landing_url: value.landing_url,
    classification_code: classificationCode,
    provider_code: providerCode,
    keywords,
    registered_at: registeredAt,
    modified_at: modifiedAt,
    download_count: downloadCount,
    view_count: viewCount,
    data_go_kr_alias: alias,
    access_units: accessUnits,
  };
}

function finishScan(state: BusanScanState): void {
  if (
    state.dataset_count !== busanRuntimeSeal.counts.datasets ||
    state.access_unit_count !== busanRuntimeSeal.counts.access_units ||
    state.source_operation_metadata_count !==
      busanRuntimeSeal.counts.source_operation_metadata_rows ||
    state.numeric_dataset_count !==
      busanRuntimeSeal.counts.numeric_dataset_ids ||
    state.numeric_dataset_with_exact_alias_count !==
      busanRuntimeSeal.counts.numeric_ids_with_exact_data_go_kr_alias ||
    JSON.stringify(state.access_type_counts) !==
      JSON.stringify(busanRuntimeSeal.access_type_counts) ||
    state.checklist_counts.ACCESS_EVIDENCE_READY !==
      busanRuntimeSeal.access_checklist_status_counts.ACCESS_EVIDENCE_READY ||
    state.checklist_counts.BLOCKED_AUTH !==
      busanRuntimeSeal.access_checklist_status_counts.BLOCKED_AUTH
  ) {
    throw invalidAsset(
      "Busan runtime dataset/access counts or parent relationships do not match the seal.",
    );
  }
}

function blockerFor(accessType: BusanAccessType): Record<string, JsonValue> {
  return {
    code: "REMOTE_ACCESS_CONTRACT_NOT_SEALED",
    reason:
      accessType === "OPEN_API"
        ? "공식 operation 메타데이터는 열거됐지만 method·HTTPS endpoint·typed required parameters·auth injection·성공 fixture가 함께 봉인되지 않아 실제 API 호출을 노출하지 않습니다."
        : "공식 카탈로그의 접근유형 소속만 봉인됐고 원격 조회·다운로드 계약과 성공 fixture가 봉인되지 않아 실행을 노출하지 않습니다.",
  };
}

function publicAccessUnit(
  access: BusanCatalogAccessContract,
): Record<string, JsonValue> {
  return {
    access_id: access.access_id,
    access_code: access.access_code,
    access_type: access.access_type,
    title: access.title,
    landing_url: access.landing_url,
    checklist_status: access.checklist_status,
    source_operation_metadata_count: access.source_operation_metadata_count,
    callable: false,
    operation_id: null,
    blocker: blockerFor(access.access_type),
  };
}

function publicDatasetSummary(
  dataset: BusanCatalogDatasetContract,
): Record<string, JsonValue> {
  return {
    dataset_id: dataset.dataset_id,
    kind: "dataset",
    title: dataset.title,
    landing_url: dataset.landing_url,
    classification_code: dataset.classification_code,
    provider_code: dataset.provider_code,
    keywords: dataset.keywords,
    registered_at: dataset.registered_at,
    modified_at: dataset.modified_at,
    access_unit_count: dataset.access_units.length,
    access_types: dataset.access_units.map((access) => access.access_type),
    callable_access_unit_count: 0,
    access_units: dataset.access_units.map(publicAccessUnit),
  };
}

function accessSearchText(access: BusanCatalogAccessContract): string {
  return normalize(
    [
      access.access_id,
      access.access_code,
      access.access_type,
      access.title,
      access.checklist_status,
      "REMOTE_ACCESS_CONTRACT_NOT_SEALED",
    ].join(" "),
  );
}

function datasetSearchText(dataset: BusanCatalogDatasetContract): string {
  return normalize(
    [
      dataset.dataset_id,
      dataset.source_external_id,
      dataset.title,
      dataset.classification_code,
      dataset.provider_code,
      dataset.keywords,
      dataset.data_go_kr_alias?.public_data_id ?? "",
      ...dataset.access_units.map(accessSearchText),
    ].join(" "),
  );
}

async function scanBusanCatalog(
  assetUrl: URL,
  projection: StreamableJsonlProjectionSeal,
  visit: (dataset: BusanCatalogDatasetContract) => void,
): Promise<void> {
  const state = freshScanState();
  await scanSealedJsonl<unknown>(assetUrl, projection, (raw, line) => {
    visit(validateBusanRuntimeDataset(raw, line, state));
  });
  finishScan(state);
}

export function createBusanAdapter(options: {
  assetUrl?: URL;
} = {}): SourceAdapter {
  const assetUrl = options.assetUrl ?? DEFAULT_ASSET_URL;
  const projection: StreamableJsonlProjectionSeal =
    busanRuntimeSeal.projection;
  return {
    manifest: busanManifest,

    async searchDatasets(
      input: SearchDatasetsInput,
      _context: SourceRuntimeContext,
    ): Promise<JsonValue> {
      const query = normalize(input.query ?? "");
      const page: Array<Record<string, JsonValue>> = [];
      let matchedTotal = 0;
      await scanBusanCatalog(assetUrl, projection, (dataset) => {
        if (query && !datasetSearchText(dataset).includes(query)) return;
        if (
          matchedTotal >= input.cursor &&
          page.length < input.limit
        ) {
          page.push(publicDatasetSummary(dataset));
        }
        matchedTotal += 1;
      });
      const nextCursor = input.cursor + page.length;
      return asJsonValue({
        source_id: busanManifest.sourceId,
        contract_version: busanRuntimeSeal.source_contract_version,
        runtime_seal_version: busanRuntimeSeal.contract_version,
        generated_payload_sha256:
          busanRuntimeSeal.audit_generated_payload_sha256,
        runtime_asset_sha256: busanRuntimeSeal.projection.sha256,
        coverage_scope: {
          catalog_enumeration: "COMPLETE",
          logical_dataset_total: busanRuntimeSeal.counts.datasets,
          access_unit_total: busanRuntimeSeal.counts.access_units,
          source_operation_metadata_row_total:
            busanRuntimeSeal.counts.source_operation_metadata_rows,
          exposed_operation_total: 0,
          local_catalog_only: true,
          network_used_for_search: false,
          remote_data_execution_supported: false,
        },
        query: input.query ?? null,
        cursor: input.cursor,
        limit: input.limit,
        matched_total: matchedTotal,
        next_cursor: nextCursor < matchedTotal ? nextCursor : null,
        items: page,
      });
    },

    async getDatasetDetails(
      input: GetDatasetDetailsInput,
      _context: SourceRuntimeContext,
    ): Promise<JsonValue> {
      if (input.kind !== "dataset") {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "부산 정적 카탈로그는 package를 노출하지 않습니다. kind=dataset을 사용하세요.",
        );
      }
      if (!DATASET_ID_PATTERN.test(input.datasetId)) {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          "dataset_id는 search_datasets가 반환한 부산 PUBLICDATAPK여야 합니다.",
        );
      }
      let selected: BusanCatalogDatasetContract | undefined;
      await scanBusanCatalog(assetUrl, projection, (dataset) => {
        if (dataset.dataset_id === input.datasetId) selected = dataset;
      });
      if (!selected) {
        throw new SourceMcpError(
          "DATASET_NOT_FOUND",
          `봉인된 부산 카탈로그 12,392개 데이터셋에 '${input.datasetId}'가 없습니다.`,
        );
      }
      const dataset: BusanCatalogDatasetContract = selected;
      const query = normalize(input.fileQuery ?? "");
      const matchedAccessUnits = dataset.access_units.filter(
        (access) => !query || accessSearchText(access).includes(query),
      );
      const accessPage = matchedAccessUnits.slice(
        input.cursor,
        input.cursor + input.limit,
      );
      const nextCursor = input.cursor + accessPage.length;
      return asJsonValue({
        source_id: busanManifest.sourceId,
        contract_version: busanRuntimeSeal.source_contract_version,
        runtime_seal_version: busanRuntimeSeal.contract_version,
        generated_payload_sha256:
          busanRuntimeSeal.audit_generated_payload_sha256,
        runtime_asset_sha256: busanRuntimeSeal.projection.sha256,
        dataset: {
          ...publicDatasetSummary(dataset),
          source_external_id: dataset.source_external_id,
          download_count: dataset.download_count,
          view_count: dataset.view_count,
          data_go_kr_alias: dataset.data_go_kr_alias,
        },
        access_unit_total: dataset.access_units.length,
        access_unit_query: input.fileQuery ?? null,
        matched_access_unit_total: matchedAccessUnits.length,
        access_unit_cursor: input.cursor,
        access_unit_limit: input.limit,
        next_access_unit_cursor:
          nextCursor < matchedAccessUnits.length ? nextCursor : null,
        access_units: accessPage.map(publicAccessUnit),
        operations: [],
        remote_operation_contract_audit:
          busanRuntimeSeal.remote_operation_contract_audit,
        remote_data_execution_supported: false,
        credential_material_accepted: false,
        caveat:
          "이 응답은 봉인된 부산 공식 카탈로그와 데이터셋-접근유형 관계만 제공합니다. 실제 원천 API 호출, 파일 다운로드, LINK 이동 또는 공유 인증키 저장을 지원하지 않습니다.",
      });
    },
  };
}

export const busanAdapter = createBusanAdapter();
