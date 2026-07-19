import { resolve } from "node:path";

import { repositoryRoot } from "./db.js";
import { exportCanonicalMetadataSnapshot } from "./canonical-metadata-snapshot-lib.js";

const databasePath = resolve(
  process.env.INVENTORY_DB_PATH ?? resolve(repositoryRoot, "inventory/census.sqlite3"),
);
const outputJsonlPath = resolve(
  process.env.CANONICAL_SNAPSHOT_JSONL ??
    resolve(repositoryRoot, "inventory/exports/canonical-metadata-snapshot-v1.jsonl"),
);
const manifestPath = resolve(
  process.env.CANONICAL_SNAPSHOT_MANIFEST ??
    resolve(repositoryRoot, "inventory/exports/canonical-metadata-snapshot-v1.manifest.json"),
);

const manifest = await exportCanonicalMetadataSnapshot({
  databasePath,
  outputJsonlPath,
  manifestPath,
});

process.stdout.write(`${JSON.stringify({ output_jsonl: outputJsonlPath, manifest: manifestPath, ...manifest }, null, 2)}\n`);
