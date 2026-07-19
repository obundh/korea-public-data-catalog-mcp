import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { load } from "cheerio";
import { strFromU8, unzipSync } from "fflate";
import JSON5 from "json5";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

export type SeoulAccessType =
  | "SHEET"
  | "OPEN_API"
  | "FILE"
  | "LOD"
  | "CHART"
  | "MAP"
  | "LINK";

export interface SeoulManifestRecord {
  serviceId: string;
  landingId: string;
  datasetKind: string;
  title: string;
  description: string;
  classification: string;
  providerDepartment: string;
  registeredAt: string | null;
  modifiedAt: string | null;
  landingUrl: string;
  keywords: string[];
  serviceStatus: string;
  totalUseCount: number | null;
  rowNumber: number;
}

export interface ManifestWorkbookResult {
  records: SeoulManifestRecord[];
  headers: string[];
  worksheetDimension: string | null;
  physicalRowCount: number;
  styledEmptyRowCount: number;
  duplicateServiceIds: string[];
  duplicateLandingIds: string[];
}

export interface SeoulUiAccess {
  type: SeoulAccessType;
  portalLabel: string;
  detailUrl: string;
  tabCode: string;
}

export interface SeoulUiDataset {
  landingId: string;
  serviceKind: "1" | "2";
  datasetKind: string;
  title: string;
  description: string;
  classification: string;
  providerName: string;
  providerDepartment: string;
  modifiedAt: string | null;
  landingUrl: string;
  accesses: SeoulUiAccess[];
}

export interface UiCatalogPageResult {
  page: number;
  reportedDatasetTotal: number;
  datasets: SeoulUiDataset[];
}

export interface SeoulCatalogApiRecord {
  catalogId: string;
  landingId: string;
  type: SeoulAccessType;
  title: string;
  description: string;
  classification: string;
  providerName: string;
  providerDepartment: string;
  updateCycle: string;
  registeredAt: string | null;
  modifiedAt: string | null;
  shortUrl: string;
  realtime: boolean;
  raw: Record<string, unknown>;
}

export interface CatalogApiPageResult {
  reportedAccessTotal: number;
  resultCode: string;
  resultMessage: string;
  records: SeoulCatalogApiRecord[];
}

export interface CatalogSheetPageResult {
  pageNumber: number;
  reportedAccessTotal: number;
  reportedPageCount: number;
  records: SeoulCatalogApiRecord[];
}

interface RawArtifactEvidence {
  label: string;
  officialUrl: string;
  localPath: string;
  mimeType: string;
  rawByteLength: number;
  storedByteLength: number;
  sha256: string;
  rowCount: number | null;
}

interface LatestManifestNotice {
  sequence: string;
  title: string;
  year: number;
  month: number;
  detailUrl: string;
}

interface ManifestDownload {
  fileName: string;
  boardCode: string;
  downloadUrl: string;
}

interface DataGoAlias {
  source_id: string;
  external_id: string;
  record_type: string;
  landing_url: string;
}

interface InventoryObservation {
  observationId: string;
  externalId: string;
  recordType: string;
  title: string;
  description: string;
  classification: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payloadJson: string;
  payloadSha256: string;
  checklistStatus: "ACCESS_EVIDENCE_READY" | "BLOCKED_AUTH";
}

interface DatasetAggregate {
  landingId: string;
  ui: SeoulUiDataset | null;
  apiRecords: SeoulCatalogApiRecord[];
  manifest: SeoulManifestRecord | null;
}

const sourceId = "seoul-open-data";
const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const catalogListUrl = "https://data.seoul.go.kr/dataList/datasetList.do";
const portalIndexUrl = "https://data.seoul.go.kr/index.do";
const noticeListUrl =
  "https://data.seoul.go.kr/together/notice/datasetNoticeList.do";
const catalogApiDocumentationUrl =
  "https://data.seoul.go.kr/dataList/OA-2250/A/1/datasetView.do";
const catalogApiMetadataUrl =
  "https://data.seoul.go.kr/dataList/openApiView.do?infId=OA-2250&srvType=A";
const catalogSheetMetadataUrl =
  "https://data.seoul.go.kr/dataList/sheetView.do?infId=OA-2250&srvType=S";
const catalogApiServiceName = "SearchOpenDataServiceList";
const configuredApiKey = process.env.SEOUL_OPEN_DATA_API_KEY?.trim() ?? "";
// The portal documents `sample` as a public parser/connectivity key. It only
// returns five rows and must never be treated as an authenticated full census.
const usingSampleKey = configuredApiKey === "" || configuredApiKey === "sample";
const apiKey = usingSampleKey ? "sample" : configuredApiKey;
const concurrency = readInteger(
  "SEOUL_CONCURRENCY",
  process.env.SEOUL_CONCURRENCY,
  8,
  1,
  20,
);
const maxUiPages = readOptionalInteger(
  "SEOUL_MAX_PAGES",
  process.env.SEOUL_MAX_PAGES,
  1,
);
const maxApiRequests = readOptionalInteger(
  "SEOUL_API_MAX_REQUESTS",
  process.env.SEOUL_API_MAX_REQUESTS,
  1,
);
const maxSheetRequests = readOptionalInteger(
  "SEOUL_SHEET_MAX_REQUESTS",
  process.env.SEOUL_SHEET_MAX_REQUESTS,
  1,
);
const sheetRowsPerRequest = 1_000;
// dataView.do's backend page number advances by 100 rows even when
// `onepagerow=1000` widens the returned window. Requesting pages
// 1, 11, 21, ... yields non-overlapping blocks of 1,000 rows.
const sheetBackendPageStride = 100;
const apiPageSize = usingSampleKey
  ? 5
  : readInteger(
      "SEOUL_API_PAGE_SIZE",
      process.env.SEOUL_API_PAGE_SIZE,
      1_000,
      1,
      1_000,
    );
const apiOverlap = usingSampleKey ? 0 : Math.min(20, apiPageSize - 1);
const apiPageStep = apiPageSize - apiOverlap;
const runId = `${sourceId}-full-${compactTimestamp()}`;
const runDirectory = resolve(
  repositoryRoot,
  `inventory/raw/seoul-open-data/${runId}`,
);
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
const reportPath = resolve(reportDirectory, `${runId}.json`);
mkdirSync(runDirectory, { recursive: true });
mkdirSync(reportDirectory, { recursive: true });

function readInteger(
  name: string,
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < minimum ||
    parsed > maximum
  ) {
    throw new Error(
      `${name} must be an integer from ${minimum} through ${maximum}: ${value}`,
    );
  }
  return parsed;
}

function readOptionalInteger(
  name: string,
  value: string | undefined,
  minimum: number,
): number | null {
  if (value === undefined || value === "") return null;
  return readInteger(name, value, minimum, minimum);
}

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function cleanManifestText(value: string): string {
  return cleanText(
    value
      .replace(/_x000D_/gi, " ")
      .replace(/_x000A_/gi, " ")
      .replace(/<br\s*\/?\s*>/gi, " "),
  );
}

function parseInteger(value: string): number {
  const normalized = value.replaceAll(",", "").trim();
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Expected a nonnegative integer, received: ${value}`);
  }
  return parsed;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stringValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function nullableString(value: unknown): string | null {
  const result = stringValue(value);
  return result === "" ? null : result;
}

function extractLandingId(url: string, fallback: string): string {
  const match = url.match(/\/dataList\/([^/?#]+)\/[A-Z]\/[12]\/datasetView\.do/i);
  return match?.[1] ?? fallback;
}

function excelSerialToDate(value: string): string | null {
  if (value === "") return null;
  if (!/^\d+(?:\.\d+)?$/.test(value)) {
    return value.replaceAll(".", "-").replace(/-$/, "");
  }
  const serial = Number(value);
  const milliseconds = Math.round((serial - 25_569) * 86_400_000);
  return new Date(milliseconds).toISOString().slice(0, 10);
}

function columnIndex(reference: string): number {
  const letters = reference.match(/^[A-Z]+/)?.[0];
  if (!letters) throw new Error(`Invalid XLSX cell reference: ${reference}`);
  let result = 0;
  for (const letter of letters) {
    result = result * 26 + letter.charCodeAt(0) - 64;
  }
  return result - 1;
}

export function normalizeSeoulAccessType(value: string): SeoulAccessType {
  const normalized = value.toUpperCase().replace(/[\s_-]+/g, "");
  switch (normalized) {
    case "SHEET":
      return "SHEET";
    case "OPENAPI":
      return "OPEN_API";
    case "FILE":
      return "FILE";
    case "LOD":
      return "LOD";
    case "CHART":
      return "CHART";
    case "MAP":
      return "MAP";
    case "LINK":
      return "LINK";
    default:
      throw new Error(`Unknown Seoul catalog access type: ${value}`);
  }
}

export function parseManifestWorkbook(bytes: Uint8Array): ManifestWorkbookResult {
  const archive = unzipSync(bytes);
  const sharedStringsBytes = archive["xl/sharedStrings.xml"];
  const sheetBytes = archive["xl/worksheets/sheet1.xml"];
  if (!sharedStringsBytes || !sheetBytes) {
    throw new Error(
      "The official Seoul XLSX is missing sharedStrings.xml or sheet1.xml",
    );
  }

  const sharedXml = load(strFromU8(sharedStringsBytes), { xmlMode: true });
  const sharedStrings = sharedXml("si")
    .toArray()
    .map((item) =>
      sharedXml(item)
        .find("t")
        .toArray()
        .map((textNode) => sharedXml(textNode).text())
        .join("")
        .replace(/_x000D_/gi, "\r")
        .replace(/_x000A_/gi, "\n"),
    );
  const sheetXml = load(strFromU8(sheetBytes), { xmlMode: true });
  const physicalRows = sheetXml("sheetData row").toArray();
  const rows: Array<{ rowNumber: number; values: string[] }> = [];

  for (const row of physicalRows) {
    const values: string[] = [];
    const rowElement = sheetXml(row);
    for (const cell of rowElement.find("c").toArray()) {
      const cellElement = sheetXml(cell);
      const reference = cellElement.attr("r") ?? "";
      const index = columnIndex(reference);
      const type = cellElement.attr("t") ?? "";
      let value = "";
      if (type === "inlineStr") {
        value = cellElement
          .find("is t")
          .toArray()
          .map((node) => sheetXml(node).text())
          .join("");
      } else {
        const rawValue = cellElement.find("v").first().text();
        value = type === "s" ? (sharedStrings[Number(rawValue)] ?? "") : rawValue;
      }
      values[index] = value;
    }
    const rowNumber = Number(rowElement.attr("r") ?? rows.length + 1);
    rows.push({ rowNumber, values });
  }

  const populatedRows = rows.filter((row) => cleanText(row.values[0] ?? "") !== "");
  const headerRow = populatedRows[0];
  if (!headerRow) throw new Error("The official Seoul XLSX has no populated rows");
  const headers = headerRow.values.map((value) => cleanText(value ?? ""));
  const requiredHeaders = [
    "서비스 ID",
    "구분",
    "서비스명",
    "서비스 설명",
    "분류체계",
    "제공부서",
    "서비스 등록일",
    "데이터 수정일",
    "목록 URL",
    "키워드",
    "서비스 여부",
    "총 이용건수",
  ];
  if (requiredHeaders.some((header, index) => headers[index] !== header)) {
    throw new Error(
      `Unexpected Seoul manifest headers: ${JSON.stringify(headers)}`,
    );
  }

  const records = populatedRows.slice(1).map(({ rowNumber, values }) => {
    const serviceId = cleanText(values[0] ?? "");
    const landingUrl = cleanText(values[8] ?? "");
    if (!serviceId || !landingUrl) {
      throw new Error(`Manifest row ${rowNumber} has no service ID or URL`);
    }
    return {
      serviceId,
      landingId: extractLandingId(landingUrl, serviceId),
      datasetKind: cleanText(values[1] ?? ""),
      title: cleanText(values[2] ?? ""),
      description: cleanManifestText(values[3] ?? ""),
      classification: cleanText(values[4] ?? ""),
      providerDepartment: cleanText(values[5] ?? ""),
      registeredAt: excelSerialToDate(cleanText(values[6] ?? "")),
      modifiedAt: excelSerialToDate(cleanText(values[7] ?? "")),
      landingUrl,
      keywords: (values[9] ?? "")
        .split(",")
        .map(cleanText)
        .filter(Boolean),
      serviceStatus: cleanText(values[10] ?? ""),
      totalUseCount:
        cleanText(values[11] ?? "") === ""
          ? null
          : parseInteger(values[11] ?? ""),
      rowNumber,
    } satisfies SeoulManifestRecord;
  });

  return {
    records,
    headers,
    worksheetDimension: sheetXml("worksheet > dimension").attr("ref") ?? null,
    physicalRowCount: physicalRows.length,
    styledEmptyRowCount: physicalRows.length - populatedRows.length,
    duplicateServiceIds: duplicateValues(records.map((record) => record.serviceId)),
    duplicateLandingIds: duplicateValues(records.map((record) => record.landingId)),
  };
}

export function parsePortalAccessCounts(
  html: string,
): Record<SeoulAccessType, number> {
  const $ = load(html);
  const counts = new Map<SeoulAccessType, number>();
  $(".data-detail li[data-detail]").each((_index, element) => {
    const item = $(element);
    const type = normalizeSeoulAccessType(item.attr("data-detail") ?? "");
    const spans = item.find("span");
    const rawCount = cleanText(spans.eq(1).text());
    counts.set(type, parseInteger(rawCount));
  });
  const expectedTypes: SeoulAccessType[] = [
    "SHEET",
    "OPEN_API",
    "FILE",
    "LOD",
    "CHART",
    "MAP",
    "LINK",
  ];
  for (const type of expectedTypes) {
    if (!counts.has(type)) {
      throw new Error(`Portal index did not report the ${type} count`);
    }
  }
  return Object.fromEntries(counts) as Record<SeoulAccessType, number>;
}

export function parseUiCatalogPage(html: string, page: number): UiCatalogPageResult {
  const $ = load(html);
  const resultText = cleanText($(".search-result").first().text());
  const totalMatch = resultText.match(/전체 검색결과\s*([\d,]+)건/);
  if (!totalMatch?.[1]) {
    throw new Error(`UI page ${page}: dataset total was not found`);
  }

  const datasets: SeoulUiDataset[] = [];
  const rows = $(".list-statistics dl");
  rows.each((_index, element) => {
    const item = $(element);
    const link = item.find("a.goView").first();
    const rel = link.attr("data-rel") ?? "";
    const match = rel.match(/^([^/]+)\/([A-Z])\/([12])\/datasetView\.do/);
    if (!match?.[1] || !match[3]) {
      throw new Error(`UI page ${page}: unknown dataset link ${rel}`);
    }
    const landingId = match[1];
    const titleElement = link.find("strong").first().clone();
    titleElement.find("img").remove();

    const info = (label: string): string => {
      for (const span of item.find(".list-statistics-info2 span").toArray()) {
        const spanElement = $(span);
        if (cleanText(spanElement.find("b").first().text()) === label) {
          const clone = spanElement.clone();
          clone.find("b").remove();
          return cleanText(clone.text().replace(/^:\s*/, ""));
        }
      }
      return "";
    };

    const accesses: SeoulUiAccess[] = [];
    item.find(".list-statistics-info3 button").each((_buttonIndex, button) => {
      const buttonElement = $(button);
      const portalLabel = cleanText(buttonElement.text());
      const buttonRel = buttonElement.attr("data-rel") ?? "";
      const tabCode = new URL(
        buttonRel,
        `https://data.seoul.go.kr/dataList/`,
      ).searchParams.get("tab");
      if (!tabCode) {
        throw new Error(
          `UI page ${page}: ${landingId} ${portalLabel} has no tab code`,
        );
      }
      accesses.push({
        type: normalizeSeoulAccessType(portalLabel),
        portalLabel,
        detailUrl: new URL(
          buttonRel,
          "https://data.seoul.go.kr/dataList/",
        ).toString(),
        tabCode,
      });
    });
    if (accesses.length === 0) {
      throw new Error(`UI page ${page}: ${landingId} has no access units`);
    }

    datasets.push({
      landingId,
      serviceKind: match[3] as "1" | "2",
      datasetKind: cleanText(item.find(".stat-ctg span").first().text()),
      title: cleanText(titleElement.text()) || landingId,
      description: cleanText(item.find(".list-statistics-info1").first().text()),
      classification: cleanText(item.find('[class^="stat-class-"]').first().text())
        .replace(/^\[/, "")
        .replace(/\]$/, ""),
      providerName: info("제공기관 :"),
      providerDepartment: info("제공부서 :"),
      modifiedAt: nullableString(info("수정일자 :")),
      landingUrl: new URL(rel, "https://data.seoul.go.kr/dataList/").toString(),
      accesses,
    });
  });
  if (datasets.length !== rows.length) {
    throw new Error(
      `UI page ${page}: parsed ${datasets.length} of ${rows.length} rows`,
    );
  }
  return {
    page,
    reportedDatasetTotal: parseInteger(totalMatch[1]),
    datasets,
  };
}

export function parseCatalogApiResponse(rawText: string): CatalogApiPageResult {
  const root = JSON.parse(rawText) as unknown;
  if (typeof root !== "object" || root === null || Array.isArray(root)) {
    throw new Error("Seoul catalog API response must be a JSON object");
  }
  const service = (root as Record<string, unknown>)[catalogApiServiceName];
  if (typeof service !== "object" || service === null || Array.isArray(service)) {
    throw new Error(`Seoul catalog API has no ${catalogApiServiceName} object`);
  }
  const serviceObject = service as Record<string, unknown>;
  const reportedAccessTotal = Number(serviceObject.list_total_count);
  if (!Number.isSafeInteger(reportedAccessTotal) || reportedAccessTotal < 0) {
    throw new Error("Seoul catalog API list_total_count is invalid");
  }
  const result = serviceObject.RESULT;
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new Error("Seoul catalog API RESULT is invalid");
  }
  const resultObject = result as Record<string, unknown>;
  const resultCode = stringValue(resultObject.CODE);
  const resultMessage = stringValue(resultObject.MESSAGE);
  if (resultCode !== "INFO-000") {
    throw new Error(`Seoul catalog API failed with ${resultCode}: ${resultMessage}`);
  }
  const rows = serviceObject.row;
  if (!Array.isArray(rows)) {
    throw new Error("Seoul catalog API row must be an array");
  }

  const records = rows.map((value, index) =>
    parseCatalogMetadataRecord(value, `catalog API row ${index}`),
  );
  return { reportedAccessTotal, resultCode, resultMessage, records };
}

export function parseCatalogSheetResponse(
  rawText: string,
): CatalogSheetPageResult {
  const value = JSON5.parse(rawText) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Seoul catalog Sheet response must be an object");
  }
  const root = value as Record<string, unknown>;
  if (stringValue(root.result).toLowerCase() !== "ok") {
    throw new Error(`Seoul catalog Sheet failed: ${stringValue(root.result)}`);
  }
  if (
    typeof root.page !== "object" ||
    root.page === null ||
    Array.isArray(root.page)
  ) {
    throw new Error("Seoul catalog Sheet page block is invalid");
  }
  const page = root.page as Record<string, unknown>;
  const pageNumber = Number(page.pageNo);
  const reportedAccessTotal = Number(page.totalCount);
  const reportedPageCount = Number(page.pageCount);
  if (
    !Number.isSafeInteger(pageNumber) ||
    pageNumber < 1 ||
    !Number.isSafeInteger(reportedAccessTotal) ||
    reportedAccessTotal < 0 ||
    !Number.isSafeInteger(reportedPageCount) ||
    reportedPageCount < 1
  ) {
    throw new Error("Seoul catalog Sheet pagination metadata is invalid");
  }
  if (!Array.isArray(root.list)) {
    throw new Error("Seoul catalog Sheet list must be an array");
  }
  const records = root.list.map((record, index) =>
    parseCatalogMetadataRecord(record, `catalog Sheet row ${index}`),
  );
  return { pageNumber, reportedAccessTotal, reportedPageCount, records };
}

function parseCatalogMetadataRecord(
  value: unknown,
  context: string,
): SeoulCatalogApiRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Seoul ${context} is not an object`);
  }
  const raw = value as Record<string, unknown>;
  const catalogId = stringValue(raw.INF_ID);
  const title = stringValue(raw.INF_NM);
  const shortUrl = stringValue(raw.SHORT_URL);
  if (!catalogId || !title) {
    throw new Error(`Seoul ${context} has no INF_ID or INF_NM`);
  }
  const type = normalizeSeoulAccessType(stringValue(raw.SRV_TYPE));
  const updateCycle = stringValue(raw.CHNG_LOAD_CYCLE);
  const description = stringValue(raw.INF_EXP);
  return {
    catalogId,
    landingId: extractLandingId(shortUrl, catalogId),
    type,
    title,
    description,
    classification: stringValue(raw.PAR_INFO_TYPE_NM),
    providerName: stringValue(raw.MNG_ORGAN_NAME),
    providerDepartment: stringValue(raw.MNG_STATION_NAME),
    updateCycle,
    registeredAt: nullableString(raw.DATA_REG_DTTM),
    modifiedAt: nullableString(raw.LAST_UPD_DTTM),
    shortUrl,
    realtime: /실시간/.test(`${updateCycle} ${title} ${description}`),
    raw,
  };
}

function duplicateValues(values: string[]): string[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts]
    .filter(([, count]) => count > 1)
    .map(([value]) => value)
    .sort();
}

function countByAccessType(
  values: Array<{ type: SeoulAccessType }>,
): Record<SeoulAccessType, number> {
  const counts: Record<SeoulAccessType, number> = {
    SHEET: 0,
    OPEN_API: 0,
    FILE: 0,
    LOD: 0,
    CHART: 0,
    MAP: 0,
    LINK: 0,
  };
  for (const value of values) counts[value.type] += 1;
  return counts;
}

function accessKey(landingId: string, type: SeoulAccessType): string {
  return `${landingId}\u0000${type}`;
}

function redactCredential(value: unknown): string {
  let message = value instanceof Error ? value.message : String(value);
  if (!usingSampleKey) {
    for (const secret of [configuredApiKey, encodeURIComponent(configuredApiKey)]) {
      if (secret) message = message.replaceAll(secret, "[REDACTED]");
    }
  }
  return message;
}

async function fetchBuffer(
  url: string,
  accept: string,
  context: string,
): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          accept,
          "user-agent":
            "korea-public-data-mcp-census/0.1 (+public catalog inventory)",
        },
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) {
        throw new Error(`${context}: HTTP ${response.status} ${response.statusText}`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < 4) {
        await new Promise((resolveDelay) =>
          setTimeout(resolveDelay, 750 * 2 ** (attempt - 1)),
        );
      }
    }
  }
  throw new Error(redactCredential(lastError));
}

async function mapConcurrent<T, U>(
  values: T[],
  limit: number,
  action: (value: T) => Promise<U>,
): Promise<U[]> {
  const results = new Array<U>(values.length);
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) return;
      results[index] = await action(values[index] as T);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, () => worker()),
  );
  return results;
}

function saveArtifact(
  artifacts: RawArtifactEvidence[],
  label: string,
  officialUrl: string,
  bytes: Buffer,
  mimeType: string,
  rowCount: number | null,
  compress: boolean,
): RawArtifactEvidence {
  const stored = compress ? gzipSync(bytes, { level: 9 }) : bytes;
  const extension = compress ? ".gz" : mimeType.includes("spreadsheet") ? ".xlsx" : ".bin";
  const localPath = resolve(runDirectory, `${label}${extension}`);
  writeFileSync(localPath, stored);
  const evidence = {
    label,
    officialUrl,
    localPath: relative(repositoryRoot, localPath),
    mimeType,
    rawByteLength: bytes.length,
    storedByteLength: stored.length,
    sha256: sha256(bytes),
    rowCount,
  } satisfies RawArtifactEvidence;
  artifacts.push(evidence);
  return evidence;
}

function parseLatestManifestNotice(html: string): LatestManifestNotice {
  const $ = load(html);
  const candidates: LatestManifestNotice[] = [];
  $("tr").each((_index, row) => {
    const link = $(row).find("a[onclick*='viewDetail']").first();
    const title = cleanText(link.text());
    const titleMatch = title.match(
      /전체\s*공공데이터\s*목록\s*및\s*이용현황\((\d{2,4})년\s*(\d{1,2})월\)/,
    );
    const sequence = (link.attr("onclick") ?? "").match(
      /viewDetail\(['\"]([a-f0-9]+)['\"]\)/i,
    )?.[1];
    if (!titleMatch?.[1] || !titleMatch[2] || !sequence) return;
    const rawYear = Number(titleMatch[1]);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    const month = Number(titleMatch[2]);
    candidates.push({
      sequence,
      title,
      year,
      month,
      detailUrl: `https://data.seoul.go.kr/together/notice/datasetNoticeView.do?seq=${sequence}`,
    });
  });
  candidates.sort((left, right) =>
    right.year * 12 + right.month - (left.year * 12 + left.month),
  );
  const latest = candidates[0];
  if (!latest) throw new Error("Latest Seoul monthly catalog notice was not found");
  return latest;
}

function parseManifestDownload(html: string): ManifestDownload {
  const $ = load(html);
  const link = $(".box-detail-file a[name='downLink']").first();
  // Cheerio follows HTML semantics and lowercases attribute names. Keep both
  // spellings so this parser also works if the upstream switches to XHTML.
  const fileName =
    link.attr("data-filenm") ?? link.attr("data-fileNm") ?? "";
  const boardCode =
    link.attr("data-bbscd") ?? link.attr("data-bbsCd") ?? "";
  if (!fileName || !boardCode || !/\.xlsx$/i.test(fileName)) {
    throw new Error("Official Seoul monthly catalog XLSX link was not found");
  }
  const url = new URL(
    "https://data.seoul.go.kr/together/notice/fileDownload.do",
  );
  url.searchParams.set("bbsCd", boardCode);
  url.searchParams.set("fileNm", fileName);
  return { fileName, boardCode, downloadUrl: url.toString() };
}

function uiPageUrl(page: number): string {
  const url = new URL(catalogListUrl);
  url.searchParams.set("pageIndex", String(page));
  return url.toString();
}

function apiRequestUrl(start: number, end: number): string {
  return `http://openapi.seoul.go.kr:8088/${encodeURIComponent(apiKey)}/json/${catalogApiServiceName}/${start}/${end}/`;
}

function redactedApiUrl(start: number, end: number): string {
  return `http://openapi.seoul.go.kr:8088/<SEOUL_OPEN_DATA_API_KEY>/json/${catalogApiServiceName}/${start}/${end}/`;
}

function catalogSheetDataUrl(requestNumber: number): string {
  const backendPage = 1 + (requestNumber - 1) * (sheetRowsPerRequest / sheetBackendPageStride);
  const url = new URL("https://data.seoul.go.kr/dataList/dataView.do");
  url.searchParams.set("onepagerow", String(sheetRowsPerRequest));
  url.searchParams.set("srvType", "S");
  url.searchParams.set("infId", "OA-2250");
  url.searchParams.set("serviceKind", "0");
  url.searchParams.set("pageNo", String(backendPage));
  url.searchParams.set("ssUserId", "SAMPLE_VIEW");
  url.searchParams.set("strWhere", "");
  // INF_ID alone is not unique: one dataset has several service types. The
  // extra keys prevent concurrent page requests from swapping tied rows at
  // block boundaries and producing phantom duplicates/misses.
  url.searchParams.set(
    "strOrderby",
    "INF_ID ASC,SRV_TYPE ASC,SHORT_URL ASC",
  );
  url.searchParams.set("browser1", "catalog-census");
  url.searchParams.set("version", "1");
  return url.toString();
}

function buildDataGoAliasMap(
  database: ReturnType<typeof openInventoryDatabase>,
): Map<string, DataGoAlias[]> {
  const rows = database
    .prepare(
      `SELECT source_id, external_id, record_type, landing_url, payload_json
       FROM source_observation
       WHERE source_id LIKE 'data-go-kr%'
         AND (
           landing_url LIKE '%data.seoul.go.kr/dataList/%'
           OR payload_json LIKE '%data.seoul.go.kr/dataList/%'
         )`,
    )
    .all() as unknown as Array<DataGoAlias & { payload_json: string }>;
  const result = new Map<string, DataGoAlias[]>();
  for (const row of rows) {
    const haystack = `${row.landing_url}\n${row.payload_json}`;
    const ids = new Set<string>();
    for (const match of haystack.matchAll(
      /https?:\/\/data\.seoul\.go\.kr\/dataList\/([^/?#"\\]+)\/[A-Z]\/[12]\/datasetView\.do/gi,
    )) {
      if (match[1]) ids.add(match[1]);
    }
    for (const id of ids) {
      const aliases = result.get(id) ?? [];
      const alias = {
        source_id: row.source_id,
        external_id: row.external_id,
        record_type: row.record_type,
        landing_url: row.landing_url,
      };
      if (
        !aliases.some(
          (existing) =>
            existing.source_id === alias.source_id &&
            existing.external_id === alias.external_id &&
            existing.record_type === alias.record_type,
        )
      ) {
        aliases.push(alias);
        aliases.sort((left, right) =>
          `${left.source_id}:${left.external_id}:${left.record_type}`.localeCompare(
            `${right.source_id}:${right.external_id}:${right.record_type}`,
          ),
        );
      }
      result.set(id, aliases);
    }
  }
  return result;
}

function mergeAliases(
  aliasMap: Map<string, DataGoAlias[]>,
  ids: string[],
): DataGoAlias[] {
  const result = new Map<string, DataGoAlias>();
  for (const id of ids) {
    for (const alias of aliasMap.get(id) ?? []) {
      result.set(
        `${alias.source_id}:${alias.external_id}:${alias.record_type}`,
        alias,
      );
    }
  }
  return [...result.values()].sort((left, right) =>
    `${left.source_id}:${left.external_id}:${left.record_type}`.localeCompare(
      `${right.source_id}:${right.external_id}:${right.record_type}`,
    ),
  );
}

function buildObservations(
  uiDatasets: SeoulUiDataset[],
  apiRecords: SeoulCatalogApiRecord[],
  manifestRecords: SeoulManifestRecord[],
  aliasMap: Map<string, DataGoAlias[]>,
): InventoryObservation[] {
  const aggregates = new Map<string, DatasetAggregate>();
  const manifestByLandingId = new Map(
    manifestRecords.map((record) => [record.landingId, record]),
  );
  for (const ui of uiDatasets) {
    aggregates.set(ui.landingId, {
      landingId: ui.landingId,
      ui,
      apiRecords: [],
      manifest: manifestByLandingId.get(ui.landingId) ?? null,
    });
  }
  for (const api of apiRecords) {
    const aggregate = aggregates.get(api.landingId) ?? {
      landingId: api.landingId,
      ui: null,
      apiRecords: [],
      manifest: manifestByLandingId.get(api.landingId) ?? null,
    };
    aggregate.apiRecords.push(api);
    aggregates.set(api.landingId, aggregate);
  }

  const observations: InventoryObservation[] = [];
  for (const aggregate of [...aggregates.values()].sort((left, right) =>
    left.landingId.localeCompare(right.landingId),
  )) {
    const representativeApi = aggregate.apiRecords[0] ?? null;
    const catalogIds = [
      ...new Set([
        ...aggregate.apiRecords.map((record) => record.catalogId),
        ...(aggregate.manifest ? [aggregate.manifest.serviceId] : []),
      ]),
    ].sort();
    const aliases = mergeAliases(aliasMap, [aggregate.landingId, ...catalogIds]);
    const uiAccesses = aggregate.ui?.accesses ?? [];
    const apiAccesses = aggregate.apiRecords;
    const types = [
      ...new Set([
        ...uiAccesses.map((access) => access.type),
        ...apiAccesses.map((access) => access.type),
      ]),
    ].sort() as SeoulAccessType[];
    const title =
      aggregate.ui?.title ?? representativeApi?.title ?? aggregate.landingId;
    const description =
      aggregate.ui?.description ?? representativeApi?.description ?? "";
    const classification =
      aggregate.ui?.classification ?? representativeApi?.classification ?? "";
    const providerName =
      aggregate.ui?.providerName ?? representativeApi?.providerName ?? "";
    const landingUrl =
      aggregate.ui?.landingUrl ??
      aggregate.manifest?.landingUrl ??
      representativeApi?.shortUrl ??
      "";
    const datasetPayload = {
      seoul_source_id: aggregate.landingId,
      seoul_catalog_ids: catalogIds,
      dataset_kind: aggregate.ui?.datasetKind ?? aggregate.manifest?.datasetKind ?? "",
      service_kind: aggregate.ui?.serviceKind ?? null,
      access_types: types,
      current_ui_observed: aggregate.ui !== null,
      official_catalog_api_observed: aggregate.apiRecords.length > 0,
      latest_monthly_manifest: aggregate.manifest,
      data_go_kr_aliases: aliases,
    };
    observations.push(
      makeObservation({
        externalId: aggregate.landingId,
        recordType: "DATASET",
        title,
        description,
        classification,
        providerName,
        landingUrl,
        sourceModifiedAt:
          aggregate.ui?.modifiedAt ??
          representativeApi?.modifiedAt ??
          aggregate.manifest?.modifiedAt ??
          null,
        payload: datasetPayload,
        checklistStatus: "ACCESS_EVIDENCE_READY",
      }),
    );

    for (const type of types) {
      const uiAccess = uiAccesses.find((access) => access.type === type) ?? null;
      const apiAccess = apiAccesses.find((access) => access.type === type) ?? null;
      const realtime =
        apiAccess?.realtime ??
        /실시간/.test(`${title} ${description}`);
      const payload = {
        seoul_source_id: aggregate.landingId,
        seoul_catalog_id: apiAccess?.catalogId ?? aggregate.manifest?.serviceId ?? null,
        access_type: type,
        portal_label: uiAccess?.portalLabel ?? null,
        portal_tab_code: uiAccess?.tabCode ?? null,
        detail_url: uiAccess?.detailUrl ?? apiAccess?.shortUrl ?? "",
        update_cycle: apiAccess?.updateCycle ?? null,
        delivery_mode:
          type === "OPEN_API" && realtime
            ? "REALTIME"
            : type === "OPEN_API"
              ? "SCHEDULED_OR_UNSPECIFIED"
              : "NOT_APPLICABLE",
        realtime,
        authentication_required: type === "OPEN_API",
        authentication_environment_variable:
          type === "OPEN_API" ? "SEOUL_OPEN_DATA_API_KEY" : null,
        official_catalog_metadata_row: apiAccess?.raw ?? null,
        data_go_kr_aliases: aliases,
      };
      observations.push(
        makeObservation({
          externalId: aggregate.landingId,
          recordType: type,
          title: `${title} (${type})`,
          description,
          classification,
          providerName,
          landingUrl: uiAccess?.detailUrl ?? apiAccess?.shortUrl ?? landingUrl,
          sourceModifiedAt:
            apiAccess?.modifiedAt ?? aggregate.ui?.modifiedAt ?? null,
          payload,
          checklistStatus:
            type === "OPEN_API" && usingSampleKey
              ? "BLOCKED_AUTH"
              : "ACCESS_EVIDENCE_READY",
        }),
      );
    }
  }
  return observations;
}

function makeObservation(input: {
  externalId: string;
  recordType: string;
  title: string;
  description: string;
  classification: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
  checklistStatus: "ACCESS_EVIDENCE_READY" | "BLOCKED_AUTH";
}): InventoryObservation {
  const payloadJson = JSON.stringify(input.payload);
  return {
    observationId: `${sourceId}:${input.recordType}:${input.externalId}`,
    externalId: input.externalId,
    recordType: input.recordType,
    title: input.title,
    description: input.description,
    classification: input.classification,
    providerName: input.providerName,
    landingUrl: input.landingUrl,
    sourceModifiedAt: input.sourceModifiedAt,
    payloadJson,
    payloadSha256: sha256(payloadJson),
    checklistStatus: input.checklistStatus,
  };
}

async function runCollector(): Promise<void> {
  const database = openInventoryDatabase();
  const startedAt = utcNow();
  database
    .prepare(
      `INSERT INTO source_registry (
        source_id, name, official_owner, base_url, authority_level,
        collector_type, enumeration_url, auth_env_var, review_state,
        enabled, discovered_from, notes, last_checked_at
      ) VALUES (?, ?, ?, ?, 'AGGREGATOR', 'MANIFEST', ?, ?,
        'ENUMERATION_VERIFIED', 1, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        collector_type = excluded.collector_type,
        enumeration_url = excluded.enumeration_url,
        auth_env_var = excluded.auth_env_var,
        review_state = CASE
          WHEN source_registry.review_state IN ('CONVERGED', 'REJECTED')
            THEN source_registry.review_state
          ELSE excluded.review_state
        END,
        notes = excluded.notes,
        last_checked_at = excluded.last_checked_at`,
    )
    .run(
      sourceId,
      "서울 열린데이터광장",
      "서울특별시",
      "https://data.seoul.go.kr/",
      catalogApiDocumentationUrl,
      "SEOUL_OPEN_DATA_API_KEY",
      "서울 열린데이터광장 공식 서비스 현황 API·화면 카탈로그·월간 XLSX",
      "SearchOpenDataServiceList와 화면 목록을 대칭 대조하고 SHEET·OPEN API·FILE·LOD·CHART·MAP·LINK 접근 단위를 열거한다.",
      startedAt,
    );
  const epoch = database
    .prepare("SELECT epoch_id FROM census_epoch WHERE epoch_id = ?")
    .get(epochId);
  if (!epoch) {
    database.close();
    throw new Error(
      `Census epoch ${epochId} does not exist. Run npm run inventory:init first.`,
    );
  }
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version,
        parser_version, started_at, status, notes
      ) VALUES (?, ?, ?, 'FULL', 'seoul-catalog-v1',
        'seoul-parser-v1', ?, 'RUNNING', ?)`,
    )
    .run(
      runId,
      epochId,
      sourceId,
      startedAt,
      usingSampleKey
        ? "Public sample key: this run cannot become COMPLETE"
        : "Configured API key is used in memory and never persisted",
    );

  const artifacts: RawArtifactEvidence[] = [];
  try {
    const [
      noticeListBytes,
      indexBytes,
      apiDocBytes,
      apiMetadataBytes,
      sheetMetadataBytes,
    ] =
      await Promise.all([
        fetchBuffer(noticeListUrl, "text/html", "monthly notice list"),
        fetchBuffer(portalIndexUrl, "text/html", "portal index"),
        fetchBuffer(catalogApiDocumentationUrl, "text/html", "catalog API docs"),
        fetchBuffer(catalogApiMetadataUrl, "text/html", "catalog API metadata"),
        fetchBuffer(catalogSheetMetadataUrl, "text/html", "catalog Sheet metadata"),
      ]);
    const noticeListHtml = noticeListBytes.toString("utf8");
    const indexHtml = indexBytes.toString("utf8");
    const apiDocHtml = apiDocBytes.toString("utf8");
    const apiMetadataHtml = apiMetadataBytes.toString("utf8");
    const sheetMetadataHtml = sheetMetadataBytes.toString("utf8");
    if (
      !apiDocHtml.includes("서울시 열린데이터광장 서비스 현황") ||
      !apiMetadataHtml.includes(catalogApiServiceName) ||
      !sheetMetadataHtml.includes("/dataList/dataView.do?onepagerow=1000")
    ) {
      throw new Error("Official Seoul catalog API documentation changed shape");
    }
    saveArtifact(
      artifacts,
      "monthly-notice-list",
      noticeListUrl,
      noticeListBytes,
      "text/html",
      null,
      true,
    );
    saveArtifact(
      artifacts,
      "portal-index",
      portalIndexUrl,
      indexBytes,
      "text/html",
      null,
      true,
    );
    saveArtifact(
      artifacts,
      "catalog-api-documentation",
      catalogApiDocumentationUrl,
      apiDocBytes,
      "text/html",
      null,
      true,
    );
    saveArtifact(
      artifacts,
      "catalog-api-metadata",
      catalogApiMetadataUrl,
      apiMetadataBytes,
      "text/html",
      null,
      true,
    );
    saveArtifact(
      artifacts,
      "catalog-sheet-metadata",
      catalogSheetMetadataUrl,
      sheetMetadataBytes,
      "text/html",
      null,
      true,
    );

    const latestNotice = parseLatestManifestNotice(noticeListHtml);
    const noticeDetailBytes = await fetchBuffer(
      latestNotice.detailUrl,
      "text/html",
      "monthly notice detail",
    );
    const noticeDetailHtml = noticeDetailBytes.toString("utf8");
    saveArtifact(
      artifacts,
      "monthly-notice-detail",
      latestNotice.detailUrl,
      noticeDetailBytes,
      "text/html",
      null,
      true,
    );
    const manifestDownload = parseManifestDownload(noticeDetailHtml);
    const manifestBytes = await fetchBuffer(
      manifestDownload.downloadUrl,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "monthly catalog XLSX",
    );
    const manifest = parseManifestWorkbook(manifestBytes);
    saveArtifact(
      artifacts,
      "monthly-catalog",
      manifestDownload.downloadUrl,
      manifestBytes,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      manifest.records.length,
      false,
    );

    const portalAccessCounts = parsePortalAccessCounts(indexHtml);
    const portalReportedAccessTotal = Object.values(portalAccessCounts).reduce(
      (sum, count) => sum + count,
      0,
    );

    const firstSheetUrl = catalogSheetDataUrl(1);
    const firstSheetBytes = await fetchBuffer(
      firstSheetUrl,
      "text/plain,application/json",
      "catalog Sheet data page 1",
    );
    const firstSheetPage = parseCatalogSheetResponse(
      firstSheetBytes.toString("utf8"),
    );
    saveArtifact(
      artifacts,
      "catalog-sheet-page-0001",
      firstSheetUrl,
      firstSheetBytes,
      "application/json5",
      firstSheetPage.records.length,
      true,
    );
    const expectedSheetRequests = Math.ceil(
      firstSheetPage.reportedAccessTotal / sheetRowsPerRequest,
    );
    const defaultSheetRequests = maxUiPages === null ? expectedSheetRequests : 1;
    const requestedSheetRequests = Math.min(
      expectedSheetRequests,
      maxSheetRequests ?? defaultSheetRequests,
    );
    const remainingSheetRequestNumbers = Array.from(
      { length: Math.max(0, requestedSheetRequests - 1) },
      (_value, index) => index + 2,
    );
    const remainingSheetPages = await mapConcurrent(
      remainingSheetRequestNumbers,
      concurrency,
      async (requestNumber) => {
        const url = catalogSheetDataUrl(requestNumber);
        const bytes = await fetchBuffer(
          url,
          "text/plain,application/json",
          `catalog Sheet data page ${requestNumber}`,
        );
        const page = parseCatalogSheetResponse(bytes.toString("utf8"));
        if (page.reportedAccessTotal !== firstSheetPage.reportedAccessTotal) {
          throw new Error(
            `Catalog Sheet total changed during the run: ${firstSheetPage.reportedAccessTotal} -> ${page.reportedAccessTotal}`,
          );
        }
        saveArtifact(
          artifacts,
          `catalog-sheet-page-${String(requestNumber).padStart(4, "0")}`,
          url,
          bytes,
          "application/json5",
          page.records.length,
          true,
        );
        return page;
      },
    );
    const sheetPages = [firstSheetPage, ...remainingSheetPages];
    const sheetRecords = sheetPages.flatMap((page) => page.records);
    const sheetAccessKeys = sheetRecords.map((record) =>
      accessKey(record.landingId, record.type),
    );
    const duplicateSheetAccessKeys = duplicateValues(sheetAccessKeys);
    const uniqueSheetAccessKeys = new Set(sheetAccessKeys);
    const sheetAccessCounts = countByAccessType(sheetRecords);
    const sheetPortalCountMismatches =
      requestedSheetRequests === expectedSheetRequests
        ? Object.entries(portalAccessCounts)
            .filter(
              ([type, count]) =>
                sheetAccessCounts[type as SeoulAccessType] !== count,
            )
            .map(([type]) => type)
        : [];
    const sheetFull =
      requestedSheetRequests === expectedSheetRequests &&
      sheetRecords.length === firstSheetPage.reportedAccessTotal &&
      uniqueSheetAccessKeys.size === firstSheetPage.reportedAccessTotal &&
      duplicateSheetAccessKeys.length === 0 &&
      sheetPortalCountMismatches.length === 0;

    const firstApiBytes = await fetchBuffer(
      apiRequestUrl(1, apiPageSize),
      "application/json",
      "catalog API page 1",
    );
    const firstApiPage = parseCatalogApiResponse(firstApiBytes.toString("utf8"));
    saveArtifact(
      artifacts,
      "catalog-api-page-0001",
      redactedApiUrl(1, apiPageSize),
      firstApiBytes,
      "application/json",
      firstApiPage.records.length,
      true,
    );
    const expectedApiRequests = usingSampleKey
      ? 1
      : firstApiPage.reportedAccessTotal <= apiPageSize
        ? 1
        : 1 +
          Math.ceil(
            (firstApiPage.reportedAccessTotal - apiPageSize) / apiPageStep,
          );
    const requestedApiRequests = usingSampleKey
      ? 1
      : Math.min(expectedApiRequests, maxApiRequests ?? expectedApiRequests);
    const remainingApiRequestNumbers = Array.from(
      { length: Math.max(0, requestedApiRequests - 1) },
      (_value, index) => index + 2,
    );
    const remainingApiPages = await mapConcurrent(
      remainingApiRequestNumbers,
      concurrency,
      async (requestNumber) => {
        const start = (requestNumber - 1) * apiPageStep + 1;
        const end = Math.min(
          start + apiPageSize - 1,
          firstApiPage.reportedAccessTotal,
        );
        const bytes = await fetchBuffer(
          apiRequestUrl(start, end),
          "application/json",
          `catalog API page ${requestNumber}`,
        );
        const page = parseCatalogApiResponse(bytes.toString("utf8"));
        if (page.reportedAccessTotal !== firstApiPage.reportedAccessTotal) {
          throw new Error(
            `Catalog API total changed during the run: ${firstApiPage.reportedAccessTotal} -> ${page.reportedAccessTotal}`,
          );
        }
        saveArtifact(
          artifacts,
          `catalog-api-page-${String(requestNumber).padStart(4, "0")}`,
          redactedApiUrl(start, end),
          bytes,
          "application/json",
          page.records.length,
          true,
        );
        return page;
      },
    );
    const apiPages = [firstApiPage, ...remainingApiPages];
    const apiRawRecords = apiPages.flatMap((page) => page.records);
    const apiAccessKeys = apiRawRecords.map((record) =>
      accessKey(record.landingId, record.type),
    );
    const duplicateApiAccessKeys = duplicateValues(apiAccessKeys);
    const apiRecordByAccessKey = new Map<string, SeoulCatalogApiRecord>();
    for (const record of apiRawRecords) {
      const key = accessKey(record.landingId, record.type);
      if (!apiRecordByAccessKey.has(key)) apiRecordByAccessKey.set(key, record);
    }
    const apiRecords = [...apiRecordByAccessKey.values()];
    const uniqueApiAccessKeys = new Set(apiRecordByAccessKey.keys());
    const apiFull =
      !usingSampleKey &&
      requestedApiRequests === expectedApiRequests &&
      uniqueApiAccessKeys.size === firstApiPage.reportedAccessTotal;

    const firstUiBytes = await fetchBuffer(
      uiPageUrl(1),
      "text/html",
      "UI catalog page 1",
    );
    const firstUiPage = parseUiCatalogPage(firstUiBytes.toString("utf8"), 1);
    saveArtifact(
      artifacts,
      "ui-page-0001",
      uiPageUrl(1),
      firstUiBytes,
      "text/html",
      firstUiPage.datasets.length,
      true,
    );
    const uiPageSize = firstUiPage.datasets.length;
    if (uiPageSize < 1) throw new Error("The first Seoul UI catalog page is empty");
    const expectedUiPages = Math.ceil(
      firstUiPage.reportedDatasetTotal / uiPageSize,
    );
    const requestedUiPages = Math.min(
      expectedUiPages,
      maxUiPages ?? expectedUiPages,
    );
    const remainingUiPageNumbers = Array.from(
      { length: Math.max(0, requestedUiPages - 1) },
      (_value, index) => index + 2,
    );
    const remainingUiPages = await mapConcurrent(
      remainingUiPageNumbers,
      concurrency,
      async (pageNumber) => {
        const url = uiPageUrl(pageNumber);
        const bytes = await fetchBuffer(
          url,
          "text/html",
          `UI catalog page ${pageNumber}`,
        );
        const page = parseUiCatalogPage(bytes.toString("utf8"), pageNumber);
        if (page.reportedDatasetTotal !== firstUiPage.reportedDatasetTotal) {
          throw new Error(
            `UI dataset total changed during the run: ${firstUiPage.reportedDatasetTotal} -> ${page.reportedDatasetTotal}`,
          );
        }
        saveArtifact(
          artifacts,
          `ui-page-${String(pageNumber).padStart(4, "0")}`,
          url,
          bytes,
          "text/html",
          page.datasets.length,
          true,
        );
        return page;
      },
    );
    const uiPages = [firstUiPage, ...remainingUiPages];
    const uiDatasets = uiPages.flatMap((page) => page.datasets);
    const duplicateUiDatasetIds = duplicateValues(
      uiDatasets.map((dataset) => dataset.landingId),
    );
    const uiAccesses = uiDatasets.flatMap((dataset) =>
      dataset.accesses.map((access) => ({
        ...access,
        landingId: dataset.landingId,
      })),
    );
    const uiAccessKeys = uiAccesses.map((access) =>
      accessKey(access.landingId, access.type),
    );
    const duplicateUiAccessKeys = duplicateValues(uiAccessKeys);
    const uniqueUiDatasetIds = new Set(
      uiDatasets.map((dataset) => dataset.landingId),
    );
    const uniqueUiAccessKeys = new Set(uiAccessKeys);
    const uiAccessCounts = countByAccessType(uiAccesses);
    const accessCountMismatches = Object.entries(portalAccessCounts)
      .filter(
        ([type, count]) =>
          uiAccessCounts[type as SeoulAccessType] !== count,
      )
      .map(([type]) => type);
    const uiFull =
      requestedUiPages === expectedUiPages &&
      uiDatasets.length === firstUiPage.reportedDatasetTotal &&
      uniqueUiDatasetIds.size === firstUiPage.reportedDatasetTotal &&
      duplicateUiDatasetIds.length === 0 &&
      uiAccesses.length === portalReportedAccessTotal &&
      uniqueUiAccessKeys.size === portalReportedAccessTotal &&
      duplicateUiAccessKeys.length === 0 &&
      accessCountMismatches.length === 0;

    const apiOnlyAccessKeys = apiFull
      ? [...uniqueApiAccessKeys].filter((key) => !uniqueUiAccessKeys.has(key))
      : [];
    const uiOnlyAccessKeys = apiFull
      ? [...uniqueUiAccessKeys].filter((key) => !uniqueApiAccessKeys.has(key))
      : [];
    const apiAccessCounts = countByAccessType(apiRecords);
    const apiPortalCountMismatches = apiFull
      ? Object.entries(portalAccessCounts)
          .filter(
            ([type, count]) =>
              apiAccessCounts[type as SeoulAccessType] !== count,
          )
          .map(([type]) => type)
      : [];
    const sheetOnlyAccessKeys = sheetFull
      ? [...uniqueSheetAccessKeys].filter((key) => !uniqueUiAccessKeys.has(key))
      : [];
    const uiOnlyFromSheetAccessKeys = sheetFull
      ? [...uniqueUiAccessKeys].filter((key) => !uniqueSheetAccessKeys.has(key))
      : [];
    const metadataByAccessKey = new Map<string, SeoulCatalogApiRecord>();
    for (const record of sheetRecords) {
      metadataByAccessKey.set(accessKey(record.landingId, record.type), record);
    }
    for (const record of apiRecords) {
      const key = accessKey(record.landingId, record.type);
      if (!metadataByAccessKey.has(key)) metadataByAccessKey.set(key, record);
    }
    const catalogMetadataRecords = [...metadataByAccessKey.values()];

    const manifestLandingIds = new Set(
      manifest.records.map((record) => record.landingId),
    );
    const monthlyMissingFromCurrent = uiFull
      ? [...manifestLandingIds].filter((id) => !uniqueUiDatasetIds.has(id))
      : [];
    const currentAddedAfterMonthly = uiFull
      ? [...uniqueUiDatasetIds].filter((id) => !manifestLandingIds.has(id))
      : [];
    const manifestValid =
      manifest.records.length > 0 &&
      manifest.duplicateServiceIds.length === 0 &&
      manifest.duplicateLandingIds.length === 0;
    const complete =
      !usingSampleKey &&
      apiFull &&
      sheetFull &&
      uiFull &&
      manifestValid &&
      firstApiPage.reportedAccessTotal === portalReportedAccessTotal &&
      firstSheetPage.reportedAccessTotal === portalReportedAccessTotal &&
      apiOnlyAccessKeys.length === 0 &&
      uiOnlyAccessKeys.length === 0 &&
      sheetOnlyAccessKeys.length === 0 &&
      uiOnlyFromSheetAccessKeys.length === 0 &&
      apiPortalCountMismatches.length === 0;
    const status = complete ? "COMPLETE" : "PARTIAL";

    const aliasMap = buildDataGoAliasMap(database);
    const observations = buildObservations(
      uiDatasets,
      catalogMetadataRecords,
      manifest.records,
      aliasMap,
    );
    const previousCompleteRun = database
      .prepare(
        `SELECT run_id
         FROM crawl_run
         WHERE source_id = ? AND status = 'COMPLETE'
         ORDER BY finished_at DESC, started_at DESC
         LIMIT 1`,
      )
      .get(sourceId) as { run_id: string } | undefined;
    const previousSnapshotIds = new Set<string>(
      previousCompleteRun
        ? (
            database
              .prepare(
                `SELECT observation_id
                 FROM source_snapshot_member
                 WHERE run_id = ?`,
              )
              .all(previousCompleteRun.run_id) as unknown as Array<{
              observation_id: string;
            }>
          ).map((row) => row.observation_id)
        : [],
    );
    const existingRows = database
      .prepare(
        `SELECT observation_id, payload_sha256
         FROM source_observation
         WHERE source_id = ?`,
      )
      .all(sourceId) as unknown as Array<{
      observation_id: string;
      payload_sha256: string;
    }>;
    const existingHashes = new Map(
      existingRows.map((row) => [row.observation_id, row.payload_sha256]),
    );
    const currentObservationIds = new Set(
      observations.map((observation) => observation.observationId),
    );
    const newCount = observations.filter(
      (observation) => !existingHashes.has(observation.observationId),
    ).length;
    const changedCount = observations.filter((observation) => {
      const existing = existingHashes.get(observation.observationId);
      return existing !== undefined && existing !== observation.payloadSha256;
    }).length;
    const missingCount = complete
      ? [...previousSnapshotIds].filter((id) => !currentObservationIds.has(id)).length
      : 0;
    const finishedAt = utcNow();

    database.exec("BEGIN IMMEDIATE");
    try {
      if (complete) {
        database
          .prepare(
            "UPDATE source_observation SET active_in_source = 0 WHERE source_id = ?",
          )
          .run(sourceId);
      }
      const upsertObservation = database.prepare(
        `INSERT INTO source_observation (
          observation_id, source_id, external_id, record_type, title,
          description, classification, provider_code, provider_name,
          landing_url, source_modified_at, payload_json, payload_sha256,
          active_in_source, first_seen_at, last_seen_at, first_run_id,
          last_run_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
        ON CONFLICT(source_id, external_id, record_type) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          classification = excluded.classification,
          provider_name = excluded.provider_name,
          landing_url = excluded.landing_url,
          source_modified_at = excluded.source_modified_at,
          payload_json = excluded.payload_json,
          payload_sha256 = excluded.payload_sha256,
          active_in_source = 1,
          last_seen_at = excluded.last_seen_at,
          last_run_id = excluded.last_run_id`,
      );
      const insertSnapshotMember = database.prepare(
        `INSERT OR IGNORE INTO source_snapshot_member (run_id, observation_id)
         VALUES (?, ?)`,
      );
      const upsertChecklist = database.prepare(
        `INSERT INTO mcp_checklist (
          observation_id, status, evidence_json, updated_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(observation_id) DO UPDATE SET
          status = CASE
            WHEN mcp_checklist.status IN (
              'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'BLOCKED_AUTH', 'STALE'
            ) THEN excluded.status
            ELSE mcp_checklist.status
          END,
          evidence_json = CASE
            WHEN mcp_checklist.status IN (
              'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'BLOCKED_AUTH', 'STALE'
            ) THEN excluded.evidence_json
            ELSE mcp_checklist.evidence_json
          END,
          updated_at = CASE
            WHEN mcp_checklist.status IN (
              'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'BLOCKED_AUTH', 'STALE'
            ) THEN excluded.updated_at
            ELSE mcp_checklist.updated_at
          END`,
      );
      for (const observation of observations) {
        upsertObservation.run(
          observation.observationId,
          sourceId,
          observation.externalId,
          observation.recordType,
          observation.title,
          observation.description,
          observation.classification,
          observation.providerName,
          observation.landingUrl,
          observation.sourceModifiedAt,
          observation.payloadJson,
          observation.payloadSha256,
          startedAt,
          finishedAt,
          runId,
          runId,
        );
        insertSnapshotMember.run(runId, observation.observationId);
        upsertChecklist.run(
          observation.observationId,
          observation.checklistStatus,
          JSON.stringify([
            {
              run_id: runId,
              source_id: sourceId,
              catalog_api_authenticated: !usingSampleKey,
              catalog_api_full: apiFull,
              catalog_sheet_full: sheetFull,
              ui_full: uiFull,
            },
          ]),
          finishedAt,
        );
      }
      const insertArtifact = database.prepare(
        `INSERT OR IGNORE INTO raw_artifact (
          artifact_id, run_id, source_id, official_url, local_path,
          fetched_at, mime_type, byte_length, sha256, row_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      artifacts.forEach((artifact, index) => {
        insertArtifact.run(
          `${runId}:${String(index + 1).padStart(4, "0")}:${artifact.sha256.slice(0, 12)}`,
          runId,
          sourceId,
          artifact.officialUrl,
          artifact.localPath,
          finishedAt,
          artifact.mimeType,
          artifact.rawByteLength,
          artifact.sha256,
          artifact.rowCount,
        );
      });
      const aggregateArtifactHash = sha256(
        artifacts
          .map((artifact) => artifact.sha256)
          .sort()
          .join("\n"),
      );
      const blockers = [
        usingSampleKey
          ? "SEOUL_OPEN_DATA_API_KEY가 없어 공식 전수 API는 공개 sample 키 5건만 검증됨"
          : null,
        !apiFull ? "공식 SearchOpenDataServiceList 전수 수집 미완료" : null,
        !sheetFull ? "공식 OA-2250 Sheet 전수 메타 수집 미완료" : null,
        !uiFull ? "화면 카탈로그 전 페이지 수집 또는 건수 대조 미완료" : null,
        !manifestValid ? "월간 공식 XLSX 중복 또는 파싱 검증 실패" : null,
        firstApiPage.reportedAccessTotal !== portalReportedAccessTotal
          ? "공식 API 총건수와 포털 유형별 총합 불일치"
          : null,
        apiOnlyAccessKeys.length > 0 || uiOnlyAccessKeys.length > 0
          ? "공식 API와 화면 접근 단위 대칭 차집합 존재"
          : null,
        sheetOnlyAccessKeys.length > 0 || uiOnlyFromSheetAccessKeys.length > 0
          ? "공식 Sheet와 화면 접근 단위 대칭 차집합 존재"
          : null,
      ].filter((value): value is string => value !== null);
      database
        .prepare(
          `UPDATE crawl_run SET
            finished_at = ?, status = ?, reported_total = ?, fetched_count = ?,
            unique_count = ?, new_count = ?, changed_count = ?,
            missing_count = ?, fatal_error_count = 0, artifact_sha256 = ?,
            notes = ?
          WHERE run_id = ?`,
        )
        .run(
          finishedAt,
          status,
          firstUiPage.reportedDatasetTotal + portalReportedAccessTotal,
          uiDatasets.length +
            uiAccesses.length +
            apiRecords.length +
            sheetRecords.length,
          observations.length,
          newCount,
          changedCount,
          missingCount,
          aggregateArtifactHash,
          blockers.length === 0 ? "All completion predicates passed" : blockers.join("; "),
          runId,
        );
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }

    const report = {
      run_id: runId,
      source_id: sourceId,
      epoch_id: epochId,
      started_at: startedAt,
      finished_at: finishedAt,
      status,
      authentication: {
        environment_variable: "SEOUL_OPEN_DATA_API_KEY",
        configured_non_sample_key: !usingSampleKey,
        sample_key_used: usingSampleKey,
        credential_persisted: false,
        completion_requires_non_sample_key: true,
      },
      official_enumerators: {
        catalog_api_documentation: catalogApiDocumentationUrl,
        catalog_api_service: catalogApiServiceName,
        catalog_sheet_metadata: catalogSheetMetadataUrl,
        catalog_ui: catalogListUrl,
        portal_index: portalIndexUrl,
        latest_monthly_manifest_notice: latestNotice,
        latest_monthly_manifest_download: {
          board_code: manifestDownload.boardCode,
          file_name: manifestDownload.fileName,
          url: manifestDownload.downloadUrl,
        },
      },
      catalog_api: {
        reported_access_total: firstApiPage.reportedAccessTotal,
        expected_requests: expectedApiRequests,
        fetched_requests: apiPages.length,
        fetched_rows: apiRawRecords.length,
        unique_access_units: uniqueApiAccessKeys.size,
        overlap_rows_per_request: apiOverlap,
        duplicate_access_units_from_overlap: duplicateApiAccessKeys,
        counts_by_type: apiAccessCounts,
        realtime_open_api_units: apiRecords.filter(
          (record) => record.type === "OPEN_API" && record.realtime,
        ).length,
        full: apiFull,
      },
      catalog_sheet: {
        reported_access_total: firstSheetPage.reportedAccessTotal,
        reported_backend_page_count: firstSheetPage.reportedPageCount,
        expected_requests: expectedSheetRequests,
        fetched_requests: sheetPages.length,
        fetched_rows: sheetRecords.length,
        unique_access_units: uniqueSheetAccessKeys.size,
        duplicate_access_units: duplicateSheetAccessKeys,
        counts_by_type: sheetAccessCounts,
        realtime_open_api_units: sheetRecords.filter(
          (record) => record.type === "OPEN_API" && record.realtime,
        ).length,
        full: sheetFull,
      },
      catalog_ui: {
        reported_dataset_total: firstUiPage.reportedDatasetTotal,
        expected_pages: expectedUiPages,
        fetched_pages: uiPages.length,
        fetched_rows: uiDatasets.length,
        unique_datasets: uniqueUiDatasetIds.size,
        duplicate_dataset_ids: duplicateUiDatasetIds,
        access_units: uiAccesses.length,
        unique_access_units: uniqueUiAccessKeys.size,
        duplicate_access_units: duplicateUiAccessKeys,
        counts_by_type: uiAccessCounts,
        full: uiFull,
      },
      portal_index: {
        counts_by_type: portalAccessCounts,
        reported_access_total: portalReportedAccessTotal,
        ui_count_mismatches: accessCountMismatches,
        api_count_mismatches: apiPortalCountMismatches,
        sheet_count_mismatches: sheetPortalCountMismatches,
      },
      monthly_manifest: {
        period: `${latestNotice.year}-${String(latestNotice.month).padStart(2, "0")}`,
        records: manifest.records.length,
        unique_service_ids: new Set(
          manifest.records.map((record) => record.serviceId),
        ).size,
        unique_landing_ids: manifestLandingIds.size,
        duplicate_service_ids: manifest.duplicateServiceIds,
        duplicate_landing_ids: manifest.duplicateLandingIds,
        worksheet_dimension: manifest.worksheetDimension,
        physical_rows: manifest.physicalRowCount,
        styled_empty_rows: manifest.styledEmptyRowCount,
        status_counts: Object.fromEntries(
          [...new Set(manifest.records.map((record) => record.serviceStatus))].map(
            (value) => [
              value,
              manifest.records.filter((record) => record.serviceStatus === value)
                .length,
            ],
          ),
        ),
        dataset_kind_counts: Object.fromEntries(
          [...new Set(manifest.records.map((record) => record.datasetKind))].map(
            (value) => [
              value,
              manifest.records.filter((record) => record.datasetKind === value)
                .length,
            ],
          ),
        ),
        missing_from_current_ui: monthlyMissingFromCurrent,
        added_to_current_ui_after_manifest: currentAddedAfterMonthly,
        valid: manifestValid,
      },
      symmetric_difference: {
        api_only_access_units: apiOnlyAccessKeys,
        ui_only_from_api_access_units: uiOnlyAccessKeys,
        sheet_only_access_units: sheetOnlyAccessKeys,
        ui_only_from_sheet_access_units: uiOnlyFromSheetAccessKeys,
        api_evaluated: apiFull && uiFull,
        sheet_evaluated: sheetFull && uiFull,
      },
      inventory: {
        observations: observations.length,
        new: newCount,
        changed: changedCount,
        missing_from_previous_complete: missingCount,
        seoul_ids_with_data_go_aliases: aliasMap.size,
        checklist_status_counts: {
          ACCESS_EVIDENCE_READY: observations.filter(
            (observation) =>
              observation.checklistStatus === "ACCESS_EVIDENCE_READY",
          ).length,
          BLOCKED_AUTH: observations.filter(
            (observation) => observation.checklistStatus === "BLOCKED_AUTH",
          ).length,
        },
      },
      completion_predicates: {
        non_sample_api_key: !usingSampleKey,
        catalog_api_full: apiFull,
        catalog_sheet_full: sheetFull,
        catalog_ui_full: uiFull,
        monthly_manifest_valid: manifestValid,
        api_total_equals_portal_type_sum:
          firstApiPage.reportedAccessTotal === portalReportedAccessTotal,
        sheet_total_equals_portal_type_sum:
          firstSheetPage.reportedAccessTotal === portalReportedAccessTotal,
        api_ui_symmetric_difference_zero:
          apiFull &&
          uiFull &&
          apiOnlyAccessKeys.length === 0 &&
          uiOnlyAccessKeys.length === 0,
        sheet_ui_symmetric_difference_zero:
          sheetFull &&
          uiFull &&
          sheetOnlyAccessKeys.length === 0 &&
          uiOnlyFromSheetAccessKeys.length === 0,
        access_type_counts_reconciled:
          accessCountMismatches.length === 0 &&
          apiPortalCountMismatches.length === 0 &&
          sheetPortalCountMismatches.length === 0,
      },
      raw_artifacts: artifacts.map((artifact) => ({
        label: artifact.label,
        official_url: artifact.officialUrl,
        local_path: artifact.localPath,
        mime_type: artifact.mimeType,
        raw_byte_length: artifact.rawByteLength,
        stored_byte_length: artifact.storedByteLength,
        sha256: artifact.sha256,
        row_count: artifact.rowCount,
      })),
    };
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(
      JSON.stringify(
        {
          run_id: runId,
          status,
          catalog_api: report.catalog_api,
          catalog_sheet: report.catalog_sheet,
          catalog_ui: report.catalog_ui,
          portal_index: report.portal_index,
          monthly_manifest: {
            period: report.monthly_manifest.period,
            records: report.monthly_manifest.records,
            missing_from_current_ui:
              report.monthly_manifest.missing_from_current_ui.length,
            added_after_manifest:
              report.monthly_manifest.added_to_current_ui_after_manifest.length,
          },
          inventory: report.inventory,
          report: relative(repositoryRoot, reportPath),
        },
        null,
        2,
      ),
    );
  } catch (error) {
    const finishedAt = utcNow();
    const message = redactCredential(error);
    database
      .prepare(
        `UPDATE crawl_run SET
          finished_at = ?, status = 'FAILED', fatal_error_count = 1,
          notes = ?
        WHERE run_id = ?`,
      )
      .run(finishedAt, message, runId);
    writeFileSync(
      reportPath,
      `${JSON.stringify(
        {
          run_id: runId,
          source_id: sourceId,
          epoch_id: epochId,
          started_at: startedAt,
          finished_at: finishedAt,
          status: "FAILED",
          error: message,
          credential_persisted: false,
          raw_artifacts: artifacts,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    throw new Error(message);
  } finally {
    database.close();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  await runCollector();
}
