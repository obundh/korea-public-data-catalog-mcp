import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

interface ProviderCountRow {
  provider_code: string;
  provider_name: string;
  record_count: number;
  file_count: number;
  api_count: number;
  standard_count: number;
}

interface ExternalTargetAudit {
  provider_code: string;
  status: "OK" | "UPSTREAM_INVALID" | "FAILED";
  target_url: string | null;
}

interface ExternalTargetManifest {
  version: "data-go-external-file-target-manifest-v1";
  monthly_list_run_id: string;
  intentionally_limited: boolean;
  audits: ExternalTargetAudit[];
}

const epochId = process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18";
const manifestArgument = process.argv[2] ?? null;
const generatedAt = utcNow();
const database = openInventoryDatabase();

try {
  const latestRun = database
    .prepare(
      `SELECT run_id, status, mode
       FROM crawl_run
       WHERE epoch_id = ? AND source_id = 'data-go-kr-monthly-list'
       ORDER BY started_at DESC, run_id DESC LIMIT 1`,
    )
    .get(epochId) as unknown as
    | { run_id: string; status: string; mode: string }
    | undefined;
  if (
    !latestRun ||
    latestRun.status !== "COMPLETE" ||
    (latestRun.mode !== "FULL" && latestRun.mode !== "IMPORT")
  ) {
    throw new Error("Latest monthly-list run must be COMPLETE FULL/IMPORT");
  }
  const providers = database
    .prepare(
      `SELECT observation.provider_code, MAX(observation.provider_name) AS provider_name,
              COUNT(*) AS record_count,
              SUM(observation.record_type = 'FILE') AS file_count,
              SUM(observation.record_type = 'API') AS api_count,
              SUM(observation.record_type = 'STD') AS standard_count
       FROM source_snapshot_member member
       JOIN source_observation observation
         ON observation.observation_id = member.observation_id
       WHERE member.run_id = ?
       GROUP BY observation.provider_code
       ORDER BY observation.provider_code`,
    )
    .all(latestRun.run_id) as unknown as ProviderCountRow[];
  if (providers.length === 0 || providers.some((row) => row.provider_code === "")) {
    throw new Error("Monthly provider universe is empty or has a blank provider code");
  }

  const externalCounts = new Map<
    string,
    { records: number; hosts: Set<string> }
  >();
  let manifestPath: string | null = null;
  if (manifestArgument !== null) {
    const absoluteManifestPath = resolve(repositoryRoot, manifestArgument);
    const manifest = JSON.parse(
      readFileSync(absoluteManifestPath, "utf8"),
    ) as ExternalTargetManifest;
    if (
      manifest.version !== "data-go-external-file-target-manifest-v1" ||
      manifest.monthly_list_run_id !== latestRun.run_id ||
      manifest.intentionally_limited ||
      !Array.isArray(manifest.audits)
    ) {
      throw new Error(
        "External-target manifest must be a full manifest for the latest monthly run",
      );
    }
    manifestPath = relative(repositoryRoot, absoluteManifestPath).replaceAll(
      "\\",
      "/",
    );
    for (const audit of manifest.audits) {
      const count = externalCounts.get(audit.provider_code) ?? {
        records: 0,
        hosts: new Set<string>(),
      };
      count.records += 1;
      if (audit.status === "OK" && audit.target_url !== null) {
        count.hosts.add(new URL(audit.target_url).hostname.toLowerCase());
      }
      externalCounts.set(audit.provider_code, count);
    }
  }

  const upsert = database.prepare(
    `INSERT INTO provider_source_review (
       epoch_id, provider_code, provider_name, source_run_id,
       record_count, file_count, api_count, standard_count,
       external_file_count, external_host_count, review_status,
       canonical_source_ids_json, evidence_json, reviewed_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNREVIEWED', '[]', '[]', NULL, ?)
     ON CONFLICT(epoch_id, provider_code) DO UPDATE SET
       provider_name = excluded.provider_name,
       source_run_id = excluded.source_run_id,
       record_count = excluded.record_count,
       file_count = excluded.file_count,
       api_count = excluded.api_count,
       standard_count = excluded.standard_count,
       external_file_count = excluded.external_file_count,
       external_host_count = excluded.external_host_count,
       updated_at = excluded.updated_at`,
  );
  database.exec("BEGIN IMMEDIATE");
  try {
    for (const provider of providers) {
      const external = externalCounts.get(provider.provider_code);
      upsert.run(
        epochId,
        provider.provider_code,
        provider.provider_name,
        latestRun.run_id,
        provider.record_count,
        provider.file_count,
        provider.api_count,
        provider.standard_count,
        external?.records ?? 0,
        external?.hosts.size ?? 0,
        generatedAt,
      );
    }
    database
      .prepare(
        `DELETE FROM provider_source_review
         WHERE epoch_id = ? AND source_run_id <> ? AND provider_code NOT IN (
           SELECT observation.provider_code
           FROM source_snapshot_member member
           JOIN source_observation observation
             ON observation.observation_id = member.observation_id
           WHERE member.run_id = ?
         )`,
      )
      .run(epochId, latestRun.run_id, latestRun.run_id);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  const statusCounts = database
    .prepare(
      `SELECT review_status, COUNT(*) AS count
       FROM provider_source_review
       WHERE epoch_id = ?
       GROUP BY review_status ORDER BY review_status`,
    )
    .all(epochId);
  const report = {
    report_version: "provider-source-review-refresh-v1",
    generated_at: generatedAt,
    epoch_id: epochId,
    monthly_list_run_id: latestRun.run_id,
    provider_count: providers.length,
    external_target_manifest_path: manifestPath,
    providers_with_external_targets: externalCounts.size,
    status_counts: statusCounts,
  };
  const reportDirectory = resolve(repositoryRoot, "inventory/reports");
  mkdirSync(reportDirectory, { recursive: true });
  const reportPath = resolve(
    reportDirectory,
    `provider-source-review-refresh-${compactTimestamp()}.json`,
  );
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(
    JSON.stringify(
      {
        ...report,
        report_path: relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
      },
      null,
      2,
    ),
  );
} finally {
  database.close();
}
