import { resolve } from "node:path";

import { repositoryRoot } from "./db.js";
import { verifyLegalSafeSignedRelease } from "./legal-safe-signed-release-lib.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const minimumSequence = Number(
  required("KOREA_PUBLIC_DATA_LEGAL_RELEASE_MIN_SEQUENCE"),
);
if (!Number.isSafeInteger(minimumSequence) || minimumSequence <= 0) {
  throw new Error("KOREA_PUBLIC_DATA_LEGAL_RELEASE_MIN_SEQUENCE must be positive");
}
const verified = await verifyLegalSafeSignedRelease({
  releaseRoot: resolve(
    process.env.KOREA_PUBLIC_DATA_LEGAL_RELEASE_ROOT?.trim() ||
      resolve(repositoryRoot, "inventory/legal-releases"),
  ),
  trustedPublicKeys: JSON.parse(
    required("KOREA_PUBLIC_DATA_LEGAL_RELEASE_TRUSTED_KEYS_JSON"),
  ) as Record<string, string>,
  minimumSequence,
});
process.stdout.write(`${JSON.stringify({
  command_version: "verify-legal-safe-signed-release-v1",
  status: "VERIFIED",
  release_id: verified.release.release_id,
  release_sequence: verified.release.release_sequence,
  record_count: verified.release.record_count,
  published_at: verified.release.published_at,
  legal_policy_version: verified.release.legal_policy_version,
  legal_state_sha256: verified.release.legal_state_sha256,
  takedown_release_binding_sha256: verified.release.takedown_release_binding_sha256,
}, null, 2)}\n`);
