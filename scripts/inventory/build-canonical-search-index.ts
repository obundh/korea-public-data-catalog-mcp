import { resolve } from "node:path";

import {
  buildCanonicalSearchIndex,
  defaultSearchIndexPaths,
} from "./canonical-search-index-lib.js";
import { repositoryRoot } from "./db.js";

const defaults = defaultSearchIndexPaths(repositoryRoot);
const manifest = await buildCanonicalSearchIndex({
  canonicalJsonlPath: resolve(
    process.env.INVENTORY_SNAPSHOT_DATA_PATH ?? defaults.canonicalJsonlPath,
  ),
  canonicalManifestPath: resolve(
    process.env.INVENTORY_SNAPSHOT_MANIFEST_PATH ?? defaults.canonicalManifestPath,
  ),
  sourceRegistryPath: resolve(
    process.env.INVENTORY_SOURCE_REGISTRY_PATH ?? defaults.sourceRegistryPath,
  ),
  outputDatabasePath: resolve(
    process.env.INVENTORY_SEARCH_INDEX_PATH ?? defaults.outputDatabasePath,
  ),
  outputManifestPath: resolve(
    process.env.INVENTORY_SEARCH_INDEX_MANIFEST_PATH ?? defaults.outputManifestPath,
  ),
});

console.log(JSON.stringify(manifest, null, 2));
