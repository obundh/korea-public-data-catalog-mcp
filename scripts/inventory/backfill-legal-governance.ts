import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  applyRawArtifactGovernanceBackfill,
  planRawArtifactGovernanceBackfill,
} from "./legal-governance-lib.js";
import {
  defaultDatabasePath,
  openInventoryDatabase,
} from "./db.js";

const apply = process.argv.includes("--apply");
const databaseArgument = process.argv.find((argument) => argument.startsWith("--database="));
const databasePath = resolve(databaseArgument?.slice("--database=".length) || defaultDatabasePath);
const database = apply
  ? openInventoryDatabase(databasePath)
  : new DatabaseSync(databasePath, { readOnly: true });

try {
  const plan = planRawArtifactGovernanceBackfill(database);
  const result = apply
    ? applyRawArtifactGovernanceBackfill(database)
    : { before: plan, inserted_count: 0, after: plan };
  console.log(JSON.stringify({
    command_version: "legal-governance-backfill-v1",
    mode: apply ? "APPLY" : "DRY_RUN",
    database_path: databasePath,
    ...result,
  }, null, 2));
} finally {
  database.close();
}
