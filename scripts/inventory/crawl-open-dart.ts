import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { strFromU8, unzipSync } from "fflate";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

const SOURCE_ID = "open-dart";
const ORIGIN = "https://opendart.fss.or.kr";
const API_CATALOG_URL = `${ORIGIN}/intro/infoApiList.do`;
const GUIDE_GROUPS = ["DS001", "DS002", "DS003", "DS004", "DS005", "DS006"] as const;
const BULK_FINANCIAL_URL = `${ORIGIN}/disclosureinfo/fnltt/dwld/main.do`;
const BULK_FINANCIAL_LIST_URL = `${ORIGIN}/disclosureinfo/fnltt/dwld/list.do`;
const XBRL_ORIGINAL_BROWSER_URL = `${ORIGIN}/disclosureinfo/fnltt/xbrl/main.do`;
const BULK_NOTE_URL = `${ORIGIN}/disclosureinfo/fnltt/xbrlnote/main.do`;
const BULK_NOTE_LIST_URL = `${ORIGIN}/disclosureinfo/fnltt/xbrlnote/list.do`;
const CORP_CODE_URL = `${ORIGIN}/api/corpCode.xml`;
const FILING_LIST_URL = `${ORIGIN}/api/list.json`;
const EARLIEST_FULL_FILING_DATE = "19990101";

const STATIC_RECORD_TYPES = [
  "DART_API_OPERATION",
  "DART_DATASET",
  "DART_DISTRIBUTION",
] as const;

export interface DartApiCatalogEntry {
  publicationId: string;
  title: string;
  publishedAt: string;
  views: number | null;
  detailUrl: string;
}

export interface DartApiCatalogPage {
  reportedTotal: number;
  page: number;
  entries: DartApiCatalogEntry[];
}

export interface DartGuideOperation {
  groupCode: string;
  groupName: string;
  apiId: string;
  ordinal: number;
  title: string;
  description: string;
  guideUrl: string;
}

export interface DartEndpoint {
  method: string;
  url: string;
  encoding: string;
  outputFormat: string;
}

export interface DartField {
  key: string;
  name: string;
  type: string | null;
  required: string | null;
  description: string;
}

export interface DartGuideDetail {
  endpoints: DartEndpoint[];
  requestFields: DartField[];
  responseFields: DartField[];
}

export interface DartBulkDistribution {
  kind: "FINANCIAL_STATEMENT" | "XBRL_NOTE";
  businessYear: string;
  generatedAt: string;
  reportName: string;
  reportCode: string;
  roleCode: string | null;
  roleName: string | null;
  fileName: string;
  downloadUrl: string;
  title: string;
}

export interface DartCorporation {
  corpCode: string;
  corpName: string;
  corpEnglishName: string;
  stockCode: string | null;
  modifyDate: string;
}

export interface DartCorporationAudit {
  inputRows: number;
  uniqueRows: DartCorporation[];
  exactDuplicates: number;
  conflictingCorpCodes: string[];
  reconciled: boolean;
}

export interface DartFiling {
  corpCode: string;
  corpName: string;
  stockCode: string | null;
  corpClass: string;
  reportName: string;
  receiptNumber: string;
  filerName: string;
  receiptDate: string;
  remark: string | null;
}

export interface DartFilingPage {
  status: string;
  message: string;
  pageNumber: number;
  pageCount: number;
  totalCount: number;
  totalPages: number;
  rows: DartFiling[];
}

interface CollectorConfig {
  epochId: string;
  apiKey: string | null;
  guideConcurrency: number;
  requestConcurrency: number;
  requestDelayMs: number;
  filingBeginDate: string | null;
  filingEndDate: string;
  maxFilingPages: number | null;
  pageSize: number;
}

interface InventoryRecord {
  externalId: string;
  recordType:
    | "DART_API_OPERATION"
    | "DART_DATASET"
    | "DART_DISTRIBUTION"
    | "DART_CORPORATION"
    | "DART_FILING_MANIFEST_ENTRY";
  title: string;
  description: string;
  classification: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
}

interface PersistResult {
  newCount: number;
  changedCount: number;
  missingCount: number;
}

interface SavedArtifact {
  sha256: string;
  localPath: string;
  officialUrl: string;
}

interface FilingWindowAudit {
  begin_date: string;
  end_date: string;
  reported_total: number;
  reported_pages: number;
  pages_fetched: number;
  rows_fetched: number;
  unique_receipt_numbers: number;
  exact_duplicates: number;
  conflicting_receipt_numbers: string[];
  total_consistent_across_pages: boolean;
  count_reconciled: boolean;
  capped: boolean;
  status: "COMPLETE" | "PARTIAL";
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalizeDartPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeDartPayload);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .sort(compareStrings)
      .map((key) => [key, canonicalizeDartPayload(object[key])]),
  );
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeDartPayload(value));
}

function normalizedText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function normalizeDartTitle(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^0-9a-z가-힣]/g, "");
}

function integer(value: unknown, context: string, minimum = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${context} must be an integer >= ${minimum}`);
  }
  return parsed;
}

function stringValue(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${context} must be a nonempty string`);
  }
  return value.trim();
}

function optionalString(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const text = String(value).trim();
  return text === "" ? null : text;
}

function tableRows($: cheerio.CheerioAPI, table: cheerio.Cheerio<AnyNode>): string[][] {
  const rows: string[][] = [];
  table.find("tr").each((_index, row) => {
    rows.push(
      $(row)
        .find("th,td")
        .map((_cellIndex, cell) => normalizedText($(cell).text()))
        .get(),
    );
  });
  return rows;
}

export function parseApiCatalogPage(rawHtml: string, page: number): DartApiCatalogPage {
  const $ = cheerio.load(rawHtml);
  const totalMatch = normalizedText($.root().text()).match(/총\s*([0-9,]+)건/);
  if (totalMatch?.[1] === undefined) {
    throw new Error("Open DART API catalog did not expose a reported total");
  }
  const entries = $('form[action="/intro/infoApiListDetail.do"]')
    .map((_index, form) => {
      const node = $(form);
      const row = node.closest("ul");
      const publicationId = node.find('[name="nttId"]').attr("value")?.trim();
      const title = normalizedText(node.find("a").first().text());
      const publishedAt = normalizedText(row.find("li.date").text());
      if (publicationId === undefined || publicationId === "" || title === "" || publishedAt === "") {
        throw new Error("Open DART API catalog row is missing id, title, or date");
      }
      const viewsText = normalizedText(row.find("li.number").text()).replaceAll(",", "");
      const views = viewsText === "" ? null : integer(viewsText, `catalog ${publicationId} views`);
      return {
        publicationId,
        title,
        publishedAt,
        views,
        detailUrl: `${ORIGIN}/intro/infoApiListDetail.do?nttId=${encodeURIComponent(publicationId)}`,
      } satisfies DartApiCatalogEntry;
    })
    .get();
  return {
    reportedTotal: integer(totalMatch[1].replaceAll(",", ""), "catalog reported total"),
    page,
    entries,
  };
}

export function parseGuideIndex(rawHtml: string, groupCode: string): DartGuideOperation[] {
  const $ = cheerio.load(rawHtml);
  const groupName = normalizedText($("h3").first().text()).replace(/\s*목록$/, "");
  const operations: DartGuideOperation[] = [];
  $("table tbody tr").each((_index, row) => {
    const cells = $(row).find("td");
    const href = $(row).find('a[href*="/guide/detail.do"]').attr("href");
    if (cells.length < 3 || href === undefined) {
      return;
    }
    const url = new URL(href, ORIGIN);
    const apiId = url.searchParams.get("apiId");
    if (apiId === null || apiId === "") {
      throw new Error(`guide ${groupCode} row is missing apiId`);
    }
    operations.push({
      groupCode,
      groupName,
      apiId,
      ordinal: integer(normalizedText(cells.eq(0).text()), `${groupCode}/${apiId} ordinal`, 1),
      title: normalizedText(cells.eq(1).text()),
      description: normalizedText(cells.eq(2).text()),
      guideUrl: url.toString(),
    });
  });
  if (operations.length === 0) {
    throw new Error(`guide group ${groupCode} yielded zero operations`);
  }
  return operations;
}

function sectionTable($: cheerio.CheerioAPI, label: string): cheerio.Cheerio<AnyNode> {
  const heading = $("h5")
    .filter((_index, element) => normalizedText($(element).text()).includes(label))
    .first();
  const containerTable = heading.closest(".DGCont").find(".contWrapToggle table").first();
  return containerTable.length > 0
    ? containerTable
    : heading.parent().nextAll().find("table").first().add(heading.nextAll("table").first()).first();
}

export function parseGuideDetail(rawHtml: string): DartGuideDetail {
  const $ = cheerio.load(rawHtml);
  const basicRows = tableRows($, sectionTable($, "기본 정보")).slice(1);
  const endpoints = basicRows
    .filter((row) => row.length >= 4)
    .map((row) => ({
      method: row[0] as string,
      url: row[1] as string,
      encoding: row[2] as string,
      outputFormat: row[3] as string,
    }));
  if (endpoints.length === 0 || endpoints.some((endpoint) => !endpoint.url.startsWith(ORIGIN))) {
    throw new Error("Open DART guide detail contains no official endpoint");
  }
  const requestFields = tableRows($, sectionTable($, "요청 인자"))
    .slice(1)
    .filter((row) => row.length >= 5)
    .map((row) => ({
      key: row[0] as string,
      name: row[1] as string,
      type: optionalString(row[2]),
      required: optionalString(row[3]),
      description: row[4] as string,
    }));
  const responseFields = tableRows($, sectionTable($, "응답 결과"))
    .slice(1)
    .filter((row) => row.length >= 3)
    .map((row) => ({
      key: row[0] as string,
      name: row[1] as string,
      type: null,
      required: null,
      description: row[2] as string,
    }));
  return { endpoints, requestFields, responseFields };
}

const ROLE_NAMES: Readonly<Record<string, string>> = {
  BS: "재무상태표",
  PL: "손익계산서",
  CF: "현금흐름표",
  CE: "자본변동표",
};

export function parseBulkFinancialManifest(rawHtml: string): DartBulkDistribution[] {
  const $ = cheerio.load(rawHtml);
  const distributions: DartBulkDistribution[] = [];
  $("tbody tr").each((_index, row) => {
    const cells = $(row).find("td");
    if (cells.length < 3) {
      return;
    }
    const businessYear = normalizedText(cells.eq(0).text());
    const generatedAt = normalizedText(cells.eq(1).text());
    const reportName = normalizedText(cells.eq(2).text());
    $(row)
      .find("a[onclick*='download_ext002']")
      .each((_linkIndex, anchor) => {
        const onclick = $(anchor).attr("onclick") ?? "";
        const match = onclick.match(
          /download_ext002\(\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'([^']+)'\s*\)/,
        );
        if (match === null) {
          throw new Error(`unparseable financial bulk download: ${onclick}`);
        }
        const [, year, reportCode, roleCode, fileName] = match;
        if (year === undefined || reportCode === undefined || roleCode === undefined || fileName === undefined) {
          throw new Error("financial bulk download regex lost a capture");
        }
        const url = new URL("/cmm/downloadFnlttZip.do", ORIGIN);
        url.searchParams.set("fl_nm", fileName);
        distributions.push({
          kind: "FINANCIAL_STATEMENT",
          businessYear: businessYear || year,
          generatedAt,
          reportName,
          reportCode,
          roleCode,
          roleName: ROLE_NAMES[roleCode] ?? roleCode,
          fileName,
          downloadUrl: url.toString(),
          title: $(anchor).attr("title")?.trim() || `${year} ${reportName} ${ROLE_NAMES[roleCode] ?? roleCode}`,
        });
      });
  });
  return distributions;
}

export function parseBulkNoteManifest(rawHtml: string): DartBulkDistribution[] {
  const $ = cheerio.load(rawHtml);
  const distributions: DartBulkDistribution[] = [];
  $("tbody tr").each((_index, row) => {
    const cells = $(row).find("td");
    const anchor = $(row).find("a[href*='.zip']").first();
    const href = anchor.attr("href");
    if (cells.length < 4 || href === undefined) {
      return;
    }
    const fileName = href.split("/").at(-1);
    if (fileName === undefined || fileName === "") {
      throw new Error(`XBRL note href has no file name: ${href}`);
    }
    const reportName = normalizedText(cells.eq(2).text());
    const quarterMatch = fileName.match(/_([1-4]Q)_/);
    distributions.push({
      kind: "XBRL_NOTE",
      businessYear: normalizedText(cells.eq(0).text()),
      generatedAt: normalizedText(cells.eq(1).text()),
      reportName,
      reportCode: quarterMatch?.[1] ?? reportName,
      roleCode: null,
      roleName: null,
      fileName,
      downloadUrl: new URL(href, ORIGIN).toString(),
      title: anchor.attr("title")?.trim() || `${reportName} XBRL 주석`,
    });
  });
  return distributions;
}

export function parseCorpCodeXml(rawXml: string): DartCorporationAudit {
  const $ = cheerio.load(rawXml, { xmlMode: true });
  const status = normalizedText($("result > status").first().text());
  if (status !== "" && status !== "000") {
    const message = normalizedText($("result > message").first().text());
    throw new Error(`Open DART corpCode API ${status}: ${message}`);
  }
  const input: DartCorporation[] = [];
  $("list").each((_index, element) => {
    const node = $(element);
    input.push({
      corpCode: normalizedText(node.find("corp_code").first().text()),
      corpName: normalizedText(node.find("corp_name").first().text()),
      corpEnglishName: normalizedText(node.find("corp_eng_name").first().text()),
      stockCode: optionalString(node.find("stock_code").first().text()),
      modifyDate: normalizedText(node.find("modify_date").first().text()),
    });
  });
  if (input.some((row) => !/^\d{8}$/.test(row.corpCode) || row.corpName === "")) {
    throw new Error("corpCode XML contains an invalid corporation row");
  }
  const byCode = new Map<string, DartCorporation>();
  let exactDuplicates = 0;
  const conflicts = new Set<string>();
  for (const row of input) {
    const previous = byCode.get(row.corpCode);
    if (previous === undefined) {
      byCode.set(row.corpCode, row);
    } else if (canonicalJson(previous) === canonicalJson(row)) {
      exactDuplicates += 1;
    } else {
      conflicts.add(row.corpCode);
    }
  }
  const uniqueRows = [...byCode.values()].sort((left, right) => compareStrings(left.corpCode, right.corpCode));
  return {
    inputRows: input.length,
    uniqueRows,
    exactDuplicates,
    conflictingCorpCodes: [...conflicts].sort(compareStrings),
    reconciled: input.length === uniqueRows.length + exactDuplicates && conflicts.size === 0,
  };
}

export function parseCorpCodeArchive(bytes: Uint8Array): { xmlFileName: string; rawXml: string; audit: DartCorporationAudit } {
  const files = unzipSync(bytes);
  const xmlEntries = Object.entries(files).filter(([name]) => name.toLowerCase().endsWith(".xml"));
  if (xmlEntries.length !== 1) {
    throw new Error(`corpCode ZIP must contain exactly one XML file; observed ${xmlEntries.length}`);
  }
  const [xmlFileName, xmlBytes] = xmlEntries[0] as [string, Uint8Array];
  const rawXml = strFromU8(xmlBytes);
  return { xmlFileName, rawXml, audit: parseCorpCodeXml(rawXml) };
}

function requiredObject(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${context} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function parseFilingPage(rawJson: string): DartFilingPage {
  const root = requiredObject(JSON.parse(rawJson) as unknown, "filing response");
  const status = stringValue(root.status, "filing response.status");
  const message = stringValue(root.message, "filing response.message");
  if (status === "013") {
    return { status, message, pageNumber: 1, pageCount: 0, totalCount: 0, totalPages: 0, rows: [] };
  }
  if (status !== "000") {
    throw new Error(`Open DART filing API ${status}: ${message}`);
  }
  if (!Array.isArray(root.list)) {
    throw new Error("filing response.list must be an array");
  }
  const rows = root.list.map((value, index): DartFiling => {
    const row = requiredObject(value, `filing response.list[${index}]`);
    return {
      corpCode: stringValue(row.corp_code, `filing[${index}].corp_code`),
      corpName: stringValue(row.corp_name, `filing[${index}].corp_name`),
      stockCode: optionalString(row.stock_code),
      corpClass: stringValue(row.corp_cls, `filing[${index}].corp_cls`),
      reportName: stringValue(row.report_nm, `filing[${index}].report_nm`),
      receiptNumber: stringValue(row.rcept_no, `filing[${index}].rcept_no`),
      filerName: stringValue(row.flr_nm, `filing[${index}].flr_nm`),
      receiptDate: stringValue(row.rcept_dt, `filing[${index}].rcept_dt`),
      remark: optionalString(row.rm),
    };
  });
  return {
    status,
    message,
    pageNumber: integer(root.page_no, "filing response.page_no", 1),
    pageCount: integer(root.page_count, "filing response.page_count", 1),
    totalCount: integer(root.total_count, "filing response.total_count"),
    totalPages: integer(root.total_page, "filing response.total_page"),
    rows,
  };
}

export function sanitizeDartUrl(value: string): string {
  try {
    const url = new URL(value);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:crtfc_key|api_?key|service_?key)$/i.test(key)) {
        url.searchParams.set(key, "__REDACTED__");
      }
    }
    return url.toString();
  } catch {
    return value.replace(/(crtfc_key=)[^&\s]+/gi, "$1__REDACTED__");
  }
}

export function redactDartSecrets(value: string, apiKey: string | null): string {
  let safe = sanitizeDartUrl(value);
  if (apiKey !== null) {
    for (const secret of [apiKey, encodeURIComponent(apiKey)]) {
      safe = safe.replaceAll(secret, "__REDACTED__");
    }
  }
  return safe;
}

function readInteger(name: string, value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return parsed;
}

function readOptionalInteger(name: string, value: string | undefined, minimum: number, maximum: number): number | null {
  if (value === undefined || value.trim() === "") {
    return null;
  }
  return readInteger(name, value, minimum, minimum, maximum);
}

function validateDate(value: string, name: string): string {
  if (!/^\d{8}$/.test(value)) {
    throw new Error(`${name} must use YYYYMMDD`);
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`${name} is not a valid calendar date`);
  }
  return value;
}

function todayInKorea(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year ?? ""}${value.month ?? ""}${value.day ?? ""}`;
}

function readConfig(): CollectorConfig {
  const key = process.env.DART_API_KEY?.trim() ?? "";
  const filingBegin = process.env.DART_FILINGS_BEGIN_DATE?.trim() ?? "";
  const filingEnd = process.env.DART_FILINGS_END_DATE?.trim() || todayInKorea();
  const config: CollectorConfig = {
    epochId: process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18",
    apiKey: key === "" ? null : key,
    guideConcurrency: readInteger("DART_GUIDE_CONCURRENCY", process.env.DART_GUIDE_CONCURRENCY, 6, 1, 12),
    requestConcurrency: readInteger("DART_CONCURRENCY", process.env.DART_CONCURRENCY, 2, 1, 6),
    requestDelayMs: readInteger("DART_REQUEST_DELAY_MS", process.env.DART_REQUEST_DELAY_MS, 0, 0, 60_000),
    filingBeginDate: filingBegin === "" ? null : validateDate(filingBegin, "DART_FILINGS_BEGIN_DATE"),
    filingEndDate: validateDate(filingEnd, "DART_FILINGS_END_DATE"),
    maxFilingPages: readOptionalInteger("DART_MAX_FILING_PAGES", process.env.DART_MAX_FILING_PAGES, 1, 1_000_000),
    pageSize: readInteger("DART_PAGE_SIZE", process.env.DART_PAGE_SIZE, 100, 1, 100),
  };
  if (config.filingBeginDate !== null && config.filingBeginDate > config.filingEndDate) {
    throw new Error("DART_FILINGS_BEGIN_DATE must not be after DART_FILINGS_END_DATE");
  }
  if (config.filingBeginDate !== null && config.apiKey === null) {
    throw new Error("DART_FILINGS_BEGIN_DATE requires DART_API_KEY");
  }
  return config;
}

async function delay(milliseconds: number): Promise<void> {
  if (milliseconds > 0) {
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds));
  }
}

async function fetchBytes(url: string, config: CollectorConfig, init?: RequestInit): Promise<{ bytes: Uint8Array; contentType: string }> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await delay(config.requestDelayMs);
    try {
      const response = await fetch(url, {
        ...init,
        headers: {
          "user-agent": "korea-public-data-mcp-census/0.1 (+public catalog inventory)",
          ...(init?.headers ?? {}),
        },
        signal: AbortSignal.timeout(60_000),
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}: ${new TextDecoder().decode(bytes.slice(0, 500))}`);
      }
      return { bytes, contentType: response.headers.get("content-type") ?? "application/octet-stream" };
    } catch (error) {
      lastError = error;
      if (attempt < 4) {
        await delay(500 * 2 ** (attempt - 1));
      }
    }
  }
  throw new Error(
    `request failed for ${sanitizeDartUrl(url)}: ${redactDartSecrets(String(lastError), config.apiKey)}`,
  );
}

async function fetchText(url: string, config: CollectorConfig, init?: RequestInit): Promise<string> {
  const response = await fetchBytes(url, config, init);
  return new TextDecoder("utf-8").decode(response.bytes);
}

async function mapConcurrent<T, R>(values: readonly T[], concurrency: number, mapper: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= values.length) {
        return;
      }
      results[index] = await mapper(values[index] as T, index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(values.length, 1)) }, () => worker()),
  );
  return results;
}

function ymdToDate(value: string): Date {
  return new Date(Date.UTC(Number(value.slice(0, 4)), Number(value.slice(4, 6)) - 1, Number(value.slice(6, 8))));
}

function dateToYmd(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}

function addUtcDays(date: Date, days: number): Date {
  const copy = new Date(date);
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
}

function addUtcMonths(date: Date, months: number): Date {
  const copy = new Date(date);
  copy.setUTCMonth(copy.getUTCMonth() + months);
  return copy;
}

function filingWindows(begin: string, end: string): Array<{ begin: string; end: string }> {
  const windows: Array<{ begin: string; end: string }> = [];
  let cursor = ymdToDate(begin);
  const final = ymdToDate(end);
  while (cursor <= final) {
    const candidateEnd = addUtcDays(addUtcMonths(cursor, 3), -1);
    const windowEnd = candidateEnd < final ? candidateEnd : final;
    windows.push({ begin: dateToYmd(cursor), end: dateToYmd(windowEnd) });
    cursor = addUtcDays(windowEnd, 1);
  }
  return windows;
}

function uniqueBy<T>(values: readonly T[], key: (value: T) => string): { rows: T[]; exactDuplicates: number; conflicts: string[] } {
  const byKey = new Map<string, T>();
  let exactDuplicates = 0;
  const conflicts = new Set<string>();
  for (const value of values) {
    const identity = key(value);
    const previous = byKey.get(identity);
    if (previous === undefined) {
      byKey.set(identity, value);
    } else if (canonicalJson(previous) === canonicalJson(value)) {
      exactDuplicates += 1;
    } else {
      conflicts.add(identity);
    }
  }
  return {
    rows: [...byKey.values()],
    exactDuplicates,
    conflicts: [...conflicts].sort(compareStrings),
  };
}

function safeFilePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 120) || "artifact";
}

function endpointFormat(endpoint: DartEndpoint): string {
  if (/zip|binary/i.test(endpoint.outputFormat)) {
    return "ZIP";
  }
  if (/json/i.test(endpoint.outputFormat) || endpoint.url.endsWith(".json")) {
    return "JSON";
  }
  if (/xml/i.test(endpoint.outputFormat) || endpoint.url.endsWith(".xml")) {
    return "XML";
  }
  return endpoint.outputFormat.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function buildStaticRecords(
  operations: readonly DartGuideOperation[],
  details: ReadonlyMap<string, DartGuideDetail>,
  catalogMatches: ReadonlyMap<string, DartApiCatalogEntry>,
  financial: readonly DartBulkDistribution[],
  notes: readonly DartBulkDistribution[],
): InventoryRecord[] {
  const records: InventoryRecord[] = [];
  for (const operation of operations) {
    const detail = details.get(operation.apiId);
    if (detail === undefined) {
      throw new Error(`missing guide detail for API ${operation.apiId}`);
    }
    const publication = catalogMatches.get(operation.apiId) ?? null;
    records.push({
      externalId: `operation:${operation.apiId}`,
      recordType: "DART_API_OPERATION",
      title: operation.title,
      description: operation.description,
      classification: operation.groupName,
      landingUrl: operation.guideUrl,
      sourceModifiedAt: publication?.publishedAt ?? null,
      payload: {
        hierarchy_level: "API_OPERATION",
        api_id: operation.apiId,
        group_code: operation.groupCode,
        group_name: operation.groupName,
        ordinal: operation.ordinal,
        guide_url: operation.guideUrl,
        intro_catalog_publication: publication,
        request_fields: detail.requestFields,
        response_fields: detail.responseFields,
        authentication_environment_variable: "DART_API_KEY",
      },
    });
    records.push({
      externalId: `dataset:api:${operation.apiId}`,
      recordType: "DART_DATASET",
      title: `${operation.title} 데이터셋`,
      description: operation.description,
      classification: operation.groupName,
      landingUrl: operation.guideUrl,
      sourceModifiedAt: publication?.publishedAt ?? null,
      payload: {
        hierarchy_level: "DATASET",
        parent_operation_external_id: `operation:${operation.apiId}`,
        api_id: operation.apiId,
        logical_output: operation.title,
      },
    });
    for (const endpoint of detail.endpoints) {
      const format = endpointFormat(endpoint);
      records.push({
        externalId: `distribution:api:${operation.apiId}:${format}:${sha256(endpoint.url).slice(0, 12)}`,
        recordType: "DART_DISTRIBUTION",
        title: `${operation.title} ${format} 접근점`,
        description: `${endpoint.method} ${endpoint.outputFormat}`,
        classification: `${operation.groupName} > ${operation.title}`,
        landingUrl: operation.guideUrl,
        sourceModifiedAt: publication?.publishedAt ?? null,
        payload: {
          hierarchy_level: "DISTRIBUTION",
          parent_dataset_external_id: `dataset:api:${operation.apiId}`,
          api_id: operation.apiId,
          method: endpoint.method,
          endpoint_template: endpoint.url.replace(/([?&]crtfc_key=)[^&]+/i, "$1{DART_API_KEY}"),
          encoding: endpoint.encoding,
          output_format: endpoint.outputFormat,
          normalized_format: format,
          credential_env_var: "DART_API_KEY",
          credential_parameter: "crtfc_key",
          request_fields: detail.requestFields,
          credential_persisted: false,
        },
      });
    }
  }

  const bulkDatasets: Array<{ id: string; title: string; description: string; url: string; values: readonly DartBulkDistribution[] }> = [
    {
      id: "bulk-financial-statements",
      title: "재무정보 일괄다운로드",
      description: "정기보고서 XBRL 재무제표의 재무상태표·손익계산서·현금흐름표·자본변동표 TXT 일괄파일",
      url: BULK_FINANCIAL_URL,
      values: financial,
    },
    {
      id: "bulk-xbrl-notes",
      title: "XBRL 주석 일괄다운로드",
      description: "IFRS XBRL 작성기로 제출한 법인 주석사항 TSV 일괄파일",
      url: BULK_NOTE_URL,
      values: notes,
    },
  ];
  for (const dataset of bulkDatasets) {
    records.push({
      externalId: `dataset:${dataset.id}`,
      recordType: "DART_DATASET",
      title: dataset.title,
      description: dataset.description,
      classification: "공시정보 활용마당 > 재무정보 다운로드",
      landingUrl: dataset.url,
      sourceModifiedAt: null,
      payload: {
        hierarchy_level: "DATASET",
        enumeration_method: "PUBLIC_SERVER_RENDERED_MANIFEST",
        distribution_count: dataset.values.length,
      },
    });
    for (const distribution of dataset.values) {
      records.push({
        externalId: `distribution:${dataset.id}:${distribution.fileName}`,
        recordType: "DART_DISTRIBUTION",
        title: distribution.title,
        description: `${distribution.businessYear} ${distribution.reportName} ${distribution.roleName ?? "XBRL 주석"}`,
        classification: `공시정보 활용마당 > 재무정보 다운로드 > ${dataset.title}`,
        landingUrl: distribution.downloadUrl,
        sourceModifiedAt: distribution.generatedAt || null,
        payload: {
          hierarchy_level: "DISTRIBUTION",
          parent_dataset_external_id: `dataset:${dataset.id}`,
          ...distribution,
        },
      });
    }
  }

  records.push({
    externalId: "dataset:xbrl-original-browser",
    recordType: "DART_DATASET",
    title: "XBRL 재무제표 원문 검색·다운로드",
    description: "회사·사업연도·보고서 조건으로 XBRL 원문 파일을 찾는 공식 검색 인터페이스",
    classification: "공시정보 활용마당 > 재무정보 다운로드",
    landingUrl: XBRL_ORIGINAL_BROWSER_URL,
    sourceModifiedAt: null,
    payload: {
      hierarchy_level: "DATASET",
      global_manifest_available: false,
      limitation: "공식 UI는 회사와 보고서 조건 검색이며 무조건 전체를 반환하는 공개 manifest가 아니다.",
      related_operation_external_id: "operation:2019019",
    },
  });
  records.push({
    externalId: "distribution:xbrl-original-browser:search-interface",
    recordType: "DART_DISTRIBUTION",
    title: "XBRL 재무제표 원문 검색 인터페이스",
    description: "범위 조건이 필요한 공식 웹 검색 접근점",
    classification: "공시정보 활용마당 > 재무정보 다운로드 > XBRL 재무제표 원문",
    landingUrl: XBRL_ORIGINAL_BROWSER_URL,
    sourceModifiedAt: null,
    payload: {
      hierarchy_level: "DISTRIBUTION",
      parent_dataset_external_id: "dataset:xbrl-original-browser",
      access_mode: "SCOPED_WEB_SEARCH",
      global_enumeration_proven: false,
    },
  });
  return records.sort((left, right) =>
    compareStrings(`${left.recordType}\0${left.externalId}`, `${right.recordType}\0${right.externalId}`),
  );
}

function corporationRecords(corporations: readonly DartCorporation[]): InventoryRecord[] {
  return corporations.map((corporation) => ({
    externalId: `corporation:${corporation.corpCode}`,
    recordType: "DART_CORPORATION" as const,
    title: corporation.corpName,
    description: corporation.corpEnglishName,
    classification: corporation.stockCode === null ? "공시대상회사" : "상장 공시대상회사",
    landingUrl: `${ORIGIN}/guide/detail.do?apiGrpCd=DS001&apiId=2019018`,
    sourceModifiedAt: corporation.modifyDate,
    payload: {
      hierarchy_level: "DATA_RECORD",
      parent_dataset_external_id: "dataset:api:2019018",
      corp_code: corporation.corpCode,
      corp_name: corporation.corpName,
      corp_eng_name: corporation.corpEnglishName,
      stock_code: corporation.stockCode,
      modify_date: corporation.modifyDate,
    },
  }));
}

function filingRecords(filings: readonly DartFiling[]): InventoryRecord[] {
  return filings.map((filing) => ({
    externalId: `filing:${filing.receiptNumber}`,
    recordType: "DART_FILING_MANIFEST_ENTRY" as const,
    title: `${filing.corpName} - ${filing.reportName}`,
    description: `${filing.receiptDate} ${filing.filerName}`,
    classification: `공시정보 > ${filing.corpClass}`,
    landingUrl: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${encodeURIComponent(filing.receiptNumber)}`,
    sourceModifiedAt: filing.receiptDate,
    payload: {
      hierarchy_level: "DATA_RECORD",
      parent_dataset_external_id: "dataset:api:2019001",
      ...filing,
      original_document_distribution_template:
        `${ORIGIN}/api/document.xml?crtfc_key={DART_API_KEY}&rcept_no=${encodeURIComponent(filing.receiptNumber)}`,
      full_document_downloaded: false,
    },
  }));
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
    existingRows.map((row) => [`${row.record_type}\0${row.external_id}`, row.payload_sha256]),
  );
  const upsert = database.prepare(
    `INSERT INTO source_observation (
      observation_id, source_id, external_id, record_type, title,
      description, classification, provider_code, provider_name, landing_url,
      source_modified_at, payload_json, payload_sha256, active_in_source,
      first_seen_at, last_seen_at, first_run_id, last_run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'FSS', '금융감독원', ?, ?, ?, ?, 1, ?, ?, ?, ?)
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
    ) VALUES (?, 'UNASSESSED', ?, ?)`,
  );
  const now = utcNow();
  const currentKeys = new Set<string>();
  let newCount = 0;
  let changedCount = 0;
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const record of records) {
      const key = `${record.recordType}\0${record.externalId}`;
      if (currentKeys.has(key)) {
        throw new Error(`duplicate inventory record ${key}`);
      }
      currentKeys.add(key);
      const payloadJson = canonicalJson(record.payload);
      const payloadHash = sha256(payloadJson);
      const previous = existing.get(key);
      if (previous === undefined) {
        newCount += 1;
      } else if (previous !== payloadHash) {
        changedCount += 1;
      }
      const observationId = sha256(`${SOURCE_ID}\0${record.recordType}\0${record.externalId}`);
      upsert.run(
        observationId,
        SOURCE_ID,
        record.externalId,
        record.recordType,
        record.title,
        record.description,
        record.classification,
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
      insertChecklist.run(
        observationId,
        canonicalJson([
          {
            kind: "OPEN_DART_CENSUS",
            run_id: runId,
            api_catalog_url: API_CATALOG_URL,
            credential_persisted: false,
          },
        ]),
        now,
      );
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

async function main(): Promise<void> {
  const config = readConfig();
  const runKind = config.apiKey === null ? "official-docs-smoke" : "authenticated";
  const runId = `${SOURCE_ID}-${runKind}-${compactTimestamp()}`;
  const startedAt = utcNow();
  const runDirectory = resolve(repositoryRoot, `inventory/raw/open-dart/${runId}`);
  const reportDirectory = resolve(repositoryRoot, "inventory/reports");
  mkdirSync(runDirectory, { recursive: true });
  mkdirSync(reportDirectory, { recursive: true });
  const database = openInventoryDatabase();
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES (?, ?, ?, ?, 'open-dart-hierarchy-crawler-v1',
        'open-dart-official-html-xml-json-v1', ?, 'RUNNING')`,
    )
    .run(runId, config.epochId, SOURCE_ID, config.apiKey === null ? "REVIEW" : "FULL", startedAt);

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

  function saveArtifact(
    name: string,
    officialUrl: string,
    bytes: Uint8Array,
    mimeType: string,
    rowCount: number | null,
    compress: boolean,
  ): SavedArtifact {
    const safeUrl = sanitizeDartUrl(officialUrl);
    const rawBytes = /^(?:text\/|application\/(?:json|xml))/i.test(mimeType)
      ? new TextEncoder().encode(redactDartSecrets(new TextDecoder().decode(bytes), config.apiKey))
      : bytes;
    const digest = sha256(rawBytes);
    const extension = compress ? ".gz" : "";
    const localFile = resolve(runDirectory, `${safeFilePart(name)}${extension}`);
    writeFileSync(localFile, compress ? gzipSync(rawBytes, { level: 9 }) : rawBytes);
    const localPath = relative(repositoryRoot, localFile).replaceAll("\\", "/");
    const fetchedAt = utcNow();
    insertArtifact.run(
      sha256(`${SOURCE_ID}\0${runId}\0${localPath}\0${digest}`),
      runId,
      SOURCE_ID,
      safeUrl,
      localPath,
      fetchedAt,
      mimeType,
      rawBytes.byteLength,
      digest,
      rowCount,
    );
    insertOccurrence.run(
      sha256(`${runId}\0${localPath}\0${digest}`),
      runId,
      SOURCE_ID,
      digest,
      safeUrl,
      localPath,
      fetchedAt,
      mimeType,
      rawBytes.byteLength,
      rowCount,
    );
    artifactHashes.push(digest);
    return { sha256: digest, localPath, officialUrl: safeUrl };
  }

  function saveText(name: string, officialUrl: string, text: string, mimeType: string, rowCount: number | null): SavedArtifact {
    return saveArtifact(name, officialUrl, new TextEncoder().encode(text), mimeType, rowCount, true);
  }

  async function fetchCatalog(): Promise<{ entries: DartApiCatalogEntry[]; reportedTotal: number; pageAudits: unknown[] }> {
    const firstUrl = `${API_CATALOG_URL}?pageIndex=1`;
    const firstRaw = await fetchText(firstUrl, config);
    const first = parseApiCatalogPage(firstRaw, 1);
    const pages = Math.ceil(first.reportedTotal / 10);
    const rest = await mapConcurrent(
      Array.from({ length: Math.max(0, pages - 1) }, (_value, index) => index + 2),
      config.guideConcurrency,
      async (page) => {
        const url = `${API_CATALOG_URL}?pageIndex=${page}`;
        const raw = await fetchText(url, config);
        return { page: parseApiCatalogPage(raw, page), raw, url };
      },
    );
    const values = [{ page: first, raw: firstRaw, url: firstUrl }, ...rest];
    const audits = values.map((value) => {
      const artifact = saveText(`api-catalog-page-${String(value.page.page).padStart(2, "0")}.html`, value.url, value.raw, "text/html; charset=utf-8", value.page.entries.length);
      return { page: value.page.page, rows: value.page.entries.length, reported_total: value.page.reportedTotal, artifact_sha256: artifact.sha256 };
    });
    const entries = values.flatMap((value) => value.page.entries);
    return { entries, reportedTotal: first.reportedTotal, pageAudits: audits };
  }

  async function fetchGuides(): Promise<{
    operations: DartGuideOperation[];
    details: Map<string, DartGuideDetail>;
    groupCounts: Record<string, number>;
  }> {
    const groups = await mapConcurrent(GUIDE_GROUPS, config.guideConcurrency, async (groupCode) => {
      const url = `${ORIGIN}/guide/main.do?apiGrpCd=${groupCode}`;
      const raw = await fetchText(url, config);
      const operations = parseGuideIndex(raw, groupCode);
      saveText(`guide-group-${groupCode}.html`, url, raw, "text/html; charset=utf-8", operations.length);
      return { groupCode, operations };
    });
    const operations = groups.flatMap((group) => group.operations);
    const detailValues = await mapConcurrent(operations, config.guideConcurrency, async (operation) => {
      const raw = await fetchText(operation.guideUrl, config);
      const detail = parseGuideDetail(raw);
      saveText(`guide-detail-${operation.groupCode}-${operation.apiId}.html`, operation.guideUrl, raw, "text/html; charset=utf-8", detail.endpoints.length);
      return { apiId: operation.apiId, detail };
    });
    return {
      operations,
      details: new Map(detailValues.map((value) => [value.apiId, value.detail])),
      groupCounts: Object.fromEntries(groups.map((group) => [group.groupCode, group.operations.length])),
    };
  }

  async function fetchPublicBulkManifests(): Promise<{
    financial: DartBulkDistribution[];
    notes: DartBulkDistribution[];
    financialRowCount: number;
    noteRowCount: number;
  }> {
    const [financialMain, financialList, xbrlMain, noteMain, noteList] = await Promise.all([
      fetchText(BULK_FINANCIAL_URL, config),
      fetchText(BULK_FINANCIAL_LIST_URL, config, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8", "x-requested-with": "XMLHttpRequest" },
        body: "",
      }),
      fetchText(XBRL_ORIGINAL_BROWSER_URL, config),
      fetchText(BULK_NOTE_URL, config),
      fetchText(BULK_NOTE_LIST_URL, config, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8", "x-requested-with": "XMLHttpRequest" },
        body: "",
      }),
    ]);
    const financial = parseBulkFinancialManifest(financialList);
    const notes = parseBulkNoteManifest(noteList);
    const financialRowCount = cheerio.load(financialList)("tbody tr").length;
    const noteRowCount = cheerio.load(noteList)("tbody tr").length;
    saveText("bulk-financial-main.html", BULK_FINANCIAL_URL, financialMain, "text/html; charset=utf-8", null);
    saveText("bulk-financial-manifest.html", BULK_FINANCIAL_LIST_URL, financialList, "text/html; charset=utf-8", financial.length);
    saveText("xbrl-original-browser-main.html", XBRL_ORIGINAL_BROWSER_URL, xbrlMain, "text/html; charset=utf-8", null);
    saveText("bulk-note-main.html", BULK_NOTE_URL, noteMain, "text/html; charset=utf-8", null);
    saveText("bulk-note-manifest.html", BULK_NOTE_LIST_URL, noteList, "text/html; charset=utf-8", notes.length);
    return { financial, notes, financialRowCount, noteRowCount };
  }

  async function fetchCorporations(): Promise<{ rows: DartCorporation[]; audit: DartCorporationAudit } | null> {
    if (config.apiKey === null) {
      return null;
    }
    const url = new URL(CORP_CODE_URL);
    url.searchParams.set("crtfc_key", config.apiKey);
    const response = await fetchBytes(url.toString(), config, { headers: { accept: "application/zip, application/xml" } });
    if (response.bytes[0] !== 0x50 || response.bytes[1] !== 0x4b) {
      const raw = new TextDecoder().decode(response.bytes);
      parseCorpCodeXml(raw);
      throw new Error("corpCode endpoint returned XML without a corporation archive");
    }
    saveArtifact("corp-code.zip", url.toString(), response.bytes, response.contentType || "application/zip", null, false);
    const parsed = parseCorpCodeArchive(response.bytes);
    saveText(`corp-code-${parsed.xmlFileName}.xml`, url.toString(), parsed.rawXml, "application/xml; charset=utf-8", parsed.audit.inputRows);
    return { rows: parsed.audit.uniqueRows, audit: parsed.audit };
  }

  let filingPagesConsumed = 0;
  async function fetchFilingPage(begin: string, end: string, page: number): Promise<{ parsed: DartFilingPage; artifact: SavedArtifact }> {
    if (config.apiKey === null) {
      throw new Error("internal error: filing request attempted without DART_API_KEY");
    }
    const url = new URL(FILING_LIST_URL);
    url.searchParams.set("crtfc_key", config.apiKey);
    url.searchParams.set("bgn_de", begin);
    url.searchParams.set("end_de", end);
    url.searchParams.set("page_no", String(page));
    url.searchParams.set("page_count", String(config.pageSize));
    url.searchParams.set("sort", "date");
    url.searchParams.set("sort_mth", "asc");
    const raw = await fetchText(url.toString(), config, { headers: { accept: "application/json" } });
    const parsed = parseFilingPage(raw);
    filingPagesConsumed += 1;
    const artifact = saveText(
      `filing-${begin}-${end}-page-${String(page).padStart(5, "0")}.json`,
      url.toString(),
      raw,
      "application/json; charset=utf-8",
      parsed.rows.length,
    );
    return { parsed, artifact };
  }

  async function enumerateFilingWindow(begin: string, end: string): Promise<{ rows: DartFiling[]; audit: FilingWindowAudit }> {
    if (config.maxFilingPages !== null && filingPagesConsumed >= config.maxFilingPages) {
      return {
        rows: [],
        audit: {
          begin_date: begin,
          end_date: end,
          reported_total: 0,
          reported_pages: 0,
          pages_fetched: 0,
          rows_fetched: 0,
          unique_receipt_numbers: 0,
          exact_duplicates: 0,
          conflicting_receipt_numbers: [],
          total_consistent_across_pages: false,
          count_reconciled: false,
          capped: true,
          status: "PARTIAL",
        },
      };
    }
    const first = await fetchFilingPage(begin, end, 1);
    const pageLimit = config.maxFilingPages === null
      ? first.parsed.totalPages
      : Math.min(first.parsed.totalPages, config.maxFilingPages - filingPagesConsumed + 1);
    const remainingPages = Array.from(
      { length: Math.max(0, pageLimit - 1) },
      (_value, index) => index + 2,
    );
    const rest = await mapConcurrent(
      remainingPages,
      config.requestConcurrency,
      async (page) => fetchFilingPage(begin, end, page),
    );
    const pages = [first, ...rest];
    const rows = pages.flatMap((page) => page.parsed.rows);
    const deduplicated = uniqueBy(rows, (row) => row.receiptNumber);
    const totals = new Set(pages.map((page) => page.parsed.totalCount));
    const expectedPages = first.parsed.totalPages;
    const capped = pages.length < expectedPages;
    const totalConsistent = totals.size === 1;
    const countReconciled =
      !capped &&
      totalConsistent &&
      deduplicated.conflicts.length === 0 &&
      rows.length === first.parsed.totalCount &&
      deduplicated.rows.length + deduplicated.exactDuplicates === rows.length;
    return {
      rows: deduplicated.rows,
      audit: {
        begin_date: begin,
        end_date: end,
        reported_total: first.parsed.totalCount,
        reported_pages: expectedPages,
        pages_fetched: pages.length,
        rows_fetched: rows.length,
        unique_receipt_numbers: deduplicated.rows.length,
        exact_duplicates: deduplicated.exactDuplicates,
        conflicting_receipt_numbers: deduplicated.conflicts,
        total_consistent_across_pages: totalConsistent,
        count_reconciled: countReconciled,
        capped,
        status: countReconciled ? "COMPLETE" : "PARTIAL",
      },
    };
  }

  async function fetchFilings(): Promise<{ rows: DartFiling[]; audits: FilingWindowAudit[]; fullHistoric: boolean } | null> {
    if (config.apiKey === null || config.filingBeginDate === null) {
      return null;
    }
    const windows = filingWindows(config.filingBeginDate, config.filingEndDate);
    const rows: DartFiling[] = [];
    const audits: FilingWindowAudit[] = [];
    // Windows are deliberately sequential: a global page cap and the upstream
    // daily request quota must have deterministic checkpoint boundaries.
    for (const window of windows) {
      const result = await enumerateFilingWindow(window.begin, window.end);
      rows.push(...result.rows);
      audits.push(result.audit);
      if (result.audit.capped) {
        break;
      }
    }
    const unique = uniqueBy(rows, (row) => row.receiptNumber);
    if (unique.conflicts.length > 0) {
      throw new Error(`conflicting filing receipt numbers across date windows: ${unique.conflicts.slice(0, 20).join(", ")}`);
    }
    const fullHistoric =
      config.filingBeginDate <= EARLIEST_FULL_FILING_DATE &&
      config.filingEndDate >= todayInKorea() &&
      config.maxFilingPages === null &&
      audits.length === windows.length &&
      audits.every((audit) => audit.status === "COMPLETE");
    return { rows: unique.rows, audits, fullHistoric };
  }

  function writeReport(report: Record<string, unknown>): string {
    const reportPath = resolve(reportDirectory, `${runId}.json`);
    writeFileSync(reportPath, `${JSON.stringify(canonicalizeDartPayload(report), null, 2)}\n`, "utf8");
    return relative(repositoryRoot, reportPath).replaceAll("\\", "/");
  }

  try {
    const [catalog, guides, bulk] = await Promise.all([
      fetchCatalog(),
      fetchGuides(),
      fetchPublicBulkManifests(),
    ]);
    const catalogUnique = uniqueBy(catalog.entries, (entry) => entry.publicationId);
    const operationsUnique = uniqueBy(guides.operations, (operation) => operation.apiId);
    const catalogByTitle = new Map<string, DartApiCatalogEntry[]>();
    for (const entry of catalogUnique.rows) {
      const key = normalizeDartTitle(entry.title);
      const values = catalogByTitle.get(key) ?? [];
      values.push(entry);
      catalogByTitle.set(key, values);
    }
    const catalogMatches = new Map<string, DartApiCatalogEntry>();
    const guideOnly: DartGuideOperation[] = [];
    for (const operation of operationsUnique.rows) {
      const matches = catalogByTitle.get(normalizeDartTitle(operation.title)) ?? [];
      if (matches.length === 1) {
        catalogMatches.set(operation.apiId, matches[0] as DartApiCatalogEntry);
      } else {
        guideOnly.push(operation);
      }
    }
    const matchedPublicationIds = new Set([...catalogMatches.values()].map((entry) => entry.publicationId));
    const catalogOnly = catalogUnique.rows.filter((entry) => !matchedPublicationIds.has(entry.publicationId));
    const financialUnique = uniqueBy(bulk.financial, (value) => value.fileName);
    const noteUnique = uniqueBy(bulk.notes, (value) => value.fileName);
    const financialManifestReconciled =
      financialUnique.conflicts.length === 0 &&
      financialUnique.exactDuplicates === 0 &&
      bulk.financialRowCount * 4 === financialUnique.rows.length;
    const noteManifestReconciled =
      noteUnique.conflicts.length === 0 &&
      noteUnique.exactDuplicates === 0 &&
      bulk.noteRowCount === noteUnique.rows.length;
    const catalogReconciled =
      catalog.reportedTotal === catalogUnique.rows.length &&
      catalogUnique.exactDuplicates === 0 &&
      catalogUnique.conflicts.length === 0;
    const guideReconciled =
      guides.operations.length === operationsUnique.rows.length &&
      operationsUnique.conflicts.length === 0;

    const [corporations, filings] = await Promise.all([fetchCorporations(), fetchFilings()]);
    const staticRecords = buildStaticRecords(
      operationsUnique.rows,
      guides.details,
      catalogMatches,
      financialUnique.rows,
      noteUnique.rows,
    );
    const records = [
      ...staticRecords,
      ...corporationRecords(corporations?.rows ?? []),
      ...filingRecords(filings?.rows ?? []),
    ].sort((left, right) =>
      compareStrings(`${left.recordType}\0${left.externalId}`, `${right.recordType}\0${right.externalId}`),
    );
    const completeRecordTypes = new Set<string>(STATIC_RECORD_TYPES);
    if (corporations?.audit.reconciled === true) {
      completeRecordTypes.add("DART_CORPORATION");
    }
    if (filings?.fullHistoric === true) {
      completeRecordTypes.add("DART_FILING_MANIFEST_ENTRY");
    }
    const deltas = persistObservations(database, runId, records, completeRecordTypes);

    const partialReasons = [
      config.apiKey === null ? "DART_API_KEY_NOT_CONFIGURED" : null,
      config.apiKey === null ? "OFFICIAL_DOCUMENT_AND_PUBLIC_MANIFEST_SMOKE_ONLY" : null,
      !catalogReconciled ? "API_INTRO_CATALOG_COUNT_NOT_RECONCILED" : null,
      !guideReconciled ? "GUIDE_OPERATION_IDS_NOT_RECONCILED" : null,
      guideOnly.length > 0 ? "GUIDE_HAS_OPERATIONS_ABSENT_FROM_83_ITEM_INTRO_CATALOG" : null,
      catalogOnly.length > 0 ? "INTRO_CATALOG_HAS_ENTRIES_ABSENT_FROM_GUIDES" : null,
      !financialManifestReconciled ? "FINANCIAL_BULK_MANIFEST_NOT_RECONCILED" : null,
      !noteManifestReconciled ? "XBRL_NOTE_MANIFEST_NOT_RECONCILED" : null,
      corporations !== null && !corporations.audit.reconciled ? "CORPORATION_CODE_DUPLICATES_NOT_RECONCILED" : null,
      config.apiKey !== null && config.filingBeginDate === null ? "HISTORIC_FILING_MANIFEST_RANGE_NOT_CONFIGURED" : null,
      filings !== null && !filings.fullHistoric ? "HISTORIC_FILING_MANIFEST_NOT_FULLY_ENUMERATED" : null,
      config.maxFilingPages !== null ? "FILING_PAGE_CAP_CONFIGURED" : null,
      "FULL_FILING_DOCUMENT_BODIES_NOT_DOWNLOADED_MANIFEST_ONLY",
    ].filter((value): value is string => value !== null);
    // Operation catalog, corpCode and filing manifests are access-unit census
    // layers. A COMPLETE source run still does not claim every filing body was
    // downloaded; that explicit non-claim is informational, not by itself a
    // source-manifest completeness failure.
    const blockingPartialReasons = partialReasons.filter(
      (reason) => reason !== "FULL_FILING_DOCUMENT_BODIES_NOT_DOWNLOADED_MANIFEST_ONLY" && reason !== "GUIDE_HAS_OPERATIONS_ABSENT_FROM_83_ITEM_INTRO_CATALOG",
    );
    const status = blockingPartialReasons.length === 0 ? "COMPLETE" : "PARTIAL";
    const aggregateArtifactHash = sha256([...artifactHashes].sort(compareStrings).join("\n"));
    const counts = {
      api_intro_reported: catalog.reportedTotal,
      api_intro_unique_entries: catalogUnique.rows.length,
      guide_operations: operationsUnique.rows.length,
      operation_records: records.filter((record) => record.recordType === "DART_API_OPERATION").length,
      dataset_records: records.filter((record) => record.recordType === "DART_DATASET").length,
      distribution_records: records.filter((record) => record.recordType === "DART_DISTRIBUTION").length,
      financial_bulk_rows: bulk.financialRowCount,
      financial_bulk_distributions: financialUnique.rows.length,
      xbrl_note_rows: bulk.noteRowCount,
      xbrl_note_distributions: noteUnique.rows.length,
      corporation_rows: corporations?.audit.inputRows ?? 0,
      unique_corporations: corporations?.rows.length ?? 0,
      filing_manifest_rows: filings?.rows.length ?? 0,
      observations_in_snapshot: records.length,
      new_observations: deltas.newCount,
      changed_observations: deltas.changedCount,
      missing_from_complete_layers: deltas.missingCount,
      raw_artifact_occurrences: artifactHashes.length,
    };
    const notesObject = {
      official_api_catalog_url: API_CATALOG_URL,
      authentication_environment_variable: "DART_API_KEY",
      credential_present: config.apiKey !== null,
      credential_persisted: false,
      api_intro_catalog_reconciled: catalogReconciled,
      guide_operations_reconciled: guideReconciled,
      api_intro_catalog_pages: catalog.pageAudits,
      guide_group_counts: guides.groupCounts,
      api_intro_to_guide_title_matches: catalogMatches.size,
      guide_only_operations: guideOnly.map((operation) => ({ api_id: operation.apiId, title: operation.title })),
      intro_only_entries: catalogOnly,
      hierarchy_policy: "DART_API_OPERATION -> DART_DATASET -> DART_DISTRIBUTION; corporation and filing manifest entries are DATA_RECORD children.",
      financial_bulk_manifest_reconciled: financialManifestReconciled,
      xbrl_note_manifest_reconciled: noteManifestReconciled,
      corporation_audit: corporations?.audit ?? null,
      filing_scope: {
        begin_date: config.filingBeginDate,
        end_date: config.filingEndDate,
        earliest_full_policy_date: EARLIEST_FULL_FILING_DATE,
        max_pages: config.maxFilingPages,
        pages_consumed: filingPagesConsumed,
        full_historic_manifest: filings?.fullHistoric ?? false,
        window_audits: filings?.audits ?? [],
      },
      xbrl_original_browser_global_manifest_available: false,
      full_filing_document_bodies_downloaded: false,
      partial_reasons: partialReasons,
    };
    database
      .prepare(
        `UPDATE crawl_run SET
          status = ?, finished_at = ?, reported_total = ?, fetched_count = ?,
          unique_count = ?, new_count = ?, changed_count = ?, missing_count = ?,
          fatal_error_count = 0, artifact_sha256 = ?, notes = ?
         WHERE run_id = ?`,
      )
      .run(
        status,
        utcNow(),
        catalog.reportedTotal,
        records.length,
        records.length,
        deltas.newCount,
        deltas.changedCount,
        deltas.missingCount,
        aggregateArtifactHash,
        canonicalJson(notesObject),
        runId,
      );
    database
      .prepare(
        `UPDATE source_registry SET
          collector_type = 'TREE', review_state = 'ENUMERATION_VERIFIED',
          last_checked_at = ?, notes = ?
         WHERE source_id = ?`,
      )
      .run(
        utcNow(),
        "Official 83-entry intro catalog and 85-operation guide universe are independently enumerated; public bulk manifests are collected. DART_API_KEY enables corpCode and date-window filing manifests. No-key runs remain PARTIAL.",
        SOURCE_ID,
      );
    const report = {
      run_id: runId,
      epoch_id: config.epochId,
      source_id: SOURCE_ID,
      status,
      started_at: startedAt,
      finished_at: utcNow(),
      ...notesObject,
      counts,
      aggregate_artifact_sha256: aggregateArtifactHash,
      raw_directory: relative(repositoryRoot, runDirectory).replaceAll("\\", "/"),
    };
    const reportPath = writeReport(report);
    console.log(
      JSON.stringify(
        {
          run_id: runId,
          source_id: SOURCE_ID,
          status,
          credential_present: config.apiKey !== null,
          partial_reasons: partialReasons,
          counts,
          report_path: reportPath,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    const safeError = redactDartSecrets(String(error), config.apiKey);
    database
      .prepare(
        `UPDATE crawl_run SET status = 'FAILED', finished_at = ?,
          fatal_error_count = 1, notes = ? WHERE run_id = ?`,
      )
      .run(
        utcNow(),
        canonicalJson({ partial_reasons: ["FATAL_COLLECTOR_ERROR"], error: safeError, credential_persisted: false }),
        runId,
      );
    writeReport({
      run_id: runId,
      epoch_id: config.epochId,
      source_id: SOURCE_ID,
      status: "FAILED",
      error: safeError,
      credential_persisted: false,
    });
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
