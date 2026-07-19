import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { load, type CheerioAPI } from "cheerio";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

const SOURCE_ID = "vworld";
const PORTAL_ORIGIN = "https://www.vworld.kr";
const API_ORIGIN = "https://api.vworld.kr";
const API_REFERENCE_URL = `${PORTAL_ORIGIN}/dev/v4apiRefer.do`;
const MENU_URL = `${PORTAL_ORIGIN}/v4po_menu_a001.do`;
const DOWNLOAD_CATALOG_URL = `${PORTAL_ORIGIN}/dtmk/dtmk_ntads_s001.do`;
const NATIONAL_API_LIST_URL = `${PORTAL_ORIGIN}/dtna/dtna_apiSvcList_s001.do`;
const WMS_V1_URL = `${PORTAL_ORIGIN}/dev/v4dv_wmsguide_s001.do`;
const WMS_V2_URL = `${PORTAL_ORIGIN}/dev/v4dv_wmsguide2_s001.do`;
const DATA_V1_LIST_URL = `${PORTAL_ORIGIN}/dev/v4dv_2ddataguide_s001.do`;
const DATA_V2_LIST_URL = `${PORTAL_ORIGIN}/dev/v4dv_2ddataguide2_s001.do`;
const CATALOG_GUIDE_URL = `${PORTAL_ORIGIN}/dev/v4dv_catalogguide_s001.do`;
const CATALOG_CLASS_URL = `${API_ORIGIN}/ned/dtmk/getGidList.do?format=xml`;
const RECORD_TYPES = [
  "VWORLD_API_FAMILY",
  "VWORLD_API_VARIANT",
  "VWORLD_CATALOG_OPERATION",
  "VWORLD_DOWNLOAD_CLASS",
  "VWORLD_DOWNLOAD_DATASET",
  "VWORLD_DOWNLOAD_RESOURCE",
  "VWORLD_DOWNLOAD_LAYER",
  "VWORLD_2D_DATA_SERVICE",
  "VWORLD_WMS_WFS_LAYER",
  "VWORLD_NATIONAL_KEY_API",
] as const;

type RecordType = (typeof RECORD_TYPES)[number];
type ChecklistStatus =
  "ACCESS_EVIDENCE_READY" | "BLOCKED_AUTH" | "NON_DATA_RECORD_CONFIRMED";

interface CollectorConfig {
  epochId: string;
  apiKey: string | null;
  portalSessionCookie: string | null;
  concurrency: number;
  historyStart: string;
  historyEnd: string;
}

interface SavedArtifact {
  officialUrl: string;
  localPath: string;
  sha256: string;
  rowCount: number | null;
}

interface InventoryRecord {
  externalId: string;
  recordType: RecordType;
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  checklistStatus: ChecklistStatus;
  payload: Record<string, unknown>;
}

export interface VworldApiVariant {
  label: string;
  href: string;
}

export interface VworldApiFamily {
  title: string;
  description: string;
  variants: VworldApiVariant[];
}

export interface VworldDownloadDataset {
  serviceCode: string;
  datasetId: string;
  title: string;
  description: string;
  classifications: string[];
  formats: string[];
  provider: string;
  baseDate: string | null;
  modifiedDate: string | null;
  landingUrl: string;
  rawFields: Record<string, string>;
}

export interface DownloadCatalogPage {
  page: number;
  totalPages: number;
  reportedTotal: number;
  datasets: VworldDownloadDataset[];
}

export interface VworldDataService {
  version: "1" | "2";
  serviceKey: string;
  serviceId: string;
  title: string;
  classification: string;
  provider: string;
  modifiedDate: string | null;
  landingUrl: string;
}

export interface DataServicePage {
  page: number;
  totalPages: number;
  reportedTotal: number;
  services: VworldDataService[];
}

export interface VworldNationalApi {
  apiNumber: string;
  title: string;
  classificationPath: string[];
  formats: string[];
  description: string;
  baseDate: string | null;
  landingUrl: string;
}

export interface NationalApiPage {
  page: number;
  totalPages: number;
  reportedTotal: number;
  operations: VworldNationalApi[];
}

export interface VworldOgcLayer {
  version: "1" | "2";
  classification: string;
  title: string;
  wmsName: string;
  wfsName: string;
  styles: Array<{ name: string; note: string }>;
}

export interface OgcLayerPage {
  reportedTotal: number;
  physicalRows: number;
  layers: VworldOgcLayer[];
}

export interface VworldDownloadResource {
  parentServiceCode: string;
  parentDatasetId: string;
  downloadDatasetId: string;
  fileNumber: string;
  title: string;
  formats: string[];
  geographicLabels: string[];
  sizeText: string;
  resourceKind: string;
  baseDate: string | null;
  modifiedDate: string | null;
  downloadPathTemplate: string;
}

export interface VworldDownloadLayer {
  layerId: string;
  dimension: string;
  title: string;
}

export interface DownloadDetailPage {
  reportedTotal: number;
  page: number;
  totalPages: number;
  resources: VworldDownloadResource[];
  layers: VworldDownloadLayer[];
}

interface CatalogXmlPage {
  page: number;
  pageSize: number;
  reportedTotal: number;
  rows: Array<Record<string, string>>;
}

export type VworldCatalogOperationModeId =
  | "list_download_classes"
  | "list_download_datasets"
  | "list_download_resources_by_dataset_id"
  | "search_download_resources_by_name";

export interface VworldCatalogGuideField {
  name: string;
  description: string;
  documented_values: string;
}

export interface VworldCatalogOperationMode {
  operation_id: VworldCatalogOperationModeId;
  title: string;
  required_parameters: string[];
  optional_parameters: string[];
}

export interface VworldCatalogEndpointContract {
  source_operation_id: "getGidList" | "getGidDsList" | "getDatasetList";
  title: string;
  method: "GET";
  endpoint: string;
  formats: ["json", "xml"];
  request_fields: VworldCatalogGuideField[];
  response_fields: VworldCatalogGuideField[];
  operation_modes: VworldCatalogOperationMode[];
}

export interface VworldCatalogGuideContract {
  endpoint_count: 3;
  operation_mode_count: 4;
  endpoints: VworldCatalogEndpointContract[];
}

interface PersistResult {
  newCount: number;
  changedCount: number;
  missingCount: number;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function clean(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalizeVworldPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeVworldPayload);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .sort(compareStrings)
      .map((key) => [key, canonicalizeVworldPayload(object[key])]),
  );
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeVworldPayload(value));
}

function positiveInteger(value: string | undefined, context: string): number {
  const parsed = Number((value ?? "").replaceAll(",", ""));
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(
      `${context} must be a positive integer; got ${JSON.stringify(value)}`,
    );
  }
  return parsed;
}

function nonnegativeInteger(
  value: string | undefined,
  context: string,
): number {
  const parsed = Number((value ?? "").replaceAll(",", ""));
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(
      `${context} must be a nonnegative integer; got ${JSON.stringify(value)}`,
    );
  }
  return parsed;
}

function labelMap($: CheerioAPI, root: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  $(root as never)
    .find(".txt > span")
    .each((_index, element) => {
      const label = clean($(element).clone().find("em").remove().end().text());
      const value = clean($(element).find("em").text());
      if (label !== "") {
        result[label] = value;
      }
    });
  return result;
}

function parseCountText(
  text: string,
  context: string,
): {
  total: number;
  page: number;
  totalPages: number;
} {
  const normalized = clean(text);
  const totalMatches = [...normalized.matchAll(/([\d,]+)\s*(?:건|items?)/gi)];
  const totalMatch = totalMatches.at(-1) ?? null;
  const pageMatch = /([\d,]+)\s*\/\s*([\d,]+)\s*(?:page)?/i.exec(normalized);
  if (totalMatch === null || pageMatch === null) {
    throw new Error(
      `${context}: cannot parse total/page count from ${JSON.stringify(normalized)}`,
    );
  }
  return {
    total: nonnegativeInteger(totalMatch[1], `${context}.total`),
    page: positiveInteger(pageMatch[1], `${context}.page`),
    totalPages: positiveInteger(pageMatch[2], `${context}.totalPages`),
  };
}

export function parseApiReferencePage(html: string): VworldApiFamily[] {
  const $ = load(html);
  const families: VworldApiFamily[] = [];
  $("article.content .list > ul > li").each((_index, element) => {
    const title = clean($(element).find(".tit").first().text());
    if (title === "") return;
    const variants = $(element)
      .find("a[href]")
      .map((_linkIndex, link) => ({
        label: clean($(link).text()),
        href: new URL($(link).attr("href") ?? "", PORTAL_ORIGIN).toString(),
      }))
      .get();
    if (variants.length === 0) {
      throw new Error(`VWorld API family ${title} has no reference variants`);
    }
    families.push({
      title,
      description: clean(
        $(element).find(".con").first().attr("title") ??
          $(element).find(".con").first().text(),
      ),
      variants,
    });
  });
  if (families.length === 0) {
    throw new Error("VWorld API reference page contained no API families");
  }
  return families;
}

export function parseDownloadCatalogPage(
  html: string,
  expectedPage: number,
): DownloadCatalogPage {
  const $ = load(html);
  const countText = clean($("#eForm .count").first().text());
  const parsed = parseCountText(
    countText,
    `download catalog page ${expectedPage}`,
  );
  if (parsed.page !== expectedPage) {
    throw new Error(
      `download catalog requested page ${expectedPage} but page reports ${parsed.page}`,
    );
  }
  const datasets: VworldDownloadDataset[] = [];
  $("#eForm .list > ul > li > a.item").each((_index, element) => {
    const href = $(element).attr("href") ?? "";
    const identity = /goDetail\('([^']+)',\s*'([^']+)'\)/.exec(href);
    if (identity === null) {
      throw new Error(
        `download catalog item is missing goDetail identity: ${href}`,
      );
    }
    const fields = labelMap($, element);
    const serviceCode = identity[1] ?? "";
    const datasetId = identity[2] ?? "";
    datasets.push({
      serviceCode,
      datasetId,
      title: clean($(element).find(".tit").first().text()),
      description: clean($(element).find(".con").first().text()),
      classifications: $(element)
        .find(".path span")
        .map((_i, item) => clean($(item).text()))
        .get()
        .filter(Boolean),
      formats: $(element)
        .find(".format span")
        .map((_i, item) => clean($(item).text()))
        .get()
        .filter(Boolean),
      provider: fields["기관"] ?? "",
      baseDate: fields["기준일"] || null,
      modifiedDate: fields["갱신일"] || null,
      landingUrl: `${PORTAL_ORIGIN}/dtmk/dtmk_ntads_s002.do?svcCde=${encodeURIComponent(serviceCode)}&dsId=${encodeURIComponent(datasetId)}`,
      rawFields: fields,
    });
  });
  const expectedRows = Math.min(
    10,
    Math.max(0, parsed.total - (expectedPage - 1) * 10),
  );
  if (datasets.length !== expectedRows) {
    throw new Error(
      `download catalog page ${expectedPage}: expected ${expectedRows} rows, parsed ${datasets.length}`,
    );
  }
  return {
    page: parsed.page,
    totalPages: parsed.totalPages,
    reportedTotal: parsed.total,
    datasets,
  };
}

const VOLATILE_DOWNLOAD_DATASET_FIELDS = new Set(["다운로드", "문의", "조회"]);

export function stableDownloadDatasetFields(
  fields: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).filter(
      ([label]) => !VOLATILE_DOWNLOAD_DATASET_FIELDS.has(label),
    ),
  );
}

function parseServiceListPage(
  html: string,
  version: "1" | "2",
  expectedPage: number,
): DataServicePage {
  const $ = load(html);
  const parsed = parseCountText(
    $("article.content .count").first().text(),
    `2D data v${version} page ${expectedPage}`,
  );
  if (parsed.page !== expectedPage) {
    throw new Error(
      `2D data v${version}: requested page ${expectedPage}, got ${parsed.page}`,
    );
  }
  const services: VworldDataService[] = [];
  $("article.content .list > ul > li > a.item.row").each((_index, element) => {
    const href = $(element).attr("href") ?? "";
    const identity = /goDetail\('([^']+)'\)/.exec(href);
    if (identity === null) {
      throw new Error(
        `2D data v${version} item lacks service identity: ${href}`,
      );
    }
    const fields = labelMap($, element);
    const serviceKey = identity[1] ?? "";
    services.push({
      version,
      serviceKey,
      serviceId: fields["서비스ID"] ?? "",
      title: clean($(element).find(".tit").first().text()),
      classification: clean($(element).find(".cate").first().text()),
      provider: fields["제공처"] ?? "",
      modifiedDate: fields["갱신일"] || null,
      landingUrl: `${PORTAL_ORIGIN}/dev/${version === "1" ? "v4dv_2ddataguide_s002.do" : "v4dv_2ddataguide2_s002.do"}?svcIde=${encodeURIComponent(serviceKey)}&apiVer=${version}`,
    });
  });
  const expectedRows = Math.min(
    10,
    Math.max(0, parsed.total - (expectedPage - 1) * 10),
  );
  if (services.length !== expectedRows) {
    throw new Error(
      `2D data v${version} page ${expectedPage}: expected ${expectedRows}, parsed ${services.length}`,
    );
  }
  return {
    page: parsed.page,
    totalPages: parsed.totalPages,
    reportedTotal: parsed.total,
    services,
  };
}

export function parseDataServicePageV1(
  html: string,
  expectedPage: number,
): DataServicePage {
  return parseServiceListPage(html, "1", expectedPage);
}

export function parseDataServicePageV2(
  html: string,
  expectedPage: number,
): DataServicePage {
  return parseServiceListPage(html, "2", expectedPage);
}

export function parseNationalApiPage(
  html: string,
  expectedPage: number,
): NationalApiPage {
  const $ = load(html);
  const parsed = parseCountText(
    $("article.content .count").first().text(),
    `national API page ${expectedPage}`,
  );
  if (parsed.page !== expectedPage) {
    throw new Error(
      `national API requested page ${expectedPage}, got ${parsed.page}`,
    );
  }
  const operations: VworldNationalApi[] = [];
  $("article.content .list > ul > li > a.item").each((_index, element) => {
    const href = $(element).attr("href") ?? "";
    const identity = /goDetail\('([^']+)'\)/.exec(href);
    if (identity === null) {
      throw new Error(`national API item lacks apiNum: ${href}`);
    }
    const fields = labelMap($, element);
    const apiNumber = identity[1] ?? "";
    operations.push({
      apiNumber,
      title: clean($(element).find(".tit").first().text()),
      classificationPath: $(element)
        .find(".path span")
        .map((_i, item) => clean($(item).text()))
        .get()
        .filter(Boolean),
      formats: $(element)
        .find(".format span")
        .map((_i, item) => clean($(item).text()))
        .get()
        .filter(Boolean),
      description: clean($(element).find(".con").first().text()),
      baseDate: fields["기준일"] || null,
      landingUrl: `${PORTAL_ORIGIN}/dtna/dtna_apiSvcFc_s001.do?apiNum=${encodeURIComponent(apiNumber)}`,
    });
  });
  const expectedRows = Math.min(
    10,
    Math.max(0, parsed.total - (expectedPage - 1) * 10),
  );
  if (operations.length !== expectedRows) {
    throw new Error(
      `national API page ${expectedPage}: expected ${expectedRows}, parsed ${operations.length}`,
    );
  }
  return {
    page: parsed.page,
    totalPages: parsed.totalPages,
    reportedTotal: parsed.total,
    operations,
  };
}

function expandHtmlTable($: CheerioAPI, table: unknown): string[][] {
  const spans = new Map<number, { value: string; endRow: number }>();
  const rows: string[][] = [];
  $(table as never)
    .find("tr")
    .each((rowIndex, rowElement) => {
      const row: string[] = [];
      for (const [column, span] of spans) {
        if (span.endRow >= rowIndex) row[column] = span.value;
      }
      let column = 0;
      $(rowElement)
        .children("th,td")
        .each((_cellIndex, cell) => {
          while (row[column] !== undefined) column += 1;
          const value = clean($(cell).text());
          row[column] = value;
          const rowspan = Number($(cell).attr("rowspan") ?? "1");
          if (!Number.isSafeInteger(rowspan) || rowspan < 1) {
            throw new Error(
              `invalid HTML table rowspan ${JSON.stringify($(cell).attr("rowspan"))}`,
            );
          }
          if (rowspan > 1) {
            spans.set(column, { value, endRow: rowIndex + rowspan - 1 });
          }
          column += 1;
        });
      rows.push(row);
    });
  return rows;
}

export function parseOgcLayerReference(
  html: string,
  version: "1" | "2",
): OgcLayerPage {
  const $ = load(html);
  const articleText = clean($("article.content").text());
  const reportedMatch = /169\s*종/.exec(articleText);
  if (reportedMatch === null) {
    throw new Error(
      `WMS/WFS v${version} reference does not report 169 targets`,
    );
  }
  const table = $("article.content table").first();
  const grid = expandHtmlTable($, table);
  const header = grid[0] ?? [];
  if (header.slice(0, 4).join("|") !== "구분|한글명칭|WMS명|WFS명") {
    throw new Error(
      `WMS/WFS v${version} layer table header changed: ${header.join("|")}`,
    );
  }
  const values = new Map<string, VworldOgcLayer>();
  for (const row of grid.slice(1)) {
    const [
      classification = "",
      title = "",
      wmsName = "",
      wfsName = "",
      style = "",
      note = "",
    ] = row;
    // Some official targets are intentionally exposed by only one OGC protocol
    // (for example, lt_c_spbd has a WMS name but no WFS name).  The row is
    // incomplete only when it has no title or neither protocol has an ID.
    if (title === "" || (wmsName === "" && wfsName === "")) {
      throw new Error(
        `WMS/WFS v${version} incomplete layer row: ${JSON.stringify(row)}`,
      );
    }
    const key = `${title}\0${wmsName}\0${wfsName}`;
    const existing = values.get(key);
    if (existing === undefined) {
      values.set(key, {
        version,
        classification,
        title,
        wmsName,
        wfsName,
        styles: [{ name: style, note }],
      });
    } else if (
      !existing.styles.some(
        (entry) => entry.name === style && entry.note === note,
      )
    ) {
      existing.styles.push({ name: style, note });
    }
  }
  const layers = [...values.values()]
    .map((layer) => ({
      ...layer,
      styles: layer.styles.sort((left, right) =>
        compareStrings(
          `${left.name}\0${left.note}`,
          `${right.name}\0${right.note}`,
        ),
      ),
    }))
    .sort((left, right) =>
      compareStrings(
        `${left.classification}\0${left.title}`,
        `${right.classification}\0${right.title}`,
      ),
    );
  if (layers.length !== 169) {
    throw new Error(
      `WMS/WFS v${version}: reported 169 unique targets, parsed ${layers.length}`,
    );
  }
  return {
    reportedTotal: 169,
    physicalRows: Math.max(0, grid.length - 1),
    layers,
  };
}

function parseDownloadCount($: CheerioAPI): {
  total: number;
  page: number;
  totalPages: number;
} {
  const candidates = $("article.article.space.download .count")
    .map((_index, element) => clean($(element).text()))
    .get();
  const paged = candidates.find((value) =>
    /\d+\s*\/\s*\d+\s*page/i.test(value),
  );
  if (paged === undefined) {
    return { total: 0, page: 1, totalPages: 1 };
  }
  return parseCountText(paged, "download detail");
}

export function parseDownloadDetailPage(
  html: string,
  serviceCode: string,
  datasetId: string,
): DownloadDetailPage {
  const $ = load(html);
  const count = parseDownloadCount($);
  const resources: VworldDownloadResource[] = [];
  $("article.article.space.download .list.bd.box > ul > li").each(
    (_index, element) => {
      const item = $(element);
      const onclick =
        item.find("button[onclick*='listFnc.download']").attr("onclick") ?? "";
      const identity =
        /listFnc\.download\('([^']+)',\s*'([^']+)',\s*'([^']+)'\s*\)/.exec(
          onclick,
        );
      if (identity === null) {
        throw new Error(
          `download detail ${serviceCode}/${datasetId} resource lacks download identity: ${onclick}`,
        );
      }
      const fields = labelMap($, element);
      const downloadDatasetId = identity[1] ?? "";
      const fileNumber = identity[2] ?? "";
      resources.push({
        parentServiceCode: serviceCode,
        parentDatasetId: datasetId,
        downloadDatasetId,
        fileNumber,
        title: clean(item.find(".tit").first().text()),
        formats: item
          .find(".format span")
          .map((_i, entry) => clean($(entry).text()))
          .get()
          .filter(Boolean),
        geographicLabels: item
          .find(".path span")
          .map((_i, entry) => clean($(entry).text()))
          .get()
          .filter(Boolean),
        sizeText: fields["용량"] ?? identity[3] ?? "",
        resourceKind: fields["구분"] ?? "",
        baseDate: fields["기준일"] || null,
        modifiedDate: fields["갱신일"] || null,
        downloadPathTemplate:
          serviceCode === "NA"
            ? `/dtmk/downloadResourceFile.do?ds_id=${encodeURIComponent(downloadDatasetId)}&fileNo=${encodeURIComponent(fileNumber)}`
            : `/dtmk/downloadResourceFile.do?ds_id=${encodeURIComponent(datasetId)}&fileNo=${encodeURIComponent(fileNumber)}`,
      });
    },
  );
  if (count.total === 0 && resources.length !== 0) {
    throw new Error(
      `download detail ${serviceCode}/${datasetId}: resources exist without a reported count`,
    );
  }
  const layers: VworldDownloadLayer[] = [];
  const layerSeen = new Set<string>();
  for (const match of html.matchAll(
    /fn_lyrMapPopup\('([^']+)',\s*'([^']+)'\)/g,
  )) {
    const layerId = match[1] ?? "";
    const dimension = match[2] ?? "";
    const key = `${layerId}\0${dimension}`;
    if (layerSeen.has(key)) continue;
    layerSeen.add(key);
    const button = $("button")
      .filter((_index, element) =>
        ($(element).attr("onclick") ?? "").includes(
          `fn_lyrMapPopup('${layerId}','${dimension}')`,
        ),
      )
      .first();
    const title =
      clean(button.closest("li").find(".tit").first().text()) ||
      `${layerId} ${dimension}`;
    layers.push({ layerId, dimension, title });
  }
  return {
    reportedTotal: count.total,
    page: count.page,
    totalPages: count.totalPages,
    resources,
    layers: layers.sort((left, right) =>
      compareStrings(
        `${left.layerId}\0${left.dimension}`,
        `${right.layerId}\0${right.dimension}`,
      ),
    ),
  };
}

function parseXmlPage(xml: string, context: string): CatalogXmlPage {
  const $ = load(xml, { xmlMode: true });
  const response = $("response").first();
  if (response.length === 0) {
    throw new Error(`${context}: missing response element`);
  }
  const page = positiveInteger(
    clean(response.children("pageNo").first().text()) || "1",
    `${context}.pageNo`,
  );
  const pageSize = positiveInteger(
    clean(response.children("numOfRows").first().text()) || "1",
    `${context}.numOfRows`,
  );
  const reportedTotal = nonnegativeInteger(
    clean(response.children("totalCount").first().text()) || "0",
    `${context}.totalCount`,
  );
  const rows: Array<Record<string, string>> = [];
  response
    .children("list")
    .children("data")
    .each((_index, element) => {
      const row: Record<string, string> = {};
      $(element)
        .children()
        .each((_fieldIndex, field) => {
          const name = field.tagName;
          if (row[name] !== undefined) {
            throw new Error(`${context}: duplicate field ${name} in one row`);
          }
          row[name] = clean($(field).text());
        });
      rows.push(row);
    });
  const expected = Math.min(
    pageSize,
    Math.max(0, reportedTotal - (page - 1) * pageSize),
  );
  if (rows.length !== expected) {
    throw new Error(
      `${context}: expected ${expected} rows, parsed ${rows.length}`,
    );
  }
  return { page, pageSize, reportedTotal, rows };
}

function parseCatalogGuideFieldTable(
  $: CheerioAPI,
  heading: string,
  expectedNames: readonly string[],
): VworldCatalogGuideField[] {
  const headings = $("article.content .headline")
    .filter((_index, element) => clean($(element).text()) === heading)
    .toArray();
  if (headings.length !== 1) {
    throw new Error(
      `VWorld catalog guide expected one ${JSON.stringify(heading)} heading, found ${headings.length}`,
    );
  }
  const table = $(headings[0] as never)
    .next(".grid")
    .find("table")
    .first();
  if (table.length !== 1) {
    throw new Error(
      `VWorld catalog guide ${JSON.stringify(heading)} is missing its field table`,
    );
  }
  const header = table
    .find("thead tr")
    .first()
    .children("th,td")
    .map((_index, cell) => clean($(cell).text()))
    .get();
  if (header.join("\0") !== ["요청변수", "설명", "값"].join("\0")) {
    throw new Error(
      `VWorld catalog guide ${JSON.stringify(heading)} field header changed: ${JSON.stringify(header)}`,
    );
  }
  const fields = table
    .find("tbody tr")
    .map((_index, row) => {
      const cells = $(row)
        .children("th,td")
        .map((_cellIndex, cell) => clean($(cell).text()))
        .get();
      if (cells.length !== 3 || !cells[0] || !cells[1]) {
        throw new Error(
          `VWorld catalog guide ${JSON.stringify(heading)} has a malformed field row: ${JSON.stringify(cells)}`,
        );
      }
      return {
        name: cells[0],
        description: cells[1],
        documented_values: cells[2] ?? "",
      };
    })
    .get();
  if (
    fields.map((field) => field.name).join("\0") !== expectedNames.join("\0") ||
    new Set(fields.map((field) => field.name)).size !== fields.length
  ) {
    throw new Error(
      `VWorld catalog guide ${JSON.stringify(heading)} fields changed: ` +
        `${JSON.stringify(fields.map((field) => field.name))}`,
    );
  }
  return fields;
}

function catalogGuideEndpointTemplate(
  value: string,
  expectedPath: string,
  expectedQueryNames: readonly string[],
): void {
  const match = /^https:\/\/api\.vworld\.kr([^?]+)\?(.+)$/u.exec(value);
  if (!match?.[1] || !match[2] || match[1] !== expectedPath) {
    throw new Error(
      `VWorld catalog guide endpoint changed: ${JSON.stringify(value)}`,
    );
  }
  const queryNames = match[2]
    .split("&")
    .map((part) => part.split("=", 1)[0] ?? "");
  if (queryNames.join("\0") !== expectedQueryNames.join("\0")) {
    throw new Error(
      `VWorld catalog guide query signature changed for ${expectedPath}: ${JSON.stringify(queryNames)}`,
    );
  }
}

/**
 * Parses the one official unauthenticated download-catalog guide. The portal
 * documents three physical endpoints; getDatasetList has two mutually
 * exclusive semantic request modes, so the source MCP exposes four modes.
 */
export function parseVworldCatalogGuide(
  html: string,
): VworldCatalogGuideContract {
  const $ = load(html);
  const requestFields = parseCatalogGuideFieldTable($, "요청 파라미터", [
    "gid_cd",
    "ds_id",
    "ds_nm",
    "pageNo",
    "numOfRows",
    "format",
  ]);
  const responseFields = {
    getGidList: parseCatalogGuideFieldTable($, "분류체계 정보 응답결과", [
      "gid_cd",
      "gid_nm",
    ]),
    getGidDsList: parseCatalogGuideFieldTable($, "데이터셋명 응답결과", [
      "ds_id",
      "ds_nm",
      "sicd_nm",
      "org_nm",
      "cls_kd_nm",
      "sics_cd",
      "dta_dc",
      "link_url",
    ]),
    getDatasetList: parseCatalogGuideFieldTable($, "리소스 응답결과", [
      "sicd_nm",
      "org_nm",
      "cls_kd_nm",
      "ds_nm",
      "table_id",
      "org_file_nm",
      "upd_dt",
      "link_url",
      "dta_dc",
    ]),
  };
  // Keep the official nine-field resource response list explicit so any
  // addition or removal becomes a re-audit boundary.
  if (responseFields.getDatasetList.length !== 9) {
    throw new Error(
      `VWorld getDatasetList response field count changed: ${responseFields.getDatasetList.length}`,
    );
  }

  const templates = $("article.content .note.bd .codetxt code")
    .map((_index, code) => clean($(code).text()))
    .get();
  if (templates.length !== 4 || new Set(templates).size !== 4) {
    throw new Error(
      `VWorld catalog guide expected four unique request templates, found ${templates.length}/${new Set(templates).size}`,
    );
  }
  catalogGuideEndpointTemplate(templates[0] ?? "", "/ned/dtmk/getGidList.do", [
    "format",
  ]);
  catalogGuideEndpointTemplate(
    templates[1] ?? "",
    "/ned/dtmk/getGidDsList.do",
    ["format", "gid_cd"],
  );
  catalogGuideEndpointTemplate(
    templates[2] ?? "",
    "/ned/dtmk/getDatasetList.do",
    ["format", "gid_cd", "ds_id"],
  );
  catalogGuideEndpointTemplate(
    templates[3] ?? "",
    "/ned/dtmk/getDatasetList.do",
    ["format", "ds_nm"],
  );
  const fieldByName = new Map(
    requestFields.map((field) => [field.name, field]),
  );
  const selectRequestFields = (
    names: readonly string[],
  ): VworldCatalogGuideField[] =>
    names.map((name) => {
      const field = fieldByName.get(name);
      if (!field)
        throw new Error(
          `VWorld catalog guide request field is missing: ${name}`,
        );
      return field;
    });
  const formats = fieldByName.get("format")?.documented_values ?? "";
  if (!/xml/iu.test(formats) || !/json/iu.test(formats)) {
    throw new Error(
      `VWorld catalog guide format values changed: ${JSON.stringify(formats)}`,
    );
  }
  if (
    !/01\s*~\s*16/u.test(fieldByName.get("gid_cd")?.documented_values ?? "")
  ) {
    throw new Error(
      "VWorld catalog guide gid_cd no longer documents the exact 01~16 range",
    );
  }
  if (!/1000/u.test(fieldByName.get("numOfRows")?.documented_values ?? "")) {
    throw new Error(
      "VWorld catalog guide numOfRows no longer documents the 1000 maximum",
    );
  }

  const endpoints: VworldCatalogEndpointContract[] = [
    {
      source_operation_id: "getGidList",
      title: "다운로드 분류체계 목록",
      method: "GET",
      endpoint: `${API_ORIGIN}/ned/dtmk/getGidList.do`,
      formats: ["json", "xml"],
      request_fields: selectRequestFields(["format"]),
      response_fields: responseFields.getGidList,
      operation_modes: [
        {
          operation_id: "list_download_classes",
          title: "다운로드 분류체계 목록",
          required_parameters: [],
          optional_parameters: ["format"],
        },
      ],
    },
    {
      source_operation_id: "getGidDsList",
      title: "분류체계별 다운로드 데이터셋 목록",
      method: "GET",
      endpoint: `${API_ORIGIN}/ned/dtmk/getGidDsList.do`,
      formats: ["json", "xml"],
      request_fields: selectRequestFields([
        "gid_cd",
        "pageNo",
        "numOfRows",
        "format",
      ]),
      response_fields: responseFields.getGidDsList,
      operation_modes: [
        {
          operation_id: "list_download_datasets",
          title: "분류체계별 다운로드 데이터셋 목록",
          required_parameters: ["gid_cd"],
          optional_parameters: ["pageNo", "numOfRows", "format"],
        },
      ],
    },
    {
      source_operation_id: "getDatasetList",
      title: "다운로드 데이터셋 리소스 목록",
      method: "GET",
      endpoint: `${API_ORIGIN}/ned/dtmk/getDatasetList.do`,
      formats: ["json", "xml"],
      request_fields: selectRequestFields([
        "gid_cd",
        "ds_id",
        "ds_nm",
        "pageNo",
        "numOfRows",
        "format",
      ]),
      response_fields: responseFields.getDatasetList,
      operation_modes: [
        {
          operation_id: "list_download_resources_by_dataset_id",
          title: "데이터셋 ID로 다운로드 리소스 목록 조회",
          required_parameters: ["gid_cd", "ds_id"],
          optional_parameters: ["pageNo", "numOfRows", "format"],
        },
        {
          operation_id: "search_download_resources_by_name",
          title: "데이터셋명으로 다운로드 리소스 검색",
          required_parameters: ["ds_nm"],
          optional_parameters: ["pageNo", "numOfRows", "format"],
        },
      ],
    },
  ];
  if (
    new Set(endpoints.map((endpoint) => endpoint.endpoint)).size !== 3 ||
    endpoints.flatMap((endpoint) => endpoint.operation_modes).length !== 4
  ) {
    throw new Error("VWorld catalog guide endpoint/mode cardinality changed");
  }
  return { endpoint_count: 3, operation_mode_count: 4, endpoints };
}

export function parseCatalogClassXml(
  xml: string,
): Array<{ code: string; title: string }> {
  const $ = load(xml, { xmlMode: true });
  const rows = $("response > list > data")
    .map((_index, element) => ({
      code: clean($(element).children("gid_cd").text()),
      title: clean($(element).children("gid_nm").text()),
    }))
    .get();
  const expectedCodes = Array.from({ length: 16 }, (_value, index) =>
    String(index + 1).padStart(2, "0"),
  );
  if (
    rows.length !== 16 ||
    rows.map((row) => row.code).join("\0") !== expectedCodes.join("\0") ||
    new Set(rows.map((row) => row.title)).size !== 16 ||
    rows.some((row) => row.title === "")
  ) {
    throw new Error(
      `VWorld catalog classification expected 16 unique rows, parsed ${rows.length}`,
    );
  }
  return rows;
}

export function extractVworldEndpoints(html: string): string[] {
  const $ = load(html);
  // Developer guides use `article.content`, while the national-key API
  // details use a plain `article` and put the request address in the custom
  // `<e id="requestUrl">` element.  Restricting extraction to the content
  // article(s) avoids navigation URLs while covering both official layouts.
  const text = $("article.content, article.article, article")
    .map((_index, article) => clean($(article).text()))
    .get()
    .join("\n");
  const matches =
    text.match(/https?:\/\/(?:api|apis|map)\.vworld\.kr\/[^\s]+/gi) ?? [];
  return [
    ...new Set(
      matches.map((value) =>
        value
          .replace(
            /(?:apiKey|key)=([^&\[\s]+)/gi,
            (_whole, secret: string) =>
              `key=${secret === "?apiKey" ? "{VWORLD_API_KEY}" : "{VWORLD_API_KEY}"}`,
          )
          .replace(/[),.;]+$/, ""),
      ),
    ),
  ].sort(compareStrings);
}

function safeFilePart(value: string): string {
  return (
    value
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 140) || "artifact"
  );
}

function readConfig(): CollectorConfig {
  const concurrency = Number(process.env.VWORLD_CRAWL_CONCURRENCY ?? "12");
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 32
  ) {
    throw new Error(
      "VWORLD_CRAWL_CONCURRENCY must be an integer from 1 through 32",
    );
  }
  const historyStart =
    process.env.VWORLD_DOWNLOAD_HISTORY_START?.trim() || "1900-01-01";
  const historyEnd =
    process.env.VWORLD_DOWNLOAD_HISTORY_END?.trim() ||
    new Date().toISOString().slice(0, 10);
  for (const [name, value] of [
    ["VWORLD_DOWNLOAD_HISTORY_START", historyStart],
    ["VWORLD_DOWNLOAD_HISTORY_END", historyEnd],
  ] as const) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
      throw new Error(`${name} must use YYYY-MM-DD`);
  }
  if (historyStart > historyEnd) {
    throw new Error(
      "VWORLD_DOWNLOAD_HISTORY_START cannot be after VWORLD_DOWNLOAD_HISTORY_END",
    );
  }
  return {
    epochId: process.env.CENSUS_EPOCH_ID?.trim() || "kr-public-data-2026-07-18",
    apiKey: process.env.VWORLD_API_KEY?.trim() || null,
    portalSessionCookie:
      process.env.VWORLD_PORTAL_SESSION_COOKIE?.trim() || null,
    concurrency,
    historyStart,
    historyEnd,
  };
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  async function consume(): Promise<void> {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= values.length) return;
      results[index] = await worker(values[index] as T, index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, () =>
      consume(),
    ),
  );
  return results;
}

function redactSecrets(value: string, config: CollectorConfig): string {
  let result = value;
  for (const secret of [config.apiKey, config.portalSessionCookie]) {
    if (secret !== null && secret.length >= 4)
      result = result.replaceAll(secret, "[REDACTED]");
  }
  return result;
}

function sanitizeOfficialUrl(value: string, config: CollectorConfig): string {
  let sanitized = redactSecrets(value, config);
  try {
    const url = new URL(sanitized);
    for (const parameter of ["key", "apiKey", "apikey", "session", "cookie"]) {
      if (url.searchParams.has(parameter))
        url.searchParams.set(parameter, "[REDACTED]");
    }
    sanitized = url.toString();
  } catch {
    // Artifact identifiers may be descriptive strings rather than URLs.
  }
  return sanitized;
}

async function fetchText(
  url: string,
  config: CollectorConfig,
  init: RequestInit = {},
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(45_000),
        headers: {
          "user-agent":
            "korea-public-data-census/1.0 (+inventory; contact via repository owner)",
          accept: "text/html,application/xml,application/json;q=0.9,*/*;q=0.8",
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      if (!response.ok)
        throw new Error(
          `HTTP ${response.status} ${response.statusText}: ${text.slice(0, 300)}`,
        );
      return redactSecrets(text, config);
    } catch (error) {
      lastError = error;
      if (attempt < 4)
        await new Promise((resolvePromise) =>
          setTimeout(resolvePromise, attempt * 350),
        );
    }
  }
  throw new Error(
    `request failed for ${sanitizeOfficialUrl(url, config)}: ${redactSecrets(String(lastError), config)}`,
  );
}

function postForm(values: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
  };
}

function downloadDetailUrl(
  dataset: VworldDownloadDataset,
  page: number,
  config: CollectorConfig,
): string {
  const parameters = new URLSearchParams({
    datIde: dataset.serviceCode === "NA" ? "" : dataset.datasetId,
    dsId: dataset.datasetId,
    pageIndex: "1",
    pageSize: "10",
    pageUnit: "10",
    svcCde: dataset.serviceCode,
    datPageIndex: String(page),
    datPageSize: "100",
  });
  if (dataset.serviceCode === "NA") {
    parameters.set("dataSetSeq", dataset.datasetId);
    parameters.set("startDate", config.historyStart);
    parameters.set("endDate", config.historyEnd);
  }
  return `${PORTAL_ORIGIN}/dtmk/dtmk_ntads_s002.do?${parameters.toString()}`;
}

function serviceDetailUrl(service: VworldDataService): string {
  const path =
    service.version === "1"
      ? "/dev/v4dv_2ddataguide_s002.do"
      : "/dev/v4dv_2ddataguide2_s002.do";
  return `${PORTAL_ORIGIN}${path}?svcIde=${encodeURIComponent(service.serviceKey)}&apiVer=${service.version}`;
}

function parseServiceCodeFromLink(value: string): string | null {
  const decoded = value.replaceAll("&amp;", "&");
  try {
    const url = new URL(decoded, PORTAL_ORIGIN);
    return url.searchParams.get("svcCde");
  } catch {
    return null;
  }
}

function uniqueByKey<T>(
  values: readonly T[],
  keyOf: (value: T) => string,
  context: string,
): T[] {
  const result = new Map<string, { canonical: string; value: T }>();
  for (const value of values) {
    const key = keyOf(value);
    const canonical = canonicalJson(value);
    const previous = result.get(key);
    if (previous !== undefined && previous.canonical !== canonical) {
      throw new Error(`${context}: conflicting duplicate key ${key}`);
    }
    if (previous === undefined) result.set(key, { canonical, value });
  }
  return [...result.values()].map((entry) => entry.value);
}

function persistObservations(
  database: ReturnType<typeof openInventoryDatabase>,
  runId: string,
  records: readonly InventoryRecord[],
  completeRecordTypes: ReadonlySet<string>,
): PersistResult {
  const existingRows = database
    .prepare(
      `SELECT observation_id, external_id, record_type, payload_sha256
       FROM source_observation WHERE source_id = ?`,
    )
    .all(SOURCE_ID) as Array<{
    observation_id: string;
    external_id: string;
    record_type: string;
    payload_sha256: string;
  }>;
  const existing = new Map(
    existingRows.map((row) => [
      `${row.record_type}\0${row.external_id}`,
      row.payload_sha256,
    ]),
  );
  const upsert = database.prepare(
    `INSERT INTO source_observation (
      observation_id, source_id, external_id, record_type, title,
      description, classification, provider_code, provider_name, landing_url,
      source_modified_at, payload_json, payload_sha256, active_in_source,
      first_seen_at, last_seen_at, first_run_id, last_run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(source_id, external_id, record_type) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      classification = excluded.classification,
      provider_code = excluded.provider_code,
      provider_name = excluded.provider_name,
      landing_url = excluded.landing_url,
      source_modified_at = excluded.source_modified_at,
      payload_json = excluded.payload_json,
      payload_sha256 = excluded.payload_sha256,
      active_in_source = 1,
      last_seen_at = excluded.last_seen_at,
      last_run_id = excluded.last_run_id`,
  );
  const insertSnapshot = database.prepare(
    `INSERT OR IGNORE INTO source_snapshot_member (run_id, observation_id) VALUES (?, ?)`,
  );
  const insertChecklist = database.prepare(
    `INSERT OR IGNORE INTO mcp_checklist (
      observation_id, status, evidence_json, updated_at
    ) VALUES (?, ?, ?, ?)`,
  );
  const updateChecklist = database.prepare(
    `UPDATE mcp_checklist SET status = ?, evidence_json = ?, updated_at = ?
     WHERE observation_id = ? AND status IN (
       'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'BLOCKED_AUTH', 'NON_DATA_RECORD_CONFIRMED'
     )`,
  );
  const now = utcNow();
  const currentKeys = new Set<string>();
  let newCount = 0;
  let changedCount = 0;
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const record of records) {
      const key = `${record.recordType}\0${record.externalId}`;
      if (currentKeys.has(key))
        throw new Error(`duplicate inventory record ${key}`);
      currentKeys.add(key);
      const payloadJson = canonicalJson(record.payload);
      const payloadHash = sha256(payloadJson);
      const previous = existing.get(key);
      if (previous === undefined) newCount += 1;
      else if (previous !== payloadHash) changedCount += 1;
      const observationId = sha256(
        `${SOURCE_ID}\0${record.recordType}\0${record.externalId}`,
      );
      upsert.run(
        observationId,
        SOURCE_ID,
        record.externalId,
        record.recordType,
        record.title,
        record.description,
        record.classification,
        record.providerCode,
        record.providerName,
        record.landingUrl,
        record.sourceModifiedAt,
        payloadJson,
        payloadHash,
        now,
        now,
        runId,
        runId,
      );
      insertSnapshot.run(runId, observationId);
      const evidence = canonicalJson([
        {
          kind: "VWORLD_OFFICIAL_CENSUS",
          run_id: runId,
          landing_url: record.landingUrl,
          api_credential_persisted: false,
          portal_session_persisted: false,
        },
      ]);
      insertChecklist.run(observationId, record.checklistStatus, evidence, now);
      updateChecklist.run(record.checklistStatus, evidence, now, observationId);
    }
    for (const recordType of completeRecordTypes) {
      database
        .prepare(
          `UPDATE source_observation SET active_in_source = 0
           WHERE source_id = ? AND record_type = ?
             AND observation_id NOT IN (
               SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
             )`,
        )
        .run(SOURCE_ID, recordType, runId);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  const missingCount = existingRows.filter(
    (row) =>
      completeRecordTypes.has(row.record_type) &&
      !currentKeys.has(`${row.record_type}\0${row.external_id}`),
  ).length;
  return { newCount, changedCount, missingCount };
}

function upsertReconciliation(
  database: ReturnType<typeof openInventoryDatabase>,
  runId: string,
  epochId: string,
  metricName: string,
  reported: number,
  observed: number,
  status: "EVIDENCE_ACCEPTED" | "RESOLVED",
  reason: string,
  evidence: unknown[],
): void {
  const previous = database
    .prepare(
      `SELECT reported_value, observed_value, delta, consecutive_identical_full_runs
       FROM count_reconciliation
       WHERE epoch_id = ? AND source_id = ? AND metric_name = ?`,
    )
    .get(epochId, SOURCE_ID, metricName) as
    | {
        reported_value: number;
        observed_value: number;
        delta: number;
        consecutive_identical_full_runs: number;
      }
    | undefined;
  const delta = observed - reported;
  const consecutive =
    previous !== undefined &&
    previous.reported_value === reported &&
    previous.observed_value === observed &&
    previous.delta === delta
      ? previous.consecutive_identical_full_runs + 1
      : 1;
  const now = utcNow();
  database
    .prepare(
      `INSERT INTO count_reconciliation (
        reconciliation_id, epoch_id, source_id, metric_name,
        reported_value, observed_value, delta, status,
        consecutive_identical_full_runs, reason, evidence_json,
        first_run_id, last_run_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(epoch_id, source_id, metric_name) DO UPDATE SET
        reported_value = excluded.reported_value,
        observed_value = excluded.observed_value,
        delta = excluded.delta,
        status = excluded.status,
        consecutive_identical_full_runs = excluded.consecutive_identical_full_runs,
        reason = excluded.reason,
        evidence_json = excluded.evidence_json,
        last_run_id = excluded.last_run_id,
        updated_at = excluded.updated_at`,
    )
    .run(
      sha256(`${epochId}\0${SOURCE_ID}\0${metricName}`),
      epochId,
      SOURCE_ID,
      metricName,
      reported,
      observed,
      delta,
      status,
      consecutive,
      reason,
      canonicalJson(evidence),
      runId,
      runId,
      now,
      now,
    );
}

async function main(): Promise<void> {
  const config = readConfig();
  const runId = `${SOURCE_ID}-official-manifests-${compactTimestamp()}`;
  const startedAt = utcNow();
  const runDirectory = resolve(repositoryRoot, `inventory/raw/vworld/${runId}`);
  const reportDirectory = resolve(repositoryRoot, "inventory/reports");
  mkdirSync(runDirectory, { recursive: true });
  mkdirSync(reportDirectory, { recursive: true });
  const database = openInventoryDatabase();
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES (?, ?, ?, 'FULL', 'vworld-hierarchical-census-v2',
        'vworld-html-xml-strict-v2', ?, 'RUNNING')`,
    )
    .run(runId, config.epochId, SOURCE_ID, startedAt);

  const insertArtifact = database.prepare(
    `INSERT OR IGNORE INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertOccurrence = database.prepare(
    `INSERT OR IGNORE INTO raw_artifact_occurrence (
      occurrence_id, run_id, source_id, artifact_sha256, official_url,
      local_path, fetched_at, mime_type, byte_length, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const artifactHashes: string[] = [];

  function saveText(
    name: string,
    officialUrl: string,
    content: string,
    mimeType: string,
    rowCount: number | null,
  ): SavedArtifact {
    const redacted = redactSecrets(content, config);
    const bytes = new TextEncoder().encode(redacted);
    const digest = sha256(bytes);
    const localFile = resolve(runDirectory, `${safeFilePart(name)}.gz`);
    writeFileSync(localFile, gzipSync(bytes, { level: 9 }));
    const localPath = relative(repositoryRoot, localFile).replaceAll("\\", "/");
    const fetchedAt = utcNow();
    const safeUrl = sanitizeOfficialUrl(officialUrl, config);
    insertArtifact.run(
      sha256(`${SOURCE_ID}\0${digest}`),
      runId,
      SOURCE_ID,
      safeUrl,
      localPath,
      fetchedAt,
      mimeType,
      bytes.byteLength,
      digest,
      rowCount,
    );
    insertOccurrence.run(
      sha256(`${runId}\0${safeUrl}\0${localPath}\0${digest}`),
      runId,
      SOURCE_ID,
      digest,
      safeUrl,
      localPath,
      fetchedAt,
      mimeType,
      bytes.byteLength,
      rowCount,
    );
    artifactHashes.push(digest);
    return { officialUrl: safeUrl, localPath, sha256: digest, rowCount };
  }

  try {
    const menuRaw = await fetchText(MENU_URL, config, postForm({}));
    const menu = JSON.parse(menuRaw) as { menuList?: unknown[] };
    if (!Array.isArray(menu.menuList) || menu.menuList.length === 0) {
      throw new Error("VWorld official menu endpoint returned no menuList");
    }
    saveText(
      "official-menu.json",
      MENU_URL,
      menuRaw,
      "application/json",
      menu.menuList.length,
    );

    const apiReferenceRaw = await fetchText(API_REFERENCE_URL, config);
    const apiFamilies = parseApiReferencePage(apiReferenceRaw);
    if (apiFamilies.length !== 16) {
      throw new Error(
        `VWorld API reference expected 16 families, parsed ${apiFamilies.length}`,
      );
    }
    saveText(
      "api-reference.html",
      API_REFERENCE_URL,
      apiReferenceRaw,
      "text/html",
      apiFamilies.length,
    );
    const variants = apiFamilies.flatMap((family) =>
      family.variants.map((variant) => ({ family: family.title, ...variant })),
    );
    const uniqueVariantUrls = uniqueByKey(
      variants,
      (variant) => variant.href,
      "API reference variants",
    );
    const variantDocuments = new Map<
      string,
      { raw: string; endpoints: string[]; artifact: SavedArtifact }
    >();
    await mapConcurrent(
      uniqueVariantUrls,
      config.concurrency,
      async (variant, index) => {
        const raw = await fetchText(variant.href, config);
        const artifact = saveText(
          `api-variant-${String(index + 1).padStart(3, "0")}.html`,
          variant.href,
          raw,
          "text/html",
          null,
        );
        variantDocuments.set(variant.href, {
          raw,
          endpoints: extractVworldEndpoints(raw),
          artifact,
        });
      },
    );
    const catalogGuideDocument = variantDocuments.get(CATALOG_GUIDE_URL);
    if (catalogGuideDocument === undefined) {
      throw new Error(
        `VWorld API reference omitted the catalog guide ${CATALOG_GUIDE_URL}`,
      );
    }
    const catalogGuide = parseVworldCatalogGuide(catalogGuideDocument.raw);

    const firstDownloadRaw = await fetchText(DOWNLOAD_CATALOG_URL, config);
    const firstDownloadPage = parseDownloadCatalogPage(firstDownloadRaw, 1);
    saveText(
      "download-catalog-page-0001.html",
      DOWNLOAD_CATALOG_URL,
      firstDownloadRaw,
      "text/html",
      firstDownloadPage.datasets.length,
    );
    const remainingDownloadPages = await mapConcurrent(
      Array.from(
        { length: firstDownloadPage.totalPages - 1 },
        (_value, index) => index + 2,
      ),
      config.concurrency,
      async (page) => {
        const raw = await fetchText(
          DOWNLOAD_CATALOG_URL,
          config,
          postForm({ pageIndex: String(page) }),
        );
        const parsed = parseDownloadCatalogPage(raw, page);
        saveText(
          `download-catalog-page-${String(page).padStart(4, "0")}.html`,
          DOWNLOAD_CATALOG_URL,
          raw,
          "text/html",
          parsed.datasets.length,
        );
        return parsed;
      },
    );
    const downloadPages = [firstDownloadPage, ...remainingDownloadPages];
    if (
      downloadPages.some(
        (page) =>
          page.reportedTotal !== firstDownloadPage.reportedTotal ||
          page.totalPages !== firstDownloadPage.totalPages,
      )
    ) {
      throw new Error("VWorld download catalog totals changed while paging");
    }
    const downloadDatasets = uniqueByKey(
      downloadPages.flatMap((page) => page.datasets),
      (dataset) => `${dataset.serviceCode}\0${dataset.datasetId}`,
      "download datasets",
    );
    if (downloadDatasets.length !== firstDownloadPage.reportedTotal) {
      throw new Error(
        `download catalog reports ${firstDownloadPage.reportedTotal}, parsed ${downloadDatasets.length} unique datasets`,
      );
    }
    const serviceCounts = Object.fromEntries(
      [...new Set(downloadDatasets.map((dataset) => dataset.serviceCode))]
        .sort(compareStrings)
        .map((serviceCode) => [
          serviceCode,
          downloadDatasets.filter(
            (dataset) => dataset.serviceCode === serviceCode,
          ).length,
        ]),
    ) as Record<string, number>;
    if (
      (serviceCounts.NA ?? 0) +
        (serviceCounts.MK ?? 0) +
        (serviceCounts.DT ?? 0) !==
      downloadDatasets.length
    ) {
      throw new Error(
        `download catalog contains an unrecognized service group: ${canonicalJson(serviceCounts)}`,
      );
    }

    const classRaw = await fetchText(CATALOG_CLASS_URL, config);
    const downloadClasses = parseCatalogClassXml(classRaw);
    saveText(
      "catalog-api-classes.xml",
      CATALOG_CLASS_URL,
      classRaw,
      "application/xml",
      downloadClasses.length,
    );
    const catalogApiDatasetRows: Array<
      Record<string, string> & { gid_cd: string }
    > = [];
    await mapConcurrent(
      downloadClasses,
      config.concurrency,
      async (classification) => {
        const url = `${API_ORIGIN}/ned/dtmk/getGidDsList.do?format=xml&gid_cd=${classification.code}&numOfRows=1000&pageNo=1`;
        const raw = await fetchText(url, config);
        const parsed = parseXmlPage(
          raw,
          `catalog API class ${classification.code}`,
        );
        if (
          parsed.page !== 1 ||
          parsed.pageSize !== 1000 ||
          parsed.reportedTotal !== parsed.rows.length
        ) {
          throw new Error(
            `catalog API class ${classification.code} did not fit in one strict 1000-row page`,
          );
        }
        saveText(
          `catalog-api-class-${classification.code}.xml`,
          url,
          raw,
          "application/xml",
          parsed.rows.length,
        );
        catalogApiDatasetRows.push(
          ...parsed.rows.map((row) => ({
            ...row,
            gid_cd: classification.code,
          })),
        );
      },
    );
    const catalogApiKeys = new Set(
      catalogApiDatasetRows.map((row) => {
        const serviceCode = parseServiceCodeFromLink(row.link_url ?? "");
        if (serviceCode === null || !row.ds_id)
          throw new Error(
            `catalog API row lacks service/dataset identity: ${canonicalJson(row)}`,
          );
        return `${serviceCode}\0${row.ds_id}`;
      }),
    );
    if (catalogApiKeys.size !== catalogApiDatasetRows.length) {
      throw new Error(
        `catalog API returned duplicate dataset identities (${catalogApiDatasetRows.length} rows, ${catalogApiKeys.size} unique)`,
      );
    }
    const uiKeys = new Set(
      downloadDatasets.map(
        (dataset) => `${dataset.serviceCode}\0${dataset.datasetId}`,
      ),
    );
    const missingApiInUi = [...catalogApiKeys].filter(
      (key) => !uiKeys.has(key),
    );
    const nonDtUiKeys = downloadDatasets
      .filter((dataset) => dataset.serviceCode !== "DT")
      .map((dataset) => `${dataset.serviceCode}\0${dataset.datasetId}`);
    const missingUiInApi = nonDtUiKeys.filter(
      (key) => !catalogApiKeys.has(key),
    );
    if (missingApiInUi.length > 0 || missingUiInApi.length > 0) {
      throw new Error(
        `catalog API/UI non-DT mismatch: API-only=${missingApiInUi.length}, UI-non-DT-only=${missingUiInApi.length}`,
      );
    }
    if (
      downloadDatasets.length - catalogApiKeys.size !==
      (serviceCounts.DT ?? 0)
    ) {
      throw new Error(
        "catalog API scope delta does not exactly equal the UI DT service group",
      );
    }

    const firstDetailResults = await mapConcurrent(
      downloadDatasets,
      config.concurrency,
      async (dataset, index) => {
        const url = downloadDetailUrl(dataset, 1, config);
        const raw = await fetchText(url, config);
        const parsed = parseDownloadDetailPage(
          raw,
          dataset.serviceCode,
          dataset.datasetId,
        );
        if (parsed.page !== 1) {
          throw new Error(
            `download detail ${dataset.serviceCode}/${dataset.datasetId} expected page 1, got ${parsed.page}`,
          );
        }
        saveText(
          `download-detail-${String(index + 1).padStart(4, "0")}-${dataset.serviceCode}-${dataset.datasetId}-page-0001.html`,
          url,
          raw,
          "text/html",
          parsed.resources.length,
        );
        return { dataset, parsed };
      },
    );
    const remainingDetailTasks = firstDetailResults.flatMap(
      ({ dataset, parsed }) =>
        Array.from(
          { length: Math.max(0, parsed.totalPages - 1) },
          (_value, index) => ({
            dataset,
            page: index + 2,
            reportedTotal: parsed.reportedTotal,
            totalPages: parsed.totalPages,
          }),
        ),
    );
    const remainingDetailResults = await mapConcurrent(
      remainingDetailTasks,
      config.concurrency,
      async (task, index) => {
        const url = downloadDetailUrl(task.dataset, task.page, config);
        const raw = await fetchText(url, config);
        const parsed = parseDownloadDetailPage(
          raw,
          task.dataset.serviceCode,
          task.dataset.datasetId,
        );
        if (
          parsed.page !== task.page ||
          parsed.totalPages !== task.totalPages ||
          parsed.reportedTotal !== task.reportedTotal
        ) {
          throw new Error(
            `download detail ${task.dataset.serviceCode}/${task.dataset.datasetId} page ${task.page} count drift: ` +
              `${canonicalJson({ expected_total: task.reportedTotal, expected_pages: task.totalPages, actual: parsed })}`,
          );
        }
        saveText(
          `download-detail-extra-${String(index + 1).padStart(5, "0")}-${task.dataset.serviceCode}-${task.dataset.datasetId}-page-${String(task.page).padStart(4, "0")}.html`,
          url,
          raw,
          "text/html",
          parsed.resources.length,
        );
        return { dataset: task.dataset, parsed };
      },
    );
    const detailPagesByDataset = new Map<string, DownloadDetailPage[]>();
    for (const result of [...firstDetailResults, ...remainingDetailResults]) {
      const key = `${result.dataset.serviceCode}\0${result.dataset.datasetId}`;
      const pages = detailPagesByDataset.get(key) ?? [];
      pages.push(result.parsed);
      detailPagesByDataset.set(key, pages);
    }
    const downloadResources: VworldDownloadResource[] = [];
    const downloadLayers: Array<
      VworldDownloadLayer & {
        parentServiceCode: string;
        parentDatasetId: string;
      }
    > = [];
    const resourceCountByDataset = new Map<string, number>();
    for (const dataset of downloadDatasets) {
      const key = `${dataset.serviceCode}\0${dataset.datasetId}`;
      const pages = (detailPagesByDataset.get(key) ?? []).sort(
        (left, right) => left.page - right.page,
      );
      if (pages.length === 0)
        throw new Error(`missing download detail pages for ${key}`);
      const first = pages[0] as DownloadDetailPage;
      if (pages.length !== first.totalPages) {
        throw new Error(
          `download detail ${key}: expected ${first.totalPages} pages, fetched ${pages.length}`,
        );
      }
      const rows = pages.flatMap((page) => page.resources);
      if (rows.length !== first.reportedTotal) {
        throw new Error(
          `download detail ${key}: reported ${first.reportedTotal} resources, parsed ${rows.length}`,
        );
      }
      const uniqueResources = uniqueByKey(
        rows,
        (resource) => `${resource.downloadDatasetId}\0${resource.fileNumber}`,
        `download resources ${key}`,
      );
      if (uniqueResources.length !== rows.length) {
        throw new Error(
          `download detail ${key}: ${rows.length - uniqueResources.length} exact duplicate file identities`,
        );
      }
      resourceCountByDataset.set(key, rows.length);
      downloadResources.push(...rows);
      downloadLayers.push(
        ...first.layers.map((layer) => ({
          ...layer,
          parentServiceCode: dataset.serviceCode,
          parentDatasetId: dataset.datasetId,
        })),
      );
    }
    const globallyUniqueResources = uniqueByKey(
      downloadResources,
      (resource) =>
        `${resource.parentServiceCode}\0${resource.parentDatasetId}\0${resource.downloadDatasetId}\0${resource.fileNumber}`,
      "all download resources",
    );
    if (globallyUniqueResources.length !== downloadResources.length) {
      throw new Error(
        "download resource identity collision across dataset manifests",
      );
    }
    const globallyUniqueLayers = uniqueByKey(
      downloadLayers,
      (layer) =>
        `${layer.parentServiceCode}\0${layer.parentDatasetId}\0${layer.layerId}\0${layer.dimension}`,
      "download layers",
    );
    const datasetByKey = new Map(
      downloadDatasets.map((dataset) => [
        `${dataset.serviceCode}\0${dataset.datasetId}`,
        dataset,
      ]),
    );
    const layerCountByDataset = new Map<string, number>();
    for (const layer of globallyUniqueLayers) {
      const key = `${layer.parentServiceCode}\0${layer.parentDatasetId}`;
      layerCountByDataset.set(key, (layerCountByDataset.get(key) ?? 0) + 1);
    }

    async function crawlDataServices(
      version: "1" | "2",
      listUrl: string,
    ): Promise<{
      services: VworldDataService[];
      reportedTotal: number;
      totalPages: number;
    }> {
      const firstRaw =
        variantDocuments.get(listUrl)?.raw ??
        (await fetchText(listUrl, config));
      const parse =
        version === "1" ? parseDataServicePageV1 : parseDataServicePageV2;
      const first = parse(firstRaw, 1);
      saveText(
        `2d-data-v${version}-page-0001.html`,
        listUrl,
        firstRaw,
        "text/html",
        first.services.length,
      );
      const rest = await mapConcurrent(
        Array.from(
          { length: first.totalPages - 1 },
          (_value, index) => index + 2,
        ),
        config.concurrency,
        async (page) => {
          const raw = await fetchText(
            listUrl,
            config,
            postForm({ pageIndex: String(page) }),
          );
          const parsed = parse(raw, page);
          saveText(
            `2d-data-v${version}-page-${String(page).padStart(4, "0")}.html`,
            listUrl,
            raw,
            "text/html",
            parsed.services.length,
          );
          return parsed;
        },
      );
      const pages = [first, ...rest];
      if (
        pages.some(
          (page) =>
            page.reportedTotal !== first.reportedTotal ||
            page.totalPages !== first.totalPages,
        )
      ) {
        throw new Error(`2D data v${version} totals changed while paging`);
      }
      const services = uniqueByKey(
        pages.flatMap((page) => page.services),
        (service) => service.serviceKey,
        `2D data v${version}`,
      );
      if (services.length !== first.reportedTotal) {
        throw new Error(
          `2D data v${version} reports ${first.reportedTotal}, parsed ${services.length}`,
        );
      }
      return {
        services,
        reportedTotal: first.reportedTotal,
        totalPages: first.totalPages,
      };
    }

    const [dataV1, dataV2] = await Promise.all([
      crawlDataServices("1", DATA_V1_LIST_URL),
      crawlDataServices("2", DATA_V2_LIST_URL),
    ]);
    const dataServiceDetails = new Map<
      string,
      { endpoints: string[]; artifact: SavedArtifact }
    >();
    await mapConcurrent(
      [...dataV1.services, ...dataV2.services],
      config.concurrency,
      async (service, index) => {
        const url = serviceDetailUrl(service);
        const raw = await fetchText(url, config);
        const artifact = saveText(
          `2d-data-detail-${String(index + 1).padStart(4, "0")}-v${service.version}-${service.serviceKey}.html`,
          url,
          raw,
          "text/html",
          null,
        );
        const endpoints = extractVworldEndpoints(raw);
        if (endpoints.length === 0)
          throw new Error(
            `2D data v${service.version}/${service.serviceKey} detail has no official endpoint`,
          );
        dataServiceDetails.set(`${service.version}\0${service.serviceKey}`, {
          endpoints,
          artifact,
        });
      },
    );

    const wmsV1Raw =
      variantDocuments.get(WMS_V1_URL)?.raw ??
      (await fetchText(WMS_V1_URL, config));
    const wmsV2Raw =
      variantDocuments.get(WMS_V2_URL)?.raw ??
      (await fetchText(WMS_V2_URL, config));
    const ogcV1 = parseOgcLayerReference(wmsV1Raw, "1");
    const ogcV2 = parseOgcLayerReference(wmsV2Raw, "2");
    saveText(
      "wms-wfs-v1.html",
      WMS_V1_URL,
      wmsV1Raw,
      "text/html",
      ogcV1.layers.length,
    );
    saveText(
      "wms-wfs-v2.html",
      WMS_V2_URL,
      wmsV2Raw,
      "text/html",
      ogcV2.layers.length,
    );

    const firstNationalRaw =
      variantDocuments.get(NATIONAL_API_LIST_URL)?.raw ??
      (await fetchText(NATIONAL_API_LIST_URL, config));
    const firstNational = parseNationalApiPage(firstNationalRaw, 1);
    saveText(
      "national-api-page-0001.html",
      NATIONAL_API_LIST_URL,
      firstNationalRaw,
      "text/html",
      firstNational.operations.length,
    );
    const nationalRest = await mapConcurrent(
      Array.from(
        { length: firstNational.totalPages - 1 },
        (_value, index) => index + 2,
      ),
      config.concurrency,
      async (page) => {
        const raw = await fetchText(
          NATIONAL_API_LIST_URL,
          config,
          postForm({ pageIndex: String(page) }),
        );
        const parsed = parseNationalApiPage(raw, page);
        saveText(
          `national-api-page-${String(page).padStart(4, "0")}.html`,
          NATIONAL_API_LIST_URL,
          raw,
          "text/html",
          parsed.operations.length,
        );
        return parsed;
      },
    );
    const nationalPages = [firstNational, ...nationalRest];
    if (
      nationalPages.some(
        (page) =>
          page.reportedTotal !== firstNational.reportedTotal ||
          page.totalPages !== firstNational.totalPages,
      )
    ) {
      throw new Error("national API totals changed while paging");
    }
    const nationalApis = uniqueByKey(
      nationalPages.flatMap((page) => page.operations),
      (operation) => operation.apiNumber,
      "national APIs",
    );
    if (nationalApis.length !== firstNational.reportedTotal) {
      throw new Error(
        `national API reports ${firstNational.reportedTotal}, parsed ${nationalApis.length}`,
      );
    }
    const nationalDetails = new Map<
      string,
      { endpoints: string[]; artifact: SavedArtifact }
    >();
    await mapConcurrent(
      nationalApis,
      config.concurrency,
      async (operation, index) => {
        const raw = await fetchText(operation.landingUrl, config);
        const artifact = saveText(
          `national-api-detail-${String(index + 1).padStart(4, "0")}-${operation.apiNumber}.html`,
          operation.landingUrl,
          raw,
          "text/html",
          null,
        );
        const endpoints = extractVworldEndpoints(raw);
        if (endpoints.length === 0)
          throw new Error(
            `national API ${operation.apiNumber} detail has no official endpoint`,
          );
        nationalDetails.set(operation.apiNumber, { endpoints, artifact });
      },
    );

    const authProbeUrl =
      config.apiKey === null
        ? `${API_ORIGIN}/req/search?service=search&request=search&version=2.0&format=json&query=%EA%B3%B5%EA%B0%84%EC%A0%95%EB%B3%B4%EC%82%B0%EC%97%85%EC%A7%84%ED%9D%A5%EC%9B%90&type=place`
        : `${API_ORIGIN}/req/search?service=search&request=search&version=2.0&format=json&query=%EA%B3%B5%EA%B0%84%EC%A0%95%EB%B3%B4%EC%82%B0%EC%97%85%EC%A7%84%ED%9D%A5%EC%9B%90&type=place&key=${encodeURIComponent(config.apiKey)}`;
    const authProbeRaw = await fetchText(authProbeUrl, config);
    const authProbeArtifact = saveText(
      "authentication-probe.json",
      authProbeUrl,
      authProbeRaw,
      "application/json",
      null,
    );

    const records: InventoryRecord[] = [];
    for (const family of apiFamilies) {
      const familyId = sha256(family.title).slice(0, 20);
      records.push({
        externalId: `family:${familyId}`,
        recordType: "VWORLD_API_FAMILY",
        title: family.title,
        description: family.description,
        classification: "오픈API > 패밀리",
        providerCode: "MOLIT",
        providerName: "국토교통부",
        landingUrl: API_REFERENCE_URL,
        sourceModifiedAt: null,
        checklistStatus: "NON_DATA_RECORD_CONFIRMED",
        payload: {
          hierarchy_level: "API_FAMILY",
          family_id: familyId,
          variants: family.variants,
          reference_artifact_sha256: sha256(apiReferenceRaw),
        },
      });
    }
    for (const variant of uniqueVariantUrls) {
      const details = variantDocuments.get(variant.href);
      if (details === undefined)
        throw new Error(`missing fetched API variant ${variant.href}`);
      const isCatalog = variant.href.includes("v4dv_catalogguide");
      records.push({
        externalId: `variant:${sha256(variant.href).slice(0, 24)}`,
        recordType: "VWORLD_API_VARIANT",
        title: `${variant.family} - ${variant.label}`,
        description: `VWorld official ${variant.label} documentation variant`,
        classification: `오픈API > ${variant.family}`,
        providerCode: "MOLIT",
        providerName: "국토교통부",
        landingUrl: variant.href,
        sourceModifiedAt: null,
        checklistStatus: isCatalog ? "ACCESS_EVIDENCE_READY" : "BLOCKED_AUTH",
        payload: {
          hierarchy_level: "API_VARIANT",
          parent_family: variant.family,
          label: variant.label,
          endpoint_templates: details.endpoints,
          artifact_sha256: details.artifact.sha256,
          authentication_environment_variable: isCatalog
            ? null
            : "VWORLD_API_KEY",
        },
      });
    }
    for (const operation of catalogGuide.endpoints) {
      records.push({
        externalId: `catalog-operation:${operation.source_operation_id}`,
        recordType: "VWORLD_CATALOG_OPERATION",
        title: operation.title,
        description:
          "무키로 호출 가능한 VWorld 다운로드 카탈로그 메타데이터 API",
        classification: "오픈API > 다운로드 카탈로그 API",
        providerCode: "MOLIT",
        providerName: "국토교통부",
        landingUrl: `${PORTAL_ORIGIN}/dev/v4dv_catalogguide_s001.do`,
        sourceModifiedAt: null,
        checklistStatus: "ACCESS_EVIDENCE_READY",
        payload: {
          hierarchy_level: "API_OPERATION",
          operation_id: operation.source_operation_id,
          endpoint: operation.endpoint,
          method: operation.method,
          authentication_required: false,
          formats: operation.formats,
          request_fields: operation.request_fields,
          response_fields: operation.response_fields,
          operation_modes: operation.operation_modes,
          guide_artifact_sha256: catalogGuideDocument.artifact.sha256,
        },
      });
    }
    for (const classification of downloadClasses) {
      records.push({
        externalId: `download-class:${classification.code}`,
        recordType: "VWORLD_DOWNLOAD_CLASS",
        title: classification.title,
        description: "VWorld 공간정보 다운로드 카탈로그 분류체계",
        classification: "다운로드 > 분류체계",
        providerCode: "MOLIT",
        providerName: "국토교통부",
        landingUrl: DOWNLOAD_CATALOG_URL,
        sourceModifiedAt: null,
        checklistStatus: "NON_DATA_RECORD_CONFIRMED",
        payload: {
          hierarchy_level: "CLASSIFICATION",
          gid_cd: classification.code,
          gid_nm: classification.title,
        },
      });
    }
    for (const dataset of downloadDatasets) {
      const key = `${dataset.serviceCode}\0${dataset.datasetId}`;
      records.push({
        externalId: `download:${dataset.serviceCode}:${dataset.datasetId}`,
        recordType: "VWORLD_DOWNLOAD_DATASET",
        title: dataset.title,
        description: dataset.description,
        classification: `다운로드 > ${dataset.serviceCode} > ${dataset.classifications.join(" > ")}`,
        providerCode: "",
        providerName: dataset.provider,
        landingUrl: dataset.landingUrl,
        sourceModifiedAt: dataset.modifiedDate,
        checklistStatus: "BLOCKED_AUTH",
        payload: {
          hierarchy_level: "DATASET",
          service_code: dataset.serviceCode,
          dataset_id: dataset.datasetId,
          formats: dataset.formats,
          classifications: dataset.classifications,
          base_date: dataset.baseDate,
          modified_date: dataset.modifiedDate,
          // VWorld increments view/download counters as the census visits
          // manifests. Exact counter observations remain in the raw HTML;
          // excluding them here prevents the collector from reporting its
          // own traffic as a semantic dataset change.
          fields: stableDownloadDatasetFields(dataset.rawFields),
          visible_in_public_catalog_api: catalogApiKeys.has(key),
          resource_metadata_count: resourceCountByDataset.get(key) ?? 0,
          public_map_layer_access_count: layerCountByDataset.get(key) ?? 0,
          resource_history_start:
            dataset.serviceCode === "NA" ? config.historyStart : null,
          resource_history_end:
            dataset.serviceCode === "NA" ? config.historyEnd : null,
          binary_download_requires_portal_login: true,
          authentication_environment_variable: "VWORLD_PORTAL_SESSION_COOKIE",
        },
      });
    }
    for (const resource of globallyUniqueResources) {
      const parent = datasetByKey.get(
        `${resource.parentServiceCode}\0${resource.parentDatasetId}`,
      );
      if (parent === undefined)
        throw new Error(`orphan download resource ${canonicalJson(resource)}`);
      records.push({
        externalId: `resource:${resource.parentServiceCode}:${resource.parentDatasetId}:${resource.downloadDatasetId}:${resource.fileNumber}`,
        recordType: "VWORLD_DOWNLOAD_RESOURCE",
        title: resource.title || `${parent.title} ${resource.fileNumber}`,
        description: `${resource.resourceKind} ${resource.sizeText}`.trim(),
        classification: `다운로드 > ${resource.parentServiceCode} > 리소스`,
        providerCode: "",
        providerName: parent.provider,
        landingUrl: parent.landingUrl,
        sourceModifiedAt: resource.modifiedDate,
        checklistStatus: "BLOCKED_AUTH",
        payload: {
          hierarchy_level: "DISTRIBUTION",
          parent_dataset_external_id: `download:${resource.parentServiceCode}:${resource.parentDatasetId}`,
          download_dataset_id: resource.downloadDatasetId,
          file_number: resource.fileNumber,
          formats: resource.formats,
          geographic_labels: resource.geographicLabels,
          size_text: resource.sizeText,
          resource_kind: resource.resourceKind,
          base_date: resource.baseDate,
          modified_date: resource.modifiedDate,
          download_path_template: resource.downloadPathTemplate,
          binary_downloaded: false,
          binary_download_requires_portal_login: true,
        },
      });
    }
    for (const layer of globallyUniqueLayers) {
      const parent = datasetByKey.get(
        `${layer.parentServiceCode}\0${layer.parentDatasetId}`,
      );
      if (parent === undefined)
        throw new Error(`orphan download layer ${canonicalJson(layer)}`);
      records.push({
        externalId: `download-layer:${layer.parentServiceCode}:${layer.parentDatasetId}:${layer.layerId}:${layer.dimension}`,
        recordType: "VWORLD_DOWNLOAD_LAYER",
        title: `${layer.title} (${layer.dimension})`,
        description: "VWorld 다운로드 데이터셋 상세 화면에 연결된 지도 레이어",
        classification: `지도조회 > ${layer.dimension}`,
        providerCode: "",
        providerName: parent.provider,
        landingUrl: parent.landingUrl,
        sourceModifiedAt: parent.modifiedDate,
        checklistStatus: "BLOCKED_AUTH",
        payload: {
          hierarchy_level: "MAP_LAYER_ACCESS",
          parent_dataset_external_id: `download:${layer.parentServiceCode}:${layer.parentDatasetId}`,
          layer_id: layer.layerId,
          dimension: layer.dimension,
          authentication_environment_variable: "VWORLD_API_KEY",
        },
      });
    }
    for (const service of [...dataV1.services, ...dataV2.services]) {
      const detail = dataServiceDetails.get(
        `${service.version}\0${service.serviceKey}`,
      );
      if (detail === undefined)
        throw new Error(
          `missing 2D data detail ${service.version}/${service.serviceKey}`,
        );
      records.push({
        externalId: `2d-data:v${service.version}:${service.serviceKey}`,
        recordType: "VWORLD_2D_DATA_SERVICE",
        title: `${service.title} (v${service.version}.0)`,
        description: `${service.serviceId} ${service.provider}`.trim(),
        classification: `오픈API > 2D데이터 API > v${service.version}.0 > ${service.classification}`,
        providerCode: "",
        providerName: service.provider,
        landingUrl: service.landingUrl,
        sourceModifiedAt: service.modifiedDate,
        checklistStatus: "BLOCKED_AUTH",
        payload: {
          hierarchy_level: "API_DATA_TARGET",
          version: `${service.version}.0`,
          service_key: service.serviceKey,
          service_id: service.serviceId,
          endpoint_templates: detail.endpoints,
          detail_artifact_sha256: detail.artifact.sha256,
          authentication_environment_variable: "VWORLD_API_KEY",
          credential_persisted: false,
        },
      });
    }
    for (const layer of [...ogcV1.layers, ...ogcV2.layers]) {
      records.push({
        externalId: `ogc:v${layer.version}:${layer.wmsName}:${layer.wfsName}`,
        recordType: "VWORLD_WMS_WFS_LAYER",
        title: `${layer.title} (WMS/WFS v${layer.version}.0)`,
        description: `${layer.wmsName} / ${layer.wfsName}`,
        classification: `오픈API > WMS/WFS API > v${layer.version}.0 > ${layer.classification}`,
        providerCode: "MOLIT",
        providerName: "국토교통부",
        landingUrl: layer.version === "1" ? WMS_V1_URL : WMS_V2_URL,
        sourceModifiedAt: null,
        checklistStatus: "BLOCKED_AUTH",
        payload: {
          hierarchy_level: "OGC_LAYER_ACCESS",
          version: `${layer.version}.0`,
          wms_name: layer.wmsName,
          wfs_name: layer.wfsName,
          styles: layer.styles,
          wms_endpoint_template:
            layer.version === "1"
              ? "https://map.vworld.kr/js/wms.do?apiKey={VWORLD_API_KEY}"
              : "https://api.vworld.kr/req/wms?key={VWORLD_API_KEY}",
          wfs_endpoint_template:
            layer.version === "1"
              ? "https://map.vworld.kr/js/wfs.do?apiKey={VWORLD_API_KEY}"
              : "https://api.vworld.kr/req/wfs?key={VWORLD_API_KEY}",
          authentication_environment_variable: "VWORLD_API_KEY",
        },
      });
    }
    for (const operation of nationalApis) {
      const detail = nationalDetails.get(operation.apiNumber);
      if (detail === undefined)
        throw new Error(`missing national API detail ${operation.apiNumber}`);
      records.push({
        externalId: `national-api:${operation.apiNumber}`,
        recordType: "VWORLD_NATIONAL_KEY_API",
        title: operation.title,
        description: operation.description,
        classification: `오픈API > 국가중점데이터API > ${operation.classificationPath.join(" > ")}`,
        providerCode: "MOLIT",
        providerName: "국토교통부",
        landingUrl: operation.landingUrl,
        sourceModifiedAt: operation.baseDate,
        checklistStatus: "BLOCKED_AUTH",
        payload: {
          hierarchy_level: "API_OPERATION",
          api_number: operation.apiNumber,
          classification_path: operation.classificationPath,
          formats: operation.formats,
          base_date: operation.baseDate,
          endpoint_templates: detail.endpoints,
          detail_artifact_sha256: detail.artifact.sha256,
          authentication_environment_variable: "VWORLD_API_KEY",
          credential_persisted: false,
        },
      });
    }
    records.sort((left, right) =>
      compareStrings(
        `${left.recordType}\0${left.externalId}`,
        `${right.recordType}\0${right.externalId}`,
      ),
    );

    const completeRecordTypes = new Set<string>(RECORD_TYPES);
    const deltas = persistObservations(
      database,
      runId,
      records,
      completeRecordTypes,
    );
    const resourceReportedTotal = [...resourceCountByDataset.values()].reduce(
      (sum, count) => sum + count,
      0,
    );
    if (resourceReportedTotal !== globallyUniqueResources.length) {
      throw new Error(
        `download resource aggregate reports ${resourceReportedTotal}, observed ${globallyUniqueResources.length}`,
      );
    }
    const reconciliationEvidence = (metric: string): unknown[] => [
      {
        metric,
        run_id: runId,
        official_api_reference_url: API_REFERENCE_URL,
        official_download_catalog_url: DOWNLOAD_CATALOG_URL,
        aggregate_artifact_sha256: sha256(
          [...artifactHashes].sort(compareStrings).join("\n"),
        ),
      },
    ];
    upsertReconciliation(
      database,
      runId,
      config.epochId,
      "download_catalog_ui_dataset_total",
      firstDownloadPage.reportedTotal,
      downloadDatasets.length,
      "RESOLVED",
      "All official UI pages were parsed with exact per-page and global unique-count reconciliation.",
      reconciliationEvidence("download_catalog_ui_dataset_total"),
    );
    upsertReconciliation(
      database,
      runId,
      config.epochId,
      "download_catalog_api_scope_vs_ui",
      downloadDatasets.length,
      catalogApiKeys.size,
      "EVIDENCE_ACCEPTED",
      `The no-key catalog API exposes the NA+MK scope; its delta exactly equals all ${serviceCounts.DT ?? 0} DT map-view records excluded from that API.`,
      [
        ...reconciliationEvidence("download_catalog_api_scope_vs_ui"),
        {
          ui_service_group_counts: serviceCounts,
          catalog_api_unique_datasets: catalogApiKeys.size,
        },
      ],
    );
    for (const [metric, reported, observed] of [
      [
        "download_resource_metadata_total",
        resourceReportedTotal,
        globallyUniqueResources.length,
      ],
      [
        "two_dimensional_data_v1_total",
        dataV1.reportedTotal,
        dataV1.services.length,
      ],
      [
        "two_dimensional_data_v2_total",
        dataV2.reportedTotal,
        dataV2.services.length,
      ],
      ["wms_wfs_v1_layer_total", ogcV1.reportedTotal, ogcV1.layers.length],
      ["wms_wfs_v2_layer_total", ogcV2.reportedTotal, ogcV2.layers.length],
      [
        "national_key_api_total",
        firstNational.reportedTotal,
        nationalApis.length,
      ],
    ] as Array<[string, number, number]>) {
      upsertReconciliation(
        database,
        runId,
        config.epochId,
        metric,
        reported,
        observed,
        "RESOLVED",
        "Official reported count equals strict unique enumeration count.",
        reconciliationEvidence(metric),
      );
    }

    const partialReasons = [
      ...(config.apiKey === null
        ? ["VWORLD_API_KEY_NOT_SET"]
        : ["KEY_GATED_API_UNIVERSE_NOT_LIVE_PROBED_OPERATION_BY_OPERATION"]),
      ...(config.portalSessionCookie === null
        ? ["VWORLD_PORTAL_SESSION_COOKIE_NOT_SET"]
        : []),
      "DOWNLOAD_BINARY_CONTENT_NOT_CAPTURED_METADATA_AND_IDENTIFIERS_ONLY",
    ];
    const aggregateArtifactHash = sha256(
      [...artifactHashes].sort(compareStrings).join("\n"),
    );
    const countsByType = Object.fromEntries(
      RECORD_TYPES.map((recordType) => [
        recordType,
        records.filter((record) => record.recordType === recordType).length,
      ]),
    );
    const counts = {
      api_families: apiFamilies.length,
      api_variants: uniqueVariantUrls.length,
      download_catalog_reported: firstDownloadPage.reportedTotal,
      download_datasets: downloadDatasets.length,
      download_service_groups: serviceCounts,
      catalog_api_datasets: catalogApiKeys.size,
      download_resources: globallyUniqueResources.length,
      download_resource_pages:
        firstDetailResults.length + remainingDetailResults.length,
      download_map_layers: globallyUniqueLayers.length,
      data_api_v1_services: dataV1.services.length,
      data_api_v2_services: dataV2.services.length,
      wms_wfs_v1_layers: ogcV1.layers.length,
      wms_wfs_v2_layers: ogcV2.layers.length,
      national_key_apis: nationalApis.length,
      observations: records.length,
      observations_by_type: countsByType,
      new_observations: deltas.newCount,
      changed_observations: deltas.changedCount,
      missing_from_complete_manifest_layers: deltas.missingCount,
      raw_artifact_occurrences: artifactHashes.length,
    };
    const notes = {
      official_api_reference_url: API_REFERENCE_URL,
      official_download_catalog_url: DOWNLOAD_CATALOG_URL,
      authentication_environment_variables: [
        "VWORLD_API_KEY",
        "VWORLD_PORTAL_SESSION_COOKIE",
      ],
      api_key_present: config.apiKey !== null,
      portal_session_present: config.portalSessionCookie !== null,
      credentials_persisted: false,
      authentication_probe_artifact_sha256: authProbeArtifact.sha256,
      download_resource_scope: {
        NA_history_start: config.historyStart,
        NA_history_end: config.historyEnd,
        MK_and_DT_scope:
          "all rows exposed by each official dataset detail manifest",
      },
      catalog_api_scope_reconciliation: {
        ui_total: downloadDatasets.length,
        api_total: catalogApiKeys.size,
        delta: catalogApiKeys.size - downloadDatasets.length,
        exact_excluded_DT_count: serviceCounts.DT ?? 0,
      },
      identifier_reconciliation: {
        download_catalog: {
          reported_total: firstDownloadPage.reportedTotal,
          unique_identifiers: downloadDatasets.length,
          exact_match:
            firstDownloadPage.reportedTotal === downloadDatasets.length,
        },
        download_detail_resources: {
          reported_aggregate: resourceReportedTotal,
          unique_identifiers: globallyUniqueResources.length,
          manifest_pages:
            firstDetailResults.length + remainingDetailResults.length,
          exact_match: resourceReportedTotal === globallyUniqueResources.length,
        },
        linked_map_layers: {
          unique_identifiers: globallyUniqueLayers.length,
        },
      },
      authentication_blockers: [
        {
          scope: "live API operation calls",
          environment_variable: "VWORLD_API_KEY",
          credential_present: config.apiKey !== null,
          blocked: config.apiKey === null,
        },
        {
          scope: "download binary content",
          environment_variable: "VWORLD_PORTAL_SESSION_COOKIE",
          credential_present: config.portalSessionCookie !== null,
          blocked: config.portalSessionCookie === null,
        },
      ],
      partial_reasons: partialReasons,
    };
    database
      .prepare(
        `UPDATE crawl_run SET
          status = 'PARTIAL', finished_at = ?, reported_total = ?, fetched_count = ?,
          unique_count = ?, new_count = ?, changed_count = ?, missing_count = ?,
          fatal_error_count = 0, artifact_sha256 = ?, notes = ?
         WHERE run_id = ?`,
      )
      .run(
        utcNow(),
        firstDownloadPage.reportedTotal,
        records.length,
        records.length,
        deltas.newCount,
        deltas.changedCount,
        deltas.missingCount,
        aggregateArtifactHash,
        canonicalJson(notes),
        runId,
      );
    database
      .prepare(
        `UPDATE source_registry SET
          collector_type = 'TREE', auth_env_var = 'VWORLD_API_KEY',
          review_state = 'ENUMERATION_VERIFIED', last_checked_at = ?, notes = ?
         WHERE source_id = ?`,
      )
      .run(
        utcNow(),
        "Official API families, versioned 2D data targets, WMS/WFS layers, national-key operations, 737 download datasets, complete public resource metadata pages, and linked map layers are hierarchically enumerated. API calls and binary downloads remain auth-gated.",
        SOURCE_ID,
      );
    const finishedAt = utcNow();
    const report = {
      run_id: runId,
      epoch_id: config.epochId,
      source_id: SOURCE_ID,
      status: "PARTIAL",
      started_at: startedAt,
      finished_at: finishedAt,
      counts,
      ...notes,
      aggregate_artifact_sha256: aggregateArtifactHash,
      raw_directory: relative(repositoryRoot, runDirectory).replaceAll(
        "\\",
        "/",
      ),
    };
    const reportPath = resolve(reportDirectory, `${runId}.json`);
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(
      JSON.stringify(
        {
          run_id: runId,
          source_id: SOURCE_ID,
          status: "PARTIAL",
          counts,
          partial_reasons: partialReasons,
          report_path: relative(repositoryRoot, reportPath).replaceAll(
            "\\",
            "/",
          ),
        },
        null,
        2,
      ),
    );
  } catch (error) {
    const safeError = redactSecrets(String(error), config);
    database
      .prepare(
        `UPDATE crawl_run SET status = 'FAILED', finished_at = ?,
          fatal_error_count = 1, notes = ? WHERE run_id = ?`,
      )
      .run(
        utcNow(),
        canonicalJson({
          error: safeError,
          partial_reasons: ["FATAL_COLLECTOR_ERROR"],
          credentials_persisted: false,
        }),
        runId,
      );
    const reportPath = resolve(reportDirectory, `${runId}.json`);
    writeFileSync(
      reportPath,
      `${JSON.stringify({ run_id: runId, source_id: SOURCE_ID, status: "FAILED", error: safeError }, null, 2)}\n`,
      "utf8",
    );
    console.error(safeError);
    process.exitCode = 1;
  } finally {
    database.close();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  await main();
}
