import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { repositoryRoot } from "./db.js";
import { exportLegalTakedownDenylist } from "./legal-takedown-denylist-lib.js";

function requiredBase64Key(name: string): Buffer {
  const encoded = process.env[name]?.trim();
  if (!encoded) throw new Error(`${name} is required`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded) || encoded.length % 4 !== 0) {
    throw new Error(`${name} must be canonical base64`);
  }
  const key = Buffer.from(encoded, "base64");
  if (key.toString("base64") !== encoded || key.byteLength < 32) {
    key.fill(0);
    throw new Error(`${name} must decode to at least 32 bytes`);
  }
  return key;
}

function safeSnapshotEvaluationTime(path: string): string {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as {
    evaluated_at?: unknown;
  };
  if (
    typeof parsed.evaluated_at !== "string" ||
    parsed.evaluated_at.trim() === ""
  ) {
    throw new Error("legal-safe snapshot manifest lacks evaluated_at");
  }
  return parsed.evaluated_at;
}

const candidateRoot = resolve(
  process.env.LEGAL_SAFE_CANDIDATE_ROOT ??
    resolve(repositoryRoot, "inventory/legal-safe-candidate"),
);
const safeManifestPath = resolve(
  process.env.LEGAL_SAFE_SNAPSHOT_MANIFEST ??
    resolve(candidateRoot, "legal-safe-metadata.manifest.json"),
);
const artifactPath = resolve(
  process.env.LEGAL_TAKEDOWN_DENYLIST_PATH ??
    resolve(candidateRoot, "legal-takedown-denylist.json"),
);
const manifestPath = resolve(
  process.env.LEGAL_TAKEDOWN_DENYLIST_MANIFEST_PATH ??
    resolve(candidateRoot, "legal-takedown-denylist.manifest.json"),
);
const databasePath = resolve(
  process.env.INVENTORY_DB_PATH ?? resolve(repositoryRoot, "inventory/census.sqlite3"),
);
const key = requiredBase64Key("KOREA_PUBLIC_DATA_TAKEDOWN_HMAC_KEY_BASE64");

try {
  const result = exportLegalTakedownDenylist({
    databasePath,
    artifactPath,
    manifestPath,
    cutoffAt:
      process.env.LEGAL_TAKEDOWN_EVALUATED_AT?.trim() ||
      safeSnapshotEvaluationTime(safeManifestPath),
    hmacKey: key,
  });
  process.stdout.write(`${JSON.stringify({
    artifact_path: artifactPath,
    manifest_path: manifestPath,
    manifest: result.manifest,
  }, null, 2)}\n`);
} finally {
  key.fill(0);
}
