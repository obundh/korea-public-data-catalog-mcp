import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { repositoryRoot } from "./db.js";
import { readLegalRightsApprovalKeyring } from "./legal-rights-keyring-lib.js";
import { publishLegalSafeSignedRelease } from "./legal-safe-signed-release-lib.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function candidate(name: string): string {
  return resolve(repositoryRoot, "inventory/legal-safe-candidate", name);
}

const privateKeyPath = resolve(required("KOREA_PUBLIC_DATA_LEGAL_RELEASE_PRIVATE_KEY_PATH"));
const approvalTrust = readLegalRightsApprovalKeyring(
  resolve(required("KOREA_PUBLIC_DATA_RIGHTS_APPROVAL_KEYRING")),
);
const trustedPublicKeys = JSON.parse(
  required("KOREA_PUBLIC_DATA_LEGAL_RELEASE_TRUSTED_KEYS_JSON"),
) as Record<string, string>;
const releaseSequence = Number(required("KOREA_PUBLIC_DATA_LEGAL_RELEASE_SEQUENCE"));
if (!Number.isSafeInteger(releaseSequence) || releaseSequence <= 0) {
  throw new Error("KOREA_PUBLIC_DATA_LEGAL_RELEASE_SEQUENCE must be a positive safe integer");
}
const result = await publishLegalSafeSignedRelease({
  safeJsonlPath: candidate("legal-safe-metadata.jsonl"),
  safeManifestPath: candidate("legal-safe-metadata.manifest.json"),
  safeAttestationPath: candidate("legal-safe-metadata.attestation.json"),
  searchIndexPath: candidate("legal-safe-search.sqlite3"),
  searchIndexManifestPath: candidate("legal-safe-search.manifest.json"),
  denylistArtifactPath: candidate("legal-takedown-denylist.json"),
  denylistManifestPath: candidate("legal-takedown-denylist.manifest.json"),
  releaseRoot: resolve(
    process.env.KOREA_PUBLIC_DATA_LEGAL_RELEASE_ROOT?.trim() ||
      resolve(repositoryRoot, "inventory/legal-releases"),
  ),
  releaseSequence,
  keyId: required("KOREA_PUBLIC_DATA_LEGAL_RELEASE_KEY_ID"),
  privateKeyPem: readFileSync(privateKeyPath, "utf8"),
  trustedPublicKeys,
  approvalTrust,
  ...(process.env.KOREA_PUBLIC_DATA_LEGAL_RELEASE_PUBLISHED_AT?.trim()
    ? { publishedAt: process.env.KOREA_PUBLIC_DATA_LEGAL_RELEASE_PUBLISHED_AT.trim() }
    : {}),
});
process.stdout.write(`${JSON.stringify({
  command_version: "publish-legal-safe-signed-release-v1",
  status: "PUBLISHED",
  release_id: result.release.release_id,
  release_sequence: result.release.release_sequence,
  record_count: result.release.record_count,
  published_at: result.release.published_at,
  legal_policy_version: result.release.legal_policy_version,
  legal_state_sha256: result.release.legal_state_sha256,
  takedown_release_binding_sha256: result.release.takedown_release_binding_sha256,
}, null, 2)}\n`);
