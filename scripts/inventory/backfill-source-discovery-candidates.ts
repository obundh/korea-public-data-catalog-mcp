import { openInventoryDatabase, utcNow } from "./db.js";
import {
  discoveryCandidateId,
  registrableDomain,
  sha256,
} from "./source-universe-lib.js";

interface UnresolvedFindingRow {
  pass_id: string;
  finding_id: string;
  name: string;
  normalized_url: string;
  rationale: string;
  started_at: string;
}

const database = openInventoryDatabase();
try {
  const rows = database
    .prepare(
      `SELECT finding.pass_id, finding.finding_id, finding.name,
              finding.normalized_url, finding.rationale, pass.started_at
       FROM source_discovery_finding finding
       JOIN source_discovery_pass pass ON pass.pass_id = finding.pass_id
       WHERE finding.disposition = 'UNRESOLVED'
       ORDER BY pass.started_at DESC, finding.pass_id, finding.finding_id`,
    )
    .all() as unknown as UnresolvedFindingRow[];
  const latestByHostname = new Map<string, UnresolvedFindingRow>();
  for (const row of rows) {
    const hostname = new URL(row.normalized_url).hostname.toLowerCase();
    if (!latestByHostname.has(hostname)) latestByHostname.set(hostname, row);
  }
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
  const supersedeLegacy = database.prepare(
    `UPDATE source_discovery_candidate
     SET status = 'DUPLICATE', reason = ?, last_reviewed_at = ?
     WHERE candidate_id = ? AND status IN ('NEW', 'VERIFYING')`,
  );
  const now = utcNow();
  let insertedOrUpdated = 0;
  let supersededLegacy = 0;
  database.exec("BEGIN IMMEDIATE");
  try {
    const legacyIds = new Map<string, string[]>();
    for (const [hostname, row] of latestByHostname) {
      const candidateId = discoveryCandidateId(row.normalized_url);
      insertCandidate.run(
        candidateId,
        row.name,
        row.normalized_url,
        `source_discovery_pass:${row.pass_id}`,
        row.rationale,
        now,
      );
      insertedOrUpdated += 1;
      const domain = registrableDomain(row.normalized_url);
      const legacyId = sha256(`source-discovery-candidate\0${domain}`);
      const replacements = legacyIds.get(legacyId) ?? [];
      replacements.push(candidateId);
      legacyIds.set(legacyId, replacements);
    }
    for (const [legacyId, replacements] of legacyIds) {
      const result = supersedeLegacy.run(
        `Legacy registrable-domain candidate superseded by exact-host candidates: ${[
          ...new Set(replacements),
        ].join(", ")}`,
        now,
        legacyId,
      );
      supersededLegacy += Number(result.changes);
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  console.log(
    JSON.stringify(
      {
        unresolved_finding_rows: rows.length,
        exact_host_candidates: latestByHostname.size,
        inserted_or_updated: insertedOrUpdated,
        superseded_legacy_candidates: supersededLegacy,
      },
      null,
      2,
    ),
  );
} finally {
  database.close();
}
