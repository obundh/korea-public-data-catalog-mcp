import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { relative, resolve } from "node:path";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import {
  DATA_GO_CATALOG_TYPE_CONFIG as typeConfig,
  parseDataGoCatalogPage as parsePage,
  type DataGoCatalogPage as PageResult,
  type DataGoCatalogRecord as UiRecord,
  type DataGoCatalogType as CatalogType,
} from "../../src/source-mcp/adapters/data-go-kr-live-catalog-parser.js";

const sourceId = "data-go-kr-live-catalog";
const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const perPage = Number(process.env.DATA_GO_KR_PER_PAGE ?? "500");
const concurrency = Number(process.env.DATA_GO_KR_CONCURRENCY ?? "3");
const maxPages = process.env.DATA_GO_KR_MAX_PAGES
  ? Number(process.env.DATA_GO_KR_MAX_PAGES)
  : null;
const runId = `${sourceId}-full-${compactTimestamp()}`;
const runDirectory = resolve(
  repositoryRoot,
  `inventory/raw/data-go-kr-ui/${runId}`,
);
mkdirSync(runDirectory, { recursive: true });

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function fetchText(url: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "user-agent":
            "korea-public-data-mcp-census/0.1 (+public catalog inventory)",
          accept: "text/html,application/xhtml+xml",
        },
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < 4) {
        const delay = 750 * 2 ** (attempt - 1);
        await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
      }
    }
  }
  throw lastError;
}

function pageUrl(type: CatalogType, page: number): string {
  const url = new URL(
    "https://www.data.go.kr/tcs/dss/selectDataSetList.do",
  );
  url.searchParams.set("dType", type);
  url.searchParams.set("keyword", "");
  url.searchParams.set("sort", "updtDt");
  url.searchParams.set("perPage", String(perPage));
  url.searchParams.set("currentPage", String(page));
  return url.toString();
}

function savePageArtifact(result: PageResult): {
  path: string;
  rawSha256: string;
  rawLength: number;
  storedLength: number;
} {
  const raw = Buffer.from(result.html, "utf8");
  const compressed = gzipSync(raw, { level: 9 });
  const path = resolve(
    runDirectory,
    `${result.type.toLowerCase()}-page-${String(result.page).padStart(4, "0")}.html.gz`,
  );
  writeFileSync(path, compressed);
  return {
    path,
    rawSha256: sha256(raw),
    rawLength: raw.length,
    storedLength: compressed.length,
  };
}

const database = openInventoryDatabase();
const startedAt = utcNow();
database
  .prepare(
    `INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, status
    ) VALUES (?, ?, ?, 'FULL', 'data-go-kr-ui-crawler-v1',
      'cheerio-list-parser-v1', ?, 'RUNNING')`,
  )
  .run(runId, epochId, sourceId, startedAt);

const recordsByKey = new Map<string, UiRecord>();
const artifacts: Array<{
  type: CatalogType;
  page: number;
  url: string;
  path: string;
  rawSha256: string;
  rawLength: number;
  storedLength: number;
}> = [];
const expectedCounts = new Map<CatalogType, number>();
const actualCounts = new Map<CatalogType, number>();
let standardMemberCount = 0;
let parsedCount = 0;
let duplicateCount = 0;
let completedPages = 0;

const firstPages: PageResult[] = [];
for (const type of Object.keys(typeConfig) as CatalogType[]) {
  const url = pageUrl(type, 1);
  const result = parsePage(type, 1, url, await fetchText(url));
  if (result.listCount === null) {
    throw new Error(`${type} 목록 총건수를 파싱하지 못했습니다.`);
  }
  expectedCounts.set(type, result.listCount);
  standardMemberCount = result.standardMemberCount ?? standardMemberCount;
  firstPages.push(result);
}

const queue: Array<{ type: CatalogType; page: number }> = [];
for (const [type, count] of expectedCounts) {
  const totalPages = Math.ceil(count / perPage);
  const pagesToFetch = maxPages ? Math.min(totalPages, maxPages) : totalPages;
  for (let page = 2; page <= pagesToFetch; page += 1) {
    queue.push({ type, page });
  }
}

const acceptPage = (result: PageResult): void => {
  const artifact = savePageArtifact(result);
  artifacts.push({
    type: result.type,
    page: result.page,
    url: result.url,
    ...artifact,
  });
  parsedCount += result.records.length;
  actualCounts.set(
    result.type,
    (actualCounts.get(result.type) ?? 0) + result.records.length,
  );
  for (const record of result.records) {
    const key = `${record.record_type}:${record.external_id}`;
    if (recordsByKey.has(key)) {
      duplicateCount += 1;
    }
    recordsByKey.set(key, record);
  }
  completedPages += 1;
  if (completedPages % 10 === 0) {
    console.error(
      `UI 목록 ${completedPages.toLocaleString()}페이지 / ${recordsByKey.size.toLocaleString()}개 고유 항목`,
    );
  }
};

for (const result of firstPages) {
  acceptPage(result);
}

let queueIndex = 0;
const workers = Array.from(
  { length: Math.max(1, concurrency) },
  async () => {
    while (queueIndex < queue.length) {
      const item = queue[queueIndex];
      queueIndex += 1;
      if (!item) {
        return;
      }
      const url = pageUrl(item.type, item.page);
      const result = parsePage(
        item.type,
        item.page,
        url,
        await fetchText(url),
      );
      acceptPage(result);
    }
  },
);

try {
  await Promise.all(workers);
} catch (error) {
  database
    .prepare(
      `UPDATE crawl_run
       SET status = 'FAILED', finished_at = ?, fatal_error_count = 1,
           notes = ?
       WHERE run_id = ?`,
    )
    .run(utcNow(), error instanceof Error ? error.message : String(error), runId);
  database.close();
  throw error;
}

const expectedListTotal = [...expectedCounts.values()].reduce(
  (sum, count) => sum + count,
  0,
);
const portalChannelTotal =
  (expectedCounts.get("FILE") ?? 0) +
  (expectedCounts.get("API") ?? 0) +
  (expectedCounts.get("LINKED") ?? 0) +
  standardMemberCount;
const inventoryTargetTotal = expectedListTotal + standardMemberCount;
const isLimitedRun = maxPages !== null;
const countMatches = recordsByKey.size === expectedListTotal;
const status = !isLimitedRun && countMatches ? "COMPLETE" : "PARTIAL";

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
  ) VALUES (?, ?, ?, ?, ?, ?, 'text/html', ?, ?, ?)`,
);
const insertArtifactOccurrence = database.prepare(
  `INSERT OR REPLACE INTO raw_artifact_occurrence (
    occurrence_id, run_id, source_id, artifact_sha256, official_url,
    local_path, fetched_at, mime_type, byte_length, row_count
  ) VALUES (?, ?, ?, ?, ?, ?, ?, 'text/html', ?, ?)`,
);

database.exec("BEGIN IMMEDIATE");
try {
  const now = utcNow();
  for (const [key, record] of recordsByKey) {
    const payload = JSON.stringify(record.payload);
    const hash = sha256(payload);
    const previousHash = existing.get(key);
    if (previousHash === undefined) {
      newCount += 1;
    } else if (previousHash !== hash) {
      changedCount += 1;
    }
    const id = sha256(
      `${sourceId}\0${record.record_type}\0${record.external_id}`,
    );
    upsertObservation.run(
      id,
      sourceId,
      record.external_id,
      record.record_type,
      record.title,
      record.description,
      record.classification,
      record.provider_name,
      record.landing_url,
      record.source_modified_at,
      payload,
      hash,
      now,
      now,
      runId,
      runId,
    );
    insertSnapshotMember.run(runId, id);
    insertChecklist.run(id, now);
  }

  for (const artifact of artifacts) {
    const artifactId = sha256(
      `${sourceId}\0${runId}\0${artifact.type}\0${artifact.page}\0${artifact.rawSha256}`,
    );
    insertArtifact.run(
      artifactId,
      runId,
      sourceId,
      artifact.url,
      relative(repositoryRoot, artifact.path).replaceAll("\\", "/"),
      startedAt,
      artifact.rawLength,
      artifact.rawSha256,
      artifact.page === 1
        ? (expectedCounts.get(artifact.type) ?? null)
        : null,
    );
    insertArtifactOccurrence.run(
      sha256(`${runId}\0${artifact.type}\0${artifact.page}`),
      runId,
      sourceId,
      artifact.rawSha256,
      artifact.url,
      relative(repositoryRoot, artifact.path).replaceAll("\\", "/"),
      startedAt,
      artifact.rawLength,
      artifact.page === 1
        ? (expectedCounts.get(artifact.type) ?? null)
        : null,
    );
  }
  database.exec("COMMIT");
} catch (error) {
  database.exec("ROLLBACK");
  throw error;
}

const missingCount = [...existing.keys()].filter(
  (key) => !recordsByKey.has(key),
).length;
const notes = JSON.stringify({
  per_page: perPage,
  concurrency,
  max_pages: maxPages,
  expected_counts: Object.fromEntries(expectedCounts),
  actual_counts: Object.fromEntries(actualCounts),
  expected_list_total: expectedListTotal,
  standard_member_count: standardMemberCount,
  parsed_count: parsedCount,
  duplicate_count: duplicateCount,
  count_matches: countMatches,
});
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
    expectedListTotal,
    parsedCount,
    recordsByKey.size,
    newCount,
    changedCount,
    missingCount,
    status === "COMPLETE" ? 0 : 1,
    notes,
    runId,
  );

const report = {
  run_id: runId,
  epoch_id: epochId,
  status,
  expected_counts: Object.fromEntries(expectedCounts),
  actual_counts: Object.fromEntries(actualCounts),
  expected_list_total: expectedListTotal,
  standard_member_count: standardMemberCount,
  portal_channel_total: portalChannelTotal,
  inventory_target_total: inventoryTargetTotal,
  parsed_count: parsedCount,
  unique_count: recordsByKey.size,
  duplicate_count: duplicateCount,
  new_count: newCount,
  changed_count: changedCount,
  missing_count: missingCount,
  raw_pages: artifacts.length,
  raw_directory: relative(repositoryRoot, runDirectory).replaceAll("\\", "/"),
};
const reportPath = resolve(repositoryRoot, `inventory/reports/${runId}.json`);
mkdirSync(resolve(repositoryRoot, "inventory/reports"), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));

database.close();
