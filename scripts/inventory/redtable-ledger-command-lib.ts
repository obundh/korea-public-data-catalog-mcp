import { existsSync, unlinkSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import {
  collectRedtableStaticMetadataCapture,
  type RedtableCollectionCapture,
} from "./redtable-collector-lib.js";
import {
  createRedtableLedgerPlan,
  materializeRedtableLedgerArtifacts,
  persistRedtableLedgerPlan,
  type RedtableLedgerBatchPlan,
  type RedtableLedgerPersistResult,
  type RedtableUnpublishableDisposition,
} from "./redtable-ledger-lib.js";
import type { RedtablePortalContract } from "./redtable-static-contracts.js";

export interface RedtableLedgerCommandConfig {
  mode: "DRY_RUN" | "APPLY";
  epoch_id: string;
  run_group_id: string;
  database_path?: string;
  artifact_root?: string;
  confirmation?: string;
  unpublishable_disposition?: RedtableUnpublishableDisposition;
}

export interface RedtableLedgerCommandDependencies {
  collect: () => Promise<RedtableCollectionCapture>;
  openDatabase: (path: string) => DatabaseSync | Promise<DatabaseSync>;
  materialize: typeof materializeRedtableLedgerArtifacts;
  contracts?: readonly RedtablePortalContract[];
}

export interface RedtableLedgerCommandResult {
  mode: "DRY_RUN" | "APPLY";
  report_status: "COMPLETE" | "PARTIAL";
  report_publishable: boolean;
  plan: RedtableLedgerBatchPlan;
  materialized_created_count: number;
  materialized_existing_count: number;
  persisted: RedtableLedgerPersistResult | null;
}

const DEFAULT_DEPENDENCIES: RedtableLedgerCommandDependencies = {
  collect: () => collectRedtableStaticMetadataCapture(),
  openDatabase: async (path) =>
    (await import("./db.js")).openInventoryDatabase(path),
  materialize: materializeRedtableLedgerArtifacts,
};

function validateApplyBoundary(config: RedtableLedgerCommandConfig): void {
  if (config.mode !== "APPLY") return;
  if (
    config.confirmation !== "APPLY_REDTABLE_LEDGER" ||
    config.database_path === undefined ||
    config.database_path.trim() === "" ||
    config.artifact_root === undefined ||
    config.artifact_root.trim() === ""
  ) {
    throw new Error(
      "Redtable APPLY requires --confirm APPLY_REDTABLE_LEDGER, --database, and --artifact-root",
    );
  }
}

export async function executeRedtableLedgerCommand(
  config: RedtableLedgerCommandConfig,
  dependencies: RedtableLedgerCommandDependencies = DEFAULT_DEPENDENCIES,
): Promise<RedtableLedgerCommandResult> {
  validateApplyBoundary(config);
  const capture = await dependencies.collect();
  const plan = createRedtableLedgerPlan({
    capture,
    epoch_id: config.epoch_id,
    run_group_id: config.run_group_id,
    unpublishable_disposition: config.unpublishable_disposition,
    contracts: dependencies.contracts,
  });
  if (config.mode === "DRY_RUN") {
    return {
      mode: "DRY_RUN",
      report_status: capture.report.status,
      report_publishable: capture.report.publishable,
      plan,
      materialized_created_count: 0,
      materialized_existing_count: 0,
      persisted: null,
    };
  }

  // validateApplyBoundary established these exact values before collection.
  const artifactRoot = config.artifact_root!;
  const databasePath = config.database_path!;
  const database = await dependencies.openDatabase(databasePath);
  let materialized:
    | { created_paths: string[]; existing_paths: string[] }
    | undefined;
  let persisted: RedtableLedgerPersistResult;
  try {
    materialized = dependencies.materialize(artifactRoot, plan, capture);
    persisted = persistRedtableLedgerPlan(database, plan, {
      contracts: dependencies.contracts,
    });
  } catch (error) {
    for (const path of [...(materialized?.created_paths ?? [])].reverse()) {
      if (existsSync(path)) unlinkSync(path);
    }
    throw error;
  } finally {
    database.close();
  }
  return {
    mode: "APPLY",
    report_status: capture.report.status,
    report_publishable: capture.report.publishable,
    plan,
    materialized_created_count: materialized.created_paths.length,
    materialized_existing_count: materialized.existing_paths.length,
    persisted,
  };
}
