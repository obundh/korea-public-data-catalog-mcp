import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

const OFFICIAL_VIEW_CODES = [
  "MT_ZTITLE",
  "MT_OTITLE",
  "MT_GTITLE01",
  "MT_GTITLE02",
  "MT_CHOSUN_TITLE",
  "MT_HANKUK_TITLE",
  "MT_STOP_TITLE",
  "MT_RTITLE",
  "MT_BUKHAN",
  "MT_TM1_TITLE",
  "MT_TM2_TITLE",
  "MT_ETITLE",
] as const;

type ViewCode = (typeof OFFICIAL_VIEW_CODES)[number];

interface ListPathNode {
  list_id: string;
  list_name: string | null;
}

interface Branch {
  viewCode: ViewCode;
  parentId: string;
  path: ListPathNode[];
}

interface ListNodeRow {
  kind: "LIST";
  viewCode: ViewCode;
  viewName: string;
  listId: string;
  listName: string;
}

interface TableRow {
  kind: "TABLE";
  viewCode: ViewCode;
  viewName: string;
  orgId: string;
  tableId: string;
  tableName: string;
  statId: string | null;
  sendDate: string | null;
  recommendedTable: string | null;
}

type ParsedRow = ListNodeRow | TableRow;

interface ParsedBranchResponse {
  rows: ParsedRow[];
  emptyErrorCode: string | null;
  emptyErrorMessage: string | null;
}

interface SavedArtifact {
  view_code: ViewCode;
  parent_list_id: string;
  official_url: string;
  local_path: string;
  fetched_at: string;
  raw_sha256: string;
  raw_byte_length: number;
  row_count: number;
}

interface BranchAudit extends SavedArtifact {
  response_kind: "ROWS" | "EMPTY";
  empty_error_code: string | null;
  empty_error_message: string | null;
  list_node_rows: number;
  table_rows: number;
  child_list_ids: string[];
  table_channel_ids: string[];
  exact_duplicate_rows: number;
}

interface TableMembership {
  view_code: ViewCode;
  view_name: string;
  parent_list_id: string;
  list_path: ListPathNode[];
}

interface TableMetadataVariant {
  view_code: ViewCode;
  table_name: string;
  stat_id: string | null;
  send_date: string | null;
  recommended_table: string | null;
}

interface TableAccumulator {
  orgId: string;
  tableId: string;
  memberships: Map<string, TableMembership>;
  metadataByView: Map<ViewCode, TableMetadataVariant>;
  metadataConflicts: number;
}

interface InventoryRecord {
  externalId: string;
  recordType: "KOSIS_STATISTICAL_TABLE";
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
}

const sourceId = "kosis";
const recordType = "KOSIS_STATISTICAL_TABLE" as const;
const epochId =
  process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const endpoint = "https://kosis.kr/openapi/statisticsList.do";
const documentationUrl =
  "https://kosis.kr/openapi/devGuide/devGuide_0101List.do";
const apiKey = process.env.KOSIS_API_KEY?.trim() || null;
const selectedViews = readViewCodes(process.env.KOSIS_VIEW_CODES);
const startParentId = process.env.KOSIS_START_PARENT_ID?.trim() ?? "";
const maxBranches = readOptionalInteger(
  "KOSIS_MAX_BRANCHES",
  process.env.KOSIS_MAX_BRANCHES,
  1,
);
const concurrency = readInteger(
  "KOSIS_CONCURRENCY",
  process.env.KOSIS_CONCURRENCY,
  3,
  1,
  8,
);
const requestDelayMs = readInteger(
  "KOSIS_REQUEST_DELAY_MS",
  process.env.KOSIS_REQUEST_DELAY_MS,
  0,
  0,
  60_000,
);

if (startParentId && selectedViews.length !== 1) {
  throw new Error(
    "KOSIS_START_PARENT_ID requires exactly one KOSIS_VIEW_CODES value",
  );
}

const runKind = apiKey === null ? "auth-smoke" : "full";
const runId = `${sourceId}-statistics-list-${runKind}-${compactTimestamp()}`;
const runDirectory = resolve(
  repositoryRoot,
  `inventory/raw/kosis-statistics-list/${runId}`,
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
  if (value === undefined || value === "") {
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
  if (value === undefined || value === "") {
    return null;
  }
  return readInteger(name, value, minimum, minimum);
}

function readViewCodes(value: string | undefined): ViewCode[] {
  if (value === undefined || value.trim() === "") {
    return [...OFFICIAL_VIEW_CODES];
  }
  const requested = new Set(
    value
      .split(",")
      .map((item) => item.trim().toUpperCase())
      .filter(Boolean),
  );
  if (requested.size === 0) {
    throw new Error("KOSIS_VIEW_CODES must contain at least one view code");
  }
  for (const viewCode of requested) {
    if (!(OFFICIAL_VIEW_CODES as readonly string[]).includes(viewCode)) {
      throw new Error(`unsupported KOSIS view code: ${viewCode}`);
    }
  }
  // Official order makes runs deterministic even when the environment value
  // is supplied in a different order.
  return OFFICIAL_VIEW_CODES.filter((viewCode) => requested.has(viewCode));
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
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
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(`${context}.${key} must be a string when present`);
  }
  return value.trim() || null;
}

function parseBranchResponse(
  rawText: string,
  requestedView: ViewCode,
): ParsedBranchResponse {
  const parsed = JSON.parse(rawText) as unknown;
  if (!Array.isArray(parsed)) {
    const errorObject = requireObject(parsed, "KOSIS response");
    const errorCode = optionalString(errorObject, "err", "KOSIS response");
    const errorMessage = optionalString(
      errorObject,
      "errMsg",
      "KOSIS response",
    );
    // KOSIS uses err=30 as a self-delimiting empty branch. A discovered list
    // can become empty while the catalog is changing, so preserve it as tree
    // evidence rather than silently dropping the branch.
    if (errorCode === "30") {
      return {
        rows: [],
        emptyErrorCode: errorCode,
        emptyErrorMessage: errorMessage,
      };
    }
    throw new Error(
      `KOSIS API error ${errorCode ?? "UNKNOWN"}: ${errorMessage ?? "no message"}`,
    );
  }

  const rows = parsed.map((value, index): ParsedRow => {
    const context = `KOSIS response[${index}]`;
    const row = requireObject(value, context);
    const viewCode = requiredString(row, "VW_CD", context);
    if (viewCode !== requestedView) {
      throw new Error(
        `${context}.VW_CD ${viewCode} does not match requested ${requestedView}`,
      );
    }
    const viewName = requiredString(row, "VW_NM", context);
    const listId = optionalString(row, "LIST_ID", context);
    const tableId = optionalString(row, "TBL_ID", context);
    if ((listId === null) === (tableId === null)) {
      throw new Error(
        `${context} must contain exactly one of LIST_ID and TBL_ID`,
      );
    }
    if (listId !== null) {
      return {
        kind: "LIST",
        viewCode: requestedView,
        viewName,
        listId,
        listName: requiredString(row, "LIST_NM", context),
      };
    }
    return {
      kind: "TABLE",
      viewCode: requestedView,
      viewName,
      orgId: requiredString(row, "ORG_ID", context),
      tableId: tableId as string,
      tableName: requiredString(row, "TBL_NM", context),
      statId: optionalString(row, "STAT_ID", context),
      sendDate: optionalString(row, "SEND_DE", context),
      recommendedTable: optionalString(row, "REC_TBL_SE", context),
    };
  });
  return { rows, emptyErrorCode: null, emptyErrorMessage: null };
}

function branchKey(branch: Pick<Branch, "viewCode" | "parentId">): string {
  return `${branch.viewCode}\0${branch.parentId}`;
}

function tableChannelId(row: Pick<TableRow, "orgId" | "tableId">): string {
  return `${row.orgId}/${row.tableId}`;
}

function requestUrl(
  branch: Pick<Branch, "viewCode" | "parentId">,
  credential: string | null,
): URL {
  const url = new URL(endpoint);
  url.searchParams.set("method", "getList");
  if (credential !== null) {
    url.searchParams.set("apiKey", credential);
  }
  url.searchParams.set("vwCd", branch.viewCode);
  url.searchParams.set("parentListId", branch.parentId);
  url.searchParams.set("format", "json");
  url.searchParams.set("jsonVD", "Y");
  return url;
}

function publicRequestUrl(
  branch: Pick<Branch, "viewCode" | "parentId">,
): string {
  return requestUrl(branch, null).toString();
}

function redactCredential(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  if (apiKey !== null) {
    for (const secret of [apiKey, encodeURIComponent(apiKey)]) {
      message = message.replaceAll(secret, "[REDACTED]");
    }
  }
  return message;
}

async function fetchRaw(
  branch: Branch,
  credential: string | null,
): Promise<string> {
  const url = requestUrl(branch, credential);
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      if (requestDelayMs > 0) {
        await new Promise((resolveDelay) =>
          setTimeout(resolveDelay, requestDelayMs),
        );
      }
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
        await new Promise((resolveDelay) =>
          setTimeout(resolveDelay, 750 * 2 ** (attempt - 1)),
        );
      }
    }
  }
  throw new Error(redactCredential(lastError));
}

function safeFilePart(value: string): string {
  const compact = value
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return compact || "root";
}

function saveArtifact(
  branch: Branch,
  rawText: string,
  rowCount: number,
): SavedArtifact {
  const raw = Buffer.from(rawText, "utf8");
  const digest = sha256(raw);
  const branchDigest = sha256(branchKey(branch)).slice(0, 12);
  const localPath = resolve(
    runDirectory,
    `${safeFilePart(branch.viewCode)}--${safeFilePart(branch.parentId)}--${branchDigest}.json.gz`,
  );
  writeFileSync(localPath, gzipSync(raw, { level: 9 }));
  return {
    view_code: branch.viewCode,
    parent_list_id: branch.parentId,
    official_url: publicRequestUrl(branch),
    local_path: relative(repositoryRoot, localPath).replaceAll("\\", "/"),
    fetched_at: utcNow(),
    raw_sha256: digest,
    raw_byte_length: raw.length,
    row_count: rowCount,
  };
}

function metadataVariantKey(variant: TableMetadataVariant): string {
  return JSON.stringify([
    variant.table_name,
    variant.stat_id,
    variant.send_date,
    variant.recommended_table,
  ]);
}

function membershipKey(membership: TableMembership): string {
  return JSON.stringify([
    membership.view_code,
    membership.parent_list_id,
    membership.list_path.map((node) => [node.list_id, node.list_name]),
  ]);
}

function viewPriority(viewCode: ViewCode): number {
  const index = OFFICIAL_VIEW_CODES.indexOf(viewCode);
  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
}

function toInventoryRecord(table: TableAccumulator): InventoryRecord {
  const variants = [...table.metadataByView.values()].sort(
    (left, right) =>
      viewPriority(left.view_code) - viewPriority(right.view_code) ||
      compareStrings(left.table_name, right.table_name),
  );
  const memberships = [...table.memberships.values()].sort((left, right) =>
    compareStrings(membershipKey(left), membershipKey(right)),
  );
  const primaryVariant = variants[0];
  if (primaryVariant === undefined) {
    throw new Error(`table ${table.orgId}/${table.tableId} has no metadata`);
  }
  const preferredMembership = [...memberships].sort(
    (left, right) =>
      viewPriority(left.view_code) - viewPriority(right.view_code) ||
      compareStrings(membershipKey(left), membershipKey(right)),
  )[0];
  const organizationMembership = memberships.find(
    (membership) =>
      membership.view_code === "MT_OTITLE" &&
      membership.list_path[0]?.list_id === table.orgId,
  );
  const providerName =
    organizationMembership?.list_path[0]?.list_name ??
    `KOSIS 기관코드 ${table.orgId}`;
  const sendDates = variants
    .map((variant) => variant.send_date)
    .filter((value): value is string => value !== null)
    .sort();
  const latestSendDate = sendDates.at(-1) ?? null;
  const landingUrl = new URL("https://kosis.kr/statHtml/statHtml.do");
  landingUrl.searchParams.set("orgId", table.orgId);
  landingUrl.searchParams.set("tblId", table.tableId);
  const classification =
    preferredMembership?.list_path
      .map((node) => node.list_name)
      .filter((value): value is string => value !== null && value.length > 0)
      .join(" > ") ?? "";
  const payload = {
    org_id: table.orgId,
    table_id: table.tableId,
    table_name: primaryVariant.table_name,
    stat_ids: [...new Set(variants.map((variant) => variant.stat_id))]
      .filter((value): value is string => value !== null)
      .sort(),
    send_dates: [...new Set(sendDates)],
    recommended_table_values: [
      ...new Set(variants.map((variant) => variant.recommended_table)),
    ]
      .filter((value): value is string => value !== null)
      .sort(),
    provider_code: table.orgId,
    provider_name: providerName,
    landing_url: landingUrl.toString(),
    memberships,
    metadata_variants: variants,
  };
  return {
    externalId: `${table.orgId}/${table.tableId}`,
    recordType,
    title: primaryVariant.table_name,
    description: "",
    classification,
    providerCode: table.orgId,
    providerName,
    landingUrl: landingUrl.toString(),
    sourceModifiedAt: latestSendDate,
    payload,
  };
}

const database = openInventoryDatabase();
const startedAt = utcNow();
const runMode = apiKey === null ? "REVIEW" : "FULL";
database
  .prepare(
    `INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, status
    ) VALUES (?, ?, ?, ?, 'kosis-statistics-list-tree-crawler-v1',
      'kosis-statistics-list-json-parser-v1', ?, 'RUNNING')`,
  )
  .run(runId, epochId, sourceId, runMode, startedAt);

const insertArtifact = database.prepare(
  `INSERT OR IGNORE INTO raw_artifact (
    artifact_id, run_id, source_id, official_url, local_path, fetched_at,
    mime_type, byte_length, sha256, row_count
  ) VALUES (?, ?, ?, ?, ?, ?, 'application/json', ?, ?, ?)`,
);

function persistArtifact(artifact: SavedArtifact): void {
  const artifactId = sha256(
    `${sourceId}\0${runId}\0${artifact.view_code}\0${artifact.parent_list_id}\0${artifact.raw_sha256}`,
  );
  insertArtifact.run(
    artifactId,
    runId,
    sourceId,
    artifact.official_url,
    artifact.local_path,
    artifact.fetched_at,
    artifact.raw_byte_length,
    artifact.raw_sha256,
    artifact.row_count,
  );
}

function writeReport(report: Record<string, unknown>): void {
  writeFileSync(
    resolve(reportDirectory, `${runId}.json`),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
}

async function runAuthenticationSmoke(): Promise<void> {
  const branch: Branch = {
    viewCode: selectedViews[0] ?? "MT_ZTITLE",
    parentId: startParentId,
    path:
      startParentId === ""
        ? []
        : [{ list_id: startParentId, list_name: null }],
  };
  const rawText = await fetchRaw(branch, null);
  const parsed = requireObject(JSON.parse(rawText) as unknown, "KOSIS response");
  const errorCode = optionalString(parsed, "err", "KOSIS response");
  const errorMessage = optionalString(parsed, "errMsg", "KOSIS response");
  const expectedMissingKeyError = errorCode === "10";
  const artifact = saveArtifact(branch, rawText, 0);
  persistArtifact(artifact);
  const partialReasons = [
    "KOSIS_API_KEY_NOT_CONFIGURED",
    "AUTHENTICATION_PROBE_ONLY",
    expectedMissingKeyError ? null : "UNEXPECTED_AUTH_PROBE_RESPONSE",
  ].filter((value): value is string => value !== null);
  const notes = {
    documentation_url: documentationUrl,
    official_documentation_says_api_key_required: true,
    unauthenticated_probe_error_code: errorCode,
    unauthenticated_probe_error_message: errorMessage,
    unauthenticated_probe_matches_documentation: expectedMissingKeyError,
    credential_persisted: false,
    requested_views: selectedViews,
    start_parent_id: startParentId,
    partial_reasons: partialReasons,
  };
  database
    .prepare(
      `UPDATE crawl_run
       SET status = 'PARTIAL', finished_at = ?, fetched_count = 0,
           unique_count = 0, fatal_error_count = 0, notes = ?
       WHERE run_id = ?`,
    )
    .run(utcNow(), JSON.stringify(notes), runId);
  const report = {
    run_id: runId,
    epoch_id: epochId,
    source_id: sourceId,
    status: "PARTIAL",
    ...notes,
    raw_directory: relative(repositoryRoot, runDirectory).replaceAll(
      "\\",
      "/",
    ),
    authentication_probe_artifact: artifact,
  };
  writeReport(report);
  console.log(JSON.stringify(report, null, 2));
}

async function runAuthenticatedTraversal(): Promise<void> {
  if (apiKey === null) {
    throw new Error("authenticated traversal requires KOSIS_API_KEY");
  }
  const frontier: Branch[] = selectedViews.map((viewCode) => ({
    viewCode,
    parentId: startParentId,
    path:
      startParentId === ""
        ? []
        : [{ list_id: startParentId, list_name: null }],
  }));
  const discoveredBranches = new Map(
    frontier.map((branch) => [branchKey(branch), branch]),
  );
  const visitedBranches = new Set<string>();
  const branchAudits: BranchAudit[] = [];
  const tables = new Map<string, TableAccumulator>();
  const exactRowsByBranch = new Map<string, Set<string>>();
  const tableReferencesByView = new Map<ViewCode, number>();
  const tableIdsByView = new Map<ViewCode, Set<string>>();
  const listReferencesByView = new Map<ViewCode, number>();
  const listIdsByView = new Map<ViewCode, Set<string>>();
  let responseRows = 0;
  let listNodeReferences = 0;
  let tableReferences = 0;
  let exactDuplicateRows = 0;
  let duplicateListNodeReferences = 0;
  let duplicateTableReferencesWithinView = 0;
  let metadataConflicts = 0;
  let emptyBranches = 0;
  let limitedByBranchCap = false;

  while (frontier.length > 0) {
    const remaining =
      maxBranches === null
        ? concurrency
        : Math.min(concurrency, maxBranches - visitedBranches.size);
    if (remaining <= 0) {
      limitedByBranchCap = true;
      break;
    }
    const batch = frontier.splice(0, remaining);
    const fetchedBatch = await Promise.all(
      batch.map(async (branch) => {
        const rawText = await fetchRaw(branch, apiKey);
        const parsed = parseBranchResponse(rawText, branch.viewCode);
        const artifact = saveArtifact(branch, rawText, parsed.rows.length);
        persistArtifact(artifact);
        return { branch, parsed, artifact };
      }),
    );
    fetchedBatch.sort((left, right) =>
      compareStrings(branchKey(left.branch), branchKey(right.branch)),
    );

    for (const { branch, parsed, artifact } of fetchedBatch) {
      const currentBranchKey = branchKey(branch);
      if (visitedBranches.has(currentBranchKey)) {
        throw new Error(`branch fetched twice: ${currentBranchKey}`);
      }
      visitedBranches.add(currentBranchKey);
      responseRows += parsed.rows.length;
      if (parsed.emptyErrorCode !== null) {
        emptyBranches += 1;
      }
      const exactRows = new Set<string>();
      exactRowsByBranch.set(currentBranchKey, exactRows);
      const childListIds = new Set<string>();
      const branchTableIds = new Set<string>();
      let branchListRows = 0;
      let branchTableRows = 0;
      let branchDuplicateRows = 0;

      for (const row of parsed.rows) {
        const exactRowKey = JSON.stringify(row);
        if (exactRows.has(exactRowKey)) {
          exactDuplicateRows += 1;
          branchDuplicateRows += 1;
        }
        exactRows.add(exactRowKey);

        if (row.kind === "LIST") {
          branchListRows += 1;
          listNodeReferences += 1;
          childListIds.add(row.listId);
          listReferencesByView.set(
            row.viewCode,
            (listReferencesByView.get(row.viewCode) ?? 0) + 1,
          );
          const viewListIds = listIdsByView.get(row.viewCode) ?? new Set();
          if (viewListIds.has(row.listId)) {
            duplicateListNodeReferences += 1;
          }
          viewListIds.add(row.listId);
          listIdsByView.set(row.viewCode, viewListIds);
          const child: Branch = {
            viewCode: row.viewCode,
            parentId: row.listId,
            path: [
              ...branch.path,
              { list_id: row.listId, list_name: row.listName },
            ],
          };
          const childKey = branchKey(child);
          if (!discoveredBranches.has(childKey)) {
            discoveredBranches.set(childKey, child);
            frontier.push(child);
          }
          continue;
        }

        branchTableRows += 1;
        tableReferences += 1;
        const channelId = tableChannelId(row);
        branchTableIds.add(channelId);
        tableReferencesByView.set(
          row.viewCode,
          (tableReferencesByView.get(row.viewCode) ?? 0) + 1,
        );
        const viewTableIds = tableIdsByView.get(row.viewCode) ?? new Set();
        if (viewTableIds.has(channelId)) {
          duplicateTableReferencesWithinView += 1;
        }
        viewTableIds.add(channelId);
        tableIdsByView.set(row.viewCode, viewTableIds);

        let table = tables.get(channelId);
        if (table === undefined) {
          table = {
            orgId: row.orgId,
            tableId: row.tableId,
            memberships: new Map(),
            metadataByView: new Map(),
            metadataConflicts: 0,
          };
          tables.set(channelId, table);
        }
        const membership: TableMembership = {
          view_code: row.viewCode,
          view_name: row.viewName,
          parent_list_id: branch.parentId,
          list_path: branch.path,
        };
        table.memberships.set(membershipKey(membership), membership);
        const variant: TableMetadataVariant = {
          view_code: row.viewCode,
          table_name: row.tableName,
          stat_id: row.statId,
          send_date: row.sendDate,
          recommended_table: row.recommendedTable,
        };
        const previousVariant = table.metadataByView.get(row.viewCode);
        if (
          previousVariant !== undefined &&
          metadataVariantKey(previousVariant) !== metadataVariantKey(variant)
        ) {
          table.metadataConflicts += 1;
          metadataConflicts += 1;
        } else if (previousVariant === undefined) {
          table.metadataByView.set(row.viewCode, variant);
        }
      }

      branchAudits.push({
        ...artifact,
        response_kind:
          parsed.emptyErrorCode === null ? "ROWS" : "EMPTY",
        empty_error_code: parsed.emptyErrorCode,
        empty_error_message: parsed.emptyErrorMessage,
        list_node_rows: branchListRows,
        table_rows: branchTableRows,
        child_list_ids: [...childListIds].sort(),
        table_channel_ids: [...branchTableIds].sort(),
        exact_duplicate_rows: branchDuplicateRows,
      });
    }

    if (
      visitedBranches.size <= concurrency ||
      visitedBranches.size % 25 < concurrency
    ) {
      console.error(
        `KOSIS tree: visited ${visitedBranches.size.toLocaleString()}, discovered ${discoveredBranches.size.toLocaleString()}, pending ${frontier.length.toLocaleString()}, unique tables ${tables.size.toLocaleString()}`,
      );
    }
  }

  const requestedAllViews =
    selectedViews.length === OFFICIAL_VIEW_CODES.length &&
    OFFICIAL_VIEW_CODES.every((viewCode) => selectedViews.includes(viewCode));
  const allRootsVisited = selectedViews.every((viewCode) =>
    visitedBranches.has(branchKey({ viewCode, parentId: startParentId })),
  );
  const treeBranchesReconciled =
    frontier.length === 0 &&
    discoveredBranches.size === visitedBranches.size &&
    visitedBranches.size === branchAudits.length;
  const artifactRowsReconciled =
    branchAudits.reduce((sum, audit) => sum + audit.row_count, 0) ===
    responseRows;
  const exactRowsReconciled =
    [...exactRowsByBranch.values()].reduce((sum, rows) => sum + rows.size, 0) +
      exactDuplicateRows ===
    responseRows;
  const fullTraversal =
    requestedAllViews &&
    startParentId === "" &&
    maxBranches === null &&
    !limitedByBranchCap &&
    allRootsVisited &&
    treeBranchesReconciled &&
    artifactRowsReconciled &&
    exactRowsReconciled &&
    exactDuplicateRows === 0 &&
    metadataConflicts === 0;
  const status = fullTraversal ? "COMPLETE" : "PARTIAL";
  const partialReasons = [
    !requestedAllViews ? "PARTIAL_VIEW_SCOPE" : null,
    startParentId !== "" ? "CUSTOM_START_PARENT_ID" : null,
    maxBranches !== null ? "BRANCH_CAP_CONFIGURED" : null,
    limitedByBranchCap ? "BRANCH_CAP_REACHED" : null,
    !allRootsVisited ? "NOT_ALL_SELECTED_ROOTS_VISITED" : null,
    !treeBranchesReconciled ? "TREE_BRANCH_RECONCILIATION_FAILED" : null,
    !artifactRowsReconciled ? "ARTIFACT_ROW_RECONCILIATION_FAILED" : null,
    !exactRowsReconciled ? "PARSED_ROW_RECONCILIATION_FAILED" : null,
    exactDuplicateRows > 0 ? "EXACT_DUPLICATE_ROWS" : null,
    metadataConflicts > 0 ? "WITHIN_VIEW_METADATA_CONFLICTS" : null,
  ].filter((value): value is string => value !== null);

  const records = [...tables.values()]
    .map(toInventoryRecord)
    .sort((left, right) =>
      compareStrings(left.externalId, right.externalId),
    );
  const existingRows = database
    .prepare(
      `SELECT external_id, payload_sha256
       FROM source_observation
       WHERE source_id = ? AND record_type = ?`,
    )
    .all(sourceId, recordType) as Array<{
    external_id: string;
    payload_sha256: string;
  }>;
  const existing = new Map(
    existingRows.map((row) => [row.external_id, row.payload_sha256]),
  );
  let newCount = 0;
  let changedCount = 0;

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
  const insertSnapshotMember = database.prepare(
    `INSERT OR IGNORE INTO source_snapshot_member (run_id, observation_id)
     VALUES (?, ?)`,
  );
  const insertChecklist = database.prepare(
    `INSERT OR IGNORE INTO mcp_checklist (observation_id, status, updated_at)
     VALUES (?, 'UNASSESSED', ?)`,
  );

  database.exec("BEGIN IMMEDIATE");
  try {
    const now = utcNow();
    for (const record of records) {
      const payloadJson = JSON.stringify(record.payload);
      const payloadSha256 = sha256(payloadJson);
      const previousHash = existing.get(record.externalId);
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
      insertSnapshotMember.run(runId, observationId);
      insertChecklist.run(observationId, now);
    }
    if (status === "COMPLETE") {
      database
        .prepare(
          `UPDATE source_observation
           SET active_in_source = 0
           WHERE source_id = ? AND record_type = ?
             AND observation_id NOT IN (
               SELECT observation_id
               FROM source_snapshot_member
               WHERE run_id = ?
             )`,
        )
        .run(sourceId, recordType, runId);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  const currentExternalIds = new Set(records.map((record) => record.externalId));
  const missingCount =
    status === "COMPLETE"
      ? [...existing.keys()].filter(
          (externalId) => !currentExternalIds.has(externalId),
        ).length
      : 0;
  const perView = selectedViews.map((viewCode) => {
    const discovered = [...discoveredBranches.values()].filter(
      (branch) => branch.viewCode === viewCode,
    ).length;
    const visited = [...visitedBranches].filter((key) =>
      key.startsWith(`${viewCode}\0`),
    ).length;
    const listReferences = listReferencesByView.get(viewCode) ?? 0;
    const uniqueListIds = listIdsByView.get(viewCode)?.size ?? 0;
    const viewTableReferences = tableReferencesByView.get(viewCode) ?? 0;
    const uniqueTableIds = tableIdsByView.get(viewCode)?.size ?? 0;
    return {
      view_code: viewCode,
      branches_discovered: discovered,
      branches_visited: visited,
      branches_pending: discovered - visited,
      branch_counts_reconciled: discovered === visited,
      list_node_references: listReferences,
      unique_list_node_ids: uniqueListIds,
      duplicate_list_node_references: listReferences - uniqueListIds,
      table_references: viewTableReferences,
      unique_table_channel_ids: uniqueTableIds,
      duplicate_table_references: viewTableReferences - uniqueTableIds,
    };
  });
  const notes = {
    documentation_url: documentationUrl,
    official_documentation_says_api_key_required: true,
    authenticated_with_environment_key: true,
    credential_persisted: false,
    official_view_codes: OFFICIAL_VIEW_CODES,
    requested_views: selectedViews,
    start_parent_id: startParentId,
    root_parent_id_for_full_traversal: "",
    configured_max_branches: maxBranches,
    concurrency,
    request_delay_ms: requestDelayMs,
    limited_by_branch_cap: limitedByBranchCap,
    upstream_global_total_available: false,
    upstream_count_note:
      "statisticsList.do returns self-delimiting child arrays, not a global table count; completeness is reconciled by draining every discovered branch.",
    tree_branches_reconciled: treeBranchesReconciled,
    artifact_rows_reconciled: artifactRowsReconciled,
    parsed_rows_reconciled: exactRowsReconciled,
    all_selected_roots_visited: allRootsVisited,
    partial_reasons: partialReasons,
    per_view: perView,
    list_node_references: listNodeReferences,
    unique_discovered_branches: discoveredBranches.size,
    visited_branches: visitedBranches.size,
    pending_branches: frontier.length,
    empty_branches: emptyBranches,
    table_references: tableReferences,
    unique_table_channel_ids: tables.size,
    duplicate_table_references_across_tree: tableReferences - tables.size,
    duplicate_list_node_references: duplicateListNodeReferences,
    duplicate_table_references_within_view: duplicateTableReferencesWithinView,
    exact_duplicate_rows: exactDuplicateRows,
    within_view_metadata_conflicts: metadataConflicts,
  };
  database
    .prepare(
      `UPDATE crawl_run
       SET status = ?, finished_at = ?, reported_total = NULL,
           fetched_count = ?, unique_count = ?, new_count = ?,
           changed_count = ?, missing_count = ?, fatal_error_count = 0,
           notes = ?
       WHERE run_id = ?`,
    )
    .run(
      status,
      utcNow(),
      responseRows,
      records.length,
      newCount,
      changedCount,
      missingCount,
      JSON.stringify(notes),
      runId,
    );

  branchAudits.sort((left, right) =>
    compareStrings(
      `${left.view_code}\0${left.parent_list_id}`,
      `${right.view_code}\0${right.parent_list_id}`,
    ),
  );
  const report = {
    run_id: runId,
    epoch_id: epochId,
    source_id: sourceId,
    status,
    ...notes,
    fetched_response_rows: responseRows,
    unique_tables: records.length,
    new_count: newCount,
    changed_count: changedCount,
    missing_count: missingCount,
    raw_directory: relative(repositoryRoot, runDirectory).replaceAll(
      "\\",
      "/",
    ),
    branch_audits: branchAudits,
  };
  writeReport(report);
  console.log(JSON.stringify(report, null, 2));
}

try {
  if (apiKey === null) {
    await runAuthenticationSmoke();
  } else {
    await runAuthenticatedTraversal();
  }
  database.close();
} catch (error) {
  const errorMessage = redactCredential(error);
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
        error: errorMessage,
        documentation_url: documentationUrl,
        credential_persisted: false,
      }),
      runId,
    );
  writeReport({
    run_id: runId,
    epoch_id: epochId,
    source_id: sourceId,
    status: "FAILED",
    error: errorMessage,
    documentation_url: documentationUrl,
    credential_persisted: false,
    raw_directory: relative(repositoryRoot, runDirectory).replaceAll(
      "\\",
      "/",
    ),
  });
  database.close();
  throw new Error(errorMessage);
}
