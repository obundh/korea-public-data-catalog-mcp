import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { openInventoryDatabase, repositoryRoot, utcNow } from "./db.js";

interface SourceSeed {
  source_id: string;
  name: string;
  official_owner: string;
  base_url: string;
  authority_level: "OWNER" | "NATIONAL_CATALOG" | "AGGREGATOR";
  collector_type:
    | "MANIFEST"
    | "PAGE"
    | "CURSOR"
    | "TREE"
    | "DELTA"
    | "SITEMAP"
    | "MANUAL_REVIEW";
  enumeration_url: string | null;
  auth_env_var: string | null;
  review_state:
    | "CANDIDATE"
    | "OFFICIAL_URL_VERIFIED"
    | "ENUMERATION_VERIFIED"
    | "CONVERGED"
    | "REJECTED";
  enabled: boolean;
  discovered_from: string;
  notes: string;
}

const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const cutoffAt = process.env.CENSUS_CUTOFF_AT ?? "2026-07-18T23:59:59+09:00";
const sourceRegistryPath = resolve(
  repositoryRoot,
  "inventory/source-registry.json",
);
const sources = JSON.parse(
  readFileSync(sourceRegistryPath, "utf8"),
) as SourceSeed[];
const database = openInventoryDatabase();
const now = utcNow();

database.exec("BEGIN IMMEDIATE");
try {
  database
    .prepare(
      `INSERT INTO census_epoch (
        epoch_id, cutoff_at, scope_policy_version, state, created_at
      ) VALUES (?, ?, ?, 'OPEN', ?)
      ON CONFLICT(epoch_id) DO NOTHING`,
    )
    .run(epochId, cutoffAt, "census-scope-v1", now);

  const upsertSource = database.prepare(
    `INSERT INTO source_registry (
      source_id, name, official_owner, base_url, authority_level,
      collector_type, enumeration_url, auth_env_var, review_state,
      enabled, discovered_from, notes, last_checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_id) DO UPDATE SET
      name = excluded.name,
      official_owner = excluded.official_owner,
      base_url = excluded.base_url,
      authority_level = excluded.authority_level,
      collector_type = excluded.collector_type,
      enumeration_url = excluded.enumeration_url,
      auth_env_var = excluded.auth_env_var,
      review_state = CASE
        WHEN source_registry.review_state = 'REJECTED'
          THEN source_registry.review_state
        WHEN source_registry.review_state = 'CONVERGED'
          THEN source_registry.review_state
        WHEN source_registry.review_state = 'ENUMERATION_VERIFIED'
         AND excluded.review_state IN ('CANDIDATE', 'OFFICIAL_URL_VERIFIED')
          THEN source_registry.review_state
        WHEN source_registry.review_state = 'OFFICIAL_URL_VERIFIED'
         AND excluded.review_state = 'CANDIDATE'
          THEN source_registry.review_state
        ELSE excluded.review_state
      END,
      enabled = excluded.enabled,
      discovered_from = excluded.discovered_from,
      notes = excluded.notes`,
  );

  for (const source of sources) {
    upsertSource.run(
      source.source_id,
      source.name,
      source.official_owner,
      source.base_url,
      source.authority_level,
      source.collector_type,
      source.enumeration_url,
      source.auth_env_var,
      source.review_state,
      source.enabled ? 1 : 0,
      source.discovered_from,
      source.notes,
      source.review_state === "CANDIDATE" ? null : now,
    );
  }

  database.exec("COMMIT");
} catch (error) {
  database.exec("ROLLBACK");
  throw error;
}

const sourceCounts = database
  .prepare(
    `SELECT review_state, COUNT(*) AS count
     FROM source_registry
     GROUP BY review_state
     ORDER BY review_state`,
  )
  .all();

console.log(
  JSON.stringify(
    {
      epoch_id: epochId,
      cutoff_at: cutoffAt,
      registered_sources: sources.length,
      source_counts: sourceCounts,
      database: "inventory/census.sqlite3",
    },
    null,
    2,
  ),
);

database.close();
