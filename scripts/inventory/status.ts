import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import { decideSourceConvergence } from "./source-convergence-policy.js";
import { verifyDataGoApiContractConvergence } from "./verify-data-go-api-contract-convergence.js";

interface EpochRow {
  epoch_id: string;
  cutoff_at: string;
  scope_policy_version: string;
  state: "OPEN" | "CONVERGING" | "SEALED" | "SUPERSEDED";
  created_at: string;
  sealed_at: string | null;
  completion_report_hash: string | null;
}

interface SourceRow {
  source_id: string;
  name: string;
  official_owner: string;
  base_url: string;
  authority_level: "OWNER" | "NATIONAL_CATALOG" | "AGGREGATOR";
  collector_type: string;
  enumeration_url: string | null;
  auth_env_var: string | null;
  review_state: string;
  enabled: number;
  discovered_from: string;
  last_checked_at: string | null;
}

interface RunRow {
  run_id: string;
  epoch_id: string;
  source_id: string;
  mode: "FULL" | "INCREMENTAL" | "REVIEW" | "IMPORT";
  collector_version: string;
  parser_version: string;
  started_at: string;
  finished_at: string | null;
  status: "RUNNING" | "COMPLETE" | "FAILED" | "PARTIAL";
  reported_total: number | null;
  fetched_count: number;
  unique_count: number;
  new_count: number;
  changed_count: number;
  missing_count: number;
  fatal_error_count: number;
  artifact_sha256: string | null;
  notes: string;
}

interface ObservationCountRow {
  source_id: string;
  total: number;
  active: number;
  inactive: number;
}

interface ChecklistCountRow {
  source_id: string;
  status: string | null;
  count: number;
}

interface ArtifactCountRow {
  run_id: string;
  count: number;
  bytes: number;
}

interface CountReconciliationRow {
  source_id: string;
  metric_name: string;
  reported_value: number;
  observed_value: number;
  delta: number;
  status: "OPEN" | "EVIDENCE_ACCEPTED" | "RESOLVED";
  consecutive_identical_full_runs: number;
  reason: string;
  evidence_json: string;
  first_run_id: string;
  last_run_id: string;
  updated_at: string;
}

interface CountRow {
  key: string;
  count: number;
}

interface SnapshotRow {
  external_id: string;
  record_type: string;
  title: string;
}

interface CandidateRow {
  candidate_id: string;
  name: string;
  url: string;
  discovered_from: string;
  status: string;
  reason: string;
  first_seen_at: string;
  last_reviewed_at: string | null;
}

interface DiscoveryPassRow {
  pass_id: string;
  method_family: string;
  status: "RUNNING" | "PARTIAL" | "COMPLETE" | "FAILED";
  started_at: string;
  finished_at: string | null;
  raw_evidence_json: string;
}

interface DiscoveryFindingSummaryRow {
  pass_id: string;
  disposition: "IN_SCOPE" | "OUT_OF_SCOPE" | "DUPLICATE" | "UNRESOLVED";
  count: number;
}

interface SourceUniverseComparisonRow {
  left_pass_id: string;
  right_pass_id: string;
  shared_count: number;
  left_only_count: number;
  right_only_count: number;
  unresolved_finding_count: number;
  status: "OPEN" | "RESOLVED";
  compared_at: string;
}

interface DiscoveryRepeatComparisonRow {
  method_family: string;
  older_pass_id: string;
  newer_pass_id: string;
  shared_unchanged_count: number;
  older_only_count: number;
  newer_only_count: number;
  changed_count: number;
  status: "STABLE" | "CHANGED";
  compared_at: string;
}

interface ProviderSourceReviewRow {
  provider_code: string;
  provider_name: string;
  source_run_id: string;
  record_count: number;
  external_file_count: number;
  external_host_count: number;
  review_status:
    | "UNREVIEWED"
    | "REVIEWING"
    | "SEPARATE_SOURCE_REGISTERED"
    | "NATIONAL_CATALOG_ONLY_EVIDENCED"
    | "PROVIDER_ALIAS"
    | "OUT_OF_SCOPE";
  canonical_source_ids_json: string;
  evidence_json: string;
  reviewed_at: string | null;
}

interface Requirement {
  id: string;
  description: string;
  passed: boolean;
  actual: unknown;
  blocking_reason: string | null;
}

const database = openInventoryDatabase();
const requestedEpochId =
  process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const generatedAt = utcNow();
const dataGoApiContractConvergence = verifyDataGoApiContractConvergence(
  repositoryRoot,
  { generatedAt },
);
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
const reportPath = resolve(
  reportDirectory,
  `inventory-status-${compactTimestamp()}.json`,
);
const latestReportPath = resolve(reportDirectory, "inventory-status-latest.json");

const acceptedTerminalChecklistStatuses = new Set([
  "RELEASED",
  "PERIODICALLY_VERIFIED",
  "EXACT_ALIAS_COVERED",
  "NON_DATA_RECORD_CONFIRMED",
  "WITHDRAWN_CONFIRMED",
]);

function all<T>(sql: string, ...parameters: string[]): T[] {
  return database.prepare(sql).all(...parameters) as unknown as T[];
}

function get<T>(sql: string, ...parameters: string[]): T | undefined {
  return database.prepare(sql).get(...parameters) as unknown as T | undefined;
}

function counts(rows: CountRow[]): Record<string, number> {
  return Object.fromEntries(rows.map((row) => [row.key, row.count]));
}

function parseJson(value: string): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numberValue(
  record: Record<string, unknown> | null,
  key: string,
): number | null {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function snapshot(runId: string | null): SnapshotRow[] {
  return runId === null
    ? []
    : all<SnapshotRow>(
        `SELECT so.external_id, so.record_type, so.title
         FROM source_snapshot_member sm
         JOIN source_observation so
           ON so.observation_id = sm.observation_id
         WHERE sm.run_id = ?
         ORDER BY so.record_type, so.external_id`,
        runId,
      );
}

function recordKey(row: SnapshotRow): string {
  return `${row.record_type}\0${row.external_id}`;
}

function countTypes(rows: SnapshotRow[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const row of rows) {
    result[row.record_type] = (result[row.record_type] ?? 0) + 1;
  }
  return result;
}

function stablePasses(runs: RunRow[]) {
  const latestRun = runs[0] ?? null;
  const completeFullRuns = runs.filter(
    (run) =>
      run.status === "COMPLETE" &&
      (run.mode === "FULL" || run.mode === "IMPORT"),
  );
  const latestTwo = completeFullRuns.slice(0, 2);
  const passed =
    latestRun !== null &&
    latestRun.status === "COMPLETE" &&
    (latestRun.mode === "FULL" || latestRun.mode === "IMPORT") &&
    latestTwo.length === 2 &&
    latestTwo.every(
      (run) =>
        run.new_count === 0 &&
        run.changed_count === 0 &&
        run.missing_count === 0 &&
        run.fatal_error_count === 0,
    ) &&
    latestTwo[0]?.unique_count === latestTwo[1]?.unique_count &&
    latestTwo[0]?.collector_version === latestTwo[1]?.collector_version &&
    latestTwo[0]?.parser_version === latestTwo[1]?.parser_version;
  return {
    passed,
    latest_run_qualifies:
      latestRun !== null &&
      latestRun.status === "COMPLETE" &&
      (latestRun.mode === "FULL" || latestRun.mode === "IMPORT"),
    required_consecutive_zero_delta_passes: 2,
    qualifying_complete_runs: completeFullRuns.length,
    latest_two: latestTwo.map((run) => ({
      run_id: run.run_id,
      unique_count: run.unique_count,
      new_count: run.new_count,
      changed_count: run.changed_count,
      missing_count: run.missing_count,
      collector_version: run.collector_version,
      parser_version: run.parser_version,
      finished_at: run.finished_at,
    })),
  };
}

function sourceConvergence(sourceId: string, runs: RunRow[]) {
  const databaseEvidence = stablePasses(runs);
  const decision = decideSourceConvergence({
    sourceId,
    epochId: requestedEpochId,
    genericPassed: databaseEvidence.passed,
    genericRunIds: databaseEvidence.latest_two.map((run) => run.run_id),
    dataGoVerdict: dataGoApiContractConvergence,
  });
  return {
    ...databaseEvidence,
    passed: decision.passed,
    decision_basis: decision.decision_basis,
    database_zero_delta_passed: databaseEvidence.passed,
    decision_reasons: decision.reasons,
    selected_run_ids: decision.selected_run_ids,
    immutable_verdict: decision.immutable_verdict,
  };
}

function plainRun(run: RunRow, artifact: ArtifactCountRow | undefined) {
  return {
    run_id: run.run_id,
    mode: run.mode,
    status: run.status,
    collector_version: run.collector_version,
    parser_version: run.parser_version,
    started_at: run.started_at,
    finished_at: run.finished_at,
    reported_total: run.reported_total,
    fetched_count: run.fetched_count,
    unique_count: run.unique_count,
    new_count: run.new_count,
    changed_count: run.changed_count,
    missing_count: run.missing_count,
    fatal_error_count: run.fatal_error_count,
    raw_artifacts: artifact?.count ?? 0,
    raw_artifact_bytes: artifact?.bytes ?? 0,
    notes: parseJson(run.notes),
  };
}

database.exec("BEGIN");
let report: Record<string, unknown>;

try {
  const epoch = get<EpochRow>(
    `SELECT epoch_id, cutoff_at, scope_policy_version, state, created_at,
            sealed_at, completion_report_hash
     FROM census_epoch
     WHERE epoch_id = ?`,
    requestedEpochId,
  );
  const sources = all<SourceRow>(
    `SELECT source_id, name, official_owner, base_url, authority_level,
            collector_type, enumeration_url, auth_env_var, review_state,
            enabled, discovered_from, last_checked_at
     FROM source_registry
     ORDER BY enabled DESC, review_state, source_id`,
  );
  const latestRuns = epoch
    ? all<RunRow>(
        `SELECT run_id, epoch_id, source_id, mode, collector_version,
                parser_version, started_at, finished_at, status,
                reported_total, fetched_count, unique_count, new_count,
                changed_count, missing_count, fatal_error_count,
                artifact_sha256, notes
         FROM (
           SELECT cr.*,
                  ROW_NUMBER() OVER (
                    PARTITION BY source_id
                    ORDER BY started_at DESC, run_id DESC
                  ) AS position
           FROM crawl_run cr
           WHERE epoch_id = ?
         )
         WHERE position = 1
         ORDER BY source_id`,
        epoch.epoch_id,
      )
    : [];
  const epochRuns = epoch
    ? all<RunRow>(
        `SELECT run_id, epoch_id, source_id, mode, collector_version,
                parser_version, started_at, finished_at, status,
                reported_total, fetched_count, unique_count, new_count,
                changed_count, missing_count, fatal_error_count,
                artifact_sha256, notes
         FROM crawl_run
         WHERE epoch_id = ?
         ORDER BY source_id, started_at DESC, run_id DESC`,
        epoch.epoch_id,
      )
    : [];
  const observationRows = all<ObservationCountRow>(
    `SELECT source_id, COUNT(*) AS total,
            SUM(CASE WHEN active_in_source = 1 THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN active_in_source = 0 THEN 1 ELSE 0 END) AS inactive
     FROM source_observation
     GROUP BY source_id
     ORDER BY source_id`,
  );
  const checklistRows = all<ChecklistCountRow>(
    `SELECT so.source_id, mc.status, COUNT(*) AS count
     FROM source_observation so
     LEFT JOIN mcp_checklist mc ON mc.observation_id = so.observation_id
     GROUP BY so.source_id, mc.status
     ORDER BY so.source_id, mc.status`,
  );
  const artifactRows = all<ArtifactCountRow>(
    `SELECT run_id, COUNT(*) AS count, COALESCE(SUM(byte_length), 0) AS bytes
     FROM (
       SELECT run_id, byte_length FROM raw_artifact_occurrence
       UNION ALL
       SELECT ra.run_id, ra.byte_length
       FROM raw_artifact ra
       WHERE NOT EXISTS (
         SELECT 1 FROM raw_artifact_occurrence occurrence
         WHERE occurrence.run_id = ra.run_id
       )
     )
     GROUP BY run_id`,
  );
  const countReconciliations = epoch
    ? all<CountReconciliationRow>(
        `SELECT source_id, metric_name, reported_value, observed_value, delta,
                status, consecutive_identical_full_runs, reason, evidence_json,
                first_run_id, last_run_id, updated_at
         FROM count_reconciliation
         WHERE epoch_id = ?
         ORDER BY source_id, metric_name`,
        epoch.epoch_id,
      )
    : [];
  const discoveryPasses = epoch
    ? all<DiscoveryPassRow>(
        `SELECT pass_id, method_family, status, started_at, finished_at,
                raw_evidence_json
         FROM source_discovery_pass
         WHERE epoch_id = ?
         ORDER BY method_family, started_at DESC, pass_id DESC`,
        epoch.epoch_id,
      )
    : [];
  const discoveryFindingSummaries = epoch
    ? all<DiscoveryFindingSummaryRow>(
        `SELECT finding.pass_id, finding.disposition, COUNT(*) AS count
         FROM source_discovery_finding finding
         JOIN source_discovery_pass pass ON pass.pass_id = finding.pass_id
         WHERE pass.epoch_id = ?
         GROUP BY finding.pass_id, finding.disposition
         ORDER BY finding.pass_id, finding.disposition`,
        epoch.epoch_id,
      )
    : [];
  const sourceUniverseComparisons = epoch
    ? all<SourceUniverseComparisonRow>(
        `SELECT left_pass_id, right_pass_id, shared_count, left_only_count,
                right_only_count, unresolved_finding_count, status, compared_at
         FROM source_universe_comparison
         WHERE epoch_id = ?
         ORDER BY compared_at DESC, left_pass_id, right_pass_id`,
        epoch.epoch_id,
      )
    : [];
  const discoveryRepeatComparisons = epoch
    ? all<DiscoveryRepeatComparisonRow>(
        `SELECT method_family, older_pass_id, newer_pass_id,
                shared_unchanged_count, older_only_count, newer_only_count,
                changed_count, status, compared_at
         FROM source_discovery_repeat_comparison
         WHERE epoch_id = ?
         ORDER BY compared_at DESC, method_family`,
        epoch.epoch_id,
      )
    : [];
  const providerSourceReviews = epoch
    ? all<ProviderSourceReviewRow>(
        `SELECT provider_code, provider_name, source_run_id, record_count,
                external_file_count, external_host_count, review_status,
                canonical_source_ids_json, evidence_json, reviewed_at
         FROM provider_source_review
         WHERE epoch_id = ?
         ORDER BY provider_code`,
        epoch.epoch_id,
      )
    : [];

  const latestBySource = new Map(latestRuns.map((run) => [run.source_id, run]));
  const observationsBySource = new Map(
    observationRows.map((row) => [row.source_id, row]),
  );
  const artifactsByRun = new Map(
    artifactRows.map((row) => [row.run_id, row]),
  );
  const reconciliationsBySource = new Map<string, CountReconciliationRow[]>();
  for (const reconciliation of countReconciliations) {
    const list = reconciliationsBySource.get(reconciliation.source_id) ?? [];
    list.push(reconciliation);
    reconciliationsBySource.set(reconciliation.source_id, list);
  }
  const runsBySource = new Map<string, RunRow[]>();
  for (const run of epochRuns) {
    const list = runsBySource.get(run.source_id) ?? [];
    list.push(run);
    runsBySource.set(run.source_id, list);
  }
  const checklistBySource = new Map<string, Record<string, number>>();
  for (const row of checklistRows) {
    const status = row.status ?? "MISSING_CHECKLIST";
    const perSource = checklistBySource.get(row.source_id) ?? {};
    perSource[status] = row.count;
    checklistBySource.set(row.source_id, perSource);
  }

  const sourceSummaries = sources.map((source) => {
    const observation = observationsBySource.get(source.source_id) ?? {
      source_id: source.source_id,
      total: 0,
      active: 0,
      inactive: 0,
    };
    const checklist = checklistBySource.get(source.source_id) ?? {};
    const unresolved = Object.entries(checklist)
      .filter(([status]) => !acceptedTerminalChecklistStatuses.has(status))
      .reduce((sum, [, count]) => sum + count, 0);
    const latest = latestBySource.get(source.source_id);
    const convergence = sourceConvergence(
      source.source_id,
      runsBySource.get(source.source_id) ?? [],
    );
    const gaps: string[] = [];
    if (source.enabled === 1 && source.review_state !== "CONVERGED") {
      gaps.push(`registry review_state=${source.review_state}`);
    }
    if (source.enabled === 1 && source.enumeration_url === null) {
      gaps.push("enumeration_url 없음");
    }
    if (source.enabled === 1 && latest === undefined) {
      gaps.push("현재 epoch run 없음");
    } else if (
      source.enabled === 1 &&
      (latest?.status !== "COMPLETE" ||
        (latest.mode !== "FULL" && latest.mode !== "IMPORT"))
    ) {
      gaps.push(`최신 run이 전수 COMPLETE가 아님 (${latest?.mode}/${latest?.status})`);
    }
    if (source.enabled === 1 && !convergence.passed) {
      gaps.push("2회 연속 zero-delta 전수 run 없음");
    }
    if (source.enabled === 1 && observation.total === 0) {
      gaps.push("observation 없음");
    }
    if (unresolved > 0) gaps.push(`MCP checklist 미종결 ${unresolved}건`);

    return {
      source_id: source.source_id,
      name: source.name,
      official_owner: source.official_owner,
      enabled: source.enabled === 1,
      authority_level: source.authority_level,
      collector_type: source.collector_type,
      review_state: source.review_state,
      base_url: source.base_url,
      enumeration_url: source.enumeration_url,
      auth_env_var: source.auth_env_var,
      discovered_from: source.discovered_from,
      last_checked_at: source.last_checked_at,
      observations: {
        total: observation.total,
        active: observation.active,
        inactive: observation.inactive,
      },
      checklist_status_counts: checklist,
      checklist_unresolved_count: unresolved,
      latest_run:
        latest === undefined
          ? null
          : plainRun(latest, artifactsByRun.get(latest.run_id)),
      convergence,
      gaps,
    };
  });

  const globalObservation = get<{
    total: number;
    active: number;
    inactive: number;
    with_checklist: number;
    without_checklist: number;
  }>(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(active_in_source = 1), 0) AS active,
            COALESCE(SUM(active_in_source = 0), 0) AS inactive,
            COALESCE(SUM(mc.observation_id IS NOT NULL), 0) AS with_checklist,
            COALESCE(SUM(mc.observation_id IS NULL), 0) AS without_checklist
     FROM source_observation so
     LEFT JOIN mcp_checklist mc ON mc.observation_id = so.observation_id`,
  ) ?? {
    total: 0,
    active: 0,
    inactive: 0,
    with_checklist: 0,
    without_checklist: 0,
  };
  const checklistStatusCounts = counts(
    all<CountRow>(
      `SELECT status AS key, COUNT(*) AS count
       FROM mcp_checklist
       GROUP BY status
       ORDER BY status`,
    ),
  );
  const terminalChecklistCount = Object.entries(checklistStatusCounts)
    .filter(([status]) => acceptedTerminalChecklistStatuses.has(status))
    .reduce((sum, [, count]) => sum + count, 0);
  const unresolvedChecklistCount =
    globalObservation.total - terminalChecklistCount;

  const registryCandidates = sources
    .filter((source) => source.enabled === 1 && source.review_state === "CANDIDATE")
    .map((source) => ({
      source_id: source.source_id,
      name: source.name,
      base_url: source.base_url,
      enumeration_url: source.enumeration_url,
      discovered_from: source.discovered_from,
    }));
  const openCandidates = all<CandidateRow>(
    `SELECT candidate_id, name, url, discovered_from, status, reason,
            first_seen_at, last_reviewed_at
     FROM source_discovery_candidate
     WHERE status IN ('NEW', 'VERIFYING')
     ORDER BY first_seen_at, candidate_id`,
  );

  const monthlyRun = latestBySource.get("data-go-kr-monthly-list");
  const liveRun = latestBySource.get("data-go-kr-live-catalog");
  const standardMemberRun = latestBySource.get(
    "data-go-kr-standard-members",
  );
  const monthlyRows = snapshot(monthlyRun?.run_id ?? null);
  const expectedProviderCount = monthlyRun
    ? (get<{ count: number }>(
        `SELECT COUNT(DISTINCT observation.provider_code) AS count
         FROM source_snapshot_member member
         JOIN source_observation observation
           ON observation.observation_id = member.observation_id
         WHERE member.run_id = ?`,
        monthlyRun.run_id,
      )?.count ?? 0)
    : 0;
  const currentProviderReviews = monthlyRun
    ? providerSourceReviews.filter(
        (review) => review.source_run_id === monthlyRun.run_id,
      )
    : [];
  const providerReviewStatusCounts = currentProviderReviews.reduce<
    Record<string, number>
  >((result, review) => {
    result[review.review_status] =
      (result[review.review_status] ?? 0) + 1;
    return result;
  }, {});
  const openProviderReviews = currentProviderReviews.filter(
    (review) =>
      review.review_status === "UNREVIEWED" ||
      review.review_status === "REVIEWING",
  );
  const providerReviewStaleRows = providerSourceReviews.filter(
    (review) =>
      monthlyRun === undefined || review.source_run_id !== monthlyRun.run_id,
  );
  const providerReviewComplete =
    monthlyRun?.status === "COMPLETE" &&
    expectedProviderCount > 0 &&
    currentProviderReviews.length === expectedProviderCount &&
    openProviderReviews.length === 0 &&
    providerReviewStaleRows.length === 0;
  const liveRows = snapshot(liveRun?.run_id ?? null);
  const standardMemberRows = snapshot(standardMemberRun?.run_id ?? null);
  const monthlyMap = new Map(monthlyRows.map((row) => [recordKey(row), row]));
  const liveMap = new Map(liveRows.map((row) => [recordKey(row), row]));
  const monthlyTypes = countTypes(monthlyRows);
  const liveTypes = countTypes(liveRows);
  const comparableTypes = Object.keys(monthlyTypes).sort();
  const byType = comparableTypes.map((recordType) => {
    const monthly = monthlyRows.filter((row) => row.record_type === recordType);
    const live = liveRows.filter((row) => row.record_type === recordType);
    const intersection = monthly.filter((row) => liveMap.has(recordKey(row))).length;
    return {
      record_type: recordType,
      monthly_count: monthly.length,
      live_observed_count: live.length,
      exact_id_intersection: intersection,
      monthly_not_observed_in_live_snapshot: monthly.length - intersection,
      live_not_present_in_monthly_snapshot: live.filter(
        (row) => !monthlyMap.has(recordKey(row)),
      ).length,
      monthly_seen_ratio: monthly.length === 0 ? null : intersection / monthly.length,
    };
  });
  const onlyMonthly = monthlyRows.filter((row) => !liveMap.has(recordKey(row)));
  const onlyLiveComparable = liveRows.filter(
    (row) =>
      comparableTypes.includes(row.record_type) &&
      !monthlyMap.has(recordKey(row)),
  );
  const liveOutsideMonthly = liveRows.filter(
    (row) => !comparableTypes.includes(row.record_type),
  );
  const liveNotes = objectValue(liveRun ? parseJson(liveRun.notes) : null);
  const standardMemberNotes = objectValue(
    standardMemberRun ? parseJson(standardMemberRun.notes) : null,
  );
  const expectedListTotal = numberValue(liveNotes, "expected_list_total");
  const standardMemberCount =
    numberValue(liveNotes, "standard_member_count") ??
    numberValue(standardMemberNotes, "reported_global_member_count") ??
    standardMemberRun?.reported_total ??
    null;
  const liveListCountMatches =
    liveRun?.status === "COMPLETE" &&
    expectedListTotal !== null &&
    liveRun.unique_count === expectedListTotal;
  const comparisonAuthoritative =
    monthlyRun?.status === "COMPLETE" && liveListCountMatches;
  const exactDifferenceCount = onlyMonthly.length + onlyLiveComparable.length;
  const differenceReviewSummary =
    monthlyRun && liveRun
      ? get<{ total: number; explained: number }>(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN status = 'EXPLAINED' THEN 1 ELSE 0 END)
                    AS explained
           FROM snapshot_difference_review
           WHERE left_run_id = ? AND right_run_id = ?`,
          monthlyRun.run_id,
          liveRun.run_id,
        )
      : undefined;
  const differenceClassificationCounts =
    monthlyRun && liveRun
      ? counts(
          all<CountRow>(
            `SELECT classification AS key, COUNT(*) AS count
             FROM snapshot_difference_review
             WHERE left_run_id = ? AND right_run_id = ?
             GROUP BY classification ORDER BY classification`,
            monthlyRun.run_id,
            liveRun.run_id,
          ),
        )
      : {};
  const exactDifferenceResolved =
    comparisonAuthoritative &&
    (exactDifferenceCount === 0 ||
      (differenceReviewSummary?.total === exactDifferenceCount &&
        differenceReviewSummary.explained === exactDifferenceCount));
  const standardMemberCounterReconciliation = countReconciliations.find(
    (row) =>
      row.source_id === "data-go-kr-standard-members" &&
      row.metric_name === "standard_member_global_counter",
  );
  const standardMemberCountAccepted =
    standardMemberRun?.status === "COMPLETE" &&
    standardMemberCount !== null &&
    (standardMemberRun.unique_count === standardMemberCount ||
      (standardMemberCounterReconciliation?.status === "EVIDENCE_ACCEPTED" &&
        standardMemberCounterReconciliation.reported_value ===
          standardMemberCount &&
        standardMemberCounterReconciliation.observed_value ===
          standardMemberRun.unique_count));
  const standardMembersEnumerated = standardMemberCountAccepted;

  const dataGoReconciliation = {
    comparison_key: "record_type + external_id",
    authoritative: comparisonAuthoritative,
    caution: comparisonAuthoritative
      ? "두 최신 snapshot이 COMPLETE이므로 exact-ID 차이를 실제 불일치로 검토해야 합니다."
      : "live snapshot이 전수 COMPLETE가 아니므로 monthly_not_observed 값은 누락 확정치가 아니라 미관측 상한입니다.",
    monthly_snapshot: monthlyRun
      ? {
          ...plainRun(monthlyRun, artifactsByRun.get(monthlyRun.run_id)),
          snapshot_rows: monthlyRows.length,
          type_counts: monthlyTypes,
        }
      : null,
    live_snapshot: liveRun
      ? {
          ...plainRun(liveRun, artifactsByRun.get(liveRun.run_id)),
          snapshot_rows: liveRows.length,
          expected_list_total: expectedListTotal,
          expected_counts: objectValue(liveNotes?.expected_counts),
          list_capture_ratio:
            expectedListTotal && expectedListTotal > 0
              ? liveRows.length / expectedListTotal
              : null,
          type_counts: liveTypes,
        }
      : null,
    standard_members_snapshot: standardMemberRun
      ? {
          ...plainRun(
            standardMemberRun,
            artifactsByRun.get(standardMemberRun.run_id),
          ),
          snapshot_rows: standardMemberRows.length,
          portal_reported_member_count: standardMemberCount,
          count_matches: standardMembersEnumerated,
          count_reconciliation: standardMemberCounterReconciliation
            ? {
                ...standardMemberCounterReconciliation,
                evidence: parseJson(
                  standardMemberCounterReconciliation.evidence_json,
                ),
                evidence_json: undefined,
              }
            : null,
        }
      : null,
    by_comparable_record_type: byType,
    exact_comparable_difference_count: exactDifferenceCount,
    difference_review: {
      persisted: differenceReviewSummary?.total ?? 0,
      explained: differenceReviewSummary?.explained ?? 0,
      unexplained:
        exactDifferenceCount - (differenceReviewSummary?.explained ?? 0),
      classification_counts: differenceClassificationCounts,
      resolved: exactDifferenceResolved,
    },
    monthly_not_observed_sample: onlyMonthly.slice(0, 10),
    live_not_in_monthly_sample: onlyLiveComparable.slice(0, 10),
    live_outside_monthly_scope: {
      count: liveOutsideMonthly.length,
      type_counts: countTypes(liveOutsideMonthly),
      sample: liveOutsideMonthly.slice(0, 10),
    },
    unresolved_mismatches: [
      ...(monthlyRun?.reported_total === null
        ? ["월간 CSV run에 공식 게시행수(reported_total)가 없어 파일 행수와 게시값 대조가 미완료입니다."]
        : []),
      ...(!liveListCountMatches
        ? ["live UI 목록이 최신 공식 목록 합계와 일치하는 COMPLETE run이 아닙니다."]
        : []),
      ...(!exactDifferenceResolved
        ? ["월간 CSV와 live UI exact-ID 차이가 0이 아니며 모든 차이에 설명 원장이 연결되지 않았습니다."]
        : []),
      ...(!standardMembersEnumerated
        ? ["표준데이터 구성원 개별 열거가 공식 구성원 수와 일치하는 COMPLETE run이 아닙니다."]
        : []),
    ],
  };

  const latestDiscoveryPassByMethod = new Map<string, DiscoveryPassRow>();
  for (const discoveryPass of discoveryPasses) {
    if (!latestDiscoveryPassByMethod.has(discoveryPass.method_family)) {
      latestDiscoveryPassByMethod.set(
        discoveryPass.method_family,
        discoveryPass,
      );
    }
  }
  const discoveryFindingCountsByPass = new Map<
    string,
    Record<string, number>
  >();
  for (const row of discoveryFindingSummaries) {
    const perPass = discoveryFindingCountsByPass.get(row.pass_id) ?? {};
    perPass[row.disposition] = row.count;
    discoveryFindingCountsByPass.set(row.pass_id, perPass);
  }
  const qualifyingDiscoveryPasses = [
    ...latestDiscoveryPassByMethod.values(),
  ]
    .filter((discoveryPass) => {
      const evidence = parseJson(discoveryPass.raw_evidence_json);
      return (
        discoveryPass.status === "COMPLETE" &&
        Array.isArray(evidence) &&
        evidence.length > 0
      );
    })
    .sort((a, b) => a.pass_id.localeCompare(b.pass_id));
  const comparisonByPair = new Map(
    sourceUniverseComparisons.map((comparison) => [
      `${comparison.left_pass_id}\0${comparison.right_pass_id}`,
      comparison,
    ]),
  );
  const requiredDiscoveryPairs: Array<{
    left_pass_id: string;
    right_pass_id: string;
    comparison: SourceUniverseComparisonRow | null;
  }> = [];
  for (let leftIndex = 0; leftIndex < qualifyingDiscoveryPasses.length; leftIndex += 1) {
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < qualifyingDiscoveryPasses.length;
      rightIndex += 1
    ) {
      const passIds = [
        qualifyingDiscoveryPasses[leftIndex]!.pass_id,
        qualifyingDiscoveryPasses[rightIndex]!.pass_id,
      ].sort();
      requiredDiscoveryPairs.push({
        left_pass_id: passIds[0]!,
        right_pass_id: passIds[1]!,
        comparison:
          comparisonByPair.get(`${passIds[0]}\0${passIds[1]}`) ?? null,
      });
    }
  }
  const unresolvedDiscoveryFindings = qualifyingDiscoveryPasses.reduce(
    (sum, discoveryPass) =>
      sum +
      (discoveryFindingCountsByPass.get(discoveryPass.pass_id)?.UNRESOLVED ?? 0),
    0,
  );
  const resolvedDiscoveryPairs = requiredDiscoveryPairs.filter(
    ({ comparison }) =>
      comparison?.status === "RESOLVED" &&
      comparison.left_only_count === 0 &&
      comparison.right_only_count === 0 &&
      comparison.unresolved_finding_count === 0,
  );
  const repeatStabilityByMethod = qualifyingDiscoveryPasses.map(
    (latestPass) => {
      const completePasses = discoveryPasses
        .filter((candidate) => {
          const evidence = parseJson(candidate.raw_evidence_json);
          return (
            candidate.method_family === latestPass.method_family &&
            candidate.status === "COMPLETE" &&
            Array.isArray(evidence) &&
            evidence.length > 0
          );
        })
        .sort((left, right) =>
          right.started_at.localeCompare(left.started_at),
        );
      const latestTwo = completePasses.slice(0, 2);
      const olderPassId = latestTwo[1]?.pass_id ?? null;
      const newerPassId = latestTwo[0]?.pass_id ?? null;
      const comparison =
        olderPassId && newerPassId
          ? (discoveryRepeatComparisons.find(
              (candidate) =>
                candidate.method_family === latestPass.method_family &&
                candidate.older_pass_id === olderPassId &&
                candidate.newer_pass_id === newerPassId,
            ) ?? null)
          : null;
      const passed =
        latestTwo.length === 2 &&
        comparison?.status === "STABLE" &&
        comparison.older_only_count === 0 &&
        comparison.newer_only_count === 0 &&
        comparison.changed_count === 0;
      return {
        method_family: latestPass.method_family,
        older_pass_id: olderPassId,
        newer_pass_id: newerPassId,
        comparison,
        passed,
      };
    },
  );
  const discoveryRepeatStabilityPassed =
    repeatStabilityByMethod.length > 0 &&
    repeatStabilityByMethod.every((item) => item.passed);
  const minimumIndependentDiscoveryMethods = 3;
  const sourceUniverseAuditPassed =
    qualifyingDiscoveryPasses.length >= minimumIndependentDiscoveryMethods &&
    unresolvedDiscoveryFindings === 0 &&
    requiredDiscoveryPairs.length > 0 &&
    resolvedDiscoveryPairs.length === requiredDiscoveryPairs.length;
  const sourceUniverseAudit = {
    minimum_independent_method_families: minimumIndependentDiscoveryMethods,
    latest_passes_by_method_family: [...latestDiscoveryPassByMethod.values()].map(
      (discoveryPass) => ({
        pass_id: discoveryPass.pass_id,
        method_family: discoveryPass.method_family,
        status: discoveryPass.status,
        raw_evidence_present:
          Array.isArray(parseJson(discoveryPass.raw_evidence_json)) &&
          (parseJson(discoveryPass.raw_evidence_json) as unknown[]).length > 0,
        finding_counts:
          discoveryFindingCountsByPass.get(discoveryPass.pass_id) ?? {},
      }),
    ),
    qualifying_complete_method_families: qualifyingDiscoveryPasses.length,
    qualifying_pass_ids: qualifyingDiscoveryPasses.map(
      (discoveryPass) => discoveryPass.pass_id,
    ),
    unresolved_findings: unresolvedDiscoveryFindings,
    required_pairwise_comparisons: requiredDiscoveryPairs.length,
    resolved_zero_difference_comparisons: resolvedDiscoveryPairs.length,
    pairwise_comparisons: requiredDiscoveryPairs,
    repeat_stability_by_method: repeatStabilityByMethod,
    repeat_stability_passed: discoveryRepeatStabilityPassed,
    passed: sourceUniverseAuditPassed,
  };

  const enabledSources = sources.filter((source) => source.enabled === 1);
  const nonConverged = enabledSources.filter(
    (source) => source.review_state !== "CONVERGED",
  );
  const noEnumerationUrl = enabledSources.filter(
    (source) => source.enumeration_url === null,
  );
  const noRun = enabledSources.filter(
    (source) => !latestBySource.has(source.source_id),
  );
  const latestNotComplete = enabledSources.filter((source) => {
    const run = latestBySource.get(source.source_id);
    return (
      run === undefined ||
      run.status !== "COMPLETE" ||
      (run.mode !== "FULL" && run.mode !== "IMPORT")
    );
  });
  const noStablePasses = enabledSources.filter(
    (source) =>
      !sourceConvergence(
        source.source_id,
        runsBySource.get(source.source_id) ?? [],
      ).passed,
  );
  const completeWithoutArtifact = enabledSources.filter((source) => {
    const run = latestBySource.get(source.source_id);
    return (
      run !== undefined &&
      run.status === "COMPLETE" &&
      !artifactsByRun.has(run.run_id)
    );
  });
  const totalMismatches = latestRuns.flatMap((run) => {
    if (run.status !== "COMPLETE" || run.reported_total === null) return [];
    const acceptedReconciliation = (
      reconciliationsBySource.get(run.source_id) ?? []
    ).find(
      (row) =>
        (row.status === "EVIDENCE_ACCEPTED" || row.status === "RESOLVED") &&
        row.reported_value === run.reported_total &&
        row.observed_value === run.unique_count,
    );
    return run.reported_total === run.unique_count || acceptedReconciliation
      ? []
      : [
          {
            source_id: run.source_id,
            reported_total: run.reported_total,
            reconciled_unique_count: run.unique_count,
            comparison_basis: "run unique_count",
          },
        ];
  });
  const fatalRuns = latestRuns.filter(
    (run) => run.status === "COMPLETE" && run.fatal_error_count > 0,
  );

  const requirements: Requirement[] = [
    {
      id: "epoch_exists",
      description: "평가할 census epoch가 DB에 존재한다.",
      passed: epoch !== undefined,
      actual: epoch?.epoch_id ?? null,
      blocking_reason: epoch ? null : `${requestedEpochId} epoch가 없습니다.`,
    },
    {
      id: "source_registry_converged",
      description: "활성 source 전부가 CONVERGED다.",
      passed: enabledSources.length > 0 && nonConverged.length === 0,
      actual: {
        enabled_sources: enabledSources.length,
        non_converged: nonConverged.length,
        source_ids: nonConverged.map((source) => source.source_id),
      },
      blocking_reason:
        nonConverged.length === 0
          ? null
          : `${nonConverged.length}개 활성 source가 CONVERGED가 아닙니다.`,
    },
    {
      id: "enumeration_routes_verified",
      description: "활성 source마다 재현 가능한 enumeration_url이 있다.",
      passed: noEnumerationUrl.length === 0,
      actual: {
        missing: noEnumerationUrl.length,
        source_ids: noEnumerationUrl.map((source) => source.source_id),
      },
      blocking_reason:
        noEnumerationUrl.length === 0
          ? null
          : `${noEnumerationUrl.length}개 source에 enumeration_url이 없습니다.`,
    },
    {
      id: "all_sources_collected",
      description: "활성 source마다 최신 FULL/IMPORT run이 COMPLETE다.",
      passed: latestNotComplete.length === 0,
      actual: {
        no_run: noRun.length,
        incomplete: latestNotComplete.length,
        source_ids: latestNotComplete.map((source) => source.source_id),
      },
      blocking_reason:
        latestNotComplete.length === 0
          ? null
          : `${latestNotComplete.length}개 source에 최신 전수 수집 증거가 없습니다.`,
    },
    {
      id: "two_zero_delta_passes",
      description:
        "활성 source마다 동일 버전 2회 연속 new/changed/missing=0인 전수 run이 있다.",
      passed: noStablePasses.length === 0,
      actual: {
        failing: noStablePasses.length,
        source_ids: noStablePasses.map((source) => source.source_id),
      },
      blocking_reason:
        noStablePasses.length === 0
          ? null
          : `${noStablePasses.length}개 source가 반복 수집 수렴 조건을 충족하지 못했습니다.`,
    },
    {
      id: "raw_evidence_preserved",
      description: "최신 COMPLETE run마다 원문 artifact가 있다.",
      passed: completeWithoutArtifact.length === 0,
      actual: {
        missing: completeWithoutArtifact.length,
        source_ids: completeWithoutArtifact.map((source) => source.source_id),
      },
      blocking_reason:
        completeWithoutArtifact.length === 0
          ? null
          : `${completeWithoutArtifact.length}개 COMPLETE run의 원문 artifact가 없습니다.`,
    },
    {
      id: "published_totals_reconciled",
      description:
        "reported_total이 있는 최신 COMPLETE run은 unique_count와 일치하거나 증거 있는 reconciliation이 있고 fatal error가 없다.",
      passed: totalMismatches.length === 0 && fatalRuns.length === 0,
      actual: {
        mismatches: totalMismatches,
        accepted_reconciliations: countReconciliations
          .filter(
            (row) =>
              row.status === "EVIDENCE_ACCEPTED" || row.status === "RESOLVED",
          )
          .map((row) => ({
            source_id: row.source_id,
            metric_name: row.metric_name,
            reported_value: row.reported_value,
            observed_value: row.observed_value,
            delta: row.delta,
            status: row.status,
            consecutive_identical_full_runs:
              row.consecutive_identical_full_runs,
          })),
        fatal_run_ids: fatalRuns.map((run) => run.run_id),
      },
      blocking_reason:
        totalMismatches.length === 0 && fatalRuns.length === 0
          ? null
          : "공식 합계 불일치 또는 fatal error가 남아 있습니다.",
    },
    {
      id: "discovery_candidates_resolved",
      description: "registry 및 discovery 후보가 모두 판정됐다.",
      passed: registryCandidates.length === 0 && openCandidates.length === 0,
      actual: {
        registry_candidates: registryCandidates.length,
        open_discovery_candidates: openCandidates.length,
      },
      blocking_reason:
        registryCandidates.length === 0 && openCandidates.length === 0
          ? null
          : "공공데이터 source 후보 검토가 끝나지 않았습니다.",
    },
    {
      id: "independent_source_universe_audit",
      description:
        "서로 다른 3개 이상의 source 발견법이 전수 완료되고 모든 pass 쌍의 대칭차가 0이다.",
      passed: sourceUniverseAuditPassed,
      actual: sourceUniverseAudit,
      blocking_reason: sourceUniverseAuditPassed
        ? null
        : "독립적인 대한민국 공공데이터 source 재탐색 3종과 모든 쌍의 대칭차 0 증거가 아직 수렴하지 않았습니다.",
    },
    {
      id: "source_discovery_repeat_stability",
      description:
        "source 발견 전수법마다 최신 2회 반복 결과의 finding·판정 집합이 동일하다.",
      passed: discoveryRepeatStabilityPassed,
      actual: {
        qualifying_method_families: repeatStabilityByMethod.length,
        stable_method_families: repeatStabilityByMethod.filter(
          (item) => item.passed,
        ).length,
        methods: repeatStabilityByMethod,
      },
      blocking_reason: discoveryRepeatStabilityPassed
        ? null
        : "전수 source 발견법 중 최신 2회 반복 결과가 없거나 finding 집합이 변했습니다.",
    },
    {
      id: "every_provider_source_reviewed",
      description:
        "최신 국가 카탈로그의 모든 제공기관을 별도 데이터 source 보유 여부까지 검토했다.",
      passed: providerReviewComplete,
      actual: {
        monthly_list_run_id: monthlyRun?.run_id ?? null,
        expected_providers: expectedProviderCount,
        current_review_rows: currentProviderReviews.length,
        open_reviews: openProviderReviews.length,
        stale_rows: providerReviewStaleRows.length,
        status_counts: providerReviewStatusCounts,
        open_sample: openProviderReviews.slice(0, 25).map((review) => ({
          provider_code: review.provider_code,
          provider_name: review.provider_name,
          record_count: review.record_count,
          external_file_count: review.external_file_count,
          external_host_count: review.external_host_count,
          review_status: review.review_status,
        })),
      },
      blocking_reason: providerReviewComplete
        ? null
        : `최신 제공기관 ${expectedProviderCount}개 중 ${openProviderReviews.length}개가 미검토이고 ${providerReviewStaleRows.length}개 row가 이전 snapshot 기준입니다.`,
    },
    {
      id: "data_go_kr_full_reconciliation",
      description:
        "data.go.kr 월간 CSV, live UI, 표준 구성원이 전수 수집·대조됐다.",
      passed:
        comparisonAuthoritative &&
        exactDifferenceResolved &&
        standardMembersEnumerated,
      actual: {
        comparison_authoritative: comparisonAuthoritative,
        exact_difference_count: exactDifferenceCount,
        live_list_count_matches: liveListCountMatches,
        standard_members_enumerated: standardMembersEnumerated,
      },
      blocking_reason:
        comparisonAuthoritative &&
        exactDifferenceResolved &&
        standardMembersEnumerated
          ? null
          : "data.go.kr 전수 목록·표준 구성원·독립 목록 대조가 미완료입니다.",
    },
    {
      id: "every_observation_has_checklist",
      description: "모든 observation에 MCP checklist가 있다.",
      passed: globalObservation.without_checklist === 0,
      actual: {
        observations: globalObservation.total,
        without_checklist: globalObservation.without_checklist,
      },
      blocking_reason:
        globalObservation.without_checklist === 0
          ? null
          : `${globalObservation.without_checklist}개 observation에 checklist가 없습니다.`,
    },
    {
      id: "all_mcp_items_resolved",
      description:
        "모든 observation이 RELEASED/검증완료 또는 증거 있는 예외 상태다.",
      passed: globalObservation.total > 0 && unresolvedChecklistCount === 0,
      actual: {
        observations: globalObservation.total,
        terminal: terminalChecklistCount,
        unresolved: unresolvedChecklistCount,
        accepted_terminal_statuses: [...acceptedTerminalChecklistStatuses].sort(),
      },
      blocking_reason:
        unresolvedChecklistCount === 0
          ? null
          : `${unresolvedChecklistCount}개 MCP checklist가 미종결입니다.`,
    },
  ];
  const predicatePassed = requirements.every((requirement) => requirement.passed);

  report = {
    report_version: "inventory-status-v1",
    generated_at: generatedAt,
    report_path: relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
    interpretation: {
      unit:
        "observation은 source-level record입니다. source 간 alias 판정 전에는 동일 데이터가 중복 계상됩니다.",
      decision:
        "이 보고서는 seal 준비도를 계산할 뿐 DB 상태를 COMPLETE/SEALED로 변경하지 않습니다.",
    },
    epoch: epoch ?? { epoch_id: requestedEpochId, exists: false },
    headline: {
      registered_sources: sources.length,
      enabled_sources: enabledSources.length,
      sources_with_latest_epoch_run: latestRuns.length,
      sources_without_latest_epoch_run: noRun.length,
      source_registry_candidates: registryCandidates.length,
      open_discovery_candidates: openCandidates.length,
      national_catalog_providers: expectedProviderCount,
      open_provider_source_reviews: openProviderReviews.length,
      source_level_observations: globalObservation.total,
      observations_without_checklist: globalObservation.without_checklist,
      unresolved_mcp_checklist_items: unresolvedChecklistCount,
      completion_requirements_passed: requirements.filter((item) => item.passed)
        .length,
      completion_requirements_total: requirements.length,
      completion_decision: predicatePassed
        ? "READY_FOR_MANUAL_SEAL_REVIEW_NOT_AUTO_SEALED"
        : "NOT_READY_DO_NOT_SEAL",
    },
    source_registry: {
      total: sources.length,
      enabled: enabledSources.length,
      disabled: sources.length - enabledSources.length,
      review_state_counts: counts(
        all<CountRow>(
          `SELECT review_state AS key, COUNT(*) AS count
           FROM source_registry GROUP BY review_state ORDER BY review_state`,
        ),
      ),
      enabled_collector_type_counts: counts(
        all<CountRow>(
          `SELECT collector_type AS key, COUNT(*) AS count
           FROM source_registry WHERE enabled = 1
           GROUP BY collector_type ORDER BY collector_type`,
        ),
      ),
      enabled_authority_level_counts: counts(
        all<CountRow>(
          `SELECT authority_level AS key, COUNT(*) AS count
           FROM source_registry WHERE enabled = 1
           GROUP BY authority_level ORDER BY authority_level`,
        ),
      ),
      registry_candidates: registryCandidates,
    },
    collection: {
      epoch_run_status_counts: epoch
        ? counts(
            all<CountRow>(
              `SELECT status AS key, COUNT(*) AS count FROM crawl_run
               WHERE epoch_id = ? GROUP BY status ORDER BY status`,
              epoch.epoch_id,
            ),
          )
        : {},
      latest_run_sources: latestRuns.length,
      observations: {
        ...globalObservation,
        by_record_type: counts(
          all<CountRow>(
            `SELECT record_type AS key, COUNT(*) AS count
             FROM source_observation GROUP BY record_type ORDER BY record_type`,
          ),
        ),
      },
      checklist: {
        status_counts: checklistStatusCounts,
        terminal_count: terminalChecklistCount,
        unresolved_count: unresolvedChecklistCount,
        completion_ratio:
          globalObservation.total === 0
            ? 0
            : terminalChecklistCount / globalObservation.total,
      },
      sources: sourceSummaries,
    },
    count_reconciliations: countReconciliations.map((row) => ({
      ...row,
      evidence: parseJson(row.evidence_json),
      evidence_json: undefined,
    })),
    discovery_candidates: {
      status_counts: counts(
        all<CountRow>(
          `SELECT status AS key, COUNT(*) AS count
           FROM source_discovery_candidate GROUP BY status ORDER BY status`,
        ),
      ),
      open_count: openCandidates.length,
      open: openCandidates,
    },
    provider_source_review: {
      expected_providers: expectedProviderCount,
      current_review_rows: currentProviderReviews.length,
      open_reviews: openProviderReviews.length,
      stale_rows: providerReviewStaleRows.length,
      status_counts: providerReviewStatusCounts,
      complete: providerReviewComplete,
    },
    data_go_kr_reconciliation: dataGoReconciliation,
    completion_predicate: {
      name: "ready_for_manual_seal_review",
      passed: predicatePassed,
      decision: predicatePassed
        ? "READY_FOR_MANUAL_SEAL_REVIEW_NOT_AUTO_SEALED"
        : "NOT_READY_DO_NOT_SEAL",
      persisted_epoch_state: epoch?.state ?? null,
      state_integrity_warning:
        epoch?.state === "SEALED" && !predicatePassed
          ? "epoch가 SEALED지만 현재 증거 predicate가 실패합니다. 즉시 감사해야 합니다."
          : null,
      passed_requirements: requirements.filter((item) => item.passed).length,
      total_requirements: requirements.length,
      requirements,
      blocking_reasons: requirements
        .filter((item) => !item.passed)
        .map((item) => ({ id: item.id, reason: item.blocking_reason })),
    },
  };

  database.exec("COMMIT");
} catch (error) {
  database.exec("ROLLBACK");
  database.close();
  throw error;
}

mkdirSync(reportDirectory, { recursive: true });
const serialized = `${JSON.stringify(report, null, 2)}\n`;
writeFileSync(reportPath, serialized, "utf8");
writeFileSync(latestReportPath, serialized, "utf8");
console.log(serialized.trimEnd());
database.close();
