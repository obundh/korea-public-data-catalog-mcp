import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import {
  parseOneWindowPlatformList,
  type OneWindowPlatformRow,
} from "./nia-sector-platform-audit-lib.js";
import {
  auditOneWindowEnumeration,
  buildOneWindowInventoryRecord,
  canonicalOneWindowJson,
  evaluateOneWindowRunCompleteness,
  ONE_WINDOW_DATASET_SOURCE_FIELDS,
  parseOneWindowPitPage,
  resolveOneWindowPlatformMetadata,
  sha256OneWindow,
  type OneWindowDatasetDocument,
  type OneWindowPlatformMetadata,
} from "./one-window-collector-lib.js";

const SOURCE_ID = "data-one-window";
const RECORD_TYPE = "ONE_WINDOW_DATASET";
const COLLECTOR_VERSION = "data-one-window-pit-crawler-v1";
const PARSER_VERSION = "one-window-search-index-strict-v2";
const ONE_WINDOW_ORIGIN = "https://www.data1window.kr";
const PLATFORM_LIST_URL =
  `${ONE_WINDOW_ORIGIN}/vrest/api/v1/resource/platform/list`;
const FILE_COUNT_URL =
  `${ONE_WINDOW_ORIGIN}/vrest/api/v1/resource/gds/getGdsCount?srvcTypeCd=01`;
const API_COUNT_URL =
  `${ONE_WINDOW_ORIGIN}/vrest/api/v1/resource/gds/getGdsCount?srvcTypeCd=02`;
const ENUMERATION_URL =
  `${ONE_WINDOW_ORIGIN}/vsearch/vector_dataset_index*/_search`;
const PIT_URL =
  `${ONE_WINDOW_ORIGIN}/vsearch/vector_dataset_index/_pit?keep_alive=2m`;
const PIT_SEARCH_URL = `${ONE_WINDOW_ORIGIN}/vsearch/_search`;

interface CollectorConfig {
  epochId: string;
  pageSize: number;
  maxPages: number | null;
  explicitCapConfigured: boolean;
  timeoutMs: number;
  retries: number;
}

interface FetchResult {
  officialUrl: string;
  finalUrl: string;
  fetchedAt: string;
  mimeType: string;
  body: Buffer;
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

interface PersistResult {
  newCount: number;
  changedCount: number;
  missingCount: number;
}

interface ReconciliationMetric {
  metricName: string;
  reported: number;
  observed: number;
  status: "OPEN" | "EVIDENCE_ACCEPTED" | "RESOLVED";
  reason: string;
}

function relativePath(path: string): string {
  return relative(repositoryRoot, path).replaceAll("\\", "/");
}

function readOneWindowCollectorConfig(
  environment: NodeJS.ProcessEnv = process.env,
): CollectorConfig {
  const integer = (name: string, fallback: number): number => {
    const raw = environment[name]?.trim();
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error(`${name} must be a positive integer`);
    }
    return parsed;
  };
  const maxPagesRaw = environment.ONE_WINDOW_MAX_PAGES;
  const explicitCapConfigured =
    maxPagesRaw !== undefined && maxPagesRaw.trim() !== "";
  const maxPages = explicitCapConfigured
    ? Number(maxPagesRaw?.trim())
    : null;
  if (
    maxPages !== null &&
    (!Number.isSafeInteger(maxPages) || maxPages < 1)
  ) {
    throw new Error(
      "ONE_WINDOW_MAX_PAGES must be a positive integer when configured",
    );
  }
  const pageSize = integer("ONE_WINDOW_PAGE_SIZE", 10_000);
  if (pageSize > 10_000) {
    throw new Error("ONE_WINDOW_PAGE_SIZE cannot exceed the verified 10000 limit");
  }
  return {
    epochId:
      environment.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18",
    pageSize,
    maxPages,
    explicitCapConfigured,
    timeoutMs: integer("ONE_WINDOW_TIMEOUT_MS", 60_000),
    retries: integer("ONE_WINDOW_RETRIES", 4),
  };
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = "cause" in error
      ? (error as Error & { cause?: unknown }).cause
      : null;
    return cause
      ? `${error.name}: ${error.message}; cause=${String(cause)}`
      : `${error.name}: ${error.message}`;
  }
  return String(error);
}

async function fetchOfficial(
  url: string,
  config: CollectorConfig,
  options: RequestInit = {},
): Promise<FetchResult> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= config.retries; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...options,
        redirect: "error",
        signal: AbortSignal.timeout(config.timeoutMs),
        headers: {
          "user-agent":
            "korea-public-data-census/0.1 (+inventory-only; contact repository owner)",
          accept: "application/json",
          ...(options.headers ?? {}),
        },
      });
      const body = Buffer.from(await response.arrayBuffer());
      if (!response.ok) {
        throw new Error(
          `${url} returned HTTP ${response.status}: ${body.toString("utf8", 0, 500)}`,
        );
      }
      return {
        officialUrl: url,
        finalUrl: response.url,
        fetchedAt: utcNow(),
        mimeType:
          response.headers.get("content-type")?.split(";")[0]?.trim() ||
          "application/json",
        body,
      };
    } catch (error) {
      lastError = error;
      if (attempt < config.retries) {
        await new Promise((resolveDelay) =>
          setTimeout(resolveDelay, Math.min(4_000, 500 * 2 ** (attempt - 1))),
        );
      }
    }
  }
  throw new Error(`Failed to fetch ${url}: ${errorText(lastError)}`);
}

function parseJson(value: Buffer, context: string): unknown {
  try {
    return JSON.parse(value.toString("utf8")) as unknown;
  } catch (error) {
    throw new Error(`${context} is not JSON: ${errorText(error)}`);
  }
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

function parseCounter(value: unknown, context: string): number {
  const object = requireObject(value, context);
  const count = Number(object.result);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`${context}.result must be a nonnegative integer`);
  }
  return count;
}

function saveOfficialArtifact(
  runDirectory: string,
  fetchResult: FetchResult,
  filename: string,
  rowCount: number | null,
  compress: boolean,
): SavedArtifact {
  if (fetchResult.finalUrl !== fetchResult.officialUrl) {
    throw new Error(
      `Official endpoint unexpectedly redirected: ${fetchResult.officialUrl} -> ${fetchResult.finalUrl}`,
    );
  }
  const localPath = resolve(runDirectory, filename);
  writeFileSync(
    localPath,
    compress ? gzipSync(fetchResult.body, { level: 9 }) : fetchResult.body,
  );
  return {
    officialUrl: fetchResult.officialUrl,
    localPath,
    fetchedAt: fetchResult.fetchedAt,
    mimeType: fetchResult.mimeType,
    byteLength: fetchResult.body.length,
    sha256: sha256OneWindow(fetchResult.body),
    rowCount,
  };
}

function platformMetadataMap(
  platformNames: readonly string[],
  rows: readonly OneWindowPlatformRow[],
): Map<string, OneWindowPlatformMetadata> {
  return new Map(
    platformNames.map((name) => [
      name,
      resolveOneWindowPlatformMetadata(name, rows),
    ]),
  );
}

function persistArtifacts(
  database: ReturnType<typeof openInventoryDatabase>,
  runId: string,
  artifacts: readonly SavedArtifact[],
): void {
  const insertArtifact = database.prepare(
    `INSERT OR IGNORE INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertOccurrence = database.prepare(
    `INSERT OR REPLACE INTO raw_artifact_occurrence (
      occurrence_id, run_id, source_id, artifact_sha256, official_url,
      local_path, fetched_at, mime_type, byte_length, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const artifact of artifacts) {
    const localPath = relativePath(artifact.localPath);
    insertArtifact.run(
      sha256OneWindow(`${SOURCE_ID}\0${artifact.sha256}`),
      runId,
      SOURCE_ID,
      artifact.officialUrl,
      localPath,
      artifact.fetchedAt,
      artifact.mimeType,
      artifact.byteLength,
      artifact.sha256,
      artifact.rowCount,
    );
    insertOccurrence.run(
      sha256OneWindow(
        `${runId}\0${artifact.officialUrl}\0${localPath}\0${artifact.sha256}`,
      ),
      runId,
      SOURCE_ID,
      artifact.sha256,
      artifact.officialUrl,
      localPath,
      artifact.fetchedAt,
      artifact.mimeType,
      artifact.byteLength,
      artifact.rowCount,
    );
  }
}

function persistObservations(
  database: ReturnType<typeof openInventoryDatabase>,
  runId: string,
  documents: readonly OneWindowDatasetDocument[],
  metadataByPlatform: ReadonlyMap<string, OneWindowPlatformMetadata>,
  complete: boolean,
): PersistResult {
  const existingRows = database
    .prepare(
      `SELECT external_id, payload_sha256, active_in_source
       FROM source_observation
       WHERE source_id = ? AND record_type = ?`,
    )
    .all(SOURCE_ID, RECORD_TYPE) as Array<{
    external_id: string;
    payload_sha256: string;
    active_in_source: number;
  }>;
  const existing = new Map(
    existingRows.map((row) => [row.external_id, row.payload_sha256]),
  );
  const activeBeforeRun = new Set(
    existingRows
      .filter(({ active_in_source }) => active_in_source === 1)
      .map(({ external_id }) => external_id),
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
    ) VALUES (?, 'ACCESS_EVIDENCE_READY', ?, ?)`,
  );
  const checklistEvidence = canonicalOneWindowJson([
    {
      kind: "ONE_WINDOW_OFFICIAL_SEARCH_INDEX",
      enumeration_url: ENUMERATION_URL,
      authentication_required: false,
      payload_excludes_pit_and_indexing_volatility: true,
    },
  ]);
  const currentIds = new Set<string>();
  let newCount = 0;
  let changedCount = 0;
  const now = utcNow();
  for (const document of documents) {
    if (currentIds.has(document.datasetId)) {
      throw new Error(
        `Cannot persist duplicate One-window dataset_id ${document.datasetId}`,
      );
    }
    currentIds.add(document.datasetId);
    const metadata = metadataByPlatform.get(document.platformName);
    if (!metadata || metadata.platformId === null) {
      throw new Error(
        `Cannot persist dataset with unmatched platform ${document.platformName}`,
      );
    }
    const record = buildOneWindowInventoryRecord(document, metadata);
    const payloadJson = canonicalOneWindowJson(record.payload);
    const payloadSha256 = sha256OneWindow(payloadJson);
    const previous = existing.get(record.externalId);
    if (previous === undefined) newCount += 1;
    else if (previous !== payloadSha256) changedCount += 1;
    const observationId = sha256OneWindow(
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
      payloadSha256,
      now,
      now,
      runId,
      runId,
    );
    insertSnapshot.run(runId, observationId);
    insertChecklist.run(observationId, checklistEvidence, now);
  }
  const missingCount = complete
    ? [...activeBeforeRun].filter((externalId) => !currentIds.has(externalId))
        .length
    : 0;
  if (complete) {
    database
      .prepare(
        `UPDATE source_observation
         SET active_in_source = 0
         WHERE source_id = ? AND record_type = ?
           AND observation_id NOT IN (
             SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
           )`,
      )
      .run(SOURCE_ID, RECORD_TYPE, runId);
  }
  return { newCount, changedCount, missingCount };
}

function upsertReconciliation(
  database: ReturnType<typeof openInventoryDatabase>,
  runId: string,
  epochId: string,
  metric: ReconciliationMetric,
  evidence: unknown,
): void {
  const previous = database
    .prepare(
      `SELECT reported_value, observed_value, delta,
              consecutive_identical_full_runs
       FROM count_reconciliation
       WHERE epoch_id = ? AND source_id = ? AND metric_name = ?`,
    )
    .get(epochId, SOURCE_ID, metric.metricName) as
    | {
        reported_value: number;
        observed_value: number;
        delta: number;
        consecutive_identical_full_runs: number;
      }
    | undefined;
  const delta = metric.observed - metric.reported;
  const consecutive =
    previous !== undefined &&
    previous.reported_value === metric.reported &&
    previous.observed_value === metric.observed &&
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
      sha256OneWindow(`${epochId}\0${SOURCE_ID}\0${metric.metricName}`),
      epochId,
      SOURCE_ID,
      metric.metricName,
      metric.reported,
      metric.observed,
      delta,
      metric.status,
      consecutive,
      metric.reason,
      canonicalOneWindowJson(evidence),
      runId,
      runId,
      now,
      now,
    );
}

async function main(): Promise<void> {
  const config = readOneWindowCollectorConfig();
  const runId =
    process.env.ONE_WINDOW_RUN_ID?.trim() ||
    `data-one-window-catalog-${compactTimestamp()}`;
  const startedAt = utcNow();
  const runDirectory = resolve(
    repositoryRoot,
    "inventory/raw/data-one-window",
    runId,
  );
  const reportDirectory = resolve(repositoryRoot, "inventory/reports");
  const reportPath = resolve(reportDirectory, `${runId}.json`);
  mkdirSync(runDirectory, { recursive: true });
  mkdirSync(reportDirectory, { recursive: true });
  const database = openInventoryDatabase();
  const source = database
    .prepare(
      `SELECT source_id, collector_type, enumeration_url, enabled
       FROM source_registry WHERE source_id = ?`,
    )
    .get(SOURCE_ID) as
    | {
        source_id: string;
        collector_type: string;
        enumeration_url: string | null;
        enabled: number;
      }
    | undefined;
  if (!source || source.enabled !== 1) {
    database.close();
    throw new Error(`${SOURCE_ID} must exist and be enabled in source_registry`);
  }
  if (
    source.collector_type !== "CURSOR" ||
    source.enumeration_url !== ENUMERATION_URL
  ) {
    database.close();
    throw new Error(
      `${SOURCE_ID} registry must use CURSOR and ${ENUMERATION_URL}; run inventory:init after updating the JSON registry`,
    );
  }
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES (?, ?, ?, 'FULL', ?, ?, ?, 'RUNNING')`,
    )
    .run(
      runId,
      config.epochId,
      SOURCE_ID,
      COLLECTOR_VERSION,
      PARSER_VERSION,
      startedAt,
    );

  try {
    const artifacts: SavedArtifact[] = [];
    const [platformFetch, fileCountFetch, apiCountFetch] = await Promise.all([
      fetchOfficial(PLATFORM_LIST_URL, config),
      fetchOfficial(FILE_COUNT_URL, config),
      fetchOfficial(API_COUNT_URL, config),
    ]);
    const platformList = parseOneWindowPlatformList(
      parseJson(platformFetch.body, "One-window platform list"),
    );
    const fileCount = parseCounter(
      parseJson(fileCountFetch.body, "One-window file counter"),
      "One-window file counter",
    );
    const apiCount = parseCounter(
      parseJson(apiCountFetch.body, "One-window API counter"),
      "One-window API counter",
    );
    artifacts.push(
      saveOfficialArtifact(
        runDirectory,
        platformFetch,
        "platform-list.json",
        platformList.rows.length,
        false,
      ),
      saveOfficialArtifact(
        runDirectory,
        fileCountFetch,
        "file-product-count.json",
        fileCount,
        false,
      ),
      saveOfficialArtifact(
        runDirectory,
        apiCountFetch,
        "api-product-count.json",
        apiCount,
        false,
      ),
    );

    const pitFetch = await fetchOfficial(PIT_URL, config, { method: "POST" });
    const pitObject = requireObject(
      parseJson(pitFetch.body, "One-window PIT open response"),
      "One-window PIT open response",
    );
    let pitId =
      typeof pitObject.id === "string" ? pitObject.id.trim() : "";
    if (pitId === "") throw new Error("One-window PIT response lacks id");
    artifacts.push(
      saveOfficialArtifact(
        runDirectory,
        pitFetch,
        "pit-open.json",
        null,
        false,
      ),
    );

    const documents: OneWindowDatasetDocument[] = [];
    let reportedTotal: number | null = null;
    let totalsConsistentAcrossPages = true;
    let searchAfter: unknown[] | null = null;
    let page = 1;
    while (true) {
      if (config.maxPages !== null && page > config.maxPages) break;
      const query: Record<string, unknown> = {
        size: config.pageSize,
        track_total_hits: true,
        _source: [...ONE_WINDOW_DATASET_SOURCE_FIELDS],
        sort: [{ _shard_doc: "asc" }],
        pit: { id: pitId, keep_alive: "2m" },
      };
      if (searchAfter !== null) query.search_after = searchAfter;
      const pageFetch = await fetchOfficial(PIT_SEARCH_URL, config, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(query),
      });
      const parsed = parseOneWindowPitPage(
        parseJson(pageFetch.body, `One-window PIT page ${page}`),
      );
      if (reportedTotal === null) reportedTotal = parsed.reportedTotal;
      else if (parsed.reportedTotal !== reportedTotal) {
        totalsConsistentAcrossPages = false;
      }
      documents.push(...parsed.hits.map(({ document }) => document));
      artifacts.push(
        saveOfficialArtifact(
          runDirectory,
          pageFetch,
          `search-page-${String(page).padStart(4, "0")}.json.gz`,
          parsed.hits.length,
          true,
        ),
      );
      if (parsed.pitId !== null) pitId = parsed.pitId;
      if (
        parsed.hits.length === 0 ||
        (reportedTotal !== null && documents.length >= reportedTotal)
      ) {
        break;
      }
      searchAfter = parsed.hits.at(-1)?.sort ?? null;
      if (searchAfter === null) {
        throw new Error(`One-window PIT page ${page} lacks search_after`);
      }
      page += 1;
      if (page > 100_000) {
        throw new Error("One-window PIT traversal exceeded safety page limit");
      }
    }
    if (reportedTotal === null) {
      throw new Error("One-window PIT traversal did not return an exact total");
    }
    const enumeration = auditOneWindowEnumeration(documents, reportedTotal);
    const metadataByPlatform = platformMetadataMap(
      Object.keys(enumeration.platformCounts),
      platformList.rows,
    );
    const unmatchedPlatformNames = [...metadataByPlatform.entries()]
      .filter(([, metadata]) => metadata.platformId === null)
      .map(([name]) => name)
      .sort();
    const rawSearchArtifacts = artifacts.filter(
      ({ officialUrl }) => officialUrl === PIT_SEARCH_URL,
    );
    const completeness = evaluateOneWindowRunCompleteness({
      explicitCapConfigured: config.explicitCapConfigured,
      reportedTotal,
      enumeratedRows: enumeration.enumeratedRows,
      uniqueDatasetIds: enumeration.uniqueDatasetIds,
      duplicateDatasetIds: enumeration.duplicateDatasetIds,
      totalsConsistentAcrossPages,
      platformPartitionSum: enumeration.platformPartitionSum,
      sectorPartitionSum: enumeration.sectorPartitionSum,
      categoryPartitionSum: enumeration.categoryPartitionSum,
      productTypePartitionSum: enumeration.productTypePartitionSum,
      fileTypePartitionSum: enumeration.fileTypePartitionSum,
      unmatchedPlatformNames,
      rawPageCount: rawSearchArtifacts.length,
    });

    const sortedDatasetIds = documents
      .map(({ datasetId }) => datasetId)
      .sort((left, right) =>
        left.localeCompare(right, "en", { numeric: true }),
      );
    const manifest = {
      manifest_version: "data-one-window-id-manifest-v1",
      source_id: SOURCE_ID,
      enumeration_url: ENUMERATION_URL,
      reported_total: reportedTotal,
      enumerated_rows: enumeration.enumeratedRows,
      unique_dataset_ids: enumeration.uniqueDatasetIds,
      duplicate_dataset_ids: enumeration.duplicateDatasetIds,
      dataset_id_sha256: enumeration.datasetIdSha256,
      platform_counts: enumeration.platformCounts,
      sector_counts: enumeration.sectorCounts,
      category_counts: enumeration.categoryCounts,
      product_type_counts: enumeration.productTypeCounts,
      file_type_counts: enumeration.fileTypeCounts,
      dataset_ids: sortedDatasetIds,
    };
    const manifestJson = canonicalOneWindowJson(manifest);
    const manifestSha256 = sha256OneWindow(manifestJson);
    const manifestPath = resolve(
      runDirectory,
      "dataset-id-manifest.json.gz",
    );
    writeFileSync(
      manifestPath,
      gzipSync(Buffer.from(manifestJson, "utf8"), { level: 9 }),
    );

    let persisted: PersistResult;
    database.exec("BEGIN IMMEDIATE");
    try {
      persisted = persistObservations(
        database,
        runId,
        documents,
        metadataByPlatform,
        completeness.complete,
      );
      persistArtifacts(database, runId, artifacts);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }

    const productCountSum = fileCount + apiCount;
    const counterDelta = reportedTotal - productCountSum;
    if (completeness.complete) {
      const evidence = {
        run_id: runId,
        enumeration_url: ENUMERATION_URL,
        dataset_id_manifest_path: relativePath(manifestPath),
        dataset_id_manifest_sha256: manifestSha256,
        dataset_id_sha256: enumeration.datasetIdSha256,
        raw_search_pages: rawSearchArtifacts.map((artifact) => ({
          path: relativePath(artifact.localPath),
          sha256: artifact.sha256,
          row_count: artifact.rowCount,
        })),
        file_counter_artifact_sha256: artifacts.find(
          ({ officialUrl }) => officialUrl === FILE_COUNT_URL,
        )?.sha256,
        api_counter_artifact_sha256: artifacts.find(
          ({ officialUrl }) => officialUrl === API_COUNT_URL,
        )?.sha256,
      };
      const metrics: ReconciliationMetric[] = [
        {
          metricName: "search_index_reported_vs_enumerated_rows",
          reported: reportedTotal,
          observed: enumeration.enumeratedRows,
          status: "RESOLVED",
          reason:
            "Exact PIT total versus every row drained with _shard_doc/search_after.",
        },
        {
          metricName: "search_index_reported_vs_unique_dataset_ids",
          reported: reportedTotal,
          observed: enumeration.uniqueDatasetIds,
          status: "RESOLVED",
          reason:
            "Exact PIT total versus unique stable dataset_id values in the full manifest.",
        },
        {
          metricName: "search_index_duplicate_dataset_ids",
          reported: 0,
          observed: enumeration.duplicateDatasetIds.length,
          status: "RESOLVED",
          reason: "Duplicate dataset_id count in the full PIT snapshot.",
        },
        {
          metricName: "platform_partition_sum",
          reported: reportedTotal,
          observed: enumeration.platformPartitionSum,
          status: "RESOLVED",
          reason: "Sum of all plaform_name partitions versus the PIT total.",
        },
        {
          metricName: "sector_partition_sum",
          reported: reportedTotal,
          observed: enumeration.sectorPartitionSum,
          status: "RESOLVED",
          reason: "Sum of all gds_clsf_nm sector partitions versus the PIT total.",
        },
        {
          metricName: "category_partition_sum",
          reported: reportedTotal,
          observed: enumeration.categoryPartitionSum,
          status: "RESOLVED",
          reason: "Sum of all categories partitions versus the PIT total.",
        },
        {
          metricName: "product_type_partition_sum",
          reported: reportedTotal,
          observed: enumeration.productTypePartitionSum,
          status: "RESOLVED",
          reason: "Sum of FILE/API product type partitions versus the PIT total.",
        },
        {
          metricName: "file_type_partition_sum",
          reported: reportedTotal,
          observed: enumeration.fileTypePartitionSum,
          status: "RESOLVED",
          reason: "Sum of file_type partitions versus the PIT total.",
        },
        {
          metricName: "platform_registry_count",
          reported: platformList.reportedTotal,
          observed: platformList.rows.length,
          status: "RESOLVED",
          reason:
            "One-window platform-list totalCount versus parsed platform rows.",
        },
        {
          metricName: "product_counter_sum_vs_search_index",
          reported: productCountSum,
          observed: reportedTotal,
          status: counterDelta === 0 ? "RESOLVED" : "OPEN",
          reason:
            "The public FILE/API product counters use an upstream population or refresh boundary that differs from the searchable index; retain the delta as an explicit blocker until NIA documents or removes it.",
        },
      ];
      database.exec("BEGIN IMMEDIATE");
      try {
        for (const metric of metrics) {
          upsertReconciliation(
            database,
            runId,
            config.epochId,
            metric,
            evidence,
          );
        }
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    }

    const finishedAt = utcNow();
    const notes = {
      enumeration_url: ENUMERATION_URL,
      pit_url: PIT_URL,
      pit_search_url: PIT_SEARCH_URL,
      page_size: config.pageSize,
      configured_max_pages: config.maxPages,
      explicit_cap_configured: config.explicitCapConfigured,
      pages_fetched: rawSearchArtifacts.length,
      totals_consistent_across_pages: totalsConsistentAcrossPages,
      partial_reasons: completeness.partialReasons,
      reported_total: reportedTotal,
      enumerated_rows: enumeration.enumeratedRows,
      unique_dataset_ids: enumeration.uniqueDatasetIds,
      duplicate_dataset_ids: enumeration.duplicateDatasetIds,
      dataset_id_sha256: enumeration.datasetIdSha256,
      dataset_id_manifest_path: relativePath(manifestPath),
      dataset_id_manifest_sha256: manifestSha256,
      platform_registry_count: platformList.reportedTotal,
      indexed_platform_count: Object.keys(enumeration.platformCounts).length,
      unmatched_platform_names: unmatchedPlatformNames,
      platform_counts: enumeration.platformCounts,
      sector_counts: enumeration.sectorCounts,
      category_counts: enumeration.categoryCounts,
      product_type_counts: enumeration.productTypeCounts,
      file_type_counts: enumeration.fileTypeCounts,
      file_product_count: fileCount,
      api_product_count: apiCount,
      product_count_sum: productCountSum,
      search_index_minus_product_count: counterDelta,
      product_counter_blocker_open: counterDelta !== 0,
      raw_artifact_count: artifacts.length,
      raw_directory: relativePath(runDirectory),
      payload_contract:
        "Selected source metadata only; excludes fetched_at, PIT IDs, sort values, index_time, embeddings, scores, and other indexing volatility.",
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
        completeness.status,
        finishedAt,
        reportedTotal,
        enumeration.enumeratedRows,
        enumeration.uniqueDatasetIds,
        persisted.newCount,
        persisted.changedCount,
        persisted.missingCount,
        manifestSha256,
        canonicalOneWindowJson(notes),
        runId,
      );
    database
      .prepare(
        `UPDATE source_registry
         SET last_checked_at = ?,
             review_state = CASE WHEN ? = 'COMPLETE'
               THEN 'ENUMERATION_VERIFIED' ELSE review_state END
         WHERE source_id = ?`,
      )
      .run(finishedAt, completeness.status, SOURCE_ID);

    const report = {
      report_version: "data-one-window-catalog-crawl-v1",
      run_id: runId,
      epoch_id: config.epochId,
      source_id: SOURCE_ID,
      collector_version: COLLECTOR_VERSION,
      parser_version: PARSER_VERSION,
      started_at: startedAt,
      finished_at: finishedAt,
      status: completeness.status,
      ...notes,
      new_count: persisted.newCount,
      changed_count: persisted.changedCount,
      missing_count: persisted.missingCount,
    };
    writeFileSync(
      reportPath,
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
    console.log(
      JSON.stringify(
        {
          run_id: runId,
          status: completeness.status,
          reported_total: reportedTotal,
          enumerated_rows: enumeration.enumeratedRows,
          unique_dataset_ids: enumeration.uniqueDatasetIds,
          duplicate_dataset_ids: enumeration.duplicateDatasetIds.length,
          dataset_id_sha256: enumeration.datasetIdSha256,
          pages_fetched: rawSearchArtifacts.length,
          platform_partition_sum: enumeration.platformPartitionSum,
          sector_partition_sum: enumeration.sectorPartitionSum,
          product_type_partition_sum: enumeration.productTypePartitionSum,
          file_product_count: fileCount,
          api_product_count: apiCount,
          product_count_sum: productCountSum,
          search_index_minus_product_count: counterDelta,
          new_count: persisted.newCount,
          changed_count: persisted.changedCount,
          missing_count: persisted.missingCount,
          manifest_path: relativePath(manifestPath),
          report_path: relativePath(reportPath),
        },
        null,
        2,
      ),
    );
    database.close();
  } catch (error) {
    const message = errorText(error);
    database
      .prepare(
        `UPDATE crawl_run
         SET status = 'FAILED', finished_at = ?, fatal_error_count = 1,
             notes = ?
         WHERE run_id = ?`,
      )
      .run(utcNow(), message, runId);
    writeFileSync(
      reportPath,
      `${JSON.stringify(
        {
          report_version: "data-one-window-catalog-crawl-v1",
          run_id: runId,
          epoch_id: config.epochId,
          source_id: SOURCE_ID,
          status: "FAILED",
          error: message,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    database.close();
    throw error;
  }
}

await main();
