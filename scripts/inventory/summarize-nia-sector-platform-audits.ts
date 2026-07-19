import { readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import { compactTimestamp, repositoryRoot, utcNow } from "./db.js";
import {
  canonicalNiaAuditSignature,
  niaPlatformDefinitions,
  type NiaPlatformDecision,
} from "./nia-sector-platform-audit-lib.js";

interface ProbeResult {
  requested_url: string;
  final_url: string | null;
  status: number | null;
  expected_marker_match: boolean;
  error: string | null;
}

interface DirectEnumeration {
  status: "EXACT" | "BLOCKED";
  reported_total: number | null;
  enumerated_rows: number | null;
  unique_ids: number | null;
  count_delta: number | null;
  duplicate_ids: string[];
  id_sha256: string | null;
  delta_vs_one_window: number | null;
  blocker: string | null;
}

interface AuditPlatform {
  id: string;
  name: string;
  decision: NiaPlatformDecision;
  historic_url: string;
  current_url: string | null;
  aliases: string[];
  blocker: string | null;
  one_window: {
    platform_name: string | null;
    listed: boolean;
    reported_total: number | null;
    enumerated_rows: number | null;
    unique_dataset_ids: number | null;
    count_delta: number | null;
    duplicate_dataset_ids: string[];
    dataset_id_sha256: string | null;
  };
  direct_enumeration: DirectEnumeration;
  probes: ProbeResult[];
}

interface AuditSnapshot {
  version: "nia-sector-platform-current-audit-v1";
  pass_id: string;
  bounded_universe: {
    integrated_map: number;
    sector_platforms: number;
    total: number;
    missing_page_84_hosts: string[];
    unexpected_page_84_hosts: string[];
  };
  one_window: {
    reported_platforms: number;
    file_product_count: number;
    api_product_count: number;
    product_count_sum: number;
    search_index_count: number;
    search_index_enumerated_rows: number;
    search_index_unique_dataset_ids: number;
    search_index_count_delta: number;
    search_index_duplicate_dataset_ids: string[];
    search_index_dataset_id_sha256: string;
    search_minus_product_count: number;
  };
  reconciliation: {
    exact_one_window_enumerations: number;
    exact_direct_enumerations: number;
    sector_vs_overall_counts: Array<{
      platform_id: string;
      delta: number;
    }>;
    sector_vs_overall_mismatches: unknown[];
    zero_metadata_platforms: string[];
    direct_expected_marker_active: number;
    all_platforms_audited: boolean;
    signature_sha256: string;
  };
  platforms: AuditPlatform[];
  raw_evidence: Array<{
    official_url?: string;
    path?: string;
    sha256?: string;
  }>;
}

interface ProposalEntry {
  proposed_source_id: string;
  enabled: boolean;
  decision: NiaPlatformDecision;
  one_window_platform_name: string | null;
}

interface ProposalFile {
  version: "source-registry-proposals-v1";
  source_audit_pass_id: string;
  entries: ProposalEntry[];
}

function readObject(path: string): Record<string, unknown> {
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} is not a JSON object`);
  }
  return value as Record<string, unknown>;
}

function readSnapshot(path: string): AuditSnapshot {
  const value = readObject(path) as unknown as Partial<AuditSnapshot>;
  if (
    value.version !== "nia-sector-platform-current-audit-v1" ||
    typeof value.pass_id !== "string" ||
    !Array.isArray(value.platforms) ||
    !value.bounded_universe ||
    !value.one_window ||
    !value.reconciliation ||
    !Array.isArray(value.raw_evidence)
  ) {
    throw new Error(`${path} is not a supported NIA sector-platform audit`);
  }
  return value as AuditSnapshot;
}

function readProposals(path: string): ProposalFile {
  const value = readObject(path) as unknown as Partial<ProposalFile>;
  if (
    value.version !== "source-registry-proposals-v1" ||
    typeof value.source_audit_pass_id !== "string" ||
    !Array.isArray(value.entries)
  ) {
    throw new Error(`${path} is not a supported source proposal file`);
  }
  return value as ProposalFile;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function uniqueDuplicates(values: string[]): string[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([value]) => value)
    .sort();
}

function snapshotSignature(snapshot: AuditSnapshot): string {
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

const olderPassId = process.argv[2];
const newerPassId = process.argv[3];
if (!olderPassId || !newerPassId) {
  throw new Error(
    "Usage: summarize-nia-sector-platform-audits.ts <older-pass-id> <newer-pass-id>",
  );
}
assert(olderPassId !== newerPassId, "Synthesis requires two distinct pass IDs");

const auditDirectory = resolve(
  repositoryRoot,
  "inventory/discovery/nia-sector-platform-audits",
);
const olderPath = resolve(auditDirectory, `${olderPassId}.json`);
const newerPath = resolve(auditDirectory, `${newerPassId}.json`);
const proposalPath = resolve(
  repositoryRoot,
  "inventory/discovery/proposals",
  `${newerPassId}-source-registry-proposals.json`,
);
const older = readSnapshot(olderPath);
const newer = readSnapshot(newerPath);
const proposals = readProposals(proposalPath);
assert(older.pass_id === olderPassId, "Older snapshot pass ID/path mismatch");
assert(newer.pass_id === newerPassId, "Newer snapshot pass ID/path mismatch");
assert(
  proposals.source_audit_pass_id === newerPassId,
  "Proposal pass ID does not match the newer snapshot",
);

const expectedPlatformIds = niaPlatformDefinitions.map(({ id }) => id).sort();
const actualPlatformIds = newer.platforms.map(({ id }) => id).sort();
const olderPlatformIds = older.platforms.map(({ id }) => id).sort();
const missingPlatformIds = expectedPlatformIds.filter(
  (id) => !actualPlatformIds.includes(id),
);
const unexpectedPlatformIds = actualPlatformIds.filter(
  (id) => !expectedPlatformIds.includes(id),
);
const duplicatePlatformIds = uniqueDuplicates(actualPlatformIds);
assert(expectedPlatformIds.length === 22, "Static bounded universe is not 22");
assert(
  JSON.stringify(olderPlatformIds) === JSON.stringify(expectedPlatformIds),
  "Older pass does not cover the exact 22-platform bounded universe",
);
assert(missingPlatformIds.length === 0, "Newer pass is missing platform IDs");
assert(unexpectedPlatformIds.length === 0, "Newer pass has unexpected platform IDs");
assert(duplicatePlatformIds.length === 0, "Newer pass has duplicate platform IDs");
assert(
  newer.bounded_universe.integrated_map === 1 &&
    newer.bounded_universe.sector_platforms === 21 &&
    newer.bounded_universe.total === 22,
  "Stored bounded-universe counts are not 1 + 21 = 22",
);
assert(
  newer.bounded_universe.missing_page_84_hosts.length === 0 &&
    newer.bounded_universe.unexpected_page_84_hosts.length === 0,
  "Official brochure host reconciliation has a delta",
);

const olderSignature = snapshotSignature(older);
const newerSignature = snapshotSignature(newer);
assert(
  olderSignature === older.reconciliation.signature_sha256,
  "Older snapshot stored signature mismatch",
);
assert(
  newerSignature === newer.reconciliation.signature_sha256,
  "Newer snapshot stored signature mismatch",
);
assert(olderSignature === newerSignature, "Repeat audit signature changed");

const newerById = new Map(newer.platforms.map((platform) => [platform.id, platform]));
const repeatChangedIds = older.platforms
  .filter((platform) => {
    const current = newerById.get(platform.id);
    return (
      !current ||
      platform.decision !== current.decision ||
      platform.current_url !== current.current_url ||
      JSON.stringify([...new Set(platform.aliases)].sort()) !==
        JSON.stringify([...new Set(current.aliases)].sort()) ||
      platform.one_window.reported_total !== current.one_window.reported_total ||
      platform.one_window.dataset_id_sha256 !==
        current.one_window.dataset_id_sha256
    );
  })
  .map(({ id }) => id)
  .sort();
assert(repeatChangedIds.length === 0, "Repeat audit has per-platform deltas");

const expectedProposalByPlatformId = new Map(
  expectedPlatformIds.map((id) => [
    id,
    id === "integrated-map" ? "nia-one-window" : `nia-sector-${id}`,
  ]),
);
const expectedProposalIds = [...expectedProposalByPlatformId.values()].sort();
const actualProposalIds = proposals.entries
  .map(({ proposed_source_id }) => proposed_source_id)
  .sort();
const missingProposalIds = expectedProposalIds.filter(
  (id) => !actualProposalIds.includes(id),
);
const unexpectedProposalIds = actualProposalIds.filter(
  (id) => !expectedProposalIds.includes(id),
);
const duplicateProposalIds = uniqueDuplicates(actualProposalIds);
assert(missingProposalIds.length === 0, "Source proposals are missing entries");
assert(unexpectedProposalIds.length === 0, "Source proposals have unexpected entries");
assert(duplicateProposalIds.length === 0, "Source proposals have duplicate IDs");
assert(
  proposals.entries.every(({ enabled }) => enabled === false),
  "Proposal-only audit must not enable registry sources",
);
const proposalById = new Map(
  proposals.entries.map((entry) => [entry.proposed_source_id, entry]),
);
for (const [platformId, proposalId] of expectedProposalByPlatformId) {
  const platform = newerById.get(platformId);
  const proposal = proposalById.get(proposalId);
  assert(platform, `Missing audited platform ${platformId}`);
  assert(proposal, `Missing proposal ${proposalId}`);
  assert(
    proposal.decision === platform.decision,
    `${proposalId} decision does not match audit snapshot`,
  );
}

assert(newer.reconciliation.all_platforms_audited, "Audit did not cover all platforms");
assert(
  newer.reconciliation.exact_one_window_enumerations === 22,
  "Expected overall plus 21 exact One-window enumerations",
);
assert(
  newer.reconciliation.sector_vs_overall_counts.length === 21 &&
    newer.reconciliation.sector_vs_overall_counts.every(({ delta }) => delta === 0) &&
    newer.reconciliation.sector_vs_overall_mismatches.length === 0,
  "Sector query counts do not reconcile with the overall PIT enumeration",
);
assert(
  newer.one_window.search_index_count ===
      newer.one_window.search_index_enumerated_rows &&
    newer.one_window.search_index_count ===
      newer.one_window.search_index_unique_dataset_ids &&
    newer.one_window.search_index_count_delta === 0 &&
    newer.one_window.search_index_duplicate_dataset_ids.length === 0,
  "One-window search-index total/rows/unique IDs do not reconcile",
);

const releaseEvidence = newer.raw_evidence.find(({ official_url }) =>
  official_url?.includes("bcIdx=28579"),
);
assert(releaseEvidence?.path, "Missing NIA 2025 One-window release evidence path");
const releaseHtml = readFileSync(resolve(repositoryRoot, releaseEvidence.path), "utf8");
const hasSeventeenSectorPhrase = releaseHtml.includes("17개 분야별");
const hasParticipationVerb = releaseHtml.includes("참여했다");
assert(
  hasSeventeenSectorPhrase && hasParticipationVerb,
  "NIA 2025 release no longer supports the event-participation interpretation",
);

const sectors = newer.platforms.filter(({ id }) => id !== "integrated-map");
const listedSectorIds = sectors
  .filter(({ one_window }) => one_window.listed)
  .map(({ id }) => id)
  .sort();
const unlistedSectorIds = sectors
  .filter(({ one_window }) => !one_window.listed)
  .map(({ id }) => id)
  .sort();
const markerActiveSectorIds = sectors
  .filter(({ probes }) => probes.some(({ expected_marker_match }) => expected_marker_match))
  .map(({ id }) => id)
  .sort();
const markerUnreachableSectorIds = sectors
  .filter(
    ({ probes }) => !probes.some(({ expected_marker_match }) => expected_marker_match),
  )
  .map(({ id }) => id)
  .sort();
assert(listedSectorIds.length === 20, "Expected 20 of 21 sectors in platform list");
assert(markerActiveSectorIds.length === 15, "Expected 15 marker-verified current sectors");
assert(markerUnreachableSectorIds.length === 6, "Expected 6 blocked current sectors");

const decisionCounts = Object.fromEntries(
  [
    "SUPERSEDED_BY_ONE_WINDOW",
    "ACTIVE_CURRENT_DOMAIN",
    "MOVED_TO_CURRENT_ALIAS",
    "CURRENT_ALIAS_LISTED_BUT_UNREACHABLE",
    "HISTORIC_DOMAIN_UNLISTED_UNREACHABLE",
    "HISTORIC_DOMAIN_REPURPOSED_ALIAS_ACTIVE",
  ].map((decision) => [
    decision,
    newer.platforms.filter((platform) => platform.decision === decision).length,
  ]),
);

const exactDirectPlatforms = newer.platforms.filter(
  ({ direct_enumeration }) => direct_enumeration.status === "EXACT",
);
const blockedDirectPlatforms = newer.platforms.filter(
  ({ direct_enumeration }) => direct_enumeration.status === "BLOCKED",
);
assert(exactDirectPlatforms.length === 2, "Expected exactly two direct enumerations");
assert(blockedDirectPlatforms.length === 20, "Expected 20 explicit direct blockers");
const smartfarm = newerById.get("smartfarm");
assert(smartfarm, "Smartfarm platform is missing");
assert(
  smartfarm.direct_enumeration.status === "EXACT" &&
    smartfarm.direct_enumeration.unique_ids === 643 &&
    smartfarm.direct_enumeration.delta_vs_one_window === -231,
  "N-farm direct enumeration no longer reconciles to the recorded result",
);

const report = {
  report_version: "nia-sector-platform-taxonomy-synthesis-v1",
  generated_at: utcNow(),
  status: "COMPLETE_ZERO_DELTA",
  input: {
    older_pass_id: olderPassId,
    newer_pass_id: newerPassId,
    older_snapshot_path: relative(repositoryRoot, olderPath).replaceAll("\\", "/"),
    newer_snapshot_path: relative(repositoryRoot, newerPath).replaceAll("\\", "/"),
    proposal_path: relative(repositoryRoot, proposalPath).replaceAll("\\", "/"),
    repeat_signature_sha256: newerSignature,
    repeat_changed_platform_ids: repeatChangedIds,
    repeat_zero_delta: true,
  },
  taxonomy_reconciliation: {
    official_2024_bounded_taxonomy: {
      integrated_map: 1,
      sector_platforms: 21,
      total: 22,
      missing_platform_ids: missingPlatformIds,
      unexpected_platform_ids: unexpectedPlatformIds,
      duplicate_platform_ids: duplicatePlatformIds,
      missing_brochure_hosts: newer.bounded_universe.missing_page_84_hosts,
      unexpected_brochure_hosts: newer.bounded_universe.unexpected_page_84_hosts,
    },
    nia_2025_release: {
      official_url: releaseEvidence.official_url,
      raw_path: releaseEvidence.path,
      evidence_sha256: releaseEvidence.sha256,
      mentions_17_sector_platforms: hasSeventeenSectorPhrase,
      grammatical_context_has_participation_verb: hasParticipationVerb,
      semantic_role: "D-CONNECT_EVENT_PARTICIPANT_COUNT",
      replaces_2024_bounded_taxonomy: false,
      interpretation:
        "17 is the number of sector platforms participating in the 2025 D-Connect event, not a current replacement taxonomy.",
    },
    current_resolution: {
      decision_counts: decisionCounts,
      one_window_listed_sector_count: listedSectorIds.length,
      one_window_listed_sector_ids: listedSectorIds,
      one_window_unlisted_sector_ids: unlistedSectorIds,
      direct_marker_verified_active_sector_count: markerActiveSectorIds.length,
      direct_marker_verified_active_sector_ids: markerActiveSectorIds,
      blocked_or_unreachable_sector_count: markerUnreachableSectorIds.length,
      blocked_or_unreachable_sector_ids: markerUnreachableSectorIds,
    },
  },
  source_proposal_coverage: {
    expected: 22,
    actual: proposals.entries.length,
    missing_count: missingProposalIds.length,
    missing_proposal_ids: missingProposalIds,
    unexpected_proposal_ids: unexpectedProposalIds,
    duplicate_proposal_ids: duplicateProposalIds,
    all_disabled_pending_review: proposals.entries.every(({ enabled }) => !enabled),
    registry_was_not_modified_by_this_synthesis: true,
  },
  catalog_reconciliation: {
    one_window_platform_list_count: newer.one_window.reported_platforms,
    one_window_search_index: {
      reported_total: newer.one_window.search_index_count,
      enumerated_rows: newer.one_window.search_index_enumerated_rows,
      unique_dataset_ids: newer.one_window.search_index_unique_dataset_ids,
      duplicate_dataset_ids: newer.one_window.search_index_duplicate_dataset_ids,
      count_delta: newer.one_window.search_index_count_delta,
      dataset_id_sha256: newer.one_window.search_index_dataset_id_sha256,
    },
    sector_exact_enumerations: 21,
    sector_vs_overall_mismatches:
      newer.reconciliation.sector_vs_overall_mismatches,
    product_counter_difference: {
      file_count: newer.one_window.file_product_count,
      api_count: newer.one_window.api_product_count,
      sum: newer.one_window.product_count_sum,
      search_index_count: newer.one_window.search_index_count,
      search_minus_product_count: newer.one_window.search_minus_product_count,
      status: "EXPLICIT_UPSTREAM_BLOCKER",
    },
    direct_exact_enumerations: exactDirectPlatforms.map((platform) => ({
      platform_id: platform.id,
      unique_ids: platform.direct_enumeration.unique_ids,
      count_delta: platform.direct_enumeration.count_delta,
      delta_vs_one_window: platform.direct_enumeration.delta_vs_one_window,
      id_sha256: platform.direct_enumeration.id_sha256,
    })),
    direct_enumeration_blockers: blockedDirectPlatforms.map((platform) => ({
      platform_id: platform.id,
      blocker: platform.direct_enumeration.blocker ?? platform.blocker,
    })),
  },
  platforms: newer.platforms.map((platform) => ({
    id: platform.id,
    name: platform.name,
    decision: platform.decision,
    historic_url: platform.historic_url,
    current_url: platform.current_url,
    aliases: platform.aliases,
    one_window_listed: platform.one_window.listed,
    one_window_dataset_count: platform.one_window.reported_total,
    current_expected_marker_verified: platform.probes.some(
      ({ expected_marker_match }) => expected_marker_match,
    ),
    direct_enumeration_status: platform.direct_enumeration.status,
    proposed_source_id: expectedProposalByPlatformId.get(platform.id),
    blocker: platform.blocker,
  })),
};

const reportPath = resolve(
  repositoryRoot,
  "inventory/reports",
  `nia-sector-platform-taxonomy-synthesis-${compactTimestamp()}.json`,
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
