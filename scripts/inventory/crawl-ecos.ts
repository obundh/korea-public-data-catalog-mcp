import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

const SOURCE_ID = "ecos";
const API_ORIGIN = "https://ecos.bok.or.kr";
const API_DOCUMENTATION_URL = "https://ecos.bok.or.kr/api/";
const STATISTICAL_CODE_SEARCH_URL =
  "https://ecos.bok.or.kr/api/#/DevGuide/StatisticalCodeSearch";
const TABLE_SERVICE = "StatisticTableList";
const ITEM_SERVICE = "StatisticItemList";
const SEARCH_SERVICE = "StatisticSearch";
const RECORD_TYPES = [
  "ECOS_STATISTICAL_TABLE",
  "ECOS_STATISTICAL_ITEM",
  "ECOS_STATISTIC_SEARCH_OPERATION",
] as const;

type EcosRecordType = (typeof RECORD_TYPES)[number];

export interface EcosTableRow {
  parentStatCode: string;
  statCode: string;
  statName: string;
  cycle: string | null;
  searchable: boolean;
  organizationName: string | null;
}

export interface EcosItemRow {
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

export interface EcosPage<T> {
  reportedTotal: number;
  rows: T[];
  resultCode: string | null;
  resultMessage: string | null;
}

export interface TableTreeAudit {
  inputRows: number;
  uniqueStatCodes: number;
  exactDuplicateRows: number;
  conflictingDuplicateStatCodes: string[];
  rootStatCodes: string[];
  missingParentReferences: Array<{
    stat_code: string;
    parent_stat_code: string;
  }>;
  cycleStatCodes: string[];
  unreachableStatCodes: string[];
  reconciled: boolean;
}

export interface ItemTreeAudit {
  inputRows: number;
  uniqueItemKeys: number;
  exactDuplicateRows: number;
  conflictingDuplicateItemKeys: string[];
  missingParentReferences: Array<{
    item_key: string;
    parent_item_code: string;
  }>;
  cycleItemKeys: string[];
  unreachableItemKeys: string[];
  reconciled: boolean;
}

interface CollectorConfig {
  epochId: string;
  credential: string;
  authenticated: boolean;
  pageSize: number;
  maxTablePages: number | null;
  maxItemTables: number | null;
  maxItemPagesPerTable: number | null;
  explicitCapConfigured: boolean;
  concurrency: number;
  requestDelayMs: number;
}

interface SavedArtifact {
  officialUrl: string;
  localPath: string;
  fetchedAt: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  rowCount: number;
}

interface PageAudit {
  page: number;
  start: number;
  end: number;
  reported_total: number;
  returned_rows: number;
  artifact_sha256: string;
  artifact_path: string;
}

interface ItemBranchResult {
  table: EcosTableRow;
  rows: EcosItemRow[];
  uniqueRows: EcosItemRow[];
  reportedTotal: number;
  pagesExpected: number;
  pagesRequested: number;
  capped: boolean;
  totalsConsistent: boolean;
  fetchedCountReconciled: boolean;
  uniqueCountReconciled: boolean;
  branchCodesReconciled: boolean;
  treeAudit: ItemTreeAudit;
  pageAudits: PageAudit[];
  responseCodes: string[];
  complete: boolean;
}

interface InventoryRecord {
  externalId: string;
  recordType: EcosRecordType;
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
}

interface PersistResult {
  newCount: number;
  changedCount: number;
  missingCount: number;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalizeEcosPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeEcosPayload);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .sort(compareStrings)
      .map((key) => [key, canonicalizeEcosPayload(object[key])]),
  );
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeEcosPayload(value));
}

function requireObject(
  value: unknown,
  context: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${context} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(
  object: Record<string, unknown>,
  key: string,
  context: string,
): string {
  const value = object[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${context}.${key} must be a nonempty string`);
  }
  return value.trim();
}

function optionalString(
  object: Record<string, unknown>,
  key: string,
  context: string,
): string | null {
  const value = object[key];
  if (value === null || value === undefined || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(`${context}.${key} must be a string or null`);
  }
  return value.trim() || null;
}

function optionalScalarString(
  object: Record<string, unknown>,
  key: string,
  context: string,
): string | null {
  const value = object[key];
  if (value === null || value === undefined || value === "") {
    return null;
  }
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${context}.${key} must be a scalar or null`);
  }
  return String(value).trim() || null;
}

function nonnegativeInteger(
  value: unknown,
  context: string,
): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${context} must be a nonnegative integer`);
  }
  return parsed;
}

function parseEnvelope(
  rawText: string,
  serviceName: string,
): {
  total: number;
  rows: unknown[];
  resultCode: string | null;
  resultMessage: string | null;
} {
  const root = requireObject(JSON.parse(rawText) as unknown, "ECOS response");
  const serviceValue = root[serviceName];
  if (serviceValue !== undefined) {
    const service = requireObject(serviceValue, serviceName);
    const rows = service.row;
    if (!Array.isArray(rows)) {
      throw new Error(`${serviceName}.row must be an array`);
    }
    return {
      total: nonnegativeInteger(
        service.list_total_count,
        `${serviceName}.list_total_count`,
      ),
      rows,
      resultCode: null,
      resultMessage: null,
    };
  }

  const result = requireObject(root.RESULT, "ECOS RESULT");
  const code = requiredString(result, "CODE", "ECOS RESULT");
  const message = requiredString(result, "MESSAGE", "ECOS RESULT");
  if (code === "INFO-200") {
    return {
      total: 0,
      rows: [],
      resultCode: code,
      resultMessage: message,
    };
  }
  throw new Error(`ECOS API ${code}: ${message}`);
}

export function parseTableListResponse(
  rawText: string,
): EcosPage<EcosTableRow> {
  const envelope = parseEnvelope(rawText, TABLE_SERVICE);
  const rows = envelope.rows.map((value, index): EcosTableRow => {
    const context = `${TABLE_SERVICE}.row[${index}]`;
    const row = requireObject(value, context);
    const searchFlag = requiredString(row, "SRCH_YN", context);
    if (searchFlag !== "Y" && searchFlag !== "N") {
      throw new Error(`${context}.SRCH_YN must be Y or N`);
    }
    return {
      parentStatCode: requiredString(row, "P_STAT_CODE", context),
      statCode: requiredString(row, "STAT_CODE", context),
      statName: requiredString(row, "STAT_NAME", context),
      cycle: optionalString(row, "CYCLE", context),
      searchable: searchFlag === "Y",
      organizationName: optionalString(row, "ORG_NAME", context),
    };
  });
  return {
    reportedTotal: envelope.total,
    rows,
    resultCode: envelope.resultCode,
    resultMessage: envelope.resultMessage,
  };
}

export function parseItemListResponse(
  rawText: string,
): EcosPage<EcosItemRow> {
  const envelope = parseEnvelope(rawText, ITEM_SERVICE);
  const rows = envelope.rows.map((value, index): EcosItemRow => {
    const context = `${ITEM_SERVICE}.row[${index}]`;
    const row = requireObject(value, context);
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
      weight: optionalScalarString(row, "WEIGHT", context),
    };
  });
  return {
    reportedTotal: envelope.total,
    rows,
    resultCode: envelope.resultCode,
    resultMessage: envelope.resultMessage,
  };
}

function tableRowKey(row: EcosTableRow): string {
  return row.statCode;
}

function itemRowKey(row: EcosItemRow): string {
  return `${row.statCode}\0${row.groupCode}\0${row.itemCode}\0${row.cycle}`;
}

function itemLocalKey(row: EcosItemRow): string {
  return `${row.groupCode}\0${row.cycle}\0${row.itemCode}`;
}

function uniqueRows<T>(
  rows: readonly T[],
  keyOf: (row: T) => string,
): {
  rows: T[];
  exactDuplicates: number;
  conflictingKeys: string[];
} {
  const values = new Map<string, { canonical: string; row: T }>();
  let exactDuplicates = 0;
  const conflicts = new Set<string>();
  for (const row of rows) {
    const key = keyOf(row);
    const canonical = canonicalJson(row);
    const previous = values.get(key);
    if (previous === undefined) {
      values.set(key, { canonical, row });
    } else if (previous.canonical === canonical) {
      exactDuplicates += 1;
    } else {
      conflicts.add(key);
    }
  }
  return {
    rows: [...values.values()].map((value) => value.row),
    exactDuplicates,
    conflictingKeys: [...conflicts].sort(compareStrings),
  };
}

export function auditTableTree(rows: readonly EcosTableRow[]): TableTreeAudit {
  const deduplicated = uniqueRows(rows, tableRowKey);
  const byCode = new Map(
    deduplicated.rows.map((row) => [row.statCode, row]),
  );
  const roots = deduplicated.rows
    .filter((row) => row.parentStatCode === "*")
    .map((row) => row.statCode)
    .sort(compareStrings);
  const missingParentReferences = deduplicated.rows
    .filter(
      (row) =>
        row.parentStatCode !== "*" && !byCode.has(row.parentStatCode),
    )
    .map((row) => ({
      stat_code: row.statCode,
      parent_stat_code: row.parentStatCode,
    }))
    .sort((left, right) => compareStrings(left.stat_code, right.stat_code));

  const children = new Map<string, string[]>();
  for (const row of deduplicated.rows) {
    const values = children.get(row.parentStatCode) ?? [];
    values.push(row.statCode);
    children.set(row.parentStatCode, values);
  }
  for (const values of children.values()) {
    values.sort(compareStrings);
  }
  const reachable = new Set<string>();
  const frontier = [...roots];
  while (frontier.length > 0) {
    const code = frontier.pop() as string;
    if (reachable.has(code)) {
      continue;
    }
    reachable.add(code);
    frontier.push(...(children.get(code) ?? []));
  }

  const cycleCodes = new Set<string>();
  for (const row of deduplicated.rows) {
    const path: string[] = [];
    const indexes = new Map<string, number>();
    let cursor: string | null = row.statCode;
    while (cursor !== null && cursor !== "*") {
      const cycleStart = indexes.get(cursor);
      if (cycleStart !== undefined) {
        for (const code of path.slice(cycleStart)) {
          cycleCodes.add(code);
        }
        break;
      }
      indexes.set(cursor, path.length);
      path.push(cursor);
      const node = byCode.get(cursor);
      cursor = node?.parentStatCode ?? null;
    }
  }
  const unreachable = [...byCode.keys()]
    .filter((code) => !reachable.has(code))
    .sort(compareStrings);
  const conflictingDuplicateStatCodes = deduplicated.conflictingKeys;
  const cycleStatCodes = [...cycleCodes].sort(compareStrings);
  const reconciled =
    deduplicated.rows.length === rows.length &&
    conflictingDuplicateStatCodes.length === 0 &&
    roots.length > 0 &&
    missingParentReferences.length === 0 &&
    cycleStatCodes.length === 0 &&
    unreachable.length === 0;
  return {
    inputRows: rows.length,
    uniqueStatCodes: deduplicated.rows.length,
    exactDuplicateRows: deduplicated.exactDuplicates,
    conflictingDuplicateStatCodes,
    rootStatCodes: roots,
    missingParentReferences,
    cycleStatCodes,
    unreachableStatCodes: unreachable,
    reconciled,
  };
}

export function auditItemTree(rows: readonly EcosItemRow[]): ItemTreeAudit {
  const deduplicated = uniqueRows(rows, itemRowKey);
  const byLocalKey = new Map(
    deduplicated.rows.map((row) => [itemLocalKey(row), row]),
  );
  const localParent = (row: EcosItemRow): string | null =>
    row.parentItemCode === null
      ? null
      : `${row.groupCode}\0${row.cycle}\0${row.parentItemCode}`;
  const missingParentReferences = deduplicated.rows
    .filter((row) => {
      const parent = localParent(row);
      return parent !== null && !byLocalKey.has(parent);
    })
    .map((row) => ({
      item_key: itemRowKey(row),
      parent_item_code: row.parentItemCode as string,
    }))
    .sort((left, right) => compareStrings(left.item_key, right.item_key));

  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const row of deduplicated.rows) {
    const key = itemLocalKey(row);
    const parent = localParent(row);
    if (parent === null) {
      roots.push(key);
      continue;
    }
    const values = children.get(parent) ?? [];
    values.push(key);
    children.set(parent, values);
  }
  const reachable = new Set<string>();
  const frontier = [...roots];
  while (frontier.length > 0) {
    const key = frontier.pop() as string;
    if (reachable.has(key)) {
      continue;
    }
    reachable.add(key);
    frontier.push(...(children.get(key) ?? []));
  }
  const cycleKeys = new Set<string>();
  for (const row of deduplicated.rows) {
    const path: string[] = [];
    const indexes = new Map<string, number>();
    let cursor: string | null = itemLocalKey(row);
    while (cursor !== null) {
      const cycleStart = indexes.get(cursor);
      if (cycleStart !== undefined) {
        for (const key of path.slice(cycleStart)) {
          cycleKeys.add(key);
        }
        break;
      }
      indexes.set(cursor, path.length);
      path.push(cursor);
      const node = byLocalKey.get(cursor);
      cursor = node === undefined ? null : localParent(node);
    }
  }
  const unreachable = [...byLocalKey.keys()]
    .filter((key) => !reachable.has(key))
    .sort(compareStrings);
  const conflictingDuplicateItemKeys = deduplicated.conflictingKeys;
  const cycleItemKeys = [...cycleKeys].sort(compareStrings);
  const reconciled =
    deduplicated.rows.length === rows.length &&
    conflictingDuplicateItemKeys.length === 0 &&
    missingParentReferences.length === 0 &&
    cycleItemKeys.length === 0 &&
    unreachable.length === 0;
  return {
    inputRows: rows.length,
    uniqueItemKeys: deduplicated.rows.length,
    exactDuplicateRows: deduplicated.exactDuplicates,
    conflictingDuplicateItemKeys,
    missingParentReferences,
    cycleItemKeys,
    unreachableItemKeys: unreachable,
    reconciled,
  };
}

function readInteger(
  name: string,
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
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
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function readOptionalInteger(
  name: string,
  value: string | undefined,
  minimum: number,
  maximum: number,
): number | null {
  if (value === undefined || value.trim() === "") {
    return null;
  }
  return readInteger(name, value, minimum, minimum, maximum);
}

function readConfig(): CollectorConfig {
  const supplied = process.env.ECOS_API_KEY?.trim() ?? "";
  const authenticated = supplied !== "" && supplied.toLowerCase() !== "sample";
  const credential = authenticated ? supplied : "sample";
  const pageSize = readInteger(
    "ECOS_PAGE_SIZE",
    process.env.ECOS_PAGE_SIZE,
    authenticated ? 1_000 : 10,
    1,
    authenticated ? 100_000 : 10,
  );
  const configuredTableCap = readOptionalInteger(
    "ECOS_MAX_TABLE_PAGES",
    process.env.ECOS_MAX_TABLE_PAGES,
    1,
    1_000_000,
  );
  const configuredItemTableCap = readOptionalInteger(
    "ECOS_MAX_ITEM_TABLES",
    process.env.ECOS_MAX_ITEM_TABLES,
    1,
    1_000_000,
  );
  const configuredItemPageCap = readOptionalInteger(
    "ECOS_MAX_ITEM_PAGES_PER_TABLE",
    process.env.ECOS_MAX_ITEM_PAGES_PER_TABLE,
    1,
    1_000_000,
  );
  return {
    epochId: process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18",
    credential,
    authenticated,
    pageSize,
    // Keep the public sample useful as a connectivity/parser smoke without
    // turning a no-key run into hundreds of requests by default.
    maxTablePages: configuredTableCap ?? (authenticated ? null : 1),
    maxItemTables: configuredItemTableCap ?? (authenticated ? null : 1),
    maxItemPagesPerTable:
      configuredItemPageCap ?? (authenticated ? null : 1),
    explicitCapConfigured:
      configuredTableCap !== null ||
      configuredItemTableCap !== null ||
      configuredItemPageCap !== null,
    concurrency: readInteger(
      "ECOS_CONCURRENCY",
      process.env.ECOS_CONCURRENCY,
      4,
      1,
      12,
    ),
    requestDelayMs: readInteger(
      "ECOS_REQUEST_DELAY_MS",
      process.env.ECOS_REQUEST_DELAY_MS,
      0,
      0,
      60_000,
    ),
  };
}

function encodePath(value: string): string {
  return encodeURIComponent(value);
}

function requestUrl(
  service: string,
  credential: string,
  start: number,
  end: number,
  tail: readonly string[] = [],
): string {
  const parts = [
    "api",
    service,
    encodePath(credential),
    "json",
    "kr",
    String(start),
    String(end),
    ...tail.map(encodePath),
  ];
  return `${API_ORIGIN}/${parts.join("/")}/`;
}

export function sanitizeEcosUrl(value: string): string {
  try {
    const url = new URL(value);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "api" && parts.length >= 3) {
      parts[2] = "__REDACTED__";
      url.pathname = `/${parts.join("/")}/`;
    }
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:key|apikey|servicekey)$/i.test(key)) {
        url.searchParams.set(key, "__REDACTED__");
      }
    }
    return url.toString();
  } catch {
    return value.replace(
      /(\/api\/(?:StatisticTableList|StatisticItemList|StatisticSearch)\/)[^/\s]+/gi,
      "$1__REDACTED__",
    );
  }
}

function redactCredential(value: string, credential: string): string {
  let result = sanitizeEcosUrl(value);
  for (const secret of [credential, encodeURIComponent(credential)]) {
    if (secret !== "") {
      result = result.replaceAll(secret, "__REDACTED__");
    }
  }
  return result;
}

async function fetchText(
  url: string,
  config: CollectorConfig,
): Promise<string> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (config.requestDelayMs > 0) {
      await new Promise<void>((resolveDelay) =>
        setTimeout(resolveDelay, config.requestDelayMs),
      );
    }
    try {
      const response = await fetch(url, {
        headers: {
          accept: "application/json",
          "user-agent":
            "korea-public-data-mcp-census/0.1 (+public catalog inventory)",
        },
        signal: AbortSignal.timeout(60_000),
      });
      const rawText = await response.text();
      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} ${response.statusText}: ${rawText.slice(0, 500)}`,
        );
      }
      return rawText;
    } catch (error) {
      lastError = error;
      if (attempt < 4) {
        await new Promise<void>((resolveDelay) =>
          setTimeout(resolveDelay, 500 * 2 ** (attempt - 1)),
        );
      }
    }
  }
  throw new Error(
    `request failed for ${redactCredential(url, config.credential)}: ${redactCredential(String(lastError), config.credential)}`,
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

function safeFilePart(value: string): string {
  const safe = value
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 100);
  return safe || "unknown";
}

function tablePath(
  table: EcosTableRow,
  byCode: ReadonlyMap<string, EcosTableRow>,
): Array<{ stat_code: string; stat_name: string }> {
  const reversed: Array<{ stat_code: string; stat_name: string }> = [];
  const seen = new Set<string>();
  let cursor: EcosTableRow | undefined = table;
  while (cursor !== undefined && !seen.has(cursor.statCode)) {
    seen.add(cursor.statCode);
    reversed.push({ stat_code: cursor.statCode, stat_name: cursor.statName });
    cursor =
      cursor.parentStatCode === "*"
        ? undefined
        : byCode.get(cursor.parentStatCode);
  }
  return reversed.reverse();
}

function minimumString(values: readonly string[]): string | null {
  return values.length === 0 ? null : [...values].sort(compareStrings)[0] ?? null;
}

function maximumString(values: readonly string[]): string | null {
  return values.length === 0 ? null : [...values].sort(compareStrings).at(-1) ?? null;
}

function buildInventoryRecords(
  tableRows: readonly EcosTableRow[],
  itemBranches: readonly ItemBranchResult[],
): InventoryRecord[] {
  const tableUnique = uniqueRows(tableRows, tableRowKey).rows.sort((left, right) =>
    compareStrings(left.statCode, right.statCode),
  );
  const tableByCode = new Map(tableUnique.map((row) => [row.statCode, row]));
  const records: InventoryRecord[] = [];

  for (const table of tableUnique) {
    const path = tablePath(table, tableByCode);
    records.push({
      externalId: `table:${table.statCode}`,
      recordType: "ECOS_STATISTICAL_TABLE",
      title: table.statName,
      description: table.searchable
        ? "한국은행 ECOS에서 시계열 조회가 가능한 통계표"
        : "한국은행 ECOS 통계표 분류 트리 노드",
      classification: path.map((node) => node.stat_name).join(" > "),
      providerCode: "BOK",
      providerName: table.organizationName ?? "한국은행",
      landingUrl: STATISTICAL_CODE_SEARCH_URL,
      sourceModifiedAt: null,
      payload: {
        hierarchy_level: table.searchable ? "DATASET_TABLE" : "CATALOG_GROUP",
        stat_code: table.statCode,
        parent_stat_code: table.parentStatCode,
        stat_name: table.statName,
        advertised_cycle: table.cycle,
        searchable: table.searchable,
        organization_name: table.organizationName,
        catalog_path: path,
      },
    });
  }

  const allItems = itemBranches
    .flatMap((branch) => branch.uniqueRows)
    .sort((left, right) => compareStrings(itemRowKey(left), itemRowKey(right)));
  for (const item of allItems) {
    const table = tableByCode.get(item.statCode);
    records.push({
      externalId: `item:${item.statCode}:${item.groupCode}:${item.itemCode}:${item.cycle}`,
      recordType: "ECOS_STATISTICAL_ITEM",
      title: `${item.statName} / ${item.groupName} / ${item.itemName} (${item.cycle})`,
      description:
        "StatisticSearch 호출에 사용하는 표·그룹·항목·주기별 시계열 차원 항목",
      classification:
        table === undefined
          ? item.statName
          : tablePath(table, tableByCode)
              .map((node) => node.stat_name)
              .join(" > "),
      providerCode: "BOK",
      providerName: table?.organizationName ?? "한국은행",
      landingUrl: STATISTICAL_CODE_SEARCH_URL,
      sourceModifiedAt: null,
      payload: {
        hierarchy_level: "TIME_SERIES_DIMENSION_ITEM",
        parent_table_external_id: `table:${item.statCode}`,
        parent_operation_external_id: `operation:${item.statCode}:${item.cycle}`,
        stat_code: item.statCode,
        stat_name: item.statName,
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
      },
    });
  }

  // An incomplete item branch does not yet prove the complete group argument
  // universe. Preserve its official item rows, but only synthesize an MCP
  // operation after that table branch has reconciled end to end.
  const operationEligibleItems = itemBranches
    .filter((branch) => branch.complete)
    .flatMap((branch) => branch.uniqueRows)
    .sort((left, right) => compareStrings(itemRowKey(left), itemRowKey(right)));
  const operationGroups = new Map<string, EcosItemRow[]>();
  for (const item of operationEligibleItems) {
    const key = `${item.statCode}\0${item.cycle}`;
    const values = operationGroups.get(key) ?? [];
    values.push(item);
    operationGroups.set(key, values);
  }
  for (const [key, items] of [...operationGroups.entries()].sort((left, right) =>
    compareStrings(left[0], right[0]),
  )) {
    const first = items[0] as EcosItemRow;
    const table = tableByCode.get(first.statCode);
    const grouped = new Map<string, EcosItemRow[]>();
    for (const item of items) {
      const values = grouped.get(item.groupCode) ?? [];
      values.push(item);
      grouped.set(item.groupCode, values);
    }
    const groups = [...grouped.entries()]
      .sort((left, right) => compareStrings(left[0], right[0]))
      .map(([groupCode, groupItems], index) => ({
        argument_position: index + 1,
        group_code: groupCode,
        group_name: [...new Set(groupItems.map((item) => item.groupName))].sort(
          compareStrings,
        )[0] ?? groupCode,
        item_count: groupItems.length,
        root_item_codes: groupItems
          .filter((item) => item.parentItemCode === null)
          .map((item) => item.itemCode)
          .sort(compareStrings),
        item_codes: groupItems.map((item) => item.itemCode).sort(compareStrings),
      }));
    records.push({
      externalId: `operation:${first.statCode}:${first.cycle}`,
      recordType: "ECOS_STATISTIC_SEARCH_OPERATION",
      title: `${first.statName} (${first.cycle}) 시계열 조회`,
      description:
        "한국은행 ECOS StatisticSearch API의 통계표·주기별 MCP 호출 오퍼레이션 후보",
      classification:
        table === undefined
          ? first.statName
          : tablePath(table, tableByCode)
              .map((node) => node.stat_name)
              .join(" > "),
      providerCode: "BOK",
      providerName: table?.organizationName ?? "한국은행",
      landingUrl: API_DOCUMENTATION_URL,
      sourceModifiedAt: null,
      payload: {
        hierarchy_level: "API_OPERATION",
        parent_table_external_id: `table:${first.statCode}`,
        service_name: SEARCH_SERVICE,
        credential_env_var: "ECOS_API_KEY",
        credential_location: "URL_PATH",
        endpoint_template:
          "https://ecos.bok.or.kr/api/StatisticSearch/{ECOS_API_KEY}/json/kr/{START_ROW}/{END_ROW}/{STAT_CODE}/{CYCLE}/{START_TIME}/{END_TIME}/{ITEM_CODE_1}[/{ITEM_CODE_2}/{ITEM_CODE_3}/{ITEM_CODE_4}]/",
        stat_code: first.statCode,
        stat_name: first.statName,
        cycle: first.cycle,
        start_time: minimumString(items.map((item) => item.startTime)),
        end_time: maximumString(items.map((item) => item.endTime)),
        item_groups: groups,
        group_count: groups.length,
        operation_key: key.replace("\0", ":"),
      },
    });
  }

  return records.sort((left, right) =>
    compareStrings(
      `${left.recordType}\0${left.externalId}`,
      `${right.recordType}\0${right.externalId}`,
    ),
  );
}

async function main(): Promise<void> {
  const config = readConfig();
  const runKind = config.authenticated ? "full" : "sample-smoke";
  const runId = `${SOURCE_ID}-${runKind}-${compactTimestamp()}`;
  const runDirectory = resolve(
    repositoryRoot,
    `inventory/raw/ecos/${runId}`,
  );
  const reportDirectory = resolve(repositoryRoot, "inventory/reports");
  mkdirSync(runDirectory, { recursive: true });
  mkdirSync(reportDirectory, { recursive: true });

  const database = openInventoryDatabase();
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES (?, ?, ?, ?, 'ecos-table-item-operation-crawler-v1',
        'ecos-official-json-parser-v1', ?, 'RUNNING')`,
    )
    .run(
      runId,
      config.epochId,
      SOURCE_ID,
      config.authenticated ? "FULL" : "REVIEW",
      utcNow(),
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
    name: string,
    officialUrl: string,
    rawText: string,
    rowCount: number,
  ): SavedArtifact {
    const safeText = redactCredential(rawText, config.credential);
    const bytes = Buffer.from(safeText, "utf8");
    const digest = sha256(bytes);
    const localFile = resolve(runDirectory, `${name}.json.gz`);
    writeFileSync(localFile, gzipSync(bytes, { level: 9 }));
    const artifact: SavedArtifact = {
      officialUrl: sanitizeEcosUrl(officialUrl),
      localPath: relative(repositoryRoot, localFile).replaceAll("\\", "/"),
      fetchedAt: utcNow(),
      mimeType: "application/json; charset=utf-8",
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

  async function fetchTablePage(page: number): Promise<{
    parsed: EcosPage<EcosTableRow>;
    audit: PageAudit;
  }> {
    const start = (page - 1) * config.pageSize + 1;
    const end = start + config.pageSize - 1;
    const url = requestUrl(
      TABLE_SERVICE,
      config.credential,
      start,
      end,
    );
    const raw = await fetchText(url, config);
    const parsed = parseTableListResponse(raw);
    const artifact = saveArtifact(
      `table-page-${String(page).padStart(6, "0")}-${String(start).padStart(8, "0")}-${String(end).padStart(8, "0")}`,
      url,
      raw,
      parsed.rows.length,
    );
    return {
      parsed,
      audit: {
        page,
        start,
        end,
        reported_total: parsed.reportedTotal,
        returned_rows: parsed.rows.length,
        artifact_sha256: artifact.sha256,
        artifact_path: artifact.localPath,
      },
    };
  }

  async function enumerateItemBranch(
    table: EcosTableRow,
  ): Promise<ItemBranchResult> {
    async function fetchPage(page: number): Promise<{
      parsed: EcosPage<EcosItemRow>;
      audit: PageAudit;
    }> {
      const start = (page - 1) * config.pageSize + 1;
      const end = start + config.pageSize - 1;
      const url = requestUrl(
        ITEM_SERVICE,
        config.credential,
        start,
        end,
        [table.statCode],
      );
      const raw = await fetchText(url, config);
      const parsed = parseItemListResponse(raw);
      const artifact = saveArtifact(
        `item-${safeFilePart(table.statCode)}-page-${String(page).padStart(6, "0")}-${String(start).padStart(8, "0")}-${String(end).padStart(8, "0")}`,
        url,
        raw,
        parsed.rows.length,
      );
      return {
        parsed,
        audit: {
          page,
          start,
          end,
          reported_total: parsed.reportedTotal,
          returned_rows: parsed.rows.length,
          artifact_sha256: artifact.sha256,
          artifact_path: artifact.localPath,
        },
      };
    }

    const first = await fetchPage(1);
    const pagesExpected = Math.max(
      1,
      Math.ceil(first.parsed.reportedTotal / config.pageSize),
    );
    const pagesRequested = Math.min(
      pagesExpected,
      config.maxItemPagesPerTable ?? pagesExpected,
    );
    const restPages = Array.from(
      { length: Math.max(0, pagesRequested - 1) },
      (_value, index) => index + 2,
    );
    const rest = await mapConcurrent(
      restPages,
      Math.min(config.concurrency, 4),
      (page) => fetchPage(page),
    );
    const pages = [first, ...rest].sort(
      (left, right) => left.audit.page - right.audit.page,
    );
    const rows = pages.flatMap((page) => page.parsed.rows);
    const deduplicated = uniqueRows(rows, itemRowKey);
    const totals = pages.map((page) => page.parsed.reportedTotal);
    const responseCodes = pages
      .map((page) => page.parsed.resultCode)
      .filter((value): value is string => value !== null);
    const capped = pagesRequested < pagesExpected;
    const totalsConsistent = totals.every(
      (total) => total === first.parsed.reportedTotal,
    );
    const fetchedCountReconciled =
      capped || rows.length === first.parsed.reportedTotal;
    const uniqueCountReconciled =
      capped || deduplicated.rows.length === first.parsed.reportedTotal;
    const branchCodesReconciled = rows.every(
      (row) => row.statCode === table.statCode,
    );
    const treeAudit = auditItemTree(rows);
    const complete =
      !capped &&
      first.parsed.reportedTotal > 0 &&
      totalsConsistent &&
      fetchedCountReconciled &&
      uniqueCountReconciled &&
      branchCodesReconciled &&
      treeAudit.reconciled;
    return {
      table,
      rows,
      uniqueRows: deduplicated.rows.sort((left, right) =>
        compareStrings(itemRowKey(left), itemRowKey(right)),
      ),
      reportedTotal: first.parsed.reportedTotal,
      pagesExpected,
      pagesRequested,
      capped,
      totalsConsistent,
      fetchedCountReconciled,
      uniqueCountReconciled,
      branchCodesReconciled,
      treeAudit,
      pageAudits: pages.map((page) => page.audit),
      responseCodes,
      complete,
    };
  }

  function persistRecords(
    records: readonly InventoryRecord[],
    complete: boolean,
  ): PersistResult {
    const existingRows = database
      .prepare(
        `SELECT external_id, record_type, payload_sha256
         FROM source_observation
         WHERE source_id = ? AND record_type IN (?, ?, ?)`,
      )
      .all(SOURCE_ID, ...RECORD_TYPES) as Array<{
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
      `INSERT OR IGNORE INTO source_snapshot_member (run_id, observation_id)
       VALUES (?, ?)`,
    );
    const insertChecklist = database.prepare(
      `INSERT OR IGNORE INTO mcp_checklist (
        observation_id, status, evidence_json, updated_at
      ) VALUES (?, ?, ?, ?)`,
    );
    const markOperationBlockedAuth = database.prepare(
      `UPDATE mcp_checklist
       SET status = 'BLOCKED_AUTH', updated_at = ?
       WHERE observation_id = ? AND status = 'UNASSESSED'`,
    );
    const appendChecklistEvidence = database.prepare(
      `UPDATE mcp_checklist
       SET evidence_json = json_insert(
             CASE
               WHEN json_valid(evidence_json)
                 AND json_type(evidence_json) = 'array'
               THEN evidence_json
               ELSE '[]'
             END,
             '$[#]', json(?)
           ),
           updated_at = ?
       WHERE observation_id = ? AND instr(evidence_json, ?) = 0`,
    );
    let newCount = 0;
    let changedCount = 0;
    const currentKeys = new Set<string>();
    database.exec("BEGIN IMMEDIATE");
    try {
      const now = utcNow();
      for (const record of records) {
        const key = `${record.recordType}\0${record.externalId}`;
        currentKeys.add(key);
        const payloadJson = canonicalJson(record.payload);
        const payloadHash = sha256(payloadJson);
        const previous = existing.get(key);
        if (previous === undefined) {
          newCount += 1;
        } else if (previous !== payloadHash) {
          changedCount += 1;
        }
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
        const checklistEvidence = {
          kind: "ECOS_TABLE_ITEM_CENSUS",
          run_id: runId,
          hierarchy_level: record.payload.hierarchy_level,
          authenticated_with_environment_key: config.authenticated,
          api_key_persisted: false,
        };
        const initialChecklistStatus =
          !config.authenticated &&
          record.recordType === "ECOS_STATISTIC_SEARCH_OPERATION"
            ? "BLOCKED_AUTH"
            : "UNASSESSED";
        insertChecklist.run(
          observationId,
          initialChecklistStatus,
          JSON.stringify([checklistEvidence]),
          now,
        );
        if (initialChecklistStatus === "BLOCKED_AUTH") {
          markOperationBlockedAuth.run(now, observationId);
        }
        appendChecklistEvidence.run(
          JSON.stringify(checklistEvidence),
          now,
          observationId,
          runId,
        );
      }
      if (complete) {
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
    const missingCount = complete
      ? existingRows.filter(
          (row) =>
            !currentKeys.has(`${row.record_type}\0${row.external_id}`),
        ).length
      : 0;
    return { newCount, changedCount, missingCount };
  }

  function writeReport(report: Record<string, unknown>): string {
    const reportPath = resolve(reportDirectory, `${runId}.json`);
    writeFileSync(
      reportPath,
      `${JSON.stringify(canonicalizeEcosPayload(report), null, 2)}\n`,
      "utf8",
    );
    return relative(repositoryRoot, reportPath).replaceAll("\\", "/");
  }

  try {
    const firstTablePage = await fetchTablePage(1);
    const tablePagesExpected = Math.max(
      1,
      Math.ceil(
        firstTablePage.parsed.reportedTotal / config.pageSize,
      ),
    );
    const tablePagesRequested = Math.min(
      tablePagesExpected,
      config.maxTablePages ?? tablePagesExpected,
    );
    const restPageNumbers = Array.from(
      { length: Math.max(0, tablePagesRequested - 1) },
      (_value, index) => index + 2,
    );
    const restTablePages = await mapConcurrent(
      restPageNumbers,
      config.concurrency,
      (page) => fetchTablePage(page),
    );
    const tablePages = [firstTablePage, ...restTablePages].sort(
      (left, right) => left.audit.page - right.audit.page,
    );
    const tableRows = tablePages.flatMap((page) => page.parsed.rows);
    const tableDeduplication = uniqueRows(tableRows, tableRowKey);
    const tableTotals = tablePages.map((page) => page.parsed.reportedTotal);
    const tableCapped = tablePagesRequested < tablePagesExpected;
    const tableTotalsConsistent = tableTotals.every(
      (total) => total === firstTablePage.parsed.reportedTotal,
    );
    const tableFetchedCountReconciled =
      tableCapped || tableRows.length === firstTablePage.parsed.reportedTotal;
    const tableUniqueCountReconciled =
      tableCapped ||
      tableDeduplication.rows.length === firstTablePage.parsed.reportedTotal;
    const tableTreeAudit = auditTableTree(tableRows);

    const searchableTables = tableDeduplication.rows
      .filter((row) => row.searchable)
      .sort((left, right) => compareStrings(left.statCode, right.statCode));
    const selectedItemTables = searchableTables.slice(
      0,
      config.maxItemTables ?? searchableTables.length,
    );
    const itemBranches = await mapConcurrent(
      selectedItemTables,
      config.concurrency,
      async (table, index) => {
        const result = await enumerateItemBranch(table);
        if ((index + 1) % 25 === 0 || index + 1 === selectedItemTables.length) {
          console.error(
            `ECOS items: ${index + 1}/${selectedItemTables.length} branches, ${result.table.statCode}=${result.uniqueRows.length}`,
          );
        }
        return result;
      },
    );
    itemBranches.sort((left, right) =>
      compareStrings(left.table.statCode, right.table.statCode),
    );

    const itemTableCoverageComplete =
      !tableCapped && selectedItemTables.length === searchableTables.length;
    const itemBranchesComplete = itemBranches.every(
      (branch) => branch.complete,
    );
    const allItemRows = itemBranches.flatMap((branch) => branch.rows);
    const allUniqueItemRows = uniqueRows(allItemRows, itemRowKey).rows;
    const operationEligibleItemRows = itemBranches
      .filter((branch) => branch.complete)
      .flatMap((branch) => branch.uniqueRows);
    const operations = new Set(
      operationEligibleItemRows.map(
        (row) => `${row.statCode}\0${row.cycle}`,
      ),
    );
    const operationTableCodes = new Set(
      operationEligibleItemRows.map((row) => row.statCode),
    );
    const operationCoverageComplete =
      itemTableCoverageComplete &&
      searchableTables.every((table) => operationTableCodes.has(table.statCode));

    const complete =
      config.authenticated &&
      !config.explicitCapConfigured &&
      !tableCapped &&
      tableTotalsConsistent &&
      tableFetchedCountReconciled &&
      tableUniqueCountReconciled &&
      tableTreeAudit.reconciled &&
      itemTableCoverageComplete &&
      itemBranchesComplete &&
      operationCoverageComplete;
    const status = complete ? "COMPLETE" : "PARTIAL";
    const partialReasons = [
      !config.authenticated ? "OFFICIAL_SAMPLE_KEY_ONLY" : null,
      config.explicitCapConfigured ? "TEST_LIMIT_CONFIGURED" : null,
      tableCapped ? "TABLE_PAGE_CAP_REACHED" : null,
      !tableTotalsConsistent ? "TABLE_REPORTED_TOTAL_CHANGED" : null,
      !tableFetchedCountReconciled
        ? "TABLE_FETCHED_COUNT_RECONCILIATION_FAILED"
        : null,
      !tableUniqueCountReconciled
        ? "TABLE_UNIQUE_COUNT_RECONCILIATION_FAILED"
        : null,
      !tableTreeAudit.reconciled ? "TABLE_TREE_RECONCILIATION_FAILED" : null,
      !itemTableCoverageComplete ? "NOT_ALL_SEARCHABLE_TABLES_ENUMERATED" : null,
      !itemBranchesComplete ? "ITEM_BRANCH_RECONCILIATION_FAILED" : null,
      !operationCoverageComplete ? "OPERATION_COVERAGE_INCOMPLETE" : null,
    ].filter((value): value is string => value !== null);

    const records = buildInventoryRecords(tableRows, itemBranches);
    const persisted = persistRecords(records, complete);
    const hierarchyCounts = Object.fromEntries(
      RECORD_TYPES.map((recordType) => [
        recordType,
        records.filter((record) => record.recordType === recordType).length,
      ]),
    );
    const artifactAggregateHash = sha256(
      [...artifactHashes].sort(compareStrings).join("\n"),
    );
    const notes = {
      documentation_url: API_DOCUMENTATION_URL,
      statistical_code_search_url: STATISTICAL_CODE_SEARCH_URL,
      credential_env_var: "ECOS_API_KEY",
      credential_mode: config.authenticated ? "ENVIRONMENT_KEY" : "OFFICIAL_SAMPLE",
      credential_persisted: false,
      official_sample_never_complete: true,
      page_size: config.pageSize,
      concurrency: config.concurrency,
      request_delay_ms: config.requestDelayMs,
      configured_caps: {
        table_pages: config.maxTablePages,
        item_tables: config.maxItemTables,
        item_pages_per_table: config.maxItemPagesPerTable,
        explicit_limit_configured: config.explicitCapConfigured,
      },
      partial_reasons: partialReasons,
      table_pagination: {
        reported_total: firstTablePage.parsed.reportedTotal,
        pages_expected: tablePagesExpected,
        pages_requested: tablePagesRequested,
        capped: tableCapped,
        fetched_rows: tableRows.length,
        unique_stat_codes: tableDeduplication.rows.length,
        exact_duplicate_rows: tableDeduplication.exactDuplicates,
        conflicting_duplicate_stat_codes:
          tableDeduplication.conflictingKeys,
        reported_totals_consistent: tableTotalsConsistent,
        fetched_count_reconciled: tableFetchedCountReconciled,
        unique_count_reconciled: tableUniqueCountReconciled,
      },
      table_tree_audit: tableTreeAudit,
      searchable_tables_discovered: searchableTables.length,
      item_tables_selected: selectedItemTables.length,
      item_table_coverage_complete: itemTableCoverageComplete,
      item_response_rows: allItemRows.length,
      unique_item_rows: allUniqueItemRows.length,
      item_branches_complete: itemBranchesComplete,
      operation_count: operations.size,
      operation_coverage_complete: operationCoverageComplete,
      hierarchy_counts: hierarchyCounts,
      raw_artifact_count: artifactHashes.length,
      raw_artifact_aggregate_sha256: artifactAggregateHash,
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
        firstTablePage.parsed.reportedTotal,
        tableRows.length + allItemRows.length,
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
               WHEN review_state = 'CANDIDATE' THEN 'OFFICIAL_URL_VERIFIED'
               ELSE review_state
             END,
             last_checked_at = ?
         WHERE source_id = ?`,
      )
      .run(utcNow(), SOURCE_ID);

    const report = {
      run_id: runId,
      epoch_id: config.epochId,
      source_id: SOURCE_ID,
      status,
      ...notes,
      new_count: persisted.newCount,
      changed_count: persisted.changedCount,
      missing_count: persisted.missingCount,
      table_page_audits: tablePages.map((page) => page.audit),
      item_branch_audits: itemBranches.map((branch) => ({
        stat_code: branch.table.statCode,
        stat_name: branch.table.statName,
        reported_total: branch.reportedTotal,
        pages_expected: branch.pagesExpected,
        pages_requested: branch.pagesRequested,
        capped: branch.capped,
        fetched_rows: branch.rows.length,
        unique_rows: branch.uniqueRows.length,
        totals_consistent: branch.totalsConsistent,
        fetched_count_reconciled: branch.fetchedCountReconciled,
        unique_count_reconciled: branch.uniqueCountReconciled,
        branch_codes_reconciled: branch.branchCodesReconciled,
        response_codes: branch.responseCodes,
        tree_audit: branch.treeAudit,
        complete: branch.complete,
        page_audits: branch.pageAudits,
      })),
      raw_directory: relative(repositoryRoot, runDirectory).replaceAll("\\", "/"),
    };
    const reportPath = writeReport(report);
    console.log(
      JSON.stringify(
        {
          run_id: runId,
          status,
          reported_tables: firstTablePage.parsed.reportedTotal,
          fetched_table_rows: tableRows.length,
          unique_tables: tableDeduplication.rows.length,
          searchable_tables_discovered: searchableTables.length,
          item_tables_selected: selectedItemTables.length,
          unique_items: allUniqueItemRows.length,
          operations: operations.size,
          records: records.length,
          partial_reasons: partialReasons,
          raw_artifacts: artifactHashes.length,
          report: reportPath,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    const safeError = redactCredential(String(error), config.credential);
    database
      .prepare(
        `UPDATE crawl_run
         SET status = 'FAILED', finished_at = ?, fatal_error_count = 1,
             notes = ?
         WHERE run_id = ?`,
      )
      .run(
        utcNow(),
        canonicalJson({
          partial_reasons: ["FATAL_COLLECTOR_ERROR"],
          error: safeError,
          credential_persisted: false,
        }),
        runId,
      );
    writeReport({
      run_id: runId,
      epoch_id: config.epochId,
      source_id: SOURCE_ID,
      status: "FAILED",
      error: safeError,
      credential_persisted: false,
      raw_directory: relative(repositoryRoot, runDirectory).replaceAll(
        "\\",
        "/",
      ),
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
