import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type {
  CandidateTriageDecision,
  CandidateTriageReport,
  DiscoveryCandidateTriageClassification,
} from "./discovery-candidate-triage-lib.js";

export const officialSourceAuthorityLevels = ["OWNER", "AGGREGATOR"] as const;
export type OfficialSourceAuthorityLevel =
  (typeof officialSourceAuthorityLevels)[number];

export interface OfficialSourceAdjudication {
  candidate_id: string;
  source_id: string;
  official_owner: string;
  authority_level: OfficialSourceAuthorityLevel;
}

export interface OfficialSourceAdjudicationFile {
  version: "discovery-candidate-official-source-adjudications-v1";
  triage_report_version: "source-discovery-candidate-triage-dry-run-v1";
  triage_input_sha256: string;
  sources: OfficialSourceAdjudication[];
}

export interface RegistrySourceRecord {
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

interface DatabaseRegistryRow extends Omit<RegistrySourceRecord, "enabled"> {
  enabled: number;
}

interface CandidateRow {
  candidate_id: string;
  status: string;
}

interface FindingRow {
  pass_id: string;
  finding_id: string;
  disposition: string;
  canonical_source_id: string | null;
}

interface FindingTarget {
  disposition: "IN_SCOPE" | "OUT_OF_SCOPE" | "DUPLICATE";
  canonical_source_id: string | null;
}

export interface CandidateTriageApplyPreflight {
  report_input_sha256: string;
  decision_count: number;
  official_source_count: number;
  candidate_status_counts: Record<string, number>;
  candidate_change_count: number;
  finding_change_count: number;
  registry_insert_count: number;
  already_applied: boolean;
  next_registry: RegistrySourceRecord[];
  official_sources: RegistrySourceRecord[];
}

export interface CandidateTriageApplyReceipt {
  version: "source-discovery-candidate-triage-apply-receipt-v1";
  applied_at: string;
  report_input_sha256: string;
  adjudication_sha256: string;
  registry_before_sha256: string;
  registry_after_sha256: string;
  decision_count: number;
  official_source_count: number;
  candidate_change_count: number;
  finding_change_count: number;
  registry_insert_count: number;
  already_applied: boolean;
}

export interface ExecuteCandidateTriageApplyOptions {
  database: DatabaseSync;
  registryPath: string;
  receiptPath: string;
  report: CandidateTriageReport;
  adjudications: OfficialSourceAdjudicationFile;
  apply: boolean;
  appliedAt: string;
  failureInjection?: "AFTER_REGISTRY_SWAP";
}

export interface ExecuteCandidateTriageApplyResult {
  mode: "DRY_RUN" | "APPLIED";
  preflight: Omit<CandidateTriageApplyPreflight, "next_registry" | "official_sources">;
  receipt: CandidateTriageApplyReceipt | null;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableObjectHash(value: unknown): string {
  return sha256(JSON.stringify(value));
}

export function parseOfficialSourceAdjudications(
  value: unknown,
): OfficialSourceAdjudicationFile {
  const root = record(value, "adjudication file");
  if (root.version !== "discovery-candidate-official-source-adjudications-v1") {
    throw new Error("Unsupported official-source adjudication version");
  }
  if (root.triage_report_version !== "source-discovery-candidate-triage-dry-run-v1") {
    throw new Error("Unsupported triage report version in adjudications");
  }
  const inputHash = text(root.triage_input_sha256, "triage_input_sha256");
  if (!/^[a-f0-9]{64}$/.test(inputHash)) {
    throw new Error("triage_input_sha256 must be a lowercase SHA-256");
  }
  if (!Array.isArray(root.sources)) {
    throw new Error("sources must be an array");
  }
  const candidateIds = new Set<string>();
  const sourceIds = new Set<string>();
  const sources = root.sources.map((rawSource, index) => {
    const source = record(rawSource, `sources[${index}]`);
    const candidateId = text(source.candidate_id, `sources[${index}].candidate_id`);
    const sourceId = text(source.source_id, `sources[${index}].source_id`);
    const officialOwner = text(
      source.official_owner,
      `sources[${index}].official_owner`,
    );
    const authorityLevel = text(
      source.authority_level,
      `sources[${index}].authority_level`,
    );
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(sourceId)) {
      throw new Error(`Invalid stable source_id: ${sourceId}`);
    }
    if (candidateIds.has(candidateId)) {
      throw new Error(`Duplicate adjudication candidate_id: ${candidateId}`);
    }
    if (sourceIds.has(sourceId)) {
      throw new Error(`Duplicate adjudication source_id: ${sourceId}`);
    }
    if (
      !officialSourceAuthorityLevels.includes(
        authorityLevel as OfficialSourceAuthorityLevel,
      )
    ) {
      throw new Error(`Unsupported authority_level: ${authorityLevel}`);
    }
    candidateIds.add(candidateId);
    sourceIds.add(sourceId);
    return {
      candidate_id: candidateId,
      source_id: sourceId,
      official_owner: officialOwner,
      authority_level: authorityLevel as OfficialSourceAuthorityLevel,
    };
  });
  return {
    version: "discovery-candidate-official-source-adjudications-v1",
    triage_report_version: "source-discovery-candidate-triage-dry-run-v1",
    triage_input_sha256: inputHash,
    sources: sources.sort((a, b) => a.source_id.localeCompare(b.source_id)),
  };
}

function originRoot(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function desiredCandidateStatus(
  classification: DiscoveryCandidateTriageClassification,
): "ACCEPTED" | "DUPLICATE" | "REJECTED" | "VERIFYING" {
  switch (classification) {
    case "OFFICIAL_SOURCE":
      return "ACCEPTED";
    case "REGISTRY_EXACT_ALIAS":
    case "REGISTRY_DOMAIN_ALIAS":
      return "DUPLICATE";
    case "CLOSED_OR_MOVED":
    case "NON_SOURCE_OR_CONTENT_LINK":
      return "REJECTED";
    case "REVIEW_REQUIRED":
      return "VERIFYING";
  }
}

function desiredFindingTarget(
  decision: CandidateTriageDecision,
  officialSourceId: string | null,
): FindingTarget | null {
  switch (decision.classification) {
    case "OFFICIAL_SOURCE":
      if (officialSourceId === null) {
        throw new Error(`Missing official source mapping: ${decision.candidate_id}`);
      }
      return { disposition: "IN_SCOPE", canonical_source_id: officialSourceId };
    case "REGISTRY_EXACT_ALIAS":
    case "REGISTRY_DOMAIN_ALIAS":
      if (decision.canonical_source_ids.length !== 1) {
        throw new Error(
          `Alias decision requires exactly one canonical source: ${decision.candidate_id}`,
        );
      }
      return {
        disposition: "DUPLICATE",
        canonical_source_id: decision.canonical_source_ids[0]!,
      };
    case "CLOSED_OR_MOVED":
    case "NON_SOURCE_OR_CONTENT_LINK":
      return { disposition: "OUT_OF_SCOPE", canonical_source_id: null };
    case "REVIEW_REQUIRED":
      return null;
  }
}

function registryComparable(source: RegistrySourceRecord | DatabaseRegistryRow): string {
  return JSON.stringify({
    source_id: source.source_id,
    name: source.name,
    official_owner: source.official_owner,
    base_url: source.base_url,
    authority_level: source.authority_level,
    collector_type: source.collector_type,
    enumeration_url: source.enumeration_url,
    auth_env_var: source.auth_env_var,
    review_state: source.review_state,
    enabled: typeof source.enabled === "number" ? source.enabled === 1 : source.enabled,
    discovered_from: source.discovered_from,
    notes: source.notes,
  });
}

function officialSourceRecord(
  decision: CandidateTriageDecision,
  adjudication: OfficialSourceAdjudication,
  reportInputHash: string,
): RegistrySourceRecord {
  if (typeof decision.candidate_reason !== "string" || decision.candidate_reason === "") {
    throw new Error(
      `Triage report must preserve candidate_reason: ${decision.candidate_id}`,
    );
  }
  return {
    source_id: adjudication.source_id,
    name: decision.name,
    official_owner: adjudication.official_owner,
    base_url: originRoot(decision.url),
    authority_level: adjudication.authority_level,
    collector_type: "MANUAL_REVIEW",
    enumeration_url: decision.url,
    auth_env_var: null,
    review_state: "OFFICIAL_URL_VERIFIED",
    enabled: true,
    discovered_from: decision.discovered_from,
    notes: [
      `dry-run triage rule=${decision.rule_id}`,
      `candidate_id=${decision.candidate_id}`,
      `triage_input_sha256=${reportInputHash}`,
      `origin=${decision.discovered_from}`,
      `candidate_reason=${decision.candidate_reason}`,
      `triage_rationale=${decision.rationale}`,
    ].join("; "),
  };
}

function validateReport(report: CandidateTriageReport): void {
  if (report.report_version !== "source-discovery-candidate-triage-dry-run-v1") {
    throw new Error("Unsupported triage report version");
  }
  if (!report.summary.coverage_complete) {
    throw new Error("Triage report coverage is incomplete");
  }
  const ids = new Set<string>();
  for (const decision of report.decisions) {
    if (ids.has(decision.candidate_id)) {
      throw new Error(`Duplicate triage decision: ${decision.candidate_id}`);
    }
    ids.add(decision.candidate_id);
  }
  if (ids.size !== report.input.candidate_count) {
    throw new Error("Triage decision count does not match report input");
  }
}

export function preflightCandidateTriageApply(
  database: DatabaseSync,
  registrySources: readonly RegistrySourceRecord[],
  report: CandidateTriageReport,
  adjudications: OfficialSourceAdjudicationFile,
): CandidateTriageApplyPreflight {
  validateReport(report);
  if (adjudications.triage_input_sha256 !== report.input.input_sha256) {
    throw new Error("Adjudications do not target this triage input hash");
  }
  const officialDecisions = report.decisions.filter(
    (decision) => decision.classification === "OFFICIAL_SOURCE",
  );
  const officialDecisionIds = officialDecisions
    .map((decision) => decision.candidate_id)
    .sort();
  const adjudicatedCandidateIds = adjudications.sources
    .map((source) => source.candidate_id)
    .sort();
  if (JSON.stringify(officialDecisionIds) !== JSON.stringify(adjudicatedCandidateIds)) {
    throw new Error(
      "Official-source adjudications must exactly cover OFFICIAL_SOURCE decisions",
    );
  }

  const registryIds = new Set<string>();
  for (const source of registrySources) {
    if (registryIds.has(source.source_id)) {
      throw new Error(`Duplicate source_id in registry file: ${source.source_id}`);
    }
    registryIds.add(source.source_id);
  }
  const databaseRegistry = database
    .prepare(
      `SELECT source_id, name, official_owner, base_url, authority_level,
              collector_type, enumeration_url, auth_env_var, review_state,
              enabled, discovered_from, notes
       FROM source_registry ORDER BY source_id`,
    )
    .all() as unknown as DatabaseRegistryRow[];
  const fileRegistryById = new Map(
    registrySources.map((source) => [source.source_id, source]),
  );
  const databaseRegistryById = new Map(
    databaseRegistry.map((source) => [source.source_id, source]),
  );
  if (
    JSON.stringify([...fileRegistryById.keys()].sort()) !==
    JSON.stringify([...databaseRegistryById.keys()].sort())
  ) {
    throw new Error("Registry file and SQLite source_registry source IDs diverge");
  }
  // Existing rows can contain historical note/review-state drift from older
  // inventory tooling.  This apply owns only the newly adjudicated source IDs;
  // require the global ID universe to match, then enforce byte-equivalent core
  // fields only for IDs introduced by this adjudication on idempotent reruns.

  const adjudicationByCandidate = new Map(
    adjudications.sources.map((source) => [source.candidate_id, source]),
  );
  const officialSources = officialDecisions
    .map((decision) =>
      officialSourceRecord(
        decision,
        adjudicationByCandidate.get(decision.candidate_id)!,
        report.input.input_sha256,
      ),
    )
    .sort((a, b) => a.source_id.localeCompare(b.source_id));
  let registryInsertCount = 0;
  for (const source of officialSources) {
    const fileSource = fileRegistryById.get(source.source_id);
    const databaseSource = databaseRegistryById.get(source.source_id);
    if ((fileSource === undefined) !== (databaseSource === undefined)) {
      throw new Error(
        `Official source exists in only one registry representation: ${source.source_id}`,
      );
    }
    if (fileSource) {
      if (
        registryComparable(fileSource) !== registryComparable(source) ||
        registryComparable(databaseSource!) !== registryComparable(source)
      ) {
        throw new Error(`Stable source_id collision: ${source.source_id}`);
      }
    } else {
      registryInsertCount += 1;
    }
  }

  const candidateRows = database
    .prepare(
      `SELECT candidate_id, status FROM source_discovery_candidate
       ORDER BY candidate_id`,
    )
    .all() as unknown as CandidateRow[];
  const candidateRowsById = new Map(
    candidateRows.map((candidate) => [candidate.candidate_id, candidate]),
  );
  let candidateChangeCount = 0;
  const candidateStatusCounts: Record<string, number> = {};
  let findingChangeCount = 0;
  const findingQuery = database.prepare(
    `SELECT pass_id, finding_id, disposition, canonical_source_id
     FROM source_discovery_finding WHERE normalized_url = ?
     ORDER BY pass_id, finding_id`,
  );
  for (const decision of report.decisions) {
    const candidateRow = candidateRowsById.get(decision.candidate_id);
    if (!candidateRow) {
      throw new Error(`Triage candidate is absent from SQLite: ${decision.candidate_id}`);
    }
    const targetStatus = desiredCandidateStatus(decision.classification);
    candidateStatusCounts[targetStatus] =
      (candidateStatusCounts[targetStatus] ?? 0) + 1;
    if (candidateRow.status !== targetStatus) {
      if (!['NEW', 'VERIFYING'].includes(candidateRow.status)) {
        throw new Error(
          `Candidate has conflicting terminal status ${candidateRow.status}: ${decision.candidate_id}`,
        );
      }
      candidateChangeCount += 1;
    }
    const officialSourceId =
      adjudicationByCandidate.get(decision.candidate_id)?.source_id ?? null;
    const target = desiredFindingTarget(decision, officialSourceId);
    const findings = findingQuery.all(decision.normalized_url) as unknown as FindingRow[];
    for (const finding of findings) {
      if (target === null) {
        if (finding.disposition !== "UNRESOLVED") {
          throw new Error(
            `Review-required finding was already terminal: ${finding.pass_id}/${finding.finding_id}`,
          );
        }
        continue;
      }
      if (finding.disposition === "UNRESOLVED") {
        findingChangeCount += 1;
        continue;
      }
      if (
        finding.disposition !== target.disposition ||
        finding.canonical_source_id !== target.canonical_source_id
      ) {
        throw new Error(
          `Finding has a conflicting terminal decision: ${finding.pass_id}/${finding.finding_id}`,
        );
      }
    }
  }

  const newSourceIds = new Set(
    officialSources
      .filter((source) => !fileRegistryById.has(source.source_id))
      .map((source) => source.source_id),
  );
  const nextRegistry = [
    ...registrySources,
    ...officialSources.filter((source) => newSourceIds.has(source.source_id)),
  ];
  return {
    report_input_sha256: report.input.input_sha256,
    decision_count: report.decisions.length,
    official_source_count: officialDecisions.length,
    candidate_status_counts: Object.fromEntries(
      Object.entries(candidateStatusCounts).sort(([a], [b]) => a.localeCompare(b)),
    ),
    candidate_change_count: candidateChangeCount,
    finding_change_count: findingChangeCount,
    registry_insert_count: registryInsertCount,
    already_applied:
      candidateChangeCount === 0 &&
      findingChangeCount === 0 &&
      registryInsertCount === 0,
    next_registry: nextRegistry,
    official_sources: officialSources,
  };
}

function publicPreflight(
  preflight: CandidateTriageApplyPreflight,
): Omit<CandidateTriageApplyPreflight, "next_registry" | "official_sources"> {
  const { next_registry: _nextRegistry, official_sources: _officialSources, ...rest } =
    preflight;
  return rest;
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  const backupPath = `${path}.bak-${process.pid}-${Date.now()}`;
  writeFileSync(tempPath, content, "utf8");
  let backedUp = false;
  let installed = false;
  try {
    if (existsSync(path)) {
      renameSync(path, backupPath);
      backedUp = true;
    }
    renameSync(tempPath, path);
    installed = true;
    if (backedUp) {
      try {
        unlinkSync(backupPath);
      } catch {
        // The new receipt is already atomically installed; retain a harmless
        // recoverable backup rather than replacing the successful receipt.
      }
    }
  } catch (error) {
    if (existsSync(tempPath)) unlinkSync(tempPath);
    if (backedUp && !installed) {
      if (existsSync(path)) unlinkSync(path);
      renameSync(backupPath, path);
    }
    throw error;
  }
}

export function executeCandidateTriageApply(
  options: ExecuteCandidateTriageApplyOptions,
): ExecuteCandidateTriageApplyResult {
  const registryBefore = readFileSync(options.registryPath, "utf8");
  const registrySources = JSON.parse(registryBefore) as RegistrySourceRecord[];
  let preflight = preflightCandidateTriageApply(
    options.database,
    registrySources,
    options.report,
    options.adjudications,
  );
  if (!options.apply) {
    return {
      mode: "DRY_RUN",
      preflight: publicPreflight(preflight),
      receipt: null,
    };
  }

  let registryAfter =
    preflight.registry_insert_count > 0
      ? `${JSON.stringify(preflight.next_registry, null, 2)}\n`
      : registryBefore;
  const registryTempPath = `${options.registryPath}.triage-${process.pid}-${Date.now()}`;
  const registryBackupPath = `${options.registryPath}.triage-backup-${process.pid}-${Date.now()}`;
  writeFileSync(registryTempPath, registryAfter, "utf8");
  const adjudicationByCandidate = new Map(
    options.adjudications.sources.map((source) => [source.candidate_id, source]),
  );
  let transactionOpen = false;
  let registrySwapped = false;
  try {
    options.database.exec("BEGIN IMMEDIATE");
    transactionOpen = true;
    // Re-run every DB precondition under the write lock.  The earlier pass is
    // useful for dry-run output, but must not be trusted across a race window.
    preflight = preflightCandidateTriageApply(
      options.database,
      JSON.parse(registryBefore) as RegistrySourceRecord[],
      options.report,
      options.adjudications,
    );
    registryAfter =
      preflight.registry_insert_count > 0
        ? `${JSON.stringify(preflight.next_registry, null, 2)}\n`
        : registryBefore;
    if (readFileSync(options.registryPath, "utf8") !== registryBefore) {
      throw new Error("Registry file changed after preflight");
    }
    const insertSource = options.database.prepare(
      `INSERT INTO source_registry (
         source_id, name, official_owner, base_url, authority_level,
         collector_type, enumeration_url, auth_env_var, review_state,
         enabled, discovered_from, notes, last_checked_at
       ) VALUES (?, ?, ?, ?, ?, 'MANUAL_REVIEW', ?, NULL,
                 'OFFICIAL_URL_VERIFIED', 1, ?, ?, ?)`,
    );
    for (const source of preflight.official_sources) {
      const exists = options.database
        .prepare("SELECT 1 FROM source_registry WHERE source_id = ?")
        .get(source.source_id);
      if (!exists) {
        insertSource.run(
          source.source_id,
          source.name,
          source.official_owner,
          source.base_url,
          source.authority_level,
          source.enumeration_url,
          source.discovered_from,
          source.notes,
          options.appliedAt,
        );
      }
    }

    const updateCandidate = options.database.prepare(
      `UPDATE source_discovery_candidate
       SET status = ?, last_reviewed_at = ?
       WHERE candidate_id = ? AND status <> ?`,
    );
    const updateFindings = options.database.prepare(
      `UPDATE source_discovery_finding
       SET disposition = ?, canonical_source_id = ?
       WHERE normalized_url = ? AND disposition = 'UNRESOLVED'`,
    );
    for (const decision of options.report.decisions) {
      const targetStatus = desiredCandidateStatus(decision.classification);
      updateCandidate.run(
        targetStatus,
        options.appliedAt,
        decision.candidate_id,
        targetStatus,
      );
      const target = desiredFindingTarget(
        decision,
        adjudicationByCandidate.get(decision.candidate_id)?.source_id ?? null,
      );
      if (target !== null) {
        updateFindings.run(
          target.disposition,
          target.canonical_source_id,
          decision.normalized_url,
        );
      }
    }

    if (preflight.registry_insert_count > 0) {
      renameSync(options.registryPath, registryBackupPath);
      try {
        renameSync(registryTempPath, options.registryPath);
        registrySwapped = true;
      } catch (error) {
        renameSync(registryBackupPath, options.registryPath);
        throw error;
      }
    } else {
      unlinkSync(registryTempPath);
    }
    if (options.failureInjection === "AFTER_REGISTRY_SWAP") {
      throw new Error("Injected failure after registry swap");
    }

    options.database.exec("COMMIT");
    transactionOpen = false;
    // From this point DB and the new registry are committed.  Backup cleanup
    // must never restore the old file after a successful DB commit.
    registrySwapped = false;
    if (existsSync(registryBackupPath)) {
      try {
        unlinkSync(registryBackupPath);
      } catch {
        // A stale backup is recoverable and preferable to DB/file divergence.
      }
    }
  } catch (error) {
    if (transactionOpen) {
      options.database.exec("ROLLBACK");
    }
    if (registrySwapped && existsSync(registryBackupPath)) {
      if (existsSync(options.registryPath)) unlinkSync(options.registryPath);
      renameSync(registryBackupPath, options.registryPath);
    }
    if (existsSync(registryTempPath)) unlinkSync(registryTempPath);
    throw error;
  }

  const receipt: CandidateTriageApplyReceipt = {
    version: "source-discovery-candidate-triage-apply-receipt-v1",
    applied_at: options.appliedAt,
    report_input_sha256: options.report.input.input_sha256,
    adjudication_sha256: stableObjectHash(options.adjudications),
    registry_before_sha256: sha256(registryBefore),
    registry_after_sha256: sha256(registryAfter),
    decision_count: preflight.decision_count,
    official_source_count: preflight.official_source_count,
    candidate_change_count: preflight.candidate_change_count,
    finding_change_count: preflight.finding_change_count,
    registry_insert_count: preflight.registry_insert_count,
    already_applied: preflight.already_applied,
  };
  atomicWrite(options.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return {
    mode: "APPLIED",
    preflight: publicPreflight(preflight),
    receipt,
  };
}
