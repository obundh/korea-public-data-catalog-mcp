import type { DataGoConvergenceVerdict } from "./verify-data-go-api-contract-convergence.js";

export const DATA_GO_API_CONTRACT_SOURCE_ID = "data-go-kr-api-contracts";

export type SourceConvergenceDecisionBasis =
  | "DATABASE_ZERO_DELTA"
  | "IMMUTABLE_FULL_RUN_ARTIFACT_VERDICT";

export interface SourceConvergenceDecision {
  passed: boolean;
  decision_basis: SourceConvergenceDecisionBasis;
  reasons: string[];
  selected_run_ids: string[];
  immutable_verdict: {
    requested_epoch_id: string;
    selected_runs_match_requested_epoch: boolean;
    verifier: DataGoConvergenceVerdict;
  } | null;
}

interface DecideSourceConvergenceOptions {
  sourceId: string;
  epochId: string;
  genericPassed: boolean;
  genericReasons?: readonly string[];
  genericRunIds?: readonly string[];
  dataGoVerdict: DataGoConvergenceVerdict;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Keeps the legacy database heuristic for every source except the data.go.kr
 * API-contract inventory. That source has a stricter verifier which requires
 * post-COMMIT finalization receipts and stream-validates every sealed run
 * artifact, so its result must never be weakened by mutable crawl_run counters.
 */
export function decideSourceConvergence(
  options: DecideSourceConvergenceOptions,
): SourceConvergenceDecision {
  if (options.sourceId !== DATA_GO_API_CONTRACT_SOURCE_ID) {
    return {
      passed: options.genericPassed,
      decision_basis: "DATABASE_ZERO_DELTA",
      reasons: [...(options.genericReasons ?? [])],
      selected_run_ids: [...(options.genericRunIds ?? [])],
      immutable_verdict: null,
    };
  }

  const selectedRunsMatchRequestedEpoch =
    options.dataGoVerdict.selected_runs.length === 2 &&
    options.dataGoVerdict.selected_runs.every(
      (run) => run.epoch_id === options.epochId,
    );
  const passed =
    options.dataGoVerdict.verdict === "CONVERGED" &&
    options.dataGoVerdict.exit_code === 0 &&
    selectedRunsMatchRequestedEpoch;
  const reasons = passed
    ? []
    : unique([
        ...(options.dataGoVerdict.verdict === "CONVERGED"
          ? []
          : [`IMMUTABLE_VERDICT_${options.dataGoVerdict.verdict}`]),
        ...(selectedRunsMatchRequestedEpoch
          ? []
          : ["IMMUTABLE_SELECTED_RUN_EPOCH_MISMATCH"]),
        ...options.dataGoVerdict.reasons,
      ]);

  return {
    passed,
    decision_basis: "IMMUTABLE_FULL_RUN_ARTIFACT_VERDICT",
    reasons,
    selected_run_ids: options.dataGoVerdict.selected_runs.map(
      (run) => run.run_id,
    ),
    immutable_verdict: {
      requested_epoch_id: options.epochId,
      selected_runs_match_requested_epoch: selectedRunsMatchRequestedEpoch,
      verifier: options.dataGoVerdict,
    },
  };
}
