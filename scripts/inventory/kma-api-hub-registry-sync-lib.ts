import type { DatabaseSync } from "node:sqlite";

import {
  KMA_API_HUB_EXPECTED_CONTRACT,
  KMA_API_HUB_ORIGIN,
  KMA_API_HUB_SOURCE_ID,
} from "./kma-api-hub-collector-lib.js";
import {
  executeSourceRegistrySync,
  inspectSourceRegistryEntries,
  type ExecuteSourceRegistrySyncResult,
  type SourceRegistryRepairExpectation,
  type SourceRegistryReviewState,
  type SourceRegistrySyncFailureInjection,
} from "./source-registry-sync-lib.js";

const COLLECTOR_VERSION = "kma-api-hub-public-catalog-census-v1";
const PARSER_VERSION = "kma-api-hub-html-strict-v1";

const EXPECTED_RECORD_COUNTS = {
  KMA_API_CATEGORY:
    KMA_API_HUB_EXPECTED_CONTRACT.normalCategoryCount +
    KMA_API_HUB_EXPECTED_CONTRACT.industrialCategoryCount,
  KMA_API_GROUP:
    KMA_API_HUB_EXPECTED_CONTRACT.normalGroupCount +
    KMA_API_HUB_EXPECTED_CONTRACT.industrialGroupCount,
  KMA_API_OPERATION:
    KMA_API_HUB_EXPECTED_CONTRACT.combinedUniqueOperationCount,
  KMA_API_OPERATION_PLACEMENT:
    KMA_API_HUB_EXPECTED_CONTRACT.normalPlacementCount +
    KMA_API_HUB_EXPECTED_CONTRACT.industrialPlacementCount,
} as const;

const EXPECTED_TOTAL = Object.values(EXPECTED_RECORD_COUNTS).reduce(
  (sum, count) => sum + count,
  0,
);

interface RunRow {
  run_id: string;
  mode: string;
  collector_version: string;
  parser_version: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  reported_total: number | null;
  unique_count: number;
  new_count: number;
  changed_count: number;
  missing_count: number;
  fatal_error_count: number;
}

export interface KmaApiHubVerifiedRun {
  run_id: string;
  mode: string;
  collector_version: string;
  parser_version: string;
  started_at: string;
  finished_at: string;
  reported_total: number;
  unique_count: number;
  new_count: number;
  changed_count: number;
  missing_count: number;
  fatal_error_count: number;
  raw_artifact_count: number;
  record_type_counts: Record<string, number>;
}

export interface KmaApiHubRegistryEvidence {
  source_id: typeof KMA_API_HUB_SOURCE_ID;
  active_record_type_counts: Record<string, number>;
  db_direct_operations: number;
  operation_placements: number;
  missing_direct_operations: number;
  latest_complete_run_id: string;
  latest_complete_finished_at: string;
  complete_full_runs: KmaApiHubVerifiedRun[];
  stable_zero_delta_run_ids: string[];
  convergence_eligible: boolean;
}

export interface SyncKmaApiHubRegistryOptions {
  database: DatabaseSync;
  registryPath: string;
  apply: boolean;
  requiredRunId?: string;
  repairExpectation?: SourceRegistryRepairExpectation;
  failureInjection?: SourceRegistrySyncFailureInjection;
}

function recordCountsForRun(
  database: DatabaseSync,
  runId: string,
): Record<string, number> {
  const rows = database
    .prepare(
      `SELECT observation.record_type, COUNT(*) AS count
       FROM source_snapshot_member member
       JOIN source_observation observation
         ON observation.observation_id = member.observation_id
       WHERE member.run_id = ?
       GROUP BY observation.record_type
       ORDER BY observation.record_type`,
    )
    .all(runId) as unknown as Array<{ record_type: string; count: number }>;
  return Object.fromEntries(rows.map((row) => [row.record_type, row.count]));
}

function rawArtifactCount(database: DatabaseSync, runId: string): number {
  const row = database
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM raw_artifact_occurrence WHERE run_id = ?) +
         (SELECT COUNT(*) FROM raw_artifact artifact
          WHERE artifact.run_id = ? AND NOT EXISTS (
            SELECT 1 FROM raw_artifact_occurrence occurrence
            WHERE occurrence.run_id = artifact.run_id
          )) AS count`,
    )
    .get(runId, runId) as unknown as { count: number };
  return row.count;
}

function assertExpectedCounts(
  counts: Record<string, number>,
  label: string,
): void {
  const keys = Object.keys(counts).sort();
  const expectedKeys = Object.keys(EXPECTED_RECORD_COUNTS).sort();
  if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)) {
    throw new Error(`${label} has an unexpected KMA record-type set`);
  }
  for (const [recordType, expected] of Object.entries(EXPECTED_RECORD_COUNTS)) {
    if (counts[recordType] !== expected) {
      throw new Error(
        `${label} ${recordType} count mismatch: ${counts[recordType] ?? 0} != ${expected}`,
      );
    }
  }
}

function verifyRun(database: DatabaseSync, run: RunRow): KmaApiHubVerifiedRun {
  if (
    run.status !== "COMPLETE" ||
    run.finished_at === null ||
    run.collector_version !== COLLECTOR_VERSION ||
    run.parser_version !== PARSER_VERSION ||
    run.reported_total !== EXPECTED_TOTAL ||
    run.unique_count !== EXPECTED_TOTAL ||
    run.missing_count !== 0 ||
    run.fatal_error_count !== 0
  ) {
    throw new Error(`KMA run does not satisfy the complete catalog contract: ${run.run_id}`);
  }
  const counts = recordCountsForRun(database, run.run_id);
  assertExpectedCounts(counts, `KMA run ${run.run_id}`);
  const artifactCount = rawArtifactCount(database, run.run_id);
  if (artifactCount <= 0) {
    throw new Error(`KMA run has no immutable raw evidence: ${run.run_id}`);
  }
  return {
    run_id: run.run_id,
    mode: run.mode,
    collector_version: run.collector_version,
    parser_version: run.parser_version,
    started_at: run.started_at,
    finished_at: run.finished_at,
    reported_total: run.reported_total,
    unique_count: run.unique_count,
    new_count: run.new_count,
    changed_count: run.changed_count,
    missing_count: run.missing_count,
    fatal_error_count: run.fatal_error_count,
    raw_artifact_count: artifactCount,
    record_type_counts: counts,
  };
}

export function inspectKmaApiHubRegistryEvidence(
  database: DatabaseSync,
  requiredRunId?: string,
): KmaApiHubRegistryEvidence {
  const activeCounts = Object.fromEntries(
    (
      database
        .prepare(
          `SELECT record_type, COUNT(*) AS count
           FROM source_observation
           WHERE source_id = ? AND active_in_source = 1
           GROUP BY record_type
           ORDER BY record_type`,
        )
        .all(KMA_API_HUB_SOURCE_ID) as unknown as Array<{
        record_type: string;
        count: number;
      }>
    ).map((row) => [row.record_type, row.count]),
  );
  assertExpectedCounts(activeCounts, "active KMA source observations");

  let requiredRun: KmaApiHubVerifiedRun | null = null;
  if (requiredRunId !== undefined) {
    const row = database
      .prepare(
        `SELECT run_id, mode, collector_version, parser_version, status,
                started_at, finished_at, reported_total, unique_count,
                new_count, changed_count, missing_count, fatal_error_count
         FROM crawl_run
         WHERE source_id = ? AND run_id = ?`,
      )
      .get(KMA_API_HUB_SOURCE_ID, requiredRunId) as unknown as RunRow | undefined;
    if (!row) throw new Error(`Required KMA run is absent: ${requiredRunId}`);
    requiredRun = verifyRun(database, row);
  }

  const rows = database
    .prepare(
      `SELECT run_id, mode, collector_version, parser_version, status,
              started_at, finished_at, reported_total, unique_count,
              new_count, changed_count, missing_count, fatal_error_count
       FROM crawl_run
       WHERE source_id = ? AND status = 'COMPLETE'
         AND mode IN ('FULL', 'IMPORT')
       ORDER BY started_at DESC, run_id DESC
       LIMIT 3`,
    )
    .all(KMA_API_HUB_SOURCE_ID) as unknown as RunRow[];
  const completeFullRuns = rows.map((row) => verifyRun(database, row));
  if (completeFullRuns.length === 0) {
    throw new Error("KMA registry evidence requires a COMPLETE FULL/IMPORT run");
  }
  const latestComplete = requiredRun ?? completeFullRuns[0]!;
  const stablePair = completeFullRuns.slice(0, 2);
  const convergenceEligible =
    stablePair.length === 2 &&
    stablePair.every(
      (run) =>
        run.new_count === 0 &&
        run.changed_count === 0 &&
        run.missing_count === 0 &&
        run.fatal_error_count === 0,
    ) &&
    stablePair[0]!.unique_count === stablePair[1]!.unique_count &&
    stablePair[0]!.collector_version === stablePair[1]!.collector_version &&
    stablePair[0]!.parser_version === stablePair[1]!.parser_version;
  return {
    source_id: KMA_API_HUB_SOURCE_ID,
    active_record_type_counts: activeCounts,
    db_direct_operations: activeCounts.KMA_API_OPERATION!,
    operation_placements: activeCounts.KMA_API_OPERATION_PLACEMENT!,
    missing_direct_operations:
      EXPECTED_RECORD_COUNTS.KMA_API_OPERATION - activeCounts.KMA_API_OPERATION!,
    latest_complete_run_id: latestComplete.run_id,
    latest_complete_finished_at: latestComplete.finished_at,
    complete_full_runs: completeFullRuns,
    stable_zero_delta_run_ids: convergenceEligible
      ? stablePair.map((run) => run.run_id)
      : [],
    convergence_eligible: convergenceEligible,
  };
}

function setNoteField(segments: string[], key: string, value: string): void {
  const prefix = `${key}=`;
  const indexes = segments
    .map((segment, index) => (segment.startsWith(prefix) ? index : -1))
    .filter((index) => index >= 0);
  if (indexes.length === 0) {
    segments.push(`${key}=${value}`);
    return;
  }
  segments[indexes[0]!] = `${key}=${value}`;
  for (const index of indexes.slice(1).reverse()) segments.splice(index, 1);
}

export function updateKmaApiHubRegistryNotes(
  notes: string,
  evidence: KmaApiHubRegistryEvidence,
): string {
  const segments = notes
    .split(";")
    .map((segment) => segment.trim())
    .filter(Boolean);
  setNoteField(
    segments,
    "db_direct",
    `${evidence.db_direct_operations} operations`,
  );
  setNoteField(
    segments,
    "missing",
    `${evidence.missing_direct_operations} direct operations`,
  );
  setNoteField(
    segments,
    "placements",
    `${evidence.operation_placements} operation placements`,
  );
  setNoteField(
    segments,
    "verified_complete_full_runs",
    String(evidence.complete_full_runs.length),
  );
  setNoteField(
    segments,
    "evidence_run_ids",
    evidence.complete_full_runs.map((run) => run.run_id).join("|"),
  );
  setNoteField(
    segments,
    "stable_zero_delta_run_ids",
    evidence.stable_zero_delta_run_ids.join("|") || "none",
  );
  const blockerIndex = segments.findIndex((segment) => segment.startsWith("blocker="));
  if (blockerIndex >= 0) {
    const blockers = segments[blockerIndex]!
      .slice("blocker=".length)
      .split("|")
      .filter(Boolean)
      .filter((blocker) => blocker !== "DIRECT_OPERATION_IMPORT_PENDING");
    if (blockers.length === 0) segments.splice(blockerIndex, 1);
    else segments[blockerIndex] = `blocker=${blockers.join("|")}`;
  }
  return segments.join("; ");
}

function targetReviewState(
  current: SourceRegistryReviewState,
  evidence: KmaApiHubRegistryEvidence,
): SourceRegistryReviewState {
  if (current === "REJECTED") return current;
  if (current === "CONVERGED" || evidence.convergence_eligible) return "CONVERGED";
  return "ENUMERATION_VERIFIED";
}

function evidenceFingerprint(evidence: KmaApiHubRegistryEvidence): string {
  return JSON.stringify(evidence);
}

export function syncKmaApiHubRegistryAfterCompleteRun(
  options: SyncKmaApiHubRegistryOptions,
): ExecuteSourceRegistrySyncResult {
  const inspection = inspectSourceRegistryEntries(
    options.database,
    options.registryPath,
    [KMA_API_HUB_SOURCE_ID],
  ).entries[0]!;
  const evidence = inspectKmaApiHubRegistryEvidence(
    options.database,
    options.requiredRunId,
  );
  const expectedEvidence = evidenceFingerprint(evidence);
  const notes = updateKmaApiHubRegistryNotes(inspection.json_row.notes, evidence);
  return executeSourceRegistrySync({
    database: options.database,
    registryPath: options.registryPath,
    apply: options.apply,
    changes: [
      {
        sourceId: KMA_API_HUB_SOURCE_ID,
        patch: {
          collector_type: "PAGE",
          enumeration_url: `${KMA_API_HUB_ORIGIN}/main.do`,
          review_state: targetReviewState(inspection.json_row.review_state, evidence),
          notes,
        },
        lastCheckedAt: evidence.latest_complete_finished_at,
        expectedJsonRowSha256: inspection.json_row_sha256,
      },
    ],
    ...(options.repairExpectation
      ? { repairExpectations: [options.repairExpectation] }
      : {}),
    ...(options.failureInjection
      ? { failureInjection: options.failureInjection }
      : {}),
    validateDatabasePreconditions: () => {
      const current = inspectKmaApiHubRegistryEvidence(
        options.database,
        options.requiredRunId,
      );
      if (evidenceFingerprint(current) !== expectedEvidence) {
        throw new Error("KMA registry evidence changed during registry synchronization");
      }
    },
  });
}
