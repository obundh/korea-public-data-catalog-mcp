import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import {
  discoveryCandidateId,
  parseDiscoveryPass,
  registrableDomain,
} from "./source-universe-lib.js";

const inputArgument = process.argv[2];
if (!inputArgument) {
  throw new Error(
    "Usage: record-source-discovery-pass.ts <source-discovery-pass.json>",
  );
}
const inputPath = resolve(repositoryRoot, inputArgument);
const input = parseDiscoveryPass(
  JSON.parse(readFileSync(inputPath, "utf8")) as unknown,
);
const database = openInventoryDatabase();

try {
  const epoch = database
    .prepare(`SELECT epoch_id FROM census_epoch WHERE epoch_id = ?`)
    .get(input.epoch_id);
  if (!epoch) throw new Error(`Unknown census epoch: ${input.epoch_id}`);
  const existing = database
    .prepare(`SELECT pass_id FROM source_discovery_pass WHERE pass_id = ?`)
    .get(input.pass_id);
  if (existing) {
    throw new Error(
      `Discovery pass IDs are immutable and already exist: ${input.pass_id}`,
    );
  }

  const referencedSourceIds = [
    ...new Set(
      input.findings.flatMap((finding) =>
        finding.canonical_source_id === null
          ? []
          : [finding.canonical_source_id],
      ),
    ),
  ];
  const missingSourceIds = referencedSourceIds.filter(
    (sourceId) =>
      !database
        .prepare(`SELECT source_id FROM source_registry WHERE source_id = ?`)
        .get(sourceId),
  );
  if (missingSourceIds.length > 0) {
    throw new Error(
      `Findings reference source IDs absent from source_registry: ${missingSourceIds.join(
        ", ",
      )}`,
    );
  }

  const insertPass = database.prepare(
    `INSERT INTO source_discovery_pass (
      pass_id, epoch_id, pass_name, method_family, independence_basis,
      started_at, finished_at, status, raw_evidence_json, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFinding = database.prepare(
    `INSERT INTO source_discovery_finding (
      pass_id, finding_id, canonical_source_id, name, normalized_url,
      registrable_domain, evidence_url, disposition, rationale
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertCandidate = database.prepare(
    `INSERT INTO source_discovery_candidate (
      candidate_id, name, url, discovered_from, status, reason, first_seen_at
    ) VALUES (?, ?, ?, ?, 'NEW', ?, ?)
    ON CONFLICT(candidate_id) DO UPDATE SET
      name = excluded.name,
      url = excluded.url,
      discovered_from = excluded.discovered_from,
      reason = excluded.reason`,
  );

  database.exec("BEGIN IMMEDIATE");
  try {
    insertPass.run(
      input.pass_id,
      input.epoch_id,
      input.pass_name,
      input.method_family,
      input.independence_basis,
      input.started_at,
      input.finished_at,
      input.status,
      JSON.stringify(input.raw_evidence),
      input.notes,
    );
    for (const finding of input.findings) {
      insertFinding.run(
        input.pass_id,
        finding.finding_id,
        finding.canonical_source_id,
        finding.name,
        finding.url,
        registrableDomain(finding.url),
        finding.evidence_url,
        finding.disposition,
        finding.rationale,
      );
      if (finding.disposition === "UNRESOLVED") {
        insertCandidate.run(
          discoveryCandidateId(finding.url),
          finding.name,
          finding.url,
          `source_discovery_pass:${input.pass_id}`,
          finding.rationale,
          utcNow(),
        );
      }
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  const dispositionCounts = database
    .prepare(
      `SELECT disposition, COUNT(*) AS count
       FROM source_discovery_finding
       WHERE pass_id = ?
       GROUP BY disposition ORDER BY disposition`,
    )
    .all(input.pass_id);
  console.log(
    JSON.stringify(
      {
        recorded_at: compactTimestamp(),
        pass_id: input.pass_id,
        epoch_id: input.epoch_id,
        method_family: input.method_family,
        status: input.status,
        input_path: relative(repositoryRoot, inputPath).replaceAll("\\", "/"),
        finding_count: input.findings.length,
        disposition_counts: dispositionCounts,
      },
      null,
      2,
    ),
  );
} finally {
  database.close();
}
