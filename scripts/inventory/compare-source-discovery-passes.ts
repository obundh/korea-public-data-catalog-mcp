import { mkdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  compactTimestamp,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";
import {
  compareDiscoveryPasses,
  type DiscoveryDisposition,
  type DiscoveryPassForComparison,
  type DiscoveryPassStatus,
  sha256,
} from "./source-universe-lib.js";

interface PassRow {
  pass_id: string;
  epoch_id: string;
  pass_name: string;
  method_family: string;
  independence_basis: string;
  status: DiscoveryPassStatus;
  finished_at: string | null;
}

interface FindingRow {
  finding_id: string;
  canonical_source_id: string | null;
  disposition: DiscoveryDisposition;
}

const requestedPassIds = process.argv.slice(2);
if (requestedPassIds.length !== 2 || requestedPassIds[0] === requestedPassIds[1]) {
  throw new Error(
    "Usage: compare-source-discovery-passes.ts <left-pass-id> <right-pass-id>",
  );
}
const sortedPassIds = [...requestedPassIds].sort();
const leftPassId = sortedPassIds[0]!;
const rightPassId = sortedPassIds[1]!;
const database = openInventoryDatabase();

try {
  function loadPass(passId: string): {
    row: PassRow;
    comparisonInput: DiscoveryPassForComparison;
  } {
    const row = database
      .prepare(
        `SELECT pass_id, epoch_id, pass_name, method_family,
                independence_basis, status, finished_at
         FROM source_discovery_pass WHERE pass_id = ?`,
      )
      .get(passId) as unknown as PassRow | undefined;
    if (!row) throw new Error(`Unknown source discovery pass: ${passId}`);
    const findings = database
      .prepare(
        `SELECT finding_id, canonical_source_id, disposition
         FROM source_discovery_finding
         WHERE pass_id = ? ORDER BY finding_id`,
      )
      .all(passId) as unknown as FindingRow[];
    return {
      row,
      comparisonInput: {
        pass_id: row.pass_id,
        method_family: row.method_family,
        status: row.status,
        findings,
      },
    };
  }

  const left = loadPass(leftPassId);
  const right = loadPass(rightPassId);
  if (left.row.epoch_id !== right.row.epoch_id) {
    throw new Error("Discovery passes from different census epochs cannot compare");
  }
  const comparison = compareDiscoveryPasses(
    left.comparisonInput,
    right.comparisonInput,
  );
  const comparedAt = utcNow();
  const comparisonId = sha256(
    `${left.row.epoch_id}\0${leftPassId}\0${rightPassId}`,
  );
  const evidence = {
    left_pass: left.row,
    right_pass: right.row,
    eligible_independent_complete_passes:
      comparison.eligible_independent_complete_passes,
    shared_source_ids: comparison.shared,
    left_only_source_ids: comparison.left_only,
    right_only_source_ids: comparison.right_only,
    unresolved_findings: comparison.unresolved_findings,
  };
  database
    .prepare(
      `INSERT INTO source_universe_comparison (
        comparison_id, epoch_id, left_pass_id, right_pass_id, shared_count,
        left_only_count, right_only_count, unresolved_finding_count,
        status, evidence_json, compared_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(epoch_id, left_pass_id, right_pass_id) DO UPDATE SET
        shared_count = excluded.shared_count,
        left_only_count = excluded.left_only_count,
        right_only_count = excluded.right_only_count,
        unresolved_finding_count = excluded.unresolved_finding_count,
        status = excluded.status,
        evidence_json = excluded.evidence_json,
        compared_at = excluded.compared_at`,
    )
    .run(
      comparisonId,
      left.row.epoch_id,
      leftPassId,
      rightPassId,
      comparison.shared.length,
      comparison.left_only.length,
      comparison.right_only.length,
      comparison.unresolved_findings.length,
      comparison.status,
      JSON.stringify(evidence),
      comparedAt,
    );

  const report = {
    report_version: "source-universe-comparison-v1",
    comparison_id: comparisonId,
    epoch_id: left.row.epoch_id,
    compared_at: comparedAt,
    status: comparison.status,
    counts: {
      shared: comparison.shared.length,
      left_only: comparison.left_only.length,
      right_only: comparison.right_only.length,
      unresolved_findings: comparison.unresolved_findings.length,
    },
    evidence,
  };
  const reportDirectory = resolve(repositoryRoot, "inventory/reports");
  mkdirSync(reportDirectory, { recursive: true });
  const reportPath = resolve(
    reportDirectory,
    `source-universe-comparison-${compactTimestamp()}.json`,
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
