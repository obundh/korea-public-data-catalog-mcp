import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  getSourceManifest,
  listSourceIds,
} from "../../src/source-mcp/manifest.js";
import {
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

const TERMINAL_CHECKLIST_STATUSES = new Set([
  "RELEASED",
  "PERIODICALLY_VERIFIED",
  "EXACT_ALIAS_COVERED",
  "NON_DATA_RECORD_CONFIRMED",
  "WITHDRAWN_CONFIRMED",
]);

interface EpochRow {
  epoch_id: string;
  cutoff_at: string;
  state: string;
}

interface RegistryRow {
  source_id: string;
  name: string;
  official_owner: string;
  base_url: string;
  authority_level: string;
  collector_type: string;
  enumeration_url: string | null;
  auth_env_var: string | null;
  review_state: string;
  enabled: number;
}

interface DiscoveryCandidateRow {
  candidate_id: string;
  name: string;
  url: string;
  discovered_from: string;
  status: string;
  reason: string;
  first_seen_at: string;
  last_reviewed_at: string | null;
}

interface CountRow {
  source_id: string;
  key: string;
  count: number;
}

interface LatestRunRow {
  source_id: string;
  run_id: string;
  mode: string;
  status: string;
  collector_version: string;
  parser_version: string;
  started_at: string;
  finished_at: string | null;
  unique_count: number;
  new_count: number;
  changed_count: number;
  missing_count: number;
  fatal_error_count: number;
}

function groupedCounts(rows: readonly CountRow[]): Map<string, Record<string, number>> {
  const grouped = new Map<string, Record<string, number>>();
  for (const row of rows) {
    const counts = grouped.get(row.source_id) ?? {};
    counts[row.key] = row.count;
    grouped.set(row.source_id, counts);
  }
  return grouped;
}

const database = openInventoryDatabase();
try {
  const epoch = database
    .prepare(
      `SELECT epoch_id, cutoff_at, state
       FROM census_epoch
       WHERE state IN ('OPEN', 'CONVERGING')
       ORDER BY created_at DESC, epoch_id DESC
       LIMIT 1`,
    )
    .get() as unknown as EpochRow | undefined;
  if (!epoch) throw new Error("No open or converging census epoch exists");

  const registryRows = database
    .prepare(
      `SELECT source_id, name, official_owner, base_url, authority_level,
              collector_type, enumeration_url, auth_env_var, review_state, enabled
       FROM source_registry
       ORDER BY source_id`,
    )
    .all() as unknown as RegistryRow[];
  const registryIds = new Set(registryRows.map((row) => row.source_id));
  const runtimeSourceIds = listSourceIds();
  const orphanRuntimeSources = runtimeSourceIds.filter(
    (sourceId) => !registryIds.has(sourceId),
  );
  if (orphanRuntimeSources.length > 0) {
    throw new Error(
      `Source MCP manifests are absent from source_registry: ${orphanRuntimeSources.join(", ")}`,
    );
  }
  const openDiscoveryCandidates = database
    .prepare(
      `SELECT candidate_id, name, url, discovered_from, status, reason,
              first_seen_at, last_reviewed_at
       FROM source_discovery_candidate
       WHERE status IN ('NEW', 'VERIFYING')
       ORDER BY candidate_id`,
    )
    .all() as unknown as DiscoveryCandidateRow[];

  const observationCounts = groupedCounts(
    database
      .prepare(
        `SELECT source_id, record_type AS key, COUNT(*) AS count
         FROM source_observation
         WHERE active_in_source = 1
         GROUP BY source_id, record_type
         ORDER BY source_id, record_type`,
      )
      .all() as unknown as CountRow[],
  );
  const checklistCounts = groupedCounts(
    database
      .prepare(
        `SELECT o.source_id, c.status AS key, COUNT(*) AS count
         FROM source_observation o
         JOIN mcp_checklist c ON c.observation_id = o.observation_id
         WHERE o.active_in_source = 1
         GROUP BY o.source_id, c.status
         ORDER BY o.source_id, c.status`,
      )
      .all() as unknown as CountRow[],
  );
  const latestRuns = new Map(
    (
      database
        .prepare(
          `WITH ranked AS (
             SELECT source_id, run_id, mode, status, collector_version,
                    parser_version, started_at, finished_at, unique_count,
                    new_count, changed_count, missing_count, fatal_error_count,
                    ROW_NUMBER() OVER (
                      PARTITION BY source_id
                      ORDER BY started_at DESC, run_id DESC
                    ) AS position
             FROM crawl_run
             WHERE epoch_id = ?
           )
           SELECT source_id, run_id, mode, status, collector_version,
                  parser_version, started_at, finished_at, unique_count,
                  new_count, changed_count, missing_count, fatal_error_count
           FROM ranked WHERE position = 1`,
        )
        .all(epoch.epoch_id) as unknown as LatestRunRow[]
    ).map((row) => [row.source_id, row] as const),
  );

  const sources = registryRows.map((row) => {
    const recordTypeCounts = observationCounts.get(row.source_id) ?? {};
    const perChecklist = checklistCounts.get(row.source_id) ?? {};
    const activeObservationCount = Object.values(recordTypeCounts).reduce(
      (sum, count) => sum + count,
      0,
    );
    const terminalChecklistCount = Object.entries(perChecklist).reduce(
      (sum, [status, count]) =>
        sum + (TERMINAL_CHECKLIST_STATUSES.has(status) ? count : 0),
      0,
    );
    const runtimeRegistered = runtimeSourceIds.includes(row.source_id);
    const manifest = runtimeRegistered ? getSourceManifest(row.source_id) : null;
    const credentialEnvVars = manifest
      ? [...new Set(manifest.credentials.map((credential) => credential.envVar))].sort()
      : [];
    const registryAuthMatchesManifest = manifest
      ? credentialEnvVars.length === 0
        ? null
        : row.auth_env_var !== null &&
          credentialEnvVars.includes(row.auth_env_var)
      : null;
    if (registryAuthMatchesManifest === false) {
      throw new Error(
        `Credential environment mismatch for ${row.source_id}: registry=${row.auth_env_var ?? "null"}, manifest=${credentialEnvVars.join(",") || "none"}`,
      );
    }

    let implementationStage: string;
    if (runtimeRegistered) implementationStage = "RUNTIME_MANIFEST_REGISTERED";
    else if (row.review_state === "CANDIDATE") implementationStage = "DISCOVERY_REVIEW_PENDING";
    else if (!row.enumeration_url) implementationStage = "ENUMERATION_ROUTE_PENDING";
    else if (row.review_state !== "CONVERGED") implementationStage = "CENSUS_CONVERGENCE_PENDING";
    else implementationStage = "SOURCE_MCP_MANIFEST_PENDING";

    return {
      source_id: row.source_id,
      name: row.name,
      official_owner: row.official_owner,
      base_url: row.base_url,
      authority_level: row.authority_level,
      collector_type: row.collector_type,
      enumeration_url: row.enumeration_url,
      auth_env_var: row.auth_env_var,
      review_state: row.review_state,
      enabled: row.enabled === 1,
      latest_epoch_run: latestRuns.get(row.source_id) ?? null,
      inventory: {
        active_observation_count: activeObservationCount,
        record_type_counts: recordTypeCounts,
        checklist_status_counts: perChecklist,
        terminal_checklist_count: terminalChecklistCount,
        unresolved_checklist_count:
          activeObservationCount - terminalChecklistCount,
      },
      source_mcp: {
        implementation_stage: implementationStage,
        runtime_manifest_registered: runtimeRegistered,
        manifest_version: manifest?.manifestVersion ?? null,
        manifest_status: manifest?.status ?? null,
        operation_ids:
          manifest?.operations.map((operation) => operation.id).sort() ?? [],
        credential_env_vars: credentialEnvVars,
        registry_auth_matches_manifest: registryAuthMatchesManifest,
      },
    };
  });

  if (sources.length !== registryRows.length) {
    throw new Error("Backlog export omitted one or more registry sources");
  }
  const runtimeManifestCount = sources.filter(
    (source) => source.source_mcp.runtime_manifest_registered,
  ).length;
  const output = {
    report_version: "source-mcp-backlog-v1",
    generated_at: utcNow(),
    epoch,
    summary: {
      registered_sources: registryRows.length,
      enabled_registry_sources: registryRows.filter((row) => row.enabled === 1)
        .length,
      emitted_sources: sources.length,
      converged_sources: sources.filter(
        (source) => source.review_state === "CONVERGED",
      ).length,
      runtime_manifests_registered: runtimeManifestCount,
      runtime_manifests_missing: sources.length - runtimeManifestCount,
      sources_without_enumeration_url: sources.filter(
        (source) => source.enumeration_url === null,
      ).length,
      sources_without_latest_epoch_run: sources.filter(
        (source) => source.latest_epoch_run === null,
      ).length,
      unresolved_checklist_items: sources.reduce(
        (sum, source) => sum + source.inventory.unresolved_checklist_count,
        0,
      ),
      open_discovery_candidates: openDiscoveryCandidates.length,
    },
    invariants: {
      every_registered_source_emitted: sources.length === registryRows.length,
      every_open_discovery_candidate_emitted:
        openDiscoveryCandidates.length ===
        openDiscoveryCandidates.filter((candidate) =>
          ["NEW", "VERIFYING"].includes(candidate.status),
        ).length,
      every_runtime_manifest_is_registered: orphanRuntimeSources.length === 0,
      registry_auth_and_manifest_credentials_match: sources.every(
        (source) =>
          source.source_mcp.registry_auth_matches_manifest === null ||
          source.source_mcp.registry_auth_matches_manifest === true,
      ),
    },
    sources,
    open_discovery_candidates: openDiscoveryCandidates,
  };

  const outputDirectory = resolve(repositoryRoot, "inventory/exports");
  const outputPath = resolve(outputDirectory, "source-mcp-backlog.json");
  mkdirSync(outputDirectory, { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(
    JSON.stringify(
      {
        ...output.summary,
        output_path: relative(repositoryRoot, outputPath).replaceAll("\\", "/"),
      },
      null,
      2,
    ),
  );
} finally {
  database.close();
}
