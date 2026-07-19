import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { openInventoryDatabase, repositoryRoot } from "./db.js";
import { projectLegalSafeSnapshot } from "./legal-safe-snapshot-lib.js";
import { readLegalRightsApprovalKeyring } from "./legal-rights-keyring-lib.js";

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `${name} is required and cannot be inferred or defaulted.`,
    );
  }
  return value;
}

function sourceCutoff(manifestPath: string): string {
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    cutoff_at?: unknown;
  };
  if (typeof parsed.cutoff_at !== "string" || parsed.cutoff_at.trim() === "") {
    throw new Error("canonical source manifest lacks cutoff_at");
  }
  return parsed.cutoff_at;
}

const inputJsonlPath = resolve(
  process.env.CANONICAL_SNAPSHOT_JSONL ??
    resolve(repositoryRoot, "inventory/exports/canonical-metadata-snapshot-v1.jsonl"),
);
const inputManifestPath = resolve(
  process.env.CANONICAL_SNAPSHOT_MANIFEST ??
    resolve(repositoryRoot, "inventory/exports/canonical-metadata-snapshot-v1.manifest.json"),
);
const databasePath = resolve(
  process.env.INVENTORY_DB_PATH ?? resolve(repositoryRoot, "inventory/census.sqlite3"),
);
const outputDirectory = resolve(
  process.env.LEGAL_SAFE_CANDIDATE_ROOT ??
    resolve(repositoryRoot, "inventory/legal-safe-candidate"),
);
const outputJsonlPath = resolve(
  process.env.LEGAL_SAFE_SNAPSHOT_JSONL ??
    resolve(outputDirectory, "legal-safe-metadata.jsonl"),
);
const outputManifestPath = resolve(
  process.env.LEGAL_SAFE_SNAPSHOT_MANIFEST ??
    resolve(outputDirectory, "legal-safe-metadata.manifest.json"),
);
const attestationPath = resolve(
  process.env.LEGAL_SAFE_SNAPSHOT_ATTESTATION ??
    resolve(outputDirectory, "legal-safe-metadata.attestation.json"),
);
const approvalKeyringPath = resolve(
  requiredEnvironment("KOREA_PUBLIC_DATA_RIGHTS_APPROVAL_KEYRING"),
);
const approvalTrust = readLegalRightsApprovalKeyring(approvalKeyringPath);

// Projection opens the database read-only. Run the fail-closed schema
// migration first so a legacy v1 authorization table can never bypass or
// crash the v2 automation-policy decision checks.
const migratedDatabase = openInventoryDatabase(databasePath);
migratedDatabase.close();

const result = await projectLegalSafeSnapshot({
  inputJsonlPath,
  inputManifestPath,
  databasePath,
  outputJsonlPath,
  outputManifestPath,
  attestationPath,
  legalContactUri: requiredEnvironment("KOREA_PUBLIC_DATA_LEGAL_CONTACT_URI"),
  cutoffAt:
    process.env.LEGAL_SAFE_CUTOFF_AT?.trim() || sourceCutoff(inputManifestPath),
  now: process.env.LEGAL_SAFE_EVALUATED_AT?.trim() || new Date().toISOString(),
  approvalTrust,
});

process.stdout.write(`${JSON.stringify({
  output_jsonl: outputJsonlPath,
  output_manifest: outputManifestPath,
  attestation_path: attestationPath,
  approval_keyring_sha256: approvalTrust.keyringSha256,
  ...result,
}, null, 2)}\n`);
