import { createHash } from "node:crypto";

export const discoveryPassStatuses = [
  "RUNNING",
  "PARTIAL",
  "COMPLETE",
  "FAILED",
] as const;
export type DiscoveryPassStatus = (typeof discoveryPassStatuses)[number];

export const discoveryDispositions = [
  "IN_SCOPE",
  "OUT_OF_SCOPE",
  "DUPLICATE",
  "UNRESOLVED",
] as const;
export type DiscoveryDisposition = (typeof discoveryDispositions)[number];

export interface DiscoveryFindingInput {
  finding_id: string;
  canonical_source_id: string | null;
  name: string;
  url: string;
  evidence_url: string;
  disposition: DiscoveryDisposition;
  rationale: string;
}

export interface DiscoveryPassInput {
  version: "source-discovery-pass-v1";
  pass_id: string;
  epoch_id: string;
  pass_name: string;
  method_family: string;
  independence_basis: string;
  started_at: string;
  finished_at: string | null;
  status: DiscoveryPassStatus;
  raw_evidence: unknown[];
  notes: string;
  findings: DiscoveryFindingInput[];
}

export interface DiscoveryPassForComparison {
  pass_id: string;
  method_family: string;
  status: DiscoveryPassStatus;
  findings: Array<{
    finding_id: string;
    canonical_source_id: string | null;
    disposition: DiscoveryDisposition;
  }>;
}

export interface DiscoveryComparison {
  shared: string[];
  left_only: string[];
  right_only: string[];
  unresolved_findings: Array<{
    pass_id: string;
    finding_id: string;
  }>;
  eligible_independent_complete_passes: boolean;
  status: "OPEN" | "RESOLVED";
}

export interface DiscoveryRepeatComparison {
  shared_unchanged: string[];
  older_only: string[];
  newer_only: string[];
  changed: Array<{
    finding_id: string;
    older_disposition: DiscoveryDisposition;
    newer_disposition: DiscoveryDisposition;
    older_canonical_source_id: string | null;
    newer_canonical_source_id: string | null;
  }>;
  eligible_same_method_complete_passes: boolean;
  status: "STABLE" | "CHANGED";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(
  record: Record<string, unknown>,
  key: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value.trim();
}

function optionalNullableString(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${key} must be null or a non-empty string`);
  }
  return value.trim();
}

function isoTimestamp(value: string, key: string): string {
  if (Number.isNaN(Date.parse(value))) {
    throw new Error(`${key} must be an ISO-compatible timestamp`);
  }
  return value;
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function discoveryCandidateId(rawUrl: string): string {
  const hostname = new URL(normalizeDiscoveryUrl(rawUrl)).hostname.toLowerCase();
  return sha256(`source-discovery-candidate-host\0${hostname}`);
}

export function normalizeDiscoveryUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Discovery URL must use http(s): ${rawUrl}`);
  }
  url.protocol = "https:";
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (
      key.toLowerCase().startsWith("utm_") ||
      ["fbclid", "gclid"].includes(key.toLowerCase())
    ) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();
  if (url.pathname !== "/") {
    url.pathname = url.pathname.replace(/\/+$/, "");
  }
  return url.toString();
}

export function registrableDomain(rawUrl: string): string {
  const hostname = new URL(normalizeDiscoveryUrl(rawUrl)).hostname;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return hostname;
  const labels = hostname.split(".");
  if (labels.length <= 2) return hostname;
  const publicSecondLevel = new Set([
    "ac.kr",
    "co.kr",
    "go.kr",
    "mil.kr",
    "ne.kr",
    "or.kr",
    "pe.kr",
    "re.kr",
    "co.jp",
    "co.uk",
    "org.uk",
  ]);
  const lastTwo = labels.slice(-2).join(".");
  return publicSecondLevel.has(lastTwo)
    ? labels.slice(-3).join(".")
    : lastTwo;
}

export function parseDiscoveryPass(value: unknown): DiscoveryPassInput {
  if (!isRecord(value)) throw new Error("Discovery pass must be an object");
  if (value.version !== "source-discovery-pass-v1") {
    throw new Error("version must be source-discovery-pass-v1");
  }
  const status = requiredString(value, "status");
  if (!discoveryPassStatuses.includes(status as DiscoveryPassStatus)) {
    throw new Error(`Unsupported discovery pass status: ${status}`);
  }
  const methodFamily = requiredString(value, "method_family");
  if (!/^[A-Z][A-Z0-9_]{2,80}$/.test(methodFamily)) {
    throw new Error(
      "method_family must be a stable uppercase identifier with at least 3 characters",
    );
  }
  const rawFindings = value.findings;
  if (!Array.isArray(rawFindings)) throw new Error("findings must be an array");
  const findingIds = new Set<string>();
  const inScopeSourceIds = new Set<string>();
  const findings = rawFindings.map((rawFinding, index) => {
    if (!isRecord(rawFinding)) {
      throw new Error(`findings[${index}] must be an object`);
    }
    const disposition = requiredString(rawFinding, "disposition");
    if (
      !discoveryDispositions.includes(disposition as DiscoveryDisposition)
    ) {
      throw new Error(
        `findings[${index}] has unsupported disposition: ${disposition}`,
      );
    }
    const findingId = requiredString(rawFinding, "finding_id");
    if (findingIds.has(findingId)) {
      throw new Error(`Duplicate finding_id: ${findingId}`);
    }
    findingIds.add(findingId);
    const canonicalSourceId = optionalNullableString(
      rawFinding,
      "canonical_source_id",
    );
    if (
      (disposition === "IN_SCOPE" || disposition === "DUPLICATE") &&
      canonicalSourceId === null
    ) {
      throw new Error(
        `findings[${index}] ${disposition} requires canonical_source_id`,
      );
    }
    if (disposition === "IN_SCOPE" && canonicalSourceId !== null) {
      if (inScopeSourceIds.has(canonicalSourceId)) {
        throw new Error(
          `Duplicate IN_SCOPE canonical_source_id: ${canonicalSourceId}`,
        );
      }
      inScopeSourceIds.add(canonicalSourceId);
    }
    return {
      finding_id: findingId,
      canonical_source_id: canonicalSourceId,
      name: requiredString(rawFinding, "name"),
      url: normalizeDiscoveryUrl(requiredString(rawFinding, "url")),
      evidence_url: normalizeDiscoveryUrl(
        requiredString(rawFinding, "evidence_url"),
      ),
      disposition: disposition as DiscoveryDisposition,
      rationale:
        typeof rawFinding.rationale === "string"
          ? rawFinding.rationale.trim()
          : "",
    };
  });
  const rawEvidence = value.raw_evidence;
  if (!Array.isArray(rawEvidence)) {
    throw new Error("raw_evidence must be an array");
  }
  const finishedAt =
    value.finished_at === null
      ? null
      : isoTimestamp(requiredString(value, "finished_at"), "finished_at");
  if (status === "COMPLETE" && finishedAt === null) {
    throw new Error("A COMPLETE pass requires finished_at");
  }
  return {
    version: "source-discovery-pass-v1",
    pass_id: requiredString(value, "pass_id"),
    epoch_id: requiredString(value, "epoch_id"),
    pass_name: requiredString(value, "pass_name"),
    method_family: methodFamily,
    independence_basis: requiredString(value, "independence_basis"),
    started_at: isoTimestamp(
      requiredString(value, "started_at"),
      "started_at",
    ),
    finished_at: finishedAt,
    status: status as DiscoveryPassStatus,
    raw_evidence: rawEvidence,
    notes: typeof value.notes === "string" ? value.notes : "",
    findings,
  };
}

export function compareDiscoveryPasses(
  left: DiscoveryPassForComparison,
  right: DiscoveryPassForComparison,
): DiscoveryComparison {
  const leftSet = new Set(
    left.findings.flatMap((finding) =>
      finding.disposition === "IN_SCOPE" && finding.canonical_source_id
        ? [finding.canonical_source_id]
        : [],
    ),
  );
  const rightSet = new Set(
    right.findings.flatMap((finding) =>
      finding.disposition === "IN_SCOPE" && finding.canonical_source_id
        ? [finding.canonical_source_id]
        : [],
    ),
  );
  const shared = [...leftSet].filter((id) => rightSet.has(id)).sort();
  const leftOnly = [...leftSet].filter((id) => !rightSet.has(id)).sort();
  const rightOnly = [...rightSet].filter((id) => !leftSet.has(id)).sort();
  const unresolvedFindings = [left, right]
    .flatMap((pass) =>
      pass.findings
        .filter((finding) => finding.disposition === "UNRESOLVED")
        .map((finding) => ({
          pass_id: pass.pass_id,
          finding_id: finding.finding_id,
        })),
    )
    .sort((a, b) =>
      `${a.pass_id}\0${a.finding_id}`.localeCompare(
        `${b.pass_id}\0${b.finding_id}`,
      ),
    );
  const eligibleIndependentCompletePasses =
    left.status === "COMPLETE" &&
    right.status === "COMPLETE" &&
    left.method_family !== right.method_family;
  const status =
    eligibleIndependentCompletePasses &&
    leftOnly.length === 0 &&
    rightOnly.length === 0 &&
    unresolvedFindings.length === 0
      ? "RESOLVED"
      : "OPEN";
  return {
    shared,
    left_only: leftOnly,
    right_only: rightOnly,
    unresolved_findings: unresolvedFindings,
    eligible_independent_complete_passes: eligibleIndependentCompletePasses,
    status,
  };
}

export function compareDiscoveryPassRepeats(
  older: DiscoveryPassForComparison,
  newer: DiscoveryPassForComparison,
): DiscoveryRepeatComparison {
  const olderById = new Map(
    older.findings.map((finding) => [finding.finding_id, finding]),
  );
  const newerById = new Map(
    newer.findings.map((finding) => [finding.finding_id, finding]),
  );
  const olderOnly = [...olderById.keys()]
    .filter((findingId) => !newerById.has(findingId))
    .sort();
  const newerOnly = [...newerById.keys()]
    .filter((findingId) => !olderById.has(findingId))
    .sort();
  const sharedUnchanged: string[] = [];
  const changed: DiscoveryRepeatComparison["changed"] = [];
  for (const findingId of [...olderById.keys()]
    .filter((id) => newerById.has(id))
    .sort()) {
    const olderFinding = olderById.get(findingId)!;
    const newerFinding = newerById.get(findingId)!;
    if (
      olderFinding.disposition === newerFinding.disposition &&
      olderFinding.canonical_source_id === newerFinding.canonical_source_id
    ) {
      sharedUnchanged.push(findingId);
    } else {
      changed.push({
        finding_id: findingId,
        older_disposition: olderFinding.disposition,
        newer_disposition: newerFinding.disposition,
        older_canonical_source_id: olderFinding.canonical_source_id,
        newer_canonical_source_id: newerFinding.canonical_source_id,
      });
    }
  }
  const eligibleSameMethodCompletePasses =
    older.status === "COMPLETE" &&
    newer.status === "COMPLETE" &&
    older.method_family === newer.method_family &&
    older.pass_id !== newer.pass_id;
  const status =
    eligibleSameMethodCompletePasses &&
    olderOnly.length === 0 &&
    newerOnly.length === 0 &&
    changed.length === 0
      ? "STABLE"
      : "CHANGED";
  return {
    shared_unchanged: sharedUnchanged,
    older_only: olderOnly,
    newer_only: newerOnly,
    changed,
    eligible_same_method_complete_passes: eligibleSameMethodCompletePasses,
    status,
  };
}
