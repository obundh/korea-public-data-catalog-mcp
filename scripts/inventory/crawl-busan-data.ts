import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { load } from "cheerio";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

const SOURCE_ID = "busan-data";
const BASE_URL = "https://data.busan.go.kr/";
const BDIP_ORIGIN = "https://data.busan.go.kr/bdip";
const LANDING_URL = `${BDIP_ORIGIN}/`;
const INTRODUCTION_URL = `${BDIP_ORIGIN}/guide/introduction.do`;
const OPEN_API_GUIDE_URL = `${BDIP_ORIGIN}/openApiUses.do`;
const CATALOG_PAGE_URL = `${BDIP_ORIGIN}/opendata/dataSet.do`;
const PAGED_CATALOG_URL = `${BDIP_ORIGIN}/srh/getPublicDataListSearch.do`;
const EXPORT_CATALOG_URL = `${BDIP_ORIGIN}/srh/getListSearch.do`;
const OPEN_DATA_METADATA_URL = `${BDIP_ORIGIN}/opendata/selectOpenData.do`;
const SERVICE_KEY_ENV = "DATA_GO_KR_SERVICE_KEY";

export const BUSAN_ACCESS_TYPES = {
  F: { name: "FILE", landingLabel: "file" },
  A: { name: "OPEN_API", landingLabel: "api" },
  L: { name: "LINK", landingLabel: "link" },
  H: { name: "SHP", landingLabel: "shp" },
  S: { name: "SHEET", landingLabel: "sheet" },
  C: { name: "CHART", landingLabel: "chart" },
  M: { name: "MAP", landingLabel: "map" },
} as const;

export type BusanAccessCode = keyof typeof BUSAN_ACCESS_TYPES;
export type BusanAccessType =
  (typeof BUSAN_ACCESS_TYPES)[BusanAccessCode]["name"];

const ACCESS_CODES = Object.keys(BUSAN_ACCESS_TYPES) as BusanAccessCode[];
const ACCESS_CODE_BY_LANDING_LABEL = new Map<string, BusanAccessCode>(
  ACCESS_CODES.map((code) => [
    BUSAN_ACCESS_TYPES[code].landingLabel,
    code,
  ]),
);
const RECORD_TYPES = [
  "BUSAN_CATALOG_DATASET",
  "BUSAN_ACCESS_UNIT",
  "BUSAN_OPENAPI_OPERATION",
] as const;

type BusanRecordType = (typeof RECORD_TYPES)[number];

export interface BusanDatasetRow {
  publicDataPk: string;
  title: string;
  description: string;
  classificationCode: string;
  classificationName: string;
  providerCode: string;
  providerName: string;
  keywords: string;
  registeredAt: string | null;
  modifiedAt: string | null;
  downloadCount: number;
  viewCount: number;
  accessCodes: BusanAccessCode[];
  sourceSearchRowId: number | null;
  apiType: string | null;
}

export interface BusanCatalogPage {
  reportedTotal: number;
  rows: BusanDatasetRow[];
}

interface BusanOpenApiOperation {
  datasetId: string;
  operationKey: string;
  operationSequence: string | null;
  operationId: string | null;
  operationName: string;
  operationNameOfficial: string | null;
  operationNameSource: "operationNm" | "title" | "listTitle" | "synthetic";
  operationUrl: string | null;
  listTitle: string;
  dataFormat: string | null;
  apiType: string | null;
  organizationCode: string | null;
  organizationName: string | null;
  departmentName: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  metadataUrl: string | null;
  guideUrl: string | null;
  linkUrl: string | null;
  requestParameterNames: string[];
  requestParameterDescriptions: string[];
  responseParameterNames: string[];
  responseParameterDescriptions: string[];
  authenticationRequired: boolean;
  sourceIndex: number;
}

interface OpenApiMetadataResult {
  datasetId: string;
  operations: BusanOpenApiOperation[];
  artifact: SavedArtifact;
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

interface PageAudit {
  page: number;
  offset: number;
  pageSize: number;
  reportedTotal: number;
  returnedRows: number;
  artifactSha256: string;
  artifactPath: string;
}

interface DataGoAlias {
  source_id: string;
  external_id: string;
  record_type: string;
  landing_url: string;
}

interface InventoryRecord {
  externalId: string;
  recordType: BusanRecordType;
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
  checklistStatus:
    | "ACCESS_EVIDENCE_READY"
    | "BLOCKED_AUTH"
    | "LIVE_VERIFIED";
}

interface CollectorConfig {
  epochId: string;
  pageSize: number;
  maxPages: number | null;
  maxDatasets: number | null;
  maxOpenApiDatasets: number | null;
  concurrency: number;
  requestDelayMs: number;
  serviceKey: string | null;
  openApiSmokeLimit: number;
  explicitCapConfigured: boolean;
}

interface PersistResult {
  newCount: number;
  changedCount: number;
  missingCount: number;
}

interface LiveVerification {
  operationExternalId: string;
  status:
    | "LIVE_VERIFIED"
    | "REACHABLE_BUT_NOT_DATA_VERIFIED"
    | "AUTH_REJECTED"
    | "HTTP_ERROR"
    | "INVALID_OPERATION_URL";
  httpStatus: number | null;
  artifact: SavedArtifact | null;
  note: string;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalizeBusanPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeBusanPayload);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .sort(compareStrings)
      .map((key) => [key, canonicalizeBusanPayload(object[key])]),
  );
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeBusanPayload(value));
}

function requireObject(
  value: unknown,
  context: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${context} must be an object`);
  }
  return value as Record<string, unknown>;
}

function scalarString(
  value: unknown,
  context: string,
  required = false,
): string {
  if (value === null || value === undefined) {
    if (required) throw new Error(`${context} is required`);
    return "";
  }
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${context} must be a string or number`);
  }
  const result = String(value).trim();
  if (required && result === "") throw new Error(`${context} is required`);
  return result;
}

function optionalString(value: unknown, context: string): string | null {
  const result = scalarString(value, context, false);
  return result === "" ? null : result;
}

function nonnegativeInteger(value: unknown, context: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${context} must be a nonnegative integer`);
  }
  return parsed;
}

function normalizeDate(value: string): string | null {
  if (value === "") return null;
  if (/^\d{8}$/.test(value)) {
    return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  }
  return value;
}

function splitCommaValues(value: unknown, context: string): string[] {
  const raw = scalarString(value, context, false);
  if (raw === "") return [];
  return raw
    .replace(/^"|"$/g, "")
    .split(/\s*,\s*/)
    .map((item) => item.replace(/^"|"$/g, "").trim())
    .filter((item) => item !== "");
}

export function parseBusanTypeCodes(value: string): BusanAccessCode[] {
  const tokens = value
    .trim()
    .split(/[\s,]+/)
    .filter((token) => token !== "");
  if (tokens.length === 0) {
    throw new Error("DATATY contains no access type code");
  }
  const result: BusanAccessCode[] = [];
  for (const token of tokens) {
    if (!ACCESS_CODES.includes(token as BusanAccessCode)) {
      throw new Error(`unknown Busan DATATY token: ${token}`);
    }
    const code = token as BusanAccessCode;
    if (!result.includes(code)) result.push(code);
  }
  return result;
}

function parseDatasetRow(value: unknown, context: string): BusanDatasetRow {
  const object = requireObject(value, context);
  const publicDataPk = scalarString(
    object.PUBLICDATAPK,
    `${context}.PUBLICDATAPK`,
    true,
  );
  const dataty = scalarString(object.DATATY, `${context}.DATATY`, true);
  const rowIdRaw = object.__rowid;
  let sourceSearchRowId: number | null = null;
  if (rowIdRaw !== null && rowIdRaw !== undefined && rowIdRaw !== "") {
    sourceSearchRowId = nonnegativeInteger(rowIdRaw, `${context}.__rowid`);
  }
  return {
    publicDataPk,
    title: scalarString(object.PUBLICDATASJ, `${context}.PUBLICDATASJ`, true),
    description: scalarString(
      object.PUBLICDATADC,
      `${context}.PUBLICDATADC`,
      false,
    ).replace(/\s+/g, " ").trim(),
    classificationCode: scalarString(
      object.BRMNCD,
      `${context}.BRMNCD`,
      false,
    ),
    classificationName: scalarString(
      object.BRMNNM,
      `${context}.BRMNNM`,
      false,
    ),
    providerCode: scalarString(
      object.INSTTCODE,
      `${context}.INSTTCODE`,
      false,
    ),
    providerName: scalarString(
      object.INSTTNM,
      `${context}.INSTTNM`,
      false,
    ),
    keywords: scalarString(object.KEYWORD, `${context}.KEYWORD`, false),
    registeredAt: normalizeDate(
      scalarString(object.REGISTDT, `${context}.REGISTDT`, false),
    ),
    modifiedAt: normalizeDate(
      scalarString(object.UPDTDT, `${context}.UPDTDT`, false),
    ),
    downloadCount: nonnegativeInteger(
      object.DNCNT ?? 0,
      `${context}.DNCNT`,
    ),
    viewCount: nonnegativeInteger(
      object.VIEWCOUNT ?? 0,
      `${context}.VIEWCOUNT`,
    ),
    accessCodes: parseBusanTypeCodes(dataty),
    sourceSearchRowId,
    apiType: optionalString(object.APITYPE, `${context}.APITYPE`),
  };
}

export function parseBusanPagedCatalog(rawText: string): BusanCatalogPage {
  const root = requireObject(JSON.parse(rawText) as unknown, "paged response");
  const result = requireObject(root.result, "paged response.result");
  const rows = result.rows;
  if (!Array.isArray(rows)) {
    throw new Error("paged response.result.rows must be an array");
  }
  return {
    reportedTotal: nonnegativeInteger(
      result.total_count,
      "paged response.result.total_count",
    ),
    rows: rows.map((row, index) => {
      const wrapper = requireObject(row, `paged response row ${index + 1}`);
      return parseDatasetRow(
        wrapper.fields,
        `paged response row ${index + 1}.fields`,
      );
    }),
  };
}

export function parseBusanExportCatalog(rawText: string): BusanDatasetRow[] {
  const root = requireObject(JSON.parse(rawText) as unknown, "export response");
  if (!Array.isArray(root.result)) {
    throw new Error("export response.result must be an array");
  }
  return root.result.map((row, index) =>
    parseDatasetRow(row, `export response row ${index + 1}`),
  );
}

export function parseBusanManifestCounts(
  html: string,
): Record<BusanAccessCode, number> {
  const $ = load(html);
  const counts = new Map<BusanAccessCode, number>();
  $(".data-status li").each((_index, element) => {
    const label = $(element).find(".txt").first().text().trim().toLowerCase();
    const code = ACCESS_CODE_BY_LANDING_LABEL.get(label);
    if (code === undefined) return;
    const countText = $(element).find(".num").first().text().replace(/,/g, "").trim();
    if (!/^\d+$/.test(countText)) {
      throw new Error(`invalid landing count for ${label}: ${countText}`);
    }
    if (counts.has(code)) {
      throw new Error(`duplicate landing count for ${label}`);
    }
    counts.set(code, Number(countText));
  });
  const missing = ACCESS_CODES.filter((code) => !counts.has(code));
  if (missing.length > 0) {
    throw new Error(`landing page is missing access counts: ${missing.join(",")}`);
  }
  return Object.fromEntries(
    ACCESS_CODES.map((code) => [code, counts.get(code) as number]),
  ) as Record<BusanAccessCode, number>;
}

function accessCounts(
  rows: readonly BusanDatasetRow[],
): Record<BusanAccessCode, number> {
  const result = Object.fromEntries(
    ACCESS_CODES.map((code) => [code, 0]),
  ) as Record<BusanAccessCode, number>;
  for (const row of rows) {
    for (const code of row.accessCodes) result[code] += 1;
  }
  return result;
}

export function auditBusanCatalog(
  reportedTotal: number,
  pagedRows: readonly BusanDatasetRow[],
  exportRows: readonly BusanDatasetRow[],
  manifestCounts: Readonly<Record<BusanAccessCode, number>>,
): {
  pagedUniqueIds: number;
  exportUniqueIds: number;
  pagedDuplicateIds: string[];
  exportDuplicateIds: string[];
  pagedOnlyIds: string[];
  exportOnlyIds: string[];
  manifestMismatches: BusanAccessCode[];
  observedAccessCounts: Record<BusanAccessCode, number>;
  reconciled: boolean;
} {
  const duplicateIds = (rows: readonly BusanDatasetRow[]): string[] => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.publicDataPk)) duplicates.add(row.publicDataPk);
      seen.add(row.publicDataPk);
    }
    return [...duplicates].sort(compareStrings);
  };
  const pagedIds = new Set(pagedRows.map((row) => row.publicDataPk));
  const exportIds = new Set(exportRows.map((row) => row.publicDataPk));
  const pagedDuplicateIds = duplicateIds(pagedRows);
  const exportDuplicateIds = duplicateIds(exportRows);
  const pagedOnlyIds = [...pagedIds]
    .filter((id) => !exportIds.has(id))
    .sort(compareStrings);
  const exportOnlyIds = [...exportIds]
    .filter((id) => !pagedIds.has(id))
    .sort(compareStrings);
  const observedAccessCounts = accessCounts(exportRows);
  const manifestMismatches = ACCESS_CODES.filter(
    (code) => observedAccessCounts[code] !== manifestCounts[code],
  );
  const reconciled =
    pagedRows.length === reportedTotal &&
    exportRows.length === reportedTotal &&
    pagedIds.size === reportedTotal &&
    exportIds.size === reportedTotal &&
    pagedDuplicateIds.length === 0 &&
    exportDuplicateIds.length === 0 &&
    pagedOnlyIds.length === 0 &&
    exportOnlyIds.length === 0 &&
    manifestMismatches.length === 0;
  return {
    pagedUniqueIds: pagedIds.size,
    exportUniqueIds: exportIds.size,
    pagedDuplicateIds,
    exportDuplicateIds,
    pagedOnlyIds,
    exportOnlyIds,
    manifestMismatches,
    observedAccessCounts,
    reconciled,
  };
}

function parseOptionalInteger(
  name: string,
  value: string | undefined,
  minimum: number,
  maximum: number,
): number | null {
  if (value === undefined || value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(
      `${name} must be an integer from ${minimum} through ${maximum}: ${value}`,
    );
  }
  return parsed;
}

function parseInteger(
  name: string,
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(
      `${name} must be an integer from ${minimum} through ${maximum}: ${value}`,
    );
  }
  return parsed;
}

function readConfig(): CollectorConfig {
  const maxPages = parseOptionalInteger(
    "BUSAN_MAX_PAGES",
    process.env.BUSAN_MAX_PAGES,
    1,
    20_000,
  );
  const maxDatasets = parseOptionalInteger(
    "BUSAN_MAX_DATASETS",
    process.env.BUSAN_MAX_DATASETS,
    1,
    100_000,
  );
  const maxOpenApiDatasets = parseOptionalInteger(
    "BUSAN_MAX_OPENAPI_DATASETS",
    process.env.BUSAN_MAX_OPENAPI_DATASETS,
    1,
    10_000,
  );
  const serviceKey = process.env[SERVICE_KEY_ENV]?.trim() || null;
  return {
    epochId: process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18",
    pageSize: parseInteger(
      "BUSAN_PAGE_SIZE",
      process.env.BUSAN_PAGE_SIZE,
      1_000,
      12,
      5_000,
    ),
    maxPages,
    maxDatasets,
    maxOpenApiDatasets,
    concurrency: parseInteger(
      "BUSAN_CONCURRENCY",
      process.env.BUSAN_CONCURRENCY,
      8,
      1,
      24,
    ),
    requestDelayMs: parseInteger(
      "BUSAN_REQUEST_DELAY_MS",
      process.env.BUSAN_REQUEST_DELAY_MS,
      0,
      0,
      10_000,
    ),
    serviceKey,
    openApiSmokeLimit: parseInteger(
      "BUSAN_OPENAPI_SMOKE_LIMIT",
      process.env.BUSAN_OPENAPI_SMOKE_LIMIT,
      serviceKey === null ? 0 : 1,
      0,
      10_000,
    ),
    explicitCapConfigured:
      maxPages !== null ||
      maxDatasets !== null ||
      maxOpenApiDatasets !== null,
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

async function fetchText(
  url: string,
  init: RequestInit,
  requestDelayMs: number,
  attempts = 4,
): Promise<{ rawText: string; mimeType: string; status: number }> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (requestDelayMs > 0) await delay(requestDelayMs);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90_000);
    try {
      const response = await fetch(url, {
        ...init,
        signal: controller.signal,
        headers: {
          "user-agent":
            "korea-public-data-census/0.1 (+official-busan-catalog-audit)",
          ...(init.headers ?? {}),
        },
      });
      const rawText = await response.text();
      if (!response.ok) {
        throw new Error(`${url} returned HTTP ${response.status}: ${rawText.slice(0, 300)}`);
      }
      return {
        rawText,
        mimeType:
          response.headers.get("content-type") ?? "application/octet-stream",
        status: response.status,
      };
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await delay(400 * 2 ** (attempt - 1));
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError;
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const result = new Array<R>(values.length);
  let nextIndex = 0;
  async function runWorker(): Promise<void> {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) return;
      result[index] = await worker(values[index] as T, index);
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, Math.max(1, values.length)) },
      () => runWorker(),
    ),
  );
  return result;
}

function sanitizeRawText(rawText: string, serviceKey: string | null): string {
  let result = rawText
    .replace(/;jsessionid=[A-F0-9]+\.worker\d+/gi, "")
    .replace(
      /(\"requestParam(?:Key|Value)\"\s*:\s*)\"(?:[^\"\\]|\\.)*\"/gi,
      '$1"[REDACTED]"',
    )
    .replace(
      /([?&](?:serviceKey|ServiceKey|key)=)[^&#\s\"']+/gi,
      "$1[REDACTED]",
    );
  if (serviceKey !== null && serviceKey !== "") {
    result = result.replaceAll(serviceKey, "[REDACTED]");
    try {
      result = result.replaceAll(
        encodeURIComponent(serviceKey),
        "[REDACTED]",
      );
    } catch {
      // The literal replacement above is still applied.
    }
  }
  return result;
}

function sanitizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(?:servicekey|key)$/i.test(key)) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

function safeFilePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 100);
}

function detailUrl(datasetId: string): string {
  return `${BDIP_ORIGIN}/opendata/detail.do?publicdatapk=${encodeURIComponent(datasetId)}`;
}

function requestBody(
  pageSize: number,
  offset: number,
  dataType: BusanAccessCode | "" = "",
  searchSort = "updtDt",
  listOrder = "desc",
): Record<string, unknown> {
  return {
    searchSort,
    dataTy: dataType,
    brmnCd: "",
    insttCd: "",
    offset,
    pagelength: pageSize,
    listOrderCd: listOrder,
  };
}

function parseOpenApiMetadata(
  datasetId: string,
  rawText: string,
): BusanOpenApiOperation[] {
  const root = requireObject(
    JSON.parse(rawText) as unknown,
    `OpenAPI metadata ${datasetId}`,
  );
  if (!Array.isArray(root.opendata)) {
    throw new Error(`OpenAPI metadata ${datasetId}.opendata must be an array`);
  }
  return root.opendata.map((value, index) => {
    const context = `OpenAPI metadata ${datasetId} row ${index + 1}`;
    const object = requireObject(value, context);
    const operationSequence = optionalString(
      object.operationSeq,
      `${context}.operationSeq`,
    );
    const operationId = optionalString(object.id, `${context}.id`);
    const operationNameOfficial = optionalString(
      object.operationNm,
      `${context}.operationNm`,
    );
    const metadataTitle = optionalString(object.title, `${context}.title`);
    const listTitle = scalarString(
      object.listTitle,
      `${context}.listTitle`,
      false,
    );
    const operationName =
      operationNameOfficial ??
      metadataTitle ??
      (listTitle === "" ? `OpenAPI metadata row ${index + 1}` : listTitle);
    const operationNameSource =
      operationNameOfficial !== null
        ? "operationNm"
        : metadataTitle !== null
          ? "title"
          : listTitle !== ""
            ? "listTitle"
            : "synthetic";
    const operationUrl = optionalString(
      object.operationUrl,
      `${context}.operationUrl`,
    );
    const requestParameterNames = splitCommaValues(
      object.requestParamNmEn,
      `${context}.requestParamNmEn`,
    );
    const requestParameterDescriptions = splitCommaValues(
      object.requestParamNm,
      `${context}.requestParamNm`,
    );
    const authenticationRequired =
      requestParameterNames.some((name) => /^service\s*key$/i.test(name)) ||
      requestParameterDescriptions.some((description) =>
        /\uc778\uc99d\ud0a4|\uc11c\ube44\uc2a4\ud0a4/.test(description),
      );
    const fallbackKey = sha256(
      `${operationName}\0${operationUrl ?? ""}\0${index}`,
    ).slice(0, 20);
    return {
      datasetId,
      operationKey: operationSequence ?? operationId ?? fallbackKey,
      operationSequence,
      operationId,
      operationName,
      operationNameOfficial,
      operationNameSource,
      operationUrl,
      listTitle,
      dataFormat: optionalString(object.dataFormat, `${context}.dataFormat`),
      apiType: optionalString(object.apiType, `${context}.apiType`),
      organizationCode: optionalString(object.orgCd, `${context}.orgCd`),
      organizationName: optionalString(object.orgNm, `${context}.orgNm`),
      departmentName: optionalString(object.deptNm, `${context}.deptNm`),
      createdAt: normalizeDate(
        scalarString(object.createdAt, `${context}.createdAt`, false),
      ),
      modifiedAt: normalizeDate(
        scalarString(object.updatedAt, `${context}.updatedAt`, false),
      ),
      metadataUrl: optionalString(object.metaUrl, `${context}.metaUrl`),
      guideUrl: optionalString(object.guideUrl, `${context}.guideUrl`),
      linkUrl: optionalString(object.linkUrl, `${context}.linkUrl`),
      requestParameterNames,
      requestParameterDescriptions,
      responseParameterNames: splitCommaValues(
        object.responseParamNmEn,
        `${context}.responseParamNmEn`,
      ),
      responseParameterDescriptions: splitCommaValues(
        object.responseParamNm,
        `${context}.responseParamNm`,
      ),
      authenticationRequired,
      sourceIndex: index,
    };
  });
}

function buildDataGoAliasMap(
  database: ReturnType<typeof openInventoryDatabase>,
  candidateIds: ReadonlySet<string>,
): Map<string, DataGoAlias[]> {
  const rows = database
    .prepare(
      `SELECT source_id, external_id, record_type, landing_url
       FROM source_observation
       WHERE source_id IN ('data-go-kr-live-catalog', 'data-go-kr-monthly-list')
         AND external_id GLOB '[0-9]*'`,
    )
    .all() as unknown as DataGoAlias[];
  const result = new Map<string, DataGoAlias[]>();
  for (const row of rows) {
    if (!candidateIds.has(row.external_id)) continue;
    const aliases = result.get(row.external_id) ?? [];
    if (
      !aliases.some(
        (alias) =>
          alias.source_id === row.source_id &&
          alias.external_id === row.external_id &&
          alias.record_type === row.record_type,
      )
    ) {
      aliases.push(row);
      aliases.sort((left, right) =>
        `${left.source_id}:${left.record_type}:${left.external_id}`.localeCompare(
          `${right.source_id}:${right.record_type}:${right.external_id}`,
        ),
      );
    }
    result.set(row.external_id, aliases);
  }
  return result;
}

function dataGoAliasPayload(
  datasetId: string,
  aliases: readonly DataGoAlias[],
): Record<string, unknown> | null {
  if (!/^\d+$/.test(datasetId)) return null;
  return {
    public_data_id: datasetId,
    inferred_from_busan_publicdatapk: true,
    generic_catalog_url: `https://www.data.go.kr/data/${datasetId}/data.do`,
    exact_inventory_aliases: aliases,
  };
}

function buildRecords(
  rows: readonly BusanDatasetRow[],
  operations: readonly BusanOpenApiOperation[],
  aliasMap: ReadonlyMap<string, DataGoAlias[]>,
  manifestCounts: Readonly<Record<BusanAccessCode, number>>,
  serviceKeyAvailable: boolean,
  liveVerifiedOperationIds: ReadonlySet<string>,
): InventoryRecord[] {
  const operationsByDataset = new Map<string, BusanOpenApiOperation[]>();
  for (const operation of operations) {
    const values = operationsByDataset.get(operation.datasetId) ?? [];
    values.push(operation);
    operationsByDataset.set(operation.datasetId, values);
  }
  for (const values of operationsByDataset.values()) {
    values.sort((left, right) =>
      `${left.operationKey}:${left.operationName}`.localeCompare(
        `${right.operationKey}:${right.operationName}`,
      ),
    );
  }

  const records: InventoryRecord[] = [];
  for (const row of [...rows].sort((left, right) =>
    compareStrings(left.publicDataPk, right.publicDataPk),
  )) {
    const landingUrl = detailUrl(row.publicDataPk);
    const dataGoAlias = dataGoAliasPayload(
      row.publicDataPk,
      aliasMap.get(row.publicDataPk) ?? [],
    );
    const datasetOperations = operationsByDataset.get(row.publicDataPk) ?? [];
    const datasetExternalId = `dataset:${row.publicDataPk}`;
    records.push({
      externalId: datasetExternalId,
      recordType: "BUSAN_CATALOG_DATASET",
      title: row.title,
      description: row.description,
      classification: row.classificationName,
      providerCode: row.providerCode,
      providerName: row.providerName,
      landingUrl,
      sourceModifiedAt: row.modifiedAt,
      payload: {
        hierarchy_level: "DATASET",
        busan_publicdatapk: row.publicDataPk,
        // The search backend rewrites __rowid on each index refresh. It stays
        // in the compressed raw evidence, but is not an identity or payload
        // field; PUBLICDATAPK is the official stable source identifier.
        volatile_search_rowid_persisted: false,
        access_codes: row.accessCodes,
        access_types: row.accessCodes.map(
          (code) => BUSAN_ACCESS_TYPES[code].name,
        ),
        provider_code: row.providerCode,
        classification_code: row.classificationCode,
        keywords: row.keywords,
        registered_at: row.registeredAt,
        modified_at: row.modifiedAt,
        download_count: row.downloadCount,
        view_count: row.viewCount,
        portal_api_type: row.apiType,
        openapi_operation_external_ids: datasetOperations.map(
          (operation) =>
            `operation:${row.publicDataPk}:${operation.operationKey}`,
        ),
        data_go_kr_alias: dataGoAlias,
      },
      checklistStatus: "ACCESS_EVIDENCE_READY",
    });

    for (const code of row.accessCodes) {
      const type = BUSAN_ACCESS_TYPES[code].name;
      const authenticationRequired =
        code === "A" &&
        datasetOperations.some((operation) => operation.authenticationRequired);
      records.push({
        externalId: `access:${row.publicDataPk}:${code}`,
        recordType: "BUSAN_ACCESS_UNIT",
        title: `${row.title} (${type})`,
        description: row.description,
        classification: row.classificationName,
        providerCode: row.providerCode,
        providerName: row.providerName,
        landingUrl,
        sourceModifiedAt: row.modifiedAt,
        payload: {
          hierarchy_level: "ACCESS_UNIT",
          parent_dataset_external_id: datasetExternalId,
          busan_publicdatapk: row.publicDataPk,
          access_code: code,
          access_type: type,
          official_landing_reported_count: manifestCounts[code],
          authentication_required: authenticationRequired,
          authentication_environment_variable:
            authenticationRequired ? SERVICE_KEY_ENV : null,
          openapi_operation_external_ids:
            code === "A"
              ? datasetOperations.map(
                  (operation) =>
                    `operation:${row.publicDataPk}:${operation.operationKey}`,
                )
              : [],
          data_go_kr_alias: dataGoAlias,
        },
        checklistStatus:
          authenticationRequired && !serviceKeyAvailable
            ? "BLOCKED_AUTH"
            : "ACCESS_EVIDENCE_READY",
      });
    }
  }

  for (const operation of [...operations].sort((left, right) =>
    `${left.datasetId}:${left.operationKey}`.localeCompare(
      `${right.datasetId}:${right.operationKey}`,
    ),
  )) {
    const row = rows.find((candidate) => candidate.publicDataPk === operation.datasetId);
    if (row === undefined) continue;
    const externalId = `operation:${operation.datasetId}:${operation.operationKey}`;
    const liveVerified = liveVerifiedOperationIds.has(externalId);
    records.push({
      externalId,
      recordType: "BUSAN_OPENAPI_OPERATION",
      title: `${row.title} - ${operation.operationName}`,
      description: row.description,
      classification: row.classificationName,
      providerCode: operation.organizationCode ?? row.providerCode,
      providerName: operation.organizationName ?? row.providerName,
      landingUrl: detailUrl(operation.datasetId),
      sourceModifiedAt: operation.modifiedAt ?? row.modifiedAt,
      payload: {
        hierarchy_level: "OPENAPI_OPERATION",
        parent_dataset_external_id: `dataset:${operation.datasetId}`,
        parent_access_external_id: `access:${operation.datasetId}:A`,
        busan_publicdatapk: operation.datasetId,
        operation_key: operation.operationKey,
        operation_sequence: operation.operationSequence,
        operation_id: operation.operationId,
        operation_name: operation.operationName,
        operation_name_official: operation.operationNameOfficial,
        operation_name_source: operation.operationNameSource,
        operation_url: operation.operationUrl,
        effective_access_url: operation.operationUrl ?? operation.linkUrl,
        effective_access_kind:
          operation.operationUrl !== null
            ? "OPEN_API_CALL"
            : operation.linkUrl !== null
              ? "LINK"
              : "MISSING",
        list_title: operation.listTitle,
        data_format: operation.dataFormat,
        api_type: operation.apiType,
        organization_code: operation.organizationCode,
        organization_name: operation.organizationName,
        department_name: operation.departmentName,
        created_at: operation.createdAt,
        modified_at: operation.modifiedAt,
        metadata_url: operation.metadataUrl,
        guide_url: operation.guideUrl,
        link_url: operation.linkUrl,
        request_parameter_names: operation.requestParameterNames,
        request_parameter_descriptions: operation.requestParameterDescriptions,
        response_parameter_names: operation.responseParameterNames,
        response_parameter_descriptions: operation.responseParameterDescriptions,
        authentication_required: operation.authenticationRequired,
        authentication_environment_variable:
          operation.authenticationRequired ? SERVICE_KEY_ENV : null,
        data_go_kr_alias: dataGoAliasPayload(
          operation.datasetId,
          aliasMap.get(operation.datasetId) ?? [],
        ),
      },
      checklistStatus: liveVerified
        ? "LIVE_VERIFIED"
        : operation.authenticationRequired && !serviceKeyAvailable
          ? "BLOCKED_AUTH"
          : "ACCESS_EVIDENCE_READY",
    });
  }
  return records.sort((left, right) =>
    `${left.recordType}\0${left.externalId}`.localeCompare(
      `${right.recordType}\0${right.externalId}`,
    ),
  );
}

async function main(): Promise<void> {
  const config = readConfig();
  const runId = `${SOURCE_ID}-catalog-${
    config.serviceKey === null ? "auth-blocked" : "authenticated"
  }-${compactTimestamp()}`;
  const runDirectory = resolve(repositoryRoot, `inventory/raw/busan/${runId}`);
  const reportDirectory = resolve(repositoryRoot, "inventory/reports");
  const exportDirectory = resolve(repositoryRoot, "inventory/exports");
  mkdirSync(runDirectory, { recursive: true });
  mkdirSync(reportDirectory, { recursive: true });
  mkdirSync(exportDirectory, { recursive: true });

  const database = openInventoryDatabase();
  const startedAt = utcNow();
  database
    .prepare(
      `INSERT INTO source_registry (
        source_id, name, official_owner, base_url, authority_level,
        collector_type, enumeration_url, auth_env_var, review_state,
        enabled, discovered_from, notes, last_checked_at
      ) VALUES (?, '부산 Big-데이터웨이브', '부산광역시', ?, 'AGGREGATOR',
        'PAGE', ?, ?, 'OFFICIAL_URL_VERIFIED', 1,
        '부산 공식 데이터포털 화면·검색 API·목록 다운로드 API',
        'SHEET·CHART·MAP·FILE·LINK·OpenAPI와 화면에 별도 집계되는 SHP를 부산 원천 ID 단위로 열거한다.', ?)
      ON CONFLICT(source_id) DO UPDATE SET
        base_url = excluded.base_url,
        collector_type = excluded.collector_type,
        enumeration_url = excluded.enumeration_url,
        auth_env_var = excluded.auth_env_var,
        enabled = 1,
        discovered_from = excluded.discovered_from,
        notes = excluded.notes,
        last_checked_at = excluded.last_checked_at`,
    )
    .run(
      SOURCE_ID,
      BASE_URL,
      CATALOG_PAGE_URL,
      SERVICE_KEY_ENV,
      startedAt,
    );
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES (?, ?, ?, ?, 'busan-catalog-access-operation-crawler-v1',
        'busan-official-search-json-html-parser-v1', ?, 'RUNNING')`,
    )
    .run(
      runId,
      config.epochId,
      SOURCE_ID,
      config.explicitCapConfigured ? "REVIEW" : "FULL",
      startedAt,
    );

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
    filename: string,
    officialUrl: string,
    rawText: string,
    mimeType: string,
    rowCount: number | null,
  ): SavedArtifact {
    const sanitized = sanitizeRawText(rawText, config.serviceKey);
    const bytes = Buffer.from(sanitized, "utf8");
    const digest = sha256(bytes);
    const localFile = resolve(runDirectory, `${filename}.gz`);
    writeFileSync(localFile, gzipSync(bytes, { level: 9 }));
    const artifact: SavedArtifact = {
      officialUrl: sanitizeUrl(officialUrl),
      localPath: relative(repositoryRoot, localFile).replaceAll("\\", "/"),
      fetchedAt: utcNow(),
      mimeType,
      byteLength: bytes.length,
      sha256: digest,
      rowCount,
    };
    insertArtifact.run(
      sha256(`${SOURCE_ID}\0${runId}\0${artifact.localPath}\0${digest}`),
      runId,
      SOURCE_ID,
      artifact.officialUrl,
      artifact.localPath,
      artifact.fetchedAt,
      artifact.mimeType,
      artifact.byteLength,
      artifact.sha256,
      artifact.rowCount,
    );
    insertOccurrence.run(
      sha256(`${runId}\0${artifact.localPath}\0${digest}`),
      runId,
      SOURCE_ID,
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

  function persistRecords(
    records: readonly InventoryRecord[],
    enumerationComplete: boolean,
  ): PersistResult {
    const existingRows = database
      .prepare(
        `SELECT observation_id, external_id, record_type, payload_sha256
         FROM source_observation
         WHERE source_id = ? AND record_type IN (?, ?, ?)`,
      )
      .all(SOURCE_ID, ...RECORD_TYPES) as unknown as Array<{
      observation_id: string;
      external_id: string;
      record_type: string;
      payload_sha256: string;
    }>;
    const existingHashes = new Map(
      existingRows.map((row) => [
        `${row.record_type}\0${row.external_id}`,
        row.payload_sha256,
      ]),
    );
    const upsertObservation = database.prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name,
        landing_url, source_modified_at, payload_json, payload_sha256,
        active_in_source, first_seen_at, last_seen_at, first_run_id,
        last_run_id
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
    const upsertChecklist = database.prepare(
      `INSERT INTO mcp_checklist (
        observation_id, status, evidence_json, updated_at
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(observation_id) DO UPDATE SET
        status = CASE
          WHEN mcp_checklist.status IN (
            'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'BLOCKED_AUTH',
            'LIVE_VERIFIED', 'STALE'
          ) THEN excluded.status ELSE mcp_checklist.status END,
        evidence_json = CASE
          WHEN mcp_checklist.status IN (
            'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'BLOCKED_AUTH',
            'LIVE_VERIFIED', 'STALE'
          ) THEN excluded.evidence_json ELSE mcp_checklist.evidence_json END,
        updated_at = CASE
          WHEN mcp_checklist.status IN (
            'UNASSESSED', 'ACCESS_EVIDENCE_READY', 'BLOCKED_AUTH',
            'LIVE_VERIFIED', 'STALE'
          ) THEN excluded.updated_at ELSE mcp_checklist.updated_at END`,
    );
    const currentKeys = new Set<string>();
    let newCount = 0;
    let changedCount = 0;
    const now = utcNow();
    database.exec("BEGIN IMMEDIATE");
    try {
      for (const record of records) {
        const key = `${record.recordType}\0${record.externalId}`;
        currentKeys.add(key);
        const payloadJson = canonicalJson(record.payload);
        const payloadHash = sha256(payloadJson);
        const previousHash = existingHashes.get(key);
        if (previousHash === undefined) newCount += 1;
        else if (previousHash !== payloadHash) changedCount += 1;
        const observationId = sha256(
          `${SOURCE_ID}\0${record.recordType}\0${record.externalId}`,
        );
        upsertObservation.run(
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
        upsertChecklist.run(
          observationId,
          record.checklistStatus,
          JSON.stringify([
            {
              kind: "BUSAN_OFFICIAL_CATALOG_CENSUS",
              run_id: runId,
              catalog_enumeration_complete: enumerationComplete,
              credential_environment_variable:
                record.checklistStatus === "BLOCKED_AUTH"
                  ? SERVICE_KEY_ENV
                  : null,
              credential_persisted: false,
            },
          ]),
          now,
        );
      }
      if (enumerationComplete) {
        database
          .prepare(
            `UPDATE source_observation
             SET active_in_source = 0
             WHERE source_id = ? AND record_type IN (?, ?, ?)
               AND observation_id NOT IN (
                 SELECT observation_id FROM source_snapshot_member
                 WHERE run_id = ?
               )`,
          )
          .run(SOURCE_ID, ...RECORD_TYPES, runId);
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    const missingCount = enumerationComplete
      ? existingRows.filter(
          (row) =>
            !currentKeys.has(`${row.record_type}\0${row.external_id}`),
        ).length
      : 0;
    return { newCount, changedCount, missingCount };
  }

  async function verifyOperation(
    operation: BusanOpenApiOperation,
    ordinal: number,
  ): Promise<LiveVerification> {
    const externalId = `operation:${operation.datasetId}:${operation.operationKey}`;
    if (operation.operationUrl === null) {
      return {
        operationExternalId: externalId,
        status: "INVALID_OPERATION_URL",
        httpStatus: null,
        artifact: null,
        note: "Official metadata has no operationUrl.",
      };
    }
    let url: URL;
    try {
      url = new URL(operation.operationUrl);
    } catch {
      return {
        operationExternalId: externalId,
        status: "INVALID_OPERATION_URL",
        httpStatus: null,
        artifact: null,
        note: "Official operationUrl is not an absolute URL.",
      };
    }
    const serviceKeyName =
      operation.requestParameterNames.find((name) => /^service\s*key$/i.test(name)) ??
      "serviceKey";
    url.searchParams.set(serviceKeyName, config.serviceKey as string);
    const genericParameters: Record<string, string> = {
      pageNo: "1",
      numOfRows: "1",
      pageIndex: "1",
      pageSize: "1",
      resultType: "json",
      type: "json",
    };
    for (const [key, value] of Object.entries(genericParameters)) {
      if (operation.requestParameterNames.some((name) => name === key)) {
        url.searchParams.set(key, value);
      }
    }
    const response = await fetch(url, {
      headers: {
        "user-agent":
          "korea-public-data-census/0.1 (+credential-redacted-live-smoke)",
      },
    });
    const rawText = await response.text();
    const artifact = saveArtifact(
      `live-${String(ordinal + 1).padStart(4, "0")}-${safeFilePart(operation.datasetId)}-${safeFilePart(operation.operationKey)}.txt`,
      url.toString(),
      rawText,
      response.headers.get("content-type") ?? "text/plain; charset=utf-8",
      null,
    );
    const authRejected =
      /SERVICE_ACCESS_DENIED|SERVICE_KEY_IS_NOT_REGISTERED|DEADLINE_HAS_EXPIRED|UNREGISTERED_IP|UNSIGNED_CALL|(?:resultCode|returnReasonCode)[\"'<>:\s]*2[013]|(?:resultCode|returnReasonCode)[\"'<>:\s]*3[0-3]/i.test(
        rawText,
      );
    const success =
      /NORMAL_(?:SERVICE|CODE)|(?:resultCode|returnReasonCode)[\"'<>:\s]*0{1,2}(?:[^0-9]|$)|\"code\"\s*:\s*\"INFO-000\"/i.test(
        rawText,
      );
    return {
      operationExternalId: externalId,
      status: !response.ok
        ? "HTTP_ERROR"
        : authRejected
          ? "AUTH_REJECTED"
          : success
            ? "LIVE_VERIFIED"
            : "REACHABLE_BUT_NOT_DATA_VERIFIED",
      httpStatus: response.status,
      artifact,
      note: success
        ? "Official endpoint returned a recognized success code."
        : "Endpoint was reached, but a recognized successful data envelope was not proven.",
    };
  }

  try {
    const landingResponse = await fetchText(
      LANDING_URL,
      {},
      config.requestDelayMs,
    );
    const manifestCounts = parseBusanManifestCounts(landingResponse.rawText);
    const landingArtifact = saveArtifact(
      "landing.html",
      LANDING_URL,
      landingResponse.rawText,
      landingResponse.mimeType,
      ACCESS_CODES.length,
    );
    const introductionResponse = await fetchText(
      INTRODUCTION_URL,
      {},
      config.requestDelayMs,
    );
    const introductionArtifact = saveArtifact(
      "introduction.html",
      INTRODUCTION_URL,
      introductionResponse.rawText,
      introductionResponse.mimeType,
      null,
    );
    const openApiGuideResponse = await fetchText(
      OPEN_API_GUIDE_URL,
      {},
      config.requestDelayMs,
    );
    const openApiGuideArtifact = saveArtifact(
      "openapi-guide.html",
      OPEN_API_GUIDE_URL,
      openApiGuideResponse.rawText,
      openApiGuideResponse.mimeType,
      null,
    );
    const catalogPageResponse = await fetchText(
      CATALOG_PAGE_URL,
      {},
      config.requestDelayMs,
    );
    const catalogContractPresent =
      catalogPageResponse.rawText.includes("/bdip/srh/getPublicDataListSearch.do") &&
      catalogPageResponse.rawText.includes("/bdip/srh/getListSearch.do") &&
      catalogPageResponse.rawText.includes("const pagelength = 12");
    if (!catalogContractPresent) {
      throw new Error("official catalog page no longer exposes the audited list endpoints");
    }
    const catalogPageArtifact = saveArtifact(
      "catalog-page.html",
      CATALOG_PAGE_URL,
      catalogPageResponse.rawText,
      catalogPageResponse.mimeType,
      null,
    );

    async function fetchCatalogPage(
      page: number,
      dataType: BusanAccessCode | "" = "",
      searchSort = "updtDt",
      listOrder = "desc",
    ): Promise<{
      parsed: BusanCatalogPage;
      audit: PageAudit;
    }> {
      const offset = (page - 1) * config.pageSize;
      const body = JSON.stringify(
        requestBody(
          config.pageSize,
          offset,
          dataType,
          searchSort,
          listOrder,
        ),
      );
      const response = await fetchText(
        PAGED_CATALOG_URL,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        },
        config.requestDelayMs,
      );
      const parsed = parseBusanPagedCatalog(response.rawText);
      const branch = dataType === "" ? "all" : dataType.toLowerCase();
      const sortLabel = safeFilePart(`${searchSort}-${listOrder}`);
      const artifact = saveArtifact(
        `catalog-${branch}-${sortLabel}-page-${String(page).padStart(5, "0")}-offset-${String(offset).padStart(7, "0")}.json`,
        `${PAGED_CATALOG_URL}?dataTy=${dataType}&searchSort=${searchSort}&listOrderCd=${listOrder}&offset=${offset}&pagelength=${config.pageSize}`,
        response.rawText,
        response.mimeType,
        parsed.rows.length,
      );
      return {
        parsed,
        audit: {
          page,
          offset,
          pageSize: config.pageSize,
          reportedTotal: parsed.reportedTotal,
          returnedRows: parsed.rows.length,
          artifactSha256: artifact.sha256,
          artifactPath: artifact.localPath,
        },
      };
    }

    const firstPage = await fetchCatalogPage(1);
    const expectedPages = Math.max(
      1,
      Math.ceil(firstPage.parsed.reportedTotal / config.pageSize),
    );
    const requestedPages = Math.min(
      expectedPages,
      config.maxPages ?? expectedPages,
    );
    const remainingPages = Array.from(
      { length: Math.max(0, requestedPages - 1) },
      (_value, index) => index + 2,
    );
    const remainingPageResults = await mapConcurrent(
      remainingPages,
      Math.min(config.concurrency, 3),
      async (page) => {
        const result = await fetchCatalogPage(page);
        console.error(
          `Busan catalog pages: ${page}/${requestedPages}, rows=${result.parsed.rows.length}`,
        );
        return result;
      },
    );
    const pages = [firstPage, ...remainingPageResults].sort(
      (left, right) => left.audit.page - right.audit.page,
    );
    const pagedRowsAll = pages.flatMap((page) => page.parsed.rows);
    const totalsConsistent = pages.every(
      (page) => page.parsed.reportedTotal === firstPage.parsed.reportedTotal,
    );

    // The unfiltered search backend exposes total_count=12,392 but its result
    // window repeats after 10,000. Traverse the seven official UI filters as
    // independently bounded branches (largest: LINK=9,366), then union their
    // IDs. This keeps pagination as an independent census rather than trusting
    // the all-row download alone.
    const partitionBranches = await mapConcurrent(
      ACCESS_CODES,
      Math.min(config.concurrency, 2),
      async (code) => {
        const sortPasses = [
          { searchSort: "updtDt", listOrder: "desc" },
          { searchSort: "title", listOrder: "asc" },
          { searchSort: "registdt", listOrder: "asc" },
          { searchSort: "viewCnt", listOrder: "asc" },
          { searchSort: "dnCnt", listOrder: "asc" },
        ];
        const rowsById = new Map<string, BusanDatasetRow>();
        const passAudits: Array<{
          searchSort: string;
          listOrder: string;
          reportedTotal: number;
          expectedPages: number;
          requestedPages: number;
          fetchedRows: number;
          uniqueRowsInPass: number;
          cumulativeUniqueRows: number;
          totalsConsistent: boolean;
          membershipValid: boolean;
          pageAudits: PageAudit[];
        }> = [];
        let branchReportedTotal: number | null = null;
        let branchExpectedPages = 0;
        let branchRequestedPages = 0;
        let allTotalsConsistent = true;
        let allMembershipValid = true;
        for (const sortPass of sortPasses) {
          const first = await fetchCatalogPage(
            1,
            code,
            sortPass.searchSort,
            sortPass.listOrder,
          );
          branchReportedTotal ??= first.parsed.reportedTotal;
          branchExpectedPages = Math.max(
            1,
            Math.ceil(first.parsed.reportedTotal / config.pageSize),
          );
          branchRequestedPages = Math.min(
            branchExpectedPages,
            config.maxPages ?? branchExpectedPages,
          );
          const restNumbers = Array.from(
            { length: Math.max(0, branchRequestedPages - 1) },
            (_value, index) => index + 2,
          );
          const rest = await mapConcurrent(
            restNumbers,
            Math.min(config.concurrency, 3),
            (page) =>
              fetchCatalogPage(
                page,
                code,
                sortPass.searchSort,
                sortPass.listOrder,
              ),
          );
          const branchPages = [first, ...rest].sort(
            (left, right) => left.audit.page - right.audit.page,
          );
          const passRows = branchPages.flatMap((page) => page.parsed.rows);
          const passIds = new Set(passRows.map((row) => row.publicDataPk));
          const passTotalsConsistent = branchPages.every(
            (page) =>
              page.parsed.reportedTotal === first.parsed.reportedTotal &&
              page.parsed.reportedTotal === branchReportedTotal,
          );
          const passMembershipValid = passRows.every((row) =>
            row.accessCodes.includes(code),
          );
          allTotalsConsistent &&= passTotalsConsistent;
          allMembershipValid &&= passMembershipValid;
          for (const row of passRows) {
            if (!rowsById.has(row.publicDataPk)) {
              rowsById.set(row.publicDataPk, row);
            }
          }
          passAudits.push({
            searchSort: sortPass.searchSort,
            listOrder: sortPass.listOrder,
            reportedTotal: first.parsed.reportedTotal,
            expectedPages: branchExpectedPages,
            requestedPages: branchRequestedPages,
            fetchedRows: passRows.length,
            uniqueRowsInPass: passIds.size,
            cumulativeUniqueRows: rowsById.size,
            totalsConsistent: passTotalsConsistent,
            membershipValid: passMembershipValid,
            pageAudits: branchPages.map((page) => page.audit),
          });
          if (rowsById.size === branchReportedTotal) break;
        }
        const branchRows = [...rowsById.values()].sort((left, right) =>
          compareStrings(left.publicDataPk, right.publicDataPk),
        );
        const complete =
          branchRequestedPages === branchExpectedPages &&
          branchReportedTotal === manifestCounts[code] &&
          allTotalsConsistent &&
          branchRows.length === branchReportedTotal &&
          allMembershipValid;
        console.error(
          `Busan catalog partition ${code}: total=${branchReportedTotal}, unique=${branchRows.length}, passes=${passAudits.length}, complete=${complete}`,
        );
        return {
          code,
          reportedTotal: branchReportedTotal ?? 0,
          expectedPages: branchExpectedPages,
          requestedPages: branchRequestedPages,
          rows: branchRows,
          fetchedRows: passAudits.reduce(
            (sum, pass) => sum + pass.fetchedRows,
            0,
          ),
          uniqueIds: branchRows.length,
          totalsConsistent: allTotalsConsistent,
          membershipValid: allMembershipValid,
          complete,
          passes: passAudits.map((pass) => ({
            searchSort: pass.searchSort,
            listOrder: pass.listOrder,
            reportedTotal: pass.reportedTotal,
            expectedPages: pass.expectedPages,
            requestedPages: pass.requestedPages,
            fetchedRows: pass.fetchedRows,
            uniqueRowsInPass: pass.uniqueRowsInPass,
            cumulativeUniqueRows: pass.cumulativeUniqueRows,
            totalsConsistent: pass.totalsConsistent,
            membershipValid: pass.membershipValid,
          })),
          pageAudits: passAudits.flatMap((pass) => pass.pageAudits),
        };
      },
    );
    const partitionRows = partitionBranches.flatMap((branch) => branch.rows);
    const partitionRowsById = new Map<string, BusanDatasetRow>();
    for (const row of partitionRows) {
      if (!partitionRowsById.has(row.publicDataPk)) {
        partitionRowsById.set(row.publicDataPk, row);
      }
    }
    const partitionUniqueRows = [...partitionRowsById.values()].sort(
      (left, right) => compareStrings(left.publicDataPk, right.publicDataPk),
    );
    const partitionEnumerationComplete = partitionBranches.every(
      (branch) => branch.complete,
    );

    const exportBody = JSON.stringify(requestBody(-1, 0));
    const exportResponse = await fetchText(
      EXPORT_CATALOG_URL,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: exportBody,
      },
      config.requestDelayMs,
    );
    const exportRowsAll = parseBusanExportCatalog(exportResponse.rawText);
    const exportArtifact = saveArtifact(
      "catalog-export-all.json",
      `${EXPORT_CATALOG_URL}?offset=0&pagelength=-1`,
      exportResponse.rawText,
      exportResponse.mimeType,
      exportRowsAll.length,
    );

    const catalogRows = exportRowsAll.slice(
      0,
      config.maxDatasets ?? exportRowsAll.length,
    );
    const selectedIds = new Set(catalogRows.map((row) => row.publicDataPk));
    const pagedRows = partitionUniqueRows.filter((row) =>
      selectedIds.has(row.publicDataPk),
    );
    const unrestricted =
      !config.explicitCapConfigured &&
      requestedPages === expectedPages &&
      partitionEnumerationComplete;
    const globalPaginationAudit = auditBusanCatalog(
      firstPage.parsed.reportedTotal,
      pagedRowsAll,
      exportRowsAll,
      manifestCounts,
    );
    const catalogAudit = auditBusanCatalog(
      firstPage.parsed.reportedTotal,
      partitionUniqueRows,
      exportRowsAll,
      manifestCounts,
    );
    const catalogEnumerationComplete =
      unrestricted &&
      totalsConsistent &&
      partitionEnumerationComplete &&
      catalogAudit.reconciled;

    const openApiDatasets = catalogRows.filter((row) =>
      row.accessCodes.includes("A"),
    );
    const selectedOpenApiDatasets = openApiDatasets.slice(
      0,
      config.maxOpenApiDatasets ?? openApiDatasets.length,
    );
    const metadataResults = await mapConcurrent(
      selectedOpenApiDatasets,
      config.concurrency,
      async (dataset, index): Promise<OpenApiMetadataResult> => {
        const body = JSON.stringify({ publicdatapk: dataset.publicDataPk });
        const response = await fetchText(
          OPEN_DATA_METADATA_URL,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          },
          config.requestDelayMs,
        );
        const operations = parseOpenApiMetadata(
          dataset.publicDataPk,
          response.rawText,
        );
        const artifact = saveArtifact(
          `openapi-${String(index + 1).padStart(4, "0")}-${safeFilePart(dataset.publicDataPk)}.json`,
          `${OPEN_DATA_METADATA_URL}?publicdatapk=${encodeURIComponent(dataset.publicDataPk)}`,
          response.rawText,
          response.mimeType,
          operations.length,
        );
        if ((index + 1) % 50 === 0 || index + 1 === selectedOpenApiDatasets.length) {
          console.error(
            `Busan OpenAPI metadata: ${index + 1}/${selectedOpenApiDatasets.length}, operations=${operations.length}`,
          );
        }
        return { datasetId: dataset.publicDataPk, operations, artifact };
      },
    );
    const operations = metadataResults.flatMap((result) => result.operations);
    const emptyOpenApiMetadataDatasetIds = metadataResults
      .filter((result) => result.operations.length === 0)
      .map((result) => result.datasetId)
      .sort(compareStrings);
    const openApiMetadataComplete =
      selectedOpenApiDatasets.length === openApiDatasets.length &&
      emptyOpenApiMetadataDatasetIds.length === 0;
    const authenticationRequiredOperations = operations.filter(
      (operation) => operation.authenticationRequired,
    );
    const keylessOperations = operations.filter(
      (operation) => !operation.authenticationRequired,
    );
    const linkBackedOperations = operations.filter(
      (operation) =>
        operation.operationUrl === null && operation.linkUrl !== null,
    );
    const invalidEffectiveAccessUrls = operations.filter((operation) => {
      const effectiveUrl = operation.operationUrl ?? operation.linkUrl;
      if (effectiveUrl === null) return true;
      try {
        new URL(effectiveUrl);
        return false;
      } catch {
        return true;
      }
    });

    const smokeCandidates =
      config.serviceKey === null
        ? []
        : authenticationRequiredOperations
            .filter((operation) => operation.operationUrl !== null)
            .slice(0, config.openApiSmokeLimit);
    const liveVerifications = await mapConcurrent(
      smokeCandidates,
      Math.min(config.concurrency, 3),
      verifyOperation,
    );
    const liveVerifiedOperationIds = new Set(
      liveVerifications
        .filter((verification) => verification.status === "LIVE_VERIFIED")
        .map((verification) => verification.operationExternalId),
    );
    const authenticatedCoverageComplete =
      authenticationRequiredOperations.length === 0 ||
      (config.serviceKey !== null &&
        liveVerifiedOperationIds.size === authenticationRequiredOperations.length);
    const enumerationComplete =
      catalogEnumerationComplete && openApiMetadataComplete;
    const complete = enumerationComplete && authenticatedCoverageComplete;
    const status = complete ? "COMPLETE" : "PARTIAL";
    const partialReasons = [
      config.explicitCapConfigured ? "TEST_LIMIT_CONFIGURED" : null,
      requestedPages < expectedPages ? "PAGED_CATALOG_CAP_REACHED" : null,
      !totalsConsistent ? "PAGED_REPORTED_TOTAL_CHANGED" : null,
      !catalogAudit.reconciled ? "CATALOG_RECONCILIATION_FAILED" : null,
      !openApiMetadataComplete ? "OPENAPI_METADATA_ENUMERATION_INCOMPLETE" : null,
      config.serviceKey === null && authenticationRequiredOperations.length > 0
        ? "BLOCKED_AUTH_DATA_GO_KR_SERVICE_KEY"
        : null,
      config.serviceKey !== null && !authenticatedCoverageComplete
        ? "OPENAPI_LIVE_VERIFICATION_INCOMPLETE"
        : null,
    ].filter((value): value is string => value !== null);

    const candidateAliasIds = new Set(
      catalogRows
        .map((row) => row.publicDataPk)
        .filter((id) => /^\d+$/.test(id)),
    );
    const aliasMap = buildDataGoAliasMap(database, candidateAliasIds);
    const records = buildRecords(
      catalogRows,
      operations,
      aliasMap,
      manifestCounts,
      config.serviceKey !== null,
      liveVerifiedOperationIds,
    );
    const persisted = persistRecords(records, enumerationComplete);

    const exportPayload = {
      source_id: SOURCE_ID,
      catalog_dataset_count: catalogRows.length,
      access_unit_count: catalogRows.reduce(
        (sum, row) => sum + row.accessCodes.length,
        0,
      ),
      openapi_operation_count: operations.length,
      records: records.map((record) => ({
        external_id: record.externalId,
        record_type: record.recordType,
        title: record.title,
        landing_url: record.landingUrl,
        payload: record.payload,
        checklist_status: record.checklistStatus,
      })),
    };
    const stableExportPath = resolve(
      exportDirectory,
      "busan-data-access-units.json.gz",
    );
    writeFileSync(
      stableExportPath,
      gzipSync(Buffer.from(`${canonicalJson(exportPayload)}\n`, "utf8"), {
        level: 9,
      }),
    );

    const artifactAggregateHash = sha256(
      [...artifactHashes].sort(compareStrings).join("\n"),
    );
    const recordTypeCounts = Object.fromEntries(
      RECORD_TYPES.map((recordType) => [
        recordType,
        records.filter((record) => record.recordType === recordType).length,
      ]),
    );
    const accessUnitCount = catalogRows.reduce(
      (sum, row) => sum + row.accessCodes.length,
      0,
    );
    const checklistStatusCounts = Object.fromEntries(
      ["ACCESS_EVIDENCE_READY", "BLOCKED_AUTH", "LIVE_VERIFIED"].map(
        (checklistStatus) => [
          checklistStatus,
          records.filter(
            (record) => record.checklistStatus === checklistStatus,
          ).length,
        ],
      ),
    );
    const notes = {
      official_urls: {
        landing: LANDING_URL,
        introduction: INTRODUCTION_URL,
        openapi_guide: OPEN_API_GUIDE_URL,
        catalog_page: CATALOG_PAGE_URL,
        paged_catalog: PAGED_CATALOG_URL,
        export_catalog: EXPORT_CATALOG_URL,
        openapi_metadata: OPEN_DATA_METADATA_URL,
      },
      credential: {
        environment_variable: SERVICE_KEY_ENV,
        available: config.serviceKey !== null,
        persisted: false,
      },
      catalog_enumeration_complete: catalogEnumerationComplete,
      openapi_metadata_enumeration_complete: openApiMetadataComplete,
      authenticated_live_verification_complete: authenticatedCoverageComplete,
      enumeration_complete_despite_auth: enumerationComplete,
      partial_reasons: partialReasons,
      configured_caps: {
        max_pages: config.maxPages,
        max_datasets: config.maxDatasets,
        max_openapi_datasets: config.maxOpenApiDatasets,
        explicit_cap_configured: config.explicitCapConfigured,
      },
      pagination: {
        page_size: config.pageSize,
        expected_pages: expectedPages,
        requested_pages: requestedPages,
        reported_total: firstPage.parsed.reportedTotal,
        fetched_rows: pagedRowsAll.length,
        unique_rows: globalPaginationAudit.pagedUniqueIds,
        selected_rows: pagedRows.length,
        totals_consistent: totalsConsistent,
        result_window_limit_detected:
          globalPaginationAudit.pagedUniqueIds === 10_000 &&
          firstPage.parsed.reportedTotal > 10_000,
        global_audit: {
          paged_unique_ids: globalPaginationAudit.pagedUniqueIds,
          duplicate_id_count: globalPaginationAudit.pagedDuplicateIds.length,
          paged_only_id_count: globalPaginationAudit.pagedOnlyIds.length,
          export_only_id_count: globalPaginationAudit.exportOnlyIds.length,
          duplicate_id_sample: globalPaginationAudit.pagedDuplicateIds.slice(
            0,
            20,
          ),
          export_only_id_sample: globalPaginationAudit.exportOnlyIds.slice(
            0,
            20,
          ),
        },
      },
      partitioned_pagination: {
        complete: partitionEnumerationComplete,
        fetched_memberships: partitionRows.length,
        unique_dataset_ids: partitionUniqueRows.length,
        branches: partitionBranches.map((branch) => ({
          code: branch.code,
          access_type: BUSAN_ACCESS_TYPES[branch.code].name,
          reported_total: branch.reportedTotal,
          expected_pages: branch.expectedPages,
          requested_pages: branch.requestedPages,
          fetched_rows: branch.fetchedRows,
          unique_ids: branch.uniqueIds,
          totals_consistent: branch.totalsConsistent,
          membership_valid: branch.membershipValid,
          complete: branch.complete,
          passes: branch.passes,
        })),
      },
      export_catalog: {
        parsed_rows: exportRowsAll.length,
        selected_rows: catalogRows.length,
        artifact_sha256: exportArtifact.sha256,
      },
      catalog_audit: catalogAudit,
      landing_manifest_counts: manifestCounts,
      official_landing_access_total: Object.values(manifestCounts).reduce(
        (sum, value) => sum + value,
        0,
      ),
      selected_access_unit_count: accessUnitCount,
      openapi: {
        dataset_count: openApiDatasets.length,
        metadata_dataset_count: metadataResults.length,
        operation_count: operations.length,
        authentication_required_operation_count:
          authenticationRequiredOperations.length,
        keyless_operation_count: keylessOperations.length,
        link_backed_operation_count: linkBackedOperations.length,
        invalid_effective_access_url_count: invalidEffectiveAccessUrls.length,
        invalid_effective_access_url_external_ids: invalidEffectiveAccessUrls.map(
          (operation) =>
            `operation:${operation.datasetId}:${operation.operationKey}`,
        ),
        empty_metadata_dataset_ids: emptyOpenApiMetadataDatasetIds,
        live_smoke_limit: config.openApiSmokeLimit,
        live_verifications: liveVerifications.map((verification) => ({
          operation_external_id: verification.operationExternalId,
          status: verification.status,
          http_status: verification.httpStatus,
          artifact_sha256: verification.artifact?.sha256 ?? null,
          note: verification.note,
        })),
      },
      aliases: {
        numeric_busan_ids_preserved_as_data_go_kr_aliases:
          candidateAliasIds.size,
        numeric_ids_with_exact_inventory_alias: aliasMap.size,
        busan_primary_ids_always_preserved: true,
        cross_source_rows_merged_or_deleted: false,
      },
      record_type_counts: recordTypeCounts,
      checklist_status_counts: checklistStatusCounts,
      raw_artifact_count: artifactHashes.length,
      raw_artifact_aggregate_sha256: artifactAggregateHash,
      stable_export_path: relative(repositoryRoot, stableExportPath).replaceAll(
        "\\",
        "/",
      ),
      evidence_artifacts: {
        landing: landingArtifact.localPath,
        introduction: introductionArtifact.localPath,
        openapi_guide: openApiGuideArtifact.localPath,
        catalog_page: catalogPageArtifact.localPath,
      },
    };

    database
      .prepare(
        `UPDATE crawl_run
         SET status = ?, finished_at = ?, reported_total = ?,
             fetched_count = ?, unique_count = ?, new_count = ?,
             changed_count = ?, missing_count = ?, fatal_error_count = 0,
             artifact_sha256 = ?, notes = ?
         WHERE run_id = ?`,
      )
      .run(
        status,
        utcNow(),
        firstPage.parsed.reportedTotal,
        pagedRowsAll.length +
          partitionBranches.reduce(
            (sum, branch) => sum + branch.fetchedRows,
            0,
          ) +
          exportRowsAll.length +
          operations.length,
        records.length,
        persisted.newCount,
        persisted.changedCount,
        persisted.missingCount,
        artifactAggregateHash,
        canonicalJson(notes),
        runId,
      );
    database
      .prepare(
        `UPDATE source_registry
         SET review_state = CASE
               WHEN ? = 1 THEN 'ENUMERATION_VERIFIED'
               WHEN review_state = 'CANDIDATE' THEN 'OFFICIAL_URL_VERIFIED'
               ELSE review_state
             END,
             enumeration_url = ?, auth_env_var = ?, last_checked_at = ?
         WHERE source_id = ?`,
      )
      .run(
        catalogEnumerationComplete ? 1 : 0,
        CATALOG_PAGE_URL,
        SERVICE_KEY_ENV,
        utcNow(),
        SOURCE_ID,
      );

    if (unrestricted) {
      const reconciliationMetrics: Array<{
        name: string;
        reported: number;
        observed: number;
        reason: string;
      }> = [
        {
          name: "catalog_dataset_total",
          reported: firstPage.parsed.reportedTotal,
          observed: catalogAudit.exportUniqueIds,
          reason: "Paged search total_count versus the unique IDs in the official all-row export.",
        },
        ...ACCESS_CODES.map((code) => ({
          name: `access_${BUSAN_ACCESS_TYPES[code].name.toLowerCase()}_total`,
          reported: manifestCounts[code],
          observed: catalogAudit.observedAccessCounts[code],
          reason: `Landing-page ${BUSAN_ACCESS_TYPES[code].landingLabel} counter versus DATATY membership in the official all-row export.`,
        })),
      ];
      const upsertReconciliation = database.prepare(
        `INSERT INTO count_reconciliation (
          reconciliation_id, epoch_id, source_id, metric_name,
          reported_value, observed_value, delta, status,
          consecutive_identical_full_runs, reason, evidence_json,
          first_run_id, last_run_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(epoch_id, source_id, metric_name) DO UPDATE SET
          reported_value = excluded.reported_value,
          observed_value = excluded.observed_value,
          delta = excluded.delta,
          status = excluded.status,
          consecutive_identical_full_runs = CASE
            WHEN count_reconciliation.reported_value = excluded.reported_value
             AND count_reconciliation.observed_value = excluded.observed_value
            THEN count_reconciliation.consecutive_identical_full_runs + 1
            ELSE 1 END,
          reason = excluded.reason,
          evidence_json = excluded.evidence_json,
          last_run_id = excluded.last_run_id,
          updated_at = excluded.updated_at`,
      );
      for (const metric of reconciliationMetrics) {
        const now = utcNow();
        const deltaValue = metric.observed - metric.reported;
        upsertReconciliation.run(
          sha256(`${config.epochId}\0${SOURCE_ID}\0${metric.name}`),
          config.epochId,
          SOURCE_ID,
          metric.name,
          metric.reported,
          metric.observed,
          deltaValue,
          deltaValue === 0 ? "RESOLVED" : "OPEN",
          metric.reason,
          JSON.stringify({
            run_id: runId,
            landing_artifact_sha256: landingArtifact.sha256,
            paged_artifact_sha256: pages[0]?.audit.artifactSha256 ?? null,
            export_artifact_sha256: exportArtifact.sha256,
          }),
          runId,
          runId,
          now,
          now,
        );
      }
    }

    const report = {
      run_id: runId,
      epoch_id: config.epochId,
      source_id: SOURCE_ID,
      status,
      ...notes,
      new_count: persisted.newCount,
      changed_count: persisted.changedCount,
      missing_count: persisted.missingCount,
      page_audits: pages.map((page) => page.audit),
      partition_page_audits: partitionBranches.map((branch) => ({
        code: branch.code,
        pages: branch.pageAudits,
      })),
    };
    const reportPath = resolve(reportDirectory, `${runId}.json`);
    writeFileSync(
      reportPath,
      `${JSON.stringify(canonicalizeBusanPayload(report), null, 2)}\n`,
      "utf8",
    );
    console.log(
      JSON.stringify(
        {
          run_id: runId,
          status,
          catalog_enumeration_complete: catalogEnumerationComplete,
          openapi_metadata_enumeration_complete: openApiMetadataComplete,
          authenticated_live_verification_complete:
            authenticatedCoverageComplete,
          reported_datasets: firstPage.parsed.reportedTotal,
          unique_datasets: catalogAudit.exportUniqueIds,
          access_units: accessUnitCount,
          openapi_operations: operations.length,
          blocked_auth_operations:
            config.serviceKey === null
              ? authenticationRequiredOperations.length
              : 0,
          observations: records.length,
          new_count: persisted.newCount,
          changed_count: persisted.changedCount,
          missing_count: persisted.missingCount,
          raw_artifact_occurrences: artifactHashes.length,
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
          error: error instanceof Error ? error.message : String(error),
          credential_persisted: false,
        }),
        runId,
      );
    throw error;
  } finally {
    database.close();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (invokedPath === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
