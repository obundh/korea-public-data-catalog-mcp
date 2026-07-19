import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import {
  compareDiscoveryPassRepeats,
  sha256,
  type DiscoveryDisposition,
  type DiscoveryPassForComparison,
  type DiscoveryPassStatus,
} from "./source-universe-lib.js";

interface PassRow {
  pass_id: string;
  epoch_id: string;
  method_family: string;
  status: DiscoveryPassStatus;
  started_at: string;
  finished_at: string | null;
  raw_evidence_json: string;
}

interface FindingRow {
  finding_id: string;
  canonical_source_id: string | null;
  disposition: DiscoveryDisposition;
}

const passIds = process.argv.slice(2);
if (passIds.length !== 2 || passIds[0] === passIds[1]) {
  throw new Error(
    "Usage: compare-source-discovery-repeats.ts <older-pass-id> <newer-pass-id>",
  );
}
const database = openInventoryDatabase();

try {
  function loadPass(passId: string): {
    row: PassRow;
    input: DiscoveryPassForComparison;
  } {
    const row = database
      .prepare(
        `SELECT pass_id, epoch_id, method_family, status, started_at,
                finished_at, raw_evidence_json
         FROM source_discovery_pass WHERE pass_id = ?`,
      )
      .get(passId) as unknown as PassRow | undefined;
    if (!row) throw new Error(`Unknown discovery pass: ${passId}`);
    const findings = database
      .prepare(
        `SELECT finding_id, canonical_source_id, disposition
         FROM source_discovery_finding
         WHERE pass_id = ? ORDER BY finding_id`,
      )
      .all(passId) as unknown as FindingRow[];
    return {
      row,
      input: {
        pass_id: row.pass_id,
        method_family: row.method_family,
        status: row.status,
        findings,
      },
    };
  }

  let older = loadPass(passIds[0]!);
  let newer = loadPass(passIds[1]!);
  if (older.row.started_at > newer.row.started_at) {
    [older, newer] = [newer, older];
  }
  if (older.row.epoch_id !== newer.row.epoch_id) {
    throw new Error("Repeat passes belong to different epochs");
  }
  if (older.row.method_family !== newer.row.method_family) {
    throw new Error("Repeat passes must use the same method family");
  }
  const comparison = compareDiscoveryPassRepeats(older.input, newer.input);
  const comparedAt = utcNow();
  const comparisonId = sha256(
    `${older.row.epoch_id}\0${older.row.method_family}\0${older.row.pass_id}\0${newer.row.pass_id}`,
  );
  const evidence = {
    older_pass: {
      ...older.row,
      raw_evidence_json: undefined,
      raw_evidence: JSON.parse(older.row.raw_evidence_json) as unknown,
    },
    newer_pass: {
      ...newer.row,
      raw_evidence_json: undefined,
      raw_evidence: JSON.parse(newer.row.raw_evidence_json) as unknown,
    },
    shared_unchanged_finding_ids: comparison.shared_unchanged,
    older_only_finding_ids: comparison.older_only,
    newer_only_finding_ids: comparison.newer_only,
    changed_findings: comparison.changed,
  };
  database
    .prepare(
      `INSERT INTO source_discovery_repeat_comparison (
         comparison_id, epoch_id, method_family, older_pass_id, newer_pass_id,
         shared_unchanged_count, older_only_count, newer_only_count,
         changed_count, status, evidence_json, compared_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(epoch_id, method_family, older_pass_id, newer_pass_id)
       DO UPDATE SET
         shared_unchanged_count = excluded.shared_unchanged_count,
         older_only_count = excluded.older_only_count,
         newer_only_count = excluded.newer_only_count,
         changed_count = excluded.changed_count,
         status = excluded.status,
         evidence_json = excluded.evidence_json,
         compared_at = excluded.compared_at`,
    )
    .run(
      comparisonId,
      older.row.epoch_id,
      older.row.method_family,
      older.row.pass_id,
      newer.row.pass_id,
      comparison.shared_unchanged.length,
      comparison.older_only.length,
      comparison.newer_only.length,
      comparison.changed.length,
      comparison.status,
      JSON.stringify(evidence),
      comparedAt,
    );

  const report = {
    report_version: "source-discovery-repeat-comparison-v1",
    comparison_id: comparisonId,
    epoch_id: older.row.epoch_id,
    method_family: older.row.method_family,
    compared_at: comparedAt,
    status: comparison.status,
    counts: {
      shared_unchanged: comparison.shared_unchanged.length,
      older_only: comparison.older_only.length,
      newer_only: comparison.newer_only.length,
      changed: comparison.changed.length,
    },
    evidence,
  };
  const reportDirectory = resolve(repositoryRoot, "inventory/reports");
  mkdirSync(reportDirectory, { recursive: true });
  const reportPath = resolve(
    reportDirectory,
    `source-discovery-repeat-${compactTimestamp()}.json`,
  );
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(
    JSON.stringify(
      {
        ...report,
        evidence: undefined,
        report_path: relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
      },
      null,
      2,
    ),
  );
} finally {
  database.close();
}
