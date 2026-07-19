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

import type { RegistrySourceRecord } from "./apply-discovery-candidate-triage-lib.js";
import {
  discoveryCandidateId,
  registrableDomain,
  type DiscoveryDisposition,
  type DiscoveryPassInput,
} from "./source-universe-lib.js";

export const deepAuditClassifications = [
  "NEW_SOURCE",
  "CHILD_SOURCE",
  "EXISTING_SOURCE_EVIDENCE_UPDATE",
  "ALIAS_DUPLICATE",
  "STALE_OR_CORRECTION",
  "OUT_OF_SCOPE_NON_PUBLIC_INSTITUTION",
  "REVIEW_REQUIRED",
] as const;
export type DeepAuditClassification =
  (typeof deepAuditClassifications)[number];

export const discoveryCandidateStatuses = [
  "NEW",
  "VERIFYING",
  "ACCEPTED",
  "REJECTED",
  "DUPLICATE",
] as const;
export type DiscoveryCandidateStatus =
  (typeof discoveryCandidateStatuses)[number];
export type ExpectedCandidateStatus = DiscoveryCandidateStatus | "ABSENT";

export interface DeepAuditSourceMutation {
  action: "INSERT" | "UPDATE";
  finding_id: string;
  source: RegistrySourceRecord;
}

export interface DeepAuditDecision {
  finding_id: string;
  classification: DeepAuditClassification;
  candidate_id: string;
  expected_prior_status: ExpectedCandidateStatus;
  target_status: DiscoveryCandidateStatus;
  override_reason?: string;
}

export interface OfficialSourceDeepAuditAdjudications {
  version: "official-source-deep-audit-adjudications-v1";
  pass_id: string;
  pass_sha256: string;
  scope_policy: string;
  expected_counts: {
    findings: number;
    new_source_inserts: number;
    existing_source_updates: number;
    accepted_candidates: number;
    duplicate_candidates: number;
    rejected_candidates: number;
    verifying_candidates: number;
  };
  source_mutations: DeepAuditSourceMutation[];
  decisions: DeepAuditDecision[];
}

interface DatabaseRegistryRow extends Omit<RegistrySourceRecord, "enabled"> {
  enabled: number;
}

interface CandidateRow {
  candidate_id: string;
  name: string;
  url: string;
  discovered_from: string;
  status: DiscoveryCandidateStatus;
  reason: string;
}

interface CandidateTarget extends CandidateRow {
  expected_prior_status: ExpectedCandidateStatus;
}

interface DatabasePassRow {
  pass_id: string;
  epoch_id: string;
  pass_name: string;
  method_family: string;
  independence_basis: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  raw_evidence_json: string;
  notes: string;
}

interface DatabaseFindingRow {
  pass_id: string;
  finding_id: string;
  canonical_source_id: string | null;
  name: string;
  normalized_url: string;
  registrable_domain: string;
  evidence_url: string;
  disposition: DiscoveryDisposition;
  rationale: string;
}

export interface OfficialSourceDeepAuditPreflight {
  pass_id: string;
  pass_sha256: string;
  finding_count: number;
  source_insert_count: number;
  source_update_count: number;
  pass_insert_count: number;
  finding_insert_count: number;
  candidate_insert_count: number;
  candidate_update_count: number;
  candidate_status_counts: Record<DiscoveryCandidateStatus, number>;
  already_applied: boolean;
  next_registry: RegistrySourceRecord[];
  source_mutations: DeepAuditSourceMutation[];
  candidate_targets: CandidateTarget[];
}

export interface OfficialSourceDeepAuditApplyReceipt {
  version: "official-source-deep-audit-apply-receipt-v1";
  applied_at: string;
  pass_id: string;
  pass_sha256: string;
  adjudication_sha256: string;
  registry_before_sha256: string;
  registry_after_sha256: string;
  finding_count: number;
  source_insert_count: number;
  source_update_count: number;
  pass_insert_count: number;
  finding_insert_count: number;
  candidate_insert_count: number;
  candidate_update_count: number;
  already_applied: boolean;
}

export interface ExecuteOfficialSourceDeepAuditOptions {
  database: DatabaseSync;
  registryPath: string;
  receiptPath: string;
  pass: DiscoveryPassInput;
  passText: string;
  adjudications: OfficialSourceDeepAuditAdjudications;
  apply: boolean;
  appliedAt: string;
  failureInjection?: "AFTER_REGISTRY_SWAP";
}

export interface ExecuteOfficialSourceDeepAuditResult {
  mode: "DRY_RUN" | "APPLIED";
  preflight: Omit<
    OfficialSourceDeepAuditPreflight,
    "next_registry" | "source_mutations" | "candidate_targets"
  >;
  receipt: OfficialSourceDeepAuditApplyReceipt | null;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function nullableText(value: unknown, label: string): string | null {
  if (value === null) return null;
  return requiredText(value, label);
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isInteger(value) || Number(value) < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return Number(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableObjectHash(value: unknown): string {
  return sha256(JSON.stringify(value));
}

function parseRegistrySource(value: unknown, label: string): RegistrySourceRecord {
  const source = object(value, label);
  const sourceId = requiredText(source.source_id, `${label}.source_id`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(sourceId)) {
    throw new Error(`${label}.source_id is not stable kebab-case: ${sourceId}`);
  }
  const authorityLevel = requiredText(
    source.authority_level,
    `${label}.authority_level`,
  );
  if (!["OWNER", "NATIONAL_CATALOG", "AGGREGATOR"].includes(authorityLevel)) {
    throw new Error(`${label}.authority_level is unsupported`);
  }
  const collectorType = requiredText(
    source.collector_type,
    `${label}.collector_type`,
  );
  if (
    ![
      "MANIFEST",
      "PAGE",
      "CURSOR",
      "TREE",
      "DELTA",
      "SITEMAP",
      "MANUAL_REVIEW",
    ].includes(collectorType)
  ) {
    throw new Error(`${label}.collector_type is unsupported`);
  }
  const reviewState = requiredText(
    source.review_state,
    `${label}.review_state`,
  );
  if (
    ![
      "CANDIDATE",
      "OFFICIAL_URL_VERIFIED",
      "ENUMERATION_VERIFIED",
      "CONVERGED",
      "REJECTED",
    ].includes(reviewState)
  ) {
    throw new Error(`${label}.review_state is unsupported`);
  }
  if (typeof source.enabled !== "boolean") {
    throw new Error(`${label}.enabled must be boolean`);
  }
  const result: RegistrySourceRecord = {
    source_id: sourceId,
    name: requiredText(source.name, `${label}.name`),
    official_owner: requiredText(
      source.official_owner,
      `${label}.official_owner`,
    ),
    base_url: requiredText(source.base_url, `${label}.base_url`),
    authority_level: authorityLevel as RegistrySourceRecord["authority_level"],
    collector_type: collectorType as RegistrySourceRecord["collector_type"],
    enumeration_url: nullableText(
      source.enumeration_url,
      `${label}.enumeration_url`,
    ),
    auth_env_var: nullableText(source.auth_env_var, `${label}.auth_env_var`),
    review_state: reviewState as RegistrySourceRecord["review_state"],
    enabled: source.enabled,
    discovered_from: requiredText(
      source.discovered_from,
      `${label}.discovered_from`,
    ),
    notes: requiredText(source.notes, `${label}.notes`),
  };
  new URL(result.base_url);
  if (result.enumeration_url !== null) new URL(result.enumeration_url);
  for (const requiredEvidenceLabel of [
    "official_url=",
    "owner=",
    "reported_count=",
    "enumerated_count=",
    "db_direct=",
    "db_alias=",
    "missing=",
    "auth=",
    "blocker=",
  ]) {
    if (!result.notes.includes(requiredEvidenceLabel)) {
      throw new Error(
        `${label}.notes must preserve ${requiredEvidenceLabel.slice(0, -1)}`,
      );
    }
  }
  return result;
}

function decisionExpectation(
  classification: DeepAuditClassification,
): { disposition: DiscoveryDisposition; status: DiscoveryCandidateStatus } {
  switch (classification) {
    case "NEW_SOURCE":
    case "CHILD_SOURCE":
    case "EXISTING_SOURCE_EVIDENCE_UPDATE":
      return { disposition: "IN_SCOPE", status: "ACCEPTED" };
    case "ALIAS_DUPLICATE":
      return { disposition: "DUPLICATE", status: "DUPLICATE" };
    case "STALE_OR_CORRECTION":
    case "OUT_OF_SCOPE_NON_PUBLIC_INSTITUTION":
      return { disposition: "OUT_OF_SCOPE", status: "REJECTED" };
    case "REVIEW_REQUIRED":
      return { disposition: "UNRESOLVED", status: "VERIFYING" };
  }
}

export function parseOfficialSourceDeepAuditAdjudications(
  value: unknown,
): OfficialSourceDeepAuditAdjudications {
  const root = object(value, "adjudication file");
  if (root.version !== "official-source-deep-audit-adjudications-v1") {
    throw new Error("Unsupported official-source deep-audit adjudication version");
  }
  const passSha256 = requiredText(root.pass_sha256, "pass_sha256");
  if (!/^[a-f0-9]{64}$/.test(passSha256)) {
    throw new Error("pass_sha256 must be a lowercase SHA-256");
  }
  const rawCounts = object(root.expected_counts, "expected_counts");
  const expectedCounts = {
    findings: nonNegativeInteger(rawCounts.findings, "expected_counts.findings"),
    new_source_inserts: nonNegativeInteger(
      rawCounts.new_source_inserts,
      "expected_counts.new_source_inserts",
    ),
    existing_source_updates: nonNegativeInteger(
      rawCounts.existing_source_updates,
      "expected_counts.existing_source_updates",
    ),
    accepted_candidates: nonNegativeInteger(
      rawCounts.accepted_candidates,
      "expected_counts.accepted_candidates",
    ),
    duplicate_candidates: nonNegativeInteger(
      rawCounts.duplicate_candidates,
      "expected_counts.duplicate_candidates",
    ),
    rejected_candidates: nonNegativeInteger(
      rawCounts.rejected_candidates,
      "expected_counts.rejected_candidates",
    ),
    verifying_candidates: nonNegativeInteger(
      rawCounts.verifying_candidates,
      "expected_counts.verifying_candidates",
    ),
  };
  if (!Array.isArray(root.source_mutations)) {
    throw new Error("source_mutations must be an array");
  }
  const mutationFindingIds = new Set<string>();
  const mutationSourceIds = new Set<string>();
  const sourceMutations = root.source_mutations.map((value, index) => {
    const mutation = object(value, `source_mutations[${index}]`);
    const action = requiredText(
      mutation.action,
      `source_mutations[${index}].action`,
    );
    if (action !== "INSERT" && action !== "UPDATE") {
      throw new Error(`source_mutations[${index}].action is unsupported`);
    }
    const findingId = requiredText(
      mutation.finding_id,
      `source_mutations[${index}].finding_id`,
    );
    const source = parseRegistrySource(
      mutation.source,
      `source_mutations[${index}].source`,
    );
    if (mutationFindingIds.has(findingId)) {
      throw new Error(`Duplicate source mutation finding_id: ${findingId}`);
    }
    if (mutationSourceIds.has(source.source_id)) {
      throw new Error(`Duplicate source mutation source_id: ${source.source_id}`);
    }
    if (
      source.collector_type !== "MANUAL_REVIEW" ||
      source.review_state !== "OFFICIAL_URL_VERIFIED"
    ) {
      throw new Error(
        `${source.source_id} must be MANUAL_REVIEW/OFFICIAL_URL_VERIFIED`,
      );
    }
    mutationFindingIds.add(findingId);
    mutationSourceIds.add(source.source_id);
    return {
      action,
      finding_id: findingId,
      source,
    } satisfies DeepAuditSourceMutation;
  });
  if (!Array.isArray(root.decisions)) {
    throw new Error("decisions must be an array");
  }
  const decisionFindingIds = new Set<string>();
  const decisions = root.decisions.map((value, index) => {
    const decision = object(value, `decisions[${index}]`);
    const findingId = requiredText(
      decision.finding_id,
      `decisions[${index}].finding_id`,
    );
    const classification = requiredText(
      decision.classification,
      `decisions[${index}].classification`,
    );
    const candidateId = requiredText(
      decision.candidate_id,
      `decisions[${index}].candidate_id`,
    );
    const expectedPriorStatus = requiredText(
      decision.expected_prior_status,
      `decisions[${index}].expected_prior_status`,
    );
    const targetStatus = requiredText(
      decision.target_status,
      `decisions[${index}].target_status`,
    );
    if (
      !deepAuditClassifications.includes(
        classification as DeepAuditClassification,
      )
    ) {
      throw new Error(`Unsupported decision classification: ${classification}`);
    }
    if (!/^[a-f0-9]{64}$/.test(candidateId)) {
      throw new Error(`Invalid candidate_id for ${findingId}`);
    }
    if (
      expectedPriorStatus !== "ABSENT" &&
      !discoveryCandidateStatuses.includes(
        expectedPriorStatus as DiscoveryCandidateStatus,
      )
    ) {
      throw new Error(`Unsupported expected prior status: ${expectedPriorStatus}`);
    }
    if (
      !discoveryCandidateStatuses.includes(targetStatus as DiscoveryCandidateStatus)
    ) {
      throw new Error(`Unsupported target status: ${targetStatus}`);
    }
    const expected = decisionExpectation(
      classification as DeepAuditClassification,
    );
    if (expected.status !== targetStatus) {
      throw new Error(
        `${findingId} target status does not match ${classification}`,
      );
    }
    if (decisionFindingIds.has(findingId)) {
      throw new Error(`Duplicate decision finding_id: ${findingId}`);
    }
    const overrideReason =
      decision.override_reason === undefined
        ? undefined
        : requiredText(
            decision.override_reason,
            `decisions[${index}].override_reason`,
          );
    if (
      ["ACCEPTED", "REJECTED", "DUPLICATE"].includes(expectedPriorStatus) &&
      expectedPriorStatus !== targetStatus &&
      overrideReason === undefined
    ) {
      throw new Error(
        `${findingId} changes a terminal/review status without override_reason`,
      );
    }
    decisionFindingIds.add(findingId);
    return {
      finding_id: findingId,
      classification: classification as DeepAuditClassification,
      candidate_id: candidateId,
      expected_prior_status: expectedPriorStatus as ExpectedCandidateStatus,
      target_status: targetStatus as DiscoveryCandidateStatus,
      ...(overrideReason === undefined ? {} : { override_reason: overrideReason }),
    } satisfies DeepAuditDecision;
  });
  return {
    version: "official-source-deep-audit-adjudications-v1",
    pass_id: requiredText(root.pass_id, "pass_id"),
    pass_sha256: passSha256,
    scope_policy: requiredText(root.scope_policy, "scope_policy"),
    expected_counts: expectedCounts,
    source_mutations: sourceMutations,
    decisions,
  };
}

function registryComparable(
  source: RegistrySourceRecord | DatabaseRegistryRow,
): string {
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

function desiredPassRow(pass: DiscoveryPassInput): DatabasePassRow {
  return {
    pass_id: pass.pass_id,
    epoch_id: pass.epoch_id,
    pass_name: pass.pass_name,
    method_family: pass.method_family,
    independence_basis: pass.independence_basis,
    started_at: pass.started_at,
    finished_at: pass.finished_at,
    status: pass.status,
    raw_evidence_json: JSON.stringify(pass.raw_evidence),
    notes: pass.notes,
  };
}

function desiredFindingRows(pass: DiscoveryPassInput): DatabaseFindingRow[] {
  return pass.findings.map((finding) => ({
    pass_id: pass.pass_id,
    finding_id: finding.finding_id,
    canonical_source_id: finding.canonical_source_id,
    name: finding.name,
    normalized_url: finding.url,
    registrable_domain: registrableDomain(finding.url),
    evidence_url: finding.evidence_url,
    disposition: finding.disposition,
    rationale: finding.rationale,
  }));
}

function findingComparable(finding: DatabaseFindingRow): string {
  return JSON.stringify(finding);
}

function candidateReason(
  decision: DeepAuditDecision,
  rationale: string,
): string {
  return [
    `classification=${decision.classification}`,
    rationale,
    ...(decision.override_reason
      ? [`override_reason=${decision.override_reason}`]
      : []),
  ].join("; ");
}

function assertExpectedCounts(
  pass: DiscoveryPassInput,
  adjudications: OfficialSourceDeepAuditAdjudications,
): void {
  const counts = adjudications.expected_counts;
  const statusCount = (status: DiscoveryCandidateStatus): number =>
    adjudications.decisions.filter((decision) => decision.target_status === status)
      .length;
  const actual = {
    findings: pass.findings.length,
    new_source_inserts: adjudications.source_mutations.filter(
      (mutation) => mutation.action === "INSERT",
    ).length,
    existing_source_updates: adjudications.source_mutations.filter(
      (mutation) => mutation.action === "UPDATE",
    ).length,
    accepted_candidates: statusCount("ACCEPTED"),
    duplicate_candidates: statusCount("DUPLICATE"),
    rejected_candidates: statusCount("REJECTED"),
    verifying_candidates: statusCount("VERIFYING"),
  };
  if (JSON.stringify(actual) !== JSON.stringify(counts)) {
    throw new Error(
      `Adjudication expected_counts mismatch: ${JSON.stringify({ expected: counts, actual })}`,
    );
  }
}

export function preflightOfficialSourceDeepAudit(
  database: DatabaseSync,
  registrySources: readonly RegistrySourceRecord[],
  pass: DiscoveryPassInput,
  passText: string,
  adjudications: OfficialSourceDeepAuditAdjudications,
): OfficialSourceDeepAuditPreflight {
  if (pass.pass_id !== adjudications.pass_id) {
    throw new Error("Adjudications target a different discovery pass");
  }
  const passHash = sha256(passText);
  if (passHash !== adjudications.pass_sha256) {
    throw new Error("Discovery pass SHA-256 does not match adjudications");
  }
  assertExpectedCounts(pass, adjudications);
  const epoch = database
    .prepare("SELECT epoch_id FROM census_epoch WHERE epoch_id = ?")
    .get(pass.epoch_id);
  if (!epoch) throw new Error(`Unknown census epoch: ${pass.epoch_id}`);

  const findingsById = new Map(
    pass.findings.map((finding) => [finding.finding_id, finding]),
  );
  if (findingsById.size !== pass.findings.length) {
    throw new Error("Discovery pass contains duplicate finding IDs");
  }
  const decisionsByFinding = new Map(
    adjudications.decisions.map((decision) => [decision.finding_id, decision]),
  );
  if (
    JSON.stringify([...findingsById.keys()].sort()) !==
    JSON.stringify([...decisionsByFinding.keys()].sort())
  ) {
    throw new Error("Adjudication decisions must exactly cover pass findings");
  }
  for (const decision of adjudications.decisions) {
    const finding = findingsById.get(decision.finding_id)!;
    const expected = decisionExpectation(decision.classification);
    if (finding.disposition !== expected.disposition) {
      throw new Error(
        `${decision.finding_id} disposition does not match ${decision.classification}`,
      );
    }
    if (discoveryCandidateId(finding.url) !== decision.candidate_id) {
      throw new Error(`${decision.finding_id} candidate_id does not match URL host`);
    }
  }

  const mutationByFinding = new Map(
    adjudications.source_mutations.map((mutation) => [
      mutation.finding_id,
      mutation,
    ]),
  );
  const expectedMutationFindings = adjudications.decisions
    .filter((decision) =>
      [
        "NEW_SOURCE",
        "CHILD_SOURCE",
        "EXISTING_SOURCE_EVIDENCE_UPDATE",
      ].includes(decision.classification),
    )
    .map((decision) => decision.finding_id)
    .sort();
  if (
    JSON.stringify([...mutationByFinding.keys()].sort()) !==
    JSON.stringify(expectedMutationFindings)
  ) {
    throw new Error("Source mutations must exactly cover official source decisions");
  }
  for (const decision of adjudications.decisions) {
    const mutation = mutationByFinding.get(decision.finding_id);
    if (!mutation) continue;
    const finding = findingsById.get(decision.finding_id)!;
    if (finding.canonical_source_id !== mutation.source.source_id) {
      throw new Error(
        `${decision.finding_id} canonical source does not match source mutation`,
      );
    }
    const expectedAction =
      decision.classification === "EXISTING_SOURCE_EVIDENCE_UPDATE"
        ? "UPDATE"
        : "INSERT";
    if (mutation.action !== expectedAction) {
      throw new Error(
        `${decision.finding_id} must use source mutation ${expectedAction}`,
      );
    }
  }

  const registryIds = registrySources.map((source) => source.source_id);
  if (new Set(registryIds).size !== registryIds.length) {
    throw new Error("Registry JSON contains duplicate source IDs");
  }
  const databaseRegistry = database
    .prepare(
      `SELECT source_id, name, official_owner, base_url, authority_level,
              collector_type, enumeration_url, auth_env_var, review_state,
              enabled, discovered_from, notes
       FROM source_registry ORDER BY source_id`,
    )
    .all() as unknown as DatabaseRegistryRow[];
  const fileById = new Map(registrySources.map((source) => [source.source_id, source]));
  const databaseById = new Map(
    databaseRegistry.map((source) => [source.source_id, source]),
  );
  if (
    JSON.stringify([...fileById.keys()].sort()) !==
    JSON.stringify([...databaseById.keys()].sort())
  ) {
    throw new Error("Registry JSON and SQLite source_registry ID sets diverge");
  }

  let sourceInsertCount = 0;
  let sourceUpdateCount = 0;
  const nextRegistry = [...registrySources];
  const nextById = new Map(nextRegistry.map((source) => [source.source_id, source]));
  for (const mutation of adjudications.source_mutations) {
    const fileSource = fileById.get(mutation.source.source_id);
    const databaseSource = databaseById.get(mutation.source.source_id);
    if ((fileSource === undefined) !== (databaseSource === undefined)) {
      throw new Error(
        `Source exists in only one registry representation: ${mutation.source.source_id}`,
      );
    }
    if (mutation.action === "INSERT") {
      if (fileSource === undefined) {
        sourceInsertCount += 1;
        nextRegistry.push(mutation.source);
        nextById.set(mutation.source.source_id, mutation.source);
      } else if (
        registryComparable(fileSource) !== registryComparable(mutation.source) ||
        registryComparable(databaseSource!) !== registryComparable(mutation.source)
      ) {
        throw new Error(`INSERT source_id collision: ${mutation.source.source_id}`);
      }
    } else {
      if (fileSource === undefined || databaseSource === undefined) {
        throw new Error(`UPDATE source is absent: ${mutation.source.source_id}`);
      }
      if (registryComparable(fileSource) !== registryComparable(databaseSource)) {
        throw new Error(
          `UPDATE source JSON/SQLite drift: ${mutation.source.source_id}`,
        );
      }
      if (registryComparable(fileSource) !== registryComparable(mutation.source)) {
        sourceUpdateCount += 1;
        const index = nextRegistry.findIndex(
          (source) => source.source_id === mutation.source.source_id,
        );
        nextRegistry[index] = mutation.source;
        nextById.set(mutation.source.source_id, mutation.source);
      }
    }
  }
  for (const finding of pass.findings) {
    if (
      finding.canonical_source_id !== null &&
      !nextById.has(finding.canonical_source_id)
    ) {
      throw new Error(
        `Finding references source absent after mutations: ${finding.canonical_source_id}`,
      );
    }
  }

  const desiredPass = desiredPassRow(pass);
  const existingPass = database
    .prepare(
      `SELECT pass_id, epoch_id, pass_name, method_family, independence_basis,
              started_at, finished_at, status, raw_evidence_json, notes
       FROM source_discovery_pass WHERE pass_id = ?`,
    )
    .get(pass.pass_id) as DatabasePassRow | undefined;
  let passInsertCount = 0;
  let findingInsertCount = 0;
  const desiredFindings = desiredFindingRows(pass);
  if (existingPass === undefined) {
    passInsertCount = 1;
    const existingFindingCount = Number(
      database
        .prepare(
          "SELECT COUNT(*) AS count FROM source_discovery_finding WHERE pass_id = ?",
        )
        .get(pass.pass_id)!.count,
    );
    if (existingFindingCount !== 0) {
      throw new Error("Findings exist without their discovery pass");
    }
    findingInsertCount = desiredFindings.length;
  } else {
    if (JSON.stringify(existingPass) !== JSON.stringify(desiredPass)) {
      throw new Error(`Immutable discovery pass collision: ${pass.pass_id}`);
    }
    const existingFindings = database
      .prepare(
        `SELECT pass_id, finding_id, canonical_source_id, name, normalized_url,
                registrable_domain, evidence_url, disposition, rationale
         FROM source_discovery_finding WHERE pass_id = ? ORDER BY finding_id`,
      )
      .all(pass.pass_id) as unknown as DatabaseFindingRow[];
    const desiredSorted = [...desiredFindings].sort((a, b) =>
      a.finding_id.localeCompare(b.finding_id),
    );
    if (
      JSON.stringify(existingFindings.map(findingComparable)) !==
      JSON.stringify(desiredSorted.map(findingComparable))
    ) {
      throw new Error(`Immutable discovery finding collision: ${pass.pass_id}`);
    }
  }

  const candidateRows = database
    .prepare(
      `SELECT candidate_id, name, url, discovered_from, status, reason
       FROM source_discovery_candidate`,
    )
    .all() as unknown as CandidateRow[];
  const candidateById = new Map(
    candidateRows.map((candidate) => [candidate.candidate_id, candidate]),
  );
  const candidateTargets: CandidateTarget[] = adjudications.decisions.map(
    (decision) => {
      const finding = findingsById.get(decision.finding_id)!;
      return {
        candidate_id: decision.candidate_id,
        name: finding.name,
        url: finding.url,
        discovered_from: `source_discovery_pass:${pass.pass_id}`,
        status: decision.target_status,
        reason: candidateReason(decision, finding.rationale),
        expected_prior_status: decision.expected_prior_status,
      };
    },
  );
  if (new Set(candidateTargets.map((target) => target.candidate_id)).size !== candidateTargets.length) {
    throw new Error(
      "Multiple findings map to one host-level candidate with ambiguous metadata",
    );
  }
  let candidateInsertCount = 0;
  let candidateUpdateCount = 0;
  for (const target of candidateTargets) {
    const current = candidateById.get(target.candidate_id);
    if (!current) {
      if (target.expected_prior_status !== "ABSENT") {
        throw new Error(
          `Expected existing candidate ${target.candidate_id} with status ${target.expected_prior_status}`,
        );
      }
      candidateInsertCount += 1;
      continue;
    }
    if (
      current.status !== target.status &&
      current.status !== target.expected_prior_status
    ) {
      throw new Error(
        `Candidate prior status mismatch for ${target.candidate_id}: ${current.status}`,
      );
    }
    if (
      current.status !== target.status ||
      current.name !== target.name ||
      current.url !== target.url ||
      current.discovered_from !== target.discovered_from ||
      current.reason !== target.reason
    ) {
      candidateUpdateCount += 1;
    }
  }

  const candidateStatusCounts = Object.fromEntries(
    discoveryCandidateStatuses.map((status) => [
      status,
      candidateTargets.filter((target) => target.status === status).length,
    ]),
  ) as Record<DiscoveryCandidateStatus, number>;
  return {
    pass_id: pass.pass_id,
    pass_sha256: passHash,
    finding_count: pass.findings.length,
    source_insert_count: sourceInsertCount,
    source_update_count: sourceUpdateCount,
    pass_insert_count: passInsertCount,
    finding_insert_count: findingInsertCount,
    candidate_insert_count: candidateInsertCount,
    candidate_update_count: candidateUpdateCount,
    candidate_status_counts: candidateStatusCounts,
    already_applied:
      sourceInsertCount === 0 &&
      sourceUpdateCount === 0 &&
      passInsertCount === 0 &&
      findingInsertCount === 0 &&
      candidateInsertCount === 0 &&
      candidateUpdateCount === 0,
    next_registry: nextRegistry,
    source_mutations: adjudications.source_mutations,
    candidate_targets: candidateTargets,
  };
}

function publicPreflight(
  preflight: OfficialSourceDeepAuditPreflight,
): Omit<
  OfficialSourceDeepAuditPreflight,
  "next_registry" | "source_mutations" | "candidate_targets"
> {
  const {
    next_registry: _nextRegistry,
    source_mutations: _sourceMutations,
    candidate_targets: _candidateTargets,
    ...publicValue
  } = preflight;
  return publicValue;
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
        // A receipt backup is recoverable and does not invalidate the commit.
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

function insertOrUpdateSources(
  database: DatabaseSync,
  mutations: readonly DeepAuditSourceMutation[],
  appliedAt: string,
): void {
  const insert = database.prepare(
    `INSERT INTO source_registry (
       source_id, name, official_owner, base_url, authority_level,
       collector_type, enumeration_url, auth_env_var, review_state,
       enabled, discovered_from, notes, last_checked_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const update = database.prepare(
    `UPDATE source_registry
     SET name = ?, official_owner = ?, base_url = ?, authority_level = ?,
         collector_type = ?, enumeration_url = ?, auth_env_var = ?,
         review_state = ?, enabled = ?, discovered_from = ?, notes = ?,
         last_checked_at = ?
     WHERE source_id = ?`,
  );
  for (const mutation of mutations) {
    const source = mutation.source;
    const existing = database
      .prepare(
        `SELECT source_id, name, official_owner, base_url, authority_level,
                collector_type, enumeration_url, auth_env_var, review_state,
                enabled, discovered_from, notes
         FROM source_registry WHERE source_id = ?`,
      )
      .get(source.source_id) as DatabaseRegistryRow | undefined;
    if (!existing) {
      insert.run(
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
        appliedAt,
      );
    } else if (registryComparable(existing) !== registryComparable(source)) {
      update.run(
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
        appliedAt,
        source.source_id,
      );
    }
  }
}

function insertPassAndFindings(
  database: DatabaseSync,
  pass: DiscoveryPassInput,
): void {
  const exists = database
    .prepare("SELECT pass_id FROM source_discovery_pass WHERE pass_id = ?")
    .get(pass.pass_id);
  if (exists) return;
  database
    .prepare(
      `INSERT INTO source_discovery_pass (
         pass_id, epoch_id, pass_name, method_family, independence_basis,
         started_at, finished_at, status, raw_evidence_json, notes
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      pass.pass_id,
      pass.epoch_id,
      pass.pass_name,
      pass.method_family,
      pass.independence_basis,
      pass.started_at,
      pass.finished_at,
      pass.status,
      JSON.stringify(pass.raw_evidence),
      pass.notes,
    );
  const insertFinding = database.prepare(
    `INSERT INTO source_discovery_finding (
       pass_id, finding_id, canonical_source_id, name, normalized_url,
       registrable_domain, evidence_url, disposition, rationale
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const finding of desiredFindingRows(pass)) {
    insertFinding.run(
      finding.pass_id,
      finding.finding_id,
      finding.canonical_source_id,
      finding.name,
      finding.normalized_url,
      finding.registrable_domain,
      finding.evidence_url,
      finding.disposition,
      finding.rationale,
    );
  }
}

function upsertCandidates(
  database: DatabaseSync,
  targets: readonly CandidateTarget[],
  appliedAt: string,
): void {
  const insert = database.prepare(
    `INSERT INTO source_discovery_candidate (
       candidate_id, name, url, discovered_from, status, reason,
       first_seen_at, last_reviewed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const update = database.prepare(
    `UPDATE source_discovery_candidate
     SET name = ?, url = ?, discovered_from = ?, status = ?, reason = ?,
         last_reviewed_at = ?
     WHERE candidate_id = ?`,
  );
  for (const target of targets) {
    const exists = database
      .prepare(
        `SELECT candidate_id, name, url, discovered_from, status, reason
         FROM source_discovery_candidate WHERE candidate_id = ?`,
      )
      .get(target.candidate_id) as CandidateRow | undefined;
    if (!exists) {
      insert.run(
        target.candidate_id,
        target.name,
        target.url,
        target.discovered_from,
        target.status,
        target.reason,
        appliedAt,
        appliedAt,
      );
    } else if (
      exists.name !== target.name ||
      exists.url !== target.url ||
      exists.discovered_from !== target.discovered_from ||
      exists.status !== target.status ||
      exists.reason !== target.reason
    ) {
      update.run(
        target.name,
        target.url,
        target.discovered_from,
        target.status,
        target.reason,
        appliedAt,
        target.candidate_id,
      );
    }
  }
}

export function executeOfficialSourceDeepAudit(
  options: ExecuteOfficialSourceDeepAuditOptions,
): ExecuteOfficialSourceDeepAuditResult {
  const registryBefore = readFileSync(options.registryPath, "utf8");
  const registrySources = JSON.parse(registryBefore) as RegistrySourceRecord[];
  let preflight = preflightOfficialSourceDeepAudit(
    options.database,
    registrySources,
    options.pass,
    options.passText,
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
    preflight.source_insert_count + preflight.source_update_count > 0
      ? `${JSON.stringify(preflight.next_registry, null, 2)}\n`
      : registryBefore;
  const registryTempPath = `${options.registryPath}.deep-audit-${process.pid}-${Date.now()}`;
  const registryBackupPath = `${options.registryPath}.deep-audit-backup-${process.pid}-${Date.now()}`;
  writeFileSync(registryTempPath, registryAfter, "utf8");
  let transactionOpen = false;
  let registrySwapped = false;
  try {
    options.database.exec("BEGIN IMMEDIATE");
    transactionOpen = true;
    if (readFileSync(options.registryPath, "utf8") !== registryBefore) {
      throw new Error("Registry file changed after preflight");
    }
    preflight = preflightOfficialSourceDeepAudit(
      options.database,
      JSON.parse(registryBefore) as RegistrySourceRecord[],
      options.pass,
      options.passText,
      options.adjudications,
    );
    registryAfter =
      preflight.source_insert_count + preflight.source_update_count > 0
        ? `${JSON.stringify(preflight.next_registry, null, 2)}\n`
        : registryBefore;

    insertOrUpdateSources(
      options.database,
      preflight.source_mutations,
      options.appliedAt,
    );
    insertPassAndFindings(options.database, options.pass);
    upsertCandidates(
      options.database,
      preflight.candidate_targets,
      options.appliedAt,
    );

    if (registryAfter !== registryBefore) {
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
    registrySwapped = false;
    if (existsSync(registryBackupPath)) {
      try {
        unlinkSync(registryBackupPath);
      } catch {
        // The committed DB and installed registry remain authoritative.
      }
    }
  } catch (error) {
    if (transactionOpen) options.database.exec("ROLLBACK");
    if (registrySwapped && existsSync(registryBackupPath)) {
      if (existsSync(options.registryPath)) unlinkSync(options.registryPath);
      renameSync(registryBackupPath, options.registryPath);
    }
    if (existsSync(registryTempPath)) unlinkSync(registryTempPath);
    throw error;
  }

  const receipt: OfficialSourceDeepAuditApplyReceipt = {
    version: "official-source-deep-audit-apply-receipt-v1",
    applied_at: options.appliedAt,
    pass_id: options.pass.pass_id,
    pass_sha256: sha256(options.passText),
    adjudication_sha256: stableObjectHash(options.adjudications),
    registry_before_sha256: sha256(registryBefore),
    registry_after_sha256: sha256(registryAfter),
    finding_count: preflight.finding_count,
    source_insert_count: preflight.source_insert_count,
    source_update_count: preflight.source_update_count,
    pass_insert_count: preflight.pass_insert_count,
    finding_insert_count: preflight.finding_insert_count,
    candidate_insert_count: preflight.candidate_insert_count,
    candidate_update_count: preflight.candidate_update_count,
    already_applied: preflight.already_applied,
  };
  atomicWrite(options.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return {
    mode: "APPLIED",
    preflight: publicPreflight(preflight),
    receipt,
  };
}
