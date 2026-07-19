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

export type GyeonggiAccessType =
  | "SHEET"
  | "CHART"
  | "MAP"
  | "FILE"
  | "API"
  | "LINK"
  | "MULTIMEDIA";

export interface GyeonggiCatalogRow {
  sequence: number;
  datasetId: string;
  defaultAccessSequence: number;
  title: string;
  description: string;
  classificationCode: string;
  classificationName: string;
  subClassificationCode: string;
  subClassificationName: string;
  viewCount: number;
  registeredAt: string | null;
  modifiedAt: string | null;
  accesses: Partial<Record<GyeonggiAccessType, number>>;
  raw: Record<string, unknown>;
}

export interface GyeonggiCatalogPage {
  page: number;
  pageSize: number;
  reportedTotal: number;
  totalPages: number;
  rows: GyeonggiCatalogRow[];
}

export interface GyeonggiMultimediaRow {
  sequence: number;
  datasetId: string;
  accessSequence: number;
  mediaNumber: number;
  title: string;
  description: string;
  classificationCode: string;
  classificationName: string;
  contentType: string;
  imageCount: number;
  movieCount: number;
  vrArCount: number;
  soundCount: number;
  viewCount: number;
  registeredAt: string | null;
  raw: Record<string, unknown>;
}

export interface GyeonggiMultimediaPage {
  page: number;
  pageSize: number;
  reportedTotal: number;
  totalPages: number;
  rows: GyeonggiMultimediaRow[];
}

export interface GyeonggiCity {
  code: string;
  name: string;
}

export interface GyeonggiProvider {
  code: string;
  name: string;
  reportedAccessCount: number;
}

export interface GyeonggiManifestRow {
  datasetId: string;
  cityCode: string | null;
  cityName: string | null;
  title: string;
  description: string;
  classification: string;
  subClassification: string;
  updateCycle: string;
  sourceSystem: string;
  providerCode: string;
  providerName: string;
  providerDepartment: string;
  tags: string[];
  accesses: GyeonggiAccessType[];
  apiUrl: string;
  landingUrl: string;
  licenseName: string;
  modifiedAt: string | null;
  openedAt: string | null;
  dataReferenceAt: string | null;
  itemDescription: string;
  raw: Record<string, unknown>;
}

export interface GyeonggiManifestPage {
  serviceName: "opendatalist" | "Sigunsrvlist";
  reportedTotal: number;
  resultCode: string;
  resultMessage: string;
  apiVersion: string;
  rows: GyeonggiManifestRow[];
}

interface RawArtifactEvidence {
  label: string;
  officialUrl: string;
  localPath: string;
  fetchedAt: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  rowCount: number | null;
}

interface PageAudit {
  branch: string;
  page: number;
  reportedTotal: number;
  returnedRows: number;
  artifactSha256: string;
  artifactPath: string;
}

interface CatalogBranchResult {
  branch: string;
  reportedTotal: number;
  totalPages: number;
  pagesRequested: number;
  complete: boolean;
  rows: GyeonggiCatalogRow[];
  uniqueRows: GyeonggiCatalogRow[];
  duplicateIds: string[];
  audits: PageAudit[];
}

interface MultimediaBranchResult {
  reportedTotal: number;
  totalPages: number;
  pagesRequested: number;
  complete: boolean;
  rows: GyeonggiMultimediaRow[];
  uniqueRows: GyeonggiMultimediaRow[];
  duplicateIds: string[];
  audits: PageAudit[];
}

interface CityBranchResult extends CatalogBranchResult {
  city: GyeonggiCity;
}

interface ProviderBranchResult extends CatalogBranchResult {
  provider: GyeonggiProvider;
  observedAccessCount: number;
}

interface ManifestBranchResult {
  serviceName: "opendatalist" | "Sigunsrvlist";
  authenticated: boolean;
  reportedTotal: number;
  pagesExpected: number;
  pagesRequested: number;
  complete: boolean;
  sampleLimited: boolean;
  rows: GyeonggiManifestRow[];
  uniqueRows: GyeonggiManifestRow[];
  duplicateKeys: string[];
  audits: PageAudit[];
}

interface DataGoAlias {
  source_id: string;
  external_id: string;
  record_type: string;
  title: string;
  provider_name: string;
  landing_url: string;
  match_basis: "TITLE_EXACT" | "GYEONGGI_PREFIX_STRIPPED";
}

interface AccessMetadataResult {
  key: string;
  datasetId: string;
  type: Exclude<GyeonggiAccessType, "MULTIMEDIA">;
  sequence: number;
  metadataUrl: string;
  metadata: Record<string, unknown> | null;
  childDataUrl: string | null;
  childData: unknown;
  error: string | null;
  liveApi: {
    attempted: boolean;
    verified: boolean;
    sanitizedUrl: string | null;
    resultCode: string | null;
    resultMessage: string | null;
    error: string | null;
  };
}

interface InventoryRecord {
  externalId: string;
  recordType: string;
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
    | "LIVE_VERIFIED"
    | "BLOCKED_AUTH"
    | "BLOCKED_UPSTREAM"
    | "NON_DATA_RECORD_CONFIRMED";
}

interface CollectorConfig {
  epochId: string;
  apiKey: string;
  concurrency: number;
  pageSize: number;
  maxPages: number | null;
  maxCities: number | null;
  maxProviders: number | null;
  skipCityAssociations: boolean;
  skipProviderAssociations: boolean;
  skipAccessMetadata: boolean;
  accessMetadataLimit: number | null;
  verifyLiveApi: boolean;
  liveApiLimit: number | null;
}

const SOURCE_ID = "gyeonggi-data-dream";
const DEFAULT_EPOCH_ID = "kr-public-data-2026-07-18";
const CATALOG_PAGE_URL =
  "https://data.gg.go.kr/portal/data/dataset/searchDatasetPage.do";
const CATALOG_DATA_URL =
  "https://data.gg.go.kr/portal/data/dataset/searchDataset.do";
const MULTIMEDIA_PAGE_URL =
  "https://data.gg.go.kr/portal/data/multimedia/searchMultimediaPage.do";
const MULTIMEDIA_DATA_URL =
  "https://data.gg.go.kr/portal/data/multimedia/searchMultimediaData.do";
const CITY_PAGE_URL =
  "https://data.gg.go.kr/portal/data/village/searchVillagePage.do";
const PROVIDER_DATA_URL =
  "https://data.gg.go.kr/portal/data/dataset/searchOrganization.do";
const TERMS_URL = "https://data.gg.go.kr/portal/termsPolicyPage.do";
const OPEN_API_USAGE_URL =
  "https://data.gg.go.kr/portal/openapi/usagePage.do";
const OPEN_DATA_LIST_META_URL =
  "https://data.gg.go.kr/portal/data/openapi/selectOpenApiMeta.do?infId=HDK8B7JWCWXAC2Z38ON513278947&infSeq=2";
const CITY_SERVICE_LIST_META_URL =
  "https://data.gg.go.kr/portal/data/openapi/selectOpenApiMeta.do?infId=ZU8X5CYL4WSKCPFQB9NQ21778235&infSeq=2";
const MANIFEST_BASE_URL = "https://openapi.gg.go.kr";
const DATASET_ACCESS_DEFINITIONS: ReadonlyArray<{
  type: Exclude<GyeonggiAccessType, "MULTIMEDIA">;
  sequenceKey:
    | "scolInfSeq"
    | "ccolInfSeq"
    | "mcolInfSeq"
    | "fileInfSeq"
    | "acolInfSeq"
    | "linkInfSeq";
  filterCode: "S" | "C" | "M" | "F" | "A" | "L";
  pathName: "sheet" | "chart" | "map" | "file" | "openapi" | "link";
}> = [
  { type: "SHEET", sequenceKey: "scolInfSeq", filterCode: "S", pathName: "sheet" },
  { type: "CHART", sequenceKey: "ccolInfSeq", filterCode: "C", pathName: "chart" },
  { type: "MAP", sequenceKey: "mcolInfSeq", filterCode: "M", pathName: "map" },
  { type: "FILE", sequenceKey: "fileInfSeq", filterCode: "F", pathName: "file" },
  { type: "API", sequenceKey: "acolInfSeq", filterCode: "A", pathName: "openapi" },
  { type: "LINK", sequenceKey: "linkInfSeq", filterCode: "L", pathName: "link" },
];

const DATASET_CATEGORY_NAMES: Readonly<Record<string, string>> = {
  D: "GENERAL_DATA",
  I: "AI_TRAINING_DATA",
  P: "PRIVATE_PUBLIC_INTEREST_DATA",
};

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function cleanText(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = String(value).trim();
  if (text === "") return "";
  return load(`<span>${text}</span>`)("span").text().replace(/\s+/g, " ").trim();
}

function nullableText(value: unknown): string | null {
  const cleaned = cleanText(value);
  return cleaned === "" ? null : cleaned;
}

function integer(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

function objectValue(value: unknown): string {
  if (
    value !== null &&
    typeof value === "object" &&
    "value" in value
  ) {
    return cleanText((value as { value?: unknown }).value);
  }
  return cleanText(value);
}

function asObject(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${context} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${context} must be an array`);
  return value;
}

function parseJsonObject(rawText: string, context: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`${context} is not JSON: ${String(error)}`);
  }
  return asObject(value, context);
}

function recordAccesses(raw: Record<string, unknown>): Partial<Record<GyeonggiAccessType, number>> {
  const accesses: Partial<Record<GyeonggiAccessType, number>> = {};
  for (const definition of DATASET_ACCESS_DEFINITIONS) {
    const value = integer(raw[definition.sequenceKey], 0);
    if (value > 0) accesses[definition.type] = value;
  }
  return accesses;
}

export function parseGyeonggiCatalogPage(rawText: string): GyeonggiCatalogPage {
  const root = parseJsonObject(rawText, "Gyeonggi catalog response");
  const result = asObject(root.result, "Gyeonggi catalog response.result");
  const pageInfo = asObject(result.pageInfo, "Gyeonggi catalog pageInfo");
  const contents = asArray(result.contents, "Gyeonggi catalog contents");
  const page = integer(pageInfo.currentPage, 0);
  const pageSize = integer(pageInfo.pageSize, 0);
  const reportedTotal = integer(pageInfo.totalElements, -1);
  const totalPages = integer(pageInfo.totalPages, -1);
  if (page < 1 || pageSize < 1 || reportedTotal < 0 || totalPages < 0) {
    throw new Error("Gyeonggi catalog pageInfo contains invalid pagination values");
  }
  const rows = contents.map((value, index): GyeonggiCatalogRow => {
    const raw = asObject(value, `Gyeonggi catalog contents[${index}]`);
    const datasetId = cleanText(raw.infId);
    const title = cleanText(raw.infNm);
    if (!datasetId || !title) {
      throw new Error(`Gyeonggi catalog row ${index} is missing infId or infNm`);
    }
    return {
      sequence: integer(raw.seq),
      datasetId,
      defaultAccessSequence: integer(raw.infSeq, 1),
      title,
      description: cleanText(raw.infExp),
      classificationCode: cleanText(raw.topCateId),
      classificationName: cleanText(raw.topCateNm),
      subClassificationCode: cleanText(raw.topCateId2),
      subClassificationName: cleanText(raw.topCateNm2),
      viewCount: integer(raw.viewCnt),
      registeredAt: nullableText(raw.regDttm),
      modifiedAt: nullableText(raw.updDttm),
      accesses: recordAccesses(raw),
      raw,
    };
  });
  return { page, pageSize, reportedTotal, totalPages, rows };
}

export function parseGyeonggiMultimediaPage(rawText: string): GyeonggiMultimediaPage {
  const root = parseJsonObject(rawText, "Gyeonggi multimedia response");
  const result = asObject(root.result, "Gyeonggi multimedia response.result");
  const pageInfo = asObject(result.pageInfo, "Gyeonggi multimedia pageInfo");
  const contents = asArray(result.contents, "Gyeonggi multimedia contents");
  const page = integer(pageInfo.currentPage, 0);
  const pageSize = integer(pageInfo.pageSize, 0);
  const reportedTotal = integer(pageInfo.totalElements, -1);
  const totalPages = integer(pageInfo.totalPages, -1);
  if (page < 1 || pageSize < 1 || reportedTotal < 0 || totalPages < 0) {
    throw new Error("Gyeonggi multimedia pageInfo contains invalid values");
  }
  const rows = contents.map((value, index): GyeonggiMultimediaRow => {
    const raw = asObject(value, `Gyeonggi multimedia contents[${index}]`);
    const datasetId = cleanText(raw.infId);
    const title = cleanText(raw.infNm);
    if (!datasetId || !title) {
      throw new Error(`Gyeonggi multimedia row ${index} is missing an ID or title`);
    }
    return {
      sequence: integer(raw.seq),
      datasetId,
      accessSequence: integer(raw.infSeq, 1),
      mediaNumber: integer(raw.mediaNo),
      title,
      description: cleanText(raw.infExp),
      classificationCode: cleanText(raw.topCateId),
      classificationName: cleanText(raw.topCateNm),
      contentType: cleanText(raw.contentsTypeNm),
      imageCount: integer(raw.imgCnt),
      movieCount: integer(raw.mtnCnt),
      vrArCount: integer(raw.varCnt),
      soundCount: integer(raw.sndCnt),
      viewCount: integer(raw.viewCnt),
      registeredAt: nullableText(raw.regDttm),
      raw,
    };
  });
  return { page, pageSize, reportedTotal, totalPages, rows };
}

export function parseGyeonggiCities(html: string): GyeonggiCity[] {
  const $ = load(html);
  const cities = $("#city_map area")
    .map((_index, element) => ({
      code: cleanText($(element).attr("orgcd")),
      name: cleanText($(element).attr("orgnm")),
    }))
    .get()
    .filter((city) => /^41\d{3}$/.test(city.code) && city.name !== "");
  const unique = new Map(cities.map((city) => [city.code, city]));
  if (unique.size !== 31) {
    throw new Error(`official Gyeonggi city map exposed ${unique.size} cities, expected 31`);
  }
  return [...unique.values()].sort((left, right) => left.code.localeCompare(right.code));
}

export function parseGyeonggiProviders(rawText: string): GyeonggiProvider[] {
  const root = parseJsonObject(rawText, "Gyeonggi organization response");
  const data = asArray(root.data, "Gyeonggi organization response.data");
  const providers = data.map((value, index): GyeonggiProvider => {
    const raw = asObject(value, `Gyeonggi organization data[${index}]`);
    const code = cleanText(raw.orgCd);
    const name = cleanText(raw.orgNm);
    const reportedAccessCount = integer(raw.infCnt, -1);
    if (!code || !name || reportedAccessCount < 0) {
      throw new Error(`invalid Gyeonggi organization at index ${index}`);
    }
    return { code, name, reportedAccessCount };
  });
  const unique = new Map(providers.map((provider) => [provider.code, provider]));
  if (unique.size !== providers.length) {
    throw new Error("Gyeonggi organization response contains duplicate orgCd values");
  }
  return [...unique.values()].sort((left, right) => left.code.localeCompare(right.code));
}

function manifestFlag(raw: Record<string, unknown>, key: string): boolean {
  return cleanText(raw[key]).toUpperCase() === "O";
}

function datasetIdFromLandingUrl(value: unknown): string {
  const text = cleanText(value);
  if (!text) return "";
  try {
    const url = new URL(text);
    return cleanText(url.searchParams.get("infId"));
  } catch {
    return "";
  }
}

function parseManifestRow(
  raw: Record<string, unknown>,
  serviceName: "opendatalist" | "Sigunsrvlist",
): GyeonggiManifestRow {
  const accesses: GyeonggiAccessType[] = [];
  for (const [key, type] of [
    ["SHEET_SRV", "SHEET"],
    ["CHART_SRV", "CHART"],
    ["MAP_SRV", "MAP"],
    ["FILE_SRV", "FILE"],
    ["API_SRV", "API"],
    ["LINK_SRV", "LINK"],
    ["MUTIMEDIA_SRV", "MULTIMEDIA"],
  ] as const) {
    if (manifestFlag(raw, key)) accesses.push(type);
  }
  const landingUrl = cleanText(raw.SRV_URL);
  const datasetId = cleanText(raw.INF_ID) || datasetIdFromLandingUrl(landingUrl);
  if (!datasetId) {
    throw new Error(`${serviceName} manifest row is missing INF_ID and SRV_URL infId`);
  }
  return {
    datasetId,
    cityCode: serviceName === "Sigunsrvlist" ? nullableText(raw.SIGUN_CD) : null,
    cityName: serviceName === "Sigunsrvlist" ? nullableText(raw.SIGUN_NM) : null,
    title: cleanText(raw.INF_NM),
    description: cleanText(raw.INF_EXP),
    classification: cleanText(raw.CATE_FULLNM),
    subClassification: cleanText(raw.CATE_NM),
    updateCycle: cleanText(raw.LOAD_NM),
    sourceSystem: cleanText(raw.SRC_EXP),
    providerCode: cleanText(raw.ORG_CD),
    providerName: objectValue(raw.TOP_ORG_NM),
    providerDepartment: cleanText(raw.USE_DEPT_NM),
    tags: cleanText(raw.INF_TAG)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    accesses,
    apiUrl: cleanText(raw.URL),
    landingUrl,
    licenseName: cleanText(raw.CCL_NM),
    modifiedAt: nullableText(raw.LOAD_DTTM),
    openedAt: nullableText(raw.OPEN_DTTM),
    dataReferenceAt: nullableText(raw.DATA_COND_DTTM),
    itemDescription: cleanText(raw.ITM_EXP),
    raw,
  };
}

export function parseGyeonggiManifestResponse(
  rawText: string,
  serviceName: "opendatalist" | "Sigunsrvlist",
): GyeonggiManifestPage {
  const root = parseJsonObject(rawText, `${serviceName} response`);
  if (root.RESULT !== undefined && root[serviceName] === undefined) {
    const result = asObject(root.RESULT, `${serviceName}.RESULT`);
    throw new Error(
      `${serviceName} error ${cleanText(result.CODE)}: ${cleanText(result.MESSAGE)}`,
    );
  }
  const blocks = asArray(root[serviceName], `${serviceName} root array`);
  const headBlock = asObject(blocks[0], `${serviceName} head block`);
  const head = asArray(headBlock.head, `${serviceName} head`);
  const totalPart = asObject(head[0], `${serviceName} total head`);
  const resultPart = asObject(
    asObject(head[1], `${serviceName} result head`).RESULT,
    `${serviceName} result`,
  );
  const versionPart = asObject(head[2], `${serviceName} version head`);
  const reportedTotal = integer(totalPart.list_total_count, -1);
  if (reportedTotal < 0) throw new Error(`${serviceName} has invalid list_total_count`);
  const rowBlock = blocks[1] === undefined ? {} : asObject(blocks[1], `${serviceName} row block`);
  const rows = rowBlock.row === undefined
    ? []
    : asArray(rowBlock.row, `${serviceName} rows`).map((value, index) =>
        parseManifestRow(asObject(value, `${serviceName} row ${index}`), serviceName),
      );
  return {
    serviceName,
    reportedTotal,
    resultCode: cleanText(resultPart.CODE),
    resultMessage: cleanText(resultPart.MESSAGE),
    apiVersion: cleanText(versionPart.api_version),
    rows,
  };
}

export function normalizeGyeonggiAliasTitle(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replace(/[_\s-]?20\d{2}(?:[._-]?\d{2}){0,2}$/u, "")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "");
}

function stripGyeonggiPrefix(value: string): string {
  return value.replace(/^경기도(?:청)?/u, "");
}

export function countCatalogAccesses(row: GyeonggiCatalogRow): number {
  return Object.keys(row.accesses).length;
}

export function stableGyeonggiRawRecord(
  raw: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  // View counters change as users (and this collector) inspect records. The
  // exact response remains in raw_artifact; excluding the counter here keeps
  // semantic inventory observations idempotent.
  return Object.fromEntries(
    Object.entries(raw).filter(([key]) => key !== "viewCnt"),
  );
}

export function stableGyeonggiChildData(
  value: unknown,
  type: "FILE" | "LINK",
): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const object = value as Record<string, unknown>;
  if (!Array.isArray(object.data)) return value;
  const sequenceKey = type === "FILE" ? "fileSeq" : "linkSeq";
  const rows = object.data.map((row) =>
    row !== null && typeof row === "object" && !Array.isArray(row)
      ? stableGyeonggiRawRecord(row as Record<string, unknown>)
      : row,
  );
  rows.sort((left, right) => {
    if (
      left === null ||
      right === null ||
      typeof left !== "object" ||
      typeof right !== "object" ||
      Array.isArray(left) ||
      Array.isArray(right)
    ) {
      return JSON.stringify(left).localeCompare(JSON.stringify(right));
    }
    const leftSequence = integer((left as Record<string, unknown>)[sequenceKey], -1);
    const rightSequence = integer((right as Record<string, unknown>)[sequenceKey], -1);
    return leftSequence - rightSequence;
  });
  return { ...object, data: rows };
}

export function stableGyeonggiAccessMetadata(
  value: Record<string, unknown> | null,
  type: Exclude<GyeonggiAccessType, "MULTIMEDIA">,
): Record<string, unknown> | null {
  if (value === null || type !== "MAP") return value;
  const data = value.data;
  if (data === null || typeof data !== "object" || Array.isArray(data)) return value;
  // MAP metadata includes `data.first`, an arbitrary live sample feature. It
  // changed across otherwise identical full runs. Exact samples remain in raw
  // evidence; the semantic record retains the map schema/configuration only.
  const { first: _sampleFeature, ...stableData } = data as Record<string, unknown>;
  return { ...value, data: stableData };
}

function uniqueBy<T>(
  values: readonly T[],
  key: (value: T) => string,
): { unique: T[]; duplicates: string[] } {
  const byKey = new Map<string, T>();
  const duplicate = new Set<string>();
  for (const value of values) {
    const itemKey = key(value);
    if (byKey.has(itemKey)) duplicate.add(itemKey);
    else byKey.set(itemKey, value);
  }
  return {
    unique: [...byKey.values()],
    duplicates: [...duplicate].sort(),
  };
}

function readInteger(
  name: string,
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} through ${maximum}: ${value}`);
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

function readBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  if (["1", "true", "yes", "on"].includes(value.toLowerCase())) return true;
  if (["0", "false", "no", "off"].includes(value.toLowerCase())) return false;
  throw new Error(`invalid boolean value: ${value}`);
}

function readConfig(): CollectorConfig {
  const apiKey = process.env.GYEONGGI_DATA_API_KEY?.trim() ?? "";
  return {
    epochId: process.env.CENSUS_EPOCH_ID ?? DEFAULT_EPOCH_ID,
    apiKey,
    concurrency: readInteger(
      "GYEONGGI_CONCURRENCY",
      process.env.GYEONGGI_CONCURRENCY,
      12,
      1,
      30,
    ),
    pageSize: readInteger(
      "GYEONGGI_PAGE_SIZE",
      process.env.GYEONGGI_PAGE_SIZE,
      50,
      1,
      50,
    ),
    maxPages: readOptionalInteger(
      "GYEONGGI_MAX_PAGES",
      process.env.GYEONGGI_MAX_PAGES,
      1,
    ),
    maxCities: readOptionalInteger(
      "GYEONGGI_MAX_CITIES",
      process.env.GYEONGGI_MAX_CITIES,
      1,
    ),
    maxProviders: readOptionalInteger(
      "GYEONGGI_MAX_PROVIDERS",
      process.env.GYEONGGI_MAX_PROVIDERS,
      1,
    ),
    skipCityAssociations: readBoolean(
      process.env.GYEONGGI_SKIP_CITY_ASSOCIATIONS,
      false,
    ),
    skipProviderAssociations: readBoolean(
      process.env.GYEONGGI_SKIP_PROVIDER_ASSOCIATIONS,
      false,
    ),
    skipAccessMetadata: readBoolean(
      process.env.GYEONGGI_SKIP_ACCESS_META,
      false,
    ),
    accessMetadataLimit: readOptionalInteger(
      "GYEONGGI_ACCESS_META_LIMIT",
      process.env.GYEONGGI_ACCESS_META_LIMIT,
      1,
    ),
    verifyLiveApi: readBoolean(
      process.env.GYEONGGI_VERIFY_LIVE_API,
      apiKey !== "",
    ),
    liveApiLimit: readOptionalInteger(
      "GYEONGGI_API_VERIFY_LIMIT",
      process.env.GYEONGGI_API_VERIFY_LIMIT,
      1,
    ),
  };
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
      if (index >= values.length) return;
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

function redactSecret(value: string, secret: string): string {
  let result = value;
  for (const candidate of [secret, encodeURIComponent(secret)]) {
    if (candidate !== "") result = result.replaceAll(candidate, "__REDACTED__");
  }
  return result;
}

async function fetchText(url: string, secret = ""): Promise<string> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          accept: "application/json,text/html;q=0.9,*/*;q=0.8",
          referer: "https://data.gg.go.kr/",
          "user-agent":
            "korea-public-data-mcp-census/0.1 (+public catalog inventory)",
        },
        signal: AbortSignal.timeout(60_000),
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 500)}`);
      }
      return text;
    } catch (error) {
      lastError = error;
      if (attempt < 4) {
        await new Promise<void>((resolveDelay) =>
          setTimeout(resolveDelay, 400 * 2 ** (attempt - 1)),
        );
      }
    }
  }
  throw new Error(
    `request failed for ${redactSecret(url, secret)}: ${redactSecret(String(lastError), secret)}`,
  );
}

function safeFilePart(value: string): string {
  const safe = value
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);
  return safe || "unknown";
}

export function catalogUrl(
  page: number,
  pageSize: number,
  params: Record<string, string | readonly string[]>,
): string {
  const url = new URL(CATALOG_DATA_URL);
  url.searchParams.set("page", String(page));
  url.searchParams.set("size", String(pageSize));
  // `reg` (the UI default) has many equal registration timestamps and the
  // upstream query does not add a stable tie-breaker. Parallel page requests
  // therefore repeat rows and omit others. `name` is the official UI's
  // deterministic title ordering; the convergence loop still rejects any
  // remaining duplicate infId values.
  url.searchParams.set("sort", "name");
  for (const [name, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(name, item);
    } else if (value !== "") {
      url.searchParams.set(name, value as string);
    }
  }
  return url.toString();
}

function multimediaUrl(page: number, pageSize: number): string {
  const url = new URL(MULTIMEDIA_DATA_URL);
  url.searchParams.set("page", String(page));
  url.searchParams.set("size", String(pageSize));
  url.searchParams.set("sort", "name");
  return url.toString();
}

function manifestUrl(
  serviceName: "opendatalist" | "Sigunsrvlist",
  apiKey: string,
  page: number,
  pageSize: number,
): string {
  const url = new URL(`${MANIFEST_BASE_URL}/${serviceName}`);
  if (apiKey !== "") url.searchParams.set("KEY", apiKey);
  url.searchParams.set("Type", "json");
  url.searchParams.set("pIndex", String(page));
  url.searchParams.set("pSize", String(pageSize));
  return url.toString();
}

function detailUrl(
  datasetId: string,
  sequence: number,
  type: GyeonggiAccessType,
): string {
  if (type === "MULTIMEDIA") {
    return `https://data.gg.go.kr/portal/data/multimedia/selectMultimediaPage.do?infId=${encodeURIComponent(datasetId)}&infSeq=${sequence}`;
  }
  return `https://data.gg.go.kr/portal/data/service/selectServicePage.do?infId=${encodeURIComponent(datasetId)}&infSeq=${sequence}`;
}

function accessMetadataUrl(
  datasetId: string,
  sequence: number,
  definition: (typeof DATASET_ACCESS_DEFINITIONS)[number],
): string {
  const action = definition.pathName === "openapi"
    ? "selectOpenApiMeta.do"
    : `select${definition.pathName[0]?.toUpperCase()}${definition.pathName.slice(1)}Meta.do`;
  const url = new URL(
    `https://data.gg.go.kr/portal/data/${definition.pathName}/${action}`,
  );
  url.searchParams.set("infId", datasetId);
  url.searchParams.set("infSeq", String(sequence));
  return url.toString();
}

function childAccessDataUrl(
  datasetId: string,
  sequence: number,
  type: GyeonggiAccessType,
): string | null {
  if (type !== "FILE" && type !== "LINK") return null;
  const path = type === "FILE" ? "file/searchFileData.do" : "link/searchLinkData.do";
  const url = new URL(`https://data.gg.go.kr/portal/data/${path}`);
  url.searchParams.set("infId", datasetId);
  url.searchParams.set("infSeq", String(sequence));
  return url.toString();
}

function parseGenericJson(rawText: string, context: string): Record<string, unknown> {
  return parseJsonObject(rawText, context);
}

function apiResultStatus(value: unknown): { code: string | null; message: string | null } {
  if (value === null || typeof value !== "object") return { code: null, message: null };
  if (Array.isArray(value)) {
    for (const item of value) {
      const status = apiResultStatus(item);
      if (status.code !== null) return status;
    }
    return { code: null, message: null };
  }
  const object = value as Record<string, unknown>;
  if (object.RESULT !== undefined) {
    const result = object.RESULT;
    if (result !== null && typeof result === "object" && !Array.isArray(result)) {
      const row = result as Record<string, unknown>;
      return { code: nullableText(row.CODE), message: nullableText(row.MESSAGE) };
    }
  }
  if (object.CODE !== undefined) {
    return { code: nullableText(object.CODE), message: nullableText(object.MESSAGE) };
  }
  for (const child of Object.values(object)) {
    const status = apiResultStatus(child);
    if (status.code !== null) return status;
  }
  return { code: null, message: null };
}

export function buildGyeonggiLiveApiUrl(
  metadata: Record<string, unknown>,
  apiKey: string,
): string {
  const urls = Array.isArray(metadata.urls) ? metadata.urls : [];
  let candidate = "";
  for (const value of urls) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      candidate = cleanText((value as Record<string, unknown>).uri);
      if (candidate) break;
    }
  }
  if (!candidate) {
    const endpoint = cleanText(metadata.apiEp).replace(/\/$/u, "");
    const resource = cleanText(metadata.apiRes).replace(/^\//u, "");
    if (!endpoint || !resource) throw new Error("API metadata has no endpoint/resource");
    candidate = `${endpoint}/${resource}`;
  }
  const url = new URL(candidate);
  for (const keyName of [...url.searchParams.keys()]) {
    if (keyName.toLowerCase() === "key") url.searchParams.delete(keyName);
  }
  url.searchParams.set("KEY", apiKey);
  url.searchParams.set("Type", "json");
  url.searchParams.set("pIndex", "1");
  url.searchParams.set("pSize", "1");
  return url.toString();
}

function manifestUniqueKey(row: GyeonggiManifestRow): string {
  return row.cityCode === null
    ? row.datasetId
    : `${row.cityCode}\0${row.datasetId}`;
}

function sortedSetDifference(left: ReadonlySet<string>, right: ReadonlySet<string>): string[] {
  return [...left].filter((value) => !right.has(value)).sort();
}

type SaveArtifact = (
  label: string,
  officialUrl: string,
  rawText: string,
  rowCount: number | null,
  mimeType?: string,
) => RawArtifactEvidence;

async function enumerateCatalogBranch(
  branch: string,
  params: Record<string, string | readonly string[]>,
  config: CollectorConfig,
  saveArtifact: SaveArtifact,
): Promise<CatalogBranchResult> {
  async function fetchPage(page: number): Promise<{
    parsed: GyeonggiCatalogPage;
    audit: PageAudit;
  }> {
    const url = catalogUrl(page, config.pageSize, params);
    const rawText = await fetchText(url);
    const parsed = parseGyeonggiCatalogPage(rawText);
    if (parsed.page !== page) {
      throw new Error(`${branch} requested page ${page}, response was page ${parsed.page}`);
    }
    const artifact = saveArtifact(
      `${safeFilePart(branch)}-page-${String(page).padStart(5, "0")}`,
      url,
      rawText,
      parsed.rows.length,
    );
    return {
      parsed,
      audit: {
        branch,
        page,
        reportedTotal: parsed.reportedTotal,
        returnedRows: parsed.rows.length,
        artifactSha256: artifact.sha256,
        artifactPath: artifact.localPath,
      },
    };
  }

  const first = await fetchPage(1);
  const pagesRequested = Math.min(
    first.parsed.totalPages === 0 ? 1 : first.parsed.totalPages,
    config.maxPages ?? Number.MAX_SAFE_INTEGER,
  );
  const remainingPages = Array.from(
    { length: Math.max(0, pagesRequested - 1) },
    (_unused, index) => index + 2,
  );
  const rest = await mapConcurrent(
    remainingPages,
    config.concurrency,
    (page) => fetchPage(page),
  );
  const pages = [first, ...rest].sort((left, right) => left.parsed.page - right.parsed.page);
  for (const page of pages) {
    if (page.parsed.reportedTotal !== first.parsed.reportedTotal) {
      throw new Error(
        `${branch} total changed from ${first.parsed.reportedTotal} to ${page.parsed.reportedTotal}`,
      );
    }
  }
  const rows = pages.flatMap((page) => page.parsed.rows);
  const unique = uniqueBy(rows, (row) => row.datasetId);
  return {
    branch,
    reportedTotal: first.parsed.reportedTotal,
    totalPages: first.parsed.totalPages,
    pagesRequested,
    complete:
      pagesRequested >= first.parsed.totalPages &&
      unique.unique.length === first.parsed.reportedTotal &&
      unique.duplicates.length === 0,
    rows,
    uniqueRows: unique.unique,
    duplicateIds: unique.duplicates,
    audits: pages.map((page) => page.audit),
  };
}

async function enumerateMultimedia(
  config: CollectorConfig,
  saveArtifact: SaveArtifact,
): Promise<MultimediaBranchResult> {
  async function fetchPage(page: number): Promise<{
    parsed: GyeonggiMultimediaPage;
    audit: PageAudit;
  }> {
    const url = multimediaUrl(page, config.pageSize);
    const rawText = await fetchText(url);
    const parsed = parseGyeonggiMultimediaPage(rawText);
    const artifact = saveArtifact(
      `multimedia-page-${String(page).padStart(5, "0")}`,
      url,
      rawText,
      parsed.rows.length,
    );
    return {
      parsed,
      audit: {
        branch: "multimedia",
        page,
        reportedTotal: parsed.reportedTotal,
        returnedRows: parsed.rows.length,
        artifactSha256: artifact.sha256,
        artifactPath: artifact.localPath,
      },
    };
  }
  const first = await fetchPage(1);
  const pagesRequested = Math.min(
    first.parsed.totalPages === 0 ? 1 : first.parsed.totalPages,
    config.maxPages ?? Number.MAX_SAFE_INTEGER,
  );
  const rest = await mapConcurrent(
    Array.from({ length: Math.max(0, pagesRequested - 1) }, (_unused, index) => index + 2),
    config.concurrency,
    (page) => fetchPage(page),
  );
  const pages = [first, ...rest].sort((left, right) => left.parsed.page - right.parsed.page);
  const rows = pages.flatMap((page) => page.parsed.rows);
  const unique = uniqueBy(rows, (row) => row.datasetId);
  return {
    reportedTotal: first.parsed.reportedTotal,
    totalPages: first.parsed.totalPages,
    pagesRequested,
    complete:
      pagesRequested >= first.parsed.totalPages &&
      unique.unique.length === first.parsed.reportedTotal &&
      unique.duplicates.length === 0,
    rows,
    uniqueRows: unique.unique,
    duplicateIds: unique.duplicates,
    audits: pages.map((page) => page.audit),
  };
}

async function enumerateManifest(
  serviceName: "opendatalist" | "Sigunsrvlist",
  config: CollectorConfig,
  saveArtifact: SaveArtifact,
): Promise<ManifestBranchResult> {
  const pageSize = 1_000;
  async function fetchPage(page: number): Promise<{
    parsed: GyeonggiManifestPage;
    audit: PageAudit;
  }> {
    const url = manifestUrl(serviceName, config.apiKey, page, pageSize);
    const rawText = await fetchText(url, config.apiKey);
    const parsed = parseGyeonggiManifestResponse(rawText, serviceName);
    const artifact = saveArtifact(
      `${serviceName}-page-${String(page).padStart(5, "0")}`,
      redactSecret(url, config.apiKey),
      redactSecret(rawText, config.apiKey),
      parsed.rows.length,
    );
    return {
      parsed,
      audit: {
        branch: serviceName,
        page,
        reportedTotal: parsed.reportedTotal,
        returnedRows: parsed.rows.length,
        artifactSha256: artifact.sha256,
        artifactPath: artifact.localPath,
      },
    };
  }

  const first = await fetchPage(1);
  const pagesExpected = Math.max(1, Math.ceil(first.parsed.reportedTotal / pageSize));
  const sampleLimited = config.apiKey === "";
  const requestedTarget = sampleLimited
    ? 1
    : Math.min(pagesExpected, config.maxPages ?? Number.MAX_SAFE_INTEGER);
  const rest = await mapConcurrent(
    Array.from({ length: Math.max(0, requestedTarget - 1) }, (_unused, index) => index + 2),
    config.concurrency,
    (page) => fetchPage(page),
  );
  const pages = [first, ...rest];
  const rows = pages.flatMap((page) => page.parsed.rows);
  const unique = uniqueBy(rows, manifestUniqueKey);
  return {
    serviceName,
    authenticated: config.apiKey !== "",
    reportedTotal: first.parsed.reportedTotal,
    pagesExpected,
    pagesRequested: pages.length,
    complete:
      !sampleLimited &&
      pages.length >= pagesExpected &&
      unique.unique.length === first.parsed.reportedTotal &&
      unique.duplicates.length === 0,
    sampleLimited,
    rows,
    uniqueRows: unique.unique,
    duplicateKeys: unique.duplicates,
    audits: pages.map((page) => page.audit),
  };
}

function loadDataGoAliases(database: ReturnType<typeof openInventoryDatabase>): {
  exact: Map<string, DataGoAlias[]>;
  stripped: Map<string, DataGoAlias[]>;
} {
  const exact = new Map<string, DataGoAlias[]>();
  const stripped = new Map<string, DataGoAlias[]>();
  const rows = database
    .prepare(
      `SELECT source_id, external_id, record_type, title, provider_name,
        landing_url, payload_json
       FROM source_observation
       WHERE source_id = 'data-go-kr-monthly-list' AND active_in_source = 1`,
    )
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    let baseTitle = cleanText(row.title);
    try {
      const payload = JSON.parse(cleanText(row.payload_json)) as Record<string, unknown>;
      baseTitle = cleanText(payload["목록명"]) || baseTitle;
    } catch {
      // The monthly importer guarantees JSON. Retain the database title if a
      // manually edited legacy row is malformed rather than aborting census.
    }
    const aliasBase = {
      source_id: cleanText(row.source_id),
      external_id: cleanText(row.external_id),
      record_type: cleanText(row.record_type),
      title: baseTitle,
      provider_name: cleanText(row.provider_name),
      landing_url: cleanText(row.landing_url),
    };
    const exactKey = normalizeGyeonggiAliasTitle(baseTitle);
    if (exactKey) {
      const alias: DataGoAlias = { ...aliasBase, match_basis: "TITLE_EXACT" };
      exact.set(exactKey, [...(exact.get(exactKey) ?? []), alias]);
    }
    if (aliasBase.provider_name.startsWith("경기도")) {
      const strippedKey = stripGyeonggiPrefix(exactKey);
      if (strippedKey) {
        const alias: DataGoAlias = {
          ...aliasBase,
          match_basis: "GYEONGGI_PREFIX_STRIPPED",
        };
        stripped.set(strippedKey, [...(stripped.get(strippedKey) ?? []), alias]);
      }
    }
  }
  return { exact, stripped };
}

function aliasesForTitle(
  title: string,
  indexes: ReturnType<typeof loadDataGoAliases>,
): DataGoAlias[] {
  const key = normalizeGyeonggiAliasTitle(title);
  const exact = indexes.exact.get(key) ?? [];
  const candidates = exact.length > 0
    ? exact
    : indexes.stripped.get(stripGyeonggiPrefix(key)) ?? [];
  const unique = uniqueBy(
    candidates,
    (alias) => `${alias.source_id}\0${alias.external_id}\0${alias.record_type}`,
  ).unique;
  return unique
    .sort((left, right) =>
      `${left.external_id}\0${left.record_type}`.localeCompare(
        `${right.external_id}\0${right.record_type}`,
      ),
    )
    .slice(0, 50);
}

function accessDefinition(type: GyeonggiAccessType) {
  return DATASET_ACCESS_DEFINITIONS.find((definition) => definition.type === type);
}

async function collectAccessMetadata(
  distributions: ReadonlyArray<{
    datasetId: string;
    type: Exclude<GyeonggiAccessType, "MULTIMEDIA">;
    sequence: number;
  }>,
  config: CollectorConfig,
  saveArtifact: SaveArtifact,
): Promise<AccessMetadataResult[]> {
  if (config.skipAccessMetadata) return [];
  const selected = distributions.slice(0, config.accessMetadataLimit ?? distributions.length);
  let liveAttemptsStarted = 0;
  return mapConcurrent(selected, config.concurrency, async (distribution) => {
    const definition = accessDefinition(distribution.type);
    if (definition === undefined) throw new Error(`missing definition for ${distribution.type}`);
    const key = `${distribution.datasetId}:${distribution.type}:${distribution.sequence}`;
    const metadataUrl = accessMetadataUrl(
      distribution.datasetId,
      distribution.sequence,
      definition,
    );
    const childDataUrl = childAccessDataUrl(
      distribution.datasetId,
      distribution.sequence,
      distribution.type,
    );
    const result: AccessMetadataResult = {
      key,
      datasetId: distribution.datasetId,
      type: distribution.type,
      sequence: distribution.sequence,
      metadataUrl,
      metadata: null,
      childDataUrl,
      childData: null,
      error: null,
      liveApi: {
        attempted: false,
        verified: false,
        sanitizedUrl: null,
        resultCode: null,
        resultMessage: null,
        error: null,
      },
    };
    try {
      const rawMetadata = await fetchText(metadataUrl);
      result.metadata = parseGenericJson(rawMetadata, `${key} access metadata`);
      saveArtifact(
        `access-meta-${safeFilePart(distribution.type)}-${safeFilePart(distribution.datasetId)}-${distribution.sequence}`,
        metadataUrl,
        rawMetadata,
        1,
      );
      if (childDataUrl !== null) {
        const rawChild = await fetchText(childDataUrl);
        result.childData = JSON.parse(rawChild) as unknown;
        const childRows =
          result.childData !== null &&
          typeof result.childData === "object" &&
          !Array.isArray(result.childData) &&
          Array.isArray((result.childData as Record<string, unknown>).data)
            ? ((result.childData as Record<string, unknown>).data as unknown[]).length
            : null;
        saveArtifact(
          `access-child-${safeFilePart(distribution.type)}-${safeFilePart(distribution.datasetId)}-${distribution.sequence}`,
          childDataUrl,
          rawChild,
          childRows,
        );
      }
      if (
        distribution.type === "API" &&
        config.verifyLiveApi &&
        config.apiKey !== "" &&
        liveAttemptsStarted < (config.liveApiLimit ?? Number.MAX_SAFE_INTEGER)
      ) {
        liveAttemptsStarted += 1;
        result.liveApi.attempted = true;
        try {
          const liveUrl = buildGyeonggiLiveApiUrl(result.metadata, config.apiKey);
          const rawLive = await fetchText(liveUrl, config.apiKey);
          const parsed = JSON.parse(rawLive) as unknown;
          const status = apiResultStatus(parsed);
          result.liveApi.resultCode = status.code;
          result.liveApi.resultMessage = status.message;
          result.liveApi.verified = status.code === "INFO-000";
          result.liveApi.sanitizedUrl = redactSecret(liveUrl, config.apiKey);
          saveArtifact(
            `api-live-${safeFilePart(distribution.datasetId)}-${distribution.sequence}`,
            redactSecret(liveUrl, config.apiKey),
            redactSecret(rawLive, config.apiKey),
            result.liveApi.verified ? 1 : 0,
          );
        } catch (error) {
          result.liveApi.error = redactSecret(String(error), config.apiKey);
        }
      }
    } catch (error) {
      result.error = redactSecret(String(error), config.apiKey);
    }
    return result;
  });
}

function childRows(value: unknown): Array<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const data = (value as Record<string, unknown>).data;
  if (!Array.isArray(data)) return [];
  return data
    .filter(
      (row): row is Record<string, unknown> =>
        row !== null && typeof row === "object" && !Array.isArray(row),
    );
}

function buildInventoryRecords(options: {
  mainRows: readonly GyeonggiCatalogRow[];
  multimediaRows: readonly GyeonggiMultimediaRow[];
  categoryByDataset: ReadonlyMap<string, string>;
  providerBranches: readonly ProviderBranchResult[];
  cityBranches: readonly CityBranchResult[];
  openManifestRows: readonly GyeonggiManifestRow[];
  cityManifestRows: readonly GyeonggiManifestRow[];
  accessMetadata: readonly AccessMetadataResult[];
  dataGoAliases: ReturnType<typeof loadDataGoAliases>;
  apiKeyPresent: boolean;
}): InventoryRecord[] {
  interface Aggregate {
    datasetId: string;
    main: GyeonggiCatalogRow | null;
    multimedia: GyeonggiMultimediaRow | null;
    manifest: GyeonggiManifestRow | null;
  }
  const aggregates = new Map<string, Aggregate>();
  function aggregate(datasetId: string): Aggregate {
    const current = aggregates.get(datasetId);
    if (current !== undefined) return current;
    const created: Aggregate = {
      datasetId,
      main: null,
      multimedia: null,
      manifest: null,
    };
    aggregates.set(datasetId, created);
    return created;
  }
  for (const row of options.mainRows) aggregate(row.datasetId).main = row;
  for (const row of options.multimediaRows) aggregate(row.datasetId).multimedia = row;
  for (const row of options.openManifestRows) aggregate(row.datasetId).manifest = row;

  const providersByDataset = new Map<string, GyeonggiProvider[]>();
  for (const branch of options.providerBranches) {
    for (const row of branch.uniqueRows) {
      const existing = providersByDataset.get(row.datasetId) ?? [];
      if (!existing.some((provider) => provider.code === branch.provider.code)) {
        existing.push(branch.provider);
        providersByDataset.set(row.datasetId, existing);
      }
    }
  }
  for (const providers of providersByDataset.values()) {
    providers.sort((left, right) => left.code.localeCompare(right.code));
  }

  const cityManifestByKey = new Map(
    options.cityManifestRows.map((row) => [manifestUniqueKey(row), row]),
  );
  const metadataByKey = new Map(options.accessMetadata.map((result) => [result.key, result]));
  const records: InventoryRecord[] = [];

  for (const item of [...aggregates.values()].sort((left, right) =>
    left.datasetId.localeCompare(right.datasetId),
  )) {
    const main = item.main;
    const media = item.multimedia;
    const manifest = item.manifest;
    const title = main?.title || media?.title || manifest?.title || item.datasetId;
    const description = main?.description || media?.description || manifest?.description || "";
    const classification =
      [
        main?.classificationName || media?.classificationName || manifest?.classification || "",
        main?.subClassificationName || manifest?.subClassification || "",
      ]
        .filter(Boolean)
        .join(" > ");
    const providerAssociations = providersByDataset.get(item.datasetId) ?? [];
    const aliases = aliasesForTitle(title, options.dataGoAliases);
    const providerCode =
      manifest?.providerCode ||
      (providerAssociations.length === 1 ? providerAssociations[0]?.code ?? "" : "");
    const providerName =
      manifest?.providerName ||
      (providerAssociations.length === 1
        ? providerAssociations[0]?.name ?? ""
        : aliases.length > 0 && new Set(aliases.map((alias) => alias.provider_name)).size === 1
          ? aliases[0]?.provider_name ?? ""
          : "");
    const landing =
      manifest?.landingUrl ||
      detailUrl(
        item.datasetId,
        main?.defaultAccessSequence ?? media?.accessSequence ?? 1,
        media !== null && main === null ? "MULTIMEDIA" : "SHEET",
      );
    records.push({
      externalId: `dataset:${item.datasetId}`,
      recordType: "GYEONGGI_DATASET",
      title,
      description,
      classification,
      providerCode,
      providerName,
      landingUrl: landing,
      sourceModifiedAt: main?.modifiedAt ?? manifest?.modifiedAt ?? null,
      payload: {
        hierarchy_level: "DATASET",
        gyeonggi_dataset_id: item.datasetId,
        catalog_class: options.categoryByDataset.get(item.datasetId) ?? null,
        general_catalog_record:
          main === null ? null : stableGyeonggiRawRecord(main.raw),
        multimedia_catalog_record:
          media === null ? null : stableGyeonggiRawRecord(media.raw),
        owner_manifest_record: manifest?.raw ?? null,
        provider_associations: providerAssociations,
        data_go_aliases: aliases,
        alias_match_is_exact_identifier: false,
        alias_policy:
          "Preserved as title/provider candidates; data.go.kr does not expose the Gyeonggi infId in its monthly manifest.",
        access_types: [
          ...Object.keys(main?.accesses ?? {}),
          ...(media === null ? [] : ["MULTIMEDIA"]),
        ].sort(),
      },
      checklistStatus: "ACCESS_EVIDENCE_READY",
    });

    if (main !== null) {
      for (const [type, sequenceValue] of Object.entries(main.accesses)) {
        const typeValue = type as Exclude<GyeonggiAccessType, "MULTIMEDIA">;
        const sequence = sequenceValue as number;
        const key = `${item.datasetId}:${typeValue}:${sequence}`;
        const meta = metadataByKey.get(key) ?? null;
        let checklistStatus: InventoryRecord["checklistStatus"] = "ACCESS_EVIDENCE_READY";
        if (typeValue === "API") {
          if (meta?.error) checklistStatus = "BLOCKED_UPSTREAM";
          else if (meta?.liveApi.verified) checklistStatus = "LIVE_VERIFIED";
          else checklistStatus = options.apiKeyPresent ? "BLOCKED_UPSTREAM" : "BLOCKED_AUTH";
        } else if (meta?.error) {
          checklistStatus = "BLOCKED_UPSTREAM";
        }
        const apiMetadata = typeValue === "API" ? meta?.metadata ?? null : null;
        const apiEndpoint =
          apiMetadata === null
            ? manifest?.apiUrl ?? ""
            : `${cleanText(apiMetadata.apiEp).replace(/\/$/u, "")}/${cleanText(apiMetadata.apiRes).replace(/^\//u, "")}`;
        records.push({
          externalId: `distribution:${item.datasetId}:${typeValue}:${sequence}`,
          recordType: `GYEONGGI_DISTRIBUTION_${typeValue}`,
          title: `${title} — ${typeValue}`,
          description: `${typeValue} access unit published by Gyeonggi Data Dream`,
          classification,
          providerCode,
          providerName,
          landingUrl: detailUrl(item.datasetId, sequence, typeValue),
          sourceModifiedAt: main.modifiedAt ?? manifest?.modifiedAt ?? null,
          payload: {
            hierarchy_level: typeValue === "API" ? "API_OPERATION" : "DISTRIBUTION",
            parent_dataset_external_id: `dataset:${item.datasetId}`,
            gyeonggi_dataset_id: item.datasetId,
            access_type: typeValue,
            access_sequence: sequence,
            api_endpoint: typeValue === "API" ? apiEndpoint : null,
            credential_env_var: typeValue === "API" ? "GYEONGGI_DATA_API_KEY" : null,
            metadata_url: meta?.metadataUrl ?? accessMetadataUrl(
              item.datasetId,
              sequence,
              accessDefinition(typeValue) as (typeof DATASET_ACCESS_DEFINITIONS)[number],
            ),
            metadata: stableGyeonggiAccessMetadata(meta?.metadata ?? null, typeValue),
            child_access_data_url: meta?.childDataUrl ?? null,
            child_access_data:
              meta?.childData === null || meta?.childData === undefined
                ? null
                : typeValue === "FILE" || typeValue === "LINK"
                  ? stableGyeonggiChildData(meta.childData, typeValue)
                  : meta.childData,
            metadata_collection_error: meta?.error ?? null,
            live_api_verification: meta?.liveApi ?? {
              attempted: false,
              verified: false,
              reason: options.apiKeyPresent
                ? "metadata not collected or verification limited"
                : "GYEONGGI_DATA_API_KEY is absent",
            },
            owner_manifest_record: manifest?.raw ?? null,
            data_go_aliases: aliases,
          },
          checklistStatus,
        });

        if (meta !== null && typeValue === "FILE") {
          for (const child of childRows(meta.childData)) {
            const fileSequence = integer(child.fileSeq, -1);
            if (fileSequence < 0) continue;
            records.push({
              externalId: `file-asset:${item.datasetId}:${sequence}:${fileSequence}`,
              recordType: "GYEONGGI_FILE_ASSET",
              title: `${title} — ${cleanText(child.viewFileNm) || `file ${fileSequence}`}`,
              description: "File asset enumerated by the official searchFileData endpoint",
              classification,
              providerCode,
              providerName,
              landingUrl: detailUrl(item.datasetId, sequence, "FILE"),
              sourceModifiedAt: main.modifiedAt,
              payload: {
                hierarchy_level: "FILE_ASSET",
                parent_distribution_external_id: `distribution:${item.datasetId}:FILE:${sequence}`,
                gyeonggi_dataset_id: item.datasetId,
                file_sequence: fileSequence,
                file_name: cleanText(child.viewFileNm),
                file_extension: cleanText(child.fileExt),
                file_size: integer(child.fileSize),
                raw: stableGyeonggiRawRecord(child),
              },
              checklistStatus: "ACCESS_EVIDENCE_READY",
            });
          }
        }
        if (meta !== null && typeValue === "LINK") {
          for (const child of childRows(meta.childData)) {
            const linkSequence = integer(child.linkSeq, -1);
            if (linkSequence < 0) continue;
            const linkUrl = cleanText(child.linkUrl);
            records.push({
              externalId: `link-target:${item.datasetId}:${sequence}:${linkSequence}`,
              recordType: "GYEONGGI_LINK_TARGET",
              title: `${title} — ${cleanText(child.linkExp) || `link ${linkSequence}`}`,
              description: "Link target enumerated by the official searchLinkData endpoint",
              classification,
              providerCode,
              providerName,
              landingUrl: linkUrl || detailUrl(item.datasetId, sequence, "LINK"),
              sourceModifiedAt: nullableText(child.regDttm) ?? main.modifiedAt,
              payload: {
                hierarchy_level: "LINK_TARGET",
                parent_distribution_external_id: `distribution:${item.datasetId}:LINK:${sequence}`,
                gyeonggi_dataset_id: item.datasetId,
                link_sequence: linkSequence,
                target_url: linkUrl,
                raw: stableGyeonggiRawRecord(child),
              },
              checklistStatus: "ACCESS_EVIDENCE_READY",
            });
          }
        }
      }
    }

    if (media !== null) {
      records.push({
        externalId: `distribution:${item.datasetId}:MULTIMEDIA:${media.accessSequence}`,
        recordType: "GYEONGGI_DISTRIBUTION_MULTIMEDIA",
        title: `${title} — MULTIMEDIA`,
        description: media.description,
        classification,
        providerCode,
        providerName,
        landingUrl:
          `https://data.gg.go.kr/portal/data/multimedia/selectMultimediaPage.do?infId=${encodeURIComponent(item.datasetId)}` +
          `&infSeq=${media.accessSequence}&mediaNo=${media.mediaNumber}`,
        sourceModifiedAt: media.registeredAt,
        payload: {
          hierarchy_level: "MULTIMEDIA_DISTRIBUTION",
          parent_dataset_external_id: `dataset:${item.datasetId}`,
          gyeonggi_dataset_id: item.datasetId,
          access_sequence: media.accessSequence,
          media_number: media.mediaNumber,
          content_type: media.contentType,
          image_count: media.imageCount,
          movie_count: media.movieCount,
          vr_ar_count: media.vrArCount,
          sound_count: media.soundCount,
          raw: stableGyeonggiRawRecord(media.raw),
        },
        checklistStatus: "ACCESS_EVIDENCE_READY",
      });
    }
  }

  for (const branch of options.cityBranches) {
    for (const row of branch.uniqueRows) {
      const manifest = cityManifestByKey.get(`${branch.city.code}\0${row.datasetId}`) ?? null;
      records.push({
        externalId: `city:${branch.city.code}:dataset:${row.datasetId}`,
        recordType: "GYEONGGI_CITY_DATASET_ASSOCIATION",
        title: `${branch.city.name} — ${row.title}`,
        description: "Official city-scoped dataset access unit",
        classification: [row.classificationName, row.subClassificationName]
          .filter(Boolean)
          .join(" > "),
        providerCode: branch.city.code,
        providerName: `경기도 ${branch.city.name}`,
        landingUrl:
          `https://data.gg.go.kr/portal/data/village/selectServicePage.do?infId=${encodeURIComponent(row.datasetId)}` +
          `&infSeq=${row.defaultAccessSequence}&sigunFlag=${branch.city.code}`,
        sourceModifiedAt: row.modifiedAt,
        payload: {
          hierarchy_level: "GEOGRAPHIC_DATASET_ACCESS",
          parent_dataset_external_id: `dataset:${row.datasetId}`,
          city_code: branch.city.code,
          city_name: branch.city.name,
          access_types: Object.keys(row.accesses).sort(),
          authenticated_city_manifest_record: manifest?.raw ?? null,
        },
        checklistStatus: "ACCESS_EVIDENCE_READY",
      });
    }
  }

  for (const branch of options.providerBranches) {
    records.push({
      externalId: `provider:${branch.provider.code}`,
      recordType: "GYEONGGI_PROVIDER",
      title: branch.provider.name,
      description: "Provider entry exposed by the official Gyeonggi Data Dream organization filter",
      classification: "PROVIDER_REGISTRY",
      providerCode: branch.provider.code,
      providerName: branch.provider.name,
      landingUrl: CATALOG_PAGE_URL,
      sourceModifiedAt: null,
      payload: {
        hierarchy_level: "PROVIDER",
        provider_code: branch.provider.code,
        provider_name: branch.provider.name,
        reported_access_count: branch.provider.reportedAccessCount,
        observed_dataset_count: branch.uniqueRows.length,
        observed_access_count: branch.observedAccessCount,
      },
      checklistStatus: "NON_DATA_RECORD_CONFIRMED",
    });
    for (const row of branch.uniqueRows) {
      records.push({
        externalId: `provider:${branch.provider.code}:dataset:${row.datasetId}`,
        recordType: "GYEONGGI_PROVIDER_DATASET_ASSOCIATION",
        title: `${branch.provider.name} — ${row.title}`,
        description: "Official provider-filter membership",
        classification: [row.classificationName, row.subClassificationName]
          .filter(Boolean)
          .join(" > "),
        providerCode: branch.provider.code,
        providerName: branch.provider.name,
        landingUrl: detailUrl(row.datasetId, row.defaultAccessSequence, "SHEET"),
        sourceModifiedAt: row.modifiedAt,
        payload: {
          hierarchy_level: "PROVIDER_DATASET_ASSOCIATION",
          parent_dataset_external_id: `dataset:${row.datasetId}`,
          parent_provider_external_id: `provider:${branch.provider.code}`,
          provider_code: branch.provider.code,
          provider_name: branch.provider.name,
          access_types: Object.keys(row.accesses).sort(),
          access_count: countCatalogAccesses(row),
        },
        checklistStatus: "ACCESS_EVIDENCE_READY",
      });
    }
  }

  const unique = uniqueBy(
    records,
    (record) => `${record.recordType}\0${record.externalId}`,
  );
  if (unique.duplicates.length > 0) {
    throw new Error(
      `inventory record key collision: ${unique.duplicates.slice(0, 20).join(", ")}`,
    );
  }
  return unique.unique.sort((left, right) =>
    `${left.recordType}\0${left.externalId}`.localeCompare(
      `${right.recordType}\0${right.externalId}`,
    ),
  );
}

async function main(): Promise<void> {
  const config = readConfig();
  const runId = `${SOURCE_ID}-${config.apiKey === "" ? "catalog" : "authenticated"}-${compactTimestamp()}`;
  const runDirectory = resolve(repositoryRoot, `inventory/raw/${SOURCE_ID}/${runId}`);
  const reportDirectory = resolve(repositoryRoot, "inventory/reports");
  const exportDirectory = resolve(repositoryRoot, "inventory/exports");
  const reportPath = resolve(reportDirectory, `${runId}.json`);
  const exportPath = resolve(exportDirectory, "gyeonggi-data-dream-access-units.json");
  mkdirSync(runDirectory, { recursive: true });
  mkdirSync(reportDirectory, { recursive: true });
  mkdirSync(exportDirectory, { recursive: true });

  const database = openInventoryDatabase();
  const epoch = database
    .prepare("SELECT epoch_id FROM census_epoch WHERE epoch_id = ?")
    .get(config.epochId);
  if (epoch === undefined) {
    database.close();
    throw new Error(`census epoch does not exist: ${config.epochId}`);
  }
  database
    .prepare(
      `INSERT INTO source_registry (
        source_id, name, official_owner, base_url, authority_level,
        collector_type, enumeration_url, auth_env_var, review_state, enabled,
        discovered_from, notes, last_checked_at
      ) VALUES (?, ?, ?, ?, 'AGGREGATOR', 'PAGE', ?, ?,
        'ENUMERATION_VERIFIED', 1, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        name = excluded.name,
        official_owner = excluded.official_owner,
        base_url = excluded.base_url,
        collector_type = excluded.collector_type,
        enumeration_url = excluded.enumeration_url,
        auth_env_var = excluded.auth_env_var,
        discovered_from = excluded.discovered_from,
        notes = excluded.notes,
        last_checked_at = excluded.last_checked_at`,
    )
    .run(
      SOURCE_ID,
      "경기데이터드림",
      "경기도",
      "https://data.gg.go.kr/",
      CATALOG_PAGE_URL,
      "GYEONGGI_DATA_API_KEY",
      "경기데이터드림 공식 전체목록·멀티미디어·31시군·보유기관 UI 및 서비스목록 API",
      "일반/AI학습/민간공익 데이터, 멀티미디어, 31개 시군, 보유기관, 7개 접근유형을 독립 경로로 열거한다. API 실제 호출은 인증키 검증과 분리한다.",
      utcNow(),
    );

  const limitedRun =
    config.maxPages !== null ||
    config.maxCities !== null ||
    config.maxProviders !== null ||
    config.skipCityAssociations ||
    config.skipProviderAssociations ||
    config.skipAccessMetadata ||
    config.accessMetadataLimit !== null ||
    config.liveApiLimit !== null;
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status, notes
      ) VALUES (?, ?, ?, ?, 'gyeonggi-owner-catalog-crawler-v1',
        'gyeonggi-json-html-parser-v1', ?, 'RUNNING', ?)`,
    )
    .run(
      runId,
      config.epochId,
      SOURCE_ID,
      limitedRun ? "REVIEW" : "FULL",
      utcNow(),
      config.apiKey === ""
        ? "Catalog enumeration can be complete, but live OpenAPI calls remain authentication-blocked."
        : "Authenticated owner-manifest and live OpenAPI verification enabled.",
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
  const artifacts: RawArtifactEvidence[] = [];
  const artifactLabelCounts = new Map<string, number>();

  const saveArtifact: SaveArtifact = (
    label,
    officialUrl,
    rawText,
    rowCount,
    mimeType = "application/json; charset=utf-8",
  ) => {
    const safeText = redactSecret(rawText, config.apiKey);
    const bytes = Buffer.from(safeText, "utf8");
    const digest = sha256(bytes);
    const count = (artifactLabelCounts.get(label) ?? 0) + 1;
    artifactLabelCounts.set(label, count);
    const finalLabel = count === 1 ? label : `${label}-${count}`;
    const extension = mimeType.includes("html") ? "html.gz" : "json.gz";
    const localFile = resolve(runDirectory, `${safeFilePart(finalLabel)}.${extension}`);
    writeFileSync(localFile, gzipSync(bytes, { level: 9 }));
    const evidence: RawArtifactEvidence = {
      label: finalLabel,
      officialUrl: redactSecret(officialUrl, config.apiKey),
      localPath: relative(repositoryRoot, localFile).replaceAll("\\", "/"),
      fetchedAt: utcNow(),
      mimeType,
      byteLength: bytes.length,
      sha256: digest,
      rowCount,
    };
    insertArtifact.run(
      sha256(`${SOURCE_ID}\0${digest}`),
      runId,
      SOURCE_ID,
      evidence.officialUrl,
      evidence.localPath,
      evidence.fetchedAt,
      evidence.mimeType,
      evidence.byteLength,
      evidence.sha256,
      evidence.rowCount,
    );
    insertOccurrence.run(
      sha256(`${runId}\0${evidence.localPath}\0${digest}`),
      runId,
      SOURCE_ID,
      evidence.sha256,
      evidence.officialUrl,
      evidence.localPath,
      evidence.fetchedAt,
      evidence.mimeType,
      evidence.byteLength,
      evidence.rowCount,
    );
    artifacts.push(evidence);
    return evidence;
  };

  try {
    console.log(`[${SOURCE_ID}] ${runId}: official surface discovery`);
    const staticUrls = [
      ["catalog-page", CATALOG_PAGE_URL, "text/html; charset=utf-8"],
      ["multimedia-page", MULTIMEDIA_PAGE_URL, "text/html; charset=utf-8"],
      ["city-page", CITY_PAGE_URL, "text/html; charset=utf-8"],
      ["provider-registry", PROVIDER_DATA_URL, "application/json; charset=utf-8"],
      ["terms", TERMS_URL, "text/html; charset=utf-8"],
      ["openapi-usage", OPEN_API_USAGE_URL, "text/html; charset=utf-8"],
      ["opendatalist-metadata", OPEN_DATA_LIST_META_URL, "application/json; charset=utf-8"],
      ["city-service-metadata", CITY_SERVICE_LIST_META_URL, "application/json; charset=utf-8"],
    ] as const;
    const staticResults = await mapConcurrent(
      staticUrls,
      Math.min(config.concurrency, staticUrls.length),
      async ([label, url, mimeType]) => {
        const raw = await fetchText(url);
        saveArtifact(label, url, raw, null, mimeType);
        return { label, url, raw };
      },
    );
    const staticByLabel = new Map(staticResults.map((result) => [result.label, result.raw]));
    const cities = parseGyeonggiCities(staticByLabel.get("city-page") ?? "");
    const providers = parseGyeonggiProviders(staticByLabel.get("provider-registry") ?? "");

    console.log(`[${SOURCE_ID}] main and category-partition catalog loops`);
    const mainCatalog = await enumerateCatalogBranch("catalog-all", {}, config, saveArtifact);
    const categoryBranches: CatalogBranchResult[] = [];
    for (const code of Object.keys(DATASET_CATEGORY_NAMES).sort()) {
      categoryBranches.push(
        await enumerateCatalogBranch(
          `catalog-category-${code}`,
          { category: code },
          config,
          saveArtifact,
        ),
      );
    }
    const multimedia = await enumerateMultimedia(config, saveArtifact);

    const typeFilterResults = await mapConcurrent(
      DATASET_ACCESS_DEFINITIONS,
      Math.min(config.concurrency, DATASET_ACCESS_DEFINITIONS.length),
      async (definition) => ({
        type: definition.type,
        branch: await enumerateCatalogBranch(
          `access-type-${definition.type}`,
          { srvCd: definition.filterCode },
          config,
          saveArtifact,
        ),
      }),
    );
    const typeFilterByType = new Map(
      typeFilterResults.map((result) => [result.type, result.branch]),
    );
    const typeTotals: Partial<Record<GyeonggiAccessType, number>> = {};
    for (const result of typeFilterResults) {
      typeTotals[result.type] = result.branch.reportedTotal;
    }
    typeTotals.MULTIMEDIA = multimedia.reportedTotal;

    console.log(`[${SOURCE_ID}] 31-city association loop`);
    let cityBranches: CityBranchResult[] = [];
    if (!config.skipCityAssociations) {
      cityBranches = await mapConcurrent(
        cities.slice(0, config.maxCities ?? cities.length),
        Math.min(4, config.concurrency),
        async (city) => ({
          ...(await enumerateCatalogBranch(
            `city-${city.code}`,
            { sigunFlag: city.code, sigunNm: city.name },
            config,
            saveArtifact,
          )),
          city,
        }),
      );
    }

    console.log(`[${SOURCE_ID}] official provider association loop`);
    let providerBranches: ProviderBranchResult[] = [];
    if (!config.skipProviderAssociations) {
      providerBranches = await mapConcurrent(
        providers.slice(0, config.maxProviders ?? providers.length),
        Math.min(8, config.concurrency),
        async (provider) => {
          const branch = await enumerateCatalogBranch(
            `provider-${provider.code}`,
            // orgCd is accepted by the official search endpoint and selects the
            // provider exactly. The UI's tagNm value also matches free-form tags,
            // which creates false provider associations for common names.
            { orgCd: provider.code },
            config,
            saveArtifact,
          );
          return {
            ...branch,
            provider,
            observedAccessCount: branch.uniqueRows.reduce(
              (sum, row) => sum + countCatalogAccesses(row),
              0,
            ),
          };
        },
      );
    }

    console.log(`[${SOURCE_ID}] owner API manifest loops`);
    const [openManifest, cityManifest] = await Promise.all([
      enumerateManifest("opendatalist", config, saveArtifact),
      enumerateManifest("Sigunsrvlist", config, saveArtifact),
    ]);

    const distributionDescriptors = mainCatalog.uniqueRows.flatMap((row) =>
      Object.entries(row.accesses).map(([type, sequence]) => ({
        datasetId: row.datasetId,
        type: type as Exclude<GyeonggiAccessType, "MULTIMEDIA">,
        sequence: sequence as number,
      })),
    );
    console.log(
      `[${SOURCE_ID}] access metadata: ${config.skipAccessMetadata ? "skipped" : `${Math.min(distributionDescriptors.length, config.accessMetadataLimit ?? distributionDescriptors.length)} units`}`,
    );
    const accessMetadata = await collectAccessMetadata(
      distributionDescriptors,
      config,
      saveArtifact,
    );

    const mainIds = new Set(mainCatalog.uniqueRows.map((row) => row.datasetId));
    const categoryRows = categoryBranches.flatMap((branch) => branch.uniqueRows);
    const categoryUnique = uniqueBy(categoryRows, (row) => row.datasetId);
    const categoryIds = new Set(categoryUnique.unique.map((row) => row.datasetId));
    const categoryByDataset = new Map<string, string>();
    const categoryMembershipDuplicates = new Set<string>();
    for (const branch of categoryBranches) {
      const code = branch.branch.slice(-1);
      for (const row of branch.uniqueRows) {
        if (categoryByDataset.has(row.datasetId)) categoryMembershipDuplicates.add(row.datasetId);
        categoryByDataset.set(row.datasetId, DATASET_CATEGORY_NAMES[code] ?? code);
      }
    }
    const multimediaIds = new Set(multimedia.uniqueRows.map((row) => row.datasetId));
    const portalUnionIds = new Set([...mainIds, ...multimediaIds]);
    const mediaOverlapIds = [...multimediaIds].filter((id) => mainIds.has(id)).sort();
    const accessObserved: Partial<Record<GyeonggiAccessType, number>> = {};
    for (const definition of DATASET_ACCESS_DEFINITIONS) {
      accessObserved[definition.type] = mainCatalog.uniqueRows.filter(
        (row) => row.accesses[definition.type] !== undefined,
      ).length;
    }
    accessObserved.MULTIMEDIA = multimedia.uniqueRows.length;

    const accessFilterAnomalies = new Map<
      Exclude<GyeonggiAccessType, "MULTIMEDIA">,
      { onlyInFilter: string[]; onlyInSequenceFields: string[]; filterComplete: boolean }
    >();
    for (const definition of DATASET_ACCESS_DEFINITIONS) {
      const branch = typeFilterByType.get(definition.type);
      if (branch === undefined) throw new Error(`missing ${definition.type} filter branch`);
      const filterIds = new Set(branch.uniqueRows.map((row) => row.datasetId));
      const sequenceIds = new Set(
        mainCatalog.uniqueRows
          .filter((row) => row.accesses[definition.type] !== undefined)
          .map((row) => row.datasetId),
      );
      accessFilterAnomalies.set(definition.type, {
        onlyInFilter: sortedSetDifference(filterIds, sequenceIds),
        onlyInSequenceFields: sortedSetDifference(sequenceIds, filterIds),
        filterComplete: branch.complete,
      });
    }

    const categoryLoopStable =
      mainCatalog.complete &&
      categoryBranches.every((branch) => branch.complete) &&
      categoryMembershipDuplicates.size === 0 &&
      sortedSetDifference(mainIds, categoryIds).length === 0 &&
      sortedSetDifference(categoryIds, mainIds).length === 0;
    const portalUnionReconciled =
      mainCatalog.complete &&
      multimedia.complete &&
      portalUnionIds.size === openManifest.reportedTotal;
    const accessCountsReconciled = DATASET_ACCESS_DEFINITIONS.every((definition) => {
      const anomaly = accessFilterAnomalies.get(definition.type);
      return (
        anomaly?.filterComplete === true &&
        anomaly.onlyInFilter.length === 0 &&
        anomaly.onlyInSequenceFields.length === 0
      );
    });
    const selectedAllCities =
      !config.skipCityAssociations && cityBranches.length === cities.length;
    const cityAssociationCount = cityBranches.reduce(
      (sum, branch) => sum + branch.uniqueRows.length,
      0,
    );
    const citiesReconciled =
      selectedAllCities &&
      cityBranches.every((branch) => branch.complete) &&
      cityAssociationCount === cityManifest.reportedTotal;
    const selectedAllProviders =
      !config.skipProviderAssociations && providerBranches.length === providers.length;
    const providerMismatches = providerBranches
      .filter(
        (branch) =>
          !branch.complete ||
          branch.provider.reportedAccessCount !== branch.observedAccessCount,
      )
      .map((branch) => ({
        provider_code: branch.provider.code,
        provider_name: branch.provider.name,
        reported_access_count: branch.provider.reportedAccessCount,
        observed_access_count: branch.observedAccessCount,
        observed_dataset_count: branch.uniqueRows.length,
      }));
    const providersReconciled = selectedAllProviders && providerMismatches.length === 0;
    const metadataErrors = accessMetadata.filter((result) => result.error !== null);
    const accessMetadataComplete =
      !config.skipAccessMetadata &&
      config.accessMetadataLimit === null &&
      accessMetadata.length === distributionDescriptors.length &&
      metadataErrors.length === 0;
    const apiMetadata = accessMetadata.filter((result) => result.type === "API");
    const apiLiveFailures = apiMetadata.filter(
      (result) => result.liveApi.attempted && !result.liveApi.verified,
    );
    const apiLiveComplete =
      config.apiKey !== "" &&
      config.verifyLiveApi &&
      config.liveApiLimit === null &&
      apiMetadata.length === (accessObserved.API ?? 0) &&
      apiMetadata.every((result) => result.liveApi.attempted && result.liveApi.verified);
    const catalogEnumerationComplete =
      categoryLoopStable &&
      portalUnionReconciled &&
      accessCountsReconciled &&
      citiesReconciled &&
      providersReconciled;

    const dataGoAliases = loadDataGoAliases(database);
    const records = buildInventoryRecords({
      mainRows: mainCatalog.uniqueRows,
      multimediaRows: multimedia.uniqueRows,
      categoryByDataset,
      providerBranches,
      cityBranches,
      openManifestRows: openManifest.uniqueRows,
      cityManifestRows: cityManifest.uniqueRows,
      accessMetadata,
      dataGoAliases,
      apiKeyPresent: config.apiKey !== "",
    });

    let newCount = 0;
    let changedCount = 0;
    let missingCount = 0;
    const observationIds = new Set<string>();
    const mutableChecklistStatuses = new Set([
      "UNASSESSED",
      "ACCESS_EVIDENCE_READY",
      "LIVE_VERIFIED",
      "STALE",
      "BLOCKED_AUTH",
      "BLOCKED_UPSTREAM",
      "IMPLEMENTATION_FAILED",
      "NON_DATA_RECORD_CONFIRMED",
    ]);
    const selectObservation = database.prepare(
      `SELECT observation_id, payload_sha256
       FROM source_observation
       WHERE source_id = ? AND external_id = ? AND record_type = ?`,
    );
    const insertObservation = database.prepare(
      `INSERT INTO source_observation (
        observation_id, source_id, external_id, record_type, title,
        description, classification, provider_code, provider_name,
        landing_url, source_modified_at, payload_json, payload_sha256,
        active_in_source, first_seen_at, last_seen_at, first_run_id, last_run_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    );
    const updateObservation = database.prepare(
      `UPDATE source_observation SET
        title = ?, description = ?, classification = ?, provider_code = ?,
        provider_name = ?, landing_url = ?, source_modified_at = ?,
        payload_json = ?, payload_sha256 = ?, active_in_source = 1,
        last_seen_at = ?, last_run_id = ?
       WHERE observation_id = ?`,
    );
    const insertSnapshot = database.prepare(
      `INSERT OR IGNORE INTO source_snapshot_member (run_id, observation_id)
       VALUES (?, ?)`,
    );
    const selectChecklist = database.prepare(
      "SELECT status FROM mcp_checklist WHERE observation_id = ?",
    );
    const insertChecklist = database.prepare(
      `INSERT INTO mcp_checklist (
        observation_id, status, evidence_json, updated_at
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(observation_id) DO UPDATE SET
        status = excluded.status,
        evidence_json = excluded.evidence_json,
        updated_at = excluded.updated_at`,
    );

    database.exec("BEGIN IMMEDIATE");
    try {
      for (const record of records) {
        const observationId = sha256(
          `${SOURCE_ID}\0${record.externalId}\0${record.recordType}`,
        );
        observationIds.add(observationId);
        const payloadJson = JSON.stringify(record.payload);
        const payloadHash = sha256(payloadJson);
        const existing = selectObservation.get(
          SOURCE_ID,
          record.externalId,
          record.recordType,
        ) as { observation_id: string; payload_sha256: string } | undefined;
        const now = utcNow();
        if (existing === undefined) {
          insertObservation.run(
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
          newCount += 1;
        } else {
          if (existing.payload_sha256 !== payloadHash) changedCount += 1;
          updateObservation.run(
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
            runId,
            observationId,
          );
        }
        insertSnapshot.run(runId, observationId);
        const checklist = selectChecklist.get(observationId) as { status: string } | undefined;
        const desiredStatus =
          checklist === undefined || mutableChecklistStatuses.has(checklist.status)
            ? record.checklistStatus
            : checklist.status;
        insertChecklist.run(
          observationId,
          desiredStatus,
          JSON.stringify([
            {
              run_id: runId,
              source_id: SOURCE_ID,
              landing_url: record.landingUrl,
              catalog_enumeration_complete: catalogEnumerationComplete,
              live_api_auth_present: config.apiKey !== "",
            },
          ]),
          now,
        );
      }
      if (catalogEnumerationComplete && accessMetadataComplete) {
        const activeRows = database
          .prepare(
            `SELECT observation_id FROM source_observation
             WHERE source_id = ? AND active_in_source = 1`,
          )
          .all(SOURCE_ID) as Array<{ observation_id: string }>;
        const missingIds = activeRows
          .map((row) => row.observation_id)
          .filter((id) => !observationIds.has(id));
        missingCount = missingIds.length;
        const deactivate = database.prepare(
          "UPDATE source_observation SET active_in_source = 0 WHERE observation_id = ?",
        );
        for (const id of missingIds) deactivate.run(id);
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }

    const reconciliationRows: Array<{
      metric: string;
      reported: number;
      observed: number;
      status: "OPEN" | "EVIDENCE_ACCEPTED" | "RESOLVED";
      reason: string;
      evidence: unknown[];
    }> = [];
    function addReconciliation(
      metric: string,
      reported: number,
      observed: number,
      resolved: boolean,
      reason: string,
      evidence: unknown[] = [],
    ): void {
      reconciliationRows.push({
        metric,
        reported,
        observed,
        status: resolved ? "RESOLVED" : "OPEN",
        reason,
        evidence,
      });
    }
    addReconciliation(
      "general_catalog_dataset_total",
      mainCatalog.reportedTotal,
      mainCatalog.uniqueRows.length,
      mainCatalog.complete,
      "Official unfiltered UI total versus unique infId values across every page.",
    );
    addReconciliation(
      "category_partition_dataset_total",
      mainCatalog.reportedTotal,
      categoryUnique.unique.length,
      categoryLoopStable,
      "Independent D/I/P category partition must have zero symmetric difference with the unfiltered list.",
    );
    addReconciliation(
      "owner_manifest_portal_union_total",
      openManifest.reportedTotal,
      portalUnionIds.size,
      portalUnionReconciled,
      "General catalog union multimedia catalog must equal opendatalist list_total_count.",
      [{ multimedia_overlap_ids: mediaOverlapIds }],
    );
    addReconciliation(
      "city_dataset_association_total",
      cityManifest.reportedTotal,
      cityAssociationCount,
      citiesReconciled,
      "Sum of all 31 official sigunFlag UI branches versus Sigunsrvlist list_total_count.",
    );
    for (const definition of DATASET_ACCESS_DEFINITIONS) {
      const anomaly = accessFilterAnomalies.get(definition.type);
      addReconciliation(
        `access_type_${definition.type.toLowerCase()}_dataset_total`,
        typeTotals[definition.type] ?? 0,
        accessObserved[definition.type] ?? 0,
        anomaly?.filterComplete === true &&
          anomaly.onlyInFilter.length === 0 &&
          anomaly.onlyInSequenceFields.length === 0,
        "Every page of the official service-type filter versus access sequence fields in the full catalog.",
        anomaly === undefined
          ? []
          : [
              {
                filter_complete: anomaly.filterComplete,
                only_in_service_filter: anomaly.onlyInFilter,
                only_in_sequence_fields: anomaly.onlyInSequenceFields,
              },
            ],
      );
    }
    addReconciliation(
      "provider_registry_access_total",
      providers.reduce((sum, provider) => sum + provider.reportedAccessCount, 0),
      providerBranches.reduce((sum, branch) => sum + branch.observedAccessCount, 0),
      providersReconciled,
      "Each provider popup infCnt is reconciled against service-type flags in its exact official orgCd dataset branch; residual deltas are retained as upstream registry discrepancies.",
      providerMismatches,
    );

    const selectReconciliation = database.prepare(
      `SELECT reported_value, observed_value, consecutive_identical_full_runs
       FROM count_reconciliation
       WHERE epoch_id = ? AND source_id = ? AND metric_name = ?`,
    );
    const upsertReconciliation = database.prepare(
      `INSERT INTO count_reconciliation (
        reconciliation_id, epoch_id, source_id, metric_name, reported_value,
        observed_value, delta, status, consecutive_identical_full_runs,
        reason, evidence_json, first_run_id, last_run_id, created_at, updated_at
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
    );
    for (const row of reconciliationRows) {
      const previous = selectReconciliation.get(
        config.epochId,
        SOURCE_ID,
        row.metric,
      ) as
        | {
            reported_value: number;
            observed_value: number;
            consecutive_identical_full_runs: number;
          }
        | undefined;
      const consecutive =
        !limitedRun &&
        previous !== undefined &&
        previous.reported_value === row.reported &&
        previous.observed_value === row.observed
          ? previous.consecutive_identical_full_runs + 1
          : 1;
      const now = utcNow();
      upsertReconciliation.run(
        sha256(`${config.epochId}\0${SOURCE_ID}\0${row.metric}`),
        config.epochId,
        SOURCE_ID,
        row.metric,
        row.reported,
        row.observed,
        row.observed - row.reported,
        row.status,
        consecutive,
        row.reason,
        JSON.stringify([{ run_id: runId }, ...row.evidence]),
        runId,
        runId,
        now,
        now,
      );
    }

    const runComplete =
      catalogEnumerationComplete &&
      accessMetadataComplete &&
      openManifest.complete &&
      cityManifest.complete &&
      apiLiveComplete;
    const runStatus = runComplete ? "COMPLETE" : "PARTIAL";
    const artifactAggregateHash = sha256(
      artifacts.map((artifact) => artifact.sha256).sort().join("\n"),
    );
    const fetchedCount =
      mainCatalog.rows.length +
      categoryBranches.reduce((sum, branch) => sum + branch.rows.length, 0) +
      multimedia.rows.length +
      cityBranches.reduce((sum, branch) => sum + branch.rows.length, 0) +
      providerBranches.reduce((sum, branch) => sum + branch.rows.length, 0) +
      openManifest.rows.length +
      cityManifest.rows.length +
      accessMetadata.length;
    const fatalErrorCount = metadataErrors.length + apiLiveFailures.length;
    database
      .prepare(
        `UPDATE crawl_run SET
          finished_at = ?, status = ?, reported_total = ?, fetched_count = ?,
          unique_count = ?, new_count = ?, changed_count = ?, missing_count = ?,
          fatal_error_count = ?, artifact_sha256 = ?, notes = ?
         WHERE run_id = ?`,
      )
      .run(
        utcNow(),
        runStatus,
        openManifest.reportedTotal,
        fetchedCount,
        records.length,
        newCount,
        changedCount,
        missingCount,
        fatalErrorCount,
        artifactAggregateHash,
        JSON.stringify({
          catalog_enumeration_complete: catalogEnumerationComplete,
          access_metadata_complete: accessMetadataComplete,
          owner_manifest_authenticated: config.apiKey !== "",
          live_api_complete: apiLiveComplete,
          partial_reasons: [
            ...(!catalogEnumerationComplete ? ["CATALOG_RECONCILIATION_OPEN"] : []),
            ...(!accessMetadataComplete ? ["ACCESS_METADATA_INCOMPLETE"] : []),
            ...(config.apiKey === "" ? ["BLOCKED_AUTH:GYEONGGI_DATA_API_KEY"] : []),
            ...(config.apiKey !== "" && !apiLiveComplete ? ["LIVE_API_VERIFICATION_INCOMPLETE"] : []),
          ],
        }),
        runId,
      );

    const checklistCounts = Object.fromEntries(
      (
        database
          .prepare(
            `SELECT m.status, COUNT(*) AS count
             FROM mcp_checklist m
             JOIN source_observation o ON o.observation_id = m.observation_id
             WHERE o.source_id = ? AND o.active_in_source = 1
             GROUP BY m.status ORDER BY m.status`,
          )
          .all(SOURCE_ID) as Array<{ status: string; count: number }>
      ).map((row) => [row.status, row.count]),
    );
    const aliasStats = records
      .filter((record) => record.recordType === "GYEONGGI_DATASET")
      .map((record) => {
        const aliases = record.payload.data_go_aliases;
        return Array.isArray(aliases) ? aliases.length : 0;
      });
    const report = {
      run_id: runId,
      source_id: SOURCE_ID,
      epoch_id: config.epochId,
      status: runStatus,
      generated_at: utcNow(),
      scope: {
        official_terms_url: TERMS_URL,
        declared_scope:
          "Gyeonggi Province headquarters/offices, affiliated institutions/public corporations, and all 31 cities/counties",
        catalog_classes: DATASET_CATEGORY_NAMES,
        access_types: [...DATASET_ACCESS_DEFINITIONS.map((item) => item.type), "MULTIMEDIA"],
      },
      authentication: {
        env_var: "GYEONGGI_DATA_API_KEY",
        present: config.apiKey !== "",
        catalog_enumeration_requires_key: false,
        owner_manifest_full_rows_requires_key: true,
        actual_api_calls_require_key: true,
        actual_api_verification_complete: apiLiveComplete,
      },
      loop_test: {
        main_catalog_unique: mainCatalog.uniqueRows.length,
        category_partition_unique: categoryUnique.unique.length,
        only_in_main: sortedSetDifference(mainIds, categoryIds),
        only_in_category_partition: sortedSetDifference(categoryIds, mainIds),
        duplicate_category_memberships: [...categoryMembershipDuplicates].sort(),
        stable: categoryLoopStable,
      },
      catalog: {
        main_reported_total: mainCatalog.reportedTotal,
        main_unique: mainCatalog.uniqueRows.length,
        multimedia_reported_total: multimedia.reportedTotal,
        multimedia_unique: multimedia.uniqueRows.length,
        multimedia_overlap_count: mediaOverlapIds.length,
        multimedia_overlap_ids: mediaOverlapIds,
        portal_union_unique: portalUnionIds.size,
        owner_manifest_reported_total: openManifest.reportedTotal,
        owner_manifest_rows_collected: openManifest.uniqueRows.length,
        owner_manifest_sample_limited: openManifest.sampleLimited,
        enumeration_complete: catalogEnumerationComplete,
      },
      categories: Object.fromEntries(
        categoryBranches.map((branch) => [
          DATASET_CATEGORY_NAMES[branch.branch.slice(-1)] ?? branch.branch,
          {
            reported_total: branch.reportedTotal,
            unique: branch.uniqueRows.length,
            complete: branch.complete,
          },
        ]),
      ),
      access_types: Object.fromEntries(
        [...DATASET_ACCESS_DEFINITIONS.map((item) => item.type), "MULTIMEDIA" as const].map(
          (type) => {
            const anomaly =
              type === "MULTIMEDIA" ? undefined : accessFilterAnomalies.get(type);
            return [
              type,
              {
                reported_total: typeTotals[type] ?? 0,
                observed_dataset_count: accessObserved[type] ?? 0,
                filter_unique_count:
                  type === "MULTIMEDIA"
                    ? multimedia.uniqueRows.length
                    : typeFilterByType.get(type)?.uniqueRows.length ?? 0,
                filter_complete:
                  type === "MULTIMEDIA"
                    ? multimedia.complete
                    : anomaly?.filterComplete ?? false,
                only_in_service_filter: anomaly?.onlyInFilter ?? [],
                only_in_sequence_fields: anomaly?.onlyInSequenceFields ?? [],
                reconciled:
                  type === "MULTIMEDIA"
                    ? multimedia.complete
                    : anomaly?.filterComplete === true &&
                      anomaly.onlyInFilter.length === 0 &&
                      anomaly.onlyInSequenceFields.length === 0,
              },
            ];
          },
        ),
      ),
      cities: {
        official_city_count: cities.length,
        branches_collected: cityBranches.length,
        association_reported_total: cityManifest.reportedTotal,
        association_observed_total: cityAssociationCount,
        reconciled: citiesReconciled,
        rows: cityBranches.map((branch) => ({
          code: branch.city.code,
          name: branch.city.name,
          reported_total: branch.reportedTotal,
          unique: branch.uniqueRows.length,
          complete: branch.complete,
        })),
      },
      providers: {
        official_provider_count: providers.length,
        branches_collected: providerBranches.length,
        reconciled: providersReconciled,
        mismatches: providerMismatches,
        rows: providerBranches.map((branch) => ({
          code: branch.provider.code,
          name: branch.provider.name,
          reported_access_count: branch.provider.reportedAccessCount,
          observed_access_count: branch.observedAccessCount,
          observed_dataset_count: branch.uniqueRows.length,
          complete: branch.complete,
        })),
      },
      access_metadata: {
        expected_distributions: distributionDescriptors.length,
        collected: accessMetadata.length,
        errors: metadataErrors.map((result) => ({ key: result.key, error: result.error })),
        complete: accessMetadataComplete,
        file_assets: records.filter((record) => record.recordType === "GYEONGGI_FILE_ASSET").length,
        link_targets: records.filter((record) => record.recordType === "GYEONGGI_LINK_TARGET").length,
      },
      live_api: {
        api_distributions: accessObserved.API ?? 0,
        attempted: apiMetadata.filter((result) => result.liveApi.attempted).length,
        verified: apiMetadata.filter((result) => result.liveApi.verified).length,
        failures: apiLiveFailures.map((result) => ({
          key: result.key,
          code: result.liveApi.resultCode,
          message: result.liveApi.resultMessage,
          error: result.liveApi.error,
        })),
      },
      data_go_aliases: {
        matched_datasets: aliasStats.filter((count) => count > 0).length,
        ambiguous_datasets: aliasStats.filter((count) => count > 1).length,
        total_candidates_preserved: aliasStats.reduce((sum, count) => sum + count, 0),
      },
      inventory: {
        record_count: records.length,
        new_count: newCount,
        changed_count: changedCount,
        missing_count: missingCount,
        checklist_counts: checklistCounts,
      },
      reconciliation: reconciliationRows,
      raw_evidence: {
        artifact_count: artifacts.length,
        aggregate_sha256: artifactAggregateHash,
        artifacts: artifacts.map((artifact) => ({
          label: artifact.label,
          official_url: artifact.officialUrl,
          local_path: artifact.localPath,
          sha256: artifact.sha256,
          row_count: artifact.rowCount,
        })),
      },
    };
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    if (catalogEnumerationComplete) {
      const exportRows = records
        .filter(
          (record) =>
            record.recordType === "GYEONGGI_DATASET" ||
            record.recordType.startsWith("GYEONGGI_DISTRIBUTION_") ||
            record.recordType === "GYEONGGI_FILE_ASSET" ||
            record.recordType === "GYEONGGI_LINK_TARGET",
        )
        .map((record) => ({
          external_id: record.externalId,
          record_type: record.recordType,
          title: record.title,
          provider_code: record.providerCode,
          provider_name: record.providerName,
          landing_url: record.landingUrl,
          checklist_status: record.checklistStatus,
          parent_external_id:
            record.payload.parent_dataset_external_id ??
            record.payload.parent_distribution_external_id ??
            null,
        }));
      writeFileSync(
        exportPath,
        `${JSON.stringify(
          {
            generated_at: utcNow(),
            source_id: SOURCE_ID,
            run_id: runId,
            dataset_count: portalUnionIds.size,
            city_association_count: cityAssociationCount,
            provider_count: providers.length,
            access_units: exportRows,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    }
    console.log(
      JSON.stringify(
        {
          run_id: runId,
          status: runStatus,
          catalog_enumeration_complete: catalogEnumerationComplete,
          dataset_count: portalUnionIds.size,
          city_association_count: cityAssociationCount,
          provider_count: providers.length,
          inventory_records: records.length,
          access_metadata_complete: accessMetadataComplete,
          live_api_complete: apiLiveComplete,
          report: relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
        },
        null,
        2,
      ),
    );
  } catch (error) {
    const message = redactSecret(String(error), config.apiKey);
    database
      .prepare(
        `UPDATE crawl_run SET finished_at = ?, status = 'FAILED',
          fatal_error_count = fatal_error_count + 1, notes = ?
         WHERE run_id = ?`,
      )
      .run(utcNow(), message, runId);
    throw error;
  } finally {
    database.close();
  }
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(redactSecret(String(error), process.env.GYEONGGI_DATA_API_KEY ?? ""));
    process.exitCode = 1;
  });
}
