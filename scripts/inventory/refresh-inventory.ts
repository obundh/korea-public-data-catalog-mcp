import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { defaultPublicationPaths } from "./canonical-snapshot-publication-lib.js";
import { compactTimestamp, defaultDatabasePath, repositoryRoot, utcNow } from "./db.js";
import {
  inventoryPublishedVerificationStage,
  inventoryRefreshPostStages,
  inventoryRefreshTasks,
} from "./refresh-plan.js";
import {
  acquireExclusiveFileLock,
  atomicWriteUtf8,
  buildRefreshPlan,
  captureUtf8FileCheckpoint,
  collectRedactedValues,
  evaluateRefreshGate,
  executeRefreshPlan,
  parseSelectedSourceIds,
  redactSensitiveText,
  resolveInventoryRefreshMode,
  restoreUtf8FileCheckpoint,
  type InventoryRefreshMode,
  type RefreshBlocker,
  type RefreshLedgerRun,
  type RefreshPlan,
  type RefreshPublicationState,
  type RefreshTaskResult,
  type Utf8FileCheckpoint,
} from "./refresh-runner-lib.js";

interface RegistryRow {
  source_id: string;
  auth_env_var: string | null;
  review_state: string;
  enabled?: boolean;
}

interface RefreshArtifactPaths {
  candidateDataPath: string;
  candidateManifestPath: string;
  candidateSearchIndexPath: string;
  candidateSearchIndexManifestPath: string;
  releaseRoot: string;
}

function latestRunsSince(
  databasePath: string,
  sourceIds: readonly string[],
  startedAt: string,
  redactions: readonly string[],
): RefreshLedgerRun[] {
  if (sourceIds.length === 0) return [];
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const placeholders = sourceIds.map(() => "?").join(",");
    return database
      .prepare(
        `WITH ranked AS (
           SELECT source_id, run_id, status, new_count, changed_count,
                  missing_count, fatal_error_count, started_at, finished_at, notes,
                  ROW_NUMBER() OVER (
                    PARTITION BY source_id ORDER BY started_at DESC, run_id DESC
                  ) AS position
           FROM crawl_run
           WHERE source_id IN (${placeholders}) AND started_at >= ?
         )
         SELECT source_id, run_id, status, new_count, changed_count,
                missing_count, fatal_error_count, started_at, finished_at, notes
         FROM ranked WHERE position = 1 ORDER BY source_id`,
      )
      .all(...sourceIds, startedAt)
      .map((row) => {
        const run = row as unknown as RefreshLedgerRun;
        return {
          ...run,
          notes: redactSensitiveText(run.notes, redactions),
        };
      });
  } finally {
    database.close();
  }
}

async function runStage(
  mode: InventoryRefreshMode,
  taskId: string,
  scriptPath: string,
  timeoutMs: number,
  redactions: string[],
  environment: NodeJS.ProcessEnv = {},
): Promise<RefreshTaskResult> {
  return (
    await executeRefreshPlan(
      {
        mode,
        manual_review_source_ids: [],
        tasks: [
          {
            task_id: taskId,
            source_id: taskId,
            script_path: scriptPath,
            modes: [mode],
            timeout_ms: timeoutMs,
            maximum_attempts: 1,
          },
        ],
      },
      { cwd: repositoryRoot, redactedValues: redactions, environment },
    )
  )[0]!;
}

function resolveAliasedPath(
  firstEnvironmentName: string,
  secondEnvironmentName: string,
  fallback: string,
): string {
  const first = process.env[firstEnvironmentName];
  const second = process.env[secondEnvironmentName];
  if (first !== undefined && second !== undefined && resolve(first) !== resolve(second)) {
    throw new Error(
      `${firstEnvironmentName} and ${secondEnvironmentName} must resolve to the same path`,
    );
  }
  return resolve(first ?? second ?? fallback);
}

function refreshArtifactPaths(): RefreshArtifactPaths {
  const defaults = defaultPublicationPaths(repositoryRoot);
  return {
    candidateDataPath: resolveAliasedPath(
      "CANONICAL_SNAPSHOT_JSONL",
      "INVENTORY_SNAPSHOT_DATA_PATH",
      defaults.candidateDataPath,
    ),
    candidateManifestPath: resolveAliasedPath(
      "CANONICAL_SNAPSHOT_MANIFEST",
      "INVENTORY_SNAPSHOT_MANIFEST_PATH",
      defaults.candidateManifestPath,
    ),
    candidateSearchIndexPath: resolve(
      process.env.INVENTORY_SEARCH_INDEX_PATH ?? defaults.candidateSearchIndexPath,
    ),
    candidateSearchIndexManifestPath: resolve(
      process.env.INVENTORY_SEARCH_INDEX_MANIFEST_PATH ??
        defaults.candidateSearchIndexManifestPath,
    ),
    releaseRoot: resolve(
      process.env.INVENTORY_SNAPSHOT_RELEASE_ROOT ?? defaults.releaseRoot,
    ),
  };
}

function sourceWithoutCollectorBlocker(sourceId: string): RefreshBlocker {
  return {
    blocker_id: `source-without-collector:${sourceId}`,
    code: "SOURCE_WITHOUT_COLLECTOR",
    scope: "SOURCE",
    source_id: sourceId,
    task_id: null,
    message: `registered source ${sourceId} has no automated collector for this refresh mode`,
    retry_state: "MANUAL_REQUIRED",
    manual_review_required: true,
  };
}

function stageFailureBlocker(result: RefreshTaskResult): RefreshBlocker {
  return {
    blocker_id: `post-stage-failed:${result.task_id}`,
    code: "POST_STAGE_FAILED",
    scope: "POST_STAGE",
    source_id: null,
    task_id: result.task_id,
    message: `post stage ${result.task_id} ended with ${result.status}`,
    retry_state: result.retry_exhausted ? "EXHAUSTED" : "MANUAL_REQUIRED",
    manual_review_required: true,
  };
}

function lkgBlocker(code: "LAST_KNOWN_GOOD_UNAVAILABLE" | "LAST_KNOWN_GOOD_INVALID"): RefreshBlocker {
  return {
    blocker_id: code.toLowerCase().replaceAll("_", "-"),
    code,
    scope: "SNAPSHOT",
    source_id: null,
    task_id: null,
    message: code === "LAST_KNOWN_GOOD_UNAVAILABLE"
      ? "refresh was held but no last-known-good snapshot is published"
      : "the preserved last-known-good snapshot failed verification",
    retry_state: "MANUAL_REQUIRED",
    manual_review_required: true,
  };
}

const mode = resolveInventoryRefreshMode(process.argv, process.env);
const startedAt = utcNow();
const runTimestamp = compactTimestamp();
const reportDirectory = resolve(repositoryRoot, "inventory/reports");
const reportPath = resolve(
  reportDirectory,
  `inventory-refresh-${mode.toLowerCase()}-${runTimestamp}.json`,
);
const latestPath = resolve(
  reportDirectory,
  `inventory-refresh-${mode.toLowerCase()}-latest.json`,
);
const manualReviewRunPath = resolve(
  reportDirectory,
  `inventory-refresh-${mode.toLowerCase()}-${runTimestamp}-manual-review.json`,
);
const manualReviewLatestPath = resolve(
  reportDirectory,
  `inventory-refresh-${mode.toLowerCase()}-manual-review-latest.json`,
);
const lockPath = resolve(reportDirectory, ".inventory-refresh.lock");
const refreshLock = acquireExclusiveFileLock(lockPath, {
  owner: { mode, started_at: startedAt },
});
let refreshLockReleased = false;
const releaseRefreshLock = (): void => {
  if (refreshLockReleased) return;
  refreshLock.release();
  refreshLockReleased = true;
};
const releaseRefreshLockOnExit = (): void => {
  try {
    releaseRefreshLock();
  } catch {
    // The process is already exiting; stale-lock recovery checks the owner PID.
  }
};
process.once("exit", releaseRefreshLockOnExit);
const publicationDefaults = defaultPublicationPaths(repositoryRoot);
const configuredReleaseRoot = resolve(
  process.env.INVENTORY_SNAPSHOT_RELEASE_ROOT ?? publicationDefaults.releaseRoot,
);
const currentPointerPath = resolve(configuredReleaseRoot, "current.json");
const pointerBefore: Utf8FileCheckpoint = captureUtf8FileCheckpoint(currentPointerPath);
const dryRun = process.env.INVENTORY_REFRESH_DRY_RUN === "1";

let plan: RefreshPlan = { mode, tasks: [], manual_review_source_ids: [] };
let taskResults: RefreshTaskResult[] = [];
let latestRuns: RefreshLedgerRun[] = [];
let postStages: RefreshTaskResult[] = [];
let blockers: RefreshBlocker[] = [];
let changeCount: number | null = null;
let publicationState: RefreshPublicationState = dryRun
  ? "DRY_RUN"
  : "SKIPPED_COLLECTION_FAILURE";
let lkgVerified: boolean | null = null;
let rollbackPerformed = false;
let redactedValues = collectRedactedValues(process.env);

function pointerMatchesBefore(): boolean {
  const current = captureUtf8FileCheckpoint(currentPointerPath);
  return current.exists === pointerBefore.exists && current.sha256 === pointerBefore.sha256;
}

function restoreLastKnownGoodPointer(): void {
  rollbackPerformed = restoreUtf8FileCheckpoint(currentPointerPath, pointerBefore) ||
    rollbackPerformed;
}

async function verifyPreservedLastKnownGood(): Promise<void> {
  restoreLastKnownGoodPointer();
  if (!pointerBefore.exists) {
    blockers.push(lkgBlocker("LAST_KNOWN_GOOD_UNAVAILABLE"));
    lkgVerified = false;
    return;
  }
  const verification = await runStage(
    mode,
    "verify-preserved-snapshot",
    "scripts/inventory/verify-canonical-metadata-snapshot.ts",
    7_200_000,
    redactedValues,
    { INVENTORY_VERIFY_PUBLISHED: "1" },
  );
  postStages.push(verification);
  lkgVerified = verification.status === "SUCCEEDED";
  if (!lkgVerified) blockers.push(lkgBlocker("LAST_KNOWN_GOOD_INVALID"));
}

try {
  const registryPath = resolve(repositoryRoot, "inventory/source-registry.json");
  const registry = (JSON.parse(readFileSync(registryPath, "utf8")) as RegistryRow[])
    .filter((source) => source.enabled !== false);
  if (registry.length === 0) throw new Error("source registry has no enabled sources");
  const selectedSourceIds = parseSelectedSourceIds(process.env.INVENTORY_REFRESH_SOURCES);
  plan = buildRefreshPlan({
    mode,
    registrySourceIds: registry.map((source) => source.source_id),
    tasks: inventoryRefreshTasks,
    selectedSourceIds,
  });
  redactedValues = collectRedactedValues(
    process.env,
    registry
      .map((source) => source.auth_env_var)
      .filter((name): name is string => name !== null),
  );
  blockers.push(...plan.manual_review_source_ids.map(sourceWithoutCollectorBlocker));
  const artifactPaths = refreshArtifactPaths();

  if (!dryRun) {
    taskResults = await executeRefreshPlan(plan, {
      cwd: repositoryRoot,
      environment: {
        INVENTORY_REFRESH_MODE: mode,
        DATA_GO_API_CONTRACT_DATABASE: defaultDatabasePath,
      },
      redactedValues,
    });
    if (taskResults.every((result) => result.status === "SUCCEEDED")) {
      latestRuns = latestRunsSince(
        defaultDatabasePath,
        plan.tasks.map((task) => task.source_id),
        startedAt,
        redactedValues,
      );
    }
    const gate = evaluateRefreshGate({
      plan,
      taskResults,
      ledgerRuns: latestRuns,
      lastKnownGoodAvailable: pointerBefore.exists,
    });
    publicationState = gate.publication_state;
    changeCount = gate.change_count;
    blockers.push(...gate.blockers);

    if (gate.action === "HOLD") {
      await verifyPreservedLastKnownGood();
      if (lkgVerified === false) publicationState = "HELD_OR_FAILED";
    } else if (gate.action === "VERIFY_LAST_KNOWN_GOOD") {
      await verifyPreservedLastKnownGood();
      publicationState = lkgVerified
        ? "UNCHANGED_LAST_KNOWN_GOOD"
        : "HELD_OR_FAILED";
    } else {
      const stages = inventoryRefreshPostStages;
      for (const stage of stages) {
        const stageEnvironment = {
          ...stage.environment,
          INVENTORY_SNAPSHOT_DATA_PATH: artifactPaths.candidateDataPath,
          INVENTORY_SNAPSHOT_MANIFEST_PATH: artifactPaths.candidateManifestPath,
          INVENTORY_SEARCH_INDEX_PATH: artifactPaths.candidateSearchIndexPath,
          INVENTORY_SEARCH_INDEX_MANIFEST_PATH:
            artifactPaths.candidateSearchIndexManifestPath,
          INVENTORY_SNAPSHOT_RELEASE_ROOT: artifactPaths.releaseRoot,
          INVENTORY_SOURCE_REGISTRY_PATH: registryPath,
          ...(stage.task_id === "export-canonical-snapshot"
            ? {
                INVENTORY_DB_PATH: defaultDatabasePath,
                CANONICAL_SNAPSHOT_JSONL: artifactPaths.candidateDataPath,
                CANONICAL_SNAPSHOT_MANIFEST: artifactPaths.candidateManifestPath,
              }
            : {}),
        };
        const result = await runStage(
          mode,
          stage.task_id,
          stage.script_path,
          stage.timeout_ms,
          redactedValues,
          stageEnvironment,
        );
        postStages.push(result);
        if (result.status !== "SUCCEEDED") {
          blockers.push(stageFailureBlocker(result));
          break;
        }
      }
      const published = postStages.length === stages.length &&
        postStages.every((stage) => stage.status === "SUCCEEDED");
      if (published) {
        const verification = await runStage(
          mode,
          inventoryPublishedVerificationStage.task_id,
          inventoryPublishedVerificationStage.script_path,
          inventoryPublishedVerificationStage.timeout_ms,
          redactedValues,
          {
            ...inventoryPublishedVerificationStage.environment,
            INVENTORY_SNAPSHOT_RELEASE_ROOT: artifactPaths.releaseRoot,
          },
        );
        postStages.push(verification);
        if (verification.status === "SUCCEEDED" && existsSync(currentPointerPath)) {
          publicationState = "PUBLISHED";
          lkgVerified = true;
        } else {
          if (verification.status !== "SUCCEEDED") {
            blockers.push(stageFailureBlocker(verification));
          } else {
            blockers.push({
              blocker_id: "refresh-internal-error:published-pointer-missing",
              code: "REFRESH_INTERNAL_ERROR",
              scope: "SNAPSHOT",
              source_id: null,
              task_id: verification.task_id,
              message: "published snapshot verification succeeded but current.json is missing",
              retry_state: "MANUAL_REQUIRED",
              manual_review_required: true,
            });
          }
          publicationState = "HELD_OR_FAILED";
          await verifyPreservedLastKnownGood();
        }
      } else {
        publicationState = "HELD_OR_FAILED";
        await verifyPreservedLastKnownGood();
      }
    }
  }
} catch (error) {
  const message = redactSensitiveText(
    error instanceof Error ? error.message : String(error),
    redactedValues,
  );
  blockers.push({
    blocker_id: "refresh-internal-error",
    code: "REFRESH_INTERNAL_ERROR",
    scope: "REFRESH_RUN",
    source_id: null,
    task_id: null,
    message,
    retry_state: "MANUAL_REQUIRED",
    manual_review_required: true,
  });
  publicationState = "HELD_OR_FAILED";
  if (!dryRun) {
    try {
      await verifyPreservedLastKnownGood();
    } catch (verificationError) {
      blockers.push({
        blocker_id: "refresh-internal-error:lkg-verification",
        code: "REFRESH_INTERNAL_ERROR",
        scope: "SNAPSHOT",
        source_id: null,
        task_id: "verify-preserved-snapshot",
        message: redactSensitiveText(
          verificationError instanceof Error
            ? verificationError.message
            : String(verificationError),
          redactedValues,
        ),
        retry_state: "MANUAL_REQUIRED",
        manual_review_required: true,
      });
      lkgVerified = false;
    }
  }
}

if (publicationState !== "PUBLISHED") {
  try {
    restoreLastKnownGoodPointer();
  } catch (rollbackError) {
    blockers.push({
      blocker_id: "refresh-internal-error:lkg-rollback",
      code: "REFRESH_INTERNAL_ERROR",
      scope: "SNAPSHOT",
      source_id: null,
      task_id: null,
      message: redactSensitiveText(
        rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        redactedValues,
      ),
      retry_state: "MANUAL_REQUIRED",
      manual_review_required: true,
    });
    publicationState = "HELD_OR_FAILED";
    lkgVerified = false;
  }
}

const finishedAt = utcNow();
const pointerAfter = captureUtf8FileCheckpoint(currentPointerPath);
const currentPointerUnchanged =
  pointerBefore.exists === pointerAfter.exists && pointerBefore.sha256 === pointerAfter.sha256;
if (publicationState !== "PUBLISHED" && !currentPointerUnchanged) {
  blockers.push({
    blocker_id: "refresh-internal-error:lkg-pointer-changed",
    code: "REFRESH_INTERNAL_ERROR",
    scope: "SNAPSHOT",
    source_id: null,
    task_id: null,
    message: "current snapshot pointer changed even though no snapshot was published",
    retry_state: "MANUAL_REQUIRED",
    manual_review_required: true,
  });
  publicationState = "HELD_OR_FAILED";
  lkgVerified = false;
}

const uniqueBlockers = [...new Map(
  blockers.map((blocker) => [blocker.blocker_id, blocker] as const),
).values()].sort((left, right) => left.blocker_id.localeCompare(right.blocker_id));
const manualReviewItems = uniqueBlockers.filter(
  (blocker) => blocker.manual_review_required,
);
const automaticFailures = taskResults.filter((result) => result.status !== "SUCCEEDED").length;
const overallStatus = dryRun
  ? "DRY_RUN"
  : publicationState === "PUBLISHED" || publicationState === "UNCHANGED_LAST_KNOWN_GOOD"
    ? manualReviewItems.length === 0 ? "COMPLETE" : "PARTIAL"
    : "FAILED";
const relativeReportPath = relative(repositoryRoot, reportPath).replaceAll("\\", "/");
const relativeManualReviewRunPath = relative(repositoryRoot, manualReviewRunPath)
  .replaceAll("\\", "/");
const relativeManualReviewLatestPath = relative(repositoryRoot, manualReviewLatestPath)
  .replaceAll("\\", "/");
const report = {
  report_version: "inventory-refresh-run-v2",
  report_path: relativeReportPath,
  mode,
  collection_strategy: mode === "FULL"
    ? "FULL_SOURCE_REENUMERATION"
    : "SOURCE_REENUMERATION_WITH_LEDGER_DIFF",
  dry_run: dryRun,
  overall_status: overallStatus,
  started_at: startedAt,
  finished_at: finishedAt,
  plan: {
    task_count: plan.tasks.length,
    task_source_ids: plan.tasks.map((task) => task.source_id),
    manual_review_source_count: plan.manual_review_source_ids.length,
    manual_review_source_ids: plan.manual_review_source_ids,
  },
  summary: {
    automatic_success_source_count:
      taskResults.filter((result) => result.status === "SUCCEEDED").length,
    automatic_failed_source_count: automaticFailures,
    ledger_complete_source_count:
      latestRuns.filter(
        (run) =>
          run.status === "COMPLETE" &&
          run.finished_at !== null &&
          run.fatal_error_count === 0,
      ).length,
    blocker_count: uniqueBlockers.length,
    manual_review_item_count: manualReviewItems.length,
    detected_change_count: changeCount,
  },
  collection_results: taskResults,
  ledger_runs: latestRuns,
  post_stages: postStages,
  blockers: uniqueBlockers,
  manual_review: {
    queue_path: relativeManualReviewRunPath,
    latest_queue_path: relativeManualReviewLatestPath,
    item_count: manualReviewItems.length,
  },
  publication: {
    state: publicationState,
    last_known_good_available_before: pointerBefore.exists,
    last_known_good_verified: lkgVerified,
    last_known_good_preserved:
      publicationState !== "PUBLISHED" && pointerBefore.exists && currentPointerUnchanged,
    current_pointer_unchanged: currentPointerUnchanged,
    current_pointer_sha256_before: pointerBefore.sha256,
    current_pointer_sha256_after: pointerAfter.sha256,
    rollback_performed: rollbackPerformed,
  },
};
const manualReviewQueue = {
  queue_version: "inventory-refresh-manual-review-v1",
  generated_at: finishedAt,
  mode,
  refresh_report_path: relativeReportPath,
  item_count: manualReviewItems.length,
  items: manualReviewItems,
};
const encoded = `${JSON.stringify(report, null, 2)}\n`;
const encodedManualReviewQueue = `${JSON.stringify(manualReviewQueue, null, 2)}\n`;
// Immutable run artifacts are created before either mutable latest pointer.
atomicWriteUtf8(manualReviewRunPath, encodedManualReviewQueue);
atomicWriteUtf8(reportPath, encoded);
atomicWriteUtf8(manualReviewLatestPath, encodedManualReviewQueue);
// Replace the latest report last so it acts as the commit pointer for the
// timestamped report and its matching manual-review queue.
atomicWriteUtf8(latestPath, encoded);
console.log(
  JSON.stringify(
    {
      ...report,
      report_path: relativeReportPath,
      manual_review_queue_path: relativeManualReviewRunPath,
      manual_review_latest_queue_path: relativeManualReviewLatestPath,
    },
    null,
    2,
  ),
);
if (publicationState === "HELD_OR_FAILED") process.exitCode = 2;
else if (
  publicationState === "SKIPPED_COLLECTION_FAILURE" ||
  publicationState === "SKIPPED_PARTIAL_OR_MISSING_RUN"
) {
  process.exitCode = 1;
} else if (overallStatus === "PARTIAL") {
  process.exitCode = 3;
}
releaseRefreshLock();
process.removeListener("exit", releaseRefreshLockOnExit);
