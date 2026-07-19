import { resolve } from "node:path";

import {
  defaultPublicationPaths,
  publishCanonicalSnapshot,
} from "./canonical-snapshot-publication-lib.js";
import { repositoryRoot } from "./db.js";

function ratioEnvironment(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be a number between 0 and 1`);
  }
  return value;
}

const defaults = defaultPublicationPaths(repositoryRoot);
const result = await publishCanonicalSnapshot({
  candidateDataPath: resolve(
    process.env.INVENTORY_SNAPSHOT_DATA_PATH ?? defaults.candidateDataPath,
  ),
  candidateManifestPath: resolve(
    process.env.INVENTORY_SNAPSHOT_MANIFEST_PATH ?? defaults.candidateManifestPath,
  ),
  candidateSearchIndexPath: resolve(
    process.env.INVENTORY_SEARCH_INDEX_PATH ?? defaults.candidateSearchIndexPath,
  ),
  candidateSearchIndexManifestPath: resolve(
    process.env.INVENTORY_SEARCH_INDEX_MANIFEST_PATH ??
      defaults.candidateSearchIndexManifestPath,
  ),
  releaseRoot: resolve(
    process.env.INVENTORY_SNAPSHOT_RELEASE_ROOT ?? defaults.releaseRoot,
  ),
  maximumDeletionRatio: ratioEnvironment(
    "INVENTORY_MAXIMUM_DELETION_RATIO",
    0.2,
  ),
  maximumTotalChangeRatio: ratioEnvironment(
    "INVENTORY_MAXIMUM_TOTAL_CHANGE_RATIO",
    0.5,
  ),
  approveDrift: process.env.INVENTORY_APPROVE_DRIFT === "1",
});

console.log(JSON.stringify(result, null, 2));
if (result.status === "HELD_FOR_REVIEW") process.exitCode = 2;
