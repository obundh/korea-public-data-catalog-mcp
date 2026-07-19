import { pathToFileURL } from "node:url";

import {
  executeRedtableLedgerCommand,
  type RedtableLedgerCommandConfig,
} from "./redtable-ledger-command-lib.js";

function requiredValue(argv: string[], index: number, option: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${option} requires a value`);
  }
  return value;
}

export function parseRedtableLedgerArguments(
  argv: string[],
): RedtableLedgerCommandConfig {
  const config: Partial<RedtableLedgerCommandConfig> = { mode: "DRY_RUN" };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--apply") {
      config.mode = "APPLY";
      continue;
    }
    if (argument === "--epoch-id") {
      config.epoch_id = requiredValue(argv, index, argument);
      index += 1;
      continue;
    }
    if (argument === "--run-group-id") {
      config.run_group_id = requiredValue(argv, index, argument);
      index += 1;
      continue;
    }
    if (argument === "--database") {
      config.database_path = requiredValue(argv, index, argument);
      index += 1;
      continue;
    }
    if (argument === "--artifact-root") {
      config.artifact_root = requiredValue(argv, index, argument);
      index += 1;
      continue;
    }
    if (argument === "--confirm") {
      config.confirmation = requiredValue(argv, index, argument);
      index += 1;
      continue;
    }
    throw new Error(`unknown Redtable ledger argument ${argument}`);
  }
  if (config.epoch_id === undefined || config.run_group_id === undefined) {
    throw new Error("--epoch-id and --run-group-id are required");
  }
  return config as RedtableLedgerCommandConfig;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const result = await executeRedtableLedgerCommand(
    parseRedtableLedgerArguments(argv),
  );
  const summary = {
    mode: result.mode,
    report_status: result.report_status,
    report_publishable: result.report_publishable,
    plan_sha256: result.plan.plan_sha256,
    all_sources_complete: result.plan.all_sources_complete,
    run_statuses: result.plan.runs.map((run) => ({
      run_id: run.run_id,
      source_id: run.source_id,
      status: run.status,
      artifact_count: run.artifacts.length,
      observation_count: run.observations.length,
      official_operation_observation_count: run.observations.filter(
        (observation) => observation.count_scope === "OFFICIAL_OPERATION",
      ).length,
      supporting_dataset_observation_count: run.observations.filter(
        (observation) => observation.count_scope === "SUPPORTING_DATASET",
      ).length,
    })),
    materialized_created_count: result.materialized_created_count,
    materialized_existing_count: result.materialized_existing_count,
    persisted: result.persisted,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (!result.report_publishable) process.exitCode = 1;
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(invokedPath).href
) {
  await main();
}
