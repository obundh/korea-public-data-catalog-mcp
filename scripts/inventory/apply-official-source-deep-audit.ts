import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  executeOfficialSourceDeepAudit,
  parseOfficialSourceDeepAuditAdjudications,
} from "./apply-official-source-deep-audit-lib.js";
import { defaultDatabasePath, repositoryRoot, utcNow } from "./db.js";
import { parseDiscoveryPass } from "./source-universe-lib.js";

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
const passPath = argumentValue(
  "--pass",
  resolve(
    repositoryRoot,
    "inventory/discovery/passes/official-source-deep-audit-20260719-pass1.json",
  ),
);
const adjudicationPath = argumentValue(
  "--adjudications",
  resolve(
    repositoryRoot,
    "inventory/adjudications/official-source-deep-audit-20260719-pass1.json",
  ),
);
const receiptPath = argumentValue(
  "--receipt",
  resolve(
    repositoryRoot,
    "inventory/reports/official-source-deep-audit-apply-receipt.json",
  ),
);
const passText = readFileSync(passPath, "utf8");
const pass = parseDiscoveryPass(JSON.parse(passText) as unknown);
const adjudications = parseOfficialSourceDeepAuditAdjudications(
  JSON.parse(readFileSync(adjudicationPath, "utf8")) as unknown,
);

// Production inventory is read-only unless the operator explicitly supplies
// --apply.  Dry-run is the default and does not create even a receipt file.
const database = new DatabaseSync(databasePath, { readOnly: !apply });
try {
  const result = executeOfficialSourceDeepAudit({
    database,
    registryPath,
    receiptPath,
    pass,
    passText,
    adjudications,
    apply,
    appliedAt: utcNow(),
  });
  console.log(
    JSON.stringify(
      {
        ...result,
        apply_gate: apply ? "--apply supplied" : "dry-run; no mutation",
        database_path: relative(repositoryRoot, databasePath).replaceAll(
          "\\",
          "/",
        ),
        registry_path: relative(repositoryRoot, registryPath).replaceAll(
          "\\",
          "/",
        ),
        pass_path: relative(repositoryRoot, passPath).replaceAll("\\", "/"),
        adjudication_path: relative(
          repositoryRoot,
          adjudicationPath,
        ).replaceAll("\\", "/"),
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
