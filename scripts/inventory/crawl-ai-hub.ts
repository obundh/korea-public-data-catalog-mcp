import { createHash } from "node:crypto";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { createGzip } from "node:zlib";

import {
  auditAiHubFileReconciliation,
  auditAiHubEnumeration,
  canonicalizeAiHubPayload,
  parseAiHubAjaxFileList,
  parseAiHubCatalogPage,
  parseAiHubDatasetDetail,
  parseAiHubFileTree,
  parseAiHubShellList,
  type AiHubCatalogKind,
  type AiHubCatalogRow,
  type AiHubAjaxFileRow,
  type AiHubDatasetDetail,
  type AiHubFileTreeRow,
  type AiHubShellListRow,
} from "./ai-hub-collector-lib.js";
import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

const SOURCE_ID = "ai-hub";
const WEB_ORIGIN = "https://www.aihub.or.kr";
const API_ORIGIN = "https://api.aihub.or.kr";
const MAIN_LIST_URL = `${WEB_ORIGIN}/aihubdata/data/list.do?currMenu=115&topMenu=100`;
const EXTERNAL_LIST_URL = `${WEB_ORIGIN}/aihubdata/extrldata/list.do?currMenu=118&topMenu=100`;
const SHELL_DATASET_LIST_URL = `${API_ORIGIN}/info/dataset.do`;
const SHELL_PACKAGE_LIST_URL = `${API_ORIGIN}/info/datapckage.do`;
const SHELL_GUIDE_URL = `${WEB_ORIGIN}/devsport/apishell/list.do?currMenu=403&topMenu=100`;
const AJAX_FILE_LIST_URL = `${WEB_ORIGIN}/aihubdata/data/aJaxS3FileList.do`;
const API_KEY_ENV = "AIHUB_API_KEY";

const RECORD_TYPES = [
  "AIHUB_DATASET",
  "AIHUB_EXTERNAL_DATASET",
  "AIHUB_DATA_PACKAGE",
  "AIHUB_DATASET_FILE",
  "AIHUB_PACKAGE_FILE",
  "AIHUB_API_OPERATION",
] as const;

type AiHubRecordType = (typeof RECORD_TYPES)[number];
type ChecklistStatus = "ACCESS_EVIDENCE_READY" | "BLOCKED_AUTH" | "LIVE_VERIFIED";

interface Config {
  epochId: string;
  pageSize: number;
  concurrency: number;
  retries: number;
  timeoutMs: number;
  maxMainPages: number | null;
  maxDetails: number | null;
  maxDatasetTrees: number | null;
  maxPackageTrees: number | null;
  explicitCapConfigured: boolean;
  apiKeyPresent: boolean;
}

interface FetchedResponse {
  url: string;
  fetchedAt: string;
  status: number;
  mimeType: string;
  body: string;
  attempt: number;
}

interface ParsedFetch<T> {
  parsed: T | null;
  response: FetchedResponse | null;
  error: string | null;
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

interface InventoryRecord {
  externalId: string;
  recordType: AiHubRecordType;
  title: string;
  description: string;
  classification: string;
  landingUrl: string;
  payload: Record<string, unknown>;
  checklistStatus: ChecklistStatus;
}

interface PersistResult {
  newCount: number;
  changedCount: number;
  missingCount: number;
}

interface DetailResult {
  key: string;
  detail: AiHubDatasetDetail | null;
  error: string | null;
}

interface TreeResult {
  key: string;
  files: AiHubFileTreeRow[] | null;
  error: string | null;
}

interface AjaxFileResult {
  key: string;
  files: AiHubAjaxFileRow[] | null;
  error: string | null;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeAiHubPayload(value));
}

function safeIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function optionalPositiveIntegerEnv(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function loadConfig(): Config {
  const capNames = [
    "AI_HUB_MAX_MAIN_PAGES",
    "AI_HUB_MAX_DETAILS",
    "AI_HUB_MAX_DATASET_TREES",
    "AI_HUB_MAX_PACKAGE_TREES",
  ];
  return {
    epochId: process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18",
    pageSize: safeIntegerEnv("AI_HUB_PAGE_SIZE", 1000),
    concurrency: safeIntegerEnv("AI_HUB_CONCURRENCY", 8),
    retries: safeIntegerEnv("AI_HUB_RETRIES", 4),
    timeoutMs: safeIntegerEnv("AI_HUB_TIMEOUT_MS", 45_000),
    maxMainPages: optionalPositiveIntegerEnv("AI_HUB_MAX_MAIN_PAGES"),
    maxDetails: optionalPositiveIntegerEnv("AI_HUB_MAX_DETAILS"),
    maxDatasetTrees: optionalPositiveIntegerEnv("AI_HUB_MAX_DATASET_TREES"),
    maxPackageTrees: optionalPositiveIntegerEnv("AI_HUB_MAX_PACKAGE_TREES"),
    explicitCapConfigured: capNames.some((name) => Boolean(process.env[name]?.trim())),
    apiKeyPresent: Boolean(process.env[API_KEY_ENV]?.trim()),
  };
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

async function fetchOnce(url: string, timeoutMs: number, attempt: number): Promise<FetchedResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "user-agent": "korea-public-data-census/0.1 (+AI-Hub official enumeration)",
        accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5",
      },
    });
    return {
      url,
      fetchedAt: utcNow(),
      status: response.status,
      mimeType: response.headers.get("content-type") ?? "application/octet-stream",
      body: await response.text(),
      attempt,
    };
  } finally {
    clearTimeout(timer);
  }
}

class RawBundleWriter {
  private readonly gzip;
  private readonly output;
  private readonly digest = createHash("sha256");
  private queue: Promise<void> = Promise.resolve();
  private byteLength = 0;
  private rowCount = 0;
  private closed = false;

  constructor(
    private readonly localFile: string,
    private readonly officialUrl: string,
  ) {
    this.gzip = createGzip({ level: 9 });
    this.output = createWriteStream(localFile);
    this.gzip.pipe(this.output);
  }

  write(response: FetchedResponse, validationError: string | null): Promise<void> {
    if (this.closed) throw new Error("raw bundle writer is already closed");
    const line = Buffer.from(
      `${JSON.stringify({
        url: response.url,
        fetched_at: response.fetchedAt,
        http_status: response.status,
        mime_type: response.mimeType,
        attempt: response.attempt,
        validation_error: validationError,
        body: response.body,
      })}\n`,
      "utf8",
    );
    this.queue = this.queue.then(async () => {
      this.digest.update(line);
      this.byteLength += line.length;
      this.rowCount += 1;
      if (!this.gzip.write(line)) {
        await new Promise<void>((resolvePromise, rejectPromise) => {
          const onDrain = () => {
            cleanup();
            resolvePromise();
          };
          const onError = (error: Error) => {
            cleanup();
            rejectPromise(error);
          };
          const cleanup = () => {
            this.gzip.off("drain", onDrain);
            this.gzip.off("error", onError);
          };
          this.gzip.once("drain", onDrain);
          this.gzip.once("error", onError);
        });
      }
    });
    return this.queue;
  }

  async close(): Promise<SavedArtifact> {
    if (this.closed) throw new Error("raw bundle writer was closed twice");
    this.closed = true;
    await this.queue;
    this.gzip.end();
    await finished(this.output);
    return {
      officialUrl: this.officialUrl,
      localPath: relative(repositoryRoot, this.localFile).replaceAll("\\", "/"),
      fetchedAt: utcNow(),
      mimeType: "application/x-ndjson; profile=raw-http-responses",
      byteLength: this.byteLength,
      sha256: this.digest.digest("hex"),
      rowCount: this.rowCount,
    };
  }
}

async function fetchParsed<T>(
  url: string,
  config: Config,
  writer: RawBundleWriter,
  parser: (body: string) => T,
  requireHttpOk: boolean,
): Promise<ParsedFetch<T>> {
  let lastResponse: FetchedResponse | null = null;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= config.retries; attempt += 1) {
    try {
      const response = await fetchOnce(url, config.timeoutMs, attempt);
      lastResponse = response;
      if (requireHttpOk && (response.status < 200 || response.status >= 300)) {
        throw new Error(`HTTP ${response.status}`);
      }
      const parsed = parser(response.body);
      await writer.write(response, null);
      return { parsed, response, error: null };
    } catch (error) {
      lastError = error;
      if (attempt < config.retries) {
        await sleep(Math.min(4000, 250 * 2 ** (attempt - 1)));
      }
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  if (lastResponse) await writer.write(lastResponse, message);
  return { parsed: null, response: lastResponse, error: message };
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, values.length || 1)) },
    async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= values.length) return;
        results[index] = await operation(values[index] as T, index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function compareNumericStrings(left: string, right: string): number {
  return left.localeCompare(right, "en", { numeric: true });
}

function addUniqueCatalogRows(
  target: Map<string, AiHubCatalogRow>,
  rows: readonly AiHubCatalogRow[],
): void {
  for (const row of rows) {
    const existing = target.get(row.datasetId);
    if (
      existing &&
      canonicalJson(existing) !== canonicalJson(row)
    ) {
      throw new Error(`AI Hub catalog pages conflict for dataset ${row.datasetId}`);
    }
    target.set(row.datasetId, row);
  }
}

function detailUrl(kind: AiHubCatalogKind, datasetId: string): string {
  const currentMenu = kind === "data" ? "115" : "118";
  return `${WEB_ORIGIN}/aihubdata/data/view.do?currMenu=${currentMenu}&topMenu=100&aihubDataSe=${kind}&dataSetSn=${datasetId}`;
}

function buildOperationRecords(): InventoryRecord[] {
  const operations: Array<{
    id: string;
    title: string;
    method: "GET";
    urlTemplate: string;
    auth: "none" | "api_key_and_dataset_approval";
    status: ChecklistStatus;
  }> = [
    {
      id: "list-datasets",
      title: "AI Hub aihubshell 데이터셋 목록 조회",
      method: "GET",
      urlTemplate: SHELL_DATASET_LIST_URL,
      auth: "none",
      status: "LIVE_VERIFIED",
    },
    {
      id: "list-dataset-files",
      title: "AI Hub aihubshell 데이터셋 파일 트리 조회",
      method: "GET",
      urlTemplate: `${API_ORIGIN}/info/{datasetkey}.do`,
      auth: "none",
      status: "LIVE_VERIFIED",
    },
    {
      id: "list-data-packages",
      title: "AI Hub aihubshell 데이터패키지 목록 조회",
      method: "GET",
      urlTemplate: SHELL_PACKAGE_LIST_URL,
      auth: "none",
      status: "LIVE_VERIFIED",
    },
    {
      id: "list-data-package-files",
      title: "AI Hub aihubshell 데이터패키지 파일 트리 조회",
      method: "GET",
      urlTemplate: `${API_ORIGIN}/info/pckage/{datapckagekey}.do`,
      auth: "none",
      status: "LIVE_VERIFIED",
    },
    {
      id: "download-dataset",
      title: "AI Hub 데이터셋 전체 또는 선택 파일 다운로드",
      method: "GET",
      urlTemplate: `${API_ORIGIN}/down/0.6/{datasetkey}.do?fileSn={filekey_or_all}`,
      auth: "api_key_and_dataset_approval",
      status: "BLOCKED_AUTH",
    },
    {
      id: "download-data-package",
      title: "AI Hub 데이터패키지 전체 또는 선택 파일 다운로드",
      method: "GET",
      urlTemplate: `${API_ORIGIN}/down/pckage/0.6/{datapckagekey}.do?fileSn={filekey_or_all}`,
      auth: "api_key_and_dataset_approval",
      status: "BLOCKED_AUTH",
    },
  ];
  return operations.map((operation) => ({
    externalId: `operation:${operation.id}`,
    recordType: "AIHUB_API_OPERATION",
    title: operation.title,
    description:
      operation.auth === "none"
        ? "AI Hub가 공개한 무인증 조회 오퍼레이션"
        : "사용자 API 키와 사전 데이터 승인 후 호출 가능한 다운로드 오퍼레이션",
    classification: "AI Hub Open API",
    landingUrl: SHELL_GUIDE_URL,
    payload: {
      operationId: operation.id,
      method: operation.method,
      urlTemplate: operation.urlTemplate,
      authentication: operation.auth,
      credentialEnvironmentVariable:
        operation.auth === "none" ? null : API_KEY_ENV,
      credentialPersisted: false,
      officialGuideUrl: SHELL_GUIDE_URL,
    },
    checklistStatus: operation.status,
  }));
}

const config = loadConfig();
const database = openInventoryDatabase();
const startedAt = utcNow();
const runId = `ai-hub-full-${compactTimestamp()}`;
const runDirectory = resolve(repositoryRoot, "inventory/raw/ai-hub", runId);
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
mkdirSync(runDirectory, { recursive: true });
mkdirSync(reportDirectory, { recursive: true });

database
  .prepare(
    `INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, status, notes
    ) VALUES (?, ?, ?, 'FULL', ?, ?, ?, 'RUNNING', ?)`,
  )
  .run(
    runId,
    config.epochId,
    SOURCE_ID,
    "ai-hub-collector-v2",
    "ai-hub-parser-v3",
    startedAt,
    JSON.stringify({ credential_environment_variable: API_KEY_ENV, credential_present: config.apiKeyPresent }),
  );

const catalogWriter = new RawBundleWriter(
  resolve(runDirectory, "catalog-pages.jsonl.gz"),
  MAIN_LIST_URL,
);
const detailWriter = new RawBundleWriter(
  resolve(runDirectory, "detail-pages.jsonl.gz"),
  `${WEB_ORIGIN}/aihubdata/data/view.do`,
);
const shellIndexWriter = new RawBundleWriter(
  resolve(runDirectory, "shell-indexes.jsonl.gz"),
  SHELL_DATASET_LIST_URL,
);
const shellTreeWriter = new RawBundleWriter(
  resolve(runDirectory, "shell-trees.jsonl.gz"),
  `${API_ORIGIN}/info/{datasetkey}.do`,
);
const ajaxFileWriter = new RawBundleWriter(
  resolve(runDirectory, "ajax-file-lists.jsonl.gz"),
  AJAX_FILE_LIST_URL,
);
let writersClosed = false;

async function closeWriters(): Promise<SavedArtifact[]> {
  if (writersClosed) return [];
  writersClosed = true;
  return Promise.all([
    catalogWriter.close(),
    detailWriter.close(),
    shellIndexWriter.close(),
    shellTreeWriter.close(),
    ajaxFileWriter.close(),
  ]);
}

function persistArtifacts(artifacts: SavedArtifact[]): void {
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
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const artifact of artifacts) {
      insertArtifact.run(
        sha256(`${SOURCE_ID}\0${artifact.sha256}`),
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
        sha256(`${runId}\0${artifact.localPath}\0${artifact.sha256}`),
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
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function persistRecords(records: readonly InventoryRecord[], enumerationComplete: boolean): PersistResult {
  const placeholders = RECORD_TYPES.map(() => "?").join(", ");
  const existingRows = database
    .prepare(
      `SELECT observation_id, external_id, record_type, payload_sha256
       FROM source_observation
       WHERE source_id = ? AND record_type IN (${placeholders})`,
    )
    .all(SOURCE_ID, ...RECORD_TYPES) as unknown as Array<{
      observation_id: string;
      external_id: string;
      record_type: string;
      payload_sha256: string;
    }>;
  const existingHashes = new Map(
    existingRows.map((row) => [`${row.record_type}\0${row.external_id}`, row.payload_sha256]),
  );
  const currentKeys = new Set<string>();
  const now = utcNow();
  let newCount = 0;
  let changedCount = 0;
  const upsertObservation = database.prepare(
    `INSERT INTO source_observation (
      observation_id, source_id, external_id, record_type, title,
      description, classification, provider_code, provider_name,
      landing_url, source_modified_at, payload_json, payload_sha256,
      active_in_source, first_seen_at, last_seen_at, first_run_id, last_run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(source_id, external_id, record_type) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      classification = excluded.classification,
      provider_code = excluded.provider_code,
      provider_name = excluded.provider_name,
      landing_url = excluded.landing_url,
      payload_json = excluded.payload_json,
      payload_sha256 = excluded.payload_sha256,
      active_in_source = 1,
      last_seen_at = excluded.last_seen_at,
      last_run_id = excluded.last_run_id`,
  );
  const insertSnapshot = database.prepare(
    `INSERT OR IGNORE INTO source_snapshot_member (run_id, observation_id) VALUES (?, ?)`,
  );
  const upsertChecklist = database.prepare(
    `INSERT INTO mcp_checklist (observation_id, status, evidence_json, updated_at)
     VALUES (?, ?, ?, ?)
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
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const record of records) {
      const key = `${record.recordType}\0${record.externalId}`;
      if (currentKeys.has(key)) throw new Error(`duplicate AI Hub record ${key}`);
      currentKeys.add(key);
      const payloadJson = canonicalJson(record.payload);
      const payloadHash = sha256(payloadJson);
      const previousHash = existingHashes.get(key);
      if (previousHash === undefined) newCount += 1;
      else if (previousHash !== payloadHash) changedCount += 1;
      const observationId = sha256(`${SOURCE_ID}\0${record.recordType}\0${record.externalId}`);
      upsertObservation.run(
        observationId,
        SOURCE_ID,
        record.externalId,
        record.recordType,
        record.title,
        record.description,
        record.classification,
        "NIA",
        "한국지능정보사회진흥원",
        record.landingUrl,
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
            kind: "AI_HUB_OFFICIAL_CENSUS",
            run_id: runId,
            enumeration_complete: enumerationComplete,
            credential_environment_variable:
              record.checklistStatus === "BLOCKED_AUTH" ? API_KEY_ENV : null,
            dataset_approval_may_be_required: record.checklistStatus === "BLOCKED_AUTH",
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
           WHERE source_id = ? AND record_type IN (${placeholders})
             AND observation_id NOT IN (
               SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
             )`,
        )
        .run(SOURCE_ID, ...RECORD_TYPES, runId);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return {
    newCount,
    changedCount,
    missingCount: enumerationComplete
      ? existingRows.filter((row) => !currentKeys.has(`${row.record_type}\0${row.external_id}`)).length
      : 0,
  };
}

function upsertReconciliation(
  metricName: string,
  reportedValue: number,
  observedValue: number,
  reason: string,
  evidence: unknown,
  statusOverride: "EVIDENCE_ACCEPTED" | null = null,
): void {
  const now = utcNow();
  const existing = database
    .prepare(
      `SELECT reported_value, observed_value, consecutive_identical_full_runs
       FROM count_reconciliation
       WHERE epoch_id = ? AND source_id = ? AND metric_name = ?`,
    )
    .get(config.epochId, SOURCE_ID, metricName) as
    | { reported_value: number; observed_value: number; consecutive_identical_full_runs: number }
    | undefined;
  const consecutive =
    existing && existing.reported_value === reportedValue && existing.observed_value === observedValue
      ? existing.consecutive_identical_full_runs + 1
      : 1;
  const delta = observedValue - reportedValue;
  database
    .prepare(
      `INSERT INTO count_reconciliation (
        reconciliation_id, epoch_id, source_id, metric_name, reported_value,
        observed_value, delta, status, consecutive_identical_full_runs, reason,
        evidence_json, first_run_id, last_run_id, created_at, updated_at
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
      sha256(`${config.epochId}\0${SOURCE_ID}\0${metricName}`),
      config.epochId,
      SOURCE_ID,
      metricName,
      reportedValue,
      observedValue,
      delta,
      statusOverride ?? (delta === 0 ? "RESOLVED" : "OPEN"),
      consecutive,
      reason,
      JSON.stringify(evidence),
      runId,
      runId,
      now,
      now,
    );
}

try {
  const mainFirstUrl = `${MAIN_LIST_URL}&srchPagePer=${config.pageSize}&pageIndex=1&srchOrder=ORDER001`;
  const mainFirst = await fetchParsed(
    mainFirstUrl,
    config,
    catalogWriter,
    (body) => parseAiHubCatalogPage(body, "data"),
    true,
  );
  if (!mainFirst.parsed) throw new Error(`AI Hub main catalog failed: ${mainFirst.error}`);
  const expectedMainPages = Math.max(1, Math.ceil(mainFirst.parsed.reportedTotal / config.pageSize));
  if (mainFirst.parsed.reportedLastPage !== expectedMainPages) {
    throw new Error(
      `AI Hub main pagination mismatch: HTML=${mainFirst.parsed.reportedLastPage}, calculated=${expectedMainPages}`,
    );
  }
  const requestedMainPages = Math.min(expectedMainPages, config.maxMainPages ?? expectedMainPages);
  const remainingPageNumbers = Array.from(
    { length: Math.max(0, requestedMainPages - 1) },
    (_value, index) => index + 2,
  );
  const remainingPages = await mapConcurrent(
    remainingPageNumbers,
    Math.min(config.concurrency, 4),
    async (page) => {
      const url = `${MAIN_LIST_URL}&srchPagePer=${config.pageSize}&pageIndex=${page}&srchOrder=ORDER001`;
      const fetched = await fetchParsed(
        url,
        config,
        catalogWriter,
        (body) => parseAiHubCatalogPage(body, "data"),
        true,
      );
      if (!fetched.parsed) throw new Error(`AI Hub main page ${page} failed: ${fetched.error}`);
      console.error(`AI Hub main catalog: page ${page}/${requestedMainPages}, rows=${fetched.parsed.rows.length}`);
      return fetched.parsed;
    },
  );
  const mainPages = [mainFirst.parsed, ...remainingPages];
  if (mainPages.some((page) => page.reportedTotal !== mainFirst.parsed?.reportedTotal)) {
    throw new Error("AI Hub main catalog total changed during enumeration");
  }
  const mainRowsById = new Map<string, AiHubCatalogRow>();
  for (const page of mainPages) addUniqueCatalogRows(mainRowsById, page.rows);
  const mainRows = [...mainRowsById.values()].sort((left, right) =>
    compareNumericStrings(left.datasetId, right.datasetId),
  );

  const externalUrl = `${EXTERNAL_LIST_URL}&srchPagePer=1000&pageIndex=1`;
  const externalFetch = await fetchParsed(
    externalUrl,
    config,
    catalogWriter,
    (body) => parseAiHubCatalogPage(body, "extrldata"),
    true,
  );
  if (!externalFetch.parsed) throw new Error(`AI Hub external catalog failed: ${externalFetch.error}`);
  const externalRows = externalFetch.parsed.rows;

  const shellDatasetFetch = await fetchParsed(
    SHELL_DATASET_LIST_URL,
    config,
    shellIndexWriter,
    (body) => parseAiHubShellList(body, "dataset"),
    false,
  );
  if (!shellDatasetFetch.parsed) {
    throw new Error(`AI Hub shell dataset list failed: ${shellDatasetFetch.error}`);
  }
  const shellDatasets = shellDatasetFetch.parsed;
  const shellPackageFetch = await fetchParsed(
    SHELL_PACKAGE_LIST_URL,
    config,
    shellIndexWriter,
    (body) => parseAiHubShellList(body, "package"),
    false,
  );
  if (!shellPackageFetch.parsed) {
    throw new Error(`AI Hub shell package list failed: ${shellPackageFetch.error}`);
  }
  const shellPackages = shellPackageFetch.parsed;

  const allCatalogRows = [...mainRows, ...externalRows].sort((left, right) =>
    `${left.catalogKind}:${left.datasetId}`.localeCompare(
      `${right.catalogKind}:${right.datasetId}`,
      "en",
      { numeric: true },
    ),
  );
  const selectedDetails = allCatalogRows.slice(0, config.maxDetails ?? allCatalogRows.length);
  const detailResults = await mapConcurrent(
    selectedDetails,
    config.concurrency,
    async (row, index): Promise<DetailResult> => {
      const key = `${row.catalogKind}:${row.datasetId}`;
      const fetched = await fetchParsed(
        detailUrl(row.catalogKind, row.datasetId),
        config,
        detailWriter,
        parseAiHubDatasetDetail,
        true,
      );
      if ((index + 1) % 50 === 0 || index + 1 === selectedDetails.length) {
        console.error(`AI Hub detail pages: ${index + 1}/${selectedDetails.length}`);
      }
      return { key, detail: fetched.parsed, error: fetched.error };
    },
  );

  const selectedDatasetTrees = shellDatasets.slice(
    0,
    config.maxDatasetTrees ?? shellDatasets.length,
  );
  const datasetTreeResults = await mapConcurrent(
    selectedDatasetTrees,
    config.concurrency,
    async (dataset, index): Promise<TreeResult> => {
      const fetched = await fetchParsed(
        `${API_ORIGIN}/info/${dataset.key}.do`,
        config,
        shellTreeWriter,
        parseAiHubFileTree,
        false,
      );
      if ((index + 1) % 50 === 0 || index + 1 === selectedDatasetTrees.length) {
        console.error(`AI Hub dataset trees: ${index + 1}/${selectedDatasetTrees.length}`);
      }
      return { key: dataset.key, files: fetched.parsed, error: fetched.error };
    },
  );

  const selectedPackageTrees = shellPackages.slice(
    0,
    config.maxPackageTrees ?? shellPackages.length,
  );
  const packageTreeResults = await mapConcurrent(
    selectedPackageTrees,
    Math.min(config.concurrency, 3),
    async (dataPackage): Promise<TreeResult> => {
      const fetched = await fetchParsed(
        `${API_ORIGIN}/info/pckage/${dataPackage.key}.do`,
        config,
        shellTreeWriter,
        parseAiHubFileTree,
        false,
      );
      return { key: dataPackage.key, files: fetched.parsed, error: fetched.error };
    },
  );

  const [datasetAjaxResults, packageAjaxResults] = await Promise.all([
    mapConcurrent(
      selectedDatasetTrees,
      config.concurrency,
      async (dataset, index): Promise<AjaxFileResult> => {
        const url = new URL(AJAX_FILE_LIST_URL);
        url.searchParams.set("dataSetSn", dataset.key);
        url.searchParams.set("dataPckageSn", "");
        const fetched = await fetchParsed(
          url.toString(),
          config,
          ajaxFileWriter,
          parseAiHubAjaxFileList,
          true,
        );
        if ((index + 1) % 50 === 0 || index + 1 === selectedDatasetTrees.length) {
          console.error(`AI Hub AJAX dataset files: ${index + 1}/${selectedDatasetTrees.length}`);
        }
        return { key: dataset.key, files: fetched.parsed, error: fetched.error };
      },
    ),
    mapConcurrent(
      selectedPackageTrees,
      Math.min(config.concurrency, 3),
      async (dataPackage): Promise<AjaxFileResult> => {
        const url = new URL(AJAX_FILE_LIST_URL);
        url.searchParams.set("dataSetSn", "");
        url.searchParams.set("dataPckageSn", dataPackage.key);
        const fetched = await fetchParsed(
          url.toString(),
          config,
          ajaxFileWriter,
          parseAiHubAjaxFileList,
          true,
        );
        return { key: dataPackage.key, files: fetched.parsed, error: fetched.error };
      },
    ),
  ]);

  const artifacts = await closeWriters();
  persistArtifacts(artifacts);

  const successfulDetails = new Map(
    detailResults
      .filter((result): result is DetailResult & { detail: AiHubDatasetDetail } => result.detail !== null)
      .map((result) => [result.key, result.detail]),
  );
  const successfulDatasetTrees = new Map(
    datasetTreeResults
      .filter((result): result is TreeResult & { files: AiHubFileTreeRow[] } => result.files !== null)
      .map((result) => [result.key, result.files]),
  );
  const successfulPackageTrees = new Map(
    packageTreeResults
      .filter((result): result is TreeResult & { files: AiHubFileTreeRow[] } => result.files !== null)
      .map((result) => [result.key, result.files]),
  );
  const successfulDatasetAjaxFiles = new Map(
    datasetAjaxResults
      .filter(
        (result): result is AjaxFileResult & { files: AiHubAjaxFileRow[] } =>
          result.files !== null,
      )
      .map((result) => [result.key, result.files]),
  );
  const successfulPackageAjaxFiles = new Map(
    packageAjaxResults
      .filter(
        (result): result is AjaxFileResult & { files: AiHubAjaxFileRow[] } =>
          result.files !== null,
      )
      .map((result) => [result.key, result.files]),
  );
  const audit = auditAiHubEnumeration({
    mainReportedTotal: mainFirst.parsed.reportedTotal,
    mainRows,
    externalReportedTotal: externalFetch.parsed.reportedTotal,
    externalRows,
    shellDatasets,
    shellPackages,
    detailKeys: [...successfulDetails.keys()],
    fileTreeDatasetKeys: [...successfulDatasetTrees.keys()],
    packageTreeKeys: [...successfulPackageTrees.keys()],
  });
  const missingDatasetAjaxKeys = shellDatasets
    .map((row) => row.key)
    .filter((key) => !successfulDatasetAjaxFiles.has(key))
    .sort(compareNumericStrings);
  const missingPackageAjaxKeys = shellPackages
    .map((row) => row.key)
    .filter((key) => !successfulPackageAjaxFiles.has(key))
    .sort(compareNumericStrings);
  const datasetFileAudits = [...successfulDatasetTrees.entries()].map(
    ([key, shellFiles]) => ({
      key,
      audit: auditAiHubFileReconciliation(
        shellFiles,
        successfulDatasetAjaxFiles.get(key) ?? [],
      ),
    }),
  );
  const packageFileAudits = [...successfulPackageTrees.entries()].map(
    ([key, shellFiles]) => ({
      key,
      audit: auditAiHubFileReconciliation(
        shellFiles,
        successfulPackageAjaxFiles.get(key) ?? [],
      ),
    }),
  );
  const fileInventoryMismatchCount = [...datasetFileAudits, ...packageFileAudits].reduce(
    (sum, entry) =>
      sum +
      entry.audit.shellOnlyFileKeys.length +
      entry.audit.ajaxOnlyFileKeys.length +
      entry.audit.pathMismatches.length,
    0,
  );
  const fileInventoriesComplete =
    missingDatasetAjaxKeys.length === 0 &&
    missingPackageAjaxKeys.length === 0 &&
    datasetFileAudits.every((entry) => entry.audit.complete) &&
    packageFileAudits.every((entry) => entry.audit.complete);
  const enumerationComplete =
    !config.explicitCapConfigured &&
    requestedMainPages === expectedMainPages &&
    audit.complete &&
    fileInventoriesComplete;

  const shellDatasetByKey = new Map(shellDatasets.map((row) => [row.key, row]));
  const records: InventoryRecord[] = [];
  for (const row of mainRows) {
    const shell = shellDatasetByKey.get(row.datasetId) ?? null;
    const files = successfulDatasetTrees.get(row.datasetId) ?? [];
    const exactFilesByKey = new Map(
      (successfulDatasetAjaxFiles.get(row.datasetId) ?? []).map((file) => [
        file.fileKey,
        file,
      ]),
    );
    const detail = successfulDetails.get(`data:${row.datasetId}`) ?? null;
    records.push({
      externalId: `dataset:${row.datasetId}`,
      recordType: "AIHUB_DATASET",
      title: row.title,
      description: detail?.fields["데이터 출처"] ?? "AI Hub 인공지능 학습용 데이터셋",
      classification: row.category,
      landingUrl: row.landingUrl,
      payload: {
        catalog: row,
        detail,
        shell: shell
          ? {
              datasetKey: shell.key,
              title: shell.title,
              fileCount: files.length,
              fileTreeUrl: `${API_ORIGIN}/info/${shell.key}.do`,
              downloadUrlTemplate: `${API_ORIGIN}/down/0.6/${shell.key}.do?fileSn={filekey_or_all}`,
            }
          : null,
        authentication: {
          environmentVariable: API_KEY_ENV,
          datasetApprovalRequired: true,
          credentialPersisted: false,
        },
      },
      checklistStatus: "BLOCKED_AUTH",
    });
    for (const file of files) {
      const exactFile = exactFilesByKey.get(file.fileKey) ?? null;
      records.push({
        externalId: `dataset:${row.datasetId}:file:${file.fileKey}`,
        recordType: "AIHUB_DATASET_FILE",
        title: `${row.title} / ${file.path.join(" / ")}`,
        description: `AI Hub dataset ${row.datasetId} file ${file.fileKey}`,
        classification: row.category,
        landingUrl: row.landingUrl,
        payload: {
          datasetKey: row.datasetId,
          datasetTitle: row.title,
          file: {
            ...file,
            approximateByteLengthFromShell: file.byteLength,
            exactByteLength: exactFile?.byteLength ?? null,
            byteLength: exactFile?.byteLength ?? file.byteLength,
            ajaxPath: exactFile?.path ?? null,
            independentlyReconciled: exactFile !== null,
          },
          downloadUrlTemplate: `${API_ORIGIN}/down/0.6/${row.datasetId}.do?fileSn=${file.fileKey}`,
          authentication: {
            header: "apikey",
            environmentVariable: API_KEY_ENV,
            datasetApprovalRequired: true,
            credentialPersisted: false,
          },
        },
        checklistStatus: "BLOCKED_AUTH",
      });
    }
  }
  for (const row of externalRows) {
    const detail = successfulDetails.get(`extrldata:${row.datasetId}`) ?? null;
    records.push({
      externalId: `external-dataset:${row.datasetId}`,
      recordType: "AIHUB_EXTERNAL_DATASET",
      title: row.title,
      description: detail?.fields["데이터 출처"] ?? "AI Hub 기관 제공 데이터셋",
      classification: row.category,
      landingUrl: row.landingUrl,
      payload: {
        catalog: row,
        detail,
        shellDatasetKey: shellDatasetByKey.has(row.datasetId) ? row.datasetId : null,
        authentication: {
          environmentVariable: API_KEY_ENV,
          approvalMayBeRequired: true,
          credentialPersisted: false,
        },
      },
      checklistStatus: "BLOCKED_AUTH",
    });
  }
  for (const dataPackage of shellPackages) {
    const files = successfulPackageTrees.get(dataPackage.key) ?? [];
    const exactFilesByKey = new Map(
      (successfulPackageAjaxFiles.get(dataPackage.key) ?? []).map((file) => [
        file.fileKey,
        file,
      ]),
    );
    records.push({
      externalId: `package:${dataPackage.key}`,
      recordType: "AIHUB_DATA_PACKAGE",
      title: dataPackage.title,
      description: "AI Hub aihubshell 데이터패키지",
      classification: "데이터패키지",
      landingUrl: SHELL_GUIDE_URL,
      payload: {
        packageKey: dataPackage.key,
        title: dataPackage.title,
        fileCount: files.length,
        fileTreeUrl: `${API_ORIGIN}/info/pckage/${dataPackage.key}.do`,
        downloadUrlTemplate: `${API_ORIGIN}/down/pckage/0.6/${dataPackage.key}.do?fileSn={filekey_or_all}`,
        authentication: {
          environmentVariable: API_KEY_ENV,
          approvalRequired: true,
          credentialPersisted: false,
        },
      },
      checklistStatus: "BLOCKED_AUTH",
    });
    for (const file of files) {
      const exactFile = exactFilesByKey.get(file.fileKey) ?? null;
      records.push({
        externalId: `package:${dataPackage.key}:file:${file.fileKey}`,
        recordType: "AIHUB_PACKAGE_FILE",
        title: `${dataPackage.title} / ${file.path.join(" / ")}`,
        description: `AI Hub data package ${dataPackage.key} file ${file.fileKey}`,
        classification: "데이터패키지",
        landingUrl: SHELL_GUIDE_URL,
        payload: {
          packageKey: dataPackage.key,
          packageTitle: dataPackage.title,
          file: {
            ...file,
            approximateByteLengthFromShell: file.byteLength,
            exactByteLength: exactFile?.byteLength ?? null,
            byteLength: exactFile?.byteLength ?? file.byteLength,
            ajaxPath: exactFile?.path ?? null,
            independentlyReconciled: exactFile !== null,
          },
          downloadUrlTemplate: `${API_ORIGIN}/down/pckage/0.6/${dataPackage.key}.do?fileSn=${file.fileKey}`,
          authentication: {
            header: "apikey",
            environmentVariable: API_KEY_ENV,
            approvalRequired: true,
            credentialPersisted: false,
          },
        },
        checklistStatus: "BLOCKED_AUTH",
      });
    }
  }
  records.push(...buildOperationRecords());

  const persist = persistRecords(records, enumerationComplete);
  upsertReconciliation(
    "main_catalog_reported_vs_unique",
    mainFirst.parsed.reportedTotal,
    mainRows.length,
    "AI Hub 화면의 공식 데이터셋 보고 건수와 전수 목록의 고유 dataSetSn을 대조한다.",
    { run_id: runId, list_url: mainFirstUrl },
  );
  upsertReconciliation(
    "external_catalog_reported_vs_unique",
    externalFetch.parsed.reportedTotal,
    externalRows.length,
    "AI Hub 기관 제공 데이터의 공식 보고 건수와 고유 dataSetSn을 대조한다.",
    { run_id: runId, list_url: externalUrl },
  );
  upsertReconciliation(
    "shell_dataset_ids_outside_main_catalog",
    0,
    audit.shellOnlyDatasetKeys.length,
    "aihubshell datasetkey가 화면 개방데이터 dataSetSn의 부분집합인지 대조한다.",
    { run_id: runId, ids: audit.shellOnlyDatasetKeys },
  );
  upsertReconciliation(
    "missing_dataset_details",
    0,
    audit.missingDetailKeys.length,
    "화면 카탈로그의 모든 개방·기관 제공 데이터 상세 페이지를 조회했는지 대조한다.",
    { run_id: runId, ids: audit.missingDetailKeys },
  );
  upsertReconciliation(
    "missing_shell_dataset_trees",
    0,
    audit.missingFileTreeDatasetKeys.length,
    "aihubshell 목록의 모든 datasetkey 파일 트리를 조회했는지 대조한다.",
    { run_id: runId, ids: audit.missingFileTreeDatasetKeys },
  );
  upsertReconciliation(
    "missing_shell_package_trees",
    0,
    audit.missingPackageTreeKeys.length,
    "aihubshell 목록의 모든 datapckagekey 파일 트리를 조회했는지 대조한다.",
    { run_id: runId, ids: audit.missingPackageTreeKeys },
  );
  upsertReconciliation(
    "missing_ajax_dataset_file_lists",
    0,
    missingDatasetAjaxKeys.length,
    "aihubshell datasetkey마다 화면의 독립 AJAX 파일 목록을 조회했는지 대조한다.",
    { run_id: runId, ids: missingDatasetAjaxKeys },
  );
  upsertReconciliation(
    "missing_ajax_package_file_lists",
    0,
    missingPackageAjaxKeys.length,
    "aihubshell datapckagekey마다 화면의 독립 AJAX 파일 목록을 조회했는지 대조한다.",
    { run_id: runId, ids: missingPackageAjaxKeys },
  );
  upsertReconciliation(
    "shell_vs_ajax_file_key_and_path_mismatches",
    0,
    fileInventoryMismatchCount,
    "공식 shell 파일 트리와 화면 AJAX 목록의 fileSn 및 전체 경로 집합을 독립 대조한다.",
    {
      run_id: runId,
      dataset_mismatches: datasetFileAudits.filter((entry) => !entry.audit.complete),
      package_mismatches: packageFileAudits.filter((entry) => !entry.audit.complete),
    },
  );
  upsertReconciliation(
    "top_level_catalog_vs_normalized_access_records",
    mainFirst.parsed.reportedTotal + externalFetch.parsed.reportedTotal + shellPackages.length,
    records.length,
    "공식 top-level 데이터셋·기관데이터·패키지 1,024개가 파일 및 오퍼레이션 접근 단위로 확장되어 동일 단위의 단순 합계가 아니므로 계층 차이를 증거로 수용한다.",
    {
      run_id: runId,
      top_level: {
        datasets: mainFirst.parsed.reportedTotal,
        external_datasets: externalFetch.parsed.reportedTotal,
        packages: shellPackages.length,
      },
      normalized_by_type: Object.fromEntries(
        RECORD_TYPES.map((recordType) => [
          recordType,
          records.filter((record) => record.recordType === recordType).length,
        ]),
      ),
    },
    "EVIDENCE_ACCEPTED",
  );

  const shellTitleMismatches = shellDatasets
    .map((shell) => {
      const catalog = mainRowsById.get(shell.key);
      return catalog && catalog.title !== shell.title
        ? { key: shell.key, catalog_title: catalog.title, shell_title: shell.title }
        : null;
    })
    .filter((value): value is NonNullable<typeof value> => value !== null);
  const recordCounts = Object.fromEntries(
    RECORD_TYPES.map((recordType) => [
      recordType,
      records.filter((record) => record.recordType === recordType).length,
    ]),
  );
  const report = {
    report_type: "ai-hub-catalog-and-file-tree-census-v2",
    generated_at: utcNow(),
    epoch_id: config.epochId,
    run_id: runId,
    status: enumerationComplete ? "COMPLETE" : "PARTIAL",
    enumeration_complete: enumerationComplete,
    source: {
      owner: "과학기술정보통신부·한국지능정보사회진흥원",
      catalog_url: MAIN_LIST_URL,
      external_catalog_url: EXTERNAL_LIST_URL,
      shell_guide_url: SHELL_GUIDE_URL,
    },
    configuration: {
      page_size: config.pageSize,
      concurrency: config.concurrency,
      retries: config.retries,
      limits_present: config.explicitCapConfigured,
      credential_environment_variable: API_KEY_ENV,
      credential_present: config.apiKeyPresent,
      credential_persisted: false,
    },
    catalog: {
      main_reported: mainFirst.parsed.reportedTotal,
      main_unique: mainRows.length,
      external_reported: externalFetch.parsed.reportedTotal,
      external_unique: externalRows.length,
      shell_dataset_count: shellDatasets.length,
      shell_package_count: shellPackages.length,
      shell_title_mismatch_count: shellTitleMismatches.length,
      shell_title_mismatches: shellTitleMismatches,
    },
    detail_pages: {
      expected: allCatalogRows.length,
      attempted: selectedDetails.length,
      succeeded: successfulDetails.size,
      failures: detailResults.filter((result) => result.error !== null),
    },
    file_trees: {
      dataset_expected: shellDatasets.length,
      dataset_attempted: selectedDatasetTrees.length,
      dataset_succeeded: successfulDatasetTrees.size,
      dataset_failures: datasetTreeResults.filter((result) => result.error !== null),
      package_expected: shellPackages.length,
      package_attempted: selectedPackageTrees.length,
      package_succeeded: successfulPackageTrees.size,
      package_failures: packageTreeResults.filter((result) => result.error !== null),
      ajax_dataset_expected: shellDatasets.length,
      ajax_dataset_attempted: selectedDatasetTrees.length,
      ajax_dataset_succeeded: successfulDatasetAjaxFiles.size,
      ajax_dataset_failures: datasetAjaxResults.filter((result) => result.error !== null),
      ajax_package_expected: shellPackages.length,
      ajax_package_attempted: selectedPackageTrees.length,
      ajax_package_succeeded: successfulPackageAjaxFiles.size,
      ajax_package_failures: packageAjaxResults.filter((result) => result.error !== null),
      dataset_file_count: [...successfulDatasetTrees.values()].reduce(
        (sum, files) => sum + files.length,
        0,
      ),
      package_file_count: [...successfulPackageTrees.values()].reduce(
        (sum, files) => sum + files.length,
        0,
      ),
      ajax_dataset_file_count: [...successfulDatasetAjaxFiles.values()].reduce(
        (sum, files) => sum + files.length,
        0,
      ),
      ajax_package_file_count: [...successfulPackageAjaxFiles.values()].reduce(
        (sum, files) => sum + files.length,
        0,
      ),
    },
    identifier_reconciliation: audit,
    file_inventory_reconciliation: {
      complete: fileInventoriesComplete,
      missing_dataset_ajax_keys: missingDatasetAjaxKeys,
      missing_package_ajax_keys: missingPackageAjaxKeys,
      mismatch_count: fileInventoryMismatchCount,
      dataset_mismatches: datasetFileAudits.filter((entry) => !entry.audit.complete),
      package_mismatches: packageFileAudits.filter((entry) => !entry.audit.complete),
    },
    records: {
      total: records.length,
      by_type: recordCounts,
      new_count: persist.newCount,
      changed_count: persist.changedCount,
      missing_count: persist.missingCount,
    },
    access_and_content: {
      status: "PARTIAL_AUTH_AND_CONTENT_NOT_DOWNLOADED",
      reason:
        "목록·상세·파일키는 전수 열거했지만 실제 학습데이터 다운로드는 사용자 키, 데이터셋별 승인, 데이터별 대용량 저장공간이 필요하다.",
      credential_environment_variable: API_KEY_ENV,
      dataset_approval_required: true,
      raw_dataset_content_downloaded: false,
    },
    raw_artifacts: artifacts,
  };
  const reportPath = resolve(reportDirectory, `ai-hub-census-${compactTimestamp()}.json`);
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  const finishedAt = utcNow();
  database
    .prepare(
      `UPDATE crawl_run SET
        finished_at = ?, status = ?, reported_total = ?, fetched_count = ?,
        unique_count = ?, new_count = ?, changed_count = ?, missing_count = ?,
        fatal_error_count = 0, artifact_sha256 = ?, notes = ?
       WHERE run_id = ?`,
    )
    .run(
      finishedAt,
      enumerationComplete ? "COMPLETE" : "PARTIAL",
      mainFirst.parsed.reportedTotal + externalFetch.parsed.reportedTotal + shellPackages.length,
      artifacts.reduce((sum, artifact) => sum + artifact.rowCount, 0),
      records.length,
      persist.newCount,
      persist.changedCount,
      persist.missingCount,
      sha256(artifacts.map((artifact) => artifact.sha256).sort().join("\n")),
      JSON.stringify({
        enumeration_complete: enumerationComplete,
        access_status: report.access_and_content.status,
        report: relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
        counts: report.records,
      }),
      runId,
    );
  database
    .prepare(
      `UPDATE source_registry
       SET review_state = CASE
         WHEN review_state IN ('CANDIDATE', 'OFFICIAL_URL_VERIFIED')
           THEN 'ENUMERATION_VERIFIED'
         ELSE review_state END,
         last_checked_at = ?
       WHERE source_id = ?`,
    )
    .run(finishedAt, SOURCE_ID);
  console.log(JSON.stringify({ ...report, report: relative(repositoryRoot, reportPath).replaceAll("\\", "/") }, null, 2));
} catch (error) {
  try {
    const artifacts = await closeWriters();
    persistArtifacts(artifacts);
  } catch (closeError) {
    console.error(`AI Hub raw bundle close failed: ${String(closeError)}`);
  }
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  database
    .prepare(
      `UPDATE crawl_run
       SET finished_at = ?, status = 'FAILED', fatal_error_count = 1, notes = ?
       WHERE run_id = ?`,
    )
    .run(utcNow(), JSON.stringify({ error: message }), runId);
  throw error;
} finally {
  database.close();
}
