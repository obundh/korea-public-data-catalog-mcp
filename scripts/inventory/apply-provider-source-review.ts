import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import { parseProviderReviewDecisionFile } from "./provider-source-review-lib.js";

const inputArgument = process.argv[2];
if (!inputArgument) {
  throw new Error(
    "Usage: apply-provider-source-review.ts <provider-review-decisions.json>",
  );
}
const inputPath = resolve(repositoryRoot, inputArgument);
const input = parseProviderReviewDecisionFile(
  JSON.parse(readFileSync(inputPath, "utf8")) as unknown,
);
const database = openInventoryDatabase();
const reviewedAt = utcNow();

try {
  const latestMonthlyRun = database
    .prepare(
      `SELECT run_id FROM crawl_run
       WHERE epoch_id = ? AND source_id = 'data-go-kr-monthly-list'
       ORDER BY started_at DESC, run_id DESC LIMIT 1`,
    )
    .get(input.epoch_id) as unknown as { run_id: string } | undefined;
  if (!latestMonthlyRun || latestMonthlyRun.run_id !== input.basis_run_id) {
    throw new Error(
      `Decision basis ${input.basis_run_id} is not the latest monthly run`,
    );
  }
  const missingProviders = input.decisions.filter(
    (decision) =>
      !database
        .prepare(
          `SELECT 1 FROM provider_source_review
           WHERE epoch_id = ? AND provider_code = ? AND source_run_id = ?`,
        )
        .get(input.epoch_id, decision.provider_code, input.basis_run_id),
  );
  if (missingProviders.length > 0) {
    throw new Error(
      `Provider decisions are absent from the current universe: ${missingProviders
        .map((decision) => decision.provider_code)
        .join(", ")}`,
    );
  }
  const referencedSourceIds = [
    ...new Set(
      input.decisions.flatMap((decision) => decision.canonical_source_ids),
    ),
  ];
  const missingSourceIds = referencedSourceIds.filter(
    (sourceId) =>
      !database
        .prepare(`SELECT 1 FROM source_registry WHERE source_id = ? AND enabled = 1`)
        .get(sourceId),
  );
  if (missingSourceIds.length > 0) {
    throw new Error(
      `Provider decisions reference missing/disabled sources: ${missingSourceIds.join(", ")}`,
    );
  }

  const update = database.prepare(
    `UPDATE provider_source_review SET
       review_status = ?, canonical_source_ids_json = ?, evidence_json = ?,
       reviewed_at = ?, updated_at = ?
     WHERE epoch_id = ? AND provider_code = ? AND source_run_id = ?`,
  );
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const decision of input.decisions) {
      const result = update.run(
        decision.review_status,
        JSON.stringify(decision.canonical_source_ids),
        JSON.stringify(decision.evidence),
        reviewedAt,
        reviewedAt,
        input.epoch_id,
        decision.provider_code,
        input.basis_run_id,
      );
      if (result.changes !== 1) {
        throw new Error(
          `Provider review update did not affect one row: ${decision.provider_code}`,
        );
      }
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  const statusCounts = database
    .prepare(
      `SELECT review_status, COUNT(*) AS count
       FROM provider_source_review WHERE epoch_id = ?
       GROUP BY review_status ORDER BY review_status`,
    )
    .all(input.epoch_id);
  console.log(
    JSON.stringify(
      {
        applied_at: reviewedAt,
        input_path: relative(repositoryRoot, inputPath).replaceAll("\\", "/"),
        epoch_id: input.epoch_id,
        basis_run_id: input.basis_run_id,
        applied_decisions: input.decisions.length,
        status_counts: statusCounts,
      },
      null,
      2,
    ),
  );
} finally {
  database.close();
}
