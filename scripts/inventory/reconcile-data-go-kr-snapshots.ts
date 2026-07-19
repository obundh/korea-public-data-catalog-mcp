import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

interface RunRow {
  run_id: string;
  source_id: string;
  collector_version: string;
  parser_version: string;
  unique_count: number;
  new_count: number;
  changed_count: number;
  missing_count: number;
  fatal_error_count: number;
  artifact_sha256: string | null;
}

interface DifferenceRow {
  external_id: string;
  record_type: string;
  title: string;
  landing_url: string;
  source_modified_at: string | null;
  counterpart_record_type: string | null;
}

const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const monthlySourceId = "data-go-kr-monthly-list";
const liveSourceId = "data-go-kr-live-catalog";
const comparableTypes = ["FILE", "API", "STD"];
const database = openInventoryDatabase();

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function latestCompleteRun(sourceId: string): RunRow {
  const run = database
    .prepare(
      `SELECT run_id, source_id, collector_version, parser_version,
              unique_count, new_count, changed_count, missing_count,
              fatal_error_count, artifact_sha256
       FROM crawl_run
       WHERE epoch_id = ? AND source_id = ? AND status = 'COMPLETE'
         AND mode IN ('FULL', 'IMPORT')
       ORDER BY started_at DESC, run_id DESC
       LIMIT 1`,
    )
    .get(epochId, sourceId) as unknown as RunRow | undefined;
  if (!run) {
    throw new Error(`${sourceId}: COMPLETE FULL/IMPORT run not found`);
  }
  return run;
}

const monthlyRun = latestCompleteRun(monthlySourceId);
const liveRun = latestCompleteRun(liveSourceId);
const liveStableRuns = database
  .prepare(
    `SELECT run_id, source_id, collector_version, parser_version,
            unique_count, new_count, changed_count, missing_count,
            fatal_error_count, artifact_sha256
     FROM crawl_run
     WHERE epoch_id = ? AND source_id = ? AND status = 'COMPLETE'
       AND mode = 'FULL'
     ORDER BY started_at DESC, run_id DESC
     LIMIT 2`,
  )
  .all(epochId, liveSourceId) as unknown as RunRow[];
const liveStable =
  liveStableRuns.length === 2 &&
  liveStableRuns.every(
    (run) =>
      run.new_count === 0 &&
      run.changed_count === 0 &&
      run.missing_count === 0 &&
      run.fatal_error_count === 0,
  ) &&
  liveStableRuns[0]?.unique_count === liveStableRuns[1]?.unique_count &&
  liveStableRuns[0]?.collector_version === liveStableRuns[1]?.collector_version &&
  liveStableRuns[0]?.parser_version === liveStableRuns[1]?.parser_version;
if (!liveStable) {
  throw new Error(
    "The current live catalog does not have two consecutive zero-delta COMPLETE passes.",
  );
}

database.exec(`
  CREATE TEMP TABLE monthly_snapshot (
    external_id TEXT NOT NULL,
    record_type TEXT NOT NULL,
    title TEXT NOT NULL,
    landing_url TEXT NOT NULL,
    source_modified_at TEXT,
    PRIMARY KEY (external_id, record_type)
  );
  CREATE TEMP TABLE live_snapshot (
    external_id TEXT NOT NULL,
    record_type TEXT NOT NULL,
    title TEXT NOT NULL,
    landing_url TEXT NOT NULL,
    source_modified_at TEXT,
    PRIMARY KEY (external_id, record_type)
  );
`);
const typePlaceholders = comparableTypes.map(() => "?").join(", ");
database
  .prepare(
    `INSERT INTO monthly_snapshot
     SELECT so.external_id, so.record_type, so.title, so.landing_url,
            so.source_modified_at
     FROM source_snapshot_member sm
     JOIN source_observation so ON so.observation_id = sm.observation_id
     WHERE sm.run_id = ? AND so.record_type IN (${typePlaceholders})`,
  )
  .run(monthlyRun.run_id, ...comparableTypes);
database
  .prepare(
    `INSERT INTO live_snapshot
     SELECT so.external_id, so.record_type, so.title, so.landing_url,
            so.source_modified_at
     FROM source_snapshot_member sm
     JOIN source_observation so ON so.observation_id = sm.observation_id
     WHERE sm.run_id = ? AND so.record_type IN (${typePlaceholders})`,
  )
  .run(liveRun.run_id, ...comparableTypes);
database.exec(`
  CREATE INDEX monthly_snapshot_id ON monthly_snapshot(external_id);
  CREATE INDEX live_snapshot_id ON live_snapshot(external_id);
`);

const monthlyOnly = database
  .prepare(
    `SELECT m.*,
            (SELECT l.record_type FROM live_snapshot l
             WHERE l.external_id = m.external_id LIMIT 1)
              AS counterpart_record_type
     FROM monthly_snapshot m
     LEFT JOIN live_snapshot exact
       ON exact.external_id = m.external_id
      AND exact.record_type = m.record_type
     WHERE exact.external_id IS NULL
     ORDER BY m.record_type, m.external_id`,
  )
  .all() as unknown as DifferenceRow[];
const liveOnly = database
  .prepare(
    `SELECT l.*,
            (SELECT m.record_type FROM monthly_snapshot m
             WHERE m.external_id = l.external_id LIMIT 1)
              AS counterpart_record_type
     FROM live_snapshot l
     LEFT JOIN monthly_snapshot exact
       ON exact.external_id = l.external_id
      AND exact.record_type = l.record_type
     WHERE exact.external_id IS NULL
     ORDER BY l.record_type, l.external_id`,
  )
  .all() as unknown as DifferenceRow[];

const reviewedAt = utcNow();
const reviewerMethod = "exact-id-snapshot-diff-review-v1";
const insertReview = database.prepare(
  `INSERT OR REPLACE INTO snapshot_difference_review (
    difference_id, epoch_id, left_run_id, right_run_id, external_id,
    record_type, side, classification, counterpart_record_type, status,
    evidence_json, reviewer_method, reviewed_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'EXPLAINED', ?, ?, ?)`,
);
database.exec("BEGIN IMMEDIATE");
try {
  for (const row of monthlyOnly) {
    const classification = "ABSENT_FROM_CURRENT_LIVE_INDEX";
    const evidence = {
      monthly_run_id: monthlyRun.run_id,
      current_live_run_id: liveRun.run_id,
      live_zero_delta_run_ids: liveStableRuns.map((run) => run.run_id),
      title: row.title,
      landing_url: row.landing_url,
      source_modified_at: row.source_modified_at,
      interpretation:
        "This is a cross-snapshot index classification, not a claim that the landing page or underlying data was deleted.",
    };
    insertReview.run(
      sha256(
        `${monthlyRun.run_id}\0${liveRun.run_id}\0LEFT_ONLY\0${row.record_type}\0${row.external_id}`,
      ),
      epochId,
      monthlyRun.run_id,
      liveRun.run_id,
      row.external_id,
      row.record_type,
      "LEFT_ONLY",
      classification,
      row.counterpart_record_type,
      JSON.stringify(evidence),
      reviewerMethod,
      reviewedAt,
    );
  }
  for (const row of liveOnly) {
    const classification = "PRESENT_ONLY_IN_CURRENT_LIVE_INDEX";
    const evidence = {
      monthly_run_id: monthlyRun.run_id,
      current_live_run_id: liveRun.run_id,
      live_zero_delta_run_ids: liveStableRuns.map((run) => run.run_id),
      title: row.title,
      landing_url: row.landing_url,
      source_modified_at: row.source_modified_at,
      interpretation:
        "This is a cross-snapshot index classification, not proof that the record was first created after the monthly artifact.",
    };
    insertReview.run(
      sha256(
        `${monthlyRun.run_id}\0${liveRun.run_id}\0RIGHT_ONLY\0${row.record_type}\0${row.external_id}`,
      ),
      epochId,
      monthlyRun.run_id,
      liveRun.run_id,
      row.external_id,
      row.record_type,
      "RIGHT_ONLY",
      classification,
      row.counterpart_record_type,
      JSON.stringify(evidence),
      reviewerMethod,
      reviewedAt,
    );
  }
  database.exec("COMMIT");
} catch (error) {
  database.exec("ROLLBACK");
  throw error;
}

const classificationCounts = database
  .prepare(
    `SELECT classification, COUNT(*) AS count
     FROM snapshot_difference_review
     WHERE left_run_id = ? AND right_run_id = ?
     GROUP BY classification ORDER BY classification`,
  )
  .all(monthlyRun.run_id, liveRun.run_id);
const reviewedCount = monthlyOnly.length + liveOnly.length;
const persistedCount = (
  database
    .prepare(
      `SELECT COUNT(*) AS count
       FROM snapshot_difference_review
       WHERE left_run_id = ? AND right_run_id = ? AND status = 'EXPLAINED'`,
    )
    .get(monthlyRun.run_id, liveRun.run_id) as unknown as { count: number }
).count;
if (persistedCount !== reviewedCount) {
  throw new Error(
    `Persisted difference reviews ${persistedCount} != exact differences ${reviewedCount}`,
  );
}

const report = {
  report_version: "data-go-kr-snapshot-reconciliation-v1",
  generated_at: utcNow(),
  epoch_id: epochId,
  monthly_run_id: monthlyRun.run_id,
  live_run_id: liveRun.run_id,
  live_zero_delta_run_ids: liveStableRuns.map((run) => run.run_id),
  comparable_record_types: comparableTypes,
  monthly_only_exact_count: monthlyOnly.length,
  live_only_exact_count: liveOnly.length,
  exact_symmetric_difference_count: reviewedCount,
  explained_count: persistedCount,
  unexplained_count: reviewedCount - persistedCount,
  classification_counts: classificationCounts,
  complete: reviewedCount === persistedCount,
};
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
mkdirSync(reportDirectory, { recursive: true });
const reportPath = resolve(
  reportDirectory,
  `data-go-kr-snapshot-reconciliation-${compactTimestamp()}.json`,
);
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(
  JSON.stringify(
    {
      ...report,
      report_path: relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
    },
    null,
    2,
  ),
);

database.close();
