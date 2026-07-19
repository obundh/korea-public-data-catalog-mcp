import { load } from "cheerio";

import { SourceMcpError } from "../error.js";
import { dataGoKrLiveCatalogManifest } from "../manifests/data-go-kr-live-catalog.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  OperationResponse,
  SearchDatasetsInput,
  SourceAdapter,
  SourceRuntimeContext,
} from "../types.js";
import {
  cleanDataGoText,
  DATA_GO_CATALOG_TYPE_CONFIG,
  DATA_GO_CATALOG_TYPES,
  parseDataGoCatalogPage,
  type DataGoCatalogPage,
  type DataGoCatalogRecord,
  type DataGoCatalogType,
} from "./data-go-kr-live-catalog-parser.js";

const PAGE_SIZE = 50;
const LIST_URL = "https://www.data.go.kr/tcs/dss/selectDataSetList.do";
const GENERIC_PORTAL_TITLE = "공공데이터 포털";
const GENERIC_DESCRIPTION_PREFIX = "국가에서 보유하고 있는 다양한 데이터를";

const DETAIL_OPERATION: Record<DataGoCatalogType, string> = {
  FILE: "get_file_landing",
  API: "get_api_landing",
  STD: "get_standard_landing",
  LINKED: "get_linked_landing",
};

function asJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

function catalogPageUrl(
  type: DataGoCatalogType,
  keyword: string,
  page: number,
): string {
  const url = new URL(LIST_URL);
  url.searchParams.set("dType", type);
  url.searchParams.set("keyword", keyword);
  url.searchParams.set("sort", "updtDt");
  url.searchParams.set("perPage", String(PAGE_SIZE));
  url.searchParams.set("currentPage", String(page));
  return url.toString();
}

function responseText(response: OperationResponse): string {
  if (response.encoding !== "text" || typeof response.data !== "string") {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${response.operation_id} 응답이 검증 가능한 HTML text가 아닙니다.`,
    );
  }
  return response.data;
}

function parsePageResponse(
  type: DataGoCatalogType,
  keyword: string,
  page: number,
  response: OperationResponse,
): DataGoCatalogPage {
  try {
    return parseDataGoCatalogPage(
      type,
      page,
      catalogPageUrl(type, keyword, page),
      responseText(response),
    );
  } catch (error) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function fetchCatalogPage(
  type: DataGoCatalogType,
  keyword: string,
  page: number,
  context: SourceRuntimeContext,
): Promise<DataGoCatalogPage> {
  return parsePageResponse(
    type,
    keyword,
    page,
    await context.callOperation("list_catalog_page", {
      d_type: type,
      keyword,
      sort: "updtDt",
      per_page: PAGE_SIZE,
      current_page: page,
    }),
  );
}

function reportedTotal(page: DataGoCatalogPage): number {
  if (page.listCount === null) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${page.type} page ${page.page}: 공식 보고 총계를 파싱하지 못했습니다.`,
    );
  }
  if (page.type === "STD" && page.standardMemberCount === null) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      "STD page 1: 표준데이터셋 수와 기관별 행 수를 함께 파싱하지 못했습니다.",
    );
  }
  return page.listCount;
}

function publicRecord(record: DataGoCatalogRecord): Record<string, JsonValue> {
  return {
    dataset_id: `${record.record_type}:${record.external_id}`,
    external_id: record.external_id,
    record_type: record.record_type,
    kind: "dataset",
    title: record.title,
    description: record.description,
    classification: record.classification,
    provider_name: record.provider_name,
    organization_type: record.organization_type,
    source_modified_at: record.source_modified_at,
    formats: record.formats,
    keywords: record.keywords,
    landing_url: record.landing_url,
  };
}

function assertNoDuplicateRecords(
  type: DataGoCatalogType,
  pages: readonly DataGoCatalogPage[],
): void {
  const seen = new Set<string>();
  for (const page of [...pages].sort((left, right) => left.page - right.page)) {
    for (const record of page.records) {
      const identity = `${type}:${record.external_id}`;
      if (seen.has(identity)) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `요청에 사용된 ${type} 페이지 사이에서 중복 ID ${identity}가 발견되었습니다.`,
        );
      }
      seen.add(identity);
    }
  }
}

async function searchOfficialCatalog(
  input: SearchDatasetsInput,
  context: SourceRuntimeContext,
): Promise<JsonValue> {
  const keyword = cleanDataGoText(input.query ?? "");

  // Every search starts by reading the four official first pages. Their
  // reported totals define one bounded cursor namespace for this response.
  const firstPages = await Promise.all(
    DATA_GO_CATALOG_TYPES.map((type) =>
      fetchCatalogPage(type, keyword, 1, context),
    ),
  );
  const firstByType = new Map(
    firstPages.map((page) => [page.type, page] as const),
  );
  const totals = Object.fromEntries(
    DATA_GO_CATALOG_TYPES.map((type) => {
      const first = firstByType.get(type);
      if (!first) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `${type} 첫 페이지 응답이 누락되었습니다.`,
        );
      }
      return [type, reportedTotal(first)];
    }),
  ) as Record<DataGoCatalogType, number>;
  const matchedTotal = DATA_GO_CATALOG_TYPES.reduce(
    (sum, type) => sum + totals[type],
    0,
  );
  const sliceStart = Math.min(input.cursor, matchedTotal);
  const sliceEnd = Math.min(matchedTotal, input.cursor + input.limit);
  const output: DataGoCatalogRecord[] = [];
  const fetchedPageNumbers = new Set<string>(
    DATA_GO_CATALOG_TYPES.map((type) => `${type}:1`),
  );

  let typeOffset = 0;
  for (const type of DATA_GO_CATALOG_TYPES) {
    const typeTotal = totals[type];
    const localStart = Math.max(0, sliceStart - typeOffset);
    const localEnd = Math.min(typeTotal, sliceEnd - typeOffset);
    typeOffset += typeTotal;
    if (localStart >= localEnd) continue;

    const firstPage = firstByType.get(type)!;
    const firstNeededPage = Math.floor(localStart / PAGE_SIZE) + 1;
    const lastNeededPage = Math.floor((localEnd - 1) / PAGE_SIZE) + 1;
    const extraPageNumbers = Array.from(
      { length: lastNeededPage - firstNeededPage + 1 },
      (_value, index) => firstNeededPage + index,
    ).filter((page) => page !== 1);
    const extraPages = await Promise.all(
      extraPageNumbers.map((page) =>
        fetchCatalogPage(type, keyword, page, context),
      ),
    );
    const pages = [firstPage, ...extraPages];
    for (const page of extraPages) {
      fetchedPageNumbers.add(`${type}:${page.page}`);
      if (reportedTotal(page) !== typeTotal) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `${type} page 1과 page ${page.page}의 보고 총계가 ${typeTotal}/${reportedTotal(page)}로 바뀌었습니다.`,
        );
      }
    }
    assertNoDuplicateRecords(type, pages);
    const pageByNumber = new Map(pages.map((page) => [page.page, page]));
    for (let position = localStart; position < localEnd; position += 1) {
      const pageNumber = Math.floor(position / PAGE_SIZE) + 1;
      const pageIndex = position % PAGE_SIZE;
      const record = pageByNumber.get(pageNumber)?.records[pageIndex];
      if (!record) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `${type} 전역 위치 ${position}의 목록 행이 페이지 계약에 없습니다.`,
        );
      }
      output.push(record);
    }
  }

  if (output.length !== sliceEnd - sliceStart) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `전역 cursor slice ${sliceStart}..${sliceEnd}에서 ${sliceEnd - sliceStart}행 대신 ${output.length}행을 조립했습니다.`,
    );
  }
  const outputIds = output.map(
    (record) => `${record.record_type}:${record.external_id}`,
  );
  if (new Set(outputIds).size !== outputIds.length) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      "반환 cursor slice 안에 같은 type:id가 중복되었습니다.",
    );
  }

  return asJsonValue({
    source_id: dataGoKrLiveCatalogManifest.sourceId,
    query: keyword || null,
    cursor: input.cursor,
    limit: input.limit,
    matched_total: matchedTotal,
    next_cursor: sliceEnd < matchedTotal ? sliceEnd : null,
    namespace_order: DATA_GO_CATALOG_TYPES,
    coverage_scope: {
      official_list_endpoint: LIST_URL,
      type_totals: totals,
      type_total_sum: matchedTotal,
      four_type_totals_reconciled: true,
      standard_member_rows_reported: firstByType.get("STD")!.standardMemberCount,
      page_size: PAGE_SIZE,
      fetched_pages: [...fetchedPageNumbers].sort(),
      credentials_required: false,
      actual_source_api_proxy: false,
      packages_supported: false,
    },
    items: output.map(publicRecord),
  });
}

function parseNamespacedDatasetId(datasetId: string): {
  type: DataGoCatalogType;
  externalId: string;
} {
  const match = datasetId.match(
    /^(FILE|API|STD|LINKED):([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/,
  );
  if (!match?.[1] || !match[2]) {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      "dataset_id는 search_datasets가 반환한 FILE:<id>, API:<id>, STD:<id>, LINKED:<id> 중 하나여야 합니다.",
    );
  }
  return { type: match[1] as DataGoCatalogType, externalId: match[2] };
}

function cleanOgDescription(value: string): string {
  return cleanDataGoText(value.replaceAll(/<br\s*\/?\s*>/gi, " "));
}

async function getOfficialLandingDetails(
  input: GetDatasetDetailsInput,
  context: SourceRuntimeContext,
): Promise<JsonValue> {
  if (input.kind !== "dataset") {
    throw new SourceMcpError(
      "INVALID_ARGUMENT",
      "공공데이터포털 목록에는 package kind가 없습니다. kind=dataset을 사용하세요.",
    );
  }
  const { type, externalId } = parseNamespacedDatasetId(input.datasetId);
  const config = DATA_GO_CATALOG_TYPE_CONFIG[type];
  const landingUrl = `https://www.data.go.kr/data/${externalId}/${config.pathSuffix}`;
  const response = await context.callOperation(DETAIL_OPERATION[type], {
    dataset_id: externalId,
  });
  const html = responseText(response);
  const $ = load(html);
  const officialUrl = $('meta[property="og:url"]').attr("content") ?? "";
  const headings = $("h2,h3")
    .toArray()
    .map((element) => cleanDataGoText($(element).text()))
    .filter(Boolean);
  if (officialUrl !== landingUrl || !headings.includes(config.heading)) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${input.datasetId} 응답이 exact og:url과 '${config.heading}' 화면 표지를 함께 충족하지 않습니다.`,
    );
  }

  const rawTitle = cleanDataGoText(
    $('meta[property="og:title"]').attr("content") ?? "",
  );
  const rawDescription = cleanOgDescription(
    $('meta[property="og:description"]').attr("content") ?? "",
  );
  const datasetSpecificTitle = rawTitle && rawTitle !== GENERIC_PORTAL_TITLE;
  const datasetSpecificDescription =
    rawDescription &&
    datasetSpecificTitle &&
    !rawDescription.startsWith(GENERIC_DESCRIPTION_PREFIX);
  const descriptionLimit = 4_000;
  return asJsonValue({
    source_id: dataGoKrLiveCatalogManifest.sourceId,
    dataset_id: `${type}:${externalId}`,
    external_id: externalId,
    record_type: type,
    kind: "dataset",
    landing_url: landingUrl,
    official_page_verified: true,
    verification_contract: {
      http_status: response.status,
      content_type: response.content_type,
      byte_length: response.byte_length,
      exact_og_url: true,
      expected_page_heading: config.heading,
      expected_page_heading_present: true,
    },
    basic_metadata: {
      title: datasetSpecificTitle ? rawTitle : null,
      title_source: datasetSpecificTitle
        ? "official_og:title"
        : "not_exposed_as_dataset_specific_og:title",
      description:
        datasetSpecificDescription && rawDescription.length > descriptionLimit
          ? rawDescription.slice(0, descriptionLimit)
          : datasetSpecificDescription
            ? rawDescription
            : null,
      description_source: datasetSpecificDescription
        ? "official_og:description"
        : "not_exposed_as_dataset_specific_og:description",
      description_truncated:
        Boolean(datasetSpecificDescription) && rawDescription.length > descriptionLimit,
    },
    list_record_contract: [
      "type:id namespace",
      "title",
      "description",
      "classification",
      "provider_name",
      "organization_type",
      "source_modified_at",
      "formats",
      "keywords",
      "landing_url",
    ],
    caveat:
      "이 도구는 landing page의 exact URL·화면 표지와 공개 OG 기본 메타만 검증합니다. 원천 API 호출, 다운로드, 상세 페이지의 유형별 전체 스키마 파싱은 수행하지 않습니다.",
  });
}

export const dataGoKrLiveCatalogAdapter: SourceAdapter = {
  manifest: dataGoKrLiveCatalogManifest,
  searchDatasets: searchOfficialCatalog,
  getDatasetDetails: getOfficialLandingDetails,
};
