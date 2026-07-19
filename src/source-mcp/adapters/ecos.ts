import { SourceMcpError } from "../error.js";
import { ecosManifest } from "../manifests/ecos.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  OperationArguments,
  OperationCallOptions,
  OperationResponse,
  SearchDatasetsInput,
  SourceAdapter,
  SourceOperationManifest,
  SourceRuntimeContext,
} from "../types.js";

interface EcosTable {
  parentStatCode: string;
  statCode: string;
  statName: string;
  cycle: string | null;
  searchable: boolean;
  organizationName: string | null;
}

interface EcosItem {
  statCode: string;
  statName: string;
  groupCode: string;
  groupName: string;
  itemCode: string;
  itemName: string;
  parentItemCode: string | null;
  parentItemName: string | null;
  cycle: string;
  startTime: string;
  endTime: string;
  dataCount: number;
  unitName: string | null;
  weight: string | null;
}

interface EcosEnvelope {
  reportedTotal: number;
  rows: Record<string, JsonValue>[];
}

const SAMPLE_PAGE_SIZE = 10;
const SAMPLE_CONCURRENCY = 4;
const tableCache = new WeakMap<
  SourceRuntimeContext,
  Promise<{ reportedTotal: number; rows: EcosTable[] }>
>();
const itemCache = new WeakMap<
  SourceRuntimeContext,
  Map<string, Promise<{ reportedTotal: number; rows: EcosItem[] }>>
>();

function cleanText(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

function objectValue(
  value: JsonValue | undefined,
  context: string,
): Record<string, JsonValue> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${context} 값이 JSON 객체가 아닙니다.`,
    );
  }
  return value;
}

function requiredString(
  row: Record<string, JsonValue>,
  key: string,
  context: string,
): string {
  const value = row[key];
  if (typeof value !== "string" && typeof value !== "number") {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${context}.${key} 값이 문자열 스칼라가 아닙니다.`,
    );
  }
  const text = cleanText(String(value));
  if (!text) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${context}.${key} 값이 비어 있습니다.`,
    );
  }
  return text;
}

function optionalString(
  row: Record<string, JsonValue>,
  key: string,
  context: string,
): string | null {
  const value = row[key];
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" && typeof value !== "number") {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${context}.${key} 값이 문자열 스칼라 또는 null이 아닙니다.`,
    );
  }
  return cleanText(String(value)) || null;
}

function nonnegativeInteger(value: JsonValue | undefined, context: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${context} 값이 0 이상의 안전한 정수가 아닙니다.`,
    );
  }
  return parsed;
}

function responseObject(response: OperationResponse): Record<string, JsonValue> {
  if (
    response.encoding !== "json" ||
    response.data === null ||
    Array.isArray(response.data) ||
    typeof response.data !== "object"
  ) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${response.operation_id} 응답이 ECOS JSON 객체가 아닙니다.`,
    );
  }
  return response.data;
}

function parseEnvelope(
  response: OperationResponse,
  serviceName: "StatisticTableList" | "StatisticItemList",
): EcosEnvelope {
  const root = responseObject(response);
  const serviceValue = root[serviceName];
  if (serviceValue !== undefined) {
    const service = objectValue(serviceValue, serviceName);
    if (!Array.isArray(service.row)) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `${serviceName}.row가 배열이 아닙니다.`,
      );
    }
    return {
      reportedTotal: nonnegativeInteger(
        service.list_total_count,
        `${serviceName}.list_total_count`,
      ),
      rows: service.row.map((row, index) =>
        objectValue(row, `${serviceName}.row[${index}]`),
      ),
    };
  }
  const result = objectValue(root.RESULT, "ECOS RESULT");
  const code = requiredString(result, "CODE", "ECOS RESULT");
  const message = requiredString(result, "MESSAGE", "ECOS RESULT");
  if (code === "INFO-200") return { reportedTotal: 0, rows: [] };
  throw new SourceMcpError(
    "UPSTREAM_RESPONSE_INVALID",
    `ECOS API ${code}: ${message}`,
  );
}

function parseTablePage(response: OperationResponse): {
  reportedTotal: number;
  rows: EcosTable[];
} {
  const envelope = parseEnvelope(response, "StatisticTableList");
  return {
    reportedTotal: envelope.reportedTotal,
    rows: envelope.rows.map((row, index) => {
      const context = `StatisticTableList.row[${index}]`;
      const searchFlag = requiredString(row, "SRCH_YN", context);
      if (searchFlag !== "Y" && searchFlag !== "N") {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `${context}.SRCH_YN 값이 Y/N이 아닙니다.`,
        );
      }
      return {
        parentStatCode: requiredString(row, "P_STAT_CODE", context),
        statCode: requiredString(row, "STAT_CODE", context),
        statName: requiredString(row, "STAT_NAME", context),
        cycle: optionalString(row, "CYCLE", context),
        searchable: searchFlag === "Y",
        organizationName: optionalString(row, "ORG_NAME", context),
      };
    }),
  };
}

function parseItemPage(response: OperationResponse): {
  reportedTotal: number;
  rows: EcosItem[];
} {
  const envelope = parseEnvelope(response, "StatisticItemList");
  return {
    reportedTotal: envelope.reportedTotal,
    rows: envelope.rows.map((row, index) => {
      const context = `StatisticItemList.row[${index}]`;
      return {
        statCode: requiredString(row, "STAT_CODE", context),
        statName: requiredString(row, "STAT_NAME", context),
        groupCode: requiredString(row, "GRP_CODE", context),
        groupName: requiredString(row, "GRP_NAME", context),
        itemCode: requiredString(row, "ITEM_CODE", context),
        itemName: requiredString(row, "ITEM_NAME", context),
        parentItemCode: optionalString(row, "P_ITEM_CODE", context),
        parentItemName: optionalString(row, "P_ITEM_NAME", context),
        cycle: requiredString(row, "CYCLE", context),
        startTime: requiredString(row, "START_TIME", context),
        endTime: requiredString(row, "END_TIME", context),
        dataCount: nonnegativeInteger(row.DATA_CNT, `${context}.DATA_CNT`),
        unitName: optionalString(row, "UNIT_NAME", context),
        weight: optionalString(row, "WEIGHT", context),
      };
    }),
  };
}

async function mapLimit<T, R>(
  values: readonly T[],
  limit: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const output = new Array<R>(values.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= values.length) return;
      output[index] = await mapper(values[index]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, () => worker()),
  );
  return output;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function assertTableTreeComplete(rows: readonly EcosTable[]): void {
  const codes = new Set(rows.map((row) => row.statCode));
  const missingParents = rows.filter(
    (row) => row.parentStatCode !== "*" && !codes.has(row.parentStatCode),
  );
  if (missingParents.length > 0) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `ECOS 통계표 트리에 부모가 없는 노드 ${missingParents.length}건이 있습니다.`,
    );
  }
  const parentByCode = new Map(rows.map((row) => [row.statCode, row.parentStatCode]));
  for (const row of rows) {
    const visited = new Set<string>();
    let current = row.statCode;
    while (current !== "*") {
      if (visited.has(current)) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `ECOS 통계표 트리에 순환이 있습니다: ${row.statCode}`,
        );
      }
      visited.add(current);
      current = parentByCode.get(current) ?? "*";
    }
  }
}

async function fetchAllTables(
  context: SourceRuntimeContext,
): Promise<{ reportedTotal: number; rows: EcosTable[] }> {
  const cached = tableCache.get(context);
  if (cached) return cached;
  const promise = (async () => {
    const first = parseTablePage(
      await context.callOperation("list_statistical_tables_sample", {
        start_row: 1,
        end_row: SAMPLE_PAGE_SIZE,
      }),
    );
    const pageCount = Math.max(
      1,
      Math.ceil(first.reportedTotal / SAMPLE_PAGE_SIZE),
    );
    if (pageCount > 1_000) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `ECOS 통계표 페이지 수 ${pageCount}가 안전 상한을 초과합니다.`,
      );
    }
    const remaining = Array.from({ length: pageCount - 1 }, (_value, index) => {
      const start = (index + 1) * SAMPLE_PAGE_SIZE + 1;
      return {
        start,
        end: Math.min(start + SAMPLE_PAGE_SIZE - 1, first.reportedTotal),
      };
    });
    const pages = [
      first,
      ...(await mapLimit(remaining, SAMPLE_CONCURRENCY, async (range) =>
        parseTablePage(
          await context.callOperation("list_statistical_tables_sample", {
            start_row: range.start,
            end_row: range.end,
          }),
        ),
      )),
    ];
    if (pages.some((page) => page.reportedTotal !== first.reportedTotal)) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        "ECOS 통계표 페이지 사이의 보고 총계가 달라졌습니다.",
      );
    }
    const allRows = pages.flatMap((page) => page.rows);
    const rowsByCode = new Map<string, EcosTable>();
    for (const row of allRows) {
      const previous = rowsByCode.get(row.statCode);
      if (previous && canonical(previous) !== canonical(row)) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `ECOS 통계표 코드 ${row.statCode}의 행이 충돌합니다.`,
        );
      }
      if (previous) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `ECOS 통계표 코드 ${row.statCode}가 중복되었습니다.`,
        );
      }
      rowsByCode.set(row.statCode, row);
    }
    if (
      allRows.length !== first.reportedTotal ||
      rowsByCode.size !== first.reportedTotal
    ) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `ECOS 통계표 보고/수집/고유 건수가 ${first.reportedTotal}/${allRows.length}/${rowsByCode.size}로 다릅니다.`,
      );
    }
    const rows = [...rowsByCode.values()].sort((left, right) =>
      left.statCode.localeCompare(right.statCode, "en", { numeric: true }),
    );
    assertTableTreeComplete(rows);
    return { reportedTotal: first.reportedTotal, rows };
  })();
  tableCache.set(context, promise);
  try {
    return await promise;
  } catch (error) {
    tableCache.delete(context);
    throw error;
  }
}

async function fetchAllItems(
  statCode: string,
  context: SourceRuntimeContext,
): Promise<{ reportedTotal: number; rows: EcosItem[] }> {
  let perContext = itemCache.get(context);
  if (!perContext) {
    perContext = new Map();
    itemCache.set(context, perContext);
  }
  const cached = perContext.get(statCode);
  if (cached) return cached;
  const promise = (async () => {
    const first = parseItemPage(
      await context.callOperation("list_statistical_items_sample", {
        start_row: 1,
        end_row: SAMPLE_PAGE_SIZE,
        stat_code: statCode,
      }),
    );
    const pageCount = Math.max(
      1,
      Math.ceil(first.reportedTotal / SAMPLE_PAGE_SIZE),
    );
    if (pageCount > 10_000) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `ECOS ${statCode} 항목 페이지 수 ${pageCount}가 안전 상한을 초과합니다.`,
      );
    }
    const remaining = Array.from({ length: pageCount - 1 }, (_value, index) => {
      const start = (index + 1) * SAMPLE_PAGE_SIZE + 1;
      return {
        start,
        end: Math.min(start + SAMPLE_PAGE_SIZE - 1, first.reportedTotal),
      };
    });
    const pages = [
      first,
      ...(await mapLimit(remaining, SAMPLE_CONCURRENCY, async (range) =>
        parseItemPage(
          await context.callOperation("list_statistical_items_sample", {
            start_row: range.start,
            end_row: range.end,
            stat_code: statCode,
          }),
        ),
      )),
    ];
    if (pages.some((page) => page.reportedTotal !== first.reportedTotal)) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `ECOS ${statCode} 항목 페이지 사이의 보고 총계가 달라졌습니다.`,
      );
    }
    const allRows = pages.flatMap((page) => page.rows);
    const rowsByIdentity = new Map<string, EcosItem>();
    for (const row of allRows) {
      if (row.statCode !== statCode) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `ECOS ${statCode} 응답에 다른 통계표 ${row.statCode}가 포함되었습니다.`,
        );
      }
      const key = `${row.groupCode}\0${row.itemCode}\0${row.cycle}`;
      const previous = rowsByIdentity.get(key);
      if (previous) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `ECOS ${statCode} 항목 ${key.replaceAll("\0", ":")}가 중복되었습니다.`,
        );
      }
      rowsByIdentity.set(key, row);
    }
    if (
      allRows.length !== first.reportedTotal ||
      rowsByIdentity.size !== first.reportedTotal
    ) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `ECOS ${statCode} 항목 보고/수집/고유 건수가 ${first.reportedTotal}/${allRows.length}/${rowsByIdentity.size}로 다릅니다.`,
      );
    }
    return {
      reportedTotal: first.reportedTotal,
      rows: [...rowsByIdentity.values()].sort(
        (left, right) =>
          left.groupCode.localeCompare(right.groupCode, "en", {
            numeric: true,
          }) ||
          left.itemCode.localeCompare(right.itemCode, "en", {
            numeric: true,
          }) ||
          left.cycle.localeCompare(right.cycle),
      ),
    };
  })();
  perContext.set(statCode, promise);
  try {
    return await promise;
  } catch (error) {
    perContext.delete(statCode);
    throw error;
  }
}

function integerArgument(
  args: OperationArguments,
  name: string,
  operationId: string,
): number {
  const value = args[name];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operationId}.${name}은(는) 정수여야 합니다.`,
    );
  }
  return value;
}

function stringArgument(
  args: OperationArguments,
  name: string,
  operationId: string,
): string {
  const value = args[name];
  if (typeof value !== "string") {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      `${operationId}.${name}은(는) 문자열이어야 합니다.`,
    );
  }
  return value;
}

export const ecosAdapter: SourceAdapter = {
  manifest: ecosManifest,

  async searchDatasets(
    input: SearchDatasetsInput,
    context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const catalog = await fetchAllTables(context);
    const query = cleanText(input.query ?? "").toLocaleLowerCase("ko-KR");
    const matched = catalog.rows.filter((row) => {
      if (!query) return true;
      return [
        row.statCode,
        row.statName,
        row.organizationName ?? "",
        row.cycle ?? "",
      ].some((value) => value.toLocaleLowerCase("ko-KR").includes(query));
    });
    const page = matched.slice(input.cursor, input.cursor + input.limit);
    return {
      source_id: ecosManifest.sourceId,
      query: input.query ?? null,
      cursor: input.cursor,
      limit: input.limit,
      matched_total: matched.length,
      next_cursor:
        input.cursor + page.length < matched.length
          ? input.cursor + page.length
          : null,
      coverage_scope: {
        official_reported_total: catalog.reportedTotal,
        exhaustively_enumerated_total: catalog.rows.length,
        searchable_table_total: catalog.rows.filter((row) => row.searchable)
          .length,
        classification_node_total: catalog.rows.filter((row) => !row.searchable)
          .length,
        exact_count_reconciled: catalog.reportedTotal === catalog.rows.length,
        catalog_access: "official_sample_key_10_row_pagination",
      },
      datasets: page.map((row) => ({
        dataset_id: row.statCode,
        title: row.statName,
        kind: "dataset",
        parent_stat_code: row.parentStatCode,
        searchable: row.searchable,
        cycle_summary: row.cycle,
        organization_name: row.organizationName,
        landing_url: ecosManifest.officialGuideUrl,
      })),
    };
  },

  async getDatasetDetails(
    input: GetDatasetDetailsInput,
    context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    if (input.kind !== "dataset") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "ECOS에는 package kind가 없습니다. kind=dataset을 사용하세요.",
      );
    }
    const catalog = await fetchAllTables(context);
    const table = catalog.rows.find((row) => row.statCode === input.datasetId);
    if (!table) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `ECOS 공식 통계표 카탈로그에 ${input.datasetId}가 없습니다.`,
      );
    }
    if (!table.searchable) {
      return {
        source_id: ecosManifest.sourceId,
        dataset_id: table.statCode,
        title: table.statName,
        searchable: false,
        classification_node: true,
        parent_stat_code: table.parentStatCode,
        item_total: 0,
        items: [],
        next_cursor: null,
        caveat: "SRCH_YN=N인 통계표 분류 노드이므로 StatisticSearch 대상이 아닙니다.",
      };
    }
    const itemCatalog = await fetchAllItems(table.statCode, context);
    const query = cleanText(input.fileQuery ?? "").toLocaleLowerCase("ko-KR");
    const matched = itemCatalog.rows.filter((item) => {
      if (!query) return true;
      return [
        item.groupCode,
        item.groupName,
        item.itemCode,
        item.itemName,
        item.parentItemCode ?? "",
        item.parentItemName ?? "",
        item.cycle,
        item.unitName ?? "",
      ].some((value) => value.toLocaleLowerCase("ko-KR").includes(query));
    });
    const page = matched.slice(input.cursor, input.cursor + input.limit);
    const groupsByCycle = Object.fromEntries(
      [...new Set(itemCatalog.rows.map((item) => item.cycle))]
        .sort()
        .map((cycle) => [
          cycle,
          [...new Set(
            itemCatalog.rows
              .filter((item) => item.cycle === cycle)
              .map((item) => item.groupCode),
          )].sort((left, right) =>
            left.localeCompare(right, "en", { numeric: true }),
          ),
        ]),
    );
    return {
      source_id: ecosManifest.sourceId,
      dataset_id: table.statCode,
      title: table.statName,
      searchable: true,
      parent_stat_code: table.parentStatCode,
      cycle_summary: table.cycle,
      organization_name: table.organizationName,
      official_reported_item_total: itemCatalog.reportedTotal,
      exhaustively_enumerated_item_total: itemCatalog.rows.length,
      exact_count_reconciled:
        itemCatalog.reportedTotal === itemCatalog.rows.length,
      matched_item_total: matched.length,
      cursor: input.cursor,
      limit: input.limit,
      next_cursor:
        input.cursor + page.length < matched.length
          ? input.cursor + page.length
          : null,
      groups_by_cycle: groupsByCycle,
      statistic_search_operation_by_dimension_count: {
        "1": "search_statistics_1d",
        "2": "search_statistics_2d",
        "3": "search_statistics_3d",
        "4": "search_statistics_4d",
      },
      items: page.map((item) => ({
        group_code: item.groupCode,
        group_name: item.groupName,
        item_code: item.itemCode,
        item_name: item.itemName,
        parent_item_code: item.parentItemCode,
        parent_item_name: item.parentItemName,
        cycle: item.cycle,
        start_time: item.startTime,
        end_time: item.endTime,
        data_count: item.dataCount,
        unit_name: item.unitName,
        weight: item.weight,
      })),
    };
  },

  async beforeCallApi(
    operation: SourceOperationManifest,
    args: OperationArguments,
    _options: OperationCallOptions,
    context: SourceRuntimeContext,
  ): Promise<void> {
    const startRow = integerArgument(args, "start_row", operation.id);
    const endRow = integerArgument(args, "end_row", operation.id);
    if (endRow < startRow) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${operation.id}.end_row는 start_row 이상이어야 합니다.`,
      );
    }
    const rowCount = endRow - startRow + 1;
    if (operation.id.endsWith("_sample") && rowCount > SAMPLE_PAGE_SIZE) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${operation.id} 공식 sample 조회는 최대 ${SAMPLE_PAGE_SIZE}행입니다.`,
      );
    }
    if (operation.id.startsWith("search_statistics_") && rowCount > 1_000) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${operation.id} 호출당 최대 조회 행은 1000입니다.`,
      );
    }
    if (!operation.id.startsWith("search_statistics_")) return;

    const statCode = stringArgument(args, "stat_code", operation.id);
    const cycle = stringArgument(args, "cycle", operation.id);
    const startTime = stringArgument(args, "start_time", operation.id);
    const endTime = stringArgument(args, "end_time", operation.id);
    if (startTime.length !== endTime.length || startTime > endTime) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${operation.id}의 start_time/end_time 형식 또는 순서가 잘못되었습니다.`,
      );
    }
    const catalog = await fetchAllTables(context);
    const table = catalog.rows.find((row) => row.statCode === statCode);
    if (!table?.searchable) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${statCode}는 ECOS 공식 검색 가능 통계표가 아닙니다.`,
      );
    }
    const items = (await fetchAllItems(statCode, context)).rows.filter(
      (item) => item.cycle === cycle,
    );
    if (items.length === 0) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${statCode}에는 주기 ${cycle} 항목이 없습니다.`,
      );
    }
    const dimensionMatch = operation.id.match(/_(\d)d$/);
    const dimensions = Number(dimensionMatch?.[1]);
    const groups = [...new Set(items.map((item) => item.groupCode))].sort(
      (left, right) => left.localeCompare(right, "en", { numeric: true }),
    );
    if (groups.length !== dimensions) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        `${statCode}/${cycle}에는 ${groups.length}개 그룹이 있으므로 search_statistics_${groups.length}d를 사용해야 합니다.`,
      );
    }
    for (let position = 1; position <= dimensions; position += 1) {
      const itemCode = stringArgument(
        args,
        `item_code_${position}`,
        operation.id,
      );
      const groupCode = groups[position - 1]!;
      if (
        !items.some(
          (item) => item.groupCode === groupCode && item.itemCode === itemCode,
        )
      ) {
        throw new SourceMcpError(
          "INVALID_ARGUMENT",
          `${statCode}/${cycle} 그룹 ${groupCode}에 항목 ${itemCode}가 없습니다.`,
        );
      }
    }
  },
};
