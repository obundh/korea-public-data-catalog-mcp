import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { buildLegalSafeSearchIndex } from "./legal-safe-search-index-lib.js";
import {
  bindLegalSafeAttestationToTakedownDenylist,
  verifyLegalTakedownDenylist,
} from "./legal-takedown-denylist-lib.js";
import type { LegalSafeSnapshotAttestation } from "./legal-safe-snapshot-lib.js";
import { repositoryRoot } from "./db.js";

function candidate(name: string): string {
  return resolve(repositoryRoot, "inventory/legal-safe-candidate", name);
}

const safeJsonlPath = candidate("legal-safe-metadata.jsonl");
const safeManifestPath = candidate("legal-safe-metadata.manifest.json");
const safeAttestationPath = candidate("legal-safe-metadata.attestation.json");
const denylistArtifactPath = candidate("legal-takedown-denylist.json");
const denylistManifestPath = candidate("legal-takedown-denylist.manifest.json");
const denylist = verifyLegalTakedownDenylist({
  artifactPath: denylistArtifactPath,
  manifestPath: denylistManifestPath,
});
const attestation = JSON.parse(
  readFileSync(safeAttestationPath, "utf8"),
) as LegalSafeSnapshotAttestation;
const releaseBinding = bindLegalSafeAttestationToTakedownDenylist(
  attestation,
  denylist.manifest,
);
const result = await buildLegalSafeSearchIndex({
  safeJsonlPath,
  safeManifestPath,
  safeAttestationPath,
  takedownDenylistBindingSha256: releaseBinding.release_binding_sha256,
  outputDatabasePath: candidate("legal-safe-search.sqlite3"),
  outputManifestPath: candidate("legal-safe-search.manifest.json"),
});
process.stdout.write(`${JSON.stringify({
  command_version: "build-legal-safe-search-index-v1",
  status: "BUILT_NOT_PUBLISHED",
  record_count: result.record_count,
  sqlite_sha256: result.sqlite_sha256,
  legal_gate_binding_sha256: result.legal_gate_binding_sha256,
  takedown_denylist_binding_sha256: result.takedown_denylist_binding_sha256,
}, null, 2)}\n`);
