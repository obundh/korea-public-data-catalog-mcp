import { load } from "cheerio";

export type DataGoCatalogType = "FILE" | "API" | "STD" | "LINKED";

export interface DataGoCatalogRecord {
  external_id: string;
  record_type: DataGoCatalogType;
  title: string;
  description: string;
  classification: string;
  provider_name: string;
  organization_type: string;
  landing_url: string;
  source_modified_at: string | null;
  formats: string[];
  keywords: string[];
  payload: Record<string, unknown>;
}

export interface DataGoCatalogPage {
  type: DataGoCatalogType;
  page: number;
  url: string;
  html: string;
  records: DataGoCatalogRecord[];
  listedItemCount: number;
  listCount: number | null;
  standardMemberCount: number | null;
}

export const DATA_GO_CATALOG_TYPES = [
  "FILE",
  "API",
  "STD",
  "LINKED",
] as const satisfies readonly DataGoCatalogType[];

export const DATA_GO_CATALOG_TYPE_CONFIG: Record<
  DataGoCatalogType,
  {
    container: string;
    pathSuffix: "fileData.do" | "openapi.do" | "standard.do" | "linkedData.do";
    heading: string;
  }
> = {
  FILE: {
    container: "#fileDataList",
    pathSuffix: "fileData.do",
    heading: "데이터 상세",
  },
  API: {
    container: "#apiDataList",
    pathSuffix: "openapi.do",
    heading: "오픈API 상세",
  },
  STD: {
    container: "#stdDataList",
    pathSuffix: "standard.do",
    heading: "표준데이터 상세",
  },
  LINKED: {
    container: "#linkedDataList",
    pathSuffix: "linkedData.do",
    heading: "연계데이터 상세",
  },
};

const LIST_ORIGIN = "https://www.data.go.kr";
const LIST_PATH = "/tcs/dss/selectDataSetList.do";
const LIST_QUERY_KEYS = new Set([
  "dType",
  "keyword",
  "sort",
  "perPage",
  "currentPage",
]);

export function cleanDataGoText(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

function parseNonnegativeInteger(value: string, context: string): number {
  const text = cleanDataGoText(value);
  if (!/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/.test(text)) {
    throw new Error(`${context}: 안전한 정수 표기가 아닙니다: ${text}`);
  }
  const parsed = Number(text.replaceAll(",", ""));
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${context}: 안전한 0 이상 정수가 아닙니다: ${text}`);
  }
  return parsed;
}

function requiredSingleQuery(url: URL, name: string): string {
  const values = url.searchParams.getAll(name);
  if (values.length !== 1) {
    throw new Error(`data.go.kr 목록 URL의 ${name} 쿼리는 정확히 한 번 있어야 합니다.`);
  }
  return values[0]!;
}

function parseRequestContract(
  type: DataGoCatalogType,
  page: number,
  rawUrl: string,
): { keyword: string; perPage: number } {
  const url = new URL(rawUrl);
  if (url.origin !== LIST_ORIGIN || url.pathname !== LIST_PATH) {
    throw new Error(`${type} page ${page}: 공식 목록 URL이 아닙니다.`);
  }
  const queryKeys = [...url.searchParams.keys()];
  if (
    queryKeys.length !== LIST_QUERY_KEYS.size ||
    queryKeys.some((key) => !LIST_QUERY_KEYS.has(key))
  ) {
    throw new Error(
      `${type} page ${page}: 목록 URL 쿼리가 exact 계약과 다릅니다: ${queryKeys.join(",")}`,
    );
  }
  if (requiredSingleQuery(url, "dType") !== type) {
    throw new Error(`${type} page ${page}: dType이 요청 type과 다릅니다.`);
  }
  const keyword = requiredSingleQuery(url, "keyword");
  if (requiredSingleQuery(url, "sort") !== "updtDt") {
    throw new Error(`${type} page ${page}: sort는 updtDt여야 합니다.`);
  }
  const requestedPage = parseNonnegativeInteger(
    requiredSingleQuery(url, "currentPage"),
    `${type} currentPage`,
  );
  const perPage = parseNonnegativeInteger(
    requiredSingleQuery(url, "perPage"),
    `${type} perPage`,
  );
  if (requestedPage !== page || page < 1 || perPage < 1 || perPage > 500) {
    throw new Error(`${type} page ${page}: 페이지 요청 범위가 올바르지 않습니다.`);
  }
  return { keyword, perPage };
}

export function parseDataGoCatalogPage(
  type: DataGoCatalogType,
  page: number,
  url: string,
  html: string,
): DataGoCatalogPage {
  const request = parseRequestContract(type, page, url);
  const $ = load(html);
  const config = DATA_GO_CATALOG_TYPE_CONFIG[type];

  const echoed = {
    type: $("#search-form-d-type").attr("value"),
    keyword: $("#search-form-keyword").attr("value"),
    currentPage: $("#search-form-current-page").attr("value"),
    perPage: $("#search-form-per-page").attr("value"),
    sort: $('#statusFrm input[name="sort"]').attr("value"),
  };
  if (
    echoed.type !== type ||
    echoed.keyword !== request.keyword ||
    echoed.currentPage !== String(page) ||
    echoed.perPage !== String(request.perPage) ||
    echoed.sort !== "updtDt"
  ) {
    throw new Error(
      `${type} page ${page}: 공식 화면이 요청 type/keyword/page/perPage/sort를 그대로 반영하지 않았습니다.`,
    );
  }

  const heading = cleanDataGoText(
    $(`${config.container} .tit-group h3`).first().text(),
  );
  let listCount: number | null = null;
  let standardMemberCount: number | null = null;
  if (type === "STD") {
    const match = heading.match(/^표준데이터셋\s*([\d,]+)개\s*\(([\d,]+)건\)$/);
    if (match?.[1] && match[2]) {
      listCount = parseNonnegativeInteger(match[1], `${type} 목록 총계`);
      standardMemberCount = parseNonnegativeInteger(
        match[2],
        `${type} 기관별 행 총계`,
      );
    }
  } else {
    const headingPattern = {
      FILE: /^파일데이터\s*\(([\d,]+)건\)$/,
      API: /^오픈 API\s*\(([\d,]+)건\)$/,
      LINKED: /^연계데이터셋\s*\(([\d,]+)건\)$/,
    }[type];
    const match = heading.match(headingPattern);
    if (match?.[1]) {
      listCount = parseNonnegativeInteger(match[1], `${type} 목록 총계`);
    }
  }

  const records: DataGoCatalogRecord[] = [];
  const seenIds = new Set<string>();
  const listedItems = $(`${config.container} .result-list > ul > li`);
  listedItems.each((_index, element) => {
    const item = $(element);
    const detailLink = item
      .find(`dt a[href^="/data/"][href$="${config.pathSuffix}"]`)
      .first();
    const href = detailLink.attr("href") ?? "";
    const escapedSuffix = config.pathSuffix.replace(".", "\\.");
    const idMatch = href.match(
      new RegExp(
        `^/data/([A-Za-z0-9][A-Za-z0-9._-]{0,63})/${escapedSuffix}$`,
      ),
    );
    if (!idMatch?.[1]) return;

    const externalId = idMatch[1];
    if (seenIds.has(externalId)) {
      throw new Error(`${type} page ${page}: 중복 ID ${type}:${externalId}`);
    }
    seenIds.add(externalId);

    const findInfo = (label: string): string => {
      let value = "";
      item.find(".info-data p").each((_infoIndex, infoElement) => {
        const info = $(infoElement);
        if (cleanDataGoText(info.find(".tit").first().text()) === label) {
          const clone = info.clone();
          clone.find(".tit").remove();
          value = cleanDataGoText(clone.text());
        }
      });
      return value;
    };

    const labels = item
      .find(".tag-area .labelset")
      .toArray()
      .map((label) => cleanDataGoText($(label).text()))
      .filter(Boolean);
    const formats = detailLink
      .find(".tagset")
      .toArray()
      .map((format) => cleanDataGoText($(format).text()))
      .filter(Boolean);
    const keywordText = findInfo("키워드");
    const title = cleanDataGoText(detailLink.find(".title").first().text());
    const record: DataGoCatalogRecord = {
      external_id: externalId,
      record_type: type,
      title: title || externalId,
      description: cleanDataGoText(item.find("dd.publicDataDesc").first().text()),
      classification: labels[0] ?? "",
      provider_name: findInfo("제공기관"),
      organization_type: labels[1] ?? "",
      landing_url: new URL(href, LIST_ORIGIN).toString(),
      source_modified_at: findInfo("수정일") || null,
      formats: [...new Set(formats)],
      keywords: keywordText
        .split(",")
        .map(cleanDataGoText)
        .filter(Boolean),
      payload: {},
    };
    record.payload = {
      external_id: record.external_id,
      record_type: record.record_type,
      title: record.title,
      description: record.description,
      classification: record.classification,
      provider_name: record.provider_name,
      organization_type: record.organization_type,
      landing_url: record.landing_url,
      source_modified_at: record.source_modified_at,
      formats: record.formats,
      keywords: record.keywords,
    };
    records.push(record);
  });

  if (records.length !== listedItems.length) {
    throw new Error(
      `${type} page ${page}: parsed ${records.length} of ${listedItems.length} listed items`,
    );
  }
  if (listCount !== null) {
    const expectedRows = Math.max(
      0,
      Math.min(request.perPage, listCount - (page - 1) * request.perPage),
    );
    if (records.length !== expectedRows) {
      throw new Error(
        `${type} page ${page}: 총계 ${listCount}와 페이지 크기 ${request.perPage}가 요구하는 ${expectedRows}행 대신 ${records.length}행입니다.`,
      );
    }
  }

  return {
    type,
    page,
    url,
    html,
    records,
    listedItemCount: listedItems.length,
    listCount,
    standardMemberCount,
  };
}
