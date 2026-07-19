import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import { decideSourceConvergence } from "./source-convergence-policy.js";
import { executeSourceRegistrySync } from "./source-registry-sync-lib.js";
import { verifyDataGoApiContractConvergence } from "./verify-data-go-api-contract-convergence.js";

interface SourceRow {
  source_id: string;
  review_state: string;
  enabled: number;
}

interface RunRow {
  run_id: string;
  source_id: string;
  mode: string;
  collector_version: string;
  parser_version: string;
  status: string;
  reported_total: number | null;
  unique_count: number;
  new_count: number;
  changed_count: number;
  missing_count: number;
  fatal_error_count: number;
}

interface ReconciliationRow {
  source_id: string;
  reported_value: number;
  observed_value: number;
  status: string;
}

const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const apply = process.argv.includes("--apply");
const option = (name: string): string | undefined => {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a path`);
  return value;
};
const database = openInventoryDatabase(option("--database"));
const registryPath = resolve(
  option("--registry") ??
    process.env.SOURCE_REGISTRY_PATH ??
    resolve(repositoryRoot, "inventory/source-registry.json"),
);
const dataGoApiContractConvergence = verifyDataGoApiContractConvergence(
  repositoryRoot,
);

const sources = database
  .prepare(
    `SELECT source_id, review_state, enabled
     FROM source_registry
     WHERE enabled = 1
     ORDER BY source_id`,
  )
  .all() as unknown as SourceRow[];
const runs = database
  .prepare(
    `SELECT run_id, source_id, mode, collector_version, parser_version,
            status, reported_total, unique_count, new_count, changed_count,
            missing_count, fatal_error_count
     FROM crawl_run
     WHERE epoch_id = ?
     ORDER BY source_id, started_at DESC, run_id DESC`,
  )
  .all(epochId) as unknown as RunRow[];
const reconciliations = database
  .prepare(
    `SELECT source_id, reported_value, observed_value, status
     FROM count_reconciliation
     WHERE epoch_id = ? AND status IN ('EVIDENCE_ACCEPTED', 'RESOLVED')`,
  )
  .all(epochId) as unknown as ReconciliationRow[];

const runsBySource = new Map<string, RunRow[]>();
for (const run of runs) {
  const list = runsBySource.get(run.source_id) ?? [];
  list.push(run);
  runsBySource.set(run.source_id, list);
}

function hasRawEvidence(runId: string): boolean {
  const row = database
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM raw_artifact_occurrence WHERE run_id = ?) +
         (SELECT COUNT(*) FROM raw_artifact ra
          WHERE ra.run_id = ? AND NOT EXISTS (
            SELECT 1 FROM raw_artifact_occurrence occurrence
            WHERE occurrence.run_id = ra.run_id
          )) AS count`,
    )
    .get(runId, runId) as unknown as { count: number };
  return row.count > 0;
}

function totalIsReconciled(run: RunRow): boolean {
  if (run.reported_total === null || run.reported_total === run.unique_count) {
    return true;
  }
  return reconciliations.some(
    (row) =>
      row.source_id === run.source_id &&
      row.reported_value === run.reported_total &&
      row.observed_value === run.unique_count,
  );
}

const evaluations = sources.map((source) => {
  const sourceRuns = runsBySource.get(source.source_id) ?? [];
  const latest = sourceRuns[0] ?? null;
  const completeFullRuns = sourceRuns.filter(
    (run) =>
      run.status === "COMPLETE" &&
      (run.mode === "FULL" || run.mode === "IMPORT"),
  );
  const latestTwo = completeFullRuns.slice(0, 2);
  const databaseStable =
    latest !== null &&
    latest.status === "COMPLETE" &&
    (latest.mode === "FULL" || latest.mode === "IMPORT") &&
    latestTwo.length === 2 &&
    latestTwo.every(
      (run) =>
        run.new_count === 0 &&
        run.changed_count === 0 &&
        run.missing_count === 0 &&
        run.fatal_error_count === 0 &&
        hasRawEvidence(run.run_id) &&
        totalIsReconciled(run),
    ) &&
    latestTwo[0]?.unique_count === latestTwo[1]?.unique_count &&
    latestTwo[0]?.collector_version === latestTwo[1]?.collector_version &&
    latestTwo[0]?.parser_version === latestTwo[1]?.parser_version;

  const reasons: string[] = [];
  if (latest === null) reasons.push("NO_EPOCH_RUN");
  else if (
    latest.status !== "COMPLETE" ||
    (latest.mode !== "FULL" && latest.mode !== "IMPORT")
  ) {
    reasons.push("LATEST_RUN_NOT_COMPLETE_FULL");
  }
  if (latestTwo.length < 2) reasons.push("FEWER_THAN_TWO_COMPLETE_FULL_RUNS");
  if (!databaseStable && latestTwo.length === 2) {
    if (
      latestTwo.some(
        (run) =>
          run.new_count !== 0 ||
          run.changed_count !== 0 ||
          run.missing_count !== 0 ||
          run.fatal_error_count !== 0,
      )
    ) {
      reasons.push("LATEST_TWO_NOT_ZERO_DELTA");
    }
    if (latestTwo.some((run) => !hasRawEvidence(run.run_id))) {
      reasons.push("RAW_EVIDENCE_MISSING");
    }
    if (latestTwo.some((run) => !totalIsReconciled(run))) {
      reasons.push("PUBLISHED_TOTAL_NOT_RECONCILED");
    }
    if (latestTwo[0]?.unique_count !== latestTwo[1]?.unique_count) {
      reasons.push("UNIQUE_COUNT_CHANGED");
    }
    if (
      latestTwo[0]?.collector_version !== latestTwo[1]?.collector_version ||
      latestTwo[0]?.parser_version !== latestTwo[1]?.parser_version
    ) {
      reasons.push("COLLECTOR_OR_PARSER_VERSION_CHANGED");
    }
  }

  const decision = decideSourceConvergence({
    sourceId: source.source_id,
    epochId,
    genericPassed: databaseStable,
    genericReasons: reasons,
    genericRunIds: latestTwo.map((run) => run.run_id),
    dataGoVerdict: dataGoApiContractConvergence,
  });

  return {
    source_id: source.source_id,
    previous_review_state: source.review_state,
    eligible: decision.passed,
    reasons: decision.reasons,
    latest_two_run_ids: decision.selected_run_ids,
    decision_basis: decision.decision_basis,
    database_zero_delta_eligible: databaseStable,
    immutable_verdict: decision.immutable_verdict,
  };
});

const eligible = evaluations.filter((evaluation) => evaluation.eligible);
const promotable = eligible.filter(
  (evaluation) =>
    evaluation.previous_review_state !== "REJECTED" &&
    evaluation.previous_review_state !== "CANDIDATE",
);
let registrySync: ReturnType<typeof executeSourceRegistrySync> | null = null;
if (apply && promotable.length > 0) {
  const now = utcNow();
  registrySync = executeSourceRegistrySync({
    database,
    registryPath,
    apply: true,
    changes: promotable.map((evaluation) => ({
      sourceId: evaluation.source_id,
      patch: { review_state: "CONVERGED" },
      lastCheckedAt: now,
    })),
  });
}

const report = {
  report_version: "inventory-convergence-v1",
  generated_at: utcNow(),
  epoch_id: epochId,
  apply,
  eligible_count: eligible.length,
  promoted_count: apply
    ? promotable.filter(
        (evaluation) =>
          evaluation.previous_review_state !== "CONVERGED",
      ).length
    : 0,
  registry_sync:
    registrySync === null
      ? null
      : {
          mode: registrySync.mode,
          already_applied: registrySync.preflight.already_applied,
          changed_source_count: registrySync.preflight.changed_source_count,
          registry_before_sha256:
            registrySync.preflight.registry_before_sha256,
          registry_after_sha256: registrySync.preflight.registry_after_sha256,
        },
  eligible_source_ids: eligible.map((evaluation) => evaluation.source_id),
  evaluations,
};
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
mkdirSync(reportDirectory, { recursive: true });
const reportPath = resolve(
  reportDirectory,
  `inventory-convergence-${compactTimestamp()}.json`,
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
