import { resolve } from "node:path";

import {
  defaultPublicationPaths,
  verifyCanonicalSnapshot,
  verifyCurrentSnapshot,
} from "./canonical-snapshot-publication-lib.js";
import { repositoryRoot } from "./db.js";

const defaults = defaultPublicationPaths(repositoryRoot);
const mode = process.env.INVENTORY_VERIFY_PUBLISHED === "1" ? "PUBLISHED" : "CANDIDATE";
const result =
  mode === "PUBLISHED"
    ? await verifyCurrentSnapshot(
        resolve(process.env.INVENTORY_SNAPSHOT_RELEASE_ROOT ?? defaults.releaseRoot),
      )
    : await verifyCanonicalSnapshot(
        resolve(process.env.INVENTORY_SNAPSHOT_DATA_PATH ?? defaults.candidateDataPath),
        resolve(
          process.env.INVENTORY_SNAPSHOT_MANIFEST_PATH ?? defaults.candidateManifestPath,
        ),
      );

console.log(JSON.stringify({ mode, verified: true, result }, null, 2));
