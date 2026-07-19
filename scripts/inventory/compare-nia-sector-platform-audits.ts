import { readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import { compactTimestamp, repositoryRoot, utcNow } from "./db.js";
import {
  canonicalNiaAuditSignature,
  type NiaPlatformDecision,
} from "./nia-sector-platform-audit-lib.js";

interface ComparablePlatform {
  id: string;
  decision: NiaPlatformDecision;
  current_url: string | null;
  aliases: string[];
  one_window: {
    reported_total: number | null;
    dataset_id_sha256: string | null;
  };
}

interface AuditSnapshot {
  version: "nia-sector-platform-current-audit-v1";
  pass_id: string;
  reconciliation: { signature_sha256: string };
  platforms: ComparablePlatform[];
}

function parseSnapshot(path: string): AuditSnapshot {
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} is not an audit snapshot object`);
  }
  const snapshot = value as Partial<AuditSnapshot>;
  if (snapshot.version !== "nia-sector-platform-current-audit-v1") {
    throw new Error(`${path} has an unsupported audit snapshot version`);
  }
  if (!snapshot.pass_id || !Array.isArray(snapshot.platforms)) {
    throw new Error(`${path} lacks pass_id/platforms`);
  }
  return snapshot as AuditSnapshot;
}

function signature(snapshot: AuditSnapshot): string {
  return canonicalNiaAuditSignature(
    snapshot.platforms.map((platform) => ({
      id: platform.id,
      decision: platform.decision,
      currentUrl: platform.current_url,
      aliases: platform.aliases,
      oneWindowReportedTotal: platform.one_window.reported_total,
      oneWindowDatasetIdSha256: platform.one_window.dataset_id_sha256,
    })),
  );
}

const olderArgument = process.argv[2];
const newerArgument = process.argv[3];
if (!olderArgument || !newerArgument) {
  throw new Error(
    "Usage: compare-nia-sector-platform-audits.ts <older-snapshot.json> <newer-snapshot.json>",
  );
}
const olderPath = resolve(repositoryRoot, olderArgument);
const newerPath = resolve(repositoryRoot, newerArgument);
const older = parseSnapshot(olderPath);
const newer = parseSnapshot(newerPath);
if (older.pass_id === newer.pass_id) {
  throw new Error("Repeat audit requires two different immutable pass IDs");
}
const olderSignature = signature(older);
const newerSignature = signature(newer);
if (older.reconciliation.signature_sha256 !== olderSignature) {
  throw new Error("Older stored signature does not match its snapshot content");
}
if (newer.reconciliation.signature_sha256 !== newerSignature) {
  throw new Error("Newer stored signature does not match its snapshot content");
}

const olderById = new Map(older.platforms.map((platform) => [platform.id, platform]));
const newerById = new Map(newer.platforms.map((platform) => [platform.id, platform]));
const olderOnly = [...olderById.keys()].filter((id) => !newerById.has(id)).sort();
const newerOnly = [...newerById.keys()].filter((id) => !olderById.has(id)).sort();
const changed = [...olderById.keys()]
  .filter((id) => newerById.has(id))
  .sort()
  .flatMap((id) => {
    const left = olderById.get(id)!;
    const right = newerById.get(id)!;
    const fields: string[] = [];
    if (left.decision !== right.decision) fields.push("decision");
    if (left.current_url !== right.current_url) fields.push("current_url");
    if (
      JSON.stringify([...new Set(left.aliases)].sort()) !==
      JSON.stringify([...new Set(right.aliases)].sort())
    ) {
      fields.push("aliases");
    }
    if (left.one_window.reported_total !== right.one_window.reported_total) {
      fields.push("one_window.reported_total");
    }
    if (
      left.one_window.dataset_id_sha256 !==
      right.one_window.dataset_id_sha256
    ) {
      fields.push("one_window.dataset_id_sha256");
    }
    return fields.length > 0
      ? [
          {
            id,
            fields,
            older: {
              decision: left.decision,
              current_url: left.current_url,
              aliases: [...new Set(left.aliases)].sort(),
              one_window_reported_total: left.one_window.reported_total,
              one_window_dataset_id_sha256:
                left.one_window.dataset_id_sha256,
            },
            newer: {
              decision: right.decision,
              current_url: right.current_url,
              aliases: [...new Set(right.aliases)].sort(),
              one_window_reported_total: right.one_window.reported_total,
              one_window_dataset_id_sha256:
                right.one_window.dataset_id_sha256,
            },
          },
        ]
      : [];
  });
const stable =
  olderOnly.length === 0 &&
  newerOnly.length === 0 &&
  changed.length === 0 &&
  olderSignature === newerSignature;
const report = {
  report_version: "nia-sector-platform-repeat-comparison-v1",
  generated_at: utcNow(),
  status: stable ? "STABLE" : "CHANGED",
  older_pass_id: older.pass_id,
  newer_pass_id: newer.pass_id,
  older_path: relative(repositoryRoot, olderPath).replaceAll("\\", "/"),
  newer_path: relative(repositoryRoot, newerPath).replaceAll("\\", "/"),
  older_signature_sha256: olderSignature,
  newer_signature_sha256: newerSignature,
  shared_unchanged: older.platforms.length - changed.length,
  older_only: olderOnly,
  newer_only: newerOnly,
  changed,
  zero_delta: stable,
};
const reportPath = resolve(
  repositoryRoot,
  "inventory/reports",
  `nia-sector-platform-repeat-comparison-${compactTimestamp()}.json`,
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
if (!stable) process.exitCode = 2;
