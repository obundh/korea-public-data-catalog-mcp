import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  executeCandidateTriageApply,
  parseOfficialSourceAdjudications,
} from "./apply-discovery-candidate-triage-lib.js";
import type { CandidateTriageReport } from "./discovery-candidate-triage-lib.js";
import { defaultDatabasePath, repositoryRoot, utcNow } from "./db.js";

function argumentValue(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a path`);
  }
  return resolve(repositoryRoot, value);
}

const apply = process.argv.includes("--apply");
const databasePath = argumentValue("--database", defaultDatabasePath);
const registryPath = argumentValue(
  "--registry",
  resolve(repositoryRoot, "inventory/source-registry.json"),
);
const reportPath = argumentValue(
  "--report",
  resolve(
    repositoryRoot,
    "inventory/reports/source-discovery-candidate-triage-dry-run.json",
  ),
);
const adjudicationPath = argumentValue(
  "--adjudications",
  resolve(
    repositoryRoot,
    "inventory/adjudications/discovery-candidate-official-sources-v1.json",
  ),
);
const receiptPath = argumentValue(
  "--receipt",
  resolve(
    repositoryRoot,
    "inventory/reports/source-discovery-candidate-triage-apply-receipt.json",
  ),
);
const report = JSON.parse(readFileSync(reportPath, "utf8")) as CandidateTriageReport;
const adjudications = parseOfficialSourceAdjudications(
  JSON.parse(readFileSync(adjudicationPath, "utf8")) as unknown,
);

// The database itself is read-only unless the operator supplies --apply.
const database = new DatabaseSync(databasePath, { readOnly: !apply });
try {
  const result = executeCandidateTriageApply({
    database,
    registryPath,
    receiptPath,
    report,
    adjudications,
    apply,
    appliedAt: utcNow(),
  });
  console.log(
    JSON.stringify(
      {
        ...result,
        apply_gate: apply ? "--apply supplied" : "dry-run; no mutation",
        database_path: relative(repositoryRoot, databasePath).replaceAll("\\", "/"),
        registry_path: relative(repositoryRoot, registryPath).replaceAll("\\", "/"),
        report_path: relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
        adjudication_path: relative(repositoryRoot, adjudicationPath).replaceAll(
          "\\",
          "/",
        ),
        receipt_path: apply
          ? relative(repositoryRoot, receiptPath).replaceAll("\\", "/")
          : null,
      },
      null,
      2,
    ),
  );
} finally {
  database.close();
}
