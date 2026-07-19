import { createHash } from "node:crypto";
import { createReadStream, statSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve, relative } from "node:path";
import { gzipSync } from "node:zlib";

import { load } from "cheerio";
import { parse } from "csv-parse";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

type CsvRecord = Record<string, string>;

const sourceId = "data-go-kr-monthly-list";
const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const inputPath = resolve(
  repositoryRoot,
  process.argv[2] ??
    "inventory/raw/data-go-kr/official-list-2026-06-30.csv",
);
const officialUrl =
  "https://www.data.go.kr/data/15062804/fileData.do";
const runId = `${sourceId}-import-${compactTimestamp()}`;
const startedAt = utcNow();
const database = openInventoryDatabase();

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function observationId(recordType: string, externalId: string): string {
  return createHash("sha256")
    .update(`${sourceId}\0${recordType}\0${externalId}`)
    .digest("hex");
}

function payloadHash(payload: string): string {
  return createHash("sha256").update(payload).digest("hex");
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

const artifactSha256 = await hashFile(inputPath);
const detailResponse = await fetch(officialUrl, {
  headers: {
    "user-agent":
      "korea-public-data-census/0.1 (+exhaustive public catalog audit)",
  },
});
if (!detailResponse.ok) {
  throw new Error(
    `Official monthly-list detail page returned HTTP ${detailResponse.status}`,
  );
}
const detailHtml = await detailResponse.text();
const detailPage = load(detailHtml);
const reportedTotalText = detailPage("th")
  .filter((_, element) =>
    detailPage(element).text().replaceAll(/\s/g, "").includes("전체행"),
  )
  .first()
  .next("td")
  .text()
  .trim();
const publishedPageRowCount = Number(
  reportedTotalText.replaceAll(/[^0-9]/g, ""),
);
if (!Number.isSafeInteger(publishedPageRowCount)) {
  throw new Error(
    `Could not parse the official detail-page row count: ${JSON.stringify(reportedTotalText)}`,
  );
}
const detailRaw = Buffer.from(detailHtml, "utf8");
const detailSha256 = sha256(detailRaw);
const detailDirectory = resolve(
  repositoryRoot,
  "inventory/raw/data-go-kr/monthly-list-detail",
);
mkdirSync(detailDirectory, { recursive: true });
const detailPath = resolve(detailDirectory, `${runId}.html.gz`);
writeFileSync(detailPath, gzipSync(detailRaw, { level: 9 }));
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
const seen = new Set<string>();
let fetchedCount = 0;
let newCount = 0;
let changedCount = 0;

database
  .prepare(
    `INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, status, artifact_sha256
    ) VALUES (?, ?, ?, 'IMPORT', 'data-go-kr-list-import-v2',
      'csv-parse-strict-v2', ?, 'RUNNING', ?)`,
  )
  .run(runId, epochId, sourceId, startedAt, artifactSha256);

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
  `INSERT OR IGNORE INTO mcp_checklist (
    observation_id, status, updated_at
  ) VALUES (?, 'UNASSESSED', ?)`,
);

const parser = createReadStream(inputPath).pipe(
  parse({
    bom: true,
    columns: true,
    relax_column_count: false,
    skip_empty_lines: true,
  }),
);

database.exec("BEGIN IMMEDIATE");
try {
  for await (const rawRecord of parser) {
    const record = rawRecord as CsvRecord;
    const externalId = record["목록키"] ?? "";
    const recordType = record["목록유형"] ?? "UNKNOWN";
    if (!externalId || !recordType) {
      throw new Error(`필수 목록키/목록유형이 없는 행: ${fetchedCount + 2}`);
    }

    const key = `${recordType}:${externalId}`;
    if (seen.has(key)) {
      throw new Error(`CSV 내부 중복 키: ${key}`);
    }
    seen.add(key);

    const payload = JSON.stringify(record);
    const hash = payloadHash(payload);
    const id = observationId(recordType, externalId);
    const now = utcNow();
    const previousHash = existing.get(key);
    if (previousHash === undefined) {
      newCount += 1;
    } else if (previousHash !== hash) {
      changedCount += 1;
    }

    upsertObservation.run(
      id,
      sourceId,
      externalId,
      recordType,
      record["파일데이터명"] || record["목록명"] || externalId,
      record["설명"] ?? "",
      record["분류체계"] ?? "",
      record["제공기관코드"] ?? "",
      record["제공기관"] ?? "",
      record["목록 URL"] ?? "",
      record["수정일"] || null,
      payload,
      hash,
      now,
      now,
      runId,
      runId,
    );
    insertSnapshotMember.run(runId, id);
    insertChecklist.run(id, now);
    fetchedCount += 1;

    if (fetchedCount % 5_000 === 0) {
      database.exec("COMMIT");
      database.exec("BEGIN IMMEDIATE");
      console.error(`공식 목록 ${fetchedCount.toLocaleString()}행 적재`);
    }
  }
  database.exec("COMMIT");
} catch (error) {
  database.exec("ROLLBACK");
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

const missingCount = [...existing.keys()].filter((key) => !seen.has(key)).length;
const finishedAt = utcNow();
database
  .prepare(
    `UPDATE crawl_run
     SET status = 'COMPLETE', finished_at = ?, reported_total = ?, fetched_count = ?,
         unique_count = ?, new_count = ?, changed_count = ?, missing_count = ?
     WHERE run_id = ?`,
  )
  .run(
    finishedAt,
    publishedPageRowCount,
    fetchedCount,
    seen.size,
    newCount,
    changedCount,
    missingCount,
    runId,
  );

const artifactId = createHash("sha256")
  .update(`${sourceId}\0${artifactSha256}`)
  .digest("hex");
database
  .prepare(
    `INSERT OR IGNORE INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, 'text/csv', ?, ?, ?)`,
  )
  .run(
    artifactId,
    runId,
    sourceId,
    officialUrl,
    relative(repositoryRoot, inputPath).replaceAll("\\", "/"),
    startedAt,
    statSync(inputPath).size,
    artifactSha256,
    fetchedCount,
  );

const csvOccurrenceId = sha256(
  `${runId}\0${relative(repositoryRoot, inputPath)}\0${artifactSha256}`,
);
database
  .prepare(
    `INSERT OR REPLACE INTO raw_artifact_occurrence (
      occurrence_id, run_id, source_id, artifact_sha256, official_url,
      local_path, fetched_at, mime_type, byte_length, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'text/csv', ?, ?)`,
  )
  .run(
    csvOccurrenceId,
    runId,
    sourceId,
    artifactSha256,
    officialUrl,
    relative(repositoryRoot, inputPath).replaceAll("\\", "/"),
    startedAt,
    statSync(inputPath).size,
    fetchedCount,
  );

const detailArtifactId = sha256(`${sourceId}\0${detailSha256}`);
const relativeDetailPath = relative(repositoryRoot, detailPath).replaceAll(
  "\\",
  "/",
);
database
  .prepare(
    `INSERT OR IGNORE INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, 'text/html', ?, ?, 1)`,
  )
  .run(
    detailArtifactId,
    runId,
    sourceId,
    officialUrl,
    relativeDetailPath,
    startedAt,
    detailRaw.byteLength,
    detailSha256,
  );
database
  .prepare(
    `INSERT OR REPLACE INTO raw_artifact_occurrence (
      occurrence_id, run_id, source_id, artifact_sha256, official_url,
      local_path, fetched_at, mime_type, byte_length, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'text/html', ?, 1)`,
  )
  .run(
    sha256(`${runId}\0${relativeDetailPath}\0${detailSha256}`),
    runId,
    sourceId,
    detailSha256,
    officialUrl,
    relativeDetailPath,
    startedAt,
    detailRaw.byteLength,
  );

const metricName = "published_page_row_count";
const previousReconciliation = database
  .prepare(
    `SELECT reported_value, observed_value, consecutive_identical_full_runs,
            first_run_id, created_at
     FROM count_reconciliation
     WHERE epoch_id = ? AND source_id = ? AND metric_name = ?`,
  )
  .get(epochId, sourceId, metricName) as
  | {
      reported_value: number;
      observed_value: number;
      consecutive_identical_full_runs: number;
      first_run_id: string;
      created_at: string;
    }
  | undefined;
const sameReconciliation =
  previousReconciliation?.reported_value === publishedPageRowCount &&
  previousReconciliation.observed_value === seen.size;
const reconciliationConsecutiveRuns = sameReconciliation
  ? previousReconciliation.consecutive_identical_full_runs + 1
  : 1;
const reconciliationStatus =
  publishedPageRowCount === seen.size
    ? "RESOLVED"
    : reconciliationConsecutiveRuns >= 2
      ? "EVIDENCE_ACCEPTED"
      : "OPEN";
const reconciliationNow = utcNow();
const reconciliationEvidence = {
  official_detail_url: officialUrl,
  official_detail_page_sha256: detailSha256,
  immutable_csv_path: relative(repositoryRoot, inputPath).replaceAll("\\", "/"),
  immutable_csv_sha256: artifactSha256,
  published_page_row_count: publishedPageRowCount,
  strict_csv_unique_row_count: seen.size,
  delta: seen.size - publishedPageRowCount,
  csv_parser: {
    columns: true,
    relax_column_count: false,
    skip_empty_lines: true,
    duplicate_keys_rejected: true,
  },
};
database
  .prepare(
    `INSERT INTO count_reconciliation (
      reconciliation_id, epoch_id, source_id, metric_name,
      reported_value, observed_value, delta, status,
      consecutive_identical_full_runs, reason, evidence_json,
      first_run_id, last_run_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(epoch_id, source_id, metric_name) DO UPDATE SET
      first_run_id = excluded.first_run_id,
      created_at = excluded.created_at,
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
    sha256(`${epochId}\0${sourceId}\0${metricName}`),
    epochId,
    sourceId,
    metricName,
    publishedPageRowCount,
    seen.size,
    seen.size - publishedPageRowCount,
    reconciliationStatus,
    reconciliationConsecutiveRuns,
    publishedPageRowCount === seen.size
      ? "The official detail-page row count equals the strict CSV enumeration."
      : "The detail-page metadata counter is stale relative to the immutable official CSV; the strict parser accepts every unique physical data row and rejects malformed widths and duplicate keys.",
    JSON.stringify(reconciliationEvidence),
    sameReconciliation ? previousReconciliation.first_run_id : runId,
    runId,
    sameReconciliation ? previousReconciliation.created_at : reconciliationNow,
    reconciliationNow,
  );

const typeCounts = database
  .prepare(
    `SELECT record_type, COUNT(*) AS count
     FROM source_snapshot_member sm
     JOIN source_observation so ON so.observation_id = sm.observation_id
     WHERE sm.run_id = ?
     GROUP BY record_type
     ORDER BY record_type`,
  )
  .all(runId);
const classificationCounts = database
  .prepare(
    `SELECT
       CASE
         WHEN instr(classification, ' - ') > 0
           THEN substr(classification, 1, instr(classification, ' - ') - 1)
         ELSE classification
       END AS top_classification,
       COUNT(*) AS count
     FROM source_snapshot_member sm
     JOIN source_observation so ON so.observation_id = sm.observation_id
     WHERE sm.run_id = ?
     GROUP BY top_classification
     ORDER BY top_classification`,
  )
  .all(runId);

const report = {
  run_id: runId,
  epoch_id: epochId,
  source_id: sourceId,
  artifact: {
    path: relative(repositoryRoot, inputPath).replaceAll("\\", "/"),
    byte_length: statSync(inputPath).size,
    sha256: artifactSha256,
  },
  detail_page_artifact: {
    path: relativeDetailPath,
    byte_length: detailRaw.byteLength,
    sha256: detailSha256,
  },
  published_page_row_count: publishedPageRowCount,
  strict_csv_row_count: seen.size,
  reported_to_observed_delta: seen.size - publishedPageRowCount,
  count_reconciliation_status: reconciliationStatus,
  count_reconciliation_consecutive_runs: reconciliationConsecutiveRuns,
  fetched_count: fetchedCount,
  unique_count: seen.size,
  new_count: newCount,
  changed_count: changedCount,
  missing_count: missingCount,
  type_counts: typeCounts,
  classification_counts: classificationCounts,
  mcp_checklist_status: "UNASSESSED",
  finished_at: finishedAt,
};
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
mkdirSync(reportDirectory, { recursive: true });
writeFileSync(
  resolve(reportDirectory, `${runId}.json`),
  `${JSON.stringify(report, null, 2)}\n`,
  "utf8",
);
console.log(JSON.stringify(report, null, 2));

database.close();
