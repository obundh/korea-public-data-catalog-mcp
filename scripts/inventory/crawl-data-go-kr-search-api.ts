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

type CatalogType = "FILE" | "API" | "STD";
type Grouping = "PER_TYPE" | "ALL";

interface SearchRecord {
  dataName: string;
  dataDescription?: string | null;
  useScopeCode?: string | null;
  firstBrmName?: string | null;
  secondBrmName?: string | null;
  organization?: string | null;
  coreDataName?: string | null;
  keywords?: unknown;
  dataProvisionType?: string | null;
  extension?: unknown;
  institutionType?: string | null;
  dataType: CatalogType;
  updateDate?: string | null;
  detailPageUrl: string;
  columns?: unknown;
  corpApi?: boolean | null;
  coreData?: boolean | null;
  [key: string]: unknown;
}

interface SearchResult {
  sum: number;
  dataCount: number;
  data: SearchRecord[];
}

interface ParsedResponse {
  statusCode: number;
  result: SearchResult;
}

interface RequestGroup {
  id: string;
  dataTypes: CatalogType[];
}

interface FetchAudit {
  group: string;
  requested_data_types: CatalogType[];
  offset: number;
  size: number;
  reported_sum: number;
  reported_data_count: number;
  parsed_rows: number;
  raw_sha256: string;
  raw_byte_length: number;
  raw_path: string;
}

interface InventoryRecord {
  externalId: string;
  recordType: CatalogType;
  title: string;
  description: string;
  classification: string;
  providerName: string;
  landingUrl: string;
  sourceModifiedAt: string | null;
  payload: Record<string, unknown>;
}

const sourceId = "data-go-kr-search-api";
const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const endpoint =
  "https://api.odcloud.kr/api/GetSearchDataList/v1/searchData";
const documentationUrl = "https://www.data.go.kr/data/15112888/openapi.do";
const testKey = "data-portal-test-key";
const configuredKey = process.env.DATA_GO_KR_SEARCH_KEY?.trim();
const serviceKey = configuredKey || testKey;
const usingTestKey = serviceKey === testKey;
const grouping = readGrouping(process.env.DATA_GO_KR_SEARCH_GROUPING);
const requestedTypes = readTypes(process.env.DATA_GO_KR_SEARCH_TYPES);
const size = readInteger(
  "DATA_GO_KR_SEARCH_SIZE",
  process.env.DATA_GO_KR_SEARCH_SIZE,
  usingTestKey ? 10 : 10_000,
  1,
  10_000,
);
const configuredMaxRequests = readOptionalInteger(
  "DATA_GO_KR_SEARCH_MAX_REQUESTS",
  process.env.DATA_GO_KR_SEARCH_MAX_REQUESTS,
  1,
);
// The official test key does not support reliable filtering or pagination.
// Even if a caller sets a larger cap, one request is enough for connectivity
// and parser smoke verification and must never become a COMPLETE census run.
const maxRequests = usingTestKey ? 1 : configuredMaxRequests;
const runId = `${sourceId}-full-${compactTimestamp()}`;
const runDirectory = resolve(
  repositoryRoot,
  `inventory/raw/data-go-kr-search-api/${runId}`,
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

function readGrouping(value: string | undefined): Grouping {
  const normalized = (value ?? "PER_TYPE").trim().toUpperCase();
  if (normalized !== "PER_TYPE" && normalized !== "ALL") {
    throw new Error(
      `DATA_GO_KR_SEARCH_GROUPING must be PER_TYPE or ALL: ${value}`,
    );
  }
  return normalized;
}

function readTypes(value: string | undefined): CatalogType[] {
  const values = (value ?? "FILE,API,STD")
    .split(",")
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
  if (values.length === 0) {
    throw new Error("DATA_GO_KR_SEARCH_TYPES must contain FILE, API, or STD");
  }
  const result: CatalogType[] = [];
  for (const valueItem of values) {
    if (valueItem !== "FILE" && valueItem !== "API" && valueItem !== "STD") {
      throw new Error(
        `DATA_GO_KR_SEARCH_TYPES contains an unsupported value: ${valueItem}`,
      );
    }
    if (!result.includes(valueItem)) {
      result.push(valueItem);
    }
  }
  return result;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function redactCredential(value: unknown): string {
  let message = value instanceof Error ? value.message : String(value);
  for (const secret of [serviceKey, encodeURIComponent(serviceKey)]) {
    if (secret) {
      message = message.replaceAll(secret, "[REDACTED]");
    }
  }
  return message;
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

function requireNonnegativeInteger(value: unknown, context: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${context} must be a nonnegative integer`);
  }
  return value as number;
}

function parseResponse(rawText: string): ParsedResponse {
  const root = requireObject(JSON.parse(rawText) as unknown, "response");
  const statusCode = requireNonnegativeInteger(
    root.statusCode,
    "response.statusCode",
  );
  // The current official Swagger definition describes result as an array,
  // while the live endpoint returns a singleton object. Accept both shapes,
  // but reject multiple result blocks because their reconciliation is unclear.
  const rawResult = Array.isArray(root.result)
    ? root.result.length === 1
      ? root.result[0]
      : undefined
    : root.result;
  if (rawResult === undefined) {
    throw new Error("response.result must be an object or singleton array");
  }
  const result = requireObject(rawResult, "response.result");
  const sum = requireNonnegativeInteger(result.sum, "response.result.sum");
  const dataCount = requireNonnegativeInteger(
    result.dataCount,
    "response.result.dataCount",
  );
  if (!Array.isArray(result.data)) {
    throw new Error("response.result.data must be an array");
  }

  const data = result.data.map((item, index) => {
    const record = requireObject(item, `response.result.data[${index}]`);
    const dataType = record.dataType;
    if (dataType !== "FILE" && dataType !== "API" && dataType !== "STD") {
      throw new Error(
        `response.result.data[${index}].dataType is invalid: ${String(dataType)}`,
      );
    }
    if (typeof record.dataName !== "string" || !record.dataName.trim()) {
      throw new Error(`response.result.data[${index}].dataName is missing`);
    }
    if (
      typeof record.detailPageUrl !== "string" ||
      !record.detailPageUrl.trim()
    ) {
      throw new Error(
        `response.result.data[${index}].detailPageUrl is missing`,
      );
    }
    return record as unknown as SearchRecord;
  });

  if (dataCount !== data.length) {
    throw new Error(
      `reported dataCount ${dataCount} does not match parsed rows ${data.length}`,
    );
  }
  if (statusCode !== 200) {
    throw new Error(`response.statusCode is ${statusCode}, expected 200`);
  }
  return { statusCode, result: { sum, dataCount, data } };
}

function channelIdentity(record: SearchRecord): {
  externalId: string;
  channelId: string;
  normalizedUrl: string;
} {
  const url = new URL(record.detailPageUrl);
  if (url.hostname !== "www.data.go.kr" && url.hostname !== "data.go.kr") {
    throw new Error(`unexpected detailPageUrl host: ${record.detailPageUrl}`);
  }
  const match = url.pathname.match(
    /^\/data\/(\d+)\/(fileData|openapi|standard)\.do$/,
  );
  if (!match?.[1] || !match[2]) {
    throw new Error(`unrecognized detailPageUrl: ${record.detailPageUrl}`);
  }
  const pathType: CatalogType =
    match[2] === "fileData"
      ? "FILE"
      : match[2] === "openapi"
        ? "API"
        : "STD";
  if (pathType !== record.dataType) {
    throw new Error(
      `dataType ${record.dataType} conflicts with detailPageUrl ${record.detailPageUrl}`,
    );
  }
  const normalizedUrl = `https://www.data.go.kr${url.pathname}`;
  return {
    externalId: match[1],
    channelId: `${record.dataType}:${match[1]}`,
    normalizedUrl,
  };
}

function canonicalPayload(
  record: SearchRecord,
  identity: ReturnType<typeof channelIdentity>,
): Record<string, unknown> {
  return {
    external_id: identity.externalId,
    record_type: record.dataType,
    title: record.dataName,
    description: record.dataDescription ?? "",
    use_scope_code: record.useScopeCode ?? null,
    first_brm_name: record.firstBrmName ?? null,
    second_brm_name: record.secondBrmName ?? null,
    organization: record.organization ?? null,
    core_data_name: record.coreDataName ?? null,
    keywords: Array.isArray(record.keywords) ? record.keywords : [],
    data_provision_type: record.dataProvisionType ?? null,
    extensions: Array.isArray(record.extension) ? record.extension : [],
    institution_type: record.institutionType ?? null,
    update_date: record.updateDate ?? null,
    detail_page_url: identity.normalizedUrl,
    columns: Array.isArray(record.columns) ? record.columns : [],
    corp_api: record.corpApi ?? null,
    core_data: record.coreData ?? null,
  };
}

function toInventoryRecord(record: SearchRecord): InventoryRecord {
  const identity = channelIdentity(record);
  const payload = canonicalPayload(record, identity);
  return {
    externalId: identity.externalId,
    recordType: record.dataType,
    title: record.dataName.trim(),
    description:
      typeof record.dataDescription === "string"
        ? record.dataDescription
        : "",
    classification: [record.firstBrmName, record.secondBrmName]
      .filter((value): value is string =>
        typeof value === "string" && value.length > 0,
      )
      .join(" - "),
    providerName:
      typeof record.organization === "string" ? record.organization : "",
    landingUrl: identity.normalizedUrl,
    sourceModifiedAt:
      typeof record.updateDate === "string" && record.updateDate
        ? record.updateDate
        : null,
    payload,
  };
}

function requestGroups(): RequestGroup[] {
  if (grouping === "ALL") {
    return [{ id: "all", dataTypes: requestedTypes }];
  }
  return requestedTypes.map((type) => ({
    id: type.toLowerCase(),
    dataTypes: [type],
  }));
}

async function fetchPage(
  group: RequestGroup,
  offset: number,
): Promise<{ rawText: string; parsed: ParsedResponse }> {
  const url = new URL(endpoint);
  url.searchParams.set("serviceKey", serviceKey);
  const body = JSON.stringify({
    page: offset,
    size,
    dataType: group.dataTypes,
    sort: "updtDt",
    sortOrder: "desc",
  });
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "user-agent":
            "korea-public-data-mcp-census/0.1 (+public catalog inventory)",
        },
        body,
        signal: AbortSignal.timeout(120_000),
      });
      const rawText = await response.text();
      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} ${response.statusText}: ${rawText.slice(0, 500)}`,
        );
      }
      return { rawText, parsed: parseResponse(rawText) };
    } catch (error) {
      lastError = error;
      if (attempt < 4) {
        const delay = 750 * 2 ** (attempt - 1);
        await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
      }
    }
  }
  throw new Error(redactCredential(lastError));
}

function saveArtifact(
  group: RequestGroup,
  offset: number,
  rawText: string,
): { localPath: string; rawSha256: string; rawLength: number } {
  const raw = Buffer.from(rawText, "utf8");
  const compressed = gzipSync(raw, { level: 9 });
  const localPath = resolve(
    runDirectory,
    `${group.id}-offset-${String(offset).padStart(5, "0")}.json.gz`,
  );
  writeFileSync(localPath, compressed);
  return { localPath, rawSha256: sha256(raw), rawLength: raw.length };
}

const database = openInventoryDatabase();
const startedAt = utcNow();
database
  .prepare(
    `INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, status
    ) VALUES (?, ?, ?, 'FULL', 'data-go-kr-search-api-crawler-v1',
      'odcloud-search-json-parser-v1', ?, 'RUNNING')`,
  )
  .run(runId, epochId, sourceId, startedAt);

const groups = requestGroups();
const audits: FetchAudit[] = [];
const recordsByChannelId = new Map<string, InventoryRecord>();
const detailUrls = new Set<string>();
const groupSums = new Map<string, number>();
const groupChannelIds = new Map<string, Set<string>>();
const groupDetailUrls = new Map<string, Set<string>>();
const groupParsedRows = new Map<string, number>();
let parsedRows = 0;
let duplicateChannelRows = 0;
let duplicateDetailUrlRows = 0;
let typeFilterMismatchRows = 0;
let requestsMade = 0;
let limitedByRequestCap = false;

try {
  outer: for (const group of groups) {
    const idsForGroup = new Set<string>();
    const urlsForGroup = new Set<string>();
    groupChannelIds.set(group.id, idsForGroup);
    groupDetailUrls.set(group.id, urlsForGroup);
    groupParsedRows.set(group.id, 0);
    let offset = 0;
    let expectedSum: number | null = null;

    while (expectedSum === null || offset < expectedSum) {
      if (maxRequests !== null && requestsMade >= maxRequests) {
        limitedByRequestCap = true;
        break outer;
      }
      // The API documents page <= 90000. In practice page is a zero-based
      // offset, so the only valid complete sequence is 0, size, 2*size, ... .
      if (offset > 90_000) {
        throw new Error(
          `required offset ${offset} exceeds the API's documented 90000 limit`,
        );
      }

      const { rawText, parsed } = await fetchPage(group, offset);
      requestsMade += 1;
      const result = parsed.result;
      if (expectedSum === null) {
        expectedSum = result.sum;
        groupSums.set(group.id, result.sum);
      } else if (expectedSum !== result.sum) {
        throw new Error(
          `${group.id} sum changed during traversal: ${expectedSum} -> ${result.sum}`,
        );
      }
      if (result.data.length > size) {
        throw new Error(
          `${group.id} offset ${offset} returned ${result.data.length}, exceeding size ${size}`,
        );
      }
      if (offset + result.data.length < result.sum && result.data.length === 0) {
        throw new Error(
          `${group.id} offset ${offset} returned no rows before sum ${result.sum}`,
        );
      }

      const artifact = saveArtifact(group, offset, rawText);
      audits.push({
        group: group.id,
        requested_data_types: group.dataTypes,
        offset,
        size,
        reported_sum: result.sum,
        reported_data_count: result.dataCount,
        parsed_rows: result.data.length,
        raw_sha256: artifact.rawSha256,
        raw_byte_length: artifact.rawLength,
        raw_path: relative(repositoryRoot, artifact.localPath).replaceAll(
          "\\",
          "/",
        ),
      });

      for (const rawRecord of result.data) {
        parsedRows += 1;
        groupParsedRows.set(
          group.id,
          (groupParsedRows.get(group.id) ?? 0) + 1,
        );
        if (!group.dataTypes.includes(rawRecord.dataType)) {
          typeFilterMismatchRows += 1;
        }
        const identity = channelIdentity(rawRecord);
        if (idsForGroup.has(identity.channelId)) {
          duplicateChannelRows += 1;
        }
        idsForGroup.add(identity.channelId);
        urlsForGroup.add(identity.normalizedUrl);
        if (detailUrls.has(identity.normalizedUrl)) {
          duplicateDetailUrlRows += 1;
        }
        detailUrls.add(identity.normalizedUrl);
        recordsByChannelId.set(identity.channelId, toInventoryRecord(rawRecord));
      }

      offset += size;
      console.error(
        `search API ${group.id}: offset ${offset.toLocaleString()} / ${result.sum.toLocaleString()}, unique ${idsForGroup.size.toLocaleString()}`,
      );
      if (result.data.length < size) {
        break;
      }
    }
  }
} catch (error) {
  database
    .prepare(
      `UPDATE crawl_run
       SET status = 'FAILED', finished_at = ?, fatal_error_count = 1,
           fetched_count = ?, unique_count = ?, notes = ?
       WHERE run_id = ?`,
    )
    .run(
      utcNow(),
      parsedRows,
      recordsByChannelId.size,
      JSON.stringify({
        error: redactCredential(error),
        requests_made: requestsMade,
        offsets_are_zero_based: true,
        service_key_redacted: true,
      }),
      runId,
    );
  database.close();
  throw error;
}

const groupAudits = groups.map((group) => {
  const reportedSum = groupSums.get(group.id) ?? null;
  const parsedGroupRows = groupParsedRows.get(group.id) ?? 0;
  const uniqueChannels = groupChannelIds.get(group.id)?.size ?? 0;
  const uniqueDetailUrls = groupDetailUrls.get(group.id)?.size ?? 0;
  const sumMatchesParsedRows =
    reportedSum !== null && reportedSum === parsedGroupRows;
  const sumMatchesUniqueDetailUrls =
    reportedSum !== null && reportedSum === uniqueDetailUrls;
  const sumMatchesUniqueChannelIds =
    reportedSum !== null && reportedSum === uniqueChannels;
  return {
    group: group.id,
    requested_data_types: group.dataTypes,
    reported_sum: reportedSum,
    parsed_rows: parsedGroupRows,
    unique_detail_page_urls: uniqueDetailUrls,
    unique_channel_ids: uniqueChannels,
    sum_matches_parsed_rows: sumMatchesParsedRows,
    sum_matches_unique_detail_page_urls: sumMatchesUniqueDetailUrls,
    sum_matches_unique_channel_ids: sumMatchesUniqueChannelIds,
    count_matches:
      sumMatchesParsedRows &&
      sumMatchesUniqueDetailUrls &&
      sumMatchesUniqueChannelIds,
  };
});
const requestedAllChannels =
  requestedTypes.length === 3 &&
  requestedTypes.every((type) => ["FILE", "API", "STD"].includes(type));
const allGroupsReached = groupSums.size === groups.length;
const allGroupCountsMatch =
  allGroupsReached && groupAudits.every((audit) => audit.count_matches);
const identitiesMatch = detailUrls.size === recordsByChannelId.size;
const fullTraversal =
  !usingTestKey &&
  !limitedByRequestCap &&
  requestedAllChannels &&
  allGroupCountsMatch &&
  identitiesMatch &&
  duplicateChannelRows === 0 &&
  duplicateDetailUrlRows === 0 &&
  typeFilterMismatchRows === 0;
const status = fullTraversal ? "COMPLETE" : "PARTIAL";
const partialReasons = [
  usingTestKey ? "OFFICIAL_TEST_KEY_SMOKE_ONLY" : null,
  limitedByRequestCap ? "REQUEST_CAP_REACHED" : null,
  !requestedAllChannels ? "PARTIAL_CHANNEL_SCOPE" : null,
  !allGroupsReached ? "NOT_ALL_GROUPS_REACHED" : null,
  !allGroupCountsMatch ? "REPORTED_SUM_RECONCILIATION_FAILED" : null,
  !identitiesMatch ? "DETAIL_URL_AND_CHANNEL_ID_SET_SIZE_MISMATCH" : null,
  duplicateChannelRows > 0 ? "DUPLICATE_CHANNEL_ROWS" : null,
  duplicateDetailUrlRows > 0 ? "DUPLICATE_DETAIL_URL_ROWS" : null,
  typeFilterMismatchRows > 0 ? "TYPE_FILTER_MISMATCH" : null,
].filter((reason): reason is string => reason !== null);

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
    `${row.record_type}:${row.external_id}`,
    row.payload_sha256,
  ]),
);
let newCount = 0;
let changedCount = 0;

const upsertObservation = database.prepare(
  `INSERT INTO source_observation (
    observation_id, source_id, external_id, record_type, title,
    description, classification, provider_code, provider_name, landing_url,
    source_modified_at, payload_json, payload_sha256, active_in_source,
    first_seen_at, last_seen_at, first_run_id, last_run_id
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
const insertChecklist = database.prepare(
  `INSERT OR IGNORE INTO mcp_checklist (observation_id, status, updated_at)
   VALUES (?, 'UNASSESSED', ?)`,
);
const insertArtifact = database.prepare(
  `INSERT OR IGNORE INTO raw_artifact (
    artifact_id, run_id, source_id, official_url, local_path, fetched_at,
    mime_type, byte_length, sha256, row_count
  ) VALUES (?, ?, ?, ?, ?, ?, 'application/json', ?, ?, ?)`,
);

database.exec("BEGIN IMMEDIATE");
try {
  const now = utcNow();
  for (const [channelId, record] of recordsByChannelId) {
    const payloadJson = JSON.stringify(record.payload);
    const payloadSha256 = sha256(payloadJson);
    const previousHash = existing.get(channelId);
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

  for (const audit of audits) {
    const artifactId = sha256(
      `${sourceId}\0${runId}\0${audit.group}\0${audit.offset}\0${audit.raw_sha256}`,
    );
    insertArtifact.run(
      artifactId,
      runId,
      sourceId,
      endpoint,
      audit.raw_path,
      startedAt,
      audit.raw_byte_length,
      audit.raw_sha256,
      audit.parsed_rows,
    );
  }

  if (status === "COMPLETE") {
    database
      .prepare(
        `UPDATE source_observation
         SET active_in_source = 0
         WHERE source_id = ?
           AND observation_id NOT IN (
             SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
           )`,
      )
      .run(sourceId, runId);
  }
  database.exec("COMMIT");
} catch (error) {
  database.exec("ROLLBACK");
  database
    .prepare(
      `UPDATE crawl_run
       SET status = 'FAILED', finished_at = ?, fatal_error_count = 1,
           fetched_count = ?, unique_count = ?, notes = ?
       WHERE run_id = ?`,
    )
    .run(
      utcNow(),
      parsedRows,
      recordsByChannelId.size,
      JSON.stringify({
        error: redactCredential(error),
        phase: "ledger-write",
        requests_made: requestsMade,
        service_key_redacted: true,
      }),
      runId,
    );
  database.close();
  throw new Error(redactCredential(error));
}

const missingCount =
  status === "COMPLETE"
    ? [...existing.keys()].filter((key) => !recordsByChannelId.has(key)).length
    : 0;
const reportedTotal = groupAudits.reduce(
  (sum, audit) => sum + (audit.reported_sum ?? 0),
  0,
);
const notes = {
  documentation_url: documentationUrl,
  offsets_are_zero_based: true,
  offset_sequence: `0, ${size}, ${size * 2}, ...`,
  grouping,
  requested_types: requestedTypes,
  using_official_test_key: usingTestKey,
  key_required_for_complete_run: usingTestKey,
  test_key_limit:
    usingTestKey
      ? "Official test key does not support reliable pagination or conditional search."
      : null,
  configured_max_requests: configuredMaxRequests,
  effective_max_requests: maxRequests,
  limited_by_request_cap: limitedByRequestCap,
  partial_reasons: partialReasons,
  group_audits: groupAudits,
  unique_detail_page_urls: detailUrls.size,
  unique_channel_ids: recordsByChannelId.size,
  duplicate_channel_rows: duplicateChannelRows,
  duplicate_detail_url_rows: duplicateDetailUrlRows,
  type_filter_mismatch_rows: typeFilterMismatchRows,
  service_key_redacted: true,
};
database
  .prepare(
    `UPDATE crawl_run
     SET status = ?, finished_at = ?, reported_total = ?, fetched_count = ?,
         unique_count = ?, new_count = ?, changed_count = ?, missing_count = ?,
         fatal_error_count = ?, notes = ?
     WHERE run_id = ?`,
  )
  .run(
    status,
    utcNow(),
    reportedTotal,
    parsedRows,
    recordsByChannelId.size,
    newCount,
    changedCount,
    missingCount,
    status === "COMPLETE" ? 0 : 1,
    JSON.stringify(notes),
    runId,
  );

const report = {
  run_id: runId,
  epoch_id: epochId,
  source_id: sourceId,
  status,
  ...notes,
  requests_made: requestsMade,
  reported_total: reportedTotal,
  parsed_rows: parsedRows,
  unique_channel_ids: recordsByChannelId.size,
  unique_detail_page_urls: detailUrls.size,
  new_count: newCount,
  changed_count: changedCount,
  missing_count: missingCount,
  raw_directory: relative(repositoryRoot, runDirectory).replaceAll("\\", "/"),
  request_audits: audits,
};
writeFileSync(
  resolve(reportDirectory, `${runId}.json`),
  `${JSON.stringify(report, null, 2)}\n`,
  "utf8",
);
console.log(JSON.stringify(report, null, 2));
database.close();
