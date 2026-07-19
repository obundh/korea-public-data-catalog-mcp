import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import * as cheerio from "cheerio";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import {
  parseLawRequestParameterGroups,
  type LawRequestParameter,
  type LawRequestParameterGroup,
} from "./law-openapi-lib.js";

interface CatalogOperation {
  htmlName: string;
  catalogTitle: string;
  catalogGroup: string;
  catalogClassification: string;
  catalogColumn: "LEFT" | "RIGHT" | "OTHER";
  catalogPosition: number;
}

interface OperationDetail extends CatalogOperation {
  heading: string;
  guideUrl: string;
  requestUrl: string | null;
  endpoint: string | null;
  endpointKind: "SEARCH" | "SERVICE" | "OTHER";
  targets: string[];
  requestParameters: LawRequestParameter[];
  requestParameterGroups: LawRequestParameterGroup[];
  sampleUrls: string[];
  requiresAuthentication: boolean;
}

interface DatasetDefinition {
  target: string;
  title: string;
  catalogGroups: string[];
  catalogClassifications: string[];
  operationHtmlNames: string[];
  guideUrls: string[];
  enumerability: "GLOBAL_CANDIDATE" | "CUSTOM_SCOPE";
  preferredFormat: "JSON" | "HTML";
}

interface ParsedSearchPage {
  totalCount: number;
  page: number | null;
  rows: Array<Record<string, unknown>>;
  envelopeKey: string;
  rowKey: string | null;
}

interface SavedArtifact {
  officialUrl: string;
  localPath: string;
  fetchedAt: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  rowCount: number | null;
}

interface TargetAudit {
  target: string;
  status: "COMPLETE" | "PARTIAL" | "FAILED" | "NOT_PROBED";
  credentialMode: "ENVIRONMENT" | "OFFICIAL_SAMPLE";
  reportedTotals: number[];
  reportedTotal: number | null;
  pagesExpected: number | null;
  pagesFetched: number;
  rowsFetched: number;
  uniqueRecords: number;
  duplicateRecordIds: number;
  countReconciled: boolean;
  limitedByPageCap: boolean;
  partialReasons: string[];
  error: string | null;
}

interface InventoryRecord {
  externalId: string;
  recordType:
    | "LAW_OPEN_API_OPERATION"
    | "LAW_DATASET"
    | "LAW_DATA_RECORD";
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
}

const sourceId = "law-openapi";
const epochId =
  process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const guideCatalogUrl =
  "https://open.law.go.kr/LSO/openApi/guideList.do";
const guideBaseUrl = "https://open.law.go.kr/LSO/openApi/";
const apiBaseUrl = "https://www.law.go.kr/DRF/lawSearch.do";
const suppliedCredential = process.env.LAW_OPEN_API_OC?.trim() || null;
const credential = suppliedCredential ?? "test";
const credentialMode =
  suppliedCredential === null ? "OFFICIAL_SAMPLE" : "ENVIRONMENT";
const guideConcurrency = readInteger(
  "LAW_OPEN_API_GUIDE_CONCURRENCY",
  process.env.LAW_OPEN_API_GUIDE_CONCURRENCY,
  8,
  1,
  16,
);
const apiConcurrency = readInteger(
  "LAW_OPEN_API_CONCURRENCY",
  process.env.LAW_OPEN_API_CONCURRENCY,
  3,
  1,
  8,
);
const requestDelayMs = readInteger(
  "LAW_OPEN_API_REQUEST_DELAY_MS",
  process.env.LAW_OPEN_API_REQUEST_DELAY_MS,
  0,
  0,
  60_000,
);
const display = readInteger(
  "LAW_OPEN_API_DISPLAY",
  process.env.LAW_OPEN_API_DISPLAY,
  suppliedCredential === null ? 3 : 100,
  1,
  100,
);
const maxPages = readOptionalInteger(
  "LAW_OPEN_API_MAX_PAGES",
  process.env.LAW_OPEN_API_MAX_PAGES,
  1,
);
const maxTargets = readOptionalInteger(
  "LAW_OPEN_API_MAX_TARGETS",
  process.env.LAW_OPEN_API_MAX_TARGETS,
  1,
);
const requestedTargets = readCsv(process.env.LAW_OPEN_API_TARGETS);
const smokeTargets = readCsv(process.env.LAW_OPEN_API_SMOKE_TARGETS) ?? [
  "eflaw",
  "law",
  "lsHistory",
  "admrul",
  "ordin",
  "prec",
  "detc",
  "expc",
  "decc",
];
const runKind = suppliedCredential === null ? "official-sample-smoke" : "full";
const runId = `${sourceId}-${runKind}-${compactTimestamp()}`;
const runDirectory = resolve(
  repositoryRoot,
  `inventory/raw/law-openapi/${runId}`,
);
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
mkdirSync(runDirectory, { recursive: true });
mkdirSync(reportDirectory, { recursive: true });

function readInteger(
  name: string,
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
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
  if (value === undefined || value.trim() === "") {
    return null;
  }
  return readInteger(name, value, minimum, minimum);
}

function readCsv(value: string | undefined): string[] | null {
  if (value === undefined || value.trim() === "") {
    return null;
  }
  const values = [
    ...new Set(
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  if (values.length === 0) {
    throw new Error("comma-separated target list must not be empty");
  }
  for (const target of values) {
    if (!/^[A-Za-z0-9]+$/.test(target)) {
      throw new Error(`invalid LAW OPEN API target: ${target}`);
    }
  }
  return values;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function redactSecrets(value: string): string {
  let redacted = value.replace(
    /([?&](?:OC|serviceKey|apiKey|key)=)[^&"'<>\s]*/gi,
    "$1__REDACTED__",
  );
  if (suppliedCredential !== null) {
    redacted = redacted.replaceAll(suppliedCredential, "__REDACTED__");
  }
  return redacted;
}

function sanitizeUrl(value: string): string {
  const normalized = value
    .trim()
    .replace(/^http:\/\//i, "https://")
    .replace(/^\/\//, "https://");
  try {
    const url = new URL(normalized);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:oc|servicekey|apikey|key)$/i.test(key)) {
        url.searchParams.set(key, "__REDACTED__");
      }
    }
    return url.toString();
  } catch {
    return redactSecrets(normalized);
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value !== "object" || value === null) {
    return typeof value === "string" ? redactSecrets(value) : value;
  }
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .filter((key) => key !== "id")
      .sort(compareStrings)
      .map((key) => [key, canonicalize(object[key])]),
  );
}

async function fetchText(url: string): Promise<string> {
  let latestError: unknown = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (requestDelayMs > 0) {
      await new Promise<void>((resolveDelay) =>
        setTimeout(resolveDelay, requestDelayMs),
      );
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(url, {
        headers: {
          Accept: "text/html,application/json,application/xml;q=0.9,*/*;q=0.8",
          "User-Agent":
            "korea-public-data-census/0.1 (+inventory; contact via repository)",
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return await response.text();
    } catch (error) {
      latestError = error;
      if (attempt < 4) {
        await new Promise<void>((resolveDelay) =>
          setTimeout(resolveDelay, 250 * 2 ** (attempt - 1)),
        );
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error(
    `request failed for ${sanitizeUrl(url)}: ${redactSecrets(String(latestError))}`,
  );
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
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
    Array.from(
      { length: Math.min(concurrency, Math.max(values.length, 1)) },
      () => worker(),
    ),
  );
  return results;
}

function parseGuideCatalog(rawHtml: string): {
  reportedCount: number | null;
  operations: CatalogOperation[];
} {
  const $ = cheerio.load(rawHtml);
  const reportedText = normalizeText(
    $(".area_search .result_count .strong").first().text(),
  );
  const reportedCountMatch = reportedText.match(/[0-9,]+/);
  const reportedCount =
    reportedCountMatch === null
      ? null
      : Number(reportedCountMatch[0].replaceAll(",", ""));
  const activeSpans = new Map<
    number,
    { text: string; remaining: number }
  >();
  const operations: CatalogOperation[] = [];
  let position = 0;

  $("table.blist tbody tr").each((_, row) => {
    const grid = new Map<number, string>();
    for (const [column, span] of activeSpans) {
      grid.set(column, span.text);
      span.remaining -= 1;
      if (span.remaining === 0) {
        activeSpans.delete(column);
      }
    }
    const anchors: Array<{
      htmlName: string;
      title: string;
      column: number;
    }> = [];
    let column = 0;
    for (const cell of $(row).children("td").toArray()) {
      while (grid.has(column)) {
        column += 1;
      }
      const text = normalizeText($(cell).text());
      const colspan = Number($(cell).attr("colspan") ?? "1") || 1;
      const rowspan = Number($(cell).attr("rowspan") ?? "1") || 1;
      for (let offset = 0; offset < colspan; offset += 1) {
        grid.set(column + offset, text);
        if (rowspan > 1) {
          activeSpans.set(column + offset, {
            text,
            remaining: rowspan - 1,
          });
        }
      }
      $(cell)
        .find("a[onclick]")
        .each((__, anchor) => {
          const onclick = $(anchor).attr("onclick") ?? "";
          const match = onclick.match(/openApiGuide\('([^']+)'\)/);
          if (match !== null) {
            anchors.push({
              htmlName: match[1] as string,
              title: normalizeText($(anchor).text()),
              column,
            });
          }
        });
      column += colspan;
    }
    for (const anchor of anchors) {
      position += 1;
      operations.push({
        htmlName: anchor.htmlName,
        catalogTitle: anchor.title,
        catalogGroup: grid.get(0) ?? "",
        catalogClassification: grid.get(1) ?? "",
        catalogColumn:
          anchor.column === 2
            ? "LEFT"
            : anchor.column === 3
              ? "RIGHT"
              : "OTHER",
        catalogPosition: position,
      });
    }
  });

  return { reportedCount, operations };
}

function parseOperationDetail(
  operation: CatalogOperation,
  rawHtml: string,
): OperationDetail {
  const $ = cheerio.load(rawHtml);
  const requestParameterGroups = parseLawRequestParameterGroups(rawHtml).map(
    (group) => ({
      ...group,
      requestUrl:
        group.requestUrl === null ? null : sanitizeUrl(group.requestUrl),
    }),
  );
  const heading =
    normalizeText($(".guide_area h3").first().text()) ||
    operation.catalogTitle;
  const guideUrl = `${guideBaseUrl}guideResult.do?htmlName=${encodeURIComponent(operation.htmlName)}`;
  const termTexts = $(".guide_area dt")
    .toArray()
    .map((term) => normalizeText($(term).text()));
  const requestText =
    termTexts.find((text) => /\/DRF\/law(?:Search|Service)\.do/i.test(text)) ??
    null;
  const requestUrlMatch = requestText?.match(
    /https?:\/\/[^\s]+\/DRF\/law(?:Search|Service)\.do\?[^\s]*/i,
  );
  const requestUrl =
    requestUrlMatch === undefined || requestUrlMatch === null
      ? null
      : sanitizeUrl(requestUrlMatch[0]);
  const sampleUrls = [
    ...new Set(
      $(".guide_area a[href*='/DRF/']")
        .toArray()
        .map((anchor) => $(anchor).attr("href") ?? "")
        .filter(Boolean)
        .map(sanitizeUrl),
    ),
  ].sort(compareStrings);
  const endpointSource = requestUrl ?? sampleUrls[0] ?? "";
  const endpointMatch = endpointSource.match(
    /https?:\/\/[^/]+\/DRF\/(lawSearch|lawService)\.do/i,
  );
  const endpoint =
    endpointMatch === null
      ? null
      : `https://www.law.go.kr/DRF/${endpointMatch[1]}.do`;
  const endpointKind =
    endpointMatch?.[1]?.toLowerCase() === "lawsearch"
      ? "SEARCH"
      : endpointMatch?.[1]?.toLowerCase() === "lawservice"
        ? "SERVICE"
        : "OTHER";
  const targetSources = [requestText ?? "", requestUrl ?? "", ...sampleUrls];
  const targets = [
    ...new Set(
      targetSources.flatMap((value) => {
        const discovered: string[] = [];
        for (const match of value.matchAll(
          /(?:[?&]|\b)target=([A-Za-z0-9]+)(?:\(([^)]+)\))?/gi,
        )) {
          discovered.push(match[1] as string);
          if (match[2] !== undefined) {
            discovered.push(
              ...match[2]
                .split(/\bor\b/i)
                .map((target) => target.trim())
                .filter((target) => /^[A-Za-z0-9]+$/.test(target)),
            );
          }
        }
        return discovered;
      }),
    ),
  ].sort(compareStrings);
  const requestParameters = requestParameterGroups.flatMap(
    (group) => group.parameters,
  );
  const requiresAuthentication = requestParameters.some(
    (parameter) => parameter.name.toUpperCase() === "OC",
  );
  return {
    ...operation,
    heading,
    guideUrl,
    requestUrl,
    endpoint,
    endpointKind,
    targets,
    requestParameters,
    requestParameterGroups,
    sampleUrls,
    requiresAuthentication,
  };
}

function buildDatasetDefinitions(
  operations: readonly OperationDetail[],
): DatasetDefinition[] {
  const byTarget = new Map<string, OperationDetail[]>();
  for (const operation of operations) {
    if (
      operation.endpointKind !== "SEARCH" ||
      operation.catalogColumn !== "LEFT"
    ) {
      continue;
    }
    for (const target of operation.targets) {
      const existing = byTarget.get(target) ?? [];
      existing.push(operation);
      byTarget.set(target, existing);
    }
  }
  return [...byTarget]
    .map(([target, targetOperations]) => {
      targetOperations.sort(
        (left, right) => left.catalogPosition - right.catalogPosition,
      );
      const primary = targetOperations[0];
      if (primary === undefined) {
        throw new Error(`dataset target ${target} has no operation`);
      }
      return {
        target,
        title: primary.catalogTitle,
        catalogGroups: [
          ...new Set(targetOperations.map((operation) => operation.catalogGroup)),
        ].filter(Boolean),
        catalogClassifications: [
          ...new Set(
            targetOperations.map(
              (operation) => operation.catalogClassification,
            ),
          ),
        ].filter(Boolean),
        operationHtmlNames: targetOperations
          .map((operation) => operation.htmlName)
          .sort(compareStrings),
        guideUrls: targetOperations
          .map((operation) => operation.guideUrl)
          .sort(compareStrings),
        enumerability: (target.toLowerCase().startsWith("couse")
          ? "CUSTOM_SCOPE"
          : "GLOBAL_CANDIDATE") as DatasetDefinition["enumerability"],
        preferredFormat: (targetOperations.some((operation) =>
          operation.requestParameters.some(
            (parameter) =>
              parameter.name.toLowerCase() === "type" &&
              parameter.description.toUpperCase().includes("JSON"),
          ),
        )
          ? "JSON"
          : "HTML") as DatasetDefinition["preferredFormat"],
      };
    })
    .sort((left, right) => compareStrings(left.target, right.target));
}

function parseNumeric(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^[0-9,]+$/.test(value.trim())) {
    const parsed = Number(value.replaceAll(",", ""));
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parseSearchPage(rawText: string): ParsedSearchPage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    throw new Error(`response is not JSON: ${String(error)}`);
  }
  const candidates: Array<{
    object: Record<string, unknown>;
    path: string;
    total: number;
  }> = [];

  function visit(value: unknown, path: string, depth: number): void {
    if (depth > 5 || typeof value !== "object" || value === null) {
      return;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        visit(value[index], `${path}[${index}]`, depth + 1);
      }
      return;
    }
    const object = value as Record<string, unknown>;
    const totalEntry = Object.entries(object).find(([key]) =>
      /^(?:totalCnt|totalCount)$/i.test(key),
    );
    const total = totalEntry === undefined ? null : parseNumeric(totalEntry[1]);
    if (total !== null) {
      candidates.push({ object, path, total });
    }
    for (const [key, child] of Object.entries(object)) {
      visit(child, path === "$" ? `$.${key}` : `${path}.${key}`, depth + 1);
    }
  }
  visit(parsed, "$", 0);
  if (candidates.length === 0) {
    const message = redactSecrets(
      JSON.stringify(canonicalize(parsed)).slice(0, 1_000),
    );
    throw new Error(`no totalCnt search envelope: ${message}`);
  }
  candidates.sort((left, right) => {
    const leftArrays = Object.values(left.object).filter(Array.isArray).length;
    const rightArrays = Object.values(right.object).filter(Array.isArray).length;
    return rightArrays - leftArrays || left.path.length - right.path.length;
  });
  const selected = candidates[0] as (typeof candidates)[number];
  const arrayEntries = Object.entries(selected.object).filter(
    ([, value]) => Array.isArray(value),
  ) as Array<[string, unknown[]]>;
  arrayEntries.sort(
    (left, right) => right[1].length - left[1].length || compareStrings(left[0], right[0]),
  );
  const selectedArray = arrayEntries.find(([, values]) =>
    values.every(
      (value) =>
        typeof value === "object" && value !== null && !Array.isArray(value),
    ),
  );
  if (selected.total > 0 && selectedArray === undefined) {
    throw new Error(
      `search envelope ${selected.path} reports ${selected.total} but has no record array`,
    );
  }
  const pageEntry = Object.entries(selected.object).find(([key]) =>
    /^(?:page|pageNo)$/i.test(key),
  );
  const page = pageEntry === undefined ? null : parseNumeric(pageEntry[1]);
  return {
    totalCount: selected.total,
    page,
    rows: (selectedArray?.[1] ?? []) as Array<Record<string, unknown>>,
    envelopeKey: selected.path,
    rowKey: selectedArray?.[0] ?? null,
  };
}

function parseHtmlSearchPage(
  rawHtml: string,
  requestedPage: number,
): ParsedSearchPage {
  const $ = cheerio.load(rawHtml);
  const bodyText = normalizeText($("body").text());
  const totalMatch = bodyText.match(/총\s*([0-9,]+)\s*건/);
  if (totalMatch === null) {
    throw new Error("HTML search response has no total count");
  }
  const totalCount = Number((totalMatch[1] as string).replaceAll(",", ""));
  if (!Number.isSafeInteger(totalCount) || totalCount < 0) {
    throw new Error(`invalid HTML total count: ${totalMatch[1]}`);
  }
  const tables = $("table")
    .toArray()
    .map((table) => {
      const rows = $(table).find("tr").toArray();
      const dataRows = rows.filter(
        (row) => $(row).children("td").length > 0,
      );
      return { table, rows, dataRows };
    })
    .sort(
      (left, right) =>
        right.dataRows.length - left.dataRows.length,
    );
  const selected = tables[0];
  if (selected === undefined) {
    if (totalCount === 0) {
      return {
        totalCount,
        page: requestedPage,
        rows: [],
        envelopeKey: "html:empty",
        rowKey: null,
      };
    }
    throw new Error("HTML search response has no result table");
  }
  const headers = $(selected.table)
    .find("tr")
    .first()
    .children("th,td")
    .toArray()
    .map((cell, index) => normalizeText($(cell).text()) || `열${index + 1}`);
  const rows: Array<Record<string, unknown>> = [];
  for (const row of selected.dataRows) {
    const cells = $(row).children("td").toArray();
    if (cells.length === 0) {
      continue;
    }
    const object: Record<string, unknown> = {};
    cells.forEach((cell, index) => {
      const key = headers[index] ?? `열${index + 1}`;
      object[key] = normalizeText($(cell).text());
    });
    const detailLink = $(row)
      .find("a[href*='/DRF/lawService.do']")
      .first()
      .attr("href");
    if (detailLink !== undefined) {
      object["상세링크"] = detailLink;
    }
    rows.push(object);
  }
  if (totalCount > 0 && rows.length === 0) {
    throw new Error(
      `HTML search response reports ${totalCount} but yielded no rows`,
    );
  }
  return {
    totalCount,
    page: requestedPage,
    rows,
    envelopeKey: `html:${$(selected.table).attr("class") ?? "table"}`,
    rowKey: "tr",
  };
}

const identityKeys = [
  "법령일련번호",
  "행정규칙일련번호",
  "자치법규일련번호",
  "판례일련번호",
  "헌재결정례일련번호",
  "법령해석례일련번호",
  "행정심판례일련번호",
  "결정문일련번호",
  "조약일련번호",
  "법령용어일련번호",
  "별표일련번호",
  "학칙공단일련번호",
  "의견서일련번호",
  "ID",
  "MST",
];

function firstString(
  object: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = object[key];
    if ((typeof value === "string" || typeof value === "number") && `${value}`.trim()) {
      return `${value}`.trim();
    }
  }
  return null;
}

function recordIdentity(row: Record<string, unknown>): string {
  const exact = firstString(row, identityKeys);
  if (exact !== null) {
    return exact;
  }
  for (const [key, value] of Object.entries(row)) {
    if (
      (key.endsWith("일련번호") || /(?:^|_)id$/i.test(key)) &&
      (typeof value === "string" || typeof value === "number") &&
      `${value}`.trim()
    ) {
      return `${value}`.trim();
    }
  }
  for (const [key, value] of Object.entries(row)) {
    if (!key.includes("링크") || typeof value !== "string") {
      continue;
    }
    const match = value.match(/[?&](?:ID|MST)=([^&]+)/i);
    if (match !== null) {
      return decodeURIComponent(match[1] as string);
    }
  }
  return `sha256-${sha256(JSON.stringify(canonicalize(row)))}`;
}

function recordTitle(row: Record<string, unknown>, identity: string): string {
  return (
    firstString(row, [
      "법령명한글",
      "법령명",
      "행정규칙명",
      "자치법규명",
      "사건명",
      "안건명",
      "결정문명",
      "재결례명",
      "의견서명",
      "조약명",
      "법령용어명_한글",
      "법령용어명",
      "일상용어명",
      "제목",
      "명칭",
    ]) ?? `LAW OPEN API record ${identity}`
  );
}

function recordProvider(row: Record<string, unknown>): string {
  return (
    firstString(row, [
      "소관부처명",
      "소관부처",
      "지자체기관명",
      "법원명",
      "기관명",
      "위원회명",
      "데이터출처명",
    ]) ?? "법제처 국가법령정보센터"
  );
}

function recordProviderCode(row: Record<string, unknown>): string {
  return (
    firstString(row, [
      "소관부처코드",
      "지자체기관코드",
      "기관코드",
      "법원종류코드",
    ]) ?? ""
  );
}

function recordModifiedAt(row: Record<string, unknown>): string | null {
  return firstString(row, [
    "수정일자",
    "변경일자",
    "공포일자",
    "발령일자",
    "시행일자",
    "선고일자",
    "의결일자",
    "결정일자",
  ]);
}

function recordLandingUrl(row: Record<string, unknown>): string {
  const link = Object.entries(row).find(
    ([key, value]) => key.includes("링크") && typeof value === "string",
  )?.[1];
  if (typeof link !== "string" || link.trim() === "") {
    return "https://www.law.go.kr/";
  }
  const normalized = link.startsWith("/")
    ? `https://www.law.go.kr${link}`
    : link;
  return sanitizeUrl(normalized);
}

function toRecord(
  target: string,
  dataset: DatasetDefinition,
  row: Record<string, unknown>,
): InventoryRecord {
  const identity = recordIdentity(row);
  const providerName = recordProvider(row);
  const canonicalRow = canonicalize(row) as Record<string, unknown>;
  return {
    externalId: `record:${target}:${identity}`,
    recordType: "LAW_DATA_RECORD",
    title: recordTitle(row, identity),
    description: "",
    classification: [
      ...dataset.catalogGroups,
      ...dataset.catalogClassifications,
    ].join(" > "),
    providerCode: recordProviderCode(row),
    providerName,
    landingUrl: recordLandingUrl(row),
    sourceModifiedAt: recordModifiedAt(row),
    payload: {
      dataset_target: target,
      record_identity: identity,
      upstream_record: canonicalRow,
    },
  };
}

function operationRecord(operation: OperationDetail): InventoryRecord {
  return {
    externalId: `operation:${operation.htmlName}`,
    recordType: "LAW_OPEN_API_OPERATION",
    title: operation.catalogTitle,
    description: operation.heading,
    classification: [
      operation.catalogGroup,
      operation.catalogClassification,
      operation.catalogColumn,
    ]
      .filter(Boolean)
      .join(" > "),
    providerCode: "moleg",
    providerName: "법제처",
    landingUrl: operation.guideUrl,
    sourceModifiedAt: null,
    payload: {
      hierarchy_level: "API_OPERATION",
      guide_html_name: operation.htmlName,
      catalog_position: operation.catalogPosition,
      catalog_group: operation.catalogGroup,
      catalog_classification: operation.catalogClassification,
      catalog_column: operation.catalogColumn,
      heading: operation.heading,
      guide_url: operation.guideUrl,
      request_url: operation.requestUrl,
      endpoint: operation.endpoint,
      endpoint_kind: operation.endpointKind,
      targets: operation.targets,
      request_parameters: operation.requestParameters,
      request_parameter_groups: operation.requestParameterGroups,
      request_schema_variant_count: Math.max(
        1,
        operation.requestParameterGroups.length,
      ),
      sample_urls: operation.sampleUrls,
      requires_authentication: operation.requiresAuthentication,
    },
  };
}

function datasetRecord(dataset: DatasetDefinition): InventoryRecord {
  return {
    externalId: `dataset:${dataset.target}`,
    recordType: "LAW_DATASET",
    title: dataset.title,
    description: `LAW OPEN API target=${dataset.target} 데이터셋`,
    classification: [
      ...dataset.catalogGroups,
      ...dataset.catalogClassifications,
    ].join(" > "),
    providerCode: "moleg",
    providerName: "법제처",
    landingUrl: dataset.guideUrls[0] ?? guideCatalogUrl,
    sourceModifiedAt: null,
    payload: {
      hierarchy_level: "DATASET",
      target: dataset.target,
      enumerability: dataset.enumerability,
      catalog_groups: dataset.catalogGroups,
      catalog_classifications: dataset.catalogClassifications,
      operation_html_names: dataset.operationHtmlNames,
      guide_urls: dataset.guideUrls,
      preferred_format: dataset.preferredFormat,
    },
  };
}

const database = openInventoryDatabase();
const startedAt = utcNow();
database
  .prepare(
    `INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, status
    ) VALUES (?, ?, ?, ?, 'law-openapi-guide-and-record-crawler-v1',
      'law-openapi-html-json-parser-v2', ?, 'RUNNING')`,
  )
  .run(
    runId,
    epochId,
    sourceId,
    suppliedCredential === null ? "REVIEW" : "FULL",
    startedAt,
  );

const insertArtifact = database.prepare(
  `INSERT OR IGNORE INTO raw_artifact (
    artifact_id, run_id, source_id, official_url, local_path, fetched_at,
    mime_type, byte_length, sha256, row_count
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
const insertArtifactOccurrence = database.prepare(
  `INSERT OR IGNORE INTO raw_artifact_occurrence (
    occurrence_id, run_id, source_id, artifact_sha256, official_url,
    local_path, fetched_at, mime_type, byte_length, row_count
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
const artifactHashes: string[] = [];

function saveArtifact(
  name: string,
  officialUrl: string,
  rawText: string,
  mimeType: string,
  rowCount: number | null,
): SavedArtifact {
  const safeText = redactSecrets(rawText);
  const raw = Buffer.from(safeText, "utf8");
  const digest = sha256(raw);
  const localPath = resolve(runDirectory, `${name}.gz`);
  writeFileSync(localPath, gzipSync(raw));
  const artifact: SavedArtifact = {
    officialUrl: sanitizeUrl(officialUrl),
    localPath: relative(repositoryRoot, localPath).replaceAll("\\", "/"),
    fetchedAt: utcNow(),
    mimeType,
    byteLength: raw.length,
    sha256: digest,
    rowCount,
  };
  const artifactId = sha256(
    `${sourceId}\0${runId}\0${artifact.localPath}\0${digest}`,
  );
  insertArtifact.run(
    artifactId,
    runId,
    sourceId,
    artifact.officialUrl,
    artifact.localPath,
    artifact.fetchedAt,
    artifact.mimeType,
    artifact.byteLength,
    artifact.sha256,
    artifact.rowCount,
  );
  insertArtifactOccurrence.run(
    sha256(`${runId}\0${artifact.localPath}\0${digest}`),
    runId,
    sourceId,
    artifact.sha256,
    artifact.officialUrl,
    artifact.localPath,
    artifact.fetchedAt,
    artifact.mimeType,
    artifact.byteLength,
    artifact.rowCount,
  );
  artifactHashes.push(digest);
  return artifact;
}

async function enumerateTarget(
  dataset: DatasetDefinition,
): Promise<{
  audit: TargetAudit;
  records: InventoryRecord[];
}> {
  const records = new Map<string, InventoryRecord>();
  const reportedTotals: number[] = [];
  let pagesExpected: number | null = null;
  let pagesFetched = 0;
  let rowsFetched = 0;
  let duplicateRecordIds = 0;
  let limitedByPageCap = false;
  const partialReasons: string[] = [];
  try {
    let page = 1;
    while (true) {
      const url = new URL(apiBaseUrl);
      url.searchParams.set("OC", credential);
      url.searchParams.set("target", dataset.target);
      url.searchParams.set("type", dataset.preferredFormat);
      url.searchParams.set("display", `${display}`);
      url.searchParams.set("page", `${page}`);
      const rawText = await fetchText(url.toString());
      const parsed =
        dataset.preferredFormat === "JSON"
          ? parseSearchPage(rawText)
          : parseHtmlSearchPage(rawText, page);
      saveArtifact(
        `target-${dataset.target}-page-${`${page}`.padStart(6, "0")}.${dataset.preferredFormat.toLowerCase()}`,
        url.toString(),
        rawText,
        dataset.preferredFormat === "JSON"
          ? "application/json"
          : "text/html; charset=utf-8",
        parsed.rows.length,
      );
      pagesFetched += 1;
      rowsFetched += parsed.rows.length;
      reportedTotals.push(parsed.totalCount);
      pagesExpected = Math.ceil(parsed.totalCount / display);
      for (const row of parsed.rows) {
        const record = toRecord(dataset.target, dataset, row);
        if (records.has(record.externalId)) {
          duplicateRecordIds += 1;
        } else {
          records.set(record.externalId, record);
        }
      }
      const lastPage = Math.max(pagesExpected, 1);
      if (page >= lastPage) {
        break;
      }
      if (suppliedCredential === null) {
        limitedByPageCap = true;
        partialReasons.push("OFFICIAL_SAMPLE_FIRST_PAGE_ONLY");
        break;
      }
      if (maxPages !== null && page >= maxPages) {
        limitedByPageCap = true;
        partialReasons.push("PAGE_CAP_REACHED");
        break;
      }
      page += 1;
    }
    const uniqueTotals = [...new Set(reportedTotals)];
    const reportedTotal = uniqueTotals.length === 1 ? uniqueTotals[0] ?? null : null;
    if (uniqueTotals.length !== 1) {
      partialReasons.push("REPORTED_TOTAL_CHANGED_BETWEEN_PAGES");
    }
    const countReconciled =
      reportedTotal !== null &&
      rowsFetched === reportedTotal &&
      records.size === reportedTotal &&
      duplicateRecordIds === 0 &&
      !limitedByPageCap;
    if (reportedTotal !== null && rowsFetched !== reportedTotal) {
      partialReasons.push("FETCHED_ROW_COUNT_MISMATCH");
    }
    if (reportedTotal !== null && records.size !== reportedTotal) {
      partialReasons.push("UNIQUE_ID_COUNT_MISMATCH");
    }
    if (duplicateRecordIds > 0) {
      partialReasons.push("DUPLICATE_RECORD_IDS");
    }
    if (suppliedCredential === null) {
      partialReasons.push("OFFICIAL_SAMPLE_CREDENTIAL_ONLY");
    }
    const status =
      suppliedCredential !== null && countReconciled ? "COMPLETE" : "PARTIAL";
    return {
      audit: {
        target: dataset.target,
        status,
        credentialMode,
        reportedTotals,
        reportedTotal,
        pagesExpected,
        pagesFetched,
        rowsFetched,
        uniqueRecords: records.size,
        duplicateRecordIds,
        countReconciled,
        limitedByPageCap,
        partialReasons: [...new Set(partialReasons)],
        error: null,
      },
      records: [...records.values()].sort((left, right) =>
        compareStrings(left.externalId, right.externalId),
      ),
    };
  } catch (error) {
    return {
      audit: {
        target: dataset.target,
        status: "FAILED",
        credentialMode,
        reportedTotals,
        reportedTotal: null,
        pagesExpected,
        pagesFetched,
        rowsFetched,
        uniqueRecords: records.size,
        duplicateRecordIds,
        countReconciled: false,
        limitedByPageCap,
        partialReasons: ["TARGET_REQUEST_OR_PARSE_FAILED"],
        error: redactSecrets(String(error)),
      },
      records: [...records.values()].sort((left, right) =>
        compareStrings(left.externalId, right.externalId),
      ),
    };
  }
}

function selectTargets(datasets: readonly DatasetDefinition[]): {
  selected: DatasetDefinition[];
  allGlobalTargets: string[];
  selectionLimited: boolean;
} {
  const allGlobal = datasets.filter(
    (dataset) => dataset.enumerability === "GLOBAL_CANDIDATE",
  );
  const allGlobalTargets = allGlobal.map((dataset) => dataset.target);
  const wanted = new Set(
    requestedTargets ??
      (suppliedCredential === null ? smokeTargets : allGlobalTargets),
  );
  const unknown = [...wanted].filter(
    (target) => !datasets.some((dataset) => dataset.target === target),
  );
  if (unknown.length > 0) {
    throw new Error(
      `requested targets are absent from the official guide: ${unknown.join(", ")}`,
    );
  }
  let selected = datasets.filter(
    (dataset) =>
      wanted.has(dataset.target) &&
      dataset.enumerability === "GLOBAL_CANDIDATE",
  );
  if (maxTargets !== null) {
    selected = selected.slice(0, maxTargets);
  }
  return {
    selected,
    allGlobalTargets,
    selectionLimited:
      selected.length !== allGlobal.length || maxTargets !== null,
  };
}

function persistObservations(
  records: readonly InventoryRecord[],
  completeTargets: ReadonlySet<string>,
): { newCount: number; changedCount: number; missingCount: number } {
  const existingRows = database
    .prepare(
      `SELECT external_id, record_type, payload_sha256
       FROM source_observation
       WHERE source_id = ?`,
    )
    .all(sourceId) as Array<{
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
  const upsertObservation = database.prepare(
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
    `INSERT OR IGNORE INTO source_snapshot_member (run_id, observation_id)
     VALUES (?, ?)`,
  );
  const insertChecklist = database.prepare(
    `INSERT OR IGNORE INTO mcp_checklist (
      observation_id, status, evidence_json, updated_at
    ) VALUES (?, 'UNASSESSED', ?, ?)`,
  );
  let newCount = 0;
  let changedCount = 0;
  const currentKeys = new Set<string>();
  database.exec("BEGIN IMMEDIATE");
  try {
    const now = utcNow();
    for (const record of records) {
      const payloadJson = JSON.stringify(canonicalize(record.payload));
      const payloadSha256 = sha256(payloadJson);
      const key = `${record.recordType}\0${record.externalId}`;
      currentKeys.add(key);
      const previousHash = existing.get(key);
      if (previousHash === undefined) {
        newCount += 1;
      } else if (previousHash !== payloadSha256) {
        changedCount += 1;
      }
      const observationId = sha256(
        `${sourceId}\0${record.recordType}\0${record.externalId}`,
      );
      upsertObservation.run(
        observationId,
        sourceId,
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
        payloadSha256,
        now,
        now,
        runId,
        runId,
      );
      insertSnapshot.run(runId, observationId);
      insertChecklist.run(
        observationId,
        JSON.stringify([
          {
            kind: "LAW_OPEN_API_CENSUS",
            run_id: runId,
            guide_catalog_url: guideCatalogUrl,
          },
        ]),
        now,
      );
    }
    for (const target of completeTargets) {
      database
        .prepare(
          `UPDATE source_observation
           SET active_in_source = 0
           WHERE source_id = ?
             AND record_type = 'LAW_DATA_RECORD'
             AND external_id LIKE ?
             AND observation_id NOT IN (
               SELECT observation_id FROM source_snapshot_member
               WHERE run_id = ?
             )`,
        )
        .run(sourceId, `record:${target}:%`, runId);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  let missingCount = 0;
  for (const row of existingRows) {
    if (row.record_type !== "LAW_DATA_RECORD") {
      continue;
    }
    const target = row.external_id.split(":", 3)[1];
    if (
      target !== undefined &&
      completeTargets.has(target) &&
      !currentKeys.has(`${row.record_type}\0${row.external_id}`)
    ) {
      missingCount += 1;
    }
  }
  return { newCount, changedCount, missingCount };
}

function writeReport(report: Record<string, unknown>): string {
  const reportPath = resolve(reportDirectory, `${runId}.json`);
  writeFileSync(
    reportPath,
    `${JSON.stringify(canonicalize(report), null, 2)}\n`,
    "utf8",
  );
  return relative(repositoryRoot, reportPath).replaceAll("\\", "/");
}

async function main(): Promise<void> {
  const rawCatalog = await fetchText(guideCatalogUrl);
  const parsedCatalog = parseGuideCatalog(rawCatalog);
  saveArtifact(
    "guide-catalog.html",
    guideCatalogUrl,
    rawCatalog,
    "text/html; charset=utf-8",
    parsedCatalog.operations.length,
  );
  const duplicateHtmlNames =
    parsedCatalog.operations.length -
    new Set(parsedCatalog.operations.map((operation) => operation.htmlName)).size;

  const operationDetails = await mapConcurrent(
    parsedCatalog.operations,
    guideConcurrency,
    async (operation, index) => {
      const guideUrl = `${guideBaseUrl}guideResult.do?htmlName=${encodeURIComponent(operation.htmlName)}`;
      const rawHtml = await fetchText(guideUrl);
      const detail = parseOperationDetail(operation, rawHtml);
      saveArtifact(
        `guide-${`${index + 1}`.padStart(3, "0")}-${operation.htmlName}.html`,
        guideUrl,
        rawHtml,
        "text/html; charset=utf-8",
        1,
      );
      return detail;
    },
  );
  const datasets = buildDatasetDefinitions(operationDetails);
  const targetSelection = selectTargets(datasets);
  console.error(
    `LAW OPEN API: ${operationDetails.length} operations, ${datasets.length} dataset targets, probing ${targetSelection.selected.length} targets (${credentialMode})`,
  );
  const enumerated = await mapConcurrent(
    targetSelection.selected,
    apiConcurrency,
    enumerateTarget,
  );
  const targetAudits = enumerated.map((result) => result.audit);
  const notProbedAudits: TargetAudit[] = datasets
    .filter(
      (dataset) =>
        !targetSelection.selected.some(
          (selected) => selected.target === dataset.target,
        ),
    )
    .map((dataset) => ({
      target: dataset.target,
      status: "NOT_PROBED",
      credentialMode,
      reportedTotals: [],
      reportedTotal: null,
      pagesExpected: null,
      pagesFetched: 0,
      rowsFetched: 0,
      uniqueRecords: 0,
      duplicateRecordIds: 0,
      countReconciled: false,
      limitedByPageCap: false,
      partialReasons: [
        dataset.enumerability === "CUSTOM_SCOPE"
          ? "CUSTOM_USER_SCOPE"
          : "TARGET_NOT_SELECTED",
      ],
      error: null,
    }));
  const allTargetAudits = [...targetAudits, ...notProbedAudits].sort(
    (left, right) => compareStrings(left.target, right.target),
  );
  const operationRecords = operationDetails.map(operationRecord);
  const datasetRecords = datasets.map(datasetRecord);
  const dataRecords = enumerated.flatMap((result) => result.records);
  const allRecords = [
    ...operationRecords,
    ...datasetRecords,
    ...dataRecords,
  ].sort(
    (left, right) =>
      compareStrings(left.recordType, right.recordType) ||
      compareStrings(left.externalId, right.externalId),
  );
  const completeTargets = new Set(
    targetAudits
      .filter((audit) => audit.status === "COMPLETE")
      .map((audit) => audit.target),
  );
  const deltas = persistObservations(allRecords, completeTargets);
  const requestSchemaVariantCount = operationDetails.reduce(
    (sum, operation) =>
      sum + Math.max(1, operation.requestParameterGroups.length),
    0,
  );
  const multiRequestSchemaGuides = operationDetails
    .filter((operation) => operation.requestParameterGroups.length > 1)
    .map((operation) => ({
      guide_html_name: operation.htmlName,
      guide_url: operation.guideUrl,
      request_schema_variant_count: operation.requestParameterGroups.length,
      variant_targets: operation.requestParameterGroups.map(
        (group) => group.targets,
      ),
    }));
  const guideCountReconciled =
    parsedCatalog.reportedCount !== null &&
    parsedCatalog.reportedCount === operationDetails.length &&
    duplicateHtmlNames === 0;
  const selectedAllGlobalTargets =
    suppliedCredential !== null && !targetSelection.selectionLimited;
  const allSelectedTargetsComplete =
    targetAudits.length > 0 &&
    targetAudits.every((audit) => audit.status === "COMPLETE");
  const status =
    guideCountReconciled &&
    selectedAllGlobalTargets &&
    allSelectedTargetsComplete &&
    maxPages === null
      ? "COMPLETE"
      : "PARTIAL";
  const partialReasons = [
    suppliedCredential === null ? "LAW_OPEN_API_OC_NOT_CONFIGURED" : null,
    suppliedCredential === null ? "OFFICIAL_SAMPLE_SMOKE_ONLY" : null,
    !guideCountReconciled ? "OFFICIAL_GUIDE_COUNT_MISMATCH" : null,
    duplicateHtmlNames > 0 ? "DUPLICATE_GUIDE_HTML_NAMES" : null,
    !selectedAllGlobalTargets ? "NOT_ALL_GLOBAL_TARGETS_SELECTED" : null,
    maxPages !== null ? "PAGE_CAP_CONFIGURED" : null,
    !allSelectedTargetsComplete ? "ONE_OR_MORE_TARGETS_INCOMPLETE" : null,
  ].filter((value): value is string => value !== null);
  const artifactSha256 = sha256([...artifactHashes].sort().join("\n"));
  const fetchedRows = targetAudits.reduce(
    (sum, audit) => sum + audit.rowsFetched,
    0,
  );
  const notes = {
    official_guide_catalog_url: guideCatalogUrl,
    authentication_environment_variable: "LAW_OPEN_API_OC",
    credential_mode: credentialMode,
    credential_persisted: false,
    hierarchy_policy:
      "LAW_OPEN_API_OPERATION, LAW_DATASET, and LAW_DATA_RECORD are distinct observation layers.",
    official_reported_operation_count: parsedCatalog.reportedCount,
    parsed_operation_links: parsedCatalog.operations.length,
    unique_operation_html_names:
      parsedCatalog.operations.length - duplicateHtmlNames,
    request_schema_variant_count: requestSchemaVariantCount,
    multi_request_schema_guides: multiRequestSchemaGuides,
    count_basis:
      "official count versus unique DOM guide links; request-schema variants are reported separately",
    guide_count_reconciled: guideCountReconciled,
    dataset_targets_discovered: datasets.length,
    global_candidate_targets: targetSelection.allGlobalTargets.length,
    targets_selected: targetSelection.selected.map((dataset) => dataset.target),
    target_selection_limited: targetSelection.selectionLimited,
    display,
    max_pages: maxPages,
    max_targets: maxTargets,
    guide_concurrency: guideConcurrency,
    api_concurrency: apiConcurrency,
    request_delay_ms: requestDelayMs,
    partial_reasons: partialReasons,
    target_audits: allTargetAudits,
  };
  database
    .prepare(
      `UPDATE crawl_run
       SET status = ?, finished_at = ?, reported_total = ?, fetched_count = ?,
           unique_count = ?, new_count = ?, changed_count = ?, missing_count = ?,
           fatal_error_count = 0, artifact_sha256 = ?, notes = ?
       WHERE run_id = ?`,
    )
    .run(
      status,
      utcNow(),
      parsedCatalog.reportedCount,
      operationDetails.length + fetchedRows,
      allRecords.length,
      deltas.newCount,
      deltas.changedCount,
      deltas.missingCount,
      artifactSha256,
      JSON.stringify(canonicalize(notes)),
      runId,
    );
  const report: Record<string, unknown> = {
    run_id: runId,
    epoch_id: epochId,
    source_id: sourceId,
    status,
    started_at: startedAt,
    finished_at: utcNow(),
    ...notes,
    counts: {
      operation_records: operationRecords.length,
      dataset_records: datasetRecords.length,
      data_record_rows_fetched: fetchedRows,
      unique_data_records: dataRecords.length,
      observations_in_snapshot: allRecords.length,
      new_observations: deltas.newCount,
      changed_observations: deltas.changedCount,
      missing_records_from_complete_targets: deltas.missingCount,
      raw_artifact_occurrences: artifactHashes.length,
    },
    raw_directory: relative(repositoryRoot, runDirectory).replaceAll(
      "\\",
      "/",
    ),
    aggregate_artifact_sha256: artifactSha256,
  };
  const reportPath = writeReport(report);
  console.log(
    JSON.stringify(
      {
        run_id: runId,
        epoch_id: epochId,
        source_id: sourceId,
        status,
        credential_mode: credentialMode,
        official_reported_operation_count: parsedCatalog.reportedCount,
        parsed_operation_links: operationDetails.length,
        request_schema_variant_count: requestSchemaVariantCount,
        multi_request_schema_guides: multiRequestSchemaGuides,
        guide_count_reconciled: guideCountReconciled,
        dataset_targets_discovered: datasets.length,
        targets_probed: targetAudits.length,
        targets_complete: completeTargets.size,
        partial_reasons: partialReasons,
        counts: report.counts,
        report_path: reportPath,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((error: unknown) => {
    const safeError = redactSecrets(String(error));
    database
      .prepare(
        `UPDATE crawl_run
         SET status = 'FAILED', finished_at = ?, fatal_error_count = 1,
             notes = ?
         WHERE run_id = ?`,
      )
      .run(
        utcNow(),
        JSON.stringify({
          partial_reasons: ["FATAL_COLLECTOR_ERROR"],
          error: safeError,
          credential_persisted: false,
        }),
        runId,
      );
    writeReport({
      run_id: runId,
      epoch_id: epochId,
      source_id: sourceId,
      status: "FAILED",
      error: safeError,
      credential_persisted: false,
    });
    console.error(safeError);
    process.exitCode = 1;
  })
  .finally(() => database.close());
