import { readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  buildDiscoveryCandidateTriageReport,
  type DiscoveryCandidateInput,
  type DiscoveryFindingEvidenceInput,
  type ProviderReviewInput,
  type RegistrySourceInput,
} from "./discovery-candidate-triage-lib.js";
import { defaultDatabasePath, repositoryRoot } from "./db.js";

interface BacklogFile {
  generated_at: string;
  open_discovery_candidates: DiscoveryCandidateInput[];
}

interface ProviderReviewRow {
  provider_name: string;
  review_status: string;
  canonical_source_ids_json: string;
}

const backlogPath = resolve(
  repositoryRoot,
  "inventory/exports/source-mcp-backlog.json",
);
const registryPath = resolve(repositoryRoot, "inventory/source-registry.json");
const outputPath = resolve(
  repositoryRoot,
  "inventory/reports/source-discovery-candidate-triage-dry-run.json",
);
const backlog = JSON.parse(readFileSync(backlogPath, "utf8")) as BacklogFile;
const registrySources = JSON.parse(
  readFileSync(registryPath, "utf8"),
) as RegistrySourceInput[];
if (!Array.isArray(backlog.open_discovery_candidates)) {
  throw new Error("Backlog does not contain open_discovery_candidates");
}

const database = new DatabaseSync(defaultDatabasePath, { readOnly: true });
try {
  const databaseCandidates = database
    .prepare(
      `SELECT candidate_id, status
       FROM source_discovery_candidate
       WHERE status IN ('NEW', 'VERIFYING')
       ORDER BY candidate_id`,
    )
    .all() as unknown as Array<{ candidate_id: string; status: string }>;
  const backlogCandidateKeys = backlog.open_discovery_candidates
    .map((candidate) => `${candidate.candidate_id}\0${candidate.status}`)
    .sort();
  const databaseCandidateKeys = databaseCandidates
    .map((candidate) => `${candidate.candidate_id}\0${candidate.status}`)
    .sort();
  if (JSON.stringify(backlogCandidateKeys) !== JSON.stringify(databaseCandidateKeys)) {
    throw new Error(
      "Backlog open candidates do not exactly match the read-only inventory DB",
    );
  }

  const databaseRegistryIds = (
    database
      .prepare("SELECT source_id FROM source_registry ORDER BY source_id")
      .all() as unknown as Array<{ source_id: string }>
  ).map((row) => row.source_id);
  const fileRegistryIds = registrySources
    .map((source) => source.source_id)
    .sort();
  if (JSON.stringify(databaseRegistryIds) !== JSON.stringify(fileRegistryIds)) {
    throw new Error("source-registry.json does not exactly match the inventory DB");
  }

  const providerReviews = (
    database
      .prepare(
        `SELECT provider_name, review_status, canonical_source_ids_json
         FROM provider_source_review
         ORDER BY provider_name, provider_code`,
      )
      .all() as unknown as ProviderReviewRow[]
  ).map(
    (row): ProviderReviewInput => ({
      provider_name: row.provider_name,
      review_status: row.review_status,
      canonical_source_ids: JSON.parse(row.canonical_source_ids_json) as string[],
    }),
  );
  const findingEvidence = database
    .prepare(
      `SELECT finding.pass_id, pass.status AS pass_status, pass.method_family,
              finding.normalized_url, finding.disposition,
              finding.canonical_source_id, finding.rationale
       FROM source_discovery_finding finding
       JOIN source_discovery_pass pass ON pass.pass_id = finding.pass_id
       ORDER BY finding.pass_id, finding.finding_id`,
    )
    .all() as unknown as DiscoveryFindingEvidenceInput[];

  const report = buildDiscoveryCandidateTriageReport(
    {
      candidates: backlog.open_discovery_candidates,
      registrySources,
      providerReviews,
      findingEvidence,
    },
    backlog.generated_at,
  );
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(
    JSON.stringify(
      {
        ...report.summary,
        input_sha256: report.input.input_sha256,
        output_path: relative(repositoryRoot, outputPath).replaceAll("\\", "/"),
      },
      null,
      2,
    ),
  );
} finally {
  database.close();
}
